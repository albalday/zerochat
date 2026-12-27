"""Reglas de permisos sin estado: políticas, reglas de directorio, patrones de comando y ofertas de regla."""

from __future__ import annotations

import dataclasses
import re
from pathlib import Path

from core.environment import DETECTED_OS
from security.context import normalize_directory_path

# Shell con la que run_command ejecuta los comandos (tools/jobs.py): PowerShell en Windows y sh en el resto.
# Los comandos se parten y se leen con sus reglas: en PowerShell la \ es un carácter más (C:\x), el escape
# es la comilla invertida y dentro de comillas la comilla se repite ('it''s').
COMMAND_SHELL = "powershell" if DETECTED_OS == "windows" else "posix"

POLICY_ALLOW = "allow"
POLICY_DENY = "deny"
POLICY_ASK = "ask"
POLICY_PRIORITY = {POLICY_ALLOW: 1, POLICY_ASK: 2, POLICY_DENY: 3}
SCOPE_PERMANENT = "permanent"
SCOPE_SESSION = "session"
AUTHORIZE_DECISIONS = ("allow_once", "allow_session", "allow_project", "allow_always", "allow_server_always")
DIRECTORY_RULE_PATTERN = re.compile(r"^([RWX]+):(.+)$")
COMMAND_TOOL = "run_command"
JOB_CONTROL_TOOL = "check_command"
# Herramientas integradas que acceden al sistema de archivos por su argumento de ruta.
READ_PATH_TOOLS = frozenset(("read_file", "list_directory", "search_files"))
WRITE_PATH_TOOLS = frozenset(("edit_file", "write_file"))
DIRECTORY_PATH_TOOLS = frozenset(("list_directory", "search_files"))
MAX_COMMAND_PATTERNS = 200
COMMAND_RULE_PREFIX = re.compile(r"^(allow|ask|deny)\s*:\s*(.*)$", re.IGNORECASE)
COMMAND_PATTERN_FORBIDDEN = re.compile(r"[;&|<>\n\r\0]")
TOOL_PATTERN_FORBIDDEN = re.compile(r"[\s\n\r\0]")
SUBCOMMAND_TOKEN = re.compile(r"[A-Za-z][A-Za-z0-9_.:-]*")
# PowerShell también acepta como comillas las tipográficas: se leen como las ASCII.
_POWERSHELL_QUOTES = str.maketrans({"\u2018": "'", "\u2019": "'", "\u201a": "'", "\u201b": "'",
                                    "\u201c": '"', "\u201d": '"', "\u201e": '"'})
# Conectores estructurales de shell que preceden o cierran subcomandos normales.
_CONTROL_PREFIXES = frozenset(("if", "elif", "then", "else", "do", "while", "until", "!", "{"))
_CONTROL_CLOSERS = frozenset(("fi", "done", "esac", "}", "then", "else", "do"))
# Wrappers transparentes cuya acción real es el comando que envuelven.
_SIMPLE_WRAPPERS = frozenset(("nohup", "exec"))
_FLAG_WRAPPERS = frozenset(("command", "time", "builtin"))
_ENV_ASSIGNMENT = re.compile(r"[A-Za-z_][A-Za-z0-9_]*=.*")
_HEREDOC_OP = re.compile(r"<<(-?)\s*(?:'([^']+)'|\"([^\"]+)\"|\\(\S+)|([A-Za-z_][A-Za-z0-9_-]*))")
_DESCRIPTOR_REDIR = re.compile(r"(?:\d*|\*)?>&[012-](?=[\s;&|)]|$)")
_REDIR_OP = re.compile(r"(?:\d*|\*)?(?:>>>|<<<|&>>|&>|>>|>|<)")
# Aliases de cambio de directorio en POSIX y PowerShell.
_CD_NAMES_POSIX = frozenset(("cd", "pushd"))
_CD_NAMES_POWERSHELL = frozenset(("cd", "set-location", "sl", "chdir", "push-location", "pushd"))
# Órdenes que actúan sobre todo el sistema (privilegios, discos, energía, servicios): frenos base por defecto.
WORKSPACE_TRUST_GLOBAL_COMMANDS = frozenset([
    "sudo", "su", "doas", "pkexec", "run0", "mkfs", "reboot", "shutdown", "poweroff", "halt", "systemctl"
])
# Elevadores de privilegios que preceden al programa real al sugerir patrones acotados en tarjetas de confirmación.
_PRIVILEGE_WRAPPERS = frozenset(("sudo", "doas", "pkexec", "run0", "gsudo"))
_PRIVILEGE_VALUE_FLAGS = frozenset((
    "-u", "-g", "-C", "-D", "-R", "-T", "-h", "-p", "-r", "-t",
    "--user", "--group", "--chdir", "--chroot", "--other-user", "--prompt", "--role", "--type",
))
# Las de Windows solo cuentan con PowerShell: en sh, 'npm run format' no formatea ningún disco.
POWERSHELL_GLOBAL_COMMANDS = WORKSPACE_TRUST_GLOBAL_COMMANDS | frozenset([
    "runas", "gsudo", "format", "diskpart", "bcdedit", "restart-computer", "stop-computer", "format-volume",
    "clear-disk", "initialize-disk", "stop-service", "restart-service", "set-service"
])
# Contexto de cada carácter de una palabra (ShellWord.quoting): sin comillas, entre comillas dobles, y literal
# (entre comillas simples o escapado). En PowerShell todo lo entrecomillado cuenta como comillas dobles.
_UNQUOTED, _DOUBLE, _SINGLE, _ESCAPED = " ", '"', "'", "\\"
# Variables de ruta conocidas que se expanden al validar rutas en comandos.
_PATH_VARIABLE_REF = re.compile(r"\$(?:\{(HOME|PWD)\}|(HOME|PWD)(?![A-Za-z0-9_]))")
_PATH_VARIABLE_ASSIGN = re.compile(r"^(?:HOME|PWD)=")
_PATH_VARIABLE_SETTERS = frozenset(("export", "unset", "read", "declare", "typeset", "local"))
_UNRESOLVED_VAR_REF = re.compile(r"\$(?:\(\)|\{[^}]+\}|[A-Za-z_][A-Za-z0-9_]*)")
_URL_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://")
_GIT_SCP_URL = re.compile(r"^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:")
_WINDOWS_DRIVE_PATH = re.compile(r"^[A-Za-z]:[\\/]")
_SYSTEM_EXEC_PREFIXES_POSIX = ("/usr/bin/", "/bin/", "/usr/local/bin/", "/sbin/", "/usr/sbin/", "/opt/homebrew/bin/")
_DEV_SAFE_PATHS = frozenset(("/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/zero"))
# Comandos cuyo objetivo principal sobre rutas es escritura o borrado (exigen W en directoryRules).
_COPY_WRITE_COMMANDS = frozenset(("cp", "ln", "install", "copy-item"))
_MODE_FIRST_WRITE_COMMANDS = frozenset(("chmod", "chown"))
_WRITE_COMMANDS = _COPY_WRITE_COMMANDS | _MODE_FIRST_WRITE_COMMANDS | frozenset((
    "rm", "rmdir", "mv", "mkdir", "touch", "dd", "truncate", "tee",
    "del", "erase", "remove-item", "move-item", "new-item", "set-content", "add-content",
    "out-file", "clear-content", "rename-item",
))


@dataclasses.dataclass(frozen=True)
class ShellWord:
    """Una palabra tal como la recibe el programa (`text`) y, por carácter, el contexto en que la leyó la shell
    (`quoting`: _UNQUOTED, _DOUBLE, _SINGLE o _ESCAPED)."""
    text: str
    quoting: str

    def expands(self, index: int) -> bool:
        """Si la shell expande lo que hay en esa posición ($, `): fuera de comillas o entre comillas dobles."""
        return self.quoting[index] in (_UNQUOTED, _DOUBLE)


@dataclasses.dataclass(frozen=True)
class ParsedCommand:
    """Subcomando limpio tras normalizar sintaxis de shell, redirecciones, asignaciones iniciales y wrappers."""
    words: tuple[ShellWord, ...]
    env_values: tuple[ShellWord, ...] = ()
    reads: tuple[str, ...] = ()
    writes: tuple[str, ...] = ()
    enter_subshells: int = 0
    exit_subshells: int = 0

    @property
    def raw(self) -> str:
        """Texto normalizado del subcomando (palabras unidas por un espacio)."""
        return " ".join(w.text for w in self.words)


