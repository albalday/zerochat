"""Adaptador de Codex CLI (`codex app-server --stdio`) sobre el transporte JSON-RPC de acp.py (M103-T20)."""

from __future__ import annotations

import json
import re
import shlex
import tempfile
import threading
import time
from collections.abc import Callable

from core.limits import RUN_USAGE_MAX
from core.version import SOURCE_BACKEND_VERSION
from run_mode.acp import (
    ACP_CANCEL_GRACE_SECONDS,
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

CODEX_EXECUTABLE = "codex"
CODEX_SANDBOX_MODE = "workspace-write"
CODEX_APPROVAL_POLICY = "untrusted"
CODEX_REASONING_ORDER = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")
CODEX_MODEL_LIST_PAGES = 10
_TOML_BARE_KEY = re.compile(r"^[A-Za-z0-9_-]+$")


def _toml_string(value: str) -> str:
    encoded = json.dumps(value, ensure_ascii=False)
    return encoded.replace("\x7f", "\\u007f")


def _toml_key(key: str) -> str:
    return key if _TOML_BARE_KEY.fullmatch(key) else _toml_string(key)


def _toml_value(value) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        return _toml_string(value)
    if isinstance(value, list):
        return "[" + ", ".join(_toml_value(item) for item in value) + "]"
    if isinstance(value, dict):
        return "{" + ", ".join(f"{_toml_key(str(k))} = {_toml_value(v)}" for k, v in value.items()) + "}"
    raise ValueError(f"Tipo TOML no admitido: {type(value).__name__}")


def _codex_mcp_override(mcp_servers: list[dict] | None) -> str:
    """Serializa la tabla `mcp_servers` para `-c mcp_servers=...` sustituyendo los servidores personales del usuario."""
    table: dict[str, dict] = {}
    for server in mcp_servers or []:
        name = str(server.get("name") or "").strip()
        command = server.get("command")
        if not name or not isinstance(command, str) or not command:
            continue
        entry: dict = {"command": command, "args": [str(arg) for arg in server.get("args") or []]}
        env_items = server.get("env") or []
        env_map = {str(item["name"]): str(item["value"]) for item in env_items if isinstance(item, dict) and item.get("name")}
        if env_map:
            entry["env"] = env_map
        table[name] = entry
    return _toml_value(table)


def codex_command(mcp_servers: list[dict] | None = None) -> list[str]:
    """Comando de `codex app-server --stdio` aislado de los MCPs personales del usuario."""
    return [CODEX_EXECUTABLE, "app-server", "--stdio", "-c", f"mcp_servers={_codex_mcp_override(mcp_servers)}"]


def parse_codex_models(data: list) -> list[dict]:
    """Convierte `model/list.data` al formato del editor de perfiles (`id`, `name`, `reasoningLevels`)."""
    models = []
    for entry in data:
        if not isinstance(entry, dict) or entry.get("hidden") is True:
            continue
        model_id = entry.get("model") or entry.get("id")
        if not isinstance(model_id, str) or not model_id.strip():
            continue
        clean_id = model_id.strip()
        name = str(entry.get("displayName") or clean_id).strip()
        item: dict = {"id": clean_id, "name": name}
        levels = _supported_efforts(entry)
        if levels:
            item["reasoningLevels"] = levels
        models.append(item)
    return models


def _supported_efforts(entry: dict | None) -> list[str]:
    if not isinstance(entry, dict):
        return []
    raw = entry.get("supportedReasoningEfforts") or []
    return [opt["reasoningEffort"] for opt in raw if isinstance(opt, dict) and isinstance(opt.get("reasoningEffort"), str) and opt["reasoningEffort"]]


def _initialize_codex(client: AcpClient) -> None:
    client.request("initialize", {
        "clientInfo": {"name": "zerochat", "version": SOURCE_BACKEND_VERSION},
    })
    client.notify("initialized", {})


def _fetch_raw_codex_models(client: AcpClient) -> list[dict]:
    items: list[dict] = []
    cursor: str | None = None
    for _ in range(CODEX_MODEL_LIST_PAGES):
        params = {"cursor": cursor} if cursor else {}
        result = client.request("model/list", params)
        page = result.get("data")
        if isinstance(page, list):
            items.extend(entry for entry in page if isinstance(entry, dict))
        next_cursor = result.get("nextCursor")
        if not isinstance(next_cursor, str) or not next_cursor:
            break
        cursor = next_cursor
    return items


def list_codex_models() -> list[dict]:
    """Consulta los modelos disponibles en Codex mediante `app-server` (`model/list`, sin gastar tokens)."""
    client = AcpClient(codex_command(), tempfile.gettempdir(), acp_environment(), lambda _: None, lambda _m, _p: None)
    client.start()
    try:
        _initialize_codex(client)
        models = parse_codex_models(_fetch_raw_codex_models(client))
    finally:
        client.close()
    if not models:
        raise AcpError("codex models returned no models.")
    return models


def resolve_codex_model(model: str | None, reasoning: str | None = None, reasoning_explicit: bool = False,
                        raw_models: list[dict] | None = None) -> tuple[str | None, str | None, str | None]:
    """Valida el modelo contra `model/list` y ajusta `effort` si el usuario indicó `reasoning` explícitamente."""
    clean_model = model if isinstance(model, str) and model else None
    entry = _find_codex_model_entry(clean_model, raw_models or [])
    if raw_models and clean_model and entry is None:
        raise AcpError(f"Model '{clean_model}' is not available in codex; check the profile configuration.")
    if not reasoning_explicit or not reasoning:
        return clean_model, None, None
    supported = _supported_efforts(entry)
    if not supported:
        return clean_model, reasoning, None
    wanted = "low" if reasoning == "none" and "none" not in supported and "low" in supported else reasoning
    if wanted in supported:
        return clean_model, wanted, None
    chosen = _closest_effort(wanted, supported)
    label = clean_model or (entry.get("model") if entry else None) or "default"
    return clean_model, chosen, f"Model '{label}' does not support reasoning '{reasoning}'; using '{chosen}'."


def _find_codex_model_entry(model: str | None, raw_models: list[dict]) -> dict | None:
    if model:
        for entry in raw_models:
            if entry.get("model") == model or entry.get("id") == model:
                return entry
        return None
    for entry in raw_models:
        if entry.get("isDefault") and not entry.get("hidden"):
            return entry
    return raw_models[0] if raw_models else None


def _closest_effort(wanted: str, supported: list[str]) -> str:
    if wanted not in CODEX_REASONING_ORDER:
        return supported[0]
    idx = CODEX_REASONING_ORDER.index(wanted)
    lower = [level for level in CODEX_REASONING_ORDER[:idx] if level in supported]
    return lower[-1] if lower else supported[0]


def _codex_usage_breakdown(raw: dict) -> dict[str, int]:
    return {
        "input": cap_usage_count(raw, "inputTokens"),
        "cached": cap_usage_count(raw, "cachedInputTokens"),
        "cache_write": cap_usage_count(raw, "cacheWriteInputTokens"),
        "output": cap_usage_count(raw, "outputTokens"),
        "reasoning": cap_usage_count(raw, "reasoningOutputTokens"),
        "total": cap_usage_count(raw, "totalTokens"),
    }


def _mcp_output_text(item: dict) -> str:
    result = item.get("result")
    if isinstance(result, dict):
        content = result.get("content") or []
        texts = [block["text"] for block in content if isinstance(block, dict) and isinstance(block.get("text"), str)]
        if texts:
            return "\n".join(texts)
    error = item.get("error")
    if isinstance(error, dict) and error.get("message") is not None:
        return str(error["message"])
    return ""


def _file_change_entries(item: dict) -> list[dict]:
    changes = []
    for change in item.get("changes") or []:
        if not isinstance(change, dict):
            continue
        kind = change.get("kind")
        kind_name = kind.get("type") if isinstance(kind, dict) else kind
        changes.append({"path": str(change.get("path") or ""), "kind": str(kind_name or "")})
    return changes


def _codex_step_from_item(item: dict) -> dict | None:
    """Convierte un ThreadItem de Codex en el formato común de paso de AcpTurn, o None si no es herramienta."""
    item_id, kind = item.get("id"), item.get("type")
    if not isinstance(item_id, str) or not isinstance(kind, str):
        return None
    if kind == "commandExecution":
        command = str(item.get("command") or "")
        cwd = item.get("cwd")
        raw_input = {"command": command, **({"cwd": cwd} if isinstance(cwd, str) and cwd else {})}
        return {"id": item_id, "name": "commandExecution", "kind": "execute", "title": command or "commandExecution",
                "rawInput": raw_input, "output": str(item.get("aggregatedOutput") or "")[:ACP_STEP_OUTPUT_MAX]}
    if kind == "fileChange":
        changes = _file_change_entries(item)
        paths = [c["path"] for c in changes if c["path"]]
        diffs = [f"{c.get('path', '')}\n{c.get('diff', '')}" for c in item.get("changes") or [] if isinstance(c, dict)]
        return {"id": item_id, "name": "fileChange", "kind": "edit", "title": ", ".join(paths) or "fileChange",
                "rawInput": {"changes": changes}, "output": "\n".join(diffs)[:ACP_STEP_OUTPUT_MAX]}
    if kind == "mcpToolCall":
        server, tool = str(item.get("server") or ""), str(item.get("tool") or "")
        name = f"{ACP_TOOLS_PREFIX}{tool}" if server == ACP_TOOLS_SERVER else (f"{server}_{tool}" if server else tool)
        args = item.get("arguments") if isinstance(item.get("arguments"), dict) else {}
        return {"id": item_id, "name": name or "mcpToolCall", "kind": "other", "title": tool or name,
                "rawInput": args, "output": _mcp_output_text(item)[:ACP_STEP_OUTPUT_MAX]}
    if kind == "webSearch":
        query = str(item.get("query") or "")
        return {"id": item_id, "name": "webSearch", "kind": "search", "title": query or "webSearch",
                "rawInput": {"query": query}, "output": ""}
    if kind == "imageView":
        path = str(item.get("path") or "")
        return {"id": item_id, "name": "imageView", "kind": "read", "title": path or "imageView",
                "rawInput": {"path": path}, "output": ""}
    return None


class _CodexCollector:
    """Recoge texto, pasos, consumo, contexto y fin del turno desde las notificaciones de Codex app-server."""

    def __init__(self, on_step: StepHandler | None):
        self.on_step = on_step
        self._lock = threading.Lock()
        self.active = False
        self.loaded = False
        self.turn_id: str | None = None
        self.turn_done = threading.Event()
        self.turn_result: dict | None = None
        self.fatal_error: str | None = None
        self.file_changes: dict[str, list[dict]] = {}
        self.message_order: list[str] = []
        self.message_deltas: dict[str, list[str]] = {}
        self.message_texts: dict[str, str] = {}
        self.steps: dict[str, dict] = {}
        self.prev_total: dict[str, int] | None = None
        self.usage = {"model_calls": 0, "prompt_tokens": 0, "completion_tokens": 0,
                      "cached_tokens": 0, "reasoning_tokens": 0, "estimated": False}
        self.cache_write_tokens = 0
        self.context: tuple[int, int] = (0, 0)

    def set_turn_id(self, turn_id: str | None) -> None:
        with self._lock:
            self.turn_id = turn_id

    def set_active(self, active: bool, loaded: bool | None = None) -> None:
        with self._lock:
            if loaded is not None:
                self.loaded = loaded
            self.active = active

    def snapshot_file_changes(self) -> dict[str, list[dict]]:
        with self._lock:
            return {k: list(v) for k, v in self.file_changes.items()}

    def _same_turn(self, params: dict) -> bool:
        if not self.turn_id:
            return True
        turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
        event_turn_id = params.get("turnId") or turn.get("id")
        return not isinstance(event_turn_id, str) or event_turn_id == self.turn_id

    def on_notification(self, method: str, params: dict) -> None:
        with self._lock:
            step_event, done = self._dispatch_notification(method, params)
        if step_event is not None and self.on_step is not None:
            self.on_step(step_event)
        if done:
            self.turn_done.set()

    def _dispatch_notification(self, method: str, params: dict) -> tuple[dict | None, bool]:
        if not self.active:
            if method == "thread/tokenUsage/updated":
                total = (params.get("tokenUsage") or {}).get("total")
                if isinstance(total, dict):
                    self.prev_total = _codex_usage_breakdown(total)
            return None, False
        if not self._same_turn(params):
            return None, False
        if method == "item/agentMessage/delta":
            return self._handle_delta(params), False
        elif method == "item/started":
            return self._handle_item_started(params.get("item")), False
        elif method == "item/completed":
            return self._handle_item_completed(params.get("item")), False
        elif method == "thread/tokenUsage/updated":
            self._handle_token_usage(params.get("tokenUsage"))
        elif method == "turn/completed":
            turn = params.get("turn")
            self.turn_result = turn if isinstance(turn, dict) else {}
            return None, True
        elif method == "error" and params.get("willRetry") is False:
            err = params.get("error") if isinstance(params.get("error"), dict) else {}
            self.fatal_error = str(err.get("message") or "Codex turn failed.")
            return None, True
        return None, False

    def _handle_delta(self, params: dict) -> dict | None:
        item_id, delta = params.get("itemId"), params.get("delta")
        if isinstance(item_id, str) and isinstance(delta, str):
            if item_id not in self.message_deltas:
                self.message_order.append(item_id)
                self.message_deltas[item_id] = []
            self.message_deltas[item_id].append(delta)
            if delta and self.on_step is not None:
                return {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": delta}}
        return None

    def _handle_item_started(self, item) -> dict | None:
        if not isinstance(item, dict):
            return None
        if item.get("type") == "fileChange" and isinstance(item.get("id"), str):
            self.file_changes[item["id"]] = [c for c in item.get("changes") or [] if isinstance(c, dict)]
        step = _codex_step_from_item(item)
        if step is None:
            return None
        step["status"] = "in_progress"
        self.steps[step["id"]] = step
        if self.on_step is None:
            return None
        return {"sessionUpdate": "tool_call", "toolCallId": step["id"], "title": step["title"],
                "name": step["name"], "kind": step["kind"], "rawInput": step["rawInput"]}

    def _handle_item_completed(self, item) -> dict | None:
        if not isinstance(item, dict):
            return None
        if item.get("type") == "agentMessage" and isinstance(item.get("id"), str):
            item_id = item["id"]
            if item_id not in self.message_order:
                self.message_order.append(item_id)
            self.message_texts[item_id] = str(item.get("text") or "")
            return None
        step = _codex_step_from_item(item)
        if step is None:
            return None
        status = "completed" if item.get("status") == "completed" else "failed"
        saved = self.steps.setdefault(step["id"], step)
        saved.update(status=status, rawInput=step["rawInput"], output=step["output"])
        if self.on_step is None:
            return None
        raw_output = _mcp_output_text(item) if item.get("type") == "mcpToolCall" else step["output"]
        return {"sessionUpdate": "tool_call_update", "toolCallId": step["id"],
                "status": status, "rawOutput": raw_output}

    def _handle_token_usage(self, token_usage) -> None:
        if not isinstance(token_usage, dict):
            return
        last_raw = token_usage.get("last") if isinstance(token_usage.get("last"), dict) else None
        total_raw = token_usage.get("total") if isinstance(token_usage.get("total"), dict) else None
        ctx_win = token_usage.get("modelContextWindow")
        if last_raw and isinstance(ctx_win, int) and not isinstance(ctx_win, bool) and ctx_win > 0:
            self.context = (cap_usage_count(last_raw, "inputTokens"), min(ctx_win, RUN_USAGE_MAX))
        delta = self._usage_delta(total_raw, last_raw)
        if delta and any(delta[k] > 0 for k in ("input", "output", "cached", "reasoning", "cache_write")):
            self.usage["model_calls"] += 1
            self.usage["prompt_tokens"] = min(self.usage["prompt_tokens"] + delta["input"], RUN_USAGE_MAX)
            self.usage["completion_tokens"] = min(self.usage["completion_tokens"] + delta["output"], RUN_USAGE_MAX)
            self.usage["cached_tokens"] = min(self.usage["cached_tokens"] + delta["cached"], RUN_USAGE_MAX)
            self.usage["reasoning_tokens"] = min(self.usage["reasoning_tokens"] + delta["reasoning"], RUN_USAGE_MAX)
            self.cache_write_tokens = min(self.cache_write_tokens + delta["cache_write"], RUN_USAGE_MAX)

    def _usage_delta(self, total_raw: dict | None, last_raw: dict | None) -> dict[str, int] | None:
        if total_raw is None:
            return _codex_usage_breakdown(last_raw) if last_raw else None
        total = _codex_usage_breakdown(total_raw)
        if self.prev_total is None:
            self.prev_total = total
            if self.loaded and last_raw is not None:
                return _codex_usage_breakdown(last_raw)
            return total
        if total == self.prev_total or total["total"] < self.prev_total["total"]:
            return None
        delta = {key: max(0, total[key] - self.prev_total[key]) for key in total}
        self.prev_total = total
        return delta

    def text(self) -> str:
        with self._lock:
            parts = []
            for item_id in self.message_order:
                chunk = self.message_texts.get(item_id)
                if chunk is None:
                    chunk = "".join(self.message_deltas.get(item_id) or [])
                if chunk.strip():
                    parts.append(chunk.strip())
            return "\n\n".join(parts)

    def finished_steps(self) -> list[dict]:
        with self._lock:
            return [dict(step) for step in self.steps.values() if step.get("status") in ("completed", "failed")]

    def snapshot_metrics(self) -> tuple[dict, tuple[int, int], int]:
        with self._lock:
            return dict(self.usage), self.context, self.cache_write_tokens


def _permission_decision(allowed: bool, cancel: threading.Event | None) -> str:
    if allowed:
        return "accept"
    if cancel is not None and cancel.is_set():
        return "cancel"
    return "decline"


def _command_approval_reply(params: dict, cwd: str, on_permission: PermissionHandler | None,
                            cancel: threading.Event | None) -> dict:
    command = str(params.get("command") or "")
    cmd_cwd = str(params.get("cwd") or "")
    if cmd_cwd and cmd_cwd != cwd and command:
        command = f"cd {shlex.quote(cmd_cwd)} && {command}"
    call = {"toolCallId": params.get("itemId"), "kind": "execute", "name": "run_command",
            "title": command, "rawInput": {"CommandLine": command}}
    verdict = _safe_permission(call, on_permission)
    return {"decision": _permission_decision(verdict == "allow", cancel)}


def _file_change_paths(params: dict, file_changes: dict[str, list[dict]]) -> list[str]:
    item_id = params.get("itemId")
    changes = file_changes.get(item_id, []) if isinstance(item_id, str) else []
    paths: list[str] = []
    for change in changes:
        path = change.get("path")
        if isinstance(path, str) and path:
            paths.append(path)
        kind = change.get("kind")
        move_path = kind.get("move_path") if isinstance(kind, dict) else None
        if isinstance(move_path, str) and move_path:
            paths.append(move_path)
    if not paths and isinstance(params.get("grantRoot"), str) and params["grantRoot"]:
        paths.append(params["grantRoot"])
    return paths or [""]


def _file_change_approval_reply(params: dict, file_changes: dict[str, list[dict]],
                                on_permission: PermissionHandler | None, cancel: threading.Event | None) -> dict:
    item_id = params.get("itemId")
    for path in _file_change_paths(params, file_changes):
        call = {"toolCallId": item_id, "kind": "edit", "name": "write_file",
                "title": path, "rawInput": {"Path": path}}
        if _safe_permission(call, on_permission) != "allow":
            return {"decision": _permission_decision(False, cancel)}
    return {"decision": "accept"}


def _safe_permission(call: dict, on_permission: PermissionHandler | None) -> str:
    if on_permission is None:
        return "deny"
    try:
        return on_permission(call)
    except Exception:  # noqa: BLE001 - un fallo al decidir deniega por seguridad.
        return "deny"


def _open_codex_thread(client: AcpClient, cwd: str, model: str | None, session_id: str | None,
                       instructions: str) -> tuple[str, bool]:
    """Abre o reanuda el hilo de Codex y devuelve `(thread_id, loaded)`."""
    common = {"cwd": cwd, "approvalPolicy": CODEX_APPROVAL_POLICY, "sandbox": CODEX_SANDBOX_MODE}
    if model:
        common["model"] = model
    if session_id:
        try:
            resumed = client.request("thread/resume", {**common, "threadId": session_id})
            tid = (resumed.get("thread") or {}).get("id") or session_id
            return str(tid), True
        except AcpError:
            pass
    start_params: dict = {**common, "ephemeral": False}
    if instructions:
        start_params["developerInstructions"] = instructions
    started = client.request("thread/start", start_params)
    tid = (started.get("thread") or {}).get("id")
    if not isinstance(tid, str) or not tid:
        raise AcpError("Codex did not open a thread.")
    return tid, False


def _start_codex_cancel_watcher(client: AcpClient, collector: _CodexCollector, thread_id: str,
                                turn_id_holder: list[str], turn_id_ready: threading.Event,
                                timeout: float | None, cancel: threading.Event | None) -> threading.Event:
    """Vigila el plazo y la señal de cancelación e interrumpe el turno de Codex sin sondeo."""
    trigger = threading.Event()

    def on_cancel() -> None:
        if cancel is not None:
            cancel.wait()
            trigger.set()

    def watch() -> None:
        trigger.wait(timeout)
        if collector.turn_done.is_set():
            return
        if turn_id_ready.wait(2.0) and turn_id_holder:
            try:
                client.request("turn/interrupt", {"threadId": thread_id, "turnId": turn_id_holder[0]})
            except AcpError:
                pass
        if not collector.turn_done.wait(ACP_CANCEL_GRACE_SECONDS):
            client.close()

    if cancel is not None:
        if cancel.is_set():
            trigger.set()
        else:
            threading.Thread(target=on_cancel, daemon=True).start()
    threading.Thread(target=watch, daemon=True).start()
    return trigger


def _codex_turn_wait(client: AcpClient, collector: _CodexCollector, thread_id: str, prompt: str,
                     effort: str | None, timeout: float | None, cancel: threading.Event | None) -> dict:
    """Lanza `turn/start` y espera `turn/completed` con cancelación y plazo."""
    turn_id_holder: list[str] = []
    turn_id_ready = threading.Event()
    trigger = _start_codex_cancel_watcher(client, collector, thread_id, turn_id_holder, turn_id_ready, timeout, cancel)
    turn_params: dict = {"threadId": thread_id, "input": [{"type": "text", "text": prompt}]}
    if effort:
        turn_params["effort"] = effort
    try:
        started = client.request("turn/start", turn_params)
        turn_id = (started.get("turn") or {}).get("id")
        if isinstance(turn_id, str) and turn_id:
            collector.set_turn_id(turn_id)
            turn_id_holder.append(turn_id)
        turn_id_ready.set()
        collector.turn_done.wait()
    finally:
        collector.turn_done.set()
        trigger.set()

    if collector.turn_result is None:
        raise AcpError(collector.fatal_error or client.format_error("The agent ended before completing the turn."))
    return collector.turn_result


def _codex_request_handler(cwd: str, collector: _CodexCollector, on_permission: PermissionHandler | None,
                           cancel: threading.Event | None) -> Callable[[str, dict], dict | None]:
    def handle_request(method: str, params: dict) -> dict | None:
        if method == "item/commandExecution/requestApproval":
            return _command_approval_reply(params, cwd, on_permission, cancel)
        if method == "item/fileChange/requestApproval":
            return _file_change_approval_reply(params, collector.snapshot_file_changes(), on_permission, cancel)
        if method == "item/permissions/requestApproval":
            return {"permissions": {}, "scope": "turn"}
        if method == "mcpServer/elicitation/request":
            return {"action": "decline"}
        if method == "item/tool/requestUserInput":
            return {"answers": {}}
        return None
    return handle_request


def run_codex_turn(command: list[str], prompt: str, *, cwd: str, model: str | None = None,
                   reasoning: str | None = None, reasoning_explicit: bool = False,
                   session_id: str | None = None, preamble: Preamble | None = None,
                   instructions: str = "", timeout: float | None = None,
                   on_permission: PermissionHandler | None = None, on_step: StepHandler | None = None,
                   cancel: threading.Event | None = None) -> AcpTurn:
    """Ejecuta un turno completo de Codex (`app-server --stdio`) y devuelve AcpTurn."""
    collector = _CodexCollector(on_step)
    client = AcpClient(
        command, cwd, acp_environment(), lambda _: None,
        _codex_request_handler(cwd, collector, on_permission, cancel),
        on_notification=collector.on_notification,
        on_close=collector.turn_done.set,
    )
    client.start()
    warnings: list[str] = []
    try:
        _initialize_codex(client)
        try:
            raw_models = _fetch_raw_codex_models(client)
        except AcpError:
            raw_models = []
        resolved_model, effort, warning = resolve_codex_model(model, reasoning, reasoning_explicit, raw_models)
        if warning:
            warnings.append(warning)
        thread_id, loaded = _open_codex_thread(client, cwd, resolved_model, session_id, instructions)
        before = preamble(loaded) if preamble is not None else ""
        if before:
            prompt = f"{before}\n\n---\n\n{prompt}"
        collector.set_active(True, loaded=loaded)
        started = time.monotonic()
        turn = _codex_turn_wait(client, collector, thread_id, prompt, effort, timeout, cancel)
        seconds = time.monotonic() - started
    finally:
        client.close()

    status = str(turn.get("status") or "")
    if status == "failed":
        err = turn.get("error") if isinstance(turn.get("error"), dict) else {}
        raise AcpError(str(err.get("message") or collector.fatal_error or "Codex turn failed."))
    stop_reason = "cancelled" if status == "interrupted" else "end_turn"
    usage, context, cache_write_tokens = collector.snapshot_metrics()
    return AcpTurn(
        text=collector.text(),
        stop_reason=stop_reason,
        session_id=thread_id,
        usage=usage,
        steps=collector.finished_steps(),
        context_used=context[0],
        context_size=context[1],
        cache_write_tokens=cache_write_tokens,
        seconds=seconds,
        warnings=warnings,
    )
