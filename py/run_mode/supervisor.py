"""Supervisión de la ejecución desatendida: plazos, final del runner y arranque del runner de Node."""

from __future__ import annotations

import os
import subprocess
import tempfile
import threading
import time
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import IO, Callable

from auth.tokens import revoke_token
from core.environment import get_data_dir, get_dev_root, get_extra_ca_bundle
from core.logging import log_event
from core.process import _kill_process_tree
from run_mode.runner_loader import (
    RUNNER_CACHE_ALWAYS_DOWNLOAD,
    RUNNER_CACHE_BY_VERSION,
    RUNNER_LOADER_SCRIPT,
    RUNNER_URL_ENV,
)
from run_mode.run_profiles import NODE_REQUIRED_MESSAGE, find_node_executable, node_allow_net_args, profile_uses_cli
from run_mode.state import RunSession, run_error, take_fallback, write_run_state
from server.state import (
    _SERVER_SHUTTING_DOWN,
    register_shutdown_event,
    stop_zerochat_server,
    unregister_shutdown_event,
)


# Final de la salida de error del runner que acompaña al motivo de un final sin resultado.
RUNNER_ERROR_TAIL_BYTES = 2000


def runner_exit_reason(proc: subprocess.Popen, stderr_log: IO[bytes] | None) -> str:
    """Por qué terminó el runner sin resultado: su código de salida y el final de su salida de error."""
    tail = ""
    if stderr_log is not None:
        try:
            size = stderr_log.seek(0, os.SEEK_END)
            stderr_log.seek(max(0, size - RUNNER_ERROR_TAIL_BYTES))
            tail = stderr_log.read().decode("utf-8", "replace").strip()
        except (OSError, ValueError):
            tail = ""
    reason = f"El runner de Node.js terminó con el código {proc.returncode} sin resultado"
    return f"{reason}: {tail}" if tail else f"{reason}."


RunnerLaunch = Callable[[], "tuple[subprocess.Popen, IO[bytes]] | None"]


def run_supervisor(server: ThreadingHTTPServer, session: RunSession, runner_proc: subprocess.Popen | None = None,
                   runner_log: IO[bytes] | None = None, relaunch: RunnerLaunch | None = None):
    """Detiene el servidor al recibir el resultado, si termina el runner propio o al vencer el timeout de --run-file,
    contado desde el arranque del proceso: entonces termina el runner, y lo hecho ya está grabado. Sin timeout, lo que
    dura una ejecución lo decide quien la lanza (la cancela o la interrumpe).

    Si el turno no llegó al modelo y el perfil de respaldo también es de modelo, relaunch abre otro runner que lo
    repite con él (take_fallback); con un respaldo CLI, lo repite quien lanzó el servidor al detenerse este."""
    while _await_runner(session, runner_proc, runner_log):
        if relaunch is None or runner_proc is None or profile_uses_cli(session.fallback_profile) or not take_fallback(session):
            break
        _kill_process_tree(runner_proc, grace_seconds=1.0)
        if session.runner_token:
            revoke_token(session.runner_token)
        runner = relaunch()
        if runner is None:
            session.fail("No se pudo lanzar el runner de Node.js del perfil de respaldo.")
            break
        runner_proc, runner_log = runner
    if session.runner_token:
        revoke_token(session.runner_token)
    stop_zerochat_server(server)


