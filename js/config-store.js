/**
 * Sole runtime configuration boundary. UI and execution must read this store,
 * never the editable profile repository or browser storage directly.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./state.js'), require('./storage.js'), require('./profile-repository.js'), require('./defaults.js'), require('./utils.js'));
  } else {
    root.ChatConfig = factory(root.ChatState, root.ChatStorage, root.ChatProfileRepository, root.ChatDefaults, root.ChatUtils);
  }
}(typeof self !== 'undefined' ? self : this, function (State, Storage, Profiles, Defaults, Utils) {
  'use strict';

  const WEBLLM_DEFAULT_CONTEXT_WINDOW_SIZE = String(Defaults.WEBLLM_DEFAULT_CONTEXT_WINDOW_SIZE);
  const PROFILE_FIELDS = Profiles.PROFILE_FIELDS;
  const DEFAULTS = Defaults.CONFIG_DEFAULTS;

  const { clone, NO_PROJECT_NAME } = Utils;

  /** Clave de entorno guardado de un proyecto: la carpeta, o NO_PROJECT_NAME para los chats sin proyecto. */
  const projectEnvironmentKey = projectKey => String(projectKey || '').trim() || NO_PROJECT_NAME;

  function normalizeUniqueIdList(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter(id => typeof id === 'string').map(id => id.trim()).filter(Boolean))];
  }

  /** Resumen en solo lectura de las ramas del servidor activas en el proyecto (nombre, idioma y descripción). */
  function normalizeServerRagBranches(value) {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    const branches = [];
    for (const item of value) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      branches.push({
        id,
        name: String(item.name || id).trim(),
        language: String(item.language || 'spanish').trim().toLowerCase() || 'spanish',
        description: String(item.description || '').trim()
      });
    }
    return branches;
  }

  /** Niveles de visibilidad de catálogos de skills por proyecto (`active`, `names`, `hidden`). */
  function normalizeSkillCatalogLevels(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(
      ([key, level]) => key.trim() && Defaults.SKILL_CATALOG_LEVELS.includes(level)
    ));
  }

  /** Navegador de Playwright del proyecto tal como lo valida el servidor, o null si no lo hay. */
  const normalizeBrowserConfig = value => (value && typeof value === 'object' && !Array.isArray(value) ? clone(value) : null);

  function normalizeProjectEnvironment(env = {}) {
    const source = env && typeof env === 'object' && !Array.isArray(env) ? env : {};
    const enabledTools = {};
    if (source.enabledTools && typeof source.enabledTools === 'object' && !Array.isArray(source.enabledTools)) {
      for (const [key, val] of Object.entries(source.enabledTools)) {
        const cleanKey = String(key || '').trim();
        if (cleanKey && typeof val === 'boolean') enabledTools[cleanKey] = val;
      }
    }
    return {
      enabledTools,
      mcpServers: normalizeUniqueIdList(source.mcpServers),
      browserConfig: normalizeBrowserConfig(source.browserConfig),
      serverRagBranchIds: normalizeUniqueIdList(source.serverRagBranchIds),
      skillCatalogLevels: normalizeSkillCatalogLevels(source.skillCatalogLevels),
      projectMode: source.projectMode !== false,
      updatedAt: Number.isFinite(Number(source.updatedAt)) ? Number(source.updatedAt) : 0
    };
  }

  /** Entorno de general respaldado en el navegador, el que rige sin conexión; null si no hay. */
  function getGeneralEnvironment() {
    const env = Storage.loadGeneralEnvironment();
    return env ? normalizeProjectEnvironment(env) : null;
  }

  /** Normaliza el entorno de `projectKey` y, si es el de general, lo respalda para usarlo sin conexión. */
  function backupProjectEnvironment(projectKey, env) {
    const normalized = normalizeProjectEnvironment(env);
    if (projectEnvironmentKey(projectKey) === NO_PROJECT_NAME) Storage.saveGeneralEnvironment(normalized);
    return normalized;
  }

  function projectEnvironmentPatch(source) {
    return source
      ? {
          enabledTools: clone(source.enabledTools),
          mcpServers: clone(source.mcpServers),
          browserConfig: clone(source.browserConfig),
          serverRagBranchIds: clone(source.serverRagBranchIds),
          skillCatalogLevels: clone(source.skillCatalogLevels),
          projectMode: source.projectMode !== false
        }
      : {
          enabledTools: {},
          mcpServers: [],
          browserConfig: DEFAULTS.browserConfig,
          serverRagBranchIds: [],
          skillCatalogLevels: {},
          projectMode: DEFAULTS.projectMode !== false
        };
  }

  /** Si este navegador tiene activa su rama RAG en el proyecto `projectKey` (general si vacío). */
  const localRagOf = projectKey => Storage.loadLocalRagSelections()[projectEnvironmentKey(projectKey)] === true;

  /**
   * Aplica a la configuración en ejecución el entorno que entrega el servidor para el proyecto activo (y lo
   * respalda si es general) junto a la activación de la rama RAG de este navegador; sin entorno guardado, los
   * valores predeterminados para no arrastrar el proyecto previo.
   */
  function applyProjectEnvironment(projectKey, serverEnv) {
    const source = serverEnv.saved ? backupProjectEnvironment(projectKey, serverEnv) : null;
    const serverRagBranches = serverEnv.saved ? normalizeServerRagBranches(serverEnv.serverRagBranches) : [];
    return updateRuntime({ ...projectEnvironmentPatch(source), serverRagBranches, localRagActive: localRagOf(projectKey) });
  }

  /** Guarda en este navegador si su rama RAG está activa en el proyecto `projectKey` y lo aplica. */
  function setLocalRagActive(projectKey, active) {
    const selections = Storage.loadLocalRagSelections();
    const key = projectEnvironmentKey(projectKey);
    if (active) selections[key] = true;
    else delete selections[key];
    Storage.saveLocalRagSelections(selections);
    return updateRuntime({ localRagActive: active === true }).localRagActive;
  }

  function normalizeInstructions(value) {
    const text = id => typeof value?.[id] === 'string' ? value[id].trim() : '';
    const format = text('format');
    return {
      format: format || Defaults.DEFAULT_FORMAT_PROMPT,
      formatCustomized: Boolean(format) && value.formatCustomized === true,
      formatSha256: typeof value?.formatSha256 === 'string' ? value.formatSha256 : null,
      unavailable: Array.isArray(value?.unavailable) ? Defaults.INSTRUCTION_FILE_IDS.filter(id => value.unavailable.includes(id)) : [],
      global: text('global'),
      learned: text('learned')
    };
  }

  function applyInstructions(value) {
    const instructions = normalizeInstructions(value);
    if (!getActive().sessionOnly) Storage.saveInstructions(instructions);
    return updateRuntime({ instructions });
  }

  function normalize(config = {}) {
    const next = { ...clone(DEFAULTS), ...clone(config) };
    next.apiUrl = String(next.apiUrl || DEFAULTS.apiUrl).trim() || DEFAULTS.apiUrl;
    next.apiType = String(next.apiType || DEFAULTS.apiType).trim() || DEFAULTS.apiType;
    next.model = String(next.model || '').trim();
    const contextLimit = Number(next.modelContextLimit);
    next.modelContextLimit = Number.isFinite(contextLimit) && contextLimit > 0 ? Math.floor(contextLimit) : null;
    const contextWindow = Number(next.contextWindow);
    next.contextWindow = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : null;
    next.instructions = normalizeInstructions(next.instructions);
    next.isAgentRun = next.isAgentRun === true;
    next.agentSystemPrompt = typeof next.agentSystemPrompt === 'string' ? next.agentSystemPrompt.trim() : '';
    next.temperature = String(next.temperature ?? DEFAULTS.temperature);
    const effort = String(next.reasoningEffort || '').trim().toLowerCase();
    next.reasoningEffort = Object.hasOwn(Defaults.REASONING_LEVEL_LABEL_KEYS, effort) ? effort : DEFAULTS.reasoningEffort;
    next.theme = next.theme === 'dark' ? 'dark' : 'light';
    next.language = next.language === 'en' ? 'en' : 'es';
    next.enabledTools = next.enabledTools && typeof next.enabledTools === 'object' ? clone(next.enabledTools) : clone(DEFAULTS.enabledTools);
    next.enableRawLogs = next.enableRawLogs === true;
    next.enableDebugMessages = next.enableDebugMessages === true;
    next.enableContextCache = next.enableContextCache !== false;
    Object.assign(next, Utils.normalizeConnectionSettings(next));
    next.projectMode = next.projectMode !== false;
    next.subagents = next.subagents === true;
    next.localRagActive = next.localRagActive === true;
    next.serverRagBranchIds = normalizeUniqueIdList(next.serverRagBranchIds);
    next.serverRagBranches = normalizeServerRagBranches(next.serverRagBranches);
    next.skillCatalogLevels = normalizeSkillCatalogLevels(next.skillCatalogLevels);
    next.mcpServers = normalizeUniqueIdList(next.mcpServers);
    next.browserConfig = normalizeBrowserConfig(next.browserConfig);
    next.modelReasoningConfig = next.modelReasoningConfig && typeof next.modelReasoningConfig === 'object' ? clone(next.modelReasoningConfig) : null;
    const webllmConfig = next.webllmConfig && typeof next.webllmConfig === 'object' ? clone(next.webllmConfig) : clone(DEFAULTS.webllmConfig);
    // Solo se admiten los tamaños ofrecidos en la interfaz; cualquier otro pasa al predeterminado.
    if (!Defaults.WEBLLM_CONTEXT_WINDOW_SIZES.includes(Number(webllmConfig.context_window_size))) {
      webllmConfig.context_window_size = WEBLLM_DEFAULT_CONTEXT_WINDOW_SIZE;
    }
    next.webllmConfig = webllmConfig;
    if (!next.activeProfile || typeof next.activeProfile !== 'object') next.activeProfile = null;
    next.sessionOnly = next.sessionOnly === true;
    return next;
  }

  function profileMetadata(profile) {
    return {
      id: profile.id,
      name: profile.name,
      updatedAt: profile.updatedAt,
      reasoningEffort: profile.settings?.reasoningEffort || Profiles.NEW_PROFILE_SETTINGS.reasoningEffort,
      appliedAt: Date.now()
    };
  }

  const GLOBAL_PREFERENCE_KEYS = Object.freeze([
    'activeProfile',
    'theme',
    'language',
    'enableDebugMessages',
    'localBackend',
    'backendUrl',
    'useProxy',
    'proxyKey',
    'subagents'
  ]);

  function pickGlobalPreferences(source) {
    const prefs = {};
    if (!source || typeof source !== 'object') return prefs;
    for (const key of GLOBAL_PREFERENCE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(source, key)) prefs[key] = clone(source[key]);
    }
    return prefs;
  }

  function persist(next) {
    // Un perfil activado solo para esta página (modo ejecución) no cambia la configuración guardada.
    if (next.sessionOnly) return;
    Storage.saveRuntimeConfigV2(pickGlobalPreferences(next));
  }

  function commit(next) {
    const normalized = normalize(next);
    persist(normalized);
    State.set('config', normalized);
    return State.get('config');
  }

  function initialize() {
    // Un almacenamiento de perfiles dañado no impide arrancar: se usa la configuración guardada.
    try {
      Profiles.initialize();
    } catch (error) {
      console.warn('[ChatConfig] Could not initialize the profile repository:', error);
    }
    const stored = Storage.loadRuntimeConfigV2();
    const globalPrefs = stored ? pickGlobalPreferences(stored) : {};
    let activeProfile = null;
    try {
      if (globalPrefs.activeProfile?.id) activeProfile = Profiles.get(globalPrefs.activeProfile.id);
    } catch (_) { /* perfiles no disponibles: se arranca sin perfil activo */ }
    const generalPatch = projectEnvironmentPatch(getGeneralEnvironment());
    const base = { ...DEFAULTS, ...globalPrefs, ...generalPatch, instructions: Storage.loadInstructions(), localRagActive: localRagOf(''), modelContextLimit: null };
    return commit(activeProfile ? applyProfile(base, activeProfile) : withoutProfile(base));
  }

  function getActive() {
    return normalize(State.get('config') || DEFAULTS);
  }

  function updateRuntime(patch = {}) {
    const current = getActive();
    const safePatch = { ...patch };
    delete safePatch.activeProfile;
    const connectionChanged = ['apiUrl', 'apiType', 'model'].some(key => Object.prototype.hasOwnProperty.call(safePatch, key)
      && safePatch[key] !== current[key]);
    if (connectionChanged && !Object.prototype.hasOwnProperty.call(safePatch, 'modelContextLimit')) {
      const nextWindow = Object.prototype.hasOwnProperty.call(safePatch, 'contextWindow') ? safePatch.contextWindow : current.contextWindow;
      const num = Number(nextWindow);
      safePatch.modelContextLimit = Number.isFinite(num) && num > 0 ? Math.floor(num) : null;
    }
    return commit({ ...current, ...safePatch });
  }

  /** Activa un perfil; con sessionOnly, ni él ni ningún cambio posterior de esta página se guardan. */
  function activateProfile(profileId, { sessionOnly = false } = {}) {
    const profile = Profiles.get(profileId);
    if (!profile) throw new Error('The selected profile does not exist.');
    const current = getActive();
    const next = applyProfile(current, profile);
    // Editar o sincronizar el perfil del chat abierto conserva el nivel propio de ese chat.
    const chat = State.getSession();
    if (!sessionOnly && current.activeProfile?.id === profileId) {
      if (chat?.profileId === profileId && chat.reasoningEffort) {
        next.reasoningEffort = chat.reasoningEffort;
      } else if (!chat && current.activeProfile.reasoningEffort && current.reasoningEffort !== current.activeProfile.reasoningEffort) {
        next.reasoningEffort = current.reasoningEffort;
      }
    }
    return commit(sessionOnly ? { ...next, sessionOnly: true } : next);
  }

  function resetReasoning() {
    const current = getActive();
    const profile = current.activeProfile && Profiles.get(current.activeProfile.id);
    const reasoningEffort = profile?.settings.reasoningEffort || DEFAULTS.reasoningEffort;
    if (current.reasoningEffort !== reasoningEffort) updateRuntime({ reasoningEffort });
  }

  function applyProfile(config, profile) {
    const patch = {};
    PROFILE_FIELDS.forEach(field => {
      patch[field] = clone(profile.settings[field] !== undefined ? profile.settings[field] : Profiles.NEW_PROFILE_SETTINGS[field]);
    });
    const manualWindow = Number(patch.contextWindow);
    return {
      ...config,
      ...patch,
      modelContextLimit: Number.isFinite(manualWindow) && manualWindow > 0 ? Math.floor(manualWindow) : null,
      activeProfile: profileMetadata(profile)
    };
  }

  /** Sin perfil activo: la conexión vuelve a la de CONFIG_DEFAULTS (Espejo) y se conservan las preferencias generales. */
  function withoutProfile(config) {
    const patch = {};
    PROFILE_FIELDS.forEach(field => { patch[field] = clone(DEFAULTS[field]); });
    return { ...config, ...patch, modelContextLimit: null, activeProfile: null };
  }

  /** Deja la pestaña sin perfil activo (el activo se borró o dejó de existir). */
  const deactivateProfile = () => commit(withoutProfile(getActive()));

  /** Reaplica o degrada el perfil activo tras una sincronización si cambió o dejó de existir. */
  function refreshActiveProfile() {
    const current = getActive();
    const activeId = current.activeProfile?.id;
    if (!activeId) return current;
    const profile = Profiles.get(activeId);
    if (!profile) return deactivateProfile();
    if (profile.updatedAt === current.activeProfile.updatedAt) {
      return current;
    }
    return activateProfile(activeId, { sessionOnly: current.sessionOnly });
  }

  function subscribe(listener) {
    return State.subscribe('config', listener);
  }

  return {
    applyInstructions, GLOBAL_PREFERENCE_KEYS, normalize,
    getGeneralEnvironment, backupProjectEnvironment, applyProjectEnvironment, setLocalRagActive,
    initialize, getActive, updateRuntime, resetReasoning, activateProfile, deactivateProfile, refreshActiveProfile, subscribe
  };
}));
