# Auditoría acotada de M116 y M117

## Alcance y línea base

Revisión de `72fcae87..15b52b62` en `dev`, versión 11.57.0. Incluye la restauración de permisos, las autorizaciones de sesión y las ofertas de reglas de M116, la simplificación de memoria y las instrucciones globales de M117 hasta T6. T7 sigue pendiente. El árbol estaba limpio.

`npm run lint` pasó sin errores ni avisos. `npm test` terminó correctamente con 530 pruebas de Node, incluidas las de navegador, y 382 de Python. La suite confirmó la correspondencia de `zerochat.py`, `py/tools/sandbox_script.py`, `js/sandbox-node-script.js`, `js/vendor/` y `sitemap.xml`. Una ejecución de `build-managed-services.mjs` en una copia temporal reprodujo exactamente `services/manifest.json`.

La ruta habitual de edición, los límites de escritura y la separación de instrucciones entre chats y agentes tienen cobertura. Las comprobaciones adicionales detectaron problemas de integridad al leer ficheros alterados fuera del editor y dos casos en los que los permisos de sesión requieren mayor precisión. Las referencias de línea corresponden a `15b52b62`.

## Hallazgos

| ID | Prioridad | Área | Archivos | Título |
|---|---|---|---|---|
| F-01 | Alta | Estabilidad | py/tools/instructions.py, py/server/rpc.py | Un fichero dañado impide iniciar y produce falsos fallos de guardado |
| F-02 | Alta | Estabilidad | py/tools/instructions.py | Lectura ilimitada y recorte silencioso |
| F-03 | Media | Seguridad | py/run_mode/state.py, py/security/controller.py | Una autorización de sesión con carpeta persiste |
| F-04 | Media | Seguridad | py/run_mode/state.py | Un lanzamiento fallido deja activo el permiso |
| F-05 | Media | Estabilidad | js/ui-settings.js, py/tools/instructions.py | Restablecer puede borrar una edición posterior |
| F-06 | Media | Pruebas | tests/infrastructure/py/test_storage.py, py/run_mode/run_file.py | Se perdió la prueba del límite del manual |
| F-07 | Baja | Arquitectura | py/tools/registry.py | El contrato de launch_agent describe el antiguo prompt de proyecto |

### F-01 · Fallo de lectura y escritura parcial

Reproducido con un directorio de datos temporal. Con un único byte inválido en UTF-8 en `learned-instructions.md`, `dispatch_local("initialize", …)` propagó `UnicodeDecodeError`. Después, una escritura válida de `global` con su hash correcto devolvió `-32602`, aunque el fichero ya contenía el nuevo texto. Un reintento con el hash anterior da conflicto. La lectura efectiva recorre todos los ficheros después de modificar el destino. También se usa al preparar perfiles CLI.

Evidencia en `py/tools/instructions.py:47–64, 83–100`, `py/server/rpc.py:129` y `py/run_mode/acp_run.py:223`. Afecta a la gestión de errores y al aprovechamiento de datos válidos de AGENTS.md §2.

Aislar cada lectura efectiva y usar el valor inicial del componente ilegible con diagnóstico acotado. Mantener el rechazo de enlaces y la lectura estricta en el editor. Preparar la respuesta de escritura evitando que otro fichero invalide un cambio confirmado. En infraestructura, comprobar inicialización, guardado, hash devuelto y contenido real con un hermano inválido.

### F-02 · El tope solo protege la escritura del editor

`py/tools/instructions.py:47–73` usa `read_bytes()`, decodifica el fichero completo y, para el editor, vuelve a codificarlo. En la lectura efectiva recorta después de cargarlo y mantiene el cerrojo durante la operación. Con 4097 caracteres ASCII en el fichero de memoria, el editor devolvió 4097 y el contexto recibió 4096 sin indicación de truncado. La prueba de `test_instructions.py` cubre el límite de escritura por RPC. El caso reproducido procede del disco.

AGENTS.md §4 y docs/audit.md §3.4 exigen límites verificables y aviso al truncar. Acotar la lectura binaria antes de decodificar, conservar el hash de los bytes originales para los contenidos admitidos y señalar el exceso. Impedir que el editor guarde una copia parcial como si estuviera completa. Probar en infraestructura N y N+1 desde disco para los tres ficheros, incluidos UTF-8 multibyte y CRLF.

