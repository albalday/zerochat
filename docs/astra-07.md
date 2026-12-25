# ASTRA 07 · Contratos compartidos entre JavaScript y Python

M123-T7 · 25 de diciembre de 2026 · Base de lectura `687a2801`

## Decisión propuesta

Concentrar el cambio en **seis definiciones de herramientas**. Ya se pueden leer completas desde Node. Conservar su forma JS y proyectarlas a Python durante la construcción del backend eliminaría seis declaraciones manuales paralelas. El beneficio principal es que cambiar una propiedad deja de exigir dos ediciones. El ensayo de tamaño apenas cambia los bytes del conjunto de fuentes si se incluye el generado. Si el criterio es solo espacio en disco, mantendría la distribución actual.

| Propuesta | Retirada | Incorporación | Ahorro neto del escenario | Recomendación |
|---|---:|---:|---:|---|
| A. Esquemas de herramientas | 126 líneas | 44 manuales y 6 generadas | 82 manuales, 76 contando el generado | Prototipar y comparar el catálogo completo |
| B. Extender A a constantes de consulta | 16 líneas | 19 manuales y 12 generadas | −3 manuales, −15 contando el generado | Conservar la paridad de valores |
| C. Derivar direcciones CLI | 10 líneas | 9 manuales | 1 línea, 176 bytes | Solo al tocar ese contrato |
| D. Omitir los esquemas RAG en la conexión que los descarta | 2 422 bytes de respuesta | 21 bytes de petición | 2 401 bytes por intercambio compatible antes de gzip | Medir tráfico real antes de introducir la opción |

Los signos negativos indican crecimiento. Son escenarios de diseño, sin cambios aplicados. B es incremental sobre A. D aumenta el código y mide otra magnitud. Las cifras excluyen pruebas, documentación y la segunda copia que incorpora `zerochat.py`. No se atribuye aquí ahorro de otras áreas. El conteo incluye comentarios y blancos de los tramos sustituidos, con LF y UTF-8. Los presupuestos de adiciones se detallan debajo. La incertidumbre depende sobre todo de la serialización, el formato de los imports y las comprobaciones necesarias.

## Responsabilidad y recorrido

El contrato fija la identidad de cada operación, sus datos de entrada, límites, metadatos de descubrimiento y forma de respuesta observable. El servidor conserva la decisión sobre permisos, validación y ramas activas. Se excluyen almacenamiento, presentación, lógica de proveedores, analizadores y organización general de la suite.

1. **Publicación independiente.** La web estática funciona sin servidor. Node carga los mismos módulos y el agente CLI puede ejecutarse sin Node. El compilador Python reúne símbolos en un espacio plano y comprueba sus imports internos (`scripts/build-backend.py:145–204, 223–229, 333–374`). Condicionan el diseño `docs/architecture.md` §§1 y 2.3–2.4, M64-D1, M73-D11 y M103-D17. La única fase común aprovechable es la construcción del backend. Ya hay un precedente para el hijo del sandbox en `scripts/build-sandbox-script.mjs:14–58` y `package.json:10–11`.
2. **Descubrimiento.** Python añade las marcas de conocimiento y controlador en `py/server/rpc.py:69–77`. Entrega las locales en `initialize` y añade las externas en `tools/list` (109–132, 361–364). La conexión registra el proveedor en `js/mcp.js:651–656, 957–964`. Al descubrir omite las locales marcadas con `metadata.knowledge` (408–432). M108-D7 mantiene un único dueño JS de esos nombres incluso al desconectar.
3. **Ejecución.** Solo servidor → `tools/call`, también en el runner. Solo navegador → resolución local. Ambas fuentes → `zerochat/rag/search` y `zerochat/rag/documents` devuelven datos para combinar en JS. Lectura e imagen se encaminan por documento. Véanse `js/rag-service.js:177–222, 225–250, 282–293, 296–330` y `py/rag/rpc.py:81–84`. La búsqueda ordena por términos cubiertos y rango, el catálogo recorta después de sumar ambos totales. No se pueden sumar como duplicación eliminable los dos formateadores de `js/rag-service.js:179–192, 242–250` y `py/tools/knowledge.py:196–214, 237–251`. Cada extremo debe poder responder en solitario.
4. **Validación y ACP.** HTTP consulta el esquema para validar tipos, longitudes y obligatorios (`py/server/handler.py:443–452`, `py/tools/registry.py:416–441`). ACP publica pregunta y gráfico según configuración y añade el resumen de ramas solo a la copia de búsqueda (`py/run_mode/acp_tools.py:198–217, 307–309`). La pertenencia a `KNOWLEDGE_TOOLS` autoriza una vía sin reto (`py/server/tool_calls.py:260–264`). **Nunca derivar esta autorización de los módulos JS**. Mantener el conjunto explícito de `py/tools/knowledge.py:23`, los manejadores de `py/tools/registry.py:394–397` y el filtro de ramas de `py/tools/knowledge.py:98–119`.

