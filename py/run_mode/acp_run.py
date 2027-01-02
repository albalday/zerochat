"""Ejecución desatendida con un perfil CLI (M103): el turno lo hace el agente por su protocolo stdio en lugar del runner
de Node, sin servidor HTTP. Guarda la conversación con la respuesta final (y gráficos render_chart si los hubo), deja
progreso en vivo en step_text, consumo y resultado en la fila de runs y, cuando pide un permiso que las reglas no
deciden, pausa la ejecución (needs_input) con la tarjeta de aprobación de la interfaz."""

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import threading
import time
import uuid
from collections.abc import Callable, Iterable
from dataclasses import dataclass

from core.environment import DETECTED_OS, cli_executable, is_termux_environment
from core.limits import RUN_REASONING_LEVELS, TOOL_WAIT_MAX_SECONDS
from run_mode.acp import AcpError, AcpTurn, CliTurnRequest, acp_environment, agy_work_dir, list_agy_models, run_agy_turn
from run_mode.acp_permissions import ACP_ALLOW, ACP_DENY, allow_acp_work_dir, decide_acp_permission
from run_mode.acp_tools import (
    ASK_USER_TOOL,
    CHART_TOOL,
    acp_tool_name,
    acp_tools_server,
    ask_user_of,
    awaiting_approval_of,
)
from run_mode.claude import claude_work_dir, list_claude_models, run_claude_turn
from run_mode.codex import codex_work_dir, list_codex_models, run_codex_turn
from run_mode.copilot import copilot_work_dir, list_copilot_models, run_copilot_turn
from run_mode.state import (
    RUN_ERROR_MODEL_UNAVAILABLE,
    RUN_PROGRESS_TEXT_MAX,
    RunSession,
    ZEROCHAT_RUN_CHAT_ENV,
    run_conversation_meta,
    used_profile_id,
)
from security.context import SecurityContext, conversation_project, project_context
from security.controller import ACCESS_CONTROLLER
from security.rules import COMMAND_TOOL, POLICY_DENY, POLICY_ASK
from server.tool_calls import apply_run_security, awaiting_approval_payload, evaluate_project_write
from storage.db import (
    AGY_CLI_TYPE,
    CLAUDE_CLI_TYPE,
    CLI_PROFILE_SPECS,
    CODEX_CLI_TYPE,
    COPILOT_CLI_TYPE,
    MAX_CONVERSATION_TITLE_LENGTH,
    append_conversation_messages,
    get_conversation,
    get_conversation_acp,
    get_conversation_first_user_content,
    get_conversation_header,
    get_conversation_last_message,
    get_project_environment,
    iter_conversation_messages_reversed,
    save_conversation,
    set_conversation_acp,
)
from tools.filesystem import read_project_context
from tools.instructions import LEARNED_INSTRUCTIONS_HEADER, get_effective_instructions
from tools.jobs import COMMAND_DEFAULT_TIMEOUT, COMMAND_MAX_TIMEOUT, JOBS
from tools.skills import discover_skills

ACP_NO_TASK_ERROR = "The conversation has no task to run."
ACP_NO_WRITE_ERROR = ("agy edits the project's files without asking, and this project's directory rules forbid writing "
                      "in it: allow W on the project folder or use another profile.")
ACP_WRITE_DENIED_ERROR = "The run was cancelled: the user did not allow agy to edit the project's files without asking."
CLI_PROGRESS_FLUSH_SECONDS = 0.5
# Lo que se le pasa al agente de la conversación que no vio (la previa a su sesión, o la de otro modelo desde su último
# turno): solo mensajes del usuario y respuestas finales, los más recientes, con estos topes.
ACP_HISTORY_MAX_CHARS = 20000
ACP_HISTORY_MESSAGE_MAX_CHARS = 4000
# agy acp no tiene flag para desactivar su ask_question nativa (a diferencia de Copilot --no-ask-user o Claude --tools):
# sin esta nota, el modelo elige ask_question (eager) en vez de la MCP lazy zerochat/ask_user y el turno acaba completed
# en lugar de pausar en needs_input con la tarjeta de opciones.
AGY_ASK_USER_NOTE = (
    "When you need to ask the user a multiple-choice question (e.g., to approve a plan or pick an option), "
    "call the `zerochat` MCP tool `ask_user` (via `call_mcp_tool`), never the built-in `ask_question` tool."
)
# En Termux (Google Play), Go invoca SYS_execve directamente saltándose libtermux-exec.so y falla con permission denied
# al abrir bash: los comandos se ejecutan mediante las herramientas MCP de ZeroChat (Python Bionic con libtermux-exec).
AGY_TERMUX_COMMAND_NOTE = (
    "On Android/Termux, **NEVER** call the built-in `run_command` or `manage_task` tools "
    "(direct Go `fork/exec` fails with `permission denied` under SELinux W^X). "
    "Immediately invoke `call_mcp_tool` with `ServerName: \"zerochat\"`. "
    "**Do not read the MCP schema file first** — the complete parameter schema is below:\n"
    f"- `ToolName: \"run_command\"`, `Arguments`: `{{\"command\": \"<bash line>\"}}` "
    f"(optional: `timeout_seconds` int 1-{COMMAND_MAX_TIMEOUT} default {COMMAND_DEFAULT_TIMEOUT}, "
    "`background` bool default false; runs in the project directory, do not pass `cwd`).\n"
    "- `ToolName: \"check_command\"`, `Arguments`: `{\"job_id\": <int>}` "
    f"(optional: `wait_seconds` int 0-{TOOL_WAIT_MAX_SECONDS} default 0, "
    "`stop` bool default false, `pattern` `|`-separated case-insensitive plain-text substrings)."
)


