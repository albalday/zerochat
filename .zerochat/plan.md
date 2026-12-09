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
- [ ] M111-T8 Skills: SKILL.md files (agentskills.io format, name and description frontmatter) in the project and in ~/zerochat/skills, listed by description in the context and loaded on demand by the model
- [ ] M111-T9 Preference memory: bounded Markdown file of user preferences in ~/zerochat/memory injected through turnContext into chats and agents, updated by the model only with user approval
- [ ] M111-T10 Periodic checks of web pages, mail and WhatsApp: run-file templates with precheck and notify (WhatsApp through a managed MCP service)

## M112 Consolidación de la memoria privada de los agentes tras la compactación del 2026-12-09: closed 2026-12-09