def _is_absolute_rule_path(path: str) -> bool:
    return path.startswith("/") or bool(re.match(r"^[A-Za-z]:(?:/|$)", path))


def parse_directory_rule(raw_rule: str) -> dict | None:
    """Parsea una regla '<permisos>:path' (combinación sin repetidos de R, W, X) normalizando su ruta.
    Las rutas relativas al proyecto se normalizan con prefijo `./` (o `.` para la raíz del proyecto)."""
    if not isinstance(raw_rule, str):
        return None
    match = DIRECTORY_RULE_PATTERN.match(raw_rule.strip())
    if not match:
        return None
    raw_access = match.group(1)
    if len(set(raw_access)) != len(raw_access):
        return None
    access = "".join(ch for ch in ("R", "W", "X") if ch in raw_access)
    raw_path = match.group(2)
    path = normalize_directory_path(raw_path)
    if not path:
        return None
    if not _is_absolute_rule_path(path) and path != ".":
        path = f"./{path}"
    return {"access": access, "path": path, "rule": f"{access}:{path}"}


def relativize_directory_rule(raw_rule: str, project_key: str) -> str:
    """Si la regla apunta al proyecto `project_key` o a un subárbol suyo, la expresa como relativa (`./...` o `.`)."""
    parsed = parse_directory_rule(raw_rule)
    if not parsed:
        return str(raw_rule)
    clean_proj = normalize_directory_path(str(project_key or "")).rstrip("/")
    path = parsed["path"]
    if not clean_proj or not _is_absolute_rule_path(path):
        return parsed["rule"]
    cmp_path = path.lower() if DETECTED_OS in ("windows", "macos") else path
    cmp_proj = clean_proj.lower() if DETECTED_OS in ("windows", "macos") else clean_proj
    if cmp_path == cmp_proj:
        return f"{parsed['access']}:."
    if cmp_path.startswith(f"{cmp_proj}/"):
        rest = path[len(clean_proj) + 1:]
        return f"{parsed['access']}:./{rest}"
    return parsed["rule"]


def matches_directory_pattern(path: str, pattern: str) -> bool:
    """Comprueba si una ruta cumple un patrón con soporte para /** y prefijos."""
    if pattern.endswith("/**") and path == pattern[:-3]:
        return True
    if "*" not in pattern:
        if path == pattern:
            return True
        prefix = pattern if pattern.endswith("/") else f"{pattern}/"
        if path.startswith(prefix):
            return True
    # /**/ también casa ninguna carpeta intermedia: /a/**/b cubre /a/b.
    escaped = re.escape(pattern).replace(r"\*\*/", "(?:.*/)?").replace(r"\*\*", ".*").replace(r"\*", "[^/]*")
    return bool(re.fullmatch(escaped, path))


# Shells cuyo `-c` se analiza como el comando que llevan dentro.
WRAPPER_SHELLS = ("bash", "sh", "zsh", "dash")


def _find_heredoc_in_line(line: str, quote: str = "") -> tuple[re.Match | None, str]:
    """Encuentra el primer operador `<<` fuera de comillas en una línea POSIX y devuelve el estado de comillas final."""
    match: re.Match | None = None
    in_word = bool(quote)
    i = 0
    while i < len(line):
        ch = line[i]
        if quote:
            if quote == _DOUBLE and ch == "\\" and i + 1 < len(line):
                i += 2
                continue
            if ch == quote:
                quote = ""
        elif ch == "\\" and i + 1 < len(line):
            in_word = True
            i += 2
            continue
        elif ch in (_SINGLE, _DOUBLE):
            quote = ch
            in_word = True
        elif ch == "#" and not in_word:
            break
        elif match is None and line.startswith("<<", i) and not line.startswith("<<<", i):
            found = _HEREDOC_OP.match(line, i)
            if found:
                match = found
                in_word = False
                i = found.end()
                continue
            in_word = False
        elif ch in " \t;&|()<>":
            in_word = False
        else:
            in_word = True
        i += 1
    return match, quote


def _extract_substs_from_text(text: str) -> list[str]:
    """Extrae sustituciones `$(...)` y `` `...` `` de un texto expandible (p. ej. cuerpo de heredoc sin comillas)."""
    scanner = _PosixScanner(text)
    scanner.quote = _DOUBLE
    scanner.run()
    return scanner.substs


def _extract_heredocs_posix(cmd: str) -> tuple[str, list[str]]:
    """Consume bloques heredoc (`<< 'EOF'`, `<< EOF`, `<<-EOF`) para que su cuerpo no rompa el particionado."""
    if "<<" not in cmd:
        return cmd, []
    lines = cmd.split("\n")
    out_lines: list[str] = []
    extra_substs: list[str] = []
    idx = 0
    quote = ""
    while idx < len(lines):
        line = lines[idx]
        match, quote = _find_heredoc_in_line(line, quote)
        if not match:
            out_lines.append(line)
            idx += 1
            continue
        strip_tabs = bool(match.group(1))
        delim = match.group(2) or match.group(3) or match.group(4) or match.group(5)
        quoted = bool(match.group(2) or match.group(3) or match.group(4))
        cleaned_line = line[:match.start()] + line[match.end():]
        body_lines: list[str] = []
        idx += 1
        while idx < len(lines):
            candidate = lines[idx].lstrip("\t") if strip_tabs else lines[idx]
            idx += 1
            if candidate == delim:
                break
            body_lines.append(candidate)
        if not quoted and body_lines:
            extra_substs.extend(_extract_substs_from_text("\n".join(body_lines)))
        # Si la línea tras el delimitador cierra un `"$(cat <<'EOF'...)"` (empieza por `)`), unirla a la misma línea.
        if idx < len(lines) and lines[idx].startswith(")"):
            _, quote = _find_heredoc_in_line(lines[idx], quote)
            cleaned_line += lines[idx]
            idx += 1
        out_lines.append(cleaned_line)
    return "\n".join(out_lines), extra_substs


