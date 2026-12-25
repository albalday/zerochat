# M123-T7 · 1. CSS y componentes visuales

## Resultado y perímetro

La primera intervención sería conservar la política de movimiento que ya aplica el navegador y retirar sus implementaciones locales ineficaces. Es la mayor reducción identificada y apenas requiere reconstruir estilos. Después conviene reunir las variantes de cada componente junto a su base y reservar las excepciones de tema para diferencias reales.

| Propuesta | Retirar | Añadir | Ahorro neto en líneas | Confianza en la equivalencia |
|---|---:|---:|---:|---|
| A. Política única de movimiento | 184 | 5 | 179 | Alta en CSS, condicionada al uso interno de la clase en JS |
| B. Un solo componente de preferencias laterales | 86 | 20 | 66 | Media por los empates de especificidad |
| C. Contraste oscuro por estado | 108 | 33 | 75 | Media por el orden de la cascada |
| D. Base de acciones compactas | 36 | 14 | 22 | Media por las clases combinadas |
| E. Estructura común de tablas y código | 52 | 35 | 17 | Alta para los bloques comunes |
| F. Una sola definición del modelo de caja | 28 | 0 | 28 | Alta en el documento principal |
| **Escenario conjunto** | **494** | **107** | **387** | **383 CSS y 4 JS** |

Es una estimación de código fuente sobre el árbol de trabajo con HEAD `687a2801`. No se ha aplicado el rediseño. Las líneas son físicas, con extremos incluidos, comentarios y blancos cuando se retira el tramo completo. Una línea sustituida cuenta en ambas columnas. Se presupone un selector por línea, una declaración por línea y cierre propio para cada bloque nuevo. Los recuentos de adiciones describen un diseño concreto, sin extrapolar al resto del árbol. Cada excepción que haya que conservar reduce el saldo en su coste real. No se infieren bytes comprimidos, latencia ni tiempo de renderizado de estas cifras.

El alcance incluye las reglas visuales transversales incluso cuando residen en hojas de diálogos o herramientas. En esas hojas solo se atribuyen aquí movimiento y modelo de caja. Se mantienen los productores de marcado, eventos y estados de formularios, diálogos y tarjetas. La única propuesta que alcanza JS retira un efecto privado de presentación. Quedan fuera persistencia, motor, proveedores, backend, contratos de datos y organización de pruebas.

## Qué se carga y qué depende de qué

El inventario se reproduce con `wc -lc css/*.css css/components/*.css`. Hay 16 hojas, 10 319 líneas y 225 997 bytes. Las nueve de componentes suman 9 077 líneas. `modals.css` y `tools.css` reúnen 4 357 de ellas, una medida del tamaño de los ficheros que por sí sola no indica duplicación. Hay 38 aperturas de `@media` al inicio de línea, 19 para anchos máximos de 640 px y seis para 768 px. Coincidir en el umbral tampoco implica que las reglas sean intercambiables.

| Tramo | Responsabilidad y flujo |
|---|---|
| Entrada y distribución | `zerochat.html:7,30-43` arranca en oscuro y enlaza 14 hojas en orden de cascada. `sw.js:11-27` incluye también las dos hojas de los visores en la precaché. Se conserva la carga estática sin compilación. |
| Fundamentos | `css/tokens.css:115-127,132-234` fija geometría, paleta oscura, tintes derivados y margen móvil. `css/base.css:4-13,48-75,120-141,146-174` gobierna normalización, visibilidad, foco, movimiento, accesibilidad y bases de botones. |
| Geometría viva | `js/ui-shell.js:19-40` mide altura y barra de desplazamiento. `css/layout.css:4-37` descuenta la barra del margen derecho del historial. `css/components/composer.css:1-16` respeta el mismo margen y las zonas seguras. El teclado, el zoom y las barras flotantes impiden sustituir ambas fórmulas por un único relleno fijo. |
| Estado y componentes | `js/app.js:262-263,788` enlaza las preferencias. `js/ui-settings.js:38-40` cambia el atributo de la raíz y marca la opción activa. `js/ui-sidebar.js:42-71` alterna clases de panel. Cabecera, lateral, mensajes, Markdown, compositor, modales, herramientas y depuración consumen esos estados o los de sus vistas. `css/theme-overrides.css` se aplica después. |
| Iconografía | El sprite de `zerochat.html:49-64` contiene, entre otros, los símbolos usados en la barra lateral. `js/icons.js:18-77,89-100` produce SVG dinámico con título escapado. `css/components/icons.css:5-38` establece trazo, interacción y giro. |
| Otros medios y documentos | `css/print.css:4-71` libera la altura y oculta controles en papel. `js/text-view.js:204-220` y `js/diff-view.js:62-69` copian el tema y enlazan tokens y estilos de visor en otro documento. El segundo añade diferencias. Ninguno recibe el reset de la página principal. |

