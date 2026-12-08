"""Base de conocimiento del servidor: una base SQLite por rama en ~/zerochat/rag/<branchId>.db.

Cada fichero es autocontenido (nombre, descripción e idioma en `meta`), así que listar ramas es recorrer la carpeta,
borrar una es borrar su fichero y su copia es el propio fichero. Los documentos llegan ya extraídos desde el navegador
por partes: `begin` crea el documento en estado `uploading`, `append` añade fragmentos e imágenes y `commit` lo
publica (sustituyendo en la misma transacción al documento que reemplaza). Solo los documentos `ready` cuentan.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import time
import unicodedata

from core.environment import get_data_dir

RAG_ID_PATTERN = r"[A-Za-z0-9_-]{1,80}"
# Base del id legible de una rama nueva; el resto hasta 80 queda para el sufijo -<n> que evita colisiones.
RAG_SLUG_MAX_CHARS = 72
RAG_IMAGE_ID_PATTERN = r"[A-Za-z0-9_.-]{1,80}"
RAG_BRANCH_ID_RE = re.compile(rf"^{RAG_ID_PATTERN}$")
RAG_IMAGE_ID_RE = re.compile(rf"^{RAG_IMAGE_ID_PATTERN}$")
RAG_FILE_TYPES = frozenset({"pdf", "txt", "md", "docx", "xlsx", "pptx", "odt", "ods", "odp"})
RAG_LANGUAGES = frozenset({"spanish", "english", "french", "german", "italian", "portuguese"})
RAG_MAX_NAME_CHARS = 200
RAG_MAX_DESCRIPTION_CHARS = 1000
RAG_MAX_TITLE_CHARS = 1024
RAG_MAX_CHUNK_CHARS = 32000
RAG_MAX_DOCUMENT_CHUNKS = 20000
RAG_MAX_DOCUMENT_IMAGES = 200
# Cuerpo HTTP de una parte de subida y tope de una página de lectura (cabe una imagen de 6 MiB = 8 MiB en base64 + sobre JSON).
RAG_PART_MAX_BYTES = 9 * 1024 * 1024
# Un documento que lleva más de esto a medio subir es un resto de una subida interrumpida.
RAG_UPLOAD_STALE_MS = 60 * 60 * 1000

_RAG_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    path TEXT NOT NULL,
    file_type TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    status TEXT NOT NULL,
    replaces TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
    rowid INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    ord INTEGER NOT NULL,
    title TEXT NOT NULL,
    doc_title TEXT NOT NULL,
    content TEXT NOT NULL,
    page_start INTEGER,
    page_end INTEGER
);
CREATE INDEX IF NOT EXISTS chunks_by_document ON chunks(document_id, ord);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    title, doc_title, content, content='chunks', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, title, doc_title, content) VALUES (new.rowid, new.title, new.doc_title, new.content);
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, title, doc_title, content)
    VALUES ('delete', old.rowid, old.title, old.doc_title, old.content);
END;
CREATE TABLE IF NOT EXISTS images (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    ord INTEGER NOT NULL,
    record_json TEXT NOT NULL,
    PRIMARY KEY (document_id, id)
);
"""
# Descripciones de imágenes hechas por un modelo con visión. Con IF NOT EXISTS, también las ramas creadas antes las
# reciben al describir o contar (_rag_descriptions), sin migrar nada. La descripción se copia además en el texto de los
# fragmentos que referencian la imagen (RAG_IMAGE_DESCRIPTION_LINE), que chunks_au reindexa en FTS.
_RAG_DESCRIPTIONS_SCHEMA = """
CREATE TABLE IF NOT EXISTS image_descriptions (
    document_id TEXT NOT NULL,
    image_id TEXT NOT NULL,
    image_hash TEXT NOT NULL,
    text TEXT NOT NULL,
    model TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (document_id, image_id),
    FOREIGN KEY (document_id, image_id) REFERENCES images(document_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS image_descriptions_by_hash ON image_descriptions(image_hash);
CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE OF content ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, title, doc_title, content)
    VALUES ('delete', old.rowid, old.title, old.doc_title, old.content);
    INSERT INTO chunks_fts(rowid, title, doc_title, content) VALUES (new.rowid, new.title, new.doc_title, new.content);
END;
"""
# Una descripción más larga (un modelo que se extiende) se recorta por palabra y acaba en RAG_TRUNCATION_MARK.
RAG_MAX_IMAGE_DESCRIPTION_CHARS = 2000
RAG_TRUNCATION_MARK = "…"
RAG_MAX_DESCRIPTION_MODEL_CHARS = 200
# Texto del fragmento alrededor de la referencia que acompaña a la imagen al describirla, a cada lado.
RAG_IMAGE_CONTEXT_CHARS = 1500
# Imágenes pendientes por página de rag_pending_images.
RAG_PENDING_PAGE_SIZE = 200
# Línea que sigue a la referencia de la imagen en sus fragmentos; una descripción nueva sustituye a la anterior.
RAG_IMAGE_DESCRIPTION_LINE = "[Image description: {text}]"
_RAG_DESCRIPTION_LINE_RE = r"\n\[Image description: [^\n]*\]"


