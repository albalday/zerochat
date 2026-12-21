# Plan

<!-- Hitos M1 a M111 archivados en .zerochat/archive/ -->

## M112 Consolidación de la memoria privada de los agentes tras la compactación del 2026-12-09: closed 2026-12-09

## M113 Sistema de skills, serialización de sesiones de navegador y conversión de WhatsApp: closed 2026-12-13

## M114 Comandos `/` en perfiles CLI: closed 2026-12-19


## M115 Consolidación de la memoria privada de los agentes tras la compactación del 2026-12-20: closed 2026-12-20

## M116 Pequeños ajustes de seguridad: closed 2026-12-20

## M117 Gestión de memoria e instrucciones de sistema generales y por proyecto
Goal: definir e implantar la gestión de instrucciones globales en tres ficheros (format.md, global-instructions.md, learned-instructions.md) retirando las instrucciones por proyecto, y definir el proceso de aprendizaje posterior.
Done when: las instrucciones operan desde ~/zerochat/instructions/ con edición en ChatTextView desde Ajustes › Global › Instrucciones, respaldo offline de solo lectura y paridad entre navegador, runner Node y perfiles CLI (sin systemDataPrompt por proyecto), con documentación, ayuda ES/EN y pruebas de AGENTS.md §4 en verde, y se ha estudiado y definido el proceso learn sobre learned-instructions.md.
- [x] M117-T1 Definir la gestión de la memoria general y por proyecto. (2026-12-20)
- [x] M117-T2 Definir la gestión de las instrucciones de sistema generales y por proyecto. (2026-12-20)
- [x] M117-T3 Quitar de Simplificar memoria la consolidación de memoria propia y el hito recordatorio (2026-12-20)
- [x] M117-T4 Backend de instrucciones globales en ~/zerochat/instructions/ y perfiles CLI: py/tools/instructions.py (format.md 8192 chars sin fichero hasta personalizar + reset, global-instructions.md 16384 chars, learned-instructions.md 4096 chars, 0700/0600 fuera de directoryRules), RPCs UI-only zerochat/instructions/read|write con sha256 y FILE_CONFLICT_CODE, entrega en initialize, is_agent_run + system_prompt en zerochat/run/prompt, ensamblaje en py/run_mode/acp_run.py, build:backend y pruebas Python de bordes N/N+1 (ver docs/M117-instrucciones.md) (2026-12-20)
- [x] M117-T5 Motor JS, Ajustes › Global › Instrucciones con ChatTextView y retirada vertical de systemDataPrompt del proyecto: bloque global instructions con respaldo de solo lectura instructions_v1 en localStorage, ensamblaje en chat-engine.js y run-mode.js (chat humano vs agente), mover Instrucciones a Global con 3 tarjetas editables solo con servidor conectado (Abrir y Restablecer format.md), quitar systemDataPrompt de PROJECT_ENVIRONMENT_FIELDS y run_project_environment, limpiar huérfanos y pruebas unitarias/paridad/integración/Playwright (ver docs/M117-instrucciones.md) (2026-12-20)
- [x] M117-T6 Documentación, ayuda ES/EN y cierre de la estructura de instrucciones: actualizar docs/architecture.md, py/README.md, js/README.md y help/ (ES y EN), eliminar el borrador docs/M117-instrucciones.md y validar todos los niveles de AGENTS.md §4 y lint (ver docs/M117-instrucciones.md) (2026-12-20)
- [x] M117-T7 Estudiar y definir el proceso automatizado de aprendizaje (learn) para alimentar y mantener learned-instructions.md (2026-12-20)
- [x] M117-T8 Corregir los siete hallazgos de la auditoría de M116 y M117 (2026-12-20)
- [x] M117-T9 Replicar automáticamente skills/zerochat/ desde el servidor de confianza de la interfaz a ~/zerochat/skills/zerochat/. Generar al publicar un manifiesto plano de rutas relativas y SHA-256 por fichero, incluidos scripts y recursos. Sincronizar al arrancar con interfaz y cada hora junto con MCP. Descargar solo ficheros nuevos o modificados, comprobar sus huellas y retirar los eliminados del catálogo oficial. Validar rutas y enlaces para limitar los cambios al espejo y conservar la instalación anterior ante fallos o descargas incompletas. Usar la copia local en ejecuciones desatendidas. Mantener la activación independiente de la instalación y respetar los demás catálogos. Sin firmas digitales, versiones por skill, estado adicional en SQLite ni controles manuales de actualización. (2026-12-21)
