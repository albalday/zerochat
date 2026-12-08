# Especificación de implementación: RAG unificado sin backup/restore y con mezcla de ramas (M108-T23..T28)

Este documento detalla los contratos, archivos, invariantes y bordes de prueba para completar el cierre del hito **M108** sustituyendo la tarea descartada `M108-T12` (*Volcar local<<>>servidor*). Se elimina en `M108-T28` tras trasladar los contratos definitivos a `docs/architecture.md`, `py/README.md`, `js/README.md`, `js/tools/README.md` y `help/`.

> **Invariante de ejecución por tareas:** `tests/architecture/` exige en cada commit cero definiciones Python sin consumidor, cero funciones JS muertas, cero claves `i18n` sin uso, cero selectores CSS huérfanos y `zerochat.py` sincronizado con `py/`. Por ello el trabajo se divide en **cortes verticales (`T23`..`T28`)** donde cada tarea deja la suite aplicable y `npm run test:architecture` en verde.

---

## 1. Decisiones de diseño cerradas

1. **Sin backup, restore ni volcado JSON/gzip:**
   - Se elimina por completo `js/rag-backup.js` (formato `zerochat-knowledge`), el RPC `zerochat/rag/documents/read` (`rag_read_document`), `readDocumentContent` en ambos adaptadores y todos los controles de exportar/importar en el panel.
   - En el servidor, cada rama es un único fichero SQLite autocontenido en `~/zerochat/rag/<branchId>.db` (tablas `meta`, `documents`, `chunks`, `chunks_fts`, `images`, `image_descriptions`). `zerochat.db` no guarda ningún metadato del RAG salvo la lista `serverRagBranchIds` del entorno de cada proyecto (`project_environments`). Listar ramas es escanear `~/zerochat/rag/*.db`; hacer copia o mover a otra máquina es copiar el fichero `.db`.

2. **Nombres de fichero legibles (`<slug>.db`) en `~/zerochat/rag/`:**
   - Al crear una rama en el servidor (`rag_create_branch`), `branchId` ya no es `branch_<uuid4>`: se genera un slug legible del nombre (`_rag_slug_id(name)`):
     - Normalizar con `NFKD` eliminando marcas diacríticas, pasar a minúsculas, sustituir cualquier secuencia fuera de `[a-z0-9]+` por `-`, recortar `-` iniciales/finales y truncar la base a 72 caracteres (si queda vacía, usar `"branch"`).
     - Si `<slug>.db` no existe en `get_rag_dir()`, usar `<slug>`; si ya existe, probar `<slug>-2`, `<slug>-3`, … reservando el fichero sin pisar uno existente (`O_CREAT | O_EXCL` / `FileExistsError`).
     - `RAG_ID_PATTERN = r"[A-Za-z0-9_-]{1,80}"` (`validate_rag_id`) se mantiene intacto: tanto los nuevos `<slug>.db` como cualquier `branch_<uuid>.db` previo o `.db` copiado/renombrado a mano son válidos sin migración.
   - En `_rag_branch_of(branch_id, conn)` (`py/rag/store.py`), si `meta.get("name")` falta o está vacío, caer a `branch_id` (`meta.get("name") or branch_id`), simétrico con `active_knowledge_branches`.

3. **IndexedDB como una única rama local fija (`browser:local`), sin selector de entorno (`ragSource`):**
   - Desaparecen `ragSource` (`'browser' | 'server'`), `usesServerRag` y `usesBrowserRag`.
   - IndexedDB deja de gestionar múltiples ramas: representa **una única rama local fija** con identificador constante `BROWSER_RAG_BRANCH_ID = 'browser:local'` (el carácter `:` impide por construcción cualquier colisión con un `<id>.db` del servidor, acotado a `[A-Za-z0-9_-]{1,80}`).
   - La rama `browser:local` existe siempre (no se crea ni se borra como entidad; ofrece **«Vaciar»** para borrar todos sus documentos conservando su idioma, descripción y nombre personalizado opcional).
   - Su activación por proyecto se guarda en el navegador como un mapa ligero `{ [projectEnvironmentKey]: true }` (`localRagActive` booleano en `ChatConfig`); en el runner de Node (`js/run-mode.js`) `localRagActive` es siempre `false` porque no existe IndexedDB.