class _PosixScanner:
    """Escáner tolerante de shell POSIX: emite tokens tipados y extrae sustituciones `$(...)` y `` `...` ``."""

    def __init__(self, command: str):
        self.command, self.i, self.quote, self.in_word = command, 0, "", False
        self.tokens: list[tuple[str, object]] = []
        self.substs: list[str] = []
        self.chars: list[str] = []
        self.contexts: list[str] = []

    def run(self) -> tuple[list[tuple[str, object]], list[str]] | None:
        steps = {_SINGLE: self._single_quoted, _DOUBLE: self._double_quoted}
        while self.i < len(self.command):
            if self.quote != _SINGLE and self.command.startswith("\\\n", self.i):
                self.i += 2
            elif not steps.get(self.quote, self._unquoted)():
                return None
        if self.quote:
            return None
        self._end_word()
        return self.tokens, self.substs

    def _add(self, text: str, context: str) -> None:
        self.chars.append(text)
        self.contexts.append(context * len(text))
        self.in_word = True

    def _end_word(self) -> None:
        if self.in_word:
            self.tokens.append(("word", ShellWord("".join(self.chars), "".join(self.contexts))))
        self.chars, self.contexts, self.in_word = [], [], False

    def _single_quoted(self) -> bool:
        ch = self.command[self.i]
        if ch == _SINGLE:
            self.quote = ""
        else:
            self._add(ch, _SINGLE)
        self.i += 1
        return True

    def _double_quoted(self) -> bool:
        ch, two = self.command[self.i], self.command[self.i:self.i + 2]
        if ch == "\\" and two[1:] in ("$", "`", '"', "\\"):
            self._add(two[1], _ESCAPED)
            self.i += 2
            return True
        if two == "$(":
            return self._scan_paren_subst(_DOUBLE)
        if ch == "`":
            return self._scan_backtick_subst(_DOUBLE)
        if ch == _DOUBLE:
            self.quote = ""
        else:
            self._add(ch, _DOUBLE)
        self.i += 1
        return True

    def _unquoted(self) -> bool:
        ch, two = self.command[self.i], self.command[self.i:self.i + 2]
        if ch == "\\":
            if len(two) < 2:
                return False
            self._add(two[1], _ESCAPED)
            self.i += 2
            return True
        if ch in (_SINGLE, _DOUBLE):
            self.quote, self.in_word = ch, True
            self.i += 1
            return True
        if ch == "#" and not self.in_word:
            nl = self.command.find("\n", self.i)
            self.i = len(self.command) if nl == -1 else nl
            return True
        if two == "$(":
            return self._scan_paren_subst(_UNQUOTED)
        if ch == "`":
            return self._scan_backtick_subst(_UNQUOTED)
        return self._unquoted_operator_or_char(ch, two)

    def _unquoted_operator_or_char(self, ch: str, two: str) -> bool:
        if self._scan_redirection():
            return True
        if two in ("&&", "||") or ch in ";|&\n\r":
            self._end_word()
            sep = two if two in ("&&", "||") else ch
            self.tokens.append(("sep", sep))
            self.i += len(sep)
            return True
        if ch in "()":
            self._end_word()
            self.tokens.append(("open" if ch == "(" else "close", ch))
            self.i += 1
            return True
        if ch in " \t":
            self._end_word()
        else:
            self._add(ch, _UNQUOTED)
        self.i += 1
        return True

    def _scan_redirection(self) -> bool:
        ch = self.command[self.i]
        if not (ch in "<>&" or (ch.isdigit() and not self.in_word)):
            return False
        desc = _DESCRIPTOR_REDIR.match(self.command, self.i)
        if desc:
            self._end_word()
            self.i = desc.end()
            return True
        if ch == "&" and not self.command.startswith("&>", self.i):
            return False
        redir = _REDIR_OP.match(self.command, self.i)
        if not redir:
            return False
        self._end_word()
        self.tokens.append(("redir", redir.group(0)))
        self.i = redir.end()
        return True

    def _scan_paren_subst(self, context: str) -> bool:
        """Extrae `$(...)` respetando paréntesis y comillas anidadas; en caso de duda, falla solo si no cierra."""
        start = self.i + 2
        depth, quote, j = 1, "", start
        while j < len(self.command) and depth > 0:
            c = self.command[j]
            if quote == _SINGLE:
                quote = "" if c == _SINGLE else quote
            elif quote == _DOUBLE:
                if c == "\\" and j + 1 < len(self.command):
                    j += 2
                    continue
                quote = "" if c == _DOUBLE else quote
            elif c == "\\" and j + 1 < len(self.command):
                j += 2
                continue
            elif c in (_SINGLE, _DOUBLE):
                quote = c
            elif c == "(":
                depth += 1
            elif c == ")":
                depth -= 1
            j += 1
        if depth != 0:
            return False
        inner = self.command[start:j - 1].strip()
        if inner:
            self.substs.append(inner)
        self._add("$()", context)
        self.i = j
        return True

    def _scan_backtick_subst(self, context: str) -> bool:
        start = self.i + 1
        j = start
        while j < len(self.command):
            if self.command[j] == "\\" and j + 1 < len(self.command):
                j += 2
                continue
            if self.command[j] == "`":
                inner = self.command[start:j].strip()
                if inner:
                    self.substs.append(inner)
                self._add("$()", context)
                self.i = j + 1
                return True
            j += 1
        return False


class _PowerShellScanner:
    """Escáner tolerante de PowerShell: comillas tipográficas y repetidas, `#` comentarios, `$(...)` y redirecciones."""

    def __init__(self, cmd: str):
        self.text = cmd.translate(_POWERSHELL_QUOTES)
        self.i, self.quote, self.in_word = 0, "", False
        self.chars, self.contexts = "", ""
        self.tokens: list[tuple[str, object]] = []
        self.substs: list[str] = []

    def run(self) -> tuple[list[tuple[str, object]], list[str]] | None:
        while self.i < len(self.text):
            ok = self._step_quoted() if self.quote else self._step_unquoted()
            if not ok:
                return None
        if self.quote:
            return None
        self._end_word()
        return self.tokens, self.substs

    def _end_word(self) -> None:
        if self.in_word:
            self.tokens.append(("word", ShellWord(self.chars, self.contexts)))
        self.chars, self.contexts, self.in_word = "", "", False

    def _add(self, text: str, context: str) -> None:
        self.chars += text
        self.contexts += context * len(text)
        self.in_word = True

    def _scan_ps_subst(self, context: str) -> bool:
        end_idx = _find_ps_subst_end(self.text, self.i + 2)
        if end_idx is None:
            return False
        inner = self.text[self.i + 2:end_idx].strip()
        if inner:
            self.substs.append(inner)
        self._add("$()", context)
        self.i = end_idx + 1
        return True

    def _step_quoted(self) -> bool:
        ch = self.text[self.i]
        if self.quote == '"' and ch == "`" and self.i + 1 < len(self.text):
            self._add(_ps_escape_char(self.text[self.i + 1]), _ESCAPED)
            self.i += 2
            return True
        if self.quote == '"' and self.text[self.i:self.i + 2] == "$(":
            return self._scan_ps_subst(_DOUBLE)
        if ch == self.quote and self.text[self.i + 1:self.i + 2] == self.quote:
            self._add(ch, _DOUBLE)
            self.i += 2
            return True
        if ch == self.quote:
            self.quote = ""
        else:
            self._add(ch, _DOUBLE)
        self.i += 1
        return True

    def _step_unquoted(self) -> bool:
        ch, two = self.text[self.i], self.text[self.i:self.i + 2]
        if ch == "`":
            if self.i + 1 >= len(self.text):
                return False
            nxt = self.text[self.i + 1]
            if nxt != "\n":
                self._add(_ps_escape_char(nxt), _ESCAPED)
            self.i += 2
            return True
        if ch in "'\"":
            self.quote, self.in_word = ch, True
            self.i += 1
            return True
        if ch == "#" and not self.in_word:
            nl = self.text.find("\n", self.i)
            self.i = len(self.text) if nl == -1 else nl
            return True
        if two == "$(":
            return self._scan_ps_subst(_UNQUOTED)
        return self._step_operator_or_char(ch, two)

    def _step_operator_or_char(self, ch: str, two: str) -> bool:
        if (ch in "<>*" or (ch.isdigit() and not self.in_word)) and _match_ps_redir(self.text, self.i, self.tokens, self._end_word):
            self.i = _advance_ps_redir(self.text, self.i)
            return True
        if two in ("&&", "||") or ch in ";|\n\r{}":
            self._end_word()
            sep = two if two in ("&&", "||") else (";" if ch in "{}" else ch)
            self.tokens.append(("sep", sep))
            self.i += len(two) if two in ("&&", "||") else 1
            return True
        if ch in "()":
            self._end_word()
            self.tokens.append(("open" if ch == "(" else "close", ch))
            self.i += 1
            return True
        if ch.isspace():
            self._end_word()
        else:
            self.chars, self.contexts, self.in_word = self.chars + ch, self.contexts + _UNQUOTED, True
        self.i += 1
        return True


def _scan_powershell(cmd: str) -> tuple[list[tuple[str, object]], list[str]] | None:
    return _PowerShellScanner(cmd).run()


def _ps_escape_char(ch: str) -> str:
    return {"n": "\n", "r": "\r", "t": "\t", "0": "\0"}.get(ch, ch)


def _find_ps_subst_end(text: str, start: int) -> int | None:
    depth, quote, j = 1, "", start
    while j < len(text) and depth > 0:
        c = text[j]
        if quote:
            if quote == '"' and c == "`" and j + 1 < len(text):
                j += 2
                continue
            if c == quote and text[j + 1:j + 2] == quote:
                j += 2
                continue
            quote = "" if c == quote else quote
        elif c == "`" and j + 1 < len(text):
            j += 2
            continue
        elif c in "'\"":
            quote = c
        elif c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
        j += 1
    return j - 1 if depth == 0 else None


def _match_ps_redir(text: str, pos: int, tokens: list[tuple[str, object]], end_word) -> bool:
    if _DESCRIPTOR_REDIR.match(text, pos):
        end_word()
        return True
    redir = _REDIR_OP.match(text, pos)
    if redir and not (text[pos] == "*" and not redir.group(0).startswith("*>")):
        end_word()
        tokens.append(("redir", redir.group(0)))
        return True
    return False


def _advance_ps_redir(text: str, pos: int) -> int:
    desc = _DESCRIPTOR_REDIR.match(text, pos)
    if desc:
        return desc.end()
    redir = _REDIR_OP.match(text, pos)
    return redir.end() if redir else pos + 1


