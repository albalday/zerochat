"""Herramientas de ZeroChat para un agente CLI por MCP stdio (M103-T9).

Una ejecución agy-cli pasa en `session/new` un servidor MCP que agy arranca como hijo suyo: este mismo zerochat.py con
ZEROCHAT_ACP_TOOLS en el entorno (el proyecto y lo que la ejecución decidió). No es una opción de la línea de órdenes ni
un servidor para otros clientes. Ofrece solo lo que agy no tiene: los servicios MCP del proyecto, el navegador de
ZeroChat, las herramientas del controlador si la ejecución lo es y render_chart, cuya tarjeta dibuja el gráfico en la
conversación. Cada llamada pasa por los permisos de ZeroChat: lo que las reglas no deciden no se ejecuta y devuelve
`awaitingApproval`, que la ejecución convierte en su pausa (needs_input); la llamada aprobada al reanudar se ejecuta
una vez.
"""

from __future__ import annotations

import json
import os
import sys
import threading
from pathlib import Path

from browser.config import PLAYWRIGHT_SERVER_ID
from core.environment import get_data_dir
from mcp.manager import GLOBAL_MCP_MANAGER
from run_mode.acp import ACP_METHOD_NOT_FOUND
from run_mode.state import RunSession, current_run_session, set_run_session
from security.context import project_context, set_default_project_dir
from security.controller import ACCESS_CONTROLLER
from security.rules import POLICY_ALLOW, POLICY_DENY
from server.tool_calls import execute_tool
from storage.db import get_project_environment
from tools.agents import CONTROLLER_TOOLS
from tools.browser_secret import PLAYWRIGHT_LOCAL_TOOLS
from tools.registry import CONTROLLER_TOOL_DEFINITIONS, LOCAL_TOOLS_DEFINITIONS

ACP_TOOLS_ENV = "ZEROCHAT_ACP_TOOLS"
# Nombre del servidor en session/new: agy llama a sus herramientas mcp_<servidor>_<herramienta>.
ACP_TOOLS_SERVER = "zerochat"
ACP_TOOLS_PREFIX = f"mcp_{ACP_TOOLS_SERVER}_"
CHART_TOOL = "render_chart"
CHART_TYPES = ("bar", "line", "pie", "doughnut")
# La misma definición que js/tools/builtin/render-chart.tool.js: la tarjeta de la interfaz la dibuja con estos argumentos.
CHART_TOOL_DEFINITION = {
    "name": CHART_TOOL,
    "description": "Show an interactive chart from numeric data in the user's conversation.",
    "inputSchema": {
        "type": "object",
        "properties": {
            "type": {"type": "string", "enum": list(CHART_TYPES)},
            "title": {"type": "string"},
            "description": {"type": "string", "description": "Short note on the data."},
            "labels": {"type": "array", "items": {"type": "string"}, "description": "Categories or X-axis labels."},
            "datasets": {"type": "array", "items": {"type": "object", "properties": {
                "label": {"type": "string"}, "data": {"type": "array", "items": {"type": "number"}}, "color": {"type": "string"}}}},
        },
        "required": ["type", "title", "labels", "datasets"],
    },
}


def acp_tools_server(project: str, *, controller: bool = False, own_id: str = "",
                     tool_security: dict | None = None, approved_call: tuple[str, dict] | None = None) -> dict:
    """La entrada de `mcpServers` de session/new: este zerochat.py como servidor MCP stdio del proyecto."""
    config = {"project": project, "controller": controller, "ownId": own_id, "toolSecurity": tool_security,
              "approvedCall": list(approved_call) if approved_call else None}
    env = [{"name": ACP_TOOLS_ENV, "value": json.dumps(config, ensure_ascii=False)},
           # El entorno de agy no lleva las variables de ZeroChat: el hijo necesita la misma carpeta de datos.
           {"name": "ZEROCHAT_DATA_DIR", "value": str(get_data_dir())}]
    return {"name": ACP_TOOLS_SERVER, "command": sys.executable, "args": [str(Path(__file__).resolve())], "env": env}


def acp_tool_name(name: str) -> str | None:
    """La herramienta de ZeroChat de una llamada de agy (mcp_zerochat_<herramienta>), o None si es suya."""
    return name[len(ACP_TOOLS_PREFIX):] if name.startswith(ACP_TOOLS_PREFIX) else None


def awaiting_approval_of(output) -> dict | None:
    """La llamada a la espera de la persona que devolvió este servidor, a partir de la salida que agy informa."""
    try:
        data = json.loads(output) if isinstance(output, str) else None
    except ValueError:
        return None
    return data if isinstance(data, dict) and data.get("awaitingApproval") is True else None