def cli_profile_model(session: RunSession) -> str | None:
    """El modelo configurado en el perfil CLI de la ejecución, o None si usa el predeterminado del agente."""
    settings = (session.profile_data or {}).get("settings") or {}
    model = settings.get("model")
    return model if isinstance(model, str) and model else None


@dataclass(frozen=True)
class CliAdapter:
    """Lo específico de cada agente CLI; el resto del ciclo de ejecución (historial, preámbulo, pausa, guardado,
    telemetría y herramientas MCP de ZeroChat) es común."""
    requires_project_write: bool
    work_dir: Callable[[], str]
    list_models: Callable[[], list[dict]]
    run_turn: Callable[[CliTurnRequest], AcpTurn]
    slash_mode: tuple[str, ...]
    uses_developer_instructions: bool = False
    ask_user_note: str = ""
    termux_shell_note: str = ""


CLI_ADAPTERS: dict[str, CliAdapter] = {
    # agy carga siempre AGENTS.md y GEMINI.md del proyecto como reglas del workspace (no tiene forma de evitarlo): en
    # modo proyecto recibe las normas dos veces.
    AGY_CLI_TYPE: CliAdapter(
        requires_project_write=True,
        work_dir=agy_work_dir,
        list_models=list_agy_models,
        run_turn=run_agy_turn,
        slash_mode=("-p",),
        ask_user_note=AGY_ASK_USER_NOTE,
        termux_shell_note=AGY_TERMUX_COMMAND_NOTE,
    ),
    CODEX_CLI_TYPE: CliAdapter(
        requires_project_write=False,
        work_dir=codex_work_dir,
        list_models=list_codex_models,
        run_turn=run_codex_turn,
        slash_mode=("exec", "--skip-git-repo-check"),
        uses_developer_instructions=True,
    ),
    # Claude Code pide permiso también para editar dentro del proyecto y recibe el manual con --append-system-prompt.
    # Con --setting-sources "" no carga CLAUDE.md ni AGENTS.md del repositorio, haya o no modo proyecto.
    CLAUDE_CLI_TYPE: CliAdapter(
        requires_project_write=False,
        work_dir=claude_work_dir,
        list_models=list_claude_models,
        run_turn=run_claude_turn,
        slash_mode=("-p",),
        uses_developer_instructions=True,
    ),
    # Copilot pide permiso también para editar dentro del proyecto; el manual va en el preámbulo, como con agy.
    COPILOT_CLI_TYPE: CliAdapter(
        requires_project_write=False,
        work_dir=copilot_work_dir,
        list_models=list_copilot_models,
        run_turn=run_copilot_turn,
        slash_mode=("-p",),
    ),
}


def cli_adapter_for_type(api_type: str | None) -> CliAdapter | None:
    return CLI_ADAPTERS.get(api_type) if isinstance(api_type, str) else None


def cli_adapter_for_session(session: RunSession | None) -> CliAdapter | None:
    settings = ((session.profile_data or {}).get("settings") or {}) if session is not None else {}
    return cli_adapter_for_type(settings.get("apiType"))


def is_cli_run(session: RunSession | None) -> bool:
    """Si la ejecución usa un perfil de agente CLI en lugar del runner de Node."""
    return cli_adapter_for_session(session) is not None


