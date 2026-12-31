/**
 * Modo proyecto: detecta .zerochat/task.py en el directorio de trabajo del servidor local,
 * lee también .zerochat/state.md y AGENTS.md (normas y protocolo de memoria, comunes a todos los agentes),
 * publica el resultado en el slice `project` de ChatState y construye el bloque que se inyecta en el
 * prompt de sistema. Los ficheros se leen en una sola consulta `zerochat/project/context` (o con el
 * estado entregado en `initialize` y `zerochat/project/set_directory`), sujeta a las reglas de
 * lectura de `read_file` sin abrir retos interactivos: si pide confirmación o se deniega, el estado
 * pasa a `no_access`.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'));
  } else {
    root.ChatProjectContext = factory(root.ChatUtils);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  const { resolveDep, projectName } = Utils;

  const MEMORY_DIR = '.zerochat';
  const STATE_FILE = `${MEMORY_DIR}/state.md`;
  const PLAN_FILE = `${MEMORY_DIR}/plan.md`;
  const LOG_FILE = `${MEMORY_DIR}/log.md`;
  const READ_TOOL = 'read_file';
  const WRITE_TOOL = 'write_file';

  const SUMMARIZER_PROJECT_ADDENDUM = `Project mode is active. Add a final section "Pending project records" listing task status changes (by task ID), plan changes and decisions from the dialogue that were not confirmed as written to ${PLAN_FILE}, ${LOG_FILE} or ${STATE_FILE}. Write "none" if there are none.`;

  const getI18n = () => resolveDep('ChatI18n', './i18n.js');

  function projectSkillPrompt(skill, cwd, task) {
    const language = getI18n().getLanguage().toLowerCase().startsWith('es') ? 'Spanish' : 'English';
    return [
      `Read ~/zerochat/skills/zerochat/${skill}/SKILL.md with read_file and follow it to ${task}.`,
      `Project root: ${JSON.stringify(cwd)}.`,
      `Use ${language} for replies and project text. Keep the "## Project memory" heading and commands intact.`,
      'If the skill is unavailable, stop and explain. Wait for my approval of the proposal before writing.'
    ].join('\n');
  }

  function buildPromptBlock(project) {
    return project?.status === 'ready' ? project.block || '' : '';
  }

  /**
   * Estado del proyecto a partir de la configuración, el servidor local y la lectura de
   * .zerochat/task.py, cuya existencia marca el proyecto como inicializado
   * (`helperRead.status`: ok | missing | denied | unavailable | error).
   */
  function computeStatus({ projectMode = false, cwd = '', noProject = false, readAvailable = false, helperRead = null } = {}) {
    // La carpeta general solo agrupa chats sueltos: nunca tiene memoria de proyecto.
    if (noProject) return 'no_project';
    if (!projectMode) return 'disabled';
    if (!cwd || !readAvailable) return 'unavailable';
    switch (helperRead?.status) {
      case 'ok': return 'ready';
      case 'missing': return 'missing';
      case 'denied': return 'no_access';
      case 'unavailable': return 'unavailable';
      default: return 'error';
    }
  }

  function createProjectContext() {
    const getState = () => resolveDep('ChatState', './state.js');
    const getConfig = () => resolveDep('ChatConfig', './config-store.js');
    const getAgentCore = () => resolveDep('ChatAgentCore', './agent-core.js');
    const getSecurity = () => resolveDep('ChatToolSecurity', './tool-security.js').manager;
    const getMcp = () => resolveDep('ChatMCP', './mcp.js').manager;

    let refreshSequence = 0;
    let skillsSequence = 0;
    let skillsState = null;

    const getTool = name => getAgentCore().registry.getTool(name);

    function getAvailableTool(name, config = getConfig().getActive()) {
      const registry = getAgentCore().registry;
      const tool = registry.getTool(name);
      return tool && registry.isToolEnabledNow(tool, config) ? tool : null;
    }

    function getCwd() {
      const mcp = getState().get('mcp');
      return mcp.status === 'connected' ? String(mcp.serverInfo?.cwd || '').trim() : '';
    }

    const isNoProject = (cwd, noProjectDir) => {
      if (!cwd) return false;
      if (noProjectDir !== undefined) return Boolean(noProjectDir) && cwd === String(noProjectDir);
      return resolveDep('ChatMCP', './mcp.js').projectOfDirectory(cwd) === '';
    };

    function publish(patch) {
      const State = getState();
      State.setProjectContext({ ...patch, checkedAt: Date.now() });
      return State.get('project');
    }

    /**
     * Fija el estado del proyecto a partir de la instantánea entregada por el servidor
     * (`initialize`, `set_directory`, `environment/set` o `security/update`), sin peticiones extra.
     */
    function applySnapshot(cwd, helperRead, options = {}) {
      const cleanCwd = String(cwd || '').trim();
      const noProject = isNoProject(cleanCwd, options.noProjectDir);
      const projectMode = options.projectMode !== undefined
        ? options.projectMode === true
        : getConfig().getActive().projectMode === true;
      const status = computeStatus({
        projectMode,
        cwd: cleanCwd,
        noProject,
        readAvailable: Boolean(cleanCwd && helperRead) && helperRead.status !== 'unavailable',
        helperRead
      });
      return publish({
        cwd: cleanCwd,
        status,
        error: status === 'error' ? (helperRead?.error || '') : '',
        block: status === 'ready' ? (helperRead?.block || '') : ''
      });
    }

    /**
     * Recalcula y publica el estado del proyecto bajo demanda (p. ej. tras finalizar la inicialización
     * de un proyecto que estaba en `missing`). Las llamadas solapadas no se pisan: solo publica la más reciente.
     */
    async function refresh(options = {}) {
      const sequence = ++refreshSequence;
      const config = getConfig().getActive();
      const cwd = getCwd();
      const base = {
        projectMode: config.projectMode === true,
        cwd,
        noProject: isNoProject(cwd),
        readAvailable: Boolean(getTool(READ_TOOL)) && config.enabledTools?.[READ_TOOL] !== false
      };

      const preliminary = computeStatus({ ...base, helperRead: { status: 'ok' } });
      if (preliminary !== 'ready') return publish({ cwd, status: preliminary, error: '', block: '' });

      let response;
      try {
        response = await getMcp().request(
          'zerochat/project/context',
          {},
          options.signal ? { signal: options.signal } : {}
        );
      } catch (error) {
        response = { status: 'error', error: error?.message || String(error) };
      }
      if (sequence !== refreshSequence || getCwd() !== cwd) return getState().get('project');
      const latestConfig = getConfig().getActive();
      const latestBase = {
        projectMode: latestConfig.projectMode === true,
        cwd,
        noProject: isNoProject(cwd),
        readAvailable: Boolean(getTool(READ_TOOL)) && latestConfig.enabledTools?.[READ_TOOL] !== false
      };

      const status = computeStatus({ ...latestBase, helperRead: response });
      if (status !== 'ready') {
        if (status === 'error') console.warn('[ProjectContext] Could not read project context:', response?.error);
        return publish({ cwd, status, error: status === 'error' ? (response?.error || '') : '', block: '' });
      }

      return publish({ cwd, status, error: '', block: response.block || '' });
    }

    /**
     * Lee el bloque fresco de `AGENTS.md` y `.zerochat/state.md` para el turno en curso sin modificar
     * `ChatState.project` ni el indicador de la carpeta en la cabecera.
     */
    async function readTurnProjectContext(config, options = {}) {
      const cwd = getCwd();
      if (!cwd || config?.projectMode !== true || isNoProject(cwd) || !getAvailableTool(READ_TOOL, config)) return null;
      const current = getState().get('project');
      if (current.cwd === cwd && current.status !== 'ready' && current.status !== 'disabled') return null;
      try {
        const response = await getMcp().request(
          'zerochat/project/context',
          {},
          options.signal ? { signal: options.signal } : {}
        );
        if (response?.status === 'ok') {
          return { cwd, status: 'ready', error: '', block: response.block || '' };
        }
        return null;
      } catch (error) {
        console.warn('[ProjectContext] Could not read turn project context:', error?.message || String(error));
        return current.cwd === cwd && current.status === 'ready' ? current : null;
      }
    }

    function canInitialize() {
      const cwd = getCwd();
      return Boolean(cwd && !isNoProject(cwd) && getAvailableTool(READ_TOOL) && getAvailableTool(WRITE_TOOL));
    }

    /**
     * Inicializa el proyecto en estado `missing`: tras confirmar, concede lectura y escritura
     * solo en <cwd>/.zerochat y envía el prompt de arranque como mensaje visible. El resto de
     * escrituras, como AGENTS.md, siguen pasando por la política de seguridad vigente.
     */
    async function initialize({ askConfirmation, sendPrompt, startConversation, isBusy, template = 'default' } = {}) {
      if (typeof askConfirmation !== 'function' || typeof sendPrompt !== 'function') throw new TypeError('initialize requires askConfirmation and sendPrompt');
      const State = getState();
      const project = State.get('project');
      const cwd = project.cwd;
      if (project.status !== 'missing' || !cwd || !canInitialize()) return { ok: false, reason: 'unavailable' };

      const rule = `RW:./${MEMORY_DIR}`;
      if (!await askConfirmation({ cwd, rule })) return { ok: false, reason: 'cancelled' };

      // El servidor o la conversación pueden haber cambiado durante la confirmación.
      const current = State.get('project');
      if (current.cwd !== cwd || current.status !== 'missing' || isBusy?.() || !canInitialize()) {
        return { ok: false, reason: 'state-changed' };
      }
      await getSecurity().addDirectoryRule(rule);
      if (typeof startConversation === 'function') await startConversation();
      const mode = template === 'agent' ? 'agent' : 'software';
      await sendPrompt(projectSkillPrompt('project-init', cwd, `initialize project mode for a project of type ${mode}`));
      return { ok: true, rule };
    }

    function canChangeDirectory() {
      return Boolean(getCwd());
    }

    /**
     * Cambia el directorio del proyecto a petición del usuario: el servidor local mueve el
     * proceso y la shell, y el gestor MCP publica el nuevo directorio, que recalcula el proyecto.
     */
    async function changeDirectory({ askPath, isBusy } = {}) {
      if (typeof askPath !== 'function') throw new TypeError('changeDirectory requires askPath');
      const cwd = getCwd();
      if (!cwd || !canChangeDirectory() || isBusy?.()) return { ok: false, reason: 'unavailable' };

      const answer = await askPath(cwd);
      const path = typeof answer === 'string' ? answer.trim() : '';
      if (!path || path === cwd) return { ok: false, reason: 'cancelled' };
      // El servidor o la conversación pueden haber cambiado mientras se escribía la ruta.
      if (getCwd() !== cwd || isBusy?.() || !canChangeDirectory()) return { ok: false, reason: 'state-changed' };

      try {
        const result = await getMcp().setProjectDirectory(path);
        return { ok: true, cwd: String(result?.cwd || '') };
      } catch (error) {
        // El aviso muestra el motivo del servidor sin el prefijo técnico del cliente JSON-RPC.
        return { ok: false, reason: 'error', error: resolveDep('ChatMCP', './mcp.js').errorReason(error) };
      }
    }

    function canCompact() {
      return Boolean(getCwd() && getAvailableTool(READ_TOOL) && getAvailableTool(WRITE_TOOL));
    }

    /**
     * Lanza la simplificación y compactación de memoria en estado `ready`: tras confirmar,
     * envía el prompt de saneamiento para condensar hitos en plan.md y rotar log.md.
     */
    async function compact({ askConfirmation, sendPrompt, startConversation, isBusy } = {}) {
      if (typeof askConfirmation !== 'function' || typeof sendPrompt !== 'function') throw new TypeError('compact requires askConfirmation and sendPrompt');
      const State = getState();
      const project = State.get('project');
      const cwd = project.cwd;
      if (project.status !== 'ready' || !cwd || !canCompact()) return { ok: false, reason: 'unavailable' };

      const name = projectName(cwd);
      if (!await askConfirmation({ cwd, name })) return { ok: false, reason: 'cancelled' };

      const current = State.get('project');
      if (current.cwd !== cwd || current.status !== 'ready' || isBusy?.() || !canCompact()) {
        return { ok: false, reason: 'state-changed' };
      }
      if (typeof startConversation === 'function') await startConversation();
      await sendPrompt(projectSkillPrompt('project-compact', cwd, 'simplify project memory'));
      return { ok: true };
    }

    /**
     * «Actualizar normas» en estado `ready`: tras confirmar, pide al agente que lleve task.py, la sección estándar de
     * AGENTS.md y, si hay agents/, sus plantillas y el contrato de herramientas a la versión actual, conservando lo propio.
     */
    async function updateRules({ askConfirmation, sendPrompt, startConversation, isBusy } = {}) {
      if (typeof askConfirmation !== 'function' || typeof sendPrompt !== 'function') throw new TypeError('updateRules requires askConfirmation and sendPrompt');
      const State = getState();
      const project = State.get('project');
      const cwd = project.cwd;
      if (project.status !== 'ready' || !cwd || !canCompact()) return { ok: false, reason: 'unavailable' };
      if (!await askConfirmation({ cwd, name: projectName(cwd) })) return { ok: false, reason: 'cancelled' };
      const current = State.get('project');
      if (current.cwd !== cwd || current.status !== 'ready' || isBusy?.() || !canCompact()) {
        return { ok: false, reason: 'state-changed' };
      }
      if (typeof startConversation === 'function') await startConversation();
      await sendPrompt(projectSkillPrompt('project-update', cwd, 'update project rules'));
      return { ok: true };
    }

    function canDeleteProject() {
      const cwd = getCwd();
      return Boolean(cwd && !isNoProject(cwd));
    }

    async function deleteProject({ path = '', askDeleteOptions, askConfirmPath, afterDelete, isBusy } = {}) {
      if (typeof askDeleteOptions !== 'function' || typeof askConfirmPath !== 'function') {
        throw new TypeError('deleteProject requires askDeleteOptions and askConfirmPath');
      }
      const explicitPath = String(path || '').trim();
      const target = explicitPath || getCwd();
      if (!target || isNoProject(target) || isBusy?.()) return { ok: false, reason: 'unavailable' };

      const name = projectName(target);
      const choice = await askDeleteOptions({ cwd: target, name });
      if (!choice?.accepted) return { ok: false, reason: 'cancelled' };

      const deleteDirectory = choice.checkboxChecked === true;
      let confirmPath = '';
      if (deleteDirectory) {
        const typed = await askConfirmPath({ cwd: target, name });
        if (typed === null) return { ok: false, reason: 'cancelled' };
        if (String(typed).trim() !== target) return { ok: false, reason: 'path-mismatch' };
        confirmPath = target;
      }

      if (isBusy?.() || (!explicitPath && (getCwd() !== target || !canDeleteProject()))) return { ok: false, reason: 'state-changed' };

      try {
        const result = await getMcp().deleteProjectDirectory({ path: explicitPath, deleteDirectory, confirmPath });
        if (typeof afterDelete === 'function') await afterDelete(result);
        return { ok: true, ...result };
      } catch (error) {
        return { ok: false, reason: 'error', error: resolveDep('ChatMCP', './mcp.js').errorReason(error) };
      }
    }

    async function relocateProject({ fromPath = '', toPath = '', afterRelocate, isBusy } = {}) {
      const from = String(fromPath || '').trim() || getCwd();
      const to = String(toPath || '').trim();
      if (!from || !to || from === to || isNoProject(from) || isNoProject(to) || isBusy?.()) {
        return { ok: false, reason: 'unavailable' };
      }
      try {
        const result = await getMcp().relocateProjectDirectory({ fromPath: from, toPath: to });
        if (typeof afterRelocate === 'function') await afterRelocate(result);
        return { ok: true, ...result };
      } catch (error) {
        return { ok: false, reason: 'error', error: resolveDep('ChatMCP', './mcp.js').errorReason(error) };
      }
    }

    /**
     * Refresca el catálogo de skills legibles desde el servidor local (independiente de projectMode,
     * también en general). Aprovecha la copia recién entregada por initialize o set_directory una vez.
     */
    async function refreshSkills(options = {}) {
      const sequence = ++skillsSequence;
      const cwd = getCwd();
      if (!cwd || !getAvailableTool(READ_TOOL)) {
        skillsState = null;
        return null;
      }
      if (skillsState && skillsState.cwd !== cwd) skillsState = null;
      const cached = getMcp().takeSkills(cwd);
      let response;
      try {
        response = cached || await getMcp().request(
          'zerochat/skills/list',
          {},
          options.signal ? { signal: options.signal } : {}
        );
      } catch (error) {
        console.warn('[ProjectContext] Could not read skills:', error?.message || String(error));
        return skillsState?.cwd === cwd ? skillsState.data : null;
      }
      if (sequence !== skillsSequence) return skillsState?.cwd === cwd ? skillsState.data : null;
      if (!getAvailableTool(READ_TOOL) || getCwd() !== cwd) {
        if (!getAvailableTool(READ_TOOL)) skillsState = null;
        return null;
      }
      const data = response && Array.isArray(response.skills) ? response : null;
      skillsState = data ? { cwd, data } : null;
      return data;
    }

    /**
     * Lo que un turno recibe del proyecto, igual en la interfaz y en el runner de Node: `projectContext`, la
     * instantánea de normas y estado si el modo proyecto está activo (o null), `projectDirectory`, la carpeta del
     * servidor contra la que se resuelven las rutas relativas de las herramientas locales, y `skills`, el catálogo
     * de skills legibles con `read_file`.
     */
    function turnContext(config, projectContextOverride = undefined) {
      const cwd = getCwd();
      const project = projectContextOverride !== undefined ? projectContextOverride : getState().get('project');
      const sameProject = project?.cwd === cwd && resolveDep('ChatMCP', './mcp.js').localToolsAvailable();
      return {
        projectContext: config?.projectMode === true && sameProject ? project : null,
        projectDirectory: cwd,
        skills: cwd && skillsState?.cwd === cwd && getAvailableTool(READ_TOOL) ? skillsState.data : null
      };
    }

    return { applySnapshot, refresh, readTurnProjectContext, refreshSkills, turnContext, canInitialize, initialize, canCompact, compact, updateRules, canChangeDirectory, changeDirectory, canDeleteProject, deleteProject, relocateProject };
  }

  return {
    SUMMARIZER_PROJECT_ADDENDUM,
    computeStatus,
    buildPromptBlock,
    ...createProjectContext()
  };
}));
