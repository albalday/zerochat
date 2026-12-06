# Auditoría de simplificación y mantenibilidad (v11.21.2)

## 1. Resumen y línea base

**Alcance:** auditoría completa orientada a simplicidad: `js/`, `css/`, `zerochat.html`, `py/` y la frontera entre ambos (métodos JSON-RPC, contratos de sincronización, constantes compartidas). Las pruebas se revisan solo cuando sostienen código de producción que sobra.

**Línea base (commit `e9d06fa1`, rama `dev`):**
- `git status`: limpio.
- `npm run lint` (ruff + pyright): sin errores.
- `npm test`: verde (exit 0). En una pasada aislada de `test:infrastructure` falló una vez la prueba de *logging* de `zerochat.py`, que depende de tiempos, y pasó al repetirla.
- Artefactos generados: `test:architecture` verde, así que `zerochat.py` coincide con `py/`.

**Método:**
1. Cruce de los 60 métodos RPC de las tablas del backend con sus llamadas en `js/`.
2. Detector de clones propio (ventanas de 6 líneas normalizadas) sobre `js/`, `py/` y `css/`.
3. Barrido AST de definiciones de nivel superior sin uso en `py/`.
4. Exports UMD sin consumidor externo.
5. Búsqueda de restos de funciones retiradas: `delegate_task`, `--browser`, Tavily, `/sse`, `mcpHost`, `globalMcpPolicy`, `clientId`…
6. Lectura dirigida de los módulos más grandes y de los flujos que cruzan la frontera.

**Valoración general:** el código está limpio en lo literal:
- No queda rastro de las funciones retiradas.
- La duplicación textual es mínima: solo 3 clones de más de 8 líneas en todo `js/`, ninguno en `py/`.
- Todos los métodos RPC tienen consumidor.

Lo que sobra es **estructural**: mecanismos que se diseñaron para una situación que ya no existe (varios clientes MCP, el modo `--browser`, el tope HTTP de 1 MiB, el respaldo sin conexión de muchos proyectos) y siguen en pie después de que su motivo desapareciera. También hay un hueco en las pruebas de arquitectura: buscan código muerto en `js/` pero no en `py/`.

---

## 2. Tabla resumen

| ID | Prioridad | Área | Archivos | Título |
|---|---|---|---|---|
| F-01 | Media | Arquitectura | `js/storage.js`, `py/storage/db.py`, `py/storage/rpc.py`, `py/server/handler.py` | La subida por tramos de conversaciones sobra: basta un tope ampliado por método, como ya tienen los blobs |
| F-02 | Media | Código muerto/Duplicación | `js/mcp.js`, `js/mcp-external.js`, `js/storage.js` | `McpManager` sigue gestionando varios clientes cuando desde M79-D5 solo existe uno |
| F-03 | Media | Código muerto / Pruebas | `py/cli/main.py`, `py/server/state.py`, `py/browser/engines.py`, `tests/architecture/` | Código de `py/` sin uso o usado solo por pruebas, y sin prueba de arquitectura que lo detecte |
| F-04 | Media | Código muerto | `js/config-store.js`, `js/storage.js`, `js/mcp.js` | El respaldo local de entornos guarda hasta 50 proyectos, pero sin conexión solo se lee `general` |
| F-05 | Media | Arquitectura | `js/run-mode.js`, `zerochat.html`, `js/message-turns.js`, `js/run-node.js` | `run-mode.js` se carga en el navegador aunque su función principal solo la usa el runner de Node desde M84 |
| F-06 | Media | Arquitectura | `py/tools/diff.py`, `js/tool-cards.js` | El backend genera la página HTML/CSS/JS del visor de diferencias (presentación fuera de `css/` y sin tokens) |
| F-07 | Baja | Código muerto/Duplicación | `py/storage/db.py`, `js/profile-repository.js`, `js/config-store.js`, `js/profile-check.js` | El campo `version` de los perfiles duplica a `updatedAt` en los dos lados y no decide nada |
| F-08 | Baja | Código muerto | `py/security/controller.py`, `py/storage/db.py` | `POLICY_STATE_VERSION` se escribe y exporta pero nadie lo lee; la columna `security_policies.user_id` no se usa |
| F-09 | Baja | Arquitectura | `py/run_mode/state.py` | Módulo de 1354 líneas con seis responsabilidades distintas |

