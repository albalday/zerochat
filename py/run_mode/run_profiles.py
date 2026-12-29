"""Perfiles de una ejecución: resolución del principal y del de respaldo, agentes CLI y el ejecutable que exigen."""

from __future__ import annotations

import re
import shutil
import subprocess

from core.environment import resolve_executable
from storage.db import CLI_PROFILE_SPECS, get_general_profile, get_general_profile_by_name, get_general_profile_with_key


# Perfil por defecto de --prompt cuando no se indica --profile.
DEFAULT_RUN_PROFILE = "local"


def cli_profile_spec(profile_name: str | None) -> dict | None:
    """Especificación del agente CLI si el perfil (nombre o id) usa uno, o None si usa el runner de Node."""
    entry = (get_general_profile(profile_name) or get_general_profile_by_name(profile_name)) if profile_name else None
    api_type = (entry.get("settings") or {}).get("apiType") if entry else None
    return CLI_PROFILE_SPECS.get(api_type) if isinstance(api_type, str) else None


def profile_uses_cli(profile_name: str | None) -> bool:
    """Si el perfil (nombre o id) es de un agente CLI en lugar del runner de Node."""
    return cli_profile_spec(profile_name) is not None


def strip_implicit_cli_reasoning(data: dict, profile_name: str | None, explicit_reasoning: bool) -> None:
    """Quita el reasoning por defecto de un lanzamiento/petición para un agente CLI cuando no se pidió explícitamente."""
    if not explicit_reasoning and profile_uses_cli(profile_name):
        data.pop("reasoning", None)


# Lo que el bucle de un agente CLI (no el runner de Node) no puede cumplir: se ignora con un aviso, no en silencio.
CLI_IGNORED_OPTIONS = ("maxSteps", "maxTokens")


def cli_ignored_options_warning(profile_name: str | None, options: dict, *, for_model: bool = False) -> str | None:
    """El aviso de las opciones de la ejecución que un perfil de agente CLI ignora, o None si no ignora ninguna. Con
    for_model va en inglés, para el modelo que llamó a launch_agent; si no, en castellano, para la ejecución."""
    if not profile_uses_cli(profile_name):
        return None
    ignored = ", ".join(key for key in CLI_IGNORED_OPTIONS if options.get(key))
    if not ignored:
        return None
    return (f"A CLI agent profile ignores: {ignored}." if for_model
            else f"un perfil de agente CLI ignora: {ignored}")


def resolve_general_profile(name_or_id: str | None) -> dict | None:
    """Busca un perfil de conexión del servidor por nombre o por id."""
    if not isinstance(name_or_id, str) or not name_or_id.strip():
        return None
    clean = name_or_id.strip()
    return get_general_profile_by_name(clean) or get_general_profile(clean)


def validate_run_profile_options(profile_name: str | None, *, fallback_profile: str | None = None,
                                 export_requested: bool = False, for_model: bool = False) -> str | None:
    """Valida que el perfil principal y el de respaldo (si se indica) admitan las opciones de la ejecución."""
    if profile_uses_cli(profile_name) and export_requested:
        raise ValueError("A CLI agent profile does not support: --export." if for_model
                         else "un perfil de agente CLI no admite: --export")
    if fallback_profile is None:
        return None
    match = resolve_general_profile(fallback_profile)
    if not match:
        raise ValueError(f"The fallback profile '{fallback_profile}' does not exist on this server." if for_model
                         else f"no existe el perfil de respaldo '{fallback_profile}' en el servidor")
    if match["name"] == profile_name:
        raise ValueError(f"The fallback profile '{fallback_profile}' is the same as the main profile." if for_model
                         else f"el perfil de respaldo '{fallback_profile}' es el mismo que el principal")
    # El respaldo tiene que poder arrancar: su ejecutable (agente CLI o Node) se exige al lanzar, como el del principal.
    require_run_executable(match["name"], for_model=for_model)
    return match["name"]