class RagNotFoundError(ValueError):
    """La rama o el documento pedido no existe."""


def get_rag_dir() -> Path:
    """Carpeta 0700 con una base SQLite por rama."""
    rag_dir = get_data_dir() / "rag"
    rag_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.name != "nt":
        rag_dir.chmod(0o700)
    return rag_dir


def validate_rag_id(raw, label: str) -> str:
    """Id de rama o documento: solo [A-Za-z0-9_-], para que nunca salga de la carpeta de ramas."""
    if not isinstance(raw, str) or not RAG_BRANCH_ID_RE.match(raw):
        raise ValueError(f"{label} no es un identificador válido")
    return raw


def _rag_branch_path(branch_id: str) -> Path:
    return get_rag_dir() / f"{validate_rag_id(branch_id, 'branchId')}.db"


@contextlib.contextmanager
def _rag_connect(path: Path):
    if not path.exists():
        raise RagNotFoundError("La rama no existe")
    if os.name != "nt":
        path.chmod(0o600)
    conn = sqlite3.connect(str(path), timeout=5.0, isolation_level=None)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON;")
        conn.execute("PRAGMA busy_timeout=5000;")
        yield conn
    finally:
        conn.close()


@contextlib.contextmanager
def open_rag_branch(branch_id: str):
    """Conexión a la base de una rama existente; se cierra al salir."""
    with _rag_connect(_rag_branch_path(branch_id)) as conn:
        yield conn


@contextlib.contextmanager
def _rag_write(conn: sqlite3.Connection):
    conn.execute("BEGIN IMMEDIATE;")
    try:
        yield conn
    except BaseException:
        conn.execute("ROLLBACK;")
        raise
    conn.execute("COMMIT;")


def _rag_now() -> int:
    return int(time.time() * 1000)


def _rag_text(raw, label: str, max_chars: int, required: bool = False) -> str:
    if raw is None:
        raw = ""
    if not isinstance(raw, str):
        raise ValueError(f"{label} debe ser texto")
    clean = raw.strip()
    if required and not clean:
        raise ValueError(f"{label} es obligatorio")
    if len(clean) > max_chars:
        raise ValueError(f"{label} no puede superar {max_chars} caracteres")
    return clean


def _rag_branch_fields(raw, current: dict | None = None) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("Los datos de la rama deben ser un objeto")
    base = current or {"name": "", "description": "", "language": "spanish"}
    fields = {
        "name": _rag_text(raw.get("name", base["name"]), "name", RAG_MAX_NAME_CHARS, required=True),
        "description": _rag_text(raw.get("description", base["description"]), "description", RAG_MAX_DESCRIPTION_CHARS),
        "language": _rag_text(raw.get("language", base["language"]), "language", 32).lower() or "spanish",
    }
    if fields["language"] not in RAG_LANGUAGES:
        raise ValueError("language no es un idioma admitido")
    return fields


