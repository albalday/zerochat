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

