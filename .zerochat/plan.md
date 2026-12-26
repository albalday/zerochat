# Plan

<!-- Hitos M1 a M111 archivados en .zerochat/archive/ -->

## M112 Consolidación de la memoria privada de los agentes tras la compactación del 2026-12-09: closed 2026-12-09

## M113 Sistema de skills, serialización de sesiones de navegador y conversión de WhatsApp: closed 2026-12-13

## M114 Comandos `/` en perfiles CLI: closed 2026-12-19


## M115 Consolidación de la memoria privada de los agentes tras la compactación del 2026-12-20: closed 2026-12-20

## M116 Pequeños ajustes de seguridad: closed 2026-12-20

## M117 Gestión de memoria e instrucciones de sistema generales y por proyecto: closed 2026-12-22

## M118 Arreglos para finalizar la versión: closed 2026-12-22

## M119 Refactorización de py/run_mode/state.py en tres módulos: closed 2026-12-21

## M120 Mejoras 12.0: closed 2026-12-24

## M121 Semáforo de bajo nivel: closed 2026-12-24

## M122 Navegación atrás en PWA móvil: closed 2026-12-26

## M123 Refactorizaciones de calidad

Goal: reducir duplicación, asimetrías y acoplamiento a globales en módulos clave sin alterar contratos públicos.
Done when: las refactorizaciones del hito están aplicadas, las pruebas aplicables pasan en verde y no quedan asimetrías ni código muerto.
- [x] M123-T1 Refactorizar `py/security/rules.py` para encapsular las bifurcaciones de `COMMAND_SHELL` (18 `if` en 17 funciones) en un objeto dialecto POSIX/PowerShell dentro del propio módulo, eliminar asimetrías entre helpers hermanos (`_command_head`, `_base_executable`, `_command_candidates`) y mantener intacta la API pública y las pruebas de seguridad. (2026-12-25)
- [x] M123-T2 Unificar en puntos de código los límites de knowledge_search y knowledge_read en js/rag-service.js con py/tools/knowledge.py sin partir pares sustitutos UTF-16, probando bordes N y N+1 con emojis (F-06) (2026-12-25)
- [x] M123-T3 Retirar métodos y estado exclusivos de pruebas en js/run-node.js y js/headless-adapters.js, limpiar sus aserciones acopladas y compartir el arranque común en tests/unit/test_run_node.js (F-01, F-09) (2026-12-25)
- [x] M123-T4 Centralizar en js/utils.js getUrlArg (desacoplando js/tools/builtin/web.tools.js y js/run-node.js de js/tool-cards.js), la normalización image/jpg y la fuente de formatos del patrón base64 de js/ingestionEngine.js (F-07, F-08) (2026-12-25)
- [x] M123-T5 Unificar en un helper local la inserción del turno sintético Continue de Gemini en js/providers.js y derivar de una única definición los campos y validadores de entorno de proyecto en py/storage/db.py (F-02, F-05) (2026-12-25)
- [x] M123-T6 Sustituir las esperas por reloj en tests/unit/test_storage.js, tests/integration/test_conversation_service.js y tests/infrastructure/py/test_semaphore.py por sincronización determinista (F-10) (2026-12-25)
- [x] M123-T7 Auditoría de simplificación arquitectónica de ocho áreas y síntesis transversal (2026-12-25)
- [x] M123-T8 Unificar registro de herramientas locales y manejadores en py/tools/registry.py y adaptar errores RPC en py/server/rpc.py (6A, 6C) (2026-12-26)
- [x] M123-T9 Compartir transacción interna de escritura y vinculación de blobs entre save_conversation y append_conversation_messages en py/storage/db.py (4B) (2026-12-26)
- [x] M123-T10 Declarar acciones de autorización en un solo punto, unificar vista de imágenes (web/RAG/MCP) y acciones de cabecera MCP en js/tool-cards.js (3A, 3B, 3C) (2026-12-26)
- [x] M123-T11 Unificar recorrido e hidratación de imágenes navegador/runner, resolución única de claves en js/profile-repository.js, barrido único al borrar mensajes y prefijo confirmado en js/storage.js (4A, 4D, 4E, 4F) (2026-12-26)
- [x] M123-T12 Retirar movimiento CSS anulado e is-new-message, mover preferencias laterales a sidebar.css limpiando selectores muertos y retirar box-sizing redundantes (1A, 1B, 1F) (2026-12-26)
- [x] M123-T13 Derivar referencias DOM con data-ref en js/app.js, simplificar selector de aviso en js/ui-dialogs.js, refactorizar notificaciones/secretos en js/ui-settings.js y transiciones en js/ui-project-panel.js (2A, 2B, 2D, 2E, 2F) (2026-12-26)
- [x] M123-T14 Declarar capacidades por diferencia, compartir lectura de catálogos y puntos de caché en js/providers.js, y unificar estadísticas de llamada en js/api.js (5B, 5C, 5D) (2026-12-26)
- [x] M123-T15 Unificar secuencia buildPayload en js/providers.js para compartir orden y decisiones comunes con Messages API (5A) (2026-12-26)
- [x] M123-T16 Simplificar ciclo de vida de Chromium con appPage en tests/browser/, respuestas rpcResult en test_mcp.js y limpieza use_patch en tests/infrastructure/py/ (8.1, 8.2, 8.3) (2026-12-26)
- [x] M123-T17 Corregir que un agente con perfil CLI no aparezca en la lista de agentes (2026-12-26)
- [x] M123-T18 Optimizar SQLite del latido y open_storage: filtrar en SQL las ejecuciones no completadas y consultar completa solo focus_conversation_id en py/run_mode/launcher.py y py/storage/db.py, cachear server_id en memoria, evitar BEGIN IMMEDIATE sin huérfanos en delete_orphan_run_states y omitir chmod/PRAGMA journal_mode=WAL repetidos con la base ya inicializada (2026-12-26)
- [x] M123-T19 Compartir el guardado incremental conversations/append y sincronización de blobs de js/storage.js con el runner de Node en js/headless-adapters.js, autorizando zerochat/conversations/append (acotado a conversation_id) y zerochat/blobs/has en TokenGrant.allows (py/auth/tokens.py) (2026-12-26)
- [x] M123-T20 Unificar refrescos del latido con restartLiveWait evitando peticiones zerochat/heartbeat paralelas con focus_conversation_id obsoleto en js/mcp.js y js/server-run.js, pausar el long-poll en pestañas ocultas respetando exit_on_close y reutilizar promesas equivalentes en vuelo en loadSessionsFromStorage y reloadActiveSession (js/conversation-service.js) (2026-12-26)
- [x] M123-T21 Añadir sincronización incremental compatible hacia atrás en zerochat/conversations/list (sinceUpdatedAt y control de recuento/IDs vivos para detectar borrados sin migración) en py/storage/ y js/storage.js para no reenviar todas las cabeceras a otras pestañas en cada paso de un agente (2026-12-26)
- [x] M123-T22 Validar la calidad de los cambios de M122 y M123 y reproducir regresiones (2026-12-26)
- [x] M123-T23 Vincular la inicialización de open_storage, la caché de server_id y las instantáneas de conversaciones en py/storage/db.py a la identidad del fichero SQLite (st_dev, st_ino) para detectar reemplazos o recreaciones en caliente y reaplicar permisos y migraciones (2026-12-26)
- [x] M123-T24 Conservar avisos en pestañas ocultas y revisión de herramientas MCP en js/mcp.js: preservar liveToolsRev en restartLiveWait al cambiar de conversación y mantener el seguimiento en segundo plano (o diferir/disparar avisos de finalización y atención) con exit_on_close=false (2026-12-26)
- [x] M123-T25 Unificar la lectura de runs y focus_run en una misma instantánea coherente en py/run_mode/launcher.py y reemplazar la suma heurística de conversations_revision en py/storage/db.py por una revisión monótona persistida en SQLite que avance en cada mutación del historial (2026-12-26)
- [x] M123-T26 Distinguir la entrada de guarda propia en setupBackNavigation (js/ui-shell.js) frente a navegación por fragmentos o ausencia de página previa en móvil y PWA standalone, rearmando la protección si la ventana no se cierra (2026-12-26)
- [x] M123-T27 Fijar reloj determinista en la prueba sensible a turnSec de tests/integration/test_agent_runtime.js y limpiar las referencias huérfanas a docs/audit.md en AGENTS.md y docs/architecture.md (2026-12-26)

## M124 Auditoría de simplificación de ZeroChat: closed 2026-12-25
