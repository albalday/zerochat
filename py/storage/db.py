"""Almacenamiento local en SQLite (~/zerochat/storage/zerochat.db): perfiles del servidor, conversaciones, blobs y políticas de seguridad."""

from __future__ import annotations

import contextlib
import hashlib
import json
import math
import os
import re
import sqlite3
import threading
import time
import typing
import urllib.parse
import uuid
from pathlib import Path

from browser.options import BROWSER_CONFIG_DEFAULTS, validate_browser_config
from core.environment import DETECTED_OS, get_data_dir
from core.limits import MAX_CONCURRENT_RUNS, MAX_PATH_LENGTH, RUN_REASONING_LEVELS, SKILL_CATALOG_LEVELS
from core.live_events import notify_live_change
from rag.store import validate_rag_id
from storage.obfuscation import obfuscate_secret, reveal_secret


# Persistencia local de zerochat.py con SQLite embebido para perfiles de conexión generales y conversaciones.
_STORAGE_LOCK = threading.RLock()
_CONVERSATION_SNAPSHOT_LOCK = threading.Lock()
_INITIALIZED_DB: tuple[Path, int, int] | None = None
_CONVERSATION_SNAPSHOTS: dict[str, dict[str, dict]] = {}
_MAX_CONVERSATION_SNAPSHOTS = 4
# Perfiles de agentes CLI con su propio bucle (M103): cada CLI tiene su tipo de conexión, dirección fija, ejecutable y
# patrón de modelo, sin clave y solo en ejecuciones del servidor.
AGY_CLI_TYPE = "agy-cli"
AGY_CLI_URL = "agy-cli://local"
ACP_AGY_EXECUTABLE = "agy"
CODEX_CLI_TYPE = "codex-cli"
CODEX_CLI_URL = "codex-cli://local"
CODEX_EXECUTABLE = "codex"
CLAUDE_CLI_TYPE = "claude-cli"
CLAUDE_CLI_URL = "claude-cli://local"
CLAUDE_EXECUTABLE = "claude"
COPILOT_CLI_TYPE = "copilot-cli"
COPILOT_CLI_URL = "copilot-cli://local"
COPILOT_EXECUTABLE = "copilot"
CLI_MODEL_PATTERN = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
CLI_PROFILE_SPECS = {
    AGY_CLI_TYPE: {"url": AGY_CLI_URL, "executable": ACP_AGY_EXECUTABLE},
    CODEX_CLI_TYPE: {"url": CODEX_CLI_URL, "executable": CODEX_EXECUTABLE},
    CLAUDE_CLI_TYPE: {"url": CLAUDE_CLI_URL, "executable": CLAUDE_EXECUTABLE},
    COPILOT_CLI_TYPE: {"url": COPILOT_CLI_URL, "executable": COPILOT_EXECUTABLE},
}
MAX_PROFILE_NAME_LENGTH = 128
MAX_PROFILE_DESCRIPTION_LENGTH = 2048
MAX_CONVERSATION_ID_LENGTH = 128
MAX_CONVERSATION_TITLE_LENGTH = 256
# Identificador de agente de una conversación dentro de su proyecto: <nombre> o <subconjunto>.<nombre>.
MAX_AGENT_ID_LENGTH = 64
_AGENT_SEGMENT = r"[a-z0-9_-]+"
_AGENT_ID_PATTERN = re.compile(rf"{_AGENT_SEGMENT}(?:\.{_AGENT_SEGMENT})?")
MAX_BLOB_SIZE = 50 * 1024 * 1024
MAX_BLOB_IDS_PER_CHECK = 1000
BLOB_ID_PATTERN = re.compile(r"^[0-9a-f]{64}$")
# Cuerpo HTTP de zerochat/blobs/put: el blob en base64 y su envoltorio JSON-RPC.
MAX_BLOB_HTTP_BYTES = 72 * 1024 * 1024
# Cuerpo HTTP de zerochat/conversations/save: la conversación entera en una petición (las imágenes van aparte como blobs).
MAX_CONVERSATION_SAVE_BYTES = 64 * 1024 * 1024


_CONVERSATIONS_REVISION_KEY = "system:conversations_revision"


# Esquema de la base. La 16 es el esquema completo (las bases existentes ya la tienen aplicada);
# las migraciones nuevas parten de la 17.
_CONVERSATIONS_REVISION_SQL = (
    f"""
        -- Revisión persistente del historial, actualizada en la misma transacción que cada cambio.
        INSERT OR IGNORE INTO settings (key, value_json, updated_at)
        VALUES ('{_CONVERSATIONS_REVISION_KEY}', '0', 0);
    """  # noqa: S608
    + "".join(f"""
        CREATE TRIGGER IF NOT EXISTS conversations_revision_{event.lower()}
        AFTER {event} ON conversations
        BEGIN
            UPDATE settings SET value_json = CAST(value_json AS INTEGER) + 1
            WHERE key = '{_CONVERSATIONS_REVISION_KEY}';
        END;
    """  # noqa: S608
    for event in ("INSERT", "UPDATE", "DELETE"))
)
STORAGE_MIGRATIONS: list[tuple[int, str, str]] = [
    (16, "016_initial_schema", """
        CREATE TABLE IF NOT EXISTS profiles (
            id TEXT PRIMARY KEY,
            name TEXT UNIQUE NOT NULL,
            description TEXT DEFAULT '',
            settings_json TEXT NOT NULL,
            api_key TEXT DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_profiles_name ON profiles(name);
        CREATE INDEX IF NOT EXISTS idx_profiles_updated_at ON profiles(updated_at);

        CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            message_count INTEGER NOT NULL DEFAULT 0,
            extra_json TEXT DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_conversations_updated_at ON conversations(updated_at);

        CREATE TABLE IF NOT EXISTS messages (
            conversation_id TEXT NOT NULL,
            position INTEGER NOT NULL,
            id TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            extra_json TEXT DEFAULT '{}',
            FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
            PRIMARY KEY (conversation_id, position)
        );

        CREATE TABLE IF NOT EXISTS blobs (
            id TEXT PRIMARY KEY,
            mime_type TEXT NOT NULL,
            size INTEGER NOT NULL,
            data BLOB NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_blobs_created_at ON blobs(created_at);

        CREATE TABLE IF NOT EXISTS conversation_blobs (
            conversation_id TEXT NOT NULL,
            blob_id TEXT NOT NULL,
            FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
            PRIMARY KEY (conversation_id, blob_id)
        );
        CREATE INDEX IF NOT EXISTS idx_conversation_blobs_blob_id ON conversation_blobs(blob_id);

        CREATE TABLE IF NOT EXISTS security_policies (
            id TEXT PRIMARY KEY,
            data_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS secrets (
            name TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS project_environments (
            project_key TEXT PRIMARY KEY,
            config_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );

        -- La fila de una ejecución sigue al terminar: quien la lanzó lee en ella el final, la respuesta, los avisos
        -- y los tokens gastados (zerochat/run/usage), igual que el controlador que la vigila.
        CREATE TABLE IF NOT EXISTS runs (
            conversation_id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL,
            pid INTEGER,
            pid_start TEXT,
            started_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            status TEXT NOT NULL,
            step_text TEXT NOT NULL DEFAULT '',
            pending_json TEXT,
            error TEXT,
            finished_at INTEGER,
            result_text TEXT,
            warnings_json TEXT,
            usage_json TEXT
        );
    """ + _CONVERSATIONS_REVISION_SQL),
]
# Tope de un secreto guardado (una API key cabe de sobra).
MAX_SECRET_LENGTH = 4096
MAX_PROJECT_PROMPT_LENGTH = 32768
MAX_PROJECT_MCP_SERVERS = 64
MAX_PROJECT_RAG_BRANCHES = 64
MAX_PROJECT_ENABLED_TOOLS = 256
MAX_PROJECT_SKILL_CATALOGS = 64
MAX_PROJECT_TOOL_ID_LENGTH = 128


def get_storage_dir() -> Path:
    """Ruta del directorio persistente de la base de datos local."""
    return get_data_dir() / "storage"


def get_storage_db_path() -> Path:
    """Ruta al archivo SQLite principal de ZeroChat."""
    return get_storage_dir() / "zerochat.db"


def _storage_identity(db_path: Path) -> tuple[Path, int, int] | None:
    try:
        info = db_path.stat()
    except FileNotFoundError:
        return None
    return db_path, info.st_dev, info.st_ino


def _secure_db_files(db_path: Path):
    """Garantiza permisos 0600 en el archivo SQLite y sus auxiliares de journaling en POSIX."""
    if os.name == "nt":
        return
    if not db_path.exists():
        fd = os.open(db_path, os.O_WRONLY | os.O_CREAT, 0o600)
        os.close(fd)
    db_path.chmod(0o600)
    for sidecar in (db_path.with_name(db_path.name + "-wal"), db_path.with_name(db_path.name + "-shm")):
        # SQLite borra los auxiliares WAL al cerrar la última conexión de otro proceso.
        with contextlib.suppress(FileNotFoundError):
            sidecar.chmod(0o600)


def _apply_migrations(conn: sqlite3.Connection):
    conn.execute("""
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at INTEGER NOT NULL,
            description TEXT NOT NULL
        );
    """)
    applied = {row["version"] for row in conn.execute("SELECT version FROM schema_migrations;").fetchall()}
    for version, description, migration in STORAGE_MIGRATIONS:
        if version not in applied:
            conn.executescript(migration)
            conn.execute(
                "INSERT INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?);",
                (version, int(time.time() * 1000), description)
            )
    conn.commit()


@contextlib.contextmanager
def open_storage():
    """Abre una conexión SQLite segura con migraciones aplicadas y la cierra al salir."""
    global _INITIALIZED_DB
    conn = None
    try:
        with _STORAGE_LOCK:
            db_path = get_storage_db_path()
            identity = _storage_identity(db_path)
            needs_init = identity is None or identity != _INITIALIZED_DB
            if needs_init:
                _INITIALIZED_DB = None
                _CONVERSATION_SNAPSHOTS.clear()
                db_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                if os.name != "nt":
                    db_path.parent.chmod(0o700)
                _secure_db_files(db_path)
                identity = _storage_identity(db_path)
            conn = sqlite3.connect(str(db_path), timeout=5.0)
            if identity is None:
                # En Windows SQLite crea el fichero al conectar.
                identity = _storage_identity(db_path)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys=ON;")
            conn.execute("PRAGMA busy_timeout=5000;")
            if needs_init:
                conn.execute("PRAGMA journal_mode=WAL;")
                _secure_db_files(db_path)
                _apply_migrations(conn)
            if identity is None or identity != _storage_identity(db_path):
                raise sqlite3.OperationalError("La base SQLite cambió durante la apertura")
            if needs_init:
                _INITIALIZED_DB = identity
        yield conn
    finally:
        if conn is not None:
            conn.close()


