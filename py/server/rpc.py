"""Métodos JSON-RPC del servidor local: una tabla por método exacto y otra por grupo (prefijo).

Cada método vive junto a su dominio (storage/rpc.py, tools/jobs_rpc.py, run_mode/state.py…); aquí solo se
decide quién atiende cada uno.
"""

from __future__ import annotations

from pathlib import Path
import shutil

from auth.login import LoginError, login
from browser.config import (
    PLAYWRIGHT_SERVER_ID,
    active_browser_session,
    browser_project_changes,
    delete_project_browser_sessions,
    project_browser_sessions_dir,
    relocate_project_browser_sessions,
    set_active_browser_session,
)
from browser.rpc import dispatch_browser
from core.environment import DETECTED_OS, get_no_project_dir
from core.rpc import INTERNAL_ERROR, INVALID_PARAMS, RpcOutcome, parse_nonneg_int, rpc_error, rpc_not_supported, rpc_result
from core.version import VERSION
from mcp.manager import GLOBAL_MCP_MANAGER, project_mcp_servers
from mcp.rpc import SERVER_CONTROL_METHODS, dispatch_server_control
from rag.rpc import dispatch_rag
from run_mode.acp import AcpError
from run_mode.acp_run import list_cli_models
from run_mode.state import current_run_session, dispatch_run, forget_conversations, run_project_environment
from security.context import SecurityContext, normalize_directory_path
from security.controller import ACCESS_CONTROLLER
from security.rules import relativize_directory_rule
from server.state import live_state, wait_live_state
from server.tool_calls import call_tool, dispatch_security
from storage.db import (
    delete_project_secret,
    delete_project_storage,
    get_project_environment,
    has_nested_project_data,
    list_project_secret_names,
    relocate_project_storage,
    save_project_environment,
    save_project_secret,
)
from storage.rpc import dispatch_blobs, dispatch_conversations, dispatch_profiles
from tools.diff import generate_file_diff
from tools.filesystem import (
    browse_directories,
    create_project_directory,
    read_project_context,
    resolve_project_directory,
    validate_deletable_project_dir,
)
from tools.instructions import get_effective_instructions
from tools.jobs import JOBS
from tools.jobs_rpc import dispatch_jobs
from tools.knowledge import KNOWLEDGE_TOOLS, active_knowledge_branches
from tools.project_files import dispatch_files
from tools.registry import CONTROLLER_TOOL_DEFINITIONS, LOCAL_TOOLS_DEFINITIONS
from tools.sandbox import execute_js_sandbox
from tools.skills import catalog_entries, discover_skills
from web.fetch import fetch_web_resource
from web.notify import get_notify_settings, save_notify_settings, send_ntfy


def _local_tools() -> list[dict]:
    """Las herramientas locales y las del controlador, en el servidor de la interfaz o en una ejecución controladora,
    marcadas con metadata.controller: la interfaz solo las ofrece al modelo con «Subagentes» encendido. Las de la
    base de conocimiento llevan metadata.knowledge: solo se ofrecen con ramas del servidor activas en el proyecto."""
    session = current_run_session()
    extra = CONTROLLER_TOOL_DEFINITIONS if session is None or session.controller else ()
    return [*({**definition, "metadata": {"knowledge": True}} if definition["name"] in KNOWLEDGE_TOOLS else dict(definition)
              for definition in LOCAL_TOOLS_DEFINITIONS),
            *({**definition, "metadata": {"controller": True}} for definition in extra)]


def _cli_models(params: dict, _ctx: SecurityContext) -> RpcOutcome:
    """zerochat/cli/models: catálogo de modelos de un perfil de agente CLI para el editor de perfiles."""
    try:
        return rpc_result({"models": list_cli_models(params.get("type"))})
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except AcpError as exc:
        return rpc_error(INTERNAL_ERROR, str(exc), str(exc))


def rpc_login(params: dict) -> RpcOutcome:
    """zerochat/login: identificación con la cuenta del sistema; se atiende también sin token."""
    try:
        return rpc_result(login(params))
    except LoginError as exc:
        error = {"code": exc.code, "message": str(exc)}
        if exc.data:
            error["data"] = exc.data
        return None, error, ""
    except (RuntimeError, OSError) as exc:
        return rpc_error(INTERNAL_ERROR, f"No se pudo comprobar la contraseña: {exc}", str(exc))


def _project_environment_payload(ctx: SecurityContext, env: dict | None = None) -> dict:
    """Entorno del proyecto entregado a la interfaz/runner, con el resumen de sus ramas activas del servidor."""
    base = run_project_environment(get_project_environment(ctx.key) if env is None else env)
    return {**base, "serverRagBranches": active_knowledge_branches(ctx)}


