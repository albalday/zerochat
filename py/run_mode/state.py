"""Estado de la ejecución desatendida: la sesión de --prompt o --conversation, su persistencia en SQLite, el arranque en segundo plano, sus códigos de salida y sus métodos zerochat/run/*."""

from __future__ import annotations

import hmac
import json
import os
import re
import secrets
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

from core.environment import DETECTED_OS, get_no_project_dir
from core.limits import MAX_CONCURRENT_RUNS, RUN_REASONING_LEVELS, RUN_USAGE_MAX
from core.logging import console_error, log_event, timestamp_message
from core.live_events import notify_live_change
from core.process import _kill_process_tree, _pid_alive, _process_start_token, wait_pid_exit
from core.rpc import INTERNAL_ERROR, INVALID_PARAMS, METHOD_NOT_FOUND, RpcOutcome, dispatch_table, rpc_error, rpc_result
from rag.store import rag_describe_image, rag_image_for_description, rag_image_stats, rag_pending_images
from run_mode.run_file import run_request_bytes
from run_mode.run_profiles import require_run_executable, resolve_run_profiles
from security.rules import AUTHORIZE_DECISIONS
from security.context import SecurityContext
from security.controller import ACCESS_CONTROLLER
from storage.db import (
    _validate_conversation_id,
    get_conversation_launch,
    delete_orphan_run_states,
    delete_run_state,
    get_conversation,
    get_conversation_updated_at,
    get_general_profile,
    get_general_profile_by_name,
    get_general_profile_with_key,
    get_run_state,
    list_general_profiles,
    list_run_states,
    mark_conversation_server_run,
    upsert_run_state,
)


RUN_PROGRESS_TEXT_MAX = 2000
# Permisos denegados que guarda una ejecución en sus avisos (cada uno recortado como el progreso); del resto, solo cuántos.
RUN_WARNINGS_MAX = 20
RUN_PROGRESS_KIND_PATTERN = re.compile(r"[a-z_]{1,32}")
RUN_EXIT_DONE = 0
RUN_EXIT_ERROR = 1
RUN_EXIT_NO_RESULT = 2
RUN_EXIT_SETUP = 3
# Argumentos no válidos, en cualquier modo: argparse usaría 2, que con --prompt es plazo agotado.
RUN_EXIT_ARGS = 4
# Pausada a la espera del usuario (ask_user o una herramienta por aprobar): se reanuda con la conversación.
RUN_EXIT_NEEDS_INPUT = 5
RUN_NEEDS_INPUT_KINDS = ("ask_user", "tool_approval")
# Fallo de un turno que no llegó al modelo (red, clave, modelo, límite o caída del proveedor; o el agente CLI que no
# arrancó) sin ningún paso hecho: con perfil de respaldo, la ejecución repite el turno con él.
RUN_ERROR_MODEL_UNAVAILABLE = "model_unavailable"
# Alcanzó maxSteps o timeout de --run-file: lo hecho queda grabado y se continúa con la conversación.
RUN_EXIT_LIMIT = 6
# Contadores de zerochat/run/usage (la suma de todas las llamadas al modelo de la ejecución) y su tope.
RUN_USAGE_COUNTERS = ("model_calls", "prompt_tokens", "completion_tokens", "cached_tokens", "reasoning_tokens")
# La conversación ya tiene otra ejecución en marcha (p. ej. dos cron solapados con el mismo conversation_id): no se lanza.
RUN_EXIT_BUSY = 7
# Formato de --export según la extensión del fichero; la interfaz genera el contenido con ChatExport.
RUN_EXPORT_FORMATS = {".md": "markdown", ".json": "json", ".html": "html"}
# Cuerpo HTTP admitido mientras se espera la exportación: el JSON y el HTML llevan las imágenes incrustadas.
RUN_EXPORT_MAX_BODY_BYTES = 64 * 1024 * 1024
# Marca que pasa start_server_run al hijo de una conversación interactiva cuando «Subagentes» está encendido.
ZEROCHAT_RUN_SUBAGENTS_ENV = "ZEROCHAT_RUN_SUBAGENTS"
# Nivel de razonamiento que pasa start_server_run al hijo de un chat en servidor.
ZEROCHAT_RUN_REASONING_ENV = "ZEROCHAT_RUN_REASONING"
# Aprobación explícita en el modal de la interfaz para que agy escriba en el proyecto sin regla W.
ZEROCHAT_RUN_CHAT_ENV = "ZEROCHAT_RUN_CHAT"
ZEROCHAT_RUN_PROJECT_WRITE_ENV = "ZEROCHAT_RUN_PROJECT_WRITE"
# Error que escribe el runner al interrumpirse sin resultado (p. ej. SIGTERM); stop_agent lo reconoce para marcar parada.
RUN_INTERRUPTED_ERROR = "El runner se cerró o la ejecución se interrumpió sin resultado."


# Procesos de ejecución (PID y huella de arranque) cuyo final espera un hilo, y los que ya terminaron: uno que lanzó
# otra instancia puede seguir figurando como vivo (zombi) hasta que lo recoge quien lo lanzó.
_EXIT_WATCHED: set[tuple[int, str | None]] = set()
# Por orden de final y con tope: uno de hace más de MAX_EXITED_RUNS finales ya lo recogió quien lo lanzó, y un PID
# reutilizado no engaña a run_process_alive porque lleva otra huella de arranque.
_EXITED: dict[tuple[int, str | None], None] = {}
MAX_EXITED_RUNS = 1024
_EXIT_LOCK = threading.Lock()


def _remember_exit(key: tuple[int, str | None]) -> None:
    """Anota el final de un proceso de ejecución, olvidando el más antiguo por encima de MAX_EXITED_RUNS (con _EXIT_LOCK)."""
    _EXITED[key] = None
    while len(_EXITED) > MAX_EXITED_RUNS:
        del _EXITED[next(iter(_EXITED))]


def run_process_alive(data: dict) -> bool:
    """Comprueba si el proceso de una ejecución sigue activo y corresponde al arranque original."""
    pid = data.get("pid")
    saved_start = data.get("pid_start")
    with _EXIT_LOCK:
        if (pid, saved_start) in _EXITED:
            return False
    if not _pid_alive(pid):
        return False
    if saved_start:
        current_start = _process_start_token(pid)
        if current_start is not None and current_start != saved_start:
            return False
    return True


