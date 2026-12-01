"""Registro de las herramientas locales: definiciones publicadas al modelo, manejadores y validación de argumentos contra su esquema."""

from __future__ import annotations

from core.environment import DETECTED_OS
from core.limits import MAX_COMMAND_LENGTH, MAX_PATH_LENGTH, MAX_TOOL_TEXT_ARG_LENGTH
from run_mode.state import DEFAULT_RUN_REASONING, RUN_FILE_LIMIT_KEYS
from storage.db import (
    MAX_AGENT_ID_LENGTH,
    MAX_CONVERSATION_ID_LENGTH,
    MAX_PROFILE_NAME_LENGTH,
    MAX_PROJECT_PROMPT_LENGTH,
    RUN_ENGINES,
    RUN_REASONING_LEVELS,
)
from tools.agents import (
    AGENT_LIST_RESULT_MAX_CHARS,
    AGENT_LIST_TOTAL_CHARS,
    AGENT_MAX_WAIT,
    AGENT_PRUNE_KEEP_MAX,
    AGENT_RESULT_PAGE_CHARS,
    AGENTS_TOOL,
    LAUNCH_AGENT_TOOL,
    MAX_LAUNCH_PROMPT_LENGTH,
    PRUNE_AGENTS_TOOL,
    STOP_AGENT_TOOL,
    check_agents,
    launch_agent,
    prune_agents,
    stop_agent,
)
from tools.browser_action import BROWSER_ACTIONS, browser_action
from tools.browser_secret import browser_fill_secret, browser_session
from tools.filesystem import READ_FILE_DEFAULT_MAX_BYTES, edit_file, get_diagnostics, list_directory, read_file, search_files, write_file
from tools.jobs import (
    COMMAND_DEFAULT_TIMEOUT,
    COMMAND_MAX_TIMEOUT,
    CHECK_PATTERN_MAX_CHARS,
    COMMAND_MAX_WAIT,
    check_command,
    run_command,
)

