# Auditoría de ZeroChat 11.59.0 · 21 de diciembre de 2026

## Resumen y línea base

Revisión de la rama dev en `95ba001e`, con árbol limpio al inicio. Priorizaría dos correcciones en el explorador. Una operación puede afectar a otro fichero por cómo se interpreta su nombre o porque el editor sigue abierto al cambiar de proyecto. Ambas pueden ocurrir durante el uso normal.

- `npm run lint` pasó con Ruff y Pyright. `npm test` pasó con 530 pruebas JS y 388 de Python. Se omitieron tres de Windows (inicio de sesión, Job Object y rutas PowerShell). El primer intento restringido falló al acceder a la caché de uv y quedó bloqueado en las pruebas. Se repitió completo con acceso local y se detuvo el intento inicial.
- Después de las pruebas, `npm run build` y `npm run build:sitemap` en una copia temporal de HEAD produjeron resultados idénticos para `zerochat.py`, `services/manifest.json`, `skills/zerochat/manifest.json`, `py/tools/sandbox_script.py`, `js/sandbox-node-script.js`, `js/vendor/` y `sitemap.xml`.
- Alcance de sistema completo mediante la suite y revisión manual selectiva. En HTML, CSS, inserción DOM, traducciones, dependencias y código sin uso se aprovecharon los controles de arquitectura. En JS y Python se revisaron especialmente proyecto, persistencia, RAG, permisos, sesión del runner, comandos, red, instrucciones y skills. También se revisaron servicios MCP, generación y sincronización de pruebas.
- Se contrastaron los casos con la arquitectura, las decisiones del proyecto y los contratos de los módulos. Se excluyeron ataques complejos, cambios de estilo y rediseños. No se probaron proveedores reales, cuentas de correo ni Windows. Los casos con simulaciones se indican expresamente.

## Hallazgos

| ID | Prioridad | Área | Archivos principales | Efecto |
|---|---|---|---|---|
| F-01 | Alta | Estabilidad | py/tools/project_files.py, py/security/context.py | Borrar un nombre con espacios puede borrar otro fichero |
| F-02 | Alta | Seguridad | js/ui-project-panel.js, js/mcp.js | Una pestaña de edición puede escribir en otro proyecto |
| F-03 | Media | Estabilidad | services/mail/mail_mcp_server.py | El correo oculta rechazos parciales |
| F-04 | Media | Estabilidad | js/storage.js | Una lista antigua elimina chats locales recién sincronizados |
| F-05 | Media | Estabilidad | py/tools/project_files.py | Dos guardados con la misma versión pueden tener éxito |
| F-06 | Media | Estabilidad | js/ui-project-panel.js, py/tools/project_files.py | Una descarga puede mezclar dos versiones |
| F-07 | Baja | Pruebas | tests/browser/browser_files.test.js | Una espera fija puede ocultar un fallo de navegación |

## Evidencia y correcciones

### F-01 · El nombre confirmado debe identificar exactamente la entrada

**Reproducido en Linux.** Creé dos ficheros, `a` y ` a` (espacio inicial). Al llamar a `delete_project_entry` con `path=" a"`, devolvió `{'deleted': 'a'}`. Solo quedó el del espacio. El listado conserva los nombres, pero el borrado obtiene el nombre mediante `normalize_directory_path`, que recorta espacios y convierte barras inversas. La lectura también recorta la ruta. Véanse `py/tools/project_files.py:55-78,172-195` y `py/security/context.py:80-91,115-122`.

**Contrato y prueba.** El explorador de `js/README.md` §1 debe operar sobre lo confirmado. En la frontera de `files/*`, conservar literalmente los componentes o rechazar antes de actuar los nombres que la normalización transforma. Mantener el confinamiento y el borrado del enlace en sí. En infraestructura, listar, leer, escribir y borrar con ambas entradas presentes, comprobando el contenido de la vecina. Incluir espacios finales y barra inversa literal en POSIX.

### F-02 · El editor pierde la referencia al proyecto de origen

**Detectado por lectura.** Abrir `README.md` en A, dejar su editor abierto, cambiar la pestaña principal a B y guardar. Si B tiene el mismo fichero inicial, por ejemplo tras copiar una plantilla, el hash coincide y B recibe el cambio. Descargar tampoco exige hash. El editor conserva ruta relativa y hash en `js/ui-project-panel.js:592-613`. Cada petición toma el proyecto activo en ese momento (`js/mcp.js:116-118,222,1150-1163`). El servidor verifica el contenido dentro del proyecto recibido.

**Contrato y prueba.** Según `docs/architecture.md` §2.2 la sesión corresponde al proyecto. Capturar servidor y carpeta al abrir y comprobarlos antes de recargar, guardar o descargar cada página. Conservar el borrador si cambian. Existe un precedente en `js/ui-skills.js:150-154`. En navegador, usar A y B con contenido idéntico y comprobar que el editor de A no envía la escritura a B.

### F-03 · Un destinatario rechazado figura como atendido

