# Permisos de acceso a ficheros en ZeroChat (esquema)

Resumen esquemático de cómo decide ZeroChat si el modelo (o un agente) puede leer, escribir o ejecutar en una ruta. La referencia normativa es [`py/README.md` §4](../py/README.md#4-motor-de-permisos-y-control-de-acceso-pysecurity); el código, `py/security/` (`rules.py`, `controller.py`, `context.py`).

> **Modelo de amenaza:** el motor es un filtro pragmático contra errores del modelo, no un sandbox adversarial. Ante sintaxis de shell dudosa es *fail-open* salvo que aparezca una ruta explícita fuera de las reglas o una regla `ask:`/`deny:` que coincida. Para modelos no fiables: reglas sin `X` y un proyecto propio sin `run_command`.

---

## 1. Piezas

| Pieza | Dónde | Papel |
|---|---|---|
| `AccessController` | `py/security/controller.py` | Única autoridad. Toda llamada a herramienta pasa por `call_tool` → `authorize_or_challenge` → `execute_tool` (`server/tool_calls.py`). |
| `SecurityContext` | `py/security/context.py` | Carpeta del proyecto (`workspace_dir`): base de rutas relativas y clave de los permisos. |
| Reglas de directorio (`directoryRules`) | SQLite `security_policies`, fila `project:<carpeta>` | **Control de rutas**: qué se puede leer/escribir/ejecutar y dónde. |
| Reglas de acción (`tools`, `servers`, `commandPatterns`) | SQLite (fila `global` y del proyecto) + sesión | **Control de acciones**: qué herramienta o comando, con `allow` / `ask:` / `deny:`. |
| `allowAll` | Por proyecto | Permite acciones sin preguntar, **pero nunca se salta `directoryRules`** ni los `deny:`/`ask:` explícitos. |
| `ChatToolSecurity` | `js/tool-security.js` | Espejo en memoria para la UI; no evalúa rutas ni guarda nada en local. |

Rutas y acciones son **ortogonales**: una acción permitida sigue necesitando que sus rutas estén cubiertas.

---

## 2. Reglas de directorio

```
<permisos>:<ruta>       permisos = combinación de R, W, X (sin repetir)
```

| Ejemplo | Significado |
|---|---|
| `RWX:/home/u/proj/**` | Regla **por defecto** (la carpeta del proyecto entera); se aplica sin guardarse mientras el usuario no edite la lista. |
| `R:/home/u/datos/**` | Solo lectura en `datos` y todo lo que cuelga. |
| `RW:src/**` | Relativa al proyecto. |
| `RW:**` / `R:**/*.py` | Empieza por comodín → también relativa al proyecto. |
| `RWX:/**` | Acceso total: desactiva el control de rutas (y los frenos base de comandos). |

- **Comodines:** `**` = cualquier número de carpetas (incluido ninguno: `/a/**/b` cubre `/a/b`); `*` = un nivel sin `/`. Sin comodín, la regla cubre la ruta exacta y todo lo que cuelga de ella.
- **Combinación:** basta con **una** regla que cubra la ruta **y** contenga todas las letras pedidas. No hay reglas negativas de directorio.
- **Resolución canónica** (`SecurityContext.absolute`): relativa → contra la carpeta del proyecto; colapsa `..` **antes** de seguir enlaces simbólicos; resuelve symlinks; rechaza `\0`, `~` y `$VAR` sin resolver. La base de la regla se resuelve igual, así que un symlink no permite salir de una carpeta autorizada.
- **Vaciar la lista** (`[]`) deja el proyecto sin acceso a ficheros: todo pide confirmación.

---

## 3. Qué permiso pide cada herramienta

| Herramienta | Permiso exigido sobre la ruta |
|---|---|
| `read_file`, `list_directory`, `search_files` | `R` (las dos últimas, sobre `.` si no hay ruta) |
| `write_file`, `edit_file` | `W` |
| `run_command` | `X` en la carpeta de trabajo (y en cada destino de `cd`) + lo que pida cada ruta detectada (ver §5) |
| `search_files` (recorrido) | Además omite symlinks que salen de la carpeta autorizada, ocultos e ignorados |
| Herramientas del controlador (`launch_agent`, `check_agents`, `stop_agent`, `prune_agents`) sobre **otro** proyecto | `R` para consultar, `RX` para lanzar, `RW` para limpiar (`allows_path`, sin reto) |
| Herramientas MCP externas | No se evalúan por ruta (nunca reciben oferta de carpeta); solo reglas de acción |

---

## 4. Orden de evaluación (`AccessController._evaluate`)

```mermaid
flowchart TD
    A[Llamada a herramienta] --> B{deny en herramienta<br/>o servidor?}
    B -- sí --> DENY[DENY]
    B -- no --> C{check_command?}
    C -- sí --> ALLOW[ALLOW]
    C -- no --> D{ask explícito<br/>en herramienta?}
    D -- sí --> ASK[ASK → reto]
    D -- no --> E{run_command?}
    E -- sí --> CMD[§5 rutas Y expresiones]
    E -- no --> F{herramienta de ficheros<br/>con ruta?}
    F -- sí --> G{allow exacto de<br/>esa herramienta?}
    G -- sí --> ALLOW
    G -- no --> H{directoryRules<br/>cubren la ruta?}
    H -- sí --> ALLOW
    H -- no --> ASKD[ASK + oferta de carpeta]
    F -- no --> I{allowAll?}
    I -- sí --> ALLOW
    I -- no --> J{allow en herramienta<br/>o servidor?}
    J -- sí --> ALLOW
    J -- no --> ASK
```

Notas:
- `allowAll` y los comodines de herramienta (`*`) **no** se saltan `directoryRules`; solo un `allow` **exacto** de esa herramienta de ficheros lo hace.
- Por defecto, lo que nada decide queda en `ask`.

---

## 5. `run_command`: rutas dentro de comandos

1. **Parseo tolerante** (`parse_shell_commands`, sintaxis `posix` o `powershell` según el SO): quita comentarios, heredocs, wrappers (`env`, `time`, `nohup`, `sh -c`…) y asignaciones; parte por `&&`, `||`, `;`, `|`, `&`, saltos de línea; aplana subshells (con `cd` local), bloques y sustituciones. Solo comillas o sustituciones sin cerrar → `ask`.
2. **Expresiones de comando** por subcomando (`allow`, `ask:`, `deny:`; la más específica gana). Un `deny:` corta aquí. Los frenos base (`ask: sudo *`, `mkfs*`, `reboot`…) no se aplican con `allowAll`, `RWX:/**` o `run_command` permitido en sesión.
3. **Rutas** (salvo `RWX:/**`), siguiendo los `cd`:

| Elemento del comando | Permiso exigido |
|---|---|
| Carpeta de ejecución inicial y tras cada `cd` | `X` (el destino del `cd` debe estar en alguna regla) |
| Redirección `>` / `>>` y órdenes de escritura (`rm`, `mv`, `cp`, `mkdir`, `touch`, `chmod`, `sed -i`…) | `W` |
| Redirección `<` y rutas consultadas | `R` |
| Ejecutable fuera del sistema (no `/usr/bin`, `/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, `C:\Windows\System32`) | `X` o `RW` |

- Detecta como ruta: absolutas, `~`, `$HOME`, `$PWD` y las que contienen `..`. Ignora URLs (`https://`, `git@…`), código inline (`python3 -c`, `awk '{…}'`), variables dinámicas (`$f`) y `/dev/null`.
- Reasignar `HOME`/`PWD` y usarlas en rutas → `ask`.
4. **Resultado:** todo cubierto → `allow`; rutas fuera → `ask` con posible **oferta de carpeta**; solo expresiones `ask:` → `ask` con oferta de expresión (`git push *` o familia `git *`).

---

## 6. Retos y ofertas

Cuando la decisión es `ask`, se crea un **reto** de un solo uso (TTL 10 min, ligado al proyecto) y la UI muestra una tarjeta.

| Oferta | Cuándo | Regla sugerida |
|---|---|---|
| Carpeta (herramienta de ficheros) | Ruta fuera de las reglas | `R:` o `W:` sobre la carpeta del fichero (`/**`); en `list_directory`, la propia carpeta |
| Carpeta (`run_command`) | Solo fallan rutas, su carpeta común está **dentro de la personal** (nunca ella entera ni una oculta como `.ssh`) y con la regla el comando pasaría entero | `R:<carpeta>/**` si solo lee; `RW:<carpeta>/**` si escribe o ejecuta |
| Expresión de comando | Lo frena una regla `ask:` | `git push *` y/o familia `git *` |

Decisiones posibles (`zerochat/security/authorize`):

| Decisión | Efecto | Persistencia |
|---|---|---|
| `allow_once` | Ejecuta esta llamada | Nada |
| `allow_session` | Herramienta o patrón permitidos | Memoria del proyecto (hasta reiniciar/rotar token) |
| `allow_project` | Patrón de comando del proyecto | SQLite |
| `allow_always` | Herramienta o patrón global | SQLite |
| `allow_server_always` | Servidor MCP entero | SQLite |
| Con `directoryRule` | **Solo** añade la regla de carpeta al proyecto (no autoriza la herramienta en otras rutas) | SQLite |

---

## 7. Persistencia y ámbitos

```
SQLite security_policies (sin caché; lectura por operación, escritura transaccional)
├── global            → tools, servers, commandPatterns.global
└── project:<carpeta> → allowAll, directoryRules, commandPatterns.project
Memoria (ProjectSession, ≤16 proyectos) → overlay de sesión + retos pendientes
```

- Estado efectivo = sesión › proyecto guardado › regla por defecto `RWX:<proyecto>/**`.
- `Sesión = Proyecto`: el PC y la tablet ven y aprueban los mismos retos.

---

## 8. Otros caminos de acceso

| Camino | Quién | Límite |
|---|---|---|
| Ejecuciones desatendidas (`--prompt`, `--conversation`, `--run-file`, `launch_agent`) | Modelo | Mismas reglas del proyecto; un `ask` no crea reto: la ejecución termina en `needs_input` y se aprueba desde la UI. |
| Agentes CLI (`agy`, `codex`, `claude`, `copilot`) | Agente externo | Cada petición de permiso se traduce a `run_command`/`write_file`/`read_file` y se decide con las mismas reglas (`acp_permissions.py`). `agy` no arranca sin `W` en la carpeta del proyecto. |
| Pestaña Ficheros y visor de diferencias | Persona | Solo la carpeta del proyecto y el token de sesión; no pasa por el motor (la persona no se aprueba a sí misma). Escrituras con concurrencia optimista (sha256). |
| `execute_javascript` | Modelo | Sandbox sin disco (iframe aislado o proceso Node sin permisos de ficheros). |
