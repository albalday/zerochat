"""Reglas de permisos sin estado: políticas, reglas de directorio, patrones de comando y ofertas de regla."""

from __future__ import annotations

import dataclasses
import functools
import itertools
import re
import shlex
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
SCOPE_PERMANENT = "permanent"
SCOPE_SESSION = "session"
AUTHORIZE_DECISIONS = ("allow_once", "allow_session", "allow_project", "allow_always", "allow_server_always")
DIRECTORY_RULE_PATTERN = re.compile(r"^([RWX]+):(.+)$")
COMMAND_TOOL = "run_command"
JOB_CONTROL_TOOL = "check_command"
# Herramientas integradas que acceden al sistema de archivos por su argumento de ruta.
READ_PATH_TOOLS = frozenset(("read_file", "list_directory", "search_files", "get_diagnostics"))
WRITE_PATH_TOOLS = frozenset(("edit_file", "write_file"))
DIRECTORY_PATH_TOOLS = frozenset(("list_directory", "search_files", "get_diagnostics"))
MAX_COMMAND_PATTERNS = 50
COMMAND_PATTERN_FORBIDDEN = re.compile(r"[;&|<>$`'\"\\\n\r]")
# Lo que nunca cubre un comodín: expansión de la shell (variables, llaves, comillas invertidas, ~ inicial),
# un segmento '..' o un glob que lo alcance ('.?'), y en los argumentos del '*' final, una ruta absoluta.
COMMAND_WILDCARD_UNSAFE = re.compile(r"[$`{}]|(?:^|[=:])~|(?:^|[/\\=:])\.\.(?:[/\\]|$)|(?:^|/)\.[^/]*[*?\[]")
# En sh la \ que queda en una palabra ya sin comillas es un carácter más ('^a:\|^b' en grep): solo / abre una ruta.
COMMAND_ABSOLUTE_ARG = re.compile(r"(?:^|[=:])/")
POWERSHELL_ABSOLUTE_ARG = re.compile(r"(?:^|[=:])(?:[/\\]|[A-Za-z]:[/\\])")
# Lo que sh pasa literal entre comillas simples y fuera de ellas expandiría o sustituiría: $, `, llaves, <( y >(.
_SINGLE_QUOTED_LITERAL = str.maketrans("$`{}<>", "______")
SYSTEM_BIN_DIRS = ("/usr/bin/", "/bin/", "/usr/local/bin/")
SUBCOMMAND_TOKEN = re.compile(r"[A-Za-z][A-Za-z0-9_.:-]*")
# Cada redirección acaba donde acaba la palabra: '>/dev/null.txt', '2>&10' o '>$null.txt' son otra cosa.
_REDIRECTION_END = r"(?=[\s;&|)]|$)"
SAFE_REDIRECTION_PATTERN = re.compile(rf"(?:&>\s*/dev/null|\d?>>?\s*/dev/null|\d?>&\d){_REDIRECTION_END}")
# En PowerShell /dev/null es un fichero más: lo que se descarta va a $null.
POWERSHELL_SAFE_REDIRECTION_PATTERN = re.compile(rf"(?:[\d*]?>>?\s*\$null|\d?>&\d){_REDIRECTION_END}")
# Lo que impide validar un comando de PowerShell por partes: sustitución de comandos o de procesos y bloques de
# script ({ }), que ejecutan lo que llevan dentro. En sh lo detecta _lex_posix según las comillas.
POWERSHELL_SPLIT_UNSUPPORTED = re.compile(r"[`{}]|\$\(|[<>]\(")
# "$(cat <<'X'\n…\nX\n)" con el delimitador entre comillas: sh no expande el cuerpo y cat lo devuelve tal cual, así
# que es un argumento literal (el mensaje de commit de los agentes CLI). Otra forma sigue siendo una sustitución.
_LITERAL_HEREDOC = re.compile(r"""\"\$\(cat <<(['"])(\w+)\1\n(.*?)\n\2\n\)\"""", re.DOTALL)
# PowerShell también acepta como comillas las tipográficas: se leen como las ASCII.
_POWERSHELL_QUOTES = str.maketrans({"\u2018": "'", "\u2019": "'", "\u201a": "'", "\u201b": "'",
                                    "\u201c": '"', "\u201d": '"', "\u201e": '"'})
