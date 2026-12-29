"""Punto de entrada de zerochat: argumentos de la línea de órdenes, arranque del servidor, interfaz, ejecución desatendida y cierre."""

from __future__ import annotations

import argparse
import os
import signal
import sys
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlencode

from auth.tokens import current_session_token, issue_runner_token, on_token_rotation
from browser.config import set_active_browser_session, set_browser_project
from browser.launch import launch_browser
from cli.console import ConsoleControl
from core.environment import (
    DEFAULT_HOST,
    DEFAULT_PORT,
    active_address,
    add_notice,
    ensure_virtual_environment,
    get_data_dir,
    get_dev_root,
    get_no_project_dir,
    get_static_root,
    is_loopback_host,
    is_termux_environment,
    get_venv_dir,
    reset_notices,
    set_active_address,
)
from core.limits import RUN_REASONING_LEVELS
from core.logging import console_error, console_log, current_console_control, mute_console, set_console_control, timestamp_message
from core.version import DEFAULT_UI_URL, UI_VERSION, VERSION, check_version, is_installed_runtime
from run_mode.acp import kill_active_agents
from run_mode.acp_run import is_cli_run, run_acp
from run_mode.acp_tools import ACP_TOOLS_ENV, serve_acp_tools
from run_mode.run_file import RUN_FILE_IMAGE_LIMIT_KEYS, RUN_FILE_MAX_BYTES, RUN_LAUNCH_KEYS, parse_run_request_explicit
from run_mode.run_profiles import (
    DEFAULT_RUN_PROFILE,
    cli_ignored_options_warning,
    profile_uses_cli,
    resolve_general_profile,
    resolve_run_profiles,
    strip_implicit_cli_reasoning,
)
from run_mode.semaphore import acquire_run_semaphore
from run_mode.launcher import check_no_active_run
from run_mode.state import (
    RUN_EXIT_ARGS,
    RUN_EXIT_BUSY,
    RUN_EXIT_DONE,
    RUN_EXIT_ERROR,
    RUN_EXIT_LIMIT,
    RUN_EXIT_NEEDS_INPUT,
    RUN_EXIT_NO_RESULT,
    RUN_EXIT_SETUP,
    RUN_EXPORT_FORMATS,
    RUN_INTERRUPTED_ERROR,
    ZEROCHAT_RUN_PROJECT_WRITE_ENV,
    ZEROCHAT_RUN_REASONING_ENV,
    ZEROCHAT_RUN_SUBAGENTS_ENV,
    RunSession,
    current_run_session,
    discard_unstarted_run,
    run_error,
    run_outcome,
    set_run_session,
    take_fallback,
    used_profile_id,
)
from mcp.manager import GLOBAL_MCP_MANAGER
from run_mode.supervisor import launch_node_runner, run_supervisor
from security.context import project_context, set_default_project_dir
from security.controller import ACCESS_CONTROLLER
from server.handler import ZeroChatHTTPServer, ZeroChatServerHandler
from server.tool_calls import apply_run_security
from server.state import (
    DEFAULT_HEARTBEAT_GRACE,
    DEFAULT_HEARTBEAT_TIMEOUT,
    heartbeat_watchdog,
    set_exit_on_close,
    stop_zerochat_server,
)
from storage.db import (
    _validate_conversation_id,
    conversation_has_continuable_turn,
    get_conversation_header,
    get_conversation_launch,
    get_general_profile_with_key,
    list_general_profiles,
    mark_conversation_server_run,
)
from tools.instructions import read_instruction_file, write_learned_instructions
from tools.jobs import cleanup_orphan_jobs
from web.notify import (
    NOTIFY_PRIORITIES,
    build_conversation_url,
    format_run_notification,
    get_notify_settings,
    is_silent_answer,
    send_ntfy,
)


def remote_exposure_warning(host: str) -> str | None:
    """Devuelve el aviso de exposición en red si el host no es de bucle local."""
    if is_loopback_host(host):
        return None
    return (
        f"Escuchando en {host}: cualquiera en la red con el token puede ejecutar comandos "
        "en este equipo y el tráfico HTTP va sin cifrar."
    )


class ZeroChatArgumentParser(argparse.ArgumentParser):
    """Los errores de argumentos salen con RUN_EXIT_ARGS para no confundirse con los códigos de --prompt."""
    def error(self, message):
        self.print_usage(sys.stderr)
        self.exit(RUN_EXIT_ARGS, f"{self.prog}: error: {message}\n")


