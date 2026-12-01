"""Ejecución de un agente con `agy -p` (engine: agy): el CLI Antigravity con la sesión y el plan del usuario, en lugar del
runner de Node de ZeroChat. Una vuelta por proceso: lanza `agy`, guarda la tarea y su respuesta como conversación del
agente y deja en runs el resultado y el consumo, como cualquier otra ejecución (M101-D2)."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import uuid

from core.process import _kill_process_tree
from run_mode.state import AGY_EXECUTABLE, RUN_USAGE_MAX, RunSession, conversation_project
from security.context import project_context
from storage.db import MAX_CONVERSATION_TITLE_LENGTH, get_conversation, get_conversation_launch, save_conversation

# Identificador de conversación de agy: va como argumento de --conversation, así que no puede empezar por '-'.
AGY_CONVERSATION_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
AGY_ERROR_MAX = 500
AGY_SUCCESS = "SUCCESS"
# Lo que `agy` informa en usage, traducido a los contadores de la fila de runs.
AGY_USAGE_COUNTERS = {"prompt_tokens": "input_tokens", "completion_tokens": "output_tokens",
                      "cached_tokens": "cache_read_tokens", "reasoning_tokens": "thinking_tokens"}


def _agy_command(executable: str, session: RunSession, prompt: str, agy_conversation: str | None) -> list[str]:
    # --print=<texto> y no -p <texto>: una tarea que empiece por '-' no se lee como otra opción.
    command = [executable, f"--print={prompt}", "--output-format", "json", "--mode", "accept-edits", "--sandbox"]
    if session.model:
        command += ["--model", session.model]
    if agy_conversation:
        command += ["--conversation", agy_conversation]
    return command


def _counter(value, default: int = 0) -> int:
    """Un contador de consumo que informa agy, o default si no es un entero dentro del tope de la fila de runs."""
    return value if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= RUN_USAGE_MAX else default


def _usage(output: dict) -> dict:
    raw = output.get("usage") if isinstance(output.get("usage"), dict) else {}
    counters = {name: _counter(raw.get(key)) for name, key in AGY_USAGE_COUNTERS.items()}
    return {"model_calls": _counter(output.get("num_turns"), 1), **counters, "estimated": False}


def _launch_agy(command: list[str], timeout: int | None) -> tuple[dict | None, str | None]:
    """Ejecuta agy en la carpeta del proyecto y devuelve su salida JSON, o el motivo del fallo. Pasado el plazo termina
    su árbol de procesos."""
    env = {key: value for key, value in os.environ.items() if not key.startswith("ZEROCHAT_")}
    proc = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            text=True, encoding="utf-8", errors="replace", env=env, cwd=str(project_context().workspace_dir))
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        _kill_process_tree(proc)
        proc.communicate()
        return None, "timeout"
    try:
        output = json.loads(out)
    except ValueError:
        output = None
    if not isinstance(output, dict):
        return None, (err.strip() or out.strip() or f"agy ended with code {proc.returncode} without a result.")[:AGY_ERROR_MAX]
    return output, None


def _save_turn(session: RunSession, task: str, answer: str | None, agy_conversation: str | None) -> None:
    """Añade la tarea (y la respuesta, si la hubo) a la conversación del agente, creándola si es nueva, con su
    lanzamiento y la conversación de agy para continuarla."""
    conversation_id = session.conversation_id or session.new_conversation_id
    stored = get_conversation(conversation_id) if session.conversation_id else None
    history = list((stored or {}).get("history") or [])
    history.append({"id": f"msg_{uuid.uuid4()}", "role": "user", "content": task})
    if answer is not None:
        history.append({"id": f"msg_{uuid.uuid4()}", "role": "assistant", "content": answer})
    launch = {**(session.launch if session.launch is not None else get_conversation_launch(conversation_id) or {})}
    if agy_conversation:
        launch["agyConversation"] = agy_conversation
    first_line = next((line for line in task.splitlines() if line.strip()), "")
    save_conversation({"id": conversation_id, "title": first_line.strip()[:MAX_CONVERSATION_TITLE_LENGTH],
                       "project": conversation_project(project_context()), "agent": session.agent, "launch": launch,
                       "serverRun": True}, history)


def run_agy(session: RunSession) -> None:
    """Ejecuta la vuelta del agente con agy y la deja en la sesión: su respuesta o el motivo del fallo, el plazo
    agotado como límite y el consumo. Con una conversación ya empezada la continúa con --conversation."""
    executable = shutil.which(AGY_EXECUTABLE)
    if executable is None:
        session.fail(f"{AGY_EXECUTABLE} is not installed or not in the PATH.")
        return
    conversation_id = session.conversation_id
    agy_conversation = (get_conversation_launch(conversation_id) or {}).get("agyConversation") if conversation_id else None
    task = session.prompt or ""
    # agy no tiene manual de sistema: el del agente va delante de la tarea, solo en la primera vuelta.
    prompt = task if agy_conversation or not session.system_data_prompt else f"{session.system_data_prompt}\n\n---\n\n{task}"
    output, failure = _launch_agy(_agy_command(executable, session, prompt, agy_conversation), session.timeout_seconds)
    if output is not None:
        returned = output.get("conversation_id")
        agy_conversation = returned if isinstance(returned, str) and AGY_CONVERSATION_PATTERN.fullmatch(returned) else agy_conversation
        with session.lock:
            session.usage = _usage(output)
        answer = output.get("response")
        answer = answer.rstrip() if isinstance(answer, str) else answer
        if output.get("status") == AGY_SUCCESS and isinstance(answer, str):
            _save_turn(session, task, answer, agy_conversation)
            session.complete(answer)
            return
        # agy explica el fallo en `error` (p. ej. un modelo no reconocido): sin ello el controlador no puede corregirlo.
        reason = output.get("error")
        reason = reason.strip().splitlines()[0] if isinstance(reason, str) and reason.strip() else ""
        failure = f"agy ended with status {output.get('status')}{': ' + reason if reason else '.'}"[:AGY_ERROR_MAX]
    _save_turn(session, task, None, agy_conversation)
    if failure == "timeout":
        session.reach_limit(f"Límite de {session.timeout_seconds} s alcanzado.")
    else:
        session.fail(failure or "agy failed.")
