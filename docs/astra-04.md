# Astra 04 · Persistencia y sincronización

M123-T7 · 25 de diciembre de 2026 · Base de lectura `687a2801`

**Empezaría por las imágenes y la escritura SQLite.** En ambos casos dos caminos implementan la misma operación con una diferencia localizada. Pueden conservar sus entradas públicas y compartir el trabajo interior. Juntos sustituyen 262 líneas por unas 176–224, con un ahorro estimado de **38–86 líneas**. La decisión más delicada es qué se comparte. Una cabecera pendiente puede tener mensajes útiles y dos registros con la misma fecha se concilian de forma distinta según sean perfiles o conversaciones.

## Alcance y medida

La responsabilidad del área es conservar datos utilizables sin conexión, incorporar cambios de otros procesos y reanudar el trabajo sin sobrescribir una edición o perder adjuntos. La unidad de análisis es la operación persistente, desde la decisión de leer o escribir hasta la confirmación y la invalidación de caché. Se incluyen las consultas y transacciones de `py/storage/`. El transporte, los permisos, el motor, la representación visual, el diseño de pruebas y las definiciones compartidas entre lenguajes se toman como contratos externos.

Inventario reproducible con `wc -lc` sobre las rutas de la tabla. Son líneas físicas y bytes de fuente, incluidos comentarios y blancos. Se cuenta cada fichero completo para dimensionar el entorno, aunque solo se proponen cambios en los intervalos citados más abajo.

| Módulo | Líneas | Bytes | Responsabilidad y dependencias |
|---|---:|---:|---|
| `js/storage-db.js` | 141 | 5 801 | Apertura compartida, esquema, peticiones, cursores y cierre de IndexedDB |
| `js/storage.js` | 1 060 | 47 320 | Preferencias, cookies, historiales, imágenes y conciliación sobre ZeroChatDB, Utils y el cliente de ChatMCP |
| `js/ragStorage.js` | 213 | 9 519 | Rama local, validación y sustitución de documentos sobre la misma base |
| `js/profile-repository.js` | 474 | 18 916 | Documento versionado, secretos locales y perfiles volátiles sobre ChatStorage y Web Crypto |
| `js/conversation-service.js` | 620 | 29 403 | Coordina ChatState, almacenamiento, configuración y ciclo de sesión |
| `py/storage/db.py` | 1 696 | 79 599 | Esquema SQLite, transacciones, perfiles, historiales, blobs, proyectos, políticas y ejecuciones |
| `py/storage/rpc.py` | 236 | 10 532 | Despacho, contexto de ejecución y respuestas con revisión |
| `py/storage/obfuscation.py` | 49 | 2 172 | Representación de secretos en disco |
| **Total de referencia** | **4 489** | **203 262** | Excluye el ejecutable generado, consumidores, pruebas y documentación |

Las referencias son líneas inclusivas de esa revisión. Para reproducirlas basta con `git show 687a2801:js/storage.js | nl -ba` y cambiar la ruta. Los tamaños retirados son los bloques que se reemplazarían enteros. Todo lo que se reutilice dentro de ellos vuelve a contar como añadido, incluidos adaptadores, comentarios y separación. El ahorro es la diferencia entre ambos tamaños. Las adiciones son **presupuestos de diseño**, desglosados por operación y calibrados con los bloques actuales. El extremo bajo supone reutilizar las primitivas citadas y el alto deja explícitas las ramas de error y adaptación. Son escenarios de implementación, sin prototipo ni intervalo estadístico. No se asigna ahorro por mover código, cambiar el formato o reducir pruebas.

## Recorrido de los datos

