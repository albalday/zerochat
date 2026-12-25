# M123-T7 · 3. Tarjetas y presentación de herramientas

Auditoría estática del árbol de trabajo del 25 de diciembre de 2026, con `HEAD` en `687a2801`. Las rutas de JavaScript coinciden con esa revisión. Los intervalos de líneas son inclusivos.

**Recomendación.** Empezar por las imágenes y las acciones MCP. Después, separar las decisiones de autorización de su marcado. Estas tres intervenciones abarcan 294 líneas y podrían ahorrar **50–101 líneas netas de JavaScript de producción**. El mayor beneficio funcional para el mantenimiento es que al añadir una decisión o cambiar el tratamiento de una imagen habrá un solo recorrido que revisar. Mantendría independientes los controladores de comandos y las vistas de resumen mientras no se demuestre que compartir más código compensa su coste.

## Perímetro y medida

La tarjeta presenta la invocación, recoge una decisión si procede y conserva la evidencia visible del resultado. En un comando también sigue el trabajo que sobrevive a la llamada. La reconstrucción parte de lo que quedó en el mensaje, que puede contener menos información que el resultado vivo.

Se cuentan el código de las tarjetas y los adaptadores de presentación de las herramientas. Los módulos de conversación, Markdown, gráficos, diálogos, visores, servicios, motor y runner se citan como consumidores o dependencias. Se carga a cada propuesta cualquier adaptación de arranque que exija. Quedan fuera del ahorro CSS, formularios, ejecución, permisos efectivos, almacenamiento, contratos de transporte, exportación y pruebas. En particular, `js/command-card.js:809–840` prepara notas para el modelo y queda fuera de las propuestas.

| Inventario observado | Líneas físicas | Con contenido | Bytes |
|---|---:|---:|---:|
| `js/tool-cards.js` | 864 | 796 | 42 338 |
| `js/command-card.js` | 861 | 794 | 36 452 |
| Ambos ficheros completos | 1 725 | 1 590 | 78 790 |
| Solo `promptToolAuthorization`, incluido arriba, 525–814 | 290 | 268 | 14 783 |

Estas medidas describen los dos ficheros centrales. Las vistas nativas están intercaladas con la ejecución en ocho módulos y se miden por tramos. Para reproducir el inventario, usar `wc -lc js/tool-cards.js js/command-card.js`, `grep -c '[^[:space:]]'` por fichero y `sed -n '525,814p' js/tool-cards.js | wc -lc` para la función. Cada intervalo sustituido cuenta fin − inicio + 1, con comentarios y separadores interiores. El coste nuevo incluye las partes reescritas aunque conserven el mismo comportamiento. Mover código cuesta lo mismo que retirarlo.

| Propuesta | Retirada medida | Adición estimada | Ahorro neto | Decisión |
|---|---:|---:|---:|---|
| A. Acciones de autorización | 120 | 75–95 | 25–45 | Tras caracterizar decisiones y abortos |
| B. Vistas de imagen | 118 | 76–96 | 22–42 | Primera |
| C. Acciones y resultado MCP | 56 | 42–53 | 3–14 | Después de B |
| A + B + C | 294 | 193–244 | **50–101** | Alcance recomendado |
| D. Lectura incremental de comandos | 107 | 87–114 | −7 a 20 | Condicionada |
| E. Tarjetas de resumen | 60 | 46–64 | −4 a 14 | Condicionada |
| Las cinco, sin solapes | 461 | 326–422 | **39–135** | Escenario exploratorio |

El mínimo resta la adición mayor. Un valor negativo indica crecimiento. Los costes son presupuestos de implementación desglosados abajo, estimados por analogía con funciones de este árbol y con el mismo formato. Los extremos combinan una implementación directa y otra que necesita adaptadores explícitos. No hay prototipo ni medición del resultado final. Tampoco se deduce una reducción proporcional de bytes, memoria, latencia o tamaño del repositorio con pruebas. Las plantillas largas hacen especialmente débil esa extrapolación.

## Recorrido y propiedad del estado

