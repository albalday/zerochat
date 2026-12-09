# Plan

<!-- Hitos M1 a M90 archivados en .zerochat/archive/ -->

## M91 Adjuntos en el MCP de correo: closed 2026-11-25

## M92 Acciones durante un turno en marcha: closed 2026-11-25

## M93 Correcciones del navegador de agentes: closed 2026-11-25

## M94 Consolidación de la memoria privada de los agentes tras la compactación del 2026-11-25: closed 2026-11-26

## M95 Auditoría 10.48.1: closed 2026-11-26

## M96 Esquema único de agentes (.md), controlador y subagentes: closed 2026-11-26

## M97 Arreglos pequeños agentes: closed 2026-11-29

## M98 Auditoría 10.51.0: closed 2026-11-28

## M99 Validación 10.50.0..HEAD: closed 2026-11-28

## M100 Ajustes de 11.0.0: closed 2026-12-01

## M101 Mejoras en agentes: closed 2026-12-01

## M102 Panel de proyecto y subagentes con agentes externos: closed 2026-12-01

## M103 Perfiles de agentes CLI (agy-cli): agentes externos como perfiles: closed 2026-12-05

## M104 Simplificación de uso y código: closed 2026-12-05

## M105 Simplificación del panel RAG: closed 2026-12-06

## M106 Simplificación estructural (auditoría 11.21): closed 2026-12-06

## M107 Edición y borrado en el navegador de ficheros: closed 2026-12-06

