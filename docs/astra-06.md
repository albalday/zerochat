# Astra 06 · Backend y analizadores de comandos

M123-T7 · 25 de diciembre de 2026 · Base de lectura `687a2801`

## Decisión propuesta

Empezaría por declarar cada herramienta junto a su manejador y por compartir el recorrido léxico de las dos shells. Juntas ofrecen **138–191 líneas netas** de reducción estimada. El registro elimina una segunda lista de nombres. El escáner elimina dos implementaciones de cómo formar palabras, emitir operadores y avanzar por el texto. En ambos casos se puede comparar la salida completa antes de activar el cambio.

| Propuesta independiente | Líneas actuales sustituidas | Líneas de reemplazo estimadas | Ahorro neto estimado | Riesgo principal |
|---|---:|---:|---:|---|
| A. Registro único de herramientas locales | 355 | 262–278 | 77–93 | Publicar una herramienta en el contexto equivocado |
| B. Recorrido léxico compartido | 326 | 228–265 | 61–98 | Cambiar el significado de una palabra |
| C. Adaptar resultados RPC en la tabla de métodos | 67 | 33–46 | 21–34 | Cambiar errores o detalles de registro |
| D. Clasificar una vez cada subcomando | 79 | 61–77 | 2–18 | Alterar la precedencia de las decisiones |
| **Si se aceptan las cuatro** | **827** | **584–666** | **161–243** | |

El intervalo es un presupuesto de diseño. Se miden los bloques actuales y se estima el reemplazo por piezas, contando también las líneas que reaparecen intactas. El extremo inferior resta el reemplazo más largo. Las cuatro superficies son disjuntas. D tiene poco margen y la decidiría por claridad de la autorización después de medirla. Ningún extremo constituye un objetivo obligatorio.

## Alcance y medición

El servidor personal autentica la petición, fija su proyecto, autoriza la acción y gestiona recursos del host. El analizador produce una descripción para decidir permisos. El proceso recibe el comando original. Esta separación permite simplificar el análisis sin construir un intérprete ni cambiar la ejecución.

La unidad es la línea física de fuente Python, incluidos comentarios y blancos interiores. El inventario de `py/*/*.py` da **21 509 líneas en 67 módulos no vacíos**. Se reproduce con `wc -l py/*/*.py` y para cada intervalo inclusivo con `sed -n '256,581p' py/security/rules.py | wc -l` cambiando ruta y extremos. Para funciones se cuentan nodos `ast.FunctionDef`, incluidos métodos y funciones anidadas. Las dependencias son módulos distintos en `ImportFrom` de nivel superior con punto en el nombre.

| Área de referencia | Líneas | Funciones | Dependencias internas directas |
|---|---:|---:|---:|
| `py/security/rules.py` | 1 598 | 108 | 2 |
| `py/security/controller.py` | 970 | 58 | 6 |
| `py/tools/jobs.py` | 789 | 46 | 7 |
| `py/tools/registry.py` | 441 | 2 | 11 |
| `py/server/rpc.py` | 421 | 25 | 32 |
| `py/server/tool_calls.py` | 325 | 16 | 15 |

Los paquetes completos de seguridad, servidor y herramientas suman 2 708, 1 686 y 4 354 líneas respectivamente. El inventario sitúa el trabajo dentro del backend. El ahorro solo comprende fuente de producción Python en los intervalos indicados. Se excluyen el artefacto ensamblado `zerochat.py`, pruebas, documentos y cualquier ahorro en otras áreas. No se proyectan mejoras de latencia, memoria ni tamaño del paquete sin mediciones.

Se mantienen los contratos publicados, la persistencia, la sincronización, el motor agéntico, los proveedores y la presentación. Los consumidores JavaScript, ACP y las pruebas sirven para verificar equivalencia. La distribución sigue siendo un archivo de biblioteca estándar con imports acíclicos y nombres compatibles con el ensamblado de [py/README.md §1](../py/README.md). Referencias de diseño en [arquitectura §2](architecture.md) y [decisiones activas](../.zerochat/log.md). `docs/audit.md` figuraba eliminado en la copia de trabajo.

## Flujo y complejidad esencial