LOCAL_TOOLS_DEFINITIONS = [
    {
        "name": "list_directory",
        "description": "List files and directories in a local directory with safe bounded recursive traversal.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "maxLength": MAX_PATH_LENGTH, "description": "Relative or absolute directory path (defaults to '.')"},
                "recursive": {"type": "boolean", "description": "If true, traverses subdirectories up to depth 3", "default": False}
            }
        }
    },
    {
        "name": "read_file",
        "description": "Read a text file (whole, by line range, or last lines with tail_lines) or a raster image (PNG, JPEG, WebP, GIF up to 6 MB, delivered as visual evidence).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "maxLength": MAX_PATH_LENGTH, "description": "File path"},
                "start_line": {"type": "integer", "description": "First line (1-based)", "default": 1},
                "end_line": {"type": "integer", "description": "Last line (inclusive)"},
                "max_lines": {"type": "integer", "description": "Line cap if no end_line", "default": 500},
                "max_bytes": {"type": "integer", "description": "Byte cap", "default": READ_FILE_DEFAULT_MAX_BYTES},
                "tail_lines": {
                    "type": "integer",
                    "description": "Return only the last N lines (max 2000), without terminal color codes and keeping the last state of progress bars; start_line and end_line are ignored"
                }
            },
            "required": ["path"]
        }
    },
    {
        "name": "write_file",
        "description": "Create or overwrite a file completely and atomically, or with append add content to the end of it (append is not atomic). A file longer than the content limit is written in parts: the first part, then each following one with append.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "maxLength": MAX_PATH_LENGTH, "description": "Path to the file to write"},
                "content": {"type": "string", "maxLength": MAX_TOOL_TEXT_ARG_LENGTH, "description": "Full content of the file"},
                "append": {"type": "boolean", "description": "Add content to the end of the file (created if missing) instead of replacing it", "default": False}
            },
            "required": ["path", "content"]
        }
    },
    {
        "name": "edit_file",
        "description": (
            "Replace old_str with new_str in an existing file. "
            "For several changes, in this file or in others, emit several edit_file calls in the same response; "
            "they are applied in order, each one on the result of the previous one."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "maxLength": MAX_PATH_LENGTH, "description": "File path"},
                "old_str": {"type": "string", "maxLength": MAX_TOOL_TEXT_ARG_LENGTH, "description": "Exact text to replace; must occur once unless replace_all is true"},
                "new_str": {"type": "string", "maxLength": MAX_TOOL_TEXT_ARG_LENGTH, "description": "Replacement text"},
                "replace_all": {"type": "boolean", "description": "Replace every occurrence of old_str (e.g. to rename an identifier)", "default": False}
            },
            "required": ["path", "old_str", "new_str"]
        }
    },
    {
        "name": "search_files",
        "description": (
            "Search project files for plain text, case-insensitively, and return each matching line with its file and line number. "
            "Searches a directory recursively or a single file. Example: search_files(query='validate_token|check_token', path='src')."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "maxLength": 4096,
                    "description": "One or more texts separated by |, searched as plain text (not a regular expression); a line matches if it contains any of them"
                },
                "path": {"type": "string", "maxLength": MAX_PATH_LENGTH, "description": "Directory to search recursively, or a single file (defaults to '.')", "default": "."},
                "file_pattern": {"type": "string", "maxLength": 256, "description": "Optional glob filter (e.g. *.js, *.py)"},
                "max_results": {"type": "integer", "description": "Maximum number of matching lines to return (default 100, max 500)", "default": 100}
            },
            "required": ["query"]
        }
    },
    {
        "name": "run_command",
        "description": (
            "Run a PowerShell command in the project directory and return its exit code and output (stdout and stderr combined). "
            "Each call starts a fresh PowerShell in the project directory: Set-Location and $env: changes do not carry over to later calls, "
            "so chain them with ; in the same command. "
            if DETECTED_OS == "windows"
            else
            "Run a shell command (bash) in the project directory and return its exit code and output (stdout and stderr combined). "
            "Each call starts a fresh shell in the project directory: cd, export or source/activate do not carry over to later calls, "
            "so chain them with && in the same command. "
        ) + (
            "It waits up to timeout_seconds; a command still running then is not killed: it keeps running in the background "
            "and the result gives its job_id. "
            "Use background=true from the start for anything that takes minutes (generations, builds, training, long test suites) "
            "and for servers or watchers that do not finish on its own; then follow it with check_command. "
            f"Never run a command again while it is still running. Host OS: {DETECTED_OS}."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "maxLength": MAX_COMMAND_LENGTH,
                    "description": (
                        "PowerShell command to run (e.g. git status; npm test)"
                        if DETECTED_OS == "windows"
                        else "Shell command to run (e.g. git status, npm test)"
                    )
                },
                "timeout_seconds": {"type": "integer", "description": f"Seconds to wait for the command before moving it to the background (default {COMMAND_DEFAULT_TIMEOUT}, max {COMMAND_MAX_TIMEOUT}). Ignored with background=true.", "default": COMMAND_DEFAULT_TIMEOUT},
                "background": {"type": "boolean", "description": "Return after a few seconds and keep the command running; returns a job_id for check_command.", "default": False}
            },
            "required": ["command"]
        }
    },
    {
        "name": "check_command",
        "description": (
            "Check a command started by run_command: returns its status and the output produced since the last check. "
            "Use wait_seconds to wait for it to finish (a maximum: it returns as soon as the command ends), add pattern to "
            "return as soon as a new output line matches it, "
            f"or stop=true to terminate it. Example: check_command(job_id=4, wait_seconds={COMMAND_MAX_WAIT}, pattern='error|Traceback') "
            f"returns when the command finishes, prints an error, or after {COMMAND_MAX_WAIT} s. To follow a long command until it finishes "
            f"(also when the user asks to be told when it ends), call it again with wait_seconds={COMMAND_MAX_WAIT} each time it returns still running."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {"type": "integer", "description": "job_id returned by run_command"},
                "wait_seconds": {"type": "integer", "description": f"Maximum seconds to wait for the command to finish; returns earlier when it does (default 0, max {COMMAND_MAX_WAIT})", "default": 0},
                "stop": {"type": "boolean", "description": "Terminate the command and its child processes", "default": False},
                "pattern": {
                    "type": "string",
                    "maxLength": CHECK_PATTERN_MAX_CHARS,
                    "description": "One or more texts separated by |, searched case-insensitively as plain text (not a regular expression) in each new output line; with wait_seconds, returns as soon as a line contains one"
                }
            },
            "required": ["job_id"]
        }
    },
    {
        "name": "get_diagnostics",
        "description": "Retrieve syntax diagnostics and code errors for a file or the entire workspace.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "maxLength": MAX_PATH_LENGTH, "description": "Path to the file or directory to inspect (defaults to '.')"}
            }
        }
    },
    {
        "name": "browser_action",
        "description": "Control a headless browser (Playwright) for web navigation, UI testing, and visual inspection via screenshots.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": list(BROWSER_ACTIONS),
                    "maxLength": 32,
                    "description": "Action to perform in the browser"
                },
                "url": {"type": "string", "maxLength": 4096, "description": "Target URL for navigate or screenshot"},
                "selector": {"type": "string", "maxLength": 1024, "description": "CSS selector for click or fill actions"},
                "value": {"type": "string", "maxLength": MAX_TOOL_TEXT_ARG_LENGTH, "description": "Text value to type for fill action"}
            },
            "required": ["action"]
        }
    },
    {
        "name": "browser_fill_secret",
        "description": (
            "Fill a saved project secret into a text/password input in Playwright MCP via browser_type "
            "using its snapshot element ref, without exposing the secret value to the model or chat history."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "secret": {"type": "string", "maxLength": 64, "description": "Name of the saved project secret"},
                "ref": {"type": "string", "maxLength": 128, "description": "Playwright snapshot element ref for the input field"},
                "element": {"type": "string", "maxLength": 256, "description": "Human-readable description of the input element"},
                "submit": {"type": "boolean", "description": "Press Enter after typing", "default": False},
            },
            "required": ["secret", "ref"]
        }
    },
    {
        "name": "browser_session",
        "description": (
            "Select a named persistent Playwright browser session (--user-data-dir scoped to this project and browser engine) "
            "so cookies, localStorage, IndexedDB and WebCrypto keys persist automatically across runs without repeating login or 2FA. "
            "Call it before navigating; Playwright is immediately ready for the next tool call in the same turn. "
            "Omit name (or pass empty string) to switch back to an ephemeral isolated browser."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "maxLength": 64, "description": "Named session (letters, digits, '-' or '_'), or omit/empty for ephemeral isolated mode"}
            }
        }
    }
]
# Se publican en el servidor de la interfaz y en una ejecución controladora (server/rpc.py), que además las autoriza;
# en otra ejecución sus manejadores se niegan a responder.
CHECK_AGENTS_DEFINITION = {
    "name": AGENTS_TOOL,
    "description": (
        "Status of the agents of this project, which you control, or, with project, of another one. Without arguments, one entry for each "
        "conversation you launched (several of the same agent if it split the work) and for the latest conversation "
        "of every other agent: status (running, needs_input, completed, error, limit), step, pending input, "
        f"error, warnings, token usage of the run and its final answer when it fits ({AGENT_LIST_RESULT_MAX_CHARS} characters each, "
        f"{AGENT_LIST_TOTAL_CHARS} in all; otherwise only result_chars). An agent cut off by limit or error has no final "
        "answer: it then brings its last text with partial=true, which tells where it stopped. An answer already delivered "
        "in full is not repeated in the listing (result_seen, with result_chars). The listing also gives "
        "runs: how many runs are going on the machine and the most allowed at a time. With agent or conversation_id, the final answer in blocks of "
        f"{AGENT_RESULT_PAGE_CHARS} characters (pass next_offset as offset for the next one) and, with include_turn=true, the messages of its last turn. "
        "To wait for the agents instead of calling it repeatedly, give wait_seconds: it keeps waiting while any of the "
        "agents asked about is running and returns at once when none is (returned_because: not_running), as soon as one "
        "of them turns needs_input or error (needs_attention) or when the time is up (wait_elapsed); call it again with "
        "wait_seconds while they are still running. Agents started with launch_agent are listed from the start."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "agent": {"type": "string", "maxLength": MAX_AGENT_ID_LENGTH, "description": "Agent id (<name> or <set>.<name>): details of its latest conversation"},
            "conversation_id": {"type": "string", "maxLength": MAX_CONVERSATION_ID_LENGTH, "description": "Details of this agent conversation"},
            "wait_seconds": {"type": "integer", "description": f"Maximum seconds to wait for a change of the agents asked about before answering (default 0, max {AGENT_MAX_WAIT})", "default": 0},
            "project": {"type": "string", "maxLength": MAX_PATH_LENGTH, "description": "Folder of another project whose agents to check (default: this project); its directory rules must give R"},
            "offset": {"type": "integer", "description": "With agent or conversation_id: character offset of the final answer to read from (the next_offset of the previous call)", "default": 0},
            "include_turn": {"type": "boolean", "description": "With agent or conversation_id: also return the messages of its last turn, including tool results", "default": False},
        }
    }
}
STOP_AGENT_DEFINITION = {
    "name": STOP_AGENT_TOOL,
    "description": (
        "Stop a running agent conversation you launched, when it is stuck or no longer "
        "needed. Kills its run process and keeps what it finished as error so check_agents shows its partial progress."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "conversation_id": {"type": "string", "maxLength": MAX_CONVERSATION_ID_LENGTH, "description": "Conversation id of the running agent launched by this controller"},
            "project": {"type": "string", "maxLength": MAX_PATH_LENGTH, "description": "Folder of another project where the agent runs (default: this project); its directory rules must give R"}
        },
        "required": ["conversation_id"]
    }
}
PRUNE_AGENTS_DEFINITION = {
    "name": PRUNE_AGENTS_TOOL,
    "description": (
        "Clean up old conversations of the project's agents (for example, one per scheduled run), keeping the N most "
        "recent per agent (or of agent alone). Never deletes conversations that are running or waiting for the user, "
        "and returns what was deleted and skipped."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "keep": {"type": "integer", "description": f"How many most recent conversations to keep per agent (0 to {AGENT_PRUNE_KEEP_MAX})"},
            "agent": {"type": "string", "maxLength": MAX_AGENT_ID_LENGTH, "description": "Agent id (<name> or <set>.<name>): prune only this agent's conversations (default: all agents)"},
            "project": {"type": "string", "maxLength": MAX_PATH_LENGTH, "description": "Folder of another project whose agents to prune (default: this project); its directory rules must give RW"}
        },
        "required": ["keep"]
    }
}
LAUNCH_AGENT_DEFINITION = {
    "name": LAUNCH_AGENT_TOOL,
    "description": (
        "Start an agent as a separate run that keeps going on its own after your turn ends, and return its conversation_id and "
        "run_id: either from its run-file (run_file, for example agents/report.md, which must set an agent) or given "
        "inline without a file (agent, system_prompt with its manual, prompt, and optionally profile, fallback_profile, reasoning, "
        "max_steps, timeout, conversation_id, disabled_tools and browser_session). It runs with the saved environment and permissions of its project and "
        "is never a controller; the answer also gives runs (running and max at a time on the machine). In the task, ask the agent to "
        "end with its result or the exact path of the output file you assign it (its own, never one another agent writes). "
        "With run_file, prompt replaces the run-file's task; give project to launch an agent of "
        "another project. Then follow it with check_agents, which can wait for it."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "run_file": {"type": "string", "maxLength": MAX_PATH_LENGTH, "description": "Path of the agent's run-file (.md) inside the project; leave it out to give the agent inline"},
            "prompt": {"type": "string", "maxLength": MAX_LAUNCH_PROMPT_LENGTH, "description": "Task for this run (optional when continuing an existing conversation_id; with run_file, instead of the run-file's task)"},
            "project": {"type": "string", "maxLength": MAX_PATH_LENGTH, "description": "Folder of another project to launch the agent in (default: this project); its directory rules must give X, and R to read run_file"},
            "agent": {"type": "string", "maxLength": MAX_AGENT_ID_LENGTH, "description": "Inline: agent id (<name> or <set>.<name>); default: the agent of conversation_id, or sub.<date and time> for a new one"},
            "system_prompt": {"type": "string", "maxLength": MAX_PROJECT_PROMPT_LENGTH, "description": "Inline: the agent's manual, instead of the project's system data prompt"},
            "profile": {"type": "string", "maxLength": MAX_PROFILE_NAME_LENGTH, "description": "Inline: server profile name or id (default: local)"},
            "fallback_profile": {"type": "string", "maxLength": MAX_PROFILE_NAME_LENGTH, "description": "Inline: server profile used instead only if the model of profile is not ready when the run starts"},
            "reasoning": {"type": "string", "enum": list(RUN_REASONING_LEVELS), "description": f"Inline: reasoning level (default {DEFAULT_RUN_REASONING})"},
            "max_steps": {"type": "integer", "description": f"Inline: at most this many model calls (1 to {RUN_FILE_LIMIT_KEYS['maxSteps']})"},
            "timeout": {"type": "integer", "description": f"Inline: seconds from the start before it stops (1 to {RUN_FILE_LIMIT_KEYS['timeout']})"},
            "conversation_id": {"type": "string", "maxLength": MAX_CONVERSATION_ID_LENGTH, "description": "Inline: continue this conversation of the agent, or create it with this id (default: a new one)"},
            "disabled_tools": {"type": "string", "maxLength": MAX_LAUNCH_PROMPT_LENGTH, "description": "Inline: comma-separated tools, MCP services or browser (browser_action, playwright) of the project that this agent does not get"},
            "browser_session": {"type": "string", "maxLength": 64, "description": "Inline: named persistent Playwright browser session for this project (letters, digits, '-' or '_')"},
            "engine": {"type": "string", "enum": list(RUN_ENGINES), "description": "Inline: who runs the agent: zerochat (default) or agy, the user's Antigravity CLI session, which takes only agent, system_prompt, prompt, conversation_id, timeout and model, works with the user's own permissions and needs a prompt on every launch"},
            "model": {"type": "string", "maxLength": 64, "description": "Inline, only with engine agy: the exact model id from `agy models`, with dashes and no dots, e.g. claude-sonnet-5-5-low (default: the one configured in agy)"},
            "agent_type": {"type": "string", "maxLength": 32, "description": "Inline: name of one of the project's subagent types, which sets engine, model, profile and reasoning (do not give them with it)"}
        }
    }
}
# Las de un controlador: en el servidor de la interfaz y en una ejecución controladora.
CONTROLLER_TOOL_DEFINITIONS = (CHECK_AGENTS_DEFINITION, LAUNCH_AGENT_DEFINITION, STOP_AGENT_DEFINITION, PRUNE_AGENTS_DEFINITION)


