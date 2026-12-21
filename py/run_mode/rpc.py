"""Métodos zerochat/run/* de control y comunicación con el runner."""

from __future__ import annotations

import hmac
import re
import sqlite3

from core.limits import RUN_USAGE_MAX
from core.logging import log_event
from core.rpc import INTERNAL_ERROR, INVALID_PARAMS, METHOD_NOT_FOUND, RpcOutcome, dispatch_table, rpc_error, rpc_result
from rag.store import rag_describe_image, rag_image_for_description, rag_image_stats, rag_pending_images
from security.context import SecurityContext
from storage.db import (
    get_general_profile_with_key,
    list_general_profiles,
)
from run_mode.launcher import cancel_server_run, start_server_run
from run_mode.state import (
    RUN_ERROR_MODEL_UNAVAILABLE,
    RUN_EXPORT_FORMATS,
    RUN_PROGRESS_TEXT_MAX,
    RunSession,
    _capped,
    current_run_session,
    write_run_state,
)


RUN_PROGRESS_KIND_PATTERN = re.compile(r"[a-z_]{1,32}")
RUN_NEEDS_INPUT_KINDS = ("ask_user", "tool_approval")
# Contadores de zerochat/run/usage (la suma de todas las llamadas al modelo de la ejecución) y su tope.
RUN_USAGE_COUNTERS = ("model_calls", "prompt_tokens", "completion_tokens", "cached_tokens", "reasoning_tokens")


def _rpc_start(params: dict, _ctx: SecurityContext, session: RunSession | None) -> RpcOutcome:
    if session is not None:
        return rpc_error(METHOD_NOT_FOUND, "No disponible dentro de un proceso de ejecución.")
    try:
        return rpc_result(start_server_run(params))
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except OSError as exc:
        return rpc_error(INTERNAL_ERROR, f"Error al iniciar ejecución en servidor: {exc}", str(exc))


def _rpc_cancel(params: dict, ctx: SecurityContext, session: RunSession | None) -> RpcOutcome:
    if session is not None:
        return rpc_error(METHOD_NOT_FOUND, "No disponible dentro de un proceso de ejecución.")
    try:
        return rpc_result(cancel_server_run(params.get("conversation_id")))
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except OSError as exc:
        return rpc_error(INTERNAL_ERROR, f"Error al cancelar ejecución en servidor: {exc}", str(exc))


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


RUN_CONTROL_METHODS = {"zerochat/run/start": _rpc_start, "zerochat/run/cancel": _rpc_cancel}


def dispatch_run(method: str, params: dict, ctx: SecurityContext) -> RpcOutcome:
    """Métodos zerochat/run/*: el control de ejecuciones y los de la interfaz abierta por el modo ejecución."""
    params = params if isinstance(params, dict) else {}
    session = current_run_session()
    if method in RUN_CONTROL_METHODS:
        return RUN_CONTROL_METHODS[method](params, ctx, session)
    if session is None:
        return rpc_error(METHOD_NOT_FOUND, "El servidor no está en modo ejecución.")
    run_id = params.get("run_id")
    if not isinstance(run_id, str) or not hmac.compare_digest(run_id, session.run_id):
        return rpc_error(INVALID_PARAMS, "run_id no válido.")
    return dispatch_table(RUN_SESSION_METHODS, method, params, session)
