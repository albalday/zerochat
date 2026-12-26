# Calidad de M122 y M123

Revisión del 26 de diciembre de 2026 sobre `dev`, hasta `2251c8ef`. Recomiendo resolver primero la identidad de SQLite y los avisos en segundo plano. Los cambios de sincronización reducen el tráfico, pero la detección de cambios y la coherencia entre lecturas siguen teniendo lagunas.

## Alcance y método

Revisé el resultado acumulado de M122-T1 a T5 y M123-T1 a T21. La base anterior a M122 es `c5653a4d`. Para M122 tomé como criterio la confirmación de salida de T4, que sustituye la navegación de T1 a T3. Para M123-T21 evalué el cursor finalmente adoptado en M123-D3. El intervalo incluye publicaciones y documentación de M124, excluidas del diagnóstico funcional.

La revisión combinó diferencias de código, pruebas del repositorio, comparaciones con la versión anterior y casos dirigidos en SQLite temporal y Chromium. Apliqué los contratos de AGENTS.md, arquitectura, memoria y guías de subsistema. El procedimiento enlazado desde AGENTS.md se retiró en `dc94363f`. Consulté su versión anterior como referencia.

## Hallazgos por prioridad

### Alta · M123-T18 · La identidad en caché puede pertenecer a otra base

