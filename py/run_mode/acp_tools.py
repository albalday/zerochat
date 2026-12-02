"""Herramientas de ZeroChat para un agente CLI por MCP stdio (M103-T9).

Una ejecución con perfil CLI pasa en su configuración MCP un servidor que el agente arranca como hijo suyo: este mismo
zerochat.py con ZEROCHAT_ACP_TOOLS en el entorno (el proyecto y lo que la ejecución decidió). No es una opción de la
línea de órdenes ni un servidor para otros clientes. Ofrece solo lo que el agente no tiene: los servicios MCP del
proyecto, el navegador de ZeroChat, las herramientas del controlador si la ejecución lo es y render_chart, cuya tarjeta
dibuja el gráfico en la conversación. Cada llamada pasa por los permisos de ZeroChat: lo que las reglas no deciden no
se ejecuta y devuelve `awaitingApproval`, que la ejecución convierte en su pausa (needs_input); la llamada aprobada al
reanudar se ejecuta una vez.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from pathlib import Path

from browser.config import PLAYWRIGHT_SERVER_ID, set_active_browser_session
from core.environment import get_data_dir
from mcp.manager import GLOBAL_MCP_MANAGER, project_mcp_servers
from run_mode.acp import ACP_METHOD_NOT_FOUND
from run_mode.state import RunSession, current_run_session, set_run_session
from security.context import project_context, set_default_project_dir
from server.tool_calls import apply_run_security, call_tool
from storage.db import get_project_environment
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
                     tool_security: dict | None = None, browser_session: str | None = None) -> dict:
    """La entrada de `mcpServers` de session/new: este zerochat.py como servidor MCP stdio del proyecto."""
    config = {"project": project, "controller": controller, "ownId": own_id, "toolSecurity": tool_security,
              "browserSession": browser_session}
    env = [{"name": ACP_TOOLS_ENV, "value": json.dumps(config, ensure_ascii=False)},
           # El entorno de agy no lleva las variables de ZeroChat: el hijo necesita la misma carpeta de datos.
           {"name": "ZEROCHAT_DATA_DIR", "value": str(get_data_dir())}]
    return {"name": ACP_TOOLS_SERVER, "command": sys.executable, "args": [str(Path(__file__).resolve())], "env": env}


def acp_tool_name(name: str) -> str | None:
    """La herramienta de ZeroChat de una llamada de agy (mcp_zerochat_<herramienta>), o None si es suya."""
    return name[len(ACP_TOOLS_PREFIX):] if name.startswith(ACP_TOOLS_PREFIX) else None


def mcp_servers_map(mcp_servers: list[dict] | None) -> dict[str, dict]:
    """Convierte la lista de servidores MCP (`name`, `command`, `args`, `env`) al mapa `{nombre: config}`."""
    servers: dict[str, dict] = {}
    for server in mcp_servers or []:
        name = str(server.get("name") or "").strip()
        command = server.get("command")
        if not name or not isinstance(command, str) or not command:
            continue
        entry: dict = {"command": command, "args": [str(arg) for arg in server.get("args") or []]}
        env_map = {str(item["name"]): str(item["value"]) for item in server.get("env") or []
                   if isinstance(item, dict) and item.get("name")}
        if env_map:
            entry["env"] = env_map
        servers[name] = entry
    return servers


def format_mcp_step_name(server: str, tool: str) -> str:
    """Normaliza el nombre de paso de una herramienta MCP: las de ZeroChat llevan `ACP_TOOLS_PREFIX`."""
    if server == ACP_TOOLS_SERVER:
        return f"{ACP_TOOLS_PREFIX}{tool}"
    return f"{server}_{tool}" if server else tool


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
        self.write_lock = threading.Lock()
        browser_session = config.get("browserSession")
        if isinstance(browser_session, str) and browser_session:
            set_active_browser_session(self.ctx.key, browser_session)
        self.environment = get_project_environment(self.ctx.key)
        for server_id in GLOBAL_MCP_MANAGER.enable_lazy_servers(project_mcp_servers(self.environment)):
            try:
                GLOBAL_MCP_MANAGER.start(server_id)
            except Exception as exc:  # noqa: BLE001 - un servicio que no arranca no deja sin las demás herramientas.
                sys.stderr.write(f"[acp-tools] {server_id}: {exc}\n")
        security = config.get("toolSecurity")
        apply_run_security(security, self.ctx)
        # Mismo criterio que en la interfaz y el resto de ejecuciones desatendidas: rigen las reglas del proyecto
        # (incluido su allowAll) y lo que no deciden pausa la ejecución hasta que la persona responda.
        self.session = RunSession(
            conversation_id=self.own_id or None,
            controller=self.controller,
            tool_security=security if isinstance(security, dict) else None,
            browser_session=browser_session if isinstance(browser_session, str) and browser_session else None,
            persist_state=False,
        )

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
        result, error, _ = call_tool(
            {"name": name, "arguments": args, "_meta": {"zerochatConversationId": self.own_id}},
            self.ctx,
        )
        if error:
            return _text_result(str(error.get("message") or error), error=True)
        if isinstance(result, dict) and result.get("awaitingApproval") is True:
            pending = {**result, "note": "This tool needs the user's approval: the run pauses until they answer. Do not retry it."}
            return _text_result(json.dumps(pending, ensure_ascii=False))
        if isinstance(result, dict):
            return {"content": result.get("content", []), "isError": bool(result.get("isError"))}
        return _text_result("")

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
                    workers = [w for w in workers if w.is_alive()]
                    worker = threading.Thread(target=self.reply, args=(message,), daemon=True)
                    worker.start()
                    workers.append(worker)
                else:
                    self.reply(message)
        finally:
            deadline = time.monotonic() + 2.0
            for worker in workers:
                worker.join(timeout=max(0.0, deadline - time.monotonic()))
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
