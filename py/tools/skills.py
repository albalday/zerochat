"""Descubrimiento y validación de catálogos y skills globales (~/zerochat/skills/, formato agentskills.io)."""

from __future__ import annotations

import json
import os
from pathlib import Path

from core.environment import get_skills_dir
from security.context import SecurityContext
from security.controller import ACCESS_CONTROLLER
from security.rules import POLICY_ALLOW

SKILL_FILE_NAME = "SKILL.md"
CATALOG_META_FILE_NAME = "catalog.json"
GENERAL_CATALOG_ID = "general"
MAX_SKILLS = 50
MAX_SKILL_CATALOGS = 50
MAX_SKILLS_PER_CATALOG = 200
MAX_SKILL_HEADER_BYTES = 8192
MAX_SKILL_NAME_CHARS = 64
MAX_SKILL_DESCRIPTION_CHARS = 500
MAX_CATALOG_META_BYTES = 8192
MAX_CATALOG_NAME_CHARS = 64
MAX_CATALOG_DESCRIPTION_CHARS = 200
MAX_CATALOG_SOURCE_FIELD_CHARS = 500
CATALOG_ORIENTATIONS = frozenset({"general", "software", "agent"})
_CATALOG_SOURCE_FIELDS = ("type", "url", "path", "ref", "subpath", "importedAt")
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


def _truncate_text(text: str, limit: int) -> str:
    """Normaliza espacios en una sola línea y recorta a `limit` caracteres con `…` si excede."""
    normalized = " ".join(text.split())
    if len(normalized) > limit:
        return normalized[: limit - 1].rstrip() + "…"
    return normalized


def _read_catalog_json(catalog_dir: Path) -> dict | None:
    """Lee y decodifica `catalog.json` si no supera MAX_CATALOG_META_BYTES y es un objeto JSON válido."""
    meta_file = catalog_dir / CATALOG_META_FILE_NAME
    try:
        if not meta_file.is_file():
            return None
        with open(meta_file, "rb") as handle:
            raw = handle.read(MAX_CATALOG_META_BYTES + 1)
    except OSError:
        return None
    if len(raw) > MAX_CATALOG_META_BYTES:
        return None
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _parse_catalog_source(source: object) -> dict[str, str] | None:
    """Valida y acota los campos permitidos de `source` en `catalog.json`."""
    if not isinstance(source, dict):
        return None
    cleaned: dict[str, str] = {}
    for key in _CATALOG_SOURCE_FIELDS:
        val = source.get(key)
        if isinstance(val, str):
            trimmed = val.strip()
            if trimmed:
                cleaned[key] = trimmed[:MAX_CATALOG_SOURCE_FIELD_CHARS]
    return cleaned if cleaned.get("type") else None


def _read_catalog_metadata(catalog_dir: Path, catalog_id: str) -> dict:
    """Lee y valida la metadata opcional de `catalog.json`, devolviendo valores por defecto si falta o excede el tope."""
    default_name = "General" if catalog_id == GENERAL_CATALOG_ID else catalog_id
    defaults = {
        "id": catalog_id,
        "displayName": default_name,
        "description": "",
        "orientation": None,
        "source": None,
    }
    parsed = _read_catalog_json(catalog_dir)
    if parsed is None:
        return defaults

    display_name = parsed.get("displayName")
    if isinstance(display_name, str):
        cleaned_name = _truncate_text(display_name, MAX_CATALOG_NAME_CHARS)
        if cleaned_name:
            defaults["displayName"] = cleaned_name

    description = parsed.get("description")
    if isinstance(description, str):
        defaults["description"] = _truncate_text(description, MAX_CATALOG_DESCRIPTION_CHARS)

    orientation = parsed.get("orientation")
    if isinstance(orientation, str):
        norm_orientation = orientation.strip().lower()
        if norm_orientation in CATALOG_ORIENTATIONS:
            defaults["orientation"] = norm_orientation

    defaults["source"] = _parse_catalog_source(parsed.get("source"))
    return defaults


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


