"""Adaptador de Claude Code (`claude -p` con entrada y salida stream-json) sobre el proceso y la salida de errores de
AcpClient (M103-T21): NDJSON propio, permisos por `control_request` `can_use_tool` y una sesión que se reanuda con
`--resume`."""

from __future__ import annotations

import json
import tempfile
import threading
import time
import uuid

from core.limits import RUN_USAGE_MAX
from run_mode.acp import (
    ACP_CANCEL_GRACE_SECONDS,
    ACP_REQUEST_TIMEOUT_SECONDS,
    ACP_STEP_OUTPUT_MAX,
    AcpClient,
    AcpError,
    AcpTurn,
    PermissionHandler,
    Preamble,
    StepHandler,
    acp_environment,
    cap_usage_count,
)
from run_mode.acp_tools import ACP_TOOLS_PREFIX, ACP_TOOLS_SERVER

CLAUDE_EXECUTABLE = "claude"
# Herramientas nativas que se ofrecen: las de trabajo en el proyecto; fuera quedan las que esperan a una persona
# delante (preguntas, modo plan) o programan trabajo fuera del turno (cron, avisos), que no caben en una ejecución.
CLAUDE_TOOLS = ("Bash", "Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep", "WebSearch", "WebFetch", "Task",
                "ToolSearch", "TodoWrite")
CLAUDE_REASONING_ORDER = ("low", "medium", "high", "xhigh", "max")
# Las herramientas MCP llegan como mcp__<servidor>__<herramienta>.
CLAUDE_MCP_PREFIX = "mcp__"
# Variables con las que Claude Code se detecta dentro de otra sesión suya: el agente de una ejecución es independiente.
CLAUDE_REMOVED_ENV = ("CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT")
CLAUDE_RESUME_MISSING = "No conversation found"
CLAUDE_DENIED_MESSAGE = "ZeroChat's project rules do not allow this action."
CLAUDE_PAUSED_MESSAGE = "The run pauses until the user approves or denies this action."
# Qué se evalúa con las reglas de ZeroChat para cada herramienta nativa: tipo de ACP y campo de la ruta.
_CLAUDE_EDIT_TOOLS = {"Write": "file_path", "Edit": "file_path", "MultiEdit": "file_path", "NotebookEdit": "notebook_path"}
_CLAUDE_READ_TOOLS = {"Read": "file_path", "Glob": "path", "Grep": "path", "LS": "path"}


def claude_environment() -> dict[str, str]:
    env = acp_environment()
    for key in CLAUDE_REMOVED_ENV:
        env.pop(key, None)
    return env


def _claude_mcp_config(mcp_servers: list[dict] | None) -> str:
    """`--mcp-config` con solo los servidores de ZeroChat (con `--strict-mcp-config`, ninguno del usuario)."""
    servers: dict[str, dict] = {}
    for server in mcp_servers or []:
        name = str(server.get("name") or "").strip()
        command = server.get("command")
        if not name or not isinstance(command, str) or not command:
            continue
        entry: dict = {"command": command, "args": [str(arg) for arg in server.get("args") or []]}
        env_map = {str(item["name"]): str(item["value"]) for item in server.get("env") or []
                   if isinstance(item, dict) and item.get("name")}
        if env_map:
            entry["env"] = env_map
        servers[name] = entry
    return json.dumps({"mcpServers": servers}, ensure_ascii=False)


def claude_command(mcp_servers: list[dict] | None = None, *, model: str | None = None, effort: str | None = None,
                   session_id: str | None = None, instructions: str = "") -> list[str]:
    """`claude -p` por stream-json, aislado de los ajustes, hooks y MCPs del usuario (conserva su sesión de claude.ai),
    con los permisos por stdin/stdout y solo las herramientas de CLAUDE_TOOLS más las de ZeroChat."""
    command = [CLAUDE_EXECUTABLE, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
               "--permission-prompt-tool", "stdio", "--permission-mode", "default", "--setting-sources", "",
               "--strict-mcp-config", "--mcp-config", _claude_mcp_config(mcp_servers), "--tools", ",".join(CLAUDE_TOOLS)]
    if model:
        command += ["--model", model]
    if effort:
        command += ["--effort", effort]
    if session_id:
        command += ["--resume", session_id]
    if instructions:
        command += ["--append-system-prompt", instructions]
    return command


