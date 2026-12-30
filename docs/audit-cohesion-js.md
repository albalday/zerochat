# Simplificación y encapsulación del JavaScript de ZeroChat

Auditoría acotada · 30 de diciembre de 2026 · versión 12.13.2 · dev, `c5052f03` · código de producción idéntico a `91a8b09e`

## Decisión recomendada

Empezaría por **encapsular la lectura de sesiones en ChatState**. Hoy una pregunta tan sencilla como «¿cuál es el chat activo?» copia todas las cabeceras. El mismo módulo puede responder directamente y seguir protegiendo su estado interno. Es la mejora con evidencia más clara en el uso normal.

Después eliminaría las listas duplicadas de métodos públicos y reutilizaría el mecanismo de montaje que ya tienen otros paneles. Reservaría el cambio del runner para el final. Reduce muchas asignaciones globales, pero requiere comprobar más rutas de ejecución y no reduce las descargas.

El criterio de selección ha sido identificar qué trabajo, estado mutable o decisión repetida desaparece en el flujo habitual de un usuario. Las coincidencias temporales excepcionales no puntúan como oportunidades de refactorización. Se mantienen el cierre de paneles al desconectar, la separación entre navegador y Node y los controles de permisos existentes.

## Alcance y validación

El inventario cubrió 86 fuentes propias y 36.879 líneas físicas. Incluye los 83 originales de `js/`, `sw.js`, `help/help.js` y `scripts/sandbox-child.js`. Se excluyeron bibliotecas externas y la copia generada del proceso hijo. Se contrastaron referencias, bloques repetidos, lectores de estado y consumidores con [la arquitectura](architecture.md), [los contratos JS](../js/README.md) y [la norma de auditoría](audit.md). Se profundizó en los candidatos de la tabla.

El árbol empezó limpio. Se reutilizó la línea base de la misma versión de producción, con `npm run lint` y `npm test` en verde. La paridad de `zerochat.py` y `sitemap.xml` quedó verificada por arquitectura y la de `services/manifest.json`, `py/tools/sandbox_script.py`, `js/sandbox-node-script.js` y `js/vendor/` por comparación con una generación temporal.

Se ensayaron los seis cambios juntos en una copia de Git fuera del repositorio. La primera ejecución de la suite falló en una prueba de permisos porque la copia estaba dentro del directorio temporal autorizado. Al separar el directorio temporal de la copia mediante `TMPDIR`, sin editar pruebas ni permisos del producto, pasaron las 551 pruebas de Node. Python contabilizó 418 casos con tres omisiones por plataforma y ningún fallo. Esta validación conjunta no garantiza la compatibilidad de cada cambio por separado.

## Resultados del prototipo

| ID | Prioridad | Área | Archivos principales en js/ | Qué desaparece | Saldo de líneas | Coste / riesgo |
|---|---|---|---|---|---:|---|
| F-01 | Alta | Arquitectura | state, conversation-service, app, mcp y otros consumidores | Copias completas para leer una sesión | +2 | Medio / bajo |
| F-02 | Media | Duplicación | state, project-context | Dos listas manuales de métodos delegados | −45 | Bajo / bajo |
| F-03 | Media | Duplicación | ui-sidebar, ui-transfer, ui-profile-test | Tres listas privadas de limpieza | −9 | Bajo / bajo |
| F-04 | Media | Arquitectura | project-context, ui-project | Tres recorridos de confirmación y envío | −65 | Medio / medio |
| F-05 | Media | Duplicación | message-turns, chat-engine, providers | Dos definiciones de cómo reconstruir una llamada | −29 | Bajo / medio |
| F-06 | Baja | Arquitectura | run-node | 30 nombres globales y alias locales innecesarios | −72 | Medio / medio |
| | | | | **Total en 17 ficheros** | **−218** | |

El diff temporal suma 136 inserciones y 354 eliminaciones. El saldo incluye comentarios y blancos. Excluyendo líneas vacías y las que empiezan por marcadores de comentario, la reducción aproximada es de 162 líneas. Las cifras corresponden al prototipo, no a cambios aplicados. La prioridad indica utilidad de la simplificación y el riesgo estima la posibilidad de regresión.

## F-01 · Preguntar por una sesión sin copiar todo el historial

