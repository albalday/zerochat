# M123-T7 · 02 · Interfaz, formularios y diálogos

Auditoría sobre `687a2801`. La primera intervención que recomiendo es suprimir la traducción manual entre identificadores HTML y propiedades de `elements`. Las 206 parejas obedecen a la misma regla. La segunda es reducir las rutas de interacción del explorador de proyectos. Ambas permiten conservar los selectores y las llamadas de los consumidores.

## Resultado y método

| Propuesta | Retirada | Adición | Ahorro neto previsto | Incertidumbre |
|---|---:|---:|---:|---|
| A. Referencias declaradas en el DOM | 222 líneas | 4 | 218 líneas | Baja, sustitución especificada abajo |
| B. Exportación y depuración estáticas | 126 líneas | 108 | 18 líneas | Baja si se retiran los dos métodos de montaje |
| C. Texto inicial de diálogos desde i18n | 5.126 B | 0 B | 5.126 B, 0 líneas | Condicionado al momento de traducción |
| D. Un flujo de actualización por formulario de Ajustes | 125 líneas | 80–100 | 25–45 líneas | Media, depende del tratamiento de errores |
| E. Transiciones del explorador de proyectos | 128 líneas | 74–92 | 36–54 líneas | Media, depende del desglose de las acciones |
| F. Etiquetas y selección del aviso activo | 19 líneas | 8–11 | 8–11 líneas | Baja, dos llamadas y un selector |

**Escenario conjunto de producción** → 620 líneas retiradas menos 274–315 añadidas = **305–346 líneas netas**. C se mide aparte. Los extremos de D–F son presupuestos de implementación desglosados abajo, sin prototipo ejecutado. El total supone aplicar las seis decisiones con el formato indicado. La retirada cuenta el bloque sustituido completo y la adición vuelve a cargar cualquier parte conservada. En A y C hay ediciones dentro de líneas. En B se carga todo el HTML trasladado. Las marcas de A y los textos de C se editan sobre el resultado de B, sin descontar dos veces los mismos bytes.

Base reproducible con `wc -lc js/ui-*.js js/{app,rag-ui,debug,text-view}.js zerochat.html` en Bash. Los 19 módulos `ui-*`, cuatro módulos de apoyo y la página suman 11.422 líneas físicas y 587.529 bytes UTF-8. Es una envolvente de inspección que incluye código ajeno a las propuestas. Los intervalos son inclusivos, con comentarios y blancos. Se mide fuente mantenida, sin inferir transferencia comprimida, tiempo de carga ni consumo de memoria. Las pruebas y la documentación de una futura implementación quedan fuera del balance. Para contrastarlo, sumar retiradas menos adiciones en todos los archivos de producción afectados y comparar también sus bytes antes y después.

Se han consultado `AGENTS.md`, `docs/architecture.md` §1–2, `js/README.md` §1–5 y §11, `tests/README.md` y las decisiones de `.zerochat/log.md`. El árbol de trabajo tiene retirado `docs/audit.md`. Se respeta esa eliminación.

## Responsabilidad y recorrido

La interfaz conserva la intención local del usuario mientras cambian la conversación, el proyecto y la conexión. Decide qué mostrar, qué valor sigue en edición, cuándo pedir confirmación y a qué operación entregar la respuesta. El ámbito termina en las llamadas a los servicios existentes. Quedan fuera estilos y componentes visuales, tarjetas, almacenamiento y sincronización, ejecución y proveedores, servidor, formatos compartidos y organización de la suite.

| Tramo | Dependencias y flujo observado | Complejidad que debe sobrevivir |
|---|---|---|
| Arranque | `js/app.js:28–35,258–273,920–958` inicializa configuración, completa seis diálogos, resuelve referencias, suscribe, aplica configuración y monta controladores. `zerochat.html:630–749` contiene once elementos de diálogo, seis inicialmente vacíos. | Las referencias deben existir antes de cualquier consumidor. El panel de contexto en `zerochat.html:440` tiene rol de diálogo y ciclo propio. |
| Interacción durante el turno | `js/app.js:383–442,640–806,807–909` conecta compositor, histórico, sesión, ejecución, atención, proyecto y perfil con `ChatState` y `ChatConfig`. | Actualizar controles o el historial conserva el foco, borradores y modales abiertos. El refresco de preguntas espera al pintado. La supervisión de agentes sigue en modo lectura. |
| Ajustes y acceso | `js/ui-settings.js:16–32,382–483,492–529` coordina barra lateral, conexión, permisos, MCP y skills. `js/ui-connection.js:61–166` separa cargar, leer, conectar y autenticar. | Siete secciones, cuatro de aplicación directa y cuatro de proyecto, conjuntos distintos. Guardar valida conexión, guarda reglas y permiso global del proyecto, actualiza configuración y entorno y solicita conciliación. Conservar ese orden y los errores parciales. |
| Perfil | `js/ui-profiles.js:62–120,156–260,498–577,628–753` relaciona borrador, perfil seleccionado, capacidades y consulta. `js/ui-models.js:35–44,74–105,165–237` gestiona listas y operación local. | Cambiar de proveedor puede invalidar la consulta. Un perfil bloqueado, una clave pendiente de descifrar, una descarga y un modelo escrito a mano tienen reglas distintas. Probar y guardar son acciones independientes. |
| Proyecto | `js/ui-project.js:54–87,207–229` entrega datos y acciones a `js/ui-project-panel.js:404–467,531–567,654–829`. | Explorar destinos, cambiar o reubicar proyecto y operar sobre ficheros del proyecto activo requieren ámbitos distintos. |
| Cierre y avisos | `js/ui-shell.js:62–81` cubre clic exterior sin soporte nativo y visibilidad de claves. `js/ui-dialogs.js:48–166` presenta la cabeza de la cola de `js/state.js:470–513` y resuelve promesas. | Escape, cierre exterior, cierre explícito y cancelación de borrador pueden seguir caminos distintos. El aviso puede superponerse a otro modal y devolver texto, selección o casilla. |

