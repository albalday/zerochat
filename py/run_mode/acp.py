"""Cliente ACP (Agent Client Protocol) de agentes externos con su propio bucle: JSON-RPC por líneas sobre stdio (M103).

ZeroChat es el cliente y el agente (`agy acp`) el servidor: el agente ejecuta su bucle y sus herramientas, avisa de cada
paso con `session/update` y pide permiso con `session/request_permission`, que decide quien llama con `on_permission`.
Este módulo no sabe de ejecuciones, perfiles ni permisos de ZeroChat: eso lo conecta `run_acp_turn` con sus argumentos.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from core.environment import cli_executable, get_user_home, is_termux_environment, with_user_local_bin
from core.limits import RUN_USAGE_MAX
from core.process import _kill_process_tree
from storage.db import ACP_AGY_EXECUTABLE

ACP_PROTOCOL_VERSION = 1
ACP_REQUEST_TIMEOUT_SECONDS = 60.0
ACP_CLOSE_GRACE_SECONDS = 2.0
ACP_CANCEL_GRACE_SECONDS = 10.0
ACP_MODELS_TIMEOUT_SECONDS = 30.0
# Lo que se guarda de la salida de cada paso del agente.
ACP_STEP_OUTPUT_MAX = 4000
# Lo que se recoge de stderr cuando el agente falla o muere sin responder.
ACP_STDERR_MAX_CHARS = 2000
ACP_STDERR_WAIT_SECONDS = 0.2
# Carpeta de configuración propia de ZeroChat para agy (bajo ~/.gemini): fija que pida permiso para cada comando y para
# cada escritura fuera del proyecto, en lugar de los permisos que el usuario dio a su agy interactivo.
ACP_AGY_SETTINGS_DIR = "zerochat-acp"
ACP_AGY_SETTINGS = {"toolPermission": "request-review", "permissions": {"allow": []}, "allowNonWorkspaceAccess": False}
# Variables que agy lee para decidir dónde guarda su token (con SSH_* usa un fichero en vez del llavero) y las propias
# de ZeroChat, que un agente externo no debe heredar.
ACP_REMOVED_ENV_PREFIXES = ("SSH_", "ZEROCHAT_")
# Marca de sesión ACP de ZeroChat: desactiva plugins externos redundantes (como termuxrun) sin tocar la config global.
AGY_ZEROCHAT_ACP_ENV = "AGY_ZEROCHAT_ACP"
ACP_METHOD_NOT_FOUND = -32601
ACP_INTERNAL_ERROR = -32603
# Nombre del servidor en session/new: sus herramientas son pasos mcp_<servidor>_<herramienta>.
ACP_TOOLS_SERVER = "zerochat"
ACP_UNNAMED_TOOL = "agent_tool"
ACP_TOOLS_PREFIX = f"mcp_{ACP_TOOLS_SERVER}_"
# Cómo nombra agy cualquier llamada a una herramienta MCP (la herramienta real va en rawInput).
ACP_AGY_MCP_CALL = "call_mcp_tool"
# Los modelos de agy con razonamiento llevan el nivel como sufijo (-low..-xhigh).
ACP_REASONING_SUFFIXES = ("low", "medium", "high", "xhigh")
ACP_REASONING_TO_SUFFIX = {"none": "low", "low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh"}
CLI_REASONING_ORDER = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")
_AGY_MODEL_NAME_SUFFIX = re.compile(r"\s*\((?:low|medium|high|xhigh)\)\s*$", re.IGNORECASE)

PermissionHandler = Callable[[dict], str]
# preamble(loaded) -> texto que va delante del prompt: depende de si la sesión del agente se recargó o es nueva.
Preamble = Callable[[bool], str]
StepHandler = Callable[[dict], None]
NotificationHandler = Callable[[str, dict], None]
# resolve(request, available_models) -> (modelId para session/set_model o None, aviso).
ModelResolver = Callable[["CliTurnRequest", list[str]], tuple[str | None, str | None]]
# tool_name(tool_call) -> nombre de la herramienta cuando el agente no lo da (Copilot solo da un título).
ToolNamer = Callable[[dict], str | None]
PermissionNormalizer = Callable[[dict, dict], dict]


class AcpError(RuntimeError):
    """El agente no pudo atender una petición: no arrancó, murió, respondió con error o no contestó a tiempo."""


@dataclass(frozen=True)
class CliTurnRequest:
    """Lo que una ejecución pide a un adaptador CLI para un turno; cada adaptador usa lo que su agente admite.
    `preamble(loaded)` da lo que va delante del prompt según la sesión se haya recargado o sea nueva, `instructions` es
    el manual para los agentes que lo reciben aparte (codex, claude) y `project_rules`, si el preámbulo o el manual
    llevan ya el bloque del modo proyecto (el agente no debe cargar AGENTS.md por su cuenta). `on_permission(tool_call)`
    devuelve 'allow', 'deny' o 'ask' (sin él se deniega todo), `on_step(update)` recibe cada paso y fragmento de texto,
    y `cancel` o el plazo (`timeout`, en segundos) cancelan el turno."""
    task: str
    cwd: str
    model: str | None
    reasoning: str | None
    reasoning_explicit: bool
    session_id: str | None
    preamble: Preamble | None
    instructions: str
    project_rules: bool
    timeout: float | None
    cancel: threading.Event | None
    on_permission: PermissionHandler | None
    on_step: StepHandler | None
    mcp_servers: list[dict]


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
    warnings: list[str] = field(default_factory=list)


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

    def __init__(self, command: list[str], cwd: str, env: dict[str, str],
                 on_update: StepHandler | None = None,
                 on_request: Callable[[str, dict], dict | None] | None = None, *,
                 on_notification: NotificationHandler | None = None,
                 on_close: Callable[[], None] | None = None):
        self.command = command
        self.cwd = cwd
        self.env = env
        self.on_update = on_update
        self.on_request = on_request
        self.on_notification = on_notification
        self.on_close = on_close
        self.proc: subprocess.Popen | None = None
        self._next_id = 0
        self._lock = threading.Lock()
        # Escribir en el agente puede bloquearse si no lee: va con su propio cerrojo para no parar a los lectores.
        self._write_lock = threading.Lock()
        self._pending: dict[int | str, dict] = {}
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

    def format_error(self, message: str, *, wait_stderr: bool = True) -> str:
        stderr = self._stderr_text(wait=wait_stderr)
        return f"{message} ({stderr})" if stderr else message

    def _send(self, message: dict) -> None:
        proc = self.proc
        if proc is None or proc.stdin is None or proc.poll() is not None:
            raise AcpError(self.format_error("The agent is not running."))
        with self._write_lock:
            try:
                proc.stdin.write(json.dumps(message, ensure_ascii=False) + "\n")
                proc.stdin.flush()
            except (OSError, ValueError) as exc:
                raise AcpError(self.format_error(f"The agent closed its input: {exc}")) from exc

    def _await_reply(self, request_id: int | str, envelope: dict, label: str,
                     timeout: float | None = ACP_REQUEST_TIMEOUT_SECONDS) -> dict:
        """Envía una petición identificada por `request_id` y espera su respuesta en `_pending`."""
        slot: dict = {"event": threading.Event(), "message": None}
        with self._lock:
            self._pending[request_id] = slot
        try:
            self._send(envelope)
            if not slot["event"].wait(timeout):
                raise AcpError(f"{label} did not answer in {timeout:g} s.")
        finally:
            with self._lock:
                self._pending.pop(request_id, None)
        message = slot["message"]
        if not isinstance(message, dict):
            raise AcpError(self.format_error("The agent ended before answering."))
        return message

    def _resolve_pending(self, request_id: int | str | None, message: dict) -> None:
        with self._lock:
            slot = self._pending.get(request_id) if request_id is not None else None
        if slot is not None:
            slot["message"] = message
            slot["event"].set()

    def request(self, method: str, params: dict, timeout: float | None = ACP_REQUEST_TIMEOUT_SECONDS) -> dict:
        """Envía una petición y espera su respuesta (sin plazo con timeout None: un turno dura lo que dure)."""
        with self._lock:
            self._next_id += 1
            request_id = self._next_id
        message = self._await_reply(
            request_id,
            {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params},
            method,
            timeout=timeout,
        )
        if "error" in message:
            error = message["error"] if isinstance(message["error"], dict) else {}
            proc = self.proc
            raise AcpError(self.format_error(f"{method}: {error.get('message') or message['error']}",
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
            if self.on_close is not None:
                self.on_close()

    def _dispatch(self, message: dict) -> None:
        method = message.get("method")
        if method is None:
            self._resolve_pending(message.get("id"), message)
            return
        raw_params = message.get("params")
        params: dict = raw_params if isinstance(raw_params, dict) else {}
        if "id" in message:
            threading.Thread(target=self._answer, args=(message["id"], method, params), daemon=True).start()
        elif self.on_notification is not None:
            self.on_notification(method, params)
        elif method == "session/update" and self.on_update is not None:
            update = params.get("update")
            if isinstance(update, dict):
                self.on_update(update)

    def _answer(self, request_id, method: str, params: dict) -> None:
        try:
            try:
                result = self.on_request(method, params) if self.on_request is not None else None
            except Exception as exc:  # noqa: BLE001 - un fallo al atender se contesta: el agente espera la respuesta.
                reply = {"jsonrpc": "2.0", "id": request_id, "error": {"code": ACP_INTERNAL_ERROR, "message": str(exc)}}
            else:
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


def acp_environment() -> dict[str, str]:
    """El entorno del agente: el del servidor sin SSH_* (agy buscaría su token en un fichero y no en el llavero) ni
    ZEROCHAT_* (token, run_id y permisos de la ejecución), con ~/.local/bin en PATH y HOME válido en Termux."""
    env = {key: value for key, value in os.environ.items() if not key.startswith(ACP_REMOVED_ENV_PREFIXES)}
    env["PATH"] = with_user_local_bin(env.get("PATH"))
    if is_termux_environment():
        env["HOME"] = str(get_user_home())
    return env


def ensure_agy_settings() -> str:
    """Escribe, si hace falta, los ajustes propios de ZeroChat para agy y devuelve el nombre de su carpeta bajo ~/.gemini
    (el valor de `--cli_dir_name`). La escritura es atómica: otra ejecución no lee un fichero a medias. AcpError si no
    se puede escribir."""
    folder = get_user_home() / ".gemini" / ACP_AGY_SETTINGS_DIR
    path = folder / "settings.json"
    wanted = json.dumps(ACP_AGY_SETTINGS, indent=2) + "\n"
    try:
        current = path.read_text(encoding="utf-8")
    except OSError:
        current = None
    if current != wanted:
        try:
            folder.mkdir(parents=True, exist_ok=True)
            handle, temp = tempfile.mkstemp(dir=folder, prefix="settings.", suffix=".tmp")
            try:
                with os.fdopen(handle, "w", encoding="utf-8") as stream:
                    stream.write(wanted)
                os.replace(temp, path)
            except BaseException:
                Path(temp).unlink(missing_ok=True)
                raise
        except OSError as exc:
            raise AcpError(f"agy settings could not be written: {exc}") from exc
    return ACP_AGY_SETTINGS_DIR


def agy_work_dir() -> str:
    """Carpeta raíz propia de agy (~/.gemini)."""
    return str(get_user_home() / ".gemini")


def agy_command() -> list[str]:
    """`agy acp` con la carpeta de ajustes de ZeroChat; sin --sandbox, que no aporta con un permiso por llamada."""
    return [cli_executable(ACP_AGY_EXECUTABLE), "acp", "--stdio", "--cli_dir_name", ensure_agy_settings()]


def _split_agy_model(model_id: str) -> tuple[str, str | None]:
    """Separa (base, sufijo) cuando un identificador de agy termina en un nivel de razonamiento conocido."""
    base, _, suffix = model_id.rpartition("-")
    if base and suffix in ACP_REASONING_SUFFIXES:
        return base, suffix
    return model_id, None


def parse_agy_models(output: str) -> list[dict]:
    """Los modelos de `agy models`: agrupa variantes que solo difieren en el sufijo de razonamiento (-low..-xhigh)
    en un único modelo base con sus niveles soportados, y deja intactos los modelos sin sufijo."""
    grouped: dict[str, dict] = {}
    for line in output.splitlines():
        model_id, _, name = line.partition("\t")
        clean_id = model_id.strip()
        clean_name = name.strip()
        if not clean_id or not clean_name or " " in clean_id:
            continue
        base, suffix = _split_agy_model(clean_id)
        if suffix is None:
            grouped[clean_id] = {"id": clean_id, "name": clean_name, "levels": set()}
            continue
        entry = grouped.get(base)
        if entry is None:
            stripped = _AGY_MODEL_NAME_SUFFIX.sub("", clean_name).strip() or clean_name
            entry = {"id": base, "name": stripped, "levels": set()}
            grouped[base] = entry
        entry["levels"].add(suffix)
    models = []
    for entry in grouped.values():
        item: dict = {"id": entry["id"], "name": entry["name"]}
        if entry["levels"]:
            item["reasoningLevels"] = [level for level in ACP_REASONING_SUFFIXES if level in entry["levels"]]
        models.append(item)
    return models


def list_agy_models() -> list[dict]:
    """Los modelos que ofrece agy a este usuario (`agy models`). AcpError si no está instalado, falla o no responde."""
    try:
        done = subprocess.run([cli_executable(ACP_AGY_EXECUTABLE), "models"], capture_output=True, text=True,
                              timeout=ACP_MODELS_TIMEOUT_SECONDS, env=acp_environment(), stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise AcpError(f"{ACP_AGY_EXECUTABLE} models failed: {exc}") from exc
    models = parse_agy_models(done.stdout)
    if done.returncode != 0 or not models:
        detail = (done.stderr or done.stdout).strip().splitlines()[-1][:300] if (done.stderr or done.stdout).strip() else f"{ACP_AGY_EXECUTABLE} models returned no models."
        raise AcpError(detail)
    return models


def cap_usage_count(raw: dict, key: str) -> int:
    """Lee un contador entero no negativo de tokens y lo acota a RUN_USAGE_MAX."""
    value = raw.get(key)
    return min(value, RUN_USAGE_MAX) if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else 0


def _usage(raw) -> dict:
    """El consumo de `session/prompt` en la forma de las ejecuciones (los tokens de prompt incluyen los de caché)."""
    raw = raw if isinstance(raw, dict) else {}
    cached = cap_usage_count(raw, "cachedReadTokens")
    # ACP no dice cuántas llamadas al modelo hizo el agente en el turno: 0 es «no se sabe» y la interfaz no lo muestra.
    return {"model_calls": 0, "prompt_tokens": min(cap_usage_count(raw, "inputTokens") + cached, RUN_USAGE_MAX),
            "completion_tokens": cap_usage_count(raw, "outputTokens"),
            "cached_tokens": cached, "reasoning_tokens": cap_usage_count(raw, "thoughtTokens"), "estimated": False}


def _raw_output_text(raw) -> str | None:
    """La salida que el agente informa de un paso como texto: tal cual, en `output` (la de un comando de agy) o en
    `content` (Copilot, la de una herramienta MCP); None si no la trae como texto."""
    if isinstance(raw, str):
        return raw
    if isinstance(raw, dict):
        return next((raw[key] for key in ("output", "content") if isinstance(raw.get(key), str)), None)
    return None


def format_mcp_step_name(server: str, tool: str) -> str:
    """Normaliza el nombre de paso de una herramienta MCP: las de ZeroChat llevan `ACP_TOOLS_PREFIX`."""
    if server == ACP_TOOLS_SERVER:
        return f"{ACP_TOOLS_PREFIX}{tool}"
    return f"{server}_{tool}" if server else tool


def _mcp_call(call: dict) -> dict:
    """agy llama a toda herramienta MCP `call_mcp_tool`, con el servidor, la herramienta y los argumentos en rawInput:
    la llamada con su nombre de paso y sus argumentos, como la nombran los demás adaptadores."""
    raw = call.get("rawInput")
    if call.get("name") != ACP_AGY_MCP_CALL or not isinstance(raw, dict):
        return call
    server, tool, args = raw.get("ServerName"), raw.get("ToolName"), raw.get("Arguments")
    if not isinstance(server, str) or not isinstance(tool, str) or not tool:
        return call
    return {**call, "name": format_mcp_step_name(server, tool), "kind": "other",
            "rawInput": args if isinstance(args, dict) else {}}


def _step_output(update: dict) -> str:
    """El resultado legible de un paso: la salida del comando o el texto o diff de su contenido."""
    raw = _raw_output_text(update.get("rawOutput"))
    if raw:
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
    del historial al cargar una sesión). `on_step` recibe las llamadas a herramienta, sus cambios y el texto en vivo."""

    def __init__(self, on_step: StepHandler | None, tool_name: ToolNamer | None = None):
        self.on_step = on_step
        self.tool_name = tool_name
        self._lock = threading.Lock()
        self.active = False
        self.text: list[str] = []
        self.steps: dict[str, dict] = {}
        self.context: tuple[int, int] = (0, 0)

    def set_active(self, active: bool) -> None:
        with self._lock:
            self.active = active

    def __call__(self, update: dict) -> None:
        emit = False
        with self._lock:
            if not self.active:
                return
            kind = update.get("sessionUpdate")
            if kind == "usage_update":
                used, size = update.get("used"), update.get("size")
                if isinstance(used, int) and isinstance(size, int) and not isinstance(used, bool) and size > 0:
                    self.context = (min(max(used, 0), RUN_USAGE_MAX), min(size, RUN_USAGE_MAX))
            elif kind == "agent_message_chunk":
                content = update.get("content")
                if isinstance(content, dict) and isinstance(content.get("text"), str):
                    self.text.append(content["text"])
                    emit = bool(content["text"])
            elif kind in ("tool_call", "tool_call_update") and isinstance(update.get("toolCallId"), str):
                update = _mcp_call(update)
                step = self.steps.setdefault(update["toolCallId"], {"id": update["toolCallId"]})
                for key in ("name", "kind", "title", "rawInput", "status"):
                    if update.get(key) is not None:
                        step[key] = update[key]
                self._name(step, update)
                output = _step_output(update)
                if output:
                    step["output"] = output
                # on_step recibe la salida como texto, como la dan los demás adaptadores (codex, claude).
                raw_text = _raw_output_text(update.get("rawOutput"))
                if raw_text is not None:
                    update = {**update, "rawOutput": raw_text}
                emit = True
        if emit and self.on_step is not None:
            self.on_step(update)

    def _name(self, step: dict, call: dict) -> str | None:
        """Nombra con `tool_name` el paso que el agente no nombró, a partir de su `tool_call` o de su petición de permiso."""
        if "name" not in step and self.tool_name is not None:
            named = self.tool_name(call)
            if named:
                step["name"] = named
        return step.get("name")

    def with_name(self, tool_call: dict) -> dict:
        """La petición de permiso con el nombre de su herramienta, si ella no lo trae; el paso queda también nombrado."""
        if tool_call.get("name") or self.tool_name is None:
            return tool_call
        with self._lock:
            call_id = tool_call.get("toolCallId")
            step = self.steps.setdefault(call_id, {"id": call_id}) if isinstance(call_id, str) else {}
            name = self._name(step, tool_call)
        return {**tool_call, "name": name} if name else tool_call

    def permission_step(self, tool_call: dict) -> dict:
        call_id = tool_call.get("toolCallId")
        with self._lock:
            return dict(self.steps.get(call_id, {})) if isinstance(call_id, str) else {}

    def snapshot(self) -> tuple[str, list[dict], tuple[int, int]]:
        with self._lock:
            steps = [dict(step) for step in self.steps.values() if step.get("status") in ("completed", "failed")]
            return "".join(self.text).strip(), steps, self.context