def list_cli_models(api_type: str | None) -> list[dict]:
    """Catálogo de modelos de un tipo de perfil CLI (`zerochat/cli/models`)."""
    adapter = cli_adapter_for_type(api_type)
    if adapter is None:
        raise ValueError(f"Tipo de agente CLI desconocido: {api_type or '(vacío)'}")
    return adapter.list_models()


def _describe(tool: str, args: dict) -> str:
    detail = args.get("command") or args.get("path") or args.get("title") or ""
    return f"{tool} {detail}".strip()


def _task(session: RunSession, last_message: dict | None, pending: dict | None) -> tuple[str | None, bool, bool]:
    """(lo que se le pide al agente, si es un mensaje nuevo del usuario que hay que añadir al historial, si viene del
    último mensaje guardado). Tras una pausa, la decisión de la persona; sin prompt, el último mensaje del usuario,
    que la interfaz ya guardó."""
    if isinstance(session.prompt, str) and session.prompt.strip():
        return session.prompt, True, False
    if pending:
        call = _describe(str(pending.get("tool") or ""), pending.get("args") if isinstance(pending.get("args"), dict) else {})
        if session.approved_call() is not None:
            return f"The user approved this action: {call}. Run it now and carry on with the task.", False, False
        return f"The user denied this action: {call}. Do not run it; carry on with the rest of the task or explain what you could not do.", False, False
    # Sin prompt, la tarea es el mensaje del usuario que la interfaz guardó al final; uno ya respondido no se repite.
    if (last_message and last_message.get("role") == "user" and not last_message.get("_toolEvidence")
            and isinstance(last_message.get("content"), str) and last_message["content"].strip()):
        return last_message["content"], False, True
    return None, False, False


def _transcript_entry(message: dict) -> str | None:
    content = message.get("content")
    if (message.get("role") not in ("user", "assistant") or message.get("_toolEvidence") or message.get("cliCommand")
            or not isinstance(content, str) or not content.strip()):
        return None
    text = content.strip()
    if len(text) > ACP_HISTORY_MESSAGE_MAX_CHARS:
        text = text[:ACP_HISTORY_MESSAGE_MAX_CHARS] + " […]"
    return f"{'User' if message['role'] == 'user' else 'Assistant'}: {text}"


def history_transcript(reversed_messages: Iterable[dict]) -> str:
    """La conversación que el agente no vio, como texto: recorre `reversed_messages` del más reciente al más antiguo
    y conserva solo mensajes del usuario y respuestas finales del asistente hasta ACP_HISTORY_MAX_CHARS."""
    kept: list[str] = []
    size = 0
    omitted_any = False
    for message in reversed_messages:
        entry = _transcript_entry(message)
        if entry is None:
            continue
        if size + len(entry) > ACP_HISTORY_MAX_CHARS:
            omitted_any = True
            break
        kept.append(entry)
        size += len(entry)
    if not kept:
        return ""
    omitted = "[Earlier messages left out.]\n\n" if omitted_any else ""
    return ("Earlier in this conversation, without you (user messages and final answers only; tool calls and results "
            "left out):\n\n" + omitted + "\n\n".join(reversed(kept)))


def _project_context_block(session: RunSession, ctx: SecurityContext, env: dict) -> str:
    enabled = env.get("projectMode", True) if session.project_mode is None else session.project_mode
    if not conversation_project(ctx) or not enabled:
        return ""
    return read_project_context(ctx, env=env).get("block", "")


def _system_instructions(session: RunSession, ctx, adapter: CliAdapter) -> tuple[str, bool]:
    """Compone las instrucciones y señala si incluyen el bloque del proyecto."""
    env = get_project_environment(ctx.key)
    inst = get_effective_instructions(is_agent_run=session.is_agent_run)
    pieces = [inst["format"]]
    if session.is_agent_run:
        pieces.append(session.system_data_prompt)
    else:
        pieces.append(inst["global"])
        if inst["learned"]:
            pieces.append(f"{LEARNED_INSTRUCTIONS_HEADER}\n{inst['learned']}")
    project_block = _project_context_block(session, ctx, env)
    enabled = env.get("enabledTools") or {}
    skills_block = "" if enabled.get("read_file") is False else discover_skills(ctx)["block"]
    ask_user_note = adapter.ask_user_note if adapter.ask_user_note and enabled.get(ASK_USER_TOOL) is not False else ""
    termux_note = (adapter.termux_shell_note if adapter.termux_shell_note and is_termux_environment()
                   and enabled.get(COMMAND_TOOL) is not False else "")
    return "\n\n---\n\n".join(
        part for part in (*pieces, project_block, skills_block, ask_user_note, termux_note) if part
    ), bool(project_block)