# Palabras que cambian cómo se ejecuta lo que sigue (bloques, bucles, prefijos, cambios de carpeta ocultos o texto
# que se vuelve a leer como comando: eval, source, iex).
SHELL_KEYWORDS = frozenset(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac",
                            "select", "function", "{", "}", "!", "[[", "time", "coproc", "pushd", "popd", "builtin",
                            "eval", "exec", "source", ".", "set-location", "sl", "chdir", "push-location",
                            "pop-location", "iex", "invoke-expression"])
ENV_ASSIGNMENT = re.compile(r"[A-Za-z_][A-Za-z0-9_]*=.*")
# Un cd a una carpeta que solo la shell conoce: variables, ~, comodines o la anterior.
CD_UNSAFE_TARGET = re.compile(r"[$~*?\[{]")
WORKSPACE_TRUST_PIPE_FILTERS = frozenset([
    "head", "tail", "grep", "egrep", "fgrep", "rg", "wc", "sort", "uniq", "cut", "tr", "column", "nl", "cat", "jq"
])
# Órdenes que actúan sobre todo el sistema (privilegios, discos, energía, servicios): nunca son locales
# al proyecto aunque no lleven rutas. mkfs incluye su familia (mkfs.ext4, mkfs.vfat...).
WORKSPACE_TRUST_GLOBAL_COMMANDS = frozenset([
    "sudo", "su", "doas", "pkexec", "run0", "mkfs", "reboot", "shutdown", "poweroff", "halt", "systemctl"
])
# Las de Windows solo cuentan con PowerShell: en sh, 'npm run format' no formatea ningún disco.
POWERSHELL_GLOBAL_COMMANDS = WORKSPACE_TRUST_GLOBAL_COMMANDS | frozenset([
    "runas", "gsudo", "format", "diskpart", "bcdedit", "restart-computer", "stop-computer", "format-volume",
    "clear-disk", "initialize-disk", "stop-service", "restart-service", "set-service"
])
# Lo que separa palabras dentro de un argumento que otra shell volvería a interpretar (sh -c '...').
_NESTED_WORD_SEPARATORS = re.compile(r"[\s;&|()<>`'\"]+")
# Contexto de cada carácter de una palabra (ShellWord.quoting): sin comillas, entre comillas dobles, y literal
# (entre comillas simples o escapado). En PowerShell todo lo entrecomillado cuenta como comillas dobles.
_UNQUOTED, _DOUBLE, _SINGLE, _ESCAPED = " ", '"', "'", "\\"
# Marca, en el texto que se analiza, el sitio de una palabra donde cambian las comillas (-f"/etc/passwd").
_QUOTE_JOIN = "\0"
# Referencias fuera del proyecto en el texto de una palabra: al empezar o tras '=', ':', un espacio o una comilla
# (texto que otro intérprete vuelve a leer: python3 -c "open('/etc/x')") o un cambio de comillas, una ruta absoluta,
# '~', un '$' literal o un segmento '..' (este también tras '/'). PowerShell suma '\' y las unidades ('C:\').
_WORD_REFERENCE = {
    "posix": re.compile(r"(?:^|(?<=[\s=:'\"\0]))(?:[/~$]|\.\.(?=[\s/'\"\0]|$))|(?<=/)\.\.(?=[\s/'\"\0]|$)"),
    "powershell": re.compile(r"(?:^|(?<=[\s=:'\"\0]))(?:[\\/~$]|[A-Za-z]:[\\/]|\.\.(?=[\s\\/'\"\0]|$))"
                             r"|(?<=[\\/])\.\.(?=[\s\\/'\"\0]|$)"),
}
# Una palabra (o lo que sigue a su primer '=') que es una ruta validable, y otra referencia dentro de esa ruta.
_PATH_START = {"posix": re.compile(r"/|\.\.(?:/|$)"), "powershell": re.compile(r"[/\\]|\.\.(?:[/\\]|$)|[A-Za-z]:[/\\]")}
_INTERNAL_REFERENCE = {"posix": re.compile(r"[\s:'\"](?:[/~$]|\.\.(?:$|[\s/]))"),
                       "powershell": re.compile(r"[\s:'\"](?:[\\/~$]|[A-Za-z]:[\\/]|\.\.(?:$|[\s\\/]))")}
