"""Métodos JSON-RPC zerochat/rag/* con los que el panel RAG gestiona la base de conocimiento del servidor.

Los usa la persona desde la interfaz (no son herramientas del modelo) y la credencial del runner no los alcanza.
"""

from __future__ import annotations

from pathlib import Path
import sqlite3
import uuid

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
    rag_image_stats,
    rag_list_branches,
    rag_list_documents,
    rag_read_document,
    rag_update_branch,
)
from run_mode.run_file import RUN_FILE_IMAGE_LIMIT_KEYS, format_run_request, parse_run_request
from run_mode.run_profiles import profile_uses_cli, resolve_general_profile
from run_mode.state import launch_run_file
from security.context import SecurityContext
from storage.db import get_project_environment, remove_project_rag_branch
from tools.knowledge import KNOWLEDGE_DEFAULT_RESULTS, knowledge_document_items, knowledge_search_hits

# Agente de las ejecuciones que describen imágenes: así aparecen en el historial de Agentes.
RAG_DESCRIBE_AGENT = "rag-images"

def _delete_branch(branch_id) -> bool:
    """Borra la rama y la quita de las ramas activas de todos los proyectos."""
    deleted = rag_delete_branch(branch_id)
    remove_project_rag_branch(branch_id)
    return deleted


def _launch_description(params: dict, ctx: SecurityContext) -> dict:
    """Lanza en el proyecto de la petición una ejecución describeImages de la rama con el perfil elegido (de modelo,
    no de agente CLI), sus topes de tamaño y la instrucción de cada imagen (prompt), validada como su run-file."""
    branch = rag_get_branch(params.get("branchId"))
    if branch is None:
        raise ValueError("La rama no existe")
    profile = resolve_general_profile(params.get("profile"))
    if profile is None or profile_uses_cli(profile["name"]):
        raise ValueError("profile debe ser un perfil de modelo del servidor")
    if not get_project_environment(ctx.key)["saved"]:
        raise ValueError("El proyecto no tiene entorno guardado: guarda sus herramientas y permisos antes de lanzar")
    fields = {"agent": RAG_DESCRIBE_AGENT, "profile": profile["name"], "describeImages": branch["id"], "prompt": params.get("prompt")}
    fields.update({key: params[key] for key in RUN_FILE_IMAGE_LIMIT_KEYS if params.get(key) is not None})
    if not isinstance(fields["prompt"], str):
        raise ValueError("prompt debe ser un texto")
    request = parse_run_request(format_run_request(fields).encode("utf-8"))
    request["conversation_id"] = f"session_{uuid.uuid4()}"
    launched = launch_run_file(request, Path(ctx.workspace_dir))
    return {"conversationId": request["conversation_id"], "runId": launched["run_id"]}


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
    "zerochat/rag/images/stats": lambda p: rag_image_stats(p.get("branchId")),
    "zerochat/rag/documents/read": lambda p: rag_read_document(p.get("branchId"), p.get("documentId"), p.get("kind"), p.get("offset", 0)),
}
_RAG_TABLE = {name: (lambda p, _ctx, h=handler: rpc_result(h(p))) for name, handler in _RAG_HANDLERS.items()}
_RAG_TABLE["zerochat/rag/images/describe"] = lambda p, ctx: rpc_result(_launch_description(p, ctx))
# Búsqueda y catálogo de las ramas del servidor activas en el proyecto, en datos: el navegador los mezcla con su rama local.
_RAG_TABLE["zerochat/rag/search"] = lambda p, ctx: rpc_result(knowledge_search_hits(
    p.get("query"), p.get("document") or "", p.get("limit", KNOWLEDGE_DEFAULT_RESULTS), ctx))
_RAG_TABLE["zerochat/rag/documents"] = lambda p, ctx: rpc_result(knowledge_document_items(p.get("filter") or "", ctx))


def dispatch_rag(method: str, params: dict, ctx: SecurityContext) -> RpcOutcome:
    """Atiende zerochat/rag/*: un dato no válido o una rama o documento inexistente es un parámetro no válido."""
    try:
        return dispatch_table(_RAG_TABLE, method, params, ctx)
    except ValueError as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
    except (sqlite3.Error, OSError) as exc:
        return rpc_error(INTERNAL_ERROR, f"Error en la base de conocimiento: {exc}", str(exc))
