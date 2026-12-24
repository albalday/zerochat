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


## M120 Mejoras 12.0
Goal: reunir y aplicar mejoras para ZeroChat 12.0.
Done when: se hayan completado las tareas acordadas y las validaciones aplicables.
- [x] M120-T1 Parametrizar el límite global de ejecuciones simultáneas de agentes, conservando 8 como valor predeterminado. (2026-12-24)
- [x] M120-T2 Crear una skill de sincronización con un mecanismo implementado mediante script, utilizable desde run_command y con espera del comando. (2026-12-24)
- [x] M120-T3 Corregir el refresco en vivo del chat tras finalizar una ejecución rápida en servidor (como comandos / de CLI) cuando el reloj del cliente va adelantado respecto al del servidor: buildSessionMetadata usa Date.now() del navegador mientras el backend guarda updated_at con la hora del servidor, por lo que reloadActiveSession y hasNewerSavedSteps descartan la recarga si el desfase supera la duración del turno. Posible solución: actualizar updatedAt en el estado local con el updated_at devuelto por el servidor al guardar (zerochat/conversations/save) o forzar la recarga en reloadActiveSession cuando finaliza un serverRun sin bloquearla por comparación de relojes. (2026-12-22)
- [x] M120-T4 Corregir interferencias entre reglas en js/markdown.js (código en línea antes de bloques de pensamiento, URLs con paréntesis equilibrados protegidas frente a LaTeX y separación de bloques sin línea en blanco) y carrera de invalidación en resolvedRagImagesCache. (2026-12-22)
- [x] M120-T5 Corregir el SVG provisional RAG, unificar listas y limpiar comentarios y redundancias en markdown.js. (2026-12-22)
- [x] M120-T6 Corregir los hallazgos de la auditoría de agent-core.js sobre avisos del plan, narración y prueba de autorización (2026-12-22)
- [x] M120-T7 Respetar el límite de caracteres al truncar resultados de herramientas y transcripciones (2026-12-23)
- [x] M120-T8 Revisar el tiempo de espera máximo de check_agents y de la espera de run_command. (2026-12-24)
- [x] M120-T9 Evaluar cómo mostrar el tiempo total del agente en el resumen. (2026-12-24)
- [x] M120-T10 Preservar resultados y límites de esperas encadenadas, alinear ACP y probar bordes (F-01/02/03/05/08) (2026-12-24)
- [x] M120-T11 Acotar el silencio por trabajo antes de esperar (F-04) (2026-12-24)
- [x] M120-T12 Unificar el tiempo de turno en telemetría (F-06) (2026-12-24)
- [x] M120-T13 Evitar que acuses tardíos restauren metadatos (F-07) (2026-12-24)
- [x] M120-T14 Sincronizar la ayuda de esperas y concurrencia en español e inglés tras la auditoría (2026-12-24)