def _read_skill_entry(skill_dir: Path, catalog_id: str, ctx: SecurityContext) -> dict[str, str] | None:
    """Valida, comprueba permiso de lectura y extrae la entrada de una skill en `skill_dir`."""
    skill_file = skill_dir / SKILL_FILE_NAME
    try:
        if not skill_file.is_file():
            return None
    except OSError:
        return None
    if not _can_read_skill(skill_file, ctx):
        return None
    header = _read_skill_header(skill_file)
    if header is None:
        return None
    parsed = parse_skill_frontmatter(header)
    if parsed is None:
        return None
    name, description = parsed
    return {"name": name, "description": description, "path": str(skill_file), "catalog": catalog_id}


def _list_subdirs(directory: Path) -> list[os.DirEntry[str]]:
    """Lista subdirectorios visibles de primer nivel ordenados alfabéticamente."""
    try:
        with os.scandir(directory) as it:
            entries = [
                entry for entry in it
                if not entry.name.startswith(".") and entry.is_dir()
            ]
    except OSError:
        return []
    entries.sort(key=lambda entry: (entry.name.lower(), entry.name))
    return entries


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


def _has_skill_file(directory: Path) -> bool:
    """True si `directory` contiene directamente un SKILL.md legible como fichero."""
    try:
        return (directory / SKILL_FILE_NAME).is_file()
    except OSError:
        return False


def _scan_catalog_dirs(top_entries: list[os.DirEntry[str]]) -> tuple[list[tuple[str, Path, Path]], bool]:
    """Clasifica entradas de primer nivel en pares `(catalog_id, catalog_dir, skill_dir)` hasta MAX_SKILL_CATALOGS."""
    candidates: list[tuple[str, Path, Path]] = []
    scanned_catalogs = 0
    catalogs_truncated = False
    root = get_skills_dir()
    for entry in top_entries:
        entry_dir = Path(entry.path)
        if _has_skill_file(entry_dir):
            candidates.append((GENERAL_CATALOG_ID, root / GENERAL_CATALOG_ID, entry_dir))
            continue
        if scanned_catalogs >= MAX_SKILL_CATALOGS:
            catalogs_truncated = True
            continue
        scanned_catalogs += 1
        for sub in _list_subdirs(entry_dir):
            candidates.append((entry.name, entry_dir, Path(sub.path)))
    return candidates, catalogs_truncated


def discover_skills(ctx: SecurityContext) -> dict:
    """Descubre catálogos (<catalog>/<skill>/SKILL.md) y skills sueltas (catálogo general) en ~/zerochat/skills/."""
    empty = {"skills": [], "catalogs": [], "truncated": False, "catalogsTruncated": False, "block": ""}
    root = get_skills_dir()
    if not root.is_dir():
        return empty
    top_entries = _list_subdirs(root)
    if not top_entries:
        return empty

    candidates, catalogs_truncated = _scan_catalog_dirs(top_entries)
    seen: set[str] = set()
    items: list[dict[str, str]] = []
    catalogs_meta: dict[str, dict] = {}
    catalog_counts: dict[str, int] = {}
    catalog_truncated: dict[str, bool] = {}

    for cid, catalog_dir, skill_dir in candidates:
        if catalog_truncated.get(cid):
            continue
        if cid not in catalogs_meta:
            catalogs_meta[cid] = _read_catalog_metadata(catalog_dir, cid)
        skill = _read_skill_entry(skill_dir, cid, ctx)
        if skill is None or skill["name"] in seen:
            continue
        count = catalog_counts.get(cid, 0)
        if count >= MAX_SKILLS_PER_CATALOG:
            catalog_truncated[cid] = True
            continue
        seen.add(skill["name"])
        items.append(skill)
        catalog_counts[cid] = count + 1

    items.sort(key=lambda item: item["name"])
    catalogs = [
        {
            **catalogs_meta[cid],
            "skillCount": catalog_counts[cid],
            "truncated": catalog_truncated.get(cid, False),
        }
        for cid in sorted(
            catalog_counts,
            key=lambda cid: (0 if cid == GENERAL_CATALOG_ID else 1, cid.lower(), cid),
        )
    ]
    truncated = len(items) > MAX_SKILLS
    visible = items[:MAX_SKILLS]
    return {
        "skills": visible,
        "catalogs": catalogs,
        "truncated": truncated,
        "catalogsTruncated": catalogs_truncated,
        "block": _format_skills_block(visible, truncated=truncated),
    }
