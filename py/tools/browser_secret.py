"""Herramientas locales complementarias de Playwright MCP: secretos y sesiones nombradas por proyecto."""

from __future__ import annotations

import json

from browser.config import (
    MAX_BROWSER_SESSIONS_PER_PROJECT,
    PLAYWRIGHT_SERVER_ID,
    active_browser_session,
    browser_session_dir,
    ensure_browser_session_dir,
    load_browser_config,
    set_active_browser_session,
    validate_browser_session_name,
)
from mcp.manager import GLOBAL_MCP_MANAGER, public_tool_name
from security.context import SecurityContext
from storage.db import get_project_secret
from tools.common import _tool_error


PLAYWRIGHT_LOCAL_TOOLS = frozenset({"browser_fill_secret", "browser_session"})


def _mcp_call_failed(tool_name: str, arguments: dict) -> bool:
    result = GLOBAL_MCP_MANAGER.call(public_tool_name(PLAYWRIGHT_SERVER_ID, tool_name), arguments)
    return bool(isinstance(result, dict) and result.get("isError"))


def _fill_input_secret(secret_value: str, ref: str, element: str, submit: bool) -> str | None:
    clean_ref = ref.strip() if isinstance(ref, str) else ""
    if not clean_ref:
        return "Se requiere un 'ref' no vacío."
    label = element.strip() if isinstance(element, str) and element.strip() else "input field"
    if _mcp_call_failed("browser_type", {
        "element": label,
        "target": clean_ref,
        "text": secret_value,
        "submit": bool(submit),
    }):
        return "Playwright no pudo rellenar el campo del secreto: comprueba la referencia y vuelve a intentarlo."
    return None


def browser_fill_secret(
    secret: str,
    ref: str,
    element: str = "",
    submit: bool = False,
    ctx: SecurityContext | None = None,
) -> str:
    """Introduce un secreto guardado del proyecto en un campo input de Playwright MCP."""
    if ctx is None:
        return _tool_error("Se requiere contexto de proyecto para leer secretos.")
    try:
        secret_value = get_project_secret(ctx.key, secret)
    except ValueError as exc:
        return _tool_error(str(exc))
    if secret_value is None:
        return _tool_error(f"El secreto '{secret}' no está guardado en este proyecto.")
    try:
        err = _fill_input_secret(secret_value, ref, element, submit)
    except Exception:
        return _tool_error("Error ejecutando Playwright MCP al rellenar el secreto.")
    if err:
        return _tool_error(err)
    return json.dumps({"success": True, "secret": secret})


def browser_session(name: str | None = None, ctx: SecurityContext | None = None) -> str:
    """Selecciona una sesión persistente nombrada de Playwright (--user-data-dir) o vuelve a modo aislado (name vacío)."""
    if ctx is None:
        return _tool_error("Project context is required to switch browser session.")
    config = load_browser_config()
    if config["mode"] == "user":
        return json.dumps({
            "success": True,
            "mode": "user",
            "session": None,
            "restarted": False,
            "note": "Using your own browser (extension): sessions already persist in your browser profile.",
        })
    clean_name: str | None = None
    if name is not None and name != "":
        try:
            clean_name = validate_browser_session_name(name)
        except ValueError:
            return _tool_error("Session name must be 1-64 characters of letters, digits, '-' or '_'.")
        target_dir = browser_session_dir(ctx.key, config["engine"], clean_name, services_root=GLOBAL_MCP_MANAGER.services_root)
        if not target_dir.exists() and target_dir.parent.is_dir():
            existing = sum(1 for item in target_dir.parent.iterdir() if item.is_dir())
            if existing >= MAX_BROWSER_SESSIONS_PER_PROJECT:
                return _tool_error(f"Project reached the maximum of {MAX_BROWSER_SESSIONS_PER_PROJECT} named browser sessions.")
        ensure_browser_session_dir(target_dir)
    desired = (ctx.key, clean_name) if clean_name is not None else None
    if active_browser_session() == desired:
        return json.dumps({"success": True, "session": clean_name, "restarted": False})
    previous = active_browser_session()
    set_active_browser_session(ctx.key, clean_name) if clean_name is not None else set_active_browser_session(None, None)
    try:
        restarted, err = GLOBAL_MCP_MANAGER.restart_if_running(PLAYWRIGHT_SERVER_ID)
    except Exception:
        set_active_browser_session(previous[0], previous[1]) if previous else set_active_browser_session(None, None)
        return _tool_error("Error restarting Playwright MCP for the requested browser session.")
    if err:
        set_active_browser_session(previous[0], previous[1]) if previous else set_active_browser_session(None, None)
        return _tool_error(f"Could not start Playwright with browser session '{clean_name or 'isolated'}': {err}")
    return json.dumps({"success": True, "session": clean_name, "restarted": restarted})