---

## 3. Detalle de hallazgos

### F-01 · La subida por tramos de conversaciones sobra

**Evidencia:**
- Cliente, `js/storage.js:406-535`: `largestMessageField`, `fitMessageContentSlice`, `omitOversizedToolArguments`, `splitOversizedMessage` y `buildConversationChunks`. Además, la rama de tramos de `saveRemoteConversation` (`js/storage.js:578-605`), con `CONVERSATION_SAVE_CHUNK_BYTES` y `MAX_CONVERSATION_UPLOAD_CHUNKS`.
- Backend, `py/storage/db.py:691-868`: `_PENDING_CONVERSATION_UPLOADS`, la caducidad de subidas, `_parse_chunk_payload`, `_acquire_conversation_upload_entry`, `_apply_chunk_message_part`, `save_conversation_chunk`, `cancel_conversation_upload` y `commit_conversation_upload`. Además, los métodos `zerochat/conversations/save_chunk` y `cancel_upload`.
- En total, unas 300 líneas de producción entre los dos lados, más sus pruebas (`tests/unit/test_storage.js`, `tests/infrastructure/py/test_storage.py`, `test_token.py` y `test_server_runs.py`).
- El mecanismo existe solo porque el cuerpo HTTP está limitado a 1 MiB (M79-T57). Ese tope no protege nada aquí:
  - `do_POST` autentica antes de leer el cuerpo (`py/server/handler.py:456-462`).
  - El servidor ya acepta 72 MiB en `zerochat/blobs/put` con la cabecera `X-ZeroChat-Blob` y 64 MiB en `zerochat/run/export` (`handler.py:296-324`).
  - Mientras tanto mantiene en memoria hasta 64 MiB de tramos pendientes (`MAX_STAGED_CONVERSATION_BYTES`).
- Los tramos traen además un riesgo aceptado propio (M98-D19): un mensaje de más de 512 KB sin texto deja de sincronizarse.
- El tope ampliado ya se decide hoy por tres vías distintas: la cabecera de blob, `http_body_limit()` durante la exportación y una lista de métodos permitidos después de parsear.

**Norma o contrato afectado:** `AGENTS.md` §2 (código especulativo: un protocolo cuyo motivo, el tope de 1 MiB, no se aplica a peticiones autenticadas) y M98-D19.

**Propuesta:**
1. Una única tabla de topes por método en `handler.py`: `zerochat/conversations/save` y `zerochat/run/export` con 64 MiB, `zerochat/blobs/put` con 72 MiB.
2. Antes de leer, un tope máximo solo para peticiones autenticadas que declaren cuerpo grande (generalizar `X-ZeroChat-Blob` a una sola cabecera). Después de parsear, comprobar el método contra la tabla.
3. `saveRemoteConversation` hace siempre una sola llamada.
4. Retirar los dos métodos RPC, el estado de subidas pendientes y sus pruebas.
5. Desaparece el riesgo de M98-D19; hay que registrar una decisión que sustituya a M79-T57 y M98-D19.

**Prueba:** una de infraestructura en el borde exacto de la tabla (`N` y `N+1` para `conversations/save`, y un método normal por encima de 1 MiB rechazado con 413). La unitaria de `test_storage.js` pasa a comprobar una sola llamada.

### F-02 · `McpManager` sigue gestionando varios clientes

