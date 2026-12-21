"""Cerrojos exclusivos de fichero en Windows y POSIX."""

from __future__ import annotations

import contextlib
import os
from pathlib import Path

from core.environment import get_locks_dir

if os.name == "nt":
    import msvcrt
else:
    import fcntl


def _ensure_locks_dir() -> Path:
    root = get_locks_dir()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.name != "nt":
        root.chmod(0o700)
    return root


def _try_lock_file(lock_path: Path) -> int | None:
    """Intenta adquirir sin bloqueo el cerrojo exclusivo del SO sobre `lock_path`; devuelve el fd o None."""
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        if os.name == "nt":
            if os.fstat(fd).st_size == 0:
                os.write(fd, b"\0")
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)  # pyright: ignore[reportAttributeAccessIssue] - solo Windows
        else:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)  # pyright: ignore[reportPossiblyUnboundVariable]
        return fd
    except OSError:
        os.close(fd)
        return None


def _unlock_file(fd: int) -> None:
    """Libera el cerrojo del SO y cierra el descriptor."""
    try:
        if os.name == "nt":
            with contextlib.suppress(OSError):
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)  # pyright: ignore[reportAttributeAccessIssue] - solo Windows
        else:
            with contextlib.suppress(OSError):
                fcntl.flock(fd, fcntl.LOCK_UN)  # pyright: ignore[reportPossiblyUnboundVariable]
    finally:
        with contextlib.suppress(OSError):
            os.close(fd)
