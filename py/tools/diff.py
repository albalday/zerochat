"""Diferencias de un archivo (zerochat/diff/open) frente a Git HEAD o su último commit; las pinta js/diff-view.js."""

from __future__ import annotations

import os
import shutil
import subprocess
import threading
from pathlib import Path

from core.limits import MAX_PATH_LENGTH
from security.context import SecurityContext


DIFF_CONTEXT_LINES = 5
# Tope de la salida de git diff y del archivo entero que lleva el visor.
DIFF_MAX_BYTES = 5_000_000


# Árbol vacío de Git: la base del diff del primer commit de un archivo.
GIT_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
# Un archivo que no está en HEAD se compara entero con /dev/null.
NEW_FILE_REVISIONS = ["--no-index"]


def _git_succeeds(git_bin: str, repo_root: Path, *args: str) -> bool:
    return subprocess.run(
        [git_bin, *args], cwd=str(repo_root), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=False
    ).returncode == 0


def _git_tracked_file(path: str, ctx: SecurityContext) -> tuple[Path, str, Path]:
    """Valida el archivo del diff y devuelve (archivo, git, raíz de su repositorio)."""
    if not isinstance(path, str) or not path.strip():
        raise ValueError("La ruta del archivo está vacía.")
    if len(path) > MAX_PATH_LENGTH:
        raise ValueError("La ruta del archivo excede el tamaño máximo permitido.")
    target = ctx.absolute(path)
    if not target.exists():
        raise ValueError(f"El archivo '{path}' no existe.")
    if not target.is_file():
        raise ValueError(f"'{path}' no es un archivo regular.")
    git_bin = shutil.which("git")
    if not git_bin:
        raise RuntimeError("Git no está instalado o no se encuentra en el PATH del sistema.")
    try:
        res = subprocess.run(
            [git_bin, "rev-parse", "--show-toplevel"], cwd=str(target.parent), capture_output=True, text=True, timeout=5, check=False
        )
    except Exception as err:
        raise RuntimeError(f"Error comprobando repositorio Git: {err}") from err
    if res.returncode != 0:
        raise ValueError(f"El archivo '{target.name}' no pertenece a ningún repositorio Git.")
    return target, git_bin, Path(res.stdout.strip()).resolve()


def _repo_relative(target: Path, repo_root: Path) -> str | None:
    try:
        return target.relative_to(repo_root).as_posix()
    except ValueError:
        return None


def _working_tree_state(git_bin: str, repo_root: Path, target: Path, rel_path: str | None) -> tuple[bool, bool]:
    """(está en HEAD, tiene cambios sin confirmar). Un archivo que no está en HEAD cuenta como cambiado entero."""
    if rel_path is None or not _git_succeeds(git_bin, repo_root, "rev-parse", "--verify", "HEAD"):
        return False, True
    if not _git_succeeds(git_bin, repo_root, "cat-file", "-e", f"HEAD:{rel_path}"):
        return False, True
    diff_check = subprocess.run([git_bin, "diff", "--quiet", "HEAD", "--", str(target)], cwd=str(repo_root), timeout=5, check=False)
    return True, diff_check.returncode != 0


def _last_commit_of(git_bin: str, repo_root: Path, rel_path: str) -> str:
    res = subprocess.run(
        [git_bin, "log", "-n", "1", "--format=%H", "--", rel_path], cwd=str(repo_root), capture_output=True, text=True, timeout=5, check=False
    )
    return res.stdout.strip() if res.returncode == 0 else ""


def _commit_range(git_bin: str, repo_root: Path, commit: str) -> list[str]:
    """Las dos revisiones del diff de un commit: su padre, o el árbol vacío si es el primero, y él mismo."""
    parent = f"{commit}~1"
    return [parent if _git_succeeds(git_bin, repo_root, "rev-parse", "--verify", parent) else GIT_EMPTY_TREE, commit]


def _no_diff_result(target: Path, in_head: bool, last_commit: str) -> dict:
    return {
        "success": True,
        "has_diff": False,
        "in_head": in_head,
        "has_commit_history": bool(last_commit),
        "last_commit": last_commit or None,
        "path": str(target)
    }


