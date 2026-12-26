"""Estado del servidor local en marcha: presencia del navegador por latido, auto-cierre, apagado, préstamo del navegador y estado vivo que publica el latido."""

from __future__ import annotations

import hashlib
import json
import threading
import time
import typing
from http.server import ThreadingHTTPServer

from browser.engines import BROWSER_ENGINES, playwright_status
from core.live_events import on_live_change
from core.process import pid_exit_waitable
from core.logging import console_log, get_server_logs, latest_server_log_seq, log_event, timestamp_message
from mcp.manager import GLOBAL_MCP_MANAGER
from run_mode.launcher import list_server_runs
from security.context import SecurityContext
from security.controller import ACCESS_CONTROLLER
from storage.db import conversations_revision, get_server_id, open_storage
from tools.jobs import JOBS

DEFAULT_HEARTBEAT_TIMEOUT = 60.0
DEFAULT_HEARTBEAT_GRACE = 45.0
_WATCHDOG_RUN_RECHECK_SECONDS = 1.0
# Los campos volátiles viajan en cada pulso con comandos activos, incluso si la revisión coincide.
_VOLATILE_JOB_FIELDS = frozenset({"elapsed_s", "output_bytes", "last_line"})
HEARTBEAT_LAST_SEEN = 0.0
HEARTBEAT_INITIALIZED = False
HEARTBEAT_WATCHDOG_STOP = threading.Event()
_WATCHDOG_SEQ = 0
_WATCHDOG_COND = threading.Condition()
_SERVER_SHUTTING_DOWN = threading.Event()
_SHUTDOWN_LOCK = threading.Lock()
_SHUTDOWN_LISTENERS: set[threading.Event] = set()
# Si el servidor se detiene al cerrar el navegador, cerrar la pestaña detiene también los comandos.
EXIT_ON_CLOSE = False


def register_shutdown_event(event: threading.Event) -> None:
    """Registra un evento que se activa al iniciar el apagado del servidor."""
    with _SHUTDOWN_LOCK:
        if _SERVER_SHUTTING_DOWN.is_set():
            event.set()
        else:
            _SHUTDOWN_LISTENERS.add(event)


def unregister_shutdown_event(event: threading.Event) -> None:
    with _SHUTDOWN_LOCK:
        _SHUTDOWN_LISTENERS.discard(event)


def set_exit_on_close(value: bool):
    """Fija si cerrar el navegador detiene el servidor (sin --keep-server)."""
    global EXIT_ON_CLOSE
    EXIT_ON_CLOSE = value


# Un navegador lo usa una conversación cada vez; queda libre tras este tiempo sin que lo use. Cubre lo que
# el modelo tarda en razonar entre dos acciones, no la espera a otra petición del usuario.
BROWSER_LEASE_IDLE_SECONDS = 60.0


class BrowserLease:
    """
    Reserva del navegador de Playwright MCP entre las conversaciones de este proceso: solo el
    servidor de la interfaz tiene varias, porque cada ejecución y cada agente es un proceso con su navegador (M98-D17).
    La conversación que lo usa lo conserva mientras tenga una llamada en curso y hasta BROWSER_LEASE_IDLE_SECONDS
    después de la última; otra recibe un error claro. Sin cola: compartir la página haría que una conversación
    actuase sobre la de otra. Al pasar a otra conversación, reset lo deja en blanco antes de que lo use.
    """

    def __init__(self):
        self._lock = threading.Lock()
        # recurso -> [conversación, llamadas en curso, final de la última]
        self._holders: dict[str, list] = {}

    def acquire(self, resource: str, conversation_id: str, reset: typing.Callable[[], None] | None = None) -> bool:
        """Reserva el recurso para una llamada de la conversación (hay que soltarla con release); False si es de otra."""
        now = time.monotonic()
        with self._lock:
            holder = self._holders.get(resource)
            if holder and holder[0] != conversation_id and (holder[1] > 0 or now - holder[2] < BROWSER_LEASE_IDLE_SECONDS):
                return False
            handover = holder is not None and holder[0] != conversation_id
            if handover or holder is None:
                self._holders[resource] = [conversation_id, 1, now]
            else:
                holder[1] += 1
        if handover and reset is not None:
            # Con la reserva ya tomada: nadie más entra mientras se limpia lo que dejó la conversación anterior.
            reset()
        return True

    def release(self, resource: str, conversation_id: str) -> None:
        """Termina una llamada: el plazo de inactividad cuenta desde que acaba la última en curso."""
        with self._lock:
            holder = self._holders.get(resource)
            if holder and holder[0] == conversation_id:
                holder[1] = max(0, holder[1] - 1)
                holder[2] = time.monotonic()


