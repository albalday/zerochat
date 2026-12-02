# M103: Especificación técnica para adaptadores `codex-cli` y `claude-cli`

Referencia recogida de las sondas reales realizadas en **M103-T6** (`codex-cli 0.167.1` y `claude 2.1.333`), para implementar primero el perfil `codex-cli` y después `claude-cli` siguiendo el modelo de `agy-cli` ([`py/run_mode/acp.py`](../py/run_mode/acp.py), [`py/run_mode/acp_run.py`](../py/run_mode/acp_run.py), [`py/run_mode/acp_tools.py`](../py/run_mode/acp_tools.py)).

---

## 1. Adaptador `codex-cli` (`codex app-server --stdio`)

### Transporte y catálogo de modelos (0 tokens)
- Comando: `codex app-server --stdio -c mcp_servers={}`
- Protocolo: **JSON-RPC 2.0 por líneas sobre `stdio`** (reutilizable con el transporte base de `acp.py`).
- Arranque y modelos sin consumo de tokens:
  1. `initialize`: `{"clientInfo": {"name": "zerochat", "version": "..."}, "capabilities": {"experimentalApi": true}}` (necesario si se usa `dynamicTools`).
  2. Notificación `initialized` (`{}`).
  3. `model/list` (`{}`) → devuelve `data[]` con `id`, `model`, `isDefault`, `defaultReasoningEffort` y `supportedReasoningEfforts` (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`).

### Autenticación y aislamiento
- `codex` guarda la sesión en `~/.codex/auth.json`. Si se cambia `CODEX_HOME` a un directorio vacío, `codex login status` devuelve `Not logged in`.
- Para no heredar los servidores MCP personales de `~/.codex/config.toml` manteniendo la sesión del usuario, pasar `-c mcp_servers={}`. El runtime integrado `codex_apps` sigue apareciendo en `mcpServerStatus/list`.

### Sesión, turno y herramientas de ZeroChat
- **Nueva sesión:** `thread/start` con:
  - `cwd`: carpeta del proyecto.
  - `model`: modelo del perfil.
  - `approvalPolicy`: `"untrusted"` (pide aprobación para comandos y ediciones).
  - `sandbox`: `"workspace-write"`.
  - `ephemeral`: `false` si la conversación va a poder continuarse (guarda `threadId` para `thread/resume`).
  - `developerInstructions`: manual del agente (`systemDataPrompt` + `projectMode` cuando aplique).
  - `dynamicTools` (experimental) o MCP stdio por `-c mcp_servers.zerochat=...` apuntando a `zerochat --mcp-stdio`. Con `dynamicTools`, `codex` invoca `item/tool/call` directamente sobre el mismo `stdio` sin subproceso hijo y espera `{"contentItems": [{"type": "inputText", "text": "..."}], "success": bool}`.
- **Reanudar sesión:** `thread/resume` con `threadId`.
- **Turno:** `turn/start` con `threadId`, `input: [{"type": "text", "text": "..."}]` y `effort` explícito (`low`, `medium`, `high`, `xhigh`, `max`).
- **Cancelar / parar:** `turn/interrupt` (`{"threadId", "turnId"}`) o `"decision": "cancel"` en una aprobación pendiente.

### Permisos y pausa (`needs_input`)
- Con `approvalPolicy: "untrusted"`, `codex` pide permiso incluso para editar ficheros dentro del proyecto (no requiere la restricción `ACP_NO_WRITE_ERROR` de `agy`):
  - **Comandos:** petición `item/commandExecution/requestApproval` con `command`, `cwd`, `commandActions`, `proposedExecpolicyAmendment`, `availableDecisions`.
  - **Ediciones de ficheros:** `item/started` (`item.type == "fileChange"`) entrega `changes[]` (`path`, `kind`, `diff`) **antes** de la petición `item/fileChange/requestApproval` (`itemId`, `reason`, `grantRoot`), por lo que el adaptador debe indexar los `fileChange` iniciados por `id` para resolver las rutas en el reto de permisos.
- **Respuesta:** `"accept"` (permitir), `"decline"` (denegar y seguir) o `"cancel"` (denegar e interrumpir el turno al instante con `turn.status == "interrupted"` para pausar en `needs_input`).

### Progreso en vivo y telemetría
- **Progreso en vivo:** `item/started`, `item/completed` (`commandExecution`, `fileChange`, `dynamicToolCall`, `reasoning`, `agentMessage`), `item/agentMessage/delta`, `item/commandExecution/outputDelta`.
- **Consumo y contexto:** `thread/tokenUsage/updated` entrega:
  - `tokenUsage.total` (acumulado) y `tokenUsage.last` (de la última llamada al modelo): `inputTokens`, `cachedInputTokens`, `cacheWriteInputTokens`, `outputTokens`, `reasoningOutputTokens`, `totalTokens`.
  - `tokenUsage.modelContextWindow`.
- **Duración:** `turn/completed` incluye `turn.durationMs` y `turn.status` (`completed`, `interrupted`, etc.).

---

## 2. Adaptador `claude-cli` (`claude -p --input-format stream-json --output-format stream-json`)

### Transporte y catálogo de modelos (0 tokens)
- Comando base:
  ```text
  claude -p --input-format stream-json --output-format stream-json --verbose \
    --permission-prompt-tool stdio --permission-mode default \
    --setting-sources "" --strict-mcp-config
  ```
- Protocolo: **NDJSON propio sobre `stdin`/`stdout`** (no JSON-RPC 2.0).
- Arranque y modelos sin consumo de tokens:
  - Enviar por `stdin`: `{"type": "control_request", "request_id": "...", "request": {"subtype": "initialize"}}`.
  - Respuesta `control_response` (`response.response`): incluye `models[]` (`value`, `resolvedModel`, `displayName`, `supportsEffort`, `supportedEffortLevels`, `supportsThinkingOff`), `account` y `current_permission_mode`.

### Autenticación, aislamiento y opciones
- **No usar `--bare`:** la ayuda de `claude 2.1.333` documenta que `--bare` desactiva el login OAuth de `claude.ai` y el llavero (`ANTHROPIC_API_KEY` únicamente).
- **Aislamiento correcto:** `--setting-sources ""` + `--strict-mcp-config` ignora configuraciones/hooks/MCPs del usuario conservando el login OAuth de `claude.ai`.
- **Opciones útiles:**
  - `--model <id|alias>` y `--effort <low|medium|high|xhigh|max>`.
  - `--system-prompt` / `--append-system-prompt`.
  - `--tools <lista>` para acotar herramientas nativas si hace falta.
  - `--mcp-config <json>` para pasar `zerochat --mcp-stdio`.
  - `--resume <session_id>` (sin `--no-session-persistence`) para continuar conversación.

### Permisos y pausa (`needs_input`)
- **Detalle crítico verificado en `2.1.333`:** `--permission-prompt-tool` no aparece listado como flag principal en `--help` (solo se menciona dentro de `--permission-prompts host`), pero `--permission-prompts host` por sí solo **deniega automáticamente** sin enviar `control_request`. Es obligatorio pasar `--permission-prompt-tool stdio`.
- `--permission-mode manual` se normaliza a `default`. En `default`:
  - `Write`, `Edit`, redirecciones de shell y comandos no triviales (p. ej. `python3 -c ...`) emiten `control_request` con `request.subtype == "can_use_tool"`, `tool_name`, `input` y `blocked_path`.
  - Comandos de solo lectura considerados seguros (p. ej. `echo ...`) se ejecutan sin emitir `can_use_tool` (tenerlo en cuenta respecto a reglas sin `X`).
- **Respuesta:**
  - Permitir: `{"type": "control_response", "response": {"subtype": "success", "request_id": "...", "response": {"behavior": "allow", "updatedInput": <input>}}}`.
  - Pausar en `needs_input`: `{"type": "control_response", "response": {"subtype": "success", "request_id": "...", "response": {"behavior": "deny", "message": "...", "interrupt": true}}}`. Corta la ejecución de inmediato y emite `result` con `subtype: "error_during_execution"`, `terminal_reason: "aborted_tools"`, `stop_reason: "tool_use"` y `session_id` válido.

### Progreso en vivo y telemetría
- **Progreso en vivo:** mensajes `assistant` (`content[]` con bloques `tool_use`, `thinking`, `text`), `user` (`tool_result`), `system` (`subtype: "status"` / `"thinking_tokens"`), y opcionalmente `stream_event` con `--include-partial-messages`.
- **Consumo y contexto:** el evento final `result` entrega `usage`, `modelUsage.<modelo>` (`inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, `thinkingTokens`, `contextWindow`, `costUSD`), `total_cost_usd`, `duration_ms`, `num_turns` y `session_id`.

