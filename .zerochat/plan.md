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

## M121 Semáforo de bajo nivel
Goal: controlar la concurrencia de una zona del turno delimitada por el usuario.
Done when: la skill permite esperar, usar cualquier secuencia de herramientas y liberar la plaza compartida con los agentes.
- [x] M121-T1 Rediseñar semaphore con entrada y salida entre llamadas a herramientas, actualizar la ayuda y verificar la exclusión. (2026-12-24)
