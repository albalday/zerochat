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
# Tope de cada contador de consumo, el mismo que el de la fila de runs (run_mode/state.py RUN_USAGE_MAX).
ACP_USAGE_MAX = 10 ** 12
# Lo que se guarda de la salida de cada paso del agente.
ACP_STEP_OUTPUT_MAX = 4000
# Lo que se recoge de stderr cuando el agente falla o muere sin responder.
ACP_STDERR_MAX_CHARS = 2000
ACP_STDERR_WAIT_SECONDS = 0.2
# El ejecutable del agente que habla este cliente.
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
# preamble(loaded) -> texto que va delante del prompt: depende de si la sesión del agente se recargó o es nueva.
Preamble = Callable[[bool], str]
StepHandler = Callable[[dict], None]


class AcpError(RuntimeError):
    """El agente no pudo atender una petición: no arrancó, murió, respondió con error o no contestó a tiempo."""


@dataclass
class AcpTurn:
    """El resultado de un turno: la respuesta, por qué terminó, el consumo en la forma de las ejecuciones, la sesión y
    los pasos del agente que terminaron (id, name, kind, title, rawInput, status y output), en orden."""
    text: str = ""
    stop_reason: str = ""
    session_id: str = ""
    usage: dict = field(default_factory=dict)
    steps: list[dict] = field(default_factory=list)
    # Lo que el agente informa además del consumo: el contexto que ocupa su sesión y su tamaño (usage_update), los
    # tokens escritos en caché y lo que duró el turno.
    context_used: int = 0
    context_size: int = 0
    cache_write_tokens: int = 0
    seconds: float = 0.0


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
        self._stderr: list[str] = []
        self._stderr_chars = 0
        self._stderr_truncated = False
        self._stderr_done = threading.Event()

    def start(self) -> None:
        try:
            self.proc = subprocess.Popen(
                self.command, cwd=self.cwd, env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, text=True, encoding="utf-8", bufsize=1,
                start_new_session=hasattr(os, "setsid"))
        except OSError as exc:
            raise AcpError(f"{self.command[0]} could not start: {exc}") from exc
        _ACTIVE_CLIENTS.add(self)
        threading.Thread(target=self._read_loop, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

    def _read_stderr(self) -> None:
        proc = self.proc
        try:
            if proc is None or proc.stderr is None:
                return
            for line in proc.stderr:
                self._append_stderr(line)
        except (OSError, ValueError):
            pass
        finally:
            self._stderr_done.set()

    def _append_stderr(self, line: str) -> None:
        with self._lock:
            if self._stderr_chars < ACP_STDERR_MAX_CHARS:
                room = ACP_STDERR_MAX_CHARS - self._stderr_chars
                if len(line) > room:
                    self._stderr.append(line[:room])
                    self._stderr_chars = ACP_STDERR_MAX_CHARS
                    self._stderr_truncated = True
                else:
                    self._stderr.append(line)
                    self._stderr_chars += len(line)
            else:
                self._stderr_truncated = True

    def _stderr_text(self, *, wait: bool) -> str:
        if wait:
            self._stderr_done.wait(ACP_STDERR_WAIT_SECONDS)
        with self._lock:
            text = "".join(self._stderr).strip()
            if not text:
                return ""
            return f"{text} […]" if self._stderr_truncated else text

    def _error(self, message: str, *, wait_stderr: bool = True) -> str:
        stderr = self._stderr_text(wait=wait_stderr)
        return f"{message} ({stderr})" if stderr else message

    def _send(self, message: dict) -> None:
        proc = self.proc
        if proc is None or proc.stdin is None or proc.poll() is not None:
            raise AcpError(self._error("The agent is not running."))
        with self._lock:
            try:
                proc.stdin.write(json.dumps(message, ensure_ascii=False) + "\n")
                proc.stdin.flush()
            except (OSError, ValueError) as exc:
                raise AcpError(self._error(f"The agent closed its input: {exc}")) from exc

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
            raise AcpError(self._error("The agent ended before answering."))
        if "error" in message:
            error = message["error"] if isinstance(message["error"], dict) else {}
            proc = self.proc
            raise AcpError(self._error(f"{method}: {error.get('message') or message['error']}",
                                       wait_stderr=proc is None or proc.poll() is not None))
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
        for pipe in (proc.stdin, proc.stdout, proc.stderr):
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
        return min(value, ACP_USAGE_MAX) if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else 0

    cached = count("cachedReadTokens")
    # ACP no dice cuántas llamadas al modelo hizo el agente en el turno: 0 es «no se sabe» y la interfaz no lo muestra.
    return {"model_calls": 0, "prompt_tokens": count("inputTokens") + cached, "completion_tokens": count("outputTokens"),
            "cached_tokens": cached, "reasoning_tokens": count("thoughtTokens"), "estimated": False}


def _step_output(update: dict) -> str:
    """El resultado legible de un paso: la salida del comando o el texto o diff de su contenido."""
    raw = update.get("rawOutput")
    if isinstance(raw, dict) and isinstance(raw.get("output"), str):
        return raw["output"][:ACP_STEP_OUTPUT_MAX]
    if isinstance(raw, str) and raw:
        return raw[:ACP_STEP_OUTPUT_MAX]
    parts = []
    for item in update.get("content") or []:
        if not isinstance(item, dict):
            continue
        if item.get("type") == "diff" and isinstance(item.get("newText"), str):
            parts.append(f"{item.get('path', '')}\n{item['newText']}")
        inner = item.get("content")
        if isinstance(inner, dict) and isinstance(inner.get("text"), str):
            parts.append(inner["text"])
    return "\n".join(parts)[:ACP_STEP_OUTPUT_MAX]


class _TurnCollector:
    """Reúne la respuesta y los pasos de un turno a partir de las notificaciones; ignora las de antes (la reproducción
    del historial al cargar una sesión). `on_step` recibe cada llamada a herramienta y cada cambio de su estado."""

    def __init__(self, on_step: StepHandler | None):
        self.on_step = on_step
        self.active = False
        self.text: list[str] = []
        self.steps: dict[str, dict] = {}
        self.context: tuple[int, int] = (0, 0)

    def __call__(self, update: dict) -> None:
        if not self.active:
            return
        kind = update.get("sessionUpdate")
        if kind == "usage_update":
            used, size = update.get("used"), update.get("size")
            if isinstance(used, int) and isinstance(size, int) and not isinstance(used, bool) and size > 0:
                self.context = (min(max(used, 0), ACP_USAGE_MAX), min(size, ACP_USAGE_MAX))
        elif kind == "agent_message_chunk":
            content = update.get("content")
            if isinstance(content, dict) and isinstance(content.get("text"), str):
                self.text.append(content["text"])
        elif kind in ("tool_call", "tool_call_update") and isinstance(update.get("toolCallId"), str):
            step = self.steps.setdefault(update["toolCallId"], {"id": update["toolCallId"]})
            for key in ("name", "kind", "title", "rawInput", "status"):
                if update.get(key) is not None:
                    step[key] = update[key]
            output = _step_output(update)
            if output:
                step["output"] = output
            if self.on_step is not None:
                self.on_step(update)

    def finished_steps(self) -> list[dict]:
        return [step for step in self.steps.values() if step.get("status") in ("completed", "failed")]


def run_acp_turn(command: list[str], prompt: str, *, cwd: str, model: str | None = None, session_id: str | None = None,
                 preamble: Preamble | None = None, mcp_servers: list[dict] | None = None, timeout: float | None = None,
                 on_permission: PermissionHandler | None = None, on_step: StepHandler | None = None,
                 env: dict[str, str] | None = None, cancel: threading.Event | None = None) -> AcpTurn:
    """Un turno completo: arranca el agente, abre (o recarga con `session_id`) su sesión, fija el modelo y envía el
    prompt hasta su fin. `preamble(loaded)` da lo que va delante del prompt según la sesión se haya recargado o sea
    nueva (también si la de `session_id` ya no existe): el agente no tiene manual de sistema ni el historial previo. `mcp_servers` son los servidores MCP que el agente arranca para
    la sesión (los de session/new). `on_permission(tool_call)` devuelve 'allow' o 'deny' para cada
    petición de permiso (sin él se deniegan todas); `on_step(update)` recibe cada llamada a herramienta y cada cambio
    de su estado; `cancel` o el
    plazo (`timeout`, en segundos) cancelan el turno con `session/cancel` y devuelven stop_reason 'cancelled'. AcpError
    si el agente falla."""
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
        session, loaded = _open_session(client, cwd, session_id, mcp_servers or [])
        if model:
            client.request("session/set_model", {"sessionId": session, "modelId": model})
        before = preamble(loaded) if preamble is not None else ""
        if before:
            prompt = f"{before}\n\n---\n\n{prompt}"
        collector.active = True
        started = time.monotonic()
        result = _prompt(client, session, prompt, timeout, cancel)
        seconds = time.monotonic() - started
    finally:
        client.close()
    raw_usage = result.get("usage") if isinstance(result.get("usage"), dict) else {}
    cache_write = raw_usage.get("cachedWriteTokens")
    return AcpTurn(text="".join(collector.text).strip(), stop_reason=str(result.get("stopReason") or ""),
                   session_id=session, usage=_usage(raw_usage), steps=collector.finished_steps(),
                   context_used=collector.context[0], context_size=collector.context[1], seconds=seconds,
                   cache_write_tokens=cache_write if isinstance(cache_write, int) and not isinstance(cache_write, bool) and cache_write > 0 else 0)


def _open_session(client: AcpClient, cwd: str, session_id: str | None, mcp_servers: list[dict]) -> tuple[str, bool]:
    """(sesión, si se recargó una existente)."""
    if session_id:
        try:
            client.request("session/load", {"sessionId": session_id, "cwd": cwd, "mcpServers": mcp_servers})
            return session_id, True
        except AcpError:
            pass  # La sesión ya no existe en el agente: se abre una nueva.
    created = client.request("session/new", {"cwd": cwd, "mcpServers": mcp_servers})
    opened = created.get("sessionId")
    if not isinstance(opened, str) or not opened:
        raise AcpError("The agent did not open a session.")
    return opened, False


def _prompt(client: AcpClient, session: str, prompt: str, timeout: float | None, cancel: threading.Event | None) -> dict:
    """session/prompt con plazo y cancelación: cancela sin sondeo en cuanto se pide o vence el plazo."""
    done = threading.Event()
    trigger = threading.Event()

    def on_cancel() -> None:
        if cancel is not None:
            cancel.wait()
            trigger.set()

    def watch() -> None:
        trigger.wait(timeout)
        if done.is_set():
            return
        try:
            client.notify("session/cancel", {"sessionId": session})
        except AcpError:
            pass
        # Un agente que no atiende la cancelación se termina: la petición bloqueada acaba con AcpError.
        if not done.wait(ACP_CANCEL_GRACE_SECONDS):
            client.close()

    if cancel is not None:
        if cancel.is_set():
            trigger.set()
        else:
            threading.Thread(target=on_cancel, daemon=True).start()
    threading.Thread(target=watch, daemon=True).start()
    try:
        return client.request("session/prompt", {"sessionId": session, "prompt": [{"type": "text", "text": prompt}]}, timeout=None)
    finally:
        done.set()
        trigger.set()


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