def _rag_read_meta(conn: sqlite3.Connection) -> dict:
    return {row["key"]: json.loads(row["value"]) for row in conn.execute("SELECT key, value FROM meta;")}


def _rag_write_meta(conn: sqlite3.Connection, values: dict) -> None:
    conn.executemany("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?);",
                     [(key, json.dumps(value)) for key, value in values.items()])


def _rag_branch_of(branch_id: str, conn: sqlite3.Connection) -> dict:
    meta = _rag_read_meta(conn)
    row = conn.execute("SELECT COUNT(*) AS n, COALESCE(SUM(file_size), 0) AS bytes FROM documents WHERE status = 'ready';").fetchone()
    return {
        "id": branch_id,
        "name": meta.get("name") or branch_id,
        "description": meta.get("description", ""),
        "language": meta.get("language", "spanish"),
        "createdAt": meta.get("createdAt", 0),
        "updatedAt": meta.get("updatedAt", 0),
        "metrics": {"documentCount": row["n"], "totalBytes": row["bytes"]},
    }


def rag_list_branches() -> list[dict]:
    """Ramas de la carpeta con sus métricas, las más recientes primero; un fichero ilegible se omite."""
    branches = []
    for path in get_rag_dir().glob("*.db"):
        if not RAG_BRANCH_ID_RE.match(path.stem):
            continue
        try:
            with _rag_connect(path) as conn:
                branches.append(_rag_branch_of(path.stem, conn))
        except sqlite3.Error:
            continue
    return sorted(branches, key=lambda branch: branch["createdAt"], reverse=True)


def rag_get_branch(branch_id: str) -> dict | None:
    """La rama con sus métricas, o None si no existe o su fichero no es una base RAG válida."""
    try:
        with open_rag_branch(branch_id) as conn:
            return _rag_branch_of(branch_id, conn)
    except (RagNotFoundError, sqlite3.Error):
        return None


def _rag_slug_id(name: str) -> str:
    """Id legible del nombre: sin tildes, en minúsculas, con '-' entre palabras y a lo sumo RAG_SLUG_MAX_CHARS
    (deja sitio al sufijo -<n> dentro de RAG_ID_PATTERN); 'branch' si no queda ningún carácter válido."""
    folded = "".join(ch for ch in unicodedata.normalize("NFKD", name.lower()) if not unicodedata.combining(ch))
    return re.sub(r"[^a-z0-9]+", "-", folded).strip("-")[:RAG_SLUG_MAX_CHARS].strip("-") or "branch"