# Variables de ruta que _expand_path_words sustituye por su valor: la carpeta personal y la de trabajo.
_PATH_VARIABLE_REF = re.compile(r"\$(?:\{(HOME|PWD)\}|(HOME|PWD)(?![A-Za-z0-9_]))")
_PATH_VARIABLE_NAME = re.compile(r"HOME|PWD")
# Un valor que sh no parte en varias palabras ni expande como patrón al sustituirlo.
_SHELL_LITERAL_VALUE = re.compile(r"[\w./@+,%-]+")


@dataclasses.dataclass(frozen=True)
class ShellWord:
    """Una palabra tal como la recibe el programa (`text`) y, por carácter, el contexto en que la leyó la shell
    (`quoting`: _UNQUOTED, _DOUBLE, _SINGLE o _ESCAPED)."""
    text: str
    quoting: str

    def expands(self, index: int) -> bool:
        """Si la shell expande lo que hay en esa posición ($, `): fuera de comillas o entre comillas dobles."""
        return self.quoting[index] in (_UNQUOTED, _DOUBLE)

    def masked(self) -> str:
        """El texto con lo literal que fuera de comillas expandiría la shell ($, `, llaves, <, >) tapado por '_'."""
        return "".join(ch if self.expands(i) else ch.translate(_SINGLE_QUOTED_LITERAL) for i, ch in enumerate(self.text))

    def scan_text(self) -> str:
        """El texto con _QUOTE_JOIN donde cambian las comillas, para buscar referencias que las comillas pegan."""
        return "".join(f"{_QUOTE_JOIN}{ch}" if i and self.quoting[i] != self.quoting[i - 1] else ch
                       for i, ch in enumerate(self.text))


def parse_directory_rule(raw_rule: str) -> dict | None:
    """Parsea una regla '<permisos>:path' (combinación sin repetidos de R, W, X) normalizando su ruta."""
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
    return {"access": access, "path": path, "rule": f"{access}:{path}"}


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


# Shells cuyo `-c`/`-lc '<comando>'` se analiza como el comando que llevan dentro.
WRAPPER_SHELLS = ("bash", "sh", "zsh")


def unwrap_shell_command(command: str) -> str:
    """El comando de dentro de `<shell> -c|-lc '<comando>'` (como envuelven los suyos agentes como Codex), sin el
    envoltorio: las reglas analizan, cubren con patrones y ofrecen regla para ese comando, no para una sola cadena
    entrecomillada. Cualquier otra forma vuelve tal cual."""
    if COMMAND_SHELL == "powershell" or not isinstance(command, str):
        return command
    try:
        argv = split_words(command)
    except ValueError:
        return command
    if (len(argv) == 3 and argv[0].rsplit("/", 1)[-1] in WRAPPER_SHELLS and argv[1] in ("-c", "-lc")
            and argv[2].strip()):
        return argv[2]
    return command


def split_command(cmd: str) -> list[tuple[str, str]] | None:
    """
    Parte un comando por sus operadores de shell fuera de comillas (&&, ||, ; y |) en
    [(operador anterior, subcomando)], para validar cada subcomando por separado. None si usa algo
    que no se puede validar por partes: sustitución de comandos, saltos de línea (no las continuaciones '\' + salto, que
    se quitan como hace sh), '&' en segundo
    plano, subshells, redirecciones a ficheros (salvo las de SAFE_REDIRECTION_PATTERN), palabras
    reservadas de la shell, comillas sin cerrar, un subcomando vacío o un cd que no sea 'cd <dir>'. Un subcomando
    envuelto en `bash -lc '…'` se sustituye por las partes de lo que lleva dentro (unwrap_shell_command), y un
    heredoc literal, por su cuerpo entre comillas simples (_lex_posix).
    """
    if not isinstance(cmd, str):
        return None
    if COMMAND_SHELL == "powershell":
        segments = _split_powershell(cmd)
    else:
        lexed = _lex_posix(cmd)
        segments = None if lexed is None else [(operator, text) for operator, text, _ in lexed]
    if segments is None or not all(_is_plain_segment(segment) for _, segment in segments):
        return None
    return _expand_shell_wrappers(segments)


