"""Herramientas de consulta de la base de conocimiento del servidor sobre las ramas activas del proyecto.

Solo leen las ramas que la persona activó para el proyecto (`serverRagBranchIds` de su entorno); una rama borrada se
ignora. La búsqueda ordena con BM25 dentro de cada rama y mezcla las ramas por posición (reciprocal rank fusion):
BM25 calcula la rareza de cada término con las estadísticas de su propio índice, así que sus puntuaciones no se
comparan entre ramas (un término presente en todos los fragmentos de una rama puntúa casi cero).
"""

from __future__ import annotations

import base64
import json
import re
import sqlite3
import unicodedata

from rag.store import RAG_BRANCH_ID_RE, RAG_ID_PATTERN, RAG_IMAGE_ID_PATTERN, RagNotFoundError, open_rag_branch
from security.context import SecurityContext
from storage.db import get_project_environment
from tools.common import _tool_error
from tools.filesystem import READ_FILE_IMAGE_MAX_BYTES, READ_FILE_IMAGE_MIME_BY_EXT

KNOWLEDGE_TOOLS = frozenset({"knowledge_search", "knowledge_documents", "knowledge_read", "knowledge_image"})
KNOWLEDGE_IMAGE_MIME_TYPES = frozenset(READ_FILE_IMAGE_MIME_BY_EXT.values())
KNOWLEDGE_MAX_QUERY_CHARS = 500
KNOWLEDGE_MAX_QUERY_TERMS = 32
# Desde esta longitud un término se busca por prefijo (plurales y derivados); por debajo, exacto, como el navegador sin
# tolerancia difusa para los términos de 3 letras o menos (js/rag-index.js).
KNOWLEDGE_PREFIX_MIN_CHARS = 4
KNOWLEDGE_DEFAULT_RESULTS = 8
KNOWLEDGE_MAX_RESULTS = 20
KNOWLEDGE_RESULTS_PER_DOCUMENT = 3
KNOWLEDGE_LIST_MAX = 200
KNOWLEDGE_READ_MAX_NEIGHBORS = 3
KNOWLEDGE_READ_MAX_CHARS = 40000
KNOWLEDGE_CHUNK_SEPARATOR = "\n\n---\n\n"
# Constante habitual de reciprocal rank fusion: amortigua la ventaja de las primeras posiciones de cada rama.
KNOWLEDGE_RRF_K = 60
_KNOWLEDGE_CHUNK_RE = re.compile(rf"^({RAG_ID_PATTERN})(?:[#:/](?:chunk:?)?(\d{{1,6}}))?$", re.IGNORECASE)
_KNOWLEDGE_IMAGE_RE = re.compile(rf"^(?:rag-image://)?({RAG_ID_PATTERN}):({RAG_IMAGE_ID_PATTERN})$")
# Alineado con FTS5 unicode61: '_' es separador, no parte del término.
_KNOWLEDGE_TERM_RE = re.compile(r"[^\W_]+")
# Un año pegado a letras se busca por partes: «FY2018» como «2018» (el texto dice «fiscal 2018»; sin el prefijo corto, que
# en Orama quitaría la tolerancia difusa) y «2024Q1» como «2024» y «q1». Solo con 4 cifras, para no partir «3M» ni «10K».
KNOWLEDGE_YEAR_TERM_PATTERN = "^[a-z]+([0-9]{4})$|^([0-9]{4})([a-z]+[0-9]?)$"
_KNOWLEDGE_YEAR_TERM_RE = re.compile(KNOWLEDGE_YEAR_TERM_PATTERN)
KNOWLEDGE_STOPWORDS = frozenset({
    "a", "al", "an", "and", "at", "by", "con", "de", "del", "el", "en", "for", "from",
    "in", "la", "las", "los", "of", "on", "para", "por", "the", "to", "un", "una", "with", "y",
})


def _fold_diacritics(text: str) -> str:
    return "".join(ch for ch in unicodedata.normalize("NFKD", text.lower()) if not unicodedata.combining(ch))


def _year_parts(term: str) -> list[str]:
    year = _KNOWLEDGE_YEAR_TERM_RE.match(term)
    return [group for group in year.groups() if group] if year else [term]