def _initialize(_params: dict, ctx: SecurityContext) -> RpcOutcome:
    env = _project_environment_payload(ctx)
    session = current_run_session()
    if session is not None:
        GLOBAL_MCP_MANAGER.enable_lazy_servers(project_mcp_servers(env))
    return rpc_result({
        "protocolVersion": "2024-11-05",
        "serverInfo": {
            "name": "ZeroChat Local Server",
            "version": VERSION,
            "cwd": str(ctx.workspace_dir),
            "noProjectDir": str(get_no_project_dir()),
            "os": DETECTED_OS,
        },
        "capabilities": {
            "tools": {"listChanged": True},
        },
        "tools": _local_tools(),
        "projectContext": read_project_context(ctx),
        "skills": discover_skills(ctx),
        "projectEnvironment": env,
        "instructions": get_effective_instructions(is_agent_run=bool(session and session.is_agent_run)),
        "liveState": live_state(ctx),
    })


def _heartbeat(params: dict, ctx: SecurityContext) -> RpcOutcome:
    since_rev = params.get("since_rev")
    if since_rev is not None and not isinstance(since_rev, str):
        return rpc_error(INVALID_PARAMS, "since_rev debe ser texto")
    since_tools_rev = params.get("since_tools_rev")
    if since_tools_rev is not None and not isinstance(since_tools_rev, str):
        return rpc_error(INVALID_PARAMS, "since_tools_rev debe ser texto")
    try:
        wait_ms = parse_nonneg_int(params.get("wait_ms"), "wait_ms")
        raw_log_seq = params.get("log_seq")
        log_seq = parse_nonneg_int(raw_log_seq, "log_seq") if raw_log_seq is not None else None
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    return rpc_result(wait_live_state(
        ctx,
        params.get("focus_conversation_id"),
        since_rev=since_rev,
        wait_ms=wait_ms,
        log_seq=log_seq,
        since_tools_rev=since_tools_rev,
    ))


def _set_project_directory(params: dict, ctx: SecurityContext) -> RpcOutcome:
    # Lo invoca la interfaz a petición del usuario: no es una herramienta del modelo.
    try:
        resolved = resolve_project_directory(params.get("path"), ctx)
        next_ctx = SecurityContext(workspace_dir=Path(resolved["cwd"]))
        return rpc_result({
            **resolved,
            "policies": ACCESS_CONTROLLER.export_state(next_ctx),
            "projectContext": read_project_context(next_ctx),
            "skills": discover_skills(next_ctx),
            "projectEnvironment": _project_environment_payload(next_ctx),
        })
    except (ValueError, OSError) as exc:
        return rpc_error(INVALID_PARAMS, str(exc))


def _set_project_environment(params: dict, ctx: SecurityContext) -> RpcOutcome:
    try:
        env = _project_environment_payload(ctx, save_project_environment(ctx.key, params))
        return rpc_result({"projectEnvironment": env, "skills": discover_skills(ctx)})
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))


def _browse_directories(params: dict, ctx: SecurityContext) -> RpcOutcome:
    # Como set_directory, lo invoca la interfaz para que la persona elija la carpeta de trabajo.
    try:
        return rpc_result(browse_directories(params, ctx))
    except (ValueError, OSError) as exc:
        return rpc_error(INVALID_PARAMS, str(exc))


def _create_directory(params: dict, ctx: SecurityContext) -> RpcOutcome:
    try:
        return rpc_result(create_project_directory(params, ctx))
    except (ValueError, OSError) as exc:
        return rpc_error(INVALID_PARAMS, str(exc))


def _list_project_secrets(_params: dict, ctx: SecurityContext) -> RpcOutcome:
    try:
        return rpc_result({"secrets": list_project_secret_names(ctx.key)})
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))


def _set_project_secret(params: dict, ctx: SecurityContext) -> RpcOutcome:
    try:
        return rpc_result({"secrets": save_project_secret(ctx.key, params.get("name"), params.get("value"))})
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))


def _delete_project_secret(params: dict, ctx: SecurityContext) -> RpcOutcome:
    try:
        return rpc_result({"secrets": delete_project_secret(ctx.key, params.get("name"))})
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))


def _resolve_delete_project_context(raw_path, ctx: SecurityContext) -> SecurityContext:
    """Resuelve el proyecto a borrar: el de la petición o el indicado en `path` (también si ya no existe en disco)."""
    if raw_path is None or str(raw_path).strip() == "":
        return ctx
    norm = normalize_directory_path(str(raw_path))
    if not norm or not Path(norm).is_absolute():
        raise ValueError("Ruta de proyecto no válida.")
    candidate = Path(norm)
    if candidate.exists() and not candidate.is_dir():
        raise ValueError("La ruta indicada no es un directorio.")
    return SecurityContext(candidate.resolve())


