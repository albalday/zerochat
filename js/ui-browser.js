/**
 * Sección Navegador de los ajustes: la herramienta de navegación (configuración del cliente) y,
 * con Playwright MCP, su navegador (guardado en SQLite del servidor local): el propio de ZeroChat
 * con sus motores y sus datos, o el del usuario (Chrome, Edge o Chromium) mediante la extensión de Playwright.
 * Se organiza en tres zonas: el modelo (estado de la sección y consultas al estado MCP), la vista
 * (plantillas que pintan ese estado) y el controlador (acciones, peticiones al servidor local y
 * eventos delegados del montaje).
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'), require('./defaults.js'), require('./mcp-status.js'));
  } else {
    root.ChatUIBrowser = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons, root.ChatDefaults, root.ChatMcpStatus);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons, Defaults, McpStatus) {
  'use strict';

  const { resolveDep, escapeHtml, runLongPoll, LONG_POLL_WAIT_MS, LONG_POLL_MARGIN_MS } = Utils;
  const { t } = I18n;
  const getState = () => resolveDep('ChatState', './state.js');
  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getDialogs = () => resolveDep('ChatDialogs', './ui-dialogs.js');

  // ==========================================================================
  // 1. Modelo: estado y consultas
  // ==========================================================================

  const ENGINE_NAMES = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' };
  const SYSTEM_ENGINE_NAMES = { chrome: 'Google Chrome', msedge: 'Microsoft Edge' };
  const systemEngineName = id => SYSTEM_ENGINE_NAMES[id] || (id === 'system-chromium' ? t('browser_system_chromium') : id);
  const systemEngineKey = id => (id === 'system-chromium' ? 'chromium' : id);
  const ownEngineName = id => ENGINE_NAMES[id] || systemEngineName(id);
  const { USER_BROWSERS, OWN_SYSTEM_ENGINES, USER_AGENT_MODES } = Defaults;
  const ENGINE_RETRY_DELAY_MS = 500;
  const CONFIG_KEYS = ['mode', 'engine', 'userBrowser', 'headless', 'userAgentMode', 'userAgent'];
  const USER_AGENT_MAX_LEN = 512;
  // La extensión muestra el token como variable de entorno: se admite pegar la línea entera.
  const TOKEN_ENV_PREFIX = /^PLAYWRIGHT_MCP_EXTENSION_TOKEN\s*=\s*/;
  const TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

  // Lo que muestra la sección: la herramienta y la configuración en edición, la guardada y los motores.
  let section = { tool: null, config: null, savedConfig: null, engines: null, notice: null };
  let waitAbort = null;
  // Fijados al montar: el contenedor que se pinta y cómo abrir otra sección de los ajustes.
  let container = null;
  let openSection = null;

  const request = (method, params = {}, options = {}) => getMCP().manager.requestExternalControl(method, params, options);
  const isConnected = () => getState().get('mcp').status === 'connected';
  const playwrightStatus = () => getState().get('mcp').externalServers.find(server => server.id === 'playwright')?.status || null;

  /** Playwright en el servidor local según el estado global de MCP: 'disconnected', 'loading', 'missing' o 'installed'. */
  function playwrightState() {
    if (!isConnected()) return 'disconnected';
    const installed = getMCP().playwrightInstalled();
    if (installed === null) return 'loading';
    return installed ? 'installed' : 'missing';
  }

  /** browser_action y Playwright MCP solo se eligen con Playwright instalado; mientras se consulta se respeta la elección. */
  function selectable(tool) {
    const state = playwrightState();
    if (tool === 'none' || state === 'loading') return true;
    return state === 'installed' && (tool !== 'browser_action' || getMCP().browserActionAvailable());
  }

  // Si no se puede elegir se muestra «Ninguna», pero se conserva la elección guardada para cuando se pueda.
  const shownTool = () => (selectable(section.tool) ? section.tool : 'none');
  const sameConfig = (a, b) => CONFIG_KEYS.every(key => a[key] === b[key]);
  // Solo los motores de Playwright llevan el User-Agent de ZeroChat: los navegadores instalados y el
  // del usuario son reales y actualizados y envían el suyo (playwright_launch_args en el servidor).
  const setsUserAgent = config => config.mode === 'own' && !OWN_SYSTEM_ENGINES.includes(config.engine);
  const userAgentValid = config => !setsUserAgent(config) || config.userAgentMode !== 'custom'
    || (typeof config.userAgent === 'string' && config.userAgent.trim().length > 0 && config.userAgent.length <= USER_AGENT_MAX_LEN && !/[\r\n\0]/.test(config.userAgent));

  /** El token pegado sin la línea de entorno ni comillas, o null si no es un token válido. */
  function parseExtensionToken(value) {
    const token = value.trim().replace(TOKEN_ENV_PREFIX, '').replace(/^(["'])(.*)\1$/, '$2').trim();
    return TOKEN_PATTERN.test(token) ? token : null;
  }

  /**
   * Qué hace Guardar en la sección según lo elegido y el estado de Playwright MCP en el servidor
   * (`status`, null sin conexión). La configuración del navegador solo se valida y se envía con
   * Playwright MCP elegido; un cambio con el servidor en marcha ofrece reiniciarlo. El arranque y la
   * parada de Playwright MCP los concilia `reconcileProjectServers`. El token de la extensión no pasa
   * por aquí: se guarda o se borra al momento con sus botones.
   */
  function getSavePlan({ tool, config, savedConfig }, status) {
    const plan = { userAgentInvalid: false, setConfig: false, offerRestart: false };
    if (tool !== 'playwright') return plan;
    if (config && !userAgentValid(config)) return { ...plan, userAgentInvalid: true };
    const setConfig = Boolean(config && savedConfig) && !sameConfig(config, savedConfig);
    return {
      ...plan,
      setConfig,
      offerRestart: setConfig && McpStatus.isRunning(status)
    };
  }

  function getTool() {
    return section.tool ?? getConfig().getActive().browser;
  }

  // ==========================================================================
  // 2. Vista: plantillas y DOM
  // ==========================================================================

  const card = (selected, body) => `<div class="browser-card${selected ? ' is-selected' : ''}">${body}</div>`;
  const choice = (name, value, checked, title, hint, disabled = false) => `<label class="browser-choice">
      <input type="radio" name="${name}" value="${escapeHtml(value)}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}>
      <span class="browser-choice-text"><strong>${escapeHtml(title)}</strong><span class="label-hint">${escapeHtml(hint)}</span></span>
    </label>`;
  const openMcpButton = () => `<button type="button" class="btn-secondary" data-browser-action="open-mcp">${escapeHtml(t('browser_open_mcp'))}</button>`;

  function renderEngine(engine) {
    const installing = engine.status === 'installing';
    const statusClass = installing ? 'status-starting' : (engine.status === 'error' ? 'status-error' : (engine.installed ? 'status-running' : 'status-stopped'));
    const statusText = installing ? t('browser_engine_installing', { percent: engine.percent || 0 })
      : t(engine.status === 'error' ? 'browser_engine_error' : (engine.installed ? 'browser_engine_installed' : 'browser_engine_missing'));
    const detail = installing && engine.download ? t('browser_engine_download', { name: engine.download }) : (engine.error || engine.title);
    const checked = section.config.engine === engine.id;
    const name = ENGINE_NAMES[engine.id];
    return `<div class="browser-row${checked ? ' is-selected' : ''}">
        <input type="radio" name="browser-engine" value="${escapeHtml(engine.id)}" aria-label="${escapeHtml(name)}"${checked ? ' checked' : ''}${engine.installed ? '' : ' disabled'}>
        <span class="browser-row-text"><strong>${escapeHtml(name)}</strong><span class="label-hint">${escapeHtml(detail)}</span></span>
        <span class="mcp-server-badge ${statusClass}" role="status">${escapeHtml(statusText)}</span>
        <button type="button" class="btn-secondary" data-browser-action="${engine.installed ? 'remove' : 'install'}" data-engine="${escapeHtml(engine.id)}"${installing ? ' disabled' : ''}>${escapeHtml(t(engine.installed ? 'browser_engine_remove' : 'browser_engine_install'))}</button>
      </div>`;
  }

  function renderSystemEngine(id) {
    const detected = section.engines.systemBrowsers?.[systemEngineKey(id)] === true;
    const checked = section.config.engine === id;
    const name = systemEngineName(id);
    const statusClass = detected ? 'status-running' : 'status-stopped';
    const statusText = t(detected ? 'browser_system_engine_detected' : 'browser_system_engine_missing');
    return `<div class="browser-row${checked ? ' is-selected' : ''}">
        <input type="radio" name="browser-engine" value="${escapeHtml(id)}" aria-label="${escapeHtml(name)}"${checked ? ' checked' : ''}${detected ? '' : ' disabled'}>
        <span class="browser-row-text"><strong>${escapeHtml(name)}</strong><span class="label-hint">${escapeHtml(t('browser_system_engine_hint'))}</span></span>
        <span class="mcp-server-badge ${statusClass}" role="status">${escapeHtml(statusText)}</span>
      </div>`;
  }

  function renderOwnMode() {
    const uaMode = section.config.userAgentMode || 'auto';
    const uaOptions = USER_AGENT_MODES.map(mode =>
      `<option value="${escapeHtml(mode)}"${uaMode === mode ? ' selected' : ''}>${escapeHtml(t(`browser_user_agent_mode_${mode}`))}</option>`
    ).join('');
    const uaError = userAgentValid(section.config) ? ''
      : `<p id="browser-user-agent-error" class="server-query-status status-error" role="alert">${escapeHtml(t('browser_user_agent_invalid'))}</p>`;
    const customUaField = uaMode === 'custom' && setsUserAgent(section.config)
      ? `<div class="form-field">
          <label for="browser-user-agent"><strong>${escapeHtml(t('browser_user_agent_custom'))}</strong><span class="label-hint">${escapeHtml(t('browser_user_agent_custom_hint'))}</span></label>
          <input type="text" id="browser-user-agent" name="browser-user-agent" value="${escapeHtml(section.config.userAgent || '')}" spellcheck="false"${userAgentValid(section.config) ? '' : ' aria-invalid="true" aria-describedby="browser-user-agent-error"'}>
          ${uaError}
        </div>`
      : '';
    return `${choice('browser-mode', 'own', section.config.mode === 'own', t('browser_mode_own'), t('browser_mode_own_hint'))}
      <div class="browser-card-body">
        <span class="label-hint">${escapeHtml(t('browser_engines_hint'))}</span>${section.engines.engines.map(renderEngine).join('')}${OWN_SYSTEM_ENGINES.map(renderSystemEngine).join('')}
        ${setsUserAgent(section.config) ? `<div class="form-field">
          <label for="browser-user-agent-mode"><strong>${escapeHtml(t('browser_user_agent_mode'))}</strong><span class="label-hint">${escapeHtml(t('browser_user_agent_mode_hint'))}</span></label>
          <select id="browser-user-agent-mode" name="browser-user-agent-mode">${uaOptions}</select>
        </div>` : ''}
        ${customUaField}
        <label class="browser-check"><input type="checkbox" name="browser-show-window"${section.config.headless ? '' : ' checked'}>${escapeHtml(t('browser_show_window'))}</label>
        ${!section.config.headless && section.engines.displayAvailable === false
          ? `<p class="server-query-status status-warning" role="status">${escapeHtml(t('browser_show_window_no_display'))}</p>`
          : ''}
      </div>`;
  }

  function renderUserMode() {
    const detected = section.engines.systemBrowsers;
    const options = USER_BROWSERS.map(id => {
      const label = t(detected[id] ? `browser_user_${id}` : 'browser_user_not_found', { name: t(`browser_user_${id}`) });
      return `<option value="${id}"${section.config.userBrowser === id ? ' selected' : ''}${detected[id] ? '' : ' disabled'}>${escapeHtml(label)}</option>`;
    }).join('') + `<option value="firefox" disabled>${escapeHtml(t('browser_user_firefox'))}</option>`;
    const noneDetected = !USER_BROWSERS.some(id => detected[id]);
    const extensionInstalled = section.engines.extensions[section.config.userBrowser] === true;
    const extensionHelp = extensionInstalled ? ''
      : `<a href="${escapeHtml(t('browser_extension_help_href'))}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('browser_extension_help'))}</a>`;
    const tokenSaved = section.engines.extensionTokenConfigured === true;
    return `${choice('browser-mode', 'user', section.config.mode === 'user', t('browser_mode_user'), t('browser_mode_user_hint'))}
      <div class="browser-card-body">
        <div class="form-field">
          <label for="browser-user-browser"><strong>${escapeHtml(t('browser_user_browser'))}</strong><span class="label-hint">${escapeHtml(t(noneDetected ? 'browser_user_none' : 'browser_user_browser_hint'))}</span></label>
          <select id="browser-user-browser" name="browser-user-browser">${options}</select>
        </div>
        <div class="browser-row">
          <span class="browser-row-text"><strong>${escapeHtml(t('browser_extension_title'))}</strong><span class="label-hint">${escapeHtml(t(extensionInstalled ? 'browser_extension_installed' : 'browser_extension_hint'))}</span></span>
          ${extensionHelp}
        </div>
        <div class="browser-row">
          <span class="browser-row-text"><strong>${escapeHtml(t('browser_extension_token'))}</strong><span class="label-hint">${escapeHtml(t('browser_extension_token_hint'))}</span></span>
          <span class="mcp-server-badge ${tokenSaved ? 'status-running' : 'status-stopped'}" role="status">${escapeHtml(t(tokenSaved ? 'browser_extension_token_configured' : 'mcp_secret_missing'))}</span>
          <button type="button" class="btn-secondary" data-browser-action="token-set">${escapeHtml(t('browser_extension_token_set'))}</button>
          ${tokenSaved ? `<button type="button" class="btn-danger-outline" data-browser-action="token-delete">${escapeHtml(t('mcp_secret_delete'))}</button>` : ''}
        </div>
        <p class="browser-warning">${Icons.get('alert-triangle', { size: 14 })}<span>${escapeHtml(t('browser_user_warning'))}</span></p>
      </div>`;
  }

  function renderPlaywright() {
    if (!section.config || !section.engines) return `<p class="label-hint">${escapeHtml(t('browser_loading'))}</p>`;
    return `<div class="browser-modes" role="radiogroup" aria-label="${escapeHtml(t('browser_mode_aria'))}">
        ${card(section.config.mode === 'own', renderOwnMode())}
        ${card(section.config.mode === 'user', renderUserMode())}
      </div>
      <p class="label-hint">${escapeHtml(t('browser_save_note'))}</p>`;
  }

  function render() {
    if (!container || section.tool === null) return;
    const shown = shownTool();
    const tools = Defaults.BROWSER_TOOLS.map(tool => {
      const unavailable = !selectable(tool);
      // Con Playwright instalado, browser_action aún necesita un Chromium con el que navegar.
      const hint = unavailable && tool === 'browser_action' && playwrightState() === 'installed' ? 'browser_tool_browser_action_unavailable' : `browser_tool_${tool}_hint`;
      return card(shown === tool, choice('browser-tool', tool, shown === tool, t(`browser_tool_${tool}`), t(hint), unavailable));
    }).join('');
    const missingKey = { disconnected: 'browser_needs_server', missing: 'browser_playwright_missing' }[playwrightState()];
    const missing = missingKey ? `<div class="browser-notice"><span>${escapeHtml(t(missingKey))}</span>${openMcpButton()}</div>` : '';
    const notice = section.notice ? `<p class="server-query-status status-${section.notice.type}" role="status">${escapeHtml(section.notice.text)}</p>` : '';
    container.innerHTML = `<div class="browser-section">
        <div class="browser-tools" role="radiogroup" aria-label="${escapeHtml(t('browser_tool_title'))}">
          <strong>${escapeHtml(t('browser_tool_title'))}</strong>
          <div class="browser-tool-grid">${tools}</div>
        </div>
        ${missing}
        ${notice}
        ${shown === 'playwright' ? renderPlaywright() : `<p class="label-hint">${escapeHtml(t(`browser_other_${shown}`))}</p>`}
      </div>`;
  }

  // ==========================================================================
  // 3. Controlador: acciones y eventos
  // ==========================================================================

  /** Consulta la lista de motores y sigue sus cambios por long-poll mientras alguno se esté instalando. */
  async function refreshEngines() {
    waitAbort?.abort();
    const abortController = new AbortController();
    waitAbort = abortController;
    try {
      section.engines = await request('zerochat/browser/engines/list', {}, { signal: abortController.signal });
      if (abortController.signal.aborted) return;
      if (section.engines?.config && !section.savedConfig) {
        section.savedConfig = section.engines.config;
        section.config = { ...section.engines.config };
      }
      render();
      const { signal } = abortController;
      await runLongPoll({
        signal,
        idleDelayMs: ENGINE_RETRY_DELAY_MS,
        onError: error => { throw error; },
        poll: async () => {
          if (!section.engines?.engines?.some(engine => engine.status === 'installing')) return { stop: true };
          const prevRev = section.engines.rev;
          const update = await request(
            'zerochat/browser/engines/list',
            { since_rev: prevRev, wait_ms: LONG_POLL_WAIT_MS, engines_only: true },
            { signal, timeoutMs: LONG_POLL_WAIT_MS + LONG_POLL_MARGIN_MS }
          );
          if (signal.aborted) return { stop: true };
          section.engines = { ...section.engines, ...update };
          render();
          return { changed: update?.rev !== prevRev };
        }
      });
    } catch (error) {
      if (!abortController.signal.aborted) throw error;
    } finally {
      if (waitAbort === abortController) waitAbort = null;
    }
  }

  /** Configuración guardada y motores: solo con Playwright instalado y con la sección abierta. */
  async function refreshServerData() {
    if (section.tool === null || playwrightState() !== 'installed') return;
    await refreshEngines();
  }

  function showError(error) {
    section.notice = { type: 'error', text: error?.message || String(error) };
    render();
  }

  /** Carga la sección al abrir los ajustes con la herramienta de navegación de la configuración. */
  function load(tool, { fetch = true } = {}) {
    waitAbort?.abort();
    section = { tool, config: null, savedConfig: null, engines: null, notice: null };
    render();
    if (fetch) refreshServerData().catch(showError);
  }

  function ensureLoaded() {
    if (!section.engines) refreshServerData().catch(showError);
  }

  /**
   * Guarda o borra al momento el token de la extensión, que el servidor no devuelve nunca. Playwright
   * MCP lo recibe al arrancar: con el navegador del usuario guardado y en marcha, se reinicia.
   */
  async function updateExtensionToken(action) {
    const Dialogs = getDialogs();
    let token = null;
    if (action === 'token-set') {
      const value = await Dialogs.prompt(t('browser_extension_token_prompt'), '', { inputType: 'password', title: t('browser_extension_token') });
      if (value === null || !value.trim()) return;
      token = parseExtensionToken(value);
      if (token === null) throw new Error(t('browser_extension_token_invalid'));
    } else if (!await Dialogs.confirm(t('browser_extension_token_delete_confirm'))) {
      return;
    }
    const send = async () => {
      const result = await request('zerochat/browser/extension_token/set', { token });
      section.engines.extensionTokenConfigured = result.extensionTokenConfigured;
    };
    if (section.savedConfig.mode === 'user') await getMCP().manager.withExternalServerStopped('playwright', send);
    else await send();
    render();
  }

  async function handleAction(button) {
    const action = button.dataset.browserAction;
    if (action === 'open-mcp') {
      openSection('mcp');
      return;
    }
    const engine = button.dataset.engine || section.config.engine;
    const name = ownEngineName(engine);
    section.notice = null;
    try {
      if (action === 'token-set' || action === 'token-delete') {
        await updateExtensionToken(action);
      } else if (action === 'install') {
        await request('zerochat/browser/engines/install', { engine });
        await refreshEngines();
      } else if (action === 'remove') {
        if (!await getDialogs().confirm(t('browser_engine_remove_confirm', { name }), { type: 'warning', acceptText: t('browser_engine_remove') })) return;
        await getMCP().manager.withExternalServerStopped('playwright', async () => {
          section.engines = await request('zerochat/browser/engines/remove', { engine });
          // El servidor pasa la configuración guardada a otro motor instalado.
          section.savedConfig = section.engines.config;
          if (section.config.engine === engine) section.config.engine = section.savedConfig.engine;
        });
        render();
      }
    } catch (error) {
      showError(error);
    }
  }

  function handleChange(target) {
    if (target.name === 'browser-tool') {
      section.tool = target.value;
    } else if (target.name === 'browser-mode') section.config.mode = target.value;
    else if (target.name === 'browser-engine') section.config.engine = target.value;
    else if (target.name === 'browser-user-browser') section.config.userBrowser = target.value;
    else if (target.name === 'browser-show-window') section.config.headless = !target.checked;
    else if (target.name === 'browser-user-agent-mode') section.config.userAgentMode = target.value;
    else if (target.name === 'browser-user-agent') section.config.userAgent = target.value.trim();
    else return;
    render();
  }

  function validate() {
    const plan = getSavePlan(section, isConnected() ? playwrightStatus() : null);
    if (!plan.userAgentInvalid) return true;
    render();
    container.querySelector('#browser-user-agent')?.focus();
    return false;
  }

  /**
   * Guarda la configuración del navegador al guardar los ajustes; la herramienta la guarda la
   * configuración del cliente. Devuelve false si el User-Agent no es válido o el servidor rechaza la configuración.
   */
  async function save() {
    if (!validate()) return false;
    const manager = getMCP().manager;
    const plan = getSavePlan(section, isConnected() ? playwrightStatus() : null);
    if (plan.setConfig) {
      try {
        section.savedConfig = await request('zerochat/browser/config/set', { config: section.config });
      } catch (error) {
        showError(new Error(t('browser_save_error', { err: error?.message || String(error) })));
        return false;
      }
    }
    if (plan.offerRestart && await getDialogs().confirm(t('browser_restart_confirm'), {
      type: 'info', acceptText: t('browser_restart'), cancelText: t('browser_restart_later')
    })) {
      manager.withExternalServerStopped('playwright');
    }
    return true;
  }

  /**
   * Monta la sección: eventos delegados en su contenedor y repintado al cambiar conexión o idioma.
   * `onOpenSection(id)` abre otra sección de los ajustes.
   */
  function mountBrowserUI(element, onOpenSection) {
    container = element;
    openSection = onOpenSection;
    container.addEventListener('change', event => handleChange(event.target));
    container.addEventListener('click', event => {
      const button = event.target.closest('[data-browser-action]');
      if (button) handleAction(button);
    });
    // Se repinta al cambiar la conexión o Playwright; los datos de Playwright se piden al quedar instalado.
    const snapshot = () => `${playwrightState()}|${getMCP().browserActionAvailable()}`;
    let last = snapshot();
    getState().subscribe('mcp', () => {
      const next = snapshot();
      if (next === last) return;
      const installedNow = playwrightState() === 'installed' && !last.startsWith('installed|');
      last = next;
      render();
      if (installedNow) refreshServerData().catch(showError);
    });
    I18n.onChange(render);
  }

  return {
    getSavePlan, parseExtensionToken,
    load, ensureLoaded, getTool, validate, save, mountBrowserUI
  };
});