def watch_run_exit(pid: int, pid_start: str | None, proc: subprocess.Popen | None = None) -> None:
    """
    Espera en un hilo, sin sondeo, a que termine el proceso de una ejecución y avisa del cambio del estado vivo: su
    final (completada, a la espera del usuario o con error) ya está en SQLite cuando termina. Con proc, el que lanzó
    este servidor (start_server_run), lo espera con Popen.wait y así lo recoge; si no, por su PID.
    """
    key = (pid, pid_start)
    with _EXIT_LOCK:
        if key in _EXIT_WATCHED or key in _EXITED:
            return
        _EXIT_WATCHED.add(key)

    def wait():
        if proc is not None:
            proc.wait()
            exited = True
        else:
            exited = wait_pid_exit(pid, None)
        if exited is None:
            return  # No se puede esperar: se queda en _EXIT_WATCHED para no reintentarlo.
        with _EXIT_LOCK:
            _EXIT_WATCHED.discard(key)
            _remember_exit(key)
        notify_live_change()

    threading.Thread(target=wait, name=f"run-exit-{pid}", daemon=True).start()


def write_run_state(session: RunSession) -> None:
    """Guarda atómicamente en SQLite el estado de la ejecución, si alguien la sigue (state_conversation_id)."""
    if not session.state_conversation_id:
        return
    now = int(time.time() * 1000)
    session.updated_at = now
    warnings = list(session.warnings)
    if session.warnings_omitted:
        warnings.append(f"… y {session.warnings_omitted} permiso(s) denegado(s) más")
    payload = {
        "run_id": session.run_id,
        "conversation_id": session.state_conversation_id,
        "pid": session.pid,
        "pid_start": session.pid_start,
        "started_at": session.started_at,
        "updated_at": session.updated_at,
        "status": session.status,
        "step_text": session.step_text,
        "pending": session.pending,
        "error": session.error,
        "finished_at": None if session.status == "running" else now,
        "result_text": session.result_text,
        "warnings": warnings,
        "usage": session.usage,
    }
    upsert_run_state(payload)


def discard_unstarted_run(session: RunSession | None) -> None:
    """Una ejecución que sale antes de lanzar su runner (sin Node, sin puerto...) no deja
    fila en runs: borra la suya (la de su run_id; la de otra ejecución de la conversación no se toca)."""
    if session is None or session.runner_started or not session.state_conversation_id:
        return
    try:
        row = get_run_state(session.state_conversation_id)
    except (ValueError, sqlite3.Error, OSError):
        return
    if row and row.get("run_id") == session.run_id:
        remove_run_state(session.state_conversation_id)


def remove_run_state(conversation_id: str | None) -> None:
    """Elimina de SQLite el estado de la ejecución de la conversación al cancelarla."""
    if not conversation_id:
        return
    try:
        delete_run_state(conversation_id)
    except ValueError:
        pass  # Un identificador no válido nunca tuvo estado guardado.
    except (sqlite3.Error, OSError) as err:
        log_event(f"[zerochat] No se pudo borrar el estado de la ejecución de '{conversation_id}': {err}", level="warning")


def list_server_runs(focus_conversation_id: str | None = None) -> tuple[list[dict], dict | None]:
    """
    Lee las ejecuciones en la tabla `runs` de SQLite. Si un proceso 'running' ya murió,
    lo marca como 'error'. Devuelve (runs, focus_run), donde runs es una lista ligera de las que no han
    terminado bien, ordenada por started_at, y focus_run es el detalle completo (también de una 'completed',
    con su respuesta y sus avisos) si coincide con focus_conversation_id.
    En un servidor de ejecución (--prompt o --conversation) devuelve ([], None) para que el propio
    worker no se bloquee ni omita el guardado de su conversación.
    """
    if RUN_SESSION is not None:
        return [], None
    entries = []
    clean_focus_id = focus_conversation_id.strip() if (isinstance(focus_conversation_id, str) and focus_conversation_id.strip()) else None

    for data in list_run_states():
        conv_id = data.get("conversation_id")
        if not conv_id or not isinstance(conv_id, str):
            continue

        status = data.get("status")
        if status == "running" and run_process_alive(data):
            watch_run_exit(data["pid"], data.get("pid_start"))
        elif status == "running":
            now = int(time.time() * 1000)
            status = "error"
            data["status"] = "error"
            data["error"] = "El proceso de ejecución terminó inesperadamente."
            data["updated_at"] = now
            data["finished_at"] = now
            # Aunque no se pueda guardar, el latido ya la entrega en error.
            try:
                upsert_run_state(data)
            except (sqlite3.Error, OSError) as err:
                log_event(f"[zerochat] No se pudo marcar en error la ejecución de '{conv_id}': {err}", level="warning")

        light = {
            "conversation_id": conv_id,
            "run_id": data.get("run_id"),
            "status": status
        }
        started_at = data.get("started_at", 0)
        entries.append((started_at, light, data))

    # Filas sin conversación de ejecuciones que ya no siguen (fallaron antes de guardarla): no son de nadie.
    try:
        orphans = set(delete_orphan_run_states())
    except (sqlite3.Error, OSError) as err:
        log_event(f"[zerochat] No se pudieron limpiar las ejecuciones sin conversación: {err}", level="warning")
        orphans = set()
    entries = [entry for entry in entries if entry[1]["conversation_id"] not in orphans]
    entries.sort(key=lambda item: item[0])
    # Las completadas solo interesan a quien sigue su conversación: el latido no las arrastra todas.
    runs = [item[1] for item in entries if item[1]["status"] != "completed"]

    focus_run = None
    if clean_focus_id:
        for _, _, full_data in entries:
            if full_data.get("conversation_id") == clean_focus_id:
                # La interfaz recarga la conversación grabada cuando cambia esta fecha (el runner graba cada paso).
                focus_run = {**full_data, "conversation_updated_at": _conversation_updated_at(clean_focus_id)}
                break

    return runs, focus_run


def _conversation_updated_at(conversation_id: str) -> int | None:
    try:
        return get_conversation_updated_at(conversation_id)
    except ValueError:
        return None


