/**
 * Catálogo de modelos de la conexión del editor: la caché por conexión (API y URL) de los modelos
 * que publicó el proveedor, los descargados de WebLLM y el contexto que el catálogo da a cada modelo.
 * Sin DOM: ChatUIModels lo pinta; el límite del modelo activo lo publica ChatProfileCheck.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'));
  } else {
    root.ChatModelCatalog = factory(root.ChatUtils);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  const { resolveDep } = Utils;
  const getStorage = () => resolveDep('ChatStorage', './storage.js');
  const getWebLLM = () => resolveDep('ChatWebLLM', './providers-webllm.js');

  const MODEL_CACHE_KEY = 'cached_models';
  const MODEL_CACHE_VERSION = 1;
  // Contexto que se asume para un modelo WebLLM sin dato propio.
  const WEBLLM_DEFAULT_CONTEXT = 4096;

  // Modelos de la última consulta o de la caché de la conexión del editor.
  let currentModels = [];

  /** Id de una entrada del catálogo de modelos: la cadena misma o su id o nombre. */
  const modelId = model => (typeof model === 'string' ? model : (model?.id || model?.name || '')).trim();

  /** Entrada del catálogo para un modelo: por id exacto, sin `models/` ni `:latest`, o por sufijo de ruta. */
  function findModelInCatalog(models, targetModel) {
    const target = String(targetModel || '').trim().toLowerCase();
    if (!Array.isArray(models) || !target) return null;
    const base = id => id.replace(/^models\//, '').replace(/:latest$/, '');
    const targetBase = base(target);
    const entries = models.map(model => ({ model, id: modelId(model).toLowerCase() }));
    const match = entries.find(e => e.id === target)
      || entries.find(e => base(e.id) === targetBase)
      || entries.find(e => e.id.endsWith(`/${target}`) || target.endsWith(`/${e.id}`));
    return match ? match.model : null;
  }

  /**
   * Contexto de un modelo según su entrada del catálogo del proveedor: primero el cargado en el
   * servidor, luego el nominal y por último los tokens máximos declarados; null si no lo publica.
   */
  function getModelContextLimit(model, catalog) {
    const selected = String(model || '').trim();
    if (!selected) return null;
    const entry = findModelInCatalog(catalog, selected);
    const details = entry?.details || entry || {};
    const meta = details.meta || entry?.meta || {};
    const smallest = values => {
      const valid = values.map(Number).filter(value => Number.isFinite(value) && value > 0);
      return valid.length ? Math.floor(Math.min(...valid)) : null;
    };

    const active = smallest([details.loaded_context_length, meta.n_ctx]);
    if (active) return active;
    const nominal = smallest([
      details.max_context_length,
      meta.n_ctx_train,
      details.context_length ?? entry?.context_length,
      details.context_window ?? entry?.context_window,
      details.max_model_len ?? entry?.max_model_len,
      details.inputTokenLimit ?? entry?.inputTokenLimit
    ]);
    if (nominal) return nominal;
    const declared = smallest([details.max_context_tokens ?? details.max_tokens]);
    if (declared) return declared;
    return details.webllmCache || selected.includes('-MLC') ? WEBLLM_DEFAULT_CONTEXT : null;
  }

  function getConnectionCacheKey({ apiType, apiUrl }) {
    const type = String(apiType || 'openai').trim().toLowerCase();
    const url = String(apiUrl || '').trim().replace(/\/+$/, '').toLowerCase();
    return url ? `${type}:${url}` : '';
  }

  /** Caché de modelos por conexión; una ilegible o de otra versión se borra. */
  function readModelCache() {
    const Storage = getStorage();
    const raw = Storage.getStorageItem(MODEL_CACHE_KEY);
    if (raw) {
      try {
        const document = JSON.parse(raw);
        if (document?.version === MODEL_CACHE_VERSION && document.connections && typeof document.connections === 'object') return document;
      } catch (_) { /* caché ilegible */ }
      Storage.deleteStorageItem(MODEL_CACHE_KEY);
    }
    return { version: MODEL_CACHE_VERSION, connections: {} };
  }

  function isDownloaded(model, completed) {
    return model?.details?.webllmCache === 'cached' || completed.has(modelId(model));
  }

  /** Modelos WebLLM con los descargados primero, en el orden del catálogo. */
  function sortWebLLMModels(models) {
    const completed = new Set(getWebLLM().getCompletedModelIds());
    return [...models].sort((a, b) => getWebLLM().compareCatalogModels(a, b, model => isDownloaded(model, completed)));
  }

  /** Modelos WebLLM descargados, ordenados. */
  function downloadedWebLLMModels(models) {
    const completed = new Set(getWebLLM().getCompletedModelIds());
    return sortWebLLMModels(models).filter(model => isDownloaded(model, completed));
  }

  /**
   * Modelos guardados para la conexión, que pasan a ser los del editor. En WebLLM añade los
   * descargados aunque no estén en la caché.
   */
  function load(connection) {
    const cacheKey = getConnectionCacheKey(connection);
    let models = cacheKey ? [...(readModelCache().connections[cacheKey] || [])] : [];
    if (String(connection.apiType || '').trim().toLowerCase() === 'webllm') {
      const known = new Set(models.map(modelId));
      for (const id of getWebLLM().getCompletedModelIds()) {
        if (known.has(id)) continue;
        models.push({ id, name: id, details: { webllmCache: 'cached', loaded_context_length: WEBLLM_DEFAULT_CONTEXT, max_context_length: WEBLLM_DEFAULT_CONTEXT } });
        known.add(id);
      }
      models = sortWebLLMModels(models);
    }
    currentModels = models;
    return models;
  }

  /** Guarda los modelos que publicó la conexión, que pasan a ser los del editor. */
  function save(models, connection) {
    currentModels = models;
    const cacheKey = getConnectionCacheKey(connection);
    if (!cacheKey) return;
    const document = readModelCache();
    document.connections[cacheKey] = models;
    getStorage().setStorageItem(MODEL_CACHE_KEY, JSON.stringify(document));
  }

  /** Contexto de un modelo según el catálogo de la conexión del editor; null si no lo publica. */
  function getContextLimit(model) {
    return getModelContextLimit(model, currentModels);
  }

  return {
    WEBLLM_DEFAULT_CONTEXT,
    modelId,
    findModelInCatalog,
    getModelContextLimit,
    isDownloaded,
    sortWebLLMModels,
    downloadedWebLLMModels,
    load,
    save,
    getContextLimit
  };
}));
