# Auditoría acotada: módulos `py/run_mode/acp*.py`

Auditoría acotada según [`docs/audit.md`](./audit.md). No modifica código de producción ni `.zerochat/plan.md`.

## 1. Resumen y línea base

- **Alcance:** `py/run_mode/acp.py` (734 líneas), `acp_permissions.py` (72), `acp_run.py` (638, contiene `run_acp`) y `acp_tools.py` (386), en `dev` con el árbol de trabajo limpio.
- **`ruff check` (0.17.5):** sin avisos. **`pyright` (1.1.414):** 0 errores y 0 avisos.
- **`tests/infrastructure/py/test_acp.py`:** 72 pruebas en verde. No se ha ejecutado la suite completa (`npm test`) porque no se ha tocado código.
- **Valoración:** el código es sólido. Valida a la defensiva todo lo que llega del agente y no hace sondeo: espera con `Event` y cancela con un margen de gracia. Los permisos fallan cerrados (`safe_permission`), los topes tienen prueba en `N`/`N+1` y los docstrings documentan bien el contrato. Los hallazgos son una condición de carrera, un riesgo de bloqueo del cliente y dos decisiones duplicadas entre `py/` y `js/`, una de las cuales ya ha divergido.

## 2. Tabla resumen

| ID | Prioridad | Área | Archivos | Título |
|---|---|---|---|---|
| F-01 | Media | Estabilidad | `acp_run.py` | Carrera al rellenar `blocked` desde varios hilos |
| F-02 | Media | Código muerto/Duplicación | `acp_run.py`, `js/project-context.js` | Bloque de modo proyecto duplicado y ya divergente |
| F-03 | Media | Código muerto/Duplicación | `acp_tools.py`, `js/tools/builtin/*.tool.js` | Definiciones y topes de `ask_user`/`render_chart` duplicados, sin prueba de paridad |
| F-04 | Media | Estabilidad | `acp.py` | `_send` escribe en el stdin del agente sin soltar el cerrojo que usan los lectores |
| F-05 | Baja | Código muerto/Duplicación | `acp_run.py` | Código de producción que solo existe para las pruebas |
| F-06 | Baja | Estabilidad | `acp.py`, `acp_run.py` | Un fallo al escribir los ajustes de agy no es `AcpError` y además se escribe sin atomicidad |

## 3. Detalle

### F-01 · Carrera al rellenar `blocked` desde varios hilos

