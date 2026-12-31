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

## M130 Estado de normas por proyecto sin recomprobaciones

Goal: Guardar la activación de normas en el entorno de cada proyecto y fijar el estado de la carpeta una sola vez al abrir o cambiar de proyecto.
Done when: projectMode persiste por proyecto en project_environments para interfaz, runner y agentes CLI, el indicador de la cabecera permanece fijo mientras no cambie el proyecto o su configuración de normas, y toda la suite está en verde.
- [x] M130-T1 Persistir projectMode por proyecto en project_environments y aplicarlo en ejecuciones de servidor y agentes CLI (2026-12-31)
- [x] M130-T2 Mover projectMode de preferencia global a entorno de proyecto en ChatConfig y en el interruptor del panel (2026-12-31)
- [x] M130-T3 Fijar el estado del proyecto al abrir carpeta y separar la lectura fresca del bloque por turno sin recomprobaciones (2026-12-31)
- [x] M130-T4 Actualizar pruebas de unidad, integración y navegador y sincronizar la documentación de subsistemas (2026-12-31)
- [x] M130-T5 Corregir estado sin instantánea, fin de inicialización en servidor/CLI, propagación en authorize, reversión en toggle y ayuda bilingüe (2026-12-31)

## M131 Un mensaje en espera en el compositor

Goal: Dejar un único mensaje en espera durante el turno actual y poder cancelarlo sin interrumpir ese turno.
Done when: El mensaje solo vive en memoria en la pestaña actual, no se puede editar ni sustituir y se envía una sola vez en la conversación original al terminar con éxito el turno. Se pierde al recargar o cerrar la pestaña.
- [ ] M131-T1 Reservar en memoria un único mensaje por pestaña, vinculado a la conversación y al turno que lo originan, sin añadirlo al historial hasta enviarlo.
- [ ] M131-T2 Permitir encolar con Enter o el botón de envío durante el turno, mostrar el pendiente con Cancelar como única acción y bloquear un segundo encolado. Traducir la interfaz a ES y EN.
- [ ] M131-T3 Reutilizar el envío normal tras finalizar con éxito el turno local o de servidor. Evitar duplicados y envíos en otro chat, tras una parada, un error o una solicitud de intervención.
- [ ] M131-T4 Verificar con pruebas de unidad, integración y navegador el límite de un mensaje, la cancelación independiente, el envío único, las interrupciones y el aislamiento entre chats y pestañas.

