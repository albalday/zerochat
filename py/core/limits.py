"""Topes compartidos por varios módulos: tamaño de las peticiones HTTP, rutas, comandos y nombres JSON-RPC."""

from __future__ import annotations

MAX_HTTP_BODY_BYTES = 1024 * 1024
MAX_PATH_LENGTH = 4096
# Texto que una llamada a herramienta lleva en sus argumentos (write_file, edit_file, fill): queda en el mensaje assistant,
# que se guarda en tramos de 512 KiB y solo parte `content`, así que un argumento mayor no cabría en ningún tramo.
MAX_TOOL_TEXT_ARG_LENGTH = 64 * 1024
MAX_COMMAND_LENGTH = 16384
MAX_RPC_METHOD_LENGTH = 128
MAX_TOOL_NAME_LENGTH = 128
LONG_POLL_MAX_WAIT_MS = 30000
# Lo más que una petición HTTP de herramienta retiene su respuesta (run_command y cada tramo de check_command y
# check_agents), en la interfaz y en el runner: el fetch de Node corta a los 300 s sin recibir cabeceras
# (headersTimeout de undici) y los navegadores tienen plazos parecidos, así que un tope único por debajo vale para los dos.
TOOL_WAIT_MAX_SECONDS = 240
# Tope total de wait_seconds en check_command y check_agents: el cliente encadena tramos HTTP <= TOOL_WAIT_MAX_SECONDS
# sin despertar al modelo entre medias.
TOOL_LONG_WAIT_MAX_SECONDS = 1800
# Tope de cada contador de consumo de una ejecución (zerochat/run/usage y ACP).
RUN_USAGE_MAX = 10 ** 12
# Ejecuciones en marcha a la vez en esta máquina (interfaz, agentes y concurrencia máxima de un semáforo).
MAX_CONCURRENT_RUNS = 24
# Niveles de razonamiento válidos en perfiles, conversaciones y ejecuciones.
RUN_REASONING_LEVELS = ("none", "low", "medium", "high", "xhigh")
# Catálogos de skills: tope de escaneo y niveles configurables por proyecto en project_environments.
MAX_SKILL_CATALOGS = 50
SKILL_CATALOG_LEVELS = ("active", "names", "hidden")