def resolve_run_profiles(
    raw_profile: str | None,
    raw_fallback: str | None = None,
    *,
    export_requested: bool = False,
    for_model: bool = False,
) -> tuple[str, dict | None, str | None, str | None]:
    """Resuelve el perfil principal y el de respaldo para una ejecución.

    Devuelve `(effective_profile, effective_data, fallback_name, missing_warning)`. Si el perfil principal no existe
    en el servidor pero hay un respaldo válido, devuelve el de respaldo como efectivo y el aviso en `missing_warning`.
    """
    clean_fallback = raw_fallback.strip() if isinstance(raw_fallback, str) and raw_fallback.strip() else None
    clean_main = raw_profile.strip() if isinstance(raw_profile, str) and raw_profile.strip() else DEFAULT_RUN_PROFILE
    main_match = resolve_general_profile(clean_main)
    main_name = main_match["name"] if main_match else clean_main
    fallback_name = validate_run_profile_options(
        main_name, fallback_profile=clean_fallback, export_requested=export_requested, for_model=for_model)
    if main_match is not None:
        return main_name, get_general_profile_with_key(main_match["id"]), fallback_name, None
    if fallback_name:
        fallback_match = resolve_general_profile(fallback_name)
        if fallback_match is not None:
            if profile_uses_cli(fallback_match["name"]) and export_requested:
                raise ValueError("A CLI agent profile does not support: --export." if for_model
                                 else "un perfil de agente CLI no admite: --export")
            warning = (
                f"Main profile '{main_name}' does not exist on this server: using fallback '{fallback_match['name']}'."
                if for_model
                else f"No existe el perfil principal '{main_name}' en el servidor: se usa el de respaldo {fallback_match['name']}"
            )
            return fallback_match["name"], get_general_profile_with_key(fallback_match["id"]), fallback_name, warning
    return main_name, None, fallback_name, None


def require_run_executable(profile_name: str | None, *, for_model: bool) -> None:
    """ValueError si falta lo que ejecuta la vuelta del perfil: el ejecutable del agente CLI o Node para los demás. Con
    for_model el motivo va en inglés, para el modelo que llamó a launch_agent; si no, en castellano, para la interfaz."""
    spec = cli_profile_spec(profile_name)
    if spec is not None:
        executable = spec["executable"]
        if not resolve_executable(executable):
            raise ValueError(f"{executable} is not installed or not in the PATH." if for_model
                             else f"{executable} no está instalado o no está en el PATH.")
    elif not find_node_executable():
        raise ValueError(f"{NODE_REQUIRED_TOOL_ERROR} to launch agents." if for_model
                         else f"Se necesita {NODE_REQUIRED_MESSAGE} para ejecutar tareas en segundo plano en el servidor.")


# Versión mínima de Node.js para el runner: el modelo de permisos es estable desde la 22.13 (M65-D1).
NODE_MINIMUM_VERSION = (22, 13)
NODE_REQUIRED_VERSION = f"Node.js {'.'.join(map(str, NODE_MINIMUM_VERSION))}"
NODE_REQUIRED_MESSAGE = f"{NODE_REQUIRED_VERSION} o superior"
# Lo que leen los modelos va en inglés (launch_agent, execute_javascript).
NODE_REQUIRED_TOOL_ERROR = f"{NODE_REQUIRED_VERSION} or later is required on the server"


# Desde Node.js 25 el modelo de permisos también cierra la red: sin --allow-net, fetch falla con ERR_ACCESS_DENIED.
# Las versiones anteriores no conocen el flag y no arrancan si se les pasa.
NODE_NET_PERMISSION_MAJOR = 25

# (ejecutable, versión mayor) del Node.js válido encontrado.
_NODE_EXECUTABLE_CACHE: list[tuple[str, int]] = []


def find_node_executable() -> str | None:
    """Localiza un ejecutable de Node.js en PATH y comprueba su versión mínima (cachea solo si es válido)."""
    if _NODE_EXECUTABLE_CACHE:
        return _NODE_EXECUTABLE_CACHE[0][0]
    executable = shutil.which("node")
    if not executable:
        return None
    try:
        res = subprocess.run([executable, "--version"], capture_output=True, text=True, timeout=15)
        if res.returncode != 0:
            return None
        match = re.search(r"v?(\d+)\.(\d+)\.", res.stdout.strip())
        if not match or (int(match.group(1)), int(match.group(2))) < NODE_MINIMUM_VERSION:
            return None
        _NODE_EXECUTABLE_CACHE.append((executable, int(match.group(1))))
        return executable
    except (OSError, subprocess.SubprocessError):
        return None


def node_allow_net_args() -> list[str]:
    """Flags para dar red a un proceso con --permission: ['--allow-net'] en Node.js 25+, nada en las anteriores
    (que no restringen la red). Llamar tras find_node_executable."""
    if _NODE_EXECUTABLE_CACHE and _NODE_EXECUTABLE_CACHE[0][1] >= NODE_NET_PERMISSION_MAJOR:
        return ["--allow-net"]
    return []
