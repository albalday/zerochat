"""Proyecto de cada petición (SecurityContext): carpeta canónica, rutas resueltas contra ella y clave de su sesión."""

from __future__ import annotations

import dataclasses
import re
import urllib.parse
from pathlib import Path

from core.environment import get_no_project_dir


# Proyecto por defecto: la carpeta de arranque, para las peticiones que no indican el suyo (la primera
# conexión de una pestaña, las ejecuciones en servidor). El proceso nunca cambia de directorio: cada
# petición recibe su proyecto en un SecurityContext.
PROJECT_DIR = Path.cwd().resolve()


def project_context() -> "SecurityContext":
    """Contexto del proyecto por defecto del servidor."""
    return SecurityContext(PROJECT_DIR)


def conversation_project(ctx: "SecurityContext") -> str:
    """Proyecto guardado en las conversaciones de `ctx`: su clave, o vacío en la carpeta general."""
    return "" if ctx.key == normalize_directory_path(str(get_no_project_dir())) else ctx.key


def set_default_project_dir(path: Path) -> Path:
    """Fija el proyecto por defecto del servidor antes de atender peticiones (p. ej. al reanudar --conversation)."""
    global PROJECT_DIR
    PROJECT_DIR = path.resolve()
    return PROJECT_DIR


# Código JSON-RPC de una petición cuyo proyecto (cabecera X-ZeroChat-Project) ya no existe.
PROJECT_GONE_CODE = -32003


class ProjectGoneError(ValueError):
    """La carpeta del proyecto de la pestaña ya no existe."""


def request_project_context(raw: str | None, *, fallback: bool, allow_missing: bool = False) -> "SecurityContext":
    """
    Proyecto de una petición: la carpeta absoluta de la cabecera X-ZeroChat-Project (codificada como en
    una URL) o, sin cabecera, el proyecto por defecto. Una carpeta que ya no existe es un error, salvo con
    fallback (initialize), que devuelve el proyecto por defecto para que la pestaña sepa dónde está, o con
    allow_missing (zerochat/project/delete), que admite una ruta absoluta ya borrada del disco.
    """
    if not raw:
        return project_context()
    path = Path(urllib.parse.unquote(raw))
    if path.is_absolute() and path.is_dir():
        return SecurityContext(path.resolve())
    if allow_missing and path.is_absolute() and not path.exists() and not path.is_symlink():
        norm = normalize_directory_path(str(path))
        if norm:
            return SecurityContext(Path(norm).resolve())
    if fallback:
        return project_context()
    raise ProjectGoneError(f"La carpeta del proyecto de la pestaña ya no existe: {path}")


@dataclasses.dataclass
class SecurityContext:
    """Proyecto en el que actúa una petición: base de sus rutas relativas, de sus comandos y de sus permisos."""
    workspace_dir: Path

    @property
    def key(self) -> str:
        """Identificador estable del proyecto: la clave de sus sesiones, de sus patrones guardados y de sus comandos."""
        return normalize_directory_path(str(self.workspace_dir))

    def absolute(self, path: str) -> Path:
        """
        Ruta que una herramienta abre: la resuelta contra la carpeta del proyecto ('~' es la del usuario).
        Es la misma que evalúan los permisos (resolve_path): colapsa los '..' antes de seguir enlaces
        simbólicos, así 'enlace/../x' no se permite como una ruta y se abre como otra. ValueError si no es válida.
        """
        raw = str(path).strip()
        if not raw or "\0" in raw:
            raise ValueError(f"Ruta no válida: '{path}'.")
        expanded = Path(raw).expanduser()
        if contains_unresolved_reference(str(expanded)):
            raise ValueError(f"Ruta no válida: '{path}'.")
        candidate = expanded if expanded.is_absolute() else self.workspace_dir / expanded
        norm = normalize_directory_path(str(candidate))
        if not norm:
            raise ValueError(f"Ruta no válida: '{path}'.")
        return Path(norm).resolve()

    def resolve_path(self, path_str: str) -> Path | None:
        """La ruta de absolute() para evaluar permisos; None si no es válida o lleva referencias sin resolver ('~', '$VAR')."""
        if not isinstance(path_str, str) or contains_unresolved_reference(path_str):
            return None
        try:
            return self.absolute(path_str)
        except (ValueError, RuntimeError, OSError):
            return None


def contains_unresolved_reference(value: str) -> bool:
    """Detecta variables de entorno ($VAR, ${VAR}) o expansiones de usuario (~)."""
    if not isinstance(value, str):
        return False
    trimmed = value.strip()
    if not trimmed:
        return False
    if trimmed.startswith("~"):
        return True
    return bool(re.search(r"\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_]*)", trimmed))


def normalize_directory_path(value: str) -> str:
    """Normaliza rutas posix/windows colapsando . y .. de forma determinista."""
    if not isinstance(value, str) or not value.strip() or "\0" in value:
        return ""
    if contains_unresolved_reference(value):
        return ""
    trimmed = value.strip().replace("\\", "/")
    is_absolute = bool(re.match(r"^(/|[A-Za-z]:/?)", trimmed))
    # La unidad (C:) es la raíz de la ruta: un .. no la saca, igual que no sale de /.
    root_parts = 1 if re.match(r"^[A-Za-z]:", trimmed) else 0
    parts = []
    for part in trimmed.split("/"):
        if not part or part == ".":
            continue
        if part == "..":
            if len(parts) > root_parts:
                parts.pop()
            else:
                return ""
        else:
            parts.append(part)
    prefix = "/" if trimmed.startswith("/") else ""
    joined = "/".join(parts)
    if is_absolute and not joined.startswith("/") and not re.match(r"^[A-Za-z]:", joined):
        joined = prefix + joined
    return joined or (prefix or ".")