@contextlib.contextmanager
def _immediate_transaction(conn: sqlite3.Connection):
    """Transacción de escritura BEGIN IMMEDIATE sobre `conn`: COMMIT al salir y ROLLBACK si sale una excepción."""
    conn.isolation_level = None
    conn.execute("BEGIN IMMEDIATE;")
    try:
        yield conn
    except BaseException:
        conn.execute("ROLLBACK;")
        raise
    conn.execute("COMMIT;")


def normalize_profile_id(name: str, given_id: str | None = None) -> str:
    """Genera o normaliza un identificador único para el perfil."""
    if given_id and isinstance(given_id, str) and given_id.strip():
        clean = given_id.strip()
        return clean if clean.startswith("profile:") else f"profile:{clean}"
    clean_name = urllib.parse.quote(name.strip(), safe="-_.!~*'()")
    return f"profile:{clean_name}"


def _parse_optional_timestamp(value, field_name: str) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        raise ValueError(f"{field_name} debe ser una marca de tiempo positiva")
    return int(value)


def _validate_cli_profile_settings(settings: dict, api_key: str | None) -> None:
    """Un perfil de agente CLI tiene su dirección fija, solo admite un modelo válido para su CLI y nunca lleva clave."""
    api_type = settings.get("apiType")
    spec = CLI_PROFILE_SPECS.get(api_type) if isinstance(api_type, str) else None
    if spec is None:
        return
    if settings.get("apiUrl") != spec["url"]:
        raise ValueError(f"apiUrl de un perfil {api_type} debe ser {spec['url']}")
    model = settings.get("model")
    if model not in (None, "") and not (isinstance(model, str) and CLI_MODEL_PATTERN.fullmatch(model)):
        raise ValueError(f"model de un perfil {api_type} debe ser un identificador de modelo válido (minúsculas, dígitos, '.', '_' o '-')")
    if api_key:
        raise ValueError(f"Un perfil {api_type} no usa clave de API")


def validate_profile_payload(record: dict) -> tuple[str, str, str, dict, str | None]:
    """Valida los campos obligatorios del perfil y separa ajustes de la clave secreta."""
    if not isinstance(record, dict):
        raise ValueError("El perfil debe ser un objeto")
    name = str(record.get("name") or "").strip()
    if not name:
        raise ValueError("El nombre del perfil no puede estar vacío")
    if len(name) > MAX_PROFILE_NAME_LENGTH:
        raise ValueError(f"El nombre del perfil no puede superar {MAX_PROFILE_NAME_LENGTH} caracteres")

    description = str(record.get("description") or "").strip()
    if len(description) > MAX_PROFILE_DESCRIPTION_LENGTH:
        raise ValueError(f"La descripción no puede superar {MAX_PROFILE_DESCRIPTION_LENGTH} caracteres")

    profile_id = normalize_profile_id(name, record.get("id"))
    settings_source = record.get("settings")
    if not isinstance(settings_source, dict):
        raise ValueError("Los ajustes del perfil deben ser un objeto")

    settings = dict(settings_source)
    has_api_key = "apiKey" in settings
    raw_key = settings.pop("apiKey", None)
    api_key = str(raw_key or "").strip() if has_api_key else None
    _validate_cli_profile_settings(settings, api_key)
    return profile_id, name, description, settings, api_key


def _row_to_profile(row: sqlite3.Row) -> dict:
    """Transforma una fila SQLite en el objeto de perfil del servidor, sin su API key: solo `hasApiKey`.
    La clave la entrega get_general_profile_with_key al runner o bajo demanda con zerochat/profiles/reveal."""
    try:
        settings = json.loads(row["settings_json"])
    except (json.JSONDecodeError, TypeError):
        settings = {}
    settings.pop("apiKey", None)
    return {
        "id": row["id"],
        "name": row["name"],
        "description": row["description"] or "",
        "general": True,
        "hasApiKey": bool(row["api_key"]),
        "schemaVersion": 1,
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "settings": settings
    }


def list_general_profiles() -> list[dict]:
    """Lista todos los perfiles de conexión del servidor almacenados en SQLite."""
    with open_storage() as conn:
        rows = conn.execute("SELECT * FROM profiles ORDER BY name COLLATE NOCASE ASC;").fetchall()
        return [_row_to_profile(row) for row in rows]


def get_general_profile(profile_id: str) -> dict | None:
    """Recupera un perfil de servidor por su identificador único."""
    if not profile_id or not isinstance(profile_id, str) or not profile_id.strip():
        return None
    clean_id = normalize_profile_id("", profile_id)
    with open_storage() as conn:
        row = conn.execute("SELECT * FROM profiles WHERE id = ?;", (clean_id,)).fetchone()
        return _row_to_profile(row) if row else None


def get_general_profile_with_key(profile_id: str) -> dict | None:
    """El perfil del servidor con su API key en settings.apiKey (vacía si no tiene), o None si no existe."""
    if not profile_id or not isinstance(profile_id, str) or not profile_id.strip():
        return None
    with open_storage() as conn:
        row = conn.execute("SELECT * FROM profiles WHERE id = ?;", (normalize_profile_id("", profile_id),)).fetchone()
        if not row:
            return None
        profile = _row_to_profile(row)
        profile["settings"]["apiKey"] = reveal_secret(row["api_key"] or "")
        return profile


def get_general_profile_by_name(name: str) -> dict | None:
    """Recupera un perfil de servidor por su nombre."""
    if not name or not isinstance(name, str) or not name.strip():
        return None
    with open_storage() as conn:
        row = conn.execute("SELECT * FROM profiles WHERE name = ? COLLATE NOCASE;", (name.strip(),)).fetchone()
        return _row_to_profile(row) if row else None


def save_general_profile(record: dict) -> dict:
    """Guarda (crea o actualiza) un perfil en SQLite conservando el updatedAt de origen si se indica."""
    profile_id, name, description, settings, api_key = validate_profile_payload(record)
    now = int(time.time() * 1000)
    updated_at = _parse_optional_timestamp(record.get("updatedAt"), "updatedAt") or now
    created_at = _parse_optional_timestamp(record.get("createdAt"), "createdAt") or updated_at

    with open_storage() as conn:
        # Lectura y escritura en una transacción: otro guardado a la vez no pasa la misma comprobación de nombre ni
        # sube la misma versión.
        with _immediate_transaction(conn):
            existing = conn.execute("SELECT * FROM profiles WHERE id = ?;", (profile_id,)).fetchone()
            if existing:
                try:
                    existing_settings = json.loads(existing["settings_json"])
                except (json.JSONDecodeError, TypeError):
                    existing_settings = {}
                if existing_settings.get("apiKeyLocked") is True:
                    raise ValueError("Los cambios en este perfil están bloqueados")

            same_name = conn.execute(
                "SELECT id FROM profiles WHERE name = ? COLLATE NOCASE AND id != ?;",
                (name, profile_id)
            ).fetchone()
            if same_name:
                raise ValueError(f"Ya existe un perfil con el nombre '{name}' en el servidor")

            if existing:
                final_api_key = (existing["api_key"] or "") if api_key is None else obfuscate_secret(api_key)
                conn.execute("""
                    UPDATE profiles
                    SET name = ?, description = ?, settings_json = ?, api_key = ?, updated_at = ?
                    WHERE id = ?;
                """, (name, description, json.dumps(settings), final_api_key, updated_at, profile_id))
            else:
                conn.execute("""
                    INSERT INTO profiles (id, name, description, settings_json, api_key, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?);
                """, (profile_id, name, description, json.dumps(settings), obfuscate_secret(api_key or ""), created_at, updated_at))

        saved_row = conn.execute("SELECT * FROM profiles WHERE id = ?;", (profile_id,)).fetchone()
        return _row_to_profile(saved_row)


def delete_general_profile(profile_id: str) -> bool:
    """Elimina un perfil de conexión general de SQLite."""
    if not profile_id or not isinstance(profile_id, str) or not profile_id.strip():
        return False
    clean_id = normalize_profile_id("", profile_id)
    with open_storage() as conn:
        cursor = conn.execute("DELETE FROM profiles WHERE id = ?;", (clean_id,))
        conn.commit()
        return cursor.rowcount > 0


def _validate_conversation_id(session_id) -> str:
    if not isinstance(session_id, str) or not session_id.strip():
        raise ValueError("El identificador de la conversación no puede estar vacío")
    clean = session_id.strip()
    if len(clean) > MAX_CONVERSATION_ID_LENGTH:
        raise ValueError(f"El identificador no puede superar {MAX_CONVERSATION_ID_LENGTH} caracteres")
    return clean


def validate_agent_id(agent) -> str:
    """El identificador de agente <nombre> o <subconjunto>.<nombre> (minúsculas, cifras, _ y -), sin pasar de
    MAX_AGENT_ID_LENGTH."""
    if not isinstance(agent, str) or len(agent) > MAX_AGENT_ID_LENGTH or not _AGENT_ID_PATTERN.fullmatch(agent):
        raise ValueError(f"agent debe ser <nombre> o <subconjunto>.<nombre> con minúsculas, cifras, _ o - y hasta {MAX_AGENT_ID_LENGTH} caracteres")
    return agent


def _validate_conversation_title(title, allow_empty: bool = False) -> str:
    if not isinstance(title, str):
        raise ValueError("El título de la conversación debe ser un texto")
    clean = title.strip()
    if not allow_empty and not clean:
        raise ValueError("El título de la conversación no puede estar vacío")
    if len(clean) > MAX_CONVERSATION_TITLE_LENGTH:
        raise ValueError(f"El título no puede superar {MAX_CONVERSATION_TITLE_LENGTH} caracteres")
    return clean