class ClaudeClient(AcpClient):
    """Un proceso `claude -p` con stream-json: mensajes NDJSON sin JSON-RPC. Las respuestas a nuestros control_request
    se asocian por request_id; los control_request del agente (permisos) se atienden en su propio hilo; el resto de
    mensajes (system, assistant, user, result) va a `on_message`."""

    def __init__(self, command: list[str], cwd: str, *, on_message, on_control, on_close=None):
        super().__init__(command, cwd, claude_environment(), lambda _: None, lambda _m, _p: None, on_close=on_close)
        self.on_message = on_message
        self.on_control = on_control
        self._controls: dict[str, dict] = {}

    def send(self, message: dict) -> None:
        self._send(message)

    def control(self, request: dict, timeout: float | None = ACP_REQUEST_TIMEOUT_SECONDS) -> dict:
        """Envía un control_request y espera su control_response."""
        request_id = f"zc-{uuid.uuid4().hex[:12]}"
        slot = {"event": threading.Event(), "message": None}
        with self._lock:
            self._controls[request_id] = slot
        try:
            self._send({"type": "control_request", "request_id": request_id, "request": request})
            if not slot["event"].wait(timeout):
                raise AcpError(f"{request.get('subtype')} did not answer in {timeout:g} s.")
        finally:
            with self._lock:
                self._controls.pop(request_id, None)
        response = slot["message"]
        if not isinstance(response, dict):
            raise AcpError(self.format_error("The agent ended before answering."))
        if response.get("subtype") == "error":
            raise AcpError(self.format_error(f"{request.get('subtype')}: {response.get('error') or 'error'}"))
        inner = response.get("response")
        return inner if isinstance(inner, dict) else {}

    def _read_loop(self) -> None:
        try:
            super()._read_loop()
        finally:
            with self._lock:
                slots = list(self._controls.values())
            for slot in slots:
                slot["event"].set()

    def _dispatch(self, message: dict) -> None:
        kind = message.get("type")
        if kind == "control_response":
            response = message.get("response") if isinstance(message.get("response"), dict) else {}
            with self._lock:
                slot = self._controls.get(response.get("request_id"))
            if slot is not None:
                slot["message"] = response
                slot["event"].set()
            return
        if kind == "control_request":
            threading.Thread(target=self._answer_control, args=(message,), daemon=True).start()
            return
        self.on_message(message)

    def _answer_control(self, message: dict) -> None:
        request = message.get("request") if isinstance(message.get("request"), dict) else {}
        request_id = message.get("request_id")
        try:
            result = self.on_control(request)
            response = ({"subtype": "success", "request_id": request_id, "response": result} if result is not None else
                        {"subtype": "error", "request_id": request_id, "error": f"{request.get('subtype')} is not supported"})
            self._send({"type": "control_response", "response": response})
        except AcpError:
            pass


def parse_claude_models(models: list) -> list[dict]:
    """Los modelos de la respuesta a `initialize` en el formato del editor de perfiles (`id`, `name`,
    `reasoningLevels`). Sin `default`: un perfil sin modelo ya usa el de Claude por defecto."""
    parsed = []
    for entry in models:
        if not isinstance(entry, dict):
            continue
        model_id = entry.get("value")
        if not isinstance(model_id, str) or not model_id.strip() or model_id.strip() == "default":
            continue
        item: dict = {"id": model_id.strip(), "name": str(entry.get("displayName") or model_id).strip()}
        levels = _claude_efforts(entry)
        if levels:
            item["reasoningLevels"] = levels
        parsed.append(item)
    return parsed


def _claude_efforts(entry: dict | None) -> list[str]:
    if not isinstance(entry, dict) or entry.get("supportsEffort") is not True:
        return []
    return [level for level in entry.get("supportedEffortLevels") or [] if isinstance(level, str) and level]