class AcpToolServer:
    """El servidor MCP stdio de una ejecución: su proyecto, sus permisos y la llamada aprobada al reanudar."""

    def __init__(self, config: dict, *, out=None):
        self.ctx = project_context()
        self.controller = config.get("controller") is True
        self.own_id = str(config.get("ownId") or "")
        self.out = out
        approved = config.get("approvedCall")
        self.approved = (approved[0], approved[1]) if isinstance(approved, list) and len(approved) == 2 else None
        self.lock = threading.Lock()
        self.write_lock = threading.Lock()
        self.environment = get_project_environment(self.ctx.key)
        servers = list(self.environment.get("mcpServers") or [])
        if self.environment.get("browser") == PLAYWRIGHT_SERVER_ID and PLAYWRIGHT_SERVER_ID not in servers:
            servers.append(PLAYWRIGHT_SERVER_ID)
        for server_id in servers:
            try:
                GLOBAL_MCP_MANAGER.start(server_id)
            except Exception as exc:  # noqa: BLE001 - un servicio que no arranca no deja sin las demás herramientas.
                sys.stderr.write(f"[acp-tools] {server_id}: {exc}\n")
        security = config.get("toolSecurity")
        if isinstance(security, dict):
            ACCESS_CONTROLLER.apply_session_overlay(security, self.ctx)
            self._apply_tool_decision(security.get("tool_decision"))
        # Como en cualquier ejecución desatendida, nada se autoriza solo: deciden las reglas guardadas y la persona.
        ACCESS_CONTROLLER.apply_session_overlay({"allowAll": False}, self.ctx)
        self.session = RunSession(
            conversation_id=self.own_id or None,
            controller=self.controller,
            tool_security=security if isinstance(security, dict) else None,
        )

    def _apply_tool_decision(self, tool_decision) -> None:
        if not isinstance(tool_decision, dict):
            return
        tool_name = tool_decision.get("toolName") or ""
        server_id = GLOBAL_MCP_MANAGER.server_of(tool_name) or ""
        ACCESS_CONTROLLER.apply_tool_decision(tool_decision, self.ctx, server_id=server_id)

    def _external_tools(self, enabled: dict, browser: str | None) -> list[dict]:
        tools = []
        for tool in GLOBAL_MCP_MANAGER.tools():
            meta = tool.get("metadata") or {}
            if meta.get("mcpServerId") == PLAYWRIGHT_SERVER_ID and browser != PLAYWRIGHT_SERVER_ID:
                continue
            if _is_tool_enabled(enabled, tool["name"], meta.get("enabledByDefault") is not False):
                tools.append({key: value for key, value in tool.items() if key != "metadata"})
        return tools

    def tools(self) -> list[dict]:
        enabled = self.environment.get("enabledTools") or {}
        browser = self.environment.get("browser")
        tools = [CHART_TOOL_DEFINITION] if _is_tool_enabled(enabled, CHART_TOOL) else []
        if browser == "browser_action" and _is_tool_enabled(enabled, "browser_action"):
            tools += [_mcp_definition(item) for item in LOCAL_TOOLS_DEFINITIONS if item["name"] == "browser_action"]
        elif browser == PLAYWRIGHT_SERVER_ID:
            tools += [_mcp_definition(item) for item in LOCAL_TOOLS_DEFINITIONS
                      if item["name"] in PLAYWRIGHT_LOCAL_TOOLS and _is_tool_enabled(enabled, item["name"])]
        if self.controller:
            tools += [_mcp_definition(item) for item in CONTROLLER_TOOL_DEFINITIONS
                      if _is_tool_enabled(enabled, item["name"])]
        return tools + self._external_tools(enabled, browser)

    def offered(self) -> set[str]:
        return {tool["name"] for tool in self.tools()}

    def call(self, name: str, args: dict) -> dict:
        if name not in self.offered():
            return _text_result(f"Tool '{name}' is not offered to this agent.", error=True)
        if name == CHART_TOOL:
            return _chart_result(args)
        server_id = GLOBAL_MCP_MANAGER.server_of(name) or ""
        origin = "external" if server_id else "local"
        if name not in CONTROLLER_TOOLS:
            blocked = self._gate(name, args, server_id)
            if blocked is not None:
                return blocked
        result, error, _ = execute_tool(origin, name, args, self.ctx, self.own_id)
        if error:
            return _text_result(str(error.get("message") or error), error=True)
        return result or _text_result("")

    def _gate(self, name: str, args: dict, server_id: str) -> dict | None:
        """El resultado que sustituye a la llamada si los permisos no la dejan pasar, o None si se ejecuta."""
        decision = ACCESS_CONTROLLER.evaluate_authorization(name, args, self.ctx, server_name=server_id or "mcp-proxy",
                                                            server_id=server_id)
        if decision.status == POLICY_ALLOW:
            return None
        if decision.status == POLICY_DENY:
            return _text_result(f"Permission denied by the project's rules: {decision.reason}", error=True)
        with self.lock:
            if self.approved == (name, args):
                self.approved = None
                return None
        pending = {"awaitingApproval": True, "toolName": name, "serverId": server_id, "arguments": args,
                   "ruleOffer": decision.rule_offer, "details": decision.details,
                   "note": "This tool needs the user's approval: the run pauses until they answer. Do not retry it."}
        return _text_result(json.dumps(pending, ensure_ascii=False))

    def handle(self, message: dict) -> dict | None:
        method, request_id = message.get("method"), message.get("id")
        if request_id is None:
            return None
        params = message.get("params") if isinstance(message.get("params"), dict) else {}
        if method == "initialize":
            result = {"protocolVersion": params.get("protocolVersion"), "capabilities": {"tools": {}},
                      "serverInfo": {"name": ACP_TOOLS_SERVER, "version": "1"}}
        elif method == "tools/list":
            result = {"tools": self.tools()}
        elif method == "tools/call":
            name, args = params.get("name"), params.get("arguments")
            result = self.call(str(name or ""), args if isinstance(args, dict) else {})
        else:
            return {"jsonrpc": "2.0", "id": request_id, "error": {"code": ACP_METHOD_NOT_FOUND, "message": f"{method} is not supported"}}
        return {"jsonrpc": "2.0", "id": request_id, "result": result}

    def reply(self, message: dict) -> None:
        try:
            response = self.handle(message)
        except Exception as exc:  # noqa: BLE001 - un fallo de una llamada se contesta; el servidor sigue.
            response = {"jsonrpc": "2.0", "id": message.get("id"), "error": {"code": -32603, "message": str(exc)}}
        if response is not None:
            stream = self.out if self.out is not None else sys.stdout
            with self.write_lock:
                stream.write(json.dumps(response, ensure_ascii=False) + "\n")
                stream.flush()

    def serve(self, stream) -> None:
        """Atiende las peticiones de agy hasta que cierra la entrada; cada tools/call en su hilo (check_agents espera)."""
        previous = current_run_session()
        set_run_session(self.session)
        workers = []
        try:
            for line in stream:
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(message, dict):
                    continue
                if message.get("method") == "tools/call":
                    worker = threading.Thread(target=self.reply, args=(message,), daemon=True)
                    worker.start()
                    workers.append(worker)
                else:
                    self.reply(message)
        finally:
            for worker in workers:
                worker.join()
            set_run_session(previous)