### Verificado al implementar (`claude 2.1.334`, M103-T21)
- `initialize` se puede enviar antes del primer mensaje del usuario y responde sin gastar tokens; `system`/`init` (con `session_id`, `tools` y `mcp_servers`) llega tras el mensaje.
- `--resume` con una sesión que no existe escribe «No conversation found with session ID: …» en stderr, emite un `result` de error y termina **sin responder a `initialize`**: el adaptador lo detecta ahí y abre una sesión nueva.
- `Write` pide permiso también dentro de la carpeta de trabajo; `ls` y otros comandos de solo lectura no lo piden.
- `--tools <lista>` acota las herramientas nativas y conserva las MCP (`mcp__zerochat__*`, que piden permiso con `can_use_tool` y `mcp_server`); con muchas herramientas, las MCP pueden llegar diferidas y el agente las carga con `ToolSearch`.
- `control_request` `interrupt` corta el turno (`result` `error_during_execution`, `terminal_reason: aborted_tools`).
- Los mensajes `assistant` llegan enteros (uno por bloque de contenido, con el mismo `message.id` y su `usage`); el `result` trae el consumo total en `usage` y `contextWindow` en `modelUsage`.

---

## 3. Orden de tareas previsto en M103

1. Cerrar antes los cambios comunes de CLI (`M103-T16`, `M103-T17`, `M103-T19` según corresponda).
2. **Primera tarea (`codex-cli`):** perfil `codex-cli`, catálogo `zerochat/codex/models`, adaptador Python sobre `codex app-server --stdio`, permisos de ZeroChat, herramientas (`dynamicTools` o `--mcp-stdio`), telemetría, UI/documentación y pruebas.
3. **Segunda tarea (`claude-cli`):** perfil `claude-cli`, catálogo `zerochat/claude/models`, adaptador Python sobre `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`, permisos, MCP `--mcp-stdio`, telemetría, UI/documentación y pruebas.
