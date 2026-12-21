"""Réplica local del catálogo de skills distribuido junto a la interfaz."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import tempfile
import urllib.parse
from pathlib import Path

from core.environment import get_skills_dir
from core.file_lock import _ensure_locks_dir, _try_lock_file, _unlock_file
from mcp.catalog import CATALOG_MAX_BYTES, CATALOG_FILE_PATTERN, SHA256_PATTERN, download

OFFICIAL_SKILLS_PATH = "skills/zerochat"
OFFICIAL_SKILLS_MANIFEST = f"{OFFICIAL_SKILLS_PATH}/manifest.json"
WINDOWS_DEVICE_NAMES = {"CON", "PRN", "AUX", "NUL"} | {
    f"{device}{digit}" for device in ("COM", "LPT") for digit in range(10)
}


def parse_official_skills_manifest(raw: bytes) -> dict[str, str]:
    files = json.loads(raw.decode("utf-8"))
    if not isinstance(files, dict):
        raise ValueError("El manifiesto de skills debe asociar rutas a huellas SHA-256")
    for path, digest in files.items():
        parts = path.split("/")
        if (
            len(parts) < 2
            or not CATALOG_FILE_PATTERN.fullmatch(path)
            or any(part.endswith(".") or part.split(".")[0].upper() in WINDOWS_DEVICE_NAMES for part in parts)
            or not isinstance(digest, str)
            or not SHA256_PATTERN.fullmatch(digest)
        ):
            raise ValueError(f"Entrada no válida en el manifiesto de skills: {path!r}")
    return files


def _mirror_path_status(path: Path) -> int:
    """Tipo de entrada sin seguir enlaces ni puntos de reanálisis de Windows."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return 0
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        return stat.S_IFLNK
    return stat.S_IFMT(info.st_mode)


def _cached_official_skill(root: Path, relative: str, digest: str) -> bytes | None:
    parts = relative.split("/")
    source = root
    for part in parts[:-1]:
        source /= part
        if _mirror_path_status(source) != stat.S_IFDIR:
            return None
    source /= parts[-1]
    if _mirror_path_status(source) != stat.S_IFREG:
        return None
    with source.open("rb") as stream:
        data = stream.read(CATALOG_MAX_BYTES + 1)
    if len(data) <= CATALOG_MAX_BYTES and hashlib.sha256(data).hexdigest() == digest:
        return data
    return None


def _replace_official_skills(staged: Path, mirror: Path, previous: Path) -> None:
    if mirror.exists():
        mirror.replace(previous)
    try:
        staged.replace(mirror)
    except OSError:
        if previous.exists():
            previous.replace(mirror)
        raise
    if previous.exists():
        shutil.rmtree(previous)


def _install_official_skills(base: str, root: Path) -> None:
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    mirror = root / "zerochat"
    previous = root / ".zerochat-previous"
    for path in (root, mirror, previous):
        if _mirror_path_status(path) not in (0, stat.S_IFDIR):
            raise ValueError(f"La ruta del catálogo oficial debe ser un directorio real: {path}")

    # Recupera el espejo si el proceso se interrumpió entre los dos renombrados.
    if previous.exists():
        if mirror.exists():
            shutil.rmtree(previous)
        else:
            previous.replace(mirror)

    files = parse_official_skills_manifest(download(urllib.parse.urljoin(base, OFFICIAL_SKILLS_MANIFEST)))
    with tempfile.TemporaryDirectory(prefix=".zerochat-", dir=root) as temporary:
        staged = Path(temporary)
        changed = not mirror.exists()
        for relative, digest in files.items():
            data = _cached_official_skill(mirror, relative, digest)
            if data is None:
                changed = True
                data = download(urllib.parse.urljoin(base, f"{OFFICIAL_SKILLS_PATH}/{relative}"))
                if hashlib.sha256(data).hexdigest() != digest:
                    raise ValueError(f"{relative} no coincide con la huella del manifiesto")
            destination = staged / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            with destination.open("xb") as stream:
                stream.write(data)

        if not changed and all(
            {entry.name for entry in (mirror / Path(directory).relative_to(staged)).iterdir()} == set(dirs + names)
            for directory, dirs, names in os.walk(staged)
        ):
            return

        _replace_official_skills(staged, mirror, previous)


def refresh_official_skills(base: str) -> None:
    fd = _try_lock_file(_ensure_locks_dir() / "official-skills.lock")
    if fd is None:
        return
    try:
        _install_official_skills(base, get_skills_dir())
    finally:
        _unlock_file(fd)