def _split_powershell(cmd: str) -> list[tuple[str, str]] | None:
    """Los subcomandos de PowerShell (split_command), donde la \\ no escapa y dentro de comillas la comilla se repite."""
    cmd = cmd.translate(_POWERSHELL_QUOTES)
    if POWERSHELL_SPLIT_UNSUPPORTED.search(cmd):
        return None
    text = POWERSHELL_SAFE_REDIRECTION_PATTERN.sub(" ", cmd)
    segments, current, operator, quote, i = [], "", "", "", 0
    while i < len(text):
        ch = text[i]
        two = text[i:i + 2]
        if quote:
            quote = "" if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        elif two in ("&&", "||") or ch in ";|":
            sep = two if two in ("&&", "||") else ch
            segments.append((operator, current.strip()))
            current, operator = "", sep
            i += len(sep)
            continue
        elif ch in "&<>()\n\r":
            return None
        current += ch
        i += 1
    segments.append((operator, current.strip()))
    return None if quote else segments


def _lex_posix(command: str) -> list[tuple[str, str, tuple[ShellWord, ...]]] | None:
    """
    Analizador léxico de sh: [(operador anterior, texto del subcomando, palabras)] partiendo por &&, ||, ; y | fuera
    de comillas. Cada palabra lleva el contexto de comillas de cada carácter (ShellWord). El texto del subcomando
    queda sin las continuaciones '\\' + salto (como hace sh, salvo entre comillas simples), sin las redirecciones de
    SAFE_REDIRECTION_PATTERN y con cada heredoc literal (_LITERAL_HEREDOC que abre comillas fuera de comillas, sin una
    línea igual al delimitador en el cuerpo, donde sh lo cerraría) como su cuerpo entre comillas simples: el mismo
    argumento, con sus rutas a la vista. None si hay algo que no se puede validar por partes: comillas sin cerrar,
    sustitución de comandos ($( o ` fuera de comillas simples), saltos de línea, '&', subshells o redirecciones.
    """
    return None if _QUOTE_JOIN in command else _PosixLexer(command).run()


class _PosixLexer:
    """Estado de _lex_posix: cada paso lee lo que toca según las comillas abiertas y dice si se puede seguir."""

    def __init__(self, command: str):
        self.command, self.i, self.quote, self.operator, self.in_word = command, 0, "", "", False
        self.segments: list[tuple[str, str, tuple[ShellWord, ...]]] = []
        self.source: list[str] = []
        self.words: list[ShellWord] = []
        self.chars: list[str] = []
        self.contexts: list[str] = []

    def run(self) -> list[tuple[str, str, tuple[ShellWord, ...]]] | None:
        steps = {_SINGLE: self._single_quoted, _DOUBLE: self._double_quoted}
        while self.i < len(self.command):
            if self.quote != _SINGLE and self.command.startswith("\\\n", self.i):
                self.i += 2
            elif not steps.get(self.quote, self._unquoted)():
                return None
        if self.quote:
            return None
        self._end_segment()
        return self.segments

    def _add(self, text: str, context: str, raw: str | None = None) -> None:
        self.source.append(text if raw is None else raw)
        self.chars.append(text)
        self.contexts.append(context * len(text))
        self.in_word = True

    def _end_word(self) -> None:
        if self.in_word:
            self.words.append(ShellWord("".join(self.chars), "".join(self.contexts)))
        self.chars, self.contexts, self.in_word = [], [], False

    def _end_segment(self) -> None:
        self._end_word()
        self.segments.append((self.operator, "".join(self.source).strip(), tuple(self.words)))
        self.source, self.words = [], []

    def _single_quoted(self) -> bool:
        ch = self.command[self.i]
        if ch == _SINGLE:
            self.quote = ""
            self.source.append(ch)
        else:
            self._add(ch, _SINGLE)
        self.i += 1
        return True

    def _double_quoted(self) -> bool:
        ch, two = self.command[self.i], self.command[self.i:self.i + 2]
        if ch == "\\" and two[1:] in ("$", "`", '"', "\\"):
            self._add(two[1], _ESCAPED, two)
            self.i += 2
            return True
        if ch == "`" or two == "$(":
            return False
        if ch == _DOUBLE:
            self.quote = ""
            self.source.append(ch)
        else:
            self._add(ch, _DOUBLE)
        self.i += 1
        return True

    def _unquoted(self) -> bool:
        ch, two = self.command[self.i], self.command[self.i:self.i + 2]
        if ch == "\\":
            if len(two) < 2:
                return False
            self._add(two[1], _ESCAPED, two)
            self.i += 2
        elif ch in (_SINGLE, _DOUBLE):
            self._open_quote(ch)
        elif self._skip_safe_redirection():
            pass
        elif two in ("&&", "||") or ch in ";|":
            self._end_segment()
            self.operator = two if two in ("&&", "||") else ch
            self.i += len(self.operator)
        elif ch in "&<>()\n\r`" or two == "$(":
            return False
        else:
            if ch in " \t":
                self._end_word()
                self.source.append(ch)
            else:
                self._add(ch, _UNQUOTED)
            self.i += 1
        return True

    def _open_quote(self, quote: str) -> None:
        """Abre comillas, salvo un heredoc literal, que pasa a ser su cuerpo entre comillas simples."""
        match = _LITERAL_HEREDOC.match(self.command, self.i) if quote == _DOUBLE else None
        if match and match.group(2) not in match.group(3).split("\n"):
            # La sustitución quita los saltos de línea finales de lo que devuelve cat.
            body = match.group(3).rstrip("\n")
            self._add(body, _SINGLE, shlex.quote(body))
            self.i = match.end()
            return
        self.quote, self.in_word = quote, True
        self.source.append(quote)
        self.i += 1

    def _skip_safe_redirection(self) -> bool:
        """Salta una redirección de SAFE_REDIRECTION_PATTERN (también '2>' al empezar palabra), que termina la palabra."""
        ch = self.command[self.i]
        if not (ch in "&>" or (ch.isdigit() and not self.in_word)):
            return False
        redirection = SAFE_REDIRECTION_PATTERN.match(self.command, self.i)
        if not redirection:
            return False
        self._end_word()
        self.source.append(" ")
        self.i = redirection.end()
        return True


