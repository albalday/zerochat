# Auditoría de encapsulación y cohesión del JavaScript

30 de diciembre de 2026 · ZeroChat 12.13.2 · dev · `91a8b09e`

## Resumen y línea base

La primera intervención debería impedir que una escritura cambie de proyecto o de servidor mientras está en curso. La segunda debería proteger las ediciones locales frente a respuestas antiguas. En ambos casos ya hay módulos que conocen los datos necesarios. Recomiendo darles el control de la operación completa y conservar las interfaces públicas.

Auditoría acotada según [la norma del proyecto](audit.md). El inventario con Acorn abarcó 86 ficheros y 36.879 líneas físicas, incluidos comentarios y blancos. Se analizaron los 83 originales de `js/` y las entradas `sw.js`, `help/help.js` y `scripts/sandbox-child.js`. Se excluyeron bibliotecas externas, la copia generada del proceso hijo y las herramientas de desarrollo. Se inspeccionaron clases, funciones y referencias literales a módulos. La revisión manual se centró en estado compartido, persistencia, cambios de contexto y operaciones asíncronas. El inventario cubre todos esos ficheros, la revisión dinámica solo los flujos indicados.

El árbol estaba limpio. Tras repetir la validación con acceso a la caché de uv y al servidor local de pruebas, pasaron `npm run lint` y `npm test`. Node ejecutó 551 pruebas con éxito. Python contabilizó 418 casos, tres omitidos por plataforma. Arquitectura confirmó la paridad de `zerochat.py` y `sitemap.xml`. Una generación temporal y comparación de ficheros confirmó `services/manifest.json`, `py/tools/sandbox_script.py`, `js/sandbox-node-script.js` y `js/vendor/`. No se regeneraron artefactos en el árbol de trabajo.

Las reproducciones usan los módulos reales en Node, almacenamiento de prueba en memoria y peticiones controladas mediante promesas. Se forzó el orden de las respuestas sin esperas temporizadas. Los destinos registrados muestran qué petición emitiría el cliente. No se usaron claves reales ni se comprobó que un segundo servidor aceptase los datos. No hay medición de incidencia en uso normal.

## Hallazgos

Las rutas de la tabla son relativas a `js/`. La prioridad combina consecuencias y condiciones necesarias. Alta indica riesgo de escribir en otro destino o perder un cambio local, incluso si la coincidencia temporal es infrecuente.

| ID | Prioridad | Área | Archivos | Efecto |
|---|---|---|---|---|
| F-01 | Alta | Seguridad | mcp.js, ui-settings.js | Una escritura puede repetirse en el proyecto de respaldo |
| F-02 | Alta | Seguridad | mcp.js, profile-repository.js | Una sincronización de perfiles puede listar en A y guardar en B |
| F-03 | Alta | Estabilidad | profile-repository.js, ui-profiles.js | Una sincronización puede borrar una edición local posterior |
| F-04 | Alta | Arquitectura | storage.js, rag-sources.js | El guardado de un chat o documento puede cambiar de servidor a mitad |
| F-05 | Media | Estabilidad | storage.js | Una lectura tardía puede hacer retroceder la copia sin conexión |
| F-06 | Media | Estabilidad | conversation-service.js, app.js, mcp.js | Una apertura anterior puede imponerse al último chat o proyecto elegido |
| F-07 | Media | Arquitectura | app.js, mcp.js, storage.js | Una revisión propia puede ocultar un cambio ajeno anterior |
| F-08 | Baja | Estabilidad | mcp.js | Un sondeo pendiente puede deshacer la desconexión |

## Evidencia, diseño y pruebas propuestas

### F-01 · Separar la recuperación de la conexión del reintento de una escritura