def _run_target(params: dict) -> tuple[str, dict, str, str]:
    """La conversación de la ejecución y el nombre de su perfil: el pedido o, si no, el de la conversación."""
    conv_id = params.get("conversation_id")
    if not isinstance(conv_id, str) or not conv_id.strip():
        raise ValueError("conversation_id requerido.")
    clean_conv_id = _validate_conversation_id(conv_id)
    conv = get_conversation(clean_conv_id)
    if conv is None:
        raise ValueError(f"Conversación '{clean_conv_id}' no encontrada.")
    # Una conversación de agente se reanuda con el perfil de su lanzamiento, no con el que pida la interfaz.
    launch = get_conversation_launch(clean_conv_id) if conv.get("agent") else None
    profile = (launch or {}).get("profile") or params.get("profile")
    if not isinstance(profile, str) or not profile.strip():
        conv_profile = conv.get("profileId")
        if not isinstance(conv_profile, str) or not conv_profile.strip():
            raise ValueError("profile requerido.")
        profile = conv_profile.strip()
    profile_entry = get_general_profile(profile) or get_general_profile_by_name(profile)
    if not profile_entry:
        raise ValueError(f"Perfil del servidor '{profile}' no encontrado.")
    return clean_conv_id, conv, profile_entry.get("name", profile.strip()), profile_entry.get("id", profile.strip())


def check_no_active_run(conv_id: str, own_run_id: str | None = None):
    """Una conversación solo tiene una ejecución en marcha. `own_run_id` es la del proceso que pregunta: el hijo que
    lanza zerochat/run/start ya está anotado con su run_id antes de arrancar y no se cuenta como otra."""
    existing = get_run_state(conv_id)
    if existing and existing.get("status") == "running" and existing.get("run_id") != own_run_id and run_process_alive(existing):
        raise ValueError(f"Ya hay una ejecución en marcha para la conversación '{conv_id}'.")


def running_run_count() -> int:
    """Ejecuciones en marcha con su proceso vivo en toda la máquina: las que cuenta MAX_CONCURRENT_RUNS."""
    return sum(1 for data in list_run_states() if data.get("status") == "running" and run_process_alive(data))


def check_run_capacity():
    """ValueError si ya hay MAX_CONCURRENT_RUNS ejecuciones vivas. Dos lanzamientos en el mismo instante pueden pasar
    uno de más, y una ejecución arrancada a mano (zerochat --prompt) no se frena, aunque cuenta."""
    if running_run_count() >= MAX_CONCURRENT_RUNS:
        raise ValueError(f"Too many runs in progress ({MAX_CONCURRENT_RUNS} at a time on this machine): "
                         "wait for one to finish before starting another.")


def _set_run_flag(env: dict[str, str], name: str, value: str | None) -> None:
    if value:
        env[name] = value
    else:
        env.pop(name, None)


def start_server_run(params: dict) -> dict:
    """Inicia una ejecución en segundo plano para una conversación, en su proyecto o, si no tiene, en la carpeta general."""
    if not isinstance(params, dict):
        raise ValueError("Parámetros no válidos.")
    clean_conv_id, conv, profile_name, profile_id = _run_target(params)
    check_no_active_run(clean_conv_id)
    check_run_capacity()

    prompt = params.get("prompt")
    if prompt is not None and not isinstance(prompt, str):
        raise ValueError("prompt debe ser una cadena o null.")

    tool_security = params.get("tool_security")
    if tool_security is not None and not isinstance(tool_security, dict):
        raise ValueError("tool_security debe ser un objeto o null.")
    subagents = params.get("subagents", False)
    if not isinstance(subagents, bool):
        raise ValueError("subagents debe ser true o false.")
    reasoning = params.get("reasoning")
    if reasoning is not None and (not isinstance(reasoning, str) or reasoning not in RUN_REASONING_LEVELS):
        raise ValueError(f"reasoning debe ser uno de: {', '.join(RUN_REASONING_LEVELS)}")
    allow_project_write = params.get("allow_project_write", False)
    if not isinstance(allow_project_write, bool):
        raise ValueError("allow_project_write debe ser true o false.")

    require_run_executable(profile_name, for_model=False)

    project = conv.get("project")
    if project and not Path(project).is_dir():
        raise ValueError(f"La carpeta del proyecto de la conversación ya no existe: {project}")
    run_cwd = Path(project) if project else get_no_project_dir()
    if isinstance(tool_security, dict):
        tool_decision = tool_security.get("tool_decision")
        raw_dec = tool_decision.get("decision") if isinstance(tool_decision, dict) else None
        dec_type = raw_dec.get("decision") if isinstance(raw_dec, dict) else raw_dec
        if dec_type == "allow_session":
            ACCESS_CONTROLLER.apply_tool_decision(tool_decision, SecurityContext(run_cwd))

    run_id = secrets.token_urlsafe(24)
    cmd = [sys.executable, str(Path(__file__).resolve()), "--conversation", clean_conv_id, f"--profile={profile_name}"]
    if prompt:
        cmd.append(f"--prompt={prompt}")

    env = dict(os.environ)
    env["ZEROCHAT_RUN_ID"] = run_id
    if tool_security:
        env["ZEROCHAT_RUN_SECURITY"] = json.dumps(tool_security, ensure_ascii=False)
    is_chat = not conv.get("agent")
    env[ZEROCHAT_RUN_CHAT_ENV] = "1"
    _set_run_flag(env, ZEROCHAT_RUN_SUBAGENTS_ENV, "1" if subagents and is_chat else None)
    _set_run_flag(env, ZEROCHAT_RUN_REASONING_ENV, reasoning if reasoning and is_chat else None)
    _set_run_flag(env, ZEROCHAT_RUN_PROJECT_WRITE_ENV, "1" if allow_project_write else None)

    now = int(time.time() * 1000)
    mark_conversation_server_run(clean_conv_id, profile_id, reasoning if reasoning and is_chat else None)

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=DETECTED_OS != "windows" and hasattr(os, "setsid"),
        env=env,
        cwd=str(run_cwd)
    )

    payload = {
        "run_id": run_id,
        "conversation_id": clean_conv_id,
        "pid": proc.pid,
        "pid_start": _process_start_token(proc.pid),
        "started_at": now,
        "updated_at": now,
        "status": "running",
        "step_text": "",
        "pending": None,
        "error": None
    }
    upsert_run_state(payload)
    watch_run_exit(proc.pid, payload["pid_start"], proc)

    return {"ok": True, "run_id": run_id, "conversation_id": clean_conv_id, "status": "running"}