def controller_tool_definitions(subagent_types: list[dict]) -> list[dict]:
    """Las herramientas del controlador; con tipos de subagente definidos en el proyecto, launch_agent los lista (con su
    motor, modelo y descripción) y limita agent_type a sus nombres."""
    if not subagent_types:
        return list(CONTROLLER_TOOL_DEFINITIONS)
    listing = "; ".join(
        f"{item['name']} ({', '.join(str(item[key]) for key in ('engine', 'model', 'profile', 'reasoning') if key in item)})"
        + (f": {item['description']}" if "description" in item else "") for item in subagent_types)
    properties = {**LAUNCH_AGENT_DEFINITION["inputSchema"]["properties"],
                  "agent_type": {**LAUNCH_AGENT_DEFINITION["inputSchema"]["properties"]["agent_type"], "enum": [item["name"] for item in subagent_types]}}
    launch = {**LAUNCH_AGENT_DEFINITION, "description": f"{LAUNCH_AGENT_DEFINITION['description']} Subagent types of this project (agent_type): {listing}.",
              "inputSchema": {**LAUNCH_AGENT_DEFINITION["inputSchema"], "properties": properties}}
    return [launch if definition is LAUNCH_AGENT_DEFINITION else definition for definition in CONTROLLER_TOOL_DEFINITIONS]