La complejidad esencial está en representar estados simultáneos, conservar foco y semántica, alinear contenido largo, adaptarse al dispositivo y mantener documentos autónomos. La accidental aparece cuando dos hojas compiten por un mismo estado, cuando un efecto tiene productores sin efecto visible o cuando se replica una decisión ya universal. Las propuestas siguientes conservan los nombres que consume JS. En las referencias abreviadas de componentes, el directorio es `css/components/`.

## A. Conservar el movimiento efectivo

`css/base.css:120-126` impone con prioridad importante movimiento nulo a elementos y a sus pseudoelementos antes y después. El giro de `icons.css:26-38` también es importante y gana por especificidad. Lo usan, por ejemplo, `js/ui-conversation.js:538,551` y `js/ui-models.js:26`. Retirar el bloqueo global reactivaría muchos efectos y cambiaría la interfaz. Mantenerlo permite eliminar las declaraciones ordinarias y 11 de los 12 bloques de fotogramas.

Para reproducir el inventario, localizar `transition:`, `animation:`, `animation-delay:` y `@keyframes` en las hojas. Descartar las declaraciones importantes, reservar `css/theme-overrides.css:29` para B y contar hasta el fin de cada declaración, incluido `sidebar.css:21-23`. Quedan 98 declaraciones ordinarias. Sumar los fotogramas asociados, las reglas vacías y los comentarios indicados, contando cada línea una vez.

| Archivo | Líneas retiradas | Localización de los tramos adicionales o singulares |
|---|---:|---|
| `css/base.css`, `css/tokens.css`, `css/layout.css` | 23 + 2 + 2 | Base 98-119 y 173, tokens 80-81, layout 51 y 108 |
| `composer.css` | 29 | 745, 748, 831-834, 971-974 |
| `debug.css`, `header.css`, `icons.css` | 20 + 2 + 1 | Debug 41-50 y 122-125, cabecera 87 y 105, iconos 23 |
| `markdown.css` | 19 | 364, 482-484, 491-493 y 500-503 |
| `messages.css` | 24 | 14, 17-20, 379-382, 407-408, 412 y 706-708 |
| `modals.css` | 20 | 439-441, 579-581 y 2158-2161 |
| `sidebar.css`, `tools.css` | 17 + 18 | Lateral 20-23, herramientas 539-542 |

De las 177 líneas CSS salen dos sustituciones. Conservar el flex del indicador en `composer.css:745` y el color del icono en `markdown.css:364`. Mantener la opacidad reducida de `messages.css:410-415`, la alternativa de desbordamiento de 331-333, los giros estáticos de desplegables y el destello de `header.css:101-106`. El token de transición se retira al desaparecer su último uso.

En `js/ui-conversation.js:425-431,494,520`, quitar el parámetro privado `isNew`, el bloque 427-430 y el argumento correspondiente en las dos llamadas. Son siete líneas retiradas y tres repuestas. La clase `is-new-message` solo alimenta la regla anulada. Un evento de un descendiente podría propagarse al contenedor, pero el manejador solo quita esa clase. Conservar el orden de inserción y desplazamiento y la opción `force`. Si se decide conservar esa marca para consumidores externos, el saldo queda en 175 líneas y permanece el listener.

## B. Dar a la barra lateral la propiedad de las preferencias

`zerochat.html:177-202` usa `lang-switcher-group` y `theme-switcher-group` como identificadores. Las clases buscadas en `css/theme-overrides.css:4-13` no coinciden. El grupo real es `sidebar-choice-toggle-group`. La comprobación textual de `tests/architecture/test_style_hygiene.js:84-94` reconoce el nombre aunque cambie el tipo de selector. Los botones sí coinciden con ambas hojas.

