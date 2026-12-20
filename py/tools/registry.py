"""Registro de las herramientas locales: definiciones publicadas al modelo, manejadores y validación de argumentos contra su esquema."""

from __future__ import annotations

from core.environment import DETECTED_OS
from core.limits import MAX_COMMAND_LENGTH, MAX_PATH_LENGTH, MAX_TOOL_TEXT_ARG_LENGTH, RUN_REASONING_LEVELS
from run_mode.run_file import DEFAULT_RUN_REASONING, RUN_FILE_LIMIT_KEYS, SEMAPHORE_TIMEOUT_MAX
from run_mode.semaphore import MAX_SEMAPHORE_SPEC_LENGTH
from storage.db import MAX_AGENT_ID_LENGTH, MAX_CONVERSATION_ID_LENGTH, MAX_PROFILE_NAME_LENGTH, MAX_PROJECT_PROMPT_LENGTH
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
from tools.browser_secret import browser_fill_secret, browser_session
from tools.filesystem import READ_FILE_DEFAULT_MAX_BYTES, edit_file, list_directory, read_file, search_files, write_file
from tools.jobs import (
    COMMAND_DEFAULT_TIMEOUT,
    COMMAND_MAX_TIMEOUT,
    CHECK_PATTERN_MAX_CHARS,
    COMMAND_MAX_WAIT,
    check_command,
    run_command,
)
from tools.knowledge import (
    KNOWLEDGE_DEFAULT_RESULTS,
    KNOWLEDGE_MAX_QUERY_CHARS,
    KNOWLEDGE_MAX_RESULTS,
    KNOWLEDGE_READ_MAX_NEIGHBORS,
    knowledge_documents,
    knowledge_image,
    knowledge_read,
    knowledge_search,
)
from web.notify import NOTIFY_MODES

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
    },
    {
        "name": "knowledge_search",
        "description": (
            "Search the active knowledge branches (documents the user indexed) by key words, ranked by relevance (BM25). "
            "Check this first before web search when the question may relate to the user's indexed documents. "
            "Use short key terms in the documents' language; returns snippets with chunk_id for knowledge_read. "
            "Pass document (a document_id or part of its title) to search a single source."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "maxLength": KNOWLEDGE_MAX_QUERY_CHARS, "description": "Key words to search (no quotes or operators)"},
                "document": {"type": "string", "maxLength": 256, "description": "Optional document_id or part of a document title to restrict the search"},
                "limit": {"type": "integer", "description": f"Number of results (default {KNOWLEDGE_DEFAULT_RESULTS}, max {KNOWLEDGE_MAX_RESULTS})", "default": KNOWLEDGE_DEFAULT_RESULTS}
            },
            "required": ["query"]
        }
    },
    {
        "name": "knowledge_documents",
        "description": "List the documents in the active knowledge branches with their document_id, chunks, images, branch and language.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "filter": {"type": "string", "maxLength": 256, "description": "Optional text that the title or path must contain"}
            }
        }
    },
    {
        "name": "knowledge_read",
        "description": (
            "Read the full text of a knowledge chunk by chunk_id (<document_id>:chunk:<n>), or pass a document_id directly to read from chunk 0 without searching first, "
            f"optionally with up to {KNOWLEDGE_READ_MAX_NEIGHBORS} neighboring chunks before and after. "
            "Images appear as ![label](rag-image://...) references for knowledge_image."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "chunk_id": {"type": "string", "maxLength": 200, "description": "chunk_id from knowledge_search or a document_id"},
                "before": {"type": "integer", "description": f"Chunks to include before it (0-{KNOWLEDGE_READ_MAX_NEIGHBORS})", "default": 0},
                "after": {"type": "integer", "description": f"Chunks to include after it (0-{KNOWLEDGE_READ_MAX_NEIGHBORS})", "default": 0}
            },
            "required": ["chunk_id"]
        }
    },
    {
        "name": "knowledge_image",
        "description": (
            "View an image of a knowledge document referenced as rag-image://<document_id>:<image_id> (needs vision). "
            "To show the image to the user in chat, embed ![description](rag-image://<document_id>:<image_id>) directly in Markdown; never use local file paths."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "ref": {"type": "string", "maxLength": 200, "description": "Image reference rag-image://<document_id>:<image_id>"}
            },
            "required": ["ref"]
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
        "max_steps, max_tokens, timeout, conversation_id, browser_session, semaphore and semaphore_timeout). It runs with the tools and permissions of its project and "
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
            "project": {"type": "string", "maxLength": MAX_PATH_LENGTH, "description": "Folder of another project to launch the agent in (default: this project); its directory rules must grant R on the folder and any run_file"},
            "agent": {"type": "string", "maxLength": MAX_AGENT_ID_LENGTH, "description": "Inline: agent id (<name> or <set>.<name>); default: the agent of conversation_id, or sub.<date and time> for a new one"},
            "system_prompt": {"type": "string", "maxLength": MAX_PROJECT_PROMPT_LENGTH, "description": "Inline: the agent’s operational manual, used alongside global formatting instructions"},
            "profile": {"type": "string", "maxLength": MAX_PROFILE_NAME_LENGTH, "description": "Inline: server profile name or id (default: local)"},
            "fallback_profile": {"type": "string", "maxLength": MAX_PROFILE_NAME_LENGTH, "description": "Inline: server profile (model or CLI agent) that repeats the turn once if profile could not reach its model"},
            "reasoning": {"type": "string", "enum": list(RUN_REASONING_LEVELS), "description": f"Inline: reasoning level (default {DEFAULT_RUN_REASONING})"},
            "max_steps": {"type": "integer", "description": f"Inline: at most this many model calls (1 to {RUN_FILE_LIMIT_KEYS['maxSteps']})"},
            "max_tokens": {"type": "integer", "description": f"Inline: stop once accumulated usage (prompt + completion tokens) passes this cap (1 to {RUN_FILE_LIMIT_KEYS['maxTokens']})"},
            "timeout": {"type": "integer", "description": f"Inline: seconds from the start before it stops (1 to {RUN_FILE_LIMIT_KEYS['timeout']})"},
            "conversation_id": {"type": "string", "maxLength": MAX_CONVERSATION_ID_LENGTH, "description": "Inline: continue this conversation of the agent, or create it with this id (default: a new one)"},
            "browser_session": {"type": "string", "maxLength": 64, "description": "Inline: named persistent Playwright browser session for this project (letters, digits, '-' or '_')"},
            "semaphore": {"type": "string", "maxLength": MAX_SEMAPHORE_SPEC_LENGTH, "description": "Inline: named semaphore (<name> or <name>:<1..8>, default concurrency 1) shared across runs in ~/zerochat/locks"},
            "semaphore_timeout": {"type": "integer", "description": f"Inline: max seconds to wait for semaphore (1 to {SEMAPHORE_TIMEOUT_MAX}; default: wait up to the run's total timeout)"},
            "notify": {"type": "string", "enum": list(NOTIFY_MODES), "description": "Inline: ntfy alert mode on finish (never, attention, always; default never)"}
        }
    }
}
# Las de un controlador: en el servidor de la interfaz y en una ejecución controladora.
CONTROLLER_TOOL_DEFINITIONS = (CHECK_AGENTS_DEFINITION, LAUNCH_AGENT_DEFINITION, STOP_AGENT_DEFINITION, PRUNE_AGENTS_DEFINITION)

LOCAL_TOOL_HANDLERS = {
    "list_directory": list_directory,
    "read_file": read_file,
    "write_file": write_file,
    "edit_file": edit_file,
    "run_command": run_command,
    "check_command": check_command,
    "search_files": search_files,
    "browser_fill_secret": browser_fill_secret,
    "browser_session": browser_session,
    "knowledge_search": knowledge_search,
    "knowledge_documents": knowledge_documents,
    "knowledge_read": knowledge_read,
    "knowledge_image": knowledge_image,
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

    return None