1. **Registro.** `zerochat.html:784–794` carga tarjetas, especificaciones y motor en ese orden. `js/agent-core.js:91–111` guarda la vista y el modo inicial. `js/mcp.js:419–421,442–447,487–491` reserva controladores para los dos comandos locales, abre inicialmente la espera y selecciona la vista MCP para el resto. Solo las escrituras locales elegibles reciben la capacidad de abrir diferencias.
2. **Turno vivo.** `js/ui-conversation.js:129` inyecta enlaces y desplazamiento. `js/agent-core.js:355–378` abre con nombre recibido, argumentos e identificador, proporciona la petición de autorización y entrega resultado y duración. `js/tool-cards.js:820–843` enlaza el contenido al abrir y tras actualizar. El registro resuelve la vista, con respaldo genérico, y la vista puede pedir apertura devolviendo `true` (`428–454`). Una actualización ordinaria respeta la apertura manual.
3. **Composición.** `js/tool-cards.js:30–34,51–120` cuenta tanto la zona visible como el historial, corta a las 20 tarjetas y retira el bloque de asistente vacío que rompería la agrupación. Gráfico, pregunta y `wait` quedan fuera. El resumen prioriza la última llamada en marcha y, al acabar, muestra los fallos. Estar expandida y estar en la zona visible son decisiones independientes. Por ejemplo, `switch_model` nace abierta y sigue agrupada. `js/markdown.js:670–685` gestiona el clic manual.
4. **Historial.** `js/ui-conversation.js:622–651` empareja en el paso por identificador o, cuando falta, por posición. Solo entrega el callback de autorización al último asistente del último grupo. `js/tool-cards.js:460–518` tolera argumentos rotos, interpreta texto o JSON y reutiliza creación y actualización con 0 ms salvo vista histórica específica. Al extender `{ content, ...parsed }`, un campo `content` del objeto prevalece. Si hay aprobación pendiente se pasa `null` a la vista histórica especializada o se omite la actualización ordinaria. La tarjeta puede pedir autorización antes de estar insertada.
5. **Entorno sin DOM.** `js/run-node.js:56–74` sustituye fábricas usadas al cargar las especificaciones. `js/headless-adapters.js:26–54` devuelve una tarjeta sin elemento y resuelve la autorización mediante el respondedor o deniega. `js/generation-controller.js:306–308,481` instala y retira el respondedor de reanudación. Una fábrica nueva evaluada al registrar una herramienta necesita su equivalente sin DOM. M103-D18 limita lo que queda de las ejecuciones CLI.

### Qué merece conservarse

El armazón y las insignias ya son comunes (`js/tool-cards.js:122–148`). Las tres vistas RAG textuales ya usan una fábrica (`js/tools/builtin/knowledge.tools.js:53,83,118`). El corte de texto RAG a 3 000 con aviso difiere del extracto web de 1 500 con puntos suspensivos (`js/tool-cards.js:154–204`). La búsqueda acepta lista, Markdown o vacío (`js/tools/builtin/web.tools.js:31–48`). La salida de JavaScript conserva el código de entrada (`execute-javascript.tool.js:28–44`). Preguntas y gráficos regeneran su propio cuerpo (`ask-user.tool.js:44–65`, `render-chart.tool.js:8–16`, en ese mismo directorio).

Hay tres juicios de éxito distintos. La insignia MCP viva considera `isError`, el grupo vivo usa `success` y `error`, y el grupo histórico busca campos en el texto mediante una expresión regular. Además, la insignia histórica MCP se construye como éxito. Es observable que difieran (`js/tool-cards.js:111–114,325–352`, `js/ui-conversation.js:649`). Unificar esos criterios cambiaría historiales existentes. Cualquier corrección de producto se decidiría por separado.

## A. Declarar cada acción de autorización una sola vez

**Base.** En `js/tool-cards.js`, sustituir 569–644, 697–702, 718–739 y 782–797, respectivamente 76 + 6 + 22 + 16 líneas. Dentro de las 290 líneas de la función hay 15 sitios de registro de eventos, siete en estos tramos. El marcado decide qué botones existen y otro bloque los vuelve a buscar por clase para asignar sus efectos. Las tres concesiones de patrón comparten uno de esos siete sitios.

**Diseño.** Construir en la petición una colección local de acciones disponibles. Al producir cada botón, registrar junto a su clave interna la función que construye la decisión. Usar un único manejador delegado de decisiones en el contenedor de la petición. Resolver el botón más cercano incluso si se pulsa el SVG, comprobar pertenencia, disponibilidad y estado habilitado. Las claves son internas y distintas para sesión general y patrón de sesión. Conservar clases, orden, `data-decision` de los patrones, títulos y etiquetas accesibles. Leer el valor editado al pulsar y volver a validarlo. El DOM identifica la acción, mientras la clausura conserva la oferta y los datos autorizables.

| Origen | Valores que deben llegar a `handleDecision` |
|---|---|
| Siempre, incluso sin oferta | Cadenas `allow_once`, `allow_session`, `deny` |
| Oferta `tool` | Cadena `allow_always` y, solo con servidor, objeto con `decision: 'allow_server_always'` |
| Oferta `directory` | Objeto con `decision: 'allow_always'` y la `directoryRule` original |
| Oferta `command` | Objeto con `commandPattern` validado y decisión `allow_session`, `allow_project` o `allow_always` |

