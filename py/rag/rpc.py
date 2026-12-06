"""Métodos JSON-RPC zerochat/rag/* con los que el panel RAG gestiona la base de conocimiento del servidor.

Los usa la persona desde la interfaz (no son herramientas del modelo) y la credencial del runner no los alcanza.
"""

from __future__ import annotations

import sqlite3

from core.rpc import INTERNAL_ERROR, INVALID_PARAMS, RpcOutcome, dispatch_table, rpc_error, rpc_result
from rag.store import (
    rag_append_document,
    rag_begin_document,
    rag_commit_document,
    rag_create_branch,
    rag_delete_branch,
    rag_delete_document,
    rag_find_document_by_path,
    rag_find_image,
    rag_get_branch,
    rag_list_branches,
    rag_list_documents,
    rag_read_document,
    rag_update_branch,
)
from storage.db import remove_project_rag_branch

def _delete_branch(branch_id) -> bool:
    """Borra la rama y la quita de las ramas activas de todos los proyectos."""
    deleted = rag_delete_branch(branch_id)
    remove_project_rag_branch(branch_id)
    return deleted


_RAG_HANDLERS = {
    "zerochat/rag/branches/list": lambda p: {"branches": rag_list_branches()},
    "zerochat/rag/branches/get": lambda p: {"branch": rag_get_branch(p.get("branchId"))},
    "zerochat/rag/branches/create": lambda p: {"branch": rag_create_branch(p.get("branch"))},
    "zerochat/rag/branches/update": lambda p: {"branch": rag_update_branch(p.get("branchId"), p.get("branch"))},
    "zerochat/rag/branches/delete": lambda p: {"deleted": _delete_branch(p.get("branchId"))},
    "zerochat/rag/documents/list": lambda p: {"documents": rag_list_documents(p.get("branchId"))},
    "zerochat/rag/documents/find": lambda p: {"document": rag_find_document_by_path(p.get("branchId"), p.get("path"))},
    "zerochat/rag/documents/begin": lambda p: rag_begin_document(p.get("branchId"), p.get("document"), p.get("replaceId")),
    "zerochat/rag/documents/part": lambda p: rag_append_document(p.get("branchId"), p.get("documentId"), p.get("chunks"), p.get("images")),
    "zerochat/rag/documents/commit": lambda p: {"document": rag_commit_document(p.get("branchId"), p.get("documentId"))},
    "zerochat/rag/documents/delete": lambda p: {"deleted": rag_delete_document(p.get("branchId"), p.get("documentId"))},
    "zerochat/rag/images/get": lambda p: {"image": rag_find_image(p.get("documentId"), p.get("imageId"))},
    "zerochat/rag/documents/read": lambda p: rag_read_document(p.get("branchId"), p.get("documentId"), p.get("kind"), p.get("offset", 0)),
}
_RAG_TABLE = {name: (lambda p, h=handler: rpc_result(h(p))) for name, handler in _RAG_HANDLERS.items()}


def dispatch_rag(method: str, params: dict) -> RpcOutcome:
    """Atiende zerochat/rag/*: un dato no válido o una rama o documento inexistente es un parámetro no válido."""
    try:
        return dispatch_table(_RAG_TABLE, method, params)
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except (sqlite3.Error, OSError) as exc:
        return rpc_error(INTERNAL_ERROR, f"Error en la base de conocimiento: {exc}", str(exc))