La complejidad esencial está en consumidores autónomos, versiones distintas, dos índices y validación de entradas externas. La accidental aparece cuando se transcribe el mismo esquema, se escribe una URL ya determinada por su tipo o se transmite un catálogo que el receptor elimina.

## A · Una proyección de las seis definiciones

| Fuente JS en `js/tools/builtin/` | Copia Python | Resultado observado |
|---|---|---|
| `knowledge.tools.js:29–44, 65–74, 95–109, 191–202` | `py/tools/registry.py:224–282` | Cuatro objetos iguales tras cambiar la clave `parameters` a `inputSchema` |
| `ask-user.tool.js:68–92` | `py/run_mode/acp_tools.py:70–99` | Igual, incluidos textos y cardinalidad |
| `render-chart.tool.js:19–33` | `py/run_mode/acp_tools.py:42–69` | Igual esquema. ACP añade «in the user's conversation» en la descripción exterior |

**Medición reproducible.** Se cargaron los tres módulos con Node sin DOM y se recorrieron los cuatro elementos devueltos por el primero y los dos objetos individuales. De cada `definition` se proyectaron en orden `name`, `description` e `inputSchema`. En Python se leyeron las asignaciones de datos de `knowledge.py:25–50`, los cuatro diccionarios del registro y `acp_tools.py:34–99`, resolviendo los literales interpolados. La comparación de JSON compacto UTF-8 dio cinco objetos idénticos incluso en orden y una sola diferencia exterior. El contrato de `tests/architecture/test_acp_tool_parity.js:9–34` compara los dos esquemas ACP, sin comprobar esa descripción.

**Diseño.** Añadir `scripts/build-tool-definitions.mjs` antes de `node scripts/build-backend.mjs` en `package.json:11`. Importar solo los módulos locales versionados. Extraer exclusivamente los tres campos indicados, conservar literalmente la descripción ACP de gráfico como variante y escribir `py/tools/shared_definitions.py`. Generar tres asignaciones con `json.loads` sobre cadenas JSON escapadas para Python, una lista ordenada de cuatro y dos diccionarios. Mantener los nombres públicos de las definiciones ACP. El cliente sigue leyendo sus módulos directamente. El artefacto se versionaría para que el compilador, el análisis estático y la instalación Python funcionen sin Node en destino.

En el registro, importar y expandir la lista en su posición actual. En ACP, importar ambos diccionarios, obtener los dos nombres, la tupla de tipos y el mínimo y máximo de opciones de sus propiedades. Mantener los tres límites de recorte independientes de `acp_tools.py:39–41`. Añadirlos como `maxLength` cambiaría lo anunciado y podría convertir truncados en rechazos. `ask-user.tool.js:10–21` corta unidades UTF-16 y `acp_tools.py:346–369` puntos de código. Congelar cada comportamiento durante este cambio, incluida la elipsis con texto astral.

**Balance del boceto en memoria.**

- Salen 59 líneas de diccionarios y 4 imports de constantes (`registry.py:224–282, 37–40`), más 58 de definiciones y comentarios y 5 constantes (`acp_tools.py:42–99, 34–38`). Total de 126 líneas y 6 214 bytes.
- Entran 35 líneas del generador ensayado, con 5 de imports y separación, 7 de proyección y validación básica, 9 de destino y datos, 8 para cabecera y serialización y 6 para construir, comparar o escribir. Se amplía la línea existente de construcción. En Python se añaden 2 líneas de importación, 1 de expansión y 6 para derivar nombres, tipos y cardinalidades con una referencia local a las opciones.
- La muestra dio 1 272 bytes de generador, 43 de invocación, 528 de integración y 4 375 de salida generada, con cabecera, import, blanco y tres asignaciones. **6 214 − 1 272 − 43 − 528 − 4 375 = −4 bytes**. Las 76 líneas físicas ahorradas incluyen el efecto de serializar diccionarios en líneas largas. La reducción de seis fuentes manuales es más significativa. Si se formatea el generado en varias líneas, el saldo físico puede invertirse. El coste de cargar JSON al arrancar queda por medir.
- La cifra de 82 líneas manuales es previa a cualquier endurecimiento adicional. Cada línea nueva de comprobación en el generador reduce ese saldo en una. Si se exige separar las definiciones JS para evitar cargar dependencias de presentación, volver a medir con los módulos, imports y altas en la web. El ensayo pudo cargar los módulos actuales directamente.

