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

## M124 Auditoría de simplificación de ZeroChat: closed 2026-12-25

