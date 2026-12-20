"""Punto único de decisión de permisos (AccessController): evalúa cada llamada, emite retos de un solo uso y guarda las decisiones por sesión de proyecto y en SQLite."""

from __future__ import annotations

import dataclasses
import os
import re
import secrets
import tempfile
import threading
import time
import typing
from pathlib import Path

from core.environment import get_skills_dir
from core.logging import log_event
from security.context import SecurityContext, normalize_directory_path
from security.rules import (
    AUTHORIZE_DECISIONS,
    AccessDecision,
    COMMAND_TOOL,
    DIRECTORY_PATH_TOOLS,
    JOB_CONTROL_TOOL,
    POLICY_ALLOW,
    POLICY_ASK,
    POLICY_DENY,
    POLICY_PRIORITY,
    SCOPE_PERMANENT,
    SCOPE_SESSION,
    cd_target_words,
    agent_run_file,
    check_command_pattern_limit,
    clean_pattern_list,
    command_expr_matches,
    command_rule_offer,
    default_command_rules,
    directory_rule_offer,
    evaluate_command_rules,
    evaluate_tool_policy,
    expand_plain_path,
    extract_command_paths,
    get_command_arg,
    get_integrated_path_access,
    get_path_arg,
    matches_directory_pattern,
    normalize_command_pattern,
    normalize_tool_pattern,
    parse_command_rule,
    parse_directory_rule,
    relativize_directory_rule,
    parse_shell_commands,
    rebinds_path_variables,
    references_path_variables,
)
from storage.db import get_security_policy_data, update_security_policy_data
from tools.jobs import JOBS

# Temporal del sistema (canónico: /tmp, o el de cada usuario en macOS y Windows): entra en las reglas por defecto.
SYSTEM_TEMP_DIR = Path(tempfile.gettempdir()).resolve()

CHALLENGE_TTL_MS = 600_000
MAX_POLICY_ENTRIES = 500
# Proyectos con sesión en memoria: al pasar del tope se olvida la del usado hace más tiempo sin comandos en marcha.
MAX_PROJECT_SESSIONS = 16


@dataclasses.dataclass
class ProjectSession:
    """
    Lo autorizado en la sesión para un proyecto y sus retos pendientes, en memoria mientras dure el servidor.
    Lo comparten todas las pestañas y dispositivos que trabajan en ese proyecto.
    """
    last_used: float = 0.0
    allow_all: bool | None = None
    directory_rules: list[str] | None = None
    tools: dict[str, dict] = dataclasses.field(default_factory=dict)
    servers: dict[str, dict] = dataclasses.field(default_factory=dict)
    command_patterns: list[str] = dataclasses.field(default_factory=list)
    challenges: dict[str, dict] = dataclasses.field(default_factory=dict)

    def entries(self, kind: str) -> dict[str, dict]:
        return self.tools if kind == "tools" else self.servers


@dataclasses.dataclass(frozen=True)
class PolicyPatch:
    """Parche de políticas ya validado; None en un apartado es «no cambiar»."""
    allow_all: bool | None = None
    directory_rules: list[str] | None = None
    tools: dict | None = None
    servers: dict | None = None
    added_rules: list[str] = dataclasses.field(default_factory=list)
    command_patterns: dict | None = None


