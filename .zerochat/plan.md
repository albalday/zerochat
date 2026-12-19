# Plan

<!-- Hitos M1 a M106 archivados en .zerochat/archive/ -->

## M107 Edición y borrado en el navegador de ficheros: closed 2026-12-06

## M108 RAG en backend: closed 2026-12-09

## M109 Simplificación del control de permisos y reglas por expresiones: closed 2026-12-09

## M110 Tests y arreglos de pruebas completas: closed 2026-12-09

## M111 Mejorar sistema de agentes
Goal: Que los agentes desatendidos avisen fuera de la pestaña solo cuando hay algo que decir, con un enlace que abre su conversación, que no gasten llamadas al modelo cuando no hay novedades, que no se desboquen en tokens, que reutilicen skills y las preferencias del usuario y que vigilen web, correo y WhatsApp de forma periódica.
Done when: un agente con notify avisa por ntfy/webhook o por correo con el enlace a su conversación al terminar, fallar o quedar en needs_input (y no avisa si su respuesta es silenciosa); un precheck que no detecta novedades omite la ejecución sin llamar al modelo; maxTokens corta con código 6 en el borde exacto; las skills se cargan bajo demanda; las preferencias aprobadas llegan a chats y agentes; hay plantillas de vigilancia periódica de web, correo y WhatsApp; la ayuda en español e inglés lo documenta.
- [x] M111-T1 Notification destination in Settings (ntfy/webhook URL stored obfuscated on the server) and public interface URL for links to ?project=&chat= (2026-12-15)
- [x] M111-T2 notify run-file header and launch_agent argument (never, attention, always): post on completed, error, limit and needs_input with a link to the conversation (2026-12-15)
- [x] M111-T3 Notify by mail through the SMTP of the mail service as an alternative destination (dropped: ntfy chosen as the single notification channel)
- [x] M111-T4 Silent answer: a final answer that is only the silent marker is stored but never notified (dropped: merged into M111-T2)
- [x] M111-T5 precheck run-file header: run a command under the project rules before the model and skip the run (status skipped, no model call) when it reports nothing new (dropped: precheck belongs in external cron/scripts (check && zerochat --run-file))
- [x] M111-T6 maxTokens run-file header and launch_agent argument: stop the run with code 6 when accumulated usage passes it (2026-12-15)
- [x] M111-T7 Help (es/en) for notifications, precheck, silent answers and maxTokens (2026-12-15)
- [x] M111-T8 Skills: SKILL.md files (agentskills.io format, name and description frontmatter) in the project and in ~/zerochat/skills, listed by description in the context and loaded on demand by the model (dropped: pasa a M113 (sistema de skills en .agents/skills y ~/.agents/skills))
- [ ] M111-T9 Preference memory: bounded Markdown file of user preferences in ~/zerochat/memory injected through turnContext into chats and agents, updated by the model only with user approval
- [ ] M111-T10 Periodic checks of web pages, mail and WhatsApp: run-file templates with precheck and notify (WhatsApp through a managed MCP service)
- [x] M111-T11 Per-backend session cookies so logging into a remote backend keeps the local (Termux) session (2026-12-10)
- [ ] M111-T12 Map tool over datasets: apply a prompt template to each item of a project file (CSV/JSONL/lines/folder) with one isolated model request per item, bounded concurrency, results written to an output file and only a summary returned to the context
- [ ] M111-T13 Provider Batch API variant of the map tool (OpenAI/Anthropic batches) for large non-urgent jobs, with job status polling and fallback to direct requests
- [x] M111-T14 Verify that accepted directory-rule offers on the authorization card (allow_always with directoryRule) are really persisted in the permissions and honoured on the next call, in chat and in agent runs; fix if not (2026-12-10)
- [x] M111-T15 Evaluate automatic language detection of documents uploaded to a RAG branch (vs the branch language set by hand): measure retrieval gain on mixed-language branches and decide whether to implement it or record why not (dropped: not implemented: branch language only steers the model's query language; measured on fin)
- [x] M111-T16 Evaluate knowledge_search column weights on the fin branch with the questions answered well in past chats (SQLite), and apply the best to server bm25 and browser Orama boosts (2026-12-10)
- [x] M111-T17 Server knowledge_search: prefix match (term*) for query terms of 4+ letters to catch plurals and derived forms (2026-12-10)
- [x] M111-T18 Query term preparation for knowledge_search (server and browser): split a 4-digit year glued to letters (FY2018, 2024Q1), measured on the fin branch (2026-12-10)
- [x] M111-T19 Connection panel: larger status heading at the top and a Disconnect button that stops reconnection (2026-12-10)
- [x] M111-T20 agy 1.5.28 MCP calls (call_mcp_tool with ServerName/ToolName/Arguments) normalized to mcp_<server>_<tool> so render_chart is saved and ZeroChat tools skip the shell-command permission path (2026-12-10)
- [x] M111-T21 Allow deleting a project definition when its directory no longer exists (2026-12-12)
- [x] M111-T22 Use project-relative ./ paths in internal directory rules (2026-12-12)
- [x] M111-T23 Relocate orphaned or existing project definitions to an existing directory (2026-12-12)
- [x] M111-T24 Fix project relocation refresh calling nonexistent ConversationService.loadSavedSessions (2026-12-12)
- [x] M111-T25 Relocate and delete Playwright named browser sessions with project relocate/delete (2026-12-12)
- [x] M111-T26 Instruct agy-cli in first-turn preamble to use zerochat MCP ask_user instead of native ask_question (2026-12-13)
- [x] M111-T27 Grant session RWX on each CLI agent root directory (~/.gemini, ~/.codex, ~/.claude, copilot home) (2026-12-13)
- [x] M111-T28 Elevate project allowAll to full access (bypassing directoryRules) and user command allow patterns to full subcommand exceptions (overriding default brakes, directoryRules on subcommand paths, and missing X) (2026-12-14)
- [x] M111-T29 Refine rule offers: unify folder offers (excluding only / and ~), offer command patterns on missing X and sudo+path commands without suggesting broad sudo *, and hide global allow-always on file tools in auth cards (2026-12-14)
- [x] M111-T30 Clean up dead parameter, defensive chaining and duplicate guards in js/app.js (2026-12-14)
- [x] M111-T31 Fix ask_user sync, SW update bugs, unhandled rejections and redundant clones/renders in js/app.js (2026-12-14)
- [x] M111-T32 Extract leaked UI wiring, SW lifecycle and consolidate state subscriptions in js/app.js (2026-12-14)
- [x] M111-T33 Clean up dead code, harden connect/applyLiveState concurrency and deduplicate project snapshots in js/mcp.js (2026-12-14)
- [x] M111-T34 Simplify and harden js/context-manager.js (2026-12-14)
- [x] M111-T35 Extract model catalog lookup from context-manager.js, remove test-only diagnostics, and cache block token counts (2026-12-14)
- [x] M111-T36 Clean up js/utils.js internals (displaced JSDocs, unified rag-image validation, shared Blob tab helper, WeakMap clipboard feedback, fetchWithTimeout fast-path) (2026-12-14)
- [x] M111-T37 Extract text viewer and editor from js/utils.js to js/text-view.js (2026-12-14)
- [x] M111-T38 Move single-consumer helpers out of js/utils.js to their owning modules (2026-12-14)
- [x] M111-T39 Simplify js/utils.js: single source for image MIME types, scoped try in openImageInNewTab, icons.js uses ChatUtils.escapeHtml (2026-12-14)
- [x] M111-T40 Clean up image MIME pattern and comment in js/utils.js (2026-12-14)
- [x] M111-T41 HTTP transport optimizations: gzip compression, CORS Access-Control-Max-Age, and HTTP/1.1 keep-alive (2026-12-15)
- [x] M111-T42 Slim live state and heartbeat: unchanged payload, delta externalTools, longer idle wait, deduplicated reconnect and probe timeout (2026-12-15)
- [x] M111-T43 Avoid redundant conversation fetches (conditional get, conversationsRev on mutations) and add server-side conversation search (2026-12-15)
- [x] M111-T44 Incremental conversation save/reload and concurrent image blob hydration (2026-12-15)
- [x] M111-T45 Fix storage.js data integrity, sync race, append body limit and blob validation (2026-12-15)
- [x] M111-T46 Deduplicate headless blob sync, caches, dataUrl helpers and hygiene in storage.js (2026-12-15)
- [x] M111-T47 Fix providers.js bugs: Claude endpoint isolation and thinking temperature restore, OpenRouter toolsList mutation, and Gemini vision/tool IDs (2026-12-15)
- [x] M111-T48 Clean up providers.js dead code, duplicate stream_options/endpoint logic, and add CLI profile parity test (2026-12-15)
- [x] M111-T49 AgentCore: remove dead context.language and add tests for isToolCallText and image_base64 (2026-12-15)
- [x] M111-T50 Clean up api.js: unify stats, cancel reader on [DONE], monotonic tool-call index, AbortSignal.timeout and sendRequest (2026-12-15)
- [x] M111-T51 Consolidate small JS modules into cohesive files (2026-12-16)
- [x] M111-T52 Skill catalogs: discover ~/zerochat/skills/<catalog>/<skill>/SKILL.md one level deep (loose skills form catalog general), optional catalog metadata (display name, one-line description, orientation, import source) and scan caps at N/N+1 (2026-12-16)
- [x] M111-T53 Skill visibility: announce a skill only when the project's directoryRules grant R on the real path of its SKILL.md (after symlinks), ignoring tool-level read_file allow rules; read_file itself keeps the full permission engine (2026-12-16)
- [x] M111-T54 Compact skills block: base path once in the header, grouped by catalog, shorter description cap and a total character budget that demotes whole catalogs to names-only before cutting, with truncation notice at N/N+1 (2026-12-16)
- [x] M111-T55 Per-project catalog level (active, names, hidden) in project_environments with defaults from catalog orientation vs project type, applied by discover_skills for UI, Node runner and run-files (2026-12-16)
- [x] M111-T56 CLI agent parity: agy, claude, codex and copilot runs always receive ZeroChat's skills block so hidden catalogs stay hidden (no reliance on harness discovery of ~/.agents/skills) (2026-12-16)
- [x] M111-T57 Skill catalogs panel (es/en): catalogs with skill count, three-state level selector per project, block size estimate and per-skill view of what the model sees (2026-12-16)
- [x] M111-T58 Help guide and agent prompt (es/en) to import a skill catalog from a git repository or local folder (Hermes, Claude, agentskills) into ~/zerochat/skills/ with catalog.json, caps, and non-execution/path rules (without backend RPC) (2026-12-16)
- [x] M111-T59 Help guide and agent prompts (es/en) to update an imported catalog from catalog.json source and delete a catalog from ~/zerochat/skills/ (without backend RPC) (2026-12-16)
- [x] M111-T60 Skill catalogs documentation (help es/en, py/README.md, js/README.md, docs/architecture.md) and levels/no-code-importer decision in .zerochat/log.md (Hermes 185-skills check left as manual verification with the guide) (2026-12-16)
- [x] M111-T61 Fix skill catalogs audit findings F-01 to F-07 (single-read policy snapshot, catalog.json directoryRules check, general priority and scan caps, ui-skills races and read_file check, single-source skill labels/descriptions, test_acp cleanup) (2026-12-16)
- [x] M111-T62 Simplify project skill catalog selection and open shared skill files in the text editor (2026-12-17)
- [x] M111-T63 Give Skills a dedicated bilingual help chapter linked from the help header and Skills settings (2026-12-17)
- [x] M111-T64 List Skills and catalogs alongside the other chapters in both help indexes (2026-12-17)
- [x] M111-T65 Keep the active project name in the header when translations are refreshed (2026-12-17)
- [x] M111-T66 Use the MCP help link color for the Skills settings help link (2026-12-18)
- [x] M111-T67 Fix skills audit F-01 to F-03: preserve catalog IDs, isolate invalid metadata and bound directory scans (2026-12-18)
- [x] M111-T68 acp_run.py: cerrojo y block_once para blocked en _cli_handlers con prueba de concurrencia (audit-acp F-01); quitar de _CliProgressBuffer y CLI_ADAPTERS el código que solo usan las pruebas (F-05) (2026-12-18)
- [x] M111-T69 acp.py: _write_lock propio en AcpClient con prueba de tuberías llenas (F-04); ensure_agy_settings atómico y OSError como AcpError (F-06); _answer responde error JSON-RPC ante cualquier excepción (2026-12-18)
- [x] M111-T70 Bloque de modo proyecto con una sola fuente en el backend, compartido por acp_run.py y el runner de Node (F-02) (2026-12-18)
- [x] M111-T71 acp_tools.py: prueba de paridad (tests/architecture) de esquemas y topes de ask_user/render_chart con js/tools/builtin (F-03) (2026-12-18)
- [x] M111-T72 Corregir la traducción de permisos ACP de Copilot para comandos con varias rutas (2026-12-18)
- [x] M111-T73 Unificar en R el lanzamiento de agentes entre proyectos por herramienta y CLI (2026-12-18)
- [x] M111-T74 Show how to import skill catalogs by name in Spanish and English help (2026-12-18)
- [x] M111-T75 Clarify the skills prompt and path conventions for the General catalog (2026-12-18)
- [x] M111-T76 Definir en el backend la oferta de autorización común para retos en directo y ejecuciones pausadas. Usar una identidad verificada y separada del título visible. Ofrecer patrones de comando y reglas de carpeta para sus operaciones, y permisos de herramienta o servidor solo cuando estén identificados y el alcance proceda. Una solicitud sin identidad verificable o sin regla aplicable admite solo una aprobación puntual o denegación. Mantener la edición explícita de reglas glob en Ajustes. (2026-12-19)
- [ ] M111-T77 Aplicar la oferta en la tarjeta y validarla en el backend al responder. Vincular la reanudación a la solicitud original guardada por el servidor, con proyecto, conversación, operación, argumentos y oferta. Consumir una sola vez la aprobación puntual y rechazar decisiones alteradas, obsoletas o fuera del alcance ofrecido antes de ejecutar o guardar reglas. Volver a solicitar las aprobaciones antiguas que carezcan de una oferta verificable.
- [x] M111-T78 Adaptar las solicitudes de agentes CLI al contrato común. Usar los datos del protocolo y correlacionar el paso original por toolCallId cuando corresponda. En Copilot distinguir ejecución, lectura de rutas y acceso a URL aunque compartan una llamada de shell. Mostrar la URL cuando el protocolo la facilite y pedir permiso puntual para ella mientras no exista una política de URL. Impedir que el título se use como clave de autorización. (2026-12-19)
- [ ] M111-T79 Retirar desde los controles de permisos las seis entradas globales de Copilot confirmadas por nombre exacto. Comprobar el inventario antes y después y conservar los permisos legítimos, incluidas reglas glob deliberadas y reglas de servicios MCP que estén desconectados. Hacer la limpieza después de corregir el flujo que generó las entradas.
- [ ] M111-T80 Verificar con pruebas de regresión los flujos en directo y al reanudar, con cobertura de comandos, carpetas, herramientas registradas y accesos a URL de Copilot. Comprobar las opciones visibles, el alcance efectivo, la continuidad de la sesión y que títulos repetidos o respuestas alteradas no conceden permisos. Documentar el contrato en el backend y los alcances de aprobación en la ayuda en español e inglés.
- [x] M111-T81 Skill for links to files in ZeroChat chats (2026-12-19)
- [x] M111-T82 Revert chat file link code to master while retaining the installed skill (2026-12-19)
- [x] M111-T83 Align present-files with the current project file panel and remove the superseded audit (2026-12-19)
- [x] M111-T84 Remove the installed present-files skill (dropped: Duplicate of M111-T85)
- [x] M111-T85 Remove the installed present-files skill (2026-12-19)
- [x] M111-T86 Retirar informes de auditoría obsoletos (2026-12-19)
- [x] M111-T87 Publish the official ZeroChat skill catalog on GitHub Pages with ntfy and document on-demand installation (2026-12-19)
- [x] M111-T88 Prepare the 11.55.1 web release with the official skill catalog (2026-12-19)
- [x] M111-T89 Remove local skill catalog metadata and simplify bilingual chat-driven skills help (2026-12-19)
- [x] M111-T90 Share skill installation instructions between help readers and chat prompts in both languages (2026-12-19)

## M112 Consolidación de la memoria privada de los agentes tras la compactación del 2026-12-09: closed 2026-12-09

## M113 Sistema de skills, serialización de sesiones de navegador y conversión de WhatsApp: closed 2026-12-13

## M114 Comandos `/` en perfiles CLI
Goal: Ejecutar desde el chat de ZeroChat los comandos nativos que admite el perfil CLI seleccionado, como `/usage` para consultar el consumo cuando esté disponible.
Done when: un comando compatible se ejecuta en la sesión CLI de la conversación y su resultado aparece en el chat. Los comandos no disponibles tienen una respuesta explícita y se mantienen las reglas de permisos del proyecto. La ayuda en español e inglés recoge los comandos admitidos y sus límites por perfil.
- [x] M114-T1 Comprobar qué comandos y argumentos exponen por protocolo agy-cli, codex-cli, claude-cli y copilot-cli, empezando por /usage. (2026-12-18)
- [x] M114-T2 Enrutar los comandos escritos en el chat al adaptador y a la sesión del perfil seleccionado, respetando los permisos del proyecto y mostrando el resultado o el motivo por el que el comando no está disponible. (2026-12-18)
- [ ] M114-T3 Verificar /usage donde esté disponible, los comandos no admitidos y la continuidad de la sesión. Documentar el uso y la cobertura por perfil en la ayuda en español e inglés.
- [x] M114-T4 Publicar la versión 11.51.0 en master y PyPI (2026-12-18)
- [x] M114-T5 Publicar versión 11.52.0 en master y PyPI (2026-12-18)
- [x] M114-T6 Publicar los cambios actuales de dev en master y PyPI (2026-12-18)
- [x] M114-T7 Publicar los cambios pendientes de dev en master y PyPI (2026-12-18)
- [x] M114-T8 Publicar los cambios de permisos de dev en master y PyPI. (2026-12-19)
