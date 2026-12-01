"""Ejecución desatendida con un perfil agy-cli (M103): el turno lo hace `agy` por ACP en lugar del runner de Node, sin
servidor HTTP. Guarda la conversación como la guarda el runner, deja pasos, consumo y resultado en la fila de runs y,
cuando agy pide un permiso que las reglas no deciden, pausa la ejecución (needs_input) con la tarjeta de aprobación de
la interfaz, que reanuda con la llamada aprobada o denegada."""

from __future__ import annotations

import json
import threading
import time
import uuid

from core.environment import get_no_project_dir
from run_mode.acp import AcpError, agy_command, agy_work_dir, run_acp_turn
from run_mode.acp_permissions import ACP_ALLOW, ACP_DENY, acp_rule_offer, decide_acp_permission
from run_mode.state import RUN_USAGE_COUNTERS, RUN_USAGE_MAX, RunSession
from security.context import normalize_directory_path, project_context
from storage.db import (
    AGY_CLI_TYPE,
    MAX_CONVERSATION_TITLE_LENGTH,
    get_conversation,
    get_conversation_acp,
    save_conversation,
    set_conversation_acp,
)

ACP_NO_TASK_ERROR = "The conversation has no task to run."


def acp_profile_model(session: RunSession) -> str | None:
    """El modelo del perfil agy-cli de la ejecución, o None para el que tenga configurado agy."""
    settings = (session.profile_data or {}).get("settings") or {}
    model = settings.get("model")
    return model if isinstance(model, str) and model else None


def is_acp_run(session: RunSession | None) -> bool:
    """Si la ejecución usa un perfil agy-cli, que hace agy por ACP, y no el runner de Node."""
    settings = ((session.profile_data or {}).get("settings") or {}) if session is not None else {}
    return settings.get("apiType") == AGY_CLI_TYPE


def _describe(tool: str, args: dict) -> str:
    detail = args.get("command") or args.get("path") or ""
    return f"{tool} {detail}".strip()


def _task(session: RunSession, history: list[dict], pending: dict | None) -> tuple[str | None, bool]:
    """(lo que se le pide al agente, si es un mensaje nuevo del usuario que hay que añadir al historial). Tras una pausa,
    la decisión de la persona; sin prompt, el último mensaje del usuario, que la interfaz ya guardó."""
    if session.prompt:
        return session.prompt, True
    if pending:
        call = _describe(str(pending.get("tool") or ""), pending.get("args") if isinstance(pending.get("args"), dict) else {})
        if session.approved_call() is not None:
            return f"The user approved this action: {call}. Run it now and carry on with the task.", False
        return f"The user denied this action: {call}. Do not run it; carry on with the rest of the task or explain what you could not do.", False
    last = next((m for m in reversed(history) if m.get("role") == "user" and isinstance(m.get("content"), str)), None)
    return (last["content"] if last else None), False


def _message(role: str, content: str, **extra) -> dict:
    return {"id": f"msg_{uuid.uuid4()}", "role": role, "content": content, **extra}


def _pending_messages(partial: str, tool: str, args: dict, decision) -> list[dict]:
    """Lo que la interfaz dibuja como una herramienta a la espera de aprobación: la llamada del asistente y su resultado."""
    call_id = f"call_{uuid.uuid4().hex[:12]}"
    result = {"awaitingApproval": True, "toolName": tool, "serverName": "mcp-proxy", "serverId": "", "arguments": args,
              "ruleOffer": acp_rule_offer(tool, args, decision.rule_offer, agy_work_dir()), "details": decision.details,
              "content": [{"type": "text", "text": "This tool needs the user's approval: the run pauses until they answer."}],
              "isError": False}
    call = {"id": call_id, "type": "function", "function": {"name": tool, "arguments": json.dumps(args, ensure_ascii=False)}}
    return [_message("assistant", partial, tool_calls=[call]),
            _message("tool", json.dumps(result, ensure_ascii=False), tool_call_id=call_id, name=tool)]


