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
- [x] M125-T9 Eliminar las copias cuadráticas del historial al abrir «Nueva conversación». (2026-12-26)
  - Reproducción en Chromium con la versión 12.6.0 (3abb42ab). Usar tests/helpers/browser-env.js y 450 cabeceras sintéticas del mismo proyecto. Preparar con ChatState.replaceConversation un id ausente de la lista. Probar mcp.serverRuns vacío, con una ejecución completed y con una running para ese id. Usar un borrador vacío en reposo y un mensaje de usuario durante la ejecución. Esperar dos fotogramas, pulsar #btn-sidebar-new-chat y medir hasta dos fotogramas después del cambio de activeId.
  - Referencia local con completed y running respectivamente. El clic tardó 4.544 y 4.569 ms y se contaron 20.942 y 20.941 copias de sessions mediante structuredClone. Al leer sessions una sola vez en getActiveSession bajó a 156 y 158 ms. Son medidas orientativas en un entorno sintético.
  - En js/app.js, getActiveSession llama a getCurrentSessionId dentro de find. Cada State.get("sessions") clona toda la lista. Leer list y activeId de la misma instantánea antes de buscar. Revisar el mismo patrón en js/server-run.js (hasNewerSavedSteps) y js/conversation-service.js (búsqueda de la sesión padre). Conservar el aislamiento de ChatState y el guardado de cambios pendientes.
  - Añadir regresión en tests/browser/browser_run_mode.test.js. Comparar 100 y 450 cabeceras con el nuevo id ausente. El número de lecturas completas de sessions por búsqueda debe ser constante. Verificar que aparece el borrador, que el seguimiento sigue activo y que el clic no genera RPC ni abortos cuando no hay nada pendiente de guardar. Medir tiempos fuera de las aserciones de CI. Registrar resultados y hacer commit independiente.
- [x] M125-T10 Evitar las notificaciones recurrentes de serverRuns y hacer idempotente el reinicio del progreso. (2026-12-26)
- [x] M125-T11 Fijar las marcas de tiempo de la prueba de orden de ejecuciones para que Windows no dependa de la duración de las escrituras SQLite. (2026-12-26)
- [x] M125-T12 Corregir resolveChangedFiles en scripts/test-runner.mjs (incluir infrastructure al cambiar tests/helpers/ y no escalar un fichero de prueba modificado a todo su nivel) y acotar el paralelismo de procesos unittest de Python a concurrency u os.availableParallelism() (2026-12-26)
- [x] M125-T13 Compartir una única instancia de Chromium entre workers en scripts/test-runner.mjs y tests/helpers/browser-env.js (launchServer/connect con respaldo local), ampliar withTestApp/appPage con beforeGoto y httpOrigin, y migrar los arranques manuales equivalentes y cierres repetidos en tests/browser/ (2026-12-26)
- [x] M125-T14 Extraer en tests/infrastructure/py/backend.py un servidor HTTP efímero seguro (ZeroChatHTTPServer con shutdown y server_close) y helpers JSON-RPC, migrando los servidores manuales y parches repetidos en tests/infrastructure/py/ (2026-12-26)
- [x] M125-T15 Centralizar en tests/helpers/ los dobles de fetch, SSE y JSON-RPC sobre t.mock.method(globalThis, 'fetch', ...), sustituir las asignaciones directas a global.fetch y streams repetidos en tests/unit/ y tests/integration/, y actualizar tests/README.md donde cambien los helpers (2026-12-26)
  - Tras T9, repetir sus tres escenarios y capturar avisos de consola. Basta una ejecución terminada en serverRuns para reproducir "[ChatState] Max re-entrant notification passes reached". La lista vacía sirve de control. Conservar las ejecuciones recientes.
  - Seguir el ciclo en js/state.js (notifyListeners, subscribe, isShallowEqual). Al clonar cada instantánea, los objetos de serverRuns cambian de identidad aunque solo se actualice ui. El suscriptor de js/app.js repinta la barra y ejecuta syncTurnControls. En js/ui-composer.js, syncGenerationControls vuelve a llamar a clearGenerationStatus, que escribe otro objeto idle y reinicia el ciclo.
  - Corregir la detección de cambios para que las copias defensivas no provoquen avisos falsos. Preservar el aislamiento de los datos y las notificaciones reentrantes legítimas. Hacer que clearGenerationStatus omita la escritura si todos los campos ya están restablecidos. Mantener el límite de diez pasadas. Evitar comparaciones profundas de todo el estado en cada actualización.
  - En tests/unit/test_state.js verificar que actualizar ui con serverRuns poblado no notifica a su selector, que limpiar dos veces solo produce una transición desde progreso activo y que un cambio real de progreso o finalización sí se entrega una vez. Cubrir también la limpieza de detalles residuales en idle.
  - En tests/browser/browser_run_mode.test.js verificar que abrir un borrador no alcanza el límite de notificaciones, conserva los controles correctos y permite recuperar el chat con sus pasos y resultado final. Repetir las mediciones de T9, documentar tiempos y copias antes y después, ejecutar las suites aplicables y hacer commit independiente.