1. **Entrada.** `py/server/handler.py:428–453,542–604` comprueba origen, credencial, estructura y argumentos locales, alcance del token y contexto antes del despacho. `py/security/context.py:44–101` determina el proyecto y resuelve las rutas sin cambiar el directorio del proceso. `py/server/rpc.py:360–421` busca primero el método exacto y después el grupo.
2. **Herramienta.** `py/server/tool_calls.py:193–291` distingue herramientas locales y servicios MCP, separa metadatos de argumentos y tramita las excepciones de controlador y conocimiento. Para las demás, consulta al controlador y ejecuta o emite un reto. La ejecución directa y la autorizada convergen en `execute_tool` y `run_tool` (43–120), incluido el préstamo del navegador. La reanudación valida la decisión con las mismas reglas que el reto interactivo. El reto se consume una vez y se recupera si falla el registro de la decisión (`py/security/controller.py:479–617`, M61-D1, M91-D2).
3. **Análisis.** `py/security/rules.py:90–115,181–657,660–966` conserva texto y contexto de comillas por carácter en `ShellWord`. El dialecto preprocesa y escanea. El ensamblador retira envoltorios, agrupa redirecciones, aísla cambios de carpeta y expande comandos internos en una secuencia de `ParsedCommand`. Las sustituciones se agregan después de los segmentos. El orden, las entradas y salidas de subshell y la distinción entre lista vacía y `None` son observables.
4. **Decisión.** `py/security/controller.py:691–741,757–953` usa la vista efectiva del proyecto. Las reglas explícitas de usuario prevalecen sobre los frenos base. Dentro de cada capa cuentan especificidad y, en empate, denegar, preguntar y permitir, en ese orden (`py/security/rules.py:1388–1472`). El permiso amplio mantiene las restricciones explícitas. Un permiso específico cubre argumentos del subcomando y deja sus redirecciones sujetas a comprobación. Se conservan el motivo, el detalle y la oferta de regla, además del resultado (M109-D1, M111-D8).
5. **Ejecución.** `py/tools/jobs.py:478–592,619–642,721–789` reserva bajo cerrojo, rechaza duplicados activos por proyecto y lanza bash con alternativa sh, PowerShell mediante fichero o una invocación explícita. Si vence la espera inicial el trabajo continúa en segundo plano (M70-D2/D3). `py/tools/job_waits.py:21–91` y `py/tools/jobs_rpc.py:21–87` separan cancelar la espera, detener el proceso y leer páginas. Un tramo intermedio agotado conserva el cursor del modelo (M120-D1/D3).
6. **Otras entradas.** `py/run_mode/acp_permissions.py:24–75` traduce peticiones de agentes CLI a la política común y deja las herramientas propias a su servidor. En `py/run_mode/acp_run.py:456–475` el comando de usuario iniciado con barra se representa para autorización y se ejecuta con el texto como argumento literal. El analizador de cabeceras Markdown (`py/run_mode/run_file.py:51–145,220–260`) tiene otra gramática. Se mantiene separado de la detección de una invocación directa con `--run-file` en `py/security/rules.py:1262–1283`.

El coste esencial procede de dos dialectos, varias entradas, rutas canónicas dependientes del directorio actual, permisos con ámbitos y procesos concurrentes. M81-D4, M98-D12 y M109-D2 fijan un filtro tolerante contra accidentes. Cambiar qué sintaxis se admite o se consulta al usuario alteraría ese contrato.

## A. Registro único de herramientas locales

**Evidencia.** En `py/tools/registry.py:48–402` se mantienen 13 definiciones locales, cuatro de controlador y 17 asociaciones con funciones. Hay 17 envoltorios de esquema de objeto, 66 propiedades y 12 listas de campos obligatorios. Se comprueba recorriendo los diccionarios del AST con clave `inputSchema` y contando las claves de `properties` y la presencia de `required`. La validación (405–441) ya usa los esquemas. El coste accidental está en construirlos y mantener la relación con el código que los ejecuta.

**Rediseño.** En el mismo módulo, una función privada recibe nombre público explícito, manejador, descripción, diccionario de propiedades y obligatorios opcionales. Devuelve la pareja definición pública y función. Crea un objeto de esquema nuevo por entrada y solo incluye `required` cuando se indicó. Mantener dos secuencias ordenadas, general y de controlador, y obtener de ellas las vistas actuales `LOCAL_TOOLS_DEFINITIONS`, `CONTROLLER_TOOL_DEFINITIONS` y `LOCAL_TOOL_HANDLERS`. Conservar los nombres de las cuatro definiciones de controlador donde se referencien. Rechazar nombres repetidos al construir el índice para evitar que una definición valide y otro manejador ejecute.

