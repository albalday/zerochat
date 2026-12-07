# Arquitectura y normas de frontend (JavaScript y UI)

Este documento contiene las decisiones tácticas, contratos de módulos y normas de desarrollo para el cliente web (`js/`, `css/` y `zerochat.html`) y su ejecución en el runner de Node.js. Cuelga de la visión global en [`docs/architecture.md`](../docs/architecture.md) y complementa a [`AGENTS.md`](../AGENTS.md).

---

## 1. Mapa de módulos y patrón UMD

Todos los módulos de `js/` siguen el patrón de fábrica **UMD** sin bundler para ejecutarse idénticamente en el navegador (`zerochat.html`, `sw.js`) y en Node.js (pruebas y runner desatendido):

| Capa | Módulos principales (`js/`) | Responsabilidad táctica |
|---|---|---|
| **Base y estado** | `utils.js`, `defaults.js`, `i18n.js`, `icons.js`, `state.js`, `config-store.js`, `app.js` | Utilidades puras, diccionarios bilingües (`es`/`en`), catálogo SVG, store central (`ChatState`), configuración global vs. entorno de proyecto (`ChatConfig`) y coordinador de arranque (`app.js`). |
| **Motor, contexto y proveedores** | `agent-core.js`, `chat-engine.js`, `generation-controller.js`, `context-manager.js`, `message-turns.js`, `text-tool-calls.js`, `providers.js`, `providers-webllm.js`, `api.js`, `model-catalog.js`, `profile-check.js`, `profile-test.js` | Bucle agéntico (`AgentRuntime`), orquestación del turno, presupuesto de ventana de contexto y compactación por bloques atómicos, adaptadores de APIs LLM (OpenAI/LM Studio, Claude, Gemini, Ollama, OpenRouter, Mirror sin perfil activo) e inferencia local WebGPU (`WebLLM`). |
| **Persistencia, perfiles y sesiones** | `storage-db.js`, `storage.js`, `ragStorage.js`, `profile-repository.js`, `profile-secrets.js`, `conversation-service.js`, `export.js`, `data-reset-service.js` | Conexión única `IndexedDB` (`ZeroChatDB`), frontera de almacenamiento (`ChatStorage` y `ChatRagStorage`), repositorio, ofuscación local de API keys y sincronización de perfiles, metadatos de conversaciones y exportación. |
| **Documentos, RAG y transporte web** | `vendor-loader.js`, `file-parser.js`, `office-parser.js`, `html-document.js`, `attachments.js`, `ingestionEngine.js`, `rag-local-source.js`, `rag-server-source.js`, `rag-backup.js`, `rag-index.js`, `rag-service.js`, `web-browser.js`, `web-search.js` | Carga bajo demanda de bundles (`js/vendor/`), extracción de PDF/Office/HTML en cliente, ingesta y búsqueda léxica Orama, interfaz común de base de conocimiento para el panel RAG (`rag-local-source.js`, la del navegador, y `rag-server-source.js`, la del servidor) con su respaldo `zerochat-knowledge` (`rag-backup.js`), y transporte web unificado anti-SSRF (`ChatWebBrowser.webFetch`). |
| **Backend, MCP, proyecto y runner** | `backend-session.js`, `mcp.js`, `mcp-external.js`, `mcp-results.js`, `mcp-status.js`, `tool-security.js`, `project-context.js`, `server-run.js`, `run-mode.js`, `run-node.js`, `rag-image-describer.js`, `headless-adapters.js`, `sandbox.js` | Sesión y login con `zerochat.py`, cliente JSON-RPC único y long-poll de `heartbeat`, conciliación de servicios MCP por proyecto, caché en memoria de permisos (`ChatToolSecurity`), detección de `.zerochat/` con plantillas bajo demanda (`templates/project/`) y ejecución desatendida en Node.js. |
| **Interfaz de usuario (DOM)** | `ui-shell.js`, `ui-sidebar.js`, `ui-conversation.js`, `ui-composer.js`, `ui-generation-status.js`, `ui-reasoning.js`, `ui-project-panel.js`, `ui-settings.js`, `ui-profiles.js`, `ui-profile-test.js`, `ui-connection.js`, `ui-mcp.js`, `ui-browser.js`, `ui-project.js`, `ui-command-jobs.js`, `ui-models.js`, `ui-telemetry.js`, `ui-transfer.js`, `ui-dialogs.js`, `tool-cards.js`, `diff-view.js`, `command-card.js`, `rag-ui.js`, `markdown.js`, `charts.js`, `tab-alert.js`, `pwa-install.js` | Vistas y controladores de interfaz delegados en `mount()`, renderizado Markdown/gráficos, tarjetas de herramientas/comandos y diálogo unificado de proyecto (carpetas, recientes, normas y navegador de ficheros). |

