# 9. Auditoría de simplificación arquitectónica de ZeroChat

M123-T7 · 25 de diciembre de 2026 · ZeroChat 12.2.0 · `687a2801`

**Empezaría por las referencias del DOM y el movimiento en CSS.** Juntas podrían ahorrar 397 líneas. Las dos permiten comparar de forma directa el comportamiento anterior con el nuevo. La primera elimina un inventario manual y la segunda retira reglas que la cascada ya anula.

El escenario amplio reúne **1.069–1.386 líneas netas de producción y automatización** y **218–301 de pruebas**. Son 1.287–1.687 en conjunto. La evidencia disponible queda por debajo de la hipótesis inicial de 3.600–8.300 líneas de producción. Buscar esa cifra a toda costa pondría en riesgo capacidades que exigen implementaciones independientes, como el trabajo sin servidor y la ejecución sin navegador.

## Qué respalda cada cifra

Ocho agentes con el perfil `codex-astra` estudiaron en paralelo las áreas siguientes. Cada enlace lleva al análisis de los intervalos de código, el coste de sustitución, las alternativas y las comprobaciones necesarias. La tabla adopta un escenario común para comparar propuestas. Los ahorros son estimaciones de diseño pendientes de un diff real. Los rangos suman extremos y carecen de interpretación estadística.

| Área y análisis | Alcance que se suma | Retirar | Añadir | Neto | Prioridad |
|---|---|---:|---:|---:|---|
| [1. CSS](astra-01.md) | A–F, incluidos cuatro renglones netos de JS | 494 | 107 | 387 | Alta para movimiento y modelo de caja |
| [2. Interfaz](astra-02.md) | A, B y D–F | 620 | 274–315 | 305–346 | Alta para referencias del DOM |
| [3. Tarjetas](astra-03.md) | A–C, autorizaciones, imágenes y acciones MCP | 294 | 193–244 | 50–101 | Media, empezar por imágenes |
| [4. Persistencia](astra-04.md) | A–D y F, excluido el cursor compartido | 507 | 348–443 | 64–159 | Media, empezar por adjuntos |
| [5. Motor y proveedores](astra-05.md) | A–F, incluidas las opciones de riesgo alto | 292 | 142–190 | 102–150 | Alta para capacidades y estadísticas |
| [6. Backend](astra-06.md) | A–D, incluido el recorrido léxico | 827 | 584–666 | 161–243 | Media para el registro, baja para los permisos |
| [7. Contratos JS/Python](astra-07.md) | Alternativa a parte de 6A, fuera de la suma | — | — | — | Prototipo condicionado |
| **Subtotal sin pruebas** | | **3.034** | **1.648–1.965** | **1.069–1.386** | |
| [8. Pruebas](astra-08.md) | Preparación de páginas, respuestas y limpieza de parches | 382 | 81–164 | 218–301 | Alta para el ciclo de vida de Chromium |
| **Conjunto** | | **3.416** | **1.729–2.129** | **1.287–1.687** | |

La tabla mide el potencial de las superficies estudiadas. La decisión de implementar cada cambio depende del coste observado. En particular, los saldos de 3–14 líneas en 3C y 2–18 en 6D dejan poco margen para adaptadores. La adaptación de pruebas a cambios de producción y el coste de nuevas pruebas de equivalencia podrían reducir el saldo conjunto. En 8 solo se presupuesta la simplificación de las pruebas existentes.

## Decisiones que afectan a varias áreas

### Un registro o un generador para los contratos

El registro local de 6A sustituye `py/tools/registry.py:48–402`. La proyección de 7A consume las mismas cuatro definiciones RAG de las líneas 224–282. Sumar ambos ahorros duplicaría parte del trabajo. El escenario elige 6A porque reduce el riesgo de que se desalineen nombre y manejador y conserva el sistema de distribución actual.

Si mantener esquemas en dos lenguajes se convierte en el principal coste, comparar 7A con el registro ya simplificado. El ensayo de 7A elimina 82 líneas manuales sobre la base actual, pero aumenta cuatro bytes contando el generado. Su valor está en evitar seis transcripciones. El servidor debe conservar las decisiones de autorización. También hay que mantener la descripción específica de gráficos en ACP y verificar el catálogo efectivo en cada modo de ejecución.

### La propiedad del estado determina qué se puede compartir