def launch_run_file(request: dict, cwd: Path) -> dict:
    """
    Lanza `zerochat --run-file -` con la petición ya validada (con su conversation_id) en la carpeta cwd, separado de
    este proceso: no es un comando de run_command, así que sigue aunque esta ejecución termine. Su fila de runs queda
    en marcha con el run_id que recibe en ZEROCHAT_RUN_ID antes de que arranque. ValueError si no se puede lanzar.
    """
    conv_id = request["conversation_id"]
    # Antes de lanzar nada: una petición que no se puede escribir no deja un proceso esperando ni una fila en marcha.
    data = run_request_bytes(request)
    check_no_active_run(conv_id)
    check_run_capacity()
    effective_profile, _, _, _ = resolve_run_profiles(request.get("profile"), request.get("fallbackProfile"), for_model=True)
    require_run_executable(effective_profile, for_model=True)
    run_id = secrets.token_urlsafe(24)
    env = {key: value for key, value in os.environ.items() if key != "ZEROCHAT_ACP_TOOLS" and not key.startswith("ZEROCHAT_RUN_")}
    env["ZEROCHAT_RUN_ID"] = run_id
    proc = subprocess.Popen(
        [sys.executable, str(Path(__file__).resolve()), "--run-file", "-"],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=DETECTED_OS != "windows" and hasattr(os, "setsid"),
        env=env,
        cwd=str(cwd),
    )
    now = int(time.time() * 1000)
    payload = {"run_id": run_id, "conversation_id": conv_id, "pid": proc.pid, "pid_start": _process_start_token(proc.pid),
               "started_at": now, "updated_at": now, "status": "running", "step_text": "", "pending": None, "error": None}
    upsert_run_state(payload)
    watch_run_exit(proc.pid, payload["pid_start"], proc)

    def write_request():
        # Hasta RUN_FILE_MAX_BYTES no caben en la tubería: la escritura espera a que el hijo lea, fuera de este hilo.
        try:
            if proc.stdin is not None:
                proc.stdin.write(data)
                proc.stdin.close()
        except OSError:
            pass  # Si el proceso ya terminó, su final queda en su fila (watch_run_exit) como el de cualquier ejecución.

    threading.Thread(target=write_request, name=f"run-file-stdin-{proc.pid}", daemon=True).start()
    return {"run_id": run_id, "pid": proc.pid}


def cancel_server_run(conversation_id: str) -> dict:
    """Cancela una ejecución en segundo plano: termina el proceso si sigue en marcha y elimina su estado."""
    if not isinstance(conversation_id, str) or not conversation_id.strip():
        raise ValueError("conversation_id requerido.")
    clean_conv_id = _validate_conversation_id(conversation_id)
    data = get_run_state(clean_conv_id)
    if data:
        if data.get("status") == "running" and run_process_alive(data):
            _kill_process_tree(data.get("pid"), grace_seconds=0.05)
        remove_run_state(clean_conv_id)
    return {"cancelled": True}


def _approved_call(tool_security) -> tuple[str, dict] | None:
    """(nombre, argumentos) de tool_decision, la llamada que la persona aprobó al reanudar; None sin aprobación."""
    decision = tool_security.get("tool_decision") if isinstance(tool_security, dict) else None
    if not isinstance(decision, dict):
        return None
    tool_name, args, choice = decision.get("toolName"), decision.get("args"), decision.get("decision")
    choice = choice.get("decision") if isinstance(choice, dict) else choice
    if not isinstance(tool_name, str) or not tool_name or not isinstance(args, dict) or choice not in AUTHORIZE_DECISIONS:
        return None
    return tool_name, args


# Entradas que recuerda un controlador de cada clase: pasado el tope, se olvidan las más antiguas.
CONTROLLER_MEMORY_MAX = 1000


def _remember(entries: dict, key, value) -> None:
    entries.pop(key, None)
    entries[key] = value
    while len(entries) > CONTROLLER_MEMORY_MAX:
        del entries[next(iter(entries))]


class ControllerState:
    """Lo que un controlador recuerda mientras vive: las conversaciones que lanzó con launch_agent
    ({id: {agent, project, run_id, updatedAt}}), que check_agents ve desde el lanzamiento, antes de que el agente las
    guarde, y las respuestas finales ya entregadas, por (conversación, run_id) -> (result_chars, partial), que el
    listado no repite ni relee en conversaciones cortadas. Lo tiene cada ejecución y cada conversación del servidor de
    la interfaz, que lo comparte entre los hilos de sus peticiones: se lee y se cambia con estos métodos, bajo su cerrojo."""
    def __init__(self):
        self.controller_lock = threading.Lock()
        self.launched_agents: dict[str, dict] = {}
        self.delivered_results: dict[tuple[str, str], tuple[int, bool]] = {}

    def remember_launch(self, conv_id: str, meta: dict) -> None:
        with self.controller_lock:
            _remember(self.launched_agents, conv_id, meta)

    def launched(self) -> dict[str, dict]:
        """Copia de las conversaciones lanzadas, para recorrerla sin el cerrojo."""
        with self.controller_lock:
            return dict(self.launched_agents)

    def delivered(self, key: tuple[str, str]) -> tuple[int, bool] | None:
        with self.controller_lock:
            return self.delivered_results.get(key)

    def mark_delivered(self, key: tuple[str, str], value: tuple[int, bool]) -> None:
        with self.controller_lock:
            _remember(self.delivered_results, key, value)

    def forget(self, conv_id: str) -> None:
        """Olvida una conversación borrada: si no, check_agents la seguiría mostrando como lanzada y sin guardar."""
        with self.controller_lock:
            self.launched_agents.pop(conv_id, None)
            for key in [key for key in self.delivered_results if key[0] == conv_id]:
                del self.delivered_results[key]


# El del servidor de la interfaz, que es de un solo usuario: uno para todas sus conversaciones y pestañas, en memoria
# hasta que el servidor se cierra, como el de una ejecución.
INTERFACE_CONTROLLER = ControllerState()


def forget_conversations(conversation_ids) -> None:
    """Olvida en los controladores de este proceso (el de la interfaz y el de su ejecución) conversaciones que se van
    a borrar: si no, check_agents las seguiría mostrando como lanzadas y sin guardar."""
    session = current_run_session()
    controllers = (INTERFACE_CONTROLLER, session) if session is not None else (INTERFACE_CONTROLLER,)
    for conversation_id in conversation_ids:
        for controller in controllers:
            controller.forget(conversation_id)


