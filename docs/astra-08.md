# M123-T7 · 8. Arquitectura de pruebas

**Recomendación.** Empezar por el ciclo de vida de Chromium. En 50 casos se puede dejar visible el nombre, la configuración de página y el cuerpo de la prueba, delegando el arranque y la limpieza en el mismo sitio. Después, separar la construcción de respuestas de los escenarios MCP y vincular cada parche Python a la vida de su caso. Las tres intervenciones conservan los casos, sus nombres y sus aserciones.

| Propuesta | Líneas retiradas | Líneas añadidas | Ahorro neto estimado |
|---|---:|---:|---:|
| 1. Página preparada y cierre de Chromium | 215 | 20–70 | 145–195 |
| 2. Respuestas de éxito en la simulación de red | 98 | 32–42 | 56–66 |
| 3. Parches con limpieza registrada en unittest | 69 | 29–52 | 17–40 |
| **Total sin solapes** | **382** | **81–164** | **218–301** |

Estimación estática sobre el árbol de trabajo con base en `687a2801`. Las cifras cuentan líneas físicas de estructura sustituida. Se dejan fuera de ambos lados las líneas conservadas que solo cambian de sangría, nombre importado o delimitador. Los extremos ilustran dos formas de distribuir las llamadas en líneas, sin valor de intervalo estadístico. La reducción real dependerá del diff. No se presupone ahorro de tiempo ni se fija una cuota.

El alcance termina en el ejecutor, las utilidades de pruebas y la preparación de los casos. Se mantienen los módulos de producción, las decisiones de presentación, los formatos de intercambio, las políticas y los datos esperados. Tampoco se suman recortes de casos de [la revisión anterior](audit-test-redundancy.md), referida a otra revisión del árbol.

## Responsabilidad, recorrido y tamaño

Según [la arquitectura](architecture.md) y [la guía de pruebas](../tests/README.md), cada comportamiento se observa en el nivel más bajo que pueda detectar su fallo. El motor compartido entre navegador y Node permite comprobar lógica sin DOM. El navegador real añade carga, eventos y aislamiento de origen. El artefacto Python generado añade importación, estado compartido y procesos reales.

| Nivel o parte del nivel | Ficheros seleccionados | Líneas | Qué observa |
|---|---:|---:|---|
| unit | 41 | 5 958 | Lógica aislada, formatos y bordes |
| integration | 23 | 8 245 | Colaboración de módulos, efectos y orden asíncrono |
| browser | 18 | 7 315 | Arranque y flujos reales en Chromium |
| architecture | 16 | 1 220 | Restricciones estáticas y contratos transversales |
| infrastructure JS | 5 | 917 | Servidor por HTTP, procesos y distribución |
| infrastructure Python | 30 | 13 352 | Funciones del ejecutable, permisos, datos y ejecución |
| **Total** | **133** | **37 007** | **103 JS y 30 Python** |

Para reproducir el corte, tomar las rutas de `node scripts/test-runner.mjs --list` que empiezan por dos espacios y un guion, agrupar por directorio y sumar `len(Path(ruta).read_text().splitlines())`. Se incluyen comentarios y blancos. Son ficheros, no casos ejecutados. Fuera del inventario quedan 378 líneas en los siete módulos de `tests/helpers/`, 78 en `tests/infrastructure/py/backend.py`, 451 en el runner y 161 en `tests/packaging_smoke_test.py`. El último se ejecuta sobre la distribución en CI. El ahorro incluye los costes en helpers, por lo que el denominador de una comparación posterior debe incluirlos también.

