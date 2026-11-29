"""Registro en consola con la hora local; la consola interactiva, si existe, recibe las líneas.

Las entradas de nivel ``warning`` y ``error`` se guardan además en un buffer circular acotado
para que la interfaz web las reciba a través del latido (``zerochat/heartbeat``).
"""

from __future__ import annotations

from collections import deque
import sys
import threading
import time

from core.live_events import notify_live_change

CONSOLE_CONTROL = None
# Una línea del registro se escribe entera o no se escribe: al salir, mute_console espera a la que esté en curso.
_WRITE_LOCK = threading.Lock()
_MUTED = False

MAX_SERVER_LOG_ENTRIES = 100
MAX_SERVER_LOG_CHARS = 300
SERVER_LOG_LEVELS = ("warning", "error")
_SERVER_LOG_LOCK = threading.Lock()
_SERVER_LOGS: deque[dict] = deque(maxlen=MAX_SERVER_LOG_ENTRIES)
_SERVER_LOG_SEQ = 0


def set_console_control(control):
    """Fija la consola interactiva que recibe las líneas del registro (None para escribir directamente)."""
    global CONSOLE_CONTROL
    CONSOLE_CONTROL = control


def current_console_control():
    """Consola interactiva que recibe el registro, o None."""
    return CONSOLE_CONTROL


def console_log(message: str, *, flush: bool = True):
    with _WRITE_LOCK:
        if _MUTED:
            return
        if CONSOLE_CONTROL:
            CONSOLE_CONTROL.log(message, flush=flush)
        else:
            print(message, flush=flush)


def console_error(message: str):
    """Una línea en stderr aunque el registro esté desactivado, con el mismo cierre que console_log."""
    with _WRITE_LOCK:
        if not _MUTED:
            print(message, file=sys.stderr, flush=True)


def mute_console():
    """
    Al salir, el registro calla: los hilos en segundo plano que sigan vivos (peticiones del runner, servicios MCP)
    no escriben mientras se cierra el intérprete, que abortaría si uno tuviera tomada la salida al vaciarla.
    """
    global _MUTED
    with _WRITE_LOCK:
        _MUTED = True
        sys.stdout.flush()
        sys.stderr.flush()


def timestamp_message(message: str) -> str:
    """Antepone la hora local con el formato común de la consola."""
    return f"[{time.strftime('%H:%M:%S')}] {message}"


def format_log_error(msg: str, max_len: int = 160) -> str:
    """
    Limpia y trunca un texto para el registro en una sola línea legible. Los caracteres no imprimibles (escapes
    de terminal, controles bidireccionales) pasan a `?`: cabeceras y nombres los elige quien hace la petición.
    """
    if not msg:
        return ""
    cleaned = " ".join(str(msg).split())
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len - 3] + "..."
    return "".join(ch if ch.isprintable() else "?" for ch in cleaned)


def log_event(message: str, *, level: str = "info"):
    """Registra en consola un evento con la hora local; los avisos y errores entran al buffer para la UI."""
    global _SERVER_LOG_SEQ
    console_log(timestamp_message(message))
    if level in SERVER_LOG_LEVELS:
        text = format_log_error(message, max_len=MAX_SERVER_LOG_CHARS)
        with _SERVER_LOG_LOCK:
            _SERVER_LOG_SEQ += 1
            _SERVER_LOGS.append({
                "seq": _SERVER_LOG_SEQ,
                "time": time.strftime("%H:%M:%S"),
                "level": level,
                "text": text,
            })
        if level == "error":
            notify_live_change()


def latest_server_log_seq() -> int:
    """Última secuencia de aviso/error del servidor registrada en el buffer circular."""
    with _SERVER_LOG_LOCK:
        return _SERVER_LOG_SEQ


def get_server_logs(since_seq: int = 0) -> tuple[list[dict], int]:
    """Devuelve las entradas del buffer con ``seq > since_seq`` y la secuencia más reciente."""
    with _SERVER_LOG_LOCK:
        entries = [dict(entry) for entry in _SERVER_LOGS if entry["seq"] > since_seq]
        return entries, _SERVER_LOG_SEQ