BROWSER_LEASES = BrowserLease()


def notify_live_state_changed() -> None:
    """Despierta al watchdog si cambia el trabajo que puede aplazar el apagado."""
    global _WATCHDOG_SEQ
    with _WATCHDOG_COND:
        _WATCHDOG_SEQ += 1
        _WATCHDOG_COND.notify_all()


on_live_change(notify_live_state_changed)


def mark_browser_active():
    """Registra la presencia del navegador ante cualquier petición de un origen permitido, aunque su
    token haya caducado: el auto-cierre no detiene el servidor ni sus comandos al cambiar el día."""
    global HEARTBEAT_LAST_SEEN, HEARTBEAT_INITIALIZED, _WATCHDOG_SEQ
    with _WATCHDOG_COND:
        HEARTBEAT_LAST_SEEN = time.monotonic()
        HEARTBEAT_INITIALIZED = True
        _WATCHDOG_SEQ += 1
        _WATCHDOG_COND.notify_all()


def _external_tools_rev(tools: list[dict]) -> str:
    encoded = json.dumps(tools, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:16]


def _live_state_rev(state: dict) -> str:
    def stable_jobs(jobs: list[dict]) -> list[dict]:
        return [{k: v for k, v in job.items() if k not in _VOLATILE_JOB_FIELDS} for job in jobs]

    stable = {**state, "jobs": stable_jobs(state["jobs"])}
    if "project_states" in state:
        stable["project_states"] = [
            {**project, "jobs": stable_jobs(project.get("jobs", []))}
            for project in state["project_states"]
        ]
    encoded = json.dumps(stable, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:16]


def live_state(ctx: SecurityContext, log_seq: int | None = None, projects: dict[str, SecurityContext | None] | None = None) -> dict:
    """
    Estado del servidor que la interfaz sigue en vivo, en initialize y en cada zerochat/heartbeat:
    cwd, el proyecto de la pestaña que pregunta (su cabecera X-ZeroChat-Project); jobs, los comandos en
    marcha con su última línea de salida, para mostrarlos y avisar antes de cerrar si se detendrían; exit_on_close; playwright, si
    se puede navegar aunque se haya instalado o quitado durante la sesión; servers, los servicios
    MCP externos aunque otra pestaña los cambie o su proceso muera; runs, lista ligera de ejecuciones
    en segundo plano con su progreso; policies, los permisos del
    proyecto, también los que aprueba una ejecución en servidor en su propio proceso; y server_logs
    (avisos y errores nuevos del servidor cuando se indica log_seq).
    """
    with open_storage() as conn:
        server_id = get_server_id(conn)
        history_rev = conversations_revision(conn)
        policies = ACCESS_CONTROLLER.export_state(ctx, conn)
        runs = list_server_runs(conn)
        servers = GLOBAL_MCP_MANAGER.list_servers(conn)
        project_states = [
            {"cwd": path, "jobs": JOBS.running_summaries(project.key), "policies": ACCESS_CONTROLLER.export_state(project, conn)}
            if project else {"cwd": path, "gone": True}
            for path, project in (projects or {}).items()
        ]
    external_tools = GLOBAL_MCP_MANAGER.tools()
    state: dict = {
        "serverId": server_id,
        "cwd": str(ctx.workspace_dir),
        "jobs": JOBS.running_summaries(ctx.key),
        "exit_on_close": EXIT_ON_CLOSE,
        "playwright": playwright_status(),
        "servers": servers,
        "externalTools": external_tools,
        "externalToolsRev": _external_tools_rev(external_tools),
        "runs": runs,
        "conversations_rev": history_rev,
        "server_log_seq": latest_server_log_seq(),
        "policies": policies,
    }
    if project_states:
        state["project_states"] = project_states
    state["busy"] = bool(state["jobs"]) or any(project.get("jobs") for project in project_states) or any(
        run["status"] == "running" for run in runs
    ) or any(server["status"] in ("starting", "installing") for server in state["servers"])
    state["rev"] = _live_state_rev(state)
    if log_seq is not None:
        entries, _ = get_server_logs(log_seq)
        if entries:
            state["server_logs"] = entries
    return state