def build_parser() -> ZeroChatArgumentParser:
    """Opciones de la línea de órdenes."""
    parser = ZeroChatArgumentParser(description=f"ZeroChat Local Server v{VERSION}")
    # Desde Python 3.14 argparse colorea la ayuda con códigos ANSI; la consola la muestra en texto plano.
    parser.color = False  # pyright: ignore[reportAttributeAccessIssue] (atributo de Python 3.14)
    parser.add_argument("--port", type=int, default=None, help=f"Puerto de escucha (default: ZEROCHAT_PORT o {DEFAULT_PORT}; en modo ejecución, uno libre que elige el sistema)")
    parser.add_argument("--host", default=None, help=f"Host de escucha (default: ZEROCHAT_HOST o {DEFAULT_HOST}; el modo ejecución escucha siempre en {DEFAULT_HOST})")
    parser.add_argument("--ui-url", default=None, help="URL de la interfaz web a abrir (por defecto: interfaz local en desarrollo o GitHub Pages)")
    parser.add_argument("--no-browser", action="store_true", help="No abrir automáticamente el navegador")
    parser.add_argument("--keep-server", action="store_true", help="Servidor: seguir en marcha al cerrar el navegador (no se combina con --prompt)")
    parser.add_argument("--no-venv", action="store_true", help="Omitir la comprobación/creación de ~/zerochat/.venv")
    parser.add_argument("--list-profiles", action="store_true", help="Listar los perfiles de conexión generales almacenados en el servidor local")
    parser.add_argument("--prompt", default=None, help="Ejecutar este prompt sin interfaz gráfica con Node.js, imprimir solo la respuesta final y terminar (salida 0 terminado, 1 error de generación, 2 runner cerrado sin resultado, 3 fallo de arranque, 4 argumentos no válidos, 5 pausada a la espera del usuario, con su pregunta en la salida, 6 límite de --run-file alcanzado)")
    parser.add_argument("--conversation", default=None, help="Con --prompt o para continuar, id de la conversación almacenada en SQLite")
    parser.add_argument("--run-file", default=None, metavar="FICHERO", help="Ejecutar el agente del fichero Markdown (- para leerlo de stdin; admite --prompt para sustituir la tarea, pero no --conversation ni --profile): una cabecera entre dos líneas --- con agent (<nombre> o <subconjunto>.<nombre>: marca la conversación nueva como de ese agente), conversation_id (la continúa o, si no existe, la crea con ese id), profile, controller (true: consulta, lanza, detiene y limpia los agentes del proyecto con check_agents, launch_agent, stop_agent y prune_agents), projectMode (true inyecta AGENTS.md y .zerochat/state.md; por defecto no), reasoning (none, low, medium, high o xhigh; medium por defecto), maxSteps, maxTokens, timeout (segundos), semaphore (<nombre> o <nombre>:<1..8>, por defecto 1), semaphoreTimeout (segundos de espera máxima; por defecto el tiempo total de la ejecución) y browserSession, y las secciones <!-- system --> (su manual; también el texto sin marcador) y <!-- prompt --> (la tarea)")
    parser.add_argument("--profile", default=None, help=f"Con --prompt o --conversation, perfil (nombre o id) que se usa solo en esta ejecución, sin cambiar el activo (por defecto: {DEFAULT_RUN_PROFILE} del servidor)")
    parser.add_argument("--log", choices=("on", "off"), default=None, help="Mostrar la cabecera y el registro del servidor (default: on; off en modo ejecución)")
    parser.add_argument("--export", default=None, metavar="FICHERO", help=f"Con --prompt, --conversation o --run-file, guardar la conversación en FICHERO; el formato sale de la extensión ({', '.join(RUN_EXPORT_FORMATS)})")
    parser.add_argument("--notify", default=None, metavar="MENSAJE", help="Enviar una notificación por ntfy (usa - para leer el mensaje de stdin) y terminar")
    parser.add_argument("--notify-title", default=None, metavar="TÍTULO", help="Con --notify, título opcional de la notificación")
    parser.add_argument("--notify-priority", choices=NOTIFY_PRIORITIES, default=None, help="Con --notify, prioridad de la notificación")
    parser.add_argument("--notify-click", default=None, metavar="URL", help="Con --notify, enlace al tocar la notificación")
    parser.add_argument("--learn", nargs="?", const=_LEARN_READ, default=None, metavar="TEXTO", help="Leer las instrucciones aprendidas (sin argumento) o sustituirlas con TEXTO (- para leer de stdin, cadena vacía para borrar) y terminar")
    parser.add_argument("--version", action="version", version=f"ZeroChat {VERSION}")
    return parser


def _check_run_flags(parser: ZeroChatArgumentParser, args):
    """Combinaciones de opciones que no admite el modo ejecución."""
    if args.no_browser:
        parser.error("--prompt, --conversation y --run-file ejecutan la interfaz de forma autónoma: no se combina con --no-browser")
    if args.keep_server:
        parser.error("--prompt, --conversation y --run-file terminan al devolver el resultado: no se combina con --keep-server")
    if args.host is not None:
        parser.error(f"--prompt, --conversation y --run-file solo atienden a su runner en {DEFAULT_HOST}: no se combina con --host")


