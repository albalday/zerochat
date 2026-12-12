"""Navegador de Playwright MCP: la configuración de cada proyecto, el proyecto en uso y los argumentos de arranque."""

from __future__ import annotations

import hashlib
import os
import random
import re
import shutil
import sqlite3
import sys
from pathlib import Path

from browser.options import BROWSER_CONFIG_DEFAULTS, sets_user_agent, validate_user_agent
from core.environment import get_data_dir
from core.logging import log_event
from storage.db import delete_secret, get_project_environment, get_secret, get_setting, save_secret, set_setting


LAST_FRONTEND_USER_AGENT_KEY = "browser:last_user_agent"
BROWSER_EXTENSION_TOKEN_KEY = "browser:extension_token"  # noqa: S105 - nombre de fila en la tabla secrets
# Identificador de la extensión de Playwright en la tienda de Chrome, que también usa Edge.
PLAYWRIGHT_SERVER_ID = "playwright"
PLAYWRIGHT_EXTENSION_ID = "mmlmfjhmonkocbjadbfplnigmagldckm"
# Sesiones nombradas de Playwright en modo propio: carpeta persistente por proyecto, motor y nombre.
BROWSER_SESSION_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
MAX_BROWSER_SESSIONS_PER_PROJECT = 32
ACTIVE_BROWSER_SESSION: tuple[str, str] | None = None


def validate_browser_session_name(name: str) -> str:
    """Valida el nombre de una sesión nombrada de Playwright."""
    if not isinstance(name, str) or not BROWSER_SESSION_NAME_RE.fullmatch(name):
        raise ValueError("browserSession debe tener 1-64 caracteres (letras, dígitos, '-' o '_').")
    return name


def project_browser_sessions_dir(project_key: str, *, services_root: Path | None = None) -> Path:
    """Carpeta raíz de todas las sesiones nombradas de Playwright de un proyecto."""
    project_hash = hashlib.sha256(project_key.encode("utf-8")).hexdigest()[:24]
    root = services_root if services_root is not None else get_data_dir() / "services"
    return root / PLAYWRIGHT_SERVER_ID / "sessions" / project_hash


def browser_session_dir(project_key: str, engine: str, name: str, *, services_root: Path | None = None) -> Path:
    """Carpeta persistente (--user-data-dir) de una sesión nombrada, aislada por proyecto y motor."""
    clean_name = validate_browser_session_name(name)
    return project_browser_sessions_dir(project_key, services_root=services_root) / engine / clean_name


def relocate_project_browser_sessions(from_key: str, to_key: str, *, services_root: Path | None = None) -> bool:
    """Renombra la carpeta de sesiones nombradas de Playwright al reasignar un proyecto. True si se movió."""
    src = project_browser_sessions_dir(from_key, services_root=services_root)
    if not src.exists():
        return False
    dst = project_browser_sessions_dir(to_key, services_root=services_root)
    if src == dst:
        return False
    if dst.exists():
        raise ValueError("El directorio destino ya tiene sesiones de navegador guardadas en ZeroChat.")
    src.rename(dst)
    return True


def delete_project_browser_sessions(project_key: str, *, services_root: Path | None = None) -> bool:
    """Elimina la carpeta de sesiones nombradas de Playwright de un proyecto. True si existía."""
    target = project_browser_sessions_dir(project_key, services_root=services_root)
    if not target.exists():
        return False
    shutil.rmtree(target)
    return True


def ensure_browser_session_dir(session_path: Path) -> None:
    """Crea la jerarquía privada (0700) de una sesión nombrada de Playwright."""
    # sessions/ -> <project_hash>/ -> <engine>/ -> <name>/
    for directory in (session_path.parent.parent.parent, session_path.parent.parent, session_path.parent, session_path):
        directory.mkdir(parents=True, exist_ok=True)
        if os.name != "nt":
            directory.chmod(0o700)


def active_browser_session() -> tuple[str, str] | None:
    """Sesión nombrada activa (project_key, name) en este proceso, o None si corre en modo aislado."""
    return ACTIVE_BROWSER_SESSION


def set_active_browser_session(project_key: str | None, name: str | None) -> None:
    """Fija la sesión nombrada activa para Playwright MCP en este proceso (None vuelve a --isolated)."""
    global ACTIVE_BROWSER_SESSION
    if not project_key or not name:
        ACTIVE_BROWSER_SESSION = None
        return
    ACTIVE_BROWSER_SESSION = (project_key, validate_browser_session_name(name))
# Token que muestra la extensión: con él la conexión no pide aceptarla en el navegador. Es de solo
# escritura, como los secretos MCP: ningún método lo devuelve, solo si está guardado.
_EXTENSION_TOKEN = re.compile(r"[A-Za-z0-9_-]{1,256}")
MODERN_USER_AGENTS = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0",
)
# User-Agent por defecto de las salidas web y de los motores propios hasta que el frontend fija el suyo.
DEFAULT_USER_AGENT = MODERN_USER_AGENTS[0]