[El gestor](../js/mcp.js#L1193) recupera la carpeta de respaldo cuando recibe `-32003` y repite la petición. [Las cabeceras](../js/mcp.js#L216) se calculan de nuevo con la carpeta activa. [Los secretos](../js/mcp.js#L1300) y [el entorno](../js/mcp.js#L608) usan esa ruta. El servidor aplica la operación al [proyecto de la petición](../py/server/rpc.py#L343).

**Reproducción.** Con el gestor real se simuló la desaparición de A y una recuperación en B. Cada una de las tres operaciones, guardar secreto, borrar secreto y guardar entorno, emitió dos peticiones, primero para A y luego para B. Si B acepta el borrado y tiene un secreto homónimo, puede perderlo. La prueba existente de [recuperación](../tests/integration/test_mcp.js#L610) comprueba dos lecturas.

**Contrato y propuesta.** Preservar el aislamiento por proyecto de [arquitectura §2.2](architecture.md) y M85-D1. Recuperar la interfaz y decidir por separado si la petición puede repetirse. Impedir que estas escrituras se redirijan. Para una corrección mínima ya existe `recoverProject: false`, usado por [Ficheros](../js/ui-project-panel.js#L479), aunque por sí solo también aplaza la recuperación. Capturar cliente y carpeta al iniciar [la interacción](../js/ui-settings.js#L638), antes de las confirmaciones. Ignorar también listados tardíos de otra carpeta.

**Prueba de integración.** Provocar la pérdida de A con B como respaldo. Verificar una sola escritura dirigida a A, recuperación de la interfaz y conservación del reintento para lecturas compatibles. Cubrir también un cambio durante la confirmación.

### F-02 · Identificar cada sincronización por cliente y servidor

[SyncProfiles](../js/mcp.js#L1402) comparte una única promesa y sus callbacks consultan el cliente vigente en cada llamada. [El repositorio](../js/profile-repository.js#L383) conserva el identificador original y puede [incluir la clave](../js/profile-repository.js#L355) en una subida.

**Reproducción.** Con un perfil ficticio pendiente se retuvo el listado de A, se sustituyó el cliente por B y se pidió sincronizar B. Al liberar el listado vacío, se registró `A → profiles/list`, `B → profiles/save`. Ambas promesas devolvieron el identificador A. B ni siquiera inició su propio listado. No se demostró exposición de una clave real.

**Contrato y propuesta.** M81-D1 y [persistencia §4](../js/README.md) exigen decidir la fusión al cambiar de servidor. Mantener una operación identificada por cliente y `serverId`. Compartirla solo con llamadas equivalentes. Invalidarla al sustituir el cliente. Comprobar su vigencia antes de cada envío y de publicar el resultado local. El cierre de A solo puede retirar su propia promesa.

**Prueba de integración.** Alternar dos clientes ficticios durante el listado y durante la confirmación. B debe iniciar su propia decisión de fusión. Ningún dato de A debe llegar a B y una respuesta de A no puede reemplazar el documento de B.

### F-03 · El repositorio debe decidir qué versiones puede confirmar

[El repositorio](../js/profile-repository.js#L387) lee el documento antes de esperar a la red y [lo reemplaza entero](../js/profile-repository.js#L458) al terminar. Además, [el editor](../js/ui-profiles.js#L511) vuelve a guardar la copia enviada al recibir un acuse.

**Reproducción.** Se inició una sincronización sin perfiles, se detuvo el listado, se guardó localmente un perfil nuevo y se devolvió una lista vacía. La lista local pasó de un perfil a cero. La reproducción demuestra pérdida local. La posibilidad de recuperarlo del servidor depende de si se había subido.

**Contrato y propuesta.** Según [persistencia §4](../js/README.md), las versiones de cada perfil determinan la conciliación. Centralizar en el repositorio la confirmación de versiones. Comparar el documento de partida con el actual antes de aplicar el resultado, conservar altas, ediciones y bajas concurrentes y volver a conciliar las entradas afectadas. Evitar que el editor reescriba el perfil completo para marcarlo sincronizado. Una relectura de localStorage por sí sola no garantiza atomicidad entre pestañas. Si se exige esa garantía, coordinar también a los demás escritores. Mantener la política de borrados sin conexión de M81-D1.

**Prueba de integración.** Intercalar alta, edición y baja entre lectura y confirmación. Repetir con dos guardados del mismo perfil cuyos acuses lleguen al revés. Si se coordina entre pestañas, añadir un caso de navegador con dos páginas.

### F-04 · Mantener el destino durante todo el guardado

[ChatStorage](../js/storage.js#L318) obtiene el gestor actual en cada RPC. [El guardado incremental](../js/storage.js#L635) puede repetir el envío completo. [La fuente RAG](../js/rag-sources.js#L134) hace lo mismo por partes, incluida la limpieza. El [listado de conversaciones](../js/storage.js#L723) ya reconoce la identidad del cliente.

**Reproducción.** Tras guardar en A, se cambió al cliente B al responder A con `fullSaveRequired`. El envío completo salió hacia B. En otra prueba, `documents/begin` salió hacia A y `part` y `commit` hacia B. Esta segunda prueba aisló la fuente sin la cancelación del panel. Un servidor real puede rechazar el identificador de subida, pero la primera parte ya se habría enviado.

**Contrato y propuesta.** [Persistencia §4](../js/README.md) y M108-D2. Crear una función de petición ligada a la conexión de origen para cada operación compuesta. Invalidar la operación si cambia el cliente, incluidos los acuses y las cachés. No reenviar la limpieza a otro destino. Conservar el protocolo incremental, la copia local recuperable y el adaptador del runner, que ya [recibe una función de petición](../js/headless-adapters.js#L63). Separar esta protección de cualquier decisión futura sobre compartir la biblioteca local entre servidores.

**Pruebas unitarias.** Cambiar de cliente durante la subida de un blob, al recibir la orden de guardado completo y tras iniciar un documento. Verificar que B no recibe partes, contenido ni limpieza, y que un fallo ordinario en A sigue limpiando su subida.

### F-05 · Validar la copia local dentro de la transacción de IndexedDB

[La lectura individual](../js/storage.js#L809) vuelve a consultar el registro, pero solo protege las ediciones sin sincronizar. Si la copia nueva ya está sincronizada, una respuesta antigua puede [sustituir cabecera y mensajes](../js/storage.js#L443). [La lista](../js/storage.js#L474) ya comprueba la copia de partida.

**Reproducción.** Se retuvo una lectura que devolvía la versión 100, se guardó y confirmó la 200 y después llegó la 100. La lectura devolvió el título antiguo. Al desconectar, la siguiente apertura también mostró el antiguo. No se comprobó pérdida en SQLite.

**Contrato y propuesta.** Preservar la conciliación de [persistencia §4](../js/README.md). Dentro de la transacción de escritura, comprobar si la copia de partida sigue vigente. Si cambió, releer o repetir la consulta antes de publicar historial y prefijo. Comparar solo fechas rompería el [caso del servidor con reloj atrasado](../tests/unit/test_storage.js#L328). Comprobar también ediciones en el mismo milisegundo.

**Prueba unitaria.** Repetir la secuencia 100 → 200 → respuesta 100 con IndexedDB simulado. Verificar cabecera, contenido, siguiente apertura sin red y que el siguiente guardado incremental use el prefijo correcto.

### F-06 · Una sola decisión de navegación por pestaña

[La barra lateral](../js/ui-sidebar.js#L436) permite solicitudes consecutivas. [La apertura](../js/conversation-service.js#L213) activa el chat cuando acaba la lectura. [La recarga](../js/conversation-service.js#L288) sí descarta respuestas anteriores. Después, [app.js](../js/app.js#L96) restaura perfil y carpeta. [El cambio de carpeta](../js/mcp.js#L1247) invalida latidos, pero no distingue dos cambios de directorio.

**Reproducción.** Se solicitaron A y B y se resolvió B antes que A. La secuencia de activaciones fue B, A y quedó activo A. En una segunda prueba de dos cambios de carpeta quedó la primera. Se aislaron la persistencia previa y la conciliación de servicios. El control de [herramientas locales](../js/mcp.js#L77) sigue limitando su disponibilidad si no coincide el proyecto.

**Contrato y propuesta.** [Estado §3](../js/README.md) y M103-D30. Hacer que el servicio de conversaciones controle qué navegación sigue vigente, incluida la creación de un chat nuevo. Propagar la decisión a la restauración de perfil y proyecto. El gestor debe descartar resultados de cambios de carpeta sustituidos antes de aplicar el entorno. Mantener independiente la recarga del chat visible y la supervisión de agentes.

**Prueba de integración.** Intercalar aperturas, una nueva conversación y dos cambios de carpeta. Comprobar el chat, perfil, carpeta y servicios finales. Conservar la cobertura existente de cambio de carpeta frente a un latido.

### F-07 · La confirmación de una escritura no acredita que la lista esté al día

[El almacenamiento](../js/storage.js#L319) entrega la última revisión propia a [McpManager](../js/mcp.js#L556). [El suscriptor](../js/app.js#L679) omite la recarga si coincide. Es una decisión repartida entre tres módulos.

**Evidencia por trazado.** Última revisión observada 100. Otra pestaña renombra un chat en 101. Esta guarda otro en 102. El pulso entrega 102 y se omite la consulta. La revisión del guardado puede ser perfectamente correcta y ocultar aun así el cambio 101. El ejemplo usa un renombrado para evitar el refresco adicional al finalizar una ejecución. La inconsistencia afecta a la visibilidad hasta otro refresco. La mejora transaccional de SQLite discutida anteriormente no resuelve este orden.

**Contrato y propuesta.** M123-D3 y M123-D4. Dar al servicio de conversaciones la decisión de actualizar la lista. La opción más simple es solicitar los cambios incrementales ante cada revisión distinta, incluso propia, agrupando solicitudes simultáneas. Supone más RPC en turnos largos. Medirlas antes de retirar la optimización. Si se mantiene, exigir evidencia de que no hay cambios intermedios. Tratar el cursor de lista y la revisión como valores distintos.

**Prueba de integración.** Simular el renombrado ajeno seguido del guardado propio antes del pulso. Verificar que ambos cambios aparecen y contar solicitudes para una secuencia exclusivamente local.

### F-08 · La desconexión debe invalidar el sondeo pendiente

[Stop](../js/mcp.js#L1068) invalida `connectSeq`. [SendHeartbeat](../js/mcp.js#L1138) deja que una respuesta pendiente vuelva a llamar a `connect` o publique un error. En la reproducción previa con red simulada, el éxito dejó el estado conectado sin URL y el fallo cambió el estado a error. Es un caso de baja prioridad por la coincidencia temporal necesaria y la facilidad de recuperación.

**Contrato y prueba.** [Sesión de backend](../js/backend-session.js#L121). Reutilizar la secuencia existente al volver del sondeo. Ampliar la [prueba de desconexión](../tests/integration/test_mcp.js#L414) con éxito y error tardíos. No hace falta otra clase ni una tarea independiente.

## Qué encapsular y qué conservar

| Área | Decisión |
|---|---|
| Conexión y proyecto | `McpManager` ya tiene 69 miembros de clase incluido el constructor. Extraer primero la identidad y vigencia de las peticiones compuestas. Distinguir recursos del servidor y escrituras ligadas a una carpeta. Evitar una jerarquía nueva de clientes. |
| Perfiles | Mantener el repositorio de módulo. Mover allí la confirmación de versiones. Una operación de sincronización con estado privado puede representarse mediante una función que cierre sobre cliente, servidor y versión. |
| Conversaciones | Dejar al servicio la navegación y el refresco. Mantener la transacción y las cachés en almacenamiento. Una clase por conversación no controla dos peticiones concurrentes ni la revisión global. |
| Generación y herramientas | `handleSendMessage` ocupa 308 líneas y mezcla envío local y remoto. Si se modifica, separar el arranque remoto con su cancelación. Conservar la cola de grabación del [runner](../js/headless-adapters.js#L87) y la de la [pestaña](../js/generation-controller.js#L303). Tienen ciclos de vida distintos y respetan M87-D10. |
| Estado, proveedores, streaming y parsers | Hay 29 declaraciones de clase en el conjunto. Los adaptadores de proveedor ya encapsulan variantes. `createStore` y `createStreamAccumulator` mantienen estado por instancia mediante cierres. El tamaño de una fábrica, una plantilla de ajustes o el lector PDF por sí solo no justifica una clase. |
| Interfaz, PWA y utilidades | Conservar el montaje único, el registro de herramientas y la política de actualización del service worker. La caché `liveServers` preserva progreso provisional según M33-D4. No se recomienda suprimirla sin demostrar una divergencia persistente. |

## Propuesta de tareas para discusión

Estimaciones de ingeniería por lectura, sin prototipo de solución. El saldo es de líneas netas de producción, sin pruebas. Coste bajo indica un flujo localizado y medio implica coordinar varios módulos. El riesgo se refiere a introducir regresiones al cambiarlo. Las estimaciones no se suman porque varias tareas comparten mecanismos.

| Orden | Cambio acotado | Estabilidad / legibilidad | Coste / riesgo | Saldo estimado |
|---|---|---|---|---|
| 1 | F-01. Separar recuperación y reenvío en escrituras del proyecto | Alta / alta | Bajo / medio | +10 a +35 |
| 2 | F-02. Vincular la sincronización de perfiles a su conexión | Alta / alta | Medio / medio | +15 a +45 |
| 3 | F-03. Confirmar versiones desde el repositorio y preservar ediciones | Alta / alta | Medio / medio | +20 a +60 |
| 4 | F-04. Proteger guardado y blobs. Tratar la ingesta RAG en un cambio separado | Alta / alta | Medio / medio | +15 a +50 |
| 5 | F-05. Condicionar la escritura local a la copia de partida | Alta / media | Medio / medio | +10 a +35 |
| 6 | F-06. Ordenar aperturas y después cambios de carpeta, en dos cambios | Media / alta | Medio / medio | +15 a +50 |
| 7 | F-07. Medir refrescos y simplificar la decisión sobre la lista | Media / alta | Bajo / medio | −20 a +10 |
| Oportunista | F-08. Invalidar el sondeo al trabajar en conexión | Baja / neutra | Bajo / bajo | +2 a +5 |

Conviene corregir cada fallo con su prueba antes de extraer utilidades compartidas. La oportunidad de simplificación está en reducir cuántos módulos pueden decidir el destino o la vigencia de un resultado. Cabe esperar un aumento moderado de líneas. Ninguna propuesta exige cambiar el formato persistido, la API pública ni la ayuda actual. Si se cambia la experiencia de recuperación de proyecto, revisar la ayuda en ambos idiomas.
