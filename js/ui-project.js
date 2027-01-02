/**
 * Coordinador de la interfaz del modo proyecto: seguimiento de carpeta por conversación,
 * acciones del panel de proyecto (inicializar, actualizar normas, compactar, cambiar o borrar carpeta)
 * y renderizado bajo demanda sobre UIProjectPanel.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'));
  } else {
    root.ChatUIProject = factory(root.ChatUtils, root.ChatI18n);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n) {
  'use strict';

  const { resolveDep } = Utils;
  const { t } = I18n;

  const getState = () => resolveDep('ChatState', './state.js');
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getDialogs = () => resolveDep('ChatDialogs', './ui-dialogs.js');
  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const getProjectContext = () => resolveDep('ChatProjectContext', './project-context.js');
  const getServerRun = () => resolveDep('ChatServerRun', './server-run.js');
  const getUIProjectPanel = () => resolveDep('ChatUIProjectPanel', './ui-project-panel.js');

  const getServerCwd = () => getState().get('mcp').serverInfo?.cwd || '';

  /** Lleva el servidor a la carpeta `project` (si hay servidor y es otra) y avisa si ya no existe. */
  async function openProjectDirectory(project) {
    const cwd = getServerCwd();
    if (!project || !cwd || project === cwd) return;
    try {
      await getMCP().manager.setProjectDirectory(project);
    } catch (error) {
      const reason = getMCP().errorReason(error);
      await getDialogs().alert(t('conversation_project_unavailable', { project, error: reason }), { type: 'warning' });
    }
  }

  /**
   * Abrir una conversación de otro proyecto lleva el servidor a su carpeta, y una sin proyecto a la carpeta general.
   * Si ya no existe, se avisa y la conversación se queda sin herramientas locales (localToolsAvailable),
   * nunca en otra carpeta.
   */
  function followConversationProject(conversation) {
    if (!conversation) return Promise.resolve();
    return openProjectDirectory(getMCP().directoryOfProject(conversation.project));
  }

  function refreshProjectContext() {
    getProjectContext().refresh().catch(error => console.warn('[App] Could not refresh project context:', error));
  }

  /** El botón de la cabecera siempre; el panel solo con el diálogo abierto (renderizado bajo demanda). */
  function renderProjectPanel(elements) {
    const State = getState();
    const MCP = getMCP();
    const ProjectContext = getProjectContext();
    const UIProjectPanel = getUIProjectPanel();
    const config = getConfig().getActive();
    const project = State.get('project');
    UIProjectPanel.syncProjectButton(elements, config, project);
    UIProjectPanel.syncWelcomeProject(elements, config, project);
    if (!UIProjectPanel.isOpen(elements)) return;
    UIProjectPanel.renderProjectPanel(elements, {
      config,
      project,
      recentProjects: State.get('sessions').list.map(session => session.project),
      generalDir: MCP.directoryOfProject(''),
      canInitialize: ProjectContext.canInitialize(),
      canCompact: ProjectContext.canCompact(),
      canChangeDirectory: ProjectContext.canChangeDirectory(),
      canDeleteProject: ProjectContext.canDeleteProject(),
      busy: getServerRun().isComposerBusy()
    });
  }

  function createPanelHandlers({ elements, createNewSession, removeProjectSessions, refreshSessions, getChatHistory, submitComposerText }) {
    const Config = getConfig();
    const Dialogs = getDialogs();
    const ProjectContext = getProjectContext();
    const isBusy = () => getServerRun().isComposerBusy();
    const startConversation = async () => {
      if (getChatHistory().some(message => message.role !== 'system')) await createNewSession();
    };

    const runInitialize = async template => {
      try {
        const confirmKey = template === 'agent' ? 'project_initialize_agent_confirm' : 'project_initialize_confirm';
        await ProjectContext.initialize({
          template,
          askConfirmation: ({ cwd, rule }) => Dialogs.confirm(t(confirmKey, { cwd, dir: rule.slice(3) })),
          isBusy,
          startConversation,
          sendPrompt: submitComposerText
        });
      } catch (error) {
        console.error('[App] Project initialization failed:', error);
        await Dialogs.alert(error?.message || String(error), { type: 'error' });
      }
    };

    return {
      async toggle(enabled) {
        const previous = Config.getActive().projectMode === true;
        const projectMode = Boolean(enabled);
        Config.updateRuntime({ projectMode });
        try {
          await getMCP().manager.saveProjectEnvironment({ projectMode });
        } catch (error) {
          console.warn('[App] Could not save project mode:', error);
          Config.updateRuntime({ projectMode: previous });
        }
      },
      async selectDirectory(path) {
        try {
          const result = await ProjectContext.changeDirectory({
            askPath: () => path,
            isBusy
          });
          if (result?.reason === 'error') {
            await Dialogs.alert(t('project_directory_error', { error: result.error }), { type: 'error' });
          }
          // En la carpeta nueva se empieza siempre un chat nuevo, también desde uno vacío.
          if (result?.ok) await createNewSession();
          return result;
        } catch (error) {
          console.error('[App] Project directory change failed:', error);
          await Dialogs.alert(error?.message || String(error), { type: 'error' });
          return { ok: false, reason: 'error' };
        }
      },
      initialize() {
        const mode = elements.projectModePanel.querySelector('#project-init-template')?.value === 'agent' ? 'agent' : 'default';
        return runInitialize(mode);
      },
      async deleteProject(path = '') {
        try {
          const result = await ProjectContext.deleteProject({
            path,
            askDeleteOptions: ({ cwd, name }) => Dialogs.confirm(t('project_delete_confirm', { cwd, name }), {
              type: 'warning',
              checkbox: t('project_delete_dir_checkbox'),
              checkboxDefault: false
            }),
            askConfirmPath: ({ cwd }) => Dialogs.prompt(t('project_delete_dir_prompt', { cwd }), '', { type: 'warning' }),
            afterDelete: async deleted => {
              if (typeof removeProjectSessions === 'function') {
                await removeProjectSessions(deleted?.deleted, deleted?.deletedConversationIds || []);
              }
              renderProjectPanel(elements);
            },
            isBusy
          });
          if (result?.reason === 'path-mismatch') {
            await Dialogs.alert(t('project_delete_dir_mismatch'), { type: 'warning' });
          } else if (result?.reason === 'error') {
            await Dialogs.alert(t('project_delete_error', { error: result.error }), { type: 'error' });
          }
        } catch (error) {
          console.error('[App] Project deletion failed:', error);
          await Dialogs.alert(error?.message || String(error), { type: 'error' });
        }
      },
      async relocateProject(fromPath, toPath) {
        try {
          const result = await ProjectContext.relocateProject({
            fromPath,
            toPath,
            afterRelocate: async () => {
              if (typeof refreshSessions === 'function') await refreshSessions();
              renderProjectPanel(elements);
            },
            isBusy
          });
          if (result?.reason === 'error') {
            await Dialogs.alert(t('project_relocate_error', { error: result.error }), { type: 'error' });
          }
          return result;
        } catch (error) {
          console.error('[App] Project relocation failed:', error);
          await Dialogs.alert(error?.message || String(error), { type: 'error' });
          return { ok: false, reason: 'error' };
        }
      },
      async updateRules() {
        try {
          await ProjectContext.updateRules({
            askConfirmation: ({ name }) => Dialogs.confirm(t('project_update_rules_confirm', { name })),
            isBusy,
            startConversation,
            sendPrompt: submitComposerText
          });
        } catch (error) {
          console.error('[App] Project rules update failed:', error);
          await Dialogs.alert(error?.message || String(error), { type: 'error' });
        }
      },
      async compact() {
        try {
          await ProjectContext.compact({
            askConfirmation: ({ name }) => Dialogs.confirm(t('project_compact_confirm', { name })),
            isBusy,
            startConversation,
            sendPrompt: submitComposerText
          });
        } catch (error) {
          console.error('[App] Project compaction failed:', error);
          await Dialogs.alert(error?.message || String(error), { type: 'error' });
        }
      }
    };
  }

  function subscribe(elements) {
    const State = getState();
    const Config = getConfig();
    const Dialogs = getDialogs();
    const render = () => renderProjectPanel(elements);

    // Si la carpeta del proyecto desaparece, la pestaña vuelve al proyecto por defecto y se avisa una vez.
    getMCP().manager.onProjectLost = async ({ project, fallback }) => {
      await Dialogs.alert(t('project_folder_missing', { project, fallback }), { type: 'warning' });
    };
    State.subscribe(
      state => ({ status: state.mcp.status, cwd: state.mcp.status === 'connected' ? state.mcp.serverInfo?.cwd || '' : '' }),
      ({ status, cwd }) => {
        const current = State.get('project');
        if (status !== 'connected') {
          if (current.cwd || current.status !== 'unavailable') getProjectContext().applySnapshot('', null);
          else render();
        } else if (cwd && current.cwd !== cwd) {
          getProjectContext().applySnapshot(cwd, null);
        } else {
          render();
        }
      }
    );
    State.subscribe('project', render);
    // Al terminar un turno (en navegador o en servidor/CLI) sobre un proyecto sin inicializar,
    // comprobar si se acaba de crear .zerochat/task.py.
    State.subscribe(
      () => getServerRun().isComposerBusy(),
      (busy, wasBusy) => {
        if (wasBusy && !busy && State.get('project').status === 'missing') refreshProjectContext();
        // Los controles de cambio de carpeta solo están activos sin generación en curso.
        render();
      }
    );
    Config.subscribe(() => render());
    // Estado inicial coherente sin conexión y sin peticiones RPC.
    getProjectContext().applySnapshot('', null);
    render();
  }

  return {
    followConversationProject,
    refreshProjectContext,
    renderProjectPanel,
    createPanelHandlers,
    subscribe
  };
});
