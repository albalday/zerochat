"""Permisos de un agente externo por ACP (M103): cada petición `session/request_permission` se traduce a la herramienta
equivalente de ZeroChat (run_command, write_file, read_file) y se decide con las mismas reglas que una llamada propia."""

from __future__ import annotations

from collections.abc import Callable

from run_mode.acp_tools import acp_tool_name
from security.context import SecurityContext, normalize_directory_path
from security.controller import ACCESS_CONTROLLER
from security.rules import POLICY_ALLOW, POLICY_DENY

ACP_ALLOW = "allow"
ACP_DENY = "deny"
# Tipos de herramienta de ACP (tool_call.kind) y la herramienta de ZeroChat con la que se evalúan. Lo demás (buscar,
# traer una web, otras) no tiene equivalente con reglas propias y se evalúa por su nombre: sin regla, pregunta.
ACP_KIND_TOOLS = {"execute": "run_command", "edit": "write_file", "delete": "write_file", "move": "write_file", "read": "read_file"}

# ask(tool, args, decision) -> 'allow' | 'deny': lo que no deciden las reglas (una ejecución sin nadie delante deniega).
AskHandler = Callable[[str, dict, object], str]


def acp_tool(tool_call: dict) -> tuple[str, dict]:
    """La herramienta de ZeroChat y sus argumentos para una llamada de ACP: el comando de run_command o la ruta de los
    ficheros, que agy da en rawInput (CommandLine, Path) y en locations."""
    raw = tool_call.get("rawInput") if isinstance(tool_call.get("rawInput"), dict) else {}
    kind = tool_call.get("kind")
    name = ACP_KIND_TOOLS.get(kind) if isinstance(kind, str) else None
    if name is None:
        fallback = tool_call.get("name") or tool_call.get("title") or "agent_tool"
        return str(fallback), {}
    if name == "run_command":
        command = raw.get("CommandLine") or raw.get("command") or tool_call.get("title") or ""
        return name, {"command": str(command)}
    locations = tool_call.get("locations") if isinstance(tool_call.get("locations"), list) else []
    first = locations[0].get("path") if locations and isinstance(locations[0], dict) else None
    path = raw.get("Path") or raw.get("path") or first or ""
    return name, {"path": str(path)}


def allow_acp_work_dir(work_dir: str, ctx: SecurityContext) -> None:
    """Concede en la capa de sesión lectura y escritura sobre la carpeta de trabajo propia del agente (`work_dir`,
    donde deja sus salidas truncadas y scripts de `scratch/`), sin guardarla en las reglas permanentes del proyecto."""
    folder = normalize_directory_path(work_dir).rstrip("/")
    if not folder:
        return
    rule = f"RW:{folder}/**"
    current = ACCESS_CONTROLLER.export_state(ctx)["directoryRules"]
    if rule not in current:
        ACCESS_CONTROLLER.apply_session_overlay({"directoryRules": [*current, rule]}, ctx)


def decide_cli_permission(tool: str, args: dict, ctx: SecurityContext, ask: AskHandler | None = None,
                          *, on_deny: Callable[[str, str], None] | None = None) -> str:
    """'allow' o 'deny' para una llamada de un agente CLI ya traducida a herramienta de ZeroChat: lo que permiten las
    reglas se concede, lo que prohíben se rechaza (y avisa con on_deny) y lo demás se pregunta con `ask`."""
    decision = ACCESS_CONTROLLER.evaluate_authorization(tool, args, ctx)
    if decision.status == POLICY_ALLOW:
        return ACP_ALLOW
    if decision.status == POLICY_DENY:
        if on_deny is not None:
            on_deny(tool, decision.details or decision.reason)
        return ACP_DENY
    if ask is None:
        return ACP_DENY
    return ACP_ALLOW if ask(tool, args, decision) == ACP_ALLOW else ACP_DENY


def decide_acp_permission(tool_call: dict, ctx: SecurityContext, ask: AskHandler | None = None,
                          *, on_deny: Callable[[str, str], None] | None = None) -> str:
    """'allow' o 'deny' para una petición `session/request_permission` de ACP."""
    # Las herramientas de ZeroChat las decide su propio servidor (acp_tools.py), que conoce sus argumentos y su servicio:
    # aquí se dejan pasar para que la decisión se tome una sola vez.
    if acp_tool_name(str(tool_call.get("name") or "")) is not None:
        return ACP_ALLOW
    tool, args = acp_tool(tool_call)
    return decide_cli_permission(tool, args, ctx, ask, on_deny=on_deny)
