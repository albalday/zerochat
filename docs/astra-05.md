# Astra 05 · Motor agéntico y proveedores

M123-T7 · 25 de diciembre de 2026 · Base de lectura `687a2801`

## Dictamen

Empezaría por las capacidades y los catálogos, después por las estadísticas. Son decisiones repetidas en los límites del motor y se pueden sustituir sin cambiar el protocolo. La simplificación de mayor alcance consiste en dejar **un solo orden de construcción de peticiones**, incluso para Messages API, con traducciones específicas de cada adaptador. Dentro del bucle hay margen en la selección de contexto y en el ensamblado del resultado. Conservaría un único `AgentRuntime` y la ejecución secuencial de herramientas.

| Propuesta | Líneas actuales a sustituir | Líneas nuevas estimadas | Ahorro neto estimado | Riesgo |
|---|---:|---:|---:|---|
| A · Construcción común de peticiones | 82 | 51–65 | 17–31 | Alto |
| B · Selección de puntos de caché | 45 | 21–29 | 16–24 | Medio |
| C · Capacidades por diferencia y lector de catálogos | 70 | 20–28 | 42–50 | Bajo a medio |
| D · Forma única de las estadísticas de una llamada | 34 | 18–23 | 11–16 | Bajo |
| E · Ventana por índices de corte | 44 | 24–33 | 11–20 | Alto |
| F · Resultado incremental por paso | 17 | 8–12 | 5–9 | Medio |
| **Si se aceptan las seis** | **292** | **142–190** | **102–150** | |

El intervalo es un escenario de diseño, sin cuota ni garantía. De las 292 líneas delimitadas, muchas contienen lógica que se vuelve a escribir y se carga íntegramente en la columna de altas. Los extremos combinan las variantes descritas abajo. Si alguna exige más código, se recalcula o se descarta por separado. C y D solas representarían 53–66 líneas. No infiero bytes descargados, latencia ni tokens ahorrados a partir de líneas fuente.

## Perímetro y medida

Medición estática sobre los ficheros de trabajo, sin diferencias en `js/` respecto a la base indicada. Rutas relativas a la raíz, líneas físicas inclusivas con comentarios y blancos. Se puede reproducir con `wc -lc` sobre cada fila y `nl -ba` para los tramos. En cada pareja de listas las cantidades siguen el orden de los módulos.

| Módulos bajo `js/` | Líneas | Bytes | Responsabilidad |
|---|---:|---:|---|
| `agent-core.js`, `chat-engine.js` | 993, 510 | 47 483, 22 318 | Registro, ejecución, política del turno y adaptación al anfitrión |
| `context-manager.js`, `message-turns.js`, `text-tool-calls.js` | 907, 367, 223 | 43 350, 15 191, 8 834 | Ventana, resumen, integridad de turnos, consumo y protocolo textual |
| `providers.js`, `providers-webllm.js`, `api.js` | 1 226, 557, 818 | 46 272, 23 339, 31 400 | Protocolos, inferencia local, transporte y acumulación |
| `model-catalog.js`, `profile-check.js` | 157, 234 | 6 563, 11 618 | Identificación, contexto disponible y comprobación de conexión |
| `generation-controller.js`, `run-mode.js`, `run-node.js`, `headless-adapters.js` | 499, 230, 475, 157 | 23 800, 10 948, 17 797, 5 912 | Entradas web y Node, incluidas partes ajenas al motor |
| `rag-image-describer.js` | 217 | 10 140 | Consumidor directo del proveedor fuera del bucle |
| **15 ficheros observados** | **7 570** | **324 965** | Inventario de dependencias y consumidores |

Los cuatro ficheros con sustituciones suman 3 461 líneas (`providers.js`, `api.js`, `context-manager.js`, `chat-engine.js`). La suma condicional equivale al 2,9–4,3 % de esa superficie. No se asigna al área la totalidad de los anfitriones. Quedan fuera DOM, CSS, formularios, tarjetas y sus representaciones, almacenamiento, sincronización, protocolos con Python, ejecución de los CLI externos, analizadores y organización de pruebas. Tampoco se descuenta código por trasladarlo a herramientas nativas o a otros subsistemas.

Referencias de diseño en [arquitectura](architecture.md), [cliente §6](../js/README.md), [motor §2](../js/tools/README.md) y [criterios de prueba](../tests/README.md). Se respetan las eliminaciones del árbol de trabajo, incluida la de `docs/audit.md`.