def _run_prompt(parser: ZeroChatArgumentParser, raw_prompt: str | None) -> str | None:
    if raw_prompt is None:
        return None
    prompt = raw_prompt.strip()
    if not prompt:
        parser.error("el prompt está vacío")
    return prompt


def _run_conversation(parser: ZeroChatArgumentParser, raw_id: str | None, prompt: str | None,
                      allow_new: bool = False) -> tuple[str | None, dict | None, str | None]:
    """La conversación de la ejecución: (id, conversación) si existe y, sin prompt, tiene un turno que continuar.
    Con allow_new (--run-file), un id que no existe es el de la conversación nueva que empieza el prompt: (None, None, id)."""
    if raw_id is None:
        return None, None, None
    raw_conv = raw_id.strip()
    if not raw_conv:
        parser.error("el identificador de la conversación no puede estar vacío")
    try:
        conversation_id = _validate_conversation_id(raw_conv)
    except ValueError as exc:
        parser.error(str(exc))
    conv = get_conversation_header(conversation_id)
    if conv is None:
        if not allow_new:
            parser.error(f"no existe la conversación '{conversation_id}'")
        if prompt is None:
            parser.error(f"la conversación '{conversation_id}' no existe y no hay prompt para empezarla")
        return None, None, conversation_id
    if prompt is None and not conversation_has_continuable_turn(conversation_id):
        parser.error(f"la conversación '{conversation_id}' no tiene turnos para continuar")
    return conversation_id, conv, None


def _run_file_request(parser: ZeroChatArgumentParser, path: str) -> tuple[dict, bool]:
    """La petición de --run-file, leída del fichero o de stdin (-) sin pasar del tope y validada."""
    try:
        if path == "-":
            raw = sys.stdin.buffer.read(RUN_FILE_MAX_BYTES + 1)
        else:
            with open(Path(path).expanduser(), "rb") as handle:
                raw = handle.read(RUN_FILE_MAX_BYTES + 1)
        return parse_run_request_explicit(raw)
    except OSError as exc:
        parser.error(f"--run-file: no se pudo leer {path}: {exc}")
    except ValueError as exc:
        parser.error(f"--run-file: {exc}")


def _run_profile(parser: ZeroChatArgumentParser, raw_profile: str | None, conv: dict | None,
                 *, allow_missing: bool = False) -> tuple[str, dict | None]:
    """El perfil de la ejecución (su nombre y, si existe en el servidor, el perfil con su API key, que el runner recibe
    en profile_data): el de --profile, el de la conversación o DEFAULT_RUN_PROFILE.

    Un --profile que no existe en el servidor se pasa por su nombre; el de la conversación y el por defecto tienen que existir,
    salvo cuando hay perfil de respaldo que los sustituya.
    """
    if raw_profile is not None:
        clean_profile = raw_profile.strip()
        if not clean_profile:
            parser.error("--profile no puede estar vacío")
        match = resolve_general_profile(clean_profile)
        return (match["name"] if match else clean_profile), (get_general_profile_with_key(match["id"]) if match else None)
    conv_profile = conv.get("profileId") if conv else None
    if conv_profile:
        match = resolve_general_profile(conv_profile)
        if not match:
            if allow_missing:
                return conv_profile, None
            parser.error(f"no existe el perfil '{conv_profile}' en el servidor; créalo o indica uno con --profile")
        return match["name"], get_general_profile_with_key(match["id"])
    match = resolve_general_profile(DEFAULT_RUN_PROFILE)
    if match is None:
        if allow_missing:
            return DEFAULT_RUN_PROFILE, None
        parser.error(f"no existe el perfil por defecto '{DEFAULT_RUN_PROFILE}' en el servidor; créalo o indica uno con --profile")
    return match["name"], get_general_profile_with_key(match["id"])


def _run_export_path(parser: ZeroChatArgumentParser, args) -> Path | None:
    if args.export is None:
        return None
    export_path = Path(args.export).expanduser().absolute()
    if export_path.suffix.lower() not in RUN_EXPORT_FORMATS:
        parser.error(f"--export necesita una de estas extensiones: {', '.join(RUN_EXPORT_FORMATS)}")
    if not export_path.parent.is_dir():
        parser.error(f"--export: no existe el directorio {export_path.parent}")
    return export_path


def _build_run_launch(request: dict, profile_name: str, fallback_profile: str | None, explicit_reasoning: bool) -> dict | None:
    if not request.get("agent"):
        return None
    launch = {"profile": profile_name, **{key: request[key] for key in RUN_LAUNCH_KEYS if key in request}}
    strip_implicit_cli_reasoning(launch, profile_name, explicit_reasoning)
    if fallback_profile:
        launch["fallbackProfile"] = fallback_profile
    return launch


def _resolve_cli_run_profiles(parser: ZeroChatArgumentParser, args, requested_profile: str,
                              raw_fallback: str | None) -> tuple[str, dict | None, str | None, str | None]:
    try:
        return resolve_run_profiles(
            requested_profile, raw_fallback, export_requested=args.export is not None, for_model=False)
    except ValueError as exc:
        parser.error(str(exc))