### Reglas de modularidad
* **Inyección de dependencias:** las dependencias se inyectan en la fábrica UMD o se resuelven con `ChatUtils.resolveDep`. Está prohibido escribir `window.X || require(...)` a mano.
* **I18n e Iconos:** `ChatI18n` y `ChatIcons` se cargan inmediatamente después de `utils.js` y se inyectan en la fábrica (`const { t } = I18n;`). No se crean envoltorios propios de `t()`. `t()` devuelve la clave si falta la traducción; toda clave debe existir en español e inglés en `js/i18n.js` sin textos de respaldo tras `t()`.
* **Sin comprobaciones defensivas para componentes garantizados:** no se añaden respaldos para módulos base de `zerochat.html`, el contexto de `ChatToolCards`, elementos de `ELEMENT_IDS` en `app.js` ni diálogos insertados al arrancar por `ensureDialogMarkup()`. Ningún módulo inserta marcado al cargarse.
* **Diálogo unificado de proyecto (`js/ui-project-panel.js`):** concentra en `#project-modal` dos pestañas (**Proyecto** y **Ficheros**): el resumen con la carpeta activa, la lista de proyectos recientes y `general`, la subvista de exploración/creación de carpetas (`zerochat/project/browse` y `create_directory`) con migas de pan clicables, «Normas en sistema» y el navegador de ficheros del proyecto activo (`zerochat/files/list|read|download|write|delete`) sobre el cliente MCP conectado. Un fichero de texto se abre en pestaña nueva (`openTextInNewTab` de `js/utils.js`) con modo edición: guarda con el `sha256` leído como `expected` y, ante `FILE_CONFLICT_CODE`, no pisa el disco y ofrece recargar. Cada fila tiene papelera: un fichero se borra tras confirmar y una carpeta tecleando su ruta relativa, que el servidor vuelve a comprobar.

---

## 2. Ciclo de vida y eventos del DOM

* **Vinculación única en `mount()`:** los módulos de interfaz enlazan sus eventos una sola vez en `mount()`, utilizando listeners delegados en el contenedor. Repintar una lista o contenedor no vuelve a enlazar eventos (comprobado por `tests/architecture/test_ui_listeners.js` en todos los módulos de interfaz, también en funciones flecha; las excepciones revisadas, como los nodos de `markdown.js` marcados con `data-listener-attached`, están en la propia prueba).
* **Visibilidad con `hidden`:** los elementos se muestran y ocultan exclusivamente con el atributo `hidden` (la regla global en `css/base.css` prevalece sobre `display`). Prohibido usar `style.display` o estilos en línea para visibilidad (solo se admiten estilos en línea para valores dinámicos derivados de datos, como ancho de barras de progreso o color de series).
* **Actualización de la aplicación (`sw.js`, `js/app.js`):** una versión nueva del Service Worker se instala y queda en espera, sin `skipWaiting`, hasta que se acepta el aviso de actualización: `activateWaitingWorker` le envía `{ type: 'zerochat-skip-waiting' }` y recarga en `controllerchange`. Con «Más tarde», la pestaña sigue con la versión anterior entera, sin mezclar módulos de dos versiones (M98-D13).
* **Renderizado eficiente (lazy rendering):** durante el streaming SSE de tokens se evitan mutaciones masivas continuas del DOM; paneles pesados, popovers o historiales se actualizan bajo demanda o al cerrar el turno.

---

## 3. Gestión del estado (`ChatState`)