## M108 RAG en backend
Goal: RAG unificado sin backup/restore: una base SQLite autocontenida con FTS5 y nombre legible (<slug>.db) por rama en ~/zerochat/rag/ (cuyo respaldo o traspaso es copiar el fichero .db) para el chat, el runner y los agentes CLI, más una única rama local fija en IndexedDB del navegador, presentadas en una sola lista contextual y mezclables bajo las 4 herramientas knowledge_*.
Done when: sin selector Navegador/Servidor ni exportar/importar JSON, el panel muestra una sola lista con la rama fija del navegador (con Vaciar) y las ramas *.db escaneadas en ~/zerochat/rag/ (solo estas últimas en ejecuciones de servidor y agentes CLI); en el chat del navegador se pueden activar ramas locales y del servidor a la vez resueltas por las 4 herramientas knowledge_* (RRF en búsqueda y enrutamiento por documento en lectura/imagen); documentación y ayuda ES/EN al día y pasan todos los niveles de AGENTS.md §4 y el lint.
- [x] M108-T1 RAG 100% local: sacar activeRagBranchIds del entorno de proyecto del servidor (db.py, validador, tope, py/README) y guardar la selección de ramas por proyecto solo en el navegador; descartar ids sin rama en IndexedDB y quitar la rama borrada de todos los proyectos (retoma M105-T3) (2026-12-06)
- [x] M108-T2 Extraer la interfaz de almacenamiento común del panel RAG (local IndexedDB) sin cambiar el comportamiento (2026-12-06)
- [x] M108-T3 RAG de servidor: una base SQLite por rama en ~/zerochat/rag/<branchId>.db (meta, documentos, fragmentos FTS5, imágenes), RPC de gestión y subida por partes de lo ya extraído (2026-12-06)
- [x] M108-T4 Herramientas RAG en Python (búsqueda FTS5, listar documentos, leer fragmento con vecinos, leer imagen) y selección de ramas por proyecto en el servidor (2026-12-06)
- [x] M108-T5 Adaptador del panel al backend: selector Navegador/Servidor y reparto de herramientas JS o Python según la base elegida (2026-12-06)
- [x] M108-T6 Documentación (architecture, py/README, js/README) y ayuda ES/EN del RAG de servidor (2026-12-06)
- [x] M108-T7 Fuente única y paridad de contratos RAG: formatos, idiomas y topes de rama compartidos entre JS y Python (con test de arquitectura), predicado usesBrowserRag único, reutilización de patrones de id en knowledge.py sin código muerto y soporte de punto en sanitizeImageUrl (2026-12-06)
- [x] M108-T8 Imágenes, almacén y respaldos RAG de extremo a extremo: bloque MCP image para agentes CLI y límites/MIME simétricos con read_file en knowledge_image, conversión CMYK/WebP y tope de 6 MiB en ingesta, conservación de document.path en respaldos, permisos 0600/errores en store.py y pruebas de bordes y AcpToolServer (2026-12-06)
- [x] M108-T9 Recuperación, lectura y contexto en knowledge_*: tokenización sin _ alineada con unicode61, stopwords, tope por documento antes de LIMIT y cobertura de términos antes de RRF en knowledge_search, separador --- y alias de chunk en knowledge_read, exposición de nombre/idioma/descripción de ramas activas y filtro de ramas existentes en AcpToolServer (2026-12-06)
- [x] M108-T10 Sincronización, errores, cancelación y ahorro de RPC en el panel RAG: refresco con modo servidor y chats de agente, reversión y aviso si falla saveProjectEnvironment, poda persistente de ramas borradas en disco, feedback visible y maxlength en el editor, AbortSignal en subida por partes y eliminación de llamadas branches/list duplicadas (2026-12-06)
- [x] M108-T11 Descripciones de imágenes en la base del servidor: tabla image_descriptions (sin migración), RPC de pendientes/guardar/contar, descripción indexada en FTS junto al fragmento que la referencia, pruebas (2026-12-06)
- [x] M108-T12 Volcar local<<>>servidor: exportación/importación de bases RAG entre almacén local e servidor, incluidas las descripciones de imágenes (dropped: sustituido por RAG unificado sin backup/restore: una única rama local en IndexedDB, ramas SQLite <slug>.db copiables en disco y mezcla federada con knowledge_* (M108-T23..T27))
- [x] M108-T13 Trabajo de descripción de imágenes: modo del runner que recorre las imágenes pendientes de una rama con el perfil elegido (filtros de tamaño, sin repetidas por hash, reanudable, parable), progreso en step_text y registro en el historial de Agentes (2026-12-06)
- [x] M108-T14 Panel de descripción de imágenes: contadores imágenes/descritas consultados al abrir la rama, lanzamiento con perfil y filtros, i18n ES/EN y ayuda (2026-12-06)
- [x] M108-T15 Evitar parpadeo inicial (FOUC) y alinear botones de cabecera en openTextInNewTab (2026-12-06)
- [x] M108-T16 Descripción de imágenes sin razonamiento: describeImages usa reasoning none salvo que el run-file indique otro (2026-12-07)
- [x] M108-T17 Topes de imagen por dimensiones en describeImages: lado mínimo en píxeles y megapíxeles máximos leídos de la cabecera PNG/JPEG/GIF, maxImageBytes como tope de transporte (2026-12-07)
- [x] M108-T18 Descripción de imágenes: saltar las de formato no admitido para visión (JPEG 2000 de PDF) con SAFE_IMAGE_MIME_TYPES en lugar de contarlas como fallos del modelo (2026-12-07)
- [x] M108-T19 Robustez de la descripción de imágenes: excluir el perfil espejo (panel y RPC), contar los fallos al guardar como fallos seguidos y recortar en el servidor la descripción que pase de RAG_MAX_IMAGE_DESCRIPTION_CHARS (2026-12-07)
- [x] M108-T20 Mantener el proyecto de la pestaña tras una reconexión del servidor local (2026-12-07)
- [x] M108-T21 Lado mínimo por defecto de 100 px al describir imágenes: salta iconos y logos pequeños (2026-12-07)
- [x] M108-T22 Indicar prioridad del RAG local activo frente a búsqueda web en prompt de sistema y knowledge_search (2026-12-07)
- [x] M108-T23 Backend RAG (py/rag/store.py, py/rag/rpc.py, py/tools/knowledge.py): slugs legibles <slug>.db sin colisión en ~/zerochat/rag/ y fallback de nombre a stem, extracción de knowledge_search_hits y knowledge_document_items con RPCs UI-only zerochat/rag/search|documents, build:backend y tests Python (ver docs/M108-rag-unificado.md) (2026-12-08)
- [x] M108-T24 Retirada vertical de backup y restore: eliminar rag_read_document y zerochat/rag/documents/read en Python, borrar js/rag-backup.js (y de zerochat.html/sw.js) y readDocumentContent en ambos sources, quitar botones/flujos de importar y exportar en js/rag-ui.js con sus claves i18n ES/EN y estilos CSS huérfanos, build:backend y tests (ver docs/M108-rag-unificado.md) (2026-12-08)
- [x] M108-T25 Almacén local de rama única (browser:local) en IndexedDB y constantes KNOWLEDGE_* compartidas: DB_VERSION 8 sin rag_branches ni by_branchId en js/storage-db.js, js/ragStorage.js y js/rag-index.js monorrama con clearDocuments, booleano localRagActive por proyecto en js/storage.js y js/config-store.js (false en run-mode.js), adaptación de js/rag-local-source.js y paridad KNOWLEDGE_* en js/defaults.js y test_backend_hygiene.js (ver docs/M108-rag-unificado.md) (2026-12-08)
- [x] M108-T26 Unificación de las 4 herramientas knowledge_* y resolución federada: reemplazar builtin RAG tools por knowledge-search|documents|read|image.tool.js (zerochat.html, sw.js, agent-core.js, test_html_sinks.js), omitir registro MCP de metadata.knowledge en js/mcp.js para evitar colisión en ToolRegistry, despacho local/servidor/mezcla (RRF en búsqueda, documentId en read/image) y prompt de sistema único en js/rag-service.js y js/chat-engine.js con pruebas de mezcla y bordes N/N+1 (ver docs/M108-rag-unificado.md) (2026-12-08)
- [x] M108-T27 Panel RAG unificado y retirada de ragSource/usesServerRag/usesBrowserRag (js/rag-ui.js, js/defaults.js, js/config-store.js, zerochat.html, css/, js/i18n.js): retirar selector Navegador/Servidor, presentar una sola lista contextual (browser:local fija con Vaciar + ramas SQLite del servidor mezclables en chat, solo ramas del servidor en modo servidor/CLI) y limpiar claves i18n ES/EN y CSS huérfanos (ver docs/M108-rag-unificado.md) (2026-12-08)
- [x] M108-T28 Documentación, ayuda ES/EN y validación final de M108: actualizar docs/architecture.md, py/README.md, js/README.md, js/tools/README.md y help/ ES/EN (copia directa de <slug>.db y lista única mezclable), eliminar el borrador docs/M108-rag-unificado.md, validar todos los niveles de AGENTS.md §4 y lint y registrar decisión Supersedes M108-D1/M108-D4 (2026-12-08)
- [x] M108-T29 Cargar las herramientas knowledge_* en el runner de Node (rag-service sin IndexedDB/Orama al cargar) (2026-12-08)
- [x] M108-T30 Retirar la creación de image_descriptions en ramas anteriores (_rag_descriptions): sin compatibilidad, el esquema de cada rama ya la incluye (2026-12-08)
- [x] M108-T31 Sincronización de ramas activas del servidor y simetría de contratos en knowledge_*: actualizar config.serverRagBranches al editar rama activa, basar disponibilidad/poda en serverRagBranches existentes en disco sin RPC extra (incluyendo cambio de proyecto), normalizar ref a rag-image:// en knowledge_image, ordenar escritura servidor->local en setActiveBranchIds y validar KNOWLEDGE_MAX_QUERY_CHARS en JS y zerochat/rag/search (ver docs/M108-pulido-rag.md) (2026-12-08)
- [x] M108-T32 Retirada de restos de compatibilidad, lecturas redundantes y duplicaciones en RAG: quitar rag_image_count_reload y conversión CMYK en lectura (rag-service/markdown), llevar pageStart/pageEnd en Orama retirando getChunkById/parseChunkAlias, unificar KNOWLEDGE_STOPWORDS con test de paridad, reutilizar dataUrlByteSize, limpiar exports/campos sin consumidor en ragStorage e ingestionEngine y eliminar docs/M108-pulido-rag.md (ver docs/M108-pulido-rag.md) (2026-12-08)
- [x] M108-T33 Pass --allow-net to the Node.js runner on Node 25+ (ERR_ACCESS_DENIED on Termux) (2026-12-09)
- [x] M108-T34 Launch agents, --run-file and image description in projects without a saved environment, using the same defaults as the UI (2026-12-09)

