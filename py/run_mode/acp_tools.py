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

from browser.config import PLAYWRIGHT_SERVER_ID, set_active_browser_session, set_browser_project
from core.environment import get_data_dir, get_termux_prefix, get_user_home, is_termux_environment, with_user_local_bin
from core.process import zerochat_child_command
from mcp.manager import GLOBAL_MCP_MANAGER, project_mcp_servers
from run_mode.acp import ACP_METHOD_NOT_FOUND, ACP_TOOLS_PREFIX, ACP_TOOLS_SERVER
from run_mode.state import RunSession, current_run_session, set_run_session
from security.context import project_context, set_default_project_dir
from server.tool_calls import apply_run_security, call_tool
from storage.db import get_project_environment
from tools.browser_secret import PLAYWRIGHT_LOCAL_TOOLS
from tools.knowledge import KNOWLEDGE_TOOLS, active_knowledge_branches, format_knowledge_branch
from tools.registry import CONTROLLER_TOOL_DEFINITIONS, LOCAL_TOOLS_DEFINITIONS

ACP_TOOLS_ENV = "ZEROCHAT_ACP_TOOLS"
ACP_SHELL_TOOLS = ("run_command", "check_command")
_ANDROID_LINKERS_64 = ("/system/bin/linker64", "/apex/com.android.runtime/bin/linker64")
_ANDROID_LINKERS_32 = ("/system/bin/linker",)
_TERMUX_PASSTHROUGH_ENV = ("TERMUX_VERSION", "ANDROID_ROOT", "ANDROID_DATA")
CHART_TOOL = "render_chart"
CHART_TYPES = ("bar", "line", "pie", "doughnut")
ASK_USER_TOOL = "ask_user"
ASK_USER_MIN_OPTIONS = 2
ASK_USER_MAX_OPTIONS = 4
ASK_USER_MAX_QUESTION_CHARS = 500
ASK_USER_MAX_LABEL_CHARS = 120
ASK_USER_MAX_DESCRIPTION_CHARS = 300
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
            "datasets": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "label": {"type": "string"},
                        "data": {"type": "array", "items": {"type": "number"}},
                        "color": {"type": "string"},
                    },
                    "required": ["label", "data"],
                },
                "description": "Series; one value per label.",
            },
        },
        "required": ["type", "title", "labels", "datasets"],
    },
}
# La misma definición que js/tools/builtin/ask-user.tool.js: la tarjeta de la conversación dibuja los botones y cede el turno.
ASK_USER_TOOL_DEFINITION = {
    "name": ASK_USER_TOOL,
    "description": (
        "Ask a multiple-choice question and end your turn; the pick arrives as the next user message. "
        "Use only when blocked on a decision that is the user's (approve a plan, pick between incompatible options). "
        "Not for permission to go on, answers you can find, or open questions."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "question": {"type": "string", "description": "Clear, specific question ending in ?"},
            "options": {
                "type": "array",
                "minItems": ASK_USER_MIN_OPTIONS,
                "maxItems": ASK_USER_MAX_OPTIONS,
                "description": f"{ASK_USER_MIN_OPTIONS}-{ASK_USER_MAX_OPTIONS} exclusive choices; the user may type another answer.",
                "items": {
                    "type": "object",
                    "properties": {
                        "label": {"type": "string", "description": "1-6 words; sent as the reply."},
                        "description": {"type": "string", "description": "Optional one-line consequence."},
                    },
                    "required": ["label"],
                },
            },
        },
        "required": ["question", "options"],
    },
}


def _is_elf_file(path: Path) -> bool:
    try:
        with open(path, "rb") as handle:
            return handle.read(4) == b"\x7fELF"
    except OSError:
        return False