1. **Arranque y desconexión.** `js/storage.js:67–197` usa preferencias con prefijo propio, respaldo en memoria si falta Web Storage y una cookie por URL validada. Sin URL toma la última sesión guardada. El entorno de general, las instrucciones y la selección local de conocimiento tienen claves distintas. El restablecimiento agrega fallos por recurso en 199–262. `js/storage-db.js:14–70` abre una sola ZeroChatDB v7 con siete almacenes. Una actualización recrea la base. Subir la versión para simplificar índices pondría en riesgo también chats sin subir (M108-D6).
2. **Conexión.** `js/mcp.js:1353–1375` comparte la promesa de perfiles y entrega operaciones de listado, guardado y revelación. `js/profile-repository.js:379–465` permite fusionar o cancelar ante cambio de servidor o primer conflicto. En paralelo lógico, el listado de sesiones pasa por `js/conversation-service.js:76–96` y `js/storage.js:589–615`. Hay dos lecturas locales alrededor del RPC y una tercera si se aplican cabeceras o bajas. La primera acota bajas admisibles, la segunda incorpora ediciones durante la espera y la última recupera el orden real. La secuencia de carga evita publicar una lista anterior.
3. **Apertura.** En `js/storage.js:378–393,622–684` se comprueba la versión conocida o se ofrece la longitud local y el último id. El servidor puede devolver sin cambios, cola o historial completo (`py/storage/rpc.py:110–119`, `py/storage/db.py:528–553`). Se relee la cabecera antes de aceptar la copia remota. Una pendiente sin red abre los mensajes anteriores si existen. Solo sin mensajes produce `CONVERSATION_NOT_DOWNLOADED` (M63-D4). La hidratación ocurre después de reconstruir el historial.
4. **Guardado.** `js/conversation-service.js:108–197` fija proyecto, perfil por id y razonamiento, descarta guardados redundantes y protege el estado frente a acuses tardíos incluso en el mismo milisegundo. `js/storage.js:395–415,528–579,800–827` prepara imágenes y reemplaza el historial local. Con servidor, solapa la escritura local y la subida. Al iniciar una ejecución puede devolver el acuse remoto antes de terminar la copia local. La marca `synced` espera a la escritura y comprueba la fecha (435–444). El runner usa solo el camino remoto y encadena guardados (`js/headless-adapters.js:65–115`).
5. **Confirmación y seguimiento.** `py/storage/rpc.py:122–150` prepara el contexto de ambos guardados. SQLite mezcla la cabecera dentro de la transacción, confirma y notifica. `conversations_revision` combina número, máximo y suma de fechas (`py/storage/db.py:1305–1311`). Es un indicio de cambio, insuficiente para decidir conflictos. `js/mcp.js:549–557,753–754` y `js/app.js:847–893` distinguen el eco propio, el cambio de lista y el avance o fin de la ejecución enfocada. Recargar conserva la sesión abierta y descarta resultados tardíos o durante inferencia (`js/conversation-service.js:265–279`, M98-D5).
6. **Búsqueda, borrado y conocimiento.** `js/storage.js:832–906,973–1027` combina búsqueda remota con locales pendientes de subir, sin descargar el historial remoto. El borrado explícito conectado exige éxito remoto previo y separa proyecto e historial de agentes o chats (M87-D1). Los índices de referencias protegen imágenes compartidas (M68-D7). Los documentos RAG locales se reemplazan en una transacción (`js/ragStorage.js:128–163`). Las ramas remotas publican por partes y limpian una subida fallida incluso tras cancelar (`js/rag-sources.js:134–151`). Son colecciones independientes, sin réplica entre ambas.

### Qué debe seguir siendo distinto

| Situación | Conversaciones · `js/storage.js:417–444,589–615,839–845` | Perfiles · `js/profile-repository.js:323–352,387–451` |
|---|---|---|
| Misma fecha | Una local editada y completa se sube. Una sincronizada no necesita transferencia en el listado | Se reconstruye desde remoto, se puede recuperar la clave y no aumenta el contador de descargas |
| Local más reciente | Solo gana sin `synced` ni `messagesPending`. Con marca y fecha distinta manda el servidor | Se sube aun con `synced` si la fecha local es mayor |
| Ausencia remota | Solo se purga una copia previamente sincronizada o pendiente que conserve fecha y ambas marcas en la transacción | Se quita la sincronizada. Una fusión aceptada desmarca antes las locales |
| Ausencia local | Se recibe la cabecera pendiente. Un borrado sin conexión puede reaparecer | Se importa el perfil y se resuelve su clave. No hay registro de bajas sin conexión |

