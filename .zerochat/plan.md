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

## M104 Simplificación de uso y código: closed 2026-12-05

## M105 Simplificación del panel RAG
Goal: Simplificar el diálogo de Conocimiento (RAG) en dos vistas internas (lista de ramas con activación/acciones y vista de detalle/documentos de una rama), retirando los textos de ayuda redundantes en favor del manual.
Done when: El diálogo RAG funciona en dos vistas limpias sin duplicar ramas ni mostrar prosa redundante, la ayuda bilingüe refleja la nueva interfaz y pasan todas las pruebas aplicables.
- [x] M105-T1 Rediseñar el diálogo RAG en dos vistas (lista de ramas y detalle/documentos), limpiar estilos, claves i18n e iconos huérfanos y actualizar pruebas (2026-12-06)
- [x] M105-T2 Actualizar la ayuda bilingüe de RAG (help/rag.html y help/en/rag.html) con el nuevo panel y el matiz del modelo (2026-12-06)
- [ ] M105-T3 RAG 100% local: sacar activeRagBranchIds del entorno de proyecto del servidor (db.py, validador, tope, py/README) y guardar la selección de ramas por proyecto solo en el navegador; descartar ids sin rama en IndexedDB y quitar la rama borrada de todos los proyectos
- [x] M105-T4 Botón de proyecto de la cabecera deshabilitado (no clicable) sin conexión con el servidor local (2026-12-06)



## M106 Simplificación estructural (auditoría 11.21)
Goal: Aplicar los hallazgos de docs/audit-simplificacion-11.21.md: retirar código muerto y mecanismos cuyo motivo ya no existe (varios clientes MCP, subida por tramos, respaldo multiproyecto, run-mode en la web) y sacar la presentación del backend.
Done when: Los hallazgos F-01 a F-09 están resueltos, py/ tiene prueba de arquitectura de código muerto y pasan todos los niveles de pruebas y el lint.
- [x] M106-T1 Retirar código muerto o solo de pruebas en py/ (_run_fallback_profile, _check_cli_run, heartbeat_initialized, cached_engine_entries) y añadir prueba de arquitectura de definiciones sin uso en py/ (F-03) (2026-12-06)
- [x] M106-T2 Retirar campos sin lector: POLICY_STATE_VERSION, security_policies.user_id y version de perfiles en py y js (F-07, F-08) (2026-12-06)
- [x] M106-T3 Respaldo local del entorno solo para general y fuera la rama muerta de applyProjectEnvironment (F-04) (2026-12-06)
- [x] M106-T4 McpManager con un único cliente: fuera Map de clientes, dropClient(id) e isProxy; perfiles por la petición común; renombrar proxy (F-02) (2026-12-06)
- [x] M106-T5 Sacar run-mode.js de la interfaz: predicados de conversación a message-turns.js y la ejecución a run-node.js (F-05) (2026-12-06)
- [x] M106-T6 Tabla única de topes de cuerpo por método y guardado de conversaciones en una sola llamada; retirar save_chunk y cancel_upload (F-01) (2026-12-06)
- [x] M106-T7 Visor de diferencias en el cliente: zerochat/diff/open devuelve datos y una vista JS con CSS de tokens lo pinta; fuera render_diff_html (F-06) (2026-12-06)
- [x] M106-T8 Partir py/run_mode/state.py en run_file.py y run_profiles.py (F-09) (2026-12-06)
- [x] M106-T9 Normas de proyecto: base común (mode-software) para ambos modos y modo agentes como extensión (2026-12-06)
- [x] M106-T10 Contrato de --run-file fuera de AGENTS.md, en agents/README.md enlazado desde AGENTS.md (2026-12-06)
- [x] M106-T11 Actualizar normas ofrece añadir la extensión de agentes a un proyecto sin agents/ (2026-12-06)
- [x] M106-T12 Revisión exhaustiva de pruebas: eliminar o agrupar las triviales o ya cubiertas por otras (2026-12-06)