* **Coordinación:** `app.js` coordina el arranque y la integración entre módulos; la lógica de dominio reside en su módulo específico.
* **Slices canónicos de `ChatState` (`js/state.js`):**
  * `config`: configuración general y perfiles.
  * `sessions`: sesiones guardadas y metadatos.
  * `messages`: historial de conversación activo.
  * `streaming`: estado en tiempo real de la inferencia en curso.
  * `telemetry`: métricas de tokens y tiempos.
  * `ui`: estado transitorio de la interfaz (solo escrito por `state.js` y `ui-models.js`).
  * `mcp`: estado de conexión, herramientas locales, servicios MCP activos, trabajos `commandJobs` y ejecuciones `runs`.
  * `project`: contexto y normas del proyecto local (solo escrito mediante `setProjectContext`).
* **Mutadores atómicos:** prohibido usar variables globales mutables de módulo que provoquen fugas entre conversaciones. Todo cambio del historial o sesión pasa por los mutadores de dominio (`appendMessage`, `replaceMessages`, `removeLastTurn`, `saveSessionMetadata`, `removeSession`, `replaceConversation`, `importConversation`, `setAttachments`, etc.).

---

## 4. Persistencia local y sincronización (`ChatStorage`, `ChatRagStorage`, `ChatProfileRepository`)

* **Frontera única de persistencia:** ningún módulo fuera de almacenamiento accede directamente a `localStorage`, `sessionStorage`, cookies o `IndexedDB` (comprobado por `tests/architecture/test_persistence_boundary.js`). Todo pasa por:
  * `ChatStorage` (`js/storage.js`): preferencias en `localStorage` (prefijo `zerochat_`), cookie de sesión del backend (`{token, url}`), conversaciones e imágenes (`blobs`) sobre `ZeroChatDB` (`js/storage-db.js`).
  * `ChatRagStorage` (`js/ragStorage.js`): colecciones Orama y documentos sobre `ZeroChatDB`.
* **Base de conocimiento del panel RAG:** el panel, la ingesta (`processDocumentQueue(source, …)`) y el respaldo (`ChatRagBackup`) solo usan la interfaz de base de conocimiento documentada en `js/rag-local-source.js` (operaciones acotadas a una rama, más la selección de ramas activas del proyecto); `ChatRagLocalSource` la implementa sobre `ChatRagStorage` e invalida el índice Orama y las imágenes en caché en cada escritura; `ChatRagServerSource`, sobre `zerochat/rag/*`, subiendo cada documento en partes del tamaño que devuelve `documents/begin` (`partMaxBytes`) y borrando la subida si una parte falla. La base en uso la decide `ChatConfig.usesServerRag(config)`: `ragSource: 'server'` (preferencia global elegida en el panel, que el runner fija siempre) con el servidor conectado. Con ella, las herramientas RAG del navegador no se ofrecen y sí las `knowledge_*` del servidor (marcadas `metadata.knowledge`) con `serverRagBranchIds` del proyecto; sin ella, al revés. En ejecución en el servidor el panel muestra la base del servidor. El chat pinta las imágenes `rag-image://` de la base del navegador o, si no están, de la del servidor (`zerochat/rag/images/get`).
* **Sincronización bidireccional de conversaciones e imágenes:**
  * Al conectar (`conversations/list`), se guardan en IndexedDB las cabeceras remotas nuevas o más recientes marcadas con `messagesPending`, sin borrar mensajes locales previos hasta que se descargan bajo demanda al abrir la conversación (`conversations/get`). Sin servidor, si una conversación local tiene mensajes se abre; si nunca se descargó, lanza `CONVERSATION_NOT_DOWNLOADED`.
  * Las conversaciones creadas o editadas sin conexión (sin marca `synced`) se suben al conectar si su `updatedAt` no es más antiguo que el del servidor (una copia local ya marcada `synced` nunca pisa al servidor). Cada conversación se sube entera con `conversations/save` (hasta 64 MiB, `LARGE_BODY_LIMITS` en `py/server/handler.py`), con sus imágenes ya subidas como blobs.
  * Los blobs de imágenes adjuntas o generadas se indexan con un índice `multiEntry` (`by_blobId`) para limpiar huérfanos al guardar o borrar conversaciones, y `ChatStorage` mantiene en memoria por sesión de conexión los `blobId` ya confirmados en el servidor para no repetir `zerochat/blobs/has` en cada turno.