class RunSession(ControllerState):
    """Estado de la ejecución: prompt, opciones, último progreso, exportación, resultado y motivo de un final sin él."""
    def __init__(self, prompt: str | None = None, profile: str | None = None, export_path: Path | None = None,
                 conversation_id: str | None = None, run_id: str | None = None,
                 tool_security: dict | None = None, profile_data: dict | None = None,
                 new_conversation_id: str | None = None, system_data_prompt: str | None = None,
                 max_steps: int | None = None, max_tokens: int | None = None, timeout_seconds: int | None = None, project_mode: bool | None = None,
                 agent: str | None = None, launch: dict | None = None, controller: bool = False,
                 track_run: bool = False, reasoning: str | None = None, subagents: bool = False, browser_session: str | None = None,
                 fallback_profile: str | None = None, reasoning_explicit: bool | None = None,
                 persist_state: bool = True, allow_project_write: bool = False, describe_images: dict | None = None,
                 semaphore: str | None = None, semaphore_timeout_seconds: int | None = None,
                 notify: str = "never"):
        super().__init__()
        env_run_id = os.environ.get("ZEROCHAT_RUN_ID", "").strip()
        self.run_id = run_id.strip() if (run_id and isinstance(run_id, str) and run_id.strip()) else (env_run_id or secrets.token_urlsafe(24))
        self.conversation_id = conversation_id
        # Sin --conversation, la conversación nueva que guarda la ejecución: la de --run-file o, si no, una que elige el
        # servidor (mismo formato que createId('session')). A ella se ata la credencial del runner, que no puede escribir
        # en ninguna otra.
        self.new_conversation_id = None if conversation_id else (new_conversation_id or f"session_{uuid.uuid4()}")
        # Conversación cuyo estado se guarda en la tabla runs: la que indicó quien lanzó la ejecución (--conversation o
        # --run-file), o cualquier ejecución con agent / --run-file aunque cree id nuevo; un --prompt suelto no deja fila.
        # Un proceso auxiliar (acp_tools) pasa persist_state=False para no pisar la fila de la ejecución padre.
        self.state_conversation_id = (
            (conversation_id or new_conversation_id or (self.new_conversation_id if (agent or track_run) else None))
            if persist_state else None
        )
        self.prompt = prompt
        # systemDataPrompt de --run-file: sustituye al del proyecto solo en esta ejecución (run_project_environment).
        self.system_data_prompt = system_data_prompt
        self.is_agent_run = bool(agent or track_run)
        # agent de --run-file: marca la conversación nueva como de ese agente (run_conversation_meta).
        self.agent = agent
        # Petición de lanzamiento de un agente (--run-file): finish_run la guarda en su conversación.
        self.launch = launch
        # Controladora: la de controller: true de --run-file o la de un chat lanzado en segundo plano con «Subagentes»
        # (nunca la de un agente). Publica y autoriza las herramientas del controlador solo en esta ejecución.
        self.controller = bool(controller or (subagents and not agent and not track_run))
        # browserSession de --run-file: sesión nombrada de Playwright (--user-data-dir por proyecto y motor).
        self.browser_session = browser_session
        # semaphore y semaphoreTimeout de --run-file: semáforo nombrado en ~/zerochat/locks/ y su plazo máximo de espera.
        self.semaphore = semaphore
        self.semaphore_timeout_seconds = semaphore_timeout_seconds
        # notify de --run-file: never | attention | always (aviso determinista por ntfy al terminar la ejecución).
        self.notify = notify or "never"
        # projectMode de --run-file: si el runner inyecta las normas y el estado del proyecto; None (--prompt y
        # --conversation) deja el modo proyecto por defecto del runner.
        self.project_mode = project_mode
        # reasoning de --run-file (o de su lanzamiento al continuarla): el runner lo aplica tras activar el perfil;
        # None (--prompt, --conversation de un chat) deja el del perfil. Un perfil agy-cli solo sustituye el sufijo
        # de nivel cuando el reasoning se pidió de forma explícita.
        self.reasoning = reasoning
        self.reasoning_explicit = (reasoning is not None) if reasoning_explicit is None else bool(reasoning_explicit)
        # Límites de --run-file: pasos y tokens los aplica el bucle del runner y el de tiempo, run_supervisor.
        self.max_steps = max_steps
        self.max_tokens = max_tokens
        self.timeout_seconds = timeout_seconds
        self.started_monotonic = time.monotonic()
        # Perfil (nombre o id) que la interfaz usa solo en esta ejecución; por defecto, local del servidor.
        self.profile = profile
        self.profile_data = profile_data
        # Perfil de respaldo de --run-file (nombre) y el que la ejecución usa de verdad: el principal salvo que el turno
        # no llegue a su modelo y se repita con el de respaldo (take_fallback). La conversación queda con el id del usado
        # en profileId (used_profile_id).
        self.fallback_profile = fallback_profile
        self.used_profile = profile
        self.allow_project_write = bool(allow_project_write)
        # describeImages de --run-file con sus topes de tamaño: el runner describe las imágenes de esa rama, y solo de
        # ella, con zerochat/run/rag/* en lugar de hacer un turno de chat.
        self.describe_images = describe_images
        # Fichero donde se escribe la conversación exportada (formato por su extensión); None, sin exportar.
        self.export_path = export_path
        self.exported = False
        self.export_error: str | None = None
        if tool_security is not None:
            self.tool_security = tool_security
        elif os.environ.get("ZEROCHAT_RUN_SECURITY"):
            try:
                self.tool_security = json.loads(os.environ["ZEROCHAT_RUN_SECURITY"])
            except (json.JSONDecodeError, TypeError):
                self.tool_security = None
        else:
            self.tool_security = None
        self._approved_call = _approved_call(self.tool_security)
        self.lock = threading.Lock()
        self.prompt_delivered = False
        self.result: dict | None = None
        self.stop_reason: str | None = None
        self.finished = threading.Event()
        self._wake: threading.Event | None = None
        self.pid = os.getpid()
        self.pid_start = _process_start_token(self.pid)
        self.started_at = int(time.time() * 1000)
        self.updated_at = self.started_at
        self.status = "running"
        self.step_text = ""
        self.pending: dict | None = None
        self.error: str | None = None
        # Tipo del fallo (RUN_ERROR_MODEL_UNAVAILABLE) o None: decide si se pasa al perfil de respaldo.
        self.error_kind: str | None = None
        self.result_text: str | None = None
        self.warnings: list[str] = []
        self.warnings_omitted = 0
        # Tokens acumulados que informa el runner (zerochat/run/usage); None hasta su primera llamada al modelo.
        self.usage: dict | None = None
        self.runner_token: str | None = None
        # Si llegó a lanzarse el runner de Node: antes de eso, salir no deja fila (discard_unstarted_run).
        self.runner_started = False
        write_run_state(self)

    def set_wake_event(self, event: threading.Event | None) -> None:
        """Asocia un evento compartido al que despertar cuando llegue el resultado."""
        with self.lock:
            self._wake = event
            if event is not None and self.finished.is_set():
                event.set()

    def add_warning(self, text: str, label: str = "Permiso denegado") -> None:
        """Anota un aviso (por defecto, un permiso denegado): en la fila de runs, para quien sigue la ejecución, y en
        stderr, para una persona."""
        console_error(timestamp_message(f"[run] {label}: {text}"))
        with self.lock:
            if len(self.warnings) < RUN_WARNINGS_MAX:
                self.warnings.append(_capped(text, RUN_PROGRESS_TEXT_MAX))
            else:
                self.warnings_omitted += 1
            write_run_state(self)

    def reach_limit(self, message: str) -> bool:
        """Termina la ejecución en un límite, si no tenía ya resultado; despierta a quien la espera."""
        with self.lock:
            if self.result is not None:
                return False
            self.result = {"limit": message}
            self.status = "limit"
            self.error = message
            write_run_state(self)
        self.signal_finished()
        return True

    def _finish(self, result: dict, status: str, **fields) -> bool:
        """Fija el resultado de la ejecución, si no tenía ya uno, y despierta a quien la espera."""
        with self.lock:
            if self.result is not None:
                return False
            self.result = result
            self.status = status
            for name, value in fields.items():
                setattr(self, name, value)
            write_run_state(self)
        self.signal_finished()
        return True

    def complete(self, text: str) -> bool:
        return self._finish({"text": text}, "completed", result_text=text)

    def fail(self, error: str, kind: str | None = None) -> bool:
        return self._finish({"error": error}, "error", error=error, error_kind=kind)

    def pause(self, needs_input: dict) -> bool:
        """Termina la ejecución a la espera de la persona (ask_user o tool_approval)."""
        return self._finish({"needs_input": needs_input}, "needs_input", pending=needs_input)

    def set_step(self, text: str) -> None:
        with self.lock:
            self.step_text = _capped(text, RUN_PROGRESS_TEXT_MAX)
            write_run_state(self)

    def signal_finished(self) -> None:
        """Marca la ejecución como terminada y despierta a quien la espera con set_wake_event."""
        self.finished.set()
        with self.lock:
            wake = self._wake
        if wake is not None:
            wake.set()

    def approved_call(self) -> tuple[str, dict] | None:
        """La llamada que la persona aprobó al reanudar y que aún no se ha consumido, si la hay."""
        with self.lock:
            return self._approved_call

    def take_approved_call(self, tool_name: str, args: dict) -> bool:
        """Si es la llamada que la persona aprobó en la tarjeta pausada (mismo nombre y argumentos), la consume:
        su reto lo contesta este servidor, una sola vez, porque la credencial del runner no puede resolver retos."""
        with self.lock:
            if self._approved_call is None or self._approved_call != (tool_name, args):
                return False
            self._approved_call = None
            return True


