"""Notificaciones salientes por ntfy: configuración ofuscada en SQLite, enlace a la conversación y envío HTTP."""

from __future__ import annotations

from email.header import Header
import urllib.error
import urllib.parse
import urllib.request

from core.version import DEFAULT_UI_URL
from storage.db import delete_secret, get_secret, get_setting, save_secret, set_setting

NTFY_URL_SECRET_KEY = "system:ntfy_url"  # noqa: S105 (clave en la tabla secrets de SQLite)
NTFY_TOKEN_SECRET_KEY = "system:ntfy_token"  # noqa: S105 (clave en la tabla secrets de SQLite)
NOTIFY_PUBLIC_URL_SETTING = "notify_public_url"

NOTIFY_MODES = ("never", "attention", "always")
NOTIFY_PRIORITIES = ("min", "low", "default", "high", "urgent")
SILENT_ANSWER_MARKER = "NO_REPLY"

NOTIFY_URL_MAX_LENGTH = 2048
NOTIFY_TITLE_MAX_CHARS = 120
NOTIFY_MESSAGE_MAX_CHARS = 1000
NOTIFY_TIMEOUT_SECONDS = 10


def validate_notify_mode(value: object) -> str:
    """Valida el modo de notificación de --run-file / launch_agent."""
    if not isinstance(value, str) or value not in NOTIFY_MODES:
        raise ValueError(f"notify debe ser uno de: {', '.join(NOTIFY_MODES)}")
    return value


def validate_notify_priority(value: object) -> str:
    """Valida la prioridad de un aviso ntfy."""
    if not isinstance(value, str) or value not in NOTIFY_PRIORITIES:
        raise ValueError(f"priority debe ser uno de: {', '.join(NOTIFY_PRIORITIES)}")
    return value


def _validate_http_url(raw: object, label: str, *, allow_empty: bool = False) -> str:
    """Valida una URL http(s) sin saltos de línea ni controles."""
    if raw is None:
        return "" if allow_empty else _raise_url_error(label)
    if not isinstance(raw, str):
        raise ValueError(f"{label} debe ser un texto")
    cleaned = raw.strip()
    if not cleaned:
        if allow_empty:
            return ""
        raise ValueError(f"{label} no puede estar vacía")
    if len(cleaned) > NOTIFY_URL_MAX_LENGTH:
        raise ValueError(f"{label} no puede superar {NOTIFY_URL_MAX_LENGTH} caracteres")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError(f"{label} contiene caracteres no válidos")
    parsed = urllib.parse.urlsplit(cleaned)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"{label} debe ser una URL http:// o https:// válida")
    return cleaned


def _raise_url_error(label: str) -> str:
    raise ValueError(f"{label} no puede estar vacía")


def get_notify_public_url() -> str:
    """URL pública configurada para enlaces ?project=&chat=, o vacío si usa DEFAULT_UI_URL."""
    stored = get_setting(NOTIFY_PUBLIC_URL_SETTING)
    return stored.strip() if isinstance(stored, str) else ""


def get_notify_settings() -> dict:
    """Estado público de las notificaciones: nunca devuelve la URL ni el token guardados."""
    return {
        "configured": bool(get_secret(NTFY_URL_SECRET_KEY)),
        "hasToken": bool(get_secret(NTFY_TOKEN_SECRET_KEY)),
        "publicUrl": get_notify_public_url(),
        "defaultPublicUrl": DEFAULT_UI_URL,
    }


def save_notify_settings(params: dict) -> dict:
    """Actualiza la configuración de ntfy: las claves ausentes se conservan, las vacías o null se borran."""
    if not isinstance(params, dict):
        raise ValueError("Parámetros no válidos")
    if "ntfyUrl" in params:
        url = _validate_http_url(params["ntfyUrl"], "La URL de ntfy", allow_empty=True)
        if url:
            save_secret(NTFY_URL_SECRET_KEY, url)
        else:
            delete_secret(NTFY_URL_SECRET_KEY)
    if "token" in params:
        raw_token = params["token"]
        if raw_token is None or (isinstance(raw_token, str) and not raw_token.strip()):
            delete_secret(NTFY_TOKEN_SECRET_KEY)
        elif not isinstance(raw_token, str):
            raise ValueError("El token de ntfy debe ser un texto")
        elif any(ord(ch) < 32 or ord(ch) == 127 for ch in raw_token.strip()):
            raise ValueError("El token de ntfy contiene caracteres no válidos")
        else:
            save_secret(NTFY_TOKEN_SECRET_KEY, raw_token.strip())
    if "publicUrl" in params:
        public_url = _validate_http_url(params["publicUrl"], "La URL pública", allow_empty=True)
        set_setting(NOTIFY_PUBLIC_URL_SETTING, public_url)
    return get_notify_settings()