- Retirar `css/theme-overrides.css:1-54` y completar `sidebar.css:217-268`. Añadir cuatro declaraciones y un comentario. Conservar la separación de 0,4 rem, el fondo de puntero `--overlay-hover` y los colores de borde activo claro y oscuro, incluso con borde de estilo nulo. La base lateral ya fija el peso 600. El fondo activo lateral debe seguir ganando al de puntero, con sombra distinta por tema. Saldo de 49 líneas.
- En `sidebar.css:117-137,184-197` extraer las diez declaraciones coincidentes de disposición, tamaño, fondo, radio, color y tipografía, descontado el modelo de caja de F. Dos selectores, diez declaraciones y cierre sustituyen veinte líneas. Conservar rellenos separados y los atributos visuales de los elementos interactivos. Saldo de siete.
- En 149-157 y 199-207 añadir el segundo selector a la primera regla y retirar la segunda. En 169-173 y 209-214 compartir flexibilidad, recorte y elipsis añadiendo otro selector. Mantener el espacio sin salto explícito en la variante de elección. Saldo de ocho y dos líneas respectivamente.

La comprobación clave es pasar el puntero sobre la opción elegida y la inactiva en ambos temas e idiomas. El atributo del botón oscuro de `zerochat.html:198` también existe cuando la raíz está en claro. Hay que conservar los selectores de descendencia y la lógica que marca la opción.

## C. Expresar dos políticas de contraste en la última hoja

En `css/theme-overrides.css:161-230,236-244,250-268,290-299` hay 23 reglas con 25 selectores. Diecisiete selectores reciben `--text-secondary` y ocho reciben `--text-main` al pasar el puntero. Sustituir estos tramos por dos listas con el prefijo oscuro individual, primero reposo y después puntero. El coste es de 25 líneas de selectores, dos declaraciones, dos cierres y cuatro líneas de separación y comentarios. Se eliminan 21 declaraciones repetidas. Parte del ahorro físico procede de la documentación local repetida.

Mantener en su sitio las excepciones de chevron, campos de formulario y enlace de bienvenida al pasar el puntero. Conservar el selector compuesto de estado inactivo de depuración. Evitar una única función `:is()` con alternativas de distinta especificidad. Podría elevar el peso de todos los miembros al del más específico. Comparar especialmente `messages.css:278-305` para borrar, copiado y carga, y `composer.css:787-805` para envío deshabilitado. Si un empate cambia el resultado, conservar el subgrupo en su posición original y descontar la regla adicional. B y C no comparten líneas.

## D. Una base para las acciones compactas

Ampliar el patrón de `css/base.css:146-174` con una regla independiente para siete selectores. Los seis bloques siguientes tienen exactamente seis declaraciones comunes.

| Origen | Selectores |
|---|---|
| `composer.css:267-279,1343-1356` | `.plan-item-remove`, `.btn-profile-item-action` |
| `messages.css:254-267,683-698` | `.btn-msg-action`, `.server-run-toggle-btn` |
| `sidebar.css:334-350,700-713` | `.btn-sidebar-icon`, `.btn-sidebar-close`, `.btn-chat-menu` |

Compartir presentación flex en línea, alineación y justificación centradas, fondo transparente, texto atenuado y cursor de puntero. Retirar 6 × 6 líneas y añadir 7 + 6 + 1. Conservar dimensiones, borde, relleno, radio, reducción flex y estados por variante. El enlace de `zerochat.html:116` y el botón con dos clases de la línea 104 explican por qué se conservan ambos selectores sin exigir un tipo de elemento. Las acciones dinámicas se crean en `js/ui-composer.js:367`, `js/ui-profiles.js:280`, `js/ui-conversation.js:42,765` y `js/ui-sidebar.js:121`. No se cambia ninguno de esos productores.

El riesgo está en adelantar el fondo abreviado y el color respecto de otras clases del mismo nodo. Revisar foco, menú expandido, eliminación, estados de espera y ancho móvil. Si se deja el fondo local, el ahorro baja en cinco líneas.

## E. Tratar tabla y bloque de código como variantes visuales

`js/markdown.js:177,586,761-776` genera y localiza contenedores distintos. Mantener esas clases y el comportamiento de copiar, exportar y previsualizar. En `markdown.css` compartir las siguientes partes mediante listas antes de las variantes.