def _row_to_conversation_header(row: sqlite3.Row) -> dict:
    """Transforma una fila SQLite en la cabecera de una conversación."""
    header = {
        "id": row["id"],
        "title": row["title"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "messageCount": row["message_count"]
    }
    extra = json.loads(row["extra_json"]) if row["extra_json"] else {}
    if "profile_id" in extra:
        header["profileId"] = extra["profile_id"]
    if extra.get("reasoning_effort"):
        header["reasoningEffort"] = extra["reasoning_effort"]
    if "server_run" in extra:
        header["serverRun"] = bool(extra["server_run"])
    if extra.get("project"):
        header["project"] = extra["project"]
    if extra.get("agent"):
        header["agent"] = extra["agent"]
    return header


def _row_to_message(row: sqlite3.Row) -> dict:
    """Transforma una fila SQLite en el objeto de mensaje de la conversación."""
    extra = json.loads(row["extra_json"]) if row["extra_json"] else {}
    return {
        "id": row["id"],
        "role": row["role"],
        "content": row["content"],
        **extra
    }


def list_conversations() -> list[dict]:
    """Lista las cabeceras de conversaciones ordenadas de más reciente a más antigua."""
    with open_storage() as conn:
        rows = conn.execute("SELECT * FROM conversations ORDER BY updated_at DESC;").fetchall()
        return [_row_to_conversation_header(row) for row in rows]


def list_conversation_changes(since_snapshot: str) -> dict:
    """Devuelve las cabeceras cambiadas y los IDs borrados desde una instantánea de este servidor."""
    with _CONVERSATION_SNAPSHOT_LOCK:
        current = {header["id"]: header for header in list_conversations()}
        with _STORAGE_LOCK:
            previous = _CONVERSATION_SNAPSHOTS.get(since_snapshot)
            latest = next(reversed(_CONVERSATION_SNAPSHOTS), "")
            latest_headers = _CONVERSATION_SNAPSHOTS.get(latest)
            if current == latest_headers:
                snapshot = latest
            else:
                snapshot = uuid.uuid4().hex
                if latest_headers is not None:
                    # Comparte las cabeceras intactas entre instantáneas.
                    for conv_id, header in current.items():
                        if header == latest_headers.get(conv_id):
                            current[conv_id] = latest_headers[conv_id]
                _CONVERSATION_SNAPSHOTS[snapshot] = current
                if len(_CONVERSATION_SNAPSHOTS) > _MAX_CONVERSATION_SNAPSHOTS:
                    del _CONVERSATION_SNAPSHOTS[next(iter(_CONVERSATION_SNAPSHOTS))]
            result = {"snapshot": snapshot, "totalCount": len(current)}
            if previous is None:
                return {**result, "conversations": list(current.values())}
            return {
                **result,
                "conversations": [header for conv_id, header in current.items() if header != previous.get(conv_id)],
                "deletedIds": [conv_id for conv_id in previous if conv_id not in current],
            }


def get_conversation_updated_at(session_id: str) -> int | None:
    """Fecha de la última grabación de la conversación, sin leer sus mensajes; None si no existe."""
    clean_id = _validate_conversation_id(session_id)
    with open_storage() as conn:
        row = conn.execute("SELECT updated_at FROM conversations WHERE id = ?;", (clean_id,)).fetchone()
        return int(row["updated_at"]) if row else None


def search_conversations(query: str) -> list[str]:
    """IDs de conversaciones cuyo título o contenido de algún mensaje contiene `query` (sin distinguir mayúsculas)."""
    if not isinstance(query, str):
        raise ValueError("query debe ser texto")
    needle = query.strip().lower()
    if not needle:
        return []
    with open_storage() as conn:
        matches: set[str] = {
            row["id"]
            for row in conn.execute("SELECT id, title FROM conversations;")
            if needle in (row["title"] or "").lower()
        }
        for row in conn.execute("SELECT conversation_id, content FROM messages;"):
            cid = row["conversation_id"]
            if cid not in matches and needle in (row["content"] or "").lower():
                matches.add(cid)
        return sorted(matches)


def get_conversation_header(session_id: str) -> dict | None:
    """Cabecera de una conversación sin leer sus mensajes; None si no existe."""
    clean_id = _validate_conversation_id(session_id)
    with open_storage() as conn:
        row = conn.execute("SELECT * FROM conversations WHERE id = ?;", (clean_id,)).fetchone()
        return _row_to_conversation_header(row) if row else None


def conversation_has_continuable_turn(session_id: str) -> bool:
    """True si la conversación tiene al menos un mensaje user o tool que continuar sin prompt nuevo."""
    clean_id = _validate_conversation_id(session_id)
    with open_storage() as conn:
        row = conn.execute(
            "SELECT 1 FROM messages WHERE conversation_id = ? AND role IN ('user', 'tool') LIMIT 1;",
            (clean_id,),
        ).fetchone()
        return row is not None


def get_conversation_last_message(session_id: str) -> dict | None:
    """El último mensaje guardado de una conversación, o None si no existe o no tiene mensajes."""
    clean_id = _validate_conversation_id(session_id)
    with open_storage() as conn:
        row = conn.execute(
            "SELECT * FROM messages WHERE conversation_id = ? ORDER BY position DESC LIMIT 1;",
            (clean_id,),
        ).fetchone()
        return _row_to_message(row) if row else None


def get_conversation_first_user_content(session_id: str) -> str:
    """Contenido del primer mensaje user de la conversación, o cadena vacía si no hay ninguno."""
    clean_id = _validate_conversation_id(session_id)
    with open_storage() as conn:
        row = conn.execute(
            "SELECT content FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY position ASC LIMIT 1;",
            (clean_id,),
        ).fetchone()
        return str(row["content"]) if row and isinstance(row["content"], str) else ""


@contextlib.contextmanager
def iter_conversation_messages_reversed(
    session_id: str,
    *,
    start_pos: int = 0,
    end_pos: int | None = None,
):
    """Itera sobre los mensajes en [start_pos, end_pos) del más reciente al más antiguo sin cargar todo el historial."""
    clean_id = _validate_conversation_id(session_id)
    clauses = ["conversation_id = ?", "position >= ?"]
    params: list[object] = [clean_id, max(0, start_pos)]
    if end_pos is not None:
        clauses.append("position < ?")
        params.append(end_pos)
    query = f"SELECT * FROM messages WHERE {' AND '.join(clauses)} ORDER BY position DESC;"  # noqa: S608
    with open_storage() as conn:
        cursor = conn.execute(query, tuple(params))
        yield (_row_to_message(row) for row in cursor)


def get_conversation(session_id: str, after_position: int | None = None, expected_prev_id: str | None = None) -> dict | None:
    """Recupera una conversación con sus mensajes ordenados por posición.
    Con after_position > 0 y expected_prev_id coincidente con el mensaje en after_position - 1,
    devuelve solo los mensajes nuevos (incremental=True); si el prefijo cambió, devuelve la conversación completa."""
    clean_id = _validate_conversation_id(session_id)
    with open_storage() as conn:
        conv_row = conn.execute("SELECT * FROM conversations WHERE id = ?;", (clean_id,)).fetchone()
        if not conv_row:
            return None
        header = _row_to_conversation_header(conv_row)
        if isinstance(after_position, int) and not isinstance(after_position, bool) and after_position > 0 and isinstance(expected_prev_id, str) and expected_prev_id:
            prev_row = conn.execute(
                "SELECT id FROM messages WHERE conversation_id = ? AND position = ?;",
                (clean_id, after_position - 1),
            ).fetchone()
            if prev_row and prev_row["id"] == expected_prev_id and header["messageCount"] >= after_position:
                msg_rows = conn.execute(
                    "SELECT * FROM messages WHERE conversation_id = ? AND position >= ? ORDER BY position ASC;",
                    (clean_id, after_position),
                ).fetchall()
                return {**header, "history": [_row_to_message(row) for row in msg_rows], "incremental": True, "afterPosition": after_position}
        msg_rows = conn.execute(
            "SELECT * FROM messages WHERE conversation_id = ? ORDER BY position ASC;",
            (clean_id,)
        ).fetchall()
        return {**header, "history": [_row_to_message(row) for row in msg_rows]}


def _extract_message_blob_ids(messages: list[dict]) -> set[str]:
    """Extrae los identificadores de blob no vacíos referenciados por las imágenes de los mensajes."""
    blob_ids: set[str] = set()
    for msg in messages:
        images = msg.get("images")
        if not isinstance(images, list):
            continue
        for image in images:
            if isinstance(image, dict):
                blob_id = image.get("blobId")
                if isinstance(blob_id, str) and blob_id.strip():
                    blob_ids.add(blob_id.strip())
    return blob_ids


def _delete_orphan_blobs(conn: sqlite3.Connection, candidates: set[str]):
    """Elimina de `blobs` los candidatos que ya no referencia ninguna conversación."""
    if not candidates:
        return
    candidate_list = list(candidates)
    still_used: set[str] = set()
    for start in range(0, len(candidate_list), 500):
        batch = candidate_list[start:start + 500]
        marks = ",".join("?" for _ in batch)
        rows = conn.execute(
            f"SELECT DISTINCT blob_id FROM conversation_blobs WHERE blob_id IN ({marks});",  # noqa: S608
            batch,
        ).fetchall()
        still_used.update(row["blob_id"] for row in rows)
    orphans = [(blob_id,) for blob_id in candidates - still_used]
    if orphans:
        conn.executemany("DELETE FROM blobs WHERE id = ?;", orphans)


def _conversation_extra(session_meta: dict) -> dict:
    """Campos de extra_json que trae la petición: el perfil, el modo servidor, el proyecto y el agente."""
    extra = {}
    profile_id = session_meta.get("profileId")
    if profile_id and isinstance(profile_id, str) and profile_id.strip():
        extra["profile_id"] = profile_id.strip()
    reasoning_effort = session_meta.get("reasoningEffort")
    if reasoning_effort is not None:
        if not isinstance(reasoning_effort, str):
            raise ValueError(f"reasoningEffort debe ser uno de: {', '.join(RUN_REASONING_LEVELS)}")
        clean_effort = reasoning_effort.strip()
        if clean_effort:
            if clean_effort not in RUN_REASONING_LEVELS:
                raise ValueError(f"reasoningEffort debe ser uno de: {', '.join(RUN_REASONING_LEVELS)}")
            extra["reasoning_effort"] = clean_effort
    if session_meta.get("serverRun") is not None:
        extra["server_run"] = bool(session_meta.get("serverRun"))
    project = session_meta.get("project")
    if project is not None:
        if not isinstance(project, str) or len(project) > MAX_PATH_LENGTH:
            raise ValueError("El proyecto de la conversación debe ser una ruta")
        if project.strip():
            extra["project"] = project.strip()
    if session_meta.get("agent") is not None:
        extra["agent"] = validate_agent_id(session_meta["agent"])
    if isinstance(session_meta.get("launch"), dict):
        extra["launch"] = session_meta["launch"]
    return extra


def _merge_saved_header(existing, session_meta: dict, created_at: int, title: str, extra: dict) -> tuple[int, str, dict]:
    """Completa la cabecera con la guardada: su fecha de creación y su título si la petición no los trae, y su
    extra_json debajo del nuevo. El proyecto y el agente se fijan al crear la conversación; cuando guarda la interfaz
    (sin `launch` en `session_meta`) una conversación de agente conserva también su `launch` y su `profile_id`."""
    if not session_meta.get("createdAt") and existing["created_at"]:
        created_at = int(existing["created_at"])
    if not title and existing["title"]:
        title = existing["title"]
    existing_extra = json.loads(existing["extra_json"]) if existing["extra_json"] else {}
    extra = {**existing_extra, **extra}
    if existing_extra.get("project"):
        extra["project"] = existing_extra["project"]
    else:
        extra.pop("project", None)
    extra.pop("agent", None)
    if existing_extra.get("agent"):
        extra["agent"] = existing_extra["agent"]
        if "launch" not in session_meta and existing_extra.get("profile_id"):
            extra["profile_id"] = existing_extra["profile_id"]
    return created_at, title, extra


def _insert_messages(conn: sqlite3.Connection, session_id: str, messages: list[dict], start_pos: int = 0):
    for offset, msg in enumerate(messages):
        pos = start_pos + offset
        msg_id = str(msg.get("id") or "").strip() or f"msg_{session_id}_{pos}"
        role = str(msg.get("role") or "user").strip()
        content = "" if msg.get("content") is None else str(msg.get("content"))
        extra = {k: v for k, v in msg.items() if k not in ("id", "role", "content", "conversationId", "position")}
        conn.execute("""
            INSERT INTO messages (conversation_id, position, id, role, content, extra_json)
            VALUES (?, ?, ?, ?, ?, ?);
        """, (session_id, pos, msg_id, role, content, json.dumps(extra) if extra else "{}"))


def _write_conversation(
    session_meta: dict,
    messages: list[dict] | None,
    append_precondition: tuple[int, str] | None = None,
) -> dict | None:
    """Persiste cabecera, mensajes y vínculos de blobs en una transacción; con `append_precondition` exige que
    el prefijo coincida y devuelve None si hace falta guardado completo."""
    if not isinstance(session_meta, dict):
        raise ValueError("Los metadatos de la conversación deben ser un objeto")
    if messages is None:
        messages = []
    if not isinstance(messages, list) or not all(isinstance(msg, dict) for msg in messages):
        raise ValueError("Los mensajes de la conversación deben ser una lista de objetos")

    session_id = _validate_conversation_id(session_meta.get("id"))
    raw_title = session_meta.get("title")
    title = _validate_conversation_title("" if raw_title is None else raw_title, allow_empty=True)
    now = int(time.time() * 1000)
    created_at = int(session_meta.get("createdAt") or now)
    updated_at = int(session_meta.get("updatedAt") or now)
    # extra_json guarda el perfil, el modo servidor, el proyecto y el agente; la cabecera los expone como campos propios.
    extra = _conversation_extra(session_meta)
    new_blob_ids = _extract_message_blob_ids(messages)

    with open_storage() as conn:
        # La cabecera guardada se mezcla con la nueva en la misma transacción: un cambio de otro proceso en medio
        # (_patch_conversation_extra desde una ejecución) no se pierde.
        with _immediate_transaction(conn):
            existing = conn.execute(
                "SELECT created_at, extra_json, title, message_count FROM conversations WHERE id = ?;",
                (session_id,),
            ).fetchone()
            start_pos = 0
            if append_precondition is not None:
                append_from, prev_message_id = append_precondition
                if not existing or int(existing["message_count"]) != append_from:
                    return None
                prev_row = conn.execute(
                    "SELECT id FROM messages WHERE conversation_id = ? AND position = ?;",
                    (session_id, append_from - 1),
                ).fetchone()
                if not prev_row or prev_row["id"] != prev_message_id:
                    return None
                start_pos = append_from
            if existing:
                created_at, title, extra = _merge_saved_header(existing, session_meta, created_at, title, extra)
            conn.execute("""
                INSERT INTO conversations (id, title, created_at, updated_at, message_count, extra_json)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title,
                    updated_at = excluded.updated_at,
                    message_count = excluded.message_count,
                    extra_json = excluded.extra_json;
            """, (
                session_id,
                title,
                created_at,
                updated_at,
                start_pos + len(messages),
                json.dumps(extra, ensure_ascii=False) if extra else "{}",
            ))
            old_blob_ids: set[str] = set()
            if append_precondition is None:
                old_blob_ids = {
                    row["blob_id"]
                    for row in conn.execute("SELECT blob_id FROM conversation_blobs WHERE conversation_id = ?;", (session_id,))
                }
                conn.execute("DELETE FROM messages WHERE conversation_id = ?;", (session_id,))
                conn.execute("DELETE FROM conversation_blobs WHERE conversation_id = ?;", (session_id,))
            _insert_messages(conn, session_id, messages, start_pos=start_pos)
            if new_blob_ids:
                conn.executemany(
                    "INSERT OR IGNORE INTO conversation_blobs (conversation_id, blob_id) VALUES (?, ?);",
                    [(session_id, blob_id) for blob_id in new_blob_ids],
                )
            if old_blob_ids:
                _delete_orphan_blobs(conn, old_blob_ids - new_blob_ids)
        row = conn.execute("SELECT * FROM conversations WHERE id = ?;", (session_id,)).fetchone()
        saved = _row_to_conversation_header(row)
    notify_live_change()
    return saved


def save_conversation(session_meta: dict, messages: list[dict] | None = None) -> dict:
    """Guarda o actualiza una conversación y sustituye sus mensajes atómicamente."""
    saved = _write_conversation(session_meta, messages)
    if saved is None:
        raise RuntimeError("No se pudo guardar la conversación")
    return saved


def append_conversation_messages(
    session_meta: dict,
    new_messages: list[dict] | None,
    append_from: int,
    prev_message_id: str,
) -> dict | None:
    """Añade mensajes al final de una conversación existente si su prefijo (message_count == append_from y
    mensaje en append_from - 1 con id == prev_message_id) coincide; devuelve None si hace falta guardado completo."""
    if not isinstance(append_from, int) or isinstance(append_from, bool) or append_from <= 0:
        return None
    if not isinstance(prev_message_id, str) or not prev_message_id:
        return None
    return _write_conversation(session_meta, new_messages, append_precondition=(append_from, prev_message_id))


def _patch_conversation_extra(session_id: str, patch: dict) -> bool:
    """Añade campos al extra_json de una conversación que existe; False si no existe o no se pudo guardar."""
    try:
        clean_id = _validate_conversation_id(session_id)
    except (ValueError, TypeError):
        return False
    try:
        with open_storage() as conn, _immediate_transaction(conn):
            row = conn.execute("SELECT extra_json FROM conversations WHERE id = ?;", (clean_id,)).fetchone()
            if not row:
                return False
            cur_extra = json.loads(row["extra_json"]) if row["extra_json"] else {}
            cur_extra.update(patch)
            conn.execute("UPDATE conversations SET extra_json = ? WHERE id = ?;", (json.dumps(cur_extra, ensure_ascii=False), clean_id))
    except (sqlite3.Error, OSError, json.JSONDecodeError):
        return False
    notify_live_change()
    return True


def mark_conversation_server_run(session_id: str, profile_id: str | None = None,
                                 reasoning_effort: str | None = None) -> bool:
    """Marca la conversación en SQLite como ejecutada en servidor asociándole el id del perfil (nunca su nombre) y, si se
    indica, el razonamiento."""
    patch: dict = {"server_run": True}
    if profile_id:
        patch["profile_id"] = str(profile_id).strip()
    if reasoning_effort and reasoning_effort in RUN_REASONING_LEVELS:
        patch["reasoning_effort"] = reasoning_effort
    return _patch_conversation_extra(session_id, patch)


def _conversation_extra_object(session_id: str, key: str) -> dict | None:
    """El objeto `key` del extra_json de una conversación, o None si no lo tiene."""
    clean_id = _validate_conversation_id(session_id)
    with open_storage() as conn:
        row = conn.execute("SELECT extra_json FROM conversations WHERE id = ?;", (clean_id,)).fetchone()
    value = (json.loads(row["extra_json"]) if row and row["extra_json"] else {}).get(key)
    return value if isinstance(value, dict) else None


def get_conversation_launch(session_id: str) -> dict | None:
    """La petición de lanzamiento guardada de una conversación de agente, o None si no la tiene."""
    return _conversation_extra_object(session_id, "launch")


def get_conversation_acp(session_id: str) -> dict:
    """Lo que una conversación de un agente CLI recuerda entre turnos: la sesión del agente (`session`) y la llamada que
    quedó a la espera de la persona (`pending`: tool y args). Vacío si no tiene."""
    return _conversation_extra_object(session_id, "acp") or {}


def set_conversation_acp(session_id: str, acp: dict) -> bool:
    """Guarda la sesión y la llamada pendiente de la conversación de un agente CLI (la cabecera la conserva al guardar)."""
    return _patch_conversation_extra(session_id, {"acp": acp})


def rename_conversation(session_id: str, new_title: str) -> bool:
    """Renombra una conversación existente en SQLite."""
    clean_id = _validate_conversation_id(session_id)
    title = _validate_conversation_title(new_title)
    now = int(time.time() * 1000)
    with open_storage() as conn:
        cursor = conn.execute(
            "UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?;",
            (title, now, clean_id)
        )
        conn.commit()
        changed = cursor.rowcount > 0
    if changed:
        notify_live_change()
    return changed


def _delete_conversations_in_transaction(conn: sqlite3.Connection, where: str, params: tuple) -> list[str]:
    """Borra, dentro de la transacción abierta de `conn`, las conversaciones que cumplen `where` y sus blobs huérfanos."""
    ids = [row["id"] for row in conn.execute(f"SELECT id FROM conversations WHERE {where};", params)]  # noqa: S608
    if ids:
        marks = ",".join("?" for _ in ids)
        candidates = {
            row["blob_id"]
            for row in conn.execute(
                f"SELECT DISTINCT blob_id FROM conversation_blobs WHERE conversation_id IN ({marks});",  # noqa: S608
                ids,
            )
        }
        conn.execute(f"DELETE FROM conversations WHERE id IN ({marks});", ids)  # noqa: S608
        _delete_orphan_blobs(conn, candidates)
    return ids


def _delete_conversations(conn: sqlite3.Connection, where: str, params: tuple) -> list[str]:
    """
    Borra en una transacción las conversaciones que cumplen `where`, con sus mensajes en cascada, y los
    blobs que solo ellas referenciaban. Solo se consideran los blobs de las conversaciones borradas: uno
    subido para una conversación que aún no se ha guardado no se toca.
    """
    with _immediate_transaction(conn):
        ids = _delete_conversations_in_transaction(conn, where, params)
    if ids:
        notify_live_change()
    return ids


def delete_conversation(session_id: str) -> bool:
    """Elimina una conversación con sus mensajes y los blobs que solo ella usaba."""
    clean_id = _validate_conversation_id(session_id)
    with open_storage() as conn:
        return bool(_delete_conversations(conn, "id = ?", (clean_id,)))


def delete_conversations(project: str | None, agents: bool,
                         stop_runs: typing.Callable[[list[str]], None] | None = None) -> list[str]:
    """
    Borra en bloque un historial con sus mensajes y blobs propios: las conversaciones de agentes (`agents`) o los
    chats, de un proyecto (vacío para la carpeta general) o de todos (`project` None). Nunca los dos a la vez.
    Con stop_runs, antes de borrar se le pasan las conversaciones que se van a borrar para detener sus ejecuciones.
    """
    if not isinstance(agents, bool):
        raise ValueError("agents debe ser un booleano")
    where = [f"json_extract(extra_json, '$.agent') IS {'NOT ' if agents else ''}NULL"]
    params: tuple = ()
    if project is not None:
        if not isinstance(project, str) or (project and not project.strip()) or len(project) > MAX_PATH_LENGTH:
            raise ValueError("El proyecto de las conversaciones debe ser una ruta")
        if project.strip():
            where.append("json_extract(extra_json, '$.project') = ?")
            params = (project.strip(),)
        else:
            where.append("(json_extract(extra_json, '$.project') IS NULL OR json_extract(extra_json, '$.project') = '')")
    with open_storage() as conn:
        if stop_runs is not None:
            # Antes de borrar: una ejecución viva podría volver a guardar su conversación entre el borrado y su cancelación.
            stop_runs([row["id"] for row in conn.execute(f"SELECT id FROM conversations WHERE {' AND '.join(where)};", params)])  # noqa: S608
        return _delete_conversations(conn, " AND ".join(where), params)


# Estados en los que la ejecución de un agente sigue viva o espera a una persona: su conversación no se borra.
AGENT_PRUNE_PROTECTED = ("running", "needs_input")
# Limpieza diaria de las conversaciones de agentes, por la fecha de su última grabación: la de un agente que no es
# controlador y terminó bien, a los 2 días; las demás (errores, límites, controladores), a los 14.
AGENT_PURGE_COMPLETED_MS = 2 * 24 * 3600 * 1000
AGENT_PURGE_OTHER_MS = 14 * 24 * 3600 * 1000
AGENT_PURGE_DAY_KEY = "system:agent_purge_day"


def purge_agent_conversations() -> list[str]:
    """Una vez al día (el primero que llama, aunque sean varios procesos) borra las conversaciones de agentes antiguas
    con sus filas de runs y blobs propios, y devuelve sus ids. Nunca borra chats ni ejecuciones vivas o esperando."""
    now_ms = int(time.time() * 1000)
    today = time.strftime("%Y-%m-%d", time.localtime(now_ms / 1000))
    marks = ",".join("?" for _ in AGENT_PRUNE_PROTECTED)
    where = (
        "json_extract(extra_json, '$.agent') IS NOT NULL "  # noqa: S608
        f"AND id NOT IN (SELECT conversation_id FROM runs WHERE status IN ({marks})) "
        "AND (updated_at < ? OR (updated_at < ? AND COALESCE(json_extract(extra_json, '$.launch.controller'), 0) = 0 "
        "AND id IN (SELECT conversation_id FROM runs WHERE status = 'completed')))"
    )
    params = (*AGENT_PRUNE_PROTECTED, now_ms - AGENT_PURGE_OTHER_MS, now_ms - AGENT_PURGE_COMPLETED_MS)
    with open_storage() as conn, _immediate_transaction(conn):
        row = conn.execute("SELECT value_json FROM settings WHERE key = ?;", (AGENT_PURGE_DAY_KEY,)).fetchone()
        if row and json.loads(row["value_json"]) == today:
            return []
        _write_setting_on_conn(conn, AGENT_PURGE_DAY_KEY, today, now_ms)
        ids = _delete_conversations_in_transaction(conn, where, params)
        conn.executemany("DELETE FROM runs WHERE conversation_id = ?;", [(conv_id,) for conv_id in ids])
    if ids:
        notify_live_change()
    return ids


def _validate_blob_id(blob_id: str) -> str:
    """Valida que el identificador del blob sea un hash SHA-256 en hexadecimal (64 caracteres)."""
    if not isinstance(blob_id, str) or not BLOB_ID_PATTERN.match(blob_id.strip().lower()):
        raise ValueError(f"ID de blob inválido (debe ser un hash SHA-256 hexadecimal de 64 caracteres): {blob_id}")
    return blob_id.strip().lower()


# tipo/subtipo con parámetros opcionales (text/plain; charset=utf-8), como el type de un File del navegador.
BLOB_MIME_TYPE_RE = re.compile(r'[\w.+-]+/[\w.+-]+(?:\s*;\s*[\w.+-]+=(?:[\w.+-]+|"[^"\\]*"))*')
MAX_BLOB_MIME_TYPE_LENGTH = 255


def put_blob(data_bytes: bytes, mime_type: str = "application/octet-stream", blob_id: str | None = None) -> dict:
    """Almacena un blob binario indexado por su hash SHA-256."""
    if not isinstance(data_bytes, (bytes, bytearray)):
        raise ValueError("Los datos del blob deben ser bytes")
    if len(data_bytes) == 0:
        raise ValueError("El blob no puede estar vacío")
    if len(data_bytes) > MAX_BLOB_SIZE:
        raise ValueError(f"El tamaño del blob ({len(data_bytes)} bytes) excede el máximo permitido ({MAX_BLOB_SIZE} bytes)")

    calc_id = hashlib.sha256(data_bytes).hexdigest()
    if blob_id is not None:
        clean_id = _validate_blob_id(blob_id)
        if clean_id != calc_id:
            raise ValueError(f"El ID del blob ({clean_id}) no coincide con el hash SHA-256 de los datos ({calc_id})")
    else:
        clean_id = calc_id

    mime = (mime_type or "application/octet-stream").strip()
    if len(mime) > MAX_BLOB_MIME_TYPE_LENGTH or not BLOB_MIME_TYPE_RE.fullmatch(mime):
        raise ValueError("El tipo MIME del blob debe tener la forma tipo/subtipo")
    now = int(time.time() * 1000)
    with open_storage() as conn:
        conn.execute("""
            INSERT INTO blobs (id, mime_type, size, data, created_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                mime_type = excluded.mime_type,
                size = excluded.size,
                data = excluded.data;
        """, (clean_id, mime, len(data_bytes), sqlite3.Binary(data_bytes), now))
        conn.commit()
    return {"id": clean_id, "mime_type": mime, "size": len(data_bytes), "created_at": now}


def get_blob(blob_id: str) -> dict | None:
    """Recupera un blob por su hash SHA-256."""
    clean_id = _validate_blob_id(blob_id)
    with open_storage() as conn:
        row = conn.execute("SELECT id, mime_type, size, data, created_at FROM blobs WHERE id = ?;", (clean_id,)).fetchone()
        if not row:
            return None
        return {
            "id": row["id"],
            "mime_type": row["mime_type"],
            "size": row["size"],
            "data": bytes(row["data"]),
            "created_at": row["created_at"],
        }


def has_blobs(blob_ids: list[str]) -> dict:
    """Comprueba la existencia de una lista de IDs de blobs, devolviendo los existentes y los faltantes."""
    if not isinstance(blob_ids, list):
        raise ValueError("La lista de IDs de blobs debe ser una lista")
    if len(blob_ids) > MAX_BLOB_IDS_PER_CHECK:
        raise ValueError(f"No se pueden consultar más de {MAX_BLOB_IDS_PER_CHECK} IDs de blobs a la vez")
    clean_ids = [_validate_blob_id(bid) for bid in blob_ids]
    if not clean_ids:
        return {"existing": [], "missing": []}
    unique_ids = list(dict.fromkeys(clean_ids))
    with open_storage() as conn:
        placeholders = ",".join("?" for _ in unique_ids)
        rows = conn.execute(f"SELECT id FROM blobs WHERE id IN ({placeholders});", unique_ids).fetchall()  # noqa: S608
        existing_set = {row["id"] for row in rows}
        return {
            "existing": [bid for bid in unique_ids if bid in existing_set],
            "missing": [bid for bid in unique_ids if bid not in existing_set],
        }


GLOBAL_SECURITY_POLICY_ID = "global"
# Prefijo único de lo guardado por proyecto: la fila de políticas es `project:<key>` y cada secreto `project:<key>:<NOMBRE>`.
PROJECT_KEY_PREFIX = "project:"


def clean_project_key(project_key) -> str:
    """Clave de proyecto sin espacios alrededor; vacía es un error."""
    clean_key = str(project_key or "").strip()
    if not clean_key:
        raise ValueError("project_key es obligatorio")
    return clean_key


def project_security_policy_id(project_key: str) -> str:
    """Clave de fila en `security_policies` para un proyecto concreto."""
    return f"{PROJECT_KEY_PREFIX}{clean_project_key(project_key)}"


def _parse_security_policy_row(row) -> dict | None:
    """Decodifica la fila de políticas; un JSON corrupto es un error visible, nunca un estado vacío."""
    if not row:
        return None
    try:
        data = json.loads(row["data_json"])
    except (ValueError, TypeError) as exc:
        raise RuntimeError(f"Las políticas de seguridad guardadas están corruptas: {exc}") from exc
    if not isinstance(data, dict):
        raise RuntimeError("Las políticas de seguridad guardadas no son un objeto JSON.")
    return data


def _upsert_security_policy_row(conn: sqlite3.Connection, row_id: str, data: dict, now: int) -> None:
    conn.execute("""
        INSERT INTO security_policies (id, data_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            data_json = excluded.data_json,
            updated_at = excluded.updated_at;
    """, (row_id, json.dumps(data, ensure_ascii=False), now))


def get_security_policy_data(project_key: str, connection: sqlite3.Connection | None = None) -> tuple[dict | None, dict | None]:
    """Recupera de SQLite las políticas globales y las del proyecto (None si aún no existen)."""
    proj_id = project_security_policy_id(project_key)
    with (open_storage() if connection is None else contextlib.nullcontext(connection)) as conn:
        global_row = conn.execute("SELECT data_json FROM security_policies WHERE id = ?;", (GLOBAL_SECURITY_POLICY_ID,)).fetchone()
        proj_row = conn.execute("SELECT data_json FROM security_policies WHERE id = ?;", (proj_id,)).fetchone()
        return _parse_security_policy_row(global_row), _parse_security_policy_row(proj_row)


def update_security_policy_data(
    project_key: str,
    mutator: typing.Callable[[dict | None, dict | None], tuple[dict, dict | None]],
) -> tuple[dict, dict | None]:
    """Ejecuta una lectura-modificación-escritura atómica sobre la fila global y la del proyecto en BEGIN IMMEDIATE."""
    proj_id = project_security_policy_id(project_key)
    with open_storage() as conn:
        with _immediate_transaction(conn):
            global_row = conn.execute("SELECT data_json FROM security_policies WHERE id = ?;", (GLOBAL_SECURITY_POLICY_ID,)).fetchone()
            proj_row = conn.execute("SELECT data_json FROM security_policies WHERE id = ?;", (proj_id,)).fetchone()
            new_global, new_project = mutator(
                _parse_security_policy_row(global_row),
                _parse_security_policy_row(proj_row),
            )
            now = int(time.time() * 1000)
            _upsert_security_policy_row(conn, GLOBAL_SECURITY_POLICY_ID, new_global, now)
            if new_project is None:
                conn.execute("DELETE FROM security_policies WHERE id = ?;", (proj_id,))
            else:
                _upsert_security_policy_row(conn, proj_id, new_project, now)
            return new_global, new_project


def _write_secret_on_conn(conn: sqlite3.Connection, name: str, value: str, now: int):
    conn.execute("""
        INSERT INTO secrets (name, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;
    """, (name, obfuscate_secret(value), now))


def save_secret(name: str, value: str):
    """Guarda ofuscado el secreto `name` (por ejemplo mcp:<servicio>:<VARIABLE>); nunca se devuelve a la interfaz."""
    if not isinstance(value, str) or not value.strip():
        raise ValueError("El secreto no puede estar vacío")
    if len(value) > MAX_SECRET_LENGTH:
        raise ValueError(f"El secreto no puede superar {MAX_SECRET_LENGTH} caracteres")
    with open_storage() as conn:
        _write_secret_on_conn(conn, name, value.strip(), int(time.time() * 1000))
        conn.commit()


def delete_secret(name: str) -> bool:
    with open_storage() as conn:
        cursor = conn.execute("DELETE FROM secrets WHERE name = ?;", (name,))
        conn.commit()
        return cursor.rowcount > 0


def get_setting(key: str):
    """Lee un ajuste JSON guardado en la tabla `settings`; None si no existe."""
    with open_storage() as conn:
        row = conn.execute("SELECT value_json FROM settings WHERE key = ?;", (key,)).fetchone()
        if not row:
            return None
        return json.loads(row["value_json"])


def _write_setting_on_conn(conn: sqlite3.Connection, key: str, value, now: int):
    conn.execute("""
        INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at;
    """, (key, json.dumps(value, ensure_ascii=False), now))


def set_setting(key: str, value) -> None:
    """Guarda un ajuste JSON en `settings`."""
    now = int(time.time() * 1000)
    with open_storage() as conn:
        with _immediate_transaction(conn):
            _write_setting_on_conn(conn, key, value, now)


def _json_column(raw):
    if not raw:
        return None
    try:
        return json.loads(raw)
    except (ValueError, TypeError):
        return None


def _row_to_run_state(row: sqlite3.Row) -> dict:
    return {
        "run_id": row["run_id"],
        "conversation_id": row["conversation_id"],
        "pid": row["pid"],
        "pid_start": row["pid_start"],
        "started_at": row["started_at"],
        "updated_at": row["updated_at"],
        "status": row["status"],
        "step_text": row["step_text"] or "",
        "pending": _json_column(row["pending_json"]),
        "error": row["error"],
        "finished_at": row["finished_at"],
        "result_text": row["result_text"],
        "warnings": _json_column(row["warnings_json"]) or [],
        "usage": _json_column(row["usage_json"]),
    }


def upsert_run_state(payload: dict) -> None:
    """Guarda o actualiza en SQLite el estado de una ejecución; los campos de su final son opcionales (una que empieza)."""
    conv_id = _validate_conversation_id(payload["conversation_id"])
    pending = payload["pending"]
    pending_json = json.dumps(pending, ensure_ascii=False) if pending is not None else None
    warnings = payload.get("warnings")
    warnings_json = json.dumps(warnings, ensure_ascii=False) if warnings else None
    usage = payload.get("usage")
    usage_json = json.dumps(usage, ensure_ascii=False) if usage else None
    with open_storage() as conn:
        conn.execute("""
            INSERT INTO runs (conversation_id, run_id, pid, pid_start, started_at, updated_at, status, step_text, pending_json, error,
                              finished_at, result_text, warnings_json, usage_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(conversation_id) DO UPDATE SET
                run_id = excluded.run_id,
                pid = excluded.pid,
                pid_start = excluded.pid_start,
                started_at = excluded.started_at,
                updated_at = excluded.updated_at,
                status = excluded.status,
                step_text = excluded.step_text,
                pending_json = excluded.pending_json,
                error = excluded.error,
                finished_at = excluded.finished_at,
                result_text = excluded.result_text,
                warnings_json = excluded.warnings_json,
                usage_json = excluded.usage_json;
        """, (
            conv_id,
            payload["run_id"],
            payload["pid"],
            payload["pid_start"],
            payload["started_at"],
            payload["updated_at"],
            payload["status"],
            payload["step_text"] or "",
            pending_json,
            payload["error"],
            payload.get("finished_at"),
            payload.get("result_text"),
            warnings_json,
            usage_json,
        ))
        conn.commit()
    notify_live_change()


def mark_run_interrupted(conn: sqlite3.Connection, conversation_id: str, run_id: str, error: str, now: int) -> None:
    """Solo interrumpe la ejecución observada si sigue en marcha. Conserva su último progreso."""
    cursor = conn.execute(
        "UPDATE runs SET status = 'error', error = ?, updated_at = ?, finished_at = ? "
        "WHERE conversation_id = ? AND run_id = ? AND status = 'running';",
        (error, now, now, conversation_id, run_id))
    conn.commit()
    if cursor.rowcount:
        notify_live_change()


def delete_orphan_run_states(conn: sqlite3.Connection) -> list[str]:
    """Borra las filas de runs que ya no están en marcha y cuya conversación no existe (una ejecución que falló antes
    de guardarla); devuelve sus conversation_id. Las que siguen en marcha se conservan: su agente aún no la ha guardado."""
    select_orphans = ("SELECT conversation_id FROM runs WHERE status != 'running' "
                      "AND conversation_id NOT IN (SELECT id FROM conversations);")
    with contextlib.closing(conn.execute(select_orphans)) as cursor:
        if cursor.fetchone() is None:
            return []
    with _immediate_transaction(conn):
        ids = [row["conversation_id"] for row in conn.execute(select_orphans)]
        conn.executemany("DELETE FROM runs WHERE conversation_id = ?;", [(conv_id,) for conv_id in ids])
    if ids:
        notify_live_change()
    return ids


def get_run_state(conversation_id: str) -> dict | None:
    """Recupera de SQLite el estado en vivo de la ejecución de una conversación."""
    clean_id = _validate_conversation_id(conversation_id)
    with open_storage() as conn:
        row = conn.execute("SELECT * FROM runs WHERE conversation_id = ?;", (clean_id,)).fetchone()
        return _row_to_run_state(row) if row else None


def list_run_states() -> list[dict]:
    """Lista todas las ejecuciones registradas en SQLite ordenadas por inicio."""
    with open_storage() as conn:
        rows = conn.execute("SELECT * FROM runs ORDER BY started_at ASC, conversation_id ASC;").fetchall()
        return [_row_to_run_state(row) for row in rows]


def read_run_snapshot(conn: sqlite3.Connection) -> list[dict]:
    """Lee el progreso de todas las ejecuciones en una consulta, con un tope para las completadas."""
    rows = conn.execute("""
        SELECT runs.conversation_id, run_id, pid, pid_start, status, step_text,
               error, usage_json, conversations.updated_at AS conversation_updated_at
        FROM runs LEFT JOIN conversations ON conversations.id = runs.conversation_id
        WHERE status != 'completed' OR runs.conversation_id IN (
            SELECT conversation_id FROM runs
            WHERE status = 'completed' AND conversation_id IN (SELECT id FROM conversations)
            ORDER BY finished_at DESC, conversation_id ASC LIMIT ?
        )
        ORDER BY started_at ASC, runs.conversation_id ASC;
    """, (MAX_CONCURRENT_RUNS,))
    return [dict(row) for row in rows]


def delete_run_state(conversation_id: str, run_id: str | None = None) -> bool:
    """Al descartar o cancelar, borra solo la ejecución indicada. Al borrar la conversación se omite run_id."""
    clean_id = _validate_conversation_id(conversation_id)
    with open_storage() as conn:
        cursor = conn.execute(
            "DELETE FROM runs WHERE conversation_id = ? AND (? IS NULL OR run_id = ?);",
            (clean_id, run_id, run_id))
        conn.commit()
        deleted = cursor.rowcount > 0
    if deleted:
        notify_live_change()
    return deleted


def get_secret(name: str) -> str | None:
    """El secreto original, para quien lo usa en el backend (el arranque de un servicio); None si no está guardado."""
    with open_storage() as conn:
        row = conn.execute("SELECT value FROM secrets WHERE name = ?;", (name,)).fetchone()
        return reveal_secret(row["value"]) if row else None


def secret_names(prefix: str, connection: sqlite3.Connection | None = None) -> set[str]:
    """Nombres de los secretos guardados que empiezan por `prefix`, sin leer sus valores."""
    with (open_storage() if connection is None else contextlib.nullcontext(connection)) as conn:
        rows = conn.execute("SELECT name FROM secrets WHERE substr(name, 1, ?) = ?;", (len(prefix), prefix)).fetchall()
        return {row["name"] for row in rows}


SERVER_ID_KEY = "system:server_id"


def conversations_revision(connection: sqlite3.Connection | None = None) -> str:
    """Revisión persistente que cambia en la misma transacción que el historial."""
    with (open_storage() if connection is None else contextlib.nullcontext(connection)) as conn:
        row = conn.execute("SELECT value_json FROM settings WHERE key = ?;",
                           (_CONVERSATIONS_REVISION_KEY,)).fetchone()
        return row["value_json"]


def get_server_id(connection: sqlite3.Connection | None = None) -> str:
    """Lee el UUID persistente. Si falta, serializa su creación con otros procesos."""
    with (open_storage() if connection is None else contextlib.nullcontext(connection)) as conn:
        query = "SELECT value FROM secrets WHERE name = ?;"
        row = conn.execute(query, (SERVER_ID_KEY,)).fetchone()
        if row and (server_id := reveal_secret(row["value"])):
            return server_id
        with _immediate_transaction(conn):
            row = conn.execute(query, (SERVER_ID_KEY,)).fetchone()
            server_id = reveal_secret(row["value"]) if row else None
            if not server_id:
                server_id = str(uuid.uuid4())
                _write_secret_on_conn(conn, SERVER_ID_KEY, server_id, int(time.time() * 1000))
        return server_id


def _clean_project_tool_id(raw, label: str) -> str:
    if not isinstance(raw, str):
        raise ValueError(f"{label} debe ser un texto")
    clean = raw.strip()
    if not clean or len(clean) > MAX_PROJECT_TOOL_ID_LENGTH:
        raise ValueError(f"{label} debe tener entre 1 y {MAX_PROJECT_TOOL_ID_LENGTH} caracteres")
    return clean


def validate_project_prompt(prompt) -> str | None:
    """Manual de --run-file: texto acotado sin espacios alrededor, o None."""
    if prompt is None:
        return None
    if not isinstance(prompt, str):
        raise ValueError("systemDataPrompt debe ser texto o null")
    clean = prompt.strip()
    if len(clean) > MAX_PROJECT_PROMPT_LENGTH:
        raise ValueError(f"systemDataPrompt no puede superar {MAX_PROJECT_PROMPT_LENGTH} caracteres")
    return clean


def _validate_enabled_tools(tools) -> dict[str, bool]:
    if not isinstance(tools, dict):
        raise ValueError("enabledTools debe ser un objeto")
    if len(tools) > MAX_PROJECT_ENABLED_TOOLS:
        raise ValueError(f"enabledTools no puede superar {MAX_PROJECT_ENABLED_TOOLS} herramientas")
    clean_tools: dict[str, bool] = {}
    for key, value in tools.items():
        clean_key = _clean_project_tool_id(key, "enabledTools")
        if not isinstance(value, bool):
            raise ValueError(f"El estado de '{clean_key}' debe ser un booleano")
        clean_tools[clean_key] = value
    return clean_tools


def _validate_project_id_list(raw, label: str, max_items: int) -> list[str]:
    if not isinstance(raw, list):
        raise ValueError(f"{label} debe ser una lista")
    unique_items = list(dict.fromkeys(_clean_project_tool_id(item, label) for item in raw))
    if len(unique_items) > max_items:
        raise ValueError(f"Un proyecto no puede tener más de {max_items} entradas en {label}")
    return unique_items


def _validate_rag_branch_ids(raw) -> list[str]:
    """Ramas activas de la base de conocimiento del servidor: ids que no salen de ~/zerochat/rag, sin repetir."""
    if not isinstance(raw, list):
        raise ValueError("serverRagBranchIds debe ser una lista")
    unique_items = list(dict.fromkeys(validate_rag_id(item, "serverRagBranchIds") for item in raw))
    if len(unique_items) > MAX_PROJECT_RAG_BRANCHES:
        raise ValueError(f"Un proyecto no puede tener más de {MAX_PROJECT_RAG_BRANCHES} entradas en serverRagBranchIds")
    return unique_items


def valid_skill_catalog_id(key: str) -> bool:
    """La clave representa el nombre literal de una carpeta, incluidos los espacios."""
    return bool(key.strip()) and len(key) <= MAX_PROJECT_TOOL_ID_LENGTH and not key.startswith(".") and "/" not in key and "\\" not in key


def _validate_skill_catalog_levels(raw) -> dict[str, str]:
    """Niveles de visibilidad por catálogo de skills (`active`, `names`, `hidden`)."""
    if not isinstance(raw, dict):
        raise ValueError("skillCatalogLevels debe ser un objeto")
    if len(raw) > MAX_PROJECT_SKILL_CATALOGS:
        raise ValueError(f"skillCatalogLevels no puede superar {MAX_PROJECT_SKILL_CATALOGS} catálogos")
    cleaned: dict[str, str] = {}
    for key, value in raw.items():
        if not isinstance(key, str) or not valid_skill_catalog_id(key):
            raise ValueError(f"Identificador de catálogo no válido: '{key}'")
        if not isinstance(value, str) or value not in SKILL_CATALOG_LEVELS:
            raise ValueError(f"Nivel de catálogo no válido para '{key}': {value!r}")
        cleaned[key] = value
    return cleaned


def _validate_project_mode(raw) -> bool:
    if not isinstance(raw, bool):
        raise ValueError("projectMode debe ser true o false")
    return raw


# Cada campo comparte aquí su fábrica de valores por defecto y su validador.
_PROJECT_ENVIRONMENT = {
    "enabledTools": (dict, _validate_enabled_tools),
    "mcpServers": (list, lambda raw: _validate_project_id_list(raw, "mcpServers", MAX_PROJECT_MCP_SERVERS)),
    "browserConfig": (lambda: dict(BROWSER_CONFIG_DEFAULTS), validate_browser_config),
    "serverRagBranchIds": (list, _validate_rag_branch_ids),
    "skillCatalogLevels": (dict, _validate_skill_catalog_levels),
    "projectMode": (lambda: True, _validate_project_mode),
}
PROJECT_ENVIRONMENT_FIELDS = tuple(_PROJECT_ENVIRONMENT)
PROJECT_ENVIRONMENT_KEYS = frozenset(_PROJECT_ENVIRONMENT)


def _empty_project_environment() -> dict:
    return {**{key: factory() for key, (factory, _) in _PROJECT_ENVIRONMENT.items()}, "saved": False, "updatedAt": 0}


def validate_project_environment_patch(raw) -> dict:
    """Valida un parche parcial del entorno de ejecución de un proyecto."""
    if not isinstance(raw, dict):
        raise ValueError("El entorno del proyecto debe ser un objeto JSON")
    unknown = sorted(set(raw) - PROJECT_ENVIRONMENT_KEYS)
    if unknown:
        raise ValueError(f"Campos desconocidos en el entorno del proyecto: {', '.join(unknown)}")
    return {key: _PROJECT_ENVIRONMENT[key][1](raw[key]) for key in raw}


def _row_to_project_environment(row) -> dict:
    try:
        data = json.loads(row["config_json"])
    except (ValueError, TypeError) as exc:
        raise RuntimeError(f"El entorno guardado del proyecto está corrupto: {exc}") from exc
    if not isinstance(data, dict):
        raise RuntimeError("El entorno guardado del proyecto no es un objeto JSON.")
    base = _empty_project_environment()
    validated = validate_project_environment_patch({k: v for k, v in data.items() if k in PROJECT_ENVIRONMENT_KEYS})
    return {**base, **validated, "saved": True, "updatedAt": int(row["updated_at"])}


def get_project_environment(project_key: str) -> dict:
    """Devuelve el entorno guardado del proyecto (`general` usa get_no_project_dir()), o los valores base."""
    clean_key = clean_project_key(project_key)
    with open_storage() as conn:
        row = conn.execute(
            "SELECT config_json, updated_at FROM project_environments WHERE project_key = ?;",
            (clean_key,),
        ).fetchone()
        return _row_to_project_environment(row) if row else _empty_project_environment()


def save_project_environment(project_key: str, raw_patch: dict) -> dict:
    """Actualiza atómicamente en SQLite el entorno de ejecución guardado del proyecto."""
    clean_key = clean_project_key(project_key)
    patch = validate_project_environment_patch(raw_patch)
    now = int(time.time() * 1000)
    with open_storage() as conn:
        with _immediate_transaction(conn):
            row = conn.execute(
                "SELECT config_json, updated_at FROM project_environments WHERE project_key = ?;",
                (clean_key,),
            ).fetchone()
            base = _row_to_project_environment(row) if row else _empty_project_environment()
            stored = {key: patch[key] if key in patch else base[key] for key in PROJECT_ENVIRONMENT_FIELDS}
            conn.execute("""
                INSERT INTO project_environments (project_key, config_json, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(project_key) DO UPDATE SET
                    config_json = excluded.config_json,
                    updated_at = excluded.updated_at;
            """, (clean_key, json.dumps(stored, ensure_ascii=False), now))
            return {**stored, "saved": True, "updatedAt": now}


def remove_project_rag_branch(branch_id: str) -> None:
    """Quita una rama borrada de la base de conocimiento de las ramas activas de todos los proyectos."""
    with open_storage() as conn:
        with _immediate_transaction(conn):
            rows = conn.execute("SELECT project_key, config_json FROM project_environments;").fetchall()
            for row in rows:
                data = json.loads(row["config_json"])
                branches = data.get("serverRagBranchIds") if isinstance(data, dict) else None
                if isinstance(branches, list) and branch_id in branches:
                    data["serverRagBranchIds"] = [item for item in branches if item != branch_id]
                    conn.execute("UPDATE project_environments SET config_json = ? WHERE project_key = ?;",
                                 (json.dumps(data, ensure_ascii=False), row["project_key"]))


def replace_project_browser_engine(engine: str, replacement: str) -> None:
    """Pasa a `replacement` los navegadores de proyecto que usan el motor `engine`, que se ha quitado."""
    with open_storage() as conn:
        with _immediate_transaction(conn):
            conn.execute("""
                UPDATE project_environments
                SET config_json = json_set(config_json, '$.browserConfig.engine', ?)
                WHERE json_extract(config_json, '$.browserConfig.engine') = ?;
            """, (replacement, engine))


MAX_PROJECT_SECRETS = 50
PROJECT_SECRET_NAME_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,63}$")


