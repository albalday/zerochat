# Auditoría desde M111-T52 · 18 de diciembre de 2026

## Seguimiento

M111-T67 corrigió F-01, F-02 y F-03 con pruebas de regresión. El usuario confirmó que el comportamiento de los comandos `/` descrito en F-04 ya estaba asumido según M114-D1. Se conserva debajo el diagnóstico original.

## Alcance y línea base

ZeroChat 11.49.1 en `dev`. Comparación desde `b689a9b3`, padre de la planificación `86731ab2`, hasta `ea0d8d98` más los 17 archivos con cambios locales de M114. El rango abarca 60 archivos. Se revisaron el descubrimiento, los permisos, la edición y la persistencia de skills, la interfaz y el envío de comandos CLI.

Pasaron `git diff --check`, `npm run lint`, `npm test` y `npm run test:all`. La suite completa registró 527 pruebas Node correctas y 371 de Python, con 368 correctas y tres omitidas por plataforma (Windows). Los primeros intentos sufrieron restricciones de caché, subprocesos y Chromium. La repetición fuera del entorno restringido resolvió esos fallos.

Las comprobaciones de artefactos pasaron para `zerochat.py`, `services/manifest.json`, `py/tools/sandbox_script.py`, `js/sandbox-node-script.js`, `js/vendor/` y `sitemap.xml`. También se comparó el backend byte a byte con la salida de `build-backend.py --stdout`. No se regeneraron archivos en el árbol.

La suite cubre los permisos del editor, la revisión del archivo y los bordes del bloque de contexto. Recomiendo corregir los dos fallos reproducidos en M111 antes de publicar. Para M114 se comprobó el transporte con los ejecutables simulados de la suite. No se hicieron consultas reales a proveedores.

## Hallazgos

| ID | Prioridad | Área | Archivos | Hallazgo |
|---|---|---|---|---|
| F-01 | Alta | Arquitectura | `py/tools/skills.py`, `py/storage/db.py`, `js/config-store.js` | Ocultar un catálogo puede ocultar otro |
| F-02 | Alta | Estabilidad | `py/tools/skills.py`, `py/server/rpc.py` | Los metadatos opcionales pueden interrumpir todo el descubrimiento |
| F-03 | Media | Estabilidad | `py/tools/skills.py` | El escaneo acumula todas las carpetas antes de aplicar los límites |
| F-04 | Media | Arquitectura | `py/run_mode/acp_run.py`, `js/providers.js`, `help/profiles.html` | M114 sigue sin distinguir comandos admitidos de mensajes al modelo |

### F-01 · Identidad de catálogo

**Evidencia.** En un directorio temporal con dos catálogos POSIX `"ops"` y `"ops "`, cada uno con una skill distinta, guardé `{"skillCatalogLevels":{"ops ":"hidden"}}`. Al redescubrir se obtuvo `[("ops", "hidden"), ("ops ", "active")]`. El descubrimiento usa el nombre literal (skills.py 395–415 y 272–277). El almacenamiento recorta los extremos (db.py 1327–1333 y 1381–1397), igual que el cliente (config-store.js 48–56). La skill que se quería ocultar sigue en el contexto. El permiso de lectura sigue vigente.

**Contrato y propuesta.** M111-D13 y AGENTS.md §2 exigen coherencia entre configuración y visibilidad. Conservar la identidad exacta de las claves en todo el recorrido y validar al descubrir que sean representables en almacenamiento. Añadir una prueba de infraestructura que guarde y vuelva a descubrir ambos catálogos, y verificar la normalización del cliente en unitarias.

### F-02 · Fallo global por un campo opcional

**Evidencia.** Con una skill válida y un `catalog.json` que contiene un objeto con un campo numérico de 5000 dígitos, se reprodujo un `ValueError` de Python al superar los 4300 dígitos. El archivo cabe en los 8192 bytes permitidos. En skills.py 134–155 la captura solo trata errores de decodificación y sintaxis JSON. La excepción sale de `discover_skills` (482). En rpc.py 170–176 el guardado del entorno ya se ha ejecutado cuando el redescubrimiento falla y devuelve parámetros inválidos.

**Contrato y propuesta.** AGENTS.md §2 y py/README.md §3. Aislar los fallos de conversión de JSON en la lectura de metadatos y usar los valores por defecto. En infraestructura, comprobar que el catálogo afectado conserva sus skills, otro sigue disponible y el RPC de guardado devuelve el estado persistido.

### F-03 · Límites de salida y coste del escaneo

**Evidencia por inspección.** En skills.py 239–250 y 395–419 se ordenan y retienen las listas completas de subdirectorios de todos los catálogos. El límite de 50 se aplica después (458–477). El de 200 solo cuenta entradas válidas y distintas (421–435). Incluso abrir un solo catálogo vuelve a agrupar el árbol completo (537–544). Las pruebas de test_skills.py 530 y siguientes comprueban la salida, pero un árbol con muchas carpetas vacías puede consumir memoria y tiempo proporcionales a todas ellas.

**Contrato y propuesta.** M111-T52, AGENTS.md §4 y tests/README.md §6. Procesar por catálogo, consultar directamente el solicitado y acotar candidatos examinados con prioridad para general, orden estable y aviso de recorrido incompleto. Medir visitas en infraestructura con N y N+1, incluyendo entradas inválidas y duplicadas.

### F-04 · Alcance real de los comandos locales de M114

**Evidencia.** providers.js 1117 habilita la capacidad común y acp_run.py 469–502 y 518–524 pasan el texto al CLI. La ayuda local (profiles.html 55–58) registra que Codex trató `/status` como mensaje facturable y que Copilot sigue pendiente. En test_acp.py 296–342 el doble termina con código 2 e imprime texto. La ejecución queda completada y solo se conserva la salida. Esa prueba acredita el paso literal de argumentos y la conservación del estado ACP. No acredita compatibilidad nativa de comandos.

**Contrato y propuesta.** M114-D1 decide expresamente usar otro proceso. El criterio de cierre de M114 todavía pide ejecución en sesión y respuesta explícita ante comandos no disponibles. Resolver esta diferencia en M114-T3 antes de cerrar el hito. Para comandos anunciados como nativos, verificar disponibilidad por adaptador y evitar enviar al modelo los no admitidos. Probar en infraestructura el rechazo sin lanzamiento y comprobar por perfil la continuidad del turno siguiente. Sincronizar la ayuda en ambos idiomas con la cobertura verificada.

## Tareas candidatas para discusión

1. Corregir la identidad del catálogo y probar la persistencia de claves distintas (F-01).
2. Aislar la lectura de metadatos opcionales y probar el guardado del entorno (F-02).
3. Separar la consulta de un catálogo del recorrido global y acotar el trabajo de descubrimiento (F-03).
4. Incorporar la verificación de F-04 a M114-T3 y acordar el criterio de cierre según los resultados por perfil.

Cada propuesta puede abordarse como cambio independiente de hasta unas 300 líneas. Esta auditoría deja intactos el plan, la ayuda y el código.