Una delegación ingenua fallaría porque el menú detiene la propagación en 716. Instalar el manejador en captura en la petición, filtrar exclusivamente botones de decisión y dejar pasar menú, inspección, edición y preselecciones. Mantener el cierre único de 647–695 y el aborto, respondedor y alerta de 799–812. En el historial interactivo el respondedor queda excluido. Conservar la restauración de la cabecera multilínea, el grupo encontrado después del montaje y la alerta mientras quede otra petición. Rigen M111-D17 y la ampliación de sesión de M116-D2.

**Coste.** Registro y constructor de botones 12–16, composición de cabecera, menú y ofertas 49–59, despacho, validación y adaptación de eventos 14–20. Total 75–95. El límite superior deja sitio para mantener el marcado accesible y la inspección de patrones largos. La comprobación estructural es pasar de siete sitios de escucha de decisiones a uno por petición, sin ampliar el conjunto de concesiones.

## B. Compartir la vista de imagen y aislar la recuperación histórica

**Base.** En `js/tools/builtin/web.tools.js:102–147,165–169` hay 51 líneas y en `js/tools/builtin/knowledge.tools.js:142–188,213–217` otras 52. Añadir las 15 de `js/tool-cards.js:206–220`. Los dos ciclos nativos repiten insignia, resultado, miniatura y reconstrucción. La captura MCP repite la construcción de figura e imagen.

**Diseño.** Incorporar a `js/tool-cards.js` una fábrica hermana de `createTextResultView`. Devolver los mismos tres métodos. La fábrica crea la tarjeta, actualiza texto e insignia y, para historial, selecciona la primera imagen con `dataUrl`, llama al adaptador de origen y actualiza con 0 ms. Cada especificación aporta título, carga, clases, presentación de la referencia, descripción, texto alternativo y recuperación. Extraer una función privada de figura que reciba destino, URL ya seleccionada, clases internas, texto alternativo y pie opcional. Conservar `ownerDocument`, carga diferida, decodificación asíncrona y `Utils.makeImageOpenable` (`js/utils.js:303`).

- Web mantiene el enlace saneado por `Utils.sanitizeUrl` (46–49), MIME y tamaño, y la prioridad de nombre de fichero sobre URL en vivo. En historial basta la imagen o el prefijo compartido con `toModel` (`web.tools.js:16,159–162`). Conservar los valores de reserva cuando falten bytes.
- Conocimiento mantiene referencia escapada, etiqueta y error. La recuperación admite JSON inválido, éxito guardado sin imagen y prioridad de la referencia adjunta sobre la guardada y la solicitada. No derivar el éxito solo de los bytes.
- MCP mantiene su pie y clases. Las dos validaciones de `js/mcp-results.js:56–65` siguen antes de la figura. Una captura válida viva solicita expansión. En historial la marca `action === 'screenshot'` evita el plegado posterior, pero la vista MCP ya nace plegada en 347. Conservar el estado efectivo de la tarjeta y distinguirlo de la presencia de imagen.

**Coste.** Figura y adaptación MCP 17–21, ciclo común 29–35, dos configuraciones con recuperación 28–36, exportación y fábrica del runner 2–4. Total 76–96. Las referencias de tamaño son la figura actual de 15 líneas, la fábrica de texto de 21 y los dos reconstructores de 14 y 17. El margen depende principalmente de cuántas diferencias de metadatos queden explícitas. Se pasa de tres constructores de miniatura a uno y de dos reconstrucciones completas a dos adaptadores de datos.

## C. Componer las acciones MCP al presentar el resultado

**Base.** `js/tool-cards.js:228–241,277–287,298–299,325–353` suma 14 + 11 + 2 + 29 líneas. Se repiten creación, comprobación de duplicados, icono, clic y colocación. En los dos caminos de resultado también se decide por separado qué adjuntar.

**Diseño.** Un constructor privado de acción de cabecera recibe clase interna, icono, etiquetas y función. Hace una sola vez la búsqueda, prevención de duplicados, inserción segura y corte de propagación. Mantener los dos productores de acciones. La previsualización captura el contenido de los argumentos y comprueba la extensión. Diff usa la ruta absoluta del JSON devuelto, verifica conexión al pulsar y conserva la consulta opcional al último commit y sus errores (222–227,244–275,288–297). Insertar primero vista previa y luego Diff con `prepend` para mantener el orden final.

