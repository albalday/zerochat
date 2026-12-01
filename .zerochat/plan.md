# Plan

<!-- Hitos M1 a M90 archivados en .zerochat/archive/ -->

## M91 Adjuntos en el MCP de correo: closed 2026-11-25

## M92 Acciones durante un turno en marcha: closed 2026-11-25

## M93 Correcciones del navegador de agentes: closed 2026-11-25

## M94 Consolidación de la memoria privada de los agentes tras la compactación del 2026-11-25: closed 2026-11-26

## M95 Auditoría 10.48.1: closed 2026-11-26

## M96 Esquema único de agentes (.md), controlador y subagentes: closed 2026-11-26

## M97 Arreglos pequeños agentes: closed 2026-11-29

## M98 Auditoría 10.51.0: closed 2026-11-28

## M99 Validación 10.50.0..HEAD: closed 2026-11-28

## M100 Ajustes de 11.0.0: closed 2026-12-01

Goal: Consolidar la serie 11.0.0 con ajustes de documentación, interfaz, agentes y correcciones pequeñas surgidas del uso real.
Done when: Las tareas abiertas de M100 quedan resueltas o descartadas con el usuario, con sus pruebas aplicables de `AGENTS.md` §4 en verde.
- [x] M100-T1 Revisar y actualizar la ayuda bilingüe (help/ ES/EN) para 11.0.0: enfoque de harness agéntico completo para automatización periódica, simplificación de bloques densos y sincronización de cambios desde 10.0 (2026-11-29)
- [x] M100-T2 Ocultar #btn-toggle-debug al abrir el panel de depuración (revertir su visibilidad cuando el panel está abierto) (2026-11-29)
- [x] M100-T3 Publicar auditoría de madurez funcional, madurez de código, seguridad práctica y comparativa (Claude y ChatGPT) en 3 páginas HTML bilingües enlazadas desde arquitectura (2026-11-29)
- [x] M100-T4 Estimar reasoningTokens cuando el proveedor omite el contador, persistir usage compacto por mensaje assistant (sin enviarlo al modelo) e incluirlo en exportación JSON (2026-11-29)
- [x] M100-T5 Mostrar tokens de razonamiento en el pie de mensaje (vivo e historial) y resumen de consumo en el aviso de supervisión de agentes (ES/EN, ayuda y pruebas) (2026-11-29)
- [x] M100-T6 Resaltar con borde de contraste de tema las zonas desplegadas del panel MCP (2026-11-29)
- [x] M100-T7 Rebajar ResizeObserver loop a warning en debug.js y diferir con requestAnimationFrame los ResizeObserver síncronos (tool-cards.js y ui-conversation.js) (2026-11-29)
- [x] M100-T8 Simplificar pie de mensaje en turnos multi-llamada (N llam. solo totales, simétrico vivo/historial) y añadir razonamiento y totales de conversación al panel de telemetría (2026-11-29)
- [x] M100-T9 Consolidar revisión post-M100: unificar suma de consumo y fuente de supervisión, reutilizar findActiveTurnStartIndex/formatDuration/stat_calls, gestionar foco en debug.js y evitar pruebas duplicadas (2026-11-29)
- [x] M100-T10 update_plan: description says statuses are tracked per step (notes if not tracking), toModel returns the current/next step, and a one-shot stale-plan notice after K tool calls without update while items stay open (2026-11-29)
- [x] M100-T11 Sustituir el selector de perfil en cabecera por una pastilla fija «Solo lectura» al abrir una conversación de agente (con el agente y su perfil en el tooltip) (2026-11-29)
- [x] M100-T12 Patrones de comando en sh: comillas simples literales y la \ no abre ruta (grep con regex autorizable) (2026-11-29)
- [x] M100-T13 Evitar escritura sin cerrojo en stderr desde ZeroChatHTTPServer.handle_error al cerrar el servidor (carrera en Windows CI) (2026-11-29)
- [x] M100-T14 Ocultar el compositor en conversaciones de agente salvo ask_user pendiente con servidor, con Detener en el aviso de supervisión (2026-11-29)
- [x] M100-T15 Registro de seguridad: origen de cada petición HTTP (IP, proxy, credencial, cabeceras del cliente) (2026-11-29)
- [x] M100-T16 Quitar el icono de carpeta de las cabeceras de proyecto en el historial y darles un fondo gris suave diferenciado (2026-11-30)
- [x] M100-T17 Composer: Enter inserts a line break, Ctrl/Cmd+Enter sends (2026-11-30)
- [x] M100-T18 update_plan stale notice: fire once per plan when it has open items after STALE_PLAN_STEPS steps AND STALE_PLAN_MS since its last update (clock in the agent loop, reset on resume), and log it to the debug panel (2026-11-30)

## M101 Mejoras en agentes

Goal: Mejorar el ciclo de vida de los agentes (limpieza de logs y agentes efímeros) y ampliar los subagentes con el CLI `agy -c`.
Done when: Las tareas de M101 quedan resueltas o descartadas con el usuario, con sus pruebas aplicables de `AGENTS.md` §4 en verde.
- [x] M101-T1 Borrado de logs de agentes y agentes efímeros (2026-12-01)
- [ ] M101-T2 Usar agy -c como subagente