* **Comprobación del perfil (`js/profile-check.js`):** compartida por la interfaz y el runner de Node. Al cambiar el perfil activo o su conexión —y al revalidar con `recheck()` al pulsar el perfil activo en el menú— consulta con su API key el listado de modelos del servidor y publica si el modelo está listo (`ui.profileCheck`) y su límite de contexto (`config.modelContextLimit`, real o `null` para el calculado); es el único que escribe ese límite, que no se guarda en el perfil. La telemetría solo lo muestra. Después, el resultado real de cada turno pone el estado (`reportTurn`, desde `generation-controller.js`): listo si el modelo respondió, error con su motivo si el fallo no llegó al modelo (`error.modelUnavailable` de `ChatAPI`). En el runner solo sirve para el límite de contexto: un turno que no llega al modelo lo informa su resultado (`error_kind`).
* **Prueba de conexión (`js/profile-test.js`):** «Probar» del editor de perfiles (`ui-profile-test.js` pinta el panel). Envía dos peticiones con `ChatAPI.streamChatCompletion`, el mismo camino que el chat: una respuesta corta y otra con una herramienta ficticia (`get_current_time`), con 60 s de plazo cada una. No escribe en `ui.profileCheck`, ni en la telemetría ni en la conversación.
* **Perfiles de conexión (`js/profile-repository.js`):** guardan únicamente la conexión y parámetros del modelo. Se sincronizan bidireccionalmente con SQLite al conectar por mayor `updatedAt`, replicando las API keys cifradas en `localStorage` bajo demanda mediante `zerochat/profiles/reveal`; una clave local que no se puede descifrar se descarta al subir el perfil, sin enviarla vacía, y `hasApiKey` pasa a ser el del servidor. Si el `serverId` del backend cambia, se ofrece fusionar con el servidor o cancelar sin borrar perfiles locales.

---

## 5. Presentación, diseño y accesibilidad

* **Tokens de diseño:** todos los colores, radios, sombras y capas provienen de `css/tokens.css`, sin valores de respaldo dentro de `var()`. Fuera de `css/tokens.css` no se escriben colores literales.
* **Familias semánticas:** los estados utilizan `--success`, `--warning`, `--danger`, `--info`, `--accent`, `--teal`, `--primary`, `--neutral` y sus variantes `-text`, `-soft`, `-soft-hover` y `-border`. Las superficies oscuras comunes a ambos temas (código, terminales) usan `--console-*`.
* **Iconografía:** prohibido usar emojis crudos en controles, insignias o acciones. Se emplean exclusivamente iconos SVG de `ChatIcons` (`js/icons.js`) o `<svg class="ui-icon">` del sprite de `zerochat.html`.
* **Diálogos:** avisos, confirmaciones y solicitudes de texto usan exclusivamente `ChatDialogs.alert`, `ChatDialogs.confirm` y `ChatDialogs.prompt` (`js/ui-dialogs.js`), esperando siempre su promesa con `await` (prohibido `alert()`, `confirm()` o `prompt()` nativos).
* **Mensajes programáticos en inglés:** cualquier mensaje inyectado programáticamente para el modelo se redacta en inglés. Fuera de `js/i18n.js`, ningún literal de cadena que no sea marcado HTML lleva caracteres propios del español (`tests/architecture/test_english_literals.js`).

---

## 6. Proveedores LLM, gestión de contexto y ejecución desatendida

* **Adaptadores de IA (`js/providers.js` y `js/providers-webllm.js`):**
  * Extienden `BaseProviderAdapter` (`openai`, `claude`, `gemini`, `ollama`, `openrouter`, `mirror`) o implementan la inferencia local en navegador (`WebLLM`), normalizando endpoints, streaming SSE, razonamiento (`reasoning_effort` / `thinking`, incluyendo `none` explícito y auto-recuperación ante HTTP 400 en `handleHttpError`), firmas de pensamiento (`thought_signature` en Gemini, `reasoning_signature` en Claude), llamadas a herramientas y puntos de caché de contexto (`cache_control` efímero con jerarquía estable de prefijo).