def _query_terms(query: str) -> list[str]:
    raw_terms = list(dict.fromkeys(part for term in _KNOWLEDGE_TERM_RE.findall(query.lower()) for part in _year_parts(term)))
    if len(raw_terms) > 2:
        non_stop = [term for term in raw_terms if term not in KNOWLEDGE_STOPWORDS]
        if non_stop:
            raw_terms = non_stop
    return raw_terms[:KNOWLEDGE_MAX_QUERY_TERMS]


def _search_stem(term: str) -> str:
    """Raíz de búsqueda por prefijo de un término de KNOWLEDGE_PREFIX_MIN_CHARS letras o más, sin tildes y sin la marca
    de plural («-es», si no «-s») mientras queden esas letras, para que «contratos» encuentre «contrato»; un término más
    corto («3M», «AMD») o con cifras (años, códigos) se busca exacto y devuelve ""."""
    folded = _fold_diacritics(term)
    if len(folded) < KNOWLEDGE_PREFIX_MIN_CHARS or not folded.isalpha():
        return ""
    for suffix in ("es", "s"):
        if folded.endswith(suffix) and len(folded) - len(suffix) >= KNOWLEDGE_PREFIX_MIN_CHARS:
            return folded[:-len(suffix)]
    return folded


def _search_keys(terms: list[str]) -> list[tuple[str, bool]]:
    """(término sin tildes, es prefijo) por término, sin repetir los que comparten raíz («contrato contratos»)."""
    keys = [(stem, True) if (stem := _search_stem(term)) else (_fold_diacritics(term), False) for term in terms]
    return list(dict.fromkeys(keys))


def _matched_term_count(keys: list[tuple[str, bool]], *fields: str) -> int:
    if len(keys) <= 1:
        return 1
    haystack = set(_KNOWLEDGE_TERM_RE.findall(_fold_diacritics(" ".join(fields))))
    return sum(1 for key, prefix in keys
               if (any(token.startswith(key) for token in haystack) if prefix else key in haystack))


def active_knowledge_branches(ctx: SecurityContext | None) -> list[dict]:
    """Ramas activas del proyecto que existen en disco, con id, nombre, idioma y descripción."""
    if ctx is None:
        return []
    branches = []
    for branch_id in get_project_environment(ctx.key).get("serverRagBranchIds") or []:
        if not RAG_BRANCH_ID_RE.match(branch_id):
            continue
        try:
            with open_rag_branch(branch_id) as conn:
                meta = {row["key"]: json.loads(row["value"]) for row in conn.execute("SELECT key, value FROM meta;")}
                branches.append({
                    "id": branch_id,
                    "name": str(meta.get("name") or branch_id),
                    "language": str(meta.get("language") or "spanish"),
                    "description": str(meta.get("description") or ""),
                })
        except (RagNotFoundError, sqlite3.Error):
            continue
    return branches


def format_knowledge_branch(branch: dict) -> str:
    """Resumen compacto de una rama: `Nombre (idioma — descripción)`."""
    details = f"{branch['language']} — {branch['description']}" if branch.get("description") else branch["language"]
    return f"{branch['name']} ({details})"


_KNOWLEDGE_NO_BRANCHES = "No server knowledge branches are active for this project. Ask the user to activate one in the RAG panel."


def _knowledge_pages(start, end) -> str:
    if start is None:
        return ""
    return f" (page {start})" if end in (None, start) else f" (pages {start}-{end})"


def _knowledge_limit(raw) -> int:
    try:
        return max(1, min(int(raw), KNOWLEDGE_MAX_RESULTS))
    except (TypeError, ValueError) as exc:
        raise ValueError("limit must be an integer.") from exc