def _trim_live_state(state: dict, since_rev: str | None, since_tools_rev: str | None) -> dict:
    """Reduce el payload del latido: si rev no cambió devuelve solo rev/unchanged (+ jobs activos y logs);
    si rev cambió pero externalToolsRev coincide, omite los esquemas pesados de externalTools."""
    if since_rev and state["rev"] == since_rev:
        slim: dict = {"rev": state["rev"], "unchanged": True, "busy": state["busy"]}
        if state.get("jobs"):
            slim["jobs"] = state["jobs"]
        if state.get("project_states"):
            slim["project_states"] = [
                {key: value for key, value in project.items() if key != "policies"}
                for project in state["project_states"]
            ]
        if state.get("server_logs"):
            slim["server_logs"] = state["server_logs"]
            slim["server_log_seq"] = state["server_log_seq"]
        return slim
    if since_tools_rev and state.get("externalToolsRev") == since_tools_rev:
        state.pop("externalTools", None)
    return state


def stop_zerochat_server(server: ThreadingHTTPServer):
    """Detiene limpiamente el servidor y todos los subsistemas evitando reentradas."""
    with _SHUTDOWN_LOCK:
        if _SERVER_SHUTTING_DOWN.is_set():
            return
        _SERVER_SHUTTING_DOWN.set()
        for listener in list(_SHUTDOWN_LISTENERS):
            listener.set()
    HEARTBEAT_WATCHDOG_STOP.set()
    notify_live_state_changed()
    running = JOBS.running(None)
    if running:
        console_log(timestamp_message(f"Deteniendo {len(running)} comando(s) en marcha: " + ", ".join(job.command[:60] for job in running)))
    JOBS.stop_all("shutdown")
    GLOBAL_MCP_MANAGER.close()
    BROWSER_ENGINES.close()
    threading.Thread(target=server.shutdown, daemon=True).start()


def _watchdog_wait_step(
    start_time: float,
    initial_grace_seconds: float,
    inactivity_timeout_seconds: float,
    require_initial_connection: bool,
) -> str | None:
    """Espera en _WATCHDOG_COND hasta que venza el plazo actual; devuelve el mensaje de cierre o None."""
    with _WATCHDOG_COND:
        while not HEARTBEAT_WATCHDOG_STOP.is_set():
            if not HEARTBEAT_INITIALIZED:
                if not require_initial_connection:
                    _WATCHDOG_COND.wait()
                    continue
                remaining = start_time + initial_grace_seconds - time.monotonic()
                if remaining <= 0:
                    return f"Tiempo de espera del navegador agotado ({initial_grace_seconds:.0f}s). Deteniendo servidor ZeroChat..."
                _WATCHDOG_COND.wait(remaining)
                continue
            remaining = HEARTBEAT_LAST_SEEN + inactivity_timeout_seconds - time.monotonic()
            if remaining > 0:
                _WATCHDOG_COND.wait(remaining)
                continue
            return "Navegador desconectado (cierre detectado). Deteniendo servidor ZeroChat..."
    return None


def heartbeat_watchdog(server: ThreadingHTTPServer, initial_grace_seconds: float = DEFAULT_HEARTBEAT_GRACE, inactivity_timeout_seconds: float = DEFAULT_HEARTBEAT_TIMEOUT, require_initial_connection: bool = True):
    """
    Supervisa la presencia de la pestaña del navegador mediante latidos HTTP.
    Si el navegador se cierra o deja de emitir latidos, detiene el servidor automáticamente.
    """
    start_time = time.monotonic()
    run_recheck_seconds = min(_WATCHDOG_RUN_RECHECK_SECONDS, max(0.05, inactivity_timeout_seconds))
    while not HEARTBEAT_WATCHDOG_STOP.is_set():
        reason = _watchdog_wait_step(start_time, initial_grace_seconds, inactivity_timeout_seconds, require_initial_connection)
        if reason is None:
            return
        if HEARTBEAT_INITIALIZED:
            with _WATCHDOG_COND:
                seq = _WATCHDOG_SEQ
            runs = list_server_runs()
            if any(r.get("status") == "running" for r in runs):
                # Hasta que termine alguna (lo avisa watch_run_exit, que list_server_runs pone en marcha) o vuelva el navegador.
                with _WATCHDOG_COND:
                    if _WATCHDOG_SEQ != seq or HEARTBEAT_WATCHDOG_STOP.is_set():
                        continue
                    if not pid_exit_waitable():
                        _WATCHDOG_COND.wait(run_recheck_seconds)
                    else:
                        _WATCHDOG_COND.wait()
                continue
        with _WATCHDOG_COND:
            if HEARTBEAT_INITIALIZED and time.monotonic() - HEARTBEAT_LAST_SEEN < inactivity_timeout_seconds:
                continue
        log_event(reason)
        stop_zerochat_server(server)
        return
