"""Métodos JSON-RPC de los datos guardados en SQLite: perfiles del servidor, conversaciones y blobs."""

from __future__ import annotations

import base64

from core.logging import log_event
from core.rpc import INTERNAL_ERROR, INVALID_PARAMS, RpcOutcome, dispatch_table, rpc_error, rpc_result
from run_mode.launcher import cancel_server_run, check_no_active_run
from run_mode.state import current_run_session, forget_conversations, run_conversation_meta
from storage.db import (
    append_conversation_messages,
    conversations_revision,
    delete_conversation,
    delete_conversations,
    delete_general_profile,
    get_blob,
    get_general_profile_with_key,
    get_conversation,
    get_conversation_updated_at,
    has_blobs,
    list_conversation_changes,
    list_conversations,
    purge_agent_conversations,
    list_general_profiles,
    put_blob,
    rename_conversation,
    save_conversation,
    save_general_profile,
    search_conversations,
)


def _guarded(handlers: dict, method: str, params: dict, failure: str) -> RpcOutcome:
    """Atiende el método con su tabla; un ValueError es un parámetro no válido y otro fallo, un error interno."""
    try:
        return dispatch_table(handlers, method, params)
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except Exception as exc:
        return rpc_error(INTERNAL_ERROR, f"{failure}: {exc}", str(exc))


# --- Perfiles del servidor -------------------------------------------------------------


def _save_profile(params: dict) -> RpcOutcome:
    profile_data = params.get("profile")
    if not isinstance(profile_data, dict):
        return rpc_error(INVALID_PARAMS, "profile debe ser un objeto.")
    return rpc_result({"profile": save_general_profile(profile_data)})


def _delete_profile(params: dict) -> RpcOutcome:
    profile_id = params.get("id")
    if not isinstance(profile_id, str) or not profile_id.strip():
        return rpc_error(INVALID_PARAMS, "id debe ser un texto no vacío.")
    return rpc_result({"deleted": delete_general_profile(profile_id)})


def _reveal_profile(params: dict) -> RpcOutcome:
    """El perfil con su API key bajo demanda cuando la interfaz ejecuta en el navegador o edita un perfil
    cuya clave solo está en el servidor (docs/M75-apikeys.md), y deja constancia en el registro."""
    profile_id = params.get("id")
    profile = get_general_profile_with_key(profile_id) if isinstance(profile_id, str) else None
    if profile is None:
        return rpc_error(INVALID_PARAMS, "Perfil del servidor no encontrado.")
    log_event(f"Se entrega a la interfaz el perfil del servidor {profile['name']} con su clave")
    return rpc_result({"profile": profile})


# El listado y lo que devuelve guardar no llevan la API key, solo hasApiKey.
PROFILE_METHODS = {
    "zerochat/profiles/list": lambda _params: rpc_result({"profiles": list_general_profiles()}),
    "zerochat/profiles/reveal": _reveal_profile,
    "zerochat/profiles/save": _save_profile,
    "zerochat/profiles/delete": _delete_profile,
}


def dispatch_profiles(method: str, params: dict) -> RpcOutcome:
    """Perfiles generales almacenados en SQLite en el backend local."""
    return _guarded(PROFILE_METHODS, method, params if isinstance(params, dict) else {}, "Error en gestión de perfiles")


# --- Conversaciones --------------------------------------------------------------------


def _cancel_runs(conversation_ids):
    """Borrar una conversación detiene su ejecución en servidor, si la hay, y el controlador de este proceso la olvida."""
    forget_conversations(conversation_ids)
    for conversation_id in conversation_ids:
        try:
            cancel_server_run(conversation_id)
        except (ValueError, OSError):
            pass


def _rpc_delete_conversations(params: dict) -> RpcOutcome:
    # En bloque, un solo historial (agents: chats o agentes) de un proyecto o de todos.
    if params.get("all") is True or "project" in params:
        deleted_ids = delete_conversations(None if params.get("all") is True else params.get("project"), params.get("agents"),
                                           stop_runs=_cancel_runs)
        return rpc_result({"deleted": True, "count": len(deleted_ids), "conversationsRev": conversations_revision()})
    conv_id = params.get("id")
    if isinstance(conv_id, str) and conv_id.strip():
        _cancel_runs([conv_id])
    return rpc_result({"deleted": delete_conversation(params.get("id")), "conversationsRev": conversations_revision()})


def _rpc_get_conversation(params: dict) -> RpcOutcome:
    conv_id = params.get("id")
    known = params.get("knownUpdatedAt")
    if isinstance(known, int) and not isinstance(known, bool) and isinstance(conv_id, str) and conv_id.strip():
        current = get_conversation_updated_at(conv_id)
        if current is not None and current == known:
            return rpc_result({"unchanged": True, "updatedAt": current})
    after_pos = params.get("afterPosition")
    expected_prev_id = params.get("expectedPrevId")
    return rpc_result({"conversation": get_conversation(conv_id, after_position=after_pos, expected_prev_id=expected_prev_id)})