def knowledge_search_hits(query: str, document: str = "", limit: int = KNOWLEDGE_DEFAULT_RESULTS,
                          ctx: SecurityContext | None = None) -> dict:
    """Mejores fragmentos FTS5 de las ramas activas, ya mezclados por (términos cubiertos, RRF) y recortados a `limit`.
    Cada acierto lleva su `rank` dentro de su rama y `matched`, para que el navegador los mezcle con los de su rama
    local con la misma clave. Sin ramas activas devuelve listas vacías; una consulta sin palabras es ValueError."""
    if not isinstance(query, str) or not isinstance(document, str):
        raise ValueError("query and document must be text.")
    if len(query) > KNOWLEDGE_MAX_QUERY_CHARS:
        raise ValueError(f"query cannot exceed {KNOWLEDGE_MAX_QUERY_CHARS} characters.")
    branches = active_knowledge_branches(ctx)
    if not branches:
        return {"branches": [], "hits": []}
    terms = _query_terms(query)
    if not terms:
        raise ValueError("The query has no searchable words.")
    keys = _search_keys(terms)
    limit = _knowledge_limit(limit)
    match = " OR ".join(f'"{key}"*' if prefix else f'"{key}"' for key, prefix in keys)
    doc_filter = document.strip()
    # Pesos bm25 por columna (título de sección, título del documento, contenido): los boosts de Orama en
    # js/rag-index.js. El título del documento manda porque separa los informes de una misma empresa por año.
    sql = ("SELECT c.id, c.title, c.doc_title, c.document_id, c.page_start, c.page_end, c.content,"
           " snippet(chunks_fts, 2, '«', '»', '…', 48) AS snip, bm25(chunks_fts, 2.0, 5.0, 1.0) AS score"
           " FROM chunks_fts JOIN chunks c ON c.rowid = chunks_fts.rowid JOIN documents d ON d.id = c.document_id"
           " WHERE chunks_fts MATCH ? AND d.status = 'ready'")
    params: list = [match]
    if doc_filter:
        sql += " AND (d.id = ? OR d.title LIKE ? ESCAPE '\\' OR d.path LIKE ? ESCAPE '\\')"
        pattern = "%" + re.sub(r"([\\%_])", r"\\\1", doc_filter) + "%"
        params += [doc_filter, pattern, pattern]
    sql += " ORDER BY score;"
    hits = []
    for branch in branches:
        branch_hits = []
        per_document: dict[str, int] = {}
        with open_rag_branch(branch["id"]) as conn:
            for row in conn.execute(sql, params):
                document_id = row["document_id"]
                if not doc_filter and per_document.get(document_id, 0) >= KNOWLEDGE_RESULTS_PER_DOCUMENT:
                    continue
                per_document[document_id] = per_document.get(document_id, 0) + 1
                branch_hits.append({
                    "branch": branch["name"], "rank": len(branch_hits) + 1,
                    "matched": _matched_term_count(keys, row["title"], row["doc_title"], row["content"]),
                    "chunkId": row["id"], "documentId": document_id, "title": row["title"], "docTitle": row["doc_title"],
                    "pageStart": row["page_start"], "pageEnd": row["page_end"], "snippet": " ".join(row["snip"].split()),
                })
                if len(branch_hits) == limit:
                    break
        hits.extend(branch_hits)
    hits.sort(key=lambda hit: (-hit["matched"], -1 / (KNOWLEDGE_RRF_K + hit["rank"])))
    return {"branches": branches, "hits": hits[:limit]}


def knowledge_search(query: str, document: str = "", limit: int = KNOWLEDGE_DEFAULT_RESULTS, ctx: SecurityContext | None = None) -> str:
    """Busca en el índice FTS5 de las ramas activas y devuelve los mejores fragmentos con su extracto."""
    try:
        found = knowledge_search_hits(query, document, limit, ctx)
    except ValueError as exc:
        return _tool_error(str(exc))
    branches, hits = found["branches"], found["hits"]
    if not branches:
        return _tool_error(_KNOWLEDGE_NO_BRANCHES)
    names = ", ".join(branch["name"] for branch in branches)
    lines = [f'[KNOWLEDGE SEARCH "{query.strip()}" in {names}: {len(hits)} result{"" if len(hits) == 1 else "s"}]']
    for index, hit in enumerate(hits, 1):
        branch_note = f" [branch: {hit['branch']}]" if len(branches) > 1 else ""
        lines.append(f"{index}. {hit['docTitle']} · {hit['title']}{_knowledge_pages(hit['pageStart'], hit['pageEnd'])}{branch_note}")
        lines.append(f"   chunk_id: {hit['chunkId']}")
        lines.append(f"   {hit['snippet']}")
    lines.append("Read a full chunk (and its neighbors) with knowledge_read; if nothing fits, try other key terms or knowledge_documents."
                 if hits else "No matches: try other key terms, the document language, or knowledge_documents.")
    return "\n".join(lines)


