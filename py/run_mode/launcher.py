"""Arranque, seguimiento y cancelación de procesos de ejecución en segundo plano."""

from __future__ import annotations

import json
import os
import secrets
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path

from core.environment import DETECTED_OS, get_no_project_dir
from core.limits import MAX_CONCURRENT_RUNS, RUN_REASONING_LEVELS
from core.logging import log_event
from core.live_events import notify_live_change
from core.process import _kill_process_tree, _pid_alive, _process_start_token, wait_pid_exit
from run_mode.run_file import run_request_bytes
from run_mode.run_profiles import require_run_executable, resolve_run_profiles
from security.context import SecurityContext
from security.controller import ACCESS_CONTROLLER
from storage.db import (
    _validate_conversation_id,
    get_conversation_launch,
    delete_orphan_run_states,
    get_conversation,
    get_conversation_updated_at,
    get_general_profile,
    get_general_profile_by_name,
    get_run_state,
    list_run_states,
    list_unfinished_run_summaries,
    mark_conversation_server_run,
    mark_run_interrupted,
    upsert_run_state,
)
from run_mode.state import (
    ZEROCHAT_RUN_CHAT_ENV,
    ZEROCHAT_RUN_PROJECT_WRITE_ENV,
    ZEROCHAT_RUN_REASONING_ENV,
    ZEROCHAT_RUN_SUBAGENTS_ENV,
    current_run_session,
    remove_run_state,
)


# Procesos de ejecución (PID y huella de arranque) cuyo final espera un hilo, y los que ya terminaron: uno que lanzó
# otra instancia puede seguir figurando como vivo (zombi) hasta que lo recoge quien lo lanzó.
_EXIT_WATCHED: set[tuple[int, str | None]] = set()
# Por orden de final y con tope: uno de hace más de MAX_EXITED_RUNS finales ya lo recogió quien lo lanzó, y un PID
# reutilizado no engaña a run_process_alive porque lleva otra huella de arranque.
_EXITED: dict[tuple[int, str | None], None] = {}
MAX_EXITED_RUNS = 1024
_EXIT_LOCK = threading.Lock()


def _remember_exit(key: tuple[int, str | None]) -> None:
    """Anota el final de un proceso de ejecución, olvidando el más antiguo por encima de MAX_EXITED_RUNS (con _EXIT_LOCK)."""
    _EXITED[key] = None
    while len(_EXITED) > MAX_EXITED_RUNS:
        del _EXITED[next(iter(_EXITED))]


def run_process_alive(data: dict) -> bool:
    """Comprueba si el proceso de una ejecución sigue activo y corresponde al arranque original."""
    pid = data.get("pid")
    saved_start = data.get("pid_start")
    with _EXIT_LOCK:
        if (pid, saved_start) in _EXITED:
            return False
    if not _pid_alive(pid):
        return False
    if saved_start:
        current_start = _process_start_token(pid)
        if current_start is not None and current_start != saved_start:
            return False
    return True


def watch_run_exit(pid: int, pid_start: str | None, proc: subprocess.Popen | None = None) -> None:
    """
    Espera en un hilo, sin sondeo, a que termine el proceso de una ejecución y avisa del cambio del estado vivo: su
    final (completada, a la espera del usuario o con error) ya está en SQLite cuando termina. Con proc, el que lanzó
    este servidor (start_server_run), lo espera con Popen.wait y así lo recoge; si no, por su PID.
    """
    key = (pid, pid_start)
    with _EXIT_LOCK:
        if key in _EXIT_WATCHED or key in _EXITED:
            return
        _EXIT_WATCHED.add(key)

    def wait():
        if proc is not None:
            proc.wait()
            exited = True
        else:
            exited = wait_pid_exit(pid, None)
        if exited is None:
            return  # No se puede esperar: se queda en _EXIT_WATCHED para no reintentarlo.
        with _EXIT_LOCK:
            _EXIT_WATCHED.discard(key)
            _remember_exit(key)
        notify_live_change()

    threading.Thread(target=wait, name=f"run-exit-{pid}", daemon=True).start()