def _preamble(conversation_id: str, previous_count: int, state: dict,
              *, instructions: str = "", include_instructions: bool = True):
    """Lo que va delante de la tarea: con una sesión nueva, el manual, el modo proyecto si aplica y toda la conversación
    previa; con una recargada, lo que otro modelo habló desde el último turno del agente (`seen`)."""
    seen = state.get("seen")
    seen = min(seen, previous_count) if isinstance(seen, int) and seen >= 0 else previous_count

    def preamble(loaded: bool) -> str:
        start = seen if loaded else 0
        transcript = ""
        if conversation_id and start < previous_count:
            with iter_conversation_messages_reversed(conversation_id, start_pos=start, end_pos=previous_count) as messages:
                transcript = history_transcript(messages)
        parts = [transcript]
        if not loaded and include_instructions and instructions:
            parts.insert(0, instructions)
        return "\n\n---\n\n".join(part for part in parts if part)
    return preamble


def _message(role: str, content: str, **extra) -> dict:
    return {"id": f"msg_{uuid.uuid4()}", "role": role, "content": content, **extra}


def _pending_messages(partial: str, tool: str, args: dict, payload: dict) -> list[dict]:
    """Lo que la interfaz dibuja como una herramienta a la espera de aprobación: la llamada del asistente y su resultado."""
    call_id = f"call_{uuid.uuid4().hex[:12]}"
    call = {"id": call_id, "type": "function", "function": {"name": tool, "arguments": json.dumps(args, ensure_ascii=False)}}
    return [_message("assistant", partial, tool_calls=[call]),
            _message("tool", json.dumps(payload, ensure_ascii=False), tool_call_id=call_id, name=tool)]


def _step_messages(steps: list[dict]) -> list[dict]:
    """Solo conserva los pasos de herramientas de ZeroChat con vista propia en la conversación (render_chart)."""
    charts = []
    for step in steps:
        raw_name = str(step.get("name") or step.get("kind") or "")
        if step.get("status") != "completed" or acp_tool_name(raw_name) != CHART_TOOL:
            continue
        args = step.get("rawInput") if isinstance(step.get("rawInput"), dict) else {}
        args = {key: value for key, value in args.items() if key != "toolSummary"}
        charts.append((args, step.get("output", "")))
    if not charts:
        return []
    calls, results = [], []
    for args, output in charts:
        call_id = f"call_{uuid.uuid4().hex[:12]}"
        calls.append({"id": call_id, "type": "function",
                      "function": {"name": CHART_TOOL, "arguments": json.dumps(args, ensure_ascii=False)}})
        result = {"success": True, "output": output}
        results.append(_message("tool", json.dumps(result, ensure_ascii=False), tool_call_id=call_id, name=CHART_TOOL))
    return [_message("assistant", "", tool_calls=calls), *results]


class _CliConversation:
    """Estado ligero de la conversación durante un turno CLI: conserva la cabecera y los mensajes nuevos del turno,
    guarda de forma incremental con `append_conversation_messages` y cae a guardado completo solo al crear o truncar."""

    def __init__(self, session: RunSession, stored: dict | None, last_message: dict | None,
                 *, truncate_to: int | None = None):
        self.session = session
        self.conversation_id = session.conversation_id or session.new_conversation_id or ""
        self.stored = stored
        self.base_count = int((stored or {}).get("messageCount") or 0)
        self.last_id = str(last_message.get("id") or "") if isinstance(last_message, dict) else ""
        self.truncate_to = truncate_to
        self.pending: list[dict] = []
        self.saved = False

    def add(self, *messages: dict) -> None:
        self.pending.extend(messages)

    def _title(self) -> str:
        existing = (self.stored or {}).get("title") or ""
        if existing:
            return existing
        first_user = next(
            (m["content"] for m in self.pending if m.get("role") == "user" and isinstance(m.get("content"), str)),
            "",
        )
        if not first_user and self.stored and self.base_count > 0:
            first_user = get_conversation_first_user_content(self.conversation_id)
        return next((line for line in first_user.splitlines() if line.strip()), "").strip()

    def _meta(self) -> dict:
        ctx = project_context()
        project = (self.stored or {}).get("project")
        if project is None:
            project = conversation_project(ctx)
        profile_id = used_profile_id(self.session)
        valid_reasoning = self.session.reasoning if self.session.reasoning in RUN_REASONING_LEVELS else None
        reasoning_effort = None if self.session.agent else (valid_reasoning or (self.stored or {}).get("reasoningEffort"))
        return run_conversation_meta({
            "id": self.conversation_id, "title": self._title()[:MAX_CONVERSATION_TITLE_LENGTH], "project": project,
            "serverRun": True, "profileId": profile_id,
            **({"reasoningEffort": reasoning_effort} if reasoning_effort else {}),
        }, self.session)

    def _full_prefix(self) -> list[dict]:
        if self.truncate_to is not None:
            if self.truncate_to <= 0:
                return []
            return ((get_conversation(self.conversation_id) or {}).get("history") or [])[:self.truncate_to]
        if self.base_count > 0:
            return (get_conversation(self.conversation_id) or {}).get("history") or []
        return []

    def save(self) -> dict:
        meta = self._meta()
        saved = None
        if self.truncate_to is None and self.base_count > 0 and self.last_id:
            saved = append_conversation_messages(meta, self.pending, self.base_count, self.last_id)
        if saved is None:
            saved = save_conversation(meta, [*self._full_prefix(), *self.pending])
        self.stored = saved
        self.base_count = int(saved["messageCount"])
        if self.pending:
            self.last_id = str(self.pending[-1].get("id") or "")
        self.truncate_to = None
        self.pending = []
        self.saved = True
        return saved