def _release_project_browser_session(*project_keys: str) -> None:
    """Detiene Playwright MCP si mantiene abierta una sesión nombrada de alguno de estos proyectos."""
    session = active_browser_session()
    if session is not None and session[0] in project_keys:
        GLOBAL_MCP_MANAGER.stop(PLAYWRIGHT_SERVER_ID)
        set_active_browser_session(None, None)


def _delete_project(params: dict, ctx: SecurityContext) -> RpcOutcome:
    try:
        target_ctx = _resolve_delete_project_context(params.get("path"), ctx)
        delete_directory = bool(params.get("deleteDirectory"))
        confirm_path = str(params.get("confirmPath") or "").strip()
        # La carpeta general no se borra ni en datos ni en disco (M85-D2); la interfaz no lo ofrece.
        if target_ctx.key == normalize_directory_path(str(get_no_project_dir().resolve())):
            raise ValueError("No se pueden borrar los datos ni la carpeta general.")
        if JOBS.running(target_ctx.key):
            raise ValueError("Detén los comandos y ejecuciones activas del proyecto antes de borrarlo.")
        target = None
        dir_exists = target_ctx.workspace_dir.exists()
        if delete_directory and dir_exists:
            target = validate_deletable_project_dir(target_ctx)
            if confirm_path != target_ctx.key and confirm_path != str(target):
                raise ValueError("La ruta de confirmación no coincide con el directorio del proyecto.")
            if has_nested_project_data(target_ctx.key):
                raise ValueError("Existen subproyectos guardados dentro de este directorio: borra primero sus datos.")
        elif delete_directory:
            delete_directory = False
        # Primero los datos (atómico y con la comprobación de ejecuciones en marcha); el disco, solo si eso salió bien.
        deleted_ids = delete_project_storage(target_ctx.key)
        forget_conversations(deleted_ids)
        ACCESS_CONTROLLER.drop_project_session(target_ctx.key)
        _release_project_browser_session(target_ctx.key)
        delete_project_browser_sessions(target_ctx.key)
        if target is not None and target.exists():
            shutil.rmtree(target)
        is_current = target_ctx.key == ctx.key
        fallback = str(get_no_project_dir()) if is_current and (delete_directory or not dir_exists) else None
        return rpc_result({
            "deleted": target_ctx.key,
            "deletedDirectory": delete_directory,
            "deletedConversationIds": deleted_ids,
            "fallback": fallback,
        })
    except (ValueError, OSError) as exc:
        return rpc_error(INVALID_PARAMS, str(exc))


def _relocate_project(params: dict, ctx: SecurityContext) -> RpcOutcome:
    try:
        from_ctx = _resolve_delete_project_context(params.get("fromPath"), ctx)
        to_dir = Path(resolve_project_directory(params.get("toPath"), ctx)["cwd"])
        to_ctx = SecurityContext(to_dir)
        general_key = normalize_directory_path(str(get_no_project_dir().resolve()))
        if from_ctx.key == general_key or to_ctx.key == general_key:
            raise ValueError("No se puede reasignar desde ni hacia la carpeta general.")
        if from_ctx.key == to_ctx.key:
            raise ValueError("El directorio destino coincide con el proyecto actual.")
        if JOBS.running(from_ctx.key) or JOBS.running(to_ctx.key):
            raise ValueError("Detén los comandos y ejecuciones activas del proyecto antes de reasignarlo.")
        if project_browser_sessions_dir(from_ctx.key).exists() and project_browser_sessions_dir(to_ctx.key).exists():
            raise ValueError("El directorio destino ya tiene sesiones de navegador guardadas en ZeroChat.")
        relocated_ids = relocate_project_storage(from_ctx.key, to_ctx.key, relativize_rule=relativize_directory_rule)
        _release_project_browser_session(from_ctx.key, to_ctx.key)
        relocate_project_browser_sessions(from_ctx.key, to_ctx.key)
        ACCESS_CONTROLLER.drop_project_session(from_ctx.key)
        ACCESS_CONTROLLER.drop_project_session(to_ctx.key)
        return rpc_result({
            "from": from_ctx.key,
            "to": to_ctx.key,
            "relocatedConversationIds": relocated_ids,
        })
    except (ValueError, OSError) as exc:
        return rpc_error(INVALID_PARAMS, str(exc))


def _open_diff(params: dict, ctx: SecurityContext) -> RpcOutcome:
    try:
        return rpc_result(generate_file_diff(params.get("path"), ctx, bool(params.get("commit_fallback"))))
    except (ValueError, RuntimeError) as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except Exception as exc:
        return rpc_error(INTERNAL_ERROR, f"Error al abrir el visor de diffs: {exc}", str(exc))


def _web_fetch(params: dict, _ctx: SecurityContext) -> RpcOutcome:
    try:
        return rpc_result(fetch_web_resource(params))
    except (ValueError, PermissionError) as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except Exception as exc:
        return rpc_error(INTERNAL_ERROR, f"Error en transporte web: {exc}", str(exc))


