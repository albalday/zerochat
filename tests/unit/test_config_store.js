const test = require('node:test');
const assert = require('node:assert/strict');
const State = require('../../js/state.js');
const Storage = require('../../js/storage.js');
const Profiles = require('../../js/profile-repository.js');
const ChatConfig = require('../../js/config-store.js');

// ChatConfig trabaja con ChatState, ChatStorage y el repositorio de perfiles reales sobre el
// localStorage en memoria de storage-env.js; cada caso parte de un almacenamiento vacío.
test.beforeEach(() => localStorage.clear());

const OFFICE = {
  id: 'office', name: 'Servidor Oficina',
  settings: {
    apiUrl: 'http://office.test/v1', apiType: 'openai',
    model: 'qwen-office', temperature: '0.2',
    reasoningEffort: 'high',
    enableRawLogs: true
  }
};

function initializeWithOffice() {
  ChatConfig.initialize();
  Profiles.save(OFFICE);
}

test('ChatConfig - arranca sin perfil (conexión Espejo), conserva preferencias generales al activar perfil y soporta sessionOnly', () => {
  const initial = ChatConfig.initialize();
  assert.equal(initial.activeProfile, null);
  assert.deepEqual(Profiles.list(), []);
  assert.equal(initial.apiType, 'mirror');

  Profiles.save(OFFICE);
  const storedBeforeSession = Storage.loadRuntimeConfigV2();
  try {
    const sessionCfg = ChatConfig.activateProfile('office', { sessionOnly: true });
    assert.equal(sessionCfg.model, 'qwen-office');
    ChatConfig.updateRuntime({ theme: 'dark' });
    assert.equal(ChatConfig.getActive().theme, 'dark');
    assert.deepEqual(Storage.loadRuntimeConfigV2(), storedBeforeSession);
  } finally {
    State.set('config', ChatConfig.normalize({}));
  }

  localStorage.clear();
  initializeWithOffice();
  ChatConfig.updateRuntime({ theme: 'dark', localRagActive: true, enabledTools: { search_web: false } });
  const config = ChatConfig.activateProfile('office');
  assert.equal(config.apiUrl, 'http://office.test/v1');
  assert.equal(config.model, 'qwen-office');
  assert.equal(config.reasoningEffort, 'high');
  assert.equal(config.enableRawLogs, true);
  assert.equal(config.theme, 'dark');
  assert.equal(config.localRagActive, true);
  assert.deepEqual(config.enabledTools, { search_web: false });
  assert.equal(config.activeProfile.updatedAt, Profiles.get('office').updatedAt);
  assert.equal(ChatConfig.normalize({ reasoningEffort: 'desconocido' }).reasoningEffort, 'medium');
  // En un chat nuevo sin guardar, un nivel ajustado en el compositor sobrevive al editar otros campos del perfil activo,
  // mientras que sin ajuste propio adopta el nuevo predeterminado del perfil.
  ChatConfig.updateRuntime({ reasoningEffort: 'xhigh' });
  Profiles.save({ ...OFFICE, description: 'Actualizado' });
  assert.equal(ChatConfig.activateProfile('office').reasoningEffort, 'xhigh');
  ChatConfig.resetReasoning();
  assert.equal(ChatConfig.getActive().reasoningEffort, 'high');
  Profiles.save({ ...OFFICE, settings: { ...OFFICE.settings, reasoningEffort: 'low' } });
  assert.equal(ChatConfig.activateProfile('office').reasoningEffort, 'low');
});

test('ChatConfig - el límite detectado es volátil y se descarta al activar perfil o cambiar de conexión', () => {
  initializeWithOffice();
  ChatConfig.updateRuntime({ modelContextLimit: 90112 });
  assert.equal(ChatConfig.getActive().modelContextLimit, 90112);
  const savedSlim = Storage.loadRuntimeConfigV2();
  assert.equal(savedSlim.modelContextLimit, undefined);
  assert.equal(savedSlim.model, undefined);
  assert.equal(savedSlim.localRagActive, undefined);
  assert.equal(savedSlim.enabledTools, undefined);
  assert.deepEqual(Object.keys(savedSlim).sort(), [...ChatConfig.GLOBAL_PREFERENCE_KEYS].sort());

  const activated = ChatConfig.activateProfile('office');
  assert.equal(activated.modelContextLimit, null);

  ChatConfig.updateRuntime({ modelContextLimit: 90112 });
  assert.equal(ChatConfig.updateRuntime({ apiUrl: 'https://api.example.test/v1' }).modelContextLimit, null);

  Profiles.save({ id: 'manual', name: 'Manual', settings: { ...OFFICE.settings, contextWindow: 196608 } });
  const manualCfg = ChatConfig.activateProfile('manual');
  assert.equal(manualCfg.contextWindow, 196608);
  assert.equal(manualCfg.modelContextLimit, 196608);
});

test('ChatConfig - un perfil activo que no existe o se borra deja la pestaña sin perfil, sin sus credenciales', () => {
  Storage.saveRuntimeConfigV2({ activeProfile: { id: 'deleted', name: 'Old' }, model: 'old', apiKey: 'test-only', theme: 'dark', language: 'en' });
  let updates = 0;
  const unsubscribe = State.subscribe('config', () => updates++);
  try {
    const config = ChatConfig.initialize();
    assert.equal(updates, 1);
    assert.equal(config.apiType, 'mirror');
    assert.equal(config.apiKey, undefined);
    assert.equal(config.theme, 'dark');
  } finally {
    unsubscribe();
  }
  // Un perfil sin conexión propia usa la de un perfil nuevo, no la de Espejo.
  Profiles.save({ id: 'test', name: 'Test', settings: { model: 'test' } });
  assert.equal(ChatConfig.activateProfile('test').apiType, 'openai');
  Profiles.remove('test');
  const deactivated = ChatConfig.deactivateProfile();
  assert.equal(deactivated.activeProfile, null);
  assert.deepEqual([deactivated.apiType, deactivated.model], ['mirror', 'mirror']);
  assert.equal(deactivated.apiKey, undefined);
  assert.equal(deactivated.language, 'en');

  // Si el perfil activo guardado no existe en el repositorio local, arranca sin perfil.
  Storage.saveRuntimeConfigV2({
    activeProfile: { id: 'profile:inexistente', name: 'Perfil Borrado' },
    apiType: 'openai', model: 'gpt-4o', language: 'en'
  });
  const fallbackRestored = ChatConfig.initialize();
  assert.equal(fallbackRestored.activeProfile, null);
  assert.equal(fallbackRestored.model, 'mirror');
});