def project_secret_prefix(project_key: str) -> str:
    return f"{project_security_policy_id(project_key)}:"


def validate_project_secret_name(name) -> str:
    if not isinstance(name, str):
        raise ValueError("El nombre del secreto debe ser texto")
    clean = name.strip()
    if not PROJECT_SECRET_NAME_PATTERN.match(clean):
        raise ValueError("El nombre del secreto debe empezar por letra y usar solo letras, cifras o _ (máximo 64)")
    return clean


def project_secret_key(project_key: str, name: str) -> str:
    return f"{project_secret_prefix(project_key)}{validate_project_secret_name(name)}"


def list_project_secret_names(project_key: str) -> list[str]:
    """Nombres de los secretos guardados del proyecto, sin leer ni devolver sus valores."""
    prefix = project_secret_prefix(project_key)
    return sorted(key[len(prefix):] for key in secret_names(prefix))


def save_project_secret(project_key: str, name: str, value: str) -> list[str]:
    clean_name = validate_project_secret_name(name)
    if not isinstance(value, str) or not value.strip():
        raise ValueError("El secreto no puede estar vacío")
    clean_val = value.strip()
    if len(clean_val) > MAX_SECRET_LENGTH:
        raise ValueError(f"El secreto no puede superar {MAX_SECRET_LENGTH} caracteres")
    prefix = project_secret_prefix(project_key)
    full_key = f"{prefix}{clean_name}"
    now = int(time.time() * 1000)
    with open_storage() as conn:
        with _immediate_transaction(conn):
            rows = conn.execute(
                "SELECT name FROM secrets WHERE substr(name, 1, ?) = ?;",
                (len(prefix), prefix),
            ).fetchall()
            existing = {row["name"] for row in rows}
            if full_key not in existing and len(existing) >= MAX_PROJECT_SECRETS:
                raise ValueError(f"Un proyecto no puede tener más de {MAX_PROJECT_SECRETS} secretos")
            _write_secret_on_conn(conn, full_key, clean_val, now)
            existing.add(full_key)
    return sorted(key[len(prefix):] for key in existing)