* **Gestión de ventana de contexto (`js/context-manager.js`):**
  * Agrupa el historial en bloques atómicos indivisibles (`groupIntoAtomicBlocks`: un mensaje `assistant` con `tool_calls`, todos sus resultados `tool` y el mensaje `user` de evidencia visual marcado con `TOOL_EVIDENCE_FLAG` forman un único bloque) para podar o compactar el historial antiguo sin romper nunca la secuencia de llamadas a herramientas exigida por los proveedores.
  * **Presupuesto de entrada** (`calculateInputBudget`): el contexto del modelo (`config.modelContextLimit`, que publica `ChatProfileCheck`; 128K de respaldo si el proveedor no lo da) menos 4096 tokens de salida y un 10 % de margen, con un mínimo de 1024. Cuentan el prompt de sistema, las definiciones de herramientas del paso, las imágenes y el desfase calibrado con los `promptTokens` reales del paso anterior.
  * **Dos niveles de tope para los resultados de herramientas** (`buildOptimizedContext`): los turnos cerrados (antes del último `user`) se podan a 4000 caracteres y pierden su evidencia visual; los pasos del turno en curso no se podan entre pasos (conservan datos y caché de prefijo) y llevan un techo individual de 64.000 caracteres y uno por lote de llamadas paralelas (30 % del presupuesto), que reparte el sobrante de los resultados cortos.
  * **Compactación** (`shouldCompress` / `compressHistory`): antes de cada paso, si lo que se enviaría (con la misma poda, no el historial crudo) alcanza el 70 % del presupuesto y los turnos cerrados desde el último checkpoint ocupan al menos el 20 %, se resumen solo esos turnos cerrados; el mensaje `user` y los pasos del turno en curso se conservan tal cual. La transcripción del resumidor se acota a su presupuesto y un resumen que falla no se reintenta en el mismo turno. Las ramas resumidas (`keepActiveTurn: false`) resumen todo.
  * **Turno en curso que no cabe**: se reserva el 45 % del presupuesto a los pasos recientes completos y los anteriores se podan a 4000 caracteres; si aun así se supera el 65 %, la ventana deslizante (contigua, sin huecos) descarta los pasos más antiguos y adjunta al `user` del turno una nota determinista con las llamadas omitidas (como mucho 4000 caracteres, conservando las más recientes). El corte avanza de una vez hasta ese 65 % y se mantiene mientras los pasos nuevos quepan, para no invalidar la caché KV en cada paso.
  * **Estado del corte**: lo guarda `activeTurnCut` (`{ cut }`), que crea cada `AgentRuntime.execute`, pasa a `buildOptimizedContext` por las opciones de `prepareMessages` y descarta al compactar o cambiar de modelo. `buildOptimizedContext` no guarda estado propio: sin `activeTurnCut` no hay histéresis.
* **Motor de herramientas y modo desatendido (`js/agent-core.js`, `js/run-mode.js`, `js/run-node.js`):**
  * Las especificaciones detalladas del bucle agéntico y de las herramientas nativas residen en [`js/tools/README.md`](./tools/README.md).
  * En modo ejecución desatendida (`--prompt`, `--conversation`, `--run-file` y «Ejecutar en servidor»), `js/run-node.js` y `js/headless-adapters.js` conectan los módulos UMD de dominio al servidor local sin requerir DOM ni tocar IndexedDB (`js/run-mode.js` solo lo carga el runner; los predicados de turno que también usa la interfaz, como `pendingAskUserQuestion`, viven en `js/message-turns.js`), reutilizando `ConversationService.buildSessionMetadata` y el mismo contexto de proyecto (`ChatProjectContext.turnContext`) que el navegador. Tanto el navegador (`generation-controller.js`) como el runner graban la conversación tras cada paso de herramientas (`onStepHistory`). En una ejecución `describeImages`, `run-mode.js` no hace el turno: `run-node.js` guarda la instrucción como mensaje del usuario y `js/rag-image-describer.js` (solo del runner) recorre las imágenes pendientes de la rama por `zerochat/run/rag/*`, salta las de formato que no está en `Utils.SAFE_IMAGE_MIME_TYPES` (como el JPEG 2000 que se extrae de los PDF; la misma lista que `knowledge_image`) y las de fuera de `minImageSide`/`maxImageMegapixels` (ancho y alto leídos de la cabecera PNG, GIF o JPEG con `imageDimensions`; si el formato no los da, solo cuenta el tope de bytes) y de `maxImageBytes` (`Utils.dataUrlByteSize`), reutiliza la descripción de una imagen idéntica ya descrita (`known`) sin llamar al modelo, pide una por imagen con `ChatAPI.streamChatCompletion` (instrucción, título, etiqueta, página y texto alrededor) e informa del avance en `step_text`, de cada imagen fallida como aviso y del consumo; un modelo inalcanzable a la primera sube como `model_unavailable` (perfil de respaldo) y `MAX_CONSECUTIVE_FAILURES` fallos seguidos, del modelo o al guardar, terminan la ejecución con error. Ni el panel ofrece ni el runner acepta el perfil Espejo (`registry.isMirror`), que no llama a ningún modelo. El resumen queda como respuesta.