**Evidencia:**
- Desde M79-D5 hay un solo endpoint y un solo cliente (`PROXY_ID`), pero `js/mcp.js` conserva la estructura de varios clientes:
  - `this.clients = new Map()` y `dropClient(clientId)`, con la rama `if (clientId === PROXY_ID)`.
  - `registerClient`, `mcp_prov_${clientId}`, las opciones `id` y `name` de `McpToolProvider`, y `isProxy = !external && this.client.id === PROXY_ID` (`mcp.js:326-346, 436-531`), que siempre vale lo mismo.
- Otros módulos entran en esa estructura interna:
  - `js/storage.js:39` lee `mcp.manager.clients.get(mcp.PROXY_ID)`.
  - `js/mcp-external.js:36-55` recibe `proxyId`, `externalProviderId`, `McpToolProvider` y `summarizeTool` como parámetros (`mcp.js:1146-1153`).
- `listServerProfiles`, `saveServerProfile`, `deleteServerProfile`, `revealServerProfile` y `syncProfiles` (`mcp.js:1077-1120`) repiten «buscar el cliente o lanzar error» en lugar de usar `requestExternalControl`.
- Hay un comentario JSDoc huérfano de `connectProxy` justo antes de `probeTarget` (`mcp.js:~747`).

**Norma o contrato afectado:** `AGENTS.md` §2: retirar lo que queda huérfano tras una retirada, en este caso el segundo cliente de M79-D5.

**Propuesta:**
1. `this.client` (o `null`) en lugar del `Map`, y `isProxy` desaparece.
2. Dos proveedores fijos (local y externo) creados en un solo sitio, sin pasar piezas internas a `mcp-external.js`.
3. Un `hasClient()` o `getClient()` público para `storage.js`, y los métodos de perfiles por `requestExternalControl`. La recuperación por `PROJECT_GONE` no afecta, porque los perfiles son globales.
4. Al mismo tiempo, conviene renombrar «proxy», que hoy significa a la vez «servidor local» y «proxy inverso con `proxyKey`»: `connectProxy`, `isProxyConnected` y `requestExternalControl` pasarían a `connect`, `isConnected` y `request`. Se estima un ahorro de unas 40 líneas y bastante menos acoplamiento.

**Prueba:** las de integración actuales de conexión y herramientas MCP. No hace falta ninguna nueva.

### F-03 · Código de `py/` sin uso o usado solo por pruebas

**Evidencia** (barrido AST de nivel superior; `_playwright_service_running` se descarta porque es un callback registrado por decorador):
- `py/cli/main.py:222` `_run_fallback_profile` y `:231` `_check_cli_run`: solo los llaman `tests/infrastructure/py/test_acp.py:665-676`. Quedaron así tras unificar la validación en `validate_run_profile_options` (f8e1d040, 201b2123).
- `py/server/state.py:138` `heartbeat_initialized()`: sin uso. La variable global se lee directamente en `:244` y `:272`.
- `py/browser/engines.py:58` `cached_engine_entries()`: sin uso (10 líneas).
- La prueba `test_code_hygiene.js` detecta estos casos en `js/` (incluidas las funciones que solo usan las pruebas), pero `test_backend_hygiene.js` no tiene equivalente. Por eso han sobrevivido.

**Norma o contrato afectado:** `AGENTS.md` §2: nada de código de producción que solo usan las pruebas, y retirar lo huérfano. `docs/audit.md` §3.1.

**Propuesta:**
1. Borrar las cuatro funciones y pasar las dos pruebas de `test_acp.py` a `validate_run_profile_options`, que es la que hace el trabajo.
2. Añadir a `test_backend_hygiene.js` (o a una prueba Python de `tests/infrastructure/py`) el mismo barrido AST: una definición de nivel superior de `py/` que solo aparece en su propia línea de definición, o solo en `tests/`, falla. Habría que mantener una lista blanca para los callbacks registrados por decorador.

**Prueba:** la nueva prueba de arquitectura. Falla hoy con estos cuatro casos.

### F-04 · El respaldo local de entornos solo se lee para `general`