class _PosixDialect:
    @staticmethod
    def scan(cmd: str) -> tuple[list[tuple[str, object]], list[str]] | None:
        return _PosixScanner(cmd).run()

    preprocess = staticmethod(_extract_heredocs_posix)
    shell_wrappers = True
    path_variables = True
    cd_names = _CD_NAMES_POSIX
    null_sink = "/dev/null"
    global_commands = WORKSPACE_TRUST_GLOBAL_COMMANDS
    extra_rules: tuple[str, ...] = ()
    path_separators = "/"

    def normalize_case(self, text: str) -> str:
        return text

    def normalize_path(self, text: str) -> str:
        return text

    def executable_name(self, token: str) -> str:
        return token.rsplit("/", 1)[-1]

    def executable_aliases(self, token: str) -> tuple[str, ...]:
        base = self.executable_name(token)
        return base, base.lower()

    def is_absolute_path(self, text: str) -> bool:
        # Descarta patrones de sed, awk y grep con un primer directorio inexistente.
        return text.startswith("/") and Path(*Path(text).parts[:2]).exists()

    def is_system_executable(self, path: str) -> bool:
        return path.startswith(_SYSTEM_EXEC_PREFIXES_POSIX)


class _PowerShellDialect(_PosixDialect):
    scan = staticmethod(_scan_powershell)
    shell_wrappers = False
    path_variables = False
    cd_names = _CD_NAMES_POWERSHELL
    null_sink = "$null"
    global_commands = POWERSHELL_GLOBAL_COMMANDS
    extra_rules = ("ask: start-process *runas*",)
    path_separators = "/\\"

    @staticmethod
    def preprocess(cmd: str) -> tuple[str, list[str]]:
        return cmd, []

    def normalize_case(self, text: str) -> str:
        return text.lower()

    def normalize_path(self, text: str) -> str:
        return text.replace("\\", "/")

    def executable_name(self, token: str) -> str:
        return self.normalize_path(token).rsplit("/", 1)[-1].removesuffix(".exe")

    def executable_aliases(self, token: str) -> tuple[str, ...]:
        return (self.executable_name(token),)

    def is_absolute_path(self, text: str) -> bool:
        return text.startswith(("/", "\\")) or bool(_WINDOWS_DRIVE_PATH.match(text))

    def is_system_executable(self, path: str) -> bool:
        return self.normalize_path(path.lower()).startswith(("c:/windows/system32/", "c:/windows/syswow64/"))


_POWERSHELL_DIALECT = _PowerShellDialect()
_SHELL_DIALECTS = {"posix": _PosixDialect(), "powershell": _POWERSHELL_DIALECT}


def _shell_dialect() -> _PosixDialect:
    return _SHELL_DIALECTS[COMMAND_SHELL]


def _strip_leading_env_and_wrappers(words: list[ShellWord]) -> tuple[list[ShellWord] | None, list[ShellWord], list[ShellWord]]:
    """Retira asignaciones `VAR=val` iniciales y wrappers transparentes; devuelve (palabras | None si es opaco, env_vals, chdirs)."""
    env_vals: list[ShellWord] = []
    chdirs: list[ShellWord] = []
    cur = list(words)
    changed = True
    while changed and cur:
        changed = False
        while cur and _ENV_ASSIGNMENT.fullmatch(cur[0].text):
            val_text = cur[0].text.split("=", 1)[1]
            if val_text and not _is_bare_root_separator(val_text):
                eq_idx = cur[0].text.index("=") + 1
                env_vals.append(ShellWord(val_text, cur[0].quoting[eq_idx:]))
            cur = cur[1:]
            changed = True
        if not cur:
            break
        head = _shell_dialect().normalize_case(cur[0].text.rsplit("/", 1)[-1])
        rest, opaque = _unwrap_transparent_prefix(head, cur[1:], env_vals, chdirs)
        if opaque:
            return None, env_vals, chdirs
        if rest is not None and rest:
            cur = rest
            changed = True
    return cur, env_vals, chdirs


def _unwrap_env_prefix(rest: list[ShellWord], env_vals: list[ShellWord], chdirs: list[ShellWord]) -> tuple[list[ShellWord], bool]:
    idx = 0
    while idx < len(rest):
        tok = rest[idx].text
        if tok == "--":
            return rest[idx + 1:], False
        if tok in ("-S", "--split-string") or tok.startswith(("-S", "--split-string=")):
            return [], True
        if tok in ("-C", "--chdir") and idx + 1 < len(rest):
            chdirs.append(rest[idx + 1])
            idx += 2
        elif tok.startswith("--chdir="):
            chdirs.append(ShellWord(tok[8:], rest[idx].quoting[8:]))
            idx += 1
        elif tok.startswith("-C") and len(tok) > 2:
            chdirs.append(ShellWord(tok[2:], rest[idx].quoting[2:]))
            idx += 1
        elif tok in ("-u", "--unset") and idx + 1 < len(rest):
            idx += 2
        elif tok.startswith("-"):
            idx += 1
        elif _ENV_ASSIGNMENT.fullmatch(tok):
            eq_idx = tok.index("=") + 1
            val_text = tok[eq_idx:]
            if val_text and not _is_bare_root_separator(val_text):
                env_vals.append(ShellWord(val_text, rest[idx].quoting[eq_idx:]))
            idx += 1
        else:
            break
    return rest[idx:], False


def _unwrap_transparent_prefix(
    head: str, rest: list[ShellWord], env_vals: list[ShellWord], chdirs: list[ShellWord]
) -> tuple[list[ShellWord] | None, bool]:
    if not rest:
        return None, False
    if head in _SIMPLE_WRAPPERS:
        return rest, False
    if head in _FLAG_WRAPPERS:
        return _skip_flags(rest, value_flags=frozenset()), False
    if head == "env":
        return _unwrap_env_prefix(rest, env_vals, chdirs)
    if head == "nice":
        return _skip_flags(rest, value_flags=frozenset(("-n", "--adjustment"))), False
    if head == "stdbuf":
        return _skip_flags(rest, value_flags=frozenset(("-i", "-o", "-e"))), False
    if head == "timeout":
        after = _skip_flags(rest, value_flags=frozenset(("-k", "-s", "--kill-after", "--signal")))
        return (after[1:] if len(after) > 1 else None), False
    return None, False


def _skip_flags(words: list[ShellWord], value_flags: frozenset[str]) -> list[ShellWord]:
    idx = 0
    while idx < len(words):
        tok = words[idx].text
        if tok == "--":
            return words[idx + 1:]
        if tok in value_flags and idx + 1 < len(words):
            idx += 2
        elif tok.startswith("-") and len(tok) > 1:
            idx += 1
        else:
            break
    return words[idx:]


def _extract_segment_parts(group: list[tuple[str, object]]) -> tuple[list[ShellWord], list[str], list[str]]:
    """Separa palabras reales de las redirecciones de un segmento (`>` -> writes, `<` -> reads, `/dev/null` descartado)."""
    words: list[ShellWord] = []
    reads: list[str] = []
    writes: list[str] = []
    idx = 0
    while idx < len(group):
        kind, payload = group[idx]
        if kind == "redir":
            op = str(payload)
            if idx + 1 < len(group) and group[idx + 1][0] == "word":
                target = group[idx + 1][1].text  # pyright: ignore[reportAttributeAccessIssue]
                idx += 2
                if op == "<<<" or _is_null_sink(target):
                    continue
                if "<" in op:
                    reads.append(target)
                if ">" in op:
                    writes.append(target)
            else:
                idx += 1
            continue
        if kind == "word":
            words.append(payload)  # pyright: ignore[reportArgumentType]
        idx += 1
    return words, reads, writes


def _is_null_sink(target: str) -> bool:
    dialect = _shell_dialect()
    return dialect.normalize_case(target) == dialect.null_sink