---

## 7. Pruebas sin navegador

* **DOM solo en navegador:** las pruebas en Node (`unit/` e `integration/`) no tienen DOM. Los módulos de dominio no reciben elementos: el motor pinta a través de vistas (`ChatUIConversation.createTurnView`, `ChatToolCards.createCardView`) y los servicios reciben referencias y callbacks de presentación. Lo que pinta o lee elementos del DOM se prueba en `tests/browser/` con Playwright sobre la aplicación real. Está prohibido simular elementos con objetos planos o añadir guardas para Node en código de navegador.
* **Exportaciones limpias:** solo se exporta para probarla aislada una pieza que la aplicación ejecuta; nunca código, parámetros o inyecciones que solo usan las pruebas (criterios en [`tests/README.md`](../tests/README.md)).

---

## 8. Librerías de terceros (`js/vendor/`)

* **Origen único:** las librerías externas se declaran en `scripts/vendor-manifest.mjs`, se fijan a una versión exacta en `package.json` y se empaquetan con `npm run build:vendor` (esbuild) en IIFE clásicos versionados en `js/vendor/`, exponiendo un global (`ZeroChatOrama`, etc.). No se cargan desde CDN, con la única excepción documentada de WebLLM (`js/providers-webllm.js`), que descarga el módulo ESM fijado de `cdn.jsdelivr.net`, verifica su huella SHA-384 antes de cargarlo y lo ejecuta desde una URL `blob:`. `build:vendor` regenera automáticamente `licenses/` y `THIRD_PARTY_NOTICES.md`.
* **Arranque o bajo demanda:** solo las librerías con `onDemand: false` se cargan en `zerochat.html` y entran en `PRECACHE_ASSETS` de `sw.js`. El resto se carga al primer uso con `await ChatVendorLoader.load('<id>')` (`js/vendor-loader.js`), tanto en navegador como en el runner de Node (`ChatRunnerSource`), y el Service Worker las cachea entonces (sin conexión ni caché, rechaza con `code: 'VENDOR_UNAVAILABLE'`).
* **Documentos ofimáticos y HTML (`js/office-parser.js`, `js/html-document.js`):** `ChatOfficeParser` es el único consumidor de `mammoth` y `fflate` (con límites contra zip bombs: entradas XML de hasta 50 MB, 200 MB descomprimidos por documento —suma de `Math.max(originalSize, size)`, que fflate no deja superar; un DOCX llega a mammoth ya descomprimido así y reempaquetado sin comprimir, porque JSZip no tiene topes—, hojas de hasta 500 filas × 50 columnas, máx. 40 imágenes de 10 MB) y devuelve `{ text, images }` con el mismo contrato que el lector de PDF (`rag-image://__DOC_ID__:<id>`). `ChatHtmlDocument.parseHtml` usa `DOMParser` en navegador o un árbol ligero en el runner de Node.js.

---

## 9. Transporte web y política de proxies (`js/web-browser.js`, `js/web-search.js`)