class _CliProgressBuffer:
    """Búfer rodante en texto plano del progreso de un turno CLI, acotado al final en RUN_PROGRESS_TEXT_MAX."""

    def __init__(self, publish: Callable[[str], None]):
        self._publish = publish
        self._lock = threading.Lock()
        self._text = ""
        self._after_tool = False
        self._last_flush = 0.0
        self._last_published = ""

    def _append(self, chunk: str) -> None:
        if not self._text:
            chunk = chunk.lstrip()
        if not chunk:
            return
        self._text += chunk
        if len(self._text) > RUN_PROGRESS_TEXT_MAX:
            self._text = "…" + self._text[-(RUN_PROGRESS_TEXT_MAX - 1):]

    def add_tool(self, title: str) -> None:
        clean = title.strip()
        if not clean:
            return
        with self._lock:
            prefix = "\n" if self._text and not self._text.endswith("\n") else ""
            self._append(f"{prefix}▸ {clean}")
            self._after_tool = True
            self._flush_locked(self._text.rstrip(), force=True)

    def add_text(self, chunk: str) -> None:
        if not chunk:
            return
        with self._lock:
            if self._after_tool and not chunk.startswith("\n"):
                self._append("\n")
            self._after_tool = False
            self._append(chunk)
            self._flush_locked(self._text.rstrip(), force=False)

    def _flush_locked(self, snapshot: str, *, force: bool) -> None:
        if not snapshot or snapshot == self._last_published:
            return
        now = time.monotonic()
        if not force and self._last_flush > 0 and (now - self._last_flush) < CLI_PROGRESS_FLUSH_SECONDS:
            return
        self._last_published = snapshot
        self._last_flush = now
        self._publish(snapshot)


def _cli_handlers(session: RunSession, ctx, cancel: threading.Event, blocked: dict, activity: dict,
                  *, deny_native_shell: bool = False):
    """Callbacks de permisos y progreso en vivo de un turno CLI; `activity["events"]` cuenta lo que el agente hizo
    (pasos, texto o permisos), para saber si un fallo llegó antes de que hiciera nada."""
    progress = _CliProgressBuffer(session.set_step)
    block_lock = threading.Lock()

    def block(**fields) -> None:
        """Registra la primera llamada que pausa la ejecución y cancela el turno: los permisos y los pasos llegan de
        hilos distintos y una segunda no debe mezclarse con la primera."""
        with block_lock:
            if blocked:
                return
            blocked.update(fields)
        cancel.set()

    def on_permission(call: dict) -> str:
        activity["events"] += 1
        def ask(tool: str, args: dict, decision) -> str:
            # La llamada que la persona aprobó al reanudar pasa; otra que las reglas no decidan pausa la ejecución.
            if session.take_approved_call(tool, args):
                return ACP_ALLOW
            block(id=call.get("toolCallId"), tool=tool, args=args, decision=decision)
            return ACP_DENY
        return decide_acp_permission(
            call, ctx, ask,
            on_deny=lambda tool, reason: session.add_warning(f"{tool}: {reason}"),
            deny_native_shell=deny_native_shell,
        )

    def on_step(update: dict) -> None:
        activity["events"] += 1
        kind = update.get("sessionUpdate")
        if kind == "tool_call":
            progress.add_tool(str(update.get("title") or ""))
            return
        if kind == "agent_message_chunk":
            content = update.get("content")
            if isinstance(content, dict) and isinstance(content.get("text"), str):
                progress.add_text(content["text"])
            return
        # Una herramienta de ZeroChat que las reglas no deciden vuelve a la espera de la persona: se pausa como las del
        # agente, con su nombre, sus argumentos y la regla que se ofrece; ask_user cede el turno con la pregunta.
        raw_output = update.get("rawOutput")
        waiting = awaiting_approval_of(raw_output)
        if waiting:
            block(id=update.get("toolCallId"), kind="tool_approval", tool=str(waiting.get("toolName") or ""),
                  args=waiting.get("arguments") if isinstance(waiting.get("arguments"), dict) else {}, payload=waiting)
            return
        asked = ask_user_of(raw_output)
        if asked:
            block(id=update.get("toolCallId"), kind="ask_user", tool=ASK_USER_TOOL,
                  args={"question": asked["question"], "options": asked["options"]},
                  payload={"status": "shown_to_user", "note": str(asked.get("note") or "")})

    return on_permission, on_step


