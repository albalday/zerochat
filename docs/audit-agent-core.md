# Validación de calidad de `agent-core.js`

Revisión acotada a ZeroChat 12.0.3, commit `59849071` de `dev`. Se revisaron el bucle agéntico, el registro y despacho de herramientas, y los contratos con `ChatEngine` y `ContextManager`. La revisión reprodujo dos pérdidas de información y detectó una prueba de cancelación que no alcanza la ruta que pretende comprobar.

- `npm run lint` pasó. La suite global registró fallos al lanzar Chromium y al ejecutar comprobaciones de arquitectura que llaman a Python como subproceso. Chromium devolvió `Operation not permitted` y los subprocesos de Python, `EPERM`. Se interrumpió la ejecución global tras quedar sin progreso.
- En las pruebas de runtime, plan y MCP pasaron 52 de 53 casos. La prueba de `execute_javascript` y `render_chart` recibió una entrada JSON vacía en el proceso hijo de Node. La causa de esa entrada vacía queda sin verificar.
- Se comprobó la paridad de `zerochat.py`, el manifiesto de servicios, los dos scripts generados del sandbox, los bundles de `js/vendor/` y `sitemap.xml`. Las comparaciones se hicieron sin sobrescribir los artefactos del repositorio.

| ID | Prioridad | Área | Archivos | Hallazgo |
|---|---|---|---|---|
| F-01 | Media | Estabilidad | `agent-core.js`, `chat-engine.js` | Un aviso del plan corta el turno al preparar el contexto |
| F-02 | Baja | Estabilidad | `agent-core.js` | El filtrado de llamadas textuales descarta también narración |
| F-03 | Baja | Pruebas | `test_agent_runtime.js` | La prueba de cancelación omite el flujo de autorización |

## F-01. Los avisos del plan cortan el turno en la petición al modelo

**Evidencia.** [El runtime marca los avisos con `TURN_CONTINUATION_FLAG`](../js/agent-core.js#L700). Al recibirlos, [`buildEffectiveMessages` busca el último mensaje con rol `user`](../js/chat-engine.js#L87) para decidir qué razonamiento reenviar. Después reconstruye los mensajes de usuario sin su marca, por lo que [el gestor de contexto](../js/context-manager.js#L348) también interpreta el aviso como inicio de turno. Con un paso simulado que devuelve `thinking` y `reasoning_signature`, la siguiente petición conservó ambos campos sin aviso y los omitió al añadir un aviso del plan. La clasificación del contexto deja además el bloque anterior fuera del turno activo.

**Contrato.** El razonamiento dedicado se reenvía durante el turno activo y los avisos del plan son efímeros. El cambio de modelo tiene su propio contrato de reinicio. [Bucle agéntico](../js/tools/README.md#2-bucle-de-ejecución-agéntica-agentruntime)

**Propuesta y prueba.** Conservar la marca al normalizar los mensajes hasta el punto donde el gestor de contexto la consume y excluir los avisos del plan al buscar el límite del razonamiento. Preservar el corte específico de `switch_model`. Añadir un caso de integración con un lote anterior, un aviso del plan y una firma en el razonamiento. Comprobar la petición siguiente y que el aviso queda fuera del historial guardado.

## F-02. El filtro por prefijo borra la narración que acompaña a una llamada

**Evidencia.** [`isToolCallText`](../js/agent-core.js#L604) decide por el comienzo del texto y [el bucle vacía el mensaje entero](../js/agent-core.js#L886). En la comprobación con una llamada estructurada y texto `call: antes compruebo los pasos pendientes.`, la narración se perdió tanto en el historial devuelto como en la petición siguiente. Ocurre también si una llamada textual reconocida encabeza un mensaje seguido de una explicación.

**Contrato.** El módulo describe el filtro como aplicable al texto que solo repite una llamada. La [prueba del filtro](../tests/integration/test_agent_runtime.js#L928) comprueba por separado llamadas textuales y narración, sin combinar las dos en un paso.

**Propuesta y prueba.** Reconocer únicamente la representación de la llamada y conservar el texto restante. Ampliar la prueba existente con una llamada textual seguida de narración y con texto que comparte un prefijo sin contener una llamada válida.

## F-03. La prueba de cancelación omite el flujo de autorización

**Evidencia.** [La prueba](../tests/integration/test_agent_runtime.js#L18) registra una herramienta que falla con `assert.fail` en cuanto se invoca. [`executeResolved` captura la excepción y la convierte en un resultado fallido](../js/agent-core.js#L309), así que la aserción sobre el resultado pasa sin que se pida autorización ni se dispare la cancelación del diálogo. Además, la prueba observa `setToolPolicy`, mientras que [la decisión se transmite mediante `authorizeChallenge`](../js/agent-core.js#L325).

**Contrato.** Las pruebas de autorización deben observar la operación protegida y verificar que se recorrió la condición de cancelación. [Normas de seguridad y pruebas](../AGENTS.md#3-seguridad)

**Propuesta y prueba.** Hacer que la herramienta simulada devuelva un reto. Verificar que se solicita la decisión, que el diálogo aborta la señal y que el cliente no envía la decisión al backend.

## Tareas candidatas

1. Conservar el razonamiento y los bloques del turno activo cuando se inserta un aviso del plan (F-01).
2. Conservar la narración combinada con llamadas textuales (F-02).
3. Corregir la prueba de cancelación de un reto de autorización (F-03).