## Flujo y dependencias que condicionan el tamaño

1. **Entrada.** `js/generation-controller.js:343–407` reúne RAG, notas de comandos, proyecto, skills y perfil. `js/run-mode.js:90–177` prepara el perfil de sesión, espera el límite real, distingue inicio, continuación y descripción de imágenes. `js/run-node.js:321–392` rechaza WebLLM y adapta el turno a Node mediante la vista sin DOM de `js/headless-adapters.js:26–60`. Ambos entregan el contexto de proyecto a `executeAgentTurnLoop` y reciben cada paso cerrado. Un fallo de refresco tiene tratamientos distintos en ambos anfitriones.
2. **Conexión y oferta.** `js/chat-engine.js:289–366` enlaza perfil, resumidor, señal y catálogo con `AgentRuntime.execute`. El cambio de perfil espera a `ChatProfileCheck.settled()`. `js/agent-core.js:736–756` distingue cambiar de modelo de ajustar el razonamiento. Cambiar de modelo descarta reenvío, fallo previo del resumidor, calibración y corte de contexto. El aviso abre un turno lógico. Los avisos del plan lo mantienen abierto (líneas 699–734 y 783–795, M73-D15 y M100-D4).
3. **Entrada al modelo.** `js/chat-engine.js:79–240` proyecta el historial, repara resultados sin llamada, agrupa la evidencia tras la racha de herramientas y monta el prefijo estable. `js/context-manager.js:580–655` selecciona la ventana. `js/agent-core.js:798–840` mide el sistema adicional sobre el historial original, considera las definiciones y el desfase observado, decide si resume y vuelve a preparar solo si compactó. `js/context-manager.js:684–728` necesita conocer también lo que quedaría fuera de la ventana.
4. **Petición.** `js/api.js:661–762` resuelve el adaptador, construye la petición, permite inspección y edición, distingue cancelación, perfil exclusivo de servidor y Espejo. Hay diez registros iniciales en `js/providers.js:1133–1152` incluidos cuatro CLI que delegan su bucle. WebLLM aporta su propio motor y entrega un flujo compatible (`js/providers-webllm.js:410–494`). Los módulos UMD existentes bastan para las seis propuestas.
5. **Respuesta.** `js/api.js:243–318,323–359,406–653,764–805` permite un reintento, decodifica SSE, combina deltas, separa razonamiento visible y reenviable, calcula consumo y conserva lo recibido al abortar. Las llamadas nativas tienen precedencia sobre las extraídas del texto. `js/text-tool-calls.js:117–220` distingue extracción, ocultación durante el flujo y eliminación de ecos. También usan la API el resumidor, la prueba de perfil y el descriptor de imágenes (`js/chat-engine.js:469–484`, `js/profile-check.js:180–211`, `js/rag-image-describer.js:94–112`).
6. **Efectos y salida.** `js/agent-core.js:855–935` calibra, suma uso, normaliza alias, comprueba ciclos y ejecuta solo el prefijo posible del lote. La oferta del paso limita el despacho antes de la autorización (líneas 279–353 y 572–606). Los mensajes que salen del motor omiten el razonamiento reenviable. `js/chat-engine.js:420–447` sanea interrupciones y devuelve resultado. `js/run-mode.js:179–219` distingue error, límite, intervención y texto, y espera el envío del consumo.

## Rediseño y justificación de las altas

### A · Compartir la secuencia de construcción de la petición

En `js/providers.js:229–272` y `591–667` se repiten valores por defecto, preparación, activación de streaming, razonamiento, herramientas y caché. Claude ya implementa `supportsUsageStatistics() → false` (497–499), pero su constructor de peticiones paralelo evita esa decisión común.

Mantener `BaseProviderAdapter.buildPayload` como secuencia única. Tras `formatMessages` y la conversión textual, crear la base con modelo y mensajes. Dar a Claude una operación específica para separar el sistema y fijar `max_tokens` y `_endpoint` antes de aplicar el razonamiento. Conservar la temperatura del perfil antes de que `thinking` pueda imponer 1. Usar la extensión existente `applyTools` para convertir definiciones y elección en Claude. Entregar a la caché los mensajes efectivos de la petición, ya sin los de sistema en Claude. Mantener el posprocesado de Gemini (964–971).

**Cuenta.** Sustituir 246–249, 268 y 591–667 del mismo fichero (4 + 1 + 77). Reservar 8–12 líneas para la creación común y su enlace con caché, 27–34 para sistema, límite y metadatos de Claude y 16–19 para herramientas y elección. La horquilla depende de cómo se conserve el orden de campos visible en el depurador. No se descuentan las traducciones de bloques 518–590 ni la recuperación 707–727.