**Riesgo y control.** Una modificación JS pasaría a alterar la validación del host al reconstruir. Exigir revisión conjunta de cambios de esquema, comparación de los nombres únicos con el conjunto autorizado y los manejadores, y rechazo de valores no serializables o pérdida de campos. El modo `--check` debe comparar la salida en memoria con el fichero versionado antes de reconstruir nada. La comprobación de `tests/architecture/test_backend_hygiene.js:26–34` solo compara Python con su compilación. La de 58–73 busca nombres literales y dejaría de observar la expansión. Sustituir ese punto por la comparación de las definiciones efectivas con los manejadores. No descontar líneas de pruebas como ahorro de producción.

## B · Hasta dónde compartir constantes

Se cruzaron las doce exportaciones `KNOWLEDGE_*` de `js/defaults.js:115–132, 148–159` con `py/tools/knowledge.py:25–50`. Coinciden nueve enteros, dos cadenas y la lista de palabras vacías como conjunto. Esto incluye el separador, el patrón de años de M111-D4 y la constante de fusión. Quedan fuera el prefijo específico de FTS5, los MIME y el grupo autorizado. Los pesos 2/5/1 de M111-D3 se expresan en órdenes y APIs de índice concretos (`js/rag-index.js:116–123`, `py/tools/knowledge.py:161–164`).

La extensión más barata ensayada sobre A filtra las exportaciones por prefijo, admite enteros seguros y cadenas, convierte las palabras vacías en `frozenset` y falla ante otro tipo. En `knowledge.py` saldrían 15 líneas (25–26, 30–36, 38, 45, 47–50). En `py/rag/rpc.py:33` hay que dividir el import, porque el compilador exige importar el símbolo del módulo que lo define. Salen por tanto 16. Entran 12 de generación, 5 de import agrupado en tres filas de nombres y 2 de imports en RPC. Resultado de **16 − 19 = −3 líneas manuales** y otras 12 generadas (570 bytes en la muestra). El formato de imports puede mover el resultado unas líneas. Una lista cerrada de exportaciones aumentaría el coste.

Mantendría estas constantes en sus módulos. Si se adopta B por consistencia, preservar los comentarios junto al uso y trasladar la comprobación de `tests/architecture/test_backend_hygiene.js:118–132` a los valores compilados. Una expresión regular sobre asignaciones en el fichero viejo dejaría de servir. La misma cautela se aplica a los cuatro campos de ingesta de `py/rag/store.py:29–32`, las dos esperas de `py/core/limits.py:17–20` y `js/mcp.js:53–55`, y las instrucciones de `py/tools/instructions.py:13–27` y `js/defaults.js:36, 49–53`. Para estas últimas ya se comparan valores efectivos en `test_backend_hygiene.js:217–230`.

El mismo límite no implica la misma coerción. Por ejemplo, ante cero, `js/rag-service.js:136` selecciona el valor predeterminado 8 y `py/tools/knowledge.py:135–139, 158` acota a 1. Preservar el resultado por ruta. Evitar convertir la extracción de datos en un cambio de semántica.

## C · Una regla para las direcciones de los cuatro CLI

`js/providers.js:1102–1109, 1145–1151` ya deriva la dirección de cada id con el sufijo `://local`. Los cuatro símbolos Python de URL solo aparecen en su asignación y como valor en `py/storage/db.py:32–50`, excluido el compilado. Mantener las constantes de tipo y ejecutable. Formar `CLI_PROFILE_SPECS` con una comprensión sobre cuatro pares explícitos de tipo y ejecutable. Derivar `url` del tipo registrado. Conservar la forma del diccionario, el orden y la validación estricta de `db.py:274–286`.

Salen las líneas 33, 36, 39, 42 y 45–50 (481 bytes). Entran apertura, proyección, inicio de iteración, cuatro pares y dos cierres (305 bytes). **10 − 9 = 1 línea**. Con una separación adicional desaparece el ahorro de líneas. El beneficio es retirar cuatro literales. Si algún consumidor externo importa esas constantes internas, conservarlas como alias costaría al menos cuatro líneas y descartaría el ahorro. Sin migración de perfiles.

Mantener en Python los ejecutables y la decisión `requires_project_write` de `py/run_mode/acp_run.py:102–143, 525–526`. Comprobar contra los cuatro adaptadores JS el conjunto de tipos, URL y bandera efectivos, conservando el caso de Agy. El lector de literales de `test_backend_hygiene.js:155–185` tendría que consultar los diccionarios cargados. No deducir ejecutables desde entradas del usuario ni modificar la resolución de `py/run_mode/run_profiles.py:16–20, 116–118`.

## D · Tamaño del intercambio de conexión

