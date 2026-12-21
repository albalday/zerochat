"""Sesión de ejecución desatendida, transiciones, persistencia en SQLite y códigos de salida."""

from __future__ import annotations

import json
import os
import re
import secrets
import sqlite3
import threading
import time
import uuid
from pathlib import Path

from core.limits import RUN_USAGE_MAX
from core.logging import console_error, log_event, timestamp_message
from core.process import _process_start_token
from core.rpc import INTERNAL_ERROR, INVALID_PARAMS, RpcOutcome, rpc_error, rpc_result
from rag.store import rag_describe_image, rag_image_for_description, rag_image_stats, rag_pending_images
from security.rules import AUTHORIZE_DECISIONS
from storage.db import (
    delete_run_state,
    get_conversation,
    get_general_profile_by_name,
    get_general_profile_with_key,
    get_run_state,
    list_general_profiles,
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
        # Manual operativo de --run-file para esta ejecución.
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


def _capped(text: str, limit: int) -> str:
    return text[:limit] + ("…" if len(text) > limit else "")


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


def _rpc_profile(params: dict, session: RunSession) -> RpcOutcome:
    """Un perfil del servidor con su API key, para el runner que lo activa con switch_model; queda en el registro."""
    profile_id = params.get("id")
    profile = get_general_profile_with_key(profile_id) if isinstance(profile_id, str) else None
    if profile is None:
        return rpc_error(INVALID_PARAMS, "Perfil del servidor no encontrado.")
    log_event(f"[run] Se entrega al runner el perfil {profile['name']} con su clave")
    return rpc_result({"profile": profile})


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
