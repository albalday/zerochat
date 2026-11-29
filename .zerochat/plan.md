# Plan

<!-- Hitos M1 a M90 archivados en .zerochat/archive/ -->

## M91 Adjuntos en el MCP de correo: closed 2026-11-25

## M92 Acciones durante un turno en marcha: closed 2026-11-25

## M93 Correcciones del navegador de agentes: closed 2026-11-25

## M94 Consolidación de la memoria privada de los agentes tras la compactación del 2026-11-25: closed 2026-11-26

## M95 Auditoría 10.48.1: closed 2026-11-26

## M96 Esquema único de agentes (.md), controlador y subagentes: closed 2026-11-26

## M97 Arreglos pequeños agentes

Goal: Corregir pequeños desajustes de interfaz, textos y comportamiento en subagentes (`delegate_task`) y agentes, y añadir un plan del turno que el modelo mantiene, protegido de la poda de contexto y visible para el usuario (`update_plan`).
Done when: Las tareas abiertas de M97 quedan resueltas o evaluadas y descartadas con el usuario, con sus pruebas aplicables de `AGENTS.md` §4 en verde.
- [x] M97-T1 Revisar el texto y alcance del interruptor «Subagentes» en el panel de razonamiento (`agent_delegate_task_desc` en `js/i18n.js` ES/EN y `zerochat.html`): verificar con el usuario qué refleja mejor el comportamiento real de `delegate_task` (múltiples subagentes en paralelo dentro del turno, con o sin servidor local, y restricción actual a solo lectura frente a agentes `--run-file`) (2026-11-26)
- [x] M97-T2 Evaluar hacer `delegate_task` asíncrona (pendiente de evaluación: analizar si aporta frente a las llamadas paralelas del mismo turno y frente a `launch_agent`/`check_agents`) (dropped: con servidor local «Subagentes» ya da launch_agent/check_agents, asíncronas; sin él, el coste (registro en la pestaña, tarjeta viva, final de turno, choques con WebLLM o servidores de un hueco) no compensa)
- [x] M97-T3 Renombrar la sección de configuración «Agente» a «Herramientas» / «Tools» (zerochat.html, js/i18n.js ES/EN, help/ y referencias en UI/pruebas) porque solo activa/desactiva las herramientas del entorno del proyecto (2026-11-26)
- [x] M97-T4 Añadir la herramienta integrada update_plan(items: [{text, status}]) en js/tools/builtin/: cada llamada sustituye la lista entera del turno, sin estado en el servidor (no es un motor de planificación, §2.4); la descripción limita su uso a tareas de 3 o más pasos y a actualizar al cerrar cada paso; js/context-manager.js conserva siempre la última llamada a update_plan del turno frente a la poda intra-turno y el corte de exclusión (M89), sin inyectarla en el prompt de sistema para no invalidar la caché KV (2026-11-29)
- [x] M97-T5 Mostrar el plan vigente de update_plan como checklist fija encima del compositor (pendiente / en curso / hecho, ES/EN en js/i18n.js), también en ejecuciones en segundo plano y en el modo supervisión de la bandeja Agentes, y su tarjeta de herramienta compacta en el historial (2026-11-29)
- [x] M97-T6 Servidor: el chat interactivo y su ejecución en segundo plano con «Subagentes» son controladores: check_agents, launch_agent, stop_agent y prune_agents se publican en el servidor de la interfaz (marcados como del controlador) con estado por conversación (zerochatConversationId), y zerochat/run/prompt devuelve subagents = controller (2026-11-26)
- [x] M97-T7 Interfaz: «Subagentes» da las herramientas del controlador con el servidor local conectado y delegate_task solo sin él; Ajustes › MCP muestra su permiso sin interruptor; ayuda ES/EN y docs (2026-11-26)
- [x] M97-T8 Simplificar el controlador interactivo: las herramientas del controlador no piden permiso (lo da «Subagentes» o controller: true) y no aparecen en Ajustes › MCP (2026-11-26)
- [x] M97-T9 Reducir el controlador de la interfaz a un único estado del servidor (monousuario): sin estado por conversación ni zerochatConversationId en las herramientas del controlador (2026-11-26)
- [x] M97-T10 Con «Subagentes» encendido, el icono del agente sustituye al medidor del botón de razonamiento en lugar de ir a su lado (2026-11-26)
- [x] M97-T11 Recuperar el medidor de razonamiento con «Subagentes» y poner el icono del agente a su lado, ensanchando el botón (el selector [data-subagents="true"] nunca casaba) (2026-11-26)
- [x] M97-T12 Aviso visual de conversaciones que necesitan atención (needs_input o error) en todos los proyectos, sin cambios en el servidor: una única definición de atención en js/server-run.js (estados y recuento agentes/chats × needs_input/error desde mcp.serverRuns y la lista de sesiones) que usan una tarjeta pasiva sobre el compositor, la pestaña vía TabAlert (título con contador que alterna con la pestaña oculta y punto en el favicon; sustituye su aviso de permiso de la conversación activa) y el historial (vista Pendientes, que pasa a incluir los errores, su contador y el punto del selector chats/agentes); un error cuenta hasta relanzar o borrar su conversación (2026-11-27)
- [x] M97-T13 Botón de cerrar en el aviso de atención: oculta solo la tarjeta (no el título ni el favicon) hasta que aparezca una conversación o estado que no estaba al cerrarla (firma conversación:estado en memoria de la pestaña; resolverse alguna no la reabre) (2026-11-27)
- [x] M97-T14 Pendiente de decisión: Playwright MCP sin --caps=vision ni browser_mouse_click_xy frente a browser_fill_secret (mode='keypad' con coordenadas [x, y] en py/tools/registry.py y py/tools/browser_secret.py): decidir si activar --caps=vision (fijo u opcional en Ajustes › Navegador / services/playwright/service.json, valorando --snapshot-boxes y las 6 herramientas extra en contexto) o limitar keypad_map a refs de browser_click (2026-11-27)
- [ ] M97-T15 Pendiente de decisión: al marcar «Mostrar la ventana» (headless=False) en Linux con zerochat.py arrancado sin DISPLAY (p. ej. con nohup por SSH), @playwright/mcp cae silenciosamente a --headless sin error ni aviso; decidir si mostrar advertencia en Ajustes › Navegador / log o comprobar DISPLAY antes de arrancar
- [x] M97-T16 Permitir que las herramientas MCP devuelvan imágenes visibles para el modelo (o añadir lectura de imágenes a read_file como evidencia visual multimodal) (2026-11-27)
- [x] M97-T17 Añadir browser_save_state y browser_load_state en el backend (sobre --caps=vision,storage de Playwright MCP, ocultando las 17 herramientas crudas de storage) para guardar y restaurar cookies/localStorage por proyecto con permisos 0700/0600 (2026-11-27)
- [x] M97-T18 Documentar en help/ (ES/EN) los dos usos de agentes como equivalente a skills (agentes reutilizables entre proyectos con --run-file/launch_agent y manuales leídos con read_file) (2026-11-28)
- [x] M97-T19 browser_save_state guarda siempre IndexedDB (via browser_run_code_unsafe, oculto al modelo) además de cookies y localStorage (2026-11-28)
- [x] M97-T20 Sesiones nombradas de Playwright (--user-data-dir por proyecto y motor via browserSession en run-file/launch_agent y herramienta browser_session), retirando browser_save_state y browser_load_state (2026-11-28)
- [x] M97-T21 Fix: reiniciar un servicio MCP en caliente (browser_session / catálogo) no desregistra sus herramientas en el latido durante el turno (2026-11-28)
- [x] M97-T22 Cerrar Playwright limpiamente (browser_close) antes de detener/reiniciar en modo propio y aclarar respuesta/descripción de browser_session (2026-11-28)
- [x] M97-T23 Perfil de respaldo para agentes: clave fallbackProfile en la cabecera del run-file y argumento fallback_profile de launch_agent (validada como profile, guardada en launch/RUN_LAUNCH_KEYS para que reanudar la conserve y entregada en zerochat/run/prompt); js/run-mode.js, tras la comprobación del perfil principal (profile-check), solo si queda en error (unreachable, auth, server o model_not_found) activa el de respaldo, lo comprueba de nuevo y lo anota en el registro de la ejecución; unchecked cuenta como disponible y un fallo a mitad de turno no cambia de perfil; cada lanzamiento o reanudación vuelve a probar primero el principal; ayuda ES/EN (run-mode) y docs (2026-11-29)

## M98 Auditoría 10.51.0: closed 2026-11-28

## M99 Validación 10.50.0..HEAD: closed 2026-11-28
