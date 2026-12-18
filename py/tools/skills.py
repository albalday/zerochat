"""Descubrimiento y validación de catálogos y skills globales (~/zerochat/skills/, formato agentskills.io)."""

from __future__ import annotations

import json
import os
from collections.abc import Callable, Iterator
from pathlib import Path

from core.environment import get_skills_dir
from core.limits import MAX_SKILL_CATALOGS, SKILL_CATALOG_LEVELS
from security.context import SecurityContext, conversation_project
from security.controller import ACCESS_CONTROLLER
from storage.db import get_project_environment, valid_skill_catalog_id

SKILL_FILE_NAME = "SKILL.md"
CATALOG_META_FILE_NAME = "catalog.json"
GENERAL_CATALOG_ID = "general"
MAX_SKILLS_PER_CATALOG = 200
# Margen para carpetas no válidas, duplicados y archivos auxiliares en cada directorio.
MAX_SKILL_SCAN_ENTRIES = 2 * (MAX_SKILL_CATALOGS + MAX_SKILLS_PER_CATALOG)
MAX_SKILL_HEADER_BYTES = 8192
MAX_SKILL_NAME_CHARS = 64
MAX_SKILL_DESCRIPTION_CHARS = 500
MAX_SKILL_BLOCK_DESCRIPTION_CHARS = 160
MAX_SKILLS_BLOCK_CHARS = 8000
MAX_CATALOG_META_BYTES = 8192
MAX_CATALOG_NAME_CHARS = 64
MAX_CATALOG_DESCRIPTION_CHARS = 200
MAX_CATALOG_SOURCE_FIELD_CHARS = 500
CATALOG_ORIENTATIONS = frozenset({"general", "software", "agent"})
_DEFAULT_LEVEL_BY_PROJECT_AND_ORIENTATION = {
    "general": {"general": "active", "software": "names", "agent": "names"},
    "software": {"general": "names", "software": "active", "agent": "hidden"},
    "agent": {"general": "names", "software": "names", "agent": "active"},
}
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


def _read_catalog_json(catalog_dir: Path, can_read: Callable[[Path | str], bool]) -> dict | None:
    """Lee y decodifica `catalog.json` si las reglas de directorio conceden R sobre su ruta real y no supera el tope."""
    meta_file = catalog_dir / CATALOG_META_FILE_NAME
    try:
        if not meta_file.is_file():
            return None
    except OSError:
        return None
    if not can_read(meta_file):
        return None
    try:
        with open(meta_file, "rb") as handle:
            raw = handle.read(MAX_CATALOG_META_BYTES + 1)
    except OSError:
        return None
    if len(raw) > MAX_CATALOG_META_BYTES:
        return None
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):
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


def _read_catalog_metadata(catalog_dir: Path, catalog_id: str, can_read: Callable[[Path | str], bool]) -> dict:
    """Lee y valida la metadata opcional de `catalog.json`, devolviendo valores por defecto si falta o excede el tope."""
    default_name = "General" if catalog_id == GENERAL_CATALOG_ID else catalog_id
    defaults = {
        "id": catalog_id,
        "displayName": default_name,
        "description": "",
        "orientation": None,
        "source": None,
    }
    parsed = _read_catalog_json(catalog_dir, can_read)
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


def _read_skill_entry(
    skill_dir: Path, catalog_id: str, root: Path, can_read: Callable[[Path | str], bool]
) -> dict[str, str] | None:
    """Valida, comprueba permiso de lectura y extrae la entrada de una skill en `skill_dir`."""
    skill_file = skill_dir / SKILL_FILE_NAME
    try:
        if not skill_file.is_file():
            return None
    except OSError:
        return None
    if not can_read(skill_file):
        return None
    header = _read_skill_header(skill_file)
    if header is None:
        return None
    parsed = parse_skill_frontmatter(header)
    if parsed is None:
        return None
    name, description = parsed
    rel_dir = skill_dir.relative_to(root).as_posix()
    return {"name": name, "description": description, "path": str(skill_file), "catalog": catalog_id, "relDir": rel_dir}


def _skill_subdirs(directory: Path) -> tuple[list[Path], bool]:
    """Acota las entradas examinadas antes de consultar el tipo o de ordenar las carpetas."""
    dirs: list[Path] = []
    truncated = False
    try:
        with os.scandir(directory) as entries:
            for index, entry in enumerate(entries):
                if index == MAX_SKILL_SCAN_ENTRIES:
                    truncated = True
                    break
                if not entry.name.startswith(".") and entry.is_dir():
                    dirs.append(Path(entry.path))
    except OSError:
        return [], False
    dirs.sort(key=lambda path: (path.name.lower(), path.name))
    return dirs, truncated


