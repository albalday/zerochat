"""Ficheros privados de instrucciones globales y su instantánea efectiva."""

from __future__ import annotations

import hashlib
import threading
from pathlib import Path

from core.environment import _write_private_text, get_instructions_dir
from core.logging import log_event
from tools.common import FileConflictError

DEFAULT_FORMAT_PROMPT = (
    "Format responses in standard Markdown (headings, lists, tables with headers, and ![caption](url) for images). "
    "Do not use raw HTML for formatting. Use plain Unicode symbols (→, ≤, ≥, ≈, ≠, ×, ÷, ±, ²) for math "
    "instead of LaTeX ($ or \\commands)."
)
MAX_FORMAT_INSTRUCTIONS_CHARS = 8192
MAX_GLOBAL_INSTRUCTIONS_CHARS = 16384
MAX_LEARNED_INSTRUCTIONS_CHARS = 4096
LEARNED_INSTRUCTIONS_HEADER = "*Learned user context:*"
_INSTRUCTION_FILES = {
    "format": ("format.md", MAX_FORMAT_INSTRUCTIONS_CHARS, DEFAULT_FORMAT_PROMPT),
    "global": ("global-instructions.md", MAX_GLOBAL_INSTRUCTIONS_CHARS, ""),
    "learned": ("learned-instructions.md", MAX_LEARNED_INSTRUCTIONS_CHARS, ""),
}
INSTRUCTION_FILE_IDS = tuple(_INSTRUCTION_FILES)
_INSTRUCTIONS_LOCK = threading.RLock()


def _instruction_path(instruction_id: str) -> Path:
    directory = get_instructions_dir()
    path = directory / _INSTRUCTION_FILES[instruction_id][0]
    if directory.is_symlink() or path.is_symlink():
        raise ValueError("No se admiten enlaces simbólicos en las instrucciones.")
    if path.exists() and not path.is_file():
        raise ValueError("La ruta de instrucciones debe ser un fichero.")
    return path


def _instruction_id(params: dict) -> str:
    instruction_id = params.get("id")
    if not isinstance(instruction_id, str) or instruction_id not in INSTRUCTION_FILE_IDS:
        raise ValueError("Identificador de instrucciones no válido.")
    return instruction_id


def _normalize_instruction_text(text: str, limit: int) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if len(text) > limit:
        raise ValueError(f"Las instrucciones admiten hasta {limit} caracteres.")
    return text


def _instruction_entry(instruction_id: str, raw: bytes, exists: bool) -> dict:
    name, limit, _ = _INSTRUCTION_FILES[instruction_id]
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("El fichero de instrucciones debe estar codificado en UTF-8.") from exc
    _normalize_instruction_text(text, limit)
    return {"id": instruction_id, "name": name, "text": text, "size": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(), "customized": exists and bool(text.strip())}


def read_instruction_file(params: dict) -> dict:
    instruction_id = _instruction_id(params)
    path = _instruction_path(instruction_id)
    _, limit, default = _INSTRUCTION_FILES[instruction_id]
    # Hasta cuatro bytes por carácter UTF-8. Un CRLF ocupa dos bytes por salto normalizado.
    max_bytes = 4 * limit
    try:
        with path.open("rb") as stream:
            raw = stream.read(max_bytes + 1)
    except FileNotFoundError:
        return _instruction_entry(instruction_id, default.encode("utf-8"), False)
    if len(raw) > max_bytes:
        raise ValueError(f"Las instrucciones admiten hasta {limit} caracteres.")
    return _instruction_entry(instruction_id, raw, True)


def get_effective_instructions(*, is_agent_run: bool = False, saved: dict | None = None) -> dict:
    result: dict = {"format": DEFAULT_FORMAT_PROMPT, "formatCustomized": False, "formatSha256": None,
              "global": "", "learned": "", "unavailable": []}
    with _INSTRUCTIONS_LOCK:
        for instruction_id in ("format",) if is_agent_run else INSTRUCTION_FILE_IDS:
            try:
                entry = saved if saved and saved["id"] == instruction_id else read_instruction_file({"id": instruction_id})
            except (OSError, ValueError):
                result["unavailable"].append(instruction_id)
                log_event(f"[instructions] No se pudo cargar {_INSTRUCTION_FILES[instruction_id][0]}", level="warning")
                continue
            text = entry["text"].strip()
            if instruction_id == "format":
                result["formatCustomized"] = entry["customized"]
                result["formatSha256"] = entry["sha256"]
                text = text or DEFAULT_FORMAT_PROMPT
            result[instruction_id] = text
    return result


def write_instruction_file(params: dict) -> dict:
    instruction_id = _instruction_id(params)
    reset = params.get("reset") is True
    if reset and instruction_id != "format":
        raise ValueError("Solo se pueden restablecer las instrucciones de formato.")
    expected = params.get("expected")
    if not isinstance(expected, str):
        raise ValueError("El hash esperado debe ser texto.")
    _, limit, default = _INSTRUCTION_FILES[instruction_id]
    text = "" if reset else params.get("text")
    if not isinstance(text, str):
        raise ValueError("Las instrucciones deben ser texto.")
    text = _normalize_instruction_text(text, limit)
    customized = bool(text.strip()) and text.strip() != default
    entry = _instruction_entry(instruction_id, (text if customized else default).encode("utf-8"), customized)

    with _INSTRUCTIONS_LOCK:
        path = _instruction_path(instruction_id)
        if expected != read_instruction_file(params)["sha256"]:
            raise FileConflictError("El fichero ha cambiado en disco desde que se abrió.")
        if customized:
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            _write_private_text(path, text)
        else:
            path.unlink(missing_ok=True)
        return {**entry, "instructions": get_effective_instructions(saved=entry)}


def write_learned_instructions(text: str) -> dict:
    with _INSTRUCTIONS_LOCK:
        expected = read_instruction_file({"id": "learned"})["sha256"]
        return write_instruction_file({"id": "learned", "text": text, "expected": expected})