def delete_project_secret(project_key: str, name: str) -> list[str]:
    delete_secret(project_secret_key(project_key, name))
    return list_project_secret_names(project_key)


def get_project_secret(project_key: str, name: str) -> str | None:
    """Valor real del secreto del proyecto, solo para uso interno del backend."""
    return get_secret(project_secret_key(project_key, name))


def delete_project_storage(project_key: str) -> list[str]:
    """
    Elimina en una sola transacción las conversaciones del proyecto (con sus blobs huérfanos y sus filas de
    `runs`), su entorno guardado, sus políticas de seguridad y sus secretos. Las filas de `runs` no guardan
    el proyecto: se cruzan por `conversation_id` con el proyecto de la conversación. Si alguna de esas
    ejecuciones sigue en marcha, no borra nada.
    """
    clean_key = clean_project_key(project_key)
    prefix = project_secret_prefix(clean_key)
    project_where = "json_extract(extra_json, '$.project') = ?"
    with open_storage() as conn:
        with _immediate_transaction(conn):
            running = conn.execute(
                f"SELECT 1 FROM runs WHERE status = 'running' AND conversation_id IN (SELECT id FROM conversations WHERE {project_where}) LIMIT 1;",  # noqa: S608
                (clean_key,),
            ).fetchone()
            if running:
                raise ValueError("Detén los comandos y ejecuciones activas del proyecto antes de borrarlo.")
            conn.execute(
                f"DELETE FROM runs WHERE conversation_id IN (SELECT id FROM conversations WHERE {project_where});",  # noqa: S608
                (clean_key,),
            )
            deleted_ids = _delete_conversations_in_transaction(conn, project_where, (clean_key,))
            conn.execute("DELETE FROM project_environments WHERE project_key = ?;", (clean_key,))
            conn.execute("DELETE FROM security_policies WHERE id = ?;", (project_security_policy_id(clean_key),))
            conn.execute("DELETE FROM secrets WHERE substr(name, 1, ?) = ?;", (len(prefix), prefix))
    notify_live_change()
    return deleted_ids