def detect_project_type(ctx: SecurityContext) -> str:
    """Tipo de proyecto para defaults de catálogos: general (sin proyecto), agent (con agents/) o software."""
    if conversation_project(ctx) == "":
        return "general"
    try:
        if (ctx.workspace_dir / "agents").is_dir():
            return "agent"
    except OSError:
        return "software"
    return "software"


def default_catalog_level(orientation: str | None, project_type: str) -> str:
    """Nivel inicial de un catálogo según su orientación declarada y el tipo de proyecto."""
    if orientation is None:
        return "active"
    return _DEFAULT_LEVEL_BY_PROJECT_AND_ORIENTATION.get(project_type, {}).get(orientation, "active")


def _resolve_catalog_level(catalog_meta: dict, project_type: str, configured_levels: dict) -> tuple[str, str]:
    """Devuelve `(level, defaultLevel)` aplicando el nivel guardado en `project_environments` si existe."""
    default_level = default_catalog_level(catalog_meta.get("orientation"), project_type)
    override = configured_levels.get(catalog_meta["id"])
    level = override if isinstance(override, str) and override in SKILL_CATALOG_LEVELS else default_level
    return level, default_level


def _skill_label(item: dict[str, str]) -> str:
    """Nombre de la skill con ruta relativa entre corchetes solo si difiere de la convención `<catalog>/<name>`."""
    expected = item["name"] if item["catalog"] == GENERAL_CATALOG_ID else f"{item['catalog']}/{item['name']}"
    return item["name"] if item["relDir"] == expected else f"{item['name']} [{item['relDir']}]"


def _render_catalog_section(cid: str, items: list[dict[str, str]], mode: str) -> str:
    """Formatea un catálogo como lista con descripciones acotadas (`active`) o nombres en una línea (`names`)."""
    heading = "General" if cid == GENERAL_CATALOG_ID else cid
    if mode == "names":
        body = ", ".join(f"`{_skill_label(item)}`" for item in items)
    else:
        body = "\n".join(
            f"- {_skill_label(item)}: {_truncate_text(item['description'], MAX_SKILL_BLOCK_DESCRIPTION_CHARS)}"
            for item in items
        )
    return f"**{heading}**\n{body}"


def _assemble_block(header: str, sections: list[str], notice: str = "") -> str:
    body = "\n\n".join(sections)
    return f"{header}\n\n{body}{notice}" if body else f"{header}{notice}"


def _assemble_cut_block(
    header: str,
    catalogs_order: list[str],
    items_by_catalog: dict[str, list[dict[str, str]]],
    modes: dict[str, str],
    limit: int,
    total_skills: int,
) -> tuple[str, list[dict[str, str]]]:
    """Construye el bloque conservando hasta `limit` skills en orden y añade el aviso de truncado."""
    remaining = limit
    sections: list[str] = []
    kept: list[dict[str, str]] = []
    for cid in catalogs_order:
        if remaining <= 0:
            break
        cat_items = items_by_catalog[cid]
        take = min(remaining, len(cat_items))
        if take > 0:
            slice_items = cat_items[:take]
            sections.append(_render_catalog_section(cid, slice_items, modes[cid]))
            kept.extend(slice_items)
            remaining -= take
    notice = f"\n[Truncated at {MAX_SKILLS_BLOCK_CHARS} chars: showing {len(kept)} of {total_skills} skills.]"
    return _assemble_block(header, sections, notice), kept