1. `package.json:17–25` expone las entradas de npm. `scripts/test-runner.mjs:13–80,86–158,337–365` define niveles y nueve grupos, descubre recursivamente, excluye helpers y comprueba rutas explícitas de grupos. Prioriza ficheros posicionales, cambios, grupo, nivel y conjunto completo. Un grupo es una selección intencionada de flujos.
2. `scripts/test-runner.mjs:163–260` traduce cambios Git a niveles y rutas. Hay una asimetría relevante para validar refactorizaciones. En 200–203 un cambio aislado en `tests/helpers/` selecciona cuatro niveles y deja fuera infraestructura, aunque `tests/infrastructure/test_local_server.js:10` y `test_backend_run_mode.js:8` importan `backend-env.js`. Por eso conviene ejecutar explícitamente los consumidores afectados. No se cambia aquí la selección pública.
3. `scripts/test-runner.mjs:382–442` precarga `tests/helpers/storage-env.js:1–25` en Node con IndexedDB simulado y Web Storage en memoria. Playwright crea sus propios contextos. En paralelo arranca un proceso de unittest por fichero con su ruta de importación, conserva informes Python ordenados, combina fallos y puede repetir la selección. La concurrencia de Node no limita los procesos Python.
4. `tests/helpers/backend-env.js:10–47` prepara credenciales y arranque con puerto asignado por el sistema. `tests/infrastructure/py/backend.py:14–39,42–77` carga el ejecutable bajo un directorio temporal, separa el temporal del sistema para probar permisos y ofrece POST en memoria, proyecto y datos por caso. El espacio de nombres plano permite sustituir símbolos en el módulo real (M64-D1, `.zerochat/log.md:23`).
5. `.github/workflows/ci.yml:29–48,69–99,101–113` separa niveles, empaquetado y navegador. En macOS y Windows varios módulos comparten una invocación de unittest. El aislamiento por caso sigue siendo necesario aunque el runner local aísle ficheros. Chromium se ejecuta con concurrencia 2 y reintento.

**Complejidad esencial.** Un fallo de serialización, una carrera de respuestas y una pérdida de sesión al recargar requieren observaciones diferentes. También importan los permisos efectivos del temporal, los límites N y N+1 con su aviso, la correlación de peticiones, las trazas por caso y el cierre tras excepciones. Compartir el proceso de Chromium es compatible con aislar contextos. Compartir página o directorio entre casos concurrentes cambiaría lo observado.

**Complejidad accidental.** El mismo recurso tiene varias formas de adquisición y cierre, cada escenario vuelve a construir el transporte y cada parche obliga a recordar su limpieza. El tamaño por sí solo discrimina mal. Por ejemplo, `tests/infrastructure/py/test_server_runs.py` y `test_acp.py` suman 4 182 líneas, pero separar sus clases en más ficheros cambiaría el reparto de procesos y dejaría intacta la preparación repetida.

## 1. Un ciclo de vida para la página preparada

En `tests/helpers/browser-env.js:22–61` se reutiliza el proceso conectado y se crea un contexto por página con idioma predeterminado español. Las líneas 75–84 esperan tanto la marca de arranque como el historial inicial. Las líneas 125–147 ya garantizan el cierre en `finally`, incluso si falla la navegación. Hay 38 llamadas a `withTestApp`. Dos componen otras utilidades en `browser_models.test.js:12` y `browser_mcp_panel.test.js:10`. Las otras 36 envuelven directamente el cuerpo de un caso.

Proponer en ese helper una función `appPage` que devuelva el callback de `node:test` y delegue en `withTestApp` al ejecutarse. La forma resultante sería `test(nombre, appPage(opciones, async page => { … }))`, admitiendo también la forma sin opciones que ya entiende `withTestApp`. Mantener el registro nativo, el nombre, el ámbito de `describe` y su concurrencia. Devolver la promesa completa y conservar el `await` dentro del `try` del helper. Las dos utilidades compuestas siguen llamando directamente a `withTestApp`.

### Inventario comprobado

Todas las rutas de la tabla son relativas a `tests/browser/`. Cada número señala el inicio del bloque sustituible, sin incluir las acciones de usuario.

| Fichero | Inicio de llamadas envueltas | Inicio de arranques manuales equivalentes |
|---|---|---|
| `browser_generation.test.js` | 32, 88, 102, 126, 147, 180, 226 | — |
| `browser_tool_cards.test.js` | 15, 54, 105, 131, 155, 180, 226 | — |
| `browser_settings_navigation.test.js` | 21, 45, 94, 204, 274 | — |
| `browser_skills_panel.test.js` | 17, 27 | — |
| `browser_documents.test.js` | 145, 197, 232 | — |
| `browser_sidebar.test.js` | 11, 84, 119, 200, 240, 332, 357, 531, 553, 630, 665 | — |
| `browser_startup.test.js` | 278 | — |
| `browser_mcp_tools.test.js` | — | 11, 72, 170, 339, 443, 826 |
| `browser_conversation.test.js` | — | 165, 203, 267, 400 |
| `browser_profiles_settings.test.js` | — | 260, 311, 371, 456 |