def _has_project_storage_data(conn: sqlite3.Connection, project_key: str) -> bool:
    """True si `project_key` ya tiene entorno, políticas, secretos o conversaciones guardadas."""
    prefix = project_secret_prefix(project_key)
    checks = (
        ("SELECT 1 FROM project_environments WHERE project_key = ? LIMIT 1;", (project_key,)),
        ("SELECT 1 FROM security_policies WHERE id = ? LIMIT 1;", (project_security_policy_id(project_key),)),
        ("SELECT 1 FROM secrets WHERE substr(name, 1, ?) = ? LIMIT 1;", (len(prefix), prefix)),
        ("SELECT 1 FROM conversations WHERE json_extract(extra_json, '$.project') = ? LIMIT 1;", (project_key,)),
    )
    return any(conn.execute(sql, args).fetchone() is not None for sql, args in checks)


def _relocate_project_policy_in_transaction(
    conn: sqlite3.Connection, from_key: str, to_key: str, relativize_rule
) -> None:
    """Mueve la fila `security_policies` del proyecto y convierte sus reglas antiguas del proyecto a `./`."""
    from_id = project_security_policy_id(from_key)
    to_id = project_security_policy_id(to_key)
    row = conn.execute("SELECT data_json FROM security_policies WHERE id = ?;", (from_id,)).fetchone()
    if row is None:
        return
    data_json = row["data_json"]
    if relativize_rule is not None and data_json:
        data = json.loads(data_json)
        if isinstance(data, dict) and isinstance(data.get("directoryRules"), list):
            data["directoryRules"] = list(dict.fromkeys(relativize_rule(r, from_key) for r in data["directoryRules"]))
            data_json = json.dumps(data, ensure_ascii=False)
    conn.execute("UPDATE security_policies SET id = ?, data_json = ? WHERE id = ?;", (to_id, data_json, from_id))