Estas diferencias, el acceso diferido a mensajes, la resistencia a relojes desfasados, los dos soportes y los límites de transferencia son complejidad esencial (M79-D2, M81-D1, M111-D10). La duplicación accidental está en recorrer dos veces los mismos datos, construir varias veces la misma sentencia o repetir la misma decisión en varias ramas. El sistema tampoco promete edición simultánea del mismo chat en dos pestañas (`py/README.md:52–53`).

## Propuestas independientes

| Propuesta | Retiradas | Añadidas estimadas | Ahorro neto estimado |
|---|---:|---:|---:|
| A · Recorrido de imágenes común al navegador y al runner | 140 | 92–118 | 22–48 |
| B · Una transacción de escritura de conversación en SQLite | 122 | 84–106 | 16–38 |
| C · Una proyección de las filas de ejecución | 65 | 38–52 | 13–27 |
| D · Conciliación de perfiles con una sola resolución por dirección | 115 | 86–106 | 9–29 |
| E · Cursor compartido y retirada de mensajes en una pasada | 64 | 53–70 | −6 a 11 |
| F · Lectura condicional y registro único del prefijo | 65 | 48–61 | 4–17 |
| **A + B + C + D + F** | **507** | **348–443** | **64–159** |
| **Con E** | **571** | **401–513** | **58–170** |

La suma representa una sustitución conjunta sin solapes. La incertidumbre de E aconseja decidirla por separado. Las cifras cubren producción en los ficheros inventariados. Para conocer el saldo de todo el repositorio habría que contabilizar también los cambios efectivos de pruebas y documentación tras implementar.

### A · Compartir el recorrido de imágenes y separar dónde se guardan

En `js/storage.js:449–465,467–520,698–758,762–769` hay dos recorridos de preparación, dos hidratadores y una extracción de identificadores que ya hace `blobIdsOf` (332–333). Los dos hidratadores agrupan por id y usan el mismo límite. El navegador ya envía referencias ligeras al guardado remoto, pero la ruta de subida también admite imágenes incrustadas.

- Mantener `prepareMessagesForStorage` y `externalizeInlineImages` como entradas a un recorrido que preserva orden y mensajes intactos cuando corresponde. La operación local omite entradas inválidas y usa `saveBlob` solo si falta el id. La remota deja pasar referencias sin datos y usa el id confirmado antes de decodificar. Compartir `toLightweightImage` (687–696). No mutar las imágenes originales al guardar.
- Agrupar una vez las referencias sin datos y distribuir cada resultado a todas ellas. En navegador consultar primero IndexedDB y guardar lo recuperado. En Node resolver directamente por RPC sin abrir la base. Mantener el error de lectura local fuera de la captura tolerante de descarga y guardado de caché. Conservar la clave por cliente o función de backend (36–42,446).
- Usar `blobIdsOf` en la subida por lotes. Mantener cuatro transferencias concurrentes como máximo, consultas de hasta 1 000 ids y el límite local de 50 MiB (24–33,770–794,919–943). No paralelizar la primera subida de dos imágenes idénticas antes de que se confirme su id.

**Presupuesto.** Agrupación y extracción 15–19, recorrido y dos operaciones de preparación 40–50, hidratación con sus dos entradas y tratamiento de fallos 37–49. La mayor variación depende de conservar la identidad de mensajes intactos y el trato diferente de imágenes incompletas. Medir llamadas a `has/get/put` por id y por cliente, además de comparar el contenido persistido.

### B · Compartir la escritura SQLite, manteniendo las dos operaciones públicas

En `py/storage/db.py:655–672,675–778` se repiten lectura de cabecera, mezcla, escritura de columnas, vinculación de imágenes, relectura y aviso. Conservar las firmas de `save_conversation` y `append_conversation_messages`. Ambas delegarían en una escritura privada con una precondición opcional de cola. Distinguir una cola inválida de la ausencia de precondición antes de entrar al escritor.

