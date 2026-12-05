# Plan

<!-- Hitos M1 a M90 archivados en .zerochat/archive/ -->

## M91 Adjuntos en el MCP de correo: closed 2026-11-25

## M92 Acciones durante un turno en marcha: closed 2026-11-25

## M93 Correcciones del navegador de agentes: closed 2026-11-25

## M94 Consolidación de la memoria privada de los agentes tras la compactación del 2026-11-25: closed 2026-11-26

## M95 Auditoría 10.48.1: closed 2026-11-26

## M96 Esquema único de agentes (.md), controlador y subagentes: closed 2026-11-26

## M97 Arreglos pequeños agentes: closed 2026-11-29

## M98 Auditoría 10.51.0: closed 2026-11-28

## M99 Validación 10.50.0..HEAD: closed 2026-11-28

## M100 Ajustes de 11.0.0: closed 2026-12-01

## M101 Mejoras en agentes: closed 2026-12-01

## M102 Panel de proyecto y subagentes con agentes externos: closed 2026-12-01

## M103 Perfiles de agentes CLI (agy-cli): agentes externos como perfiles

Goal: Usar agentes externos con su propio bucle (agy por ACP; después claude y codex) como perfiles con un tipo de conexión por CLI (`agy-cli` primero), ejecutados por un cliente Python sin Node, con sus peticiones de permiso resueltas por los permisos de ZeroChat y con los pasos y el consumo en el registro de ejecuciones.
Done when: Un chat de servidor, un `--run-file` y `launch_agent` pueden usar un perfil `agy-cli` de agy, con permisos y pasos verificados contra el agente real y sus pruebas aplicables de `AGENTS.md` §4 en verde; claude y codex quedan investigados o descartados con el usuario.
- [x] M103-T1 Modelo del perfil agy-cli (tipo de conexión propio, modelo, sin clave, solo servidor): almacenamiento y validación en servidor y navegador, editor de perfiles y marca de no disponible en el chat del navegador (ES/EN) (2026-12-01)
- [x] M103-T2 Cliente ACP en Python (JSON-RPC por stdio, sesión, set_model, cancelar, pasos, consumo) y adaptador agy con su directorio de configuración propio (`--cli_dir_name`, request-review) (2026-12-01)
- [x] M103-T3 Permisos: session/request_permission pasa por el reto de permisos de ZeroChat (reglas, needs_input, allow/deny) (2026-12-01)
- [x] M103-T4 Ejecuciones con perfil agy-cli: --run-file, launch_agent y chat de servidor sin runner de Node, sesión continuable (sessionId en launch), stop_agent y limpieza del proceso (2026-12-01)
- [x] M103-T5 Sonda de MCP por HTTP en session/new.mcpServers para ofrecer las herramientas de ZeroChat a agy; informe sin implementar (2026-12-01)
- [x] M103-T6 Investigar los adaptadores de claude (stream-json, --permission-prompt-tool) y codex (app-server): informe de viabilidad con sonda barata (2026-12-01)
- [x] M103-T7 Ayuda ES/EN, py/README y docs/architecture (2026-12-01)
- [x] M103-T8 Arreglos de la revisión del 2026-12-01: permisos de escritura del proyecto con agy, sesión nueva sin manual, tarea repetida, pasos de agy como tarjetas, razonamiento y «Subagentes» con agy-cli, parada, capacidades serverOnly/modelOptional y código muerto (2026-12-01)
- [x] M103-T9 Herramientas de ZeroChat para agy por MCP stdio: modo zerochat --mcp-stdio (tools/list y tools/call con call_tool y sus permisos, error a lo desconocido), pasado en session/new con el proyecto y la ejecución por env; solo servicios MCP del proyecto, herramientas del controlador y render_chart (paso guardado como render_chart); awaitingApproval pausa la ejecución (2026-12-01)
- [x] M103-T10 Al pasar una conversación a agy, darle lo que no vio (mensajes y respuestas finales, tope de 20.000 caracteres) (2026-12-01)
- [x] M103-T11 Arreglar acp_tools.py: redirigir stdout en serve_acp_tools, navegador/Playwright y filtro enabledTools/enabledByDefault, allow_server_always con server_id y own_id del controlador (2026-12-01)
- [x] M103-T12 Arreglar acp_run.py y acp.py: bordes de _task/_preamble y projectMode/systemDataPrompt, eliminar sondeo de 200 ms en _prompt, stderr al fallar y cancelled sin timeout (2026-12-01)
- [x] M103-T13 Ajustar UI de perfiles agy-cli: alinear Subagentes (providers/ui-reasoning/app), limpiar apiKey al cambiar a perfil sin clave y mostrar pendingSync al guardar serverOnly fuera del modo servidor (2026-12-01)
- [x] M103-T14 Limpieza M103: retirar parámetros muertos o solo de pruebas en acp.py y db.py, unificar RUN_USAGE_MAX en core/limits.py, bordes N/N+1 en test_acp.py, línea duplicada en browser_profiles_settings y py/README.md (2026-12-01)
- [x] M103-T15 Sufijo de modelo en acp_run.py solo con reasoning explícito (2026-12-01)
- [x] M103-T16 Progreso en vivo en texto plano en ejecuciones CLI (búfer acotado en step_text durante el turno y decidir según claude/codex si dejar de guardar tarjetas de pasos al final) (2026-12-02)
- [x] M103-T17 Revisar tratamiento de razonamiento con agentes-cli (2026-12-02)
- [x] M103-T18 Quitar el identificador de tarea del banner de ejecución en servidor (2026-12-01)
- [x] M103-T19 Unificar visión y código de ejecución en servidor y ejecución en servidor con agentes CLI (agy, etc.) (2026-12-02)
- [x] M103-T20 Adaptador y perfil codex-cli (app-server --stdio, permisos, herramientas, modelos, telemetría y pruebas; ver docs/M103-codex-claude.md) (2026-12-02)
- [x] M103-T21 Adaptador y perfil claude-cli (stream-json, --permission-prompt-tool stdio, MCP, modelos, telemetría y pruebas; ver docs/M103-codex-claude.md) (2026-12-02)
- [x] M103-T22 No sobreescribir la fila de runs desde el servidor MCP stdio de acp_tools (2026-12-02)
- [x] M103-T23 Arranque bajo demanda de servicios MCP en ejecuciones en servidor y agy mediante caché de definiciones de herramientas (2026-12-02)
- [x] M103-T24 Permitir zerochat/blobs/put y zerochat/blobs/get al token del runner con conversación (2026-12-02)
- [x] M103-T25 Unificar allowAll del proyecto entre ejecuciones atendidas, desatendidas y agy-cli (2026-12-02)
- [x] M103-T26 Conceder en sesión la carpeta de trabajo de agy (RW) y retirar acp_rule_offer (2026-12-02)
- [x] M103-T27 Permitir saltos de línea dentro de comillas en split_command (2026-12-02)
- [x] M103-T28 No ofrecer patrones literales con rutas externas en command_rule_offer (2026-12-02)
- [x] M103-T29 Retirar disabledTools de run-files, launch_agent y runner (la separación de herramientas y servicios se hace por proyecto) (2026-12-02)
- [x] M103-T30 Ampliar el panel selector de perfiles (#active-profile-popover) y aumentar el tamaño y separación de sus botones de acción (css/components/modals.css, css/components/composer.css, js/ui-profiles.js) (2026-12-02)
- [x] M103-T31 Estado optimista inmediato al enviar en modo servidor (bloqueo e indicador antes de guardar/arrancar, con reversión si falla) y paralelización de blobs y lecturas previas en generation-controller.js (2026-12-02)
- [x] M103-T32 Desacoplar IndexedDB/repintado del arranque de zerochat/run/start y cachear find_node_executable() en py/run_mode/state.py (2026-12-02)
- [x] M103-T33 Corregir estado optimista y propagación de errores de guardado en modo servidor (F-01, F-02, F-08 DOM: proteger optimistic en applyLiveState, rollbackServerRun sin pisar otras conversaciones, abortar si se detiene en vuelo, propagar fallo de saveCurrentSession, delegar banner vivo a UIConversation y arreglar browser_run_mode.test.js) (2026-12-02)
- [x] M103-T34 Aislar variables ZEROCHAT_RUN_* en subprocesos y mejorar resiliencia de find_node_executable y AcpToolServer (F-04, F-07: filtrar ZEROCHAT_RUN_* en jobs.py y launch_run_file, no cachear None en find_node_executable, purgar hilos y acotar worker.join en acp_tools.py, y pruebas) (2026-12-02)
- [x] M103-T35 Endurecer codex.py, unificar topes RUN_USAGE_MAX en acp.py e higiene CLI (F-03, F-05, F-06, F-08 Python: rawOutput sin truncar a on_step en codex.py, lock en _CodexCollector y format_error público en AcpClient, acotar prompt_tokens y cache_write_tokens en acp.py, retirar CliAdapter.api_type y experimentalApi, renombrar CLI_MODEL_PATTERN y pruebas) (2026-12-02)
- [x] M103-T36 Revisar contratos de codex-cli y agy-cli para claude-cli (2026-12-02)
- [x] M103-T37 Implementar adaptador claude-cli: stream-json y permisos stdio (2026-12-02)
- [x] M103-T38 Añadir perfil claude-cli: modelos y MCP (2026-12-02)
- [x] M103-T39 Integrar telemetría y errores de claude-cli (2026-12-02)
- [x] M103-T40 Añadir pruebas claude-cli: flujos, fallos y permisos (2026-12-02)
- [x] M103-T41 Actualizar documentación y validar claude-cli (2026-12-02)
- [x] M103-T42 Pedir aprobación (aceptar o cancelar) en lugar de fallar cuando las reglas no deciden W sobre el proyecto con agy (2026-12-02)
- [x] M103-T43 Analizar en las reglas de comandos lo que lleva dentro un envoltorio bash/sh/zsh -c|-lc (Codex) (2026-12-02)
- [x] M103-T44 Scroll del selector de perfiles: un único contenedor con scroll (crece en vertical antes de desbordar; pantalla completa en movil) (2026-12-02)
- [x] M103-T45 Banner de progreso en vivo: el paso ocupa su linea completa y mas texto visible (RUN_PROGRESS_TEXT_MAX 2000) (2026-12-02)
- [x] M103-T46 Analizador de comandos: tratar como literal la sustitucion "$(cat <<'X' ... X)" con delimitador entre comillas (2026-12-02)
- [x] M103-T47 Unificar y endurecer los tres adaptadores CLI (acp, codex, claude, acp_permissions y acp_tools) (2026-12-02)
- [x] M103-T48 Unificar ciclo de vida y validaciones entre agentes CLI y modo run en servidor (acp_run, state, cli/main, agents, db) (2026-12-02)
- [x] M103-T49 Simplificar proveedores CLI en frontend (providers.js, ui-profiles, profile-check, switch-model) e higiene final (2026-12-02)
- [x] M103-T50 Modal de confirmacion de escritura en proyecto para agy-cli cuando falta W (2026-12-02)
- [x] M103-T51 Mantener visible y minimizada la tarjeta de ejecución en servidor tras terminar el turno si tiene step_text (2026-12-02)
- [x] M103-T52 Always show the command inspect button on authorization cards (2026-12-03)
- [x] M103-T53 Treat backslash-newline as sh line continuation when splitting run_command (2026-12-03)
- [x] M103-T54 Soportar ask_user en perfiles CLI (acp_tools.py, pausa needs_input ask_user en acp_run.py, verificación en agy/codex/claude y pruebas) (2026-12-03)
- [x] M103-T55 Sonda copilot-cli (copilot --acp): permisos, edición en proyecto, consumo, aprobaciones guardadas y COPILOT_HOME (2026-12-04)
- [x] M103-T56 Adaptador copilot-cli en Python: copilot --acp con COPILOT_HOME propio, flags de aislamiento (--no-custom-instructions solo cuando se inyecta el bloque de modo proyecto), modelos desde session/new, --reasoning-effort y entrada en CLI_PROFILE_SPECS/CLI_ADAPTERS (2026-12-04)
- [x] M103-T57 Perfil copilot-cli en el frontend (CliProviderAdapter, editor de perfiles, ES/EN) y ayuda (2026-12-04)
- [x] M103-T58 Pruebas de copilot-cli y validación contra el agente real (permisos, MCP stdio de ZeroChat, ask_user, reanudación, telemetría); py/README y docs/architecture (2026-12-04)
- [x] M103-T59 Alinear la carga propia de instrucciones del repo en los adaptadores CLI: desactivarla solo cuando se inyecta el bloque de modo proyecto (codex -c project_doc_max_bytes=0; sonda barata de claude con --setting-sources "" y de agy) y dejarla fuera de modo proyecto (2026-12-04)
- [x] M103-T60 Ignore $ inside single quotes in command_outside_references (use masked text like matches_command_pattern) (2026-12-04)
- [x] M103-T61 Analizador de comandos: expandir ~, ~/..., $HOME y $PWD a rutas validables frente a directoryRules en lugar de pedir permiso (complementa M103-T60) (2026-12-04)
- [x] M103-T62 Analizador de comandos: validar con X (no RW) la ruta del programa ejecutado, sea la primera palabra o el script de un intérprete conocido (python/python3, node, bash/sh/zsh, perl, ruby; tabla única en rules.py); el resto de argumentos sigue con RW (2026-12-04)
- [x] M103-T63 Analizador de comandos: el programa ejecutado vale con X o RW (X frente a RW no es frontera: env/nice/timeout/xargs, opciones de intérprete o copiar al proyecto lo esquivan); retirar _executed_words/SCRIPT_INTERPRETERS, oferta de carpeta siempre RW y Supersedes M103-D27 como riesgo aceptado (2026-12-04)
- [x] M103-T64 Analizador de comandos: analizador léxico POSIX único (palabras con contexto de comillas) que sustituya _quote_states, _literal_heredocs y las regex sobre texto crudo (WORKSPACE_TRUST_OUTSIDE_REFERENCE, _COMMAND_INTERNAL_OUTSIDE_REF, _PATH_REFERENCE, rebinds_path_variables), apoyado en test_security.py (2026-12-04)
- [x] M103-T65 Adaptadores CLI: CliTurnRequest (dataclass) para run_turn sin parámetros descartados (del/lambdas, project_rules por defecto en codex, ModelResolver), normalizar rawOutput.content de Copilot en _step_output en lugar de _parse_marker (2026-12-04)
- [x] M103-T66 Perfil y razonamiento por conversación: guardar profileId (solo id) y reasoningEffort en sesiones (py/storage/db.py, js/storage.js, js/conversation-service.js), restaurarlos al cambiar/ramificar chat con aviso si falta el perfil, persistir cambios manuales y limpiar búsqueda por nombre en resolveServerRunTarget (2026-12-04)
- [x] M103-T67 Borrar compatibilidad hacia atrás ya aplicada a la única base: esquema SQLite unificado como versión 14 (sin migraciones de datos ni soporte de migraciones con código), sin respaldo nodeMajor en instaladores MCP ni delete activeProfileName en config-store (2026-12-04)
- [x] M103-T68 Remove backward-compatibility leftovers from frontend storage (2026-12-04)
- [x] M103-T69 Unificar download_doc en fetch_web_page (misma ejecución): alias, interruptor, i18n y estilos huérfanos (2026-12-04)
- [x] M103-T70 Retirar browser_action: Playwright MCP como única herramienta de navegación (selector sí/no), BrowserLease y aviso de arranque (2026-12-04)
- [x] M103-T71 User-Agent del navegador propio solo automático: retirar modos rotate y custom (dropped: user decision: the user's saved Playwright config uses a custom desktop User-Agent and the last captured one is a mobile Android UA, so auto-only would switch the model browser to mobile pages)
- [x] M103-T72 Motores del navegador propio: solo Chromium de Playwright y navegadores del sistema (retirar Firefox y WebKit) (dropped: user decision)
- [x] M103-T73 Retirar la autocomprobación --test de la CLI (2026-12-04)
- [x] M103-T74 Clasificar el fallo de conexión con el modelo (errorKind model_unavailable: red, 401/403/404/408/429/5xx en Node y AcpError sin ningún paso en los CLI, solo si el turno no completó ningún paso) y entregarlo en zerochat/run/result y RunSession (2026-12-05)
- [x] M103-T75 Pasar las opciones de Ajustes › Navegador a la pantalla MCP (configuración del servicio Playwright) y retirar la sección Navegador (2026-12-05)
- [x] M103-T76 maxSteps con un perfil de agente CLI: ignorarlo con un aviso (warning en la ejecución y en launch_agent) en lugar de rechazar la ejecución (CLI_UNSUPPORTED_OPTIONS en validate_run_profile_options) (2026-12-05)
- [x] M103-T77 Respaldo por error real en Python: con fallbackProfile y error model_unavailable, reanudar la misma conversación con el perfil de respaldo por su motor (Node o CLI, las cuatro combinaciones, un solo salto); validar el ejecutable del respaldo, admitir CLI como respaldo y retirar el cambio de js/run-mode.js y zerochat/run/fallback (2026-12-05)
- [x] M103-T78 Selector de perfil (opción A): comprobar al activar o cambiar de perfil y a mano; el resultado real de cada turno pone el punto verde o rojo; quitar las repeticiones al volver a la pestaña y al terminar un turno; en el runner el listado queda solo para el límite de contexto (2026-12-05)
- [x] M103-T79 Investigar por qué aparece tan a menudo el aviso 'El perfil guardado de esta conversación ya no existe. Se mantiene el perfil activo de la pestaña.' (2026-12-05)
- [x] M103-T80 Revisar niveles de razonamiento con Qwen4 (2026-12-05)
- [x] M103-T81 Navegador en la tarjeta MCP de Playwright: configuración del proyecto (modo, motor, ventana, User-Agent) y global (motores, token de la extensión); retirar Ajustes › Navegador, sus claves i18n y su ayuda (2026-12-05)
- [x] M103-T82 Mejorar la presentación del panel MCP (Playwright y vista general de servicios), aprovechando el ancho disponible (2026-12-05)
- [x] M103-T83 Usar fallbackProfile cuando el perfil principal no existe en el servidor (launch_agent, --run-file y --conversation) (2026-12-05)