**Riesgo y equivalencia.** Comparar la petición serializada y sus propiedades no enumerables antes y después de un 400. La clave del límite incluye endpoint y modelo. Conservar el ajuste del presupuesto, la restauración de temperatura, `none` explícito, `stream: false`, la ausencia de `stream_options` en Claude y la elección forzada o ausente. Verificar que la conversión produce herramientas propias y que un rechazo de historial se trata antes que el del parámetro raíz (343–388, M2-D12, M2-D15 y M103-D35).

### B · Expresar la caché como selección de posiciones

`js/providers.js:695–705,1049–1082` aplican variantes de la misma política. OpenRouter lleva un contador y comprueba el límite de cuatro puntos en cada selección, aunque solo puede elegir tres posiciones distintas. Claude ya separa el sistema en la raíz y marca allí su propio punto.

Conservar ambos métodos como entradas a una función local que recibe los mensajes y la política del adaptador. Seleccionar última herramienta, último sistema solo en OpenRouter y último `user` o `tool` mediante `findLastProcessableIndex`. Reutilizar `attachCacheControl` (84–99). En OpenRouter mantener la copia de la lista, respetar una marca previa de herramienta y copiar solo los mensajes marcados. En Claude conservar la sobrescritura de la marca en la última herramienta ya traducida. No aplicar el algoritmo a otros proveedores.

**Cuenta.** 11 + 34 líneas sustituidas. Añadir 6–8 para los dos métodos, 8–11 para las variantes de herramienta y 7–10 para índices y proyección. La cota de tres selecciones se deduce de sus posiciones, incluso si faltan mensajes. No presupone que una entrada externa carezca de marcas previas. Si se añade otra posición en el futuro habrá que revisar el límite de cuatro.

**Riesgo y equivalencia.** Contrastar sistema sin diálogo, múltiples sistemas, último bloque multimodal, herramientas vacías y marca previa. Comparar objetos originales tras construir dos peticiones sucesivas y las posiciones exactas del prefijo en ambos proveedores. Esta sustitución funciona con el constructor actual y con A.

### C · Declarar excepciones de capacidad y compartir la lectura de listas

`js/providers.js:20–33,112–127` ya define y fusiona capacidades. Claude y OpenRouter repiten valores heredados. Gemini solo cambia temperatura en ese bloque y Ollama solo caché. Eliminar las dos declaraciones redundantes y conservar las otras dos diferencias, incluida la explicación de Gemini. Mantener clases, nombres públicos, detección, endpoints y cabeceras.

En el mismo módulo, extraer una proyección local para listas de cadenas u objetos. La base selecciona `data.data` o una matriz directa. Ollama prioriza `data.models` y delega en la base si falta. Cada rama aporta cómo leer el identificador y si se incluye `owned_by`. Para cadenas devolver solo identificador y nombre. Preservar el filtrado y los objetos `details` que consume `js/model-catalog.js:31–71`. Gemini (838–859) conserva sus prefijos, nombres visibles, descripción y filtro específicos.

**Cuenta.** Capacidades en 479–486, 790–798, 983–990 y 1033–1040 (33 → 3–5). Lectores en 403–426 y 1009–1021 (37 → 17–23, de ellas 8–11 para la proyección y 9–12 para selección, prioridades y delegación). Son dos cambios separables con ahorros de 28–30 y 14–20 líneas.

**Riesgo y equivalencia.** Una modificación futura de los valores base alcanzará a los adaptadores que los hereden. Comparar la matriz efectiva completa y los modelos devueltos en el mismo orden, incluida la presencia de `owned_by` con valor indefinido. Usar objetos donde difieran `name`, `model` e `id`, listas vacías y modelos con contexto cargado y nominal distintos. No unificar la normalización del catálogo con la búsqueda flexible del editor.

### D · Una sola forma para las estadísticas de llamada

`js/api.js:361–391` enumera 13 campos dos veces. Solo hay dos llamadas a `buildStats`. La ruta normal ya proporciona los 13 campos (475–489) y Espejo solo aporta `tokens` (723). Conservar un único objeto privado de valores iniciales para Espejo y devolver directamente el literal completo de `getStats`. Si se prefiere verificar la forma en un solo constructor, usar esos valores iniciales y sustituirlos con las propiedades internas calculadas. Nunca extender sobre la salida el objeto de uso recibido del servidor.