def _describe_images_options(parser: ZeroChatArgumentParser, options: dict, profile_name: str,
                             fallback_profile: str | None) -> dict | None:
    """describeImages y sus topes de --run-file, o None; llama al modelo desde el runner de Node, no desde un agente CLI."""
    describe_images = {key: options[key] for key in ("describeImages", *RUN_FILE_IMAGE_LIMIT_KEYS) if key in options} or None
    if describe_images and (profile_uses_cli(profile_name) or profile_uses_cli(fallback_profile)):
        parser.error("describeImages llama al modelo desde el runner de Node: no admite perfiles de agente CLI")
    return describe_images


def run_session_from_args(parser: ZeroChatArgumentParser, args) -> RunSession | None:
    """Valida las combinaciones de opciones y devuelve la sesión de --prompt, --conversation o --run-file, si la hay."""
    request: dict = {}
    explicit_reasoning = False
    if args.run_file is not None:
        if args.conversation is not None or args.profile is not None:
            parser.error("--run-file ya lleva la conversación y el perfil: no se combina con --conversation ni --profile")
        request, explicit_reasoning = _run_file_request(parser, args.run_file)
        raw_prompt = args.prompt if args.prompt is not None else request.get("prompt")
        if raw_prompt is None and "conversation_id" not in request:
            parser.error("--run-file necesita prompt o conversation_id")
        raw_conversation, raw_profile = request.get("conversation_id"), request.get("profile")
    elif args.prompt is None and args.conversation is None:
        if args.profile is not None or args.export is not None:
            parser.error("--profile y --export solo se usan con --prompt, --conversation o --run-file")
        return None
    else:
        raw_prompt, raw_conversation, raw_profile = args.prompt, args.conversation, args.profile
    prompt = _run_prompt(parser, raw_prompt)
    conversation_id, conv, new_conversation_id = _run_conversation(parser, raw_conversation, prompt, allow_new=args.run_file is not None)
    # El agente se fija al crear la conversación: continuarla con otro, o sin él, mezclaría historiales.
    if args.run_file is not None and conv is not None and conv.get("agent") != request.get("agent"):
        parser.error(f"la conversación '{conversation_id}' es del agente '{conv.get('agent') or '(ninguno)'}', no de "
                     f"'{request.get('agent') or '(ninguno)'}'")
    # Continuar sin --run-file (la interfaz o --conversation) una conversación de agente repite su último lanzamiento:
    # su perfil, su manual (systemDataPrompt), su projectMode y sus límites, no los de quien la reanuda.
    options = request
    if args.run_file is None and conv is not None and conv.get("agent"):
        options = {"projectMode": False, "agent": conv["agent"], **(get_conversation_launch(conversation_id) or {})}
        explicit_reasoning = "reasoning" in options
        launch_profile = options.get("profile")
        if launch_profile and raw_profile is not None and raw_profile.strip() != launch_profile:
            parser.error(f"la conversación '{conversation_id}' es del agente '{conv['agent']}' y se continúa con el perfil "
                         f"de su lanzamiento, '{launch_profile}', no con '{raw_profile.strip()}'")
        raw_profile = launch_profile or raw_profile
    _check_run_flags(parser, args)
    _require_no_active_run(conversation_id or new_conversation_id)
    requested_profile, _ = _run_profile(parser, raw_profile, conv, allow_missing=bool(options.get("fallbackProfile")))
    profile_name, profile_data, fallback_profile, missing_profile_warning = _resolve_cli_run_profiles(
        parser, args, requested_profile, options.get("fallbackProfile"))
    describe_images = _describe_images_options(parser, options, profile_name, fallback_profile)
    export_path = _run_export_path(parser, args)
    launch = _build_run_launch(request, requested_profile, fallback_profile, explicit_reasoning) if args.run_file is not None else None
    if conversation_id and args.run_file is None:
        mark_conversation_server_run(conversation_id, (profile_data or {}).get("id"))
    subagents_env = os.environ.pop(ZEROCHAT_RUN_SUBAGENTS_ENV, None)
    subagents = (args.run_file is None and conversation_id is not None and not (conv and conv.get("agent"))
                 and subagents_env == "1")
    reasoning_env = os.environ.pop(ZEROCHAT_RUN_REASONING_ENV, None)
    if (args.run_file is None and conversation_id is not None and not (conv and conv.get("agent"))
            and reasoning_env in RUN_REASONING_LEVELS):
        options = {**options, "reasoning": reasoning_env}
        explicit_reasoning = True
    project_write_env = os.environ.pop(ZEROCHAT_RUN_PROJECT_WRITE_ENV, None)
    allow_project_write = args.run_file is None and conversation_id is not None and project_write_env == "1"
    session = RunSession(prompt, profile_name, export_path, conversation_id=conversation_id, profile_data=profile_data,
                                new_conversation_id=new_conversation_id, system_data_prompt=options.get("systemDataPrompt"),
                                max_steps=options.get("maxSteps"), max_tokens=options.get("maxTokens"), timeout_seconds=options.get("timeout"),
                                project_mode=options.get("projectMode"), agent=options.get("agent"), launch=launch,
                                controller=bool(options.get("controller")), track_run=args.run_file is not None,
                                reasoning=options.get("reasoning"), subagents=subagents, browser_session=options.get("browserSession"),
                                fallback_profile=fallback_profile, reasoning_explicit=explicit_reasoning,
                                allow_project_write=allow_project_write, describe_images=describe_images,
                                semaphore=options.get("semaphore"),
                                semaphore_timeout_seconds=options.get("semaphoreTimeout"),
                                notify=options.get("notify", "never"))
    for warning in filter(None, (missing_profile_warning, cli_ignored_options_warning(profile_name, options))):
        session.add_warning(warning, label="Aviso")
    return session