**Evidencia.** [ChatState.get](../js/state.js#L156) clona la sección completa. [ConversationService](../js/conversation-service.js#L166) obtiene la lista y busca por identificador ocho veces en funciones distintas. [App](../js/app.js#L127), [ServerRun](../js/server-run.js#L152) y [MCP](../js/mcp.js#L77) repiten la búsqueda de la activa. La disponibilidad se consulta [al evaluar herramientas locales](../js/mcp.js#L449). El coste aumenta con el número de chats, aunque solo se utilice una cabecera.

**Propuesta.** Añadir dos consultas a la instancia de [ChatState](../js/README.md#3-gestión-del-estado-chatstate). Una devuelve el identificador, que es un valor primitivo. La otra busca dentro del almacén y copia únicamente la cabecera encontrada.

```js
function getActiveSessionId() {
  return state.sessions.activeId;
}

function getSession(id = state.sessions.activeId) {
  return clone(state.sessions.list.find(session => session.id === id));
}
```

La barra lateral sigue recibiendo la lista completa. No se añade índice, caché ni estado paralelo. La búsqueda por identificador sigue siendo lineal. La mejora está en evitar la clonación de todas las cabeceras. El prototipo aplicó estas consultas en ocho módulos consumidores.

**Medición.** Tiempo mediano de una llamada a `MCP.localToolsAvailable()` en Node 24.22.3, con conexión activa y el chat situado al final de la lista.

| Cabeceras | Actual | Prototipo |
|---:|---:|---:|
| 100 | 0,0584 ms | 0,0049 ms |
| 2.000 | 1,0666 ms | 0,0140 ms |
| 10.000 | 5,4533 ms | 0,0612 ms |

Se usaron cabeceras sintéticas con identificador, título, proyecto, perfil, fecha, número de mensajes y modo servidor. Tras un calentamiento se alternaron siete lotes por variante, de 200, 30 y 8 llamadas respectivamente. En ambos casos se comprobó el resultado de cada llamada. Es un ensayo de CPU aislado, sin red ni DOM. No permite estimar la aceleración de un turno entero.

**Prueba propuesta.** En unitarias de estado, comprobar un chat vacío sin cabecera, una consulta por id distinto del activo y que modificar la cabecera devuelta no cambie el original. Mantener la prueba de disponibilidad por carpeta de integración. No fijar tiempos absolutos en CI.

## F-02 · Publicar una vez los métodos de cada instancia

**Evidencia.** [State](../js/state.js#L599) y [ProjectContext](../js/project-context.js#L343) devuelven un objeto de métodos y vuelven a enumerarlos en la exportación del módulo. Hoy, añadir una consulta del almacén exige recordar dos listas.

**Propuesta.** Mantener las fábricas UMD, sus cierres privados y una sola instancia predeterminada. Exponer directamente el objeto de métodos públicos junto con las exportaciones específicas de cada módulo.

```js
return { createStore, ...createStore() };
```

En proyecto, añadir `...createProjectContext()` junto a las tres exportaciones independientes. Se conservan las instancias aisladas de `createStore`. Es adecuado mientras el objeto devuelto por la fábrica represente exactamente la interfaz pública y sus métodos no dependan del receptor.

**Validación.** Aplicar antes de F-01 y comparar las claves y tipos públicos con la versión anterior. Ejecutar las pruebas de estado y proyecto. No añadir una prueba que vuelva a enumerar los métodos. Contrato de [modularidad §1](../js/README.md).

## F-03 · Un solo mecanismo para desmontar eventos

**Evidencia.** [Barra lateral](../js/ui-sidebar.js#L302), [transferencia](../js/ui-transfer.js#L110) y [prueba de perfil](../js/ui-profile-test.js#L144) mantienen listas de funciones de limpieza. Ya hay siete módulos que usan [createListenerGroup](../js/utils.js#L442), con `listen`, `onDispose` y `dispose`.

**Propuesta.** Un grupo por módulo. Usar `dispose` al volver a montar y `onDispose` para el temporizador y la invalidación de búsquedas. El cierre del diálogo de prueba debe seguir abortando la petición y olvidando los ajustes de conexión. El cambio sustituye las tres listas sin crear una clase base de panel ni extender la vigilancia de desconexiones.

**Validación.** Reutilizar [la prueba del grupo](../tests/unit/test_utils.js#L65), arquitectura de eventos y navegador. Verificar que volver a montar produce una sola acción por clic. Contrato de [ciclo de vida §2](../js/README.md).

## F-04 · Dar a las acciones de proyecto un recorrido común

**Evidencia.** [Inicializar](../js/project-context.js#L145), [compactar y actualizar](../js/project-context.js#L203) comprueban disponibilidad, piden confirmación, vuelven a validar, preparan la conversación y envían un mensaje. [El panel](../js/ui-project.js#L78) también repite el paso de callbacks y el tratamiento de errores.

**Propuesta.** Conservar los tres nombres públicos y un recorrido privado en ProjectContext. El panel aporta las confirmaciones y presenta errores. El dominio conserva los criterios de disponibilidad, la acción y su instrucción. Mantener explícita la diferencia de inicialización, única que admite estado `missing`, elige plantilla y concede escritura en `.zerochat`. Las otras dos requieren `ready`. No incluir en el recorrido borrar, trasladar ni cambiar de carpeta.

**Validación.** [Integración de proyecto](../tests/integration/test_project_context.js#L208) ya cubre cancelación, pérdida de disponibilidad, plantillas y permisos. Comprobar además que únicamente inicializar puede conceder la regla. Preservar M125-D5 y [el modelo de proyecto](architecture.md). El saldo incluye comentarios condensados. En producción conviene mantener una explicación de la excepción de permisos.

## F-05 · Una definición del par llamada y resultado

**Evidencia.** [El motor](../js/chat-engine.js#L135) y [Gemini](../js/providers.js#L886) generan el mismo identificador y nombre por defecto, buscan la llamada anterior y construyen los mismos objetos de asistente y herramienta. Ambos usan ya [hasMatchingToolCall](../js/message-turns.js#L17). La decisión de cómo reconstruir la pareja está duplicada.

**Propuesta.** Una función que no modifica el historial, en MessageTurns, recibe los mensajes previos, el mensaje de herramienta y el contenido ya serializado. Devuelve el resultado y, si falta la llamada, el mensaje de asistente correspondiente. Cada consumidor decide cómo insertarlos. El motor conserva las imágenes y Gemini conserva su regla sobre el turno inicial de usuario. Mantener separada la eliminación de huérfanos al recortar historiales, que tiene otro propósito.

**Validación.** Pruebas unitarias de turnos y adaptadores con llamada existente, resultado huérfano y dos llamadas consecutivas a la misma herramienta. Integración del motor con evidencia visual. Preservar M67-D1 y [proveedores §6](../js/README.md).

## F-06 · Reducir los nombres globales del runner

**Evidencia.** [RunNode](../js/run-node.js#L8) importa módulos, crea alias y los publica en `globalThis`. [ResolveDep](../js/utils.js#L628) ya puede resolver los módulos mediante CommonJS. El [cargador remoto](../py/run_mode/runner_loader.py#L96) necesita encontrar los `require` literales para descargar el grafo.

**Propuesta.** Conservar los imports literales y su orden. Mantener las dependencias de la fábrica, los adaptadores sin DOM y las referencias globales que tienen un consumidor directo. Retirar las publicaciones redundantes. En procesos independientes se usó la función `execute` del cargador con los ficheros locales. Ambas versiones alcanzaron los mismos 46 módulos y expusieron `parseRunArgs` y `startHeadlessRun`. Los nombres globales que empiezan por Chat bajaron de 45 a 15. No se ahorran descargas ni se ha medido el tiempo de arranque.

**Validación y coste.** Preservar [el contrato del runner](../js/README.md) y M73-D11. Antes de promover, ejecutar un turno completo con el cargador remoto, herramientas y lectura de documentos. El ensayo verificó la carga y la suite, sin cubrir todas las rutas diferidas en ejecución remota. Si hay consumidores externos de los nombres globales retirados, valorar conservarlos. Es el candidato menos urgente.

## Orden de trabajo para discusión

1. **Estado.** Simplificar las exportaciones de F-02 y añadir las lecturas de F-01 en cambios separados. Es el bloque con rendimiento medido.
2. **Interfaz.** Reutilizar el grupo de eventos de F-03. Es el cambio más localizado.
3. **Dominio.** Tratar las acciones de proyecto de F-04 y los mensajes de herramienta de F-05 por separado. Ambos eliminan decisiones repetidas.
4. **Runner.** Dejar F-06 para una intervención en Node que permita validar la carga remota completa.

No propongo cambios en el formato de datos, la ayuda ni los protocolos. Tampoco una clase por conversación, un controlador genérico para cada panel o una nueva capa de comprobaciones por petición. En los casos ensayados bastan el almacén, las fábricas y los módulos que ya existen.