def _initialize_claude(client: ClaudeClient) -> list[dict]:
    response = client.control({"subtype": "initialize"})
    models = response.get("models")
    return [entry for entry in models if isinstance(entry, dict)] if isinstance(models, list) else []


def list_claude_models() -> list[dict]:
    """Los modelos de Claude Code, de la respuesta a `initialize` (sin enviar ningún mensaje ni gastar tokens)."""
    client = ClaudeClient(claude_command(), tempfile.gettempdir(), on_message=lambda _: None, on_control=lambda _: None)
    client.start()
    try:
        models = parse_claude_models(_initialize_claude(client))
    finally:
        client.close()
    if not models:
        raise AcpError("claude returned no models.")
    return models


def _find_claude_model(model: str | None, raw_models: list[dict]) -> dict | None:
    wanted = model or "default"
    for entry in raw_models:
        if entry.get("value") == wanted or (model and entry.get("resolvedModel") == model):
            return entry
    return None


def resolve_claude_effort(model: str | None, reasoning: str | None, reasoning_explicit: bool,
                          raw_models: list[dict]) -> tuple[str | None, str | None]:
    """(effort para `--effort` o None, aviso): solo con reasoning explícito; `none` pasa a `low` y un nivel que el modelo
    no admite, al más cercano por debajo. Un modelo que no existe en Claude es un error del perfil."""
    entry = _find_claude_model(model, raw_models)
    if raw_models and model and entry is None:
        raise AcpError(f"Model '{model}' is not available in claude; check the profile configuration.")
    if not reasoning_explicit or not reasoning:
        return None, None
    wanted = "low" if reasoning == "none" else reasoning
    supported = _claude_efforts(entry)
    if not raw_models or wanted in supported:
        return wanted, None
    label = model or "default"
    if not supported:
        return None, f"Model '{label}' does not support reasoning levels; ignoring '{reasoning}'."
    order = CLAUDE_REASONING_ORDER
    lower = [level for level in order[:order.index(wanted)] if level in supported] if wanted in order else []
    chosen = lower[-1] if lower else supported[0]
    return chosen, f"Model '{label}' does not support reasoning '{reasoning}'; using '{chosen}'."


def _claude_step_name(tool: str) -> str:
    """El nombre del paso: las herramientas de ZeroChat (mcp__zerochat__x) como mcp_zerochat_x, igual que con agy."""
    if tool.startswith(CLAUDE_MCP_PREFIX):
        server, _, name = tool[len(CLAUDE_MCP_PREFIX):].partition("__")
        return f"{ACP_TOOLS_PREFIX}{name}" if server == ACP_TOOLS_SERVER else f"{server}_{name}"
    return tool


def claude_tool_call(tool: str, tool_input: dict, cwd: str, tool_use_id=None) -> dict:
    """La llamada en el formato de ACP que decide decide_acp_permission: comandos como execute, ediciones como edit y
    lecturas como read con su ruta; el resto, por su nombre."""
    call: dict = {"toolCallId": tool_use_id, "name": _claude_step_name(tool), "title": tool}
    if tool == "Bash":
        command = str(tool_input.get("command") or "")
        return {**call, "kind": "execute", "title": command, "rawInput": {"CommandLine": command}}
    for kind, fields in (("edit", _CLAUDE_EDIT_TOOLS), ("read", _CLAUDE_READ_TOOLS)):
        if tool in fields:
            path = str(tool_input.get(fields[tool]) or ("" if kind == "edit" else cwd))
            return {**call, "kind": kind, "title": path, "rawInput": {"Path": path}}
    return {**call, "kind": "other", "rawInput": tool_input}


def _claude_tool_title(tool: str, tool_input: dict) -> str:
    for key in ("command", "file_path", "notebook_path", "pattern", "url", "query", "description"):
        value = tool_input.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return tool


def _claude_result_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(block["text"] for block in content
                         if isinstance(block, dict) and isinstance(block.get("text"), str))
    return ""


