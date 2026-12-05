const test = require('node:test');
const assert = require('node:assert/strict');
const State = require('../../js/state.js');
const ChatConfig = require('../../js/config-store.js');
const Profiles = require('../../js/profile-repository.js');
const API = require('../../js/api.js');
const ProfileCheck = require('../../js/profile-check.js');

// La comprobación usa ChatState, ChatConfig, el repositorio de perfiles y ChatAPI reales; solo se simula la respuesta
// del servidor (fetchServerModels) y, en su caso, la clave sin desbloquear.
const OPENAI = { apiType: 'openai', apiUrl: 'http://localhost:1234/v1', model: 'gemma' };
const checkState = () => State.get('ui').profileCheck;
const limit = () => ChatConfig.getActive().modelContextLimit;

async function checkWith(t, connection, listing) {
  const calls = [];
  t.mock.method(API, 'fetchServerModels', async (...args) => {
    calls.push(args);
    return typeof listing === 'function' ? listing(calls.length) : listing;
  });
  ChatConfig.updateRuntime({ ...connection, contextWindow: connection.contextWindow ?? null, model: '' });
  ProfileCheck.start();
  ChatConfig.updateRuntime({ ...connection, contextWindow: connection.contextWindow ?? null });
  await ProfileCheck.settled();
  return calls;
}

test.beforeEach(() => localStorage.clear());

test('ProfileCheck - modelo listo con el límite que publica el servidor o, si no lo publica, el calculado', async t => {
  await checkWith(t, OPENAI, { success: true, models: [{ id: 'gemma', details: { loaded_context_length: 90112 } }] });
  assert.deepEqual(checkState(), { status: 'ready', reason: '', message: '' });
  assert.equal(limit(), 90112);

  await checkWith(t, OPENAI, { success: true, models: [{ id: 'gemma' }] });
  assert.equal(checkState().status, 'ready');
  assert.equal(limit(), null);

  await checkWith(t, { ...OPENAI, contextWindow: 200000 }, { success: true, models: [{ id: 'gemma', details: { loaded_context_length: 90112 } }] });
  assert.equal(checkState().status, 'ready');
  assert.equal(limit(), 200000, 'La ventana manual del perfil prevalece sobre el catálogo');
});

test('ProfileCheck - servidor caído, clave rechazada, error del servidor o modelo inexistente: no listo y límite calculado', async t => {
  for (const [listing, reason, message] of [
    [{ success: false, error: 'fetch failed' }, 'unreachable', 'fetch failed'],
    [{ success: false, error: 'HTTP 401: Unauthorized' }, 'auth', 'HTTP 401: Unauthorized'],
    [{ success: false, error: 'HTTP 500: Internal Server Error' }, 'server', 'HTTP 500: Internal Server Error'],
    [{ success: true, models: [{ id: 'otro', details: { loaded_context_length: 4096 } }] }, 'model_not_found', 'gemma']
  ]) {
    await checkWith(t, OPENAI, listing);
    assert.deepEqual(checkState(), { status: 'error', reason, message }, reason);
    assert.equal(limit(), null, reason);
  }
  t.mock.method(require('../../js/context-manager.js'), 'findModelInCatalog', () => { throw new Error('catalog broke'); });
  await checkWith(t, OPENAI, { success: true, models: [{ id: 'gemma' }] });
  assert.deepEqual(checkState(), { status: 'error', reason: 'unreachable', message: 'catalog broke' });
});

test('ProfileCheck - la respuesta de una comprobación relevada por otra posterior se descarta', async t => {
  let releaseFirst;
  const first = new Promise(resolve => { releaseFirst = resolve; });
  await checkWith(t, OPENAI, call => (call === 1 ? first : { success: true, models: [{ id: 'llama', details: { loaded_context_length: 8192 } }] }));
  ChatConfig.updateRuntime({ model: 'llama' });
  await ProfileCheck.settled();
  releaseFirst({ success: true, models: [{ id: 'gemma', details: { loaded_context_length: 90112 } }] });
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checkState().status, 'ready');
  assert.equal(limit(), 8192);
});

test('ProfileCheck - WebLLM usa su ventana de contexto, Espejo quedan sin comprobar y un perfil que no se carga no se consulta', async t => {
  const webllm = await checkWith(t, { apiType: 'webllm', apiUrl: 'webllm://local', model: 'Qwen-MLC', webllmConfig: { context_window_size: '8192', prefill_chunk_size: 'default' } }, null);
  assert.deepEqual([checkState().status, limit(), webllm.length], ['unchecked', 8192, 0]);

  const mirror = await checkWith(t, { apiType: 'mirror', apiUrl: 'mirror://local', model: 'mirror' }, null);
  assert.deepEqual([checkState().status, limit(), mirror.length], ['unchecked', null, 0]);
  const agy = await checkWith(t, { apiType: 'agy-cli', apiUrl: 'agy-cli://local', model: '' }, null);
  assert.deepEqual([checkState().status, limit(), agy.length], ['unchecked', null, 0], 'agy sin modelo usa el suyo y no se busca');

  // Si el perfil no se puede cargar (perfil de sesión cuyo servidor no responde) no se consulta y se informa del fallo.
  t.mock.method(Profiles, 'load', async () => { throw new Error('the local server did not answer'); });
  const unloadable = await checkWith(t, OPENAI, null);
  assert.deepEqual([checkState(), unloadable.length], [{ status: 'error', reason: 'unreachable', message: 'the local server did not answer' }, 0]);
});

