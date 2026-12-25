# Auditoría de simplificación de ZeroChat

## Resultado y propuestas para discusión

La revisión identifica **diez hallazgos**. El más importante es un fallo reproducible de Unicode en RAG (F-06). Para simplificar con el menor riesgo, empezaría por retirar el estado del runner que solo leen las pruebas (F-01) y después compartir la preparación de cuatro casos del mismo fichero (F-09). Los dos cambios se pueden revisar por separado.

**Ahorro estimado en producción de 32 a 50 líneas** para F-01 a F-05, aproximadamente el 0,04–0,07 % de las 72 503 líneas medidas. En pruebas se podrían retirar otras **44–49 líneas** entre las 26 asociadas a F-01 y las 18–23 de F-09. El subtotal conjunto es **76–99 líneas**. Cada intervalo descuenta el código de sustitución previsto en su propio ámbito. Se han ajustado las estimaciones iniciales para contar también declaraciones, llamadas y particularidades de cada variante.

Ese subtotal corresponde únicamente a los cambios cuantificables. F-07 y F-08 pueden requerir tantas líneas como ahorran. F-06, F-10 y la cobertura adicional de equivalencia podrían aumentar el total. La cifra final requeriría medir cada cambio aplicado. El análisis no permite proyectar una reducción general del 10–20 %.

### Orden sugerido de cambios independientes