- **Vista y ejecución.** Las imágenes de web y conocimiento admiten una figura común. La recuperación histórica depende de qué se guardó. Los comandos vivos, la espera y la reanudación requieren ciclos distintos. El intervalo de 3D y 3E llega a incluir crecimiento.
- **Datos y sincronización.** Compartir el recorrido de adjuntos y el interior de la transacción SQLite conserva consumidores autónomos. Una cabecera pendiente puede tener mensajes locales utilizables. Aplicar la misma regla de empate a perfiles y conversaciones cambiaría qué copia prevalece.
- **Protocolo y motor.** Las capacidades y estadísticas tienen entradas observables pequeñas. Cambiar a la vez el orden de las peticiones, la selección de contexto y la caché dificultaría atribuir una regresión. Conviene comparar cada adaptación con sus mensajes reales, incluidas firmas y evidencias visuales.
- **Sintaxis y permisos.** El dialecto de M123-T1 ya concentra las diferencias de shell. El siguiente ahorro posible proviene de compartir la mecánica del escáner. Exigir igualdad de tokens, contexto de comillas, sustituciones, rutas y decisiones antes de plantear un cambio en el controlador. Mantener separada la clasificación de subcomandos.

## Secuencia recomendada

| Orden | Cambio aislable | Ahorro estimado | Condición de aceptación |
|---|---|---:|---|
| 1 | 2A, derivar las referencias estables del marcado | 218 | Las 206 claves apuntan a los mismos nodos tras montar los diálogos. Las cuatro colecciones conservan contenido y orden. |
| 2 | 1A y 1F, retirar movimiento anulado y reglas redundantes de caja en cambios separados | 207 | Comparar estilos calculados y capturas en ambos temas, escritorio y móvil. Verificar el giro de carga y los estados de mensajes. |
| 3 | 5C y 5D, capacidades, catálogos y estadísticas | 53–66 | Mismos modelos y capacidades por proveedor, mismas estadísticas guardadas y mismo contenido enviado. |
| 4 | 8.1, preparación y cierre de páginas en 50 casos | 145–195 de pruebas | Mismos casos y aserciones. Verificar el cierre incluso ante un fallo durante el arranque. |

Los tres primeros pasos suman **478–491 líneas de producción**. El cuarto debe medirse por separado. Conviene ejecutar primero las comparaciones de interfaz con el arnés actual para disponer de una referencia estable. Después probaría 3B y 4A por separado y evaluaría 6A contra 7A. Pospondría la reescritura del escáner y la selección de contexto hasta medir cuánto mantenimiento evitan.

Para cada piloto, registrar líneas retiradas y añadidas, bytes, decisiones que pasan a tener una fuente única y ficheros que habría que editar para repetir un cambio reciente. Descartar el piloto si el ahorro depende de comprimir el formato, si exige otro estado sincronizado o si altera el resultado observable. Un cambio con ahorro pequeño puede justificarse por una decisión duplicada eliminada.

## Línea base y reproducibilidad

- **Volumen.** 202 ficheros mantenidos, 72.522 líneas físicas. JavaScript 36.909, Python 21.502, CSS 10.319, scripts 1.701, servicios 1.082 y entradas web 1.009. Las pruebas y utilidades suman 37.715 líneas en 144 ficheros. El punto 8 identifica dentro de ellos 133 suites. El escenario amplio equivale al 1,47–1,91 % del primer conjunto y al 0,58–0,80 % del segundo.
- **Método.** Sobre los ficheros de Git en `js/`, `py/`, `css/`, `scripts/`, `services/`, `tests/`, `zerochat.html` y `sw.js`, contar líneas con `len(path.read_bytes().splitlines())` para extensiones js, mjs, py, css, html, json y sh. Excluir `js/vendor/`, `js/sandbox-node-script.js`, `py/tools/sandbox_script.py` y `services/manifest.json`. El ejecutable generado de raíz queda fuera del perímetro.
- **Localidad.** Recorrer `git log --no-merges --name-only` desde la revisión indicada sobre JS, Python y CSS de sus tres directorios, con las mismas exclusiones y omitiendo además `py/core/version.py`. En los primeros 100 commits con al menos un fichero elegible, hasta `fcf45dbe` incluido, la mediana fue 2,5 ficheros. En 25 se tocaron seis o más y en 29 cambiaron JS y Python juntos. Ajustes y traducciones coincidieron nueve veces, Ajustes y arranque siete. Esta frecuencia orienta dónde medir el coste de editar. Por sí sola no demuestra duplicación.
- **Validación de la base.** Pasaron `npm run lint` y `npm test -- --concurrency=2`. Se superaron 535 casos JS y 399 de 402 casos Python, con tres omitidos por requerir Windows. El backend compilado por salida estándar y los manifiestos de servicios y skills regenerados en temporal coinciden con el árbol. La suite confirmó sandbox, librerías, licencias y sitemap. La equivalencia de los rediseños queda pendiente de sus prototipos.
- **Alcance documental.** Se consultó la norma de auditoría desde Git porque estaba borrada en la copia de trabajo. El estudio se limita al diagnóstico arquitectónico de los ocho ámbitos. Las propuestas quedan para revisión dentro de la tarea de auditoría, sin abrir hitos de implementación.