def knowledge_document_items(filter: str = "", ctx: SecurityContext | None = None) -> dict:  # noqa: A002 - nombre del argumento del modelo
    """Documentos de las ramas activas (por rama y título), filtrados por título o ruta: los KNOWLEDGE_LIST_MAX
    primeros en `documents` y el número total en `total`, para que el navegador aplique el mismo tope a la mezcla."""
    if not isinstance(filter, str):
        raise ValueError("filter must be text.")
    branches = active_knowledge_branches(ctx)
    needle = filter.strip().lower()
    documents = []
    for branch in branches:
        with open_rag_branch(branch["id"]) as conn:
            rows = conn.execute(
                "SELECT d.id, d.title, d.path, (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id) AS chunks,"
                " (SELECT COUNT(*) FROM images i WHERE i.document_id = d.id) AS images"
                " FROM documents d WHERE d.status = 'ready' ORDER BY d.title;").fetchall()
        documents.extend({"id": row["id"], "title": row["title"], "chunks": row["chunks"], "images": row["images"],
                          "branch": branch["name"], "language": branch["language"]}
                         for row in rows if not needle or needle in row["title"].lower() or needle in row["path"].lower())
    return {"branches": branches, "documents": documents[:KNOWLEDGE_LIST_MAX], "total": len(documents)}


def knowledge_documents(filter: str = "", ctx: SecurityContext | None = None) -> str:  # noqa: A002 - nombre del argumento del modelo
    """Catálogo de documentos de las ramas activas, opcionalmente filtrado por título."""
    try:
        found = knowledge_document_items(filter, ctx)
    except ValueError as exc:
        return _tool_error(str(exc))
    if not found["branches"]:
        return _tool_error(_KNOWLEDGE_NO_BRANCHES)
    branch_line = "Branches: " + ", ".join(format_knowledge_branch(branch) for branch in found["branches"])
    entries = [f"- {doc['title']} (document_id: {doc['id']}, chunks: {doc['chunks']}, images: {doc['images']})"
               f" [branch: {doc['branch']}, {doc['language']}]" for doc in found["documents"]]
    lines = [f"[KNOWLEDGE DOCUMENTS: {found['total']}]", branch_line, *entries]
    if found["total"] > KNOWLEDGE_LIST_MAX:
        lines.append(f"[... {found['total'] - KNOWLEDGE_LIST_MAX} more documents not shown: pass filter to narrow the list]")
    return "\n".join(lines)