test('ChatConfig - el modo proyecto es por proyecto: se normaliza, no se persiste como preferencia global y no cambia al activar un perfil', () => {
  assert.equal(ChatConfig.normalize({}).projectMode, true, 'Activo por defecto: .zerochat/state.md ya es una decisión explícita');
  const normalized = ChatConfig.normalize({ projectMode: false });
  assert.equal(normalized.projectMode, false, 'Desactivarlo se respeta');

  initializeWithOffice();
  ChatConfig.updateRuntime({ projectMode: false });
  const config = ChatConfig.activateProfile('office');
  assert.equal(config.projectMode, false);
  assert.equal(Storage.loadRuntimeConfigV2().projectMode, undefined, 'No se guarda como preferencia global');
});

test('ChatConfig - «Subagentes» es global y está apagado salvo un true explícito', () => {
  for (const [value, expected] of [[undefined, false], [false, false], ['true', false], [1, false], [true, true]]) {
    const config = ChatConfig.normalize({ subagents: value });
    assert.equal(config.subagents, expected, String(value));
  }

  initializeWithOffice();
  ChatConfig.updateRuntime({ subagents: true });
  assert.equal(ChatConfig.activateProfile('office').subagents, true, 'Un perfil no lo cambia');
  assert.equal(Storage.loadRuntimeConfigV2().subagents, true, 'Se guarda como preferencia');
  ChatConfig.updateRuntime({ subagents: false });
});

test('ChatConfig - solo el entorno de general se respalda, normalizado, para usarlo sin conexión', () => {
  assert.equal(ChatConfig.getGeneralEnvironment(), null);
  ChatConfig.backupProjectEnvironment('/repo/otro', { mcpServers: ['playwright'] });
  assert.equal(ChatConfig.getGeneralEnvironment(), null, 'Otro proyecto no se respalda: sin servidor no se usa');
  ChatConfig.backupProjectEnvironment('', {
    enabledTools: { search_web: false, bad: 'nope' },
    mcpServers: [' mail ', 'mail', 'brave'],
    browserConfig: ['no es un objeto'],
    skillCatalogLevels: { hermes: 'names', 'hermes ': 'hidden', ['__proto__']: 'active', bad: 'other' },
    updatedAt: 100
  });
  assert.deepEqual(ChatConfig.getGeneralEnvironment(), {
    enabledTools: { search_web: false },
    mcpServers: ['mail', 'brave'],
    browserConfig: null,
    serverRagBranchIds: [],
    skillCatalogLevels: { hermes: 'names', 'hermes ': 'hidden', ['__proto__']: 'active' },
    projectMode: true,
    updatedAt: 100
  });
});

test('ChatConfig - applyProjectEnvironment aplica valores del proyecto y restablece proyectos sin guardar', () => {
  ChatConfig.initialize();
  ChatConfig.setLocalRagActive('/repo/alpha', true);
  const appliedA = ChatConfig.applyProjectEnvironment('/repo/alpha', {
    saved: true,
    enabledTools: { search_web: false },
    mcpServers: ['mail'],
    browserConfig: { mode: 'own', engine: 'firefox', userBrowser: 'chrome', headless: false, userAgentMode: 'auto', userAgent: '' },
    serverRagBranchIds: ['branch_server'],
    projectMode: false,
    updatedAt: 500
  });
  assert.deepEqual(appliedA.enabledTools, { search_web: false });
  assert.deepEqual(appliedA.mcpServers, ['mail']);
  assert.equal(appliedA.browserConfig.engine, 'firefox');
  assert.equal(appliedA.localRagActive, true);
  assert.deepEqual(appliedA.serverRagBranchIds, ['branch_server']);
  assert.equal(appliedA.projectMode, false);

  // Proyecto nuevo sin entorno guardado en SQLite no hereda ajustes del proyecto anterior.
  const appliedB = ChatConfig.applyProjectEnvironment('/repo/beta', { saved: false });
  assert.deepEqual(appliedB.enabledTools, {});
  assert.deepEqual(appliedB.mcpServers, []);
  assert.equal(appliedB.browserConfig, null);
  assert.equal(appliedB.localRagActive, false, 'La rama del navegador se activa por proyecto');
  assert.deepEqual(appliedB.serverRagBranchIds, []);
  assert.equal(appliedB.projectMode, true);

  // Arranque offline sin servidor: usa general (o defaults) y no hereda lo guardado en runtimeConfigV2 del último proyecto.
  ChatConfig.backupProjectEnvironment('', {
    enabledTools: { search_web: true },
    mcpServers: ['brave'],
    updatedAt: 900
  });
  ChatConfig.setLocalRagActive('', true);
  const offlineInit = ChatConfig.initialize();
  assert.deepEqual(offlineInit.mcpServers, ['brave']);
  assert.equal(offlineInit.browserConfig, null);
  assert.equal(offlineInit.localRagActive, true);
});
