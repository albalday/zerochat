# Plan

<!-- Hitos M1 a M106 archivados en .zerochat/archive/ -->

## M107 Edición y borrado en el navegador de ficheros: closed 2026-12-06

## M108 RAG en backend: closed 2026-12-09

## M109 Simplificación del control de permisos y reglas por expresiones: closed 2026-12-09

## M110 Tests y arreglos de pruebas completas
Goal: Pasar todos los niveles de pruebas de AGENTS.md §4 y el lint de punta a punta y arreglar los fallos que aparezcan, en el código o en las propias pruebas.
Done when: npm run test:unit, test:infrastructure, test:architecture, test:integration, test:browser y npm run lint pasan en verde en dev, sin pruebas desactivadas ni saltadas para lograrlo.
- [x] M110-T1 Add RWX on the system temp folder to the default directory rules of every project (2026-12-09)
- [x] M110-T2 Do not treat an absolute path whose top-level folder does not exist as a command path (sed/awk/grep scripts such as '/re/p') (2026-12-09)
- [ ] M110-T3 Join only standalone spaced letters and digits in PDF text (collapseSpacedLettersAndNumbers glued words such as witHASignificant)
- [ ] M110-T4 Recover shifted PDF text with any constant offset detected by common words of several languages, replacing KNOWN_PDF_ANCHORS
- [ ] M110-T8 Decrypt AES-256 PDFs without an open password (V5/R6 via WebCrypto) in the PDF parser
- [ ] M110-T9 Extract PDF text drawn inside Form XObjects (pages imported as forms, PDFlib+PDI)
- [ ] M110-T5 Do not index a document with no text and no images (the PDF extraction notice counts as no text)
- [ ] M110-T6 Reject chunk titles that are only numbers or have fewer than four letters
- [ ] M110-T7 Image descriptions transcribe all visible text of text-heavy images such as scanned pages, with RAG_MAX_IMAGE_DESCRIPTION_CHARS sized for a page
- [x] M110-T10 Remove the memory (knowledge graph) MCP service from the catalog and from this computer (2026-12-09)
- [ ] M110-T11 Verify the system login (zerochat/login, PAM) with the real password from the tablet over the SSH tunnel
- [x] M110-T12 Comparison help: CLI subscriptions without API key and resuming server runs from any device (2026-12-09)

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
- [ ] M111-T8 Skills: SKILL.md files (agentskills.io format, name and description frontmatter) in the project and in ~/zerochat/skills, listed by description in the context and loaded on demand by the model
- [ ] M111-T9 Preference memory: bounded Markdown file of user preferences in ~/zerochat/memory injected through turnContext into chats and agents, updated by the model only with user approval
- [ ] M111-T10 Periodic checks of web pages, mail and WhatsApp: run-file templates with precheck and notify (WhatsApp through a managed MCP service)

## M112 Consolidación de la memoria privada de los agentes tras la compactación del 2026-12-09
Goal: que cada agente que trabaja en este repositorio traiga a .zerochat/ lo que solo guarda en su memoria privada.
Done when: el usuario confirma que todos los agentes que usa lo han hecho.
- [ ] M112-T1 Cada agente que lea esta tarea revisa su memoria privada de este proyecto frente al código y a .zerochat/, propone al usuario las tareas, decisiones y normas aún vigentes y no registradas (nunca secretos ni datos personales), las escribe una vez aprobadas y pregunta al usuario antes de marcar la tarea como hecha, porque otros agentes pueden faltar todavía
