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

## M101 Mejoras en agentes: closed 2026-12-01

## M102 Panel de proyecto y subagentes con agentes externos: closed 2026-12-01

## M103 Perfiles de agentes CLI (agy-cli): agentes externos como perfiles: closed 2026-12-05

## M104 Simplificación de uso y código

Goal: Simplificar la experiencia de uso y reducir código redundante o heredado en la interfaz web y el backend, alineando la UI con el modelo `Perfil = Modelo` / `Proyecto = Entorno` y retirando subsistemas solapados.
Done when: Cada propuesta ha sido discutida y ejecutada (o descartada) con el usuario, con todas las pruebas aplicables de `AGENTS.md` §4, ayuda ES/EN y documentación actualizadas.
- [x] M104-T1 Unificar prompt del sistema en Proyecto (retirar systemPrompt del perfil, Ajustes › Modelo pasa a Instrucciones con restablecer predeterminado, temperatura al capítulo de conexión) (2026-12-05)
- [x] M104-T2 Separar la gestión de Proyecto del modal Nivel de Razonamiento (mover Proyecto a la cabecera con su propio diálogo y dejar Razonamiento + Subagentes en el compositor) (2026-12-05)
- [x] M104-T3 Unificar Conocimiento (RAG) en un único modal y un único acceso desde el compositor (retirar #sidebar-rag-nav y fusionar activación y gestión de ramas) (2026-12-05)
- [x] M104-T4 Sacar «Ejecución en segundo plano» del selector de Perfiles (mover el conmutador o unificar ejecución con servidor cuando está conectado) (dropped: el conmutador elige un modo con ventajas propias (navegador: razonamiento en vivo y RAG; servidor: sobrevive al cierre); se queda en el selector de perfiles)
- [x] M104-T5 Retirar el Inspector de capacidades (#inspector-dialog, inspect(), MODEL_NAME_INFERENCES y capacidades jsonMode/embeddings) en favor de profile-check (2026-12-05)
- [x] M104-T6 Retirar la vía git difftool --gui y la autoinstalación de webdiff en py/tools/diff.py, tool-cards.js y mcp.js (2026-12-05)
- [x] M104-T7 Simplificar Espejo a estado «sin perfil activo» (sin perfil guardado ni casos de solo lectura) y retirar el adaptador custom (2026-12-05)
- [x] M104-T8 Retirar la herramienta get_diagnostics (se mantienen la exportación en la interfaz, incluida Imprimir, y --export en la CLI) (2026-12-05)
- [x] M104-T9 Organizar panel del proyecto y navegación de ficheros (2026-12-05)
- [x] M104-T10 Mostrar siempre los perfiles de solo servidor en el selector (seleccionables con conexión y activan el modo servidor; deshabilitados sin ella) (2026-12-05)
- [x] M104-T11 Botón «Probar conexión» en el editor de perfiles que haga las sondas reales de streaming y herramientas (sustituto ligero del Inspector retirado en M104-T5) (2026-12-05)
- [x] M104-T12 Simplificar prompt del sistema por defecto, protocolo RAG y retirar promptGuide huérfano (2026-12-05)
- [x] M104-T13 Remove delegate_task; Subagentes only offers controller tools with the backend (2026-12-05)