4. **Un único juego de 4 herramientas (`knowledge_*`) con mezcla federada (RRF):**
   - Se retiran las 4 herramientas nativas heredadas (`search_knowledge_base`, `list_documents`, `read_knowledge_chunk`, `read_knowledge_image`) y sus heurísticas antiguas (`scope`, `documentHint`, `10K/10Q`, `chunkIds` múltiples).
   - Se crean en `js/tools/builtin/` las 4 herramientas nativas unificadas con el mismo nombre y esquema que Python (`knowledge_search`, `knowledge_documents`, `knowledge_read`, `knowledge_image`).
   - **Evitar colisión en `ToolRegistry`:** en `js/mcp.js` (`discoverTools`), las herramientas locales marcadas con `rt.metadata?.knowledge === true` **no se registran** como herramientas MCP en `ToolRegistry` (`if (isKnowledge) continue;`). Así:
     - `BUILTIN_TOOL_MODULES` es el único dueño de `knowledge_*` en el motor JS (navegador y runner de Node), sin sobrescrituras al conectar ni borrados en `unregisterProvider` al desconectar.
     - Python conserva `KNOWLEDGE_TOOLS` en `LOCAL_TOOLS_DEFINITIONS` y `LOCAL_TOOL_HANDLERS`, de modo que `tools/call` funciona cuando JS delega en el servidor (chat o runner de Node) y `py/run_mode/acp_tools.py` sigue exponiéndolas sin cambios a los agentes CLI (`agy-cli`, `claude-cli`, `codex-cli`, `copilot-cli`).
   - **Regla de visibilidad y ejecución según modo:**
     - Ramas efectivas en chat ejecutado en el navegador: `(config.localRagActive ? [localBranch] : [])` + `(mcpConnected ? config.serverRagBranches : [])`.
     - Ramas efectivas en ejecución de servidor (`isServerMode` / runner de Node / agentes CLI): únicamente `config.serverRagBranches` (los procesos del servidor no leen el IndexedDB del navegador).

---

## 2. Contrato de resolución federada en `ChatRagService`

Cuando al menos una rama efectiva está activa (`hasActiveKnowledge(config)`), cada herramienta `knowledge_*` despacha según las ramas activas del turno:

1. **Solo ramas del servidor activas** (incluye 100 % de ejecuciones en runner de Node):
   - `knowledge_search`, `knowledge_documents` y `knowledge_read` delegan directamente en `McpManager.client.callTool(toolName, args, { signal })` y devuelven su texto.
   - `knowledge_image` delega en `callTool('knowledge_image', { ref }, { signal })`, parsea el JSON `{ success, ref, label, page, mime_type, image_base64 }` (o error) y construye `dataUrl: "data:" + mime_type + ";base64," + image_base64` para que `ChatEngine` adjunte la evidencia visual igual que en local.
2. **Solo la rama `browser:local` activa** (con o sin backend conectado):
   - Resuelve 100 % en local sobre `ChatRagStorage` + `ChatRagIndex` sin llamadas de red, aplicando exactamente los mismos topes y formato de salida que `py/tools/knowledge.py`.