La repetición evitable está en describir dos veces un control, construir de nuevo un documento fijo, duplicar traducciones, resolver varias veces la misma acción y repetir sus efectos finales. Las diferencias de autoridad, concurrencia y confirmación son esenciales.

## A. Hacer que el marcado identifique las referencias estables

En `js/app.js:35–255,259` medí 10.249 B. Al extraer las parejas con `(\w+): '([^']+)'`, hay 206 claves e identificadores únicos y cero diferencias al quitar cada guion y pasar la letra siguiente a mayúscula. Hay 123 identificadores literales en `zerochat.html`, 36 en `js/ui-settings.js:612–975`, 28 en `js/ui-profiles.js:324–363`, seis en `js/ui-transfer.js:131–191` y nueve en `js/debug.js:216–257`. Los cuatro restantes son los dos identificadores que recibe cada llamada a `profileChapter` en `js/ui-profiles.js:318–321,347,358`.

Marcar con `data-ref` únicamente esos nodos, incluidos el detalle y el resumen generados. Dentro de `cacheDomElements`, tras insertar los diálogos y antes de mostrar contenido externo, sustituir la asignación por este cálculo único.

```js
    elements = Object.fromEntries(Array.from(document.querySelectorAll('[data-ref]'), node => {
      const key = node.id.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      return [key, node];
    }));
```

Conservar las cuatro colecciones de `js/app.js:260–263` y las adaptaciones a conexión y MCP de 937–958. El fragmento ocupa 216 B con LF final. Son 202 marcas literales más dos en la plantilla compartida, a 9 B por espacio y atributo. **10.249 − 216 − 1.836 = 8.197 B netos** con esa escritura. Eliminar el registro también elimina sus comentarios agrupadores. Las referencias quedan junto al control que las proporciona.

Migrar por grupos comparando temporalmente el objeto previo y el nuevo en el navegador, incluida la identidad de cada nodo. Exigir 206 marcas expandidas, 206 claves únicas y las mismas cuatro colecciones en esta revisión. Retirar la comparación al terminar. Un identificador duplicado podría sobrescribir otro en `fromEntries`. Evitar registrar todos los nodos con `id`, incluidos el sprite y listas efímeras, o resolver propiedades con un `Proxy` en cada lectura. Actualizar la referencia a `ELEMENT_IDS` de `js/README.md:23` al implementar.

## B. Dejar el documento fijo en la página

Exportación y el interceptor de depuración devuelven plantillas sin interpolaciones. Trasladar sus cuerpos a las dos etiquetas vacías de `zerochat.html:718–719`. Conservar atributos, orden, IDs y botones. Seguir montando la lógica de exportación y la resolución del interceptor donde ya viven.

- Salen `js/ui-transfer.js:130–200` (71), `js/debug.js:215–264,327` (51), `js/app.js:271–272` (2) y las dos líneas originales de la página.
- Entran 61 y 42 líneas de contenido, cuatro de apertura y cierre y una de exportaciones de transferencia. Desaparecen dos escrituras de `innerHTML`. Al implementar, ajustar la lista cerrada de `tests/architecture/test_html_sinks.js:16–45` para dejar depuración en cuatro usos y retirar transferencia.

El único consumidor de esos dos `ensureDialogMarkup` encontrado en producción es el arranque. Su retirada afecta a la superficie UMD. Evaluar según M118-D4 si se consideran públicos. Si deben conservarse, dejar cada diálogo afectado en su módulo y excluir su ahorro (9 líneas por diálogo). Verificar inicio en frío, actualización de la PWA sin mezclar versiones (M98-D13), ausencia de nodos duplicados y apertura repetida.