def _termux_system_linker(executable: str) -> str | None:
    """En Termux (Google Play), Go no puede hacer execve directo en /data/data/...: el enlazador del sistema carga el ELF."""
    if not is_termux_environment():
        return None
    try:
        real = Path(executable).resolve()
    except OSError:
        return None
    if not str(real).startswith("/data/") or not _is_elf_file(real):
        return None
    candidates = _ANDROID_LINKERS_64 if sys.maxsize > 2**32 else _ANDROID_LINKERS_32
    return next((candidate for candidate in candidates if Path(candidate).is_file()), None)


def _termux_bionic_env(executable: str) -> list[dict[str, str]]:
    """Entorno Bionic de Termux para el servidor MCP hijo, inmune a wrappers glibc que borran LD_PRELOAD/LD_LIBRARY_PATH."""
    prefix = get_termux_prefix()
    if not prefix:
        return []
    lib_dir = f"{prefix}/lib"
    preload = f"{lib_dir}/libtermux-exec.so"
    raw_preload = os.environ.get("LD_PRELOAD", "")
    if Path(preload).is_file() and preload not in raw_preload.replace(" ", ":").split(":"):
        raw_preload = f"{preload}:{raw_preload}" if raw_preload else preload
    old_libs = [p for p in os.environ.get("LD_LIBRARY_PATH", "").split(":") if p and "/glibc" not in p and p != lib_dir]
    values: dict[str, str] = {
        "PREFIX": prefix,
        "HOME": str(get_user_home()),
        "TMPDIR": os.environ.get("TMPDIR") or str(Path(prefix) / "tmp"),
        "LD_LIBRARY_PATH": ":".join([lib_dir, *old_libs]),
        "PATH": with_user_local_bin(os.environ.get("PATH")),
        "TERMUX_EXEC__PROC_SELF_EXE": executable,
    }
    if raw_preload:
        values["LD_PRELOAD"] = raw_preload
    for key in _TERMUX_PASSTHROUGH_ENV:
        if os.environ.get(key):
            values[key] = os.environ[key]
    return [{"name": key, "value": value} for key, value in values.items()]


def acp_tools_server(project: str, *, controller: bool = False, own_id: str = "",
                     tool_security: dict | None = None, browser_session: str | None = None,
                     shell_tools: bool = False) -> dict:
    """La entrada de `mcpServers` de session/new: este zerochat.py como servidor MCP stdio del proyecto."""
    config = {"project": project, "controller": controller, "ownId": own_id, "toolSecurity": tool_security,
              "browserSession": browser_session, **({"shellTools": True} if shell_tools else {})}
    command, *args = zerochat_child_command()
    raw_executable = command
    linker = _termux_system_linker(command)
    if linker:
        args = [command, *args]
        command = linker
    env = [{"name": ACP_TOOLS_ENV, "value": json.dumps(config, ensure_ascii=False)},
           # El entorno de agy no lleva las variables de ZeroChat: el hijo necesita la misma carpeta de datos.
           {"name": "ZEROCHAT_DATA_DIR", "value": str(get_data_dir())},
           *_termux_bionic_env(raw_executable)]
    return {"name": ACP_TOOLS_SERVER, "command": command, "args": args, "env": env}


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


def _parse_marker(output, key: str) -> dict | None:
    """El marcador JSON `key` de la salida de un paso, que todos los adaptadores dan como texto en rawOutput."""
    try:
        data = json.loads(output) if isinstance(output, str) else None
    except ValueError:
        return None
    return data if isinstance(data, dict) and data.get(key) is True else None


def awaiting_approval_of(output) -> dict | None:
    """La llamada a la espera de la persona que devolvió este servidor, a partir de la salida que el agente informa."""
    return _parse_marker(output, "awaitingApproval")


def ask_user_of(output) -> dict | None:
    """La pregunta ask_user que devolvió este servidor para ceder el turno a la persona."""
    data = _parse_marker(output, "askUser")
    if data is None or not isinstance(data.get("question"), str) or not isinstance(data.get("options"), list):
        return None
    return data


