"""Petición de --run-file: su formato Markdown (cabecera y secciones), su validación y su escritura."""

from __future__ import annotations

import re

from browser.config import validate_browser_session_name
from core.limits import MAX_HTTP_BODY_BYTES, RUN_REASONING_LEVELS, RUN_USAGE_MAX
from rag.store import RAG_PART_MAX_BYTES, validate_rag_id
from run_mode.semaphore import validate_semaphore_spec
from storage.db import _validate_conversation_id, validate_agent_id, validate_project_prompt
from web.notify import validate_notify_mode


# Petición de --run-file: lo que quien lanza la ejecución fija en ella. Nunca lleva permisos, herramientas ni servicios
# MCP, que salen siempre del entorno del proyecto (el guardado o el predeterminado), así que no puede ampliarlos.
# fallbackProfile: el perfil de respaldo (de modelo o CLI), con el que se repite el turno si el del principal (profile)
# no llegó al modelo (RUN_ERROR_MODEL_UNAVAILABLE).
RUN_FILE_TEXT_KEYS = ("conversation_id", "prompt", "profile", "fallbackProfile", "agent")
# Límites opcionales de la ejecución: llamadas al modelo, tokens acumulados y segundos desde el arranque, con su máximo.
RUN_FILE_LIMIT_KEYS = {"maxSteps": 1000, "maxTokens": RUN_USAGE_MAX, "timeout": 24 * 60 * 60}
SEMAPHORE_TIMEOUT_MAX = 24 * 60 * 60
# describeImages: la rama de la base del servidor cuyas imágenes sin descripción recorre la ejecución, una llamada al
# modelo por imagen con el prompt como instrucción, en lugar de un turno de chat. Se salta las que quedan fuera de sus
# topes, cada uno con su rango (mínimo, máximo): minImageSide, el lado menor en píxeles (iconos y viñetas);
# maxImageMegapixels, lo que el modelo procesa y cobra en tokens; y maxImageBytes, el tamaño de la petición, hasta lo que
# cabe en una parte de la base.
RUN_FILE_IMAGE_LIMIT_KEYS = {"minImageSide": (0, 10_000), "maxImageMegapixels": (1, 1000), "maxImageBytes": (1, RAG_PART_MAX_BYTES)}
# El run-file es Markdown: una cabecera fija entre dos líneas '---' con estas claves (`clave: valor`) y un cuerpo con las
# secciones <!-- system --> (systemDataPrompt, el manual del agente) y <!-- prompt --> (la tarea). El texto del cuerpo
# que no va tras ningún marcador es el system.
RUN_FILE_HEADER_KEYS = ("agent", "conversation_id", "profile", "fallbackProfile", "controller", "projectMode", "reasoning",
                        "browserSession", "semaphore", "semaphoreTimeout", "notify", "describeImages") + tuple(RUN_FILE_LIMIT_KEYS) + tuple(RUN_FILE_IMAGE_LIMIT_KEYS)
RUN_FILE_SECTIONS = {"system": "systemDataPrompt", "prompt": "prompt"}
_RUN_FILE_BOOLEAN_KEYS = ("controller", "projectMode")
_RUN_FILE_SECTION = re.compile(r"<!--[ \t]*(system|prompt)[ \t]*-->[ \t]*")
_MARKDOWN_FENCE = re.compile(r"[ ]{0,3}(`{3,}|~{3,})(.*)")
_MARKDOWN_FENCE_CLOSE = re.compile(r"[ ]{0,3}(`{3,}|~{3,})[ \t]*")
# Lo que una conversación de agente guarda de su lanzamiento (además del perfil) y repite al continuarla: con
# fallbackProfile, cada continuación vuelve a probar primero el principal.
RUN_LAUNCH_KEYS = ("fallbackProfile", "systemDataPrompt", "projectMode", "controller", "reasoning", "browserSession",
                   "semaphore", "semaphoreTimeout", "notify") + tuple(RUN_FILE_LIMIT_KEYS)
# Niveles de razonamiento de --run-file (los del selector de la interfaz) y el que usa si no indica ninguno. Describir
# una imagen es percepción, no razonamiento: describeImages va sin él salvo que lo pida, así cada imagen tarda menos.
DEFAULT_RUN_REASONING = "medium"
DEFAULT_DESCRIBE_REASONING = "none"
# El prompt acaba en la conversación, que se guarda por HTTP: no cabe uno mayor que el cuerpo admitido.
RUN_FILE_MAX_BYTES = MAX_HTTP_BODY_BYTES


def _header_value(key: str, raw: str):
    """El valor de una clave de la cabecera: true/false y los enteros de los límites se convierten; lo demás queda como
    texto, que parse_run_request rechaza con el mensaje de esa clave si no vale."""
    if key in _RUN_FILE_BOOLEAN_KEYS and raw in ("true", "false"):
        return raw == "true"
    if (key in RUN_FILE_LIMIT_KEYS or key in RUN_FILE_IMAGE_LIMIT_KEYS or key == "semaphoreTimeout") and raw.isascii() and raw.isdigit():
        return int(raw)
    return raw