Centralizar el añadido de acciones y captura en una función privada de `createMcpToolView`. En vivo habilitar acciones solo al tener éxito, aplicar `renderStatusBadge` y mantener la captura independiente del éxito. En historial mantener el texto original o JSON indentado, insignia sin duración y acciones aunque no haya indicador explícito de éxito. Mantener el adaptador de captura de B como punto de llamada, sin contabilizar su cuerpo aquí.

**Coste.** Constructor y dos invocaciones 17–21, composición de adjuntos 6–8, entradas viva e histórica 19–24. Total 42–53. El ahorro es pequeño porque se conservan las comprobaciones distintas. Si solo se comparte la creación de botones, volver a medir sin acreditar las líneas de 325–353.

## D. Una lectura de páginas con dos políticas de seguimiento

**Base.** En `js/command-card.js` se sustituyen 47–56 y 619–628 (20), 403–421 (19), 504–509 (6), 538–542 y 544–556 (18), 676–679 y 703–704 (6), 717–753 (37) y 774 (1). Total 107. Ya existen `appendLog`, `terminalTail`, armazón, despacho y espera de visibilidad compartidos (128–146,222–244,304–317). El margen está en el transporte incremental y el estado del texto.

| Propiedad | `run_command` | `check_command` |
|---|---|---|
| Inicio | Clave de invocación hasta tener id, cola de 16 KiB, espera inicial si hay clave | Solo si espera y tiene id, cola de cero bytes para ignorar lo anterior |
| Continuidad | Desplegada y visible para el seguimiento, recarga puntual al parar o refrescar | Visible y sin retorno, aunque se pliegue la tarjeta |
| Progreso | Detalles, posición de desplazamiento, cambio de cursor o texto y salida guardada si falla | Cursor entero, cambio por texto, al volver prevalecen salida nueva y error |
| Final | El trabajo puede continuar tras volver la herramienta. Detener usa `jobs/stop` | Terminar la espera usa `jobs/end_wait` por clave y deja vivo el comando |

**Diseño.** Mantener los dos controladores, sus relojes y la suscripción al latido de 263–302. Compartir una función de lectura que reciba referencia, cola inicial u offset, espera y señal, y devuelva la página. Compartir el inicio diferido y cancelación del seguimiento y la escritura con `textContent`. Conservar por instancia cursor y texto retenido. Un único decodificador de JSON con dos validadores mantiene las firmas de `parseResult` y `parseWaitResult`, incluido el uso de la primera en 817.

Mantener en cada controlador la interpretación de `done`, el criterio de avance, la carga inicial y el tratamiento de fallos. En particular, la espera empieza al final y un offset inicial positivo no debe provocar por sí solo el aviso de recorte. El comando distingue `loaded` de cursor cero. Respetar la identidad del controlador de aborto al plegar y reabrir rápidamente, el orden de aplicación de detalles en 543 y la protección de `loading` en 564–566. La apertura paginada del log completo (149–170) tiene otra finalidad. La reactivación diferida de 570–607 ocurre después del archivado ordinario de la llamada, también cuando se restaura un trabajo del historial.

**Coste.** Decodificador y validadores 12–16, arranque y aborto 17–23, lectura y opciones 12–16, retención y pintura 14–19, adaptaciones de ambos controladores 32–40. Total 87–114. El riesgo de crecimiento procede de preservar cargas puntuales, reintentos y dos interpretaciones del cursor. Si la implementación exige parametrizar todas las transiciones, conservar los dos recorridos. No atribuir ahorro a eliminar un reloj o a reducir peticiones.

## E. Fábrica limitada a tarjetas de resumen

**Base.** En `js/tools/builtin/`, `switch-model.tool.js:75–90,136` (17), `wait.tool.js:81–100,134` (21) y `update-plan.tool.js:329–349,431` (22) repiten la creación con insignia inicialmente vacía y el cierre con texto localizado.

**Diseño.** Una fábrica en `js/tool-cards.js` recibe icono, título, clase, posibilidad de plegado y función de etiqueta. Solo el plan aporta cuerpo mediante la normalización y el marcado actuales (306–327). Solo la espera inicializa el reloj al crear la tarjeta. Conservar que la ejecución vuelve a fijar el destino real en `wait.tool.js:117–123`. En el cambio de modelo conservar `describe` y su traducción del razonamiento. El plan puede tener argumentos inválidos y etiqueta de error aunque el resultado no marque fallo. Mantener la evaluación actual de ambos datos. No convertir la apertura inicial en criterio de agrupación.

