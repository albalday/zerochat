# Revisión desde ZeroChat 12.0.0

## Alcance y validación

Revisión acotada de los 42 archivos entre v12.0.0 (31c99fcc) y dev (2d5fd41f), incluidos los cambios locales de M120-T9 del 24 de diciembre de 2026. El principal riesgo está en la división de una espera lógica en varias llamadas que consumen resultados en el servidor.

- `git diff --check` limpio. `zerochat.py` coincide byte a byte con `python3 scripts/build-backend.py --stdout`. Sin cambios en services/manifest.json, py/tools/sandbox_script.py, js/sandbox-node-script.js, js/vendor/ ni sitemap.xml. No se regeneraron.
- `npm run lint` bloqueado por la caché de uv de solo lectura. Ruff y Pyright instalados pasaron ejecutados directamente.
- `npm test` sin validación completa. Se observaron EPERM al escuchar en 127.0.0.1 y al lanzar Python desde Node. Las suites unit e integration también registraron fallos, incluido JSON vacío en el sandbox de Node. Queda pendiente repetirlas en un entorno con permisos de procesos y sockets.
- Pasaron por separado los siete archivos de pruebas de Markdown, turnos, telemetría, almacenamiento, contexto, conversaciones y MCP. Se reprodujeron F-01 y F-02 con McpToolProvider real y respuestas HTTP simuladas.

## Hallazgos

| ID | Prioridad | Área | Archivos | Problema |
|---|---|---|---|---|
| F-01 | Alta | Estabilidad | js/mcp.js, py/tools/agents.py | Respuestas marcadas como entregadas antes de llegar al controlador |
| F-02 | Alta | Estabilidad | js/mcp.js, py/tools/jobs.py | Se pierde salida si el comando termina con error |
| F-03 | Media | Estabilidad | js/mcp.js, py/tools/jobs.py | El agregado pierde avisos y supera el presupuesto de salida |
| F-04 | Media | Estabilidad | js/agent-core.js | El margen de 30 minutos permite 150 minutos de silencio |
| F-05 | Media | Arquitectura | py/run_mode/acp_tools.py, py/tools/agents.py | ACP anuncia una espera que corta a los 240 segundos |
| F-06 | Media | Estabilidad | js/ui-telemetry.js | El tiempo del turno sigue mostrando la última llamada |
| F-07 | Media | Estabilidad | js/conversation-service.js | Un guardado tardío puede restaurar metadatos antiguos |
| F-08 | Baja | Pruebas | js/mcp.js, py/core/limits.py, tests/integration/test_mcp_tools.js | Límites duplicados sin paridad ni prueba de ambos bordes |

### F-01 · Entrega de respuestas

`py/tools/agents.py:187–211,382–385` marca cada respuesta incluida en el listado como entregada. Si A termina y B sigue activo, el primer tramo puede devolver el texto de A y wait_elapsed. `js/mcp.js:357–382` descarta ese listado. En el segundo tramo el modelo recibe result_seen para A aunque nunca recibió su texto. El detalle permite recuperarlo. Se incumple M96-D10.

Conviene aplazar la marca hasta la entrega efectiva del listado, respetando los presupuestos por agente y total. Probar en integración dos agentes, dos tramos y una consulta posterior. El texto de A debe llegar exactamente una vez.

### F-02 · Salida de comandos fallidos

En `py/tools/jobs.py:694–707` cada lectura avanza model_cursor y una salida distinta de cero produce success=false. `js/mcp.js:363–366` devuelve ese último resultado antes de combinarlo. Con A durante 240 s y B al salir con código 1 tras otro segundo, se obtuvo solo B y 1 s. La siguiente lectura ya no recupera A. Afecta a la integridad del historial de herramientas (AGENTS.md §§2 y 4).

Distinguir una terminación fallida con resultado válido de un error de protocolo. Combinar antes de devolver, conservando el fallo. Añadir a test_mcp_tools.js el caso anterior y comprobar AB, 241 s y código 1.

### F-03 · Presupuesto de salida

`py/tools/jobs.py:55,698–712` recorta cada lectura y devuelve truncated y log_file. `js/mcp.js:367–381` concatena hasta ocho lecturas y conserva únicamente los metadatos de la última. Dos tramos de 5.000 caracteres ya superan los 8.000 de una lectura. Si solo se recorta el primero, el resultado puede perder el enlace al registro. Afecta a AGENTS.md §§2 y 4.