1. Mantener el orden de validación, los mensajes de error propios y la conversión de mensajes nulos a lista vacía. Preparar metadatos y referencias antes del bloqueo. Dentro de `_immediate_transaction` (245–254), leer también el contador.
2. En modo cola exigir fila, contador exacto y mensaje previo coincidente. Si falla, devolver `None` sin escritura ni notificación. Reutilizar `_merge_saved_header` (620–639) y el UPSERT de 704–712 con longitud inicial más mensajes nuevos. En conflicto conservar la creación original, el proyecto, la identidad de agente y las reglas de perfil y `launch`.
3. Solo el reemplazo recoge referencias antiguas y elimina mensajes y vínculos. Ambos llaman a `_insert_messages` con el desplazamiento apropiado e insertan los vínculos una vez. Recoger únicamente huérfanos candidatos tras vincular. Conservar relectura posterior a la confirmación y un único aviso de éxito.

**Presupuesto.** Entradas y validaciones 24–30, preparación y comprobación del prefijo 21–27, mezcla y UPSERT 13–16, sustitución, enlaces, lectura y aviso 26–33. La bifurcación por modo debe quedar visible. Un error aquí podría convertir una cola en historial completo. Conservar `fullSaveRequired`, la denegación durante una ejecución y los dos RPC de `py/storage/rpc.py:122–150`. El cliente sigue reintentando el envío completo ante método ausente o petición explícita (M111-D10).

### C · Definir una vez la correspondencia de las 14 columnas de runs

`py/storage/db.py:1165–1229` enumera las columnas en lectura, inserción, actualización y valores posicionales. El esquema (146–161) tiene una clave y trece columnas actualizables. La propuesta se limita al acceso a datos de esta tabla.

Usar una tupla privada de columnas simples obligatorias y construir una fila explícita para la clave validada y las excepciones. En lectura, extraer solo las columnas permitidas y decodificar con `_json_column` (1156–1162). En escritura, generar una vez la lista de columnas, parámetros con nombre y asignaciones `excluded` a partir de nombres constantes internos. Pasar los valores como parámetros. Ningún nombre puede venir del contenido recibido. Mantener el UPSERT por `conversation_id`, la confirmación y el aviso.

**Presupuesto.** Columnas y sentencia específica 12–17, lectura 9–13, preparación y ejecución 17–22. El extremo alto conserva explícitas las distinciones entre ausente, nulo y vacío. En particular, `pending` es obligatorio aunque admita nulo, `warnings` vacío vuelve como lista, `usage` vacío se guarda nulo y `step_text` cae a cadena vacía. Una nueva ejecución debe limpiar el resultado anterior. Si la sentencia generada exige una abstracción SQL general o debilita las comprobaciones estáticas, conservar la sentencia literal y retirar esta estimación.

### D · Resolver cada perfil una vez por sentido de transferencia

`js/profile-repository.js:323–373,402–465` descifra una clave local al construir la subida y vuelve a abrirla después del RPC para decidir qué conservar (357,412). Al descargar hay tres sitios que incorporan el registro remoto (439,444,449). Ya existe un mapa de remotos por id.

- Hacer que la preparación de subida entregue el cuerpo y el indicador de clave ilegible calculados con la misma lectura. Conservar la distinción entre clave legible, omisión para respetar la del servidor y cadena vacía para borrarla. Tras la respuesta, conservar solo el secreto local válido o nulo y el indicador correspondiente. Nunca copiar el cuerpo de subida al documento local.
- Recorrer las locales en su orden, consumir la pareja del mapa y resolver baja, subida o incorporación remota. Pasar las remotas sobrantes por la misma incorporación al final. Reutilizar las fechas normalizadas para decidir si se puede conservar el secreto y si cuenta como descarga. Mantener comprobación de id en la revelación, camino sin revelador, contadores y una sola escritura final. Conservar la cancelación previa (379–401) y los perfiles de sesión en memoria (200–280).