def _available_models(result: dict) -> list[str]:
    """Lista de modelId disponibles que devuelve `session/new` o `session/load`, si la incluye."""
    models = result.get("models")
    raw = models.get("availableModels") if isinstance(models, dict) else result.get("availableModels")
    if not isinstance(raw, list):
        return []
    return [item["modelId"] for item in raw if isinstance(item, dict) and isinstance(item.get("modelId"), str) and item["modelId"]]


def resolve_cli_effort(reasoning: str, supported: list[str], model_label: str) -> tuple[str | None, str | None]:
    """Ajusta el nivel de razonamiento pedido a los soportados por el modelo: convierte `none` a `low` si hace falta,
    elige el más cercano por debajo o el primero disponible, y avisa si el modelo no admite el nivel o ninguno."""
    if not supported:
        return None, f"Model '{model_label}' does not support reasoning levels; ignoring '{reasoning}'."
    wanted = "low" if reasoning == "none" and "none" not in supported and "low" in supported else reasoning
    if wanted in supported:
        return wanted, None
    idx = CLI_REASONING_ORDER.index(wanted) if wanted in CLI_REASONING_ORDER else -1
    lower = [level for level in CLI_REASONING_ORDER[:idx] if level in supported] if idx > 0 else []
    chosen = lower[-1] if lower else supported[0]
    return chosen, f"Model '{model_label}' does not support reasoning '{reasoning}'; using '{chosen}'."