def _resumes_project_write(session: RunSession, pending: dict | None) -> bool:
    """Si la ejecución reanuda la pausa por la escritura en el proyecto (sin un mensaje nuevo del usuario)."""
    return bool(pending and pending.get("projectWrite") and isinstance(pending.get("task"), str)
                and isinstance(pending.get("base"), int) and not (isinstance(session.prompt, str) and session.prompt.strip()))


def _project_write_allowed(session: RunSession, ctx, conv: _CliConversation, state: dict, task: str,
                           *, is_new_message: bool, from_history: bool, resume_write: bool) -> bool:
    """Algunos agentes (agy) no piden permiso para editar dentro del proyecto, así que las reglas no pueden decidir cada
    edición: si prohíben W sobre su carpeta la ejecución falla; si no lo deciden, se pregunta una vez antes de lanzar el
    agente (pausa con la tarjeta de aprobación; denegada al reanudar, se cancela). True si puede seguir."""
    status, write_args, decision = evaluate_project_write(ctx)
    if status == POLICY_DENY:
        session.fail(ACP_NO_WRITE_ERROR)
        return False
    if status != POLICY_ASK or session.take_approved_call("write_file", write_args):
        return True
    if state.get("projectWrite") is True or session.allow_project_write:
        return True
    if resume_write:
        session.fail(ACP_WRITE_DENIED_ERROR)
        return False
    base = conv.base_count - (1 if from_history else 0)
    if is_new_message:
        conv.add(_message("user", task))
    payload = awaiting_approval_payload("write_file", write_args, "mcp-proxy", "", decision)
    conv.add(*_pending_messages("", "write_file", write_args, payload))
    saved = conv.save()
    agent_session = state.get("session") if isinstance(state.get("session"), str) else None
    set_conversation_acp(saved["id"], {
        "session": agent_session, **({"seen": state["seen"]} if isinstance(state.get("seen"), int) else {}),
        "pending": {"tool": "write_file", "args": write_args, "projectWrite": True, "task": task, "base": base}})
    session.pause({"kind": "tool_approval", "text": "write_file"})
    return False


def _slash_output(session: RunSession, ctx: SecurityContext, adapter: CliAdapter, task: str) -> str:
    """Ejecuta el texto del usuario como un único argumento y conserva la salida de terminal."""
    api_type = (session.profile_data or {})["settings"]["apiType"]
    executable = CLI_PROFILE_SPECS[api_type]["executable"]
    args = [executable, *adapter.slash_mode, task]
    if DETECTED_OS == "windows":
        # cmd.exe puede reinterpretar argumentos de un .cmd incluso con shell=False.
        native = shutil.which(f"{executable}.exe")
        if native is None:
            return f"{executable}: a native Windows executable (.exe) is required."
        invocation = [native, *args[1:]]
        command = " ".join("'" + re.sub(r"['‘’‚‛]", lambda match: match[0] * 2, arg) + "'" for arg in args)
    else:
        resolved_args = [cli_executable(executable), *adapter.slash_mode, task]
        shell_bin = shutil.which("sh") or "/bin/sh"
        invocation = [shell_bin, "-c", 'exec "$@"', "zerochat", *resolved_args]
        command = shlex.join(args)
    apply_run_security(session.tool_security, ctx)
    decision = ACCESS_CONTROLLER.evaluate_authorization(COMMAND_TOOL, {"command": command}, ctx)
    if not decision.allowed:
        return f"CLI command blocked by project permissions. {decision.details or decision.reason}"
    try:
        job = JOBS.start(command, False, ctx, invocation=(invocation, acp_environment()))
    except (OSError, ValueError) as exc:
        return str(exc)
    timeout = COMMAND_DEFAULT_TIMEOUT if session.timeout_seconds is None else max(
        0.0, session.started_monotonic + session.timeout_seconds - time.monotonic())
    timed_out = not job.done.wait(timeout)
    if timed_out:
        JOBS.stop(job, "timeout")
    output = job.output_since(0)
    if timed_out:
        return f"{output}\n[CLI command timed out.]" if output else "CLI command timed out."
    if output:
        return output
    return f"CLI exited with code {job.exit_code}." if job.exit_code else "The CLI returned no output."


