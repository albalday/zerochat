"""Cliente ACP (Agent Client Protocol) de agentes externos con su propio bucle: JSON-RPC por líneas sobre stdio (M103).

ZeroChat es el cliente y el agente (`agy acp`) el servidor: el agente ejecuta su bucle y sus herramientas, avisa de cada
paso con `session/update` y pide permiso con `session/request_permission`, que decide quien llama con `on_permission`.
Este módulo no sabe de ejecuciones, perfiles ni permisos de ZeroChat: eso lo conecta `run_acp_turn` con sus argumentos.
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from core.process import _kill_process_tree

ACP_PROTOCOL_VERSION = 1
ACP_REQUEST_TIMEOUT_SECONDS = 60.0
ACP_CLOSE_GRACE_SECONDS = 2.0
ACP_CANCEL_GRACE_SECONDS = 10.0
ACP_MODELS_TIMEOUT_SECONDS = 30.0
# Familias de agente que habla este cliente y su ejecutable.
ACP_AGY_KIND = "agy"
ACP_AGY_EXECUTABLE = "agy"
# Carpeta de configuración propia de ZeroChat para agy (bajo ~/.gemini): fija que pida permiso para cada comando y para
# cada escritura fuera del proyecto, en lugar de los permisos que el usuario dio a su agy interactivo.
ACP_AGY_SETTINGS_DIR = "zerochat-acp"
ACP_AGY_SETTINGS = {"toolPermission": "request-review", "permissions": {"allow": []}, "allowNonWorkspaceAccess": False}
# Variables que agy lee para decidir dónde guarda su token (con SSH_* usa un fichero en vez del llavero) y las propias
# de ZeroChat, que un agente externo no debe heredar.
ACP_REMOVED_ENV_PREFIXES = ("SSH_", "ZEROCHAT_")
ACP_METHOD_NOT_FOUND = -32601

PermissionHandler = Callable[[dict], str]
StepHandler = Callable[[dict], None]


class AcpError(RuntimeError):
    """El agente no pudo atender una petición: no arrancó, murió, respondió con error o no contestó a tiempo."""


@dataclass
class AcpTurn:
    """El resultado de un turno: la respuesta, por qué terminó, el consumo en la forma de las ejecuciones y la sesión."""
    text: str = ""
    stop_reason: str = ""
    session_id: str = ""
    usage: dict = field(default_factory=dict)
    tool_calls: int = 0


# Los agentes en marcha de este proceso: una señal de parada los mata sin esperar, porque sus procesos viven en una
# sesión propia y no caen con el nuestro.
_ACTIVE_CLIENTS: set = set()


def kill_active_agents() -> None:
    for client in list(_ACTIVE_CLIENTS):
        if client.proc is not None:
            _kill_process_tree(client.proc)


class AcpClient:
    """Un proceso `<agente> acp` y sus peticiones: las respuestas se asocian por id en un hilo lector, y cada petición
    del agente (permiso, ficheros...) se atiende en su propio hilo para que una espera larga no pare las notificaciones."""

    def __init__(self, command: list[str], cwd: str, env: dict[str, str], on_update: StepHandler,
                 on_request: Callable[[str, dict], dict | None]):
        self.command = command
        self.cwd = cwd
        self.env = env
        self.on_update = on_update
        self.on_request = on_request
        self.proc: subprocess.Popen | None = None
        self._next_id = 0
        self._lock = threading.Lock()
        self._pending: dict[int, dict] = {}
        self._closed = threading.Event()

    def start(self) -> None:
        try:
            self.proc = subprocess.Popen(
                self.command, cwd=self.cwd, env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, text=True, encoding="utf-8", bufsize=1,
                start_new_session=hasattr(os, "setsid"))
        except OSError as exc:
            raise AcpError(f"{self.command[0]} could not start: {exc}") from exc
        _ACTIVE_CLIENTS.add(self)
        threading.Thread(target=self._read_loop, daemon=True).start()

    def _send(self, message: dict) -> None:
        proc = self.proc
        if proc is None or proc.stdin is None or proc.poll() is not None:
            raise AcpError("The agent is not running.")
        with self._lock:
            try:
                proc.stdin.write(json.dumps(message, ensure_ascii=False) + "\n")
                proc.stdin.flush()
            except (OSError, ValueError) as exc:
                raise AcpError(f"The agent closed its input: {exc}") from exc

    def request(self, method: str, params: dict, timeout: float | None = ACP_REQUEST_TIMEOUT_SECONDS) -> dict:
        """Envía una petición y espera su respuesta (sin plazo con timeout None: un turno dura lo que dure)."""
        with self._lock:
            self._next_id += 1
            request_id = self._next_id
            slot = {"event": threading.Event(), "message": None}
            self._pending[request_id] = slot
        try:
            self._send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
            if not slot["event"].wait(timeout):
                raise AcpError(f"{method} did not answer in {timeout:g} s.")
        finally:
            with self._lock:
                self._pending.pop(request_id, None)
        message = slot["message"]
        if message is None:
            raise AcpError("The agent ended before answering.")
        if "error" in message:
            error = message["error"] if isinstance(message["error"], dict) else {}
            raise AcpError(f"{method}: {error.get('message') or message['error']}")
        result = message.get("result")
        return result if isinstance(result, dict) else {}

    def notify(self, method: str, params: dict) -> None:
        self._send({"jsonrpc": "2.0", "method": method, "params": params})

    def _read_loop(self) -> None:
        proc = self.proc
        try:
            for line in proc.stdout:
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                if isinstance(message, dict):
                    self._dispatch(message)
        except (OSError, ValueError):
            pass
        finally:
            self._closed.set()
            with self._lock:
                pending = list(self._pending.values())
            for slot in pending:
                slot["event"].set()

    def _dispatch(self, message: dict) -> None:
        method = message.get("method")
        if method is None:
            slot = self._pending.get(message.get("id"))
            if slot is not None:
                slot["message"] = message
                slot["event"].set()
            return
        raw_params = message.get("params")
        params: dict = raw_params if isinstance(raw_params, dict) else {}
        if "id" in message:
            threading.Thread(target=self._answer, args=(message["id"], method, params), daemon=True).start()
        elif method == "session/update":
            update = params.get("update")
            if isinstance(update, dict):
                self.on_update(update)

    def _answer(self, request_id, method: str, params: dict) -> None:
        try:
            result = self.on_request(method, params)
            reply = ({"jsonrpc": "2.0", "id": request_id, "result": result} if result is not None else
                     {"jsonrpc": "2.0", "id": request_id,
                      "error": {"code": ACP_METHOD_NOT_FOUND, "message": f"{method} is not supported"}})
            self._send(reply)
        except AcpError:
            pass

    def close(self) -> None:
        proc = self.proc
        _ACTIVE_CLIENTS.discard(self)
        if proc is None:
            return
        _kill_process_tree(proc, grace_seconds=ACP_CLOSE_GRACE_SECONDS)
        for pipe in (proc.stdin, proc.stdout):
            try:
                if pipe is not None:
                    pipe.close()
            except (OSError, ValueError):
                pass


def acp_environment(base: dict[str, str] | None = None) -> dict[str, str]:
    """El entorno del agente: el del servidor sin SSH_* (agy buscaría su token en un fichero y no en el llavero) ni
    ZEROCHAT_* (token, run_id y permisos de la ejecución)."""
    source = os.environ if base is None else base
    return {key: value for key, value in source.items() if not key.startswith(ACP_REMOVED_ENV_PREFIXES)}


def ensure_agy_settings(home: Path | None = None) -> str:
    """Escribe, si hace falta, los ajustes propios de ZeroChat para agy y devuelve el nombre de su carpeta bajo ~/.gemini
    (el valor de `--cli_dir_name`)."""
    folder = (home or Path.home()) / ".gemini" / ACP_AGY_SETTINGS_DIR
    path = folder / "settings.json"
    wanted = json.dumps(ACP_AGY_SETTINGS, indent=2) + "\n"
    try:
        current = path.read_text(encoding="utf-8")
    except OSError:
        current = None
    if current != wanted:
        folder.mkdir(parents=True, exist_ok=True)
        path.write_text(wanted, encoding="utf-8")
    return ACP_AGY_SETTINGS_DIR


def agy_work_dir(home: Path | None = None) -> str:
    """La carpeta de trabajo propia de agy, donde deja sus borradores y resultados (brain/<sesión>/scratch)."""
    return str((home or Path.home()) / ".gemini" / "antigravity-cli" / "brain")


def agy_command(executable: str = ACP_AGY_EXECUTABLE, home: Path | None = None) -> list[str]:
    """`agy acp` con la carpeta de ajustes de ZeroChat; sin --sandbox, que no aporta con un permiso por llamada."""
    return [executable, "acp", "--stdio", "--cli_dir_name", ensure_agy_settings(home)]


def parse_agy_models(output: str) -> list[dict]:
    """Los modelos de `agy models`: una línea `<id>\t<nombre>` por modelo, tras una línea de aviso que se ignora."""
    models = []
    for line in output.splitlines():
        model_id, _, name = line.partition("\t")
        if model_id and name and " " not in model_id:
            models.append({"id": model_id.strip(), "name": name.strip()})
    return models


def list_agy_models(executable: str = ACP_AGY_EXECUTABLE, timeout: float = ACP_MODELS_TIMEOUT_SECONDS) -> list[dict]:
    """Los modelos que ofrece agy a este usuario (`agy models`). AcpError si no está instalado, falla o no responde."""
    try:
        done = subprocess.run([executable, "models"], capture_output=True, text=True, timeout=timeout,
                              env=acp_environment(), stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise AcpError(f"{executable} models failed: {exc}") from exc
    models = parse_agy_models(done.stdout)
    if done.returncode != 0 or not models:
        raise AcpError((done.stderr or done.stdout).strip().splitlines()[-1][:300] if (done.stderr or done.stdout).strip() else f"{executable} models returned no models.")
    return models


def _usage(raw) -> dict:
    """El consumo de `session/prompt` en la forma de las ejecuciones (los tokens de prompt incluyen los de caché)."""
    raw = raw if isinstance(raw, dict) else {}

    def count(key: str) -> int:
        value = raw.get(key)
        return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else 0

    cached = count("cachedReadTokens")
    return {"model_calls": 1, "prompt_tokens": count("inputTokens") + cached, "completion_tokens": count("outputTokens"),
            "cached_tokens": cached, "reasoning_tokens": count("thoughtTokens"), "estimated": False}


class _TurnCollector:
    """Reúne la respuesta y los pasos de un turno a partir de las notificaciones; ignora las de antes (la reproducción
    del historial al cargar una sesión)."""

    def __init__(self, on_step: StepHandler | None):
        self.on_step = on_step
        self.active = False
        self.text: list[str] = []
        self.tool_calls: set[str] = set()

    def __call__(self, update: dict) -> None:
        if not self.active:
            return
        kind = update.get("sessionUpdate")
        if kind == "agent_message_chunk":
            content = update.get("content")
            if isinstance(content, dict) and isinstance(content.get("text"), str):
                self.text.append(content["text"])
        elif kind in ("tool_call", "tool_call_update"):
            call_id = update.get("toolCallId")
            if isinstance(call_id, str):
                self.tool_calls.add(call_id)
        if self.on_step is not None and kind in ("tool_call", "tool_call_update", "agent_message_chunk", "agent_thought_chunk"):
            self.on_step(update)


def run_acp_turn(command: list[str], prompt: str, *, cwd: str, model: str | None = None, session_id: str | None = None,
                 timeout: float | None = None, on_permission: PermissionHandler | None = None,
                 on_step: StepHandler | None = None, env: dict[str, str] | None = None,
                 cancel: threading.Event | None = None) -> AcpTurn:
    """Un turno completo: arranca el agente, abre (o recarga con `session_id`) su sesión, fija el modelo y envía el
    prompt hasta su fin. `on_permission(tool_call)` devuelve 'allow' o 'deny' para cada petición de permiso (sin él se
    deniegan todas); `on_step(update)` recibe los pasos; `cancel` o el plazo (`timeout`, en segundos) cancelan el turno
    con `session/cancel` y devuelven stop_reason 'cancelled'. AcpError si el agente falla."""
    collector = _TurnCollector(on_step)

    def handle_request(method: str, params: dict) -> dict | None:
        if method == "session/request_permission":
            return _permission_reply(params, on_permission)
        return None

    client = AcpClient(command, cwd, env if env is not None else acp_environment(), collector, handle_request)
    client.start()
    try:
        client.request("initialize", {"protocolVersion": ACP_PROTOCOL_VERSION, "clientCapabilities": {},
                                      "clientInfo": {"name": "zerochat", "version": "1"}})
        session = _open_session(client, cwd, session_id)
        if model:
            client.request("session/set_model", {"sessionId": session, "modelId": model})
        collector.active = True
        result = _prompt(client, session, prompt, timeout, cancel)
    finally:
        client.close()
    return AcpTurn(text="".join(collector.text).strip(), stop_reason=str(result.get("stopReason") or ""),
                   session_id=session, usage=_usage(result.get("usage")), tool_calls=len(collector.tool_calls))


def _open_session(client: AcpClient, cwd: str, session_id: str | None) -> str:
    if session_id:
        try:
            client.request("session/load", {"sessionId": session_id, "cwd": cwd, "mcpServers": []})
            return session_id
        except AcpError:
            pass  # La sesión ya no existe en el agente: se abre una nueva.
    created = client.request("session/new", {"cwd": cwd, "mcpServers": []})
    opened = created.get("sessionId")
    if not isinstance(opened, str) or not opened:
        raise AcpError("The agent did not open a session.")
    return opened


def _prompt(client: AcpClient, session: str, prompt: str, timeout: float | None, cancel: threading.Event | None) -> dict:
    """session/prompt con plazo y cancelación: se vigila desde un hilo para que la petición bloqueada pueda terminar."""
    stop = threading.Event()
    deadline = None if timeout is None else time.monotonic() + timeout

    def watch() -> None:
        while not stop.wait(0.2):
            if (cancel is not None and cancel.is_set()) or (deadline is not None and time.monotonic() >= deadline):
                try:
                    client.notify("session/cancel", {"sessionId": session})
                except AcpError:
                    pass
                # Un agente que no atiende la cancelación se termina: la petición bloqueada acaba con AcpError.
                if not stop.wait(ACP_CANCEL_GRACE_SECONDS):
                    client.close()
                return

    watcher = threading.Thread(target=watch, daemon=True)
    watcher.start()
    try:
        return client.request("session/prompt", {"sessionId": session, "prompt": [{"type": "text", "text": prompt}]}, timeout=None)
    finally:
        stop.set()


def _permission_reply(params: dict, on_permission: PermissionHandler | None) -> dict:
    """La respuesta a session/request_permission: la opción de permitir o de rechazar que ofrece el agente."""
    options = [option for option in params.get("options") or [] if isinstance(option, dict)]
    tool_call = params.get("toolCall") if isinstance(params.get("toolCall"), dict) else {}
    try:
        verdict = on_permission(tool_call) if on_permission is not None else "deny"
    except Exception:  # noqa: BLE001 - un fallo al decidir deniega: el agente no debe ejecutar lo que no se pudo evaluar.
        verdict = "deny"
    wanted = "allow_once" if verdict == "allow" else "reject_once"
    chosen = next((option for option in options if option.get("kind") == wanted), None)
    if chosen is None or not isinstance(chosen.get("optionId"), str):
        return {"outcome": {"outcome": "cancelled"}}
    return {"outcome": {"outcome": "selected", "optionId": chosen["optionId"]}}