### F-03 · Alcance de sesión incompatible con una regla de carpeta

En una base temporal, `apply_tool_decision` con `allow_session` y `directoryRule` añadió una regla que seguía presente tras `clear_session()`. En `py/security/controller.py:586–592, 627–644` se rechaza la carpeta con `allow_once`, pero con `allow_session` se descarta el alcance y se escribe la regla en SQLite. M116 llama ahora a esta ruta también en el proceso principal desde `py/run_mode/state.py:353–358`. La combinación ya era aceptada por el controlador. La tarjeta actual envía la carpeta con `allow_always` en `js/tool-cards.js:796`, lo que limita el problema a entradas inconsistentes.

M116-D2 y py/README.md §4 reservan la sesión a memoria. Rechazar la combinación incompatible antes de registrar la decisión. Probar tanto el reto interactivo como la reanudación, verificando el estado persistido después de limpiar la sesión.

### F-04 · La concesión precede al arranque del proceso

En `py/run_mode/state.py:353–358` el servidor principal registra el permiso antes de preparar el entorno, actualizar la conversación y ejecutar `Popen` en la línea 378. Si falla el arranque, otras conversaciones del proyecto conservan la concesión pese al error. Hallazgo por inspección del orden de operaciones. El hijo ya recibe la decisión en `ZEROCHAT_RUN_SECURITY`.

Por AGENTS.md §2 y §3, validar la decisión al recibirla y aplicar la concesión en el proceso principal al confirmar el lanzamiento. En infraestructura, simular un fallo de `Popen`, verificar que se conserva la política previa y mantener la prueba positiva de `test_server_runs.py:1686`.

### F-05 · Restablecimiento desde una pestaña desactualizada

En `js/ui-settings.js:291–294` se envía únicamente el indicador de restablecimiento. En `py/tools/instructions.py:80–90` se borra el fichero antes de entrar en la rama que compara versiones. Si A y B ven un formato personalizado y B guarda otra versión, A aún puede borrar esa versión con un clic. El comportamiento sigue el contrato de reset acordado en T4, que deja esta excepción al control de concurrencia de M117-D2.

Extender el contrato para que la vista conserve la versión del formato mostrado y la envíe al restablecer. Usar el hash de los bytes originales del servidor, pues el texto efectivo pierde espacios. Probar en infraestructura que el reset obsoleto devuelve conflicto y conserva la nueva versión, y que el vigente restaura el valor inicial.

### F-06 · Límite del manual sin prueba en el borde

El cambio en `tests/infrastructure/py/test_storage.py` retiró la única prueba N y N+1 de `MAX_PROJECT_PROMPT_LENGTH` junto con el campo del proyecto. El límite sigue vigente en `py/storage/db.py:1335–1343`, usado por `py/run_mode/run_file.py:237` y expuesto en `py/tools/registry.py:366`.

AGENTS.md §4 exige los dos bordes. Probar el manual en el analizador de run-files de `test_server_runs.py` con la constante real y caracteres ASCII para aislar el límite del tamaño total del run-file.

### F-07 · Descripción desactualizada para el modelo

`py/tools/registry.py:366` indica al controlador que `system_prompt` sustituye al prompt de sistema del proyecto. M117-D2 retiró esa capa. La descripción puede inducir al modelo a asumir que el manual sustituye las reglas del repositorio.

Describir el manual operativo y su combinación con el formato global. Actualizar el backend generado y ejecutar arquitectura. Los criterios de tests/README.md excluyen pruebas literales del texto.

## Tareas candidatas para discusión

1. Aislar las lecturas fallidas y garantizar respuestas coherentes al guardar (F-01).
2. Acotar las lecturas de disco y representar el exceso en el editor (F-02). Reflejar en la ayuda cómo recuperar el fichero.
3. Validar el alcance de las decisiones y confirmar los permisos de sesión al lanzar el proceso (F-03 y F-04).
4. Incorporar la versión del formato al restablecimiento y mostrar el conflicto en Ajustes (F-05). Actualizar el contrato RPC y la ayuda bilingüe.
5. Recuperar la cobertura del límite del manual en su consumidor actual (F-06).
6. Corregir la descripción publicada por la herramienta de lanzamiento (F-07).