def safe_permission(call: dict, on_permission: PermissionHandler | None) -> str:
    """Evalúa `on_permission(call)` denegando si no hay manejador o si falla al decidir."""
    if on_permission is None:
        return "deny"
    try:
        return on_permission(call)
    except Exception:  # noqa: BLE001 - un fallo al decidir deniega por seguridad.
        return "deny"


def apply_preamble(prompt: str, preamble: Preamble | None, loaded: bool) -> str:
    """Antepone el preámbulo de sesión (`preamble(loaded)`) cuando no está vacío."""
    before = preamble(loaded) if preamble is not None else ""
    return f"{before}\n\n---\n\n{prompt}" if before else prompt


def start_turn_cancel_watch(done: threading.Event, timeout: float | None, cancel: threading.Event | None,
                            on_interrupt: Callable[[], None], on_force_close: Callable[[], None]
                            ) -> tuple[threading.Event, threading.Event]:
    """Vigila el plazo y la señal `cancel` sin sondeo: pide interrumpir y fuerza el cierre tras el margen de gracia.
    Devuelve `(stop_watch, interrupted)`."""
    stop = threading.Event()
    interrupted = threading.Event()

    def on_cancel() -> None:
        if cancel is not None:
            cancel.wait()
            stop.set()

    def watch() -> None:
        stop.wait(timeout)
        if done.is_set():
            return
        interrupted.set()
        try:
            on_interrupt()
        except AcpError:
            pass
        if not done.wait(ACP_CANCEL_GRACE_SECONDS):
            on_force_close()

    if cancel is not None:
        if cancel.is_set():
            stop.set()
        else:
            threading.Thread(target=on_cancel, daemon=True).start()
    threading.Thread(target=watch, daemon=True).start()
    return stop, interrupted


