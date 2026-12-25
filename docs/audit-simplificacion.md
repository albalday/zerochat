# Auditoría de simplificación de ZeroChat

## Alcance y línea base

Revisión de M124-T1 a T5 sobre ZeroChat 12.1.6, commit `7925657e`. El árbol partía con cambios locales de planificación en `.zerochat/plan.md` y `.zerochat/state.md`. El código bajo revisión coincide con el de ese commit. Quedan fuera de esta entrega la comparación transversal de contratos, la auditoría de la suite y la consolidación global de propuestas de M124-T6 a T8. La revisión de `py/security/rules.py` se solapa con M123-T1 y queda fuera de las propuestas de este informe.

- **Lint.** `npm run lint` pasó con Ruff y Pyright.
- **Suite completa.** `npm test` no dio una ejecución completa en verde. La fase de navegador falló al lanzar Chromium con `shutdown: Operation not permitted`. La prueba de higiene del backend, ejecutada también por separado, devolvió `spawnSync python3 EPERM` en cuatro casos que invocan Python desde Node. El reintento acotado de la suite no llegó a emitir un resumen completo. La pasada aislada de unitarias registró 38 ficheros verdes y 3 fallidos. Los tres ficheros fallidos ejercitan procesos hijos y su causa individual queda sin verificar.
- **Validación focalizada.** Pasaron siete ficheros de pruebas JS de proveedores, vista sin DOM, tarjetas de comandos, almacenamiento e higiene de código, CSS y páginas públicas. Pasaron 36 casos de Python ejecutados directamente de correo MCP, ensamblado del backend y almacenamiento.
- **Generados.** `zerochat.py` coincidió byte a byte con la compilación por salida estándar en Python 3.12.11, 3.13 y 3.14. Los dos módulos generados del sandbox, las bibliotecas vendorizadas con sus licencias y avisos, y los manifiestos de servicios y skills coincidieron al generarlos en un directorio temporal. Pasó la prueba de equivalencia de `sitemap.xml`.

### Medición

El recuento incluye código, configuración de servicios, estilos y las dos entradas de la aplicación. Se mide el código que se mantiene y se contabilizan aparte las pruebas. Se excluyen documentación, dependencias, bibliotecas de terceros y artefactos generados.

| Ámbito | Ficheros | Líneas físicas | Decisiones sintácticas JS/Python | Líneas en bloques repetidos |
|---|---:|---:|---:|---:|
| JavaScript | 83 | 36 929 | 8 634 | 106 |
| Python | 78 | 21 463 | 5 021 | 0 |
| CSS | 16 | 10 319 | — | 90 |
| Automatización | 13 | 1 701 | 339 | 0 |
| Servicios | 10 | 1 082 | 190 | 0 |
| Entradas web | 2 | 1 009 | 10 | 0 |
| **Total mantenido, sin pruebas** | **202** | **72 503** | **14 194** | **196** |
| Pruebas y sus utilidades | 144 | 37 770 | 1 873 | 194 |

Procedimiento para repetir el recuento en el árbol de referencia:

1. Obtener la lista con `git ls-files -z -- js py css services scripts tests zerochat.html sw.js`. Conservar `.js`, `.mjs`, `.py`, `.css`, `.html` y `.json`. Excluir `js/vendor/`, `js/sandbox-node-script.js`, `py/tools/sandbox_script.py` y `services/manifest.json`. Agrupar por primer directorio y juntar los dos ficheros de raíz. Contar con `len(texto.splitlines())`, incluidos blancos y comentarios.
2. En JS, recorrer el AST de Acorn con `ecmaVersion: 'latest'`, modo script para `.js` y módulo para `.mjs`. Contar `IfStatement`, `ConditionalExpression`, `ForStatement`, `ForInStatement`, `ForOfStatement`, `WhileStatement`, `DoWhileStatement`, `SwitchCase`, `CatchClause` y `LogicalExpression`. En Python, recorrer `ast.parse` y contar `If`, `IfExp`, `For`, `AsyncFor`, `While`, `ExceptHandler`, `match_case` y `comprehension`. Cada `BoolOp` aporta su número de operandos menos uno. Es una medida de densidad de decisiones sintácticas, sin equivalencia directa con complejidad ciclomática ni entre lenguajes.
3. Para duplicación literal, comparar tuplas de ocho líneas físicas consecutivas tras aplicar `strip()` a cada línea. Conservar ventanas con más de 160 caracteres acumulados y al menos dos ocurrencias de la misma extensión. Comparar producción y pruebas por separado. Contar la unión de las líneas de cada fichero cubiertas por esas ocurrencias, sin sumar dos veces ventanas solapadas.