def _expand_shell_wrappers(segments: list[tuple[str, str]]) -> list[tuple[str, str]] | None:
    """Los subcomandos con cada `<shell> -c|-lc '<comando>'` sustituido por las partes de lo que lleva dentro (el
    primero hereda el operador del envoltorio); None si lo de dentro no se puede validar por partes."""
    expanded = []
    for operator, segment in segments:
        inner = unwrap_shell_command(segment)
        if inner == segment:
            expanded.append((operator, segment))
            continue
        parts = split_command(inner)
        if parts is None:
            return None
        expanded.extend([(operator, parts[0][1]), *parts[1:]])
    return expanded


def _expand_path_words(words: list[ShellWord], cwd: str) -> list[ShellWord]:
    """
    Las palabras con lo que sh expande a una carpeta conocida ya sustituido, para validarlo como ruta: '~' y '~/' al
    empezar palabra fuera de comillas por la carpeta personal, y $HOME, ${HOME}, $PWD y ${PWD} fuera de comillas
    simples por la personal y por `cwd`. Lo demás ('~user', '~' tras '=' o entre comillas, otras variables) y un valor
    que sh partiría o expandiría (espacios, comodines) quedan sin expandir y piden permiso. En PowerShell no cambia.
    """
    if COMMAND_SHELL == "powershell":
        return words
    values = {name: value for name, value in (("HOME", str(Path.home())), ("PWD", cwd))
              if _SHELL_LITERAL_VALUE.fullmatch(value)}
    expanded = []
    for word in words:
        text, quoting = word.text, word.quoting
        if ("HOME" in values and text[:1] == "~" and quoting[0] == _UNQUOTED
                and (len(text) == 1 or (text[1] == "/" and quoting[1] == _UNQUOTED))):
            word = ShellWord(values["HOME"] + text[1:], _UNQUOTED * len(values["HOME"]) + quoting[1:])
        parts, end = [], 0
        for match in _PATH_VARIABLE_REF.finditer(word.text):
            start, stop = match.span()
            name = match.group(1) or match.group(2)
            # Toda la referencia en el mismo contexto que su $, y ese contexto expande ($H"OME" no es $HOME).
            if name in values and word.expands(start) and len(set(word.quoting[start:stop])) == 1:
                parts += [(word.text[end:start], word.quoting[end:start]), (values[name], word.quoting[start] * len(values[name]))]
                end = stop
        if parts:
            parts.append((word.text[end:], word.quoting[end:]))
            word = ShellWord("".join(text for text, _ in parts), "".join(quoting for _, quoting in parts))
        expanded.append(word)
    return expanded


def rebinds_path_variables(segments: list[str]) -> bool:
    """
    Si algún subcomando nombra HOME o PWD fuera de $HOME, ${HOME}, $PWD y ${PWD} (HOME=x, export, read, printf -v,
    también partidos por comillas o escapes): entonces la shell puede darles otro valor y _expand_path_words no vale.
    """
    return any(_PATH_VARIABLE_NAME.search(_PATH_VARIABLE_REF.sub("", word.text))
               for segment in segments for word in shell_words(segment))