3. **Mezcla activa (`browser:local` + 1..N ramas `.db` del servidor en chat del navegador):**
   - `knowledge_read({ chunk_id, before = 0, after = 0 })`:
     - Parsea `chunk_id` con el mismo patrón `^([A-Za-z0-9_-]{1,80})(?:[#:/](?:chunk:?)?(\d{1,6}))?$`.
     - Consulta `await RagStorage.getDocumentById(documentId)`. Si existe en IndexedDB, lee los fragmentos locales `[order - before .. order + after]` con truncado exacto a `KNOWLEDGE_READ_MAX_CHARS`; si no existe en IndexedDB, delega en `callTool('knowledge_read', { chunk_id, before, after }, { signal })`.
   - `knowledge_image({ ref })`:
     - Parsea `rag-image://<documentId>:<imageId>` (con o sin prefijo `rag-image://`).
     - Consulta `await RagStorage.getDocumentById(documentId)`. Si pertenece a IndexedDB, lee la imagen local (convirtiendo CMYK si aplica, validando MIME y tope `READ_FILE_IMAGE_MAX_BYTES`); si no existe en IndexedDB, delega en `callTool('knowledge_image', { ref }, { signal })`.
   - `knowledge_documents({ filter = '' })`:
     - Ejecuta en paralelo la lectura filtrada de `browser:local` y `McpManager.manager.request('zerochat/rag/documents', { filter }, { signal })`.
     - Concatena las entradas (`- <title> (document_id: <id>, chunks: <n>, images: <m>) [branch: <name>, <language>]`), aplica el tope `KNOWLEDGE_LIST_MAX` con el aviso `[... X more documents not shown: pass filter to narrow the list]` en `N+1`, e incluye la cabecera `Branches: ...` con todas las ramas activas.
   - `knowledge_search({ query, document = '', limit = KNOWLEDGE_DEFAULT_RESULTS })`:
     - Ejecuta en paralelo la búsqueda local en Orama (con filtro `document` por `id`, `title` o `path`, y tope `KNOWLEDGE_RESULTS_PER_DOCUMENT` cuando `document` está vacío, obteniendo hasta `limit` impactos con su `rank` `1..k` y `matched` términos cubiertos tras plegar diacríticos y stopwords) y `McpManager.manager.request('zerochat/rag/search', { query, document, limit }, { signal })`.
     - Fusiona los impactos locales y los de cada rama del servidor ordenando por `(-matched, -1 / (KNOWLEDGE_RRF_K + rank))` (Reciprocal Rank Fusion idéntico a `py/tools/knowledge.py`), recorta a `limit` (`1..KNOWLEDGE_MAX_RESULTS`) y formatea la salida `[KNOWLEDGE SEARCH ...]` anotando `[branch: <name>]` cuando hay más de una rama activa.

---

## 3. Secuencia de tareas (cada una deja la suite en verde)

### `M108-T23` — Backend RAG: nombres legibles `<slug>.db` y consultas estructuradas `zerochat/rag/search|documents`
- **`py/rag/store.py`:**
  - Implementar `_rag_slug_id(name: str) -> str` y creación sin colisión (`<slug>`, `<slug>-2`, …) en `rag_create_branch`.
  - En `_rag_branch_of`, usar `meta.get("name") or branch_id`.
- **`py/tools/knowledge.py`:**
  - Extraer `knowledge_search_hits(query, document="", limit=KNOWLEDGE_DEFAULT_RESULTS, ctx=None) -> dict` y `knowledge_document_items(filter="", ctx=None) -> dict`, reutilizados por `knowledge_search` y `knowledge_documents`.
- **`py/rag/rpc.py`:**
  - Añadir en `_RAG_TABLE` (con `ctx`, UI-only): `"zerochat/rag/search"` y `"zerochat/rag/documents"`, delegando en `knowledge_search_hits` y `knowledge_document_items`.
- **Compilación y pruebas:** `npm run build:backend`; pruebas en `tests/infrastructure/py/test_rag_store.py` y `test_knowledge_tools.py` (slugs legibles, colisiones `-2`/`-3`, nombres no-ASCII → `"branch"`, `.db` copiado sin `meta.name`, y RPCs `zerochat/rag/search|documents`); validar `npm run lint`, `npm run test:infrastructure`, `npm run test:architecture`.