def _rag_reserve_branch_id(name: str) -> str:
    """Reserva <slug>.db (o <slug>-2.db, <slug>-3.db…) creando el fichero en exclusiva: nunca pisa una rama existente,
    tampoco si dos creaciones con el mismo nombre coinciden."""
    base = _rag_slug_id(name)
    rag_dir = get_rag_dir()
    suffix = 1
    while True:
        branch_id = base if suffix == 1 else f"{base}-{suffix}"
        try:
            os.close(os.open(rag_dir / f"{branch_id}.db", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
            return branch_id
        except FileExistsError:
            suffix += 1


def rag_create_branch(raw: dict) -> dict:
    """Crea la rama en ~/zerochat/rag/<slug del nombre>.db; si falla al prepararla, no deja el fichero reservado."""
    fields = _rag_branch_fields(raw)
    branch_id = _rag_reserve_branch_id(fields["name"])
    now = _rag_now()
    try:
        with open_rag_branch(branch_id) as conn:
            conn.executescript(_RAG_SCHEMA + _RAG_DESCRIPTIONS_SCHEMA)
            with _rag_write(conn):
                _rag_write_meta(conn, {**fields, "createdAt": now, "updatedAt": now})
            return _rag_branch_of(branch_id, conn)
    except BaseException:
        rag_delete_branch(branch_id)
        raise


def rag_update_branch(branch_id: str, raw: dict) -> dict:
    with open_rag_branch(branch_id) as conn:
        current = _rag_read_meta(conn)
        fields = _rag_branch_fields(raw, {key: current.get(key, "") for key in ("name", "description", "language")})
        with _rag_write(conn):
            _rag_write_meta(conn, {**fields, "updatedAt": _rag_now()})
        return _rag_branch_of(branch_id, conn)


def rag_delete_branch(branch_id: str) -> bool:
    """Borra el fichero de la rama y sus auxiliares; devuelve si existía."""
    path = _rag_branch_path(branch_id)
    if not path.exists():
        return False
    for target in (path, path.with_name(path.name + "-wal"), path.with_name(path.name + "-shm"), path.with_name(path.name + "-journal")):
        with contextlib.suppress(FileNotFoundError):
            target.unlink()
    return True


def _rag_document_of(row) -> dict:
    return {
        "id": row["id"], "title": row["title"], "path": row["path"], "fileType": row["file_type"],
        "mimeType": row["mime_type"], "fileSize": row["file_size"], "chunkCount": row["chunk_count"],
        "imageCount": row["image_count"], "createdAt": row["created_at"], "updatedAt": row["updated_at"],
    }


_RAG_DOCUMENT_SELECT = """
SELECT d.*, (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id) AS chunk_count,
       (SELECT COUNT(*) FROM images i WHERE i.document_id = d.id) AS image_count
FROM documents d WHERE d.status = 'ready'
"""


def rag_list_documents(branch_id: str) -> list[dict]:
    with open_rag_branch(branch_id) as conn:
        rows = conn.execute(_RAG_DOCUMENT_SELECT + " ORDER BY d.created_at DESC;").fetchall()
        return [_rag_document_of(row) for row in rows]


def rag_find_document_by_path(branch_id: str, path) -> dict | None:
    clean = _rag_text(path, "path", RAG_MAX_TITLE_CHARS, required=True)
    with open_rag_branch(branch_id) as conn:
        row = conn.execute(_RAG_DOCUMENT_SELECT + " AND d.path = ?;", (clean,)).fetchone()
        return _rag_document_of(row) if row else None


def rag_begin_document(branch_id: str, raw: dict, replace_id=None) -> dict:
    """Crea el documento en estado `uploading` (y limpia subidas interrumpidas); devuelve su id y el tamaño máximo
    de cada parte, para que el cliente trocee con la misma cifra que aplica el servidor."""
    if not isinstance(raw, dict):
        raise ValueError("document debe ser un objeto")
    document_id = validate_rag_id(raw.get("id"), "id")
    file_type = str(raw.get("fileType") or "txt").lower()
    if file_type not in RAG_FILE_TYPES:
        raise ValueError(f"Tipo de archivo no admitido: {file_type}")
    title = _rag_text(raw.get("title"), "title", RAG_MAX_TITLE_CHARS, required=True)
    path = _rag_text(raw.get("path") or title, "path", RAG_MAX_TITLE_CHARS, required=True)
    mime_type = _rag_text(raw.get("mimeType"), "mimeType", 255)
    file_size = raw.get("fileSize") or 0
    if isinstance(file_size, bool) or not isinstance(file_size, (int, float)) or file_size < 0:
        raise ValueError("fileSize debe ser un número no negativo")
    replaces = validate_rag_id(replace_id, "replaceId") if replace_id is not None else None
    now = _rag_now()
    with open_rag_branch(branch_id) as conn, _rag_write(conn):
        conn.execute("DELETE FROM documents WHERE status = 'uploading' AND updated_at < ?;", (now - RAG_UPLOAD_STALE_MS,))
        if replaces and not conn.execute("SELECT 1 FROM documents WHERE id = ? AND status = 'ready';", (replaces,)).fetchone():
            raise RagNotFoundError("El documento que se reemplaza no existe")
        try:
            conn.execute(
                "INSERT INTO documents (id, title, path, file_type, mime_type, file_size, status, replaces, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, ?, ?, 'uploading', ?, ?, ?);",
                (document_id, title, path, file_type, mime_type, int(file_size), replaces, now, now),
            )
        except sqlite3.IntegrityError as exc:
            raise ValueError("Ya existe un documento con ese id") from exc
    return {"documentId": document_id, "partMaxBytes": RAG_PART_MAX_BYTES}


def _rag_chunk_rows(document_id: str, doc_title: str, chunks) -> list[tuple]:
    if not isinstance(chunks, list):
        raise ValueError("chunks debe ser una lista")
    rows = []
    for chunk in chunks:
        if not isinstance(chunk, dict):
            raise ValueError("Cada fragmento debe ser un objeto")
        order = chunk.get("order")
        if isinstance(order, bool) or not isinstance(order, int) or order < 0:
            raise ValueError("order debe ser un entero no negativo")
        content = chunk.get("content")
        if not isinstance(content, str) or not content.strip():
            raise ValueError(f"El fragmento {order + 1} no tiene texto")
        if len(content) > RAG_MAX_CHUNK_CHARS:
            raise ValueError(f"Un fragmento no puede superar {RAG_MAX_CHUNK_CHARS} caracteres")
        title = _rag_text(chunk.get("title"), "title", RAG_MAX_TITLE_CHARS) or f"Chunk {order + 1}"
        pages = [chunk.get(key) if isinstance(chunk.get(key), int) and not isinstance(chunk.get(key), bool) else None
                 for key in ("pageStart", "pageEnd")]
        rows.append((f"{document_id}:chunk:{order}", document_id, order, title, doc_title, content, *pages))
    return rows


def _rag_image_rows(document_id: str, images, first_order: int) -> list[tuple]:
    if not isinstance(images, list):
        raise ValueError("images debe ser una lista")
    rows = []
    for index, image in enumerate(images):
        if not isinstance(image, dict) or not isinstance(image.get("id"), str) or not RAG_IMAGE_ID_RE.match(image["id"]):
            raise ValueError("Cada imagen necesita un id válido")
        data_url = image.get("dataUrl")
        if not isinstance(data_url, str) or not data_url.startswith("data:image/"):
            raise ValueError("dataUrl de imagen no válido")
        rows.append((document_id, image["id"], first_order + index, json.dumps(image)))
    return rows


def rag_append_document(branch_id: str, document_id, chunks, images) -> dict:
    """Añade fragmentos e imágenes a un documento en subida, con sus topes por documento."""
    document_id = validate_rag_id(document_id, "documentId")
    with open_rag_branch(branch_id) as conn, _rag_write(conn):
        row = conn.execute("SELECT title FROM documents WHERE id = ? AND status = 'uploading';", (document_id,)).fetchone()
        if not row:
            raise RagNotFoundError("No hay una subida en curso para ese documento")
        chunk_rows = _rag_chunk_rows(document_id, row["title"], chunks or [])
        chunk_count = conn.execute("SELECT COUNT(*) FROM chunks WHERE document_id = ?;", (document_id,)).fetchone()[0]
        if chunk_count + len(chunk_rows) > RAG_MAX_DOCUMENT_CHUNKS:
            raise ValueError(f"Un documento no puede tener más de {RAG_MAX_DOCUMENT_CHUNKS} fragmentos")
        image_count = conn.execute("SELECT COUNT(*) FROM images WHERE document_id = ?;", (document_id,)).fetchone()[0]
        image_rows = _rag_image_rows(document_id, images or [], image_count)
        if image_count + len(image_rows) > RAG_MAX_DOCUMENT_IMAGES:
            raise ValueError(f"Un documento no puede tener más de {RAG_MAX_DOCUMENT_IMAGES} imágenes")
        try:
            conn.executemany("INSERT INTO chunks (id, document_id, ord, title, doc_title, content, page_start, page_end)"
                             " VALUES (?, ?, ?, ?, ?, ?, ?, ?);", chunk_rows)
            conn.executemany("INSERT INTO images (document_id, id, ord, record_json) VALUES (?, ?, ?, ?);", image_rows)
        except sqlite3.IntegrityError as exc:
            raise ValueError("Fragmento o imagen repetidos en el documento") from exc
        conn.execute("UPDATE documents SET updated_at = ? WHERE id = ?;", (_rag_now(), document_id))
    return {"chunks": chunk_count + len(chunk_rows), "images": image_count + len(image_rows)}


def rag_commit_document(branch_id: str, document_id) -> dict:
    """Publica el documento subido y, si reemplaza a otro, borra el anterior en la misma transacción."""
    document_id = validate_rag_id(document_id, "documentId")
    with open_rag_branch(branch_id) as conn:
        with _rag_write(conn):
            row = conn.execute("SELECT replaces FROM documents WHERE id = ? AND status = 'uploading';", (document_id,)).fetchone()
            if not row:
                raise RagNotFoundError("No hay una subida en curso para ese documento")
            if not conn.execute("SELECT 1 FROM chunks WHERE document_id = ? LIMIT 1;", (document_id,)).fetchone():
                raise ValueError("El documento no tiene fragmentos")
            if row["replaces"]:
                conn.execute("DELETE FROM documents WHERE id = ?;", (row["replaces"],))
            now = _rag_now()
            conn.execute("UPDATE documents SET status = 'ready', replaces = NULL, updated_at = ? WHERE id = ?;", (now, document_id))
            _rag_write_meta(conn, {"updatedAt": now})
        return _rag_document_of(conn.execute(_RAG_DOCUMENT_SELECT + " AND d.id = ?;", (document_id,)).fetchone())


def rag_delete_document(branch_id: str, document_id) -> bool:
    """Borra un documento (publicado o a medio subir) con sus fragmentos e imágenes; devuelve si existía."""
    document_id = validate_rag_id(document_id, "documentId")
    with open_rag_branch(branch_id) as conn, _rag_write(conn):
        return conn.execute("DELETE FROM documents WHERE id = ?;", (document_id,)).rowcount > 0


def rag_read_document(branch_id: str, document_id, kind, offset) -> dict:
    """Página de fragmentos o imágenes de un documento publicado desde `offset`, hasta RAG_PART_MAX_BYTES
    (al menos un elemento); `nextOffset` es None en la última."""
    document_id = validate_rag_id(document_id, "documentId")
    if kind not in ("chunks", "images"):
        raise ValueError("kind debe ser chunks o images")
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise ValueError("offset debe ser un entero no negativo")
    with open_rag_branch(branch_id) as conn:
        if not conn.execute("SELECT 1 FROM documents WHERE id = ? AND status = 'ready';", (document_id,)).fetchone():
            raise RagNotFoundError("El documento no existe")
        if kind == "chunks":
            cursor = conn.execute("SELECT ord, title, content, page_start, page_end FROM chunks WHERE document_id = ?"
                                  " ORDER BY ord LIMIT -1 OFFSET ?;", (document_id, offset))
            to_item = lambda row: {"order": row["ord"], "title": row["title"], "content": row["content"],  # noqa: E731
                                   "pageStart": row["page_start"], "pageEnd": row["page_end"]}
        else:
            cursor = conn.execute("SELECT record_json FROM images WHERE document_id = ? ORDER BY ord LIMIT -1 OFFSET ?;",
                                  (document_id, offset))
            to_item = lambda row: json.loads(row["record_json"])  # noqa: E731
        items, size = [], 0
        for row in cursor:
            item = to_item(row)
            item_size = len(json.dumps(item))
            if items and size + item_size > RAG_PART_MAX_BYTES:
                return {"items": items, "nextOffset": offset + len(items)}
            items.append(item)
            size += item_size
        return {"items": items, "nextOffset": None}


def rag_find_image(document_id, image_id) -> dict | None:
    """Imagen de un documento publicado en cualquier rama (las referencias rag-image:// no nombran la rama), o None."""
    document_id = validate_rag_id(document_id, "documentId")
    if not isinstance(image_id, str) or not RAG_IMAGE_ID_RE.match(image_id):
        raise ValueError("imageId no es un identificador válido")
    for path in get_rag_dir().glob("*.db"):
        if not RAG_BRANCH_ID_RE.match(path.stem):
            continue
        try:
            with _rag_connect(path) as conn:
                row = conn.execute("SELECT i.record_json FROM images i JOIN documents d ON d.id = i.document_id"
                                   " WHERE i.document_id = ? AND i.id = ? AND d.status = 'ready';", (document_id, image_id)).fetchone()
        except sqlite3.Error:
            continue
        if row:
            return json.loads(row["record_json"])
    return None


def _rag_descriptions(conn: sqlite3.Connection) -> None:
    """Asegura la tabla de descripciones y el disparador que reindexa un fragmento editado (ramas anteriores a ellos)."""
    conn.executescript(_RAG_DESCRIPTIONS_SCHEMA)


def _rag_image_ref(document_id: str, image_id: str) -> str:
    return f"(rag-image://{document_id}:{image_id})"


def rag_image_stats(branch_id: str) -> dict:
    """Imágenes de los documentos publicados de la rama y cuántas tienen descripción, contadas al momento."""
    with open_rag_branch(branch_id) as conn:
        _rag_descriptions(conn)
        row = conn.execute(
            "SELECT COUNT(*) AS images, COUNT(x.image_id) AS described FROM images i"
            " JOIN documents d ON d.id = i.document_id AND d.status = 'ready'"
            " LEFT JOIN image_descriptions x ON x.document_id = i.document_id AND x.image_id = i.id;").fetchone()
        return {"images": row["images"], "described": row["described"]}


def rag_pending_images(branch_id: str, after) -> dict:
    """Imágenes sin descripción de los documentos publicados, por orden de llegada, desde el cursor `after` (0 al
    empezar); `nextCursor` es None en la última página. El cursor no se mueve al describir las ya entregadas."""
    if isinstance(after, bool) or not isinstance(after, int) or after < 0:
        raise ValueError("after debe ser un entero no negativo")
    with open_rag_branch(branch_id) as conn:
        _rag_descriptions(conn)
        rows = conn.execute(
            "SELECT i.rowid AS cursor, i.document_id, i.id FROM images i"
            " JOIN documents d ON d.id = i.document_id AND d.status = 'ready'"
            " WHERE i.rowid > ? AND NOT EXISTS (SELECT 1 FROM image_descriptions x"
            " WHERE x.document_id = i.document_id AND x.image_id = i.id) ORDER BY i.rowid LIMIT ?;",
            (after, RAG_PENDING_PAGE_SIZE + 1)).fetchall()
    items = [{"cursor": row["cursor"], "documentId": row["document_id"], "imageId": row["id"]} for row in rows]
    has_more = len(items) > RAG_PENDING_PAGE_SIZE
    items = items[:RAG_PENDING_PAGE_SIZE]
    return {"items": items, "nextCursor": items[-1]["cursor"] if has_more else None}


def _rag_image_row(conn: sqlite3.Connection, document_id, image_id):
    document_id = validate_rag_id(document_id, "documentId")
    if not isinstance(image_id, str) or not RAG_IMAGE_ID_RE.match(image_id):
        raise ValueError("imageId no es un identificador válido")
    row = conn.execute("SELECT i.record_json, d.title FROM images i JOIN documents d ON d.id = i.document_id"
                       " WHERE i.document_id = ? AND i.id = ? AND d.status = 'ready';", (document_id, image_id)).fetchone()
    if not row:
        raise RagNotFoundError("La imagen no existe")
    record = json.loads(row["record_json"])
    return document_id, image_id, record, row["title"], hashlib.sha256(str(record.get("dataUrl", "")).encode()).hexdigest()


def rag_image_for_description(branch_id: str, document_id, image_id) -> dict:
    """Lo que necesita quien describe una imagen: su registro, el título del documento, el texto que la rodea en el
    primer fragmento que la referencia (hasta RAG_IMAGE_CONTEXT_CHARS a cada lado) y, si otra imagen idéntica de la
    rama ya está descrita, esa descripción (`known`), para no volver a pedirla al modelo."""
    with open_rag_branch(branch_id) as conn:
        _rag_descriptions(conn)
        document_id, image_id, record, title, image_hash = _rag_image_row(conn, document_id, image_id)
        ref = _rag_image_ref(document_id, image_id)
        row = conn.execute("SELECT content FROM chunks WHERE document_id = ? AND instr(content, ?) > 0 ORDER BY ord LIMIT 1;",
                           (document_id, ref)).fetchone()
        context = ""
        if row:
            at = row["content"].index(ref)
            context = row["content"][max(0, at - RAG_IMAGE_CONTEXT_CHARS):at + len(ref) + RAG_IMAGE_CONTEXT_CHARS]
        known = conn.execute("SELECT text, model FROM image_descriptions WHERE image_hash = ? LIMIT 1;", (image_hash,)).fetchone()
    return {"image": record, "documentTitle": title, "context": context,
            "known": {"text": known["text"], "model": known["model"]} if known else None}


def _rag_description_text(raw) -> str:
    """La descripción en una sola línea; si pasa de RAG_MAX_IMAGE_DESCRIPTION_CHARS, recortada por la última palabra
    que cabe y terminada en RAG_TRUNCATION_MARK, sin pasar del tope."""
    if not isinstance(raw, str):
        raise ValueError("text debe ser texto")
    clean = " ".join(raw.split())
    if not clean:
        raise ValueError("text es obligatorio")
    if len(clean) <= RAG_MAX_IMAGE_DESCRIPTION_CHARS:
        return clean
    cut = clean[:RAG_MAX_IMAGE_DESCRIPTION_CHARS - len(RAG_TRUNCATION_MARK) + 1]
    space = cut.rfind(" ")
    return (cut[:space] if space > 0 else cut[:-1]).rstrip() + RAG_TRUNCATION_MARK


def rag_describe_image(branch_id: str, document_id, image_id, text, model) -> dict:
    """Guarda la descripción de una imagen (sustituye a la anterior) y la escribe tras su referencia en los fragmentos
    que la citan, que se reindexan en FTS; devuelve cuántos fragmentos cambió. El texto queda en una sola línea,
    recortado al tope (_rag_description_text)."""
    clean = _rag_description_text(text)
    clean_model = _rag_text(model, "model", RAG_MAX_DESCRIPTION_MODEL_CHARS, required=True)
    with open_rag_branch(branch_id) as conn:
        _rag_descriptions(conn)
        with _rag_write(conn):
            document_id, image_id, _, _, image_hash = _rag_image_row(conn, document_id, image_id)
            ref = _rag_image_ref(document_id, image_id)
            pattern = re.compile(re.escape(ref) + f"(?:{_RAG_DESCRIPTION_LINE_RE})?")
            line = "\n" + RAG_IMAGE_DESCRIPTION_LINE.format(text=clean)
            rows = conn.execute("SELECT rowid, ord, content FROM chunks WHERE document_id = ? AND instr(content, ?) > 0;",
                                (document_id, ref)).fetchall()
            for row in rows:
                content = pattern.sub(lambda _match: ref + line, row["content"])
                if len(content) > RAG_MAX_CHUNK_CHARS:
                    raise ValueError(f"Con la descripción, el fragmento {row['ord'] + 1} superaría {RAG_MAX_CHUNK_CHARS} caracteres")
                conn.execute("UPDATE chunks SET content = ? WHERE rowid = ?;", (content, row["rowid"]))
            conn.execute("INSERT OR REPLACE INTO image_descriptions (document_id, image_id, image_hash, text, model, created_at)"
                         " VALUES (?, ?, ?, ?, ?, ?);", (document_id, image_id, image_hash, clean, clean_model, _rag_now()))
    return {"chunks": len(rows)}