class AcpToolServer:
    """El servidor MCP stdio de una ejecución: su proyecto, sus permisos y la llamada aprobada al reanudar."""

    def __init__(self, config: dict, *, out=None):
        self.ctx = project_context()
        self.controller = config.get("controller") is True
        self.shell_tools = config.get("shellTools") is True
        self.own_id = str(config.get("ownId") or "")
        self.out = out
        self.write_lock = threading.Lock()
        set_browser_project(self.ctx.key)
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

    def _external_tools(self, enabled: dict, servers: list[str]) -> list[dict]:
        tools = []
        for tool in GLOBAL_MCP_MANAGER.tools():
            meta = tool.get("metadata") or {}
            if meta.get("mcpServerId") == PLAYWRIGHT_SERVER_ID and PLAYWRIGHT_SERVER_ID not in servers:
                continue
            if _is_tool_enabled(enabled, tool["name"], meta.get("enabledByDefault") is not False):
                tools.append({key: value for key, value in tool.items() if key != "metadata"})
        return tools

    def _shell_tool_definitions(self, enabled: dict) -> list[dict]:
        if not self.shell_tools:
            return []
        return [_mcp_definition(item) for item in LOCAL_TOOLS_DEFINITIONS
                if item["name"] in ACP_SHELL_TOOLS and _is_tool_enabled(enabled, item["name"])]

    def tools(self) -> list[dict]:
        enabled = self.environment.get("enabledTools") or {}
        servers = project_mcp_servers(self.environment)
        tools = [CHART_TOOL_DEFINITION] if _is_tool_enabled(enabled, CHART_TOOL) else []
        if _is_tool_enabled(enabled, ASK_USER_TOOL):
            tools.append(ASK_USER_TOOL_DEFINITION)
        tools += self._shell_tool_definitions(enabled)
        if PLAYWRIGHT_SERVER_ID in servers:
            tools += [_mcp_definition(item) for item in LOCAL_TOOLS_DEFINITIONS
                      if item["name"] in PLAYWRIGHT_LOCAL_TOOLS and _is_tool_enabled(enabled, item["name"])]
        knowledge_branches = active_knowledge_branches(self.ctx)
        if knowledge_branches:
            summary = " Active branches: " + ", ".join(format_knowledge_branch(branch) for branch in knowledge_branches) + "."
            for item in LOCAL_TOOLS_DEFINITIONS:
                if item["name"] in KNOWLEDGE_TOOLS and _is_tool_enabled(enabled, item["name"]):
                    definition = _mcp_definition(item)
                    if item["name"] == "knowledge_search":
                        definition["description"] += summary
                    tools.append(definition)
        if self.controller:
            tools += [_mcp_definition(item) for item in CONTROLLER_TOOL_DEFINITIONS
                      if _is_tool_enabled(enabled, item["name"])]
        return tools + self._external_tools(enabled, servers)

    def offered(self) -> set[str]:
        return {tool["name"] for tool in self.tools()}

    def call(self, name: str, args: dict) -> dict:
        if name not in self.offered():
            return _text_result(f"Tool '{name}' is not offered to this agent.", error=True)
        if name == CHART_TOOL:
            return _chart_result(args)
        if name == ASK_USER_TOOL:
            return _ask_user_result(args)
        result, error, _ = call_tool(
            {"name": name, "arguments": args, "_meta": {"zerochatConversationId": self.own_id}},
            self.ctx, stdio=True,
        )
        if error:
            return _text_result(str(error.get("message") or error), error=True)
        if isinstance(result, dict) and result.get("awaitingApproval") is True:
            pending = {**result, "note": "This tool needs the user's approval: the run pauses until they answer. Do not retry it."}
            return _text_result(json.dumps(pending, ensure_ascii=False))
        if isinstance(result, dict):
            is_error = bool(result.get("isError"))
            content = result.get("content", [])
            return {"content": content if is_error else _mcp_content_with_images(content), "isError": is_error}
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