- **Evidencia:** [acp_run.py#L389-L396](../py/run_mode/acp_run.py#L389-L396) (`ask`, que se ejecuta en un hilo por cada petición de permiso, en `AcpClient._answer`) y [acp_run.py#L416-L428](../py/run_mode/acp_run.py#L416-L428) (`on_step`, en el hilo lector) hacen `if not blocked: blocked.update(...)` sin cerrojo y con conjuntos de claves distintos. Si un `ask_user` termina a la vez que llega una petición de permiso (posible en agentes que lanzan llamadas en paralelo, como claude y copilot), `blocked` puede quedar con `kind="ask_user"` y los `args` del permiso. Entonces [acp_run.py#L608](../py/run_mode/acp_run.py#L608) lanza `KeyError: 'question'` después del turno, y la conversación y el resultado no se guardan. Con `tool_approval`, la tarjeta (`payload`) y el `pending` guardado pueden corresponder a llamadas distintas.
- **Norma:** `docs/audit.md` §4.1 (condición de carrera con pérdida de datos).
- **Propuesta:** un cerrojo en `_cli_handlers` y una función `block_once(**fields) -> bool` que compruebe y asigne de forma atómica, que usen las tres ramas. Prueba `infrastructure`: dos hilos que llaman a la vez a `on_permission` y a `on_step` con un `ask_user` tras una barrera (`threading.Barrier`), comprobando que `blocked` corresponde entero a una sola de las dos llamadas.

### F-02 · Bloque de modo proyecto duplicado y ya divergente

- **Evidencia:** [acp_run.py#L213-L238](../py/run_mode/acp_run.py#L213-L238) reimplementa el texto, las etiquetas `<project_rules>`/`<project_state>`, la nota de truncado y `_neutralize_project_tags`, igual que [project-context.js#L84-L85](../js/project-context.js#L84-L85) y [project-context.js#L215-L240](../js/project-context.js#L215-L240). Las dos versiones ya no coinciden. La de JS añade la línea de «Pending project records», el aviso de que falta la sección «Project memory», el de marcadores de plantilla sin rellenar en `state.md` y «propose creating it» cuando no hay `AGENTS.md`. Los agentes CLI no reciben nada de eso.
- **Norma:** `AGENTS.md` §2 (una única fuente por decisión) y `docs/audit.md` §3.2 (dos consumidores que ya han divergido).
- **Propuesta:** que el backend construya el bloque una sola vez, en `read_project_context` o en una función hermana de `tools/filesystem.py`. El runner de Node lo recibiría ya montado y `acp_run` lo reutilizaría; lo que dependa de la configuración del navegador (checkpoint) se pasaría como parámetro. Prueba `infrastructure`: un proyecto sin sección de memoria debe producir los mismos avisos para un perfil CLI que para uno de Node.

### F-03 · Definiciones y topes de `ask_user`/`render_chart` duplicados

- **Evidencia:** [acp_tools.py#L34-L88](../py/run_mode/acp_tools.py#L34-L88) copia, con el comentario «La misma definición que js/tools/builtin/…», los esquemas de `render_chart` y `ask_user`, `CHART_TYPES` y los topes de 2 a 4 opciones y de 500/120/300 caracteres, que también están en [ask-user.tool.js#L12-L14](../js/tools/builtin/ask-user.tool.js#L12-L14). Ninguna prueba falla si una de las dos copias cambia.
- **Norma:** `AGENTS.md` §2 y §6 (topes y convenciones duplicados).
- **Propuesta:** el mínimo es una prueba de `tests/architecture/` que compare los topes y enums de las dos copias, como ya se hace con la paridad de herramientas. Lo ideal es una única fuente declarativa (JSON en `js/tools/builtin/` que lea el backend al compilar) si la paridad de herramientas actual ya ofrece ese mecanismo.

### F-04 · `_send` escribe en el stdin del agente sin soltar el cerrojo que usan los lectores

- **Evidencia:** [acp.py#L201-L206](../py/run_mode/acp.py#L201-L206) escribe y hace `flush` con `self._lock` tomado. El mismo cerrojo lo usan el hilo de stderr ([acp.py#L171](../py/run_mode/acp.py#L171)) y el lector de stdout al resolver una respuesta ([acp.py#L227](../py/run_mode/acp.py#L227)). Si el prompt (manual, bloque de proyecto de hasta 16 KiB, historial de hasta 20 000 caracteres, skills y tarea) supera el búfer de la tubería y el agente escribe en stdout o stderr mientras lo lee, nuestros lectores se quedan esperando el cerrojo. El agente acaba bloqueado al escribir y deja de leer, y `session/prompt` tiene `timeout=None`: interbloqueo hasta que venza el plazo de la ejecución, o indefinido si no tiene plazo. No lo he reproducido; es un riesgo por construcción.
- **Norma:** `docs/audit.md` §4.2 (bloqueo).
- **Propuesta:** un `_write_lock` propio para serializar las escrituras y dejar `_lock` solo para `_pending`, `_next_id` y stderr. Prueba `infrastructure`: un agente falso que vuelca más de 64 KiB a stderr antes de leer una línea de más de 64 KiB debe terminar el turno.

### F-05 · Código de producción que solo existe para las pruebas

- **Evidencia:** los parámetros `limit` y `flush_interval` de [`_CliProgressBuffer`](../py/run_mode/acp_run.py#L331-L332) solo se usan en `test_acp.py` (líneas 1457 y 1475); producción usa los valores por defecto. En [`CLI_ADAPTERS`](../py/run_mode/acp_run.py#L101-L138), `work_dir` y `list_models` se envuelven en `lambda: f()`, cuyo único efecto es que `mock.patch.object(zerochat, "list_agy_models")` funcione. `run_turn`, en cambio, se pasa directamente, lo que lo hace asimétrico.
- **Norma:** `AGENTS.md` §2 (no añadir a producción código que solo usan las pruebas).
- **Propuesta:** quitar esos parámetros y pasar las funciones directamente. Las pruebas pueden parchear `CLI_ADAPTERS[...]` con `dataclasses.replace`, o el reloj y `RUN_PROGRESS_TEXT_MAX`, como indica `tests/README.md`.

### F-06 · Fallo al escribir los ajustes de agy

- **Evidencia:** [`ensure_agy_settings`](../py/run_mode/acp.py#L321-L334) se llama desde `agy_command()` dentro de `run_turn`. Un `OSError` (`~/.gemini` sin permisos, disco lleno) no es `AcpError`, así que se escapa de [acp_run.py#L566](../py/run_mode/acp_run.py#L566). Como consecuencia, no se guarda la conversación, no se marca `model_unavailable` y no se activa el perfil de respaldo de M103-D33. Además, `write_text` no es atómico: dos ejecuciones simultáneas pueden hacer que agy lea un `settings.json` a medias justo cuando ese fichero es el que fija `request-review`.
- **Norma:** `AGENTS.md` §2 (errores explícitos) y M103-D33.
- **Propuesta:** escribir en un temporal y hacer `os.replace`, y convertir el `OSError` en `AcpError`. Prueba `infrastructure`: con `HOME` de solo lectura, la ejecución termina con `error_kind` `model_unavailable`.

## 4. Observaciones menores (sin tarea)

- `AcpClient._answer` ([acp.py#L291-L299](../py/run_mode/acp.py#L291-L299)) solo captura `AcpError`. Si `on_request` lanza otra excepción (por ejemplo, el `tool_name` de Copilot dentro de `with_name`), el agente se queda sin respuesta y el turno espera hasta que venza el plazo. Bastaría con responder con un error JSON-RPC.
- `AcpToolServer.call` recalcula `offered()` (ramas de conocimiento y herramientas MCP) en cada llamada.
- La línea 393 de `list_agy_models` calcula `(done.stderr or done.stdout).strip()` dos veces en una expresión ilegible.
- El tope de `history_transcript` no cuenta los separadores ni la cabecera, así que el texto final supera `ACP_HISTORY_MAX_CHARS` en unos cientos de caracteres.
- `ACP_REASONING_TO_SUFFIX["none"] = "low"` repite la conversión `none→low` que ya hace `resolve_cli_effort`.
- `_chart_result` dice «data list of numbers», pero no comprueba que los elementos sean números.

## 5. Tareas propuestas para discusión

1. **Corrección:** cerrojo y `block_once` en `_cli_handlers`, con su prueba de concurrencia (F-01).
2. **Corrección:** `_write_lock` separado en `AcpClient` y prueba con tuberías llenas (F-04).
3. **Corrección:** escritura atómica de los ajustes de agy y `OSError` convertido en `AcpError` (F-06), junto con la respuesta de error en `_answer` (observación 1).
4. **Refactor:** bloque de modo proyecto con una sola fuente en el backend (F-02).
5. **Limpieza:** prueba de paridad de los esquemas de `ask_user`/`render_chart` (F-03) y retirada del código que solo usan las pruebas (F-05).