# Un proceso tiene un solo Playwright MCP, que usa el navegador del proyecto de quien lo arranca o lo usa
# (browser_project_changes), y recuerda con qué configuración arrancó para saber si hay que reiniciarlo.
BROWSER_PROJECT: str | None = None
LAUNCHED_BROWSER_CONFIG: dict | None = None


def load_browser_config(project_key: str | None) -> dict:
    """Configuración del navegador del proyecto; sin proyecto, o si su entorno no se puede leer, la de por defecto."""
    if not project_key:
        return dict(BROWSER_CONFIG_DEFAULTS)
    try:
        return get_project_environment(project_key)["browserConfig"]
    except (OSError, RuntimeError, ValueError, sqlite3.Error) as err:
        log_event(f"[zerochat] No se pudo leer el navegador del proyecto, se usa el de por defecto: {err}", level="warning")
        return dict(BROWSER_CONFIG_DEFAULTS)


def set_browser_project(project_key: str | None) -> None:
    """Fija el proyecto cuyo navegador usará Playwright MCP en este proceso al arrancar."""
    global BROWSER_PROJECT
    BROWSER_PROJECT = project_key


def launched_browser_config() -> dict:
    """La configuración con la que arrancó Playwright MCP o, si aún no arrancó, la del proyecto en uso."""
    return LAUNCHED_BROWSER_CONFIG or load_browser_config(BROWSER_PROJECT)


def browser_project_changes(project_key: str) -> bool:
    """Pasa Playwright MCP al proyecto `project_key` y suelta la sesión nombrada de otro proyecto. True si arrancó
    con otro navegador o con esa sesión, y hay que reiniciarlo para que use el del proyecto."""
    set_browser_project(project_key)
    session = active_browser_session()
    foreign_session = session is not None and session[0] != project_key
    if foreign_session:
        set_active_browser_session(None, None)
    return foreign_session or (LAUNCHED_BROWSER_CONFIG is not None
                               and LAUNCHED_BROWSER_CONFIG != load_browser_config(project_key))


def extension_token_configured() -> bool:
    return bool(get_secret(BROWSER_EXTENSION_TOKEN_KEY))


def save_extension_token(token) -> bool:
    """Guarda el token de la extensión (o lo borra con None); devuelve si queda guardado."""
    if token is None:
        delete_secret(BROWSER_EXTENSION_TOKEN_KEY)
        return False
    if not isinstance(token, str) or not _EXTENSION_TOKEN.fullmatch(token):
        raise ValueError("token debe tener de 1 a 256 letras, cifras, guiones o guiones bajos, o ser null")
    save_secret(BROWSER_EXTENSION_TOKEN_KEY, token)
    return True


def chromium_install() -> tuple[str, Path] | None:
    """Chromium del sistema: ejecutable y carpeta de datos del usuario, o None si no está."""
    if sys.platform == "darwin":
        executable = "/Applications/Chromium.app/Contents/MacOS/Chromium"
        data_dir = Path.home() / "Library" / "Application Support" / "Chromium"
    elif sys.platform.startswith("win"):
        local = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
        executable = str(local / "Chromium" / "Application" / "chrome.exe")
        data_dir = local / "Chromium" / "User Data"
    else:
        executable = shutil.which("chromium") or shutil.which("chromium-browser") or ""
        # El Chromium de snap guarda el perfil dentro de su confinamiento.
        snap = os.path.realpath(executable).startswith("/snap/")
        data_dir = Path.home() / ("snap/chromium/common/chromium" if snap else ".config/chromium")
    return (executable, data_dir) if executable and os.path.isfile(executable) else None


def _require_chromium_install() -> tuple[str, Path]:
    install = chromium_install()
    if not install:
        raise RuntimeError("No se encuentra Chromium en el sistema: elige otro navegador en Ajustes › MCP › Playwright.")
    return install


def playwright_launch_args(
    config: dict,
    user_agent: str | None = None,
    session: tuple[str, str] | None = None,
) -> list[str]:
    """Argumentos de Playwright MCP para la configuración del navegador y la sesión nombrada opcional."""
    if config["mode"] == "user":
        # La extensión maneja el navegador abierto del usuario: siempre con ventana y con su propio perfil.
        if config["userBrowser"] != "chromium":
            return ["--extension", f"--browser={config['userBrowser']}"]
        # Chromium no es un canal de Playwright: se da su ejecutable y su perfil, con el canal chrome
        # para que no lo lance sin sandbox si no está abierto.
        executable, data_dir = _require_chromium_install()
        return ["--extension", "--browser=chrome", f"--executable-path={executable}", f"--user-data-dir={data_dir}"]
    engine = config["engine"]
    if session is not None:
        session_flag = f"--user-data-dir={browser_session_dir(session[0], engine, session[1])}"
    else:
        session_flag = "--isolated"
    if engine == "system-chromium":
        executable, _ = _require_chromium_install()
        args = ["--browser=chrome", session_flag, f"--executable-path={executable}"]
    else:
        args = [f"--browser={engine}", session_flag]
    if user_agent and sets_user_agent(config):
        args.append(f"--user-agent={user_agent}")
    if config["headless"]:
        args.append("--headless")
    return args