def _next_fence(line: str, fence: tuple[str, int] | None) -> tuple[str, int] | None:
    """Actualiza el estado de un bloque cercado Markdown (``` o ~~~, según CommonMark)."""
    if fence is None:
        match = _MARKDOWN_FENCE.fullmatch(line)
        if not match:
            return None
        marker, info = match.groups()
        # Una cerca con acentos graves no admite más acentos en la línea de apertura (evita ```código``` en línea).
        return (marker[0], len(marker)) if marker[0] == "~" or "`" not in info else None
    match = _MARKDOWN_FENCE_CLOSE.fullmatch(line)
    if match and match.group(1)[0] == fence[0] and len(match.group(1)) >= fence[1]:
        return None
    return fence


def _split_run_sections(lines: list[str]) -> tuple[str, list[tuple[str, str]], bool]:
    """Parte las líneas del cuerpo por <!-- system --> / <!-- prompt --> fuera de bloques cercados, e indica si quedó
    una cerca sin cerrar."""
    lead, sections, current, buf, fence = "", [], None, [], None
    for line in lines:
        if fence is None:
            section = _RUN_FILE_SECTION.fullmatch(line)
            if section:
                if current is None:
                    lead = "\n".join(buf)
                else:
                    sections.append((current, "\n".join(buf)))
                current, buf = section.group(1), []
                continue
        fence = _next_fence(line, fence)
        buf.append(line)
    if current is None:
        lead = "\n".join(buf)
    else:
        sections.append((current, "\n".join(buf)))
    return lead, sections, fence is not None


def _run_request_object(raw: bytes) -> dict:
    """Los campos del run-file Markdown, sin pasar del tope ni llevar claves fuera de RUN_FILE_HEADER_KEYS."""
    if len(raw) > RUN_FILE_MAX_BYTES:
        raise ValueError(f"no puede superar {RUN_FILE_MAX_BYTES} bytes")
    try:
        lines = raw.decode("utf-8-sig").replace("\r\n", "\n").split("\n")
    except UnicodeDecodeError as exc:
        raise ValueError(f"no es texto UTF-8: {exc}") from exc
    end = next((i for i, line in enumerate(lines) if i > 0 and line.strip() == "---"), None)
    if lines[0].strip() != "---" or end is None:
        raise ValueError("debe empezar con su cabecera entre dos líneas '---'")
    data: dict = {}
    for line in lines[1:end]:
        if not line.strip():
            continue
        key, colon, value = (part.strip() for part in line.partition(":"))
        if not colon or key not in RUN_FILE_HEADER_KEYS:
            raise ValueError(f"campo desconocido en la cabecera: {line.strip()[:80]}")
        if key in data:
            raise ValueError(f"{key} aparece dos veces en la cabecera")
        data[key] = _header_value(key, value)
    data.update(_run_body_sections(lines[end + 1:]))
    return data


def _run_body_sections(lines: list[str]) -> dict:
    """Las secciones del cuerpo del run-file (systemDataPrompt, prompt): cada una una vez y sin texto suelto junto a
    <!-- system -->."""
    data: dict = {}
    lead, sections, unclosed = _split_run_sections(lines)
    for name, content in sections:
        if RUN_FILE_SECTIONS[name] in data:
            raise ValueError(f"la sección <!-- {name} --> aparece dos veces")
        data[RUN_FILE_SECTIONS[name]] = content
    if lead.strip():
        if "systemDataPrompt" in data:
            raise ValueError("hay texto antes de las secciones: ponlo dentro de <!-- system --> o de <!-- prompt -->")
        data["systemDataPrompt"] = lead
    # Como en format_run_request: un bloque sin cerrar en el manual se traga la línea <!-- prompt --> que lo sigue,
    # y la tarea desaparecería en silencio dentro del manual.
    if unclosed and "prompt" not in data and any(
            _RUN_FILE_SECTION.fullmatch(line) for line in str(data.get("systemDataPrompt", "")).split("\n")):
        raise ValueError("systemDataPrompt no puede dejar un bloque de código sin cerrar")
    return data


def format_run_request(request: dict) -> str:
    """El run-file Markdown de una petición ya validada: parse_run_request lo devuelve igual."""
    lines = ["---"]
    for key in RUN_FILE_HEADER_KEYS:
        if key in request:
            value = request[key]
            text = ("true" if value else "false") if isinstance(value, bool) else ", ".join(value) if isinstance(value, list) else str(value)
            if "\n" in text or "\r" in text:
                raise ValueError(f"{key} no puede tener saltos de línea")
            lines.append(f"{key}: {text}")
    lines.append("---")
    for name, key in RUN_FILE_SECTIONS.items():
        if key in request:
            _, sections, unclosed = _split_run_sections(request[key].replace("\r\n", "\n").split("\n"))
            if sections:
                raise ValueError(f"{key} no puede tener una línea con el marcador de una sección")
            if key == "systemDataPrompt" and "prompt" in request and unclosed:
                raise ValueError(f"{key} no puede dejar un bloque de código sin cerrar")
            lines += [f"<!-- {name} -->", request[key]]
    return "\n".join(lines) + "\n"