def knowledge_read(chunk_id: str, before: int = 0, after: int = 0, ctx: SecurityContext | None = None) -> str:
    """Texto completo de un fragmento (o del primero de un documento) con hasta KNOWLEDGE_READ_MAX_NEIGHBORS vecinos
    a cada lado, acotado a KNOWLEDGE_READ_MAX_CHARS."""
    branches = active_knowledge_branches(ctx)
    if not branches:
        return _tool_error(_KNOWLEDGE_NO_BRANCHES)
    parsed = _KNOWLEDGE_CHUNK_RE.match(chunk_id.strip())
    if not parsed:
        return _tool_error("chunk_id must look like <document_id>:chunk:<n> or be a document_id.")
    document_id, order = parsed.group(1), int(parsed.group(2) or 0)
    before = max(0, min(int(before), KNOWLEDGE_READ_MAX_NEIGHBORS))
    after = max(0, min(int(after), KNOWLEDGE_READ_MAX_NEIGHBORS))
    for branch in branches:
        with open_rag_branch(branch["id"]) as conn:
            total = conn.execute("SELECT COUNT(*) FROM chunks c JOIN documents d ON d.id = c.document_id"
                                 " WHERE c.document_id = ? AND d.status = 'ready';", (document_id,)).fetchone()[0]
            if not total:
                continue
            rows = conn.execute("SELECT id, ord, title, doc_title, content, page_start, page_end FROM chunks"
                                " WHERE document_id = ? AND ord BETWEEN ? AND ? ORDER BY ord;",
                                (document_id, order - before, order + after)).fetchall()
        if not rows:
            return _tool_error(f"The document has {total} chunks (0 to {total - 1}).")
        parts, used, truncated_at = [], 0, None
        for row in rows:
            header = f"--- {row['id']} · {row['title']}{_knowledge_pages(row['page_start'], row['page_end'])} ---\n"
            text = header + row["content"]
            sep_len = len(KNOWLEDGE_CHUNK_SEPARATOR) if parts else 0
            if used + sep_len + len(text) > KNOWLEDGE_READ_MAX_CHARS:
                remaining = max(0, KNOWLEDGE_READ_MAX_CHARS - used - sep_len)
                if remaining:
                    parts.append(text[:remaining])
                truncated_at = row["id"]
                break
            parts.append(text)
            used += sep_len + len(text)
        body = KNOWLEDGE_CHUNK_SEPARATOR.join(parts)
        if truncated_at:
            body += f"\n[truncated at {KNOWLEDGE_READ_MAX_CHARS} characters: read {truncated_at} on its own to see the rest]"
        last = rows[-1]["ord"]
        footer = (f"[{rows[0]['doc_title']} · branch {branch['name']} · chunks {rows[0]['ord']}-{last} of 0-{total - 1}"
                  + (f" · next: {document_id}:chunk:{last + 1}]" if last + 1 < total else "]"))
        return f"{body}\n{footer}"
    return _tool_error(f"Chunk {chunk_id} is not in the active knowledge branches.")


def knowledge_image(ref: str, ctx: SecurityContext | None = None) -> str:
    """Imagen de un documento citada como rag-image://<document_id>:<image_id>, como evidencia visual."""
    branches = active_knowledge_branches(ctx)
    if not branches:
        return _tool_error(_KNOWLEDGE_NO_BRANCHES)
    parsed = _KNOWLEDGE_IMAGE_RE.match(ref.strip())
    if not parsed:
        return _tool_error("ref must look like rag-image://<document_id>:<image_id>.")
    for branch in branches:
        with open_rag_branch(branch["id"]) as conn:
            row = conn.execute("SELECT i.record_json FROM images i JOIN documents d ON d.id = i.document_id"
                               " WHERE i.document_id = ? AND i.id = ? AND d.status = 'ready';", parsed.groups()).fetchone()
        if row:
            record = json.loads(row["record_json"])
            header, _, data = str(record.get("dataUrl", "")).partition(",")
            raw_mime = header[5:].split(";")[0].strip().lower() if header.startswith("data:") else ""
            mime_type = "image/jpeg" if raw_mime == "image/jpg" else raw_mime
            if mime_type not in KNOWLEDGE_IMAGE_MIME_TYPES:
                return _tool_error(f"Image format '{mime_type or 'unknown'}' is not supported for vision.")
            try:
                raw = base64.b64decode(data, validate=True)
            except ValueError:
                return _tool_error("The stored image is damaged.")
            if not raw:
                return _tool_error("The stored image is empty.")
            if len(raw) > READ_FILE_IMAGE_MAX_BYTES:
                return _tool_error(f"Image exceeds the maximum size of {READ_FILE_IMAGE_MAX_BYTES} bytes.")
            label = str(record.get("label") or "")
            # Siempre con esquema: sin él, el chat no muestra la imagen que el modelo incruste.
            clean_ref = f"rag-image://{parsed.group(1)}:{parsed.group(2)}"
            return json.dumps({
                "success": True,
                "ref": clean_ref,
                "label": label,
                "markdown": f"![{label or 'image'}]({clean_ref})",
                "page": record.get("page"),
                "mime_type": mime_type,
                "image_base64": data,
            }, ensure_ascii=False)
    return _tool_error(f"Image {ref} is not in the active knowledge branches.")