### `M108-T24` — Retirada vertical de backup y restore en backend, frontend y UI
- **Backend (`py/rag/store.py`, `py/rag/rpc.py`):** eliminar `rag_read_document` y `"zerochat/rag/documents/read"`; recompilar `npm run build:backend`.
- **Frontend (`js/rag-backup.js`, `js/rag-local-source.js`, `js/rag-server-source.js`, `js/rag-ui.js`, `zerochat.html`, `sw.js`, `js/i18n.js`, `css/`):**
  - Borrar `js/rag-backup.js` y quitarlo de `zerochat.html` y `sw.js`.
  - Eliminar `readDocumentContent` / `readAll` de `rag-local-source.js` y `rag-server-source.js`.
  - Eliminar de `js/rag-ui.js` los botones, inputs, handlers y mensajes de importar y exportar ramas, junto con sus claves `i18n` ES/EN y estilos CSS que queden sin uso.
- **Pruebas:** borrar `tests/integration/test_rag_backup.js`, actualizar `test_rag_store.py` y `test_rag_server_source.js`; validar `npm run lint`, `npm run test:unit`, `npm run test:infrastructure`, `npm run test:integration`, `npm run test:browser`, `npm run test:architecture`.

### `M108-T25` — Almacén local de rama única (`browser:local`) en IndexedDB y constantes `KNOWLEDGE_*` compartidas
- **`js/defaults.js` y `tests/architecture/test_backend_hygiene.js`:**
  - Añadir `BROWSER_RAG_BRANCH_ID: 'browser:local'`, `localRagActive: false` en `CONFIG_DEFAULTS` y constantes `KNOWLEDGE_MAX_QUERY_CHARS`, `KNOWLEDGE_DEFAULT_RESULTS`, `KNOWLEDGE_MAX_RESULTS`, `KNOWLEDGE_RESULTS_PER_DOCUMENT`, `KNOWLEDGE_LIST_MAX`, `KNOWLEDGE_READ_MAX_NEIGHBORS`, `KNOWLEDGE_READ_MAX_CHARS`, `KNOWLEDGE_RRF_K`, verificadas contra `py/tools/knowledge.py` en `test_backend_hygiene.js`.
- **`js/storage-db.js`, `js/ragStorage.js`, `js/rag-index.js`:**
  - Subir `DB_VERSION` a `8`; sustituir `ragBranches` por `ragMeta` (`rag_meta`, `keyPath: 'key'`) y quitar índices `by_branchId`.
  - Monorrama en `ragStorage.js`: `getLocalBranch()`, `updateLocalBranch(fields)`, `clearDocuments()` y operaciones de documentos/fragmentos/imágenes sin `branchId`.
  - Índice Orama único en `rag-index.js` (`invalidate()`, `search(...)`).
- **`js/storage.js`, `js/config-store.js`, `js/run-mode.js`, `js/rag-local-source.js`:**
  - Sustituir `loadRagBranchSelections`/`saveRagBranchSelections`, `activeRagBranchIds` y `pruneRagBranchSelections` por `local_rag_selection_v1` (`loadLocalRagSelections`/`saveLocalRagSelections`) y booleano `localRagActive` (`setLocalRagActive(projectKey, active)`, forzado a `false` en `run-mode.js`).
  - Adaptar `rag-local-source.js` a la rama fija `BROWSER_RAG_BRANCH_ID` añadiendo `clearBranch()` (manteniendo interfaz compatible con `rag-ui.js` y `rag-service.js` hasta `T26`/`T27`).
- **Pruebas:** actualizar `test_rag_storage.js`, `test_rag_index.js`, `test_storage.js` y `tests/helpers/rag-data.js`; validar `npm run test:unit`, `npm run test:integration`, `npm run test:architecture`.

### `M108-T26` — Unificación de las 4 herramientas `knowledge_*` y despacho federado (local, servidor y mezcla RRF)
- **`js/tools/builtin/`, `js/agent-core.js`, `zerochat.html`, `sw.js`, `tests/architecture/test_html_sinks.js`:**
  - Reemplazar `list-documents.tool.js`, `search-knowledge-base.tool.js`, `read-knowledge-chunk.tool.js`, `read-knowledge-image.tool.js` por `knowledge-search.tool.js`, `knowledge-documents.tool.js`, `knowledge-read.tool.js`, `knowledge-image.tool.js` (`isAvailable: config => ChatRagService.hasActiveKnowledge(config)`).
