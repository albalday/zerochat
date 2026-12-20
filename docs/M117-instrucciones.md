# M117: Especificación técnica de instrucciones globales (`~/zerochat/instructions/`)

Documento de diseño acordado en **M117-T1** y **M117-T2** para ejecutar las tareas **M117-T4** a **M117-T6**. Al cerrar **M117-T6** con la documentación definitiva actualizada, este borrador se elimina.

---

## 1. Decisiones arquitectónicas acordadas

1. **Tres ficheros globales con misión separada en `~/zerochat/instructions/` (`0700`):**
   - `format.md`: contrato técnico de formato de salida para el renderizador de ZeroChat (Markdown estándar, sin HTML crudo para maquetar, símbolos Unicode en lugar de LaTeX). Se inyecta **siempre** (chats humanos, runner de Node, perfiles CLI y agentes `--run-file`). Mientras el usuario no lo personalice, **no se crea fichero en disco** y rige `DEFAULT_FORMAT_PROMPT` del código para recibir mejoras futuras automáticamente; restablecerlo borra `format.md`.
   - `global-instructions.md`: instrucciones manuales del usuario transversales a todos los proyectos. Vacío por defecto; solo lo edita la persona. Se inyecta en todos los **chats humanos** y se omite en ejecuciones de agentes (`--run-file`).
   - `learned-instructions.md`: memoria de preferencias y hechos duraderos del usuario aprendidos de conversaciones. Vacío por defecto; editable manualmente desde el mismo visor/editor y preparado para el futuro proceso automatizado `learn` (**M117-T7**, fuera del alcance de **M117-T4..T6**). Se inyecta en todos los **chats humanos** precedido por `*Learned user context:*` y se omite en ejecuciones de agentes (`--run-file`).
2. **Retirada de las instrucciones por proyecto (`project_environments.systemDataPrompt`):**
   - La sección **Instrucciones** sale del grupo `Proyecto` de Ajustes y pasa al grupo **Global**.
   - Se retira `systemDataPrompt` de `PROJECT_ENVIRONMENT_FIELDS` en SQLite y del entorno de proyecto en el frontend. Las instrucciones específicas de un repositorio viven exclusivamente en el **Modo proyecto** (`AGENTS.md` + `.zerochat/state.md`, **sin cambiar** su condición actual de activación por `.zerochat/task.py`), y el manual operativo de un agente vive exclusivamente en la sección `<!-- system -->` de `--run-file` (`system_prompt` en `launch_agent`).
3. **Skills descartadas como almacén de memoria de usuario:**
   - `~/zerochat/skills/` se mantiene exclusivamente para skills procedimentales/herramientas.
4. **Edición exclusiva con servidor local conectado y respaldo offline de solo lectura:**
   - Igual que en **Ajustes › Skills** y **Ajustes › Notificaciones**, abrir/editar los 3 ficheros en `ChatTextView` requiere conexión activa con el servidor local (`~/zerochat/instructions/` es la única fuente de escritura, sin sincronización bidireccional).
   - El navegador guarda en `localStorage` (`instructions_v1`) el último snapshot efectivo entregado por el servidor para seguir aplicándolo en conversaciones sin conexión (o `DEFAULT_FORMAT_PROMPT` si nunca se conectó).
5. **Aislamiento frente al modelo:**
   - `~/zerochat/instructions/` **no** se añade a `AccessController.get_default_directory_rules`: el modelo no puede leer ni sobrescribir esos ficheros por su cuenta mediante herramientas de ficheros o comandos sin autorización explícita del usuario, y los RPC `zerochat/instructions/*` quedan bloqueados para credenciales `runner`.

---

## 2. Constantes compartidas (paridad JS ↔ Python)

Definir las mismas constantes en [`py/tools/instructions.py`](../py/tools/instructions.py) y [`js/defaults.js`](../js/defaults.js), comprobadas en [`tests/architecture/test_backend_hygiene.js`](../tests/architecture/test_backend_hygiene.js):