def _require_no_active_run(conversation_id: str | None):
    """Como zerochat/run/start, la CLI no lanza una segunda ejecución de una conversación que ya tiene otra en marcha
    (--conversation, o --run-file con conversation_id fijo, p. ej. dos cron solapados): sale con RUN_EXIT_BUSY. Va antes
    de crear la RunSession, que anota su propio estado sobre el de la otra. El hijo de zerochat/run/start ya está
    anotado con el run_id que recibe en ZEROCHAT_RUN_ID."""
    if not conversation_id:
        return
    try:
        check_no_active_run(conversation_id, own_run_id=os.environ.get("ZEROCHAT_RUN_ID", "").strip() or None)
    except ValueError as exc:
        run_error(str(exc))
        sys.exit(RUN_EXIT_BUSY)


def redirect_log(args):
    """Todo el registro pasa por stdout: con --prompt va a stderr para dejar stdout a la respuesta,
    y con --log off se descarta. Devuelve el stdout original, el de la respuesta."""
    result_out = sys.stdout
    session = current_run_session()
    log_enabled = args.log == "on" if args.log else session is None
    if not log_enabled:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    elif session:
        sys.stdout = sys.stderr
    return result_out


def prepare_environment(args, is_dev: bool):
    """Limpia restos de una sesión anterior, prepara el entorno MCP y lanza las comprobaciones de fondo."""
    orphans = cleanup_orphan_jobs()
    if orphans:
        print(timestamp_message(f"Detenidos {orphans} comando(s) que seguían en marcha de una sesión anterior interrumpida."))
    # Entorno MCP aislado en ambos modos de distribución.
    if not args.no_venv:
        ensure_virtual_environment()
    # Versión remota en segundo plano, solo fuera del entorno de desarrollo local.
    if not is_dev:
        threading.Thread(target=check_version, daemon=True).start()


@on_token_rotation
def reset_session_authorizations():
    """Borra las autorizaciones de sesión y los retos pendientes, y vuelve a aplicar la capa de la ejecución."""
    ACCESS_CONTROLLER.clear_session()
    session = current_run_session()
    if session is not None:
        apply_run_security(session.tool_security, project_context())
        # Ninguna herramienta se autoriza sola por ser una ejecución desatendida: rigen las mismas reglas del proyecto
        # que en la interfaz (incluido su allowAll), y lo que pediría permiso pausa la ejecución (needs_input). Las del
        # controlador no pasan por permisos (call_tool).


def open_server(args) -> ThreadingHTTPServer:
    """
    Abre el puerto de escucha y publica la dirección real: con --port 0, el puerto que elige el sistema. Una ejecución
    (--prompt, --conversation, --run-file) solo atiende a su runner: escucha en DEFAULT_HOST, sin ZEROCHAT_HOST, y,
    salvo --port, en un puerto libre del sistema, nunca en el del servidor principal (DEFAULT_PORT o ZEROCHAT_PORT).
    """
    run = current_run_session() is not None
    host = DEFAULT_HOST if run else (args.host or os.environ.get("ZEROCHAT_HOST", DEFAULT_HOST))
    if args.port is not None:
        port = args.port
    else:
        port = 0 if run else int(os.environ.get("ZEROCHAT_PORT", DEFAULT_PORT))
    try:
        server = ZeroChatHTTPServer((host, port), ZeroChatServerHandler)
    except OSError as exc:
        if not run:
            raise
        run_error(f"No se pudo escuchar en {host}:{port}: {exc}")
        sys.exit(RUN_EXIT_SETUP)
    set_active_address(host, server.server_address[1])
    return server


def interface_url(args, static_root) -> str:
    """URL de la interfaz: la indicada, la local de desarrollo o la de GitHub Pages."""
    if args.ui_url:
        return args.ui_url
    if static_root:
        host, port = active_address()
        return f"http://{host}:{port}/zerochat.html"
    return DEFAULT_UI_URL