**Cuenta.** Conservar los 13 campos del literal de 476–488 y sustituir solo 361–391, 475, 489 y 723 (34 líneas). Se necesitan 15–18 para valores iniciales y 3–5 para retorno y Espejo.

**Riesgo y equivalencia.** Conservar tipos, precisión, el mínimo temporal de 10 ms, estimaciones sin uso y una instancia nueva por emisión. No compartir un objeto mutable entre fragmentos. Se mantienen los distintos contratos de último paso y duración del turno (`js/agent-core.js:942–970`), resumen persistible y acumulado (`js/message-turns.js:132–193`, M87-D6). El uso de entrada de Claude incorpora la caché. Un fragmento tardío sin consumo no debe borrar el anterior.

### E · Seleccionar la ventana mediante dos índices

`js/context-manager.js:442–545` mantiene cortes de poda y exclusión, reserva reciente y usuario protegido. La complejidad esencial está en decidir el presupuesto y recordar el corte entre pasos. La accidental aparece al reconstruir la misma frontera con banderas, índices temporales y sucesivos `unshift`.

En 465–478, retroceder desde el último índice hasta el mayor entre el usuario y el corte de poda anterior, descontando solo los bloques que caben en la reserva reciente. Aplicar `pruneAt` desde el corte anterior hasta la frontera obtenida. No retroceder el corte. Conservar la segunda poda hacia el objetivo de histéresis (480–489).

En 515–544, calcular el primer índice del sufijo admitido con el presupuesto restante. Saltar el coste del usuario ya reservado antes de comprobar el corte anterior. Interrumpir en el primer bloque excluido o demasiado grande. Copiar el sufijo con `slice` y, si el usuario quedó antes de su inicio, anteponerlo con la nota de los pasos omitidos. El nuevo corte será el mayor entre el anterior y el índice rechazado. Conservar los tratamientos de ausencia de usuario, usuario ya incluido y sufijo vacío.

**Cuenta.** 14 + 30 líneas sustituidas. Estimo 8–11 para la frontera de poda y 16–22 para el recorrido, la selección y la nota. El ahorro depende de cuánto haya que explicitar los casos de borde. La construcción final pasa de inserciones repetidas al principio a una copia del sufijo y como máximo una inserción. No se ha medido el tiempo.

**Riesgo y equivalencia.** Comparar mensajes, notas y `activeTurnCut.cut` paso a paso, también en la llamada siguiente. Probar presupuesto exacto y un token más, exclusión antes y después del usuario, nota y plan coincidentes, evidencia, corte previo, cambio de modelo y resumen. Mantener las dos decisiones distintas de los umbrales de 45 % y 65 %, así como los topes individual y agregado. Una ventana con el mismo tamaño y distinto prefijo rompe la equivalencia de caché (M67-D1 y M89-D1–D7).

### F · Acumular el resultado al cerrar cada paso

`js/chat-engine.js:280–287,397–399,406,433–437` conserva por índice el texto y las herramientas, ordena y aplana todo al final. `js/agent-core.js:576–606,909–935` procesa las llamadas en orden y cierra el paso antes de pasar al siguiente. Usar un vector de fragmentos terminados y otro de herramientas pendientes. Al completar una herramienta guardar su bloque si existe. Al cerrar el paso añadir primero el texto y después los bloques, vaciar los pendientes y unir al final con el separador actual. Evitar expandir lotes arbitrarios como argumentos de función. Mantener aparte la asociación entre paso y vista.

**Cuenta.** 8 + 3 + 1 + 5 líneas sustituidas. Añadir dos declaraciones, 2–3 líneas de recepción, 3–5 de cierre y 1–2 de unión. Se elimina una ordenación y un mapa del resultado. El texto sigue en memoria para los dos consumidores (`js/generation-controller.js:465` y `js/run-node.js:392`).

**Riesgo y equivalencia.** Conservar la salida de pasos vacíos, varias herramientas, pausa, cancelación y error. El cierre por saldo agotado tras un lote parcial (líneas 926–933 del motor) puede llegar sin nuevo `onStepStart`. Vaciar los pendientes en el cierre anterior. Verificar por separado la entrega del evento a la vista en `js/chat-engine.js:400–414`, que busca un bloque por índice. La posible ausencia de ese bloque es una duda de integración ajena al ahorro y requiere reproducción antes de atribuirle un fallo. La propuesta no cambia la vista ni la representación de herramientas.