def resolve_agy_model(model: str | None, reasoning: str | None = None, reasoning_explicit: bool = False,
                      available_models: list[str] | None = None) -> tuple[str | None, str | None]:
    """Resuelve el modelId real para `session/set_model` y devuelve (modelo, aviso si se ajustó el nivel).
    Con `available_models` informado por `agy`, falla con AcpError si el modelo no existe en la sesión."""
    if not isinstance(model, str) or not model:
        return None, None
    base, profile_suffix = _split_agy_model(model)
    if not available_models:
        if reasoning_explicit and profile_suffix is not None and reasoning in ACP_REASONING_TO_SUFFIX:
            return f"{base}-{ACP_REASONING_TO_SUFFIX[reasoning]}", None
        return model, None
    available_set = set(available_models)
    variants = [s for s in ACP_REASONING_SUFFIXES if f"{base}-{s}" in available_set]
    if not variants:
        if model in available_set:
            return model, None
        if base in available_set:
            return base, None
        raise AcpError(f"Model '{model}' is not available in agy; check the profile configuration.")
    if reasoning_explicit and reasoning in ACP_REASONING_TO_SUFFIX:
        wanted = reasoning
    elif profile_suffix is not None:
        wanted = profile_suffix
    else:
        wanted = "medium"
    chosen, warning = resolve_cli_effort(wanted, variants, base)
    return f"{base}-{chosen}", warning


