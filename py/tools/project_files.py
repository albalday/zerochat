"""Navegador de ficheros del proyecto para la interfaz: lista, lee, descarga, edita y borra sin salir de su carpeta.

Lo usa la persona, no el modelo: lo limita la carpeta del proyecto de la petición, no el motor de permisos.
"""

from __future__ import annotations

import base64
import codecs
import hashlib
import os
import shutil
from pathlib import Path

from security.context import SecurityContext, normalize_directory_path
from tools.common import FileConflictError, _atomic_write_text
from tools.instructions import read_instruction_file, write_instruction_file
from tools.skills import resolve_skill_file

# Entradas de una carpeta en una respuesta: una carpeta con más (node_modules) avisa de las que faltan.
MAX_LIST_ENTRIES = 2000
# Bytes del comienzo que deciden si un fichero es texto: un byte nulo o un UTF-8 no válido lo hacen binario.
TEXT_SNIFF_BYTES = 8192
# Un texto más grande no se abre en una pestaña: se descarga.
MAX_TEXT_VIEW_BYTES = 2 * 1024 * 1024
DOWNLOAD_PAGE_BYTES = 512 * 1024
MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024
# Cuerpo HTTP de zerochat/files/write: el texto que se guarda, como el que se abre, no pasa de MAX_TEXT_VIEW_BYTES,
# pero en JSON un carácter de control ocupa hasta 6 bytes (\u0001); el margen cubre path y expected.
MAX_FILE_WRITE_BODY_BYTES = 6 * MAX_TEXT_VIEW_BYTES + 64 * 1024
# El fichero cambió en disco desde que la interfaz lo leyó: se guarda solo si la persona lo recarga.
FILE_CONFLICT_CODE = -32004


def _project_root(ctx: SecurityContext) -> Path:
    return ctx.workspace_dir.resolve()


def _inside(ctx: SecurityContext, path) -> tuple[Path, Path]:
    """La ruta pedida, resuelta con sus enlaces simbólicos, y la raíz; ValueError si sale de la carpeta del proyecto."""
    root = _project_root(ctx)
    if path in (None, ""):
        return root, root
    if not isinstance(path, str):
        raise ValueError("path debe ser una cadena.")
    target = ctx.absolute(path)
    if target != root and root not in target.parents:
        raise ValueError("La ruta queda fuera de la carpeta del proyecto.")
    return target, root


def _relative(target: Path, root: Path) -> str:
    return "" if target == root else target.relative_to(root).as_posix()


def list_project_dir(params: dict, ctx: SecurityContext) -> dict:
    """Carpetas primero y después ficheros, por nombre, con su tamaño y fecha; como mucho MAX_LIST_ENTRIES."""
    target, root = _inside(ctx, params.get("path"))
    if not target.is_dir():
        raise ValueError("La carpeta no existe.")
    entries = []
    with os.scandir(target) as items:
        for item in items:
            try:
                is_dir = item.is_dir()
                info = item.stat()
            except OSError:
                continue
            entries.append({
                "name": item.name,
                "type": "dir" if is_dir else "file",
                "size": None if is_dir else info.st_size,
                "modified": int(info.st_mtime * 1000),
            })
    entries.sort(key=lambda entry: (entry["type"] != "dir", entry["name"].lower(), entry["name"]))
    return {
        "path": _relative(target, root),
        "entries": entries[:MAX_LIST_ENTRIES],
        "total": len(entries),
        "truncated": len(entries) > MAX_LIST_ENTRIES,
    }


def _regular_file(params: dict, ctx: SecurityContext) -> tuple[Path, Path]:
    target, root = _inside(ctx, params.get("path"))
    if not target.is_file():
        raise ValueError("El fichero no existe.")
    return target, root


def read_project_file(params: dict, ctx: SecurityContext) -> dict:
    """El texto de un fichero, o que es binario o demasiado grande para abrirlo (entonces se descarga)."""
    target, root = _regular_file(params, ctx)
    return read_text_file(target, _relative(target, root))


def read_text_file(target: Path, label: str) -> dict:
    size = target.stat().st_size
    result = {"path": label, "size": size}
    with open(target, "rb") as handle:
        head = handle.read(TEXT_SNIFF_BYTES)
    try:
        # Incremental: un carácter de varios bytes cortado al final del comienzo no lo hace binario.
        codecs.getincrementaldecoder("utf-8")().decode(head, final=len(head) == size)
    except UnicodeDecodeError:
        return {**result, "binary": True}
    if b"\0" in head:
        return {**result, "binary": True}
    if size > MAX_TEXT_VIEW_BYTES:
        return {**result, "binary": False, "too_large": True}
    data = target.read_bytes()
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return {**result, "binary": True}
    return {**result, "binary": False, "text": text, "sha256": hashlib.sha256(data).hexdigest()}


def write_project_file(params: dict, ctx: SecurityContext) -> dict:
    """Sustituye el texto de un fichero que ya existe si sigue como cuando se leyó (expected es el sha256 de read).

    Un textarea entrega los saltos de línea como LF: si el fichero tenía CRLF, se guardan todos como CRLF.
    """
    target, root = _regular_file(params, ctx)
    return write_text_file(target, _relative(target, root), params)