def _is_plain_segment(segment: str) -> bool:
    """Un subcomando no vacío, que no empieza por una palabra reservada y, si es un cd, de la forma 'cd <dir>'."""
    try:
        words = split_words(segment)
    except ValueError:
        return False
    if not words or words[0].lower() in SHELL_KEYWORDS:
        return False
    # Un cd tras variables ('x=1 cd /etc') o tras 'command' y sus opciones ('command -p cd', 'command -- cd')
    # también cambia la carpeta: no se admite.
    rest = list(itertools.dropwhile(ENV_ASSIGNMENT.fullmatch, words))
    if rest[:1] == ["command"]:
        rest = list(itertools.dropwhile(lambda word: word.startswith("-"), rest[1:]))
    if rest[:1] == ["cd"] and not _is_cd(words[0]):
        return False
    return not _is_cd(words[0]) or (len(words) == 2 and not words[1].startswith("-") and not CD_UNSAFE_TARGET.search(words[1]))


def _is_cd(word: str) -> bool:
    """PowerShell no distingue mayúsculas en los nombres de órdenes: CD también cambia de carpeta."""
    return (word.lower() if COMMAND_SHELL == "powershell" else word) == "cd"


def split_words(segment: str) -> list[str]:
    """Palabras de un subcomando tal como las verá la shell de run_command, sin comillas; ValueError si queda una sin cerrar."""
    return [word.text for word in shell_words(segment)]


def shell_words(segment: str) -> list[ShellWord]:
    """
    Palabras de un subcomando con el contexto de comillas de cada carácter (ShellWord); ValueError si no es un
    subcomando simple (comillas sin cerrar o algo que _lex_posix no parte). En PowerShell lo entrecomillado cuenta
    como comillas dobles: su $ también se trata como expandible.
    """
    if COMMAND_SHELL != "powershell":
        lexed = _lex_posix(segment)
        if lexed is None or len(lexed) != 1:
            raise ValueError("No es un subcomando simple.")
        return list(lexed[0][2])
    text = segment.translate(_POWERSHELL_QUOTES)
    words, chars, contexts, quote, in_word, i = [], "", "", "", False, 0
    while i < len(text):
        ch = text[i]
        if quote:
            if ch == quote and text[i + 1:i + 2] == quote:
                chars, contexts = chars + ch, contexts + _DOUBLE
                i += 2
                continue
            if ch == quote:
                quote = ""
            else:
                chars, contexts = chars + ch, contexts + _DOUBLE
        elif ch in "'\"":
            quote, in_word = ch, True
        elif ch.isspace():
            if in_word:
                words.append(ShellWord(chars, contexts))
            chars, contexts, in_word = "", "", False
        else:
            chars, contexts, in_word = chars + ch, contexts + _UNQUOTED, True
        i += 1
    if quote:
        raise ValueError("Comillas sin cerrar.")
    if in_word:
        words.append(ShellWord(chars, contexts))
    return words


def cd_target(segment: str) -> str | None:
    """Carpeta de un subcomando 'cd <dir>' ya validado por split_command, o None si no es un cd."""
    words = split_words(segment)
    return words[1] if _is_cd(words[0]) else None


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


def invokes_global_command(segment: str) -> bool:
    """
    Si el subcomando nombra una orden global en cualquier palabra, tal como la verá la shell: sin comillas
    ni escapes, por su nombre aunque vaya con ruta, y también dentro de un argumento que otra shell
    reinterpretaría (sh -c 'sudo ls'), sin distinguir mayúsculas ni .exe. Cualquier posición cuenta, así que
    también las que van tras env, command, nice o xargs. Un subcomando que no se puede partir cuenta como global.
    """
    try:
        tokens = split_words(segment)
    except ValueError:
        return True
    global_commands = POWERSHELL_GLOBAL_COMMANDS if COMMAND_SHELL == "powershell" else WORKSPACE_TRUST_GLOBAL_COMMANDS
    for token in tokens:
        for word in _NESTED_WORD_SEPARATORS.split(token):
            base = word.rsplit("/", 1)[-1]
            # Una \ es un escape para una shell anidada (sh -c 's\udo') o un separador de ruta en Windows.
            for name in (base.replace("\\", ""), base.rsplit("\\", 1)[-1]):
                name = name.lower().removesuffix(".exe")
                if name in global_commands or name.startswith("mkfs."):
                    return True
    return False


