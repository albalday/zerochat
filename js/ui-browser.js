/**
 * Navegador de Playwright MCP, dentro de su tarjeta en Ajustes › MCP: el del proyecto (browserConfig de su
 * entorno: el propio de ZeroChat con su motor, o el del usuario —Chrome, Edge o Chromium— mediante la extensión
 * de Playwright), que se guarda al cambiarlo, y lo común a todos los proyectos (motores instalados y token de la
 * extensión). Se organiza en tres zonas: el modelo (estado del bloque y consultas al estado MCP), la vista
 * (plantillas que pintan ese estado) y el controlador (acciones, peticiones al servidor local y eventos).
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'), require('./defaults.js'));
  } else {
    root.ChatUIBrowser = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons, root.ChatDefaults);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons, Defaults) {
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

  // Lo que muestra el bloque: la configuración del proyecto en edición, la guardada y los motores.
  let section = { config: null, savedConfig: null, engines: null, notice: null };
  let waitAbort = null;
  // El contenedor que se pinta: lo crea la tarjeta de Playwright en cada repintado de la lista MCP.
  let container = null;

  const request = (method, params = {}, options = {}) => getMCP().manager.requestExternalControl(method, params, options);
  const isConnected = () => getState().get('mcp').status === 'connected';

  /** Playwright en el servidor local según el estado global de MCP: 'disconnected', 'loading', 'missing' o 'installed'. */
  function playwrightState() {
    if (!isConnected()) return 'disconnected';
    const installed = getMCP().playwrightInstalled();
    if (installed === null) return 'loading';
    return installed ? 'installed' : 'missing';
  }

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

  /** La configuración que se guarda tras un cambio, o null si no cambió o no es válida. */
  function configToSave({ config, savedConfig }) {
    if (!config || !savedConfig || !userAgentValid(config) || sameConfig(config, savedConfig)) return null;
    return config;
  }

  // ==========================================================================
  // 2. Vista: plantillas y DOM
  // ==========================================================================

  /**
   * Fila de una lista: el texto (con el botón de opción delante si es elegible), el estado y las acciones,
   * en las columnas compartidas de la lista para que estados y botones queden alineados entre filas.
   */
  function row({ radio = null, title, hint, status = '', actions = '', selected = false }) {
    const text = `<span class="browser-row-text"><strong>${escapeHtml(title)}</strong><span class="label-hint">${escapeHtml(hint)}</span></span>`;
    const main = radio
      ? `<label class="browser-row-main"><input type="radio" name="browser-engine" value="${escapeHtml(radio.value)}"${selected ? ' checked' : ''}${radio.disabled ? ' disabled' : ''}>${text}</label>`
      : `<span class="browser-row-main">${text}</span>`;
    return `<div class="browser-row${selected ? ' is-selected' : ''}">
        ${main}
        ${status}
        ${actions ? `<span class="browser-row-actions">${actions}</span>` : ''}
      </div>`;
  }

  const badge = (statusClass, text) => `<span class="mcp-server-badge ${statusClass}" role="status">${escapeHtml(text)}</span>`;

  function renderEngine(engine) {
    const installing = engine.status === 'installing';
    const statusClass = installing ? 'status-starting' : (engine.status === 'error' ? 'status-error' : (engine.installed ? 'status-running' : 'status-stopped'));
    const statusText = installing ? t('browser_engine_installing', { percent: engine.percent || 0 })
      : t(engine.status === 'error' ? 'browser_engine_error' : (engine.installed ? 'browser_engine_installed' : 'browser_engine_missing'));
    const detail = installing && engine.download ? t('browser_engine_download', { name: engine.download }) : (engine.error || engine.title);
    return row({
      radio: { value: engine.id, disabled: !engine.installed },
      selected: section.config.engine === engine.id,
      title: ENGINE_NAMES[engine.id],
      hint: detail,
      status: badge(statusClass, statusText),
      actions: `<button type="button" class="btn-secondary" data-browser-action="${engine.installed ? 'remove' : 'install'}" data-engine="${escapeHtml(engine.id)}"${installing ? ' disabled' : ''}>${escapeHtml(t(engine.installed ? 'browser_engine_remove' : 'browser_engine_install'))}</button>`
    });
  }

  function renderSystemEngine(id) {
    const detected = section.engines.systemBrowsers?.[systemEngineKey(id)] === true;
    return row({
      radio: { value: id, disabled: !detected },
      selected: section.config.engine === id,
      title: systemEngineName(id),
      hint: t('browser_system_engine_hint'),
      status: badge(detected ? 'status-running' : 'status-stopped', t(detected ? 'browser_system_engine_detected' : 'browser_system_engine_missing'))
    });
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
    return `<span class="label-hint">${escapeHtml(t('browser_engines_hint'))}</span>
        <div class="browser-list">${section.engines.engines.map(renderEngine).join('')}${OWN_SYSTEM_ENGINES.map(renderSystemEngine).join('')}</div>
        ${setsUserAgent(section.config) ? `<div class="form-field">
          <label for="browser-user-agent-mode"><strong>${escapeHtml(t('browser_user_agent_mode'))}</strong><span class="label-hint">${escapeHtml(t('browser_user_agent_mode_hint'))}</span></label>
          <select id="browser-user-agent-mode" name="browser-user-agent-mode">${uaOptions}</select>
        </div>` : ''}
        ${customUaField}
        <label class="browser-check"><input type="checkbox" name="browser-show-window"${section.config.headless ? '' : ' checked'}>${escapeHtml(t('browser_show_window'))}</label>
        ${!section.config.headless && section.engines.displayAvailable === false
          ? `<p class="server-query-status status-warning" role="status">${escapeHtml(t('browser_show_window_no_display'))}</p>`
          : ''}`;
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
    return `<div class="form-field">
          <label for="browser-user-browser"><strong>${escapeHtml(t('browser_user_browser'))}</strong><span class="label-hint">${escapeHtml(t(noneDetected ? 'browser_user_none' : 'browser_user_browser_hint'))}</span></label>
          <select id="browser-user-browser" name="browser-user-browser">${options}</select>
        </div>
        <div class="browser-list">
          ${row({ title: t('browser_extension_title'), hint: t(extensionInstalled ? 'browser_extension_installed' : 'browser_extension_hint'), actions: extensionHelp })}
          ${row({
            title: t('browser_extension_token'),
            hint: t('browser_extension_token_hint'),
            status: badge(tokenSaved ? 'status-running' : 'status-stopped', t(tokenSaved ? 'browser_extension_token_configured' : 'mcp_secret_missing')),
            actions: `<button type="button" class="btn-secondary" data-browser-action="token-set">${escapeHtml(t('browser_extension_token_set'))}</button>${tokenSaved ? `<button type="button" class="btn-danger-outline" data-browser-action="token-delete">${escapeHtml(t('mcp_secret_delete'))}</button>` : ''}`
          })}
        </div>
        <p class="browser-warning">${Icons.get('alert-triangle', { size: 14 })}<span>${escapeHtml(t('browser_user_warning'))}</span></p>`;
  }

  /** Selector de modo de dos opciones; debajo, solo la descripción y los ajustes del modo elegido. */
  function renderModes() {
    if (playwrightState() === 'missing') return `<p class="label-hint">${escapeHtml(t('browser_playwright_missing'))}</p>`;
    if (!section.config || !section.engines) return `<p class="label-hint">${escapeHtml(t('browser_loading'))}</p>`;
    const own = section.config.mode === 'own';
    const option = (value, selected, label) => `<label class="browser-mode-option${selected ? ' is-selected' : ''}">
        <input type="radio" name="browser-mode" value="${value}"${selected ? ' checked' : ''}>
        <span>${escapeHtml(label)}</span>
      </label>`;
    return `<div class="browser-mode-switch" role="radiogroup" aria-label="${escapeHtml(t('browser_mode_aria'))}">${option('own', own, t('browser_mode_own'))}${option('user', !own, t('browser_mode_user'))}</div>
      <p class="label-hint browser-mode-hint">${escapeHtml(t(own ? 'browser_mode_own_hint' : 'browser_mode_user_hint'))}</p>
      <div class="browser-mode-body">${own ? renderOwnMode() : renderUserMode()}</div>`;
  }

  function render() {
    if (!container) return;
    const notice = section.notice ? `<p class="server-query-status status-${section.notice.type}" role="status">${escapeHtml(section.notice.text)}</p>` : '';
    container.innerHTML = `<div class="browser-section">
        <p class="browser-section-intro"><strong>${escapeHtml(t('browser_project_title'))}.</strong> ${escapeHtml(t('browser_scope_note'))}</p>
        ${notice}
        ${renderModes()}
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

  function showError(error) {
    section.notice = { type: 'error', text: error?.message || String(error) };
    render();
  }

  /**
   * Pinta el bloque en `element`, el contenedor que acaba de crear la tarjeta de Playwright (sus eventos los
   * delega la lista de servicios MCP en handleAction y handleChange). Toma la
   * configuración del proyecto activo si es otra que la guardada (otro proyecto o recién cargada) y pide los
   * motores la primera vez que Playwright está instalado.
   */
  function attach(element) {
    container = element;
    const projectConfig = getConfig().getActive().browserConfig;
    if (projectConfig && (!section.savedConfig || !sameConfig(projectConfig, section.savedConfig))) {
      section.savedConfig = { ...projectConfig };
      section.config = { ...projectConfig };
      section.notice = null;
    }
    render();
    if (!section.engines && !waitAbort && playwrightState() === 'installed') refreshEngines().catch(showError);
  }

  /** Guarda en el entorno del proyecto la configuración cambiada; Playwright la aplica en su siguiente acción. */
  async function saveConfig() {
    const config = configToSave(section);
    if (!config) return;
    try {
      const env = await getMCP().manager.saveProjectEnvironment({ browserConfig: config });
      section.savedConfig = { ...env.browserConfig };
      getConfig().updateRuntime({ browserConfig: env.browserConfig });
    } catch (error) {
      showError(new Error(t('browser_save_error', { err: error?.message || String(error) })));
    }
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
          const result = await request('zerochat/browser/engines/remove', { engine });
          section.engines = result;
          // El servidor pasa a otro motor instalado los proyectos que usaban el quitado.
          if (result.replacement && section.savedConfig.engine === engine) {
            section.savedConfig = { ...section.savedConfig, engine: result.replacement };
            section.config = { ...section.config, engine: result.replacement };
            getConfig().updateRuntime({ browserConfig: section.savedConfig });
          }
        });
        render();
      }
    } catch (error) {
      showError(error);
    }
  }

  function handleChange(target) {
    if (target.name === 'browser-mode') section.config.mode = target.value;
    else if (target.name === 'browser-engine') section.config.engine = target.value;
    else if (target.name === 'browser-user-browser') section.config.userBrowser = target.value;
    else if (target.name === 'browser-show-window') section.config.headless = !target.checked;
    else if (target.name === 'browser-user-agent-mode') section.config.userAgentMode = target.value;
    else if (target.name === 'browser-user-agent') section.config.userAgent = target.value.trim();
    else return;
    section.notice = null;
    render();
    if (!userAgentValid(section.config)) {
      container.querySelector('#browser-user-agent')?.focus();
      return;
    }
    saveConfig();
  }

  return { configToSave, parseExtensionToken, attach, handleAction, handleChange };
});