| Constante | Valor | Notas |
|---|---|---|
| `DEFAULT_FORMAT_PROMPT` | `'Format responses in standard Markdown (headings, lists, tables with headers, and ![caption](url) for images). Do not use raw HTML for formatting. Use plain Unicode symbols (→, ≤, ≥, ≈, ≠, ×, ÷, ±, ²) for math instead of LaTeX ($ or \\commands).'` | Sustituye a `DEFAULT_SYSTEM_DATA_PROMPT`. |
| `INSTRUCTION_FILE_IDS` | `('format', 'global', 'learned')` / `['format', 'global', 'learned']` | Identificadores válidos en `zerochat/instructions/*`. |
| `MAX_FORMAT_INSTRUCTIONS_CHARS` | `8192` | Tope exacto (`N` válido, `N+1` error) sobre texto con saltos `\n`. |
| `MAX_GLOBAL_INSTRUCTIONS_CHARS` | `16384` | Tope exacto (`N` válido, `N+1` error) sobre texto con saltos `\n`. |
| `MAX_LEARNED_INSTRUCTIONS_CHARS` | `4096` | Tope exacto (`N` válido, `N+1` error) sobre texto con saltos `\n`. |
| `LEARNED_INSTRUCTIONS_HEADER` | `'*Learned user context:*'` | Prefijo al inyectar `learned` no vacío en el prompt de sistema. |

Mapa de nombres de fichero en `get_instructions_dir()` (`get_data_dir() / "instructions"` en [`py/core/environment.py`](../py/core/environment.py)):
- `'format'` → `format.md`
- `'global'` → `global-instructions.md`
- `'learned'` → `learned-instructions.md`

---

## 3. Contratos de backend (`py/`)

### 3.1. Almacén en disco (`py/tools/instructions.py`)
- **Lectura efectiva (`get_effective_instructions()`):**
  - Devuelve `{"format": str, "formatCustomized": bool, "global": str, "learned": str}`.
  - Si `format.md` no existe en disco (o está vacío tras `.strip()`), `format` es `DEFAULT_FORMAT_PROMPT` y `formatCustomized` es `False`; si existe con contenido no vacío, `format` es su contenido UTF-8 (`.strip()`) y `formatCustomized` es `True`.
  - Si `global-instructions.md` o `learned-instructions.md` no existen, devuelven `""`.
  - Rechazar enlaces simbólicos (`is_symlink()`) tanto en la carpeta `~/zerochat/instructions` como en cada fichero `.md`.
- **Lectura para el editor (`read_instruction_file(params)` — `zerochat/instructions/read`):**
  - Parámetro: `{"id": "format" | "global" | "learned"}` (otro valor → `ValueError` → `-32602`).
  - Si el fichero existe en disco (UTF-8 válido): `text` es su contenido en disco y `sha256` el hash SHA-256 hexadecimal de sus bytes exactos.
  - Si el fichero **no** existe en disco:
    - Para `'format'`: `text = DEFAULT_FORMAT_PROMPT`, `sha256 = sha256(DEFAULT_FORMAT_PROMPT.encode("utf-8"))`, `customized = False`.
    - Para `'global'` y `'learned'`: `text = ""`, `sha256 = sha256(b"")`, `customized = False`.
  - Respuesta: `{"id": id, "name": filename, "text": text, "size": len(text.encode("utf-8")), "sha256": sha256, "customized": customized}`.