def _diff_revisions(git_bin: str, repo_root: Path, target: Path, rel_path: str | None,
                    commit_fallback: bool) -> tuple[list[str] | None, bool, str]:
    """Qué comparar: los argumentos de revisión de git diff (sin el archivo), si está en HEAD y el commit.

    Con cambios sin confirmar se compara con HEAD (o con nada si el archivo es nuevo); sin ellos, con commit_fallback,
    el último commit del archivo. None si no hay nada que comparar.
    """
    in_head, changed = _working_tree_state(git_bin, repo_root, target, rel_path)
    if changed:
        return (["HEAD"] if in_head else NEW_FILE_REVISIONS), in_head, ""
    last_commit = _last_commit_of(git_bin, repo_root, rel_path or target.name)
    if not commit_fallback or not last_commit:
        return None, in_head, last_commit
    return _commit_range(git_bin, repo_root, last_commit), in_head, last_commit


def _diff_command(base: list[str], target: Path, *, prefix: list[str]) -> list[str]:
    """git diff con las revisiones de _diff_revisions; un archivo nuevo se compara con /dev/null."""
    if base == NEW_FILE_REVISIONS:
        return [*prefix, "--no-index", "--", os.devnull, str(target)]
    return [*prefix, *base, "--", str(target)]


def generate_file_diff(path: str, ctx: SecurityContext, commit_fallback: bool = False, context_lines: int = DIFF_CONTEXT_LINES) -> dict:
    """El diff de un archivo frente a Git HEAD o su último commit, con lo que pinta el visor de la interfaz (js/diff-view.js):
    nombre, ruta en el repositorio y el archivo entero si cabe en DIFF_MAX_BYTES."""
    target, git_bin, repo_root = _git_tracked_file(path, ctx)
    rel_path = _repo_relative(target, repo_root)
    base, in_head, last_commit = _diff_revisions(git_bin, repo_root, target, rel_path, commit_fallback)
    if base is None:
        return _no_diff_result(target, in_head, last_commit)
    mode = "commit" if last_commit else "working_tree"
    cmd = _diff_command(base, target, prefix=[git_bin, "diff", f"-U{context_lines}"])
    diff_bytes, truncated, _ = _capped_git_output(cmd, repo_root, 10)
    diff_text = diff_bytes.decode("utf-8", errors="replace")
    if not diff_text.strip():
        return _no_diff_result(target, in_head, last_commit)
    if truncated:
        # Sin la última línea, que puede llegar cortada; el aviso se pinta como una fila más del visor.
        diff_text = diff_text[:diff_text.rfind("\n") + 1] + f"[Diff truncated at {DIFF_MAX_BYTES} bytes]\n"
    rel_path = rel_path or target.name
    full_file = _full_file_bytes(git_bin, repo_root, target, rel_path, last_commit)
    return {
        "success": True,
        "has_diff": True,
        "mode": mode,
        "path": str(target),
        "in_head": in_head,
        "commit": last_commit or None,
        "diff": diff_text,
        "truncated": truncated,
        "fileName": target.name,
        "relPath": rel_path,
        "fullFile": full_file.decode("utf-8", errors="replace") if full_file is not None else None
    }


def _capped_git_output(cmd: list[str], repo_root: Path, timeout: float) -> tuple[bytes, bool, int]:
    """Salida de una orden git hasta DIFF_MAX_BYTES, sin leer el resto: (salida, truncada, código de salida)."""
    proc = subprocess.Popen(cmd, cwd=str(repo_root), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    expired = threading.Event()
    timer = threading.Timer(timeout, lambda: (expired.set(), proc.kill()))
    timer.start()
    try:
        data = proc.stdout.read(DIFF_MAX_BYTES + 1) if proc.stdout else b""
        if len(data) > DIFF_MAX_BYTES:
            proc.kill()
        proc.wait()
    finally:
        timer.cancel()
        if proc.stdout:
            proc.stdout.close()
    truncated = len(data) > DIFF_MAX_BYTES
    if expired.is_set() and not truncated:
        raise subprocess.TimeoutExpired(cmd, timeout)
    return data[:DIFF_MAX_BYTES], truncated, proc.returncode


def _full_file_bytes(git_bin: str, repo_root: Path, target: Path, rel_path: str, commit: str) -> bytes | None:
    """El archivo entero para el visor: el del commit si se muestra uno, si no el del disco (hasta DIFF_MAX_BYTES)."""
    if commit:
        shown, truncated, code = _capped_git_output([git_bin, "show", f"{commit}:{rel_path}"], repo_root, 5)
        return shown if code == 0 and not truncated else None
    try:
        if target.is_file() and target.stat().st_size <= DIFF_MAX_BYTES:
            return target.read_bytes()
    except OSError:
        pass
    return None