def playwright_launch_env(config: dict) -> dict[str, str]:
    """Entorno de Playwright MCP: el token de la extensión, que no aparece en la línea de órdenes ni en el log."""
    token = get_secret(BROWSER_EXTENSION_TOKEN_KEY) if config["mode"] == "user" else None
    return {"PLAYWRIGHT_MCP_EXTENSION_TOKEN": token} if token else {}


def has_graphical_display() -> bool:
    """Indica si el proceso dispone de sesión gráfica para abrir una ventana del navegador."""
    return sys.platform != "linux" or bool(os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))


def _playwright_launch(service_user_agent: str | None = None) -> tuple[list[str], dict[str, str]]:
    """Argumentos y entorno de Playwright MCP según el navegador del proyecto en uso y la sesión nombrada activa."""
    global LAUNCHED_BROWSER_CONFIG
    config = load_browser_config(BROWSER_PROJECT)
    LAUNCHED_BROWSER_CONFIG = config
    effective_ua = resolve_playwright_user_agent(config, service_user_agent)
    session = active_browser_session()
    if config["mode"] == "own" and session is not None:
        ensure_browser_session_dir(browser_session_dir(session[0], config["engine"], session[1]))
    if config["mode"] == "own" and not config["headless"] and not has_graphical_display():
        log_event(
            "Aviso: Playwright MCP arrancado con «Mostrar la ventana» sin DISPLAY ni WAYLAND_DISPLAY; funcionará en modo headless.",
            level="warning",
        )
    return playwright_launch_args(config, effective_ua, session), playwright_launch_env(config)


# User-Agent que usan los motores propios de Playwright; lo fija el servidor con el User-Agent
# activo de las salidas web (web/fetch) para que ambos compartan el mismo fingerprint.
SERVICE_USER_AGENT: str | None = DEFAULT_USER_AGENT
_FRONTEND_USER_AGENT_CAPTURED: bool = False


def set_service_user_agent(user_agent: str | None, *, from_frontend: bool = False) -> None:
    global SERVICE_USER_AGENT, _FRONTEND_USER_AGENT_CAPTURED
    SERVICE_USER_AGENT = user_agent
    _FRONTEND_USER_AGENT_CAPTURED = from_frontend


def load_last_frontend_user_agent() -> str | None:
    """Último User-Agent real capturado del navegador y guardado en SQLite, o None si no hay."""
    try:
        stored = get_setting(LAST_FRONTEND_USER_AGENT_KEY)
    except (OSError, ValueError, TypeError, sqlite3.Error):
        return None
    try:
        return validate_user_agent(stored) or None
    except ValueError:
        return None


def save_last_frontend_user_agent(user_agent: str) -> None:
    """Persiste en SQLite el User-Agent real del navegador para reutilizarlo en ejecuciones desatendidas."""
    try:
        cleaned = validate_user_agent(user_agent)
        if cleaned:
            set_setting(LAST_FRONTEND_USER_AGENT_KEY, cleaned)
    except (OSError, ValueError, TypeError, sqlite3.Error):
        return


def resolve_playwright_user_agent(config: dict, service_user_agent: str | None = None) -> str | None:
    """User-Agent efectivo para un arranque de Playwright en modo propio según userAgentMode."""
    mode = config.get("userAgentMode", "auto")
    if mode == "custom":
        custom = config.get("userAgent", "").strip()
        if custom:
            return custom
    if mode == "rotate":
        candidates: list[str] = []
        for candidate in (load_last_frontend_user_agent(), *MODERN_USER_AGENTS, service_user_agent):
            if isinstance(candidate, str) and candidate.strip() and candidate not in candidates:
                candidates.append(candidate)
        return random.choice(candidates) if candidates else service_user_agent  # noqa: S311 - rotación de fingerprint, no criptografía
    if _FRONTEND_USER_AGENT_CAPTURED and service_user_agent:
        return service_user_agent
    return load_last_frontend_user_agent() or service_user_agent


# Argumentos y entorno que añade ZeroChat al arrancar un servicio gestionado,
# calculados en cada arranque.
SERVICE_LAUNCH = {PLAYWRIGHT_SERVER_ID: lambda: _playwright_launch(SERVICE_USER_AGENT)}