**Evidencia:**
- `currentProject()` devuelve `''` (general) siempre que no hay conexión (`js/mcp.js:60-63`). El botón de proyecto está deshabilitado sin conexión (M105-T4).
- Aun así, `Storage.saveProjectEnvironment` mantiene un mapa de hasta 50 proyectos con desalojo LRU (`js/storage.js:138-166`).
- La única lectura sin servidor es `getProjectEnvironment(NO_PROJECT_NAME)` al arrancar (`js/config-store.js:189`) y en el guardado sin conexión (`mcp.js:487`), que también es `general`.
- La rama `else { source = getProjectEnvironment(key) }` de `applyProjectEnvironment` (`config-store.js:89-91`) es inalcanzable: su único llamador (`mcp.js:475-477`) solo la invoca con `env` objeto.
- Las 49 entradas restantes se escriben y nunca se leen.

**Norma o contrato afectado:** `AGENTS.md` §2: rama muerta y almacenamiento sin consumidor. M80-D3 (respaldo de 50 entradas), que habría que sustituir.

**Propuesta:**
1. Un único respaldo, el del entorno `general` (una clave en `localStorage`), escrito al recibir el de `general` del servidor y al guardar sin conexión.
2. Fuera el mapa, el LRU, `projectEnvironmentKey` como clave de respaldo y la rama muerta.
3. Coordinarlo con **M105-T3**, que saca `activeRagBranchIds` de este mismo entorno.

**Prueba:** ajustar la unitaria del respaldo existente. Con una clave única no hay ningún tope que probar.

### F-05 · `run-mode.js` en el navegador

**Evidencia:**
- `zerochat.html` carga `js/run-mode.js`, pero desde M84-D4 (retirada de `--browser`) su función `start`, `createProgressReporter` y `waitForBackend` solo las llama `js/run-node.js`.
- El navegador usa únicamente `pendingAskUserQuestion` y `prepareConversationForContinuation` (`js/app.js:387, 406, 436`). Esas dos son predicados sobre mensajes que encajan en `js/message-turns.js`, que ya cargan ambos lados.

**Norma o contrato afectado:** `js/README.md` (separación por plataforma) y `AGENTS.md` §2: código sin consumidor en el navegador.

**Propuesta:**
1. Mover los tres predicados de conversación (`pendingAskUserQuestion`, `pendingToolApproval` y `prepareConversationForContinuation`) a `message-turns.js`.
2. Integrar el resto en `run-node.js`, o dejar `run-mode.js` solo para Node y quitarlo de `zerochat.html` y de la caché del Service Worker. Unas 170 líneas dejan de descargarse en la interfaz.

**Prueba:** mover a `test_message_turns.js` los casos de `tests/unit/test_run_mode.js` que cubren predicados. La prueba de humo de arranque cubre la carga.

### F-06 · El backend genera el HTML del visor de diferencias

**Evidencia:**
- `py/tools/diff.py:124-452`: `render_diff_html` ocupa 328 líneas y monta una página completa con unas 165 líneas de CSS en línea y un `<script>`.
- El cliente la abre como blob en una pestaña nueva (`js/tool-cards.js:259-266`).
- Es presentación dentro del backend y queda fuera de `css/` y de los tokens de diseño, así que el tema y la tipografía divergen del resto de la interfaz.
- Ya existe un patrón de vista en pestaña nueva con hoja propia y tokens (`Utils.openTextInNewTab` y `css/text-view.css`).

**Norma o contrato afectado:** `AGENTS.md` §2 (separar dominio y presentación) y `js/README.md` (tokens de diseño CSS).

**Propuesta:**
1. `zerochat/diff/open` devuelve datos (`diff`, `filename`, `relPath`, `mode`, `commit` y, si procede, el fichero completo, con el tope `DIFF_MAX_BYTES`).
2. Una vista JS en pestaña nueva, al estilo de `openTextInNewTab`, con `css/diff-view.css` sobre los tokens.
3. Se estima que el backend pierde unas 330 líneas y el cliente gana unas 200 (vista y CSS). Además, el visor pasa a seguir el tema claro u oscuro de la interfaz.