def _prepare_save_conversation(params: dict) -> dict | None:
    """Valida el sobre de guardado, limpia metadatos internos y comprueba que no haya una ejecución activa."""
    if not isinstance(params, dict):
        raise ValueError("Los parámetros deben ser un objeto")
    raw_conv = params.get("conversation")
    if isinstance(raw_conv, dict) and ("launch" in raw_conv or "agent" in raw_conv):
        raw_conv = {k: v for k, v in raw_conv.items() if k not in ("launch", "agent")}
    conversation = run_conversation_meta(raw_conv)
    # Una ejecución viva es la única que escribe su conversación: la copia de la interfaz la pisaría a medias.
    # En un servidor de ejecución solo llega su runner (M87-D2), que sí guarda la suya.
    conv_id = conversation.get("id") if isinstance(conversation, dict) else None
    if isinstance(conv_id, str) and conv_id:
        session = current_run_session()
        check_no_active_run(conv_id, session.run_id if session else None)
    return conversation


def _rpc_save_conversation(params: dict) -> RpcOutcome:
    conversation = _prepare_save_conversation(params)
    saved = save_conversation(conversation, params.get("messages"))
    return rpc_result({"conversation": saved, "conversationsRev": conversations_revision()})


def _rpc_append_conversation(params: dict) -> RpcOutcome:
    conversation = _prepare_save_conversation(params)
    saved = append_conversation_messages(conversation, params.get("messages"), params.get("appendFrom"), params.get("prevMessageId"))
    if saved is None:
        return rpc_result({"fullSaveRequired": True})
    return rpc_result({"conversation": saved, "conversationsRev": conversations_revision()})


def _rpc_rename_conversation(params: dict) -> RpcOutcome:
    conv_id = params.get("id")
    renamed = rename_conversation(conv_id, params.get("title"))
    updated_at = get_conversation_updated_at(conv_id) if renamed and isinstance(conv_id, str) else None
    return rpc_result({
        "renamed": renamed,
        **({"updatedAt": updated_at} if updated_at is not None else {}),
        **({"conversationsRev": conversations_revision()} if renamed else {}),
    })


def _rpc_list_conversations(params: dict) -> RpcOutcome:
    since_snapshot = params.get("sinceSnapshot")
    if since_snapshot is not None and (not isinstance(since_snapshot, str) or len(since_snapshot) > 32):
        raise ValueError("sinceSnapshot debe ser un cursor de conversación válido")
    # La limpieza diaria de agentes antiguos va antes de listar, así la interfaz recibe ya la lista limpia; si falla,
    # se registra y el listado sigue.
    try:
        forget_conversations(purge_agent_conversations())
    except Exception as exc:
        log_event(f"No se pudo limpiar las conversaciones de agentes antiguas: {exc}")
    if since_snapshot is not None:
        return rpc_result(list_conversation_changes(since_snapshot))
    return rpc_result({"conversations": list_conversations()})


CONVERSATION_METHODS = {
    "zerochat/conversations/list": _rpc_list_conversations,
    "zerochat/conversations/get": _rpc_get_conversation,
    "zerochat/conversations/search": lambda params: rpc_result({"ids": search_conversations(params.get("query") or "")}),
    "zerochat/conversations/save": _rpc_save_conversation,
    "zerochat/conversations/append": _rpc_append_conversation,
    "zerochat/conversations/rename": _rpc_rename_conversation,
    "zerochat/conversations/delete": _rpc_delete_conversations,
}


def dispatch_conversations(method: str, params: dict) -> RpcOutcome:
    """Conversaciones y mensajes almacenados en SQLite en el backend local."""
    return _guarded(CONVERSATION_METHODS, method, params, "Error en gestión de conversaciones")


# --- Blobs (imágenes y adjuntos, aparte de los mensajes) ----------------------------------


def _put_blob(params: dict) -> RpcOutcome:
    raw_data = params.get("data")
    if not raw_data or not isinstance(raw_data, str):
        raise ValueError("El parámetro 'data' debe ser una cadena en base64 no vacía")
    mime_type = params.get("mimeType") or "application/octet-stream"
    if raw_data.startswith("data:") and ";base64," in raw_data:
        header, b64_part = raw_data.split(";base64,", 1)
        if not params.get("mimeType"):
            mime_type = header[5:]
        raw_data = b64_part
    try:
        # validate: un carácter ajeno al base64 es un error, no algo que se descarta guardando otros datos.
        data_bytes = base64.b64decode(raw_data, validate=True)
    except Exception as decode_err:
        raise ValueError(f"Error decodificando base64: {decode_err}") from decode_err
    saved = put_blob(data_bytes, mime_type=mime_type, blob_id=params.get("id"))
    return rpc_result({"id": saved["id"], "mimeType": saved["mime_type"], "size": saved["size"]})


def _get_blob(params: dict) -> RpcOutcome:
    blob = get_blob(params.get("id"))
    if not blob:
        return rpc_result({"blob": None})
    return rpc_result({
        "blob": {
            "id": blob["id"],
            "mimeType": blob["mime_type"],
            "size": blob["size"],
            "data": base64.b64encode(blob["data"]).decode("ascii"),
            "createdAt": blob["created_at"],
        }
    })


BLOB_METHODS = {
    "zerochat/blobs/has": lambda params: rpc_result(has_blobs(params.get("ids") if params.get("ids") is not None else [])),
    "zerochat/blobs/put": _put_blob,
    "zerochat/blobs/get": _get_blob,
}


def dispatch_blobs(method: str, params: dict) -> RpcOutcome:
    """Blobs desacoplados de los mensajes (imágenes y adjuntos) en SQLite."""
    return _guarded(BLOB_METHODS, method, params if isinstance(params, dict) else {}, "Error en gestión de blobs")