def _format_skills_block(
    root: Path,
    catalogs_order: list[str],
    items_by_catalog: dict[str, list[dict[str, str]]],
    levels_by_catalog: dict[str, str],
) -> tuple[str, bool, dict[str, str], list[dict[str, str]]]:
    """Bloque compacto del prompt de sistema agrupado por catálogo, con degradación a solo nombres y corte por presupuesto."""
    if not catalogs_order:
        return "", False, {}, []

    header = (
        "**Available skills**\n\n"
        f"When a skill is relevant to the task, use `read_file` to read its `{SKILL_FILE_NAME}` before using it. "
        f"All paths are relative to `{root}`:\n\n"
        f"- For skills listed under **General**, use `<name>/{SKILL_FILE_NAME}`.\n"
        f"- For skills in any other catalog, use `<catalog>/<name>/{SKILL_FILE_NAME}`.\n"
        f"- If a skill entry shows a path in brackets, use `<path>/{SKILL_FILE_NAME}`."
    )
    modes = {cid: levels_by_catalog[cid] for cid in catalogs_order}
    sections = {cid: _render_catalog_section(cid, items_by_catalog[cid], modes[cid]) for cid in catalogs_order}
    block = _assemble_block(header, [sections[cid] for cid in catalogs_order])

    # Si excede el presupuesto, degrada catálogos completos a solo nombres antes de cortar (general al final).
    while len(block) > MAX_SKILLS_BLOCK_CHARS:
        candidates = []
        for idx, cid in enumerate(catalogs_order):
            if modes[cid] != "active":
                continue
            names_sec = _render_catalog_section(cid, items_by_catalog[cid], "names")
            savings = len(sections[cid]) - len(names_sec)
            if savings > 0:
                candidates.append(((0 if cid == GENERAL_CATALOG_ID else 1, savings, idx), cid, names_sec))
        if not candidates:
            break
        _, demoted_cid, names_sec = max(candidates, key=lambda entry: entry[0])
        modes[demoted_cid] = "names"
        sections[demoted_cid] = names_sec
        block = _assemble_block(header, [sections[cid] for cid in catalogs_order])

    if len(block) <= MAX_SKILLS_BLOCK_CHARS:
        all_items = [item for cid in catalogs_order for item in items_by_catalog[cid]]
        return block, False, modes, all_items

    total_skills = sum(len(items_by_catalog[cid]) for cid in catalogs_order)
    lo, hi = 0, total_skills
    best_block = ""
    best_kept: list[dict[str, str]] = []
    while lo <= hi:
        mid = (lo + hi) // 2
        candidate, kept = _assemble_cut_block(header, catalogs_order, items_by_catalog, modes, mid, total_skills)
        if len(candidate) <= MAX_SKILLS_BLOCK_CHARS:
            best_block = candidate
            best_kept = kept
            lo = mid + 1
        else:
            hi = mid - 1
    if not best_block:
        best_block, best_kept = _assemble_cut_block(header, catalogs_order, items_by_catalog, modes, 0, total_skills)
    return best_block, True, modes, best_kept


def _has_skill_file(directory: Path) -> bool:
    """True si `directory` contiene directamente un SKILL.md legible como fichero."""
    try:
        return (directory / SKILL_FILE_NAME).is_file()
    except OSError:
        return False


def _catalog_dirs(top: list[Path], requested: str | None = None) -> Iterator[tuple[str, list[Path], bool]]:
    """Agrupa las sueltas con general y abre los demás catálogos de uno en uno."""
    loose: list[Path] = []
    catalogs: list[Path] = []
    general = None
    for path in top:
        if requested not in (None, GENERAL_CATALOG_ID, path.name):
            continue
        if _has_skill_file(path):
            loose.append(path)
        elif path.name == GENERAL_CATALOG_ID:
            general = path
        elif requested != GENERAL_CATALOG_ID and valid_skill_catalog_id(path.name):
            catalogs.append(path)

    if requested is None or requested == GENERAL_CATALOG_ID:
        truncated = False
        if general is not None:
            nested, truncated = _skill_subdirs(general)
            loose.extend(nested)
            loose.sort(key=lambda path: (path.name.lower(), path.name, path.as_posix()))
        yield GENERAL_CATALOG_ID, loose, truncated
    for path in catalogs:
        dirs, truncated = _skill_subdirs(path)
        yield path.name, dirs, truncated


def _collect_catalog_skills(
    cid: str, skill_dirs: list[Path], root: Path, can_read: Callable[[Path | str], bool], *, limit: int
) -> tuple[list[dict[str, str]], bool]:
    """Lee hasta `limit` skills válidas y legibles de un catálogo, deduplicando por nombre dentro del catálogo."""
    found: list[dict[str, str]] = []
    seen_names: set[str] = set()
    for skill_dir in skill_dirs:
        skill = _read_skill_entry(skill_dir, cid, root, can_read)
        if skill is None or skill["name"] in seen_names:
            continue
        if len(found) >= limit:
            return found, True
        seen_names.add(skill["name"])
        found.append(skill)
    return found, False