- En 36 casos desaparecen dos líneas de anidación por caso. En los otros 14 desaparecen cinco líneas de preparación y un cierre de una línea en siete casos o de tres en los otros siete. Ejemplos completos en `browser_mcp_tools.test.js:11–68,443–498`. Retirada de 72 + 70 + 28 = 170 líneas.
- En 15 suites el cierre final solo espera a `closeGlobalBrowser`. Sustituir los 15 bloques de tres líneas por 15 registros directos como `browser_connection.test.js:15`. Véanse `browser_generation.test.js:27–29` y `browser_sidebar.test.js:6–8`. Conservar el cierre compuesto en `browser_run_mode.test.js:24–28` y `browser_sandbox_security.test.js:21–25`. Retirada adicional de 45 líneas.
- Añadir cinco líneas para la función, separación y exportación, más los 15 registros. El extremo conservador reserva una línea adicional por cada una de las 50 cabeceras para separar el título de la configuración. Neto de 215 − (20 a 70) = **145–195 líneas**.

Quedan fuera las escuchas previas a la navegación, relojes instalados antes de cargar (`browser_mcp_tools.test.js:551–561,726–734`), páginas sin aplicación (`browser_documents.test.js:24–32`), múltiples páginas y orígenes HTTP (`browser_conversation.test.js:742–826`). Preservar todos los tamaños de pantalla, `isMobile`, esperas posteriores a recargas y filtros de consola. No se atribuye ahorro a retirar opciones del helper. Si alguna cabecera exige configuración previa, conservar su arranque manual y descontar su bloque.

## 2. Una construcción local de respuestas JSON-RPC de éxito

En `tests/integration/test_mcp.js` el cliente real recibe respuestas de un sustituto de `fetch`. Las ramas deciden el método, inspeccionan argumentos y cabeceras y controlan el instante de resolución. El patrón de respuesta se repite incluso en dos funciones locales `reply` en 389 y 501.

Extraer dentro del fichero `rpcResult(body, makeResult)`. Devuelve el objeto con `ok`, estado 200 y un método `json` asíncrono que lee `body.id` y construye `result` al invocar el productor. Así se conservan el momento de lectura y la creación de objetos por llamada. Usar el mismo constructor en las dos funciones locales manteniendo su resultado ya calculado. El escenario conserva el contenido, incluido `isError: true`, que viaja dentro de un resultado válido.

| Retornos actuales | Estructura retirada | Sustitución |
|---|---:|---:|
| 16–28, 31–55, 59–70, 74–85, 228–240, 243–253, 1202–1215 y 1271–1284 | 8 × 10 | 8 × 2 |
| 164–172 y 1218–1222 | 9 + 5 | 2 × 1 |
| 389, 501, 1224 y 1286 | 4 × 1 | 4 × 1 |

La primera fila sustituye siete líneas de apertura y tres de cierre por la apertura y el cierre de la llamada, conservando el interior del resultado. Total de **98 líneas retiradas** y 22 de llamadas. Reservar diez para la definición local, con separación y campos en líneas distintas, y hasta diez más si se divide la llamada en cada uno de los diez retornos extensos. Neto de **56–66 líneas**.

Mantener independientes el error de protocolo en 87–95, la respuesta sin identificador en 219, el 503 en 221, el 404 en 255 y la autenticación en 495–507. Conservar la espera de la primera petición en 1270. Una respuesta automática para cualquier método podría enmascarar una petición inesperada. La utilidad solo construye el retorno elegido por cada rama y nunca genera las expectativas de las aserciones.

## 3. Registrar la limpieza al activar cada parche Python

En `tests/infrastructure/py/backend.py`, junto a `use_project` y `use_data_dir`, introducir `use_patch(test, patcher)`. Arranca el parche recibido y registra inmediatamente su método de parada con `test.addCleanup`. Se conserva el orden inverso de limpieza incluso si falla el resto de `setUp`. El módulo consumidor sigue eligiendo el símbolo, el sustituto y la duración por caso. Todos los ficheros candidatos ya importan de `backend`.

