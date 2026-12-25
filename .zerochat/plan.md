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

## M122 Navegación atrás en PWA móvil

Goal: evitar que el botón «Atrás» de Android cierre la PWA accidentalmente, cerrando antes diálogos y la barra lateral móvil.
Done when: la PWA instalada gestiona el botón atrás sin cerrar la app en la primera pulsación y las pruebas de navegador pasan en verde.
- [x] M122-T1 Interceptar botón atrás en PWA standalone para cerrar diálogos/barra lateral y absorber la primera pulsación en el chat (2026-12-25)
- [x] M122-T2 Extender navegación atrás a móvil, volver a conversación anterior y pedir confirmación antes de salir (2026-12-25)
- [x] M122-T3 Cerrar panel de logs y popover de contexto con el botón atrás en móvil/PWA (2026-12-25)
- [x] M122-T4 Simplificar navegación atrás en móvil/PWA a confirmación de salida en ui-shell.js (2026-12-25)
- [x] M122-T5 Agrupar traducciones de i18n.js por clave en formato [es, en] (2026-12-25)

