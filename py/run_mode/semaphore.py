"""Semáforos nombrados multiplataforma para serializar o acotar la concurrencia entre ejecuciones de agentes."""

from __future__ import annotations

import contextlib
import os
import re
import time
from collections.abc import Iterator
from pathlib import Path

from core.environment import get_locks_dir
from core.limits import MAX_CONCURRENT_RUNS

if os.name == "nt":
    import msvcrt
else:
    import fcntl

MAX_SEMAPHORE_NAME_LENGTH = 64
MAX_SEMAPHORE_SPEC_LENGTH = MAX_SEMAPHORE_NAME_LENGTH + 1 + len(str(MAX_CONCURRENT_RUNS))
SEMAPHORE_NAME_RE = re.compile(rf"^[a-z0-9][a-z0-9_-]{{0,{MAX_SEMAPHORE_NAME_LENGTH - 1}}}$")
SEMAPHORE_POLL_SECONDS = 0.2


def parse_semaphore_spec(raw: object) -> tuple[str, int]:
    """Valida `semaphore` (`<nombre>` o `<nombre>:<1..MAX_CONCURRENT_RUNS>`) y devuelve `(nombre, concurrencia)`."""
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError(f"semaphore debe ser <nombre> o <nombre>:<1..{MAX_CONCURRENT_RUNS}>")
    text = raw.strip()
    name, colon, raw_slots = text.partition(":")
    if not SEMAPHORE_NAME_RE.fullmatch(name):
        raise ValueError(
            f"semaphore debe tener un nombre de 1-{MAX_SEMAPHORE_NAME_LENGTH} caracteres en minúsculas (letras, dígitos, '-' o '_')"
        )
    if not colon:
        return name, 1
    if not raw_slots.isascii() or not raw_slots.isdigit():
        raise ValueError(f"semaphore debe indicar una concurrencia entera entre 1 y {MAX_CONCURRENT_RUNS}")
    slots = int(raw_slots)
    if not 1 <= slots <= MAX_CONCURRENT_RUNS:
        raise ValueError(f"semaphore debe indicar una concurrencia entera entre 1 y {MAX_CONCURRENT_RUNS}")
    return name, slots


def validate_semaphore_spec(raw: object) -> str:
    """Normaliza una especificación de semáforo válida (`<nombre>` si es 1, `<nombre>:<N>` si > 1)."""
    name, slots = parse_semaphore_spec(raw)
    return name if slots == 1 else f"{name}:{slots}"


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


def _try_acquire_slot(locks_dir: Path, name: str, slots: int) -> int | None:
    for slot in range(slots):
        fd = _try_lock_file(locks_dir / f"{name}.{slot}.lock")
        if fd is not None:
            return fd
    return None


def _semaphore_deadline(session) -> tuple[float | None, str]:
    """(instante límite monotonic o None, mensaje de límite si vence) combinando semaphoreTimeout y timeout."""
    sem_timeout = getattr(session, "semaphore_timeout_seconds", None)
    run_timeout = getattr(session, "timeout_seconds", None)
    started = session.started_monotonic
    spec = session.semaphore
    if sem_timeout is not None and (run_timeout is None or sem_timeout <= run_timeout):
        return started + sem_timeout, f"Límite de espera del semáforo '{spec}' ({sem_timeout} s) alcanzado."
    if run_timeout is not None:
        return started + run_timeout, f"Límite de {run_timeout} s alcanzado esperando el semáforo '{spec}'."
    return None, ""


@contextlib.contextmanager
def acquire_run_semaphore(session) -> Iterator[bool]:
    """Adquiere una ranura del semáforo de `session` antes de arrancar el turno y la libera al terminar.
    Produce `True` cuando obtiene turno, o `False` tras marcar `reach_limit` si vence el plazo de espera."""
    spec = getattr(session, "semaphore", None)
    if not spec:
        yield True
        return
    name, slots = parse_semaphore_spec(spec)
    locks_dir = _ensure_locks_dir()
    fd = _try_acquire_slot(locks_dir, name, slots)
    if fd is None:
        deadline, limit_message = _semaphore_deadline(session)
        session.set_step(f"Waiting for semaphore: {spec}")
        while fd is None:
            now = time.monotonic()
            if deadline is not None and now >= deadline:
                session.runner_started = True
                session.reach_limit(limit_message)
                yield False
                return
            wait = SEMAPHORE_POLL_SECONDS if deadline is None else min(SEMAPHORE_POLL_SECONDS, max(0.01, deadline - now))
            time.sleep(wait)
            fd = _try_acquire_slot(locks_dir, name, slots)
        session.set_step("")
    try:
        yield True
    finally:
        _unlock_file(fd)