def _save(session: RunSession, stored: dict | None, history: list[dict]) -> str:
    """Guarda la conversación (nueva o existente) con su historial y devuelve su id."""
    conversation_id = session.conversation_id or session.new_conversation_id or ""
    ctx = project_context()
    project = (stored or {}).get("project")
    if project is None:
        project = "" if ctx.key == normalize_directory_path(str(get_no_project_dir())) else ctx.key
    first_user = next((m["content"] for m in history if m.get("role") == "user" and isinstance(m.get("content"), str)), "")
    title = (stored or {}).get("title") or next((line for line in first_user.splitlines() if line.strip()), "").strip()
    meta = {"id": conversation_id, "title": title[:MAX_CONVERSATION_TITLE_LENGTH], "project": project,
            "agent": session.agent, "serverRun": True, "profileId": session.used_profile}
    if session.launch is not None:
        meta["launch"] = session.launch
    save_conversation(meta, history)
    return conversation_id


def _run_usage(raw: dict) -> dict:
    counters = {key: min(max(int(raw.get(key) or 0), 0), RUN_USAGE_MAX) for key in RUN_USAGE_COUNTERS}
    return {**counters, "estimated": False}


def run_acp(session: RunSession) -> None:
    """Hace el turno de la ejecución con agy y deja en la sesión su resultado: la respuesta, el motivo del fallo, el
    plazo agotado como límite o la pausa por un permiso."""
    ctx = project_context()
    conversation_id = session.conversation_id or session.new_conversation_id or ""
    stored = get_conversation(conversation_id) if session.conversation_id else None
    history = list((stored or {}).get("history") or [])
    state = get_conversation_acp(conversation_id) if stored else {}
    agent_session = state.get("session") if isinstance(state.get("session"), str) else None
    task, is_new_message = _task(session, history, state.get("pending") if isinstance(state.get("pending"), dict) else None)
    if not task:
        session.fail(ACP_NO_TASK_ERROR)
        return
    if is_new_message:
        history.append(_message("user", task))
    # agy no tiene manual de sistema: el del agente va delante de la tarea, solo al abrir su sesión.
    prompt = task if agent_session or not session.system_data_prompt else f"{session.system_data_prompt}\n\n---\n\n{task}"

    cancel = threading.Event()
    blocked: dict = {}

    def ask(tool: str, args: dict, decision) -> str:
        # La llamada que la persona aprobó al reanudar pasa; cualquier otra que las reglas no decidan pausa la ejecución.
        if session.take_approved_call(tool, args):
            return ACP_ALLOW
        if not blocked:
            blocked.update(tool=tool, args=args, decision=decision)
            cancel.set()
        return ACP_DENY

    remaining = None if session.timeout_seconds is None else max(1.0, session.started_monotonic + session.timeout_seconds - time.monotonic())
    try:
        turn = run_acp_turn(
            agy_command(), prompt, cwd=str(ctx.workspace_dir), model=acp_profile_model(session), session_id=agent_session,
            timeout=remaining, cancel=cancel, on_permission=lambda call: decide_acp_permission(call, ctx, ask),
            on_step=lambda update: session.set_step(str(update.get("title") or "")) if update.get("sessionUpdate") == "tool_call" else None)
    except AcpError as exc:
        _save(session, stored, history)
        session.fail(str(exc)[:500])
        return

    with session.lock:
        session.usage = _run_usage(turn.usage)
    pending = None
    if blocked:
        history.extend(_pending_messages(turn.text, blocked["tool"], blocked["args"], blocked["decision"]))
        pending = {"tool": blocked["tool"], "args": blocked["args"]}
    elif turn.text:
        history.append(_message("assistant", turn.text))
    saved_id = _save(session, stored, history)
    set_conversation_acp(saved_id, {"session": turn.session_id, **({"pending": pending} if pending else {})})
    if pending:
        session.pause({"kind": "tool_approval", "text": pending["tool"]})
    elif turn.stop_reason == "cancelled":
        session.reach_limit(f"Límite de {session.timeout_seconds} s alcanzado.")
    else:
        session.complete(turn.text)