RUN_SESSION: RunSession | None = None


def set_run_session(session: RunSession | None):
    """Fija la ejecución desatendida de este proceso (None si atiende a la interfaz)."""
    global RUN_SESSION
    RUN_SESSION = session


def current_run_session() -> RunSession | None:
    """Ejecución desatendida de este proceso, o None si atiende a la interfaz."""
    return RUN_SESSION


def run_project_environment(env: dict) -> dict:
    """El entorno del proyecto que recibe la interfaz, sin escribir nada en SQLite: en una ejecución, con su
    systemDataPrompt propio en lugar del guardado."""
    session = RUN_SESSION
    if session is None or session.system_data_prompt is None:
        return env
    return {**env, "systemDataPrompt": session.system_data_prompt}


def used_profile_id(session: RunSession) -> str | None:
    """Id del perfil que la ejecución usa de verdad (el de respaldo tras take_fallback): el `profileId` que se guarda en su
    conversación, siempre id y nunca nombre, porque la interfaz lo busca por id. None si el perfil no está en el servidor."""
    return (session.profile_data or {}).get("id")


def run_conversation_meta(session_meta, session: RunSession | None = None):
    """La cabecera de una conversación que se guarda en una ejecución: añade `agent` a la nueva y, si tiene `launch`
    (--run-file con agente, nueva o continuada), incluye `launch`, `serverRun` y `profileId` (el id del perfil usado)
    desde el primer guardado."""
    session = RUN_SESSION if session is None else session
    if session is None or not isinstance(session_meta, dict):
        return session_meta
    target_id = session.conversation_id or session.new_conversation_id
    if not target_id or session_meta.get("id") != target_id:
        return session_meta
    patched = dict(session_meta)
    if session.agent and session_meta.get("id") == session.new_conversation_id:
        patched["agent"] = session.agent
    if session.launch:
        patched["launch"] = session.launch
        patched["serverRun"] = True
        profile_id = used_profile_id(session)
        if profile_id:
            patched["profileId"] = profile_id
    return patched


def _rpc_start(params: dict, _ctx: SecurityContext, session: RunSession | None) -> RpcOutcome:
    if session is not None:
        return rpc_error(METHOD_NOT_FOUND, "No disponible dentro de un proceso de ejecución.")
    try:
        return rpc_result(start_server_run(params))
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except OSError as exc:
        return rpc_error(INTERNAL_ERROR, f"Error al iniciar ejecución en servidor: {exc}", str(exc))


def _rpc_cancel(params: dict, ctx: SecurityContext, session: RunSession | None) -> RpcOutcome:
    if session is not None:
        return rpc_error(METHOD_NOT_FOUND, "No disponible dentro de un proceso de ejecución.")
    try:
        return rpc_result(cancel_server_run(params.get("conversation_id")))
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except OSError as exc:
        return rpc_error(INTERNAL_ERROR, f"Error al cancelar ejecución en servidor: {exc}", str(exc))