- **`js/mcp.js`:**
  - En `discoverTools`, omitir el registro en `ToolRegistry` de herramientas locales con `rt.metadata?.knowledge === true` (`if (isKnowledge) continue;`).
- **`js/rag-service.js`, `js/chat-engine.js`, `js/generation-controller.js`:**
  - Implementar `hasActiveKnowledge`, `buildKnowledgeSystemContext` único y los 4 métodos federados `knowledgeSearch`, `knowledgeDocuments`, `knowledgeRead`, `knowledgeImage` según §2 (solo local, solo servidor vía `callTool`, y mezcla RRF / enrutamiento por `documentId`), teniendo en cuenta que `localRagActive` solo cuenta fuera de ejecuciones en servidor.
- **Pruebas:** actualizar `tests/integration/test_rag_service.js` (los 3 modos + bordes exactos `N` y `N+1` de `KNOWLEDGE_LIST_MAX` y `KNOWLEDGE_READ_MAX_CHARS`) y `test_context_cache_architecture.js` si aplica; validar `npm run test:unit`, `npm run test:integration`, `npm run test:architecture`.

### `M108-T27` — Panel RAG unificado y retirada de `ragSource` (`usesServerRag` / `usesBrowserRag`)
- **`js/defaults.js`, `js/config-store.js`, `js/run-mode.js`, `js/rag-ui.js`, `zerochat.html`, `css/`, `js/i18n.js`:**
  - Retirar definitivamente `ragSource`, `usesServerRag`, `usesBrowserRag` y `#rag-source-group`.
  - Presentar en `js/rag-ui.js` una única lista contextual de ramas:
    - **Sin conexión (chat navegador):** solo la rama fija `browser:local` (interruptor, botón «Vaciar» cuando `documentCount > 0`, detalle con edición de nombre/idioma/descripción y dropzone; sin `+ Nueva rama` ni borrar rama).
    - **Con conexión (chat navegador):** lista unificada con `browser:local` (etiqueta «Navegador» y «Vaciar») + todas las ramas `.db` del servidor (con «Borrar»); `+ Nueva rama` crea directamente en el servidor; interruptores independientes mezclables y «Activar/Desactivar todas» sobre las visibles; tarjeta de descripción de imágenes por visión solo en ramas del servidor.
    - **Modo ejecución en servidor (`isServerMode` / perfil CLI conectado):** `browser:local` oculta (o deshabilitada con nota «Solo en chat del navegador») mostrando solo ramas del servidor; `#btn-open-rag` cuenta las ramas efectivas del modo actual.
  - Limpiar claves `i18n` ES/EN y estilos CSS huérfanos.
- **Validación:** `npm run test:unit`, `npm run test:integration`, `npm run test:browser`, `npm run test:architecture`.

### `M108-T28` — Documentación, ayuda ES/EN, retirada del borrador y validación completa
- Actualizar `docs/architecture.md` (§2.2 y §2.3), `py/README.md`, `js/README.md` y `js/tools/README.md`.
- Actualizar `help/` en español e inglés (páginas de RAG y herramientas): lista única de ramas mezclables, ausencia de backup/restore JSON y copia directa de ficheros `<slug>.db` en `~/zerochat/rag/`.
- Eliminar `docs/M108-rag-unificado.md`.
- Ejecutar `npm run build:backend`, `npm run lint` y todos los niveles de `AGENTS.md` §4 (`test:unit`, `test:infrastructure`, `test:architecture`, `test:integration`, `test:browser`).
- Registrar al cerrar con `task.py done M108-T28 -d "Supersedes M108-D1 and M108-D4: ..."` el nuevo contrato unificado en `.zerochat/log.md`.