def discover_skills(ctx: SecurityContext) -> dict:
    """Descubre catálogos (<catalog>/<skill>/SKILL.md) y skills sueltas (catálogo general) en ~/zerochat/skills/."""
    project_type = detect_project_type(ctx)
    empty = {
        "skills": [],
        "catalogs": [],
        "projectType": project_type,
        "truncated": False,
        "catalogsTruncated": False,
        "block": "",
    }
    root = get_skills_dir()
    if not root.is_dir():
        return empty
    top_entries, catalogs_truncated = _skill_subdirs(root)
    if not top_entries:
        return {**empty, "catalogsTruncated": catalogs_truncated}

    can_read = ACCESS_CONTROLLER.create_file_path_checker(ctx)
    configured_levels = get_project_environment(ctx.key).get("skillCatalogLevels") or {}

    seen_visible: set[str] = set()
    items_by_catalog: dict[str, list[dict[str, str]]] = {}
    catalogs_meta: dict[str, dict] = {}
    catalog_counts: dict[str, int] = {}
    catalog_truncated: dict[str, bool] = {}
    ordered_cids: list[str] = []

    for cid, skill_dirs, scan_cut in _catalog_dirs(top_entries):
        catalogs_truncated |= scan_cut
        if len(ordered_cids) >= MAX_SKILL_CATALOGS:
            probe, _ = _collect_catalog_skills(cid, skill_dirs, root, can_read, limit=1)
            if probe:
                catalogs_truncated = True
                break
            continue

        cat_skills, is_truncated = _collect_catalog_skills(
            cid, skill_dirs, root, can_read, limit=MAX_SKILLS_PER_CATALOG
        )
        if not cat_skills:
            continue

        meta = _read_catalog_metadata(root / cid, cid, can_read)
        level, default_level = _resolve_catalog_level(meta, project_type, configured_levels)
        ordered_cids.append(cid)
        catalogs_meta[cid] = {**meta, "level": level, "defaultLevel": default_level}
        catalog_counts[cid] = len(cat_skills)
        catalog_truncated[cid] = is_truncated or scan_cut

        if level != "hidden":
            visible_items = [item for item in cat_skills if item["name"] not in seen_visible]
            for item in visible_items:
                seen_visible.add(item["name"])
            if visible_items:
                visible_items.sort(key=lambda item: item["name"])
                items_by_catalog[cid] = visible_items

    if not ordered_cids:
        return {**empty, "catalogsTruncated": catalogs_truncated}

    visible_cids = [cid for cid in ordered_cids if items_by_catalog.get(cid)]
    levels_by_catalog = {cid: catalogs_meta[cid]["level"] for cid in visible_cids}
    block, truncated, effective_modes, kept_items = _format_skills_block(
        root, visible_cids, items_by_catalog, levels_by_catalog
    )
    kept_items.sort(key=lambda item: item["name"])

    skills_out = [
        {
            "name": item["name"],
            "label": _skill_label(item),
            "description": item["description"],
            "blockDescription": _truncate_text(item["description"], MAX_SKILL_BLOCK_DESCRIPTION_CHARS),
            "path": item["path"],
            "catalog": item["catalog"],
            "mode": effective_modes[item["catalog"]],
        }
        for item in kept_items
    ]
    catalogs = [
        {
            **catalogs_meta[cid],
            "skillCount": catalog_counts[cid],
            "truncated": catalog_truncated.get(cid, False),
            "effectiveMode": effective_modes.get(cid, "hidden" if catalogs_meta[cid]["level"] == "hidden" else catalogs_meta[cid]["level"]),
        }
        for cid in ordered_cids
    ]
    return {
        "skills": skills_out,
        "catalogs": catalogs,
        "projectType": project_type,
        "truncated": truncated,
        "catalogsTruncated": catalogs_truncated,
        "block": block,
    }


def catalog_entries(catalog: str, ctx: SecurityContext) -> list[dict]:
    if not isinstance(catalog, str) or not valid_skill_catalog_id(catalog):
        return []
    root = get_skills_dir()
    top, _ = _skill_subdirs(root)
    for cid, dirs, _ in _catalog_dirs(top, catalog):
        entries, _ = _collect_catalog_skills(
            cid, dirs, root, ACCESS_CONTROLLER.create_file_path_checker(ctx), limit=MAX_SKILLS_PER_CATALOG
        )
        writable = ACCESS_CONTROLLER.create_file_path_checker(ctx, write=True)
        return [{**item, "writable": writable(item["path"])} for item in entries]
    return []


def resolve_skill_file(params: dict, ctx: SecurityContext, *, write: bool) -> Path:
    root = get_skills_dir()
    path = Path(str(params.get("path", "")))
    relative = path.relative_to(root)
    if (len(relative.parts) not in (2, 3) or relative.name != SKILL_FILE_NAME
            or any(part.startswith(".") for part in relative.parts)):
        raise ValueError("Ruta de skill inválida.")
    target = path.resolve(strict=True)
    if (not target.is_file() or not ACCESS_CONTROLLER.create_file_path_checker(ctx)(target)
            or (write and not ACCESS_CONTROLLER.create_file_path_checker(ctx, write=True)(target))):
        raise ValueError("Acceso a la skill denegado.")
    return target