- **Escritura y restablecimiento (`write_instruction_file(params)` — `zerochat/instructions/write`):**
  - **Restablecer `format`:** `{"id": "format", "reset": True}` (solo válido para `'format'`; en `'global'` o `'learned'` lanza `ValueError`). Elimina `format.md` si existe (`unlink(missing_ok=True)`) y devuelve el estado resultante de `read_instruction_file({"id": "format"})` más `"instructions": get_effective_instructions()`.
  - **Guardar edición desde `ChatTextView`:** `{"id": id, "text": str, "expected": str}`:
    1. Comprobar concurrencia optimista: calcular el `sha256` actual (bytes en disco si el fichero existe, o bytes UTF-8 del texto predeterminado de ese `id` si no existe). Si `expected != current_sha256`, lanzar `FileConflictError` (convertido en `FILE_CONFLICT_CODE = -32004` por `dispatch_files` en [`py/tools/project_files.py`](../py/tools/project_files.py)).
    2. Normalizar saltos de línea a LF (`text = text.replace("\r\n", "\n").replace("\r", "\n")`) y validar `len(text) <= max_chars_of(id)` (`N` permitido, `N+1` lanza `ValueError`).
    3. Higiene en disco:
       - En `'format'`: si `text.strip() == ""` o `text.strip() == DEFAULT_FORMAT_PROMPT`, borrar `format.md` (`unlink(missing_ok=True)`) para volver a estado no personalizado (`customized = False`).
       - En `'global'` y `'learned'`: si `text.strip() == ""`, borrar el fichero (`unlink(missing_ok=True)`).
       - En caso contrario: crear `get_instructions_dir()` con `mode=0o700` si falta y escribir atómicamente con permisos `0o600` (`_write_private_text`).
    4. Devolver `{**read_instruction_file({"id": id}), "instructions": get_effective_instructions()}`.

### 3.2. Enrutamiento RPC, `initialize` y modo ejecución (`RunSession` / CLI)
- En [`py/server/rpc.py`](../py/server/rpc.py) y [`py/tools/project_files.py`](../py/tools/project_files.py):
  - Añadir prefijo `("zerochat/instructions/", dispatch_files)` en `rpc.py` y las rutas `"zerochat/instructions/read"` y `"zerochat/instructions/write"` en `dispatch_files` para reutilizar el mapeo único de `FileConflictError` → `FILE_CONFLICT_CODE` y `ValueError`/`OSError` → `-32602`.
  - `RUNNER_ALLOWED_METHODS` en [`py/auth/tokens.py`](../py/auth/tokens.py) **no** añade `zerochat/instructions/*`.
  - En `_initialize` (`py/server/rpc.py`), incluir `"instructions": get_effective_instructions()`.
- En [`py/run_mode/state.py`](../py/run_mode/state.py):
  - Propiedad `RunSession.is_agent_run` (`bool(self.agent or self.track_run)`): `True` en `--run-file` y al reanudar conversaciones de agente; `False` en `--prompt`, `--conversation` de chat humano y ejecuciones en segundo plano lanzadas desde la interfaz (`zerochat/run/start`).
  - En `_rpc_prompt` (`zerochat/run/prompt`), añadir `"is_agent_run": session.is_agent_run` y `"system_prompt": session.system_data_prompt` (el manual `<!-- system -->` del run-file o `None`).
- En [`py/run_mode/acp_run.py`](../py/run_mode/acp_run.py) (`_system_instructions`):
  - Leer `inst = get_effective_instructions()`.
  - Piezas en orden:
    1. `inst["format"]` (siempre).
    2. Si `session.is_agent_run`: `session.system_data_prompt` (si no vacío).
       Si `not session.is_agent_run`: `inst["global"]` (si no vacío) y, si `inst["learned"]` no está vacío, `f"{LEARNED_INSTRUCTIONS_HEADER}\n{inst['learned']}"`.
    3. `project_block`, `skills_block`, `ask_user_note` (como hoy).
- **Retirada de `systemDataPrompt` del proyecto (en M117-T5, sincronizada con el frontend):**
  - Quitar `"systemDataPrompt"` de `PROJECT_ENVIRONMENT_FIELDS` y `_PROJECT_ENV_VALIDATORS` en [`py/storage/db.py`](../py/storage/db.py) (conservando `validate_project_prompt` y `MAX_PROJECT_PROMPT_LENGTH` para el manual `<!-- system -->` de `run_file.py` y `launch_agent`).
  - Eliminar `run_project_environment` de `py/run_mode/state.py` y su uso en `py/server/rpc.py`.

---

## 4. Contratos de frontend (`js/`) e interfaz

