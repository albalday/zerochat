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

## M102 Panel de proyecto y subagentes con agentes externos

Goal: Destacar el proyecto en el panel de razonamiento y preparar los agentes externos (agy, claude, codex) como perfiles.
Done when: Las tareas de M102 quedan resueltas o descartadas con el usuario, con sus pruebas aplicables de `AGENTS.md` §4 en verde.
- [x] M102-T1 Panel de razonamiento: mostrar el proyecto arriba y destacado (nombre grande y ruta debajo) y su nombre en el botón del compositor (2026-12-01)
- [x] M102-T2 Tipos de subagente en el entorno guardado del proyecto (nombre, motor y modelo o perfil): almacenamiento y validación en el servidor, y launch_agent que los usa (argumento agent_type, descripción con los tipos definidos) (dropped 2026-12-01: sustituidos por perfiles de agente externo, ver M102-D5)
- [x] M102-T3 Panel de razonamiento: editor de tipos de subagente, retirada del interruptor «Subagentes» y servidor de la interfaz que solo publica el controlador si el proyecto tiene tipos (ES/EN, ayuda y pruebas) (dropped 2026-12-01: se vuelve al interruptor «Subagentes», ver M102-D5)
- [x] M102-T4 Investigar el protocolo ACP de agy (agy acp) como alternativa a agy -p: pasos intermedios y permisos aplicados por ZeroChat; informe con viabilidad y propuesta, sin implementar (2026-12-01)

## M103 Perfiles de agentes CLI (agy-cli): agentes externos como perfiles

Goal: Usar agentes externos con su propio bucle (agy por ACP; después claude y codex) como perfiles con un tipo de conexión por CLI (`agy-cli` primero), ejecutados por un cliente Python sin Node, con sus peticiones de permiso resueltas por los permisos de ZeroChat y con los pasos y el consumo en el registro de ejecuciones.
Done when: Un chat de servidor, un `--run-file` y `launch_agent` pueden usar un perfil `agy-cli` de agy, con permisos y pasos verificados contra el agente real y sus pruebas aplicables de `AGENTS.md` §4 en verde; claude y codex quedan investigados o descartados con el usuario.
- [x] M103-T1 Modelo del perfil agy-cli (tipo de conexión propio, modelo, sin clave, solo servidor): almacenamiento y validación en servidor y navegador, editor de perfiles y marca de no disponible en el chat del navegador (ES/EN) (2026-12-01)
- [x] M103-T2 Cliente ACP en Python (JSON-RPC por stdio, sesión, set_model, cancelar, pasos, consumo) y adaptador agy con su directorio de configuración propio (`--cli_dir_name`, request-review) (2026-12-01)
- [x] M103-T3 Permisos: session/request_permission pasa por el reto de permisos de ZeroChat (reglas, needs_input, allow/deny) (2026-12-01)
- [x] M103-T4 Ejecuciones con perfil agy-cli: --run-file, launch_agent y chat de servidor sin runner de Node, sesión continuable (sessionId en launch), stop_agent y limpieza del proceso (2026-12-01)
- [ ] M103-T5 Sonda de MCP por HTTP en session/new.mcpServers para ofrecer las herramientas de ZeroChat a agy; informe sin implementar
- [ ] M103-T6 Investigar los adaptadores de claude (stream-json, --permission-prompt-tool) y codex (app-server): informe de viabilidad con sonda barata
- [ ] M103-T7 Ayuda ES/EN, py/README y docs/architecture