El orden de presentación se toma de las definiciones. Hoy `search_files` precede a `run_command` en el catálogo y lo sigue en el mapa (110–131, 389–391). Los usos de ese mapa en `py/server/tool_calls.py:103,167,188,238` son búsquedas. El orden de controlador publicado es el de la tupla de la línea 382. Mantener las copias con metadatos en `py/server/rpc.py:69–78` y los filtros ACP de `py/run_mode/acp_tools.py:201–210`. Ningún callable debe llegar al JSON. El validador sigue leyendo las vistas existentes sin introducir una caché paralela.

**Cálculo.** Las descripciones ocupan 72 líneas y el interior de los bloques de propiedades 85, medidos por los extremos de sus nodos AST. Se conservan las 157. Presupuestar cuatro líneas por herramienta para apertura con nombre y función, apertura y cierre de propiedades y cierre de llamada, más las 12 líneas de obligatorios. Añadir 25–41 para constructor, agrupación, proyecciones, comprobación de unicidad y separadores. Total de 157 + 68 + 12 + 25–41 = 262–278. Los saltos de las llamadas largas y la conservación de símbolos explican el margen.

**Compatibilidad.** Comparar la serialización ordenada previa y posterior en ambas plataformas y en servidor, ejecución controladora y ordinaria. Verificar identidad de manejadores por nombre, ausencia de campos internos, errores por argumento desconocido, obligatorio ausente, booleano en entero y longitud N/N+1. Mantener el comportamiento vigente de `enum` y valores por defecto. `tests/architecture/test_backend_hygiene.js:58–74` lee dos literales con expresiones regulares. Al migrar habrá que comprobar la paridad sobre los datos construidos en vez de depender de esa sintaxis. Ese ajuste queda fuera del balance Python.

## B. Compartir el recorrido léxico y conservar las reglas de cada shell

**Evidencia.** Tras M123-T1 ya existe un selector de dialecto en `py/security/rules.py:584–657`. Por debajo, los dos escáneres mantienen posición, comilla, palabra, contextos, tokens y sustituciones (256–286, 426–465). POSIX acumula partes y PowerShell concatena cadenas. Ambos implementan comentario, separadores, paréntesis y redirecciones (314–374, 486–528). PowerShell reconoce una redirección y vuelve a buscarla para calcular su extremo (564–581). Los dos cuentan profundidad en sustituciones (376–406, 539–561).

**Rediseño.** Sustituir 256–581 en el mismo módulo. Una base privada mantiene el cursor y las listas, emite palabras, operadores y sustituciones y conduce el bucle. Conservar los dos puntos de entrada de escáner para que cada dialecto seleccione su comportamiento sin volver a dispersar consultas a `COMMAND_SHELL`. Cada paso consume texto o indica fallo. Mantener `in_word` separado de la longitud para las comillas vacías. La redirección se reconoce una vez, con precedencia de descriptor, devolviendo el extremo y el posible token. El recorrido de `$(...)` comparte profundidad y registro de la sustitución, con tratamiento de escapes y comillas repetidas propio de cada dialecto.

| Decisión que queda en el dialecto | POSIX | PowerShell |
|---|---|---|
| Comillas y escape | Comilla simple literal, escapes restringidos en doble y continuación de línea | Traducción tipográfica, comillas repetidas y escape con acento grave |
| Operadores | `&` simple separa, espacio y tabulador delimitan | Llaves equivalen a separador, espacio mediante `isspace`, tratamiento propio de `&` |
| Sustituciones y redirección | También sustitución entre acentos graves y redirección con `&>` | Acento grave de escape y prefijo `*>` |
| Preprocesado | Heredoc y sustituciones del cuerpo según delimitador | Entrada sin extracción de heredoc |

La búsqueda de heredoc (181–253) conserva su propio criterio para `#` y su entrada al escáner con comilla doble ya activa. Allí se leen las sustituciones acumuladas incluso si `run()` devuelve `None`. Preservar también la marca `_DOUBLE` que PowerShell asigna dentro de comillas en 475–483. Corregir diferencias aparentes con respecto a una shell real cambiaría la referencia de equivalencia.