**Presupuesto.** Incorporación y clave remota 25–31, construcción de subida y acuse 26–33, recorrido, contadores y publicación 35–42. El coste depende de cómo se conserve la proyección permitida sin propagar campos remotos. Comparar orden, contadores y presencia de campos, no el texto binario de un secreto recién ofuscado. Un fallo de revelación no debe publicar un documento parcial.

### E · Sustituir dos barridos por uno al retirar mensajes

`js/storage-db.js:89–119` implementa dos bucles de cursor. `js/storage.js:401–404,847–849` materializa todos los mensajes antiguos para obtener sus imágenes y después recorre otra vez las claves para borrar. La búsqueda en 980–1005 implementa otro bucle.

Proponer un recorrido interno sobre una petición de cursor con visitante síncrono. Mantener los dos adaptadores existentes para lectura y borrado por clave de RAG. Para retirar mensajes, recorrer valores de `by_conversation`, añadir al conjunto los ids extraídos de cada mensaje y borrar por clave primaria antes de avanzar. En reemplazo, descontar los ids nuevos. En borrado múltiple, acumular candidatos hasta el final. Mantener `deleteOrphanBlobs` (335–342), la comprobación de versión antes de borrar y la invalidación de prefijos tras confirmar. La búsqueda debe conocer primero el ámbito de cabeceras, conservar el orden de coincidencias y esperar a la transacción.

**Presupuesto.** Recorrido y adaptadores 23–30, exportación, consumo y retirada 12–17, búsqueda 18–23. Para N mensajes antiguos se pasaría de N visitas de valor y N de clave a N de valor, con los mismos N borrados. Se evita retener el array completo anterior, aunque siguen vivos los ids candidatos y el nuevo historial. No se infiere una mejora de tiempo a partir de las visitas. Vigilar excepciones del visitante, abortos y transacciones inactivas. Conservar el cursor de claves cuando solo se borran fragmentos RAG. Si crece el código y la medición no compensa, descartar E.

### F · Una salida para las lecturas confirmadas por el servidor

En `js/storage.js:49–58,558–560,633–684` se administra el mismo prefijo tras subir, leer sin cambios y recibir mensajes. Extraer la preparación de la consulta y una operación de registro de prefijo por id. La consulta debe devolver junto a los parámetros el historial exacto al que se refiere la posición. Si no puede obtenerlo, se conserva la petición completa.

La respuesta sin cambios recupera la copia local. La incremental se concatena solo con posición coincidente y pierde sus campos de transporte. La completa conserva la comprobación de la última edición local. Solo los caminos confirmados llegan al registro común, antes de hidratar. En subida, un prefijo inválido elimina el anterior. En lectura, hoy solo se actualiza si se pudo construir. Mantener esa diferencia y el momento de comprobación del cliente, sin introducir una marca persistente. El prefijo usa la representación canónica de cada mensaje (44–47,532–535). La firma de sesión de `js/conversation-service.js:140,169–186` observa el historial en memoria y cumple otra función.

**Presupuesto.** Preparación de consulta 14–18, resolución y escritura local 22–28, registro y llamada de subida 12–15. El margen es pequeño si se necesitan salidas especiales. Una consulta sin cambios, una copia local ganadora y una respuesta ausente deben conservar exactamente sus lecturas, escrituras y efectos de caché.

## Alternativas descartadas

- **Una sola copia en el servidor o descargar siempre todo.** Se perdería el nivel autónomo del navegador o aumentaría el trabajo al conectar y buscar. Una base IndexedDB nueva exigiría migrar conversaciones aún no replicadas y documentos locales. Mantener v7 y el esquema SQLite existente (M103-D31, M108-D6).
- **Un reconciliador genérico de perfiles, chats y RAG.** La tabla de decisiones muestra diferencias incluso en empate. Una rama RAG remota tiene publicación por partes y una base independiente. Compartir mecanismos concretos evita añadir políticas configurables para cada excepción.
- **Un solo RPC de escritura o confiar en el último id.** Un servidor antiguo podría interpretar una cola como reemplazo. Un mensaje editado puede conservar su id. Mantener la comprobación de contenido en el emisor y la precondición transaccional del receptor. Tampoco sustituir la revisión global por una versión de fila.
- **Una sola lectura del listado o una cola universal de guardados.** La instantánea previa protege altas concurrentes y la posterior protege ediciones. Serializar todo cambiaría el inicio de ejecuciones con `deferLocal`. El acuse del servicio usa identidad del guardado y la marca duradera compara fecha. Una protección no sustituye a la otra.
- **Un repositorio genérico o un generador SQL para todas las tablas.** Proyectos, políticas y secretos requieren validación y transacciones propias. La repetición de columnas justifica evaluar C solo en `runs`. No se imputa ahorro a separar físicamente `db.py`.