| Rutas en `tests/infrastructure/py/` | Primera línea de cada secuencia de tres |
|---|---|
| `backend.py` | 61, 74 |
| `test_login.py` | 26, 29 |
| `test_security.py` | 920, 1031, 1317 |
| `test_mcp_services.py` | 91, 201, 613 |
| `test_server_runs.py` | 45, 394, 2102 |
| `test_project_directories.py` | 21 |
| `test_acp.py` | 160, 322, 325, 1034, 1372 |
| `test_mail_mcp.py` | 192 |
| `test_run_command.py` | 248, 505, 650 |

Son 23 sitios estáticos, incluidos los que se ejecutan dentro de bucles. Sustituir 69 líneas por 23 llamadas y seis líneas comunes para firma, descripción, activación, registro y separación. Si se mantiene la asignación del parche en línea propia en los 23 sitios, se añaden otras 23 líneas. Neto de **17–40 líneas**. Se deja fuera `test_acp.py:1376–1378`, que consume el valor de arranque. Tampoco se cuentan limpiezas de procesos, gestores o temporales.

Conservar la restauración de `ZEROCHAT_DATA_DIR` antes de eliminar el directorio y de `PROJECT_DIR` al terminar el caso. No reutilizar parches entre pruebas. Evitar una clase base común que esconda qué modifica cada suite. Usar directamente `TestCase.enterContext` elevaría el mínimo necesario para esta vía a Python 3.11 frente al 3.10 declarado en `pyproject.toml:10`.

## Alternativas, equivalencia y migración

- **Un solo ejecutor o proceso compartido.** El ahorro aparente en lanzamiento trasladaría a cada prueba la restauración de módulos, variables y gestores globales. También se perdería el diagnóstico por fichero. Mantener el reparto actual y la prueba de empaquetado independiente.
- **Generar grupos por coincidencia de nombres o deducirlos de imports.** El grupo `turns` cruza módulos y niveles en `scripts/test-runner.mjs:21–27`. La carga dinámica y la precarga de plataforma impiden inferir toda la cobertura de una lista de dependencias. Mantener grupos y descubrimiento separados.
- **Eliminar casos por parecido textual o usar una simulación común a cliente y servidor.** Dos entradas parecidas pueden detectar fallos distintos. Mantener independientes los datos esperados, las pruebas HTTP, los bordes y los contratos estáticos. No introducir una dependencia de pruebas en producción.

Aplicar cada propuesta por separado, con reversión por fichero si cambia una observación. Antes de empezar, guardar el listado del runner por nivel y grupo, nombres de casos, omisiones por plataforma y resultado sin reintento. Comparar siempre sobre la misma plataforma y versiones.

| Paso | Piloto y extensión | Evidencia para continuar |
|---|---|---|
| 1 | Migrar primero `browser_mcp_tools.test.js` y `browser_generation.test.js`, luego el resto de la tabla y los cierres | Ejecutar navegador con concurrencia 1 y 2 sin `--retry`. Mismos nombres y configuraciones, historial listo antes de actuar, contextos cerrados incluso al provocar un fallo local en el callback. Confirmar que no se cierra Chromium mientras otro caso sigue activo. |
| 2 | Transformar primero descubrimiento y llamadas, después reconexión y respuestas tardías | Ejecutar el fichero y `npm run test:integration`. Comparar peticiones, identificadores, argumentos, cabeceras, cancelación, truncado, errores y qué respuesta concurrente prevalece. |
| 3 | Empezar por `test_login.py`, después los dos helpers de entorno y los demás consumidores | Ejecutar `npm run test:infrastructure` y la selección conjunta de CI en Windows y macOS. Comprobar restauración de entorno, reloj y gestores tras éxito y fallo de preparación, sin cambios de omisiones. |

Al consolidar, comparar de nuevo los 133 ficheros y la pertenencia a grupos, ejecutar los cinco niveles y comprobar que las mismas aserciones siguen detectando los fallos de los pilotos. Retirar cualquier fallo inducido antes de medir. Registrar por propuesta líneas eliminadas menos añadidas incluyendo helpers, número de sitios manuales restantes, fallos en primer intento y tiempo por nivel. Si la mejora requiere ocultar una precondición o relajar una aserción, conservar el caso explícito y recalcular.
