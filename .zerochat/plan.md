# Plan

<!-- Hitos M1 a M121 archivados en .zerochat/archive/ -->

## M122 Navegación atrás en PWA móvil: closed 2026-12-26

## M123 Refactorizaciones de calidad: closed 2026-12-26

## M124 Auditoría de simplificación de ZeroChat: closed 2026-12-25

## M125 Sincronización centralizada sin long-polls

Goal: sustituir los long-polls dispersos por pestaña y widget y el acoplamiento a `focus_conversation_id` por un único coordinador en cliente basado en peticiones `POST` cortas sin conexiones retenidas (`BroadcastChannel`), estado global de ejecuciones activas y lecturas SQLite concurrentes sobre WAL.
Done when: la interfaz web no mantiene ninguna conexión HTTP retenida (`runLongPoll` retirado), cambiar o crear una conversación vacía no emite peticiones al servidor, varias pestañas comparten el pulso de estado vivo, `open_storage` no serializa lecturas bajo `_STORAGE_LOCK`, la documentación está sincronizada y todas las suites aplicables pasan en verde.
- [x] M125-T1 Acotar _STORAGE_LOCK en py/storage/db.py solo a inicialización/cachés en memoria para habilitar lecturas WAL concurrentes y unificar en una sola conexión SQLite la lectura de live_state() con el progreso completo de todas las ejecuciones activas en runs (2026-12-26)
- [x] M125-T2 Desacoplar las conversaciones de la red en el frontend: transportar el progreso vivo en mcp.serverRuns, retirar mcp.focusRun, focus_conversation_id y ServerRun.refreshLiveState al cambiar o crear conversaciones vacías, y contemplar run.optimistic en isSessionServerRunning (2026-12-26)
- [x] M125-T3 Implementar el coordinador único de pulsos cortos sin conexiones retenidas en js/mcp.js (cadencia adaptativa por actividad, pausa en oculto sin exit_on_close y reparto de estado entre pestañas por BroadcastChannel) (2026-12-26)
- [x] M125-T4 Retirar los long-polls de js/command-card.js (lectura puntual de jobs/log por avance de output_bytes y cancelación al desmontar), js/mcp-external.js (arranque asíncrono sin bloqueo HTTP) y js/ui-browser.js, eliminando Utils.runLongPoll y esperas huérfanas (2026-12-26)
- [x] M125-T5 Actualizar y añadir pruebas en tests/ (concurrencia WAL en open_storage, 0 peticiones al crear conversación vacía con ejecución activa, coordinación BroadcastChannel entre pestañas, tarjetas reactivas por output_bytes e higiene sin código muerto) (2026-12-26)
- [x] M125-T6 Sincronizar documentación (docs/architecture.md, py/README.md, js/README.md, js/tools/README.md y help/ según decisión de compatibilidad), recompilar zerochat.py y validar todas las suites (2026-12-26)
- [x] M125-T7 Corregir carreras en instantáneas de conversaciones, arranque MCP y actualización de motores de navegador (2026-12-26)
- [x] M125-T8 Preparar publicación conjunta de interfaz y backend en PyPI (2026-12-26)