## Migración gradual y demostración de equivalencia

La opción conservadora mantiene firmas públicas, cookies, claves, formatos, índices, versión de base y métodos RPC. Permite desplegar cliente y servidor por separado y revertir cada sustitución sin convertir datos. Una versión nueva de esquema o protocolo requeriría decidir antes entre migración explícita y convivencia temporal de lectores (M118-D4). Ninguna propuesta necesita ese coste.

1. **Fijar la referencia.** En copias desechables idénticas, registrar entradas, orden de efectos, cuerpos sin secretos, errores y estado final antes y después. Comparar ids, cabeceras, mensajes por posición, vínculos y filas lógicas. Usar fechas controladas y comparar el contenido recuperado de blobs. No hacer escrituras dobles en datos reales.
2. **Aplicar A y B por separado.** Primero hidratación, después preparación de imágenes. En el servidor empezar por compartir vinculación y luego la transacción. Cruzar cliente anterior y nuevo con servidor anterior y nuevo, incluyendo la ausencia de `append`. Comparar número de transferencias y bytes enviados para un turno con prefijo intacto y otro editado.
3. **Introducir C y D independientemente.** Comparar ida y vuelta de filas reales de prueba, reinicio de una ejecución y perfiles sin clave, bloqueados o ilegibles. Mantener intactas las entradas de perfiles volátiles y el ámbito del runner. Revisar F después con la misma secuencia de acuses.
4. **Evaluar E al final.** Medir visitas, pico de memoria y tiempo para reemplazo y borrado de historiales de distintos tamaños con imágenes compartidas. Verificar abortos en navegador además del entorno simulado. Registrar el saldo real por fichero con las altas y bajas del cambio aislado. Revertir la etapa ante pérdida de equivalencia y recalcular la suma si se descarta alguna.

| Evidencia existente | Casos que deben compararse al migrar |
|---|---|
| `tests/unit/test_storage.js:421,447,702,725` y `tests/integration/test_blob_sync.js:8` | Imagen repetida, cliente nuevo, descarga fallida, runner sin IndexedDB, última referencia, 50 MiB y un byte más, lotes de 1 000 y 1 001 ids |
| `tests/unit/test_storage.js:222,526,562,621` y `tests/infrastructure/py/test_storage.py:346,562,775,809` | Lista antigua, edición durante RPC, pendiente con y sin copia, búsqueda sin descarga, prefijo cambiado con igual id, posición incorrecta, rechazo sin efectos, guardado completo y reversión al fallar la inserción |
| `tests/integration/test_conversation_service.js:210,276,306,448,679` | Recarga forzada, acuses invertidos, título cambiado, borrado selectivo, escritura local diferida y rechazo del servidor al iniciar |
| `tests/integration/test_profiles.js:22,37,65,189` | Empate con clave ilegible, revelación de id distinto, omisión frente a borrado, cancelación y fusión al cambiar de servidor |
| `tests/infrastructure/py/test_server_runs.py:1322,1584` y `tests/integration/test_rag_storage.js:9` | Estados finales y nueva ejecución sobre la misma clave, nulos y JSON inválido, sustitución documental abortada, vaciado que conserva metadatos |

La tabla identifica puntos de partida y escenarios de contraste. No presupone que cada borde esté cubierto hoy. El criterio de aceptación es conservar los resultados y efectos observables, salvo el trabajo redundante identificado en cada propuesta. La reducción final solo se podrá confirmar con el cambio implementado.