def _rpc_prompt(params: dict, session: RunSession) -> RpcOutcome:
    with session.lock:
        if session.prompt_delivered:
            return rpc_error(INVALID_PARAMS, "El prompt ya se entregó.")
        session.prompt_delivered = True
    export_format = RUN_EXPORT_FORMATS[session.export_path.suffix.lower()] if session.export_path else None
    # tool_security lo aplica este servidor: las políticas (reset_session_authorizations) y la llamada aprobada en la
    # tarjeta pausada (take_approved_call), así que el runner no recibe nada de él.
    return rpc_result({"prompt": session.prompt, "conversation_id": session.conversation_id,
                       "new_conversation_id": session.new_conversation_id, "profile": session.profile,
                       "profile_data": session.profile_data,
                       # Para switch_model, que busca por nombre: el runner no puede listar los perfiles con su credencial.
                       # El listado no lleva API keys; la del que active la pide con zerochat/run/profile.
                       "profiles": list_general_profiles(),
                       "export": export_format, "max_steps": session.max_steps, "max_tokens": session.max_tokens, "project_mode": session.project_mode,
                       "reasoning": session.reasoning, "subagents": session.controller,
                       "is_agent_run": session.is_agent_run, "system_prompt": session.system_data_prompt,
                       "describe_images": session.describe_images})


def take_fallback(session: RunSession) -> bool:
    """Si el turno no llegó al modelo (RUN_ERROR_MODEL_UNAVAILABLE) y la ejecución tiene perfil de respaldo sin usar,
    prepara la sesión para repetirlo con él, una sola vez, por su motor (runner de Node o agente CLI): el perfil pasa a
    ser el usado y el aviso queda en la fila de runs. Si el intento fallido ya guardó el mensaje del usuario, el de
    respaldo continúa esa conversación en lugar de añadirlo otra vez."""
    with session.lock:
        if (session.error_kind != RUN_ERROR_MODEL_UNAVAILABLE or not session.fallback_profile
                or session.used_profile == session.fallback_profile):
            return False
        failed_profile, reason = session.used_profile, session.error
    match = get_general_profile_by_name(session.fallback_profile)
    profile_data = get_general_profile_with_key(match["id"]) if match else None
    if profile_data is None:
        return False
    target = session.conversation_id or session.new_conversation_id
    stored = get_conversation(target) if target else None
    history = stored.get("history") if isinstance(stored, dict) else None
    saved_turn = bool(history) and history[-1].get("role") == "user"
    with session.lock:
        session.profile = session.used_profile = profile_data["name"]
        session.profile_data = profile_data
        if saved_turn:
            session.prompt = None
            session.conversation_id = target
        session.result = session.error = session.error_kind = session.result_text = session.pending = session.stop_reason = None
        session.status = "running"
        session.step_text = ""
        session.prompt_delivered = False
        session.finished.clear()
        write_run_state(session)
    session.add_warning(f"El perfil {failed_profile} no llegó a su modelo ({reason}): se repite el turno con el de "
                        f"respaldo {profile_data['name']}", label="Aviso")
    return True


def _rpc_profile(params: dict, session: RunSession) -> RpcOutcome:
    """Un perfil del servidor con su API key, para el runner que lo activa con switch_model; queda en el registro."""
    profile_id = params.get("id")
    profile = get_general_profile_with_key(profile_id) if isinstance(profile_id, str) else None
    if profile is None:
        return rpc_error(INVALID_PARAMS, "Perfil del servidor no encontrado.")
    log_event(f"[run] Se entrega al runner el perfil {profile['name']} con su clave")
    return rpc_result({"profile": profile})


def _capped(text: str, limit: int) -> str:
    return text[:limit] + ("…" if len(text) > limit else "")


def _rpc_progress(params: dict, session: RunSession) -> RpcOutcome:
    kind = params.get("kind")
    text = params.get("text", "")
    if not isinstance(kind, str) or not RUN_PROGRESS_KIND_PATTERN.fullmatch(kind) or not isinstance(text, str):
        return rpc_error(INVALID_PARAMS, "Progreso no válido.")
    # Un aviso del runner va a los avisos de la ejecución, no al paso.
    if kind == "warning":
        session.add_warning(text, label="Aviso")
        return rpc_result({"ok": True})
    truncated_step = _capped(text, RUN_PROGRESS_TEXT_MAX)
    log_event(f"[run] {kind}{': ' + truncated_step if truncated_step else ''}")
    with session.lock:
        session.step_text = truncated_step
        write_run_state(session)
    return rpc_result({"ok": True})


def _rpc_usage(params: dict, session: RunSession) -> RpcOutcome:
    """Tokens acumulados de la ejecución hasta su último paso: el runner los manda tras cada llamada al modelo, así
    que quedan en la fila aunque la ejecución se corte por tiempo o muera."""
    usage = {key: params.get(key) for key in RUN_USAGE_COUNTERS}
    estimated = params.get("estimated")
    if any(isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= RUN_USAGE_MAX
           for value in usage.values()) or not isinstance(estimated, bool):
        return rpc_error(INVALID_PARAMS, "Consumo no válido.")
    with session.lock:
        session.usage = {**usage, "estimated": estimated}
        write_run_state(session)
    return rpc_result({"ok": True})


def _rpc_export(params: dict, session: RunSession) -> RpcOutcome:
    content = params.get("content")
    if session.export_path is None or not isinstance(content, str):
        return rpc_error(INVALID_PARAMS, "Exportación no pedida o sin contenido.")
    with session.lock:
        if session.exported:
            return rpc_error(INVALID_PARAMS, "La exportación ya se recibió.")
        try:
            session.export_path.write_text(content, encoding="utf-8")
        except OSError as exc:
            session.export_error = f"No se pudo escribir {session.export_path}: {exc}"
            return rpc_error(INTERNAL_ERROR, session.export_error)
        session.exported = True
    log_event(f"[run] Conversación exportada en {session.export_path}")
    return rpc_result({"ok": True})


