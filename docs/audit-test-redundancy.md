# Revisión de pruebas prescindibles

La revisión de la suite en `bf635d6d` encontró **dos pruebas retirables completas y cinco recortes parciales**. Se rastreó qué comprueba cada candidata y dónde queda su cobertura. Se dio prioridad a las pruebas de navegador y a las que repiten una misma operación con datos equivalentes.

Pasaron `npm run lint` y `npm test`. Hubo 532 pruebas de Node y 395 de Python superadas, con tres omitidas por ser exclusivas de Windows. La comprobación de sincronización de `zerochat.py` también pasó. La revisión no regeneró artefactos.

El criterio es [tests/README.md §6](../tests/README.md#qué-merece-una-prueba). Los contratos de datos, los límites y la integración real entre componentes justifican cobertura propia aunque recorran funciones que también se prueban de forma aislada.

| ID | Prioridad | Área | Archivos | Propuesta |
|---|---|---|---|---|
| F-01 | Media | Pruebas | `tests/browser/browser_models.test.js` | Retirar una carga de navegador que comprueba la caché del catálogo |
| F-02 | Baja | Pruebas | `tests/integration/test_rag_storage.js` | Retirar el guardado sintético de los seis tipos ofimáticos |
| F-03 | Baja | Pruebas | `tests/unit/test_office_parser.js` | Quitar comprobaciones de etiquetas en inglés |
| F-04 | Baja | Pruebas | `tests/browser/browser_sidebar.test.js` | Quitar la comprobación repetida del enlace de nueva pestaña |
| F-05 | Baja | Pruebas | `tests/unit/test_utils.js` | Quitar la comprobación del prefijo de un recuento estimado |
| F-06 | Baja | Pruebas | `tests/integration/test_context_manager.js` | Quitar los casos genéricos del umbral de compactación |
| F-07 | Baja | Pruebas | `tests/unit/test_service_worker.js` | Quitar la búsqueda textual de una llamada a `caches.delete` |

### F-01 · Caché de modelos

En [browser_models.test.js:85](../tests/browser/browser_models.test.js#L85), Playwright llama directamente a los métodos del editor y solo mide el límite que devuelve el catálogo para dos conexiones. [test_model_catalog.js:8](../tests/unit/test_model_catalog.js#L8) ejerce el aislamiento del catálogo, el contexto cargado y el descarte de caché inválida. La prueba de navegador aporta además el paso de guardar y cargar a través del editor.

Antes de retirar el caso de navegador, añadir `max_context_length` al modelo con `loaded_context_length` de la prueba unitaria para preservar el contraste entre el límite nominal y el activo. Si se quiere conservar el enlace del editor con la caché, incorporarlo como una comprobación breve a la consulta de modelos que ya abre el mismo editor en [browser_models.test.js:40](../tests/browser/browser_models.test.js#L40).

### F-02 · Tipos ofimáticos en RAG

[test_rag_storage.js:46](../tests/integration/test_rag_storage.js#L46) verifica que el parser reconoce seis extensiones y que el almacén devuelve el mismo `fileType` que recibe. El caso no ejecuta la ingesta ni relee el documento. [test_office_parser.js:25](../tests/unit/test_office_parser.js#L25) conserva la detección de tipos. [test_office_documents.js:22](../tests/integration/test_office_documents.js#L22) pasa documentos reales por la ingesta y relee su tipo, sus páginas y sus imágenes. Retirar el caso sintético completo.

### F-03 · Etiquetas de documentos

[test_office_parser.js:33](../tests/unit/test_office_parser.js#L33) fija siete etiquetas descriptivas de `getOfficeDocumentKind`. Retirar esas aserciones y mantener la tabla anterior con extensiones modernas, macros, mayúsculas, formatos antiguos y entradas ajenas.

### F-04 · Proyecto en una nueva pestaña

[browser_sidebar.test.js:400](../tests/browser/browser_sidebar.test.js#L400) comprueba el sufijo exacto del enlace tras aceptar un cambio de proyecto. [El caso específico de nueva pestaña](../tests/browser/browser_sidebar.test.js#L465) comprueba ese sufijo, abre la pestaña y verifica el proyecto que llega a `initialize`. Retirar la aserción del primer caso y conservar la confirmación, cancelación y carpeta desaparecida de ese flujo.

### F-05 · Prefijo de recuento estimado

[test_utils.js:103](../tests/unit/test_utils.js#L103) fija tres representaciones de una función que añade un prefijo opcional y llama a otro formateador. Retirar esas tres aserciones. La misma prueba conserva los cambios de formato de duración entre segundos, minutos y horas.

### F-06 · Umbral de compactación

[test_context_manager.js:419](../tests/integration/test_context_manager.js#L419) usa un historial corto y otro largo para obtener dos lados del umbral. [El caso de borde exacto](../tests/integration/test_context_manager.js#L73) verifica esa misma decisión al cruzar el umbral por una unidad. Retirar las dos entradas genéricas y conservar en el primer caso la comprobación de que un checkpoint reciente evita recomponer el resumen.

### F-07 · Limpieza de cachés

[test_service_worker.js:11](../tests/unit/test_service_worker.js#L11) acepta cualquier aparición de `caches.delete` en el archivo. Eso no ejercita qué cachés se borran ni cuándo. Retirar la búsqueda textual. Conservar las comprobaciones de existencia y pertenencia al precache porque protegen el arranque sin red.

## Propuesta de ejecución

Una tarea puede retirar F-02 a F-07 y consolidar F-01. Después debe ejecutar la suite y comprobar que conserva los bordes de contexto, la persistencia del tipo documental y el arranque de la nueva pestaña con el proyecto correcto.

Las regresiones recientes de Run Mode se mantienen. Cubren carreras entre lecturas y escrituras, un fallo de persistencia durante la finalización y la respuesta a un identificador inválido.