**Cálculo.** Sobre las 326 líneas de 256–581, reservar 40–48 para estado, bucle y emisión (referencia de 31 líneas en 256–286 más despacho), 45 para los pasos entre comillas de 288–313 y 467–485, 39–48 para entrada sin comillas, escapes y comentarios, 43–53 para operadores y redirección, 39–49 para sustitución anidada, 16 para acentos graves y 6 para adaptación y separadores restantes. Total de 228–265. La incertidumbre depende de cuántas excepciones léxicas requieran métodos propios para conservar la complejidad máxima de 12 por función. Si compartir la profundidad obliga a entrelazar ambos dialectos, mantener los dos recorridos internos y recalcular.

**Equivalencia.** Comparar tokens completos con sus contextos, sustituciones, `ParsedCommand` y decisión final. Partir de `tests/infrastructure/py/test_security.py:431,489,1321,1344`. Cruzar comillas vacías, escapadas, repetidas y sin cierre, continuaciones, comentarios dentro y fuera de palabra, descriptores, sumideros, tuberías, heredocs y cambios de directorio anidados. En profundidad 4 y 5 distinguir `sh -c` agotado (870–877) de sustituciones que dejan de expandirse (917–923). Verificar progreso del cursor y el borde de entrada de 16 384 caracteres (`py/core/limits.py:10`, `py/tools/registry.py:152–159`). Hacer la comparación sobre texto, sin ejecutar comandos del corpus.

## C. Adaptar resultados RPC en la tabla de métodos

**Evidencia.** Ocho funciones de `py/server/rpc.py:182–215,307–331` repiten llamada, conversión a `RpcOutcome` y captura de errores. Sus referencias ocupan 371–372, 375–377, 381–382 y 384. Las 34 + 25 + 8 líneas contienen tres políticas de error distinguibles.

**Rediseño.** En `py/server/rpc.py`, una función privada adapta una operación de parámetros y contexto a la firma ya usada por `LOCAL_METHODS`. Recibe la tupla de excepciones de entrada y, solo para operaciones que hoy traducen fallos internos, su prefijo de error. Reutiliza `rpc_result` y `rpc_error` de `py/core/rpc.py:11–29`. Registrar directamente las dos funciones de directorios y expresar en la tabla las proyecciones de argumentos y resultados de las otras seis. Conservar el acceso por `ctx.key` y la envoltura `secrets` con solo nombres.

| Operaciones | Excepciones convertidas a −32602 | Resto |
|---|---|---|
| Explorar y crear carpeta | `ValueError`, `OSError` | Se propaga al handler |
| Listar, asignar y borrar secreto | `ValueError` | Se propaga al handler |
| Diff, web y sandbox | `ValueError` y, respectivamente, `RuntimeError`, `PermissionError` o ninguna adicional | −32603 con prefijo específico y detalle original |

**Cálculo y riesgo.** 16–23 líneas para la función tipada y sus dos salidas de error, 2 para directorios, 6–9 para secretos y 9–12 para diff, web y sandbox. Total de 33–46. Si las expresiones de registro ocultan validaciones, mantener funciones con nombre. Comparar resultado, código, mensaje y detalle de log para éxito, error previsto e imprevisto, tanto en despacho directo como pasando por `handler.py:599–604`. Conservar el orden de búsqueda de métodos y el rechazo de método desconocido. Quedan fuera notificaciones (334–357), conflictos de fichero (`py/tools/project_files.py:228–251`) y toda operación que coordine recursos o transacciones.

## D. Clasificar una vez cada subcomando antes de resolver rutas

**Evidencia.** `py/security/controller.py:823–901` correlaciona índices autorizados, índices de órdenes distintas de `cd`, órdenes pendientes y una segunda lista con palabras suprimidas. Reconstruye los textos para reconocer `cd` en 832, 862 y 889. La regla de cobertura al aprobar un reto repite el criterio en 615–616, en otra operación.

**Rediseño.** Mantener dos fases. En la primera, producir en orden pares de comando pendiente de comprobar y destino de cambio de carpeta. Para cada orden ordinaria decidir el efecto una vez. Una denegación termina de inmediato. Acumular las consultas, registrar si hubo autorización y conservar para las autorizadas la proyección actual sin palabras ni entorno, con redirecciones y ámbitos intactos. Las órdenes pendientes con palabras y sin destino dan la lista para la oferta por falta de X. Guardar si existió alguna orden ordinaria antes de vaciar palabras. Así se distingue un comando formado solo por cambios de directorio de uno con todas sus órdenes autorizadas. Mantener la excepción de `agent_run_file` para exigir X, sin excluirlo automáticamente de la oferta mixta.