Se descarta trasladar los seis por igual. Ajustes interpola iconos, perfiles genera capítulos y opciones desde `Defaults`, la prueba genera dos pasos y RAG incorpora topes e idiomas (`js/ui-settings.js:702,848–962`, `js/ui-profiles.js:318–359`, `js/ui-profile-test.js:114–136`, `js/rag-ui.js:383–463`). Fijarlos en HTML duplicaría decisiones o exigiría una segunda inicialización.

## C. Usar el diccionario como fuente del texto inicial

`js/app.js:590–607,920–933` aplica idioma tras crear los diálogos. `js/ui-settings.js:45–54` llama a `setLanguage` y `js/i18n.js:1073–1080,1114–1143` escribe el texto incluso en nodos vacíos. Conservar el atributo de traducción y quitar solo el texto de hojas estáticas que ya coincide con el español.

| Plantilla original en js/ | Hojas | Bytes de texto |
|---|---:|---:|
| ui-settings.js 612–975 | 63 | 3.489 |
| ui-profiles.js 324–363 | 29 | 875 |
| ui-profile-test.js 115–135 | 4 | 162 |
| ui-transfer.js 131–191 | 10 | 457 |
| debug.js 216–257 | 3 | 25 |
| rag-ui.js 384–462 | 11 | 118 |

Recuento sobre fuente con la expresión global siguiente. De 124 coincidencias se conservan para el cálculo las que tienen dos traducciones no vacías distintas de la clave y grupo 3 idéntico a `TRANSLATIONS[clave][0]`. Sumar `Buffer.byteLength` del grupo 3. Las otras cuatro requieren revisión y no se descuentan.

```text
<([a-z0-9]+)\b[^<>]*\sdata-i18n="([\w-]+)"[^<>]*>([^<>$\n]+)</\1>
```

Aplicar por plantilla cerrada, nunca al contenido visible durante el arranque. Conservar textos dinámicos, HTML traducido, atributos accesibles y valores de opciones. Comparar nombres accesibles, opciones seleccionadas y textos ES → EN → ES antes de la primera interacción. Si un consumidor lee un texto antes de traducir, conservarlo y descontar sus bytes del ahorro. Tras B, medir transferencia y depuración en la página. La pérdida de texto de respaldo si falla el arranque aconseja limitarlo a diálogos que ya dependen de JavaScript para abrirse.

## D. Separar carga, acción y presentación en Ajustes

`js/ui-settings.js:324–373,534–608` contiene 50 líneas de carga y presentación de notificaciones y 75 de eventos de notificaciones y secretos. La carga obtiene controles que el pintado vuelve a buscar. Guardar, quitar URL y quitar token repiten envío, presentación y confirmación. Alta y edición de secreto repiten solicitud de valor, escritura y repintado.

1. Resolver una vez en el montaje los controles fijos de 770–792. Compartir referencias entre lectura y presentación. Presupuestar 36–44 líneas para referencias, carga, estado desconectado, error y pintado. En error de lectura se vacían campos y se desactiva probar, conservando los marcadores de posición anteriores. Pasar simplemente un objeto vacío a la vista cambiaría esos marcadores.
2. En un clic delegado discriminar por el botón más próximo, con lista cerrada. Construir un único cambio parcial y aplicar la respuesta en un solo sitio. Reservar 24–30 líneas para selección, construcción, envío, prueba y errores. Guardar incluye `publicUrl` recortada incluso vacía, omite URL ntfy y token vacíos. Cada borrado envía exclusivamente su campo vacío. Probar conserva su bloqueo con liberación en `finally`.
3. Reservar 20–26 líneas para secretos. Resolver el nombre desde la fila o pedirlo al crear, recortar solo el nombre nuevo y compartir la petición de contraseña. El borrado sigue requiriendo confirmación independiente. Un solo repintado desde la respuesta. Mantener delegación porque se reconstruye la lista en 183–229. No guardar valores en atributos ni mostrarlos en errores nuevos (M75-D3).

Migrar primero notificaciones y después secretos. Comparar la secuencia de llamadas y las claves presentes en cada petición con datos ficticios. Cubrir cancelación en cada pregunta, valor con espacios, fallo y reintento. Conservar `composedPath()` de 497–501 para eventos cuyo control desaparece al repintar. Permisos sigue fuera de las cuatro secciones inmediatas. Restaurar reglas mantiene el borrador hasta guardar (M116-D1). Un serializador global de formularios perdería la distinción entre omitir, vaciar y dejar pendiente.

## E. Unificar las transiciones de Proyecto y Ficheros

En `js/ui-project-panel.js:699–826` el clic prueba nueve expresiones `closest` sucesivas (714–766). Los controles son botones en 210–258, 292–343 y 367–392. Reubicar y explorar inicializan la misma subvista en 715–728 y 768–781. Aplicar destino duplica la vuelta al resumen en 804–826.