**Coste.** Fábrica 21–27, opciones de espera y modelo 11–16, cuerpo y resumen del plan 12–17, exportación y arranque sin DOM 2–4. Total 46–64. La fábrica textual existente (21 líneas) sirve de referencia inferior. Si hacen falta más excepciones que las de cuerpo e inicialización, conservar las vistas actuales. No incluir aquí JavaScript, búsqueda, preguntas ni gráficos.

## Alternativas descartadas

- **Reconstruir todo con el resultado vivo.** El mensaje web de éxito puede ser solo un prefijo. Una espera histórica no debe iniciar una espera nueva. Guardar una segunda representación de interfaz afectaría a conversaciones publicadas.
- **Un único estado para plegado, actividad, permiso y ejecución.** Un comando puede estar archivado al volver la llamada y reactivarse después. Una tarjeta abierta puede seguir dentro de un grupo plegado. Eliminar estos estados perdería comportamientos independientes.
- **Un controlador universal de comandos o un registro paralelo por nombre.** El primero mezclaría detener trabajo con finalizar una espera. El segundo duplicaría la selección de vista y alias del registro y la distinción local de MCP.
- **Dividir ficheros, compactar plantillas o mover presentación al motor.** Por sí solos estos cambios dejan las decisiones duplicadas. Las fábricas propuestas permanecen en módulos cargados, sin nueva dependencia, compilación ni cambio de formato de mensajes.

## Migración y demostración de equivalencia

Cada paso es reversible por separado y conserva `view`, `createCardView`, la estructura de grupos y las firmas públicas. No requiere migración de chats ni de configuración. Antes de sustituir cada tramo, registrar con las mismas entradas el estado DOM relevante, decisiones devueltas y secuencia de peticiones. Repetir después en navegador real, con los mismos mensajes guardados. Revisar los casos siguientes donde falte cobertura, sin duplicar la existente.

1. **B y luego C.** Comparar origen web, RAG y MCP en vivo y al reabrir, con éxito sin bytes, datos ausentes, error, URL no válida, HTML en etiquetas y captura inválida. Verificar texto alternativo, pie, apertura única, orden y ausencia de botones duplicados tras actualizar dos veces. Probar Diff tras cambiar de proyecto y desconectar. Referencias en `tests/browser/browser_tool_cards.test.js:53,154,179,225`.
2. **A.** Comparar exactamente cadenas y objetos de la matriz, incluidos sesión general y patrón de sesión, cadena inválida, Enter, clic en icono, móvil, dos peticiones simultáneas, señal ya abortada y aborto concurrente con clic. Exigir una sola resolución, restauración del comando y alerta hasta la última petición. Reabrir una aprobación interactiva y otra sin callback. Partir de `tests/browser/browser_mcp_tools.test.js:10,71,169,338`.
3. **D, si se ensaya.** Comparar parámetros y orden de las solicitudes al ocultar, plegar, reabrir, abortar, recibir un final por latido y recuperar un trabajo ausente. Verificar que la espera descarta salida anterior, conserva coincidencia y termina sin matar el trabajo. Revisar 40/41 líneas, 65 536/65 537 unidades de cadena y aviso de recorte, retorno de carro y páginas sin texto que avanzan. Referencias en `tests/unit/test_command_card.js:9–101` y `tests/browser/browser_mcp_tools.test.js:550,725`.
4. **E, si se ensaya.** Comparar plan vacío, notas, pasos, título escapado, error, espera hasta hora local y cambio de modelo. Revisar `tests/browser/browser_tool_cards.test.js:130` y el consumidor de `createLiveCard` en `tests/unit/test_update_plan.js:167–179`. Evitar dependencias nuevas de un DOM simulado.
5. **En cada paso.** Comprobar grupos de 20 y 21 contando tarjetas activas, bloque vacío intermedio, expansión manual, orden, resumen de fallos, resultados repetidos por id y por posición, idiomas y navegación por teclado. Mantener gráfico, pregunta y espera independientes (`tests/browser/browser_tool_cards.test.js:14,104,130`). Revisar los puntos de inserción contra `tests/architecture/test_html_sinks.js:14–30`, que también cuenta `setTrustedHtml`. Actualizar el inventario solo tras revisar cada cambio. Comprobar carga del runner sin DOM si cambia una fábrica.

En la implementación, contrastar el balance con `git diff --numstat` sobre todos los módulos de producción afectados y separar el coste de pruebas y documentación. Comparar también bytes y puntos de inserción para detectar una reducción aparente por formato. Conservar un único recorrido por variante tras cada paso, sin banderas permanentes. Si una extracción crece o altera decisiones, salida o peticiones, retirar esa extracción y mantener las demás independientes.