def _strip_control_keywords(words: list[ShellWord]) -> tuple[list[ShellWord], list[ShellWord]]:
    """Quita conectores `if`/`then`/`else`/`do`/`while`/`!`/`{`, cierres `fi`/`done`/`}`, `function nombre {` y `for v in ...`."""
    cur = list(words)
    while cur and cur[0].text in _CONTROL_PREFIXES:
        cur = cur[1:]
    while cur and cur[-1].text in _CONTROL_CLOSERS:
        cur = cur[:-1]
    if not cur:
        return [], []
    if cur[0].text == "function":
        cur = cur[2:] if len(cur) >= 2 else []
        while cur and cur[0].text in _CONTROL_PREFIXES:
            cur = cur[1:]
        return cur, []
    if cur[0].text == "for" and len(cur) >= 3 and cur[2].text == "in":
        return [], cur[3:]
    if cur[0].text in ("case", "select"):
        return [], []
    return cur, []


def _extract_shell_c_inner(words: list[ShellWord]) -> tuple[str, list[ShellWord]] | None:
    """Detecta `<bash|sh|zsh|dash> [flags] -c '<inner>' [args...]` o `eval <inner>` en POSIX."""
    if not _shell_dialect().shell_wrappers or len(words) < 2:
        return None
    head = words[0].text.rsplit("/", 1)[-1]
    if head == "eval":
        inner = " ".join(w.text for w in words[1:]).strip()
        return (inner, []) if inner else None
    if head not in WRAPPER_SHELLS:
        return None
    idx = 1
    while idx < len(words):
        tok = words[idx].text
        if tok == "--":
            return None
        if tok in ("-o", "+o"):
            idx += 2
        elif tok.startswith("-") and len(tok) > 1 and not tok.startswith("--"):
            if "c" in tok[1:]:
                if idx + 1 < len(words) and words[idx + 1].text.strip():
                    return words[idx + 1].text, words[idx + 2:]
                return None
            idx += 2 if tok.endswith("o") else 1
        elif tok.startswith("--"):
            idx += 1
        else:
            return None
    return None


def _wrap_chdirs(cmds: list[ParsedCommand], chdirs: list[ShellWord], enter_subshells: int) -> list[ParsedCommand]:
    """Envuelve los subcomandos en un ámbito de subshell por cada `-C`/`--chdir` de `env` para aislar el `cwd`."""
    if not chdirs or not cmds:
        return cmds
    cd_cmds = [
        ParsedCommand(
            words=(ShellWord("cd", _UNQUOTED * 2), d),
            enter_subshells=enter_subshells + 1 if i == 0 else 0,
        )
        for i, d in enumerate(chdirs)
    ]
    first = dataclasses.replace(cmds[0], enter_subshells=max(0, cmds[0].enter_subshells - enter_subshells))
    last_list = [first, *cmds[1:]]
    last_list[-1] = dataclasses.replace(last_list[-1], exit_subshells=last_list[-1].exit_subshells + 1)
    return [*cd_cmds, *last_list]


def _build_segment_commands(
    group: list[tuple[str, object]],
    enter_subshells: int,
    depth_limit: int,
) -> list[ParsedCommand] | None:
    words, reads, writes = _extract_segment_parts(group)
    words, control_values = _strip_control_keywords(words)
    stripped, env_values, chdirs = _strip_leading_env_and_wrappers(words)
    if stripped is None:
        return None
    words = stripped
    all_env = (*control_values, *env_values)
    if not words and not all_env and not reads and not writes and not chdirs:
        return []
    nested = _extract_shell_c_inner(words)
    if nested is not None:
        if depth_limit <= 0:
            return None
        inner_cmd, extra_args = nested
        inner = parse_shell_commands(inner_cmd, _depth=depth_limit - 1)
        if inner is None:
            return None
        if not inner:
            return []
        first = dataclasses.replace(
            inner[0],
            env_values=(*all_env, *extra_args, *inner[0].env_values),
            reads=(*reads, *inner[0].reads),
            writes=(*writes, *inner[0].writes),
            enter_subshells=enter_subshells + inner[0].enter_subshells,
        )
        return _wrap_chdirs([first, *inner[1:]], chdirs, enter_subshells)
    built = [ParsedCommand(
        words=tuple(words),
        env_values=all_env,
        reads=tuple(reads),
        writes=tuple(writes),
        enter_subshells=enter_subshells,
    )]
    return _wrap_chdirs(built, chdirs, enter_subshells)


def parse_shell_commands(cmd: str, *, _depth: int = 4) -> list[ParsedCommand] | None:
    """
    Analizador tolerante de comandos de shell:
    - Limpia comentarios `#`, heredocs, redirecciones inocuas (`/dev/null`, `2>&1`), asignaciones iniciales y wrappers.
    - Parte por `&&`, `||`, `;`, `|`, `&`, `\\n`, subshells `(...)` (aislando `cd`), bloques `{...}` y `if`/`for`/`while`.
    - Extrae redirecciones a fichero (`>` en writes, `<` en reads) y sustituciones `$(...)` / `` `...` ``.
    Devuelve None solo ante sintaxis rota (comillas o sustituciones sin cerrar).
    """
    if not isinstance(cmd, str):
        return None
    dialect = _shell_dialect()
    preprocessed, extra_substs = dialect.preprocess(cmd)
    scanned = dialect.scan(preprocessed)
    if scanned is None:
        return None
    tokens, substs = scanned
    result = _assemble_parsed_commands(tokens, _depth)
    if result is None:
        return None
    if _depth > 0:
        for sub_text in (*substs, *extra_substs):
            sub_cmds = parse_shell_commands(sub_text, _depth=_depth - 1)
            if sub_cmds is None:
                return None
            result.extend(sub_cmds)
    return result


def _close_subshell_scope(result: list[ParsedCommand], open_stack: list[int], pending_opens: int) -> int:
    if not open_stack:
        return pending_opens
    opened_at = open_stack.pop()
    if len(result) > opened_at:
        result[-1] = dataclasses.replace(result[-1], exit_subshells=result[-1].exit_subshells + 1)
        return pending_opens
    return max(0, pending_opens - 1)


def _assemble_parsed_commands(tokens: list[tuple[str, object]], depth_limit: int) -> list[ParsedCommand] | None:
    result: list[ParsedCommand] = []
    group: list[tuple[str, object]] = []
    pending_opens = 0
    open_stack: list[int] = []

    def flush() -> bool:
        nonlocal group, pending_opens
        if not group:
            return True
        built = _build_segment_commands(group, pending_opens, depth_limit)
        group = []
        if built is None:
            return False
        if built:
            pending_opens = 0
            result.extend(built)
        return True

    for kind, payload in tokens:
        if kind in ("sep", "open", "close"):
            if not flush():
                return None
            if kind == "open":
                open_stack.append(len(result))
                pending_opens += 1
            elif kind == "close":
                pending_opens = _close_subshell_scope(result, open_stack, pending_opens)
        else:
            group.append((kind, payload))
    return result if flush() else None


def _expand_path_words(words: list[ShellWord], cwd: str) -> list[ShellWord]:
    """Expande `~`/`~/` fuera de comillas y `$HOME`/`$PWD` fuera de comillas simples para validarlos como rutas."""
    if not _shell_dialect().path_variables:
        return words
    values = {"HOME": str(Path.home()), "PWD": cwd}
    expanded = []
    for word in words:
        text, quoting = word.text, word.quoting
        if (text[:1] == "~" and quoting[:1] == _UNQUOTED
                and (len(text) == 1 or (text[1] == "/" and quoting[1:2] == _UNQUOTED))):
            word = ShellWord(values["HOME"] + text[1:], _UNQUOTED * len(values["HOME"]) + quoting[1:])
        parts, end = [], 0
        for match in _PATH_VARIABLE_REF.finditer(word.text):
            start, stop = match.span()
            name = match.group(1) or match.group(2)
            if name in values and word.expands(start) and len(set(word.quoting[start:stop])) == 1:
                parts += [(word.text[end:start], word.quoting[end:start]), (values[name], word.quoting[start] * len(values[name]))]
                end = stop
        if parts:
            parts.append((word.text[end:], word.quoting[end:]))
            word = ShellWord("".join(text for text, _ in parts), "".join(quoting for _, quoting in parts))
        expanded.append(word)
    return expanded


def expand_plain_path(raw: str, cwd: str) -> str:
    """Expande `~`, `$HOME` y `$PWD` en una ruta de redirección o `cd` (POSIX)."""
    if not _shell_dialect().path_variables:
        return raw
    home = str(Path.home())
    if raw == "~":
        return home
    if raw.startswith("~/"):
        raw = home + raw[1:]
    return _PATH_VARIABLE_REF.sub(lambda m: home if (m.group(1) or m.group(2)) == "HOME" else cwd, raw)