Los mayores recuentos en JS están en `file-parser.js` (591), `mcp.js` (347) y `office-parser.js` (344). En Python destacan `security/rules.py` (556, ya en M123), `storage/db.py` (329) y `security/controller.py` (307). Los contadores orientan la lectura. Los 21 patrones literales repetidos de producción incluyen coincidencias de presentación y cubren solo 196 líneas, por lo que la reducción dependerá principalmente de decisiones repetidas y estado prescindible. La medición no sustenta todavía una meta del 10–20 %.

## Hallazgos

Los intervalos indican ahorro neto preliminar, sin cambios de formato. Cada propuesta cabe en un cambio independiente.

| ID | Prioridad | Área | Archivos | Propuesta | Líneas estimadas |
|---|---|---|---|---|---:|
| F-01 | Media | Código muerto | [run-node.js](../js/run-node.js#L71), [headless-adapters.js](../js/headless-adapters.js#L26) | Retirar métodos de tarjetas y estado de bloque usados solo por pruebas | 19–25 |
| F-02 | Media | Arquitectura | [providers.js](../js/providers.js#L861) | Expresar una vez la regla de precedencia de mensajes de Gemini | 10–16 |
| F-03 | Media | Código muerto/Duplicación | [ui-settings.js](../js/ui-settings.js#L634) | Renderizar las tres tarjetas de instrucciones con la misma plantilla | 11–17 |
| F-04 | Media | Arquitectura | [storage.js](../js/storage.js#L295) | Unificar la proyección de metadatos de conversación | 4–9 |
| F-05 | Media | Arquitectura | [db.py](../py/storage/db.py#L166) | Usar el registro de validadores como fuente de campos del entorno | 2–5 |

### F-01 · Estado y métodos sin consumidor en el runner Node

En `js/run-node.js:71–85`, el objeto `HeadlessCommandCard` ofrece `parseResult` e `isFailure`. Las únicas llamadas a esos miembros del objeto del runner están en `test_run_node.js:76–78`. Las tarjetas de comandos del navegador invocan sus propias funciones locales y el registro en `mcp.js:488–490` sí invoca los constructores de vistas del adaptador. En `headless-adapters.js:45–59`, `getText` solo se llama desde `test_headless_adapters.js`. La interfaz de producción documentada y usada en `chat-engine.js:246,370–413` consume `render` y `remove`. El motor obtiene el texto real del resultado y del historial, y el runner publica el progreso por sus callbacks.

Retirar los dos métodos del objeto de Node y el estado de cada bloque. Mantener `render` y `remove` como operaciones vacías del adaptador y conservar los constructores que registra MCP. Preservar el respondedor de autorización y su denegación por defecto. Esto aplica la prohibición de código de producción para pruebas de `AGENTS.md` §2. Verificar el adaptador y la ejecución del runner con streaming, persistencia y pausa de autorización. Las aserciones que leen el estado descartado son las únicas que perderían su objeto.

### F-02 · Regla Gemini repetida dentro del formateador

En `providers.js:861–971`, se inserta el mismo mensaje sintético `Continue` delante de tres variantes de asistente: llamada real a herramienta, llamada creada para un resultado sin pareja y respuesta de texto. Se decide mirando el último mensaje **emitido**, inclusive al inicio del historial. Los mensajes de usuario después de una herramienta siguen otra regla.

Reutilizar una operación local para añadir un mensaje de asistente al resultado. Mantener la normalización de argumentos, firmas, emparejamiento de llamadas y mensajes sintéticos tal como llegan hoy al proveedor. Esto aplica la fuente única por decisión de `AGENTS.md` §2 y conserva el aislamiento por proveedor de `js/README.md` §6. Extender los casos de `tests/integration/test_providers.js` solo si falta alguna de las tres transiciones y comparar los mensajes completos, incluidos orden y contenido sintético.

### F-03 · Tres tarjetas de instrucciones en Ajustes

`ui-settings.js:636–660` repite estructura, región de estado y acción de apertura para `format.md`, `global-instructions.md` y `learned-instructions.md`. El panel ya trata las tres variantes con `data-instruction` en `refreshVisibleInstructions` y `editInstructions`. Solo `format.md` habilita la acción de restablecer.

Generar la estructura desde los tres datos estáticos del propio módulo. Conservar nombres, orden, traducciones, `role="status"`, atributos, elementos deshabilitados y el único botón de restablecimiento. La plantilla no necesita parámetros provenientes de entradas externas. Se aplica `js/README.md` §5 y el límite de sinks de `AGENTS.md` §3. La prueba de navegador debe seguir cubriendo apertura, edición, restablecimiento y modo sin conexión. El ahorro procede de una sola estructura mantenida.

### F-04 · Metadatos de conversación repetidos en IndexedDB

`storage.js:295–332` decide dos veces la presencia de `profileId`, `reasoningEffort`, `serverRun`, `project` y `agent` al construir el registro y su cabecera. La escritura normaliza `serverRun` y la lectura conserva el valor persistido. El indicador de sincronización pertenece al registro y `messagesPending` a la cabecera que consume la interfaz.

Compartir la proyección de campos comunes en ese módulo y dejar explícitos los cambios de forma de cada operación. La versión de IndexedDB, los campos escritos y el significado de falso frente a ausente deben conservarse. Esto aplica la fuente única de `AGENTS.md` §2 en la frontera de persistencia de `js/README.md` §4. Validar en las pruebas de almacenamiento la ida y vuelta de los campos, los registros pendientes y la ausencia de cambios en el contrato de sincronización. Aunque el ahorro es pequeño, evita que un nuevo metadato se pierda por actualizar solo una proyección.

### F-05 · Campos del entorno de proyecto en dos listas

`py/storage/db.py:166–167` enumera las cinco claves del entorno. `_PROJECT_ENV_VALIDATORS` (línea 1415) vuelve a enumerarlas. El primer conjunto decide qué se acepta y qué se lee, el registro decide cómo validar y el orden de la tupla gobierna las escrituras. Un nuevo campo puede quedar admitido sin validador o validado sin llegar a persistirse.

Usar las claves del registro para la comprobación, el filtrado y la escritura. El orden actual del registro coincide con el de la tupla. Mantener los valores por defecto, el error de campo desconocido y el tratamiento de claves antiguas durante la lectura. Se aplica la fuente única de `AGENTS.md` §2 y el contrato de persistencia de `py/README.md` §5. Verificar con los casos de guardado y lectura parcial del entorno en infraestructura. Los validadores con semántica distinta, como un identificador de rama RAG frente a un identificador de servicio, conservan sus topes y predicados.

## Observaciones de las revisiones

- **Código muerto y compatibilidad.** Las comprobaciones de higiene JS no señalan funciones ordinarias huérfanas. La búsqueda adicional se centró en callbacks, métodos de objetos, adaptadores y formatos de entrada. El rechazo explícito de DOC/XLS/PPT binarios de `office-parser.js:927–933` ofrece un diagnóstico al usuario. Las revisiones de perfiles CLI y del esquema SQLite deben conservar los contratos registrados, incluida la migración inicial 14 de M103-D31.
- **Motor y runner.** `generation-controller.js:362` y `run-node.js:351` preparan el contexto con `ChatProjectContext.turnContext` y comparten el bucle `executeAgentTurnLoop`. El estado del compositor y el tratamiento de reanudaciones y persistencia de Node obedecen a entradas distintas. No se justifica introducir una nueva capa común sobre ese bucle.
- **Interfaz, estado y CSS.** `serverModeActive` refleja también una elección del usuario, además de la elegibilidad del perfil y la conexión. No puede derivarse solo de estas últimas. Los selectores de entradas de permisos en `tools.css:1691,1753` comparten tipografía y bordes, pero difieren en espaciado y ancho. Su consolidación aislada tiene poco margen y requeriría mantener la cascada y el estilo de error. Las dos tarjetas de imagen de web y conocimiento comparten el dibujo de la miniatura, con datos de resultado e historial distintos. Por ahora no alcanzan el criterio de extracción de `docs/audit.md` §3.2.
- **CLI, servicios y automatización.** Los directorios de los perfiles CLI y sus comandos de arranque tienen contratos de configuración distintos. El compilador del backend elige el menor módulo listo en cada paso y muestra un ciclo con recorrido ordenado (`scripts/build-backend.py:218–286`). `graphlib.TopologicalSorter` no conserva directamente ambos comportamientos. El ahorro de sustituirlo no está demostrado. Los controles de permisos, validación de ruta y aislamiento se mantienen como contratos independientes.
- **Correo MCP.** Listar, buscar, leer y guardar un borrador repiten la apertura y el cierre en `mail_mcp_server.py:448–547`. Un gestor local con `contextlib.contextmanager` podría compartir ese ciclo y mantener el `logout()` de `finally`. El contexto nativo de `imaplib` suprime `OSError` durante el cierre y cambiaría el error observable. El ahorro neto de un gestor propio ronda 3–5 líneas, por debajo del umbral de la auditoría. La conexión prestada al componer una respuesta tiene un ciclo distinto.