def relocate_project_storage(from_key: str, to_key: str, *, relativize_rule=None) -> list[str]:
    """
    Reasigna en una sola transacción los datos de un proyecto (entorno, políticas, secretos y conversaciones,
    cuyos `runs` siguen enlazados por `conversation_id`) desde `from_key` hacia `to_key`.
    Falla si hay ejecuciones en marcha o si `to_key` ya tiene datos de proyecto en ZeroChat.
    """
    clean_from = clean_project_key(from_key)
    clean_to = clean_project_key(to_key)
    if clean_from == clean_to:
        raise ValueError("El directorio destino coincide con el proyecto actual.")
    from_prefix = project_secret_prefix(clean_from)
    to_prefix = project_secret_prefix(clean_to)
    project_where = "json_extract(extra_json, '$.project') = ?"
    now_ms = int(time.time() * 1000)
    with open_storage() as conn:
        with _immediate_transaction(conn):
            running = conn.execute(
                f"SELECT 1 FROM runs WHERE status = 'running' AND conversation_id IN (SELECT id FROM conversations WHERE {project_where}) LIMIT 1;",  # noqa: S608
                (clean_from,),
            ).fetchone()
            if running:
                raise ValueError("Detén los comandos y ejecuciones activas del proyecto antes de reasignarlo.")
            if _has_project_storage_data(conn, clean_to):
                raise ValueError("El directorio destino ya tiene datos de proyecto en ZeroChat. Bórralos antes si quieres reasignar aquí.")
            conn.execute("UPDATE project_environments SET project_key = ? WHERE project_key = ?;", (clean_to, clean_from))
            _relocate_project_policy_in_transaction(conn, clean_from, clean_to, relativize_rule)
            secret_rows = conn.execute(
                "SELECT name FROM secrets WHERE substr(name, 1, ?) = ?;",
                (len(from_prefix), from_prefix),
            ).fetchall()
            for row in secret_rows:
                old_name = row["name"]
                conn.execute("UPDATE secrets SET name = ? WHERE name = ?;", (f"{to_prefix}{old_name[len(from_prefix):]}", old_name))
            conv_rows = conn.execute(
                f"SELECT id, extra_json, updated_at FROM conversations WHERE {project_where};",  # noqa: S608
                (clean_from,),
            ).fetchall()
            relocated_ids = []
            for row in conv_rows:
                extra = json.loads(row["extra_json"]) if row["extra_json"] else {}
                extra["project"] = clean_to
                next_updated = max(int(row["updated_at"] or 0) + 1, now_ms)
                conn.execute(
                    "UPDATE conversations SET extra_json = ?, updated_at = ? WHERE id = ?;",
                    (json.dumps(extra, ensure_ascii=False), next_updated, row["id"]),
                )
                relocated_ids.append(row["id"])
    notify_live_change()
    return relocated_ids