### 4.1. Estado, persistencia y motor (`js/defaults.js`, `js/storage.js`, `js/config-store.js`, `js/mcp.js`, `js/run-mode.js`, `js/chat-engine.js`)
- `ChatStorage`: `loadInstructions()` / `saveInstructions(instructions)` sobre `localStorage` clave `instructions_v1` (se limpia en `clearAllData` igual que el resto de claves `zerochat_*`).
- `ChatConfig`:
  - Retirar `systemDataPrompt` de `CONFIG_DEFAULTS`, `normalizeProjectEnvironment`, `projectEnvironmentPatch` y `normalize`.
  - Añadir en `CONFIG_DEFAULTS` y `normalize`:
    - `instructions: Object.freeze({ format: DEFAULT_FORMAT_PROMPT, formatCustomized: false, global: '', learned: '' })`
    - `isAgentRun: false`, `agentSystemPrompt: ''` (solo usados en memoria con `sessionOnly: true` por `js/run-mode.js` al recibir `is_agent_run` y `system_prompt` de `zerochat/run/prompt`).
  - En `ChatConfig.initialize()`, hidratar `instructions` desde `Storage.loadInstructions()` (con respaldo a `DEFAULT_FORMAT_PROMPT` si falta `format`).
  - Método `ChatConfig.applyInstructions(serverInstructions)`: normaliza el objeto recibido del servidor (`initialize` o `zerochat/instructions/write`), lo guarda en `Storage.saveInstructions(...)` (salvo en `sessionOnly`) y actualiza `State` (`updateRuntime({ instructions })`).
- `ChatMCP` (`js/mcp.js`): en la respuesta de `initialize`, si viene `result.instructions`, llamar a `ChatConfig.applyInstructions(result.instructions)` (no cambia al cambiar de directorio con `set_directory`, porque las instrucciones son globales).
- `ChatEngine.buildEffectiveMessages` (`js/chat-engine.js`):
  - Sustituir `baseSystemPrompt` por las piezas globales en orden fijo para máxima estabilidad de caché KV:
    1. `formatPrompt`: `appConfig.instructions?.format || DEFAULT_FORMAT_PROMPT` (siempre).
    2. `toolsGuide`: `TOOL_WORKFLOW_INSTRUCTION` (si hay herramientas activas).
    3. Si `appConfig.isAgentRun === true`: `appConfig.agentSystemPrompt` (si no vacío).
       Si `appConfig.isAgentRun !== true`: `appConfig.instructions?.global` (si no vacío) seguido de `${LEARNED_INSTRUCTIONS_HEADER}\n${appConfig.instructions.learned}` (si `learned` no vacío).
    4. `directoryLine`, `projectBlock`, `skillsBlock`, `ragContext`, `dateAnchor` (sin cambios).

### 4.2. Interfaz en `Ajustes › Global › Instrucciones` (`zerochat.html`, `js/ui-settings.js`, `js/app.js`, `js/i18n.js`, `css/`)
- **Barra lateral (`zerochat.html`):** mover el botón `data-section="instructions"` fuera de `.sidebar-settings-project-group` al bloque **Global** (debajo de `notifications` o encima de él).
- **Diálogo de Ajustes (`js/ui-settings.js`):**
  - Quitar `'instructions'` de `PROJECT_SECTIONS` (no lleva insignia de proyecto).
  - Tratar `'instructions'` como sección de aplicación directa (como `'mcp'`, `'notifications'` y `'skills'`): ocultar `#btn-save-settings` salvo cambios pendientes de otra sección, y no marcar el formulario como `dirty` al interactuar dentro de `#settings-instructions`.
  - Retirar `<textarea id="setting-system-data-prompt">`, `#btn-reset-system-data-prompt`, `systemDataPrompt` en `gatherSettingsFormConfig` y `saveProjectEnvironment`, y sus referencias en `ELEMENT_IDS` de `js/app.js`.
  - Contenido de `#settings-instructions`:
    - Párrafo introductorio breve y aviso `#instructions-offline-hint` (visible cuando `mcp.status !== 'connected'`, explicando que sin servidor local se usan en solo lectura las últimas instrucciones sincronizadas y que para editarlas hay que conectar el servidor local).
    - Tres tarjetas (`format.md`, `global-instructions.md`, `learned-instructions.md`), reutilizando el patrón visual de tarjetas de Ajustes:
      1. **`format.md`** — título, descripción de misión, estado (*Predeterminado* / *Personalizado*) + recuento de caracteres / `8.192` y tokens estimados (`ChatContextManager.estimateTextTokens`), botón **Abrir** (deshabilitado sin conexión) y botón **Restablecer** (`hidden` salvo `formatCustomized && connected`, que invoca `zerochat/instructions/write` con `{ id: 'format', reset: true }` y actualiza `ChatConfig.applyInstructions`).
      2. **`global-instructions.md`** — título, descripción de misión, estado (*Vacío* o caracteres / `16.384` + tokens estimados) y botón **Abrir** (deshabilitado sin conexión).
      3. **`learned-instructions.md`** — título, descripción de misión, estado (*Vacío* o caracteres / `4.096` + tokens estimados) y botón **Abrir** (deshabilitado sin conexión).
    - Al pulsar **Abrir** en cualquiera de las tres tarjetas: abrir `ChatTextView.openTextInNewTab` cargando con `zerochat/instructions/read` (`{ id }`) y pasando `onSave` que invoca `zerochat/instructions/write` (`{ id, text, expected }`), convierte `FILE_CONFLICT_CODE` en error con `{ conflict: true }` (reutilizando `filesErrorKey` de `ui-project-panel.js` como ya hace `ui-skills.js`), aplica `result.instructions` con `ChatConfig.applyInstructions` y repinta las métricas de `#settings-instructions` si el diálogo sigue abierto.
  - Limpiar todas las claves i18n ES/EN y selectores CSS que queden huérfanos tras retirar el `<textarea>` antiguo.