def list_server_runs(focus_conversation_id: str | None = None) -> tuple[list[dict], dict | None]:
    """
    Lee las ejecuciones en la tabla `runs` de SQLite. Si un proceso 'running' ya murió,
    lo marca como 'error'. Devuelve (runs, focus_run), donde runs es una lista ligera de las que no han
    terminado bien, ordenada por started_at, y focus_run es el detalle completo (también de una 'completed',
    con su respuesta y sus avisos) si coincide con focus_conversation_id.
    En un servidor de ejecución (--prompt o --conversation) devuelve ([], None) para que el propio
    worker no se bloquee ni omita el guardado de su conversación.
    """
    if current_run_session() is not None:
        return [], None
    entries = []
    unresolved_focus = None
    clean_focus_id = focus_conversation_id.strip() if (isinstance(focus_conversation_id, str) and focus_conversation_id.strip()) else None

    for data in list_unfinished_run_summaries():
        conv_id = data.get("conversation_id")
        if not conv_id or not isinstance(conv_id, str):
            continue

        if data["status"] == "running" and not run_process_alive(data):
            now = int(time.time() * 1000)
            error = "El proceso de ejecución terminó inesperadamente."
            try:
                mark_run_interrupted(conv_id, data["run_id"], error, now)
                # Entre la lectura y la salida del proceso pudo terminar, desaparecer o arrancar otra.
                current = get_run_state(conv_id)
                if current is None:
                    continue
                data = current
            except (sqlite3.Error, OSError) as err:
                log_event(f"[zerochat] No se pudo reconciliar la ejecución de '{conv_id}': {err}", level="warning")
                data["status"] = "error"
                if conv_id == clean_focus_id:
                    unresolved_focus = {"run_id": data["run_id"], "status": "error", "error": error,
                                        "updated_at": now, "finished_at": now}

        status = data["status"]
        if status == "running":
            watch_run_exit(data["pid"], data.get("pid_start"))

        light = {
            "conversation_id": conv_id,
            "run_id": data.get("run_id"),
            "status": status
        }
        started_at = data.get("started_at", 0)
        entries.append((started_at, light))

    # Filas sin conversación de ejecuciones que ya no siguen (fallaron antes de guardarla): no son de nadie.
    try:
        orphans = set(delete_orphan_run_states())
    except (sqlite3.Error, OSError) as err:
        log_event(f"[zerochat] No se pudieron limpiar las ejecuciones sin conversación: {err}", level="warning")
        orphans = set()
    entries = [entry for entry in entries if entry[1]["conversation_id"] not in orphans]
    entries.sort(key=lambda item: item[0])
    # Las completadas solo interesan a quien sigue su conversación: el latido no las arrastra todas.
    runs = [item[1] for item in entries if item[1]["status"] != "completed"]

    focus_run = _read_focus_run(clean_focus_id, unresolved_focus) if clean_focus_id not in orphans else None
    return runs, focus_run


def _read_focus_run(conversation_id: str | None, unresolved: dict | None) -> dict | None:
    if conversation_id is None:
        return None
    try:
        focus_run = get_run_state(conversation_id)
    except ValueError:
        return None
    if focus_run is not None:
        if unresolved and focus_run["status"] == "running" and focus_run["run_id"] == unresolved["run_id"]:
            focus_run.update(unresolved)
        focus_run["conversation_updated_at"] = _conversation_updated_at(conversation_id)
    return focus_run


def _conversation_updated_at(conversation_id: str) -> int | None:
    try:
        return get_conversation_updated_at(conversation_id)
    except ValueError:
        return None


def _run_target(params: dict) -> tuple[str, dict, str, str]:
    """La conversación de la ejecución y el nombre de su perfil: el pedido o, si no, el de la conversación."""
    conv_id = params.get("conversation_id")
    if not isinstance(conv_id, str) or not conv_id.strip():
        raise ValueError("conversation_id requerido.")
    clean_conv_id = _validate_conversation_id(conv_id)
    conv = get_conversation(clean_conv_id)
    if conv is None:
        raise ValueError(f"Conversación '{clean_conv_id}' no encontrada.")
    # Una conversación de agente se reanuda con el perfil de su lanzamiento, no con el que pida la interfaz.
    launch = get_conversation_launch(clean_conv_id) if conv.get("agent") else None
    profile = (launch or {}).get("profile") or params.get("profile")
    if not isinstance(profile, str) or not profile.strip():
        conv_profile = conv.get("profileId")
        if not isinstance(conv_profile, str) or not conv_profile.strip():
            raise ValueError("profile requerido.")
        profile = conv_profile.strip()
    profile_entry = get_general_profile(profile) or get_general_profile_by_name(profile)
    if not profile_entry:
        raise ValueError(f"Perfil del servidor '{profile}' no encontrado.")
    return clean_conv_id, conv, profile_entry.get("name", profile.strip()), profile_entry.get("id", profile.strip())