| Orden | Cambio | Riesgo y efecto sobre la lectura | Comprobación antes de aceptarlo |
|---|---|---|---|
| 1 | F-06 · Resolver el corte Unicode por separado | Alto por el cambio observable y el presupuesto de contexto. Acordar la unidad antes de implementar. | Repetir los dos ejemplos en N y N+1, incluidas las ramas mixtas. |
| 2 | F-01 · Limpiar la vista sin DOM y sus pruebas | Bajo. Queda visible la interfaz que usa el motor. | Mantener autorización, historial y resultados de comandos. |
| 3 | F-09 · Reutilizar el arranque en pruebas | Bajo. Cada caso mostrará directamente su escenario. | Ejecutar los cuatro casos por separado y juntos. |
| 4 | F-10 · Sincronizar las pruebas | Medio. Separar almacenamiento y semáforo en dos cambios. Las señales deben mostrar el orden exigido. | Forzar cada orden, observar los efectos y garantizar la limpieza ante un fallo. |
| 5 | F-02 · Centralizar la transición de Gemini | Medio por el protocolo del proveedor. Una sola operación expresa cuándo insertar el usuario sintético. | El [caso actual](../tests/integration/test_providers.js#L402) cubre una llamada tras sistema y una herramienta huérfana tras usuario. Añadir a la tabla texto y herramienta huérfana al inicio y tras sistema. |
| 6 | F-05 · Usar las claves del registro de validación | Bajo si se conserva el orden. El alta de un campo tendrá una sola lista. | Verificar parches parciales, claves desconocidas y lectura de configuraciones existentes. |
| 7 | F-07 · Reunir los alias de URL | Bajo. Desacopla extracción y presentación. | Contrastar precedencia, argumentos vacíos y URL exportada. |
| 8 | F-08 · Compartir la política de formatos | Medio. Mantener legibles los patrones y explícita la exclusión de SVG para visión. | Contrastar extracción Markdown, alias, límites binarios y rechazo en visión. |
| 9 | F-03 · Reducir la plantilla de instrucciones | Bajo si se conserva el DOM. Descartar si exige un generador genérico. | Ejecutar la [prueba de Ajustes](../tests/browser/browser_settings_navigation.test.js#L47) con Chromium disponible. |
| 10 | F-04 · Compartir los metadatos de conversación | Medio por la persistencia. Aceptar solo si se distinguen con claridad cabecera y registro. | Ampliar la [ida y vuelta existente](../tests/unit/test_storage.js#L165) con `serverRun: false` frente a ausencia, y comprobar campos pendientes. |

Las propuestas son candidatas para revisión. El diagnóstico no requiere cambios en la ayuda. Si se acuerda una unidad distinta para los límites RAG, comprobar antes de publicar cómo se explica en ambos idiomas.

## Alcance y línea base

Revisión de M124-T1 a T8 sobre ZeroChat 12.1.6, commit `7925657e`. El árbol partía con cambios locales de planificación en `.zerochat/plan.md` y `.zerochat/state.md`. El código bajo revisión coincide con el de ese commit. La revisión de `py/security/rules.py` se solapa con M123-T1 y queda fuera de las propuestas de este informe.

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

Los intervalos estiman líneas netas retirables después de añadir la lógica común, sin cambios de formato. Los detalles de cada propuesta figuran después de la tabla.

| ID | Prioridad | Área | Archivos | Propuesta | Líneas estimadas |
|---|---|---|---|---|---:|
| F-01 | Media | Código muerto | [run-node.js](../js/run-node.js#L71), [headless-adapters.js](../js/headless-adapters.js#L26) | Retirar métodos de tarjetas y estado de bloque usados solo por pruebas | 19–22 |
| F-02 | Media | Arquitectura | [providers.js](../js/providers.js#L861) | Expresar una vez la regla de precedencia de mensajes de Gemini | 6–10 |
| F-03 | Media | Código muerto/Duplicación | [ui-settings.js](../js/ui-settings.js#L634) | Renderizar las tres tarjetas de instrucciones con la misma plantilla | 6–11 |
| F-04 | Media | Arquitectura | [storage.js](../js/storage.js#L295) | Unificar la proyección de metadatos de conversación | 0–5 |
| F-05 | Media | Arquitectura | [db.py](../py/storage/db.py#L166) | Usar el registro de validadores como fuente de campos del entorno | 1–2 |
| F-06 | Alta | Estabilidad | [rag-service.js](../js/rag-service.js#L203), [knowledge.py](../py/tools/knowledge.py#L149) | Corregir el corte Unicode en RAG y acordar la unidad de los límites | Corrección funcional |
| F-07 | Media | Arquitectura | [tool-cards.js](../js/tool-cards.js#L151), [run-node.js](../js/run-node.js#L63) | Resolver los alias de URL una sola vez en el motor compartido | Marginal |
| F-08 | Media | Código muerto/Duplicación | [utils.js](../js/utils.js#L59), [ingestionEngine.js](../js/ingestionEngine.js#L141) | Derivar el patrón de imagen Markdown y la normalización de JPG de la política común | Marginal |
| F-09 | Media | Pruebas | [test_run_node.js](../tests/unit/test_run_node.js#L81) | Compartir la preparación de cuatro pruebas del runner | 18–23 en pruebas |
| F-10 | Media | Pruebas | [test_storage.js](../tests/unit/test_storage.js#L490), [test_conversation_service.js](../tests/integration/test_conversation_service.js#L750), [test_semaphore.py](../tests/infrastructure/py/test_semaphore.py#L103) | Hacer determinista la comprobación de tres órdenes de ejecución | Fiabilidad |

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

### F-06 · Una consulta válida cambia de resultado al activar la rama local

El contrato de las cuatro herramientas de conocimiento se comparte entre ramas (M108-D7). La prueba de arquitectura compara los valores numéricos de los topes. Sin embargo, JavaScript cuenta unidades UTF-16 y Python cuenta puntos de código. La consulta mixta también atraviesa la validación local antes de la RPC. En la lectura, el corte con `slice` puede producir texto Unicode mal formado. Véanse [búsqueda y delegación](../js/rag-service.js#L198), [lectura local](../js/rag-service.js#L247) y [lectura del servidor](../py/tools/knowledge.py#L282).

Reproducción con las entradas reales de `ChatRagService` sobre IndexedDB de pruebas y del backend sobre una rama SQLite temporal. Se emplearon los mismos datos en ambos lados.

| Caso | Navegador | Servidor |
|---|---|---|
| `knowledge_search` con «turbina» completada con «a» hasta 499 letras y un 😀 final | Rechazo por superar 500 | La RPC de búsqueda acepta los 500 puntos de código |
| `knowledge_read` de `doc_n` con `after=1`, títulos S0 y S1, 30 000 letras «a» en el primer fragmento y 9 938 letras «b» más 😀 en el segundo | Aviso de truncado y sustituto alto U+D83D aislado. `isWellFormed()` devuelve falso | Conserva 😀 y entrega los 40 000 puntos de código con cabeceras y separador |

**Decisión previa a implementar.** Contar puntos de código en JS conservaría las entradas válidas y el comportamiento del servidor, aunque podría duplicar las unidades UTF-16 admitidas en el peor caso. Conviene comprobar el presupuesto de contexto y usar un recorrido acotado. Mantener el presupuesto actual del navegador y retroceder un carácter si el corte divide un par solucionaría el texto roto, pero conservaría la diferencia de aceptación. Esta corrección cambia resultados observables y queda fuera del ahorro de refactorización.

Ampliar los casos existentes en [integración JS](../tests/integration/test_rag_service.js#L87) e [infraestructura Python](../tests/infrastructure/py/test_knowledge_tools.py#L138) con el mismo ejemplo en N y N+1, situando el emoji justo en el límite y a ambos lados. Verificar texto íntegro, aviso e identificador de fragmento, además de la delegación mixta. Aplican `AGENTS.md` §2 y §4.

### F-07 · La presentación decide qué URL descarga el motor

Las dos implementaciones de `getUrlArg` eligen por orden `url`, `URL`, `uri`, `link`, `href`, `path` e `input`. El adaptador de Node admite además argumentos nulos. [Las herramientas web](../js/tools/builtin/web.tools.js#L87) consultan la vista para ejecutar la petición, mostrarla y exportarla. El runner mantiene por ello una copia de la regla. Este caso es independiente de los métodos sin consumidor de F-01.

Trasladar la precedencia a una única función compartida de JS, accesible desde las herramientas y la vista, manteniendo el contrato de cada adaptador para argumentos ausentes. Conservar la validación de red en el transporte. El beneficio es que la URL solicitada y la presentada siempre procedan de la misma decisión. Aplican `AGENTS.md` §2 y `js/README.md` §6 y §9. En [las pruebas de herramientas](../tests/integration/test_builtin_tools.js#L50), comprobar argumentos con dos alias distintos y con el primero vacío, tanto para página como para imagen, incluida su exportación.

### F-08 · Los formatos de imagen se vuelven a enumerar en la ingesta

El patrón de imágenes de Markdown en `ingestionEngine.js:141` enumera manualmente los formatos que `utils.js:59–81` ya determina desde `IMAGE_MIME_TYPES`. La conversión de `image/jpg` a `image/jpeg` se repite en [ingesta](../js/ingestionEngine.js#L146), [lectura RAG](../js/rag-service.js#L295) y [descarga web](../js/web-browser.js#L619). Son tres consumidores de una misma convención, según `docs/audit.md` §3.2.

Compartir la fuente del patrón base64, conservando el anclaje de la URL completa en el sanitizador y las capturas del Markdown en la ingesta. Centralizar solo la normalización del alias. La lista ráster para visión sigue excluyendo SVG y el transporte MCP mantiene su validación de base64. Verificar en [ingesta](../tests/integration/test_ingestion_engine.js#L218) JPG, mayúsculas, espacios y tipos desconocidos, y en la lectura para visión que SVG siga excluido. El recuento neto dependerá de la forma de compartir el patrón.

### F-09 · Cuatro preparaciones equivalentes del runner

En [test_run_node.js](../tests/unit/test_run_node.js#L81), los casos de las líneas 81, 140, 184 y 226 sustituyen la conexión y el arranque de RunMode, capturan las opciones y esperan a que arranque el adaptador. Las diferencias de puerto e identificador carecen de aserciones en estos cuatro casos. Un auxiliar local que reciba el contexto de prueba y devuelva las opciones puede sustituir unas 38 líneas por unas 15–20. Usar los mismos métodos reales y mantener los mocks ligados a cada prueba, según `tests/README.md` §6.

Conservar por separado el caso de la línea 27, que comprueba la orquestación, y las cuatro verificaciones de comportamiento. La primera protege los metadatos al reanudar, la segunda la creación con proyecto, la tercera la inyección de contexto y la cuarta la clasificación de errores según los pasos previos. Cada caso debe poder ejecutarse aisladamente. Esta preparación es independiente de las aserciones retirables de F-01.

### F-10 · Tres esperas que pueden ocultar un fallo o producir uno intermitente

| Caso y evidencia | Sustitución propuesta y garantía que debe sobrevivir |
|---|---|
| [Guardado local](../tests/unit/test_storage.js#L504) retrasa 25 ms la primera apertura de IndexedDB | Retener la apertura con una promesa controlada y liberarla desde la prueba tras observar la respuesta de guardado. Conservar la aserción de que el listado posterior no vuelve a subir la copia. |
| [Repintado diferido](../tests/integration/test_conversation_service.js#L777) espera 10 ms tras leer de IndexedDB | Controlar el temporizador con `t.mock.timers` y comprobar cero repintados al volver del guardado y uno al avanzar el reloj. Conservar la lectura del historial. |
| [Espera del semáforo](../tests/infrastructure/py/test_semaphore.py#L103) libera la plaza tras 350 ms | Señalizar con `threading.Event` desde el registro de espera que ya intercepta el caso. Liberar tras observar la espera, con límite de seguridad y limpieza garantizada. Conservar las comprobaciones del bloqueo y de la liberación al morir el proceso. |

Aplican `docs/audit.md` §3.5 y `tests/README.md` §6. Hay una laguna de equivalencia en el guardado. El caso unitario usa la ruta ordinaria y la prueba de repintado prepara una ejecución optimista sin forzar una conexión real al backend. Para modificar [la ruta diferida](../js/storage.js#L805) haría falta comprobar con el backend simulado conectado que el guardado remoto puede terminar mientras IndexedDB sigue retenida y que la copia acaba marcada como sincronizada. Esta garantía difiere de la mera actualización de la barra lateral.

### Cobertura que conservar entre niveles

Se rastrearon las 19 ventanas repetidas de pruebas de la medición inicial y las esperas explícitas. La revisión manual se concentró en sus consumidores y en las garantías de F-01 a F-08.

- **F-01.** Retirar junto al código el [caso del texto interno](../tests/unit/test_headless_adapters.js#L6) y las [aserciones de la vista simulada](../tests/unit/test_run_node.js#L73), unas 26 líneas entre ambos. La autorización y la denegación por defecto siguen en la línea 26 del primero. El análisis del resultado del comando se verifica en [la tarjeta real](../tests/unit/test_command_card.js#L8). Mantener las comprobaciones de ejecución de herramientas del runner.
- **Sincronización.** [La prueba unitaria](../tests/unit/test_storage.js#L285) conserva orden RPC, fecha, contenido y ausencia de segunda subida. [Playwright](../tests/browser/browser_sidebar.test.js#L611) comprueba además que pulsar Conectar inicia la sincronización, mantiene el chat activo y permite cambiar entre el local y el remoto. La preparación parecida no justifica borrar ese flujo de interfaz.
- **MCP.** Las simulaciones de inicialización de [cliente](../tests/integration/test_mcp.js#L9) y [herramientas](../tests/integration/test_mcp_tools.js#L9) comparten el sobre JSON-RPC y divergen en el catálogo y lo que verifican. Mantenerlas locales. Las pruebas de nombres públicos de ambos lenguajes ejecutan implementaciones independientes contra una tabla compartida.

Pasaron los ficheros de almacenamiento, conversación, adaptador sin DOM y tarjetas de comandos, los cuatro casos seleccionados del runner y el caso de espera del semáforo. Las pruebas de navegador se revisaron por lectura debido al bloqueo de Chromium descrito en la línea base.

### Contratos contrastados que conviene conservar

| Contrato | Motivo |
|---|---|
| Nombres MCP en [JS](../js/mcp.js#L30) y [Python](../py/mcp/manager.py#L45) | Cada entorno tiene que resolver la identidad canónica sin consultar al otro. Ya contrastan escapes, separadores y nombres inválidos con una tabla común en ambas suites. |
| Esperas de herramientas en [JS](../js/mcp.js#L343) y [Python](../py/core/limits.py#L17) | Los 240 segundos acotan un tramo HTTP. El límite total regula la petición lógica. [La prueba de arquitectura](../tests/architecture/test_backend_hygiene.js#L111) compara ambas magnitudes por separado. |
| Imágenes en [ingesta](../js/ingestionEngine.js#L82), [lectura de ficheros](../py/tools/filesystem.py#L207) y [MCP](../js/mcp-results.js#L19) | 6 MiB binarios producen 8 MiB en base64. Conviene derivar en JS el máximo codificado del binario y verificar la relación con Python. Cada frontera debe seguir validando su propia entrada. Los 10 MiB de extracción de Office limitan otra fase. |

**Validación de T6.** Pasaron los cuatro ficheros de integración JS de RAG, herramientas nativas, ingesta y MCP, los cinco casos de Python de herramientas de conocimiento y el caso de paridad de nombres MCP. La reproducción adicional de F-06 muestra el hueco de cobertura de Unicode en los bordes.

## Observaciones de las revisiones

- **Código muerto y compatibilidad.** Las comprobaciones de higiene JS no señalan funciones ordinarias huérfanas. La búsqueda adicional se centró en callbacks, métodos de objetos, adaptadores y formatos de entrada. El rechazo explícito de DOC/XLS/PPT binarios de `office-parser.js:927–933` ofrece un diagnóstico al usuario. Las revisiones de perfiles CLI y del esquema SQLite deben conservar los contratos registrados, incluida la migración inicial 14 de M103-D31.
- **Motor y runner.** `generation-controller.js:362` y `run-node.js:351` preparan el contexto con `ChatProjectContext.turnContext` y comparten el bucle `executeAgentTurnLoop`. El estado del compositor y el tratamiento de reanudaciones y persistencia de Node obedecen a entradas distintas. No se justifica introducir una nueva capa común sobre ese bucle.
- **Interfaz, estado y CSS.** `serverModeActive` refleja también una elección del usuario, además de la elegibilidad del perfil y la conexión. No puede derivarse solo de estas últimas. Los selectores de entradas de permisos en `tools.css:1691,1753` comparten tipografía y bordes, pero difieren en espaciado y ancho. Su consolidación aislada tiene poco margen y requeriría mantener la cascada y el estilo de error. Las dos tarjetas de imagen de web y conocimiento comparten el dibujo de la miniatura, con datos de resultado e historial distintos. Por ahora no alcanzan el criterio de extracción de `docs/audit.md` §3.2.
- **CLI, servicios y automatización.** Los directorios de los perfiles CLI y sus comandos de arranque tienen contratos de configuración distintos. El compilador del backend elige el menor módulo listo en cada paso y muestra un ciclo con recorrido ordenado (`scripts/build-backend.py:218–286`). `graphlib.TopologicalSorter` no conserva directamente ambos comportamientos. El ahorro de sustituirlo no está demostrado. Los controles de permisos, validación de ruta y aislamiento se mantienen como contratos independientes.
- **Correo MCP.** Listar, buscar, leer y guardar un borrador repiten la apertura y el cierre en `mail_mcp_server.py:448–547`. Un gestor local con `contextlib.contextmanager` podría compartir ese ciclo y mantener el `logout()` de `finally`. El contexto nativo de `imaplib` suprime `OSError` durante el cierre y cambiaría el error observable. El ahorro neto de un gestor propio ronda 3–5 líneas, por debajo del umbral de la auditoría. La conexión prestada al componer una respuesta tiene un ciclo distinto.
