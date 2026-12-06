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

## M105 Simplificación del panel RAG: closed 2026-12-06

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

## M107 Edición y borrado en el navegador de ficheros
Goal: Editar ficheros de texto y borrar ficheros y carpetas (también con contenido) desde la pestaña Ficheros del panel de proyecto, sin salir de la carpeta del proyecto y sin pasar por el motor de permisos (lo usa la persona, no el modelo).
Done when: Se guarda con detección de conflictos conservando EOL y permisos; se borran ficheros y carpetas vacías con confirmación y carpetas con contenido tecleando su ruta (comprobada también en el backend); pruebas de límites (fuera del proyecto, enlaces, raíz, tope N/N+1) en verde, ayuda ES/EN actualizada y todos los niveles de AGENTS.md §4 y el lint en verde.
- [x] M107-T1 Backend zerochat/files/write: sobrescribe solo ficheros de texto existentes, sha256 en files/read como expected para detectar conflictos, conserva EOL (CRLF) y permisos con _atomic_write_text, tope MAX_TEXT_VIEW_BYTES en N/N+1; decisión que sustituye a M71-D1 (fuera del motor de permisos) (2026-12-06)
- [x] M107-T2 Backend zerochat/files/delete: fichero o carpeta vacía; carpeta con contenido solo con confirmPath igual a su ruta relativa; borra el enlace simbólico y no su destino; rechaza la raíz del proyecto; pruebas de límites (2026-12-06)
- [x] M107-T3 Modo edición en la pestaña de texto (openTextInNewTab con onSave): Editar/Guardar/Cancelar, aviso beforeunload con cambios sin guardar, conflicto con opción de recargar; i18n ES/EN (2026-12-06)
- [x] M107-T4 Borrado en la lista de Ficheros: papelera por fila, Dialogs.confirm para ficheros y ruta tecleada (como al borrar un proyecto) para toda carpeta, porque la lista no sabe si está vacía, recarga del listado; i18n ES/EN (2026-12-06)
- [x] M107-T5 Ayuda ES/EN de la pestaña Ficheros (editar y borrar) y docs de py/README.md y js/README.md si cambian contratos (2026-12-06)
- [x] M107-T6 Ficheros en móvil: la lista y el editor ocupan todo el alto visible (dvh), acciones de fila y cabecera del editor sin desbordar, y edición desde el principio del texto (2026-12-06)