def check_no_active_run(conv_id: str, own_run_id: str | None = None):
    """Una conversación solo tiene una ejecución en marcha. `own_run_id` es la del proceso que pregunta: el hijo que
    lanza zerochat/run/start ya está anotado con su run_id antes de arrancar y no se cuenta como otra."""
    existing = get_run_state(conv_id)
    if existing and existing.get("status") == "running" and existing.get("run_id") != own_run_id and run_process_alive(existing):
        raise ValueError(f"Ya hay una ejecución en marcha para la conversación '{conv_id}'.")


def running_run_count() -> int:
    """Ejecuciones en marcha con su proceso vivo en toda la máquina: las que cuenta MAX_CONCURRENT_RUNS."""
    return sum(1 for data in list_run_states() if data.get("status") == "running" and run_process_alive(data))


def check_run_capacity():
    """ValueError si ya hay MAX_CONCURRENT_RUNS ejecuciones vivas. Dos lanzamientos en el mismo instante pueden pasar
    uno de más, y una ejecución arrancada a mano (zerochat --prompt) no se frena, aunque cuenta."""
    if running_run_count() >= MAX_CONCURRENT_RUNS:
        raise ValueError(f"Too many runs in progress ({MAX_CONCURRENT_RUNS} at a time on this machine): "
                         "wait for one to finish before starting another.")


def _set_run_flag(env: dict[str, str], name: str, value: str | None) -> None:
    if value:
        env[name] = value
    else:
        env.pop(name, None)


def start_server_run(params: dict) -> dict:
    """Inicia una ejecución en segundo plano para una conversación, en su proyecto o, si no tiene, en la carpeta general."""
    if not isinstance(params, dict):
        raise ValueError("Parámetros no válidos.")
    clean_conv_id, conv, profile_name, profile_id = _run_target(params)
    check_no_active_run(clean_conv_id)
    check_run_capacity()

    prompt = params.get("prompt")
    if prompt is not None and not isinstance(prompt, str):
        raise ValueError("prompt debe ser una cadena o null.")

    tool_security = params.get("tool_security")
    if tool_security is not None and not isinstance(tool_security, dict):
        raise ValueError("tool_security debe ser un objeto o null.")
    subagents = params.get("subagents", False)
    if not isinstance(subagents, bool):
        raise ValueError("subagents debe ser true o false.")
    reasoning = params.get("reasoning")
    if reasoning is not None and (not isinstance(reasoning, str) or reasoning not in RUN_REASONING_LEVELS):
        raise ValueError(f"reasoning debe ser uno de: {', '.join(RUN_REASONING_LEVELS)}")
    allow_project_write = params.get("allow_project_write", False)
    if not isinstance(allow_project_write, bool):
        raise ValueError("allow_project_write debe ser true o false.")

    require_run_executable(profile_name, for_model=False)

    project = conv.get("project")
    if project and not Path(project).is_dir():
        raise ValueError(f"La carpeta del proyecto de la conversación ya no existe: {project}")
    run_cwd = Path(project) if project else get_no_project_dir()
    run_id = secrets.token_urlsafe(24)
    cmd = [sys.executable, str(Path(__file__).resolve()), "--conversation", clean_conv_id, f"--profile={profile_name}"]
    if prompt:
        cmd.append(f"--prompt={prompt}")

    env = dict(os.environ)
    env["ZEROCHAT_RUN_ID"] = run_id
    if tool_security:
        env["ZEROCHAT_RUN_SECURITY"] = json.dumps(tool_security, ensure_ascii=False)
    is_chat = not conv.get("agent")
    env[ZEROCHAT_RUN_CHAT_ENV] = "1"
    _set_run_flag(env, ZEROCHAT_RUN_SUBAGENTS_ENV, "1" if subagents and is_chat else None)
    _set_run_flag(env, ZEROCHAT_RUN_REASONING_ENV, reasoning if reasoning and is_chat else None)
    _set_run_flag(env, ZEROCHAT_RUN_PROJECT_WRITE_ENV, "1" if allow_project_write else None)

    now = int(time.time() * 1000)
    mark_conversation_server_run(clean_conv_id, profile_id, reasoning if reasoning and is_chat else None)

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=DETECTED_OS != "windows" and hasattr(os, "setsid"),
        env=env,
        cwd=str(run_cwd)
    )

    payload = {
        "run_id": run_id,
        "conversation_id": clean_conv_id,
        "pid": proc.pid,
        "pid_start": _process_start_token(proc.pid),
        "started_at": now,
        "updated_at": now,
        "status": "running",
        "step_text": "",
        "pending": None,
        "error": None
    }
    upsert_run_state(payload)
    watch_run_exit(proc.pid, payload["pid_start"], proc)

    if isinstance(tool_security, dict):
        tool_decision = tool_security.get("tool_decision")
        raw_dec = tool_decision.get("decision") if isinstance(tool_decision, dict) else None
        dec_type = raw_dec.get("decision") if isinstance(raw_dec, dict) else raw_dec
        if dec_type == "allow_session":
            ACCESS_CONTROLLER.apply_tool_decision(tool_decision, SecurityContext(run_cwd))

    return {"ok": True, "run_id": run_id, "conversation_id": clean_conv_id, "status": "running"}