def launch_url(ui_url: str, token: str | None = None) -> str:
    """URL con que zerochat abre el navegador: el token vigente y el servidor van en el fragmento."""
    host, port = active_address()
    browser_host = host if host in {"127.0.0.1", "localhost"} else "127.0.0.1"
    fragment = {'token': token if token is not None else current_session_token(), 'host': browser_host, 'port': port}
    session = current_run_session()
    if session:
        fragment['run'] = session.run_id
    return f"{ui_url}#{urlencode(fragment)}"


def print_header(dev_root, ui_url: str, exposure_warning: str | None, exit_on_close: bool):
    """Cabecera del servidor con su configuración (sin el token)."""
    print("=" * 64)
    print(f"  ZeroChat Local Server v{VERSION} (UI {UI_VERSION})")
    print(f"  Directorio de trabajo : {project_context().workspace_dir}")
    print(f"  Datos y MCP           : {get_data_dir()}")
    print(f"  Entorno MCP           : {get_venv_dir()}")
    if dev_root is not None:
        print(f"  Modo de ejecución     : Desarrollo local ({dev_root})")
    elif is_installed_runtime():
        print("  Modo de ejecución     : Paquete PyPI (GitHub Pages)")
    else:
        print("  Modo de ejecución     : Producción (Web universal)")
    host, port = active_address()
    print(f"  Servidor HTTP         : http://{host}:{port}")
    if exposure_warning:
        print(f"  AVISO                 : {exposure_warning}")
    print("  Token de sesión (diario): configurado")
    print(f"  Destino Web           : {ui_url}")
    if exit_on_close:
        print("  Auto-cierre           : Activado (al cerrar navegador)")
    else:
        print("  Auto-cierre           : Desactivado")
    print("=" * 64, flush=True)


def start_interface(args, parser, server: ThreadingHTTPServer, ui_url: str):
    """Abre la interfaz: en modo ejecución con el runner de Node.js y su supervisor; si no, con el navegador y control de consola."""
    session = current_run_session()
    if not session:
        console = ConsoleControl(server, parser, launch_url=lambda: launch_url(ui_url))
        set_console_control(console)
        console.start()
        if not args.no_browser:
            launch_browser(launch_url(ui_url))
        return

    def launch_runner():
        """Un runner de Node con su credencial, atada a la conversación de la ejecución."""
        session.runner_token = issue_runner_token(session.run_id, session.conversation_id or session.new_conversation_id,
                                                  project_context().key)
        return launch_node_runner(launch_url(ui_url, token=session.runner_token))

    runner = launch_runner()
    if runner is None:
        server.server_close()
        mute_console()
        sys.exit(RUN_EXIT_SETUP)
    runner_proc, runner_log = runner
    session.runner_started = True
    threading.Thread(target=run_supervisor, args=(server, session, runner_proc, runner_log, launch_runner), daemon=True).start()


def start_heartbeat_watchdog(server: ThreadingHTTPServer, require_initial: bool):
    """Detiene el servidor cuando el navegador deja de enviar latidos."""
    threading.Thread(
        target=heartbeat_watchdog,
        args=(server, DEFAULT_HEARTBEAT_GRACE, DEFAULT_HEARTBEAT_TIMEOUT, require_initial),
        daemon=True
    ).start()


def install_signal_handlers(server: ThreadingHTTPServer):
    """Ctrl+C, SIGTERM y el cierre del terminal detienen el servidor de forma ordenada."""
    def shutdown(*_):
        console_log("\n" + timestamp_message("Deteniendo servidor ZeroChat..."))
        stop_zerochat_server(server)

    signal.signal(signal.SIGINT, shutdown)
    signal.signal(signal.SIGTERM, shutdown)
    # Cerrar el terminal no debe dejar vivos los comandos, que no reciben sus señales.
    if hasattr(signal, "SIGHUP"):
        signal.signal(signal.SIGHUP, shutdown)


def serve(server: ThreadingHTTPServer):
    """Atiende peticiones hasta la parada y libera después el servidor y la consola."""
    try:
        server.serve_forever(poll_interval=0.05)
    finally:
        stop_zerochat_server(server)
        server.server_close()
        console = current_console_control()
        if console:
            console.close()
            set_console_control(None)