* **Transporte unificado (`ChatWebBrowser.webFetch`):** único punto de salida y de validación (`validateUrlForFetch`: solo `http`/`https`, bloqueando metadatos cloud, loopback, rangos privados y notaciones numéricas de IP) para todas las herramientas web (`search_web`, `fetch_web_page`, `download_image`).
* **Rutas con y sin backend:**
  * Con el backend conectado (`isConnected()`), toda petición web va por `zerochat/web/fetch` (con revalidación anti-SSRF en cada salto de redirección y control de frecuencia por dominio).
  * Sin backend, las lecturas textuales (`binary: false`: `search_web` sobre DuckDuckGo HTML y `fetch_web_page`) usan Jina Reader (`r.jina.ai` con `X-Return-Format: html`), y las descargas binarias (`binary: true`: documentos PDF u ofimáticos de `fetch_web_page` y `download_image`) hacen un `fetch` directo del navegador (sujeto a CORS). No se encadenan otros proxies públicos: cualquier bloqueo o error llega con su explicación al modelo.

---

## 10. Caché de políticas de seguridad en cliente (`js/tool-security.js`)

* **Caché en memoria sin persistencia local:** `ChatToolSecurity` es un espejo en memoria del último estado exportado por el backend (`AccessController` en SQLite), sin guardar nada en `localStorage`, `sessionStorage` ni IndexedDB. Conserva `policies` tal cual (`allowAll` booleano por proyecto, `directoryRules` y `commandPatterns` con la forma `{ global, project, session }`), notifica a sus suscriptores (`subscribe`) y `snapshot()` entrega la copia para ejecuciones en servidor.
* **Lecturas síncronas y mutaciones por RPC:** la UI lee el estado con getters síncronos (`getToolPolicy`, `getCommandPatterns`, `getServerPolicy`, `getDirectoryRules`, `getAllowAll`) y envía cambios parciales con `zerochat/security/update` (`setToolPolicy`, `setServerPolicy`, `setDirectoryRules`, `addDirectoryRule`, `setAllowAll`, `setCommandPatterns`), adoptando atómicamente el estado exportado que devuelve el servidor.
* **Sincronización sin consultas sueltas:** las políticas llegan incluidas en `initialize`, `zerochat/project/set_directory`, `zerochat/security/update` y `zerochat/security/authorize`. El frontend no normaliza rutas ni resuelve enlaces simbólicos: toda evaluación de rutas reside en el backend.

---

## 11. Entorno de ejecución por proyecto (`js/config-store.js`, `js/mcp.js`, `js/mcp-external.js`)

* **Ajustes globales frente a ajustes del proyecto:** la configuración separa las preferencias globales del usuario (`Idioma`, `Tema`, `Modo proyecto`, `Conexión`, persistidas en `runtime_config_v2`) del entorno propio del proyecto activo (`Modelo` del perfil activo, `Herramientas`, `MCP` con el navegador de Playwright en su tarjeta —`ui-browser.js`, que guarda `browserConfig` al cambiarlo—, `Ramas RAG activas`, `Permisos`).
* **Instrucciones del sistema:** el único prompt configurable es `systemDataPrompt`, del entorno del proyecto (Ajustes › Instrucciones); el perfil no lleva prompt. `null` en el entorno significa las predeterminadas de `defaults.js` (`CONFIG_DEFAULTS.systemDataPrompt`): Ajustes guarda `null` si el campo queda vacío o igual a ellas, para que el proyecto siga al texto predeterminado si cambia.
* **Aplicación y conciliación de servicios MCP:** al conectar (`initialize`), cambiar de carpeta (`setProjectDirectory`), recuperar un proyecto perdido, iniciar sin conexión (aplicando el entorno `general`) o arrancar `--prompt`/`--conversation` (`RunMode.start`), `ChatConfig.applyProjectEnvironment` aplica el entorno del proyecto (y respalda en el navegador solo el de `general`, el único que rige sin conexión) y `McpManager.reconcileProjectServers` concilia en serie los servicios MCP externos deteniendo los que sobran y arrancando los configurados para ese proyecto (incluido `playwright` cuando `browser === 'playwright'`).