test('ProfileCheck - recheck vuelve a consultar el perfil activo sin que cambie y publica el nuevo resultado', async t => {
  let serverUp = false;
  const calls = await checkWith(t, OPENAI, () => (serverUp
    ? { success: true, models: [{ id: 'gemma', details: { loaded_context_length: 32768 } }] }
    : { success: false, error: 'fetch failed' }));
  assert.equal(checkState().status, 'error');
  const before = calls.length;
  serverUp = true;
  await ProfileCheck.recheck();
  assert.equal(calls.length, before + 1);
  assert.deepEqual(checkState(), { status: 'ready', reason: '', message: '' });
  assert.equal(limit(), 32768);
});

test('ProfileCheck - reportTurn publica el resultado real del turno: listo, o el motivo de que no llegara al modelo', () => {
  const failed = (message, status) => Object.assign(new Error(message), status ? { status } : {});
  ProfileCheck.reportTurn();
  assert.deepEqual(checkState(), { status: 'ready', reason: '', message: '' });
  for (const [error, reason] of [
    [failed('Invalid key', 401), 'auth'], [failed('Forbidden', 403), 'auth'],
    [failed('Rate limited', 429), 'server'], [failed('Bad gateway', 502), 'server'], [failed('fetch failed'), 'unreachable']
  ]) {
    ProfileCheck.reportTurn(error);
    assert.deepEqual(checkState(), { status: 'error', reason, message: error.message });
  }
});

test('ChatProviders - agy-cli, codex-cli y claude-cli listan sus modelos pidiéndolos al servidor local e informan de sus fallos', async t => {
  const Providers = require('../../js/providers.js');
  const previous = globalThis.ChatMCP;
  t.after(() => { globalThis.ChatMCP = previous; });
  for (const [type, endpoint, sample] of [
    ['agy-cli', 'agy-cli://local', { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' }],
    ['codex-cli', 'codex-cli://local', { id: 'gpt-6-luna', name: 'GPT-6-Luna' }],
    ['claude-cli', 'claude-cli://local', { id: 'sonnet', name: 'Sonnet 5.5' }],
  ]) {
    const adapter = Providers.registry.get(type);
    assert.deepEqual([adapter.getCapabilities().modelListing, adapter.getConnectionConfig().endpoint], [true, endpoint]);
    const calls = [];
    globalThis.ChatMCP = { manager: { requestExternalControl: async (method, params) => { calls.push([method, params]); return { models: [sample] }; } } };
    assert.deepEqual(await adapter.listModels(), { success: true, models: [sample], count: 1, endpoint });
    assert.deepEqual(calls, [['zerochat/cli/models', { type }]]);
  }
  globalThis.ChatMCP = { manager: { requestExternalControl: async () => { throw new Error('cli models failed'); } } };
  assert.deepEqual(await Providers.registry.get('codex-cli').listModels(), { success: false, error: 'cli models failed' });
});

test('ProfileCheck - un perfil que solo funciona en el servidor local se vuelve a comprobar al conectar con él', async t => {
  State.set('mcp', { ...State.get('mcp'), status: 'disconnected' });
  const connected = () => State.get('mcp').status === 'connected';
  const calls = await checkWith(t, { apiType: 'agy-cli', apiUrl: 'agy-cli://local', model: 'claude-sonnet-5-5-low' }, () => (connected()
    ? { success: true, models: [{ id: 'claude-sonnet-5-5-low' }] }
    : { success: false, error: 'The local tool server is not connected.' }));
  assert.equal(checkState().status, 'error', 'Antes de conectar, la lista de modelos no llega');
  State.set('mcp', { ...State.get('mcp'), status: 'connected' });
  await ProfileCheck.settled();
  assert.equal(checkState().status, 'ready', 'Al conectar se repite sin pulsar el perfil');
  const before = calls.length;
  ChatConfig.updateRuntime(OPENAI);
  await ProfileCheck.settled();
  State.set('mcp', { ...State.get('mcp'), status: 'disconnected' });
  State.set('mcp', { ...State.get('mcp'), status: 'connected' });
  await ProfileCheck.settled();
  assert.equal(calls.length, before + 1, 'Un perfil de red no se repite al conectar: solo por su cambio de conexión');
  State.set('mcp', { ...State.get('mcp'), status: 'disconnected' });
});
