# Plan

<!-- Hitos M1 a M121 archivados en .zerochat/archive/ -->

## M122 Navegación atrás en PWA móvil: closed 2026-12-26

## M123 Refactorizaciones de calidad: closed 2026-12-26

## M124 Auditoría de simplificación de ZeroChat: closed 2026-12-25

## M125 Sincronización centralizada sin long-polls: closed 2026-12-27

## M126 Arranque de procesos con bytecode: closed 2026-12-28

## M127 Soporte completo en Termux de Google Play: closed 2026-12-29

## M128 Simplificación de estados y flujos en JavaScript
Goal: eliminar máquinas de estado paralelas, banderas redundantes y reconciliaciones defensivas en los módulos JS, sustituyéndolas por invariantes simples sin romper contratos ni compatibilidad hacia atrás.
Done when: los seis bloques de simplificación están aplicados con sus pruebas unitarias, de integración, arquitectura y navegador en verde.
- [x] M128-T1 Simplificar editor de perfiles: retirar switchToProfile en nombre, flag queryReady y sincronización de DOM cerrado (2026-12-29)
- [x] M128-T2 Simplificar serverRuns: retirar caché en sombra del banner y registros falsos optimistic en mcp.serverRuns (2026-12-29)
- [x] M128-T3 Simplificar mcp.js: retirar verifyConnection redundante y máquina asíncrona liveRunning/externalToolsSeq (2026-12-29)
- [x] M128-T4 Simplificar paneles de proyecto y navegador: cerrar diálogo de proyecto al perder conexión y reiniciar ui-browser en attach (2026-12-29)
- [x] M128-T5 Simplificar sincronización en storage.js: reducir a synced/messagesPending y unificar guardado conectado (2026-12-29)
- [x] M128-T6 Simplificar tarjetas y conversación: colocación directa sin setTimeout, callback de autorización por turno y limpieza de código redundante (2026-12-29)