## Alternativas evaluadas sin imputar ahorro

- **Una única proyección para compresión y envío.** El historial de trabajo conserva imágenes en herramientas y separa el resumen. El preparado incorpora avisos efímeros y evidencia sintética y ya perdió los bloques excluidos. Decidir sobre él cambiaría los umbrales de 8 mensajes, 2 cerrados, 70 % total y 20 % resumible (`js/context-manager.js:662–669,696–728`). Compartir solo los topes ya ocurre con `createActiveBlockCap`. Mantener ambas vistas.
- **Resolver la oferta una vez por paso.** Hoy `js/chat-engine.js:190,360` consulta las herramientas activas dos veces y tres si hay nueva preparación tras compactar (`js/agent-core.js:798–832`, `225–232`). Una instantánea bajaría esas consultas a una, pero podría congelar disponibilidad MCP durante un resumen asíncrono. Exigiría transportar metadatos internos sin mezclarlos con las definiciones enviadas. No hay ahorro de líneas demostrado. Mantener el control de oferta y autorización.
- **Sustituir el SSE de WebLLM por objetos directos.** Retirar `js/providers-webllm.js:410–433` ahorraría 24 líneas brutas y una conversión, pero habría que reproducir finalización, cancelación del iterador, liberación, recuperación de GPU, registro en bruto y compatibilidad de `createStreamResponse`. No imputar esas 24 líneas como ahorro.
- **Cambiar todos los errores a excepciones o fusionar los anfitriones.** `js/api.js:656–660,798–805` distingue resultado parcial, error por callback y excepciones anteriores al transporte. El resumidor acepta respuesta vacía, el descriptor propaga el fallo y el perfil discrimina plazo y cancelación. Node solo habilita el respaldo por indisponibilidad antes de cerrar pasos (M103-D33). Un cambio global requeriría decidir compatibilidad de interfaces publicadas (M118-D4). Tampoco conviene compartir credenciales o contexto del agente con herramientas para reducir parámetros.
- **Simplificar la protección a un contador o paralelizar los lotes.** Perdería la detección de periodos 1 y 2, el avance observado y el saldo por trabajo que se consume incluso dentro del mismo lote (`js/agent-core.js:407–454,491–606`, M120-D4). Las llamadas posteriores a una pausa podrían ejecutarse antes de la aprobación. Se conserva el orden actual.

## Migración reversible y criterio de aceptación

1. Fijar entradas reproducibles de proveedores y secuencias de eventos usando las suites existentes. Comparar antes y después bajo el mismo reloj e identificadores controlados desde las pruebas. No duplicar peticiones reales ni ejecutar dos veces herramientas con efectos.
2. Aplicar C en dos cambios y D de forma independiente. Contrastar capacidades, catálogos, consumo fragmentado, Espejo y contexto efectivo en `tests/integration/test_providers.js`, `tests/unit/test_model_catalog.js`, `test_profile_check.js` y `test_api_utils.js` del mismo directorio unitario.
3. Aplicar B con los constructores actuales y después A. Comparar peticiones, cabeceras, reintento único, error de la segunda respuesta, firmas de Gemini sin delta y firma vacía de Claude, respuestas con herramientas textuales y WebLLM. Usar las suites de proveedores, API y `tests/integration/test_webllm.js`.
4. Aplicar F y luego E en cambios independientes. Contrastar el historial por paso, texto final, avisos, pausa y reanudación, uso acumulado, aborto con y sin texto y cortes en secuencia. Verificar que `maxSteps` detiene al alcanzar el límite y `maxTokens` solo al superarlo (`js/agent-core.js:770–781`). Usar `tests/integration/test_chat_engine.js`, `test_agent_runtime.js`, ambas suites de contexto y las unitarias de `run_node` y `run_mode`. Incluir los bordes N y N+1 de topes afectados y sus avisos sin duplicar cobertura.
5. Medir en cada cambio el saldo real de producción con `git diff --numstat` respecto al paso anterior, incluyendo cualquier auxiliar nuevo. Registrar pruebas y documentación aparte. Revertir el cambio aislado ante diferencias observables o si la abstracción consume el ahorro sin otra mejora demostrable. No se prevén migraciones de datos, perfiles, mensajes, distribución UMD ni API pública.

Esta auditoría es estática. La equivalencia descrita es el criterio de aceptación de cambios futuros. No se ha implementado el rediseño ni ejecutado la suite.