def _notify_run_outcome(session: RunSession, code: int, text: str | None) -> None:
    """Envía el aviso determinista por ntfy al terminar la ejecución, sin depender de ningún modelo."""
    mode = getattr(session, "notify", "never") or "never"
    if mode == "never":
        return
    if code == RUN_EXIT_DONE and (mode != "always" or is_silent_answer(text)):
        return
    if not get_notify_settings().get("configured"):
        return
    status = (
        "completed" if code == RUN_EXIT_DONE
        else "needs_input" if code == RUN_EXIT_NEEDS_INPUT
        else "limit" if code == RUN_EXIT_LIMIT
        else "error"
    )
    ws = project_context().workspace_dir
    is_general = ws.resolve() == get_no_project_dir().resolve()
    project_param = "" if is_general else str(ws)
    project_label = "general" if is_general else (ws.name or str(ws))
    result = session.result or {}
    title, body, priority = format_run_notification(
        status,
        agent=session.agent,
        project_name=project_label,
        text=text,
        error=result.get("error") or session.stop_reason or session.error,
        limit_msg=result.get("limit"),
        needs_input=result.get("needs_input"),
    )
    click = build_conversation_url(session.state_conversation_id, project_param)
    try:
        send_ntfy(body, title=title, priority=priority, click=click)
    except Exception as exc:
        console_error(timestamp_message(f"[notify] No se pudo enviar el aviso ntfy: {exc}"))


_LEARN_READ = object()


def _has_cli_action_conflicts(args, *, exclude: str) -> bool:
    checks = (
        args.prompt is not None, args.conversation is not None, args.run_file is not None,
        args.profile is not None, args.export is not None, args.keep_server,
        args.no_browser, args.list_profiles, args.host is not None, args.port is not None,
        exclude != "notify" and args.notify is not None,
        exclude != "learn" and args.learn is not None,
    )
    return any(checks)


def _handle_cli_notify(parser: ZeroChatArgumentParser, args) -> bool:
    """Atiende `zerochat --notify ...`: valida opciones, envía por ntfy y devuelve True si se ejecutó."""
    notify_extras = any(getattr(args, name, None) is not None for name in ("notify_title", "notify_priority", "notify_click"))
    if args.notify is None:
        if notify_extras:
            parser.error("--notify-title, --notify-priority y --notify-click solo se usan con --notify")
        return False
    if _has_cli_action_conflicts(args, exclude="notify"):
        parser.error("--notify envía un aviso y termina: no se combina con opciones de servidor ni de ejecución")
    message = sys.stdin.read() if args.notify == "-" else args.notify
    try:
        send_ntfy(message, title=args.notify_title, priority=args.notify_priority, click=args.notify_click)
    except ValueError as exc:
        parser.error(str(exc))
    except Exception as exc:
        print(f"Error al enviar la notificación: {exc}", file=sys.stderr)
        sys.exit(RUN_EXIT_ERROR)
    return True


def _handle_cli_learn(parser: ZeroChatArgumentParser, args) -> bool:
    """Atiende `zerochat --learn [TEXTO|-]`: lee o sustituye learned-instructions.md y devuelve True si se ejecutó."""
    if args.learn is None:
        return False
    if _has_cli_action_conflicts(args, exclude="learn"):
        parser.error("--learn consulta o guarda las instrucciones aprendidas y termina: no se combina con opciones de servidor ni de ejecución")
    try:
        if args.learn is _LEARN_READ:
            text = read_instruction_file({"id": "learned"})["text"]
            if text:
                sys.stdout.write(text if text.endswith("\n") else text + "\n")
                sys.stdout.flush()
            return True
        text = sys.stdin.read() if args.learn == "-" else args.learn
        write_learned_instructions(text)
    except ValueError as exc:
        parser.error(str(exc))
    except Exception as exc:
        print(f"Error al guardar las instrucciones aprendidas: {exc}", file=sys.stderr)
        sys.exit(RUN_EXIT_ERROR)
    return True


def finish_run(result_out):
    """Modo ejecución: escribe la respuesta final en el stdout original y sale con su código."""
    session = current_run_session()
    # Una conversación nueva de --run-file (ya guardada por el runner) la continúa la interfaz en el servidor con el
    # perfil que usó, como las de --conversation, que se marcan al empezar porque ya existen.
    if session.new_conversation_id == session.state_conversation_id and not is_cli_run(session):
        mark_conversation_server_run(session.new_conversation_id, used_profile_id(session))
    code, text = run_outcome(session)
    _notify_run_outcome(session, code, text)
    # El registro sigue donde estaba (stderr o nada): result_out solo recibe la respuesta.
    mute_console()
    if text is not None:
        result_out.write(text if text.endswith("\n") else text + "\n")
        result_out.flush()
    sys.exit(code)


def _apply_conversation_project(parser: ZeroChatArgumentParser, session: RunSession | None):
    """Fija el proyecto por defecto al de la conversación indicada en --conversation."""
    if not session or not session.conversation_id:
        return
    conv = get_conversation_header(session.conversation_id)
    if not isinstance(conv, dict):
        return
    conv_project = conv.get("project")
    if conv_project:
        if not Path(conv_project).is_dir():
            parser.error(f"la carpeta del proyecto de la conversación ya no existe: {conv_project}")
        set_default_project_dir(Path(conv_project))
    else:
        set_default_project_dir(get_no_project_dir())