def build_conversation_url(
    conversation_id: str | None,
    project: str | None = None,
    public_url: str | None = None,
) -> str | None:
    """Enlace directo a la conversación (?project=&chat=) sobre la URL pública configurada o DEFAULT_UI_URL."""
    conv = (conversation_id or "").strip()
    if not conv:
        return None
    base = (public_url or get_notify_public_url() or DEFAULT_UI_URL).strip()
    parts = urllib.parse.urlsplit(base)
    params = urllib.parse.parse_qsl(parts.query, keep_blank_values=False)
    params = [(k, v) for k, v in params if k not in ("project", "chat")]
    clean_project = (project or "").strip()
    if clean_project:
        params.append(("project", clean_project))
    params.append(("chat", conv))
    query = urllib.parse.urlencode(params)
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, query, ""))


def is_silent_answer(text: str | None) -> bool:
    """True si la respuesta final es únicamente el marcador silencioso (se guarda pero no se notifica)."""
    return isinstance(text, str) and text.strip() == SILENT_ANSWER_MARKER


def _truncate_notify(text: str, limit: int) -> str:
    clean = text.strip()
    if len(clean) <= limit:
        return clean
    return clean[: max(1, limit - 1)].rstrip() + "…"


def _encode_header(value: str) -> str:
    clean = " ".join(value.replace("\r", " ").replace("\n", " ").split())
    try:
        clean.encode("ascii")
        return clean
    except UnicodeEncodeError:
        return Header(clean, "utf-8").encode()


def send_ntfy(
    message: str,
    *,
    title: str | None = None,
    priority: str | None = None,
    click: str | None = None,
    timeout: int = NOTIFY_TIMEOUT_SECONDS,
) -> None:
    """Envía una notificación a la URL de ntfy guardada en SQLite."""
    if not isinstance(message, str) or not message.strip():
        raise ValueError("El mensaje de notificación no puede estar vacío")
    url = get_secret(NTFY_URL_SECRET_KEY)
    if not url:
        raise RuntimeError("No hay ninguna URL de ntfy configurada")
    url = _validate_http_url(url, "La URL de ntfy")
    headers: dict[str, str] = {"Content-Type": "text/plain; charset=utf-8"}
    if title:
        headers["Title"] = _encode_header(_truncate_notify(title, NOTIFY_TITLE_MAX_CHARS))
    if priority:
        headers["Priority"] = validate_notify_priority(priority)
    if click:
        headers["Click"] = _validate_http_url(click, "La URL de enlace")
    token = get_secret(NTFY_TOKEN_SECRET_KEY)
    if token:
        headers["Authorization"] = f"Bearer {token}"
    body = _truncate_notify(message, NOTIFY_MESSAGE_MAX_CHARS).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")  # noqa: S310 (URL validada como http/https)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 (URL validada como http/https)
            resp.read(1024)
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"ntfy respondió HTTP {exc.code}: {exc.reason}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"No se pudo conectar con ntfy: {exc.reason}") from exc


def format_run_notification(
    status: str,
    *,
    agent: str | None,
    project_name: str,
    text: str | None = None,
    error: str | None = None,
    limit_msg: str | None = None,
    needs_input: dict | None = None,
) -> tuple[str, str, str]:
    """Compone (title, message, priority) para el resultado de una ejecución desatendida."""
    who = f"[{project_name}] {agent}" if agent else f"[{project_name}]"
    if status == "completed":
        return f"{who}: completed", (text or "Completed.").strip() or "Completed.", "default"
    if status == "needs_input":
        pending = needs_input or {}
        if pending.get("kind") == "tool_approval":
            body = f"Tool approval needed: {pending.get('text') or ''}".strip()
        else:
            body = (pending.get("text") or text or "Waiting for user input.").strip()
        return f"{who}: needs_input", body, "high"
    if status == "limit":
        body = (limit_msg or "Run limit reached.").strip()
        return f"{who}: limit", body, "high"
    body = (error or "Run failed.").strip()
    return f"{who}: error", body, "high"