Tras inicializar A, sustituí su fichero por otra base válida B con permisos 0644 en la misma ruta y volví a abrirla. El secreto leído en SQLite pertenecía a B, pero `get_server_id()` seguía devolviendo A y los permisos continuaban en 0644. El directorio de prueba conservaba 0700. La comprobación de cambio de servidor que protege la fusión de perfiles puede quedar anulada. El problema requiere una sustitución de fichero con el proceso vivo. [Inicialización](../py/storage/db.py#L226), [identidad](../py/storage/db.py#L1339), [perfiles](../js/profile-repository.js#L391).

Vincular la inicialización, la identidad y los cursores a la identidad del fichero abierto. Al detectar un reemplazo, volver a aplicar permisos y migraciones. Verificar con dos bases distintas en una misma ruta y con la recreación de la base después de borrarla.

### Alta · M123-T20 · Se pierden avisos al dejar una pestaña en segundo plano

Con `exit_on_close=false`, ocultar la pestaña aborta el seguimiento. Si una ejecución termina o pide intervención mientras la pestaña está oculta, el cliente se entera al volver. En ese momento `notifyDone` descarta el aviso y `setAttention` omite el parpadeo. La prueba de visibilidad comprueba la pausa, pero omite el efecto sobre los avisos. Hallazgo por seguimiento del flujo de eventos. [Latido](../js/mcp.js#L850), [final de ejecución](../js/app.js#L651), [avisos](../js/tab-alert.js#L92), [comportamiento publicado](../help/conversations.html#L33).

Mantener seguimiento de las ejecuciones que requieren avisos, incluidos agentes lanzados desde otro proceso. Probar una pestaña oculta con el servidor permanente y transiciones a completada, pendiente y error. Comprobar título y favicon antes de recuperar el foco.

### Media · M123-T21 · El latido puede omitir cambios que el cursor sabe entregar

Guardé una cabecera con fecha 100, obtuve un cursor y cambié el título conservando la fecha. La revisión siguió siendo `1:100:100`. Una petición explícita con el cursor sí devolvió el título nuevo. También se conserva la firma al intercambiar una baja y un alta de igual fecha. La suscripción de la interfaz depende de esa firma. La limitación es anterior a T21 y su prueba directa de RPC deja sin comprobar el disparador del refresco. [Firma](../py/storage/db.py#L1330), [suscripción](../js/app.js#L671), [prueba](../tests/infrastructure/py/test_storage.py#L261).

Usar una revisión compartida por los procesos que avance dentro de cada transacción que modifique el historial, incluidos borrados, purgas y traslados. Probar desde el latido hasta la lista de otra pestaña con fechas repetidas.

### Media · M123-T18 · Una misma respuesta puede mostrar dos estados de ejecución

Intercalé la finalización de una ejecución entre la consulta de resúmenes y la lectura del foco, durante la limpieza. Para el mismo ID de ejecución, `runs` devolvió `running` y `focus_run` devolvió `completed`. El cliente puede mantener controles bloqueados hasta el siguiente latido. [Lectura de resúmenes](../py/run_mode/launcher.py#L125), [lectura del foco](../py/run_mode/launcher.py#L170).

Derivar el resumen y el detalle del foco de una misma lectura, conservando la reconciliación de procesos muertos. Probar la finalización y el reemplazo por otra ejecución entre ambas consultas.

### Media · M122-T4 · La guarda confunde la navegación interna y la salida

En Chromium con emulación táctil, una pantalla de 390 × 800 y el historial reiniciado mediante `Page.resetNavigationHistory`, pulsé el editor, retrocedí y acepté «Salir». La aplicación siguió abierta con la guarda desarmada. La prueba existente siempre prepara una página anterior. Además, cambiar el fragmento a `#example` abrió la confirmación de salida sin haber pulsado Atrás. El manejador trata cualquier entrada sin la marca como una salida. [Guarda](../js/ui-shell.js#L187), [prueba](../tests/browser/browser_sidebar.test.js#L739).

Identificar la entrada de retorno creada por la aplicación y comprobar el flujo con y sin una página previa. Cuando el navegador impida cerrar la ventana, mantener la protección y adaptar el mensaje a la acción disponible. Validar también en una PWA instalada en Android, pendiente de comprobación física.

### Media · M123-T20 · Cambiar de conversación vuelve a descargar el catálogo MCP

Cada cambio de sesión conectado reinicia la espera y borra tanto la revisión del latido como la de herramientas. La siguiente solicitud omite `since_tools_rev`, incluso al cambiar entre dos chats locales del mismo proyecto. El servidor incluye entonces las herramientas completas. [Cambio de foco](../js/server-run.js#L119), [reinicio](../js/mcp.js#L837), [recorte](../py/server/state.py#L200).

Conservar la revisión de herramientas al cambiar el foco dentro de la misma conexión. Verificar que la primera petición tras el cambio lleva el nuevo foco y la revisión de herramientas vigente.

## Cobertura y rendimiento

| Área | Comprobación |
|---|---|
| M122, traducciones | Coinciden las 996 claves previas en cada idioma al ejecutar ambos módulos con la misma versión de aplicación. |
| M123-T1 a T9 | Revisados los cambios de dialectos, límites Unicode, adaptadores, utilidades, entorno, sincronización de pruebas, registro RPC y transacción de conversaciones. T7 fue una revisión documental. Las tres omisiones por plataforma afectan a Windows. |
| M123-T10 a T16 | Revisadas las rutas de autorización, imágenes, perfiles, interfaz, proveedores y utilidades de pruebas. Coinciden 72 peticiones serializadas con la base anterior, combinando seis proveedores, tres niveles de razonamiento, streaming y herramientas. |
| M123-T17 a T21 | Pruebas de agentes CLI, SQLite, permisos del runner, guardado incremental, latido e historial. Los casos dirigidos anteriores cubren transiciones que faltan en la suite. |

Con 5.000 cabeceras sintéticas y un cambio, la respuesta completa ocupó 456.757 bytes y la incremental 190 bytes, medidas con `json.dumps` antes de comprimir. En 15 lecturas locales, la mediana de listar fue 9,67 ms y la de consultar un cursor vigente sin cambios fue 10,55 ms. El servidor sigue leyendo y convirtiendo todas las cabeceras bajo el bloqueo de almacenamiento. Estas cifras miden tráfico y trabajo local, sin carga concurrente. [Comparación de instantáneas](../py/storage/db.py#L505).

## Validación automática

- `npm run lint` pasó con Ruff y Pyright.
- El primer `npm test` falló en una aserción sensible al reloj. Con 0,01 s apareció `turnSec`, que la igualdad estricta omite. La prueba y la lógica que añade el campo preceden a ambos hitos. Conviene fijar el reloj en esta prueba. [Aserción](../tests/integration/test_agent_runtime.js#L953), [cálculo](../js/agent-core.js#L942).
- `npm run test:integration` pasó las 177 pruebas. La repetición de `npm test` pasó las 537 pruebas de Node, incluidas las de navegador. Python ejecutó 405 casos con tres omisiones específicas de Windows.
- `git diff --check c5653a4d 2251c8ef` señaló una línea en blanco al final de `.zerochat/plan.md`.
