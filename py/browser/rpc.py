"""Métodos JSON-RPC del navegador de Playwright MCP para todos los proyectos: token de la extensión y motores propios."""

from __future__ import annotations

import subprocess

from browser.config import save_extension_token
from browser.engines import BROWSER_ENGINES
from core.rpc import INVALID_PARAMS, RpcOutcome, dispatch_table, rpc_error, rpc_result


def _engines_list(params: dict) -> RpcOutcome:
    engines_only = params.get("engines_only", False)
    if not isinstance(engines_only, bool):
        raise ValueError("engines_only debe ser un booleano")
    return rpc_result(BROWSER_ENGINES.list(engines_only=engines_only))


BROWSER_METHODS = {
    "zerochat/browser/extension_token/set": lambda params: rpc_result({"extensionTokenConfigured": save_extension_token(params.get("token"))}),
    "zerochat/browser/engines/list": _engines_list,
    "zerochat/browser/engines/install": lambda params: rpc_result(BROWSER_ENGINES.install(params.get("engine"))),
    "zerochat/browser/engines/remove": lambda params: rpc_result(BROWSER_ENGINES.remove(params.get("engine"))),
}


def dispatch_browser(method: str, params: dict) -> RpcOutcome:
    try:
        return dispatch_table(BROWSER_METHODS, method, params)
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as exc:
        return rpc_error(INVALID_PARAMS, str(exc))