**Prueba:** unitaria del parseo de *hunks* a filas en JS. Se mueve la de Python que ya cubra `render_diff_html` y la de navegador queda como humo de apertura.

### F-07 · El campo `version` de los perfiles duplica a `updatedAt`

**Evidencia:**
- Se incrementa en `py/storage/db.py:411` y en `js/profile-repository.js:233-235`, y se fusiona con `max()` en `:286` y `:358`.
- Solo se lee junto a `updatedAt`: `config-store.js:251` compara los dos y `profile-check.js:36` usa ambos como clave.
- Ninguna decisión de sincronización usa `version`. Gana la copia más reciente por `updatedAt` (M79-D2, M81-D1), y todo cambio de `version` va acompañado de un cambio de `updatedAt`.

**Norma o contrato afectado:** `AGENTS.md` §2: una sola fuente por decisión.

**Propuesta:** dejar de leer y escribir `version` en los dos lados. La columna `profiles.version` del esquema 14 puede quedarse inerte (`DEFAULT 1`), sin migración, o retirarse en una migración 15 si se prefiere un esquema limpio.

**Prueba:** ajustar las existentes de `test_profile_repository` y `test_storage.py`.

### F-08 · Versión del estado de permisos y columna `user_id` sin lector

**Evidencia:**
- `POLICY_STATE_VERSION = 8` (`py/security/controller.py:48`) se escribe en cada normalización (`:117`) y en `export_state` (`:198`).
- Ningún módulo de `py/` ni de `js/` lo lee, porque el cambio de formato se decidió sin migración (M61-D25 y M80-D2).
- La columna `security_policies.user_id` y su índice (`py/storage/db.py:125, 129`) no se escriben ni se leen en ningún sitio.

**Norma o contrato afectado:** `AGENTS.md` §2 (campos sin consumidor).

**Propuesta:** quitar `version` de los dos diccionarios y la constante. Quitar `user_id` y su índice del esquema inicial; las bases existentes los conservan inertes.

**Prueba:** ninguna nueva. Hay que ajustar las aserciones que comparen el estado exportado completo.

### F-09 · `py/run_mode/state.py` mezcla seis responsabilidades

**Evidencia:** en 1354 líneas conviven:
1. El formato y el parseo del run-file (`_header_value` … `parse_run_request`, `:126-293`, unas 170 líneas).
2. La vigilancia de procesos (`run_process_alive`, `watch_run_exit`).
3. La persistencia de la fila `runs`.
4. La resolución y validación de perfiles para ejecuciones (`cli_profile_spec` … `require_run_executable`, `:486-596`, unas 110 líneas).
5. El lanzamiento de ejecuciones en servidor.
6. `RunSession` y sus métodos RPC.

Es el módulo de `py/` que más cambia en los hitos recientes (M84, M86, M103).

**Norma o contrato afectado:** `py/README.md` (estructura de paquetes por dominio). No ahorra líneas (criterio 4 de `docs/audit.md`); se incluye porque la petición es de mantenibilidad.

**Propuesta:** extraer `run_mode/run_file.py` (formato y parseo, sin dependencias de sesión) y `run_mode/run_profiles.py` (resolución y validación de perfiles), sin cambiar nombres. `build-backend.py` mantiene el espacio de nombres plano (M64-D1).

**Prueba:** ninguna nueva. Basta con el inventario de nombres de `build:backend` y la suite existente.

---

## 4. Observaciones menores (sin tarea propuesta)

- **Clones por debajo del umbral:**
  - `js/api.js:440-470` repite el objeto de estadísticas de la respuesta en dos `return` que solo difieren en tres campos.
  - `renderHistoricalCard` es casi idéntico en `download-image.tool.js:44` y `read-knowledge-image.tool.js:42` (2 consumidores).
  - `.project-recent-item` y `.project-browser-item` comparten 12 declaraciones en `css/components/modals.css:1489-1502` y `:1686-1698`.