class _ClaudeCollector:
    """Reúne del flujo de mensajes la sesión, el texto, los pasos, el consumo y el resultado del turno."""

    def __init__(self, on_step: StepHandler | None):
        self.on_step = on_step
        self._lock = threading.Lock()
        self.session_id = ""
        self.initialized = False
        self.texts: list[str] = []
        self.steps: dict[str, dict] = {}
        self.message_ids: list[str] = []
        self.last_usage: dict = {}
        self.result: dict | None = None
        self.done = threading.Event()

    def on_message(self, message: dict) -> None:
        events: list[dict] = []
        with self._lock:
            kind = message.get("type")
            if kind == "system" and message.get("subtype") == "init":
                self.initialized = True
                self.session_id = str(message.get("session_id") or self.session_id)
            elif kind == "assistant":
                events = self._assistant(message.get("message"))
            elif kind == "user":
                events = self._tool_results(message.get("message"))
            elif kind == "result":
                self.result = message
                self.session_id = str(message.get("session_id") or self.session_id)
        if self.on_step is not None:
            for event in events:
                self.on_step(event)
        if kind == "result":
            self.done.set()

    def _assistant(self, message) -> list[dict]:
        if not isinstance(message, dict):
            return []
        message_id = message.get("id")
        if isinstance(message_id, str) and message_id not in self.message_ids:
            self.message_ids.append(message_id)
        if isinstance(message.get("usage"), dict):
            self.last_usage = message["usage"]
        events = []
        for block in message.get("content") or []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "text" and isinstance(block.get("text"), str) and block["text"].strip():
                self.texts.append(block["text"].strip())
                prefix = "\n\n" if len(self.texts) > 1 else ""
                events.append({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": prefix + block["text"]}})
            elif block.get("type") == "tool_use" and isinstance(block.get("id"), str):
                tool = str(block.get("name") or "")
                tool_input = block.get("input") if isinstance(block.get("input"), dict) else {}
                step = {"id": block["id"], "name": _claude_step_name(tool), "kind": "other", "title": _claude_tool_title(tool, tool_input),
                        "rawInput": tool_input, "status": "in_progress", "output": ""}
                self.steps[step["id"]] = step
                events.append({"sessionUpdate": "tool_call", "toolCallId": step["id"], "title": step["title"],
                               "name": step["name"], "kind": step["kind"], "rawInput": tool_input})
        return events

    def _tool_results(self, message) -> list[dict]:
        content = message.get("content") if isinstance(message, dict) else None
        events = []
        for block in content if isinstance(content, list) else []:
            if not isinstance(block, dict) or block.get("type") != "tool_result":
                continue
            step = self.steps.get(block.get("tool_use_id"))
            if step is None:
                continue
            output = _claude_result_text(block.get("content"))
            status = "failed" if block.get("is_error") else "completed"
            step.update(status=status, output=output[:ACP_STEP_OUTPUT_MAX])
            events.append({"sessionUpdate": "tool_call_update", "toolCallId": step["id"], "status": status,
                           "rawOutput": output})
        return events

    def text(self) -> str:
        with self._lock:
            result = self.result or {}
            final = result.get("result")
            if result.get("subtype") == "success" and isinstance(final, str) and final.strip():
                return final.strip()
            return "\n\n".join(self.texts)

    def finished_steps(self) -> list[dict]:
        with self._lock:
            return [dict(step) for step in self.steps.values() if step.get("status") in ("completed", "failed")]

    def metrics(self) -> tuple[dict, int, tuple[int, int]]:
        """(consumo de la ejecución, tokens escritos en caché, (contexto usado, tamaño)) del resultado del turno."""
        with self._lock:
            result = self.result or {}
            raw = result.get("usage") if isinstance(result.get("usage"), dict) else {}
            details = raw.get("output_tokens_details") if isinstance(raw.get("output_tokens_details"), dict) else {}
            cached = cap_usage_count(raw, "cache_read_input_tokens")
            cache_write = cap_usage_count(raw, "cache_creation_input_tokens")
            # Los tokens de prompt incluyen los de caché (como en el resto de ejecuciones).
            prompt = min(cap_usage_count(raw, "input_tokens") + cached + cache_write, RUN_USAGE_MAX)
            usage = {"model_calls": len(self.message_ids), "prompt_tokens": prompt,
                     "completion_tokens": cap_usage_count(raw, "output_tokens"), "cached_tokens": cached,
                     "reasoning_tokens": cap_usage_count(details, "thinking_tokens"), "estimated": False}
            last = self.last_usage
            used = min(sum(cap_usage_count(last, key) for key in
                           ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")), RUN_USAGE_MAX)
            model_usage = result.get("modelUsage") if isinstance(result.get("modelUsage"), dict) else {}
            size = max((cap_usage_count(entry, "contextWindow") for entry in model_usage.values()
                        if isinstance(entry, dict)), default=0)
            return usage, cache_write, ((used, size) if size > 0 else (0, 0))

    def error(self) -> str:
        with self._lock:
            result = self.result or {}
            errors = result.get("errors")
            if isinstance(errors, list) and errors:
                return "; ".join(str(error) for error in errors)[:500]
            return str(result.get("result") or result.get("subtype") or "")


def _claude_permission_handler(cwd: str, on_permission: PermissionHandler | None, cancel: threading.Event | None):
    def on_control(request: dict) -> dict | None:
        if request.get("subtype") != "can_use_tool":
            return None
        tool = str(request.get("tool_name") or "")
        tool_input = request.get("input") if isinstance(request.get("input"), dict) else {}
        call = claude_tool_call(tool, tool_input, cwd, request.get("tool_use_id"))
        blocked = request.get("blocked_path")
        if isinstance(blocked, str) and blocked and call["kind"] in ("edit", "read"):
            call["rawInput"] = {"Path": blocked}
        try:
            verdict = on_permission(call) if on_permission is not None else "deny"
        except Exception:  # noqa: BLE001 - un fallo al decidir deniega por seguridad.
            verdict = "deny"
        if verdict == "allow":
            return {"behavior": "allow", "updatedInput": tool_input}
        # Una petición que pausa la ejecución corta el turno al instante; una denegada por las reglas deja seguir.
        paused = cancel is not None and cancel.is_set()
        return {"behavior": "deny", "message": CLAUDE_PAUSED_MESSAGE if paused else CLAUDE_DENIED_MESSAGE,
                "interrupt": paused}
    return on_control


def _watch_claude_cancel(client: ClaudeClient, collector: _ClaudeCollector, timeout: float | None,
                  cancel: threading.Event | None) -> tuple[threading.Event, threading.Event]:
    """Vigila el plazo y la cancelación: pide a Claude que interrumpa el turno y, si no termina, cierra el proceso.
    Devuelve (fin de la vigilancia, si se interrumpió)."""
    stop, interrupted = threading.Event(), threading.Event()

    def on_cancel() -> None:
        if cancel is not None:
            cancel.wait()
            stop.set()

    def watch() -> None:
        stop.wait(timeout)
        if collector.done.is_set():
            return
        interrupted.set()
        try:
            client.control({"subtype": "interrupt"}, timeout=ACP_CANCEL_GRACE_SECONDS)
        except AcpError:
            pass
        if not collector.done.wait(ACP_CANCEL_GRACE_SECONDS):
            client.close()

    if cancel is not None:
        threading.Thread(target=on_cancel, daemon=True).start()
    threading.Thread(target=watch, daemon=True).start()
    return stop, interrupted


class _ClaudeResumeMissing(Exception):
    """Claude ya no tiene la sesión guardada: termina antes de responder a initialize."""


def _claude_attempt(prompt: str, *, cwd: str, model: str | None, reasoning: str | None, reasoning_explicit: bool,
          session_id: str | None, preamble: Preamble | None, instructions: str, timeout: float | None,
          on_permission: PermissionHandler | None, on_step: StepHandler | None, cancel: threading.Event | None,
          mcp_servers: list[dict] | None, warnings: list[str]) -> tuple[_ClaudeCollector, ClaudeClient, bool]:
    """Un intento de turno en un proceso propio. Devuelve (colector, cliente, si se interrumpió)."""
    collector = _ClaudeCollector(on_step)
    current: list[ClaudeClient] = []

    def launch(effort: str | None) -> ClaudeClient:
        command = claude_command(mcp_servers, model=model, effort=effort, session_id=session_id, instructions=instructions)
        client = ClaudeClient(command, cwd, on_message=collector.on_message,
                              on_control=_claude_permission_handler(cwd, on_permission, cancel),
                              # Solo el cierre del proceso en uso termina el turno (no el de uno relanzado).
                              on_close=lambda: collector.done.set() if current and current[-1] is client else None)
        current.append(client)
        client.start()
        return client

    wanted = ("low" if reasoning == "none" else reasoning) if reasoning_explicit and reasoning else None
    client = launch(wanted)
    try:
        try:
            raw_models = _initialize_claude(client)
        except AcpError as exc:
            if session_id and CLAUDE_RESUME_MISSING in f"{exc} {collector.error()}":
                raise _ClaudeResumeMissing() from exc
            raise
        effort, warning = resolve_claude_effort(model, reasoning, reasoning_explicit, raw_models)
        if effort != wanted:
            # --effort se fija al arrancar: con otro nivel, el proceso se relanza antes de enviar nada (el viejo deja de
            # ser el proceso en uso antes de cerrarlo, para que su cierre no termine el turno).
            current.clear()
            client.close()
            client = launch(effort)
            _initialize_claude(client)
        if warning:
            warnings.append(warning)
    except (AcpError, _ClaudeResumeMissing):
        client.close()
        raise
    before = preamble(bool(session_id)) if preamble is not None else ""
    text = f"{before}\n\n---\n\n{prompt}" if before else prompt
    stop, interrupted = _watch_claude_cancel(client, collector, timeout, cancel)
    try:
        client.send({"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": text}]}})
        collector.done.wait()
    finally:
        stop.set()
    # Una pausa por permiso corta el turno desde la respuesta al permiso: su resultado puede llegar antes que el vigilante.
    return collector, client, interrupted.is_set() or (cancel is not None and cancel.is_set())


def run_claude_turn(prompt: str, *, cwd: str, model: str | None = None, reasoning: str | None = None,
                    reasoning_explicit: bool = False, session_id: str | None = None, preamble: Preamble | None = None,
                    instructions: str = "", timeout: float | None = None,
                    on_permission: PermissionHandler | None = None, on_step: StepHandler | None = None,
                    cancel: threading.Event | None = None, mcp_servers: list[dict] | None = None) -> AcpTurn:
    """Ejecuta un turno completo de Claude Code y devuelve AcpTurn. Una sesión guardada que Claude ya no tiene se
    sustituye por una nueva (con el preámbulo de sesión nueva)."""
    warnings: list[str] = []
    started = time.monotonic()
    options = dict(cwd=cwd, model=model, reasoning=reasoning, reasoning_explicit=reasoning_explicit,
                   preamble=preamble, instructions=instructions, on_permission=on_permission, on_step=on_step,
                   cancel=cancel, mcp_servers=mcp_servers, warnings=warnings, timeout=timeout)
    try:
        collector, client, interrupted = _claude_attempt(prompt, session_id=session_id, **options)
    except _ClaudeResumeMissing:
        collector, client, interrupted = _claude_attempt(prompt, session_id=None, **options)
    try:
        result = collector.result
        if result is None and not interrupted:
            raise AcpError(client.format_error("The agent ended before completing the turn."))
        if result is not None and result.get("is_error") and not interrupted:
            raise AcpError(client.format_error(f"claude: {collector.error() or 'the turn failed'}"))
    finally:
        client.close()
    usage, cache_write, context = collector.metrics()
    return AcpTurn(
        text=collector.text(),
        stop_reason="cancelled" if interrupted else "end_turn",
        session_id=collector.session_id or session_id or "",
        usage=usage,
        steps=collector.finished_steps(),
        context_used=context[0],
        context_size=context[1],
        cache_write_tokens=cache_write,
        seconds=time.monotonic() - started,
        warnings=warnings,
    )