| Tramos | Operación tras A y F | Retirar → añadir |
|---|---|---:|
| 4-13 y 191-202 | Compartir ancho, máximo, margen, radio, sombra y recorte | 12 → 9 |
| 15-27 y 204-217 | Compartir flex, justificación, alineación, fondo, tamaño de letra, color y máximo | 14 → 10 |
| 44-48 y 225-229 | Añadir el selector de acciones de código al grupo de tabla | 5 → 1 |
| 50-63 y 231-244 | Compartir ocho declaraciones de las cuatro acciones y mantener tamaño de letra y relleno propios | 16 → 13 |
| 65-69 y 257-261 | Añadir los dos selectores de puntero de código a la regla de tabla | 5 → 2 |

Conservar la fuente monoespaciada, el ancho mínimo y los bordes específicos de código. Mantener 246-255 después de las variantes y el éxito de copia de 263-267 después del puntero. Quedan fuera los botones de fichero de 269-289 y las tarjetas desde 310. Verificar una tabla ancha y código sin espacios a ambos lados del umbral móvil, incluido el estado copiado con el ratón encima.

## F. Hacer efectivo el reset común

`css/base.css:4-8` ya fija `border-box` para todos los elementos. Las 28 declaraciones de `box-sizing` en componentes repiten ese valor sobre elementos, sin un valor alternativo intermedio. Retirarlas sin sustitución. El inventario se obtiene con `rg -n 'box-sizing:' css`.

| Hoja de componentes | Líneas |
|---|---|
| `markdown.css` | 26, 144, 161, 177, 201, 216, 298, 313, 321, 378, 676, 702, 713 |
| `debug.css`, `tools.css`, `modals.css` | 138, 342, 428 en depuración · 1522 en herramientas · 77, 152, 1059 en modales |
| `messages.css`, `sidebar.css`, `composer.css` | 486, 544 en mensajes · 134, 196, 279, 862 en lateral · 688, 1157 en compositor |

La condición es que las hojas sigan cargándose con la base. Conservar `css/text-view.css:65,148` por la independencia del visor. Evitar extender la deducción a márgenes y rellenos nulos, que pueden corregir otras reglas más específicas.

## Alternativas y migración

Descarto introducir un procesador CSS o generar utilidades por combinación de propiedades. Añadiría una dependencia de compilación a la distribución estática de `docs/architecture.md` §1 y trasladaría decisiones a plantillas y cadenas JS. Tampoco agruparía todas las consultas de medios al final de las hojas, porque cambiaría su precedencia. Un único sprite para todo SVG dejaría sin símbolos locales a los botones de `js/text-view.js:42`. Mantener el catálogo y el sprite evita exigir inicialización adicional o copiar símbolos a cada pestaña. No se contabiliza un ahorro hipotético por estas vías.

1. Registrar el estado previo con datos fijos, fuentes y zoom iguales. Comparar estilos calculados, rectángulos, desbordamiento y capturas por estado. Incluir claro y oscuro, español e inglés, teclado y puntero, pantalla táctil, 640/641 y 768/769 px, escritorio, teclado virtual, impresión y visores independientes.
2. Empezar por F y después A. Verificar que se mantiene el giro de carga, que no aparecen efectos nuevos y que mensaje nuevo, historial y transmisión conservan desplazamiento y visibilidad. Comparar la opacidad con movimiento reducido. Revisar también el cierre de avisos y la presentación de autorizaciones. Retirar el token al final del cambio conjunto de movimiento.
3. Aplicar B y C por separado. Comparar colores, fondos, bordes y sombras en reposo y estados combinados. Repetir con cambio de tema en caliente. Preservar el foco visible, `hidden` y los nombres accesibles.
4. Incorporar D por familia y E por bloque. Probar acciones reales y contenido largo. Mantener el orden de enlaces y la precaché. Para una implementación futura corresponden `npm run test:architecture` y `npm run test:browser`, junto con la comparación visual de los estados indicados. Las comprobaciones de higiene y sprite por sí solas no demuestran equivalencia de la cascada.
5. Aceptar cada paso si conserva el resultado observable. Ante una diferencia, devolver la regla afectada a su posición y recalcular el saldo del paso con el diff, sin compensarla mediante mayor especificidad global. Cada propuesta se puede revertir por separado. Los importes de B y E ya excluyen las declaraciones contabilizadas en A y F.

Esta auditoría es estática. La equivalencia de píxeles y el ahorro final quedan pendientes de la implementación. La referencia a `docs/audit.md` en las normas apunta a un documento eliminado en el árbol de trabajo y se ha respetado esa eliminación.
