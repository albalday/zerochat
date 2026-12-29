/**
 * Diálogo de ajustes (instrucciones, herramientas, servidor local y permisos), tema e idioma.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'));
  } else {
    root.ChatUISettings = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons) {
  'use strict';

  const { resolveDep, escapeHtml, projectName, NO_PROJECT_NAME } = Utils;
  const { t } = I18n;

  const getState = () => resolveDep('ChatState', './state.js');

  const getAgentCore = () => resolveDep('ChatAgentCore', './agent-core.js');
  const getStorage = () => resolveDep('ChatStorage', './storage.js');
  const getDialogs = () => resolveDep('ChatDialogs', './ui-dialogs.js');
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const getUIMcp = () => resolveDep('ChatUIMcp', './ui-mcp.js');
  const getToolSecurity = () => resolveDep('ChatToolSecurity', './tool-security.js');
  const getSidebar = () => resolveDep('ChatUISidebar', './ui-sidebar.js');
  const getUIConnection = () => resolveDep('ChatUIConnection', './ui-connection.js');
  const getUISkills = () => resolveDep('ChatUISkills', './ui-skills.js');

  const SECTION_TITLES = { instructions: 'settings_instructions', tools: 'settings_tools', skills: 'settings_skills', connection: 'settings_connection', notifications: 'settings_notifications', mcp: 'settings_mcp', permissions: 'settings_permissions' };
  const PROJECT_SECTIONS = new Set(['tools', 'skills', 'mcp', 'permissions']);

  const IMMEDIATE_SECTIONS = new Set(['instructions', 'mcp', 'notifications', 'skills']);

  const markActive = (buttons, attribute, value) => buttons.forEach(button => button.classList.toggle('active', button.getAttribute(attribute) === value));

  function applyTheme(elements, theme) {
    const effective = theme === 'dark' ? 'dark' : 'light';
    if (effective === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
    markActive(elements.themeButtons, 'data-theme', effective);
    return effective;
  }

  /** Cambia el idioma de la interfaz; ChatI18n traduce los textos marcados con data-i18n*. */
  function applyLanguage(elements, lang) {
    const target = I18n.setLanguage(lang === 'en' ? 'en' : 'es');
    markActive(elements.langButtons, 'data-lang', target);
    syncProjectScopeLabels(elements);
    refreshVisibleInstructions(elements);
    if (elements.settingsDialog?.open && elements.settingsDialog?.dataset?.section === 'skills') {
      getUISkills().render(elements.settingsDialog);
    }
    return target;
  }

  /**
   * Interruptores de las herramientas nativas que se configuran en los ajustes. Una que sustituye ahora una
   * herramienta MCP activa (`replaces` de su servicio) lo dice, para que no parezca un fallo que el modelo no la use.
   */
  function renderAgentToolsUI(container, appConfig) {
    const AgentCore = getAgentCore();
    const tools = AgentCore.registry.listTools().filter(tool => tool.category !== 'mcp' && tool.settings.showInSettings);
    container.innerHTML = tools.map(tool => {
      const { titleKey, descKey, defaultEnabled } = tool.settings;
      const checked = AgentCore.isToolEnabled(appConfig.enabledTools, tool.name, defaultEnabled);
      const replacement = AgentCore.registry.replacementOf(tool, appConfig);
      const replaced = replacement
        ? `<p class="label-hint agent-tool-replaced">${escapeHtml(t('agent_tool_replaced_by', { name: replacement.name }))}</p>`
        : '';
      return `<div class="setting-toggle-card">
        <div class="toggle-card-info">
          <div class="toggle-card-title"><span data-i18n="${escapeHtml(titleKey)}">${escapeHtml(t(titleKey))}</span></div>
          <p class="toggle-card-desc" data-i18n="${escapeHtml(descKey)}">${escapeHtml(t(descKey))}</p>
          ${replaced}
        </div>
        <label class="switch">
          <input type="checkbox" class="agent-tool-checkbox" data-tool-id="${escapeHtml(tool.name)}" ${checked ? 'checked' : ''}>
          <span class="slider"></span>
        </label>
      </div>`;
    }).join('');
  }

  function gatherEnabledToolsFromUI(container) {
    return Object.fromEntries([...container.querySelectorAll('.agent-tool-checkbox')].map(checkbox => [checkbox.dataset.toolId, checkbox.checked]));
  }

  /**
   * Cambios de los campos propios de Ajustes sobre la configuración en ejecución. La conexión y el
   * modelo pertenecen al editor de perfiles, que puede estar mostrando otro perfil.
   */
  function gatherSettingsFormConfig(elements, appConfig, connection) {
    return {
      ...connection,
      enabledTools: {
        ...appConfig.enabledTools,
        ...gatherEnabledToolsFromUI(elements.agentToolsContainer),
        ...gatherEnabledToolsFromUI(elements.mcpToolsContainer),
        ...gatherEnabledToolsFromUI(elements.mcpServersList)
      }
    };
  }

  function activeProjectScope() {
    const mcp = getState().get('mcp');
    const cwd = mcp.status === 'connected' ? String(mcp.serverInfo?.cwd || '').trim() : '';
    const noProjectDir = mcp.status === 'connected' ? String(mcp.serverInfo?.noProjectDir || '').trim() : '';
    const name = !cwd || cwd === noProjectDir ? NO_PROJECT_NAME : projectName(cwd);
    return { cwd, name };
  }

  /** Muestra el proyecto al que pertenecen las reglas de directorio mostradas en Ajustes. */
  function syncDirectoryRulesProject(elements, scope = activeProjectScope()) {
    const badge = elements.mcpDirectoryRulesProject;
    if (!badge) return;
    const { cwd, name } = scope;
    badge.textContent = cwd ? t('settings_group_project', { name }) : '';
    badge.title = cwd;
    badge.hidden = !cwd;
  }

  /** Identifica el proyecto activo tanto en el menú de Ajustes como en el título del diálogo de sección. */
  function syncProjectScopeLabels(elements) {
    const scope = activeProjectScope();
    const { cwd, name } = scope;
    if (elements.sidebarSettingsProjectLabel) {
      elements.sidebarSettingsProjectLabel.textContent = t('settings_group_project', { name });
      elements.sidebarSettingsProjectLabel.title = cwd;
    }
    if (elements.settingsProjectBadge) {
      const inProjectSection = PROJECT_SECTIONS.has(elements.settingsDialog?.dataset?.section || '');
      elements.settingsProjectBadge.textContent = t('settings_group_project', { name });
      elements.settingsProjectBadge.title = cwd;
      elements.settingsProjectBadge.hidden = !inProjectSection;
    }
    syncDirectoryRulesProject(elements, scope);
  }

  /** Al conectar, desconectar o cambiar de proyecto, repinta los secretos si la sección Permisos está a la vista. */
  function refreshVisibleProjectSecrets(elements) {
    if (elements.settingsDialog?.open && elements.settingsDialog?.dataset?.section === 'permissions') {
      refreshProjectSecrets(elements);
    }
  }

  /** Al conectar, desconectar o cambiar de proyecto, repinta los catálogos si la sección Skills está a la vista. */
  function refreshVisibleSkills(elements) {
    if (elements.settingsDialog?.open && elements.settingsDialog?.dataset?.section === 'skills') {
      getUISkills().refresh(elements.settingsDialog);
    }
  }

  function parseDirectoryRulesInput(value) {
    return String(value || '').split(/\r?\n/).map(rule => rule.trim()).filter(Boolean);
  }

  /** Muestra el botón de restablecer solo cuando hay conexión y la lista difiere de la predeterminada. */
  function syncDirectoryRulesResetButton(elements) {
    const btn = elements.btnResetDirectoryRules;
    if (!btn) return;
    const security = getToolSecurity().manager;
    const defaults = security.getDefaultDirectoryRules();
    if (!security.mcpClient || !defaults.length) {
      btn.hidden = true;
      return;
    }
    const current = parseDirectoryRulesInput(elements.mcpDirectoryRules.value);
    btn.hidden = current.length === defaults.length && current.every((rule, i) => rule === defaults[i]);
  }

  const setPermissionDirty = (elements, key, dirty) => { elements.settingsDialog.dataset[key] = String(Boolean(dirty)); };
  const isPermissionDirty = (elements, key) => elements.settingsDialog.dataset[key] === 'true';

  /** Sincroniza el interruptor permitir todo y las reglas de directorios con ChatToolSecurity. */
  function loadPermissionControls(elements, { force = true } = {}) {
    const security = getToolSecurity().manager;
    const toggle = elements.settingsDialog.querySelector('#mcp-allow-all');
    if (force) {
      setPermissionDirty(elements, 'allowAllDirty', false);
      setPermissionDirty(elements, 'directoryRulesDirty', false);
    }
    if (toggle && (force || !isPermissionDirty(elements, 'allowAllDirty'))) {
      toggle.checked = security.getAllowAll();
    }
    syncDirectoryRulesProject(elements);
    if (force || !isPermissionDirty(elements, 'directoryRulesDirty')) {
      elements.mcpDirectoryRules.value = security.getDirectoryRules().join('\n');
      elements.mcpDirectoryRulesError.textContent = '';
    }
    syncDirectoryRulesResetButton(elements);
  }

  /** Al recibir políticas nuevas del proyecto conectado, refresca los controles no editados si Ajustes está abierto. */
  function refreshPermissionControls(elements) {
    if (elements.settingsDialog?.open) loadPermissionControls(elements, { force: false });
  }

  /** Pinta los nombres de los secretos o, si no se pueden gestionar, el motivo (`unavailable`). */
  function renderProjectSecretsList(elements, secrets, unavailable = '') {
    const list = elements.settingsDialog.querySelector('#project-secrets-list');
    const addBtn = elements.settingsDialog.querySelector('#btn-project-secret-add');
    if (!list) return;
    if (addBtn) addBtn.disabled = Boolean(unavailable);
    list.replaceChildren();
    if (unavailable) {
      const hint = document.createElement('p');
      hint.className = 'label-hint';
      hint.textContent = unavailable;
      list.appendChild(hint);
      return;
    }
    if (!secrets.length) {
      const empty = document.createElement('p');
      empty.className = 'label-hint';
      empty.textContent = t('project_secrets_empty');
      list.appendChild(empty);
      return;
    }
    const container = document.createElement('div');
    container.className = 'mcp-server-secrets';
    for (const name of secrets) {
      const row = document.createElement('div');
      row.className = 'mcp-server-secret-row';
      const label = document.createElement('span');
      label.className = 'mcp-server-option-label';
      label.textContent = name;
      const status = document.createElement('span');
      status.className = 'mcp-server-secret-status configured';
      status.textContent = t('mcp_secret_configured');
      const setBtn = document.createElement('button');
      setBtn.type = 'button';
      setBtn.className = 'btn-secondary';
      setBtn.dataset.projectSecretSet = name;
      setBtn.textContent = t('mcp_secret_set');
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-danger-outline';
      delBtn.dataset.projectSecretDelete = name;
      delBtn.textContent = t('mcp_secret_delete');
      row.append(label, status, setBtn, delBtn);
      container.appendChild(row);
    }
    list.appendChild(container);
  }

  async function refreshProjectSecrets(elements) {
    const connected = getState().get('mcp').status === 'connected';
    if (!connected) {
      renderProjectSecretsList(elements, [], t('project_secrets_offline'));
      return;
    }
    try {
      const res = await getMCP().manager.listProjectSecrets();
      renderProjectSecretsList(elements, Array.isArray(res?.secrets) ? res.secrets : []);
    } catch (error) {
      renderProjectSecretsList(elements, [], t('project_secrets_error', { error: error?.message || String(error) }));
    }
  }

  function refreshVisibleInstructions(elements) {
    const dialog = elements.settingsDialog;
    if (!dialog?.open || dialog.dataset.section !== 'instructions') return;
    const pane = dialog.querySelector('#settings-instructions');
    const connected = getState().get('mcp').status === 'connected';
    const { instructions } = getConfig().getActive();
    const Defaults = resolveDep('ChatDefaults', './defaults.js');
    const { estimateTextTokens } = resolveDep('ChatContextManager', './context-manager.js');
    const count = new Intl.NumberFormat(I18n.getLanguage() === 'es' ? 'es-ES' : 'en', { useGrouping: 'always' });
    pane.querySelector('#instructions-offline-hint').hidden = connected;
    pane.querySelector('#btn-reset-format-instructions').hidden = !connected || !instructions.formatCustomized || !instructions.formatSha256;
    for (const id of Defaults.INSTRUCTION_FILE_IDS) {
      const card = pane.querySelector(`[data-instruction="${id}"]`);
      const text = instructions[id];
      const estimate = t('instructions_estimate', {
        chars: count.format([...text].length),
        maxChars: count.format(Defaults[`MAX_${id.toUpperCase()}_INSTRUCTIONS_CHARS`]),
        tokens: count.format(estimateTextTokens(text))
      });
      const status = id === 'format'
        ? t(instructions.formatCustomized ? 'instructions_customized' : 'instructions_default')
        : (text ? '' : t('instructions_empty'));
      card.querySelector('.instruction-status').textContent = instructions.unavailable.includes(id)
        ? t('instructions_unavailable') : [status, estimate].filter(Boolean).join(' · ');
      card.querySelector('[data-open-instruction]').disabled = !connected;
    }
  }

  async function editInstructions(elements, button) {
    if (getState().get('mcp').status !== 'connected') return;
    const card = button.closest('[data-instruction]');
    if (!card) return;
    const id = card.dataset.instruction;
    const manager = getMCP().manager;
    const client = manager.client;
    const request = async (action, params = {}) => {
      if (manager.client !== client || getState().get('mcp').status !== 'connected') {
        throw new Error(t('files_error_unreachable'));
      }
      return manager.request(`zerochat/instructions/${action}`, { id, ...params });
    };
    const write = async params => {
      const result = await request('write', params);
      if (manager.client === client) getConfig().applyInstructions(result.instructions);
      refreshVisibleInstructions(elements);
      return result.sha256;
    };
    try {
      if (button.id === 'btn-reset-format-instructions') {
        button.disabled = true;
        await write({ reset: true, expected: getConfig().getActive().instructions.formatSha256 });
        return;
      }
      let expected;
      await resolveDep('ChatTextView', './text-view.js').openTextInNewTab(async () => {
        const result = await request('read');
        expected = result.sha256;
        return result.text;
      }, {
        title: card.querySelector('strong').textContent,
        loading: t('files_loading'),
        onSave: async text => {
          try {
            expected = await write({ text, expected });
          } catch (error) {
            const key = resolveDep('ChatUIProjectPanel', './ui-project-panel.js').filesErrorKey(error);
            if (key !== 'files_error_conflict') throw error;
            throw Object.assign(new Error(t(key)), { conflict: true });
          }
        }
      });
    } catch (error) {
      const key = resolveDep('ChatUIProjectPanel', './ui-project-panel.js').filesErrorKey(error);
      const message = key === 'files_error_conflict' ? t('instructions_reset_conflict') : t('settings_save_error', { err: error.message });
      await getDialogs().alert(message, { type: 'error' });
    } finally {
      if (button.id === 'btn-reset-format-instructions') button.disabled = false;
    }
  }

  function getNotifyRefs(pane) {
    return {
      offline: pane.querySelector('#notify-offline-hint'),
      fields: pane.querySelector('#notify-fields'),
      status: pane.querySelector('#notify-status-text'),
      urlInput: pane.querySelector('#setting-ntfy-url'),
      tokenInput: pane.querySelector('#setting-ntfy-token'),
      publicInput: pane.querySelector('#setting-notify-public-url'),
      clearUrlBtn: pane.querySelector('#btn-notify-clear-url'),
      clearTokenBtn: pane.querySelector('#btn-notify-clear-token'),
      testBtn: pane.querySelector('#btn-notify-test'),
      feedback: pane.querySelector('#notify-feedback')
    };
  }

  async function refreshNotifySettings(elements) {
    const pane = elements.settingsDialog.querySelector('#settings-notifications');
    if (!pane) return;
    const refs = getNotifyRefs(pane);
    const connected = getState().get('mcp').status === 'connected';
    refs.offline.hidden = connected;
    refs.fields.hidden = !connected;
    refs.feedback.textContent = '';
    if (!connected) return;
    try {
      const data = await getMCP().manager.getNotifySettings();
      applyNotifySettingsUI(refs, data);
    } catch (error) {
      refs.status.textContent = t('notify_status_unconfigured');
      refs.urlInput.value = '';
      refs.tokenInput.value = '';
      refs.publicInput.value = '';
      refs.clearUrlBtn.hidden = true;
      refs.clearTokenBtn.hidden = true;
      refs.testBtn.disabled = true;
      refs.feedback.textContent = t('notify_error', { error: error?.message || String(error) });
    }
  }

  function applyNotifySettingsUI(refs, data) {
    const configured = Boolean(data?.configured);
    const hasToken = Boolean(data?.hasToken);
    refs.status.textContent = t(configured ? 'notify_status_configured' : 'notify_status_unconfigured');
    refs.urlInput.value = '';
    refs.urlInput.placeholder = configured ? t('notify_ntfy_url_saved_placeholder') : 'https://ntfy.sh/your-topic';
    refs.tokenInput.value = '';
    refs.tokenInput.placeholder = hasToken ? t('notify_ntfy_token_saved_placeholder') : '';
    refs.publicInput.value = data?.publicUrl || '';
    refs.publicInput.placeholder = data?.defaultPublicUrl || '';
    refs.clearUrlBtn.hidden = !configured;
    refs.clearTokenBtn.hidden = !hasToken;
    refs.testBtn.disabled = !configured;
  }

  const setSettingsFormDirty = (elements, dirty) => {
    elements.settingsDialog.dataset.settingsDirty = String(Boolean(dirty));
    if (!dirty) {
      setPermissionDirty(elements, 'allowAllDirty', false);
      setPermissionDirty(elements, 'directoryRulesDirty', false);
    }
  };
  const isSettingsFormDirty = elements => elements.settingsDialog.dataset.settingsDirty === 'true';

  /**
   * Abre los ajustes en una sección. Si ya estaban abiertos con cambios sin guardar, los conserva y
   * solo cambia de sección.
   */
  function openSettingsSection(elements, appConfig, sectionId = 'instructions') {
    const targetId = SECTION_TITLES[sectionId] ? sectionId : 'instructions';
    const preservePendingChanges = elements.settingsDialog.open && isSettingsFormDirty(elements);
    if (!preservePendingChanges) {
      applyTheme(elements, appConfig.theme);
      applyLanguage(elements, appConfig.language);
      renderAgentToolsUI(elements.agentToolsContainer, appConfig);
      getUIConnection().load(appConfig);
      loadPermissionControls(elements);
    }
    if (targetId === 'permissions') {
      refreshProjectSecrets(elements);
    }
    if (targetId === 'notifications') {
      refreshNotifySettings(elements);
    }
    if (targetId === 'skills') {
      getUISkills().refresh(elements.settingsDialog);
    }
    getUIMcp().syncSecurityControls();
    elements.settingsDialog.querySelectorAll('.settings-section-pane').forEach(section => {
      section.classList.toggle('active', section.id === `settings-${targetId}`);
    });
    elements.settingsDialog.dataset.section = targetId;
    elements.settingsSectionTitle.setAttribute('data-i18n', SECTION_TITLES[targetId]);
    elements.settingsSectionTitle.textContent = t(SECTION_TITLES[targetId]);
    syncProjectScopeLabels(elements);
    getSidebar().setActiveSettingsSection(elements, targetId);

    if (!elements.settingsDialog.open) elements.settingsDialog.showModal();
    if (targetId === 'instructions') refreshVisibleInstructions(elements);
    if (!preservePendingChanges) setSettingsFormDirty(elements, false);
    // En secciones de aplicación directa, Guardar solo aparece si hay cambios de otra sección.
    elements.btnSaveSettings.hidden = IMMEDIATE_SECTIONS.has(targetId) && !preservePendingChanges;
  }

  /** Guarda las reglas de directorios si se editaron; si alguna no es válida muestra el error y devuelve false. */
  async function saveDirectoryRulesFromSettings(elements) {
    const security = getToolSecurity().manager;
    if (!security.mcpClient || !isPermissionDirty(elements, 'directoryRulesDirty')) return true;
    const input = elements.mcpDirectoryRules;
    const rules = parseDirectoryRulesInput(input.value);
    try {
      await security.setDirectoryRules(rules);
      setPermissionDirty(elements, 'directoryRulesDirty', false);
      input.value = security.getDirectoryRules().join('\n');
      elements.mcpDirectoryRulesError.textContent = '';
      syncDirectoryRulesResetButton(elements);
      return true;
    } catch (error) {
      elements.mcpDirectoryRulesError.textContent = error?.message || t('mcp_directory_rules_invalid');
      return false;
    }
  }

  async function saveAllowAllFromSettings(elements) {
    const security = getToolSecurity().manager;
    if (!security.mcpClient || !isPermissionDirty(elements, 'allowAllDirty')) return;
    const toggle = elements.settingsDialog.querySelector('#mcp-allow-all');
    if (toggle) {
      await security.setAllowAll(toggle.checked);
      setPermissionDirty(elements, 'allowAllDirty', false);
    }
  }

  /** Cierra los ajustes; con cambios sin guardar pide confirmación salvo con `force`. */
  async function closeSettingsModal(elements, force = false) {
    if (!force && isSettingsFormDirty(elements) && !await getDialogs().confirm(t('confirm_settings_unsaved_changes'))) return false;
    elements.settingsDialog.close();
    setSettingsFormDirty(elements, false);
    getSidebar().setSidebarMode(elements, 'chat');
    return true;
  }

  /** Cierra los ajustes y vuelve a la lista de secciones de la barra lateral. */
  async function closeSettingsPanelOnly(elements, force = false) {
    if (!await closeSettingsModal(elements, force)) return false;
    const Sidebar = getSidebar();
    // La conexión se abre desde la cabecera de la lista de chats: se vuelve a ella y no a las secciones.
    Sidebar.setSidebarMode(elements, elements.settingsDialog.dataset.section === 'connection' ? 'chat' : 'settings');
    if (Sidebar.isMobile()) Sidebar.openSidebar(elements);
    return true;
  }

  async function saveCurrentSettings(elements, appConfig, callbacks) {
    const connected = Boolean(getToolSecurity().manager.mcpClient) && getState().get('mcp').status === 'connected';
    if (!connected && (elements.settingsDialog.dataset.section === 'permissions'
        || isPermissionDirty(elements, 'allowAllDirty')
        || isPermissionDirty(elements, 'directoryRulesDirty'))) {
      await closeSettingsPanelOnly(elements, true);
      return false;
    }
    const connection = getUIConnection().read();
    if (!connection) {
      openSettingsSection(elements, appConfig, 'connection');
      return false;
    }
    if (!await saveDirectoryRulesFromSettings(elements)) return false;
    await saveAllowAllFromSettings(elements);
    const savedConfig = getConfig().updateRuntime(gatherSettingsFormConfig(elements, appConfig, connection));
    await getMCP().manager.saveProjectEnvironment({
      enabledTools: savedConfig.enabledTools,
      mcpServers: savedConfig.mcpServers
    });
    if (getState().get('mcp').status === 'connected') {
      getMCP().manager.reconcileProjectServers(savedConfig)
        .catch(err => console.warn('[Settings] Could not reconcile project MCP servers:', err));
    }
    setSettingsFormDirty(elements, false);
    callbacks.loadCachedModels();
    callbacks.populateProfileSelector(savedConfig.activeProfile?.id || '');
    await closeSettingsPanelOnly(elements, true);
    return true;
  }

  const listeners = Utils.createListenerGroup();

  /**
   * Conecta el diálogo de ajustes.
   * `callbacks` aporta loadCachedModels y populateProfileSelector.
   */
  function mount({ elements, getRuntimeConfig, callbacks }) {
    listeners.dispose();
    const { listen, onDispose } = listeners;
    const dialog = elements.settingsDialog;
    const markModified = () => setSettingsFormDirty(elements, true);
    // Los controles de aplicación directa no dejan cambios pendientes. Se mira la
    // ruta del evento porque aplicar un interruptor vuelve a pintar la lista y retira el control.
    const markFormModified = event => {
      if (!event.composedPath().some(node => node.id?.startsWith('settings-') && IMMEDIATE_SECTIONS.has(node.id.slice(9)))) markModified();
    };

    listen(elements.btnCloseSettings, 'click', () => closeSettingsPanelOnly(elements));
    listen(elements.mcpDirectoryRules, 'input', () => {
      setPermissionDirty(elements, 'directoryRulesDirty', true);
      syncDirectoryRulesResetButton(elements);
    });
    const allowAllToggle = dialog.querySelector('#mcp-allow-all');
    if (allowAllToggle) {
      listen(allowAllToggle, 'change', () => setPermissionDirty(elements, 'allowAllDirty', true));
    }
    listen(elements.btnResetDirectoryRules, 'click', () => {
      const defaults = getToolSecurity().manager.getDefaultDirectoryRules();
      if (!defaults.length) return;
      elements.mcpDirectoryRules.value = defaults.join('\n');
      elements.mcpDirectoryRulesError.textContent = '';
      setPermissionDirty(elements, 'directoryRulesDirty', true);
      syncDirectoryRulesResetButton(elements);
      markModified();
    });
    onDispose(getToolSecurity().manager.subscribe(() => refreshPermissionControls(elements)));
    onDispose(getState().subscribe(
      state => ({
        connected: state.mcp.status === 'connected',
        endpoint: state.mcp.status === 'connected' ? state.mcp.endpoint || '' : '',
        cwd: state.mcp.status === 'connected' ? state.mcp.serverInfo?.cwd || '' : ''
      }),
      (next, prev) => {
        if (!dialog.open) return;
        if (prev.connected && (!next.connected || next.endpoint !== prev.endpoint || next.cwd !== prev.cwd)
            && dialog.dataset.section !== 'connection') {
          closeSettingsPanelOnly(elements, true);
          return;
        }
        const active = getRuntimeConfig();
        renderAgentToolsUI(elements.agentToolsContainer, active);
        loadPermissionControls(elements);
        getUIMcp().syncSecurityControls();
        const conn = getUIConnection().read();
        const connectionModified = !conn
          || conn.localBackend !== active.localBackend
          || conn.backendUrl !== active.backendUrl
          || conn.useProxy !== active.useProxy
          || conn.proxyKey !== active.proxyKey;
        setSettingsFormDirty(elements, connectionModified);
      }
    ));
    listen(elements.settingsForm, 'submit', event => {
      event.preventDefault();
      saveCurrentSettings(elements, getRuntimeConfig(), callbacks)
        .catch(error => getDialogs().alert(t('settings_save_error', { err: error?.message || error }), { type: 'error' }));
    });
    listen(dialog, 'input', markFormModified);
    listen(dialog, 'change', markFormModified);
    listen(dialog, 'click', event => {
      if (event.target === dialog) closeSettingsPanelOnly(elements);
    });
    listen(dialog, 'cancel', event => {
      if (!isSettingsFormDirty(elements)) return;
      event.preventDefault();
      closeSettingsPanelOnly(elements);
    });
    listen(elements.btnClearAllData, 'click', () => resetAllData());
    getUISkills().mount(dialog);
    listen(dialog.querySelector('#settings-instructions'), 'click', event => {
      const button = event.target.closest('button');
      if (button) return editInstructions(elements, button);
    });
    const notifyPane = dialog.querySelector('#settings-notifications');
    if (notifyPane) {
      const notifyRefs = getNotifyRefs(notifyPane);
      listen(notifyPane, 'click', async event => {
        const btn = event.target.closest('#btn-notify-save, #btn-notify-test, #btn-notify-clear-url, #btn-notify-clear-token');
        if (!btn) return;
        notifyRefs.feedback.textContent = '';
        try {
          if (btn.id === 'btn-notify-test') {
            btn.disabled = true;
            try {
              await getMCP().manager.testNotify();
              notifyRefs.feedback.textContent = t('notify_test_sent');
            } finally {
              btn.disabled = false;
            }
            return;
          }
          let payload;
          if (btn.id === 'btn-notify-save') {
            payload = { publicUrl: notifyRefs.publicInput.value.trim() };
            const ntfyUrl = notifyRefs.urlInput.value.trim();
            const token = notifyRefs.tokenInput.value.trim();
            if (ntfyUrl) payload.ntfyUrl = ntfyUrl;
            if (token) payload.token = token;
          } else {
            payload = btn.id === 'btn-notify-clear-url' ? { ntfyUrl: '' } : { token: '' };
          }
          const res = await getMCP().manager.saveNotifySettings(payload);
          applyNotifySettingsUI(notifyRefs, res);
          notifyRefs.feedback.textContent = t('notify_saved');
        } catch (error) {
          notifyRefs.feedback.textContent = t('notify_error', { error: error?.message || String(error) });
        }
      });
    }
    const secretsCard = dialog.querySelector('#project-secrets-card');
    if (secretsCard) {
      listen(secretsCard, 'click', async event => {
        const btn = event.target.closest('#btn-project-secret-add, [data-project-secret-set], [data-project-secret-delete]');
        if (!btn) return;
        const Dialogs = getDialogs();
        try {
          let res;
          if (btn.dataset.projectSecretDelete) {
            const name = btn.dataset.projectSecretDelete;
            if (!await Dialogs.confirm(t('project_secret_delete_confirm', { name }), { type: 'warning' })) return;
            res = await getMCP().manager.deleteProjectSecret(name);
          } else {
            const name = btn.dataset.projectSecretSet
              || (await Dialogs.prompt(t('project_secret_name_prompt'), '', { type: 'info' }))?.trim();
            if (!name) return;
            const value = await Dialogs.prompt(t('project_secret_value_prompt', { name }), '', { type: 'info', inputType: 'password' });
            if (!value) return;
            res = await getMCP().manager.setProjectSecret(name, value);
          }
          renderProjectSecretsList(elements, res?.secrets || []);
        } catch (error) {
          await Dialogs.alert(error?.message || String(error), { type: 'error' });
        }
      });
    }
  }

  function getSettingsDialogHTML() {
    return `<div class="modal-header settings-section-header">
      <div class="modal-title">
        <h3 id="settings-section-title" data-ref data-ref data-i18n="settings_instructions">Instrucciones</h3>
        <span id="settings-project-badge" data-ref data-ref class="settings-project-badge" hidden></span>
      </div>
      <div class="settings-header-actions">
        <button type="submit" form="settings-form" id="btn-save-settings" data-ref data-ref class="btn-primary btn-save-header" data-i18n-title="btn_save" title="Guardar configuración" aria-label="Guardar">
          <svg class="ui-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-save"></use></svg>
          <span data-i18n="btn_save_short">Guardar</span>
        </button>
        <button type="button" id="btn-close-settings" data-ref data-ref class="btn-close" data-i18n-aria="modal_close_aria" aria-label="Cerrar modal">
          <svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-close"></use></svg>
        </button>
      </div>
    </div>

    <form id="settings-form" data-ref data-ref class="settings-form-wrapper">
      <div class="modal-body">
        <!-- Sección: Instrucciones globales -->
        <div id="settings-instructions" class="settings-section-pane active">
          <div class="settings-section-intro">
            <p data-i18n="instructions_intro">Personaliza las instrucciones globales que ZeroChat envía al modelo.</p>
            <p id="instructions-offline-hint" class="label-hint" data-i18n="instructions_offline_hint" hidden>Sin conexión se usa la última copia de solo lectura disponible. Conecta el servidor local para editarla.</p>
          </div>
          <div class="mcp-status-card settings-collapsible-card" data-instruction="format">
            <strong>format.md</strong>
            <p class="label-hint" data-i18n="instructions_format_description">Formato de salida para todos los chats y agentes.</p>
            <p class="label-hint instruction-status" role="status"></p>
            <div class="settings-collapsible-actions">
              <button type="button" class="btn-secondary" data-open-instruction data-i18n="instructions_open" disabled>Abrir</button>
              <button type="button" class="btn-secondary" id="btn-reset-format-instructions" data-i18n="instructions_reset" hidden>Restablecer</button>
            </div>
          </div>
          <div class="mcp-status-card settings-collapsible-card" data-instruction="global">
            <strong>global-instructions.md</strong>
            <p class="label-hint" data-i18n="instructions_global_description">Instrucciones personales para todos tus chats.</p>
            <p class="label-hint instruction-status" role="status"></p>
            <div class="settings-collapsible-actions">
              <button type="button" class="btn-secondary" data-open-instruction data-i18n="instructions_open" disabled>Abrir</button>
            </div>
          </div>
          <div class="mcp-status-card settings-collapsible-card" data-instruction="learned">
            <strong>learned-instructions.md</strong>
            <p class="label-hint" data-i18n="instructions_learned_description">Preferencias y hechos duraderos que se aplican en tus chats.</p>
            <p class="label-hint instruction-status" role="status"></p>
            <div class="settings-collapsible-actions">
              <button type="button" class="btn-secondary" data-open-instruction data-i18n="instructions_open" disabled>Abrir</button>
            </div>
          </div>

          <div class="cookie-notice">
            <svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-help-circle"></use></svg>
            <span><strong data-i18n="model_cache_title">Caché de contexto automática</strong><br><span data-i18n="model_cache_desc">El cliente aplica automáticamente las marcas de caché que admita el proveedor. En servidores locales la caché KV se administra en el servidor.</span></span>
          </div>

          <div class="cookie-notice">
            <svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-help-circle"></use></svg>
            <span data-i18n-html="cookie_notice">Toda la configuración se almacena localmente de forma persistente (compatible tanto con <strong>file://</strong> como con servidores web).</span>
          </div>
        </div>

        <!-- Sección: Herramientas -->
        <div id="settings-tools" class="settings-section-pane">
          <div class="settings-section-intro">
            <p data-i18n="agent_intro">Configura las herramientas agénticas que se transmiten al modelo.</p>
          </div>

          <!-- Contenedor dinámico de herramientas agénticas registradas -->
          <div id="agent-tools-container" data-ref data-ref class="agent-tools-container"></div>
        </div>

        <!-- Sección: Catálogos de skills -->
        <div id="settings-skills" class="settings-section-pane">
          <div class="settings-section-intro">
            <p data-i18n="skills_intro">Controla qué catálogos de skills llegan al modelo en este proyecto y cuánto ocupan en el contexto.</p>
            <a href="help/skills.html" target="_blank" rel="noopener noreferrer" class="settings-help-link" data-i18n="skills_help" data-i18n-href="skills_help_href">Abrir ayuda de Skills</a>
          </div>
          <p id="skills-offline-hint" class="label-hint" data-i18n="skills_offline_hint" hidden>Conecta el servidor local para ver y configurar los catálogos de skills de este proyecto.</p>
          <div id="skills-content" class="settings-pane-group" hidden>
            <p id="skills-read-disabled-hint" class="label-hint skills-warning-hint" data-i18n="skills_read_disabled_hint" hidden>La herramienta read_file está desactivada en este proyecto: el modelo no recibirá las skills hasta que la actives.</p>
            <h3 id="skills-project-title"></h3>
            <div id="skills-catalogs-list" class="skills-catalogs-list"></div>
            <p id="skills-catalogs-empty" class="label-hint" data-i18n="skills_catalogs_empty" hidden>No hay catálogos legibles en ~/zerochat/skills/ para este proyecto.</p>

            <details id="skills-preview-card" class="mcp-status-card settings-collapsible-card">
              <summary class="mcp-status-header settings-collapsible-summary">
                <div class="mcp-title-group">
                  <strong data-i18n="skills_model_view_title">Lo que ve el modelo</strong>
                </div>
                <span id="skills-visible-counter" class="mcp-tools-counter"></span>
                ${Icons.get('chevron-right', { size: 16, className: 'settings-collapsible-chevron' })}
              </summary>
              <div class="settings-collapsible-body">
                <span id="skills-block-estimate" class="mcp-tools-counter"></span>
                <p id="skills-block-warnings" class="label-hint skills-warning-hint" hidden></p>
                <pre id="skills-raw-block-pre" class="mcp-command-box skills-raw-block-pre"></pre>
              </div>
            </details>
          </div>
          <p id="skills-feedback" class="label-hint" role="status" aria-live="polite"></p>
        </div>

        <!-- Sección: Conexión con el servidor local (la gestiona ChatUIConnection) -->
        <div id="settings-connection" class="settings-section-pane">
          <div id="backend-connection-header" data-ref data-ref class="connection-status-header" data-status="disconnected" role="status" aria-live="polite">
            <span class="connection-status-heading">
              <span class="connection-status-heading-dot" aria-hidden="true"></span>
              <strong id="backend-connection-title" data-ref data-ref>Desconectado</strong>
            </span>
            <span id="backend-connection-status" data-ref data-ref class="label-hint"></span>
          </div>
          <div class="settings-section-intro">
            <p data-i18n="connection_intro">Servidor local de ZeroChat al que se conecta esta página. Si falta el token o ha caducado, se pide el usuario y la contraseña de la cuenta que ejecuta zerochat.</p>
          </div>
          <div class="setting-toggle-card">
            <div class="toggle-card-info">
              <div class="toggle-card-title"><span data-i18n="connection_local">Conexión local (127.0.0.1:6388)</span></div>
              <p class="toggle-card-desc" data-i18n="connection_local_hint">El servidor local de este equipo en su puerto por defecto. Desactívala para conectar con otro equipo por túnel SSH o proxy inverso.</p>
            </div>
            <label class="switch">
              <input type="checkbox" id="setting-local-backend" data-ref data-ref data-i18n-aria="connection_local" aria-label="Conexión local (127.0.0.1:6388)">
              <span class="slider"></span>
            </label>
          </div>
          <div id="connection-remote-fields" data-ref data-ref class="settings-pane-group" hidden>
          <div class="form-field">
            <label for="setting-backend-url"><strong data-i18n="connection_backend_url">URL del servidor local</strong><span class="label-hint" data-i18n="connection_backend_url_hint">La dirección del túnel SSH o la del proxy inverso, por ejemplo http://127.0.0.1:6883 o https://mi-servidor:12345.</span></label>
            <input type="url" id="setting-backend-url" data-ref data-ref placeholder="https://mi-servidor:12345" autocomplete="off" spellcheck="false">
          </div>
          <div class="setting-toggle-card">
            <div class="toggle-card-info">
              <div class="toggle-card-title"><span data-i18n="connection_use_proxy">Usar proxy</span></div>
              <p class="toggle-card-desc" data-i18n="connection_use_proxy_hint">El servidor está detrás de un proxy inverso (por ejemplo, Caddy) que exige su propia clave.</p>
            </div>
            <label class="switch">
              <input type="checkbox" id="setting-use-proxy" data-ref data-ref data-i18n-aria="connection_use_proxy" aria-label="Usar proxy">
              <span class="slider"></span>
            </label>
          </div>
          <div id="setting-proxy-key-field" data-ref data-ref class="form-field" hidden>
            <label for="setting-proxy-key"><strong data-i18n="connection_proxy_key">Clave del proxy</strong></label>
            <div class="input-password-wrapper"><input type="password" id="setting-proxy-key" data-ref data-ref autocomplete="new-password" spellcheck="false"><button type="button" class="btn-toggle-visibility" aria-pressed="false" data-i18n-title="btn_toggle_key_title" title="Mostrar/Ocultar clave"><svg class="ui-icon icon-reveal" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><use href="#icon-eye"></use></svg><svg class="ui-icon icon-conceal" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><use href="#icon-eye-off"></use></svg></button></div>
          </div>
          </div>
          <div class="form-field">
            <div class="connection-actions">
              <button type="button" id="btn-backend-connect" data-ref data-ref class="btn-secondary" data-i18n="connection_btn_connect">Conectar</button>
              <button type="button" id="btn-backend-disconnect" data-ref data-ref class="btn-secondary" data-i18n="connection_btn_disconnect" hidden>Desconectar</button>
            </div>
            <p id="backend-connection-error" data-ref data-ref class="label-hint" role="alert"></p>
          </div>
        </div>

        <!-- Sección: Notificaciones (ntfy) -->
        <div id="settings-notifications" class="settings-section-pane">
          <div class="settings-section-intro">
            <p data-i18n="notify_intro">Envía avisos push por ntfy cuando un agente termina, falla o necesita tu atención, con enlace directo a su conversación.</p>
          </div>
          <p id="notify-offline-hint" class="label-hint" data-i18n="notify_offline_hint" hidden>Conecta el servidor local para configurar las notificaciones.</p>
          <div id="notify-fields" class="settings-pane-group">
            <p><strong id="notify-status-text" data-i18n="notify_status_unconfigured">Sin configurar</strong></p>
            <div class="form-field">
              <label for="setting-ntfy-url"><strong data-i18n="notify_ntfy_url">URL de ntfy</strong><span class="label-hint" data-i18n="notify_ntfy_url_hint">Dirección del topic (por ejemplo https://ntfy.sh/tu-topic-secreto). Se guarda ofuscada en el servidor y no se vuelve a mostrar.</span></label>
              <div class="input-password-wrapper"><input type="password" id="setting-ntfy-url" placeholder="https://ntfy.sh/your-topic" autocomplete="new-password" spellcheck="false"><button type="button" class="btn-toggle-visibility" aria-pressed="false" data-i18n-title="btn_toggle_key_title" title="Mostrar/Ocultar clave"><svg class="ui-icon icon-reveal" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><use href="#icon-eye"></use></svg><svg class="ui-icon icon-conceal" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><use href="#icon-eye-off"></use></svg></button></div>
            </div>
            <div class="form-field">
              <label for="setting-ntfy-token"><strong data-i18n="notify_ntfy_token">Token de acceso (opcional)</strong><span class="label-hint" data-i18n="notify_ntfy_token_hint">Opcional: token Bearer para topics protegidos. Se guarda ofuscado en el servidor.</span></label>
              <div class="input-password-wrapper"><input type="password" id="setting-ntfy-token" autocomplete="new-password" spellcheck="false"><button type="button" class="btn-toggle-visibility" aria-pressed="false" data-i18n-title="btn_toggle_key_title" title="Mostrar/Ocultar clave"><svg class="ui-icon icon-reveal" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><use href="#icon-eye"></use></svg><svg class="ui-icon icon-conceal" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><use href="#icon-eye-off"></use></svg></button></div>
            </div>
            <div class="form-field">
              <label for="setting-notify-public-url"><strong data-i18n="notify_public_url">URL pública de la interfaz</strong><span class="label-hint" data-i18n="notify_public_url_hint">Dirección base para los enlaces ?project=&chat= de las notificaciones. Si la dejas vacía se usa la interfaz publicada por defecto.</span></label>
              <input type="url" id="setting-notify-public-url" autocomplete="off" spellcheck="false">
            </div>
            <div class="form-field">
              <div class="connection-actions">
                <button type="button" id="btn-notify-save" class="btn-primary" data-i18n="notify_btn_save">Guardar</button>
                <button type="button" id="btn-notify-test" class="btn-secondary" data-i18n="notify_btn_test" disabled>Probar</button>
                <button type="button" id="btn-notify-clear-url" class="btn-danger-outline" data-i18n="notify_btn_clear_url" hidden>Borrar URL</button>
                <button type="button" id="btn-notify-clear-token" class="btn-danger-outline" data-i18n="notify_btn_clear_token" hidden>Borrar token</button>
              </div>
              <p id="notify-feedback" class="label-hint" role="status" aria-live="polite"></p>
            </div>
          </div>
        </div>

        <!-- Sección: Servidor Local (MCP) -->
        <div id="settings-mcp" class="settings-section-pane">
          <!-- Estado del servidor local -->
          <div class="mcp-status-card">
            <div class="mcp-status-header">
              <div class="mcp-title-group">
                <span class="mcp-header-icon">
                  <svg class="ui-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-server"></use></svg>
                </span>
                <strong data-i18n="mcp_connection_title">Servidor Local</strong>
                <span id="mcp-server-details" data-ref data-ref class="mcp-server-details" hidden></span>
              </div>

              <!-- Indicador de Estado -->
              <div class="mcp-status-actions">
                <span id="mcp-status-badge" data-ref data-ref class="mcp-status-badge mcp-status-disconnected">
                  <span class="mcp-status-dot"></span>
                  <span id="mcp-status-text" data-ref data-ref>Desconectado</span>
                </span>
              </div>
            </div>
          </div>

          <div id="mcp-bootstrap-card" data-ref data-ref class="mcp-bootstrap-card">
            <div class="mcp-bootstrap-header">
              <svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-terminal"></use></svg>
              <strong data-i18n="mcp_bootstrap_title">MCP requiere el servidor local</strong>
            </div>
            <p class="label-hint mcp-section-hint" data-i18n="mcp_bootstrap_desc">Instala ZeroChat desde PyPI y ejecútalo en un terminal: abre esta página ya conectada. Para un servidor en otro equipo, usa el panel de Conexión (el icono del enchufe de la barra lateral).</p>
            <div class="mcp-cmd-row">
              <pre class="mcp-command-box mcp-cmd-box-flex"><code id="mcp-terminal-command" data-ref data-ref>pip install zerochat
zerochat</code></pre>
              <button type="button" id="btn-mcp-copy-cmd" data-ref data-ref class="btn-secondary btn-copy-mcp-cmd" data-i18n-title="mcp_btn_copy_cmd" title="Copiar comando">
                <svg class="ui-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-copy"></use></svg>
                <span data-i18n="mcp_btn_copy_cmd">Copiar comando</span>
              </button>
            </div>
            <p class="label-hint mcp-section-hint" data-i18n="mcp_bootstrap_direct">Alternativa sin instalación: descarga zerochat.py y ejecútalo con Python.</p>
            <a href="help/mcp.html" target="_blank" rel="noopener noreferrer" class="settings-help-link" data-i18n="mcp_bootstrap_help" data-i18n-href="mcp_help_href">Abrir ayuda de MCP</a>
          </div>

          <!-- Tarjeta de Servidores MCP Disponibles (plegable) -->
          <details id="mcp-servers-card" data-ref data-ref class="mcp-status-card settings-collapsible-card" open hidden>
            <summary class="mcp-status-header settings-collapsible-summary">
              <div class="mcp-title-group">
                <span class="mcp-header-icon">
                  <svg class="ui-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-server"></use></svg>
                </span>
                <strong data-i18n="mcp_servers_section_title">Servidores MCP externos</strong>
              </div>
              <span id="mcp-servers-counter" data-ref data-ref class="mcp-tools-counter"></span>
              ${Icons.get('chevron-right', { size: 16, className: 'settings-collapsible-chevron' })}
            </summary>
            <div class="settings-collapsible-body">
              <div class="mcp-section-subbar">
                <p class="label-hint mcp-section-hint" data-i18n="mcp_servers_section_desc">Servicios MCP externos configurados en el servidor local listos para arrancar de forma individual.</p>
                <a href="help/mcp.html#crear-mcp-con-agente" target="_blank" rel="noopener noreferrer" class="settings-help-link" data-i18n="mcp_servers_create_help" data-i18n-href="mcp_servers_create_help_href">Añadir un MCP con el agente</a>
              </div>
              <div id="mcp-servers-list" data-ref data-ref class="mcp-servers-list"></div>
            </div>
          </details>

          <!-- Tarjeta de Herramientas Locales del Servidor (plegable) -->
          <details id="mcp-local-tools-card" data-ref data-ref class="mcp-status-card settings-collapsible-card" hidden>
            <summary class="mcp-status-header settings-collapsible-summary">
              <div class="mcp-title-group">
                <span class="mcp-header-icon">
                  <svg class="ui-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-terminal"></use></svg>
                </span>
                <strong data-i18n="mcp_tools_section_title">Herramientas locales del servidor</strong>
              </div>
              <span id="mcp-local-tools-counter" data-ref data-ref class="mcp-tools-counter"></span>
              ${Icons.get('chevron-right', { size: 16, className: 'settings-collapsible-chevron' })}
            </summary>
            <div class="settings-collapsible-body">
              <div id="mcp-tools-container" data-ref data-ref class="mcp-tools-container"></div>
            </div>
          </details>
        </div>

        <!-- Sección: Permisos de ejecución MCP -->
        <div id="settings-permissions" class="settings-section-pane">
          <!-- Tarjeta 1: Política Global de Ejecución -->
          <details class="mcp-status-card settings-collapsible-card" open>
            <summary class="mcp-status-header settings-collapsible-summary">
              <div class="mcp-title-group">
                <span class="mcp-header-icon">
                  <svg class="ui-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-shield"></use></svg>
                </span>
                <strong data-i18n="mcp_security_section_title">Seguridad y Autorización de Ejecución</strong>
              </div>
              ${Icons.get('chevron-right', { size: 16, className: 'settings-collapsible-chevron' })}
            </summary>
            <div class="settings-collapsible-body">
              <p class="label-hint mcp-section-hint" data-i18n="mcp_security_desc">Controla cuándo se ejecutan las herramientas del servidor MCP en tu sistema local.</p>

              <div class="setting-toggle-card">
                <div class="toggle-card-info">
                  <div class="toggle-card-title"><span data-i18n="mcp_security_allow_all">Permitir todo en este proyecto</span></div>
                  <p class="toggle-card-desc" data-i18n="mcp_security_allow_all_hint">Ejecuta herramientas, comandos y accesos a ficheros sin pedir confirmación, respetando solo las reglas explícitas de preguntar o denegar.</p>
                </div>
                <label class="switch">
                  <input type="checkbox" id="mcp-allow-all" data-i18n-aria="mcp_security_allow_all" aria-label="Permitir todo en este proyecto">
                  <span class="slider"></span>
                </label>
              </div>
            </div>
          </details>

          <!-- Tarjeta 2: Directorios Permitidos -->
          <details class="mcp-status-card settings-collapsible-card" open>
            <summary class="mcp-status-header settings-collapsible-summary">
              <div class="mcp-title-group">
                <span class="mcp-header-icon">
                  ${Icons.get('folder', { size: 20 })}
                </span>
                <strong data-i18n="mcp_directory_rules_title">Directorios permitidos</strong>
              </div>
              <span id="mcp-directory-rules-project" data-ref data-ref class="mcp-server-details" hidden></span>
              ${Icons.get('chevron-right', { size: 16, className: 'settings-collapsible-chevron' })}
            </summary>
            <div class="settings-collapsible-body">
              <p class="label-hint mcp-section-hint" data-i18n="mcp_directory_rules_hint">Reglas de este proyecto, una por línea: R: para leer, W: para modificar y X: para ejecutar comandos (p. ej. RWX:./**, R:./docs/**; RWX:/** da acceso completo a disco). Se aplican cuando «Permitir todo» está desactivado, salvo en subcomandos autorizados por regla explícita. Usa * para un segmento y ** para subdirectorios.</p>
              <div class="form-field">
                <textarea id="mcp-directory-rules" data-ref data-ref rows="4" spellcheck="false" data-i18n-aria-label="mcp_directory_rules_title" aria-label="Directorios permitidos"></textarea>
                <div>
                  <button type="button" id="btn-reset-directory-rules" data-ref data-ref class="btn-secondary" data-i18n="mcp_directory_rules_reset" hidden>Restablecer predeterminados</button>
                </div>
              </div>
              <p id="mcp-directory-rules-error" data-ref data-ref class="label-hint" role="status" aria-live="polite"></p>
            </div>
          </details>

          <!-- Tarjeta 3: Herramientas y Servidores Autorizados -->
          <details class="mcp-status-card settings-collapsible-card">
            <summary class="mcp-status-header settings-collapsible-summary">
              <div class="mcp-title-group">
                <span class="mcp-header-icon">
                  ${Icons.get('check', { size: 20 })}
                </span>
                <strong data-i18n="mcp_security_saved_auths_title">Herramientas y Servidores Autorizados</strong>
              </div>
              ${Icons.get('chevron-right', { size: 16, className: 'settings-collapsible-chevron' })}
            </summary>
            <div class="settings-collapsible-body">
              <p class="label-hint mcp-section-hint" data-i18n="mcp_security_saved_auths_desc">Decisiones recordadas en esta sesión o de forma permanente, y servidores MCP de confianza.</p>
              <div class="settings-collapsible-actions">
                <button type="button" id="btn-mcp-clear-auths" data-ref data-ref class="btn-danger-outline btn-mcp-clear-auths" hidden data-i18n-title="mcp_security_btn_clear_all" data-i18n-aria="mcp_security_btn_clear_all" title="Restablecer todas" aria-label="Restablecer todas">
                  <svg class="ui-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><use href="#icon-trash"></use></svg>
                  <span data-i18n="mcp_security_btn_clear_all">Restablecer todas</span>
                </button>
              </div>
              <div id="mcp-saved-auths-list" data-ref data-ref class="mcp-saved-auths-list"></div>
            </div>
          </details>

          <!-- Tarjeta 4: Secretos del proyecto -->
          <details id="project-secrets-card" class="mcp-status-card settings-collapsible-card">
            <summary class="mcp-status-header settings-collapsible-summary">
              <div class="mcp-title-group">
                <span class="mcp-header-icon">
                  ${Icons.get('shield', { size: 20 })}
                </span>
                <strong data-i18n="project_secrets_title">Secretos del proyecto</strong>
              </div>
              ${Icons.get('chevron-right', { size: 16, className: 'settings-collapsible-chevron' })}
            </summary>
            <div class="settings-collapsible-body">
              <p class="label-hint mcp-section-hint" data-i18n="project_secrets_desc">Credenciales guardadas en el servidor local para este proyecto. Nunca se muestran ni viajan al modelo: solo se usan con browser_fill_secret.</p>
              <div class="settings-collapsible-actions">
                <button type="button" id="btn-project-secret-add" class="btn-secondary" data-i18n="project_secrets_add">Añadir secreto</button>
              </div>
              <div id="project-secrets-list"></div>
            </div>
          </details>
        </div>

      </div>
    </form>`;
  }


  /** Borra todos los datos locales si el usuario lo confirma; si falla, avisa y no recarga. */
  async function resetAllData() {
    if (!await getDialogs().confirm(t('confirm_clear_all_data'))) return { confirmed: false, success: false };

    resolveDep('ChatGenerationController', './generation-controller.js').handleStopGeneration();
    try {
      await resolveDep('ChatWebLLM', './providers-webllm.js').adapter.deactivate();
    } catch (error) {
      console.warn('[ChatUISettings] Could not stop the WebLLM engine before the reset:', error);
    }

    const Storage = getStorage();
    let success;
    let error = null;
    try {
      success = await Storage.clearAllStorage();
      if (!success) error = Storage.getLastClearAllStorageError();
    } catch (storageError) {
      success = false;
      error = storageError?.message || String(storageError);
      console.error('[ChatUISettings] Storage reset failed:', storageError);
    }

    if (!success) {
      await getDialogs().alert(error ? t('clear_all_data_failed_detail', { detail: error }) : t('clear_all_data_failed'), { type: 'error' });
      return { confirmed: true, success, error };
    }
    window.location.reload();
    return { confirmed: true, success };
  }

  /** Inserta el marcado del diálogo de ajustes, que zerochat.html deja vacío. */
  function ensureDialogMarkup() {
    const settingsDialog = document.getElementById('settings-dialog');
    if (!settingsDialog.firstElementChild) settingsDialog.innerHTML = getSettingsDialogHTML();
  }

  return {
    applyTheme,
    applyLanguage,
    syncProjectScopeLabels,
    refreshVisibleInstructions,
    refreshVisibleProjectSecrets,
    refreshVisibleSkills,
    openSettingsSection,
    closeSettingsModal,
    ensureDialogMarkup,
    resetAllData,
    mount
  };
});