## M109 Simplificación del control de permisos y reglas por expresiones
Goal: Simplificar el control de permisos como filtro pragmático de errores del modelo: separar el control de rutas (`directoryRules`) de las reglas de acción, evaluar comandos y herramientas mediante expresiones con comodines (`allow` / `ask:` / `deny:`) por especificidad, y analizar shell y rutas en modo fail-open ante sintaxis dudosa.
Done when: `git *` (y `*`) permiten cualquier variante dentro de las rutas autorizadas respetando frenos `ask:`/`deny:` más específicos; redirecciones locales, tuberías, URLs, saltos de línea, subshells y carpetas `R:` de consulta no piden confirmación espuria; `allowAll` mantiene el control de rutas (`directoryRules`) y reglas `deny:`/`ask:`; las herramientas (`tools`) admiten expresiones con `*`; la UI ofrece familia (`git *`) o subcomando y selector `allow`/`ask`/`deny`; documentación y ayuda ES/EN al día y pasan todos los niveles de AGENTS.md §4 y el lint.
- [x] M109-T1 Motor de expresiones glob (allow / ask: / deny:) y precedencia por especificidad en py/security/rules.py, soporte de comodines * en tools y tope por lista en lugar de 50 global compartido (2026-12-07)
- [x] M109-T2 Preprocesado y particionado tolerante de comandos en py/security/rules.py: limpieza de comentarios, heredocs, asignaciones iniciales, wrappers y basename de ejecutables; saltos de línea, &, subshells (con cd local), bloques, sustituciones y estructuras if/for/while; extracción de redirecciones (R/W) y retirada de PIPE_FILTERS y COMMAND_WILDCARD_UNSAFE (2026-12-07)
- [x] M109-T3 Análisis pragmático de paths (fail-open ante sintaxis ambigua, ignorando URLs y código inline, distinción R vs W) y evaluación ortogonal en AccessController (directoryRules siempre activas también con patrones y allowAll, órdenes globales como ask base, oferta de familia git * y subcomando) (2026-12-07)
- [x] M109-T4 Interfaz de retos y Ajustes › Permisos (tool-cards.js, ui-mcp.js, ui-settings.js, i18n.js): comodín inicial en tarjeta, chips rápidos familia/subcomando, selector Permitir/Preguntar/Bloquear para expresiones de comandos y herramientas, y etiqueta de allowAll (2026-12-07)
- [x] M109-T5 Recompilación de zerochat.py, retirada de código y pruebas huérfanas del parser estricto, actualización de architecture.md, py/README.md, js/README.md y help/ ES/EN, y validación completa de AGENTS.md §4 y lint (2026-12-07)
- [x] M109-T6 Mantener visible el botón de borrar (x) en chips de patrones de comandos largos en Ajustes › Permisos (2026-12-07)
- [x] M109-T7 Corregir analizador de comandos, validación de retos, paths RX:/symlinks, clean_pattern_list y PowerShell en py/security (F-01..F-05) (2026-12-07)
- [x] M109-T8 Corregir prioridad visual de reglas de herramientas en Ajustes MCP y validación de tarjeta de reto en JS (F-06) (2026-12-07)
- [x] M109-T9 Revisar documentación, auditorías de la ayuda y enlaces internos tras M104–M109 (2026-12-07)
- [x] M109-T10 Documento esquemático de permisos de acceso a ficheros (docs/file-permissions.md) (2026-12-07)