def _agent_options(data: dict) -> dict:
    """projectMode (sin él, --run-file no inyecta AGENTS.md ni .zerochat/state.md: el agente sigue su propio manual),
    reasoning (el nivel de razonamiento de la ejecución; si no lo indica, DEFAULT_DESCRIBE_REASONING con describeImages
    y DEFAULT_RUN_REASONING en lo demás) y controller (la ejecución consulta y lanza los agentes del proyecto con
    check_agents y launch_agent)."""
    for key in _RUN_FILE_BOOLEAN_KEYS:
        if key in data and not isinstance(data[key], bool):
            raise ValueError(f"{key} debe ser true o false")
    options = {"projectMode": data.get("projectMode", False)}
    reasoning = data.get("reasoning", DEFAULT_DESCRIBE_REASONING if "describeImages" in data else DEFAULT_RUN_REASONING)
    if reasoning not in RUN_REASONING_LEVELS:
        raise ValueError(f"reasoning debe ser uno de: {', '.join(RUN_REASONING_LEVELS)}")
    options["reasoning"] = reasoning
    if data.get("controller") is True:
        options["controller"] = True
    if "browserSession" in data:
        options["browserSession"] = validate_browser_session_name(data["browserSession"])
    if "semaphore" in data:
        options["semaphore"] = validate_semaphore_spec(data["semaphore"])
        if "semaphoreTimeout" in data:
            val = data["semaphoreTimeout"]
            if isinstance(val, bool) or not isinstance(val, int) or not 1 <= val <= SEMAPHORE_TIMEOUT_MAX:
                raise ValueError(f"semaphoreTimeout debe ser un entero entre 1 y {SEMAPHORE_TIMEOUT_MAX}")
            options["semaphoreTimeout"] = val
    elif "semaphoreTimeout" in data:
        raise ValueError("semaphoreTimeout requiere semaphore")
    if "notify" in data:
        options["notify"] = validate_notify_mode(data["notify"])
    return options


def _describe_options(data: dict) -> dict:
    """describeImages con sus topes de tamaño: necesita el prompt (la instrucción de cada imagen) y no es controladora."""
    if "describeImages" not in data:
        if any(key in data for key in RUN_FILE_IMAGE_LIMIT_KEYS):
            raise ValueError(f"{', '.join(RUN_FILE_IMAGE_LIMIT_KEYS)} solo se usan con describeImages")
        return {}
    options: dict = {"describeImages": validate_rag_id(data["describeImages"], "describeImages")}
    for key, (minimum, maximum) in RUN_FILE_IMAGE_LIMIT_KEYS.items():
        if key in data:
            value = data[key]
            if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= maximum:
                raise ValueError(f"{key} debe ser un entero entre {minimum} y {maximum}")
            options[key] = value
    if not isinstance(data.get("prompt"), str) or not data["prompt"].strip():
        raise ValueError("describeImages necesita prompt: la instrucción con la que se describe cada imagen")
    if data.get("controller") is True:
        raise ValueError("describeImages no se combina con controller")
    if "notify" in data:
        options["notify"] = validate_notify_mode(data["notify"])
    return options


def parse_run_request_explicit(raw: bytes) -> tuple[dict, bool]:
    """Valida el contenido de --run-file y devuelve (campos limpios, si indicó reasoning explícitamente)."""
    data = _run_request_object(raw)
    request = {}
    for key in RUN_FILE_TEXT_KEYS:
        if key in data:
            value = data[key]
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"{key} debe ser un texto no vacío")
            request[key] = value.strip()
    if "conversation_id" in request:
        request["conversation_id"] = _validate_conversation_id(request["conversation_id"])
    if "agent" in request:
        request["agent"] = validate_agent_id(request["agent"])
    if "systemDataPrompt" in data:
        if not isinstance(data["systemDataPrompt"], str):
            raise ValueError("systemDataPrompt debe ser un texto")
        request["systemDataPrompt"] = validate_project_prompt(data["systemDataPrompt"])
    request.update(_agent_options(data))
    request.update(_describe_options(data))
    for key, maximum in RUN_FILE_LIMIT_KEYS.items():
        if key in data:
            value = data[key]
            if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= maximum:
                raise ValueError(f"{key} debe ser un entero entre 1 y {maximum}")
            request[key] = value
    return request, "reasoning" in data


def parse_run_request(raw: bytes) -> dict:
    """Valida el contenido de --run-file y devuelve sus campos limpios; ValueError con el motivo si no vale."""
    return parse_run_request_explicit(raw)[0]


def run_request_bytes(request: dict) -> bytes:
    """El run-file de la petición tal como lo leerá `--run-file -`. ValueError, con los textos de format_run_request y
    parse_run_request, si no se puede escribir o pasa de RUN_FILE_MAX_BYTES (al cambiar prompt o añadir conversation_id)."""
    data = format_run_request(request).encode("utf-8")
    if len(data) > RUN_FILE_MAX_BYTES:
        raise ValueError(f"no puede superar {RUN_FILE_MAX_BYTES} bytes")
    return data