---

## 5. Reparto de tareas y validación

1. **M117-T4 (Backend + perfiles CLI):** implementar `get_instructions_dir()`, `py/tools/instructions.py`, rutas `zerochat/instructions/read|write` en `dispatch_files`/`rpc.py`, `instructions` en `initialize`, `is_agent_run` + `system_prompt` en `zerochat/run/prompt` y ensamblaje en `py/run_mode/acp_run.py`. Recompilar `zerochat.py` (`npm run build:backend`) y cubrir en pruebas Python: lectura por defecto sin ficheros en disco, creación `0700`/`0600`, bordes exactos `N` y `N+1` de los 3 topes, borrado automático al dejar vacío o igual a `DEFAULT_FORMAT_PROMPT`, `reset: True`, conflicto `sha256` (`FILE_CONFLICT_CODE`), rechazo de enlaces simbólicos, bloqueo de credencial `runner` y diferencia entre chat humano y `--run-file` en `acp_run`. *(En M117-T4 se mantiene aún `systemDataPrompt` en `PROJECT_ENVIRONMENT_FIELDS` para no romper la UI hasta M117-T5).*
2. **M117-T5 (Motor JS + UI `Ajustes › Global › Instrucciones` + retirada vertical de `systemDataPrompt`):** actualizar `defaults.js`, `storage.js`, `config-store.js`, `mcp.js`, `run-mode.js`, `chat-engine.js`, `zerochat.html`, `ui-settings.js`, `app.js`, `i18n.js` y CSS; retirar en el mismo cambio `systemDataPrompt` de `PROJECT_ENVIRONMENT_FIELDS` y `run_project_environment` en `py/` (`npm run build:backend`); añadir comprobación de paridad JS-Python de constantes `INSTRUCTION_*` / `DEFAULT_FORMAT_PROMPT` / `MAX_*_INSTRUCTIONS_CHARS` en `test_backend_hygiene.js`, pruebas unitarias/integración de `buildEffectiveMessages` (chat humano vs `isAgentRun`, con y sin conexión) y pruebas Playwright de `Ajustes › Global › Instrucciones` y apertura/guardado/restablecimiento con `ChatTextView`.
3. **M117-T6 (Documentación y cierre de la estructura):** actualizar `docs/architecture.md`, `py/README.md`, `js/README.md` y `help/` (español e inglés), eliminar `docs/M117-instrucciones.md` y verificar en verde `npm run lint`, `test:unit`, `test:architecture`, `test:integration`, `test:infrastructure` y `test:browser`.
4. **M117-T7 (Tarea posterior a estudiar):** estudiar y definir con el usuario el proceso automatizado de aprendizaje (`learn`) sobre `learned-instructions.md`.