def run_acp_turn(command: list[str], request: CliTurnRequest, *, env: dict[str, str], resolve_model: ModelResolver,
                 tool_name: ToolNamer | None = None,
                 normalize_permission: PermissionNormalizer | None = None) -> AcpTurn:
    """Un turno completo de un agente ACP (`command`, con el entorno `env`): lo arranca, abre (o recarga con
    `request.session_id`) su sesión, fija el modelo que da `resolve_model` y envía el prompt hasta su fin, con el
    preámbulo de `request` según la sesión se haya recargado o sea nueva (también si la guardada ya no existe): el
    agente no tiene manual de sistema ni el historial previo. `request.mcp_servers` son los servidores MCP que el agente
    arranca para la sesión (los de session/new); la cancelación o el plazo envían `session/cancel` y devuelven
    stop_reason 'cancelled'. `tool_name` nombra las llamadas que el agente no nombra (también en sus peticiones de
    permiso). AcpError si el agente falla."""
    collector = _TurnCollector(request.on_step, tool_name)

    def handle_request(method: str, params: dict) -> dict | None:
        if method == "session/request_permission":
            tool_call = _mcp_call(params["toolCall"]) if isinstance(params.get("toolCall"), dict) else {}
            if normalize_permission is not None:
                tool_call = normalize_permission(tool_call, collector.permission_step(tool_call))
            return _permission_reply({**params, "toolCall": collector.with_name(tool_call)}, request.on_permission)
        return None

    client = AcpClient(command, request.cwd, env, collector, handle_request)
    client.start()
    warnings: list[str] = []
    try:
        client.request("initialize", {"protocolVersion": ACP_PROTOCOL_VERSION, "clientCapabilities": {},
                                      "clientInfo": {"name": "zerochat", "version": "1"}})
        session, loaded, available_models = _open_session(client, request.cwd, request.session_id, request.mcp_servers)
        resolved_model, warning = resolve_model(request, available_models)
        if warning:
            warnings.append(warning)
        if resolved_model:
            client.request("session/set_model", {"sessionId": session, "modelId": resolved_model})
        prompt = apply_preamble(request.task, request.preamble, loaded)
        collector.set_active(True)
        started = time.monotonic()
        result = _prompt(client, session, prompt, request.timeout, request.cancel)
        seconds = time.monotonic() - started
    finally:
        client.close()
    raw_usage = result.get("usage") if isinstance(result.get("usage"), dict) else {}
    text, steps, context = collector.snapshot()
    return AcpTurn(text=text, stop_reason=str(result.get("stopReason") or ""),
                   session_id=session, usage=_usage(raw_usage), steps=steps,
                   context_used=context[0], context_size=context[1], seconds=seconds,
                   cache_write_tokens=cap_usage_count(raw_usage, "cachedWriteTokens"),
                   warnings=warnings)