def _mcp_content_with_images(content: list) -> list:
    """Convierte un JSON de herramienta local con `image_base64` en bloques MCP estándar (`text` + `image`),
    para que los agentes CLI reciban la imagen como evidencia visual y no megabytes de base64 en texto."""
    blocks = []
    for item in content:
        if isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):
            try:
                parsed = json.loads(item["text"])
            except ValueError:
                parsed = None
            if isinstance(parsed, dict) and isinstance(parsed.get("image_base64"), str):
                data = parsed.pop("image_base64")
                mime_type = str(parsed.get("mime_type") or parsed.get("mimeType") or "image/png")
                blocks.append({"type": "text", "text": json.dumps(parsed, ensure_ascii=False)})
                blocks.append({"type": "image", "data": data, "mimeType": mime_type})
                continue
        blocks.append(item)
    return blocks


def _chart_result(args: dict) -> dict:
    """render_chart no dibuja aquí: la tarjeta de la conversación lo hace con sus argumentos. Solo los comprueba."""
    labels, datasets = args.get("labels"), args.get("datasets")
    if args.get("type") not in CHART_TYPES or not isinstance(labels, list) or not isinstance(datasets, list) or not datasets:
        return _text_result(f"render_chart needs type ({', '.join(CHART_TYPES)}), title, labels and datasets.", error=True)
    if not all(isinstance(item, dict) and isinstance(item.get("data"), list) for item in datasets):
        return _text_result("Each dataset needs a data list of numbers.", error=True)
    return _text_result(json.dumps({"success": True, "type": args["type"], "title": args.get("title") or "Chart"}))


def _clip_text(value, limit: int) -> str:
    text = value.strip() if isinstance(value, str) else ""
    return f"{text[:limit - 1]}…" if len(text) > limit else text


def _ask_user_result(args: dict) -> dict:
    """Valida la pregunta y sus opciones y devuelve el marcador para pausar el turno del agente en needs_input."""
    question = _clip_text(args.get("question"), ASK_USER_MAX_QUESTION_CHARS)
    if not question:
        return _text_result(json.dumps({"success": False, "error": "question must be a non-empty string."}), error=True)
    raw_options = args.get("options") if isinstance(args.get("options"), list) else []
    seen: set[str] = set()
    options: list[dict] = []
    for item in raw_options:
        raw_label = item if isinstance(item, str) else item.get("label") if isinstance(item, dict) else None
        label = _clip_text(raw_label, ASK_USER_MAX_LABEL_CHARS)
        if not label:
            continue
        key = label.lower()
        if key in seen:
            continue
        seen.add(key)
        raw_desc = item.get("description") if isinstance(item, dict) else None
        desc = _clip_text(raw_desc, ASK_USER_MAX_DESCRIPTION_CHARS)
        options.append({"label": label, **({"description": desc} if desc else {})})
    if not (ASK_USER_MIN_OPTIONS <= len(options) <= ASK_USER_MAX_OPTIONS):
        return _text_result(
            json.dumps({"success": False, "error": f"options must contain {ASK_USER_MIN_OPTIONS} to {ASK_USER_MAX_OPTIONS} distinct choices with a non-empty label."}),
            error=True,
        )
    payload = {
        "askUser": True,
        "status": "shown_to_user",
        "question": question,
        "options": options,
        "note": "The user's answer will arrive as the next user message. Do not answer for them.",
    }
    return _text_result(json.dumps(payload, ensure_ascii=False))


def serve_acp_tools() -> None:
    """Punto de entrada del hijo que arranca agy: lee ZEROCHAT_ACP_TOOLS y sirve hasta que agy cierra."""
    out = sys.stdout
    # En MCP stdio stdout es el canal JSON-RPC: cualquier registro o print del backend va a stderr.
    sys.stdout = sys.stderr
    try:
        config = json.loads(os.environ.pop(ACP_TOOLS_ENV, None) or "{}")
        set_default_project_dir(Path(config["project"]))
        AcpToolServer(config, out=out).serve(sys.stdin)
    finally:
        GLOBAL_MCP_MANAGER.close()
        sys.stdout = out