def _prepare_run_environment(parser: ZeroChatArgumentParser, args, session: RunSession | None):
    _apply_conversation_project(parser, session)
    if session:
        set_browser_project(project_context().key)
    if session and session.browser_session:
        set_active_browser_session(project_context().key, session.browser_session)
    if args.run_file is not None and session and session.conversation_id:
        mark_conversation_server_run(session.conversation_id, used_profile_id(session))


def main():
    # El hijo que arranca un agente CLI para usar las herramientas de ZeroChat (run_mode/acp_tools.py): no es una opción
    # de la línea de órdenes, lo decide la ejecución agy-cli con su entorno.
    if os.environ.get(ACP_TOOLS_ENV):
        serve_acp_tools()
        return
    parser = build_parser()
    args = parser.parse_args()
    if _handle_cli_notify(parser, args) or _handle_cli_learn(parser, args):
        return
    # Los avisos no persisten entre ejecuciones del servidor.
    reset_notices()
    session = run_session_from_args(parser, args)
    set_run_session(session)
    try:
        if session is None:
            redirect_log(args)
            _start(parser, args, None)
        else:
            _run(parser, args, session)
    except SystemExit:
        # Salir antes de lanzar el runner (sin Node, puerto ocupado...) no deja fila en runs.
        discard_unstarted_run(session)
        raise


def _run(parser: ZeroChatArgumentParser, args, session: RunSession):
    """Una ejecución: adquiere su semáforo si lo declara, hace el turno con su perfil por el runner de Node o por el
    agente CLI y, si no llegó al modelo y hay perfil de respaldo, otra vez con él por su motor (take_fallback). El paso
    de Node a Node lo hace el supervisor sin cerrar el servidor; los demás, aquí, tras terminar el primer intento."""
    _prepare_run_environment(parser, args, session)
    result_out = redirect_log(args)
    for name in ("SIGTERM", "SIGINT", "SIGHUP"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), lambda _signum, _frame: sys.exit(RUN_EXIT_NO_RESULT))
    with acquire_run_semaphore(session) as acquired:
        if acquired:
            first = True
            while first or take_fallback(session):
                if is_cli_run(session):
                    _start_acp(session)
                else:
                    _start(parser, args, session)
                first = False
    finish_run(result_out)


def _start_acp(session: RunSession):
    """Un turno con un perfil CLI: sin servidor ni runner de Node, el agente lo hace por su protocolo stdio. Una señal
    de parada mata antes al agente, que vive en su propia sesión de proceso."""
    session.runner_started = True  # La fila de runs sigue aunque salga con error: es su resultado.

    def stop(_signum, _frame):
        kill_active_agents()
        sys.exit(RUN_EXIT_NO_RESULT)

    for name in ("SIGTERM", "SIGINT", "SIGHUP"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), stop)
    reset_session_authorizations()
    try:
        run_acp(session)
    except SystemExit:
        run_error(RUN_INTERRUPTED_ERROR)
        mute_console()
        raise


def _start(parser: ZeroChatArgumentParser, args, session: RunSession | None):
    """Arranca el servidor y, en modo ejecución, el runner de Node; vuelve al detenerse el servidor."""
    if getattr(args, "list_profiles", False):
        profiles = list_general_profiles()
        if not profiles:
            print("No hay perfiles de conexión almacenados en el servidor local.")
        else:
            print("Perfiles de conexión del servidor local:")
            for p in profiles:
                settings = p.get("settings", {})
                model = settings.get("model") or "sin modelo"
                api_type = settings.get("apiType") or "openai"
                api_url = settings.get("apiUrl") or ""
                print(f"- {p['name']} ({api_type} / {model}) [{api_url}]")
        return

    dev_root = get_dev_root()
    static_root = get_static_root()
    prepare_environment(args, is_dev=dev_root is not None)
    current_session_token()

    server = open_server(args)
    exposure_warning = remote_exposure_warning(active_address()[0])
    if exposure_warning:
        add_notice(exposure_warning)

    ui_url = interface_url(args, static_root)
    # El modo ejecución (que rechaza --keep-server) detecta con el latido que el runner se cerró sin devolver resultado.
    # En Termux (Android), Chrome congela pestañas en segundo plano: mantener el servidor vivo por defecto en modo servidor.
    exit_on_close = not (args.keep_server or (session is None and is_termux_environment()))
    set_exit_on_close(exit_on_close)
    print_header(dev_root, ui_url, exposure_warning, exit_on_close)
    # La sincronización de skills y MCP oficiales se reserva al servidor interactivo.
    # Las ejecuciones desatendidas usan las copias instaladas.
    if session is None:
        GLOBAL_MCP_MANAGER.start_catalog_refresh(ui_url)

    start_interface(args, parser, server, ui_url)
    if exit_on_close:
        start_heartbeat_watchdog(server, require_initial=not args.no_browser)
    install_signal_handlers(server)
    serve(server)


if __name__ == "__main__":
    main()
