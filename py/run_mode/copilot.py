"""Adaptador de GitHub Copilot CLI para los perfiles copilot-cli (M103): `copilot --acp` habla ACP estándar, así que el
turno es `run_acp_turn` con su orden, su entorno y su forma de elegir modelo y nivel de razonamiento.

Copilot aplica por ACP las aprobaciones que el usuario guardó en su `~/.copilot` (permissions-config.json, allowedUrls,
MCP e instrucciones personales): ZeroChat lo arranca con su propio `COPILOT_HOME`, vacío de todo eso, para que cada
comando, escritura y ruta fuera del proyecto llegue como `session/request_permission` a las reglas de ZeroChat. El
token de `copilot login` está en el llavero; a esa carpeta solo se copia qué cuenta inició sesión (sin ella Copilot no
sabe con qué cuenta hablar ni lista modelos).
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from pathlib import Path

from core.environment import cli_executable, get_data_dir, get_user_home
from run_mode.acp import (
    ACP_PROTOCOL_VERSION,
    ACP_TOOLS_SERVER,
    ACP_UNNAMED_TOOL,
    format_mcp_step_name,
    AcpClient,
    AcpError,
    AcpTurn,
    CliTurnRequest,
    acp_environment,
    resolve_cli_effort,
    run_acp_turn,
)
from storage.db import COPILOT_EXECUTABLE

# Carpeta propia de Copilot bajo los datos de ZeroChat (su COPILOT_HOME): sesiones reanudables y nada del usuario.
COPILOT_HOME_DIR = "copilot"
# Lo único que se copia del config.json del usuario: qué cuenta inició sesión (el token sigue en el llavero).
COPILOT_LOGIN_KEYS = ("loggedInUsers", "lastLoggedInUser")
# Sin actualizaciones, sin los MCP integrados (GitHub con la cuenta del usuario, fuera de las reglas del proyecto), sin
# su formulario de preguntas (usa ask_user de ZeroChat) y sin acceso libre a la carpeta temporal del sistema.
COPILOT_ISOLATION_FLAGS = ("--no-auto-update", "--disable-builtin-mcps", "--no-ask-user", "--disallow-temp-dir")
# Los niveles que acepta `--reasoning-effort` (cuáles admite cada modelo no lo informa Copilot).
COPILOT_REASONING_LEVELS = ("none", "minimal", "low", "medium", "high", "xhigh", "max")
_COPILOT_TOOL_NAME = re.compile(r"[A-Za-z0-9_.-]+")


def _read_copilot_config(path: Path) -> dict:
    """El config.json de Copilot (JSON con líneas de comentario `//` al principio), o {} si no existe o no se entiende."""
    try:
        text = path.read_text(encoding="utf-8")
        data = json.loads("\n".join(line for line in text.splitlines() if not line.lstrip().startswith("//")))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def prepare_copilot_home(home: Path) -> None:
    """Copia a `home` la cuenta con la que el usuario inició sesión en su Copilot, sin tocar el resto del estado."""
    user_home = Path(os.environ.get("COPILOT_HOME") or get_user_home() / ".copilot")
    login = {key: value for key, value in _read_copilot_config(user_home / "config.json").items() if key in COPILOT_LOGIN_KEYS}
    path = home / "config.json"
    current = _read_copilot_config(path)
    if not login or all(current.get(key) == value for key, value in login.items()):
        return
    home.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({**current, **login}, indent=2) + "\n", encoding="utf-8")


def copilot_work_dir() -> str:
    """Carpeta raíz propia de Copilot CLI bajo ZeroChat (su COPILOT_HOME)."""
    return str(get_data_dir() / COPILOT_HOME_DIR)


def copilot_home() -> str:
    folder = Path(copilot_work_dir())
    folder.mkdir(parents=True, exist_ok=True)
    prepare_copilot_home(folder)
    return str(folder)


def copilot_environment(home: str) -> dict[str, str]:
    return {**acp_environment(), "COPILOT_HOME": home}


def copilot_command(*, effort: str | None = None, repo_instructions: bool = True) -> list[str]:
    """`copilot --acp` aislado; sin las instrucciones del repositorio (AGENTS.md y afines) cuando ZeroChat ya le pasa
    las normas del proyecto en el bloque de modo proyecto, para no dárselas dos veces."""
    command = [cli_executable(COPILOT_EXECUTABLE), "--acp", *COPILOT_ISOLATION_FLAGS]
    if not repo_instructions:
        command.append("--no-custom-instructions")
    if effort:
        command += ["--reasoning-effort", effort]
    return command


def copilot_effort(model: str | None, reasoning: str | None, reasoning_explicit: bool) -> tuple[str | None, str | None]:
    """(nivel para `--reasoning-effort` o None, aviso): solo con reasoning explícito, ajustado a los niveles de Copilot."""
    if not reasoning_explicit or not reasoning:
        return None, None
    return resolve_cli_effort(reasoning, list(COPILOT_REASONING_LEVELS), model or "auto")


def resolve_copilot_model(request: CliTurnRequest, available_models: list[str]) -> tuple[str | None, str | None]:
    """El modelId de `session/set_model`: el del perfil tal cual (el nivel va en la orden). Uno que la sesión no
    ofrece es un error del perfil."""
    model = request.model
    if not model:
        return None, None
    if available_models and model not in available_models:
        raise AcpError(f"Model '{model}' is not available in copilot; check the profile configuration.")
    return model, None


def copilot_tool_name(tool_call: dict) -> str | None:
    """El nombre de ZeroChat (`mcp_zerochat_<herramienta>`) de una llamada MCP de Copilot, que no las nombra: su petición
    de permiso la titula `<herramienta>` y su `tool_call`, `zerochat-<herramienta>` o la descripción que le dio el modelo.
    Con su COPILOT_HOME propio, sin MCP integrados y
    sin confiar en la carpeta (no carga `.mcp.json` del proyecto), el único servidor MCP que tiene es el de ZeroChat, cuyo
    `call_tool` decide cada llamada con las reglas del proyecto."""
    title = tool_call.get("title")
    if tool_call.get("kind") != "other" or not isinstance(title, str):
        return None
    tool = title.removeprefix(f"{ACP_TOOLS_SERVER}-")
    return format_mcp_step_name(ACP_TOOLS_SERVER, tool) if _COPILOT_TOOL_NAME.fullmatch(tool) else None


def copilot_permission(tool_call: dict, step: dict) -> dict:
    """Las rutas se evalúan con el comando. Los permisos adicionales conservan su propio destino."""
    if step.get("kind") != "execute":
        return tool_call
    raw = step.get("rawInput")
    command = raw.get("command") if isinstance(raw, dict) else None
    if not isinstance(command, str) or not command.strip():
        return tool_call
    kind = tool_call.get("kind")
    if kind == "read":
        return {**tool_call, "kind": "execute", "rawInput": {"command": command}}
    if kind in ("fetch", "url", "other"):
        # Una petición del shell con título de una palabra tampoco es una herramienta MCP.
        return {**tool_call, "name": ACP_UNNAMED_TOOL,
                "rawInput": {"kind": kind, "title": tool_call.get("title"), "command": command,
                             "request": tool_call.get("rawInput")}}
    return tool_call


def parse_copilot_models(result: dict) -> list[dict]:
    """Los modelos de la respuesta a `session/new` en el formato del editor de perfiles, sin repetidos."""
    models = result.get("models")
    raw = models.get("availableModels") if isinstance(models, dict) else None
    parsed: dict[str, dict] = {}
    for entry in raw if isinstance(raw, list) else []:
        model_id = entry.get("modelId") if isinstance(entry, dict) else None
        if not isinstance(model_id, str) or not model_id.strip() or model_id.strip() in parsed:
            continue
        parsed[model_id.strip()] = {"id": model_id.strip(), "name": str(entry.get("name") or model_id).strip()}
    return list(parsed.values())


def list_copilot_models() -> list[dict]:
    """Los modelos que ofrece Copilot a este usuario, de `session/new` sin enviar ningún mensaje. Usa un COPILOT_HOME
    temporal (con la cuenta del usuario) para no dejar una sesión vacía por cada consulta."""
    with tempfile.TemporaryDirectory(prefix="zerochat-copilot-") as home:
        prepare_copilot_home(Path(home))
        client = AcpClient(copilot_command(), home, copilot_environment(home))
        client.start()
        try:
            client.request("initialize", {"protocolVersion": ACP_PROTOCOL_VERSION, "clientCapabilities": {},
                                          "clientInfo": {"name": "zerochat", "version": "1"}})
            models = parse_copilot_models(client.request("session/new", {"cwd": home, "mcpServers": []}))
        finally:
            client.close()
    if not models:
        raise AcpError("copilot returned no models: sign in with `copilot login`.")
    return models


def run_copilot_turn(request: CliTurnRequest) -> AcpTurn:
    """Un turno de Copilot: el manual y lo previo van en el preámbulo, como con agy (Copilot no tiene otra vía)."""
    effort, warning = copilot_effort(request.model, request.reasoning, request.reasoning_explicit)
    turn = run_acp_turn(
        copilot_command(effort=effort, repo_instructions=not request.project_rules), request,
        env=copilot_environment(copilot_home()), resolve_model=resolve_copilot_model, tool_name=copilot_tool_name,
        normalize_permission=copilot_permission,
    )
    if warning:
        turn.warnings.insert(0, warning)
    return turn