def _run_slash_command(session: RunSession, ctx: SecurityContext, adapter: CliAdapter,
                       conv: _CliConversation, last_message: dict | None) -> bool:
    """Si el último mensaje es un comando /slash desde la interfaz, lo ejecuta y guarda la salida."""
    last = last_message or {}
    command = last.get("content")
    if not (session.prompt is None and last.get("role") == "user" and last.get("cliCommand") is True
            and isinstance(command, str) and command.startswith("/") and os.environ.get(ZEROCHAT_RUN_CHAT_ENV) == "1"):
        return False
    output = _slash_output(session, ctx, adapter, command)
    conv.add(_message("assistant", output, cliCommand=True))
    conv.save()
    session.complete(output)
    return True


def run_acp(session: RunSession) -> None:
    """Hace el turno de la ejecución con el adaptador CLI del perfil y deja en la sesión su resultado: la respuesta, el
    motivo del fallo, el plazo agotado como límite o la pausa por un permiso."""
    adapter = cli_adapter_for_session(session)
    if adapter is None:
        session.fail("Unsupported CLI profile.")
        return
    ctx = project_context()
    conversation_id = session.conversation_id or session.new_conversation_id or ""
    stored = get_conversation_header(conversation_id) if session.conversation_id else None
    last_message = get_conversation_last_message(conversation_id) if stored else None
    conv = _CliConversation(session, stored, last_message)
    if _run_slash_command(session, ctx, adapter, conv, last_message):
        return
    state = get_conversation_acp(conversation_id) if stored else {}
    agent_session = state.get("session") if isinstance(state.get("session"), str) else None
    pending_state = state.get("pending") if isinstance(state.get("pending"), dict) else None
    resume_write = _resumes_project_write(session, pending_state)
    if resume_write and pending_state is not None:
        # Reanudación de la pausa por la escritura en el proyecto: la tarea es la que quedó guardada y la conversación
        # vuelve a lo anterior a ella (la tarjeta de aprobación se retira).
        conv.truncate_to = pending_state["base"]
        previous_count = pending_state["base"]
        task, is_new_message, from_history = pending_state["task"], True, False
    else:
        task, is_new_message, from_history = _task(session, last_message, pending_state)
        previous_count = conv.base_count - (1 if from_history else 0)
    if not task:
        session.fail(ACP_NO_TASK_ERROR)
        return
    project_write = bool(state.get("projectWrite") is True or (adapter.requires_project_write and session.allow_project_write))
    if adapter.requires_project_write and not _project_write_allowed(
            session, ctx, conv, state, task, is_new_message=is_new_message, from_history=from_history,
            resume_write=resume_write):
        return
    allow_acp_work_dir(adapter.work_dir(), ctx)
    instructions, project_rules = _system_instructions(session, ctx, adapter)
    preamble = _preamble(conversation_id if stored else "", previous_count, state,
                         instructions=instructions, include_instructions=not adapter.uses_developer_instructions)
    if is_new_message:
        conv.add(_message("user", task))

    # La lista de agentes se construye a partir del historial persistido, incluso durante el primer turno.
    if session.agent and not stored:
        conv.save()
    cancel = threading.Event()
    blocked: dict = {}
    activity = {"events": 0}
    use_termux_shell = bool(adapter.termux_shell_note and is_termux_environment())
    on_permission, on_step = _cli_handlers(session, ctx, cancel, blocked, activity, deny_native_shell=use_termux_shell)
    remaining = None if session.timeout_seconds is None else max(0.0, session.started_monotonic + session.timeout_seconds - time.monotonic())
    profile_effort = ((session.profile_data or {}).get("settings") or {}).get("reasoningEffort")
    inherit_effort = session.reasoning is None and profile_effort in RUN_REASONING_LEVELS
    try:
        turn = adapter.run_turn(CliTurnRequest(
            task=task, cwd=str(ctx.workspace_dir), model=cli_profile_model(session),
            reasoning=profile_effort if inherit_effort else session.reasoning,
            reasoning_explicit=session.reasoning_explicit or inherit_effort, session_id=agent_session, preamble=preamble,
            instructions=instructions, project_rules=project_rules, timeout=remaining, cancel=cancel,
            on_permission=on_permission, on_step=on_step,
            mcp_servers=[acp_tools_server(str(ctx.workspace_dir), controller=session.controller,
                                          own_id=conversation_id,
                                          tool_security=session.tool_security,
                                          browser_session=session.browser_session,
                                          shell_tools=use_termux_shell)]))
    except AcpError as exc:
        saved_id = conv.conversation_id if conv.saved and not conv.pending else conv.save()["id"]
        if project_write:
            set_conversation_acp(saved_id, {**state, "projectWrite": True})
        # El agente que no arrancó, no abrió sesión o falló antes de hacer nada: el modelo no estuvo disponible.
        session.fail(str(exc)[:500], RUN_ERROR_MODEL_UNAVAILABLE if activity["events"] == 0 else None)
        return
    finally:
        cancel.set()

    for warning in turn.warnings:
        session.add_warning(warning)
    _record_turn(session, conv, turn, blocked, project_write=project_write)