def launch_run_file(request: dict, cwd: Path) -> dict:
    """
    Lanza `zerochat --run-file -` con la petición ya validada (con su conversation_id) en la carpeta cwd, separado de
    este proceso: no es un comando de run_command, así que sigue aunque esta ejecución termine. Su fila de runs queda
    en marcha con el run_id que recibe en ZEROCHAT_RUN_ID antes de que arranque. ValueError si no se puede lanzar.
    """
    conv_id = request["conversation_id"]
    # Antes de lanzar nada: una petición que no se puede escribir no deja un proceso esperando ni una fila en marcha.
    data = run_request_bytes(request)
    check_no_active_run(conv_id)
    check_run_capacity()
    effective_profile, _, _, _ = resolve_run_profiles(request.get("profile"), request.get("fallbackProfile"), for_model=True)
    require_run_executable(effective_profile, for_model=True)
    run_id = secrets.token_urlsafe(24)
    env = {key: value for key, value in os.environ.items() if key != "ZEROCHAT_ACP_TOOLS" and not key.startswith("ZEROCHAT_RUN_")}
    env["ZEROCHAT_RUN_ID"] = run_id
    proc = subprocess.Popen(
        [sys.executable, str(Path(__file__).resolve()), "--run-file", "-"],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=DETECTED_OS != "windows" and hasattr(os, "setsid"),
        env=env,
        cwd=str(cwd),
    )
    now = int(time.time() * 1000)
    payload = {"run_id": run_id, "conversation_id": conv_id, "pid": proc.pid, "pid_start": _process_start_token(proc.pid),
               "started_at": now, "updated_at": now, "status": "running", "step_text": "", "pending": None, "error": None}
    upsert_run_state(payload)
    watch_run_exit(proc.pid, payload["pid_start"], proc)

    def write_request():
        # Hasta RUN_FILE_MAX_BYTES no caben en la tubería: la escritura espera a que el hijo lea, fuera de este hilo.
        try:
            if proc.stdin is not None:
                proc.stdin.write(data)
                proc.stdin.close()
        except OSError:
            pass  # Si el proceso ya terminó, su final queda en su fila (watch_run_exit) como el de cualquier ejecución.

    threading.Thread(target=write_request, name=f"run-file-stdin-{proc.pid}", daemon=True).start()
    return {"run_id": run_id, "pid": proc.pid}


def cancel_server_run(conversation_id: str) -> dict:
    """Cancela una ejecución en segundo plano: termina el proceso si sigue en marcha y elimina su estado."""
    if not isinstance(conversation_id, str) or not conversation_id.strip():
        raise ValueError("conversation_id requerido.")
    clean_conv_id = _validate_conversation_id(conversation_id)
    data = get_run_state(clean_conv_id)
    if data:
        if data.get("status") == "running" and run_process_alive(data):
            _kill_process_tree(data.get("pid"), grace_seconds=0.05)
        remove_run_state(clean_conv_id, data["run_id"])
    return {"cancelled": True}