Aplicar un presupuesto al resultado lógico con la misma política de cabecera y cola. Conservar cualquier aviso previo y la ruta del registro. Probar en integración 8.000 y 8.001 caracteres repartidos entre tramos y un primer tramo truncado seguido de otro corto.

### F-04 · Esperas silenciosas

`js/agent-core.js:428–443,493–498,536–565` cuenta segundos solicitados por huella de argumentos. Al agotar el margen solo deja de reconocer progreso. La prueba de `tests/integration/test_agent_runtime.js:634–635` confirma cinco ejecuciones de 1.800 s antes de parar. Son 9.000 s. Variar wait_seconds crea además otro contador para el mismo trabajo. M120-D1 describe un límite acumulado de 1.800 s.

Contabilizar waited_s por trabajo y comprobar el saldo antes de lanzar otra espera silenciosa. Mantener el detector general para otras repeticiones. Probar con tiempos simulados, duraciones variables y nueva salida que reinicie el contador.

### F-05 · Esperas de ACP

`py/run_mode/acp_tools.py:217–231` publica las herramientas de controlador y llama directamente a call_tool. El esquema de `py/tools/registry.py:308` anuncia 1.800 s pero `py/tools/agents.py:374` recorta a 240 s. ACP por stdio no pasa por callLongWait. Un controlador ACP que pide 900 s vuelve al modelo tras el primer tramo. Afecta al contrato de py/README.md sobre check_agents.

Separar el límite HTTP del plazo lógico en la ruta directa. Probar en infraestructura la duración que recibe _wait_for_change en ACP y HTTP para una petición de 900 s, sin dormir.

### F-06 · Telemetría del último turno

`js/ui-telemetry.js:53,81,103,148` prioriza turnSec para la sesión pero lee totalSec de la última llamada para el turno. El caso de `tests/unit/test_ui_telemetry.js:55–65` comprueba 95,40 s solo en la sesión. El pie y el panel pueden discrepar en el mismo chat (M120-T9).

Usar summarizeHistoryUsage sobre el último turno cerrado, manteniendo las estadísticas en vivo durante la generación. Verificar turno y sesión con dos turnos, varios pasos y un historial antiguo sin turnSec.

### F-07 · Respuestas de guardado fuera de orden

`js/conversation-service.js:175–181` vuelve a insertar la copia completa de session al recibir la hora del servidor. Si el usuario renombra mientras espera, el acuse puede sobrescribir el título nuevo en memoria. Si se eliminó la entrada, saveSessionMetadata vuelve a crearla (`js/state.js:392–404`). IndexedDB sí compara la versión pendiente en `js/storage.js:435–441`. Afecta a la coherencia de persistencia de docs/architecture.md §2.3.

Actualizar solo la fecha de la entrada actual si aún existe y corresponde al guardado pendiente. Probar en integración con una promesa controlada que se resuelve después del cambio de título o borrado.

### F-08 · Límites y cobertura

`py/core/limits.py:14–20` y `js/mcp.js:52–55` fijan por separado 240 y 1.800. La prueba de `tests/integration/test_mcp_tools.js:348–400` replica las cifras y pide 600 y 5.000 s. No verifica el cambio exacto de comportamiento en 240/241 ni 1.800/1.801. Afecta a AGENTS.md §§2 y 4.

Derivar los límites de una fuente compartida o verificar su paridad en arquitectura. Parametrizar los cuatro bordes para ambas herramientas comprobando tramos, suma y finalización anticipada.

## Tareas candidatas

1. Corregir la entrega de listados y probar la deduplicación (F-01).
2. Preservar el diagnóstico completo de comandos fallidos (F-02).
3. Aplicar el presupuesto de salida a la espera completa (F-03).
4. Hacer efectivo el límite de silencio por trabajo (F-04).
5. Alinear ACP con el plazo anunciado (F-05).
6. Unificar el cálculo del tiempo de turno (F-06).
7. Proteger los metadatos ante acuses tardíos (F-07).
8. Centralizar los límites y cubrir los bordes (F-08).

Tras decidir la política de espera, revisar la ayuda en ambos idiomas para explicar el plazo total y cuándo se devuelve el control al modelo.
