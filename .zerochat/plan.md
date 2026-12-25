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

## M124 Auditoría de simplificación de ZeroChat

Goal: identificar cómo reducir el código mantenido y la complejidad sin cambiar funcionalidad, contratos, seguridad ni cobertura de comportamiento.
Done when: `docs/audit-simplificacion.md` recoge la línea base, los ámbitos revisados y las propuestas priorizadas según `docs/audit.md`, sin modificar la aplicación ni las pruebas ni imponer cuotas de reducción.
- [x] M124-T1 Establecer una línea base reproducible con git status, npm run lint y npm test. Medir líneas, complejidad y duplicación por subsistema, separando pruebas y excluyendo terceros y artefactos generados. (2026-12-25)
- [x] M124-T2 Rastrear código muerto, opciones especulativas, compatibilidad sin consumidores y capas que solo delegan. Verificar usos dinámicos y contratos publicados. (2026-12-25)
- [x] M124-T3 Revisar motor JS, proveedores, herramientas y runner para localizar flujos equivalentes, bifurcaciones redundantes y abstracciones prescindibles entre navegador y Node. (2026-12-25)
- [x] M124-T4 Revisar interfaz, persistencia del cliente, HTML y CSS para detectar estado derivable, renderizado repetido y estilos consolidables sin alterar la cascada ni la accesibilidad. (2026-12-25)
- [x] M124-T5 Revisar backend, CLI, servicios y scripts para detectar validaciones repetidas, flujos simplificables y utilidades sustituibles por la biblioteca estándar. Distinguir controles de seguridad independientes y descontar el alcance de M123. (2026-12-25)
- [x] M124-T6 Contrastar decisiones, límites, formatos y transformaciones entre subsistemas según docs/audit.md §3.2. Distinguir duplicación semántica de coincidencias accidentales. (2026-12-25)
- [x] M124-T7 Revisar pruebas redundantes entre niveles, preparaciones repetidas y acoplamiento a la implementación. Identificar qué prueba conservaría cada garantía y qué lagunas impedirían verificar equivalencia. (2026-12-25)
- [x] M124-T8 Consolidar el informe con referencias, ahorro neto estimado sin doble cómputo, impacto en legibilidad, riesgos y pruebas de equivalencia por propuesta. Priorizar cambios independientes para revisión del usuario. (2026-12-25)