def _await_runner(session: RunSession, runner_proc: subprocess.Popen | None, runner_log: IO[bytes] | None) -> bool:
    """Espera el resultado, el final del runner o el timeout y anota el error de un final sin resultado; False si el
    servidor ya se está deteniendo (el latido o una señal), que deja el resultado vacío."""
    wake = threading.Event()
    proc_done = threading.Event()
    session.set_wake_event(wake)
    register_shutdown_event(wake)
    try:
        if runner_proc is not None:
            def _watch_proc():
                runner_proc.wait()
                proc_done.set()
                wake.set()
            threading.Thread(target=_watch_proc, name="run-proc-wait", daemon=True).start()
        deadline = None if session.timeout_seconds is None else session.started_monotonic + session.timeout_seconds
        woken = wake.wait(None if deadline is None else max(0.0, deadline - time.monotonic()))
        # El latido o una señal ya detienen el servidor: el resultado queda vacío y el runner no sigue por su cuenta.
        if _SERVER_SHUTTING_DOWN.is_set():
            if runner_proc is not None:
                _kill_process_tree(runner_proc, grace_seconds=1.0)
            return False
        if not woken and session.reach_limit(f"Límite de {session.timeout_seconds} s alcanzado."):
            if runner_proc is not None:
                _kill_process_tree(runner_proc, grace_seconds=1.0)
        if proc_done.is_set() and not session.finished.wait(0.2):
            if runner_proc is not None:
                session.stop_reason = runner_exit_reason(runner_proc, runner_log)
    finally:
        unregister_shutdown_event(wake)
        session.set_wake_event(None)
    if session.result is None:
        with session.lock:
            session.status = "error"
            session.error = session.stop_reason or ("El runner se cerró sin resultado." if runner_proc else "La ejecución se interrumpió sin resultado.")
            write_run_state(session)
    return True


def _runner_cache_file() -> Path:
    """La caché de los módulos del runner, en una carpeta privada que es lo único del disco que puede tocar."""
    cache_dir = get_data_dir() / "cache" / "runner"
    cache_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.name != "nt":
        try:
            cache_dir.chmod(0o700)
        except OSError:
            pass
    return cache_dir / "modules.json"


def launch_node_runner(url: str) -> tuple[subprocess.Popen, IO[bytes]] | None:
    """Abre el runner de Node.js sin ventana en segundo plano con el modelo de permisos de Node; devuelve el proceso
    y su salida de error, en un fichero temporal sin nombre, para explicar un final sin resultado (runner_exit_reason).

    El cargador (runner_loader.py) descarga los módulos de la interfaz de url y solo puede leer y escribir su caché.
    Hereda el entorno de quien lanza zerochat (NODE_EXTRA_CA_CERTS, TZ, LANG...): ejecuta código propio, no el del
    modelo, que va al sandbox sin entorno; un runner alterado vendría con una interfaz alterada que ya puede más."""
    node = find_node_executable()
    if not node:
        run_error(f"Se necesita {NODE_REQUIRED_MESSAGE} para la ejecución desatendida.")
        return None
    try:
        cache_file = _runner_cache_file()
    except OSError as exc:
        run_error(f"No se pudo preparar la caché del runner de Node.js: {exc}")
        return None
    log_event("Iniciando runner de Node.js...")
    cache_dir = cache_file.parent
    # En desarrollo los módulos cambian sin subir la versión: se descargan siempre.
    cache_policy = RUNNER_CACHE_ALWAYS_DOWNLOAD if get_dev_root() is not None else RUNNER_CACHE_BY_VERSION
    # El cargador descarga los módulos y el runner habla con los proveedores: necesita red.
    cmd = [node, "--permission", *node_allow_net_args(), f"--allow-fs-read={cache_dir}", f"--allow-fs-write={cache_dir}",
           "-e", RUNNER_LOADER_SCRIPT, str(cache_file), cache_policy]
    env = {**os.environ, RUNNER_URL_ENV: url}
    if not env.get("NODE_EXTRA_CA_CERTS"):
        ca_bundle = get_extra_ca_bundle()
        if ca_bundle is not None:
            env["NODE_EXTRA_CA_CERTS"] = str(ca_bundle)
    try:
        stderr_log = tempfile.TemporaryFile()  # noqa: SIM115 - vive lo que la ejecución; se cierra al salir
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,  # Nunca se escribe: al cerrarse porque este proceso muere, el runner termina.
            stdout=subprocess.DEVNULL,
            stderr=stderr_log,
            env=env,
            start_new_session=True,
        )
        return proc, stderr_log
    except OSError as error:
        run_error(f"No se pudo iniciar el proceso de Node.js ({error}).")
        return None
