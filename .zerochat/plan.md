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

## M118 Arreglos para finalizar la versión
Goal: corregir los fallos de la auditoría de 11.59.0, actualizar los textos sobre la automatización de skills y definir la política de compatibilidad hacia atrás para futuros cambios.
Done when: los siete hallazgos de la auditoría estén corregidos, los textos ES/EN describan el flujo automático, la política de compatibilidad para futuros cambios quede recogida en las normas, y pasen las validaciones aplicables de AGENTS.md §4.
- [x] M118-T1 Explorador de ficheros: conservar los nombres literales que muestra el listado y vincular cada editor al servidor y proyecto originales durante la recarga, el guardado y la descarga. Cubrir las regresiones F-01 y F-02 de docs/audit-11.59.0.md. (2026-12-21)
- [x] M118-T2 Integridad de ficheros: impedir que dos guardados con la misma versión tengan éxito y cancelar las descargas paginadas si cambia el fichero o una página queda sin avance. Cubrir F-05 y F-06. (2026-12-21)
- [x] M118-T3 Sincronización de conversaciones: impedir que una lista remota antigua purgue un chat recién sincronizado y verificar que se siguen propagando los borrados remotos reales. Cubrir F-04. (2026-12-21)
- [x] M118-T4 Correo MCP: informar del rechazo parcial de destinatarios y conservar los adjuntos para que se pueda reintentar el envío solo a quienes no lo recibieron. Cubrir F-03 con SMTP simulado. (2026-12-21)
- [x] M118-T5 Prueba de navegación en Ficheros: sustituir la pausa fija por una espera a que se procese la respuesta tardía. Cubrir F-07. (2026-12-21)
- [x] M118-T6 Corregir los textos de las skills oficiales de ZeroChat y su ayuda ES/EN para reflejar la instalación y actualización automáticas y el uso de la copia local en ejecuciones desatendidas. (2026-12-21)
- [x] M118-T7 Dar ZeroChat por plenamente funcional y establecer la norma de proponer opciones de compatibilidad hacia atrás en futuros cambios. (2026-12-21)
- [x] M118-T8 Crear la skill oficial zerochat/skills-manager en SKILL.md y regenerar el manifiesto. Trasladar desde la ayuda las instrucciones para buscar, listar, instalar, actualizar y retirar skills o catálogos de terceros desde repositorios, subdirectorios o archivos locales. Revisar compatibilidad e instrucciones peligrosas sin ejecutar descargas, validar estructura, límites y enlaces, conservar recursos y cambios locales y confirmar borrados compartidos. Respetar permisos, visibilidad y espejo oficial. (2026-12-21)
- [x] M118-T9 Añadir a skills-manager instrucciones para registrar por catálogo de terceros la fuente, subdirectorio y revisión instalada en un fichero local gestionado por la skill. Verificar la actualización individual y conjunta sin perder personalizaciones y solicitar la fuente si falta. Sin cambios en el descubrimiento ni en SQLite. (2026-12-21)
- [x] M118-T10 Validar con skills-manager la instalación selectiva, actualización y desinstalación en un entorno temporal de github.com/trailofbits/skills, subcatálogo plugins/static-analysis. Comprobar recursos, dependencias y agentes específicos de otras plataformas. Si resulta incompatible, identificar otro ejemplo abierto de análisis de seguridad local. Avisar si se requieren cambios de código antes de acometerlos. (2026-12-21)
- [x] M118-T11 Simplificar help/skills.html y su versión inglesa en cuatro apartados sobre qué son las skills, uso, mantenimiento y creación. Sustituir Hermes por el ejemplo validado con solo dos peticiones breves para instalar o actualizar y desinstalar, sin enlaces ni instrucciones técnicas en los prompts. Mantener la explicación del catálogo automático, visibilidad, permisos y alcance compartido. Verificar enlaces y paridad ES/EN. (2026-12-21)
- [x] M118-T12 Actualizar los informes de auditoría, inventario y comparativa de Infraestructura en español e inglés. (2026-12-21)
- [x] M118-T13 Ignorar separador de ruta pelado (/ o \) extraído de flags o asignaciones en run_command (2026-12-22)

## M119 Refactorización de py/run_mode/state.py en tres módulos: closed 2026-12-21


## M120 Mejoras 12.0
Goal: reunir y aplicar mejoras para ZeroChat 12.0.
Done when: se hayan completado las tareas acordadas y las validaciones aplicables.
- [ ] M120-T1 Parametrizar el límite global de ejecuciones simultáneas de agentes, conservando 8 como valor predeterminado.
- [ ] M120-T2 Crear una skill de sincronización con un mecanismo implementado mediante script, utilizable desde run_command y con espera del comando.
- [x] M120-T3 Corregir el refresco en vivo del chat tras finalizar una ejecución rápida en servidor (como comandos / de CLI) cuando el reloj del cliente va adelantado respecto al del servidor: buildSessionMetadata usa Date.now() del navegador mientras el backend guarda updated_at con la hora del servidor, por lo que reloadActiveSession y hasNewerSavedSteps descartan la recarga si el desfase supera la duración del turno. Posible solución: actualizar updatedAt en el estado local con el updated_at devuelto por el servidor al guardar (zerochat/conversations/save) o forzar la recarga en reloadActiveSession cuando finaliza un serverRun sin bloquearla por comparación de relojes. (2026-12-22)
- [x] M120-T4 Corregir interferencias entre reglas en js/markdown.js (código en línea antes de bloques de pensamiento, URLs con paréntesis equilibrados protegidas frente a LaTeX y separación de bloques sin línea en blanco) y carrera de invalidación en resolvedRagImagesCache. (2026-12-22)
- [x] M120-T5 Corregir el SVG provisional RAG, unificar listas y limpiar comentarios y redundancias en markdown.js. (2026-12-22)

