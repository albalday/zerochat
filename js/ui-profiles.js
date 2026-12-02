/**
 * Interfaz de los perfiles: menú del perfil activo, editor de perfiles (marcado, capítulos y campos
 * del proveedor) con detección de cambios sin guardar, borrado, exportación cifrada,
 * importación desde un paquete exportado y contraseña de cifrado de las API keys.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'), require('./defaults.js'));
  } else {
    root.ChatUIProfiles = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons, root.ChatDefaults);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons, Defaults) {
  'use strict';

  const { resolveDep, escapeHtml, showTimedStatus } = Utils;
  const { t } = I18n;

  const getProfiles = () => resolveDep('ChatProfileRepository', './profile-repository.js');
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getProfileCheck = () => resolveDep('ChatProfileCheck', './profile-check.js');
  const getProviders = () => resolveDep('ChatProviders', './providers.js');
  const getWebLLM = () => resolveDep('ChatWebLLM', './providers-webllm.js');
  const getDialogs = () => resolveDep('ChatDialogs', './ui-dialogs.js');
  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const getState = () => resolveDep('ChatState', './state.js');

  // Texto de la comprobación del perfil activo (ChatProfileCheck) por estado o, si lo hay, por motivo.
  const PROFILE_CHECK_KEYS = {
    checking: 'profile_check_checking', ready: 'profile_check_ready', unreachable: 'profile_check_unreachable', auth: 'profile_check_auth',
    server: 'profile_check_server', model_not_found: 'profile_check_model_not_found'
  };

  const FREE_TIER_HELP = { openrouter: 'help/openrouter-free.html', gemini: 'help/gemini-free.html' };

  // Elementos y callbacks de la aplicación, fijados en mount().
  let els = null;
  let options = {};
  const listeners = Utils.createListenerGroup();
  const { listen } = listeners;

  const runtimeConfig = () => (typeof options.getRuntimeConfig === 'function' ? options.getRuntimeConfig() : {});
  const selectedProfileId = () => els.profileSelectHelper.value;
  const getAdapter = () => getProviders().registry.get(els.settingApiType.value || 'openai');

  const showProfileFeedback = (message, type) => showTimedStatus(els.profileActionFeedback, message, type);

  /**
   * Estado del editor de perfiles que no está en sus campos: un cambio sin guardar (`dirty`), una
   * consulta al servidor lista para guardar (`queryReady`), el bloqueo del perfil cargado (`locked`)
   * y su API key descifrada (`loadedApiKey`), undefined mientras se descifra.
   */
  const initialEditorState = () => ({ dirty: false, queryReady: false, locked: false, loadedApiKey: undefined });

  // Un cambio en el formulario o una consulta lista quedan pendientes hasta guardar, descartar o cambiar de perfil.
  const hasPendingChanges = editor => editor.dirty || editor.queryReady;

  /**
   * Aviso del editor sobre el guardado. `form` aporta el nombre escrito, si el perfil es de solo
   * lectura y si el modelo de WebLLM elegido ya está descargado.
   */
  function getSaveHint(editor, { name, readOnly, webllmModelReady }) {
    if (readOnly) return t('err_profile_read_only');
    if (!name) return t('field_profile_placeholder');
    if (!hasPendingChanges(editor)) return t('profile_save_changes_required');
    return t(webllmModelReady ? 'webllm_query_optional' : 'profile_save_pending');
  }

  /**
   * Qué hace Guardar: 'none' mientras se descifra la API key o con el perfil bloqueado, 'close' sin
   * nada pendiente, 'error' con su `message` o 'save'. `selected` es el perfil editado y `sameName`,
   * el guardado con el nombre escrito.
   */
  function getSaveDecision(editor, { name, selected, sameName }) {
    if (editor.loadedApiKey === undefined) return { action: 'none' };
    if (!hasPendingChanges(editor)) return { action: 'close' };
    if (editor.locked) return { action: 'none' };
    const error = message => ({ action: 'error', message });
    if (!name) return error(t('field_profile_placeholder'));
    const { READONLY_PROFILE_ID } = getProfiles();
    if (selected?.id === READONLY_PROFILE_ID || sameName?.id === READONLY_PROFILE_ID) return error(t('err_profile_read_only'));
    if (sameName && sameName.id !== selected?.id) return error(t('err_profile_name_exists', { name }));
    return { action: 'save' };
  }

  /** Pregunta antes de cerrar el editor con algo pendiente; null si se cierra sin preguntar. */
  function getCloseConfirmation(editor) {
    if (editor.queryReady) return t('confirm_profile_query_not_saved');
    return editor.dirty ? t('confirm_profile_unsaved_changes') : null;
  }

  /**
   * Ajustes que guarda el editor: los del perfil editado (`base`) con los valores del formulario. Una
   * URL vacía conserva la guardada o toma la del proveedor; un selector de WebLLM vacío, el guardado o 'default'.
   */
  function buildProfileSettings(base, form) {
    const apiType = form.apiType || base.apiType;
    const selectOr = (value, fallback) => value.trim() || fallback || 'default';
    let contextWindow = base.contextWindow ?? null;
    if (form.contextWindow !== undefined) {
      const parsed = Number(String(form.contextWindow).trim());
      contextWindow = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
    }
    const credentials = getProviders().registry.get(apiType).getConnectionConfig().credentials !== false;
    return {
      ...base,
      apiType,
      apiUrl: form.apiUrl.trim() || base.apiUrl || getProviders().registry.get(apiType).getConnectionConfig().endpoint,
      model: form.model.trim(),
      contextWindow,
      systemPrompt: form.systemPrompt.trim(),
      temperature: form.temperature || base.temperature,
      webllmConfig: {
        context_window_size: selectOr(form.webllmContextWindow, base.webllmConfig?.context_window_size),
        prefill_chunk_size: selectOr(form.webllmPrefillChunk, base.webllmConfig?.prefill_chunk_size)
      },
      apiKey: credentials ? form.apiKey.trim() : '',
      apiKeyLocked: form.apiKeyLocked
    };
  }

  let editor = initialEditorState();
  const updateEditor = changes => { editor = { ...editor, ...changes }; };

  function formatProfileDisplayName(profile) {
    if (!profile) return '';
    return String(profile.name || '').trim();
  }

  /** Muestra en el editor el perfil indicado: su id, nombre y descripción. */
  function populateProfileSelector(profileId) {
    const profile = getProfiles().get(profileId);
    els.profileSelectHelper.value = profileId || '';
    els.settingProfileName.value = profile?.name || '';
    els.settingProfileDescription.value = profile?.description || '';
  }

  function setProfileQueryState(ready) {
    updateEditor({ queryReady: Boolean(ready) });
    syncProfileSaveState();
  }

  /** Pinta el estado del editor: resúmenes, campos activos, botón de guardar y su aviso. */
  function syncProfileSaveState() {
    const readOnly = selectedProfileId() === getProfiles().READONLY_PROFILE_ID;
    syncProfileChapterSummaries();
    syncApiKeyLock(readOnly);

    // Mientras se descifra la API key del perfil no se puede editar ni guardar.
    const keyUnavailable = editor.loadedApiKey === undefined;
    if (keyUnavailable) els.settingApiKey.disabled = true;
    els.btnSaveProfile.disabled = keyUnavailable;
    const selectedModel = (els.settingModel.value || els.modelSelectHelper.value).trim();
    els.profileSaveQueryHint.textContent = getSaveHint(editor, {
      name: els.settingProfileName.value.trim(),
      readOnly,
      webllmModelReady: els.settingApiType.value === 'webllm' && Boolean(selectedModel) && getWebLLM().isModelCompleted(selectedModel)
    });
  }

  /** Carga en el editor de perfiles los ajustes de conexión de un perfil. */
  function fillProfileForm(profileData) {
    if (profileData.apiType !== undefined) els.settingApiType.value = profileData.apiType;
    const defaultEndpoint = getAdapter().getConnectionConfig().endpoint || '';
    els.settingApiUrl.value = profileData.apiUrl || defaultEndpoint;
    els.settingApiKeyLocked.checked = editor.locked;
    els.apiKeyLockControl.hidden = editor.locked;
    els.apiKeyLockedStatus.hidden = !editor.locked;
    if (profileData.model !== undefined) {
      els.settingModel.value = profileData.model;
      els.modelSelectHelper.value = profileData.model;
    }
    els.settingContextWindow.value = profileData.contextWindow ? String(profileData.contextWindow) : '';
    if (profileData.systemPrompt !== undefined) els.settingSystemPrompt.value = profileData.systemPrompt;
    if (profileData.temperature !== undefined) {
      els.settingTemperature.value = profileData.temperature;
      els.temperatureVal.textContent = profileData.temperature;
    }
    const webllmConfig = profileData.webllmConfig || {};
    const selectValue = (select, value, fallback) => {
      select.value = value && value !== 'default' ? String(value) : fallback;
      if (!select.value) select.value = fallback;
    };
    selectValue(els.settingWebllmContextWindow, webllmConfig.context_window_size, String(Defaults.WEBLLM_DEFAULT_CONTEXT_WINDOW_SIZE));
    selectValue(els.settingWebllmPrefillChunk, webllmConfig.prefill_chunk_size, 'default');
    syncProviderFields();
    syncApiKeyLock();
  }

  const providerSupportsTemperature = () => getAdapter().getCapabilities().temperature !== false;

  /**
   * Activa los campos del editor según el bloqueo del perfil: con `readOnly` (Espejo) o bloqueado no
   * se edita nada; la clave oculta y la temperatura no admitida quedan siempre desactivadas.
   */
  function syncApiKeyLock(readOnly = false) {
    const disabled = readOnly || editor.locked;
    els.profilesDialog.querySelectorAll('.modal-body input, .modal-body textarea, .modal-body select, .modal-body button').forEach(control => {
      if (control === els.profileSelectHelper) return;
      control.disabled = disabled
        || (control === els.settingApiKey && control.closest('.api-key-field').hidden)
        || (control === els.settingTemperature && !providerSupportsTemperature());
    });
    els.settingApiKeyLocked.disabled = disabled;
  }

  /** Ajusta el editor al proveedor elegido: endpoint, credenciales, temperatura y campos de WebLLM. */
  function syncProviderFields() {
    const providerId = els.settingApiType.value || 'openai';
    const connection = getAdapter().getConnectionConfig();
    const urlInput = els.settingApiUrl;
    if (connection.endpoint) {
      urlInput.placeholder = connection.endpoint;
      if (connection.endpointReadOnly || !urlInput.value.trim()) urlInput.value = connection.endpoint;
    }
    urlInput.readOnly = connection.endpointReadOnly === true;
    urlInput.required = connection.endpointReadOnly !== true;

    const supportsTemperature = providerSupportsTemperature();
    els.settingTemperature.disabled = editor.locked || !supportsTemperature;
    const temperatureHintKey = supportsTemperature ? 'field_temperature_hint' : 'field_temperature_unsupported_hint';
    els.temperatureHint.dataset.i18n = temperatureHintKey;
    els.temperatureHint.textContent = t(temperatureHintKey);

    const credentials = connection.credentials !== false;
    els.settingApiKey.disabled = !credentials;
    els.settingApiKey.closest('.api-key-field').hidden = !credentials;
    if (!credentials) els.settingApiKey.value = '';
    const apiKeyHintKey = ['openai', 'ollama'].includes(providerId) ? 'field_api_key_hint' : 'field_api_key_required_hint';
    els.apiKeyHintText.dataset.i18n = apiKeyHintKey;
    els.apiKeyHintText.textContent = t(apiKeyHintKey);
    const helpUrl = FREE_TIER_HELP[providerId];
    els.apiKeyFreeHelpLink.hidden = !helpUrl;
    if (helpUrl) els.apiKeyFreeHelpLink.href = helpUrl;

    // Un agente CLI gestiona su contexto, su prompt y su muestreo: esos campos no se muestran ni se guardan.
    const { contextWindow, behavior } = getAdapter().getCapabilities();
    els.settingContextWindow.closest('.form-field').hidden = contextWindow === false;
    if (contextWindow === false) els.settingContextWindow.value = '';
    els.profileChapterBehavior.hidden = behavior === false;

    const isWebLLM = providerId === 'webllm';
    els.webllmLocalHint.hidden = !isWebLLM;
    els.webllmHelpLink.hidden = !isWebLLM;
    els.webllmParamsPanel.hidden = !isWebLLM;
  }

  /**
   * Carga en el formulario los ajustes de un perfil. La API key se descifra después (puede pedir la
   * contraseña) y solo se escribe si el usuario sigue en el mismo perfil.
   */
  async function applyProfileToForm(profileData, profileId) {
    updateEditor({ dirty: false, locked: profileData.apiKeyLocked === true, loadedApiKey: undefined });
    els.settingApiKey.value = '';
    fillProfileForm(profileData);
    syncProfileSaveState();
    try {
      const profile = await getProfiles().load(profileId);
      if (selectedProfileId() !== profileId) return;
      const credentials = getAdapter().getConnectionConfig().credentials !== false;
      const apiKey = credentials ? (profile?.settings?.apiKey || '') : '';
      els.settingApiKey.value = apiKey;
      updateEditor({ loadedApiKey: apiKey });
    } catch (error) {
      if (selectedProfileId() !== profileId) return;
      showProfileFeedback(t('err_profile_api_key', { err: error?.message || t('notice_error') }), 'error');
    }
    syncProfileSaveState();
  }

  /** Activa un perfil de conexión en ChatConfig y actualiza modelo y telemetría. */
  function activateConnectionProfile(profileId, activationOptions) {
    getWebLLM().adapter.disposeActiveEngine().catch(error => console.warn('[UIProfiles] Could not release the WebLLM engine:', error));
    getConfig().activateProfile(profileId, activationOptions);
    options.loadCachedModels();
    options.resetTelemetryDisplay();
  }

  /** Un perfil de agente CLI solo se ejecuta en el servidor: sin el modo servidor no se ofrece en la lista. */
  const isServerOnlyProfile = profile => Boolean(profile?.settings)
    && getProviders().registry.resolve(profile.settings.apiUrl, profile.settings.apiType).getCapabilities().serverOnly === true;

  /** Menú del perfil activo: cada perfil con inspeccionar, editar y, salvo Espejo, borrar. */
  function renderProfileMenu() {
    const { READONLY_PROFILE_ID } = getProfiles();
    const activeId = runtimeConfig().activeProfile?.id;
    const actionButton = (profile, action, icon, titleKey) => {
      const title = t(titleKey);
      return `<button type="button" class="btn-profile-item-action btn-profile-item-${action}" data-profile-action="${action}" data-target-id="${escapeHtml(profile.id)}" title="${escapeHtml(title)}" aria-label="${escapeHtml(`${title}: ${profile.name}`)}">${Icons.get(icon, { size: 16 })}</button>`;
    };
    const listed = getProfiles().list().filter(profile => serverModeActive || !isServerOnlyProfile(profile));
    els.activeProfileList.innerHTML = listed.map(profile => {
      const active = profile.id === activeId;
      const description = profile.id === READONLY_PROFILE_ID ? t('profile_mirror_description') : profile.description;
      const displayName = formatProfileDisplayName(profile);
      return `<div class="header-profile-item${active ? ' active' : ''}">
        <button type="button" class="header-profile-option${active ? ' active' : ''}" data-profile-id="${escapeHtml(profile.id)}" role="menuitemradio" aria-checked="${active}" title="${escapeHtml(displayName)}">
          <span class="header-profile-option-name">${escapeHtml(displayName)}</span>
          ${description ? `<span class="header-profile-option-description">${escapeHtml(description)}</span>` : ''}
        </button>
        <div class="header-profile-item-actions">
          ${actionButton(profile, 'inspect', 'search', 'btn_inspect_profile_title')}
          ${actionButton(profile, 'edit', 'edit', 'btn_edit_profile_title')}
          ${profile.id === READONLY_PROFILE_ID ? '' : actionButton(profile, 'delete', 'trash', 'btn_delete_profile_item_title')}
        </div>
      </div>`;
    }).join('');
  }

  /** Resumen de cada capítulo del editor de perfiles, visible con el capítulo plegado. */
  function syncProfileChapterSummaries() {
    const optionText = select => select.selectedOptions[0]?.textContent.trim() || '';
    const model = els.settingModel.value.trim();
    els.profileSummaryConnection.textContent = `${model || t('profile_summary_no_model')} · ${optionText(els.settingApiType)}`;
    els.profileSummaryWebllm.textContent = `${optionText(els.settingWebllmContextWindow)} · ${optionText(els.settingWebllmPrefillChunk)}`;
    const behavior = [t(els.settingSystemPrompt.value.trim() ? 'profile_summary_custom_prompt' : 'profile_summary_no_prompt')];
    if (providerSupportsTemperature()) behavior.push(t('profile_summary_temperature', { val: els.settingTemperature.value }));
    els.profileSummaryBehavior.textContent = behavior.join(' · ');
  }

  /** Al abrir el editor solo se despliega la conexión. */
  function resetProfileChapters() {
    els.profilesDialog.querySelectorAll('.profile-chapter').forEach(chapter => {
      chapter.open = chapter === els.profileChapterConnection;
    });
  }

  /** Capítulo plegable del editor de perfiles; su cabecera resume el contenido aunque esté cerrado. */
  const profileChapter = (id, summaryId, titleKey, body) => `<details id="${id}" class="profile-chapter">
          <summary class="profile-chapter-summary"><svg class="ui-icon profile-chapter-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><use href="#icon-chevron-right"></use></svg><span class="profile-chapter-title" data-i18n="${titleKey}">${t(titleKey)}</span><span id="${summaryId}" class="profile-chapter-detail"></span></summary>
          <div class="profile-chapter-body">${body}</div>
        </details>`;

  function getProfilesDialogHTML() {
    return `<div class="modal-header settings-section-header">
      <div class="modal-title">
        <h3 data-i18n="profiles_modal_title">Perfil</h3>
      </div>
      <div class="settings-header-actions">
        <label id="api-key-lock-control" class="profile-lock-control" for="setting-api-key-locked"><input type="checkbox" id="setting-api-key-locked"><span data-i18n="profile_api_key_lock">Bloquear cambios</span></label>
        <span id="api-key-locked-status" class="profile-lock-status" hidden data-i18n="profile_api_key_locked">Cambios bloqueados</span>
        <button type="button" id="btn-save-profile" class="btn-primary btn-save-header" data-i18n-title="btn_save_profile_title" title="Guardar los cambios del perfil" disabled>
          <svg class="ui-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-save"></use></svg>
          <span class="btn-text-responsive" data-i18n="btn_save_profile_short">Guardar</span>
        </button>
        <button id="btn-close-profiles" type="button" class="btn-close" data-i18n-aria="modal_close_aria" aria-label="Cerrar modal"><svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-close"></use></svg></button>
      </div>
    </div>
    <form id="profiles-form" class="settings-form-wrapper">
      <div class="modal-body">
        <input type="hidden" id="profile-select-helper">
        <div id="profile-action-feedback" class="server-query-status" hidden></div>

        <div class="form-field"><label for="setting-profile-name"><strong data-i18n="field_profile_name_label">Nombre del Perfil</strong></label><input type="text" id="setting-profile-name" data-i18n-placeholder="field_profile_placeholder" placeholder="Nombre del perfil (ej: LM Studio, Ollama, OpenRouter...)" autocomplete="off"></div>
        <div class="form-field"><label for="setting-profile-description"><strong data-i18n="field_profile_description_label">Descripción</strong></label><textarea id="setting-profile-description" rows="2" data-i18n-placeholder="field_profile_description_placeholder" placeholder="Describe brevemente este perfil..."></textarea></div>

        <div class="profile-chapters">
        ${profileChapter('profile-chapter-connection', 'profile-summary-connection', 'profile_chapter_connection', `
            <div class="form-field"><label for="setting-api-type"><strong data-i18n="field_api_type">Tipo de Interfaz / Protocolo</strong></label><select id="setting-api-type" class="combobox-select-helper setting-api-type"><option value="openai" selected>OpenAI / LM Studio / LocalAI / vLLM (/v1)</option><option value="ollama">Ollama (/api/tags)</option><option value="openrouter">OpenRouter (/api/v1)</option><option value="claude">Anthropic Claude (/v1)</option><option value="gemini">Google Gemini (OpenAI compat)</option><option value="webllm">WebLLM (WebGPU local)</option><option value="agy-cli" data-i18n="profile_agy_cli_type">Agy CLI (solo servidor)</option><option value="codex-cli" data-i18n="profile_codex_cli_type">Codex CLI (solo servidor)</option><option value="claude-cli" data-i18n="profile_claude_cli_type">Claude CLI (solo servidor)</option><option value="mirror" data-i18n="profile_mirror_type">Espejo (sin red)</option></select></div>
            <div class="form-field"><label for="setting-api-url"><strong data-i18n="field_api_url">URL del Servidor / Endpoint de Chat</strong></label><div class="input-with-button-wrapper"><input type="url" id="setting-api-url" placeholder="http://localhost:1234/v1" required><button type="button" id="btn-query-server" class="btn-query-server" data-i18n-title="btn_query_title" title="Consultar modelos disponibles y capacidades de la API en el servidor"><svg class="ui-icon query-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-search"></use></svg><span class="query-btn-text" data-i18n="btn_query_text">Query</span></button></div><div class="webllm-info-bar"><span id="webllm-local-hint" class="label-hint webllm-local-hint" hidden data-i18n="webllm_local_hint">Ejecución local en este navegador.</span><a id="webllm-help-link" class="webllm-help-link" href="help/webllm.html" target="_blank" rel="noopener noreferrer" hidden><svg class="ui-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-help-circle"></use></svg><span data-i18n="webllm_help_link">Guía de configuración WebLLM</span><svg class="ui-icon" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-external-link"></use></svg></a></div><div id="server-query-status" class="server-query-status" hidden></div><span id="profile-save-query-hint" class="label-hint" data-i18n="profile_save_changes_required">Realiza algún cambio en el perfil para habilitar el guardado.</span></div>
            <div class="form-field api-key-field"><label for="setting-api-key"><strong data-i18n="field_api_key">Clave de API (API Key)</strong><span class="label-hint"><span id="api-key-hint-text" data-i18n="field_api_key_hint">Opcional si usas un servidor local (LM Studio / Ollama / LocalAI).</span> <a id="api-key-free-help-link" href="" target="_blank" rel="noopener noreferrer" data-i18n="field_api_key_free_help" hidden>Cómo obtener una API key gratuita</a></span></label><div class="input-password-wrapper"><input type="password" id="setting-api-key" placeholder="sk-..." autocomplete="new-password"><button type="button" class="btn-toggle-visibility" aria-pressed="false" data-i18n-title="btn_toggle_key_title" title="Mostrar/Ocultar clave"><svg class="ui-icon icon-reveal" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><use href="#icon-eye"></use></svg><svg class="ui-icon icon-conceal" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><use href="#icon-eye-off"></use></svg></button></div></div>
            <div class="form-field"><label for="setting-model"><strong data-i18n="field_model">Nombre del Modelo</strong><span class="label-hint" data-i18n="field_model_hint">Selecciona de la lista del servidor o escribe cualquier nombre personalizado.</span></label><div class="combobox-wrapper"><input type="text" id="setting-model" list="model-datalist" data-i18n-placeholder="field_model_placeholder" placeholder="Escribe o pulsa Query para consultar modelos..." autocomplete="off"><select id="model-select-helper" class="combobox-select-helper" title="Seleccionar modelo de la lista"><option value="" disabled selected data-i18n="model_select_default">▾ Elegir modelo detectado...</option></select><datalist id="model-datalist"></datalist></div></div>
            <div class="form-field"><label for="setting-context-window"><strong data-i18n="field_context_window">Ventana de contexto (Opcional)</strong><span class="label-hint" data-i18n="field_context_window_hint">Tokens máximos del modelo si el servidor no los publica o quieres fijarlos manualmente.</span></label><input type="number" id="setting-context-window" min="1024" step="1" data-i18n-placeholder="field_context_window_placeholder" placeholder="Automático (según servidor o 128000)"></div>
        `)}
        ${profileChapter('webllm-params-panel', 'profile-summary-webllm', 'webllm_params_title', `
            <div class="webllm-params-grid"><div class="webllm-param-item"><label for="setting-webllm-context-window"><span data-i18n="field_webllm_context_window">Ventana de contexto (context_window_size)</span><select id="setting-webllm-context-window" class="combobox-select-helper">${Defaults.WEBLLM_CONTEXT_WINDOW_SIZES.map(size => `<option value="${size}">${size} (${size / 1024}K)</option>`).join('')}</select></label></div><div class="webllm-param-item"><label for="setting-webllm-prefill-chunk"><span data-i18n="field_webllm_prefill_chunk">Bloque de prefill (prefill_chunk_size)</span><select id="setting-webllm-prefill-chunk" class="combobox-select-helper"><option value="default" selected data-i18n="webllm_opt_default">Por defecto del modelo</option><option value="512">512</option><option value="1024">1024</option><option value="2048">2048</option><option value="4096">4096</option></select></label></div></div>
        `)}
        ${profileChapter('profile-chapter-behavior', 'profile-summary-behavior', 'profile_chapter_behavior', `
            <div class="form-field">
              <label for="setting-system-prompt"><strong data-i18n="field_system_prompt">Prompt del Sistema (Opcional)</strong><span class="label-hint" data-i18n="field_system_prompt_hint">Instrucciones base personalizadas que guían el comportamiento del asistente (opcional).</span></label>
              <textarea id="setting-system-prompt" rows="4" data-i18n-placeholder="field_system_prompt_placeholder" placeholder="Escribe aquí tus instrucciones personalizadas para el modelo (opcional)..."></textarea>
            </div>
            <div class="form-field">
              <label for="setting-temperature"><strong><span data-i18n="field_temperature">Temperatura</span>: <span id="temperature-val">0.7</span></strong><span class="label-hint" id="temperature-hint" data-i18n="field_temperature_hint">Controla la creatividad de las respuestas (0 = determinista/preciso, 1 = creativo).</span></label>
              <input type="range" id="setting-temperature" min="0" max="1.5" step="0.1" value="0.7">
            </div>
        `)}
        </div>
      </div>
    </form>`;
  }

  /** Inserta el marcado del diálogo de perfil, que zerochat.html deja vacío. */
  function ensureDialogMarkup() {
    const profilesDialog = document.getElementById('profiles-dialog');
    if (!profilesDialog.firstElementChild) profilesDialog.innerHTML = getProfilesDialogHTML();
  }

  let serverModeActive = false;
  const isServerMode = () => serverModeActive;

  /** Indica si el perfil activo y la conexión admiten ejecución en segundo plano. */
  function getBackgroundEligibility(config, connected) {
    if (!connected) return { allowed: false, reasonKey: 'profile_background_disconnected' };
    const activeId = config?.activeProfile?.id;
    if (activeId === getProfiles().READONLY_PROFILE_ID || config?.apiType === 'mirror') {
      return { allowed: false, reasonKey: 'profile_background_unsupported' };
    }
    if (config?.apiType === 'webllm') {
      return { allowed: false, reasonKey: 'profile_background_webllm_unsupported' };
    }
    return { allowed: true, reasonKey: '' };
  }

  function syncBackgroundToggle() {
    if (!els?.toggleBackgroundRun || !els?.profileBackgroundHint) return;
    const connected = getMCP().manager.isProxyConnected();
    const { allowed, reasonKey } = getBackgroundEligibility(runtimeConfig(), connected);
    if (!allowed && serverModeActive) serverModeActive = false;
    // Con un perfil que solo funciona en el servidor, salir del modo servidor dejaría el chat sin poder usarlo: el
    // conmutador se bloquea y se dice por qué. Para salir, primero se elige otro perfil.
    const locked = allowed && serverModeActive && serverOnlyActive();
    const hintKey = !allowed ? reasonKey : locked ? 'profile_background_server_only' : '';
    els.toggleBackgroundRun.disabled = !allowed || locked;
    els.toggleBackgroundRun.checked = allowed && serverModeActive;
    els.profileBackgroundHint.hidden = !hintKey;
    els.profileBackgroundHint.textContent = hintKey ? t(hintKey) : '';
  }

  /** Si el perfil activo solo funciona en el servidor: entonces el modo servidor no se puede apagar. */
  const serverOnlyActive = () => isServerOnlyProfile(getProfiles().get(runtimeConfig().activeProfile?.id));

  function setServerMode(active) {
    const connected = getMCP().manager.isProxyConnected();
    const { allowed } = getBackgroundEligibility(runtimeConfig(), connected);
    // Con un perfil que solo funciona en el servidor, el modo servidor se enciende en cuanto hay conexión (al recargar
    // o al abrir una conversación que no era de servidor): sin él, el chat no podría usarlo.
    serverModeActive = (Boolean(active) || serverOnlyActive()) && allowed;
    syncActiveProfileTrigger();
  }

  function syncActiveProfileTrigger() {
    if (!els?.activeProfileTrigger || !els?.activeProfileName) return;
    const cfg = runtimeConfig?.();
    const displayName = formatProfileDisplayName(cfg?.activeProfile);
    if (serverModeActive || serverOnlyActive()) {
      // Un perfil que solo funciona en el servidor lo enciende en cuanto hay conexión, también al recargar sin
      // conversación abierta (setServerMode no llega a llamarse).
      const { allowed } = getBackgroundEligibility(cfg, getMCP().manager.isProxyConnected());
      serverModeActive = allowed && (serverModeActive || serverOnlyActive());
    }
    els.activeProfileTrigger.classList.toggle('server-mode', serverModeActive);
    els.activeProfileName.textContent = displayName;
    const title = serverModeActive
      ? t('profile_background_mode_active', { name: displayName })
      : t('profile_badge_title');
    // Marca de la comprobación del perfil (ChatProfileCheck): listo, comprobando o el motivo de que no lo esté.
    const check = getState().get('ui').profileCheck;
    els.activeProfileTrigger.dataset.check = check.status;
    const checkKey = PROFILE_CHECK_KEYS[check.reason || check.status];
    els.activeProfileTrigger.title = checkKey ? `${title} · ${t(checkKey, { message: check.message })}` : title;
    syncBackgroundToggle();
  }

  /**
   * En conversaciones de agente en solo lectura oculta el selector de perfil de la pestaña y muestra
   * la pastilla fija con el agente y su perfil en el tooltip, sin alterar el perfil activo de la pestaña.
   */
  function syncHeaderReadOnly(elements, agentSession) {
    const isAgent = Boolean(agentSession);
    elements.headerProfileMenu.hidden = isAgent;
    elements.headerReadonlyBadge.hidden = !isAgent;
    if (!isAgent) {
      elements.headerReadonlyBadge.removeAttribute('title');
      return;
    }
    if (elements.activeProfilePopover.open || !elements.activeProfilePopover.hidden) {
      closeProfileMenu();
    }
    const rawProfile = String(agentSession.profileId || '').trim();
    const resolvedProfile = rawProfile ? (formatProfileDisplayName(getProfiles().get(rawProfile)) || rawProfile) : '';
    elements.headerReadonlyBadge.title = resolvedProfile
      ? t('agent_supervision_header_title_profile', { agent: agentSession.agent, profile: resolvedProfile })
      : t('agent_supervision_header_title', { agent: agentSession.agent });
  }

  function syncPopoverPosition() {
    if (!els.activeProfilePopover || !els.activeProfileTrigger) return;
    if (window.innerWidth <= 640) {
      els.activeProfilePopover.style.left = '';
      els.activeProfilePopover.style.transform = '';
      return;
    }
    const trigger = els.activeProfileTrigger.getBoundingClientRect();
    const triggerCenter = trigger.left + trigger.width / 2;
    els.activeProfilePopover.style.left = `${triggerCenter}px`;
    els.activeProfilePopover.style.transform = 'translateX(-50%)';
  }

  function setProfileMenuOpen(open) {
    els.activeProfileTrigger.setAttribute('aria-expanded', String(open));
    els.activeProfilePopover.hidden = !open;
    if (open) {
      if (!els.activeProfilePopover.open) els.activeProfilePopover.showModal();
      syncPopoverPosition();
    } else {
      if (els.activeProfilePopover.open) els.activeProfilePopover.close();
      els.activeProfilePopover.style.left = '';
      els.activeProfilePopover.style.transform = '';
    }
  }

  function openProfileMenu() {
    renderProfileMenu();
    syncBackgroundToggle();
    setProfileMenuOpen(true);
    const firstOption = els.activeProfileList?.querySelector('button');
    if (firstOption) firstOption.focus();
  }

  function closeProfileMenu() {
    setProfileMenuOpen(false);
  }

  /** Valores del formulario del editor tal como están en sus campos. */
  function readProfileForm() {
    return {
      apiType: els.settingApiType.value,
      apiUrl: els.settingApiUrl.value,
      apiKey: els.settingApiKey.value,
      apiKeyLocked: els.settingApiKeyLocked.checked,
      model: els.settingModel.value,
      contextWindow: els.settingContextWindow.value,
      systemPrompt: els.settingSystemPrompt.value,
      temperature: els.settingTemperature.value,
      webllmContextWindow: els.settingWebllmContextWindow.value,
      webllmPrefillChunk: els.settingWebllmPrefillChunk.value
    };
  }

  /**
   * Sube al servidor conectado un perfil ya guardado en el navegador y lo marca sincronizado; sin conexión o si falla,
   * queda para la siguiente sincronización. Sin apiKey en settings el servidor conserva la suya. Devuelve true si
   * quedó pendiente por un fallo.
   */
  async function pushSavedProfile(saved, settings) {
    if (!getMCP().manager.isProxyConnected()) return false;
    try {
      await getMCP().manager.saveServerProfile({
        id: saved.id, name: saved.name, description: saved.description, updatedAt: saved.updatedAt, settings
      });
      getProfiles().save(saved, { synced: true, preserveUpdatedAt: true });
      return false;
    } catch (error) {
      console.warn('[UIProfiles] Could not save profile to server; queued for sync:', error);
      return true;
    }
  }

  /** Guarda el perfil editado en el navegador y, si hay conexión, también en el servidor; devuelve true si puede cerrarse. */
  async function handleSaveProfile() {
    const Profiles = getProfiles();
    const name = els.settingProfileName.value.trim();
    const selected = Profiles.get(selectedProfileId());
    const decision = getSaveDecision(editor, {
      name,
      selected,
      sameName: Profiles.findByName(name)
    });
    // Sin nada que guardar, Guardar cierra el panel como en el resto de paneles.
    if (decision.action !== 'save') {
      if (decision.action === 'error') showProfileFeedback(decision.message, 'error');
      return decision.action === 'close';
    }

    const description = els.settingProfileDescription.value.trim();
    const settings = buildProfileSettings(selected?.settings || Profiles.NEW_PROFILE_SETTINGS, readProfileForm());
    const targetId = selected?.id || Profiles.createId(name);
    const saved = await Profiles.saveEditable({
      id: targetId,
      name,
      description,
      settings
    }, { synced: false });

    const pendingSync = await pushSavedProfile(saved, { ...settings, apiKey: settings.apiKey || '' });

    populateProfileSelector(saved.id);
    updateEditor({ dirty: false, loadedApiKey: settings.apiKey });
    setProfileQueryState(false);
    const displayName = formatProfileDisplayName(saved);
    // Un perfil solo de servidor no se activa ni se lista fuera del modo servidor: se avisa de dónde estará.
    if (isServerOnlyProfile(saved) && !serverModeActive) {
      renderProfileMenu();
      const serverOnlyNotice = t('msg_profile_server_only_saved', { name: displayName });
      const alertText = pendingSync
        ? `${serverOnlyNotice}\n\n${t('msg_profile_saved_pending_sync', { name: displayName })}`
        : serverOnlyNotice;
      await getDialogs().alert(alertText, { type: pendingSync ? 'warning' : 'info' });
      return true;
    }
    activateConnectionProfile(saved.id);
    showProfileFeedback(t(pendingSync ? 'msg_profile_saved_pending_sync' : 'msg_profile_saved', { name: displayName }), pendingSync ? 'warning' : 'success');
    return true;
  }

  async function handleDeleteProfileById(profileId) {
    const Profiles = getProfiles();
    const profile = Profiles.get(profileId);
    if (!profile || profileId === Profiles.READONLY_PROFILE_ID) {
      showProfileFeedback(t('err_profile_read_only'), 'error');
      return false;
    }
    const displayName = formatProfileDisplayName(profile);
    if (!await getDialogs().confirm(t('confirm_delete_profile', { name: displayName }))) return false;

    if (getMCP().manager.isProxyConnected()) {
      try {
        await getMCP().manager.deleteServerProfile(profile.id);
      } catch (error) {
        console.warn('[UIProfiles] Could not delete profile on server:', error);
      }
    }
    if (!Profiles.remove(profile.id)) return false;
    if (runtimeConfig().activeProfile?.id === profile.id) getConfig().activateFallbackProfile();
    const nextActiveId = runtimeConfig().activeProfile?.id || '';
    populateProfileSelector(nextActiveId);
    applyProfileToForm(runtimeConfig(), nextActiveId);
    setProfileQueryState(false);
    // El control del perfil activo se actualiza también si el borrado no cambió la configuración.
    options.updateUIFromConfig();
    renderProfileMenu();
    syncActiveProfileTrigger();
    showProfileFeedback(t('msg_profile_deleted', { name: displayName }), 'success');
    return true;
  }

  async function handleInspectProfile(profileId) {
    try {
      const profile = await getProfiles().load(profileId);
      if (!profile) return;
      closeProfileMenu();
      await options.inspectProfile(profile);
    } catch (error) {
      showProfileFeedback(t('err_profile_api_key', { err: error?.message || t('notice_error') }), 'error');
    }
  }

  function hideEditorStatus() {
    els.serverQueryStatus.hidden = true;
    els.profileActionFeedback.hidden = true;
  }

  function resetProfileFormToSelected() {
    const profile = getProfiles().get(selectedProfileId());
    applyProfileToForm(profile?.settings || runtimeConfig(), selectedProfileId());
    hideEditorStatus();
    setProfileQueryState(false);
  }

  function showProfilesDialog() {
    hideEditorStatus();
    resetProfileChapters();
    updateEditor({ dirty: false });
    setProfileQueryState(false);
    options.loadCachedModels();
    syncProfileSaveState();
    if (!els.profilesDialog.open) els.profilesDialog.showModal();
  }

  /** Abre el editor vacío para un perfil nuevo: no hereda nombre, clave ni bloqueo del anterior. */
  function openNewProfileModal() {
    closeProfileMenu();
    options.closeSettingsModal();
    populateProfileSelector('');
    applyProfileToForm(getProfiles().NEW_PROFILE_SETTINGS, '');
    // Un perfil nuevo no tiene clave que descifrar.
    updateEditor({ loadedApiKey: '' });
    showProfilesDialog();
    els.settingProfileName.focus();
  }

  function openProfilesModal(targetProfileId = null) {
    closeProfileMenu();
    options.closeSettingsModal();
    const profileId = targetProfileId || runtimeConfig().activeProfile?.id || '';
    populateProfileSelector(profileId);
    applyProfileToForm(getProfiles().get(profileId)?.settings || runtimeConfig(), profileId);
    showProfilesDialog();
  }

  let isClosingProfilesModal = false;

  /** Cierra el editor; con cambios o una consulta sin guardar pide confirmación salvo con `force`. */
  async function closeProfilesModal(force = false) {
    if (!els.profilesDialog.open || isClosingProfilesModal) return false;
    const confirmation = getCloseConfirmation(editor);
    if (!force && confirmation) {
      isClosingProfilesModal = true;
      try {
        const discard = await getDialogs().confirm(confirmation);
        if (!discard) {
          els.btnSaveProfile.focus();
          return false;
        }
      } finally {
        isClosingProfilesModal = false;
      }
    }
    updateEditor({ dirty: false });
    resetProfileFormToSelected();
    els.profilesDialog.close();
    return true;
  }

  /** Cambia al perfil guardado cuyo nombre se escribe en el editor. */
  function switchToProfile(profile) {
    els.profileSelectHelper.value = profile.id;
    applyProfileToForm(profile.settings, profile.id);
    els.settingProfileDescription.value = profile.description || '';
    activateConnectionProfile(profile.id);
    updateEditor({ dirty: false });
    setProfileQueryState(false);
  }

  function bindEditor() {
    listen(els.profilesDialog, 'cancel', event => {
      if (!hasPendingChanges(editor)) {
        resetProfileFormToSelected();
        return;
      }
      event.preventDefault();
      closeProfilesModal(false);
    });
    const onModify = () => {
      updateEditor({ dirty: true });
      syncProfileSaveState();
    };
    listen(els.profilesDialog, 'input', onModify);
    listen(els.profilesDialog, 'change', onModify);
    // Un capítulo abierto al fondo del panel queda a la vista: entero si cabe y, si no, desde su cabecera.
    els.profilesDialog.querySelectorAll('.profile-chapter').forEach(chapter => listen(chapter, 'toggle', () => {
      if (chapter.open) {
        chapter.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }));

    listen(els.settingProfileName, 'change', () => {
      const profile = getProfiles().findByName(els.settingProfileName.value.trim());
      if (profile) switchToProfile(profile);
      syncProfileSaveState();
    });
    listen(els.settingProfileName, 'input', syncProfileSaveState);

    listen(els.settingApiType, 'change', () => {
      const registry = getProviders().registry;
      const currentUrl = els.settingApiUrl.value.trim();
      // Una URL vacía o de otro proveedor conocido se sustituye por la del proveedor elegido.
      if (!currentUrl || registry.getConnectionEndpoints().includes(currentUrl)) {
        const endpoint = registry.get(els.settingApiType.value).getConnectionConfig().endpoint;
        if (endpoint) els.settingApiUrl.value = endpoint;
      }
      syncProviderFields();
      options.loadCachedModels();
      setProfileQueryState(false);
    });
    for (const input of [els.settingApiUrl, els.settingApiKey]) {
      listen(input, 'input', () => setProfileQueryState(false));
    }
    listen(els.modelSelectHelper, 'change', () => {
      els.settingModel.value = els.modelSelectHelper.value;
    });
    const syncModelHelper = () => { els.modelSelectHelper.value = els.settingModel.value.trim(); };
    listen(els.settingModel, 'input', syncModelHelper);
    listen(els.settingModel, 'change', syncModelHelper);

    listen(els.btnSaveProfile, 'click', event => {
      event.preventDefault();
      handleSaveProfile()
        .then(saved => { if (saved) closeProfilesModal(true); })
        .catch(error => showProfileFeedback(error?.message || String(error), 'error'));
    });
    listen(els.btnCloseProfiles, 'click', () => closeProfilesModal(false));
    listen(els.settingTemperature, 'input', event => { els.temperatureVal.textContent = event.target.value; });
  }

  function bindMenu() {
    listen(els.activeProfileTrigger, 'click', event => {
      event.stopPropagation();
      if (!els.activeProfilePopover.open || els.activeProfilePopover.hidden) openProfileMenu();
      else closeProfileMenu();
    });
    listen(els.activeProfileTrigger, 'keydown', event => {
      if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        openProfileMenu();
      }
    });
    listen(window, 'resize', () => {
      if (els.activeProfilePopover.open && !els.activeProfilePopover.hidden) syncPopoverPosition();
    });
    listen(els.activeProfilePopover, 'cancel', event => {
      event.preventDefault();
      closeProfileMenu();
      els.activeProfileTrigger.focus();
    });
    listen(els.activeProfilePopover, 'close', () => {
      setProfileMenuOpen(false);
    });
    listen(els.activeProfilePopover, 'click', event => {
      if (event.target === els.activeProfilePopover) {
        closeProfileMenu();
        els.activeProfileTrigger.focus();
      }
    });
    listen(els.btnMenuNewProfile, 'click', () => {
      closeProfileMenu();
      openNewProfileModal();
    });
    listen(els.btnMenuCloseProfiles, 'click', () => {
      closeProfileMenu();
      els.activeProfileTrigger.focus();
    });
    listen(els.toggleBackgroundRun, 'change', () => {
      setServerMode(els.toggleBackgroundRun.checked);
      renderProfileMenu();
      if (typeof options.onServerModeChanged === 'function') {
        options.onServerModeChanged(serverModeActive);
      }
    });

    listen(els.activeProfileList, 'click', async event => {
      const actionBtn = event.target.closest('[data-profile-action]');
      if (actionBtn) {
        event.stopPropagation();
        const { profileAction, targetId } = actionBtn.dataset;
        if (profileAction === 'edit') openProfilesModal(targetId);
        else if (profileAction === 'inspect') await handleInspectProfile(targetId);
        else if (profileAction === 'delete') await handleDeleteProfileById(targetId);
        return;
      }
      const option = event.target.closest('[data-profile-id]');
      if (!option || !getProfiles().get(option.dataset.profileId)) return;
      // Pulsar el perfil que ya está activo lo vuelve a comprobar: activarlo de nuevo no cambia nada que lo dispare.
      const alreadyActive = option.dataset.profileId === runtimeConfig().activeProfile?.id;
      activateConnectionProfile(option.dataset.profileId);
      if (alreadyActive) getProfileCheck().recheck();
      const { allowed } = getBackgroundEligibility(runtimeConfig(), getMCP().manager.isProxyConnected());
      if (serverModeActive && !allowed) {
        setServerMode(false);
        if (typeof options.onServerModeChanged === 'function') options.onServerModeChanged(false);
      } else {
        syncActiveProfileTrigger();
        if (serverModeActive && typeof options.onServerModeChanged === 'function') options.onServerModeChanged(true);
      }
      options.updateUIFromConfig();
      closeProfileMenu();
      els.activeProfileTrigger.focus();
    });

    listen(els.activeProfilePopover, 'keydown', event => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const buttons = [...els.activeProfileList.querySelectorAll('button')];
      if (!buttons.length) return;
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    });
    listen(document, 'keydown', event => {
      if (event.key !== 'Escape') return;
      if (els.activeProfilePopover.open || els.activeProfileTrigger.getAttribute('aria-expanded') === 'true') {
        closeProfileMenu();
        els.activeProfileTrigger.focus();
      }
    });
  }

  /** Pide confirmación al detectar perfiles de otro servidor o locales antes de fusionarlos. */
  async function confirmServerProfileSync({ previousServerId, localCount, remoteCount }) {
    const key = previousServerId ? 'profile_sync_server_change_desc' : 'profile_sync_first_server_desc';
    const merge = await getDialogs().confirm(t(key, { localCount, remoteCount }), {
      title: t('profile_sync_server_change_title'),
      acceptText: t('profile_sync_merge'),
      cancelText: t('notice_cancel')
    });
    return merge ? 'merge' : 'cancel';
  }

  /**
   * Conecta el menú y el editor de perfiles. `callbacks` aporta getRuntimeConfig, updateUIFromConfig,
   * loadCachedModels, resetTelemetryDisplay, closeSettingsModal e inspectProfile.
   */
  function mount({ elements, ...callbacks }) {
    listeners.dispose();
    els = elements;
    options = callbacks;
    editor = initialEditorState();
    bindEditor();
    bindMenu();
    syncActiveProfileTrigger();
  }

  return {
    mount,
    ensureDialogMarkup,
    renderProfileMenu,
    populateProfileSelector,
    setProfileQueryState,
    closeProfilesModal,
    activateConnectionProfile,
    initialEditorState,
    getSaveHint,
    getSaveDecision,
    getCloseConfirmation,
    buildProfileSettings,
    getBackgroundEligibility,
    isServerMode,
    setServerMode,
    syncActiveProfileTrigger,
    syncHeaderReadOnly,
    confirmServerProfileSync
  };
}));