def _sandbox_execute(params: dict, _ctx: SecurityContext) -> RpcOutcome:
    try:
        return rpc_result(execute_js_sandbox(params.get("code"), timeout_ms=params.get("timeout_ms")))
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except Exception as exc:
        return rpc_error(INTERNAL_ERROR, f"Error en sandbox JS: {exc}", str(exc))


def _get_notify_settings(_params: dict, _ctx: SecurityContext) -> RpcOutcome:
    try:
        return rpc_result(get_notify_settings())
    except Exception as exc:
        return rpc_error(INTERNAL_ERROR, f"No se pudo leer la configuración de notificaciones: {exc}")


def _set_notify_settings(params: dict, _ctx: SecurityContext) -> RpcOutcome:
    try:
        return rpc_result(save_notify_settings(params if isinstance(params, dict) else {}))
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except Exception as exc:
        return rpc_error(INTERNAL_ERROR, f"No se pudo guardar la configuración de notificaciones: {exc}")


def _test_notify(_params: dict, _ctx: SecurityContext) -> RpcOutcome:
    try:
        send_ntfy("Test notification from ZeroChat.", title="ZeroChat", priority="default")
        return rpc_result({"sent": True})
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except Exception as exc:
        return rpc_error(INTERNAL_ERROR, str(exc))


LOCAL_METHODS = {
    "initialize": _initialize,
    "zerochat/heartbeat": _heartbeat,
    "zerochat/login": lambda params, _ctx: rpc_login(params),
    "tools/list": lambda _params, _ctx: rpc_result({"tools": _local_tools() + GLOBAL_MCP_MANAGER.tools()}),
    "tools/call": call_tool,
    "zerochat/project/context": lambda _params, ctx: rpc_result(read_project_context(ctx)),
    "zerochat/skills/catalog": lambda params, ctx: rpc_result({"entries": catalog_entries(params.get("catalog", ""), ctx)}),
    "zerochat/skills/list": lambda _params, ctx: rpc_result(discover_skills(ctx)),
    "zerochat/project/environment/set": _set_project_environment,
    "zerochat/project/set_directory": _set_project_directory,
    "zerochat/project/browse": _browse_directories,
    "zerochat/project/create_directory": _create_directory,
    "zerochat/project/delete": _delete_project,
    "zerochat/project/relocate": _relocate_project,
    "zerochat/project/secrets/list": _list_project_secrets,
    "zerochat/project/secrets/set": _set_project_secret,
    "zerochat/project/secrets/delete": _delete_project_secret,
    "zerochat/notify/get": _get_notify_settings,
    "zerochat/notify/set": _set_notify_settings,
    "zerochat/notify/test": _test_notify,
    "zerochat/diff/open": _open_diff,
    "zerochat/web/fetch": _web_fetch,
    "zerochat/cli/models": _cli_models,
    "zerochat/sandbox/execute": _sandbox_execute,
}


def _server_control(method: str, params: dict, ctx: SecurityContext) -> RpcOutcome:
    if method not in SERVER_CONTROL_METHODS:
        return rpc_not_supported(method)
    # Playwright arranca con el navegador del proyecto que lo enciende.
    if method == "zerochat/external/servers/start" and params.get("serverId") == PLAYWRIGHT_SERVER_ID:
        browser_project_changes(ctx.key)
    return dispatch_server_control(method, params)


# Grupos de métodos, por prefijo: cada despachador recibe (method, params, ctx).
LOCAL_METHOD_GROUPS = (
    ("zerochat/jobs/", dispatch_jobs),
    ("zerochat/skills/", dispatch_files),
    ("zerochat/instructions/", dispatch_files),
    ("zerochat/files/", dispatch_files),
    ("zerochat/run/", dispatch_run),
    ("zerochat/external/servers/", _server_control),
    ("zerochat/browser/", lambda method, params, _ctx: dispatch_browser(method, params)),
    ("zerochat/profiles/", lambda method, params, _ctx: dispatch_profiles(method, params)),
    ("zerochat/conversations/", lambda method, params, _ctx: dispatch_conversations(method, params)),
    ("zerochat/blobs/", lambda method, params, _ctx: dispatch_blobs(method, params)),
    ("zerochat/rag/", dispatch_rag),
    ("zerochat/security/", dispatch_security),
)


def dispatch_local(method: str, params: dict, ctx: SecurityContext) -> RpcOutcome:
    """Endpoint local: (resultado, error JSON-RPC, detalle de error de herramienta)."""
    if method in LOCAL_METHODS:
        return LOCAL_METHODS[method](params, ctx)
    for prefix, dispatcher in LOCAL_METHOD_GROUPS:
        if method.startswith(prefix):
            return dispatcher(method, params, ctx)
    return rpc_not_supported(method)