def resolve_agy_turn_model(request: CliTurnRequest, available_models: list[str]) -> tuple[str | None, str | None]:
    """El ModelResolver de agy: el nivel de razonamiento va como sufijo del modelo (resolve_agy_model)."""
    return resolve_agy_model(request.model, request.reasoning, request.reasoning_explicit, available_models)


def run_agy_turn(request: CliTurnRequest) -> AcpTurn:
    """Un turno de agy: el manual y lo previo van en el preámbulo (agy carga además AGENTS.md y GEMINI.md por su cuenta,
    sin forma de evitarlo, así que `project_rules` no cambia nada)."""
    env = {**acp_environment(), AGY_ZEROCHAT_ACP_ENV: "1"}
    return run_acp_turn(agy_command(), request, env=env, resolve_model=resolve_agy_turn_model)


def _open_session(client: AcpClient, cwd: str, session_id: str | None, mcp_servers: list[dict]) -> tuple[str, bool, list[str]]:
    """(sesión, si se recargó una existente, modelos disponibles que informó la sesión)."""
    if session_id:
        try:
            loaded_result = client.request("session/load", {"sessionId": session_id, "cwd": cwd, "mcpServers": mcp_servers})
            return session_id, True, _available_models(loaded_result)
        except AcpError:
            pass  # La sesión ya no existe en el agente: se abre una nueva.
    created = client.request("session/new", {"cwd": cwd, "mcpServers": mcp_servers})
    opened = created.get("sessionId")
    if not isinstance(opened, str) or not opened:
        raise AcpError("The agent did not open a session.")
    return opened, False, _available_models(created)