LOCAL_TOOL_HANDLERS = {
    "list_directory": list_directory,
    "read_file": read_file,
    "write_file": write_file,
    "edit_file": edit_file,
    "run_command": run_command,
    "check_command": check_command,
    "search_files": search_files,
    "get_diagnostics": get_diagnostics,
    "browser_action": browser_action,
    "browser_fill_secret": browser_fill_secret,
    "browser_session": browser_session,
    AGENTS_TOOL: check_agents,
    LAUNCH_AGENT_TOOL: launch_agent,
    STOP_AGENT_TOOL: stop_agent,
    PRUNE_AGENTS_TOOL: prune_agents,
}


ARGUMENT_TYPES = {"string": str, "integer": int, "boolean": bool, "object": dict}


def _argument_error(name: str, value, prop: dict | None) -> str | None:
    """Por qué no vale un argumento según su propiedad del esquema, o None si vale."""
    if prop is None:
        return f"Argumento no permitido: {name}"
    expected_type = ARGUMENT_TYPES.get(prop.get("type"))
    if expected_type is None:
        return f"Tipo no admitido en la definición de '{name}': {prop.get('type')}"
    # bool es subclase de int: un booleano no vale como entero.
    if not isinstance(value, expected_type) or (expected_type is not bool and isinstance(value, bool)):
        return f"Tipo inválido para '{name}'"
    max_length = prop.get("maxLength")
    if max_length is not None and len(value) > max_length:
        return f"'{name}' excede el tamaño máximo permitido"
    return None


def validate_local_tool_arguments(tool_name: str, arguments: dict) -> str | None:
    """Valida tipos y límites de las herramientas locales a partir de su definición canónica."""
    definition = next((item for item in (*LOCAL_TOOLS_DEFINITIONS, *CONTROLLER_TOOL_DEFINITIONS) if item["name"] == tool_name), None)
    if definition is None:
        return None

    schema = definition.get("inputSchema", {})
    properties = schema.get("properties", {})
    for name, value in arguments.items():
        error = _argument_error(name, value, properties.get(name))
        if error:
            return error

    for name in schema.get("required", ()):
        if name not in arguments:
            return f"Falta el argumento obligatorio: {name}"

    if tool_name == "browser_action":
        if arguments.get("action") not in BROWSER_ACTIONS:
            return f"Acción de navegador no permitida: {arguments.get('action')}"

    return None