**Reproducido con SMTP simulado.** El destinatario principal fue aceptado y el de copia rechazado con código 550. Ambas ramas SMTP descartan el diccionario de rechazos devuelto por `send_message`. La respuesta indicó `sent: true`, incluyó la copia y omitió el rechazo. Además se ejecuta la limpieza normal de adjuntos (`services/mail/mail_mcp_server.py:373-380,550-572`).

**Contrato y prueba.** Aplicar la gestión explícita de errores de AGENTS.md §2. Comunicar el éxito parcial con las direcciones rechazadas y sus códigos. Evitar el reenvío automático a quienes ya recibieron el mensaje y conservar adjuntos para reintentar solo los rechazos. Probar en infraestructura aceptación total, parcial y rechazo total con SMTP_SSL y STARTTLS simulados.

### F-04 · La reconciliación confunde una creación reciente con un borrado remoto

**Reproducido con fake-indexeddb y RPC simulado.** Retuve la respuesta vacía de `getConversationsList()`, guardé y sincronicé un chat con un mensaje y liberé la respuesta anterior. La lista local pasó de un chat a cero. En `js/storage.js:587-610` se lee IndexedDB después de recibir la lista y se purgan todos los registros sincronizados ausentes. El chat sigue en el servidor y puede recuperarse en la siguiente sincronización. Mientras tanto falta sin conexión.

**Contrato y prueba.** Según `js/README.md` §4, la copia local refleja los cambios del servidor. Limitar la purga a registros presentes al iniciar la consulta y cuya versión siga intacta al borrar. En unitarias, utilizar una promesa controlada para repetir la secuencia y comprobar también que un borrado remoto real sigue propagándose.

### F-05 · La comparación del hash y la sustitución pueden intercalarse

**Reproducido con dos hilos.** Con el mismo hash inicial y textos distintos, sincronicé ambos hilos mediante una barrera justo antes de la escritura atómica. Ambos recibieron un hash de éxito. Solo quedó una edición. El servidor atiende en paralelo (`py/server/handler.py:611`). En `py/tools/project_files.py:128-147` la comprobación queda separada de la sustitución. También afecta al editor de skills, que comparte la función.

**Contrato y prueba.** El editor promete detectar conflictos según `js/README.md` §1. Para un servidor personal basta un bloqueo compartido que cubra la relectura, la comparación y la escritura de estos editores. No cubre programas externos. En infraestructura, coordinar dos guardados con eventos y verificar un éxito, un conflicto y el contenido del ganador.

### F-06 · Descarga inconsistente de ficheros que cambian

**Reproducido en el backend.** Descargué la primera página de un fichero de 1 MiB de letras A, lo sustituí por otro igual de letras B y pedí la segunda página. Ambas peticiones tuvieron éxito. El cliente concatena las páginas en un único Blob y también acepta como final una página sin avance aunque falte contenido (`py/tools/project_files.py:150-170`, `js/ui-project-panel.js:477-491`). Puede ocurrir con informes regenerados durante la descarga.

**Contrato y prueba.** Aplicar la integridad de datos de AGENTS.md §4. Devolver una versión sencilla obtenida del descriptor abierto (identidad, tamaño y fecha de modificación en nanosegundos), comprobarla en las páginas siguientes y cancelar ante cambios o falta de progreso. En infraestructura, sustituir el fichero entre páginas conservando el tamaño. En JS, verificar que una página sin avance y sin fin no produce una descarga parcial.

### F-07 · La prueba puede terminar antes de procesar la respuesta lenta

**Detectado por lectura.** En `tests/browser/browser_files.test.js:126-145` se libera la carpeta lenta y se esperan 50 ms antes de comprobar que la rápida sigue visible. Si la respuesta tarda más, la aserción puede pasar antes de que se ejecute el código que pretende comprobar.

**Contrato y prueba.** Según `docs/audit.md` §3.5, esperar una señal del doble de transporte tras entregar la respuesta y completar el manejador. Ajustar la prueba existente y verificar que detecta la regresión al permitir que la respuesta antigua repinte la carpeta.

## Tareas candidatas para decidir

Cada fila propone un cambio independiente y acotado, con su prueba y un objetivo inferior a 300 líneas. Empezaría por las dos primeras.

| Orden | Cambio | Ayuda ES/EN si se aprueba |
|---|---|---|
| 1 | F-01 · Proteger los nombres literales en el explorador | Documentar solo si se restringen nombres |
| 2 | F-02 · Vincular el editor al servidor y proyecto originales | Explicar cómo volver al proyecto para guardar |
| 3 | F-03 · Distinguir envíos parciales y conservar adjuntos | Explicar el reintento selectivo |
| 4 | F-04 · Evitar purgar conversaciones creadas durante una consulta | Sin cambios |
| 5 | F-05 · Serializar la comprobación y el guardado del editor | Sin cambios |
| 6 | F-06 · Verificar la continuidad de las descargas | Indicar cuándo repetir la descarga |
| 7 | F-07 · Sincronizar la prueba de navegación por evento | Sin cambios |