def _prompt(client: AcpClient, session: str, prompt: str, timeout: float | None, cancel: threading.Event | None) -> dict:
    """session/prompt con plazo y cancelación: cancela sin sondeo en cuanto se pide o vence el plazo."""
    done = threading.Event()
    stop, interrupted = start_turn_cancel_watch(
        done, timeout, cancel, lambda: client.notify("session/cancel", {"sessionId": session}), client.close
    )
    try:
        return client.request("session/prompt", {"sessionId": session, "prompt": [{"type": "text", "text": prompt}]}, timeout=None)
    except AcpError:
        if not interrupted.is_set() and not (cancel is not None and cancel.is_set()):
            raise
        return {"stopReason": "cancelled"}
    finally:
        done.set()
        stop.set()


def _permission_reply(params: dict, on_permission: PermissionHandler | None) -> dict:
    """La respuesta a session/request_permission: la opción de permitir o de rechazar que ofrece el agente."""
    options = [option for option in params.get("options") or [] if isinstance(option, dict)]
    tool_call = params.get("toolCall") if isinstance(params.get("toolCall"), dict) else {}
    verdict = safe_permission(tool_call, on_permission)
    wanted = "allow_once" if verdict == "allow" else "reject_once"
    chosen = next((option for option in options if option.get("kind") == wanted), None)
    if chosen is None or not isinstance(chosen.get("optionId"), str):
        return {"outcome": {"outcome": "cancelled"}}
    return {"outcome": {"outcome": "selected", "optionId": chosen["optionId"]}}
