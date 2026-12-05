/**
 * Consulta de modelos del servidor, caché de modelos por conexión y modelos locales de WebLLM.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'));
  } else {
    root.ChatUIModels = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons) {
  'use strict';

  const { resolveDep, escapeHtml, createId } = Utils;
  const { t } = I18n;

  const getApi = () => resolveDep('ChatAPI', './api.js');
  const getDebug = () => resolveDep('ChatDebug', './debug.js');
  const getDialogs = () => resolveDep('ChatDialogs', './ui-dialogs.js');
  const getState = () => resolveDep('ChatState', './state.js');
  const getProviders = () => resolveDep('ChatProviders', './providers.js');
  const getModelCatalog = () => resolveDep('ChatModelCatalog', './model-catalog.js');
  const getWebLLM = () => resolveDep('ChatWebLLM', './providers-webllm.js');

  const addDebugLog = (type, text) => getDebug().addLog(type, text);
  const modelId = model => getModelCatalog().modelId(model);
  const spinner = size => Icons.get('spinner', { size, className: 'ui-icon-spin' });

  const getWebLLMState = () => getState().get('ui').webllm;

  function setWebLLMState(update) {
    getState().set('ui', ui => ({ ...ui, webllm: { ...ui.webllm, ...update } }));
    return getWebLLMState();
  }

  /** Identifica el perfil y la conexión del editor: una operación en curso solo afecta a la suya. */
  const getEditorContextKey = elements => [elements.profileSelectHelper.value, elements.settingApiType.value, elements.settingApiUrl.value].join('|');

  function updateWebLLMModel(id, status) {
    const catalog = getWebLLMState().catalog.map(model => model?.id === id
      ? { ...model, details: { ...model.details, webllmCache: status } }
      : model);
    setWebLLMState({ catalog });
    return catalog;
  }

  function getOllamaConnectionHelp(apiType, error) {
    const message = String(error?.message || error || '');
    const isBrowserNetworkError = /networkerror|failed to fetch|load failed|network request failed/i.test(message);
    return String(apiType).trim().toLowerCase() === 'ollama' && isBrowserNetworkError ? t('err_ollama_origins') : '';
  }

  const isLocallyManaged = apiType => getProviders().registry.get(apiType).getConnectionConfig().localModelManagement === true;

  /**
   * Carga en el editor los modelos guardados para la conexión. En WebLLM añade los descargados
   * aunque no estén en la caché.
   */
  function loadCachedModels(elements, appConfig) {
    const apiType = appConfig.apiType || elements.settingApiType.value;
    const models = getModelCatalog().load({ apiType, apiUrl: appConfig.apiUrl });
    if (models.length > 0) populateModelList(elements, appConfig, models, false);
    return models;
  }

  function createModelOption(id, label = '') {
    const option = document.createElement('option');
    option.value = id;
    if (label) option.textContent = label;
    const contextLimit = getModelCatalog().getContextLimit(id);
    if (contextLimit) option.dataset.contextLength = String(contextLimit);
    return option;
  }

  /** Rellena la lista de modelos del editor; en WebLLM solo ofrece los descargados. */
  function populateModelList(elements, appConfig, models, selectFirstIfEmpty) {
    const apiType = String(elements.settingApiType.value || appConfig?.apiType || '').trim().toLowerCase();
    let ids = models.map(modelId).filter(Boolean);
    if (apiType === 'webllm') ids = getModelCatalog().downloadedWebLLMModels(models).map(modelId).filter(Boolean);

    elements.modelDatalist.replaceChildren(...ids.map(id => createModelOption(id)));

    const currentModel = elements.settingModel.value.trim();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.disabled = true;
    placeholder.textContent = t('model_select_count', { count: ids.length });
    elements.modelSelectHelper.replaceChildren(placeholder, ...ids.map(id => createModelOption(id, id)));
    elements.modelSelectHelper.value = ids.includes(currentModel) ? currentModel : '';

    const firstId = ids[0] || '';
    const replaceModel = apiType === 'webllm' ? !ids.includes(currentModel) : (selectFirstIfEmpty && !currentModel && firstId);
    if (replaceModel) {
      elements.settingModel.value = firstId;
      elements.modelSelectHelper.value = firstId;
    }
  }

  /** Tras descargar o borrar un modelo WebLLM, el modelo elegido debe seguir entre los descargados. */
  function refreshSelectableModels(elements, models) {
    const downloaded = getModelCatalog().downloadedWebLLMModels(models);
    if (!downloaded.some(model => modelId(model) === elements.settingModel.value.trim())) {
      elements.settingModel.value = downloaded.length > 0 ? modelId(downloaded[0]) : '';
    }
    populateModelList(elements, null, downloaded, !elements.settingModel.value);
  }

  /** Texto y porcentaje de un progreso de WebLLM ya normalizado por su adaptador. */
  function describeWebLLMProgress({ phase, percent, detail }) {
    const { step, elapsedSeconds } = getWebLLM().parseProgressDetail(detail);
    if (phase === 'starting') return { text: t('webllm_starting'), percent };
    if (phase === 'ready') return { text: t('webllm_ready'), percent };
    if (!step) return { text: t(phase === 'loading' ? 'webllm_loading_parameters' : 'webllm_preparing'), percent };
    const text = t(step.kind === 'shaders' ? 'webllm_gpu_shaders' : 'webllm_loading_model', {
      current: step.current,
      total: step.total,
      percent: percent === null ? '' : ` · ${Math.round(percent)} %`,
      elapsed: elapsedSeconds === null ? '' : ` · ${t('webllm_elapsed_seconds', { seconds: elapsedSeconds })}`
    });
    return { text, percent };
  }

  function formatWebLLMVram(model) {
    const megabytes = Number(model?.details?.webllmVramMB);
    if (!Number.isFinite(megabytes) || megabytes <= 0) return '';
    const size = megabytes >= 1024 ? `${(megabytes / 1024).toFixed(1).replace(/\.0$/, '')} GB` : `${Math.round(megabytes)} MB`;
    return ` · ${t('webllm_vram_required', { size })}`;
  }

  const formatWebLLMErrorMessage = (error, fallbackKey) => getWebLLM().errorMessage(error) || t(fallbackKey);

  /** Lista de modelos WebLLM con su estado y las acciones de descargar, cancelar y borrar. */
  function renderWebLLMModels(elements, rawModels = getWebLLMState().catalog) {
    const status = elements.serverQueryStatus;
    const models = getModelCatalog().sortWebLLMModels(rawModels);
    const operation = getWebLLMState().operation;
    status.querySelector('.webllm-model-list')?.remove();
    const list = document.createElement('div');
    list.className = 'webllm-model-list';
    const API = getApi();
    const apiType = elements.settingApiType.value;

    for (const model of models) {
      const id = modelId(model);
      if (!id) continue;
      const row = document.createElement('div');
      row.className = 'webllm-model-row';
      const state = model?.details?.webllmCache;
      const label = document.createElement('span');
      const toolsLabel = model?.details?.webllmToolsRecommended === true ? ` · ${t('webllm_tools_recommended')}` : '';
      const stateLabel = text => `${id} · ${text}${formatWebLLMVram(model)}${toolsLabel}`;
      const stateKey = { cached: 'webllm_model_cached', incomplete: 'webllm_model_incomplete', unknown: 'webllm_model_unknown' }[state] || 'webllm_model_missing';
      label.textContent = stateLabel(t(stateKey));
      const progressBar = document.createElement('progress');
      progressBar.className = 'webllm-model-progress';
      progressBar.max = 100;
      progressBar.hidden = true;
      row.append(label, progressBar);

      const createAction = (icon, labelKey, handler, disabled) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'webllm-model-action';
        button.title = t(labelKey);
        button.setAttribute('aria-label', t(labelKey));
        button.innerHTML = Icons.get(icon, { size: 14 });
        button.disabled = disabled;
        button.addEventListener('click', handler);
        return button;
      };

      /** Reserva la operación del modelo; al terminar solo se aplica si el editor sigue en la misma conexión. */
      const startOperation = () => {
        const operationId = createId();
        const contextKey = getEditorContextKey(elements);
        setWebLLMState({ operation: { id: operationId, modelId: id, contextKey } });
        list.querySelectorAll('button').forEach(action => { action.disabled = true; });
        progressBar.hidden = false;
        progressBar.removeAttribute('value');
        return {
          isCurrent: () => getWebLLMState().operation?.id === operationId && getEditorContextKey(elements) === contextKey,
          finish: () => { if (getWebLLMState().operation?.id === operationId) setWebLLMState({ operation: null }); }
        };
      };
      const applyStatus = webllmCache => {
        const catalog = updateWebLLMModel(id, webllmCache);
        setWebLLMState({ operation: null });
        refreshSelectableModels(elements, catalog);
        renderWebLLMModels(elements, catalog);
      };
      /** Vuelve a pintar la lista con el estado del modelo (reactiva todas sus acciones) y el error en su fila. */
      const applyError = (webllmCache, errorMsg) => {
        applyStatus(webllmCache);
        const currentRow = [...elements.serverQueryStatus.querySelectorAll('.webllm-model-row')]
          .find(item => item.querySelector('span').textContent.startsWith(`${id} ·`));
        if (currentRow) currentRow.querySelector('span').textContent = stateLabel(errorMsg);
      };

      const downloadModel = async event => {
        const button = event.currentTarget;
        if (getWebLLMState().operation?.modelId === id) {
          button.disabled = true;
          label.textContent = stateLabel(t('webllm_cancelling'));
          await API.cancelLocalModelOperation(id, apiType);
          return;
        }
        const op = startOperation();
        button.disabled = false;
        button.title = t('webllm_cancel');
        button.setAttribute('aria-label', t('webllm_cancel'));
        button.innerHTML = Icons.get('stop', { size: 14 });
        label.textContent = stateLabel(t('webllm_preparing'));
        addDebugLog('system', `[WebLLM] Preparing model ${id}`);
        const update = progress => {
          if (!op.isCurrent()) return;
          const feedback = describeWebLLMProgress(progress);
          label.textContent = stateLabel(feedback.text);
          if (feedback.percent === null) progressBar.removeAttribute('value');
          else progressBar.value = feedback.percent;
        };
        try {
          if (!await API.downloadLocalModel(id, update, apiType)) throw new Error(t('webllm_model_incomplete'));
          addDebugLog('system', `[WebLLM] Model ${id} downloaded and ready`);
          if (op.isCurrent()) applyStatus('cached');
        } catch (error) {
          const errorMsg = formatWebLLMErrorMessage(error, 'webllm_model_incomplete');
          addDebugLog('error', `[WebLLM] Could not prepare model ${id}: ${errorMsg}`);
          console.error(`[WebLLM] Could not prepare model ${id}:`, error);
          if (op.isCurrent()) applyError('incomplete', errorMsg);
        } finally {
          op.finish();
        }
      };

      const deleteModel = async event => {
        const button = event.currentTarget;
        if (!await getDialogs().confirm(t('confirm_webllm_delete', { model: id }))) return;
        const op = startOperation();
        button.dataset.loading = 'true';
        button.innerHTML = spinner(14);
        label.textContent = stateLabel(t('webllm_deleting'));
        addDebugLog('system', `[WebLLM] Deleting model ${id} from local storage`);
        try {
          if (!await API.deleteLocalModel(id, apiType)) throw new Error(t('webllm_delete_failed'));
          addDebugLog('system', `[WebLLM] Model ${id} deleted`);
          if (op.isCurrent()) applyStatus('missing');
        } catch (error) {
          const errorMsg = formatWebLLMErrorMessage(error, 'webllm_delete_failed');
          addDebugLog('error', `[WebLLM] Could not delete model ${id}: ${errorMsg}`);
          console.error(`[WebLLM] Could not delete model ${id}:`, error);
          // Sigue en la caché: la lista vuelve a su estado con el resto de acciones activas.
          if (op.isCurrent()) applyError(state, errorMsg);
        } finally {
          op.finish();
        }
      };

      const actions = document.createElement('div');
      actions.className = 'webllm-model-actions';
      if (state === 'cached') {
        actions.append(createAction('trash', 'webllm_delete', deleteModel, Boolean(operation)));
      } else {
        actions.append(
          createAction('download', 'webllm_download', downloadModel, Boolean(operation)),
          createAction('trash', 'webllm_delete', deleteModel, Boolean(operation) || state !== 'incomplete')
        );
      }
      row.appendChild(actions);
      list.appendChild(row);
    }
    status.appendChild(list);
  }

  /** Consulta los modelos del servidor del editor. Devuelve true si obtuvo una lista. */
  async function handleQueryServer(elements, appConfig) {
    const apiType = (elements.settingApiType.value || appConfig.apiType || 'openai').trim();
    let apiUrl = elements.settingApiUrl.value.trim();
    const apiKey = elements.settingApiKey.value.trim();
    if (!apiUrl) {
      apiUrl = String(getProviders().registry.get(apiType).getConnectionConfig().endpoint || elements.settingApiUrl.placeholder || '').trim();
      elements.settingApiUrl.value = apiUrl;
    }

    const status = elements.serverQueryStatus;
    status.hidden = false;
    if (!apiUrl) {
      status.className = 'server-query-status status-error';
      status.textContent = t('err_invalid_url');
      return false;
    }

    const button = elements.btnQueryServer;
    const queryText = button.querySelector('.query-btn-text');
    button.disabled = true;
    button.classList.add('loading');
    queryText.textContent = t('btn_querying_text');
    status.className = 'server-query-status status-loading';
    status.textContent = t('err_connecting_models', { url: apiUrl });

    try {
      addDebugLog('network', `Querying models at ${apiUrl} [${apiType}]`);
      const res = await getApi().fetchServerModels(apiUrl, apiKey, apiType);
      addDebugLog('raw', `<<< INCOMING (fetchServerModels):\n${JSON.stringify(res, null, 2)}`);
      if (!res.success || !res.models?.length) throw new Error(res.error || 'The server did not return a valid model list.');

      const locallyManaged = isLocallyManaged(apiType);
      const models = locallyManaged ? getModelCatalog().sortWebLLMModels(res.models) : res.models;
      getModelCatalog().save(models, { apiUrl, apiType });
      if (locallyManaged) refreshSelectableModels(elements, models);
      else populateModelList(elements, appConfig, models, true);

      status.className = 'server-query-status status-success';
      status.textContent = t('msg_models_success_text', { count: res.count, endpoint: res.endpoint });
      if (locallyManaged) {
        const contextKey = getEditorContextKey(elements);
        const { operation } = getWebLLMState();
        setWebLLMState({ catalog: models, contextKey, operation: operation?.contextKey === contextKey ? operation : null });
        renderWebLLMModels(elements, models);
      }
      return true;
    } catch (err) {
      console.error('[UIModels] Model query failed:', err);
      status.className = 'server-query-status status-error';
      status.innerHTML = getOllamaConnectionHelp(apiType, err) || t('err_api_connect', { err: escapeHtml(err.message || String(err)) });
      return false;
    } finally {
      button.disabled = false;
      button.classList.remove('loading');
      queryText.textContent = t('btn_query_text');
    }
  }

  return {
    loadCachedModels,
    handleQueryServer
  };
});