def _has_prefix_match(conn: sqlite3.Connection, table: str, column: str, p1: str, p2: str) -> bool:
    """Si alguna fila de table tiene column empezando por p1 o por p2."""
    prefix = f"substr({column}, 1, ?)"
    if DETECTED_OS in ("windows", "macos"):
        # Sistemas de ficheros sin distinguir mayúsculas: C:/Proyecto/sub está dentro de c:/proyecto.
        match = f"lower({prefix}) = lower(?)"
    else:
        match = f"{prefix} = ?"
    query = f"SELECT 1 FROM {table} WHERE {match} OR {match} LIMIT 1;"  # noqa: S608
    return conn.execute(query, (len(p1), p1, len(p2), p2)).fetchone() is not None


def has_nested_project_data(project_key: str) -> bool:
    """True si existen entornos, políticas, secretos o conversaciones guardadas de subproyectos bajo `project_key`."""
    clean_key = str(project_key or "").strip().rstrip("/\\")
    if not clean_key:
        return False
    p_slash, p_back = f"{clean_key}/", f"{clean_key}\\"
    prefixed_slash, prefixed_back = f"{PROJECT_KEY_PREFIX}{p_slash}", f"{PROJECT_KEY_PREFIX}{p_back}"
    checks = (
        ("project_environments", "project_key", p_slash, p_back),
        ("security_policies", "id", prefixed_slash, prefixed_back),
        ("secrets", "name", prefixed_slash, prefixed_back),
        ("conversations", "json_extract(extra_json, '$.project')", p_slash, p_back),
    )
    with open_storage() as conn:
        return any(_has_prefix_match(conn, *check) for check in checks)