def rebinds_path_variables(segments: list[str]) -> bool:
    """Si algún subcomando reasigna o altera HOME o PWD (`HOME=...`, `export HOME`, `unset PWD`, `read HOME`)."""
    for segment in segments:
        try:
            words = shell_words(segment)
        except ValueError:
            continue
        if not words:
            continue
        idx = 0
        while idx < len(words) and _ENV_ASSIGNMENT.fullmatch(words[idx].text):
            if _PATH_VARIABLE_ASSIGN.match(words[idx].text):
                return True
            idx += 1
        if idx < len(words) and words[idx].text in _PATH_VARIABLE_SETTERS:
            for word in words[idx + 1:]:
                if word.text in ("HOME", "PWD") or _PATH_VARIABLE_ASSIGN.match(word.text):
                    return True
    return False


def references_path_variables(parsed: list[ParsedCommand]) -> bool:
    """Si algún subcomando expande `~`, `$HOME` o `$PWD` en palabras o redirecciones (POSIX)."""
    if not _shell_dialect().path_variables:
        return False
    for pc in parsed:
        for raw in (*pc.reads, *pc.writes):
            if raw == "~" or raw.startswith("~/") or _PATH_VARIABLE_REF.search(raw):
                return True
        for word in (*pc.words, *pc.env_values):
            text, quoting = word.text, word.quoting
            if text[:1] == "~" and quoting[:1] == _UNQUOTED and (len(text) == 1 or text[1:2] == "/"):
                return True
            for match in _PATH_VARIABLE_REF.finditer(text):
                if word.expands(match.start()):
                    return True
    return False


def _is_cd(word: str) -> bool:
    """Detecta órdenes de cambio de carpeta según la shell activa."""
    dialect = _shell_dialect()
    return dialect.normalize_case(word) in dialect.cd_names


def shell_words(segment: str) -> list[ShellWord]:
    """Palabras de un subcomando simple con el contexto de comillas de cada carácter (`ShellWord`)."""
    scanned = _shell_dialect().scan(segment)
    if scanned is None:
        raise ValueError("Comillas sin cerrar o sintaxis no válida.")
    tokens, _ = scanned
    return [payload for kind, payload in tokens if kind == "word"]  # pyright: ignore[reportReturnType]


def cd_target_words(words: list[str] | tuple[str, ...]) -> str | None:
    """Carpeta destino de una lista de palabras si es un cambio de carpeta, o None."""
    if not words or not _is_cd(words[0]):
        return None
    idx = 1
    while idx < len(words) and words[idx] in ("-L", "-P", "-e", "-@"):
        idx += 1
    if idx < len(words) and words[idx] == "--":
        idx += 1
    rest = words[idx:]
    if not rest:
        return "~"
    if len(rest) == 1 and rest[0] != "-":
        return rest[0]
    return None


def get_command_arg(args: dict | None) -> str:
    """Argumento `command` de run_command (el manejador no admite otro nombre)."""
    val = args.get("command") if isinstance(args, dict) else None
    return val.strip() if isinstance(val, str) else ""


def get_path_arg(args: dict | None) -> str:
    """Argumento `path` de las herramientas integradas de ficheros (el manejador no admite otro nombre)."""
    val = args.get("path") if isinstance(args, dict) else None
    return val.strip() if isinstance(val, str) else ""


def get_integrated_path_access(tool_name: str) -> str:
    """Clasifica el tipo de acceso al sistema de archivos ('R' o 'W') de herramientas core."""
    if tool_name in READ_PATH_TOOLS:
        return "R"
    if tool_name in WRITE_PATH_TOOLS:
        return "W"
    return ""


def default_command_rules() -> tuple[str, ...]:
    """Frenos `ask` integrados por defecto para órdenes globales de sistema (privilegios, discos, energía, servicios)."""
    dialect = _shell_dialect()
    rules = ["ask: mkfs*" if cmd == "mkfs" else f"ask: {cmd} *" for cmd in sorted(dialect.global_commands)]
    return (*rules, *dialect.extra_rules)


def _has_dotdot_segment(text: str) -> bool:
    norm = _shell_dialect().normalize_path(text)
    return norm == ".." or norm.startswith("../") or norm.endswith("/..") or "/../" in norm


def _looks_like_path(text: str) -> bool:
    if not text or "\n" in text or "\r" in text or _UNRESOLVED_VAR_REF.search(text):
        return False
    if text in _DEV_SAFE_PATHS:
        return False
    if text == "~" or text.startswith("~/"):
        return True
    if _has_dotdot_segment(text):
        return True
    return _shell_dialect().is_absolute_path(text)


def is_system_executable(path: str) -> bool:
    return _shell_dialect().is_system_executable(path)


def _is_bare_root_separator(text: str) -> bool:
    return len(text) == 1 and text in _shell_dialect().path_separators


def _extract_path_candidate(raw: str) -> str:
    """Extrae una ruta real de un argumento de shell; ignora URLs, código inline y flags de texto (fail-open)."""
    if not raw or "\n" in raw or "\r" in raw:
        return ""
    if _URL_SCHEME.match(raw):
        return raw[7:] if raw.lower().startswith("file:///") else ""
    if _GIT_SCP_URL.match(raw):
        return ""
    candidate = raw
    if raw.startswith("--") and "=" in raw:
        candidate = raw.split("=", 1)[1]
    elif len(raw) > 2 and raw[0] == "-" and raw[1].isalpha() and not _looks_like_path(raw):
        tail = raw[2:]
        if _looks_like_path(tail) or tail.startswith("./"):
            candidate = tail
    elif "=" in raw and not _looks_like_path(raw):
        rhs = raw.split("=", 1)[1]
        if _looks_like_path(rhs):
            candidate = rhs
    if candidate != raw and _is_bare_root_separator(candidate):
        return ""
    return candidate if _looks_like_path(candidate) else ""


def _command_head(words: list[ShellWord]) -> str:
    if not words:
        return ""
    # La clasificación de escrituras reconoce nombres de ambos sistemas.
    return _POWERSHELL_DIALECT.executable_name(words[0].text.lower())


def _command_writes_paths(words: list[ShellWord]) -> bool:
    head = _command_head(words)
    if head in _WRITE_COMMANDS:
        return True
    return head == "sed" and any(w.text == "-i" or w.text.startswith("-i") or w.text.startswith("--in-place") for w in words[1:])


def _is_relative_write_token(text: str) -> bool:
    return bool(
        text and "\n" not in text and "\r" not in text
        and not _UNRESOLVED_VAR_REF.search(text)
        and text not in _DEV_SAFE_PATHS
        and not _URL_SCHEME.match(text) and not _GIT_SCP_URL.match(text)
    )


def _positional_args(words: list[ShellWord], value_flags: frozenset[str] = frozenset()) -> list[str]:
    out: list[str] = []
    idx, after_dd = 1, False
    while idx < len(words):
        tok = words[idx].text
        if after_dd:
            out.append(tok)
        elif tok == "--":
            after_dd = True
        elif tok in value_flags and idx + 1 < len(words):
            idx += 2
            continue
        elif tok.startswith("-") and len(tok) > 1:
            pass
        else:
            out.append(tok)
        idx += 1
    return out


def _extract_copy_write_args(words: list[ShellWord]) -> list[tuple[str, str]]:
    target_dir = ""
    for idx, w in enumerate(words[1:], start=1):
        if w.text in ("-t", "--target-directory") and idx + 1 < len(words):
            target_dir = words[idx + 1].text
        elif w.text.startswith("--target-directory="):
            target_dir = w.text.split("=", 1)[1]
    pos = _positional_args(words, frozenset(("-t", "--target-directory", "-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group")))
    if target_dir:
        res = [(p, "R") for p in pos if _is_relative_write_token(p)]
        return [*res, (target_dir, "W")] if _is_relative_write_token(target_dir) else res
    if len(pos) >= 2:
        return [(p, "R") for p in pos[:-1] if _is_relative_write_token(p)] + (
            [(pos[-1], "W")] if _is_relative_write_token(pos[-1]) else []
        )
    return [(p, "W") for p in pos if _is_relative_write_token(p)]


