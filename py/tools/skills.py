"""Descubrimiento y validación del catálogo global de skills (~/zerochat/skills/*/SKILL.md, formato agentskills.io)."""

from __future__ import annotations

import os
from pathlib import Path

from core.environment import get_skills_dir
from security.context import SecurityContext
from security.controller import ACCESS_CONTROLLER
from security.rules import POLICY_ALLOW

SKILL_FILE_NAME = "SKILL.md"
MAX_SKILLS = 50
MAX_SKILL_HEADER_BYTES = 8192
MAX_SKILL_NAME_CHARS = 64
MAX_SKILL_DESCRIPTION_CHARS = 500
_YAML_BLOCK_MARKERS = frozenset({">", ">-", ">+", "|", "|-", "|+"})


def _is_valid_skill_name(name: str) -> bool:
    """Identificador válido de skill: 1..64 caracteres [a-z0-9-] sin guiones iniciales, finales ni dobles."""
    if not name or len(name) > MAX_SKILL_NAME_CHARS:
        return False
    if name[0] == "-" or name[-1] == "-" or "--" in name:
        return False
    return all(("a" <= ch <= "z") or ("0" <= ch <= "9") or ch == "-" for ch in name)


def _unquote_yaml_scalar(value: str) -> str:
    """Retira comillas envolventes o comentarios en línea (` #`) de un escalar YAML sencillo."""
    if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
        inner = value[1:-1]
        return inner.replace('\\"', '"').replace("\\\\", "\\")
    if len(value) >= 2 and value[0] == "'" and value[-1] == "'":
        return value[1:-1].replace("''", "'")
    for idx, ch in enumerate(value):
        if ch == "#" and idx > 0 and value[idx - 1] in (" ", "\t"):
            return value[:idx].rstrip()
    return value


def _consume_yaml_block(lines: list[str], start: int) -> tuple[str, int]:
    """Lee un bloque YAML indentado a partir de `start` y devuelve (texto unido por espacios, índice siguiente)."""
    parts: list[str] = []
    idx = start
    while idx < len(lines):
        raw = lines[idx]
        if not raw.strip():
            idx += 1
            continue
        if raw[0] not in (" ", "\t"):
            break
        parts.append(raw.strip())
        idx += 1
    return " ".join(parts), idx


def _extract_frontmatter_lines(raw_text: str) -> list[str] | None:
    """Devuelve las líneas entre las dos primeras marcas `---`, o None si no hay frontmatter cerrado."""
    text = raw_text[1:] if raw_text.startswith("\ufeff") else raw_text
    lines = text.splitlines()
    if not lines or lines[0].rstrip() != "---":
        return None
    for idx in range(1, len(lines)):
        marker = lines[idx].rstrip()
        if marker in ("---", "..."):
            return lines[1:idx]
    return None


def parse_skill_frontmatter(raw_text: str) -> tuple[str, str] | None:
    """Extrae y valida `(name, description)` del frontmatter YAML de un SKILL.md, o None si no es válido."""
    header_lines = _extract_frontmatter_lines(raw_text)
    if header_lines is None:
        return None
    fields: dict[str, str] = {}
    idx = 0
    while idx < len(header_lines):
        line = header_lines[idx]
        idx += 1
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or line[0] in (" ", "\t"):
            continue
        key, sep, rest = line.partition(":")
        if not sep:
            continue
        key = key.strip()
        if key not in ("name", "description"):
            continue
        val = rest.strip()
        if not val or val in _YAML_BLOCK_MARKERS:
            val, idx = _consume_yaml_block(header_lines, idx)
        else:
            val = _unquote_yaml_scalar(val)
        fields[key] = val
    name = fields.get("name", "").strip()
    if not _is_valid_skill_name(name):
        return None
    description = " ".join(fields.get("description", "").split())
    if not description:
        return None
    if len(description) > MAX_SKILL_DESCRIPTION_CHARS:
        description = description[: MAX_SKILL_DESCRIPTION_CHARS - 1].rstrip() + "…"
    return name, description


def _read_skill_header(skill_file: Path) -> str | None:
    """Lee como máximo MAX_SKILL_HEADER_BYTES bytes de un SKILL.md para analizar solo su cabecera."""
    try:
        with open(skill_file, "rb") as handle:
            data = handle.read(MAX_SKILL_HEADER_BYTES)
    except OSError:
        return None
    return data.decode("utf-8", errors="replace")


def _can_read_skill(skill_file: Path, ctx: SecurityContext) -> bool:
    """Solo se anuncian skills cuya lectura con read_file permite el proyecto sin abrir retos."""
    return ACCESS_CONTROLLER.evaluate_authorization(
        "read_file", {"path": str(skill_file)}, context=ctx, server_name="mcp-proxy", server_id=""
    ).status == POLICY_ALLOW


def _format_skills_block(items: list[dict[str, str]], *, truncated: bool = False) -> str:
    """Bloque ligero del prompt de sistema con el catálogo de skills legibles (única fuente para JS, Node y CLI)."""
    if not items:
        return ""
    lines = "\n".join(f"- {item['name']} ({item['path']}): {item['description']}" for item in items)
    note = f"\n[Only the first {len(items)} skills are listed.]" if truncated else ""
    return (
        "*Available skills:* When a task matches one of these skills, read its SKILL.md with read_file before "
        f"proceeding:\n{lines}{note}"
    )


def discover_skills(ctx: SecurityContext) -> dict:
    """Lista ordenada de skills válidas y legibles en ~/zerochat/skills/, acotada a MAX_SKILLS, con su bloque listo."""
    root = get_skills_dir()
    if not root.is_dir():
        return {"skills": [], "truncated": False, "block": ""}
    try:
        with os.scandir(root) as it:
            folders = sorted(
                (entry for entry in it if not entry.name.startswith(".")),
                key=lambda entry: (entry.name.lower(), entry.name),
            )
    except OSError:
        return {"skills": [], "truncated": False, "block": ""}

    seen: set[str] = set()
    items: list[dict[str, str]] = []
    for entry in folders:
        try:
            if not entry.is_dir():
                continue
            skill_file = Path(entry.path) / SKILL_FILE_NAME
            if not skill_file.is_file():
                continue
        except OSError:
            continue
        if not _can_read_skill(skill_file, ctx):
            continue
        header = _read_skill_header(skill_file)
        if header is None:
            continue
        parsed = parse_skill_frontmatter(header)
        if parsed is None:
            continue
        name, description = parsed
        if name in seen:
            continue
        seen.add(name)
        items.append({"name": name, "description": description, "path": str(skill_file)})

    items.sort(key=lambda item: item["name"])
    truncated = len(items) > MAX_SKILLS
    visible = items[:MAX_SKILLS]
    return {"skills": visible, "truncated": truncated, "block": _format_skills_block(visible, truncated=truncated)}
