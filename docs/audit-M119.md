# M119 · Evaluación de calidad de Run Mode

## Alcance y validación

Revisión de `py/run_mode/{state,launcher,rpc}.py` en `9dd7c576`, comparada con `2e0802be`. Los cuatro fallos reproducidos proceden del antiguo `state.py`. La separación mejora la cohesión y mantiene la dirección de las dependencias. Recomiendo conservar los tres módulos y priorizar la integridad de la fila de ejecución.

El árbol estaba limpio. Pasaron `npm run lint` y `npm test` con 532 pruebas de Node y 392 de Python superadas. Se omitieron tres específicas de Windows en Linux. Las comprobaciones de `zerochat.py`, ambos módulos de sandbox, `js/vendor/` y `sitemap.xml` pasaron. El catálogo `services/manifest.json` coincide con el generado en una copia temporal.

## Calidad por módulo

- **state.py** centraliza progreso, consumo y resultado bajo el cerrojo de sesión. El cerrojo protege la memoria de un proceso. La integridad entre procesos depende de las operaciones de SQLite. La finalización por límite duplica parte de `_finish`.
- **launcher.py** distingue el seguimiento del proceso ZeroChat de la supervisión interna de Node. Comprueba la huella de arranque del PID y espera la salida sin sondeo. La reconciliación es el punto más delicado porque actúa sobre una lectura anterior.
- **rpc.py** agrupa los métodos por destinatario y deja las transiciones en la sesión. La selección de rama RAG procede de la sesión. El despacho necesita cubrir una entrada inválida adicional.

## Hallazgos

| ID | Prioridad | Área | Archivos | Hallazgo |
|---|---|---|---|---|
| F-01 | Alta | Estabilidad | launcher.py, storage/db.py | Un latido puede sobrescribir una respuesta terminada |
| F-02 | Alta | Estabilidad | state.py, launcher.py, storage/db.py | La limpieza puede borrar la siguiente ejecución |
| F-03 | Media | Estabilidad | state.py | Un fallo de escritura deja una sesión terminada sin señal |
| F-04 | Media | Estabilidad | rpc.py | Un identificador no ASCII provoca TypeError |

Las pruebas dirigidas usaron el backend compilado con almacenamiento temporal. Se intercalaron operaciones de forma determinista para verificar sus efectos. La frecuencia en producción se desconoce.

### F-01 · Reconciliación

En `launcher.py:122–141`, tras leer la fila en marcha, simulé que el trabajador guardaba `completed` con respuesta y salía antes de terminar la comprobación del PID. El latido escribió `error` y dejó `result_text` a null. El upsert de `storage/db.py:1186–1232` reemplaza la fila por conversación. Afecta al contrato de conservación de resultados de `py/README.md` §7.

Actualizar únicamente los campos de interrupción si coinciden conversación, run_id y estado running en una sola sentencia. Si no se actualiza ninguna fila, releer para construir el latido. En infraestructura, intercalar el final del trabajador y comprobar tanto la respuesta del latido como la fila persistida.

### F-02 · Borrado

En `state.py:88–110`, inserté una ejecución nueva entre la lectura de la antigua y su descarte. La fila nueva desapareció. El borrado en `storage/db.py:1264` solo compara la conversación. `launcher.py:364–368` comparte ese patrón al cancelar. Se incumple la garantía de `discard_unstarted_run` de borrar únicamente su propia ejecución y el criterio de integridad de AGENTS.md §4.

Condicionar el DELETE al run_id observado en ambas rutas. Conservar el borrado por conversación donde se elimina la conversación completa. Probar en infraestructura la sustitución de la fila antes del borrado y el caso ordinario.

### F-03 · Finalización

Al forzar `sqlite3.OperationalError` al guardar en `state.py:316–339`, `complete` dejó el estado en memoria en completed, la fila en running y el evento finished sin activar. El segundo intento devolvió False. Esto rompe la coordinación con el supervisor descrita en `py/README.md` §7. La misma secuencia se repite en `reach_limit`.

Unificar ambas rutas. Si se acepta el resultado en memoria, garantizar el aviso al supervisor incluso al fallar SQLite y comunicar el fallo de persistencia explícitamente. Probar en infraestructura el evento, el resultado único y el error de guardado para ambos caminos.

### F-04 · Validación RPC

Con sesión activa, `dispatch_run` en `rpc.py:212–214` lanzó TypeError al recibir un run_id con una vocal acentuada. La comparación de cadenas exige ASCII. La entrada debería seguir la respuesta INVALID_PARAMS existente según AGENTS.md §2 y §3.

Validar el formato antes de comparar y ampliar la prueba de identificador inválido en infraestructura. Comprobar que la sesión queda intacta.

## Tareas candidatas para discusión

1. Corregir la reconciliación con actualización condicional y prueba de resultado concurrente (F-01).
2. Proteger los borrados de descarte y cancelación con la identidad de ejecución (F-02).
3. Unificar la finalización y verificar el comportamiento ante errores de SQLite (F-03).
4. Completar la validación del identificador RPC y su prueba (F-04).

No se prevén cambios de interfaz ni de ayuda para estas correcciones.
