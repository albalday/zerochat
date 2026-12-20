"""Ficheros privados de instrucciones globales y su instantánea efectiva."""

from __future__ import annotations

import hashlib
import threading
from pathlib import Path

from core.environment import _write_private_text, get_instructions_dir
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


def _instruction_text(path: Path, instruction_id: str) -> tuple[str, bool]:
    try:
        return path.read_bytes().decode("utf-8"), True
    except FileNotFoundError:
        return _INSTRUCTION_FILES[instruction_id][2], False


def get_effective_instructions(*, is_agent_run: bool = False) -> dict:
    with _INSTRUCTIONS_LOCK:
        fmt, exists = _instruction_text(_instruction_path("format"), "format")
        fmt = fmt.strip()[:MAX_FORMAT_INSTRUCTIONS_CHARS]
        result = {"format": fmt or DEFAULT_FORMAT_PROMPT, "formatCustomized": exists and bool(fmt),
                  "global": "", "learned": ""}
        if not is_agent_run:
            for instruction_id in ("global", "learned"):
                value, _ = _instruction_text(_instruction_path(instruction_id), instruction_id)
                result[instruction_id] = value.strip()[:_INSTRUCTION_FILES[instruction_id][1]]
        return result


def read_instruction_file(params: dict) -> dict:
    instruction_id = _instruction_id(params)
    path = _instruction_path(instruction_id)
    value, exists = _instruction_text(path, instruction_id)
    raw = value.encode("utf-8")
    return {"id": instruction_id, "name": path.name, "text": value, "size": len(raw),
            "sha256": hashlib.sha256(raw).hexdigest(), "customized": exists and bool(value.strip())}


def write_instruction_file(params: dict) -> dict:
    instruction_id = _instruction_id(params)
    with _INSTRUCTIONS_LOCK:
        path = _instruction_path(instruction_id)
        if params.get("reset") is True:
            if instruction_id != "format":
                raise ValueError("Solo se pueden restablecer las instrucciones de formato.")
            path.unlink(missing_ok=True)
        else:
            text = params.get("text")
            expected = params.get("expected")
            if not isinstance(text, str) or not isinstance(expected, str):
                raise ValueError("Las instrucciones y su hash esperado deben ser texto.")
            if expected != read_instruction_file(params)["sha256"]:
                raise FileConflictError("El fichero ha cambiado en disco desde que se abrió.")
            text = text.replace("\r\n", "\n").replace("\r", "\n")
            _, limit, default = _INSTRUCTION_FILES[instruction_id]
            if len(text) > limit:
                raise ValueError(f"Las instrucciones admiten hasta {limit} caracteres.")
            if not text.strip() or text.strip() == default:
                path.unlink(missing_ok=True)
            else:
                path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                _write_private_text(path, text)
        return {**read_instruction_file(params), "instructions": get_effective_instructions()}