def _is_tool_enabled(enabled_tools: dict, name: str, default: bool = True) -> bool:
    if name in enabled_tools:
        return enabled_tools[name] is not False
    return default


def _mcp_definition(definition: dict) -> dict:
    return {"name": definition["name"], "description": definition.get("description", ""),
            "inputSchema": definition.get("inputSchema") or definition.get("parameters") or {"type": "object"}}


def _text_result(text: str, *, error: bool = False) -> dict:
    return {"content": [{"type": "text", "text": text}], "isError": error}


def _chart_result(args: dict) -> dict:
    """render_chart no dibuja aquí: la tarjeta de la conversación lo hace con sus argumentos. Solo los comprueba."""
    labels, datasets = args.get("labels"), args.get("datasets")
    if args.get("type") not in CHART_TYPES or not isinstance(labels, list) or not isinstance(datasets, list) or not datasets:
        return _text_result(f"render_chart needs type ({', '.join(CHART_TYPES)}), title, labels and datasets.", error=True)
    if not all(isinstance(item, dict) and isinstance(item.get("data"), list) for item in datasets):
        return _text_result("Each dataset needs a data list of numbers.", error=True)
    return _text_result(json.dumps({"success": True, "type": args["type"], "title": args.get("title") or "Chart"}))


def serve_acp_tools() -> None:
    """Punto de entrada del hijo que arranca agy: lee ZEROCHAT_ACP_TOOLS y sirve hasta que agy cierra."""
    out = sys.stdout
    # En MCP stdio stdout es el canal JSON-RPC: cualquier registro o print del backend va a stderr.
    sys.stdout = sys.stderr
    try:
        config = json.loads(os.environ.get(ACP_TOOLS_ENV) or "{}")
        set_default_project_dir(Path(config["project"]))
        AcpToolServer(config, out=out).serve(sys.stdin)
    finally:
        GLOBAL_MCP_MANAGER.close()
        sys.stdout = out