def command_outside_references(segment: str, cwd: str | None) -> list[tuple[str, bool]] | None:
    """
    Rutas externas o con '..' que aparecen como palabras del subcomando, para validarlas frente a directoryRules, con
    la marca de si es el programa que se ejecuta (la primera palabra tras las asignaciones de variables: vale con X o
    con RW; el resto, con RW); [] si es local al proyecto, o None si lleva órdenes globales o alguna palabra referencia
    algo que no se puede validar como ruta (_outside_path). Con `cwd`, ~, $HOME y $PWD se validan como la carpeta
    personal y `cwd` (_expand_path_words); sin él (el comando puede cambiarlas), piden permiso.
    """
    try:
        words = shell_words(segment)
    except ValueError:
        return None
    if not words or invokes_global_command(segment):
        return None
    if cwd is not None:
        words = _expand_path_words(words, cwd)
    program = next((i for i, word in enumerate(words) if not ENV_ASSIGNMENT.fullmatch(word.text)), None)
    refs = []
    for index, word in enumerate(words):
        path = _outside_path(word)
        if path is None:
            return None
        if path:
            refs.append((path, index == program))
    return refs


def _outside_path(word: ShellWord) -> str | None:
    """
    '' si la palabra no sale del proyecto; la ruta que hay que validar (la palabra o lo que sigue a su primer '=') si
    es una ruta absoluta o con '..'; None si referencia algo que no se puede validar como ruta: un $ que expande la
    shell, '~' o un '$' literal donde empieza una ruta (_WORD_REFERENCE), una ruta incrustada en otra o una que las
    comillas pegan a una opción (grep -f"/etc/passwd" . queda en -f/etc/passwd).
    """
    if any(ch == "$" and word.expands(i) for i, ch in enumerate(word.text)):
        return None
    if not _WORD_REFERENCE[COMMAND_SHELL].search(word.scan_text()):
        return ""
    text, path_start = word.text, _PATH_START[COMMAND_SHELL]
    candidate = text.split("=", 1)[1] if "=" in text and not path_start.match(text) else text
    tail = candidate[2:] if re.match(r"[A-Za-z]:[\\/]", candidate) else candidate[1:]
    if not path_start.match(candidate) or _INTERNAL_REFERENCE[COMMAND_SHELL].search(tail):
        return None
    return candidate


@functools.lru_cache(maxsize=512)
def compile_command_pattern(pattern: str) -> tuple[tuple[tuple[re.Pattern, bool], ...], bool]:
    """
    Compila un patrón de comando por argumentos: cada palabra es una expresión regular (un `*`
    vale cualquier texto sin `/`) con su marca de comodín, y un `*` suelto al final admite
    cualquier número de argumentos más ('git log *' -> ((git, no), (log, no)), sí).
    """
    words = pattern.split()
    rest = bool(words) and words[-1] == "*"
    if rest:
        words = words[:-1]
    compiled = tuple((re.compile("[^/]*".join(re.escape(part) for part in word.split("*"))), "*" in word)
                     for word in words)
    return compiled, rest


def matches_command_pattern(command: str, pattern: str) -> bool:
    """
    Verifica si un comando cumple un patrón autorizado, argumento a argumento: sin `*` el texto es
    exacto. Un argumento cubierto por un comodín no puede contener `..` ni lo que expande la shell (fuera de
    comillas simples), y los del `*` final tampoco una ruta absoluta. Solo cubre un subcomando simple, nunca un cd.
    """
    segments = split_command(command)
    if not segments or len(segments) != 1 or cd_target(segments[0][1]) is not None:
        return False
    words, rest = compile_command_pattern(str(pattern))
    try:
        shell_args = shell_words(segments[0][1])
    except ValueError:
        return False
    args = [word.text for word in shell_args]
    # Las mismas palabras con lo literal (comillas simples, escapes) tapado: lo que de verdad expande la shell.
    expanded = [word.masked() for word in shell_args]
    if not words or len(args) < len(words) or (len(args) > len(words) and not rest):
        return False
    first = next((args[0][len(d):] for d in SYSTEM_BIN_DIRS if args[0].startswith(d)), args[0])
    for (regex, wildcard), arg, shell_arg in zip(words, [first, *args[1:]], expanded, strict=False):
        if not regex.fullmatch(arg) or (wildcard and COMMAND_WILDCARD_UNSAFE.search(shell_arg)):
            return False
    # Los argumentos del '*' final no tienen texto fijo que los acote: tampoco pueden salir del proyecto.
    absolute = POWERSHELL_ABSOLUTE_ARG if COMMAND_SHELL == "powershell" else COMMAND_ABSOLUTE_ARG
    return not any(COMMAND_WILDCARD_UNSAFE.search(shell_arg) or absolute.search(arg)
                   for arg, shell_arg in zip(args[len(words):], expanded[len(words):], strict=True))