| Sustitución | Líneas previstas | Comportamiento |
|---|---:|---|
| Escape y alternancia de los dos editores | 18–22 | Compartir la relación campo, indicador y foco. Escape consume el evento solo en el editor abierto. Seleccionar texto únicamente al editar ruta. |
| Identificación del botón y despacho local | 22–28 | Un `closest('button')` acotado al panel y lectura de `dataset`. Conservar prioridades, guardas de ocupado, ruta vacía de la raíz y bandera de carpeta. |
| Entrada al explorador y vuelta manual | 16–20 | Una entrada con origen opcional. Limpiar los mismos campos, renderizar y cargar el directorio actual. Volver limpia el origen. |
| Elección y fin asíncrono | 18–22 | Comparar el destino con el origen en reubicación y con el directorio activo en selección. Invocar la acción correspondiente con su firma y compartir la continuación. |

Mantener intactas las acciones finales de 827–829, los dos envíos de formulario de 688–698 y los atributos actuales. Preservar el control de secuencia de 184–191 y 443–467, incluida la invalidación al cerrar. No reiniciar el contador al entrar. Tras resolver, volver solo con resultado correcto, modal abierto y vista de exploración todavía activa. La selección normal y la reubicación conservan sus respectivas limpiezas.

Migrar primero la entrada y la salida, luego el despacho. Comparar clic en texto e icono, recientes, raíz, edición simultánea, destino idéntico, respuesta tardía y error. Se descarta fusionar las cargas de carpetas y ficheros. Estos últimos fijan servidor y proyecto, comprueban continuidad de descarga y requieren confirmación para borrar (`js/ui-project-panel.js:483–520,585–652`, M118-D1/D2).

## F. Reducir el trabajo de presentación de avisos

`js/ui-dialogs.js:57–60,68–81,118` restaura y aplica los mismos dos rótulos y serializa la cola completa para decidir si repinta. Colocar antes de la bifurcación de 52 una función local de 5–8 líneas que quite el atributo de traducción al personalizar y lo restablezca con su clave al volver al valor normal. Dos llamadas con los textos opcionales del aviso cubren también la cola vacía. Usar siempre `textContent`.

La línea restante observa solo `s.ui.notices[0]?.id`. El selector compara valores en `js/state.js:223–238`. Añadir al final o retirar otro aviso no cambia la cabeza y el propio render ya retorna para el mismo identificador (48–51). Conservar el render inicial, las suscripciones por promesa de 136–152 y el vaciado al cambiar de sesión (`js/state.js:314,428`). Si se admitiera editar en sitio el aviso activo habría que revisar este selector. No estimo mejora temporal.

Evitar una segunda cola privada o un gestor de cierre universal. Solo se deduplican alertas. Se conservan confirmaciones independientes, filtrado de identificadores ofrecidos, límites de 50 avisos y 50 elementos, casilla, contraseña, composición de texto, selección y recuperación de foco. Probar etiquetas personalizadas seguidas de normales, cambio de idioma, aviso sobre perfil y cambio de conversación con promesas pendientes.

## Migración y criterio de equivalencia

Cada letra se puede revertir de forma independiente, sin migrar configuración, conversaciones ni credenciales. Empezaría por A, seguiría con B y C por diálogo y después E, D y F por flujo. Mantendría UMD, distribución estática, una vinculación por montaje, `hidden` y la política cerrada de inserción HTML. La reducción solo se acepta si conserva los efectos observables.

| Comprobación para la implementación | Referencias existentes donde contrastarla |
|---|---|
| Inicio, traducción, foco y navegación móvil, cancelar con cambios y volver a conexión | `tests/browser/browser_startup.test.js`, `browser_settings_navigation.test.js`, `browser_connection.test.js` |
| Bloqueo, perfil nuevo, CLI, WebLLM, cambio de servidor con fusión o cancelación (M81-D1) | `tests/browser/browser_profiles_settings.test.js:94,310,370,455`, `tests/browser/browser_models.test.js` |
| Estado del explorador, ámbito del fichero y cierre durante una operación | `tests/browser/browser_files.test.js` y recorridos de E |
| Avisos apilados, lista filtrada, límites 50/51 y prompt durante refresco | `tests/unit/test_dialogs.js:8–60`, `tests/browser/browser_dialogs_notices.test.js:11,105`, `tests/browser/browser_run_mode.test.js:147–165` |
| Montaje único, traducciones y escrituras de HTML | `tests/architecture/test_ui_listeners.js`, `test_i18n_literals.js`, `test_html_sinks.js` |

Son puntos de partida para comparar antes y después. Los recorridos específicos de cada propuesta requieren comprobar cobertura al implementarla. No se presupone que los casos actuales los agoten.