En el camino `probeTarget` → `probeConnection` → `initialize` → `registerClient` se transportan cuatro objetos que se omiten al registrar. Para medirlos, añadir a cada definición RAG `metadata` con `knowledge` a verdadero, serializar como `py/server/handler.py:299–307` y sumar la longitud UTF-8 de cada objeto más una coma. Siempre quedan otras herramientas. Resultado de **2 422 bytes** por respuesta completa con el catálogo actual, independientemente de las ramas activas.

Opción compatible para estudiar si el tráfico lo justifica. Solicitar `omitKnowledge` solo en las sondas internas de `js/mcp.js:912–919`, propagar la opción en 134–144 y añadir el campo a los parámetros de 275–279 únicamente si vale verdadero. En `py/server/rpc.py:109–126` filtrar la lista de salida con esa marca estricta. El nuevo miembro con su coma ocupa 21 bytes en la petición compacta de `js/mcp.js:243`. El servidor actual ignora esos parámetros. Una pareja nueva ahorra 2 401 bytes sin comprimir. Con cliente nuevo y servidor actual cuesta 21 bytes adicionales. Con cliente antiguo se conserva el catálogo completo.

El escenario mínimo añade cinco líneas netas si se amplían las llamadas existentes en su propia línea, se añade una expansión condicional JS, se prepara y filtra la lista Python en tres líneas y se documenta la opción en una. No elimina código. Mantener `tools/list`, ACP, el descarte de compatibilidad y las sondas públicas intactos. Revisar consumidores del objeto `probe` devuelto en reconexiones (`js/mcp.js:794–804, 1085–1096`). El umbral gzip y el resto de la respuesta pueden cambiar incluso el signo del ahorro transmitido. Comparar cuerpos reales idénticos con y sin opción, por debajo y por encima del umbral, antes de aceptar otra variante del protocolo.

## Alternativas descartadas

- Descargar los esquemas al conectar rompería la autonomía sin servidor. Leer ficheros auxiliares desde Python instalado rompería la entrega de archivo único. Generar también JS desde un manifiesto neutral añadiría una tercera representación y obligaría a modificar la carga estática para datos que Node ya puede leer.
- Suprimir el codificador MCP del cliente permitiría perder la comprobación del nombre externo recibido. Python codifica y resuelve en `py/mcp/manager.py:45–57, 718–740, 762–771`. JS también cubre nombres locales y verifica integridad y colisiones en `js/mcp.js:28–42, 429–432`. Conservar la tabla común de `tests/fixtures/mcp/contract.json` ejercitada en `tests/integration/test_mcp.js:274–302` y `tests/infrastructure/py/test_mcp_services.py:509`.
- Eliminar la ruta de texto del servidor y devolver siempre datos crudos obligaría a reintroducir el formato para ACP y clientes anteriores. Unificar algoritmos de búsqueda exigiría trasladar capacidades de Orama o FTS5. Ninguna de esas retiradas se cuenta.

## Migración, equivalencia y reversión

1. Guardar durante la comparación el catálogo anterior por canal, orden, descripción completa, esquema, marcas y errores. Comparar JS con Python compilado mediante la carga aislada de `tests/infrastructure/py/backend.py:22–40`. Separar la variante ACP del gráfico y el sufijo dinámico de ramas. Confirmar que dos listados sucesivos no acumulan el sufijo.
2. Probar A primero en paralelo durante el desarrollo, sin doble publicación. Comparar los cuatro resultados RAG y después los dos ACP. Sustituir cada bloque únicamente tras igualdad de las salidas y retirar la copia manual en el mismo cambio. Verificar generación determinista, compilación plana, arranque sin Node del CLI externo y web sin backend. Medir bytes finales del compilado y coste de arranque antes de decidir.
3. Ejercitar navegador solo, servidor solo, mezcla, runner y ACP. Cubrir conexión y desconexión, ramas vacías o borradas, herramienta desactivada, homónima externa y contexto sin controlador. Conservar errores de tipo, obligatorios y límites N y N+1, 500 puntos de consulta y 40 000 de lectura con emoji, separador y aviso (`tests/integration/test_rag_service.js:87–90, 122–135`, `tests/infrastructure/py/test_knowledge_tools.py:138–160`). Para preguntas comprobar 1, 2, 4 y 5 opciones, textos al borde y pausa con reanudación. Para gráficos comprobar enumeración, datos inválidos y resultado válido.
4. Decidir C por separado. Dejar B y D fuera de A salvo evidencia adicional. Para D cruzar clientes y servidores anteriores y nuevos, con y sin compresión. Ante cualquier regresión retirar primero la solicitud opcional. Para A basta recuperar los bloques anteriores y reconstruir el backend, sin modificar datos, cachés persistentes ni formatos publicados.

La auditoría se limita a lectura y mediciones en memoria. La norma enlazada como `docs/audit.md` figura eliminada en la copia de trabajo y se ha respetado esa eliminación.