def normalize_command_pattern(raw: str) -> str:
    """
    Limpia un patrón de comando ('git  status *' -> 'git status *'): el ejecutable sin comodín, sin
    metacaracteres de shell ni comillas y sin `**`, reservado; ValueError si no es válido.
    """
    if not isinstance(raw, str):
        raise ValueError("Cada patrón de comando debe ser un texto.")
    clean = " ".join(raw.split())
    if not clean or "*" in clean.split()[0] or "**" in clean or COMMAND_PATTERN_FORBIDDEN.search(clean):
        raise ValueError(f"Patrón de comando no válido: '{raw}'.")
    return clean


def _is_valid_pattern(raw: str) -> bool:
    try:
        return bool(normalize_command_pattern(raw))
    except ValueError:
        return False


def clean_pattern_list(raw, label: str) -> list[str]:
    """Patrones limpios, sin repetidos ni cubiertos por otro más amplio de la misma lista."""
    if not isinstance(raw, list):
        raise ValueError(f"{label} debe ser una lista de comandos.")
    unique = list(dict.fromkeys(normalize_command_pattern(p) for p in raw))
    return [p for p in unique if not any(q != p and matches_command_pattern(p, q) for q in unique)]


def check_command_pattern_limit(global_patterns: list[str], project_patterns: list[str], other_project_count: int) -> None:
    """Comprueba que el total de patrones globales y de todos los proyectos no supere MAX_COMMAND_PATTERNS."""
    total = len(global_patterns) + len(project_patterns) + other_project_count
    if total > MAX_COMMAND_PATTERNS:
        raise ValueError(f"Hay {total} patrones de comando; el máximo es {MAX_COMMAND_PATTERNS}.")


def suggest_command_prefix(command: str) -> str:
    """Prefijo sugerido: ejecutable y, si lo hay, su subcomando ('git status --short' -> 'git status')."""
    tokens = command.split()
    if not tokens:
        return ""
    if len(tokens) > 1 and SUBCOMMAND_TOKEN.fullmatch(tokens[1]):
        return f"{tokens[0]} {tokens[1]}"
    return tokens[0]


def command_rule_offer(commands: list[str]) -> dict | None:
    """
    Un patrón que cubra todos los subcomandos sin autorizar: el programa con su subcomando y '*', o el
    comando exacto si es uno solo y no referencia rutas externas (un literal con ruta absoluta o '~' sería
    de un solo uso y ensuciaría los patrones guardados). Sin oferta si no hay uno común.
    """
    exact = commands if len(commands) == 1 and not _references_outside(commands[0]) else []
    candidates = [*dict.fromkeys(f"{suggest_command_prefix(c)} *" for c in commands), *exact]
    pattern = next((p for p in candidates
                    if _is_valid_pattern(p) and all(matches_command_pattern(c, p) for c in commands)), None)
    return {"type": "command", "command": pattern} if pattern else None


def _references_outside(segment: str) -> bool:
    """Si alguna palabra del subcomando sale del proyecto o referencia algo que no se puede validar (_outside_path)."""
    try:
        return any(_outside_path(word) != "" for word in shell_words(segment))
    except ValueError:
        return True


def directory_rule_offer(tool_name: str, access: str, path: str) -> dict | None:
    """Regla sugerida para la carpeta de la ruta (la propia ruta en list_directory)."""
    if not normalize_directory_path(path):
        return None
    clean_path = path.replace("\\", "/").rstrip("/")
    if tool_name == "list_directory":
        folder = clean_path
    else:
        folder = clean_path[:clean_path.rfind("/")] if "/" in clean_path else "."
    dir_path = folder or "/"
    rule = f"{access}:{dir_path}" if dir_path == "/" else f"{access}:{dir_path}/**"
    return {"type": "directory", "access": access, "directoryRule": rule}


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
