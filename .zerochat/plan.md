# Plan

<!-- Hitos M1 a M106 archivados en .zerochat/archive/ -->

## M107 Edición y borrado en el navegador de ficheros: closed 2026-12-06

## M108 RAG en backend: closed 2026-12-09

## M109 Simplificación del control de permisos y reglas por expresiones: closed 2026-12-09

## M110 Tests y arreglos de pruebas completas: closed 2026-12-09

## M111 Mejorar sistema de agentes
Goal: Que los agentes desatendidos avisen fuera de la pestaña solo cuando hay algo que decir, con un enlace que abre su conversación, que no gasten llamadas al modelo cuando no hay novedades, que no se desboquen en tokens, que reutilicen skills y las preferencias del usuario y que vigilen web, correo y WhatsApp de forma periódica.
Done when: un agente con notify avisa por ntfy/webhook o por correo con el enlace a su conversación al terminar, fallar o quedar en needs_input (y no avisa si su respuesta es silenciosa); un precheck que no detecta novedades omite la ejecución sin llamar al modelo; maxTokens corta con código 6 en el borde exacto; las skills se cargan bajo demanda; las preferencias aprobadas llegan a chats y agentes; hay plantillas de vigilancia periódica de web, correo y WhatsApp; la ayuda en español e inglés lo documenta.
- [ ] M111-T1 Notification destination in Settings (ntfy/webhook URL stored obfuscated on the server) and public interface URL for links to ?project=&chat=
- [ ] M111-T2 notify run-file header and launch_agent argument (never, attention, always): post on completed, error, limit and needs_input with a link to the conversation
- [ ] M111-T3 Notify by mail through the SMTP of the mail service as an alternative destination
- [ ] M111-T4 Silent answer: a final answer that is only the silent marker is stored but never notified
- [ ] M111-T5 precheck run-file header: run a command under the project rules before the model and skip the run (status skipped, no model call) when it reports nothing new
- [ ] M111-T6 maxTokens run-file header and launch_agent argument: stop the run with code 6 when accumulated usage passes it
- [ ] M111-T7 Help (es/en) for notifications, precheck, silent answers and maxTokens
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

## M112 Consolidación de la memoria privada de los agentes tras la compactación del 2026-12-09: closed 2026-12-09

## M113 Sistema de skills, serialización de sesiones de navegador y conversión de WhatsApp
Goal: Incorporar el sistema de skills estándar (`SKILL.md` de `agentskills.io` en `~/zerochat/skills/`) compatible con el motor JS/Node, los perfiles CLI y la ejecución directa en harnesses externos (vía enlaces simbólicos), añadir serialización declarativa por semáforo nombrado en agentes (`semaphore` y `semaphoreTimeout` en `--run-file` y `launch_agent`) y convertir el proyecto `whatsapp` al modelo normalizado de skill fachada delegada más implementación interna optimizada.
Done when: las skills de `~/zerochat/skills/` con lectura autorizada por las `directoryRules` del proyecto se anuncian por nombre, descripción y ruta en navegador, runner Node y perfiles CLI y se leen bajo demanda con `read_file`; los agentes con `semaphore` hacen cola ordenada multiplataforma por cerrojo de SO respetando concurrencia `N` (`1` por defecto) y `semaphoreTimeout` opcional (o el `timeout` total del agente); la ayuda ES/EN y `agents/README.md` normalizan skills en contexto vs delegadas y el semáforo; el proyecto `whatsapp` opera con `semaphore: whatsapp`, implementación interna optimizada con `browser_evaluate` y fachada global `~/zerochat/skills/whatsapp/` verificada desde ZeroChat, desde un harness CLI directo y en concurrencia; pasan las pruebas de AGENTS.md §4 y el lint.
- [x] M113-T1 Descubrimiento, validación de frontmatter YAML (name, description) y permisos de lectura de SKILL.md en backend (py/tools/skills.py, carpeta única ~/zerochat/skills/, regla por defecto R:<~/zerochat/skills>/**, filtrado por POLICY_ALLOW, RPC initialize/set_directory/zerochat/skills/list y pruebas de bordes N/N+1) (2026-12-13)
- [x] M113-T2 Inyección y refresco del catálogo ligero de skills en el motor JS (navegador y runner de Node, con y sin projectMode, incluido general, siempre que read_file esté disponible) (2026-12-13)
- [x] M113-T3 Soporte uniforme del catálogo y permisos de lectura de skills en perfiles CLI (claude-cli, copilot-cli, agy-cli y codex-cli en py/run_mode/acp_run.py y acp_permissions.py, evitando duplicar cuando el harness ya descubra las skills enlazadas) (2026-12-13)
- [x] M113-T4 Semáforo nombrado multiplataforma de agentes por cerrojo de SO (flock/msvcrt en ~/zerochat/locks/): cabeceras semaphore (<nombre>[:<1..8>], por defecto 1) y semaphoreTimeout opcional en --run-file y launch_agent (sin semaphoreTimeout espera el tiempo total del agente; al vencer sale con limit código 6) (2026-12-13)
- [x] M113-T5 Documentación en help/ (ES/EN), templates/project/agents-readme.md y README tácticos: carpeta única ~/zerochat/skills/ (y symlinks ~/.agents/skills, ~/.claude/skills, ~/.gemini/config/skills para harnesses directos), normalización de skills en contexto vs delegadas con fachada + scripts/run, y semáforo de agentes (2026-12-13)
- [x] M113-T6 Reestructurar el agente privado del proyecto whatsapp en trabajador mínimo encapsulado con semaphore: whatsapp, browserSession: whatsapp y sus recetas internas dentro del proyecto (2026-12-13)
- [x] M113-T7 Optimizar la ejecución Playwright del agente interno de whatsapp (espera de hidratación única + extracción JSON con browser_evaluate y browser_snapshot solo como respaldo o interacción) y medir reducción de pasos y tokens (2026-12-13)
- [x] M113-T8 Publicar la skill global ~/zerochat/skills/whatsapp/SKILL.md + scripts/run (doble vía launch_agent y CLI zerochat --run-file, más symlinks a ~/.agents/skills, ~/.claude/skills y ~/.gemini/config/skills) (2026-12-13)
- [ ] M113-T9 Validación real extremo a extremo de la skill whatsapp: invocación desde otro proyecto en ZeroChat, invocación directa desde un harness CLI externo sin ZeroChat y prueba de cola concurrente sobre semaphore: whatsapp
- [x] M113-T10 Diseñar control de visibilidad y acceso de skills por proyecto (que la skill whatsapp solo aparezca si el proyecto tiene permisos sobre el directorio whatsapp) (2026-12-13)