def _extract_write_command_args(words: list[ShellWord]) -> list[tuple[str, str]]:
    """Rutas de órdenes de escritura (incluidas relativas locales, para que `RX:` no permita `rm`/`touch`/`sed -i`)."""
    head = _command_head(words)
    if head == "dd":
        out: list[tuple[str, str]] = []
        for w in words[1:]:
            if w.text.startswith("of=") and _is_relative_write_token(w.text[3:]):
                out.append((w.text[3:], "W"))
            elif w.text.startswith("if=") and _is_relative_write_token(w.text[3:]):
                out.append((w.text[3:], "R"))
        return out
    if head == "sed":
        has_script_flag = any(w.text in ("-e", "-f") or w.text.startswith(("-e", "-f", "--expression", "--file")) for w in words[1:])
        pos = _positional_args(words, frozenset(("-e", "-f")))
        targets = pos if has_script_flag else pos[1:]
        return [(t, "W") for t in targets if _is_relative_write_token(t)]
    if head in _COPY_WRITE_COMMANDS:
        return _extract_copy_write_args(words)
    pos = _positional_args(words, frozenset(("-m", "--mode", "-s", "--size", "-r", "--reference", "-d", "--date", "-t")))
    if head in _MODE_FIRST_WRITE_COMMANDS:
        pos = pos[1:]
    return [(p, "W") for p in pos if _is_relative_write_token(p)]


def _relative_symlink_escape(raw: str, cwd: str) -> str:
    """Detecta rutas relativas cuyo enlace simbólico bajo `cwd` apunta fuera de `cwd` (sin falsos positivos en textos)."""
    if not raw or raw.startswith("-") or "\n" in raw or "\r" in raw or _UNRESOLVED_VAR_REF.search(raw):
        return ""
    if _URL_SCHEME.match(raw) or _GIT_SCP_URL.match(raw):
        return ""
    first = raw.replace("\\", "/").split("/", 1)[0]
    if not first or first in (".", ".."):
        return ""
    base = Path(cwd)
    probe = base / first
    try:
        if not (probe.is_symlink() or probe.exists()):
            return ""
        real_base = base.resolve(strict=False)
        real_target = (base / raw).resolve(strict=False)
        if real_target != real_base and real_base not in real_target.parents:
            return raw
    except OSError:
        return ""
    return ""


def agent_run_file(pc: ParsedCommand) -> str | None:
    """Reconoce la invocación directa de un agente desde una skill."""
    args = [word.text for word in pc.words]
    if not args or args[0] not in ("zerochat", "zerochat.py", "zerochat.exe"):
        return None
    if len(args) >= 3 and args[1] == "--run-file":
        path = args[2]
    elif len(args) >= 2 and args[1].startswith("--run-file="):
        path = args[1].split("=", 1)[1]
    else:
        return None
    return path if path and path != "-" else None


def _agent_read_paths(pc: ParsedCommand, cwd: str) -> list[tuple[str, str]]:
    run_file = agent_run_file(pc)
    if not run_file:
        return []
    # El análisis general de argumentos ya recoge las rutas explícitas.
    if _extract_path_candidate(run_file):
        return [(cwd, "R")]
    return [(cwd, "R"), (run_file, "R")]


def extract_command_paths(pc: ParsedCommand, cwd: str, *, expand: bool = True) -> list[tuple[str, str]]:
    """
    Extrae rutas reales de un `ParsedCommand` junto con el acceso requerido (`R`, `W` o `X`):
    - Redirecciones `<` -> `R`, `>` / `>>` -> `W`.
    - Ejecutable con ruta fuera del sistema -> `X`.
    - Órdenes de escritura (`rm`, `mv`, `cp`, `touch`, `sed -i`, etc.) -> `W` sobre sus destinos (también relativos).
    - Resto de argumentos con ruta explícita (`/`, `~`, `..`, `C:\\`, `--flag=/ruta`, `-C/ruta`) o symlink que sale de `cwd` -> `R`.
    Ignora URLs (`https://`), código inline (`awk '{print $1}'`, `python3 -c '...'`) y variables dinámicas (`$f`).
    """
    paths: list[tuple[str, str]] = []
    for raw in pc.reads:
        val = expand_plain_path(raw, cwd) if expand else raw
        if not _UNRESOLVED_VAR_REF.search(val):
            paths.append((val, "R"))
    for raw in pc.writes:
        val = expand_plain_path(raw, cwd) if expand else raw
        if not _UNRESOLVED_VAR_REF.search(val):
            paths.append((val, "W"))
    env_words = _expand_path_words(list(pc.env_values), cwd) if expand else list(pc.env_values)
    for word in env_words:
        cand = _extract_path_candidate(word.text) or _relative_symlink_escape(word.text, cwd)
        if cand:
            paths.append((cand, "R"))
    words = _expand_path_words(list(pc.words), cwd) if expand else list(pc.words)
    if not words:
        return paths
    paths.extend(_agent_read_paths(pc, cwd))
    exec_cand = _extract_path_candidate(words[0].text) or _relative_symlink_escape(words[0].text, cwd)
    if exec_cand and not is_system_executable(exec_cand):
        paths.append((exec_cand, "X"))
    if _command_writes_paths(words):
        paths.extend(_extract_write_command_args(words))
        return paths
    for word in words[1:]:
        cand = _extract_path_candidate(word.text) or _relative_symlink_escape(word.text, cwd)
        if cand:
            paths.append((cand, "R"))
    return paths


def glob_match(text: str, pattern: str) -> bool:
    """Compara `text` con un patrón glob de comodines `*` sin expresiones regulares (O(n·m) peor caso, seguro para el GIL)."""
    ti = pi = 0
    star = -1
    match = 0
    while ti < len(text):
        if pi < len(pattern) and pattern[pi] == "*":
            star, match = pi, ti
            pi += 1
        elif pi < len(pattern) and pattern[pi] == text[ti]:
            ti += 1
            pi += 1
        elif star != -1:
            match += 1
            ti, pi = match, star + 1
        else:
            return False
    while pi < len(pattern) and pattern[pi] == "*":
        pi += 1
    return pi == len(pattern)


def parse_command_rule(raw: str) -> tuple[str, str]:
    """
    Analiza una regla de comando ('git *', 'ask: git push *', 'deny: sudo *') y devuelve (efecto, expresión).
    Colapsa espacios y `**` consecutivos; lanza ValueError si queda vacía o contiene operadores de encadenado.
    """
    if not isinstance(raw, str):
        raise ValueError("Cada patrón de comando debe ser un texto.")
    if COMMAND_PATTERN_FORBIDDEN.search(raw):
        raise ValueError(f"Patrón de comando no válido: '{raw}'.")
    trimmed = raw.strip()
    match = COMMAND_RULE_PREFIX.match(trimmed)
    effect = match.group(1).lower() if match else POLICY_ALLOW
    body = match.group(2) if match else trimmed
    expr = re.sub(r"\*{2,}", "*", " ".join(body.split()))
    if not expr:
        raise ValueError(f"Patrón de comando no válido: '{raw}'.")
    return effect, expr


def format_command_rule(effect: str, expression: str) -> str:
    """Representación canónica de una regla de comando (sin prefijo para allow)."""
    return expression if effect == POLICY_ALLOW else f"{effect}: {expression}"


def normalize_command_pattern(raw: str) -> str:
    """Limpia una regla de comando ('allow: git  status **' -> 'git status *'); ValueError si no es válida."""
    effect, expr = parse_command_rule(raw)
    return format_command_rule(effect, expr)


def normalize_tool_pattern(raw: str) -> str:
    """Limpia un nombre o expresión de herramienta ('playwright__**' -> 'playwright__*'); ValueError si no es válida."""
    if not isinstance(raw, str):
        raise ValueError("Cada regla de herramienta debe ser un texto.")
    clean = re.sub(r"\*{2,}", "*", raw.strip())
    if not clean or TOOL_PATTERN_FORBIDDEN.search(clean):
        raise ValueError(f"Regla de herramienta no válida: '{raw}'.")
    return clean


def rule_specificity(expression: str) -> tuple[int, int, int]:
    """
    Especificidad de una expresión glob para resolver solapamientos:
    (exacta sin `*`, tokens fijos sin `*`, caracteres literales distintos de `*` y espacio).
    """
    exact = 0 if "*" in expression else 1
    tokens = expression.split()
    fixed_tokens = sum(1 for tok in tokens if "*" not in tok)
    literal_chars = sum(len(tok.replace("*", "")) for tok in tokens)
    return (exact, fixed_tokens, literal_chars)