- **Repetición en el latido:** `heartbeatStep` y `readLiveState` (`js/mcp.js:715, 848`) montan los mismos parámetros del latido (`log_seq`, `focus_conversation_id`). Si se aborda F-02, conviene compartirlos.
- **Exports UMD sin consumidor fuera de su módulo** (y sin pruebas):
  - `ChatExport.buildMarkdownExport`, `ChatModelCatalog.isDownloaded`, `ChatProjectContext.PLAN_TEMPLATE`, `LOG_TEMPLATE`, `buildBootstrapPrompt`, `buildAgentBootstrapPrompt`, `buildCompactPrompt` y `buildUpdateRulesPrompt`.
  - `ChatRagIndex.buildDocumentIndex`, `ChatRagService.documentReferenceTokens`, `ZeroChatDB.DB_VERSION` y `ChatUITelemetry.formatContextCapacity`.

  Se usan dentro de su módulo, así que basta con sacarlos del `return`.
- **Sin hallazgo en la frontera RPC:** los 60 métodos de `LOCAL_METHODS` y de las tablas por grupo tienen llamada en `js/`.
- **Sin restos de funciones retiradas:** ninguno de los identificadores buscados aparece en `js/`, `py/`, `css/` ni `zerochat.html`.
- **No revisado a fondo:** la higiene de la propia suite de pruebas (`docs/audit.md` §3.5) y los parsers de documentos (`file-parser.js`, `office-parser.js`). Sus funciones largas responden a formatos complejos y no a duplicación.

---

## 5. Propuesta de tareas para discusión

| Orden | Tarea candidata | Tipo | Hallazgo | Tamaño aprox. |
|---|---|---|---|---|
| 1 | Retirar `_run_fallback_profile`, `_check_cli_run`, `heartbeat_initialized` y `cached_engine_entries`, y añadir la prueba de arquitectura de código muerto en `py/` | Limpieza + prueba | F-03 | ~80 líneas |
| 2 | Retirar `POLICY_STATE_VERSION`, `security_policies.user_id` y el campo `version` de los perfiles en los dos lados | Limpieza | F-07, F-08 | ~60 líneas |
| 3 | Reducir el respaldo local de entornos al de `general` y quitar la rama muerta de `applyProjectEnvironment` (junto con M105-T3 o justo después) | Limpieza | F-04 | ~60 líneas |
| 4 | `McpManager` con un único cliente: fuera el `Map`, `dropClient(id)` e `isProxy`; perfiles por `requestExternalControl`; renombrar «proxy» | Refactor | F-02 | ~200 líneas tocadas |
| 5 | Sacar `run-mode.js` de la interfaz: predicados a `message-turns.js` y ejecución a `run-node.js` | Refactor | F-05 | ~200 líneas movidas |
| 6 | Tabla única de topes de cuerpo por método y guardado de conversaciones en una sola llamada; retirar `save_chunk` y `cancel_upload` (sustituye a M79-T57 y M98-D19) | Simplificación con cambio de contrato | F-01 | ~300 líneas menos (2 tareas: backend y cliente) |
| 7 | Visor de diferencias en el cliente: el backend devuelve datos y el JS y el CSS pintan con tokens | Refactor | F-06 | ~300 líneas (2 tareas: contrato y vista) |
| 8 | Partir `run_mode/state.py` en `run_file.py` y `run_profiles.py` | Refactor | F-09 | ~300 líneas movidas |

Las tareas 1-3 son limpieza sin cambio de comportamiento. Las 4-5 y la 8 son refactor interno. La 6 y la 7 cambian contratos entre cliente y backend: necesitan un *bump* `minor` y una decisión en `.zerochat/log.md`. Ninguna afecta a `help/`, salvo la 7 si cambia el aspecto del visor de diferencias.
