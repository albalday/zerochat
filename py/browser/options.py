"""Configuración del navegador de Playwright MCP de un proyecto: valores admitidos y validación, sin SQLite, para
que el entorno del proyecto (storage/db.py) la valide como sus demás campos."""

from __future__ import annotations


# Modo propio: un motor de Playwright o canal del sistema en memoria (--isolated), sin datos guardados al cerrar.
# Modo del usuario: su Chrome, Edge o Chromium mediante la extensión de Playwright (--extension).
BROWSER_MODES = ("own", "user")
OWN_BROWSER_ENGINES = ("chromium", "firefox", "webkit")
OWN_SYSTEM_ENGINES = ("chrome", "msedge", "system-chromium")
ALL_OWN_ENGINES = (*OWN_BROWSER_ENGINES, *OWN_SYSTEM_ENGINES)
USER_BROWSERS = ("chrome", "msedge", "chromium")
USER_AGENT_MODES = ("auto", "rotate", "custom")
USER_AGENT_MAX_LEN = 512
BROWSER_CONFIG_DEFAULTS = {
    "mode": "own",
    "engine": "chromium",
    "userBrowser": "chrome",
    "headless": True,
    "userAgentMode": "auto",
    "userAgent": "",
}
_BROWSER_CONFIG_CHOICES = {
    "mode": BROWSER_MODES,
    "engine": ALL_OWN_ENGINES,
    "userBrowser": USER_BROWSERS,
    "userAgentMode": USER_AGENT_MODES,
}


def sets_user_agent(config: dict) -> bool:
    """Solo los motores de Playwright llevan el User-Agent de ZeroChat: los navegadores instalados y el
    del usuario son navegadores reales y actualizados que envían el suyo."""
    return config["mode"] == "own" and config["engine"] in OWN_BROWSER_ENGINES


def validate_user_agent(value) -> str:
    if not isinstance(value, str):
        raise ValueError("userAgent debe ser una cadena")
    if len(value) > USER_AGENT_MAX_LEN or any(ch in value for ch in ("\r", "\n", "\x00")):
        raise ValueError(f"userAgent debe tener hasta {USER_AGENT_MAX_LEN} caracteres sin saltos de línea")
    return value.strip()


def validate_browser_config(raw) -> dict:
    """Devuelve la configuración completa o lanza ValueError; los campos que faltan toman su valor por defecto."""
    if not isinstance(raw, dict):
        raise ValueError("browserConfig debe ser un objeto")
    unknown = sorted(set(raw) - set(BROWSER_CONFIG_DEFAULTS))
    if unknown:
        raise ValueError(f"Campos desconocidos en browserConfig: {', '.join(unknown)}")
    config = {**BROWSER_CONFIG_DEFAULTS, **raw}
    for key, choices in _BROWSER_CONFIG_CHOICES.items():
        if config[key] not in choices:
            raise ValueError(f"{key} debe ser uno de: {', '.join(choices)}")
    if not isinstance(config["headless"], bool):
        raise ValueError("headless debe ser un booleano")
    config["userAgent"] = validate_user_agent(config["userAgent"])
    if sets_user_agent(config) and config["userAgentMode"] == "custom" and not config["userAgent"]:
        raise ValueError("userAgent es obligatorio cuando userAgentMode es custom")
    return config