class AccessController:
    """Motor de control de acceso y autorización del backend (PDP/PEP)."""

    def __init__(self):
        self._lock = threading.RLock()
        self.sessions: dict[str, ProjectSession] = {}

    def _session(self, context: SecurityContext) -> ProjectSession:
        """
        Sesión del proyecto de la petición, creada vacía la primera vez. Con MAX_PROJECT_SESSIONS proyectos
        en memoria, olvida la del usado hace más tiempo que no tenga comandos en marcha (como mucho hay 8
        comandos a la vez, así que siempre queda alguno sin ellos).
        """
        with self._lock:
            session = self.sessions.get(context.key)
            if session is None:
                if len(self.sessions) >= MAX_PROJECT_SESSIONS:
                    idle = [k for k in self.sessions if not JOBS.running(k)]
                    del self.sessions[min(idle, key=lambda k: self.sessions[k].last_used)]
                session = self.sessions[context.key] = ProjectSession()
            session.last_used = time.monotonic()
            return session

    @staticmethod
    def _normalize_global(raw: dict | None) -> dict:
        """Única definición de las políticas globales guardadas en SQLite."""
        data = raw if isinstance(raw, dict) else {}
        # run_command nunca se guarda autorizado entero: sus permisos permanentes son patrones.
        tools = {tid: entry for tid, entry in dict(data.get("tools") or {}).items()
                 if not (tid == COMMAND_TOOL and isinstance(entry, dict) and entry.get("policy") == POLICY_ALLOW)}
        raw_patterns = data.get("commandPatterns")
        patterns = list(raw_patterns) if isinstance(raw_patterns, list) else []
        return {
            "tools": tools,
            "servers": dict(data.get("servers") or {}),
            "commandPatterns": patterns,
        }

    @staticmethod
    def _normalize_project(raw: dict | None) -> dict:
        """Única definición de las políticas por proyecto guardadas en SQLite."""
        data = raw if isinstance(raw, dict) else {}
        raw_rules = data.get("directoryRules")
        raw_patterns = data.get("commandPatterns")
        return {
            "allowAll": data.get("allowAll") is True,
            "directoryRules": list(raw_rules) if isinstance(raw_rules, list) else None,
            "commandPatterns": list(raw_patterns) if isinstance(raw_patterns, list) else [],
        }

    @staticmethod
    def _compact_project(project_state: dict) -> dict | None:
        """Omite la fila del proyecto en SQLite cuando todo queda en sus valores por defecto."""
        stored: dict = {}
        if project_state["allowAll"]:
            stored["allowAll"] = True
        if project_state["directoryRules"] is not None:
            stored["directoryRules"] = list(project_state["directoryRules"])
        if project_state["commandPatterns"]:
            stored["commandPatterns"] = list(project_state["commandPatterns"])
        return stored or None

    def _read_permanent_state(self, context: SecurityContext) -> tuple[dict, dict]:
        """Lee el estado permanente global y del proyecto en SQLite; un fallo se propaga."""
        raw_global, raw_project = get_security_policy_data(context.key)
        return self._normalize_global(raw_global), self._normalize_project(raw_project)

    def _update_permanent(self, context: SecurityContext, mutator: typing.Callable[[dict, dict], None]) -> tuple[dict, dict | None]:
        """Lectura-modificación-escritura transaccional sobre las filas global y del proyecto."""
        def apply(raw_global: dict | None, raw_project: dict | None) -> tuple[dict, dict | None]:
            global_state = self._normalize_global(raw_global)
            project_state = self._normalize_project(raw_project)
            mutator(global_state, project_state)
            check_command_pattern_limit(global_state["commandPatterns"], "commandPatterns.global")
            check_command_pattern_limit(project_state["commandPatterns"], "commandPatterns.project")
            self._check_entry_limit({
                "directoryRules": project_state["directoryRules"] or [],
                "tools": global_state["tools"],
                "servers": global_state["servers"],
            })
            return global_state, self._compact_project(project_state)
        return update_security_policy_data(context.key, apply)

    def _effective_state(self, context: SecurityContext) -> dict:
        """Una sola lectura del estado permanente combinada con la capa de sesión del proyecto."""
        global_state, project_state = self._read_permanent_state(context)
        default_rules = self.get_default_directory_rules(context)
        with self._lock:
            session = self._session(context)
            if session.directory_rules is not None:
                dir_rules = list(session.directory_rules)
            elif project_state["directoryRules"] is not None:
                dir_rules = list(project_state["directoryRules"])
            else:
                dir_rules = default_rules
            return {
                "allowAll": session.allow_all if session.allow_all is not None else project_state["allowAll"],
                "directoryRules": dir_rules,
                "defaultDirectoryRules": list(default_rules),
                "tools": {**global_state["tools"], **session.tools},
                "servers": {**global_state["servers"], **session.servers},
                "commandPatterns": {
                    "global": list(global_state["commandPatterns"]),
                    "project": list(project_state["commandPatterns"]),
                    "session": list(session.command_patterns)
                }
            }

    def _command_patterns(self, view: dict) -> list[str]:
        """Patrones que rigen en el proyecto: los de todos los proyectos, los de este y los de la sesión."""
        patterns = view["commandPatterns"]
        return [*patterns["global"], *patterns["project"], *patterns["session"]]

    def export_state(self, context: SecurityContext) -> dict:
        return self._effective_state(context)

    @staticmethod
    def _validate_directory_rules(raw_rules: list | tuple, project_key: str = "") -> list[str]:
        if not isinstance(raw_rules, (list, tuple)):
            raise ValueError("Las reglas de directorio deben ser una lista.")
        parsed_rules = []
        for raw in raw_rules:
            rule_obj = parse_directory_rule(raw)
            if not rule_obj:
                raise ValueError(f"Regla de directorio inválida: '{raw}'. Formato esperado: combinación de R, W y X (p. ej. R:path, RW:path, RWX:path).")
            rule = relativize_directory_rule(rule_obj["rule"], project_key) if project_key else rule_obj["rule"]
            parsed_rules.append(rule)
        return list(dict.fromkeys(parsed_rules))

    @staticmethod
    def _validate_policy_entries(raw_entries: dict, kind: str, scope: str) -> dict:
        kind_desc = "herramientas" if kind == "tools" else "servidores"
        kind_label = "la herramienta" if kind == "tools" else "el servidor"
        valid_policies = (POLICY_ALLOW, POLICY_ASK, POLICY_DENY) if kind == "tools" else (POLICY_ALLOW, POLICY_DENY)
        if not isinstance(raw_entries, dict):
            raise ValueError(f"{kind} debe ser un diccionario de {kind_desc}.")
        clean_map = {}
        for item_id, entry in raw_entries.items():
            clean_key = str(item_id).strip()
            if not clean_key:
                continue
            if entry is None:
                clean_map[clean_key] = None
                continue
            if kind == "tools":
                clean_key = normalize_tool_pattern(clean_key)
            if not isinstance(entry, dict):
                raise ValueError(f"La entrada para {kind_label} '{item_id}' debe ser un diccionario o None.")
            pol = entry.get("policy")
            if pol not in valid_policies:
                raise ValueError(f"Política inválida para {kind_label} '{item_id}': '{pol}'. Válidas: {', '.join(valid_policies)}.")
            # Como en un reto (allow_always), run_command solo se autoriza siempre con patrones de comando.
            if kind == "tools" and clean_key == COMMAND_TOOL and pol == POLICY_ALLOW and scope == SCOPE_PERMANENT:
                raise ValueError("allow_always_requires_command_pattern")
            clean_map[clean_key] = AccessController._make_entry(
                kind, pol, scope,
                server_name=str(entry.get("serverName", "") or ""),
                original_name=str(entry.get("originalName", "") or "")
            )
        return clean_map

    @staticmethod
    def _make_entry(kind: str, policy: str, scope: str, server_name: str = "", original_name: str = "") -> dict:
        """Única forma de una entrada de política de herramienta o servidor."""
        entry = {
            "policy": policy,
            "scope": scope,
            "grantedAt": int(time.time() * 1000),
            "serverName": server_name
        }
        if kind == "tools":
            entry["originalName"] = original_name
        return entry

    @staticmethod
    def _check_entry_limit(state: dict):
        """Único tope de entradas, sobre el estado resultante (guardado o capa de sesión)."""
        total = len(state.get("directoryRules") or []) + len(state.get("tools") or {}) + len(state.get("servers") or {})
        if total > MAX_POLICY_ENTRIES:
            raise ValueError(f"El número total de entradas ({total}) supera el máximo permitido ({MAX_POLICY_ENTRIES}).")

    def _validate_state_payload(self, state: dict, scope: str, project_key: str = "") -> PolicyPatch:
        if not isinstance(state, dict):
            raise ValueError("El estado de políticas debe ser un diccionario.")

        clean_allow_all = None
        if "allowAll" in state:
            if not isinstance(state["allowAll"], bool):
                raise ValueError("allowAll debe ser un booleano.")
            clean_allow_all = state["allowAll"]

        clean_rules = self._validate_directory_rules(state["directoryRules"], project_key) if "directoryRules" in state else None
        clean_tools = self._validate_policy_entries(state["tools"], "tools", scope) if "tools" in state else None
        clean_servers = self._validate_policy_entries(state["servers"], "servers", scope) if "servers" in state else None
        return PolicyPatch(allow_all=clean_allow_all, directory_rules=clean_rules, tools=clean_tools, servers=clean_servers)

    @staticmethod
    def _validate_command_patterns_patch(raw) -> dict:
        """Valida un parche de commandPatterns: {global, project} para el proyecto activo."""
        if not isinstance(raw, dict):
            raise ValueError("commandPatterns debe ser un diccionario con global y project.")
        raw_global = [] if raw.get("global") is None else raw["global"]
        raw_project = [] if raw.get("project") is None else raw["project"]
        return {
            "global": clean_pattern_list(raw_global, "commandPatterns.global"),
            "project": clean_pattern_list(raw_project, "commandPatterns.project"),
        }

    def import_state(self, state: dict, context: SecurityContext):
        """
        Aplica un parche parcial persistente (None revoca) y devuelve el estado exportado.
        `addDirectoryRules` añade reglas a las guardadas dentro de la misma transacción y
        `commandPatterns` sustituye los patrones globales y del proyecto actual sin tocar otros proyectos.
        """
        patch = dataclasses.replace(
            self._validate_state_payload(state, SCOPE_PERMANENT, context.key),
            added_rules=self._validate_directory_rules(state["addDirectoryRules"], context.key) if "addDirectoryRules" in state else [],
            command_patterns=self._validate_command_patterns_patch(state["commandPatterns"]) if "commandPatterns" in state else None,
        )
        default_rules = self.get_default_directory_rules(context)

        def mutator(global_state: dict, project_state: dict) -> None:
            self._apply_state_patch(global_state, project_state, default_rules, patch)
        self._update_permanent(context, mutator)
        self._forget_session_overrides(context.key, patch)
        return self.export_state(context)

    def _apply_state_patch(self, global_state: dict, project_state: dict, default_rules: list[str], patch: PolicyPatch):
        """Aplica sobre el estado guardado los apartados del parche que vienen (None es «no cambiar»)."""
        if patch.allow_all is not None:
            project_state["allowAll"] = patch.allow_all
        if patch.directory_rules is not None:
            project_state["directoryRules"] = None if patch.directory_rules == default_rules else patch.directory_rules
        if patch.added_rules:
            base_rules = project_state["directoryRules"] if project_state["directoryRules"] is not None else default_rules
            project_state["directoryRules"] = self._append_rules(base_rules, patch.added_rules)
        if patch.tools is not None:
            global_state["tools"] = self._apply_entry_patch(global_state.get("tools"), patch.tools)
        if patch.servers is not None:
            global_state["servers"] = self._apply_entry_patch(global_state.get("servers"), patch.servers)
        if patch.command_patterns is not None:
            global_state["commandPatterns"] = list(patch.command_patterns["global"])
            project_state["commandPatterns"] = list(patch.command_patterns["project"])

    def _forget_session_overrides(self, project: str, patch: PolicyPatch):
        """Lo guardado sustituye o revoca lo equivalente en la sesión (las reglas y permitir todo, solo en su proyecto)."""
        with self._lock:
            for key, session in self.sessions.items():
                if key == project:
                    if patch.allow_all is not None:
                        session.allow_all = None
                    if patch.directory_rules is not None:
                        session.directory_rules = None
                    elif patch.added_rules and session.directory_rules is not None:
                        session.directory_rules = self._append_rules(session.directory_rules, patch.added_rules)
                    if patch.command_patterns is not None and not patch.command_patterns["global"] and not patch.command_patterns["project"]:
                        session.command_patterns.clear()
                for kind, entries in (("tools", patch.tools), ("servers", patch.servers)):
                    for item_id in entries or {}:
                        session.entries(kind).pop(item_id, None)

    @staticmethod
    def _append_rules(rules: list[str], new_rules: list[str]) -> list[str]:
        return list(dict.fromkeys(list(rules) + list(new_rules)))

    @staticmethod
    def _apply_entry_patch(current: dict | None, patch: dict) -> dict:
        """Aplica un parche de entradas (None revoca); conserva grantedAt si la política no cambia."""
        result = dict(current or {})
        for item_id, entry in patch.items():
            if entry is None:
                result.pop(item_id, None)
                continue
            previous = result.get(item_id) or {}
            same_grant = previous.get("policy") == entry["policy"]
            result[item_id] = {**entry, "grantedAt": previous["grantedAt"]} if same_grant and previous.get("grantedAt") else entry
        return result

    def apply_session_overlay(self, state: dict, context: SecurityContext):
        """
        Aplica una capa de políticas temporal en memoria para una ejecución en servidor, sin persistir.
        De los patrones de comando solo toma los de sesión: los guardados se leen de la misma base de datos.
        """
        patch = self._validate_state_payload(state, SCOPE_SESSION)
        raw_patterns = state.get("commandPatterns")
        session_patterns = self._limit_patterns(clean_pattern_list(raw_patterns.get("session") or [], "commandPatterns.session")) \
            if isinstance(raw_patterns, dict) else None

        with self._lock:
            session = self._session(context)
            rules = patch.directory_rules if patch.directory_rules is not None else session.directory_rules
            tools = self._apply_entry_patch(session.tools, patch.tools or {})
            servers = self._apply_entry_patch(session.servers, patch.servers or {})
            self._check_entry_limit({"directoryRules": rules, "tools": tools, "servers": servers})
            if patch.allow_all is not None:
                session.allow_all = patch.allow_all
            session.directory_rules, session.tools, session.servers = rules, tools, servers
            if session_patterns is not None:
                session.command_patterns = session_patterns
        return self.export_state(context)

    @staticmethod
    def _limit_patterns(patterns: list[str]) -> list[str]:
        check_command_pattern_limit(patterns, "commandPatterns.session")
        return patterns

    @staticmethod
    def get_default_directory_rules(context: SecurityContext) -> list[str]:
        """Reglas de un proyecto sin directoryRules guardadas: RWX en su carpeta (./**) y en el temporal del sistema,
        y solo lectura (R:) sobre la carpeta global de skills (~/zerochat/skills)."""
        rules = ["RWX:./**"]
        temp_base = normalize_directory_path(str(SYSTEM_TEMP_DIR))
        if temp_base and temp_base != context.key:
            temp_rule = f"RWX:{temp_base}" if temp_base == "/" else f"RWX:{temp_base}/**"
            if temp_rule not in rules:
                rules.append(temp_rule)
        skills_base = normalize_directory_path(str(get_skills_dir()))
        if skills_base and skills_base != context.key:
            skills_rule = f"R:{skills_base}" if skills_base == "/" else f"R:{skills_base}/**"
            if skills_rule not in rules:
                rules.append(skills_rule)
        return rules

    @staticmethod
    def _resolve_rule_pattern(pattern: str, workspace_dir: Path | None = None) -> str:
        base, sep, rest = pattern.partition("*")
        if base:
            # Mismo resolutor que SecurityContext.resolve_path (destino y base de la regla).
            target = Path(base)
            if workspace_dir and not target.is_absolute():
                target = Path(workspace_dir) / target
            real_base = normalize_directory_path(str(target.resolve(strict=False)))
            if sep and base.endswith("/") and not real_base.endswith("/"):
                real_base += "/"
        elif workspace_dir:
            # Una regla que empieza por un comodín (RW:**, RW:*.py) es relativa al proyecto, como RW:src/**.
            real_base = normalize_directory_path(str(workspace_dir))
            real_base += "" if real_base.endswith("/") else "/"
        else:
            real_base = ""
        return f"{real_base}{sep}{rest}"

    def evaluate_directory_rule(self, access: str, path: str, user_rules: list[str],
                                ctx: SecurityContext) -> dict:
        resolved_target = ctx.resolve_path(path)
        if resolved_target is None:
            return {"allowed": False, "rule": None, "path": ""}
        normalized_dest = normalize_directory_path(str(resolved_target))
        if not normalized_dest:
            return {"allowed": False, "rule": None, "path": ""}

        full_rule = self._full_directory_access_rule(user_rules, access)
        if full_rule:
            return {"allowed": True, "rule": full_rule, "path": normalized_dest}

        for raw_rule in user_rules:
            parsed = parse_directory_rule(raw_rule)
            if not parsed:
                continue
            rule_pattern = self._resolve_rule_pattern(parsed["path"], ctx.workspace_dir)
            if matches_directory_pattern(normalized_dest, rule_pattern) and all(ch in parsed["access"] for ch in access):
                return {"allowed": True, "rule": parsed["rule"], "path": normalized_dest}

        return {"allowed": False, "rule": None, "path": normalized_dest}

    def allows_path(self, access: str, path: str, context: SecurityContext) -> bool:
        """Si el proyecto autoriza `access` sobre `path` sin preguntar (`allowAll` o `directoryRules`): para las
        herramientas del controlador que actúan sobre otra carpeta (check_agents, launch_agent, stop_agent y prune_agents)."""
        view = self._effective_state(context)
        rules = ["RWX:/**"] if view["allowAll"] else view["directoryRules"]
        return self.evaluate_directory_rule(access, path, rules, context)["allowed"]

    def clear_session(self):
        """Olvida lo autorizado en la sesión y los retos pendientes de todos los proyectos."""
        with self._lock:
            self.sessions.clear()

    def drop_project_session(self, project_key: str) -> None:
        """Olvida la sesión en memoria de un proyecto concreto (p. ej. al borrarlo)."""
        with self._lock:
            self.sessions.pop(project_key, None)

    def apply_tool_decision(self, tool_decision: dict | None, context: SecurityContext, tool_offer: dict | None = None) -> None:
        """Aplica en AccessController la decisión aprobada por el usuario antes de reanudar una ejecución."""
        if not isinstance(tool_decision, dict):
            return
        tool_name = tool_decision.get("toolName")
        if not isinstance(tool_name, str) or not tool_name.strip():
            return
        tool_name = tool_name.strip()
        raw_dec = tool_decision.get("decision")
        if isinstance(raw_dec, dict):
            dec_type = raw_dec.get("decision")
            raw_pattern = raw_dec.get("commandPattern")
            raw_dir_rule = raw_dec.get("directoryRule")
        else:
            dec_type = raw_dec
            raw_pattern = None
            raw_dir_rule = None
        # «Solo esta vez» no guarda nada, ni en sesión ni de forma permanente: al reanudar, el runner contesta
        # con ella el reto de esa misma llamada, que se ejecuta y se consume. Tampoco vuelve con la rotación del token.
        if dec_type == "allow_once":
            return
        server_id = tool_offer["serverId"] if tool_offer else ""
        args = tool_decision.get("args")
        challenge = {
            "toolName": tool_name,
            "ruleOffer": tool_offer,
            "serverName": server_id or "mcp-proxy",
            "serverId": server_id,
            "arguments": args if isinstance(args, dict) else {},
        }
        # Las mismas comprobaciones que un reto contestado en la interfaz; una decisión que no pasa no se aplica
        # (la llamada volverá a pedir permiso), sin cortar la reanudación ni la rotación del token.
        try:
            checked = self._checked_decision(dec_type, raw_pattern, raw_dir_rule, challenge)
        except ValueError as exc:
            log_event(f"[security] Decisión de {tool_name} al reanudar no aplicada: {exc}", level="warning")
            return
        if checked is not None:
            self._record_decision(challenge, dec_type, *checked, context)

    def create_challenge(self, tool_name: str, args: dict, decision: AccessDecision, *, context: SecurityContext,
                         server_name: str = "", server_id: str = "", origin: str = "local",
                         job_key: str | None = None, conversation_id: str = "") -> dict:
        """Genera un reto estructurado para solicitar confirmación interactiva al usuario."""
        challenge_id = f"auth_{secrets.token_urlsafe(16)}"
        now = int(time.time() * 1000)
        with self._lock:
            challenges = self._session(context).challenges
            expired = [cid for cid, c in challenges.items() if now - c.get("createdAt", 0) > CHALLENGE_TTL_MS]
            for cid in expired:
                challenges.pop(cid, None)

            challenge_data = {
                "id": challenge_id,
                "ruleOffer": decision.rule_offer,
                "toolName": tool_name,
                "arguments": args,
                "serverName": server_name or decision.server_name,
                "serverId": server_id or decision.server_id,
                "origin": origin,
                "jobKey": job_key,
                "conversationId": conversation_id,
                "createdAt": now
            }
            challenges[challenge_id] = challenge_data
            return challenge_data

    def authorize_challenge(self, challenge_id: str, decision: str, *, context: SecurityContext,
                            command_pattern: str | None = None, directory_rule: str | None = None) -> dict | None:
        """
        Valida la decisión, consume el reto (una única ejecución) y registra la decisión.
        Devuelve el reto consumido, o None si no existe en el proyecto de la petición, caducó o la decisión
        no aplica. Una decisión mal formada lanza ValueError y deja el reto pendiente.
        """
        now = int(time.time() * 1000)
        with self._lock:
            challenges = self._session(context).challenges
            challenge = challenges.get(challenge_id)
            if not challenge:
                return None
            if now - challenge.get("createdAt", 0) > CHALLENGE_TTL_MS:
                challenges.pop(challenge_id, None)
                return None
            checked = self._checked_decision(decision, command_pattern, directory_rule, challenge)
            if checked is None:
                return None
            challenges.pop(challenge_id)
        try:
            self._record_decision(challenge, decision, *checked, context)
        except Exception:
            with self._lock:
                self._session(context).challenges.setdefault(challenge_id, challenge)
            raise
        return challenge

    def revoke_challenge(self, challenge_id: str, *, context: SecurityContext) -> bool:
        with self._lock:
            return self._session(context).challenges.pop(challenge_id, None) is not None

    def _checked_decision(self, decision, command_pattern, directory_rule, challenge: dict) -> tuple[str | None, list[str]] | None:
        """(patrón, reglas) de una decisión sobre un reto, la de la interfaz (authorize_challenge) o la de una
        ejecución que se reanuda (apply_tool_decision); None si la decisión no aplica a este reto y ValueError si
        está mal formada (M91-D2, M61-D25)."""
        if not isinstance(decision, str) or decision not in AUTHORIZE_DECISIONS:
            return None
        if decision == "allow_server_always" and not challenge.get("serverId"):
            return None
        rules = self._validate_directory_rules([directory_rule]) if directory_rule else []
        if rules and decision == "allow_once":
            raise ValueError("allow_once no admite una regla de carpeta.")
        if rules and command_pattern:
            raise ValueError("Una decisión lleva un patrón de comando o una regla de carpeta, no los dos.")
        pattern = None if rules else self._validate_command_pattern(decision, command_pattern, challenge)
        if not rules and not pattern and decision != "allow_once":
            if (challenge.get("ruleOffer") or {}).get("type") != "tool":
                return None
        return pattern, rules

    @staticmethod
    def _validate_command_pattern(decision: str, raw_pattern: str | None, challenge: dict) -> str | None:
        """Patrón de una decisión sobre run_command: obligatorio para siempre o proyecto y que cubra el comando del reto."""
        is_command = challenge["toolName"] == COMMAND_TOOL
        if decision == "allow_project" and (not is_command or not raw_pattern):
            raise ValueError("allow_project_requires_command_pattern")
        if decision == "allow_always" and is_command and not raw_pattern:
            raise ValueError("allow_always_requires_command_pattern")
        if raw_pattern is None or decision not in ("allow_session", "allow_project", "allow_always"):
            return None
        if not is_command:
            raise ValueError("Solo run_command admite patrones de comando.")
        pattern = normalize_command_pattern(raw_pattern)
        effect, expr = parse_command_rule(pattern)
        if effect != POLICY_ALLOW:
            raise ValueError(f"Un reto aprobado requiere una regla de permiso, no '{pattern}'.")
        command = get_command_arg(challenge["arguments"])
        parsed = parse_shell_commands(command) or []
        if not any(pc.words and cd_target_words([w.text for w in pc.words]) is None and command_expr_matches(pc.raw, expr)
                   for pc in parsed):
            raise ValueError(f"El patrón '{pattern}' no cubre ningún subcomando de '{command}'.")
        return pattern

    def _record_decision(self, challenge: dict, decision: str, pattern: str | None, rules: list[str],
                         context: SecurityContext):
        """
        Registra la respuesta del usuario a un reto. La sesión queda en memoria; la política permanente y la
        regla de directorio se escriben en una sola transacción y un error de persistencia se propaga.
        """
        tool, server_name, server_id = challenge["toolName"], challenge["serverName"], challenge["serverId"]
        if rules:
            # Una regla de carpeta es toda la decisión: no autoriza además la herramienta fuera de esa carpeta.
            decision, pattern = "", None
        if decision == "allow_session":
            self._allow_for_session(context, tool, server_name, pattern)
        permanent = decision in ("allow_project", "allow_always", "allow_server_always")
        if not permanent and not rules:
            return
        project = context.key

        def mutator(global_state: dict, project_state: dict) -> None:
            self._store_decision(global_state, project_state, decision, pattern, tool, server_name, server_id)
            if rules:
                normalized_rules = [relativize_directory_rule(r, project) for r in rules]
                base_rules = project_state["directoryRules"] if project_state["directoryRules"] is not None else self.get_default_directory_rules(context)
                project_state["directoryRules"] = self._append_rules(base_rules, normalized_rules)
        self._update_permanent(context, mutator)
        self._drop_superseded_session_entries(decision, pattern, tool, server_id, project, rules)

    def _allow_for_session(self, context: SecurityContext, tool: str, server_name: str, pattern: str | None):
        """«Permitir en la sesión»: el patrón de comando aprobado o, sin él, la herramienta."""
        with self._lock:
            session = self._session(context)
            if pattern:
                session.command_patterns = self._limit_patterns(
                    clean_pattern_list(session.command_patterns + [pattern], "commandPatterns.session"))
            else:
                session.tools[tool] = self._make_entry("tools", POLICY_ALLOW, SCOPE_SESSION, server_name, tool)

    def _store_decision(self, global_state: dict, project_state: dict, decision: str, pattern: str | None, tool: str,
                        server_name: str, server_id: str):
        """Guarda una decisión permanente: el patrón del proyecto o global, la herramienta o el servidor."""
        if pattern and decision == "allow_project":
            project_state["commandPatterns"] = clean_pattern_list([*project_state["commandPatterns"], pattern], "commandPatterns.project")
        elif pattern and decision == "allow_always":
            global_state["commandPatterns"] = clean_pattern_list([*global_state["commandPatterns"], pattern], "commandPatterns.global")
        elif decision == "allow_always":
            global_state["tools"][tool] = self._make_entry("tools", POLICY_ALLOW, SCOPE_PERMANENT, server_name, tool)
        elif decision == "allow_server_always":
            global_state["servers"][server_id] = self._make_entry("servers", POLICY_ALLOW, SCOPE_PERMANENT, server_name or server_id)

    def _drop_superseded_session_entries(self, decision: str, pattern: str | None, tool: str, server_id: str,
                                         project: str, rules: list[str]):
        """Lo que se acaba de guardar sustituye a lo equivalente en la sesión (las reglas de carpeta, solo en su proyecto)."""
        with self._lock:
            for key, session in self.sessions.items():
                if decision == "allow_always" and not pattern:
                    session.tools.pop(tool, None)
                elif decision == "allow_server_always":
                    session.servers.pop(server_id, None)
                if key == project and rules and session.directory_rules is not None:
                    session.directory_rules = self._append_rules(session.directory_rules, rules)

    def create_file_path_checker(self, context: SecurityContext, *, write: bool = False) -> typing.Callable[[Path | str], bool]:
        """Comprueba rutas con una sola lectura de las reglas, respetando deny/ask de la herramienta correspondiente."""
        view = self._effective_state(context)
        tool_policy, _ = evaluate_tool_policy("write_file" if write else "read_file", view["tools"])
        if tool_policy in (POLICY_DENY, POLICY_ASK):
            return lambda _path: False
        if view["allowAll"]:
            return lambda _path: True
        rules = view["directoryRules"]
        return lambda path: self.evaluate_directory_rule("W" if write else "R", str(path), rules, context)["allowed"]

    def evaluate_authorization(self, tool_name: str, raw_args: dict | None, context: SecurityContext,
                               server_name: str = "", server_id: str = "") -> AccessDecision:
        """
        Evalúa si la invocación de una herramienta está permitida, denegada o requiere confirmación.
        Jerarquía:
        1. Lista negra explícita (deny en regla de herramienta o servidor).
        2. Herramientas de control de procesos (check_command).
        3. Regla explícita ask en herramienta (prevalece sobre allowAll y servidor).
        4. run_command: deny:/ask: siempre activos; allowAll, RWX:/**, `*` o sesión abren rutas y frenos base;
           un patrón allow específico autoriza ese subcomando con sus rutas (validando redirecciones) y el resto usa directoryRules.
        5. Interruptor allowAll del proyecto -> permite herramientas restantes (incluidas las de ficheros en cualquier ruta).
        6. Herramientas integradas con ruta: allow exacto de esa herramienta o reglas de directorio.
        7. Regla allow de herramienta (exacta o con comodín) o de servidor completo.
        8. Por defecto -> ask.
        """
        status, reason, details, offer = self._evaluate(tool_name, dict(raw_args or {}), context, server_id)
        return AccessDecision(allowed=status == POLICY_ALLOW, status=status, reason=reason,
                              requires_approval=status == POLICY_ASK, tool_id=tool_name, server_name=server_name,
                              server_id=server_id, details=details, rule_offer=offer)

    def _evaluate(self, tool_name: str, args: dict, ctx: SecurityContext, server_id: str) -> tuple[str, str, str, dict | None]:
        view = self._effective_state(ctx)
        tool_policy, matched_tool = evaluate_tool_policy(tool_name, view["tools"])
        server_policy = (view["servers"].get(server_id) or {}).get("policy") if server_id else None
        if tool_policy == POLICY_DENY:
            return POLICY_DENY, "granular_deny_rule", "", None
        if server_policy == POLICY_DENY:
            return POLICY_DENY, "server_deny_rule", "", None
        if tool_name == JOB_CONTROL_TOOL:
            return POLICY_ALLOW, "job_control_tool", "", None
        if tool_policy == POLICY_ASK:
            return POLICY_ASK, "granular_ask_rule", "", None
        if tool_name == COMMAND_TOOL:
            session_allow = tool_policy == POLICY_ALLOW and matched_tool == COMMAND_TOOL
            return self._evaluate_command(get_command_arg(args), view, ctx, session_allow=session_allow)
        access = get_integrated_path_access(tool_name)
        path = get_path_arg(args) or ("." if tool_name in DIRECTORY_PATH_TOOLS else "")
        if access and path:
            if tool_policy == POLICY_ALLOW and matched_tool == tool_name:
                return POLICY_ALLOW, "granular_allow_rule", "", None
            if view["allowAll"]:
                return POLICY_ALLOW, "project_allow_all", "", None
            return self._evaluate_path(tool_name, access, path, view, ctx)
        if view["allowAll"]:
            return POLICY_ALLOW, "project_allow_all", "", None
        if tool_policy == POLICY_ALLOW:
            return POLICY_ALLOW, "granular_allow_rule", "", None
        if server_policy == POLICY_ALLOW:
            return POLICY_ALLOW, "server_allow_rule", "", None
        return POLICY_ASK, "mcp_default_ask", "", None

    @staticmethod
    def _full_directory_access_rule(rules: list[str], access: str = "RWX") -> str | None:
        """Primera regla sobre la raíz (/** o /) que cubre `access`, o None."""
        for raw in rules:
            parsed = parse_directory_rule(raw)
            if parsed is not None and all(ch in parsed["access"] for ch in access) and parsed["path"] in ("/**", "/"):
                return parsed["rule"]
        return None

    @classmethod
    def _has_full_directory_access(cls, rules: list[str]) -> bool:
        """Indica si el proyecto tiene acceso RWX a todo el sistema de ficheros (RWX:/** o RWX:/)."""
        return cls._full_directory_access_rule(rules, "RWX") is not None

    @staticmethod
    def _command_target(cwd: Path, raw_path: str) -> str:
        expanded = expand_plain_path(raw_path, str(cwd))
        return expanded if re.match(r"^(/|[A-Za-z]:[\\/])", expanded) else str(cwd / expanded)

    def _advance_command_cwd(
        self, cwd: Path, directory: str, rules: list[str], ctx: SecurityContext
    ) -> tuple[Path | None, tuple[str, str, str, dict | None] | None, Path | None]:
        target = self._command_target(cwd, directory)
        if not any(self.evaluate_directory_rule(a, target, rules, ctx)["allowed"] for a in ("R", "W", "X")):
            return None, (POLICY_ASK, "command_directory_outside_rules",
                          f"El comando se ejecuta fuera de las reglas de directorio: {directory}", None), None
        next_cwd = ctx.resolve_path(target) or cwd
        no_x = None if self.evaluate_directory_rule("X", str(next_cwd), rules, ctx)["allowed"] else next_cwd
        return next_cwd, None, no_x

    def _check_command_paths(self, pc, cwd: Path, rules: list[str], ctx: SecurityContext, expand: bool) -> list[tuple[str, str]]:
        missing: list[tuple[str, str]] = []
        for raw_path, req in extract_command_paths(pc, str(cwd), expand=expand):
            target = self._command_target(cwd, raw_path)
            accepted = ("X", "RW") if req == "X" else (req,)
            if not any(self.evaluate_directory_rule(acc, target, rules, ctx)["allowed"] for acc in accepted):
                missing.append((target, req))
        return missing

    @staticmethod
    def _has_wildcard_command_allow(patterns: list[str]) -> bool:
        """Indica si las reglas del usuario incluyen `*` con efecto `allow` (no anulado por `ask: *` ni `deny: *`)."""
        star_effect: str | None = None
        for raw in patterns:
            try:
                effect, expr = parse_command_rule(raw)
            except ValueError:
                continue
            if expr == "*" and (star_effect is None or POLICY_PRIORITY[effect] > POLICY_PRIORITY[star_effect]):
                star_effect = effect
        return star_effect == POLICY_ALLOW

    def _evaluate_command(
        self, raw_command: str, view: dict, ctx: SecurityContext, *, session_allow: bool = False, _check_only: bool = False
    ) -> tuple[str, str, str, dict | None]:
        """
        Evaluación de `run_command`:
        1. Parsea en modo fail-open (`parse_shell_commands`); solo comillas/sustituciones rotas piden confirmación.
        2. Evalúa las reglas de expresión de cada subcomando (deny/ask siempre activos; las reglas del usuario
           prevalecen sobre los frenos base de sistema, que se omiten con allowAll, RWX:/**, `*` o sesión).
        3. Con allowAll, RWX:/**, `*` o run_command permitido en sesión no se exigen directoryRules.
           Un subcomando cubierto por un patrón `allow` explícito queda autorizado con sus argumentos y sin exigir `X`
           en la carpeta (validando solo sus redirecciones `<`/`>` contra `directoryRules`); los demás subcomandos y
           `cd` se validan contra `directoryRules`.
        """
        parsed = parse_shell_commands(raw_command)
        if parsed is None:
            return (POLICY_ASK, "command_chaining_requires_approval",
                    f"El comando tiene comillas o sustituciones sin cerrar: {raw_command}", None)
        dir_rules = view["directoryRules"]
        full_dir_access = self._has_full_directory_access(dir_rules)
        patterns = self._command_patterns(view)
        wildcard_allow = self._has_wildcard_command_allow(patterns)
        unrestricted_paths = view["allowAll"] or full_dir_access or wildcard_allow or session_allow
        defaults = () if unrestricted_paths else default_command_rules()
        denied, ask_commands, allowed_indices = self._evaluate_parsed_rules(parsed, patterns, defaults)
        if denied is not None:
            return denied
        matched_allow = bool(allowed_indices) or wildcard_allow
        if unrestricted_paths:
            return self._finish_command_decision(
                raw_command, [], ask_commands, matched_allow, view, ctx,
                full_dir_access=full_dir_access, session_allow=session_allow, check_only=_check_only,
            )
        non_cd = [idx for idx, pc in enumerate(parsed) if pc.words and cd_target_words([w.text for w in pc.words]) is None]
        requires_execute = not non_cd or any(
            idx not in allowed_indices and not agent_run_file(parsed[idx]) for idx in non_cd
        )
        missing_paths, cd_err, missing_x_dir = self._evaluate_parsed_paths(
            parsed, raw_command, dir_rules, ctx, allowed_indices=allowed_indices
        )
        if cd_err is not None:
            return cd_err
        if not missing_paths and requires_execute:
            ws_has_x = self.evaluate_directory_rule("X", str(ctx.workspace_dir), dir_rules, ctx)["allowed"]
            no_x = None if ws_has_x else ctx.workspace_dir
            if no_x is None:
                no_x = missing_x_dir
            if no_x is not None:
                unallowed = [parsed[idx].raw for idx in non_cd if idx not in allowed_indices]
                offer = None if _check_only else self._command_pattern_offer(raw_command, unallowed, view, ctx)
                return (POLICY_ASK, "command_directory_without_execute",
                        f"La carpeta no tiene permiso de ejecución (X): {no_x}", offer)
        return self._finish_command_decision(
            raw_command, missing_paths, ask_commands, matched_allow, view, ctx,
            full_dir_access=False, session_allow=session_allow, check_only=_check_only,
        )

    @staticmethod
    def _evaluate_parsed_rules(
        parsed: list, patterns: list[str], defaults: tuple[str, ...]
    ) -> tuple[tuple[str, str, str, dict | None] | None, list[str], set[int]]:
        ask_commands: list[str] = []
        allowed_indices: set[int] = set()
        for idx, pc in enumerate(parsed):
            if not pc.words or cd_target_words([w.text for w in pc.words]) is not None:
                continue
            effect, matched = evaluate_command_rules(pc.raw, patterns, defaults)
            if effect == POLICY_DENY:
                return (POLICY_DENY, "command_denied_by_rule", f"Comando bloqueado por regla ({matched}): {pc.raw}", None), [], set()
            if effect == POLICY_ASK:
                ask_commands.append(pc.raw)
            elif effect == POLICY_ALLOW:
                allowed_indices.add(idx)
        return None, ask_commands, allowed_indices

    def _evaluate_parsed_paths(
        self, parsed: list, raw_command: str, dir_rules: list[str], ctx: SecurityContext,
        *, allowed_indices: set[int]
    ) -> tuple[list[tuple[str, str]], tuple[str, str, str, dict | None] | None, Path | None]:
        unchecked = [
            dataclasses.replace(pc, words=(), env_values=()) if idx in allowed_indices else pc
            for idx, pc in enumerate(parsed)
        ]
        if rebinds_path_variables([raw_command]) and references_path_variables(unchecked):
            return [], (POLICY_ASK, "command_path_variable_rebound",
                        "El comando reasigna HOME o PWD y referencia rutas con ellos.", None), None
        cwd, cwd_stack = ctx.workspace_dir, []
        missing: list[tuple[str, str]] = []
        missing_x_dir: Path | None = None
        for idx, pc in enumerate(parsed):
            cwd_stack.extend([cwd] * pc.enter_subshells)
            directory = cd_target_words([w.text for w in pc.words]) if pc.words else None
            if directory is not None:
                next_cwd, err, no_x = self._advance_command_cwd(cwd, directory, dir_rules, ctx)
                if err is not None:
                    return [], err, None
                if missing_x_dir is None and no_x is not None:
                    missing_x_dir = no_x
                cwd = next_cwd or cwd
            else:
                missing.extend(self._check_command_paths(unchecked[idx], cwd, dir_rules, ctx, True))
            for _ in range(pc.exit_subshells):
                cwd = cwd_stack.pop() if cwd_stack else cwd
        return missing, None, missing_x_dir

    def _finish_command_decision(
        self, raw_command: str, missing_paths: list[tuple[str, str]], ask_commands: list[str],
        matched_allow: bool, view: dict, ctx: SecurityContext, *, full_dir_access: bool,
        session_allow: bool = False, check_only: bool = False
    ) -> tuple[str, str, str, dict | None]:
        if not missing_paths and not ask_commands:
            if matched_allow:
                return POLICY_ALLOW, "command_pattern_allow", "", None
            if view["allowAll"] and not full_dir_access:
                return POLICY_ALLOW, "project_allow_all", "", None
            if session_allow and not full_dir_access:
                return POLICY_ALLOW, "granular_allow_rule", "", None
            return POLICY_ALLOW, "directory_rule_allow", "", None
        if missing_paths:
            if check_only:
                offer = None
            elif ask_commands:
                cmd_offer = self._command_pattern_offer(raw_command, ask_commands, view, ctx)
                if cmd_offer is not None:
                    details = f"El comando requiere confirmación por regla: {'; '.join(ask_commands)}"
                    return POLICY_ASK, "command_requires_approval", details, cmd_offer
                offer = None
            else:
                offer = self._command_folder_offer(raw_command, missing_paths, view, ctx)
            return (POLICY_ASK, "command_outside_directory_rules",
                    "El comando accede a rutas fuera de las reglas de directorio.", offer)
        details = f"El comando requiere confirmación por regla: {'; '.join(ask_commands)}"
        return POLICY_ASK, "command_requires_approval", details, None if check_only else command_rule_offer(ask_commands)

    def _command_pattern_offer(self, raw_command: str, commands: list[str], view: dict, ctx: SecurityContext) -> dict | None:
        """Oferta de patrón de comando si existe uno común para `commands` y con él el comando entero pasaría."""
        offer = command_rule_offer(commands)
        if offer is None:
            return None
        widened = {
            **view,
            "commandPatterns": {
                **view["commandPatterns"],
                "session": [*view["commandPatterns"]["session"], offer["command"]],
            },
        }
        if self._evaluate_command(raw_command, widened, ctx, _check_only=True)[0] != POLICY_ALLOW:
            return None
        return offer

    def _command_folder_offer(self, raw_command: str, missing_paths: list[tuple[str, str]], view: dict, ctx: SecurityContext) -> dict | None:
        """
        Regla de carpeta (`R:` si solo lee, `RW:` si escribe o ejecuta) sobre la carpeta común de las rutas que faltan
        (excluyendo solo `/` y `~` enteras), si con ella el comando entero pasaría.
        """
        folders = []
        for target, _access in missing_paths:
            resolved = ctx.resolve_path(target)
            if resolved is None:
                return None
            folders.append(resolved if resolved.is_dir() else resolved.parent)
        try:
            common = Path(os.path.commonpath(folders))
        except ValueError:
            return None
        access = "RW" if any(req in ("W", "X") for _, req in missing_paths) else "R"
        offer = directory_rule_offer(common, access)
        if offer is None:
            return None
        widened = {**view, "directoryRules": [*view["directoryRules"], offer["directoryRule"]]}
        if self._evaluate_command(raw_command, widened, ctx, _check_only=True)[0] != POLICY_ALLOW:
            return None
        return offer

    def _evaluate_path(self, tool_name: str, access: str, path: str, view: dict, ctx: SecurityContext) -> tuple[str, str, str, dict | None]:
        """Herramientas integradas de ficheros: reglas de directorio del proyecto."""
        dir_eval = self.evaluate_directory_rule(access, path, view["directoryRules"], ctx)
        if dir_eval["allowed"]:
            return POLICY_ALLOW, "directory_rule_allow", "", None
        resolved = ctx.resolve_path(path)
        offer = None
        if resolved is not None:
            is_dir_target = tool_name == "list_directory" or (tool_name in DIRECTORY_PATH_TOOLS and not resolved.is_file())
            folder = resolved if is_dir_target else resolved.parent
            if access != "R" or folder.is_dir():
                offer = directory_rule_offer(folder, access)
        return (POLICY_ASK, "directory_rule_required", f"La ruta no coincide con una regla {access}: {path}", offer)


ACCESS_CONTROLLER = AccessController()