En la segunda fase, cuando proceda, comprobar variables sobre la proyección, recorrer la pila de directorios y resolver las rutas. Mantener la prioridad de las denegaciones sobre cualquier error de ruta, de la primera carpeta sin X según 841–849 y de las ofertas según 903–923. Con acceso amplio se omite la fase de rutas. Conservar la validación independiente de un patrón nuevo al contestar un reto.

**Cálculo y riesgo.** Presupuestar 13–16 líneas para coordinación y decisión final, 22–27 para clasificar y acumular, 26–34 para estado tipado, variables, recorrido y X. Total de 61–77 frente a 79. La ganancia puede desaparecer con el tipado y la división por complejidad. Comparar comandos vacíos, solo redirecciones, solo `cd`, solo agente, permisos mixtos y una denegación posterior a una ruta pendiente. Comprobar ofertas y ámbitos de sesión, proyecto y global con `test_security.py:555,1058,1105,1230,1277`.

**Límite de la simplificación.** `rebinds_path_variables([raw_command])` vuelve a escanear el texto original (`py/security/rules.py:1006–1024,1051–1057`). Las órdenes normalizadas ya han perdido asignaciones iniciales y envoltorios. Tampoco se pueden inferir todas las referencias de las palabras porque cuentan las redirecciones (1027–1042). El presupuesto conserva esa lectura.

## Alternativas descartadas y migración

- **Sustituir ambos analizadores por shlex, una expresión regular o una shell externa.** Se perdería contexto de comillas, anidación o semántica PowerShell. Una dependencia adicional rompería la distribución. Se conserva el glob sin expresiones regulares de `py/security/rules.py:1326–1345`, que documenta un peor caso O(n × m) para longitudes de texto y patrón.
- **Generar esquemas desde firmas Python.** Mezclaría argumentos internos como `ctx`, `job_key` o `intermediate` con los del modelo y seguirían haciendo falta textos, límites y campos obligatorios explícitos.
- **Unificar procesos, logs y esperas en un único gestor.** `py/tools/jobs.py:235–394` mantiene cabecera en disco, cola en memoria y posiciones lógicas incluso tras el descarte. `py/mcp/stdio_client.py:169–260` correlaciona respuestas por identificador. El cierre de grupos y el drenaje de salida tienen garantías distintas. Compartir solo los nombres de las operaciones no justifica una abstracción.
- **Dividir módulos o trasladar tablas al ensamblador.** Puede mejorar navegación, pero los bloques trasladados siguen existiendo. Se contabiliza ahorro cero.

Orden de aplicación sugerido, con reversión independiente por cambio y sin migración de datos, versiones de protocolo ni modos de compatibilidad permanentes.

1. Obtener la referencia del código previo en un entorno de pruebas aislado. Comparar paquete y ejecutable ensamblado. Empezar por A y adaptar la comprobación de paridad en el mismo cambio. Aplicar C por familia de errores.
2. En B compartir primero el acumulador, después operadores y al final sustituciones. Comparar cada paso con la referencia en ambos dialectos. Si difieren tokens, decisiones u ofertas, retirar ese paso antes de avanzar. Evitar ejecutar dos analizadores en producción.
3. Aplicar D sobre un analizador ya estable. Comparar las decisiones completas con el mismo proyecto, reglas y árbol de ficheros, incluidos enlaces simbólicos. Confirmar además reto de uso único, restauración ante fallo y reanudación ACP. Mantener las pruebas de comandos y esperas de `tests/infrastructure/py/test_run_command.py`.
4. En cada cambio futuro reconstruir con `npm run build:backend`, pasar lint, arquitectura e infraestructura y revisar el diferencial sobre fuentes. Medir retiradas menos añadidas en `py/` y registrar aparte el coste de pruebas. Si el diseño deja más estados, reglas duplicadas o diferencias observables, descartar esa parte aunque reduzca líneas.

Este estudio es estático. La equivalencia descrita es el criterio de aceptación de una implementación futura. Los intervalos estimados no acreditan todavía una reducción realizada.