def _match_command_candidate(candidate: str, expression: str) -> bool:
    """Comprueba si una variante de texto de subcomando casa con `expression` ('git *' cubre 'git' y 'git ...')."""
    if expression.endswith(" *"):
        return glob_match(candidate, expression[:-2]) or glob_match(candidate, expression)
    return glob_match(candidate, expression)


def _command_candidates(command_text: str) -> tuple[str, ...]:
    """Variantes del texto normalizado de un subcomando: original y con el nombre base del ejecutable."""
    dialect = _shell_dialect()
    original = dialect.normalize_case(command_text)
    first, separator, rest = original.partition(" ")
    aliases = dialect.executable_aliases(first)
    return tuple(dict.fromkeys([original, *(base + separator + rest for base in aliases if base)]))


def command_expr_matches(command_text: str, expression: str) -> bool:
    """Comprueba si un subcomando normalizado casa con una expresión de comando (`git *`, `*`, etc.)."""
    if not command_text or not expression:
        return False
    target_expr = _shell_dialect().normalize_case(expression)
    return any(_match_command_candidate(cand, target_expr) for cand in _command_candidates(command_text))


def evaluate_command_rules(
    command_text: str,
    user_patterns: list[str],
    default_rules: list[str] | tuple[str, ...] = (),
) -> tuple[str | None, str]:
    """
    Evalúa reglas de comando sobre `command_text`.
    Las reglas del usuario prevalecen sobre los frenos base; dentro de cada capa gana la más específica
    y, a igual especificidad, deny > ask > allow.
    """
    best_key: tuple[int, tuple[int, int, int], int] | None = None
    best: tuple[str | None, str] = (None, "")
    for is_user, rules in ((1, user_patterns), (0, default_rules)):
        for raw in rules:
            try:
                effect, expr = parse_command_rule(raw)
            except ValueError:
                continue
            if not command_expr_matches(command_text, expr):
                continue
            key = (is_user, rule_specificity(expr), POLICY_PRIORITY[effect])
            if best_key is None or key > best_key:
                best_key = key
                best = (effect, format_command_rule(effect, expr))
    return best


def evaluate_tool_policy(tool_name: str, tool_entries: dict[str, dict]) -> tuple[str | None, str]:
    """
    Evalúa reglas de herramientas (exactas o con comodín `*`) por especificidad y deny > ask > allow.
    Un comodín en `tools` no autoriza `run_command`, que se gobierna por `commandPatterns`.
    """
    best_key: tuple[tuple[int, int, int], int] | None = None
    best: tuple[str | None, str] = (None, "")
    for pattern, entry in tool_entries.items():
        if not isinstance(entry, dict):
            continue
        policy = entry.get("policy")
        if policy not in POLICY_PRIORITY:
            continue
        if pattern != tool_name and tool_name == COMMAND_TOOL:
            continue
        if not glob_match(tool_name, pattern):
            continue
        key = (rule_specificity(pattern), POLICY_PRIORITY[policy])
        if best_key is None or key > best_key:
            best_key = key
            best = (policy, pattern)
    return best


def _is_valid_pattern(raw: str) -> bool:
    try:
        return bool(normalize_command_pattern(raw))
    except ValueError:
        return False


def clean_pattern_list(raw, label: str) -> list[str]:
    """Patrones limpios y sin duplicados canónicos (sin podar reglas específicas necesarias frente a frenos base u otros ámbitos)."""
    if not isinstance(raw, list):
        raise ValueError(f"{label} debe ser una lista de comandos.")
    return list(dict.fromkeys(normalize_command_pattern(p) for p in raw))


def check_command_pattern_limit(patterns: list[str], label: str = "commandPatterns") -> None:
    """Comprueba que una lista de patrones (global, project o session) no supere MAX_COMMAND_PATTERNS."""
    if len(patterns) > MAX_COMMAND_PATTERNS:
        raise ValueError(f"{label} tiene {len(patterns)} patrones de comando; el máximo es {MAX_COMMAND_PATTERNS}.")


def _base_executable(token: str) -> str:
    return _shell_dialect().executable_name(token) or token


def _split_privilege_prefix(tokens: list[str]) -> tuple[str, list[str]]:
    """Separa un elevador (`sudo`, `doas`…) y sus flags iniciales del programa real para no sugerir `sudo *`."""
    head = _base_executable(tokens[0])
    if head.lower() not in _PRIVILEGE_WRAPPERS:
        return "", tokens
    idx = 1
    kept = [head]
    while idx < len(tokens) and tokens[idx].startswith("-"):
        flag = tokens[idx]
        kept.append(flag)
        idx += 1
        if flag in _PRIVILEGE_VALUE_FLAGS and idx < len(tokens):
            kept.append(tokens[idx])
            idx += 1
    if idx >= len(tokens):
        return "", tokens
    return " ".join(kept), tokens[idx:]


def suggest_command_family(command: str) -> str:
    """Familia del subcomando ('/usr/bin/git push origin' -> 'git', 'sudo -n systemctl restart x' -> 'sudo -n systemctl')."""
    tokens = command.split()
    if not tokens:
        return ""
    wrap, rest = _split_privilege_prefix(tokens)
    if wrap:
        return f"{wrap} {rest[0]}"
    return _base_executable(rest[0])


def suggest_command_prefix(command: str) -> str:
    """Prefijo sugerido: familia y, si lo hay, su subcomando ('sudo systemctl restart x' -> 'sudo systemctl restart')."""
    tokens = command.split()
    if not tokens:
        return ""
    wrap, rest = _split_privilege_prefix(tokens)
    head = f"{wrap} {rest[0]}" if wrap else _base_executable(rest[0])
    if len(rest) > 1 and SUBCOMMAND_TOKEN.fullmatch(rest[1]):
        return f"{head} {rest[1]}"
    return head


def command_rule_offer(commands: list[str]) -> dict | None:
    """
    Oferta de patrón de comando para subcomandos sin autorizar: prefiere el prefijo o la familia común a todos
    (`git push *`, `family: 'git *'`), y si combinan ejecutables distintos cae al primero para ofrecer una regla editable.
    """
    if not commands:
        return None
    prefixes = list(dict.fromkeys(f"{suggest_command_prefix(c)} *" for c in commands))
    families = list(dict.fromkeys(f"{suggest_command_family(c)} *" for c in commands))
    exact = commands if len(commands) == 1 else []
    candidates = [*prefixes, *families, *exact]
    pattern = next((p for p in candidates
                    if _is_valid_pattern(p) and all(command_expr_matches(c, p) for c in commands)), None)
    target_commands = commands
    if not pattern:
        first = commands[0]
        target_commands = [first]
        first_candidates = [f"{suggest_command_prefix(first)} *", f"{suggest_command_family(first)} *", first]
        pattern = next((p for p in first_candidates
                        if _is_valid_pattern(p) and command_expr_matches(first, p)), None)
    if not pattern:
        return None
    offer: dict[str, str] = {"type": "command", "command": pattern}
    target_families = list(dict.fromkeys(f"{suggest_command_family(c)} *" for c in target_commands))
    family = next((f for f in target_families
                   if f != pattern and _is_valid_pattern(f) and all(command_expr_matches(c, f) for c in target_commands)), None)
    if family:
        offer["family"] = family
    return offer


def directory_rule_offer(folder: Path, access: str) -> dict | None:
    """Oferta `R:`/`W:`/`RW:` sobre `folder/**`, excluyendo solo la raíz del disco (`/`, `C:/`) y `~` entera."""
    if folder.parent == folder:
        return None
    try:
        if folder == Path.home().resolve():
            return None
    except (RuntimeError, OSError):
        pass
    norm = normalize_directory_path(str(folder))
    if not norm or norm == "/":
        return None
    return {"type": "directory", "access": access, "directoryRule": f"{access}:{norm}/**"}


@dataclasses.dataclass
class AccessDecision:
    """Resultado formal de la evaluación de una llamada a herramienta."""
    allowed: bool
    status: str
    reason: str
    requires_approval: bool = False
    tool_id: str = ""
    server_name: str = ""
    server_id: str = ""
    details: str = ""
    rule_offer: dict | None = None