def _rpc_result(params: dict, session: RunSession) -> RpcOutcome:
    text = params.get("text")
    error = params.get("error")
    error_kind = params.get("error_kind")
    if error_kind is not None and (error_kind != RUN_ERROR_MODEL_UNAVAILABLE or error is None):
        return rpc_error(INVALID_PARAMS, f"error_kind solo puede ser {RUN_ERROR_MODEL_UNAVAILABLE}, junto a error.")
    needs_input = params.get("needs_input")
    is_text = isinstance(text, str) and error is None and needs_input is None
    is_error = isinstance(error, str) and bool(error) and text is None and needs_input is None
    limit = params.get("limit")
    is_needs_input = (isinstance(needs_input, dict) and needs_input.get("kind") in RUN_NEEDS_INPUT_KINDS
                      and isinstance(needs_input.get("text"), str) and text is None and error is None)
    # Los límites que ve el runner son pasos y tokens; el de tiempo lo aplica este servidor.
    limit_message = None
    if text is None and error is None and needs_input is None:
        if limit == "steps" and session.max_steps is not None:
            limit_message = f"Límite de {session.max_steps} pasos alcanzado."
        elif limit == "tokens" and session.max_tokens is not None:
            limit_message = f"Límite de {session.max_tokens} tokens alcanzado."
    if limit is not None and limit_message is None:
        return rpc_error(INVALID_PARAMS, "limit solo puede ser steps con maxSteps o tokens con maxTokens.")
    if limit_message is not None:
        if not session.reach_limit(limit_message):
            return rpc_error(INVALID_PARAMS, "El resultado ya se recibió.")
        return rpc_result({"ok": True})
    if not (is_text or is_error or is_needs_input):
        return rpc_error(INVALID_PARAMS, "El resultado lleva text, error, needs_input con kind y text, o limit.")
    recorded = session.complete(text) if is_text else session.pause(needs_input) if is_needs_input else session.fail(error, error_kind)
    if not recorded:
        return rpc_error(INVALID_PARAMS, "El resultado ya se recibió.")
    return rpc_result({"ok": True})


def _describe_branch(session: RunSession) -> str:
    """La rama de describeImages: el runner nunca elige otra."""
    if not session.describe_images:
        raise ValueError("Esta ejecución no describe imágenes.")
    return session.describe_images["describeImages"]


def _rpc_rag(handler):
    """Un método zerochat/run/rag/* sobre la rama de la ejecución, con los errores de la base como parámetros no válidos."""
    def call(params: dict, session: RunSession) -> RpcOutcome:
        try:
            return rpc_result(handler(_describe_branch(session), params))
        except ValueError as exc:
            return rpc_error(INVALID_PARAMS, str(exc))
        except (sqlite3.Error, OSError) as exc:
            return rpc_error(INTERNAL_ERROR, f"Error en la base de conocimiento: {exc}", str(exc))
    return call


def _rag_pending(branch_id: str, params: dict) -> dict:
    return {**rag_pending_images(branch_id, params.get("after", 0)), "stats": rag_image_stats(branch_id)}


# La interfaz del servidor principal lanza y detiene ejecuciones; la de una ejecución (con su run_id) le
# pide el prompt e informa del progreso, la exportación y el resultado.
RUN_CONTROL_METHODS = {"zerochat/run/start": _rpc_start, "zerochat/run/cancel": _rpc_cancel}
RUN_SESSION_METHODS = {
    "zerochat/run/prompt": _rpc_prompt,
    "zerochat/run/profile": _rpc_profile,
    "zerochat/run/progress": _rpc_progress,
    "zerochat/run/usage": _rpc_usage,
    "zerochat/run/export": _rpc_export,
    "zerochat/run/result": _rpc_result,
    # Las de una ejecución describeImages: imágenes pendientes con el recuento de la rama, una imagen con su contexto y
    # guardar su descripción.
    "zerochat/run/rag/pending": _rpc_rag(_rag_pending),
    "zerochat/run/rag/image": _rpc_rag(lambda branch_id, p: rag_image_for_description(branch_id, p.get("documentId"), p.get("imageId"))),
    "zerochat/run/rag/describe": _rpc_rag(lambda branch_id, p: rag_describe_image(
        branch_id, p.get("documentId"), p.get("imageId"), p.get("text"), p.get("model"))),
}


def dispatch_run(method: str, params: dict, ctx: SecurityContext) -> RpcOutcome:
    """Métodos zerochat/run/*: el control de ejecuciones y los de la interfaz abierta por el modo ejecución."""
    params = params if isinstance(params, dict) else {}
    session = RUN_SESSION
    if method in RUN_CONTROL_METHODS:
        return RUN_CONTROL_METHODS[method](params, ctx, session)
    if session is None:
        return rpc_error(METHOD_NOT_FOUND, "El servidor no está en modo ejecución.")
    run_id = params.get("run_id")
    if not isinstance(run_id, str) or not hmac.compare_digest(run_id, session.run_id):
        return rpc_error(INVALID_PARAMS, "run_id no válido.")
    return dispatch_table(RUN_SESSION_METHODS, method, params, session)


def run_error(message: str):
    """Motivo de un final sin respuesta: va a stderr aunque el registro esté desactivado (--log off)."""
    session = RUN_SESSION
    if session is not None and session.result is None:
        with session.lock:
            session.status = "error"
            session.error = message
            write_run_state(session)
    console_error(timestamp_message(f"[run] {message}"))


def announce_run_conversation(session: RunSession):
    """
    Con --run-file, una línea en stderr (también con --log off) con la conversación de la ejecución, para que un
    orquestador de shell la siga sin HTTP: `[run] conversation_id=<id> new=<true|false>`, nueva si no existía.
    """
    console_error(f"[run] conversation_id={session.conversation_id or session.new_conversation_id} "
                  f"new={'false' if session.conversation_id else 'true'}")


def run_outcome(session: RunSession) -> tuple[int, str | None]:
    """
    Código de salida y texto para stdout: la respuesta final o, si se pausó, lo que espera del usuario; el motivo de un
    fallo va a stderr. Una exportación pedida que no se escribió convierte un final correcto en error sin quitar la respuesta.
    """
    if session.export_path and not session.exported:
        run_error(session.export_error or f"La interfaz no envió la conversación para {session.export_path}.")
    if session.result is None:
        run_error(session.stop_reason or session.error or RUN_INTERRUPTED_ERROR)
        return RUN_EXIT_NO_RESULT, None
    if "limit" in session.result:
        console_error(timestamp_message(f"[run] {session.result['limit']} Lo hecho queda grabado en la conversación."))
        return RUN_EXIT_LIMIT, None
    if "error" in session.result:
        run_error(f"Error de generación: {session.result['error']}")
        return RUN_EXIT_ERROR, None
    if "needs_input" in session.result:
        pending = session.result["needs_input"]
        console_error(timestamp_message("[run] Ejecución pausada a la espera del usuario."))
        if pending["kind"] == "tool_approval":
            return RUN_EXIT_NEEDS_INPUT, f"Pendiente de aprobar la herramienta {pending['text']}."
        return RUN_EXIT_NEEDS_INPUT, pending["text"]
    log_event("[run] Ejecución terminada.")
    if session.export_path and not session.exported:
        return RUN_EXIT_ERROR, session.result["text"]
    return RUN_EXIT_DONE, session.result["text"]