def write_text_file(target: Path, label: str, params: dict) -> dict:
    text, expected = params.get("text"), params.get("expected")
    if not isinstance(text, str):
        raise ValueError("text debe ser una cadena.")
    if not isinstance(expected, str) or not expected:
        raise ValueError("expected debe ser el sha256 devuelto por zerochat/files/read.")
    # Solo se edita lo que read entrega como texto: un fichero mayor no se lee entero para compararlo.
    if target.stat().st_size > MAX_TEXT_VIEW_BYTES:
        raise FileConflictError("El fichero ha cambiado en disco desde que se abrió.")
    current = target.read_bytes()
    if hashlib.sha256(current).hexdigest() != expected:
        raise FileConflictError("El fichero ha cambiado en disco desde que se abrió.")
    text = text.replace("\r\n", "\n")
    if b"\r\n" in current:
        text = text.replace("\n", "\r\n")
    data = text.encode("utf-8")
    if len(data) > MAX_TEXT_VIEW_BYTES:
        raise ValueError(f"El texto ocupa más de {MAX_TEXT_VIEW_BYTES // (1024 * 1024)} MB y no se guarda desde aquí.")
    _atomic_write_text(target, text)
    return {"path": label, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def download_project_file(params: dict, ctx: SecurityContext) -> dict:
    """Una página del fichero en base64 desde offset; la interfaz las pide hasta done."""
    target, root = _regular_file(params, ctx)
    size = target.stat().st_size
    if size > MAX_DOWNLOAD_BYTES:
        raise ValueError(f"El fichero ocupa más de {MAX_DOWNLOAD_BYTES // (1024 * 1024)} MB y no se descarga desde aquí.")
    offset = params.get("offset", 0)
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0 or offset > size:
        raise ValueError("offset debe ser un entero entre 0 y el tamaño del fichero.")
    with open(target, "rb") as handle:
        handle.seek(offset)
        chunk = handle.read(DOWNLOAD_PAGE_BYTES)
    following = offset + len(chunk)
    return {
        "path": _relative(target, root),
        "name": target.name,
        "size": size,
        "data": base64.b64encode(chunk).decode("ascii"),
        "next": following,
        "done": following >= size,
    }


def delete_project_entry(params: dict, ctx: SecurityContext) -> dict:
    """Borra un fichero, un enlace simbólico (no su destino) o una carpeta vacía; una carpeta con contenido solo si
    confirmPath repite su ruta relativa (la interfaz la hace teclear, como al borrar un proyecto)."""
    path = params.get("path")
    if not isinstance(path, str) or not path.strip():
        raise ValueError("path debe ser una ruta dentro del proyecto.")
    # Se resuelve la carpeta que lo contiene, no la entrada: un enlace se borra a sí mismo y no lo que apunta.
    name = Path(normalize_directory_path(path)).name
    if name in ("", ".", ".."):
        raise ValueError("No se puede borrar la carpeta del proyecto.")
    parent, root = _inside(ctx, f"{path}/..")
    entry = parent / name
    if not os.path.lexists(entry):
        raise ValueError("El fichero no existe.")
    relative = _relative(entry, root)
    if entry.is_symlink() or not entry.is_dir():
        entry.unlink()
    elif any(entry.iterdir()):
        if str(params.get("confirmPath") or "").strip() != relative:
            raise ValueError("La ruta de confirmación no coincide con la carpeta.")
        shutil.rmtree(entry)
    else:
        entry.rmdir()
    return {"deleted": relative}


def dispatch_files(method: str, params: dict, ctx: SecurityContext) -> tuple[dict | None, dict | None, str]:
    """zerochat/files/list, zerochat/files/read, zerochat/files/download, zerochat/files/write y zerochat/files/delete
    sobre la carpeta del proyecto."""
    params = params if isinstance(params, dict) else {}
    handlers = {
        "zerochat/instructions/read": lambda p, _c: read_instruction_file(p),
        "zerochat/instructions/write": lambda p, _c: write_instruction_file(p),
        "zerochat/skills/read": lambda p, c: read_text_file(resolve_skill_file(p, c, write=False), p["path"]),
        "zerochat/skills/write": lambda p, c: write_text_file(resolve_skill_file(p, c, write=True), p["path"], p),
        "zerochat/files/list": list_project_dir,
        "zerochat/files/read": read_project_file,
        "zerochat/files/download": download_project_file,
        "zerochat/files/write": write_project_file,
        "zerochat/files/delete": delete_project_entry,
    }
    handler = handlers.get(method)
    if handler is None:
        return None, {"code": -32601, "message": f"Método '{method}' no soportado."}, ""
    try:
        return handler(params, ctx), None, ""
    except FileConflictError as exc:
        return None, {"code": FILE_CONFLICT_CODE, "message": str(exc)}, str(exc)
    except (ValueError, OSError) as exc:
        return None, {"code": -32602, "message": str(exc)}, str(exc)