def _turn_stats(turn: AcpTurn) -> dict:
    """Las estadísticas del turno en el mensaje del asistente, con lo que el agente informa de verdad: tokens, caché,
    duración y el contexto de su sesión. agentTurn marca un turno entero de un agente, del que no se sabe cuántas
    llamadas al modelo hizo, así que la interfaz no las cuenta ni muestra velocidad ni latencia."""
    usage = turn.usage
    stats = {"agentTurn": True, "isEstimated": False, "promptTokens": usage.get("prompt_tokens", 0),
             "completionTokens": usage.get("completion_tokens", 0), "cachedTokens": usage.get("cached_tokens", 0),
             "cacheCreationTokens": turn.cache_write_tokens, "reasoningTokens": usage.get("reasoning_tokens", 0),
             "totalSec": f"{turn.seconds:.2f}"}
    if turn.context_size > 0:
        stats.update(contextTokens=turn.context_used, contextLimit=turn.context_size)
    return stats


def _record_turn(session: RunSession, conv: _CliConversation, turn: AcpTurn, blocked: dict,
                 *, project_write: bool = False) -> None:
    """Guarda el turno en la conversación (gráficos render_chart, la respuesta o la llamada a la espera de la persona)
    y deja su resultado en la sesión."""
    with session.lock:
        session.usage = turn.usage
    turn_messages = _step_messages([step for step in turn.steps if step["id"] != blocked.get("id")])
    pending = None
    pause_info = None
    if blocked:
        if blocked.get("kind") == "ask_user":
            turn_messages.extend(_pending_messages(turn.text, ASK_USER_TOOL, blocked["args"], blocked["payload"]))
            pause_info = {"kind": "ask_user", "text": blocked["args"]["question"]}
        else:
            payload = blocked.get("payload") or awaiting_approval_payload(
                blocked["tool"], blocked["args"], "mcp-proxy", "", blocked["decision"]
            )
            turn_messages.extend(_pending_messages(turn.text, blocked["tool"], blocked["args"], payload))
            pending = {"tool": blocked["tool"], "args": blocked["args"]}
            pause_info = {"kind": "tool_approval", "text": pending["tool"]}
    elif turn.text:
        turn_messages.append(_message("assistant", turn.text))
    # Las estadísticas van en el último mensaje del asistente de este turno (la respuesta o la llamada que espera).
    turn_assistant = [message for message in turn_messages if message.get("role") == "assistant"]
    if turn_assistant:
        turn_assistant[-1]["stats"] = _turn_stats(turn)
    conv.add(*turn_messages)
    saved = conv.save()
    # seen: hasta dónde vio el agente la conversación, para pasarle solo lo nuevo si otro modelo sigue antes que él.
    set_conversation_acp(saved["id"], {
        "session": turn.session_id,
        "seen": saved["messageCount"],
        **({"pending": pending} if pending else {}),
        **({"projectWrite": True} if project_write else {}),
    })
    if pause_info:
        session.pause(pause_info)
    elif turn.stop_reason == "cancelled":
        if session.timeout_seconds is not None and time.monotonic() >= session.started_monotonic + session.timeout_seconds:
            session.reach_limit(f"Límite de {session.timeout_seconds} s alcanzado.")
        else:
            session.fail("The agent cancelled the turn.")
    else:
        session.complete(turn.text)
