# Plan

<!-- Hitos M1 a M121 archivados en .zerochat/archive/ -->

## M122 Navegación atrás en PWA móvil: closed 2026-12-26

## M123 Refactorizaciones de calidad: closed 2026-12-26

## M124 Auditoría de simplificación de ZeroChat: closed 2026-12-25

## M125 Sincronización centralizada sin long-polls: closed 2026-12-27

## M126 Arranque de procesos con bytecode: closed 2026-12-28

## M127 Soporte completo en Termux de Google Play: closed 2026-12-29

## M128 Simplificación de estados y flujos en JavaScript: closed 2026-12-30

## M129 Enlaces relativos del chat al visor de ficheros: closed 2026-12-31

## M130 Estado de normas por proyecto sin recomprobaciones: closed 2026-12-31

## M131 Un mensaje en espera en el compositor

Goal: Dejar un único mensaje en espera durante el turno actual y poder cancelarlo sin interrumpir ese turno.
Done when: El mensaje solo vive en memoria en la pestaña actual, no se puede editar ni sustituir y se envía una sola vez en la conversación original al terminar con éxito el turno. Se pierde al recargar o cerrar la pestaña.
- [x] M131-T1 Reservar en memoria un único mensaje por pestaña, vinculado a la conversación y al turno que lo originan, sin añadirlo al historial hasta enviarlo. (2026-12-31)
- [x] M131-T2 Permitir encolar con Enter o el botón de envío durante el turno, mostrar el pendiente con Cancelar como única acción y bloquear un segundo encolado. Traducir la interfaz a ES y EN. (2026-12-31)
- [x] M131-T3 Reutilizar el envío normal tras finalizar con éxito el turno local o de servidor. Evitar duplicados y envíos en otro chat, tras una parada, un error o una solicitud de intervención. (2026-12-31)
- [x] M131-T4 Verificar con pruebas de unidad, integración y navegador el límite de un mensaje, la cancelación independiente, el envío único, las interrupciones y el aislamiento entre chats y pestañas. (2026-12-31)
- [x] M131-T5 Corregir cambio de modo servidor, envío por botón solo con adjuntos, aviso de pestaña en segundo plano y ajustes menores de M131 (2026-12-31)

