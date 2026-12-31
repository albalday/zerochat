const { test } = require('node:test');
const assert = require('node:assert/strict');
const ConversationService = require('../../js/conversation-service.js');
const GenerationController = require('../../js/generation-controller.js');
const ChatAPI = require('../../js/api.js');
const State = require('../../js/state.js');
const Storage = require('../../js/storage.js');
const { clearConversations } = require('../helpers/storage-env.js');

const HISTORY = [
  { id: 'm1', role: 'system', content: 'sys' },
  { id: 'm2', role: 'user', content: 'user 1' },
  { id: 'm3', role: 'assistant', content: 'asst 1' },
  { id: 'm4', role: 'user', content: 'user 2' },
  { id: 'm5', role: 'assistant', content: 'asst 2' }
];

/** Opciones completas de app.js con callbacks vacíos; `overrides` sustituye los que la prueba observa. */
function appOptions(overrides = {}) {
  return {
    renderSessionMessages() {},
    renderSidebarChats() {},
    onSessionReset() {},
    onSessionSwitched() {},
    resetComposerInput() {},
    closeMobileSidebar() {},
    onSummarizing() {},
    isServerMode: () => false,
    getProject: () => '',
    ...overrides
  };
}

/**
 * Conversación activa; devuelve la referencia de la respuesta de anclaje y las opciones de app.js.
 * `summarizing` registra cada cambio del indicador de progreso del resumen.
 */
async function setupBranch(t, history = HISTORY, anchorId = 'm5') {
  await clearConversations(Storage);
  State.replaceConversation({ sessionId: 'parent_sess_1', sessions: [{ id: 'parent_sess_1', title: 'Parent Chat' }], messages: structuredClone(history) });
  const anchor = { msgId: anchorId, baseId: anchorId, explicitIds: [] };
  const summarizing = [];
  const options = appOptions({ onSummarizing: active => summarizing.push(active) });
  return { anchor, options, summarizing };
}

function useDialogs(t, confirmResults) {
  const previous = globalThis.ChatDialogs;
  const confirms = [];
  const alerts = [];
  globalThis.ChatDialogs = {
    confirm: async (message, opts) => { confirms.push({ message, opts }); return confirmResults.shift(); },
    alert: async message => { alerts.push(message); }
  };
  t.after(() => { globalThis.ChatDialogs = previous; });
  return { confirms, alerts };
}

/** El resumen es la única llamada al proveedor: se sustituye la red, no el motor. */
function useSummarizer(t, summarize) {
  const original = ChatAPI.streamChatCompletion;
  ChatAPI.streamChatCompletion = summarize;
  t.after(() => { ChatAPI.streamChatCompletion = original; });
}

async function savedBranches() {
  return (await Storage.getConversationsList()).filter(session => session.id !== 'parent_sess_1');
}

test('ConversationService - sin diálogo de resumen la rama clona en el mismo proyecto y hereda perfil y modo servidor', async t => {
  const shortHistory = HISTORY.slice(0, 3);
  const { anchor, options } = await setupBranch(t, shortHistory, 'm3');
  State.set('sessions', { list: [{ id: 'parent_sess_1', title: 'Parent Chat', project: '/repo/app' }] });
  useDialogs(t, []);
  assert.equal(await ConversationService.createConversationBranch(anchor, options), true);

  const sessionId = State.get('sessions').activeId;
  assert.notEqual(sessionId, 'parent_sess_1');
  assert.deepEqual(State.get('messages').map(message => message.id), [0, 1, 2].map(index => `msg_${sessionId}_${index}`));
  const stored = await Storage.getConversation(sessionId);
  assert.deepEqual(stored.history.map(message => message.content), shortHistory.map(message => message.content));
  assert.equal(stored.title, require('../../js/i18n.js').t('chat_branch_title', { title: 'Parent Chat' }));
  assert.equal(stored.project, '/repo/app');

  // Con modo servidor y perfil activo, la rama los conserva
  const Config = require('../../js/config-store.js');
  const Profiles = require('../../js/profile-repository.js');
  Profiles.save({ id: 'profile:deepseek-coder', name: 'deepseek-coder', settings: { model: 'deepseek', reasoningEffort: 'high' } });
  Config.activateProfile('profile:deepseek-coder');
  t.after(() => Config.deactivateProfile());
  State.replaceConversation({
    sessionId: 'parent_sess_1',
    sessions: [{ id: 'parent_sess_1', title: 'Parent Server Chat', profileId: 'profile:deepseek-coder', reasoningEffort: 'low' }],
    messages: structuredClone(shortHistory)
  });
  let switchedConversation = null;
  assert.equal(await ConversationService.createConversationBranch({ msgId: 'm3', baseId: 'm3', explicitIds: [] }, appOptions({
    isServerMode: () => true,
    onSessionSwitched: conv => { switchedConversation = conv; }
  })), true);
  assert.equal(switchedConversation.serverRun, true);
  assert.equal(switchedConversation.profileId, 'profile:deepseek-coder');
  assert.equal(switchedConversation.reasoningEffort, 'low');
  const srvStored = await Storage.getConversation(State.get('sessions').activeId);
  assert.equal(srvStored.serverRun, true);
  assert.equal(srvStored.profileId, 'profile:deepseek-coder');
  assert.equal(srvStored.reasoningEffort, 'low');
  assert.equal(srvStored.project, undefined);
});

test('ConversationService - con resumen, la rama compacta el contexto previo y conserva literal la respuesta de anclaje', async t => {
  const { anchor, options, summarizing } = await setupBranch(t);
  useDialogs(t, [{ accepted: true, checkboxChecked: true }]);
  const summarized = [];
  let busyDuringSummary = null;
  let summaryPrompt = '';
  useSummarizer(t, async ({ messages, signal }) => {
    busyDuringSummary = State.isConversationBusy();
    assert.equal(typeof signal.aborted, 'boolean');
    summaryPrompt = messages[1]?.content || '';
    return { accumulatedText: 'Consolidated summary of conversation' };
  });

  assert.equal(await ConversationService.createConversationBranch(anchor, options), true);
  assert.equal(busyDuringSummary, true, 'Mientras se resume la conversación está ocupada');
  assert.deepEqual(summarizing, [true, false], 'El indicador se muestra durante el resumen y se retira al terminar');
  assert.equal(State.isConversationBusy(), false);
  assert.equal(State.get('ui').generationStatus.phase, 'idle');
  assert.ok(summaryPrompt.includes('User: user 1') && summaryPrompt.includes('Assistant: asst 1') && summaryPrompt.includes('User: user 2'));
  assert.ok(!summaryPrompt.includes('asst 2'), 'La respuesta de anclaje no se resume');
  assert.deepEqual(State.get('messages').map(message => message.content), ['sys', 'Consolidated summary of conversation', 'asst 2']);
  assert.equal(State.get('messages')[1]._isSummaryBlock, true);
});

test('ConversationService - compactar resume todo el historial acumulado y guarda; sin resumen avisa y no cambia nada', async t => {
  await setupBranch(t);
  const ContextManager = require('../../js/context-manager.js');
  assert.equal(ContextManager.hasCompactableHistory(State.get('messages')), true);
  assert.equal(ContextManager.hasCompactableHistory(HISTORY.slice(0, 3)), true, 'Un único turno cerrado también es compactable');
  assert.equal(ContextManager.hasCompactableHistory(HISTORY.slice(0, 1)), false, 'Sin diálogo no hay nada que resumir');
  const { alerts } = useDialogs(t, []);
  let busyDuringSummary = null;
  useSummarizer(t, async () => {
    busyDuringSummary = State.isConversationBusy();
    return { accumulatedText: 'Resumen de la conversación' };
  });
  assert.equal(await ConversationService.compactCurrentSession(appOptions()), true);
  assert.equal(busyDuringSummary, true, 'Mientras resume la conversación está ocupada y se puede parar');
  assert.equal(State.isConversationBusy(), false);
  assert.deepEqual(State.get('messages').map(message => message.content), ['sys', 'Resumen de la conversación']);
  assert.equal(State.get('sessions').activeId, 'parent_sess_1');
  assert.deepEqual((await Storage.getConversation('parent_sess_1')).history.map(message => message.content), ['sys', 'Resumen de la conversación']);
  assert.equal(ContextManager.hasCompactableHistory(State.get('messages')), false, 'Recién compactada no queda nada que resumir');

  await setupBranch(t);
  useSummarizer(t, async () => ({ accumulatedText: '' }));
  assert.equal(await ConversationService.compactCurrentSession(appOptions()), false);
  assert.equal(alerts.length, 1);
  assert.deepEqual(State.get('messages').map(message => message.id), HISTORY.map(message => message.id));

  // No llama a onSessionReset (conserva adjuntos/avisos/depuración) y captura excepciones sin rechazar
  await setupBranch(t);
  let resetCalled = false;
  useSummarizer(t, async () => ({ accumulatedText: 'Resumen limpio' }));
  assert.equal(await ConversationService.compactCurrentSession(appOptions({ onSessionReset: () => { resetCalled = true; } })), true);
  assert.equal(resetCalled, false);

  await setupBranch(t);
  t.mock.method(console, 'warn', () => {});
  t.mock.method(require('../../js/profile-repository.js'), 'load', async () => { throw new Error('boom'); });
  const prevAlerts = alerts.length;
  assert.equal(await ConversationService.compactCurrentSession(appOptions()), false);
  assert.equal(alerts.length, prevAlerts + 1);

  // Rechaza conversaciones de agente (solo lectura) y conversaciones con ejecución en servidor activa
  await setupBranch(t);
  State.saveSessionMetadata({ ...State.get('sessions').list.find(s => s.id === 'parent_sess_1'), agent: 'diario' });
  assert.equal(await ConversationService.compactCurrentSession(appOptions()), false);
  State.saveSessionMetadata({ ...State.get('sessions').list.find(s => s.id === 'parent_sess_1'), agent: null });
  State.set('mcp', { serverRuns: [{ conversationId: 'parent_sess_1', status: 'running' }] });
  assert.equal(await ConversationService.compactCurrentSession(appOptions()), false);
  State.set('mcp', { serverRuns: [] });
});

test('ConversationService - reloadActiveSession descarta lecturas atrasadas fuera de orden', async t => {
  await setupBranch(t);
  let resolveSlow;
  let calls = 0;
  t.mock.method(Storage, 'getConversation', async () => {
    calls += 1;
    if (calls === 1) {
      return new Promise(resolve => { resolveSlow = resolve; });
    }
    return {
      id: 'parent_sess_1', title: 'Nueva', createdAt: 1, updatedAt: 200,
      history: [{ id: 's', role: 'system', content: 'sys' }, { id: 'u', role: 'user', content: 'paso 2' }]
    };
  });
  const slow = ConversationService.reloadActiveSession(appOptions());
  const same = ConversationService.reloadActiveSession(appOptions());
  assert.equal(calls, 1);
  State.set('mcp', { conversationsRev: 'nueva-version' });
  const fast = ConversationService.reloadActiveSession(appOptions());
  assert.equal(await fast, true);
  resolveSlow({
    id: 'parent_sess_1', title: 'Vieja', createdAt: 1, updatedAt: 100,
    history: [{ id: 's', role: 'system', content: 'sys' }, { id: 'u', role: 'user', content: 'paso 1' }]
  });
  assert.equal(await slow, false);
  assert.equal(await same, false);
  assert.equal(State.get('messages')[1].content, 'paso 2');
});

test('ConversationService - reloadActiveSession con force: true recarga aunque el reloj cliente dejara updatedAt mayor', async t => {
  await setupBranch(t);
  State.saveSessionMetadata({ id: 'parent_sess_1', title: 'Nueva', createdAt: 1, updatedAt: 99999 });
  t.mock.method(Storage, 'getConversation', async () => ({
    id: 'parent_sess_1', title: 'Servidor', createdAt: 1, updatedAt: 500,
    history: [{ id: 's', role: 'system', content: 'sys' }, { id: 'u', role: 'user', content: '/usage' }, { id: 'a', role: 'assistant', content: 'ok' }]
  }));
  assert.equal(await ConversationService.reloadActiveSession(appOptions()), false);
  assert.equal(await ConversationService.reloadActiveSession(appOptions(), { force: true }), true);
  assert.equal(State.get('messages').at(-1).content, 'ok');
});

test('ConversationService - createConversationBranch respeta estado ocupado, parada manual y ofrece historial completo si falla el resumen', async t => {
  t.mock.method(console, 'warn', () => {});
  {
    const { anchor, options } = await setupBranch(t);
    const { alerts } = useDialogs(t, []);
    State.set('streaming', { isGenerating: true });
    assert.equal(await ConversationService.createConversationBranch(anchor, options), false);
    assert.equal(alerts.length, 1);
    assert.deepEqual(await savedBranches(), []);
    State.set('streaming', { isGenerating: false });
  }
  {
    const { anchor, options } = await setupBranch(t);
    const { confirms, alerts } = useDialogs(t, [{ accepted: true, checkboxChecked: true }]);
    useSummarizer(t, ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
      GenerationController.handleStopGeneration();
    }));
    assert.equal(await ConversationService.createConversationBranch(anchor, options), false);
    assert.equal(confirms.length, 1);
    assert.equal(alerts.length, 0);
    assert.deepEqual(await savedBranches(), []);
    assert.equal(State.isConversationBusy(), false);
  }
  {
    const { anchor, options } = await setupBranch(t);
    const { confirms } = useDialogs(t, [{ accepted: true, checkboxChecked: true }, true]);
    useSummarizer(t, async () => { throw new Error('provider down'); });
    assert.equal(await ConversationService.createConversationBranch(anchor, options), true);
    assert.equal(confirms.length, 2);
    assert.equal(State.get('messages').length, 5);
  }
  {
    const { anchor, options } = await setupBranch(t);
    useDialogs(t, [{ accepted: true, checkboxChecked: true }, false]);
    useSummarizer(t, async () => { throw new Error('provider down'); });
    assert.equal(await ConversationService.createConversationBranch(anchor, options), false);
    assert.deepEqual(await savedBranches(), []);
  }
});

test('ConversationService - si el almacenamiento no borra la conversación, sigue en la lista', async t => {
  await clearConversations(Storage);
  const session = { id: 'del_fail', title: 'No se borra' };
  await Storage.saveConversation(session, [{ id: 'del_fail_m', role: 'user', content: 'hola' }]);
  State.replaceConversation({ sessionId: 'del_other', sessions: [session], messages: [] });
  const { alerts } = useDialogs(t, [true]);
  t.mock.method(Storage, 'deleteConversation', async () => { throw new Error('Storage failure'); });

  await ConversationService.deleteSession('del_fail', appOptions());
  assert.deepEqual(State.get('sessions').list.map(item => item.id), ['del_fail']);
  assert.equal(alerts.length, 1);
});

test('ConversationService - un acuse tardío respeta cambios de título, borrados y guardados más recientes', async t => {
  const pending = [];
  t.mock.method(Storage, 'saveConversation', () => new Promise(resolve => pending.push(resolve)));
  t.mock.method(Date, 'now', () => 1000);
  const id = 'pending_session';
  State.replaceConversation({ sessionId: id, sessions: [], messages: HISTORY });
  const save = () => ConversationService.saveCurrentSession(appOptions(), { profileId: 'local' });
  const first = save();
  const second = save();
  pending[0]({ updatedAt: 500 });
  await first;
  assert.equal(State.get('sessions').list[0].updatedAt, 1000);
  pending[1]({ updatedAt: 600 });
  await second;
  assert.equal(State.get('sessions').list[0].updatedAt, 600);

  const renamed = save();
  State.saveSessionMetadata({ id, title: 'Nuevo', updatedAt: 1000 });
  pending[2]({ updatedAt: 700 });
  await renamed;
  const current = State.get('sessions').list[0];
  assert.deepEqual([current.title, current.updatedAt], ['Nuevo', 1000]);

  const removed = save();
  State.removeSession(id);
  pending[3]({ updatedAt: 800 });
  await removed;
  assert.deepEqual(State.get('sessions').list, []);
});

test('ConversationService - saveCurrentSession ignora sesiones/borradores vacíos y protege ejecuciones en curso del servidor', async t => {
  await setupBranch(t, [{ id: 'm1', role: 'system', content: 'sys' }]);
  await ConversationService.saveCurrentSession(appOptions());
  assert.deepEqual(State.get('sessions').list, []);
  assert.equal(await Storage.getConversation('parent_sess_1'), null);

  await clearConversations(Storage);
  const prevSession = { id: 'sess_prev_1', title: 'Chat previo guardado', createdAt: 1000, updatedAt: 2000, messageCount: 2 };
  await Storage.saveConversation(prevSession, [
    { id: 'm_prev_1', role: 'user', content: 'Pregunta anterior' },
    { id: 'm_prev_2', role: 'assistant', content: 'Respuesta anterior' }
  ]);
  State.replaceConversation({
    sessionId: 'sess_draft_new',
    sessions: [prevSession],
    messages: [{ id: 'm_sys', role: 'system', content: 'System prompt' }]
  });
  let sidebarRendered = 0;
  await ConversationService.saveCurrentSession(appOptions({ renderSidebarChats() { sidebarRendered++; } }), { serverRun: true, profileId: 'local' });
  assert.equal(State.get('sessions').activeId, 'sess_draft_new');
  assert.equal(sidebarRendered, 0);
  assert.equal((await Storage.getConversation('sess_prev_1')).history.length, 2);

  await clearConversations(Storage);
  const previousMcp = State.get('mcp');
  t.after(() => State.set('mcp', previousMcp));
  await Storage.saveConversation(
    { id: 'srv_running_1', title: 'Remota', createdAt: 1000, updatedAt: 2000 },
    [{ id: 'u1', role: 'user', content: 'Pregunta' }, { id: 'a1', role: 'assistant', content: 'Respuesta servidor' }]
  );
  State.replaceConversation({
    sessionId: 'srv_running_1',
    sessions: [{ id: 'srv_running_1', title: 'Remota' }],
    messages: [{ id: 'u1', role: 'user', content: 'Pregunta' }]
  });
  State.set('mcp', { ...previousMcp, serverRuns: [{ conversationId: 'srv_running_1', runId: 'r_1', status: 'running' }] });
  let srvSidebar = 0;
  await ConversationService.saveCurrentSession(appOptions({ renderSidebarChats() { srvSidebar++; } }));
  assert.equal(srvSidebar, 1);
  assert.equal((await Storage.getConversation('srv_running_1')).history[1].content, 'Respuesta servidor');
});

test('ConversationService - saveCurrentSession persiste profileId, proyecto inicial inmutable y overrides de servidor', async t => {
  await clearConversations(Storage);
  const Config = require('../../js/config-store.js');
  const Profiles = require('../../js/profile-repository.js');
  Profiles.save({ id: 'prof_deepseek', name: 'deepseek', general: true, settings: { apiType: 'openai', reasoningEffort: 'high' } });
  Profiles.save({ id: 'prof_other', name: 'other', general: true, settings: { apiType: 'openai', reasoningEffort: 'low' } });
  t.after(() => Config.deactivateProfile());

  State.replaceConversation({
    sessionId: 'sess_profile_test',
    sessions: [],
    messages: [{ id: 'u1', role: 'user', content: 'test' }]
  });
  Config.activateProfile('prof_deepseek');
  await ConversationService.saveCurrentSession(appOptions({ getProject: () => '/repo/a' }));
  const firstSaved = await Storage.getConversation('sess_profile_test');
  assert.equal(firstSaved.profileId, 'prof_deepseek');
  assert.equal(firstSaved.reasoningEffort, 'high');
  assert.equal(firstSaved.project, '/repo/a');

  // Un cambio global de perfil/razonamiento en la pestaña no pisa la sesión ya guardada salvo override explícito.
  Config.activateProfile('prof_other');
  State.appendMessage({ id: 'a1', role: 'assistant', content: 'ok' });
  await ConversationService.saveCurrentSession(appOptions({ getProject: () => '/repo/b' }));
  const preserved = await Storage.getConversation('sess_profile_test');
  assert.equal(preserved.profileId, 'prof_deepseek');
  assert.equal(preserved.reasoningEffort, 'high');
  assert.equal(preserved.project, '/repo/a');

  // Con override explícito (cambio manual en el chat) sí se actualiza.
  await ConversationService.saveCurrentSession(appOptions(), { profileId: 'prof_other', reasoningEffort: 'low' });
  const updated = await Storage.getConversation('sess_profile_test');
  assert.equal(updated.profileId, 'prof_other');
  assert.equal(updated.reasoningEffort, 'low');
  Config.deactivateProfile();

  await clearConversations(Storage);
  State.replaceConversation({
    sessionId: 'sess_srv_run_1',
    sessions: [{ id: 'sess_srv_run_1', title: 'Inicial' }],
    messages: [{ id: 'u1', role: 'user', content: 'test server run' }]
  });
  await ConversationService.saveCurrentSession(appOptions(), { serverRun: true, profileId: 'claude' });
  await ConversationService.saveCurrentSession(appOptions({ isServerMode: () => true }));
  const storedSrv = await Storage.getConversation('sess_srv_run_1');
  assert.equal(storedSrv.serverRun, true);
  assert.equal(storedSrv.profileId, 'claude');
});

test('ConversationService - loadSessionsFromStorage inicializa al arrancar, conserva la sesión activa al reconectar y avisa si falla', async t => {
  await clearConversations(Storage);
  await Storage.saveConversation(
    { id: 'saved_1', title: 'Guardada 1', createdAt: 1000, updatedAt: 2000 },
    [{ id: 'u1', role: 'user', content: 'Hola' }]
  );

  // 1. Arranque inicial sin sesión activa: crea conversación inicial y carga sesiones
  State.set('sessions', { activeId: null, list: [] });
  State.set('messages', []);
  let renderedMessages = 0;
  let renderedSidebar = 0;
  const options = appOptions({
    renderSessionMessages() { renderedMessages++; },
    renderSidebarChats() { renderedSidebar++; }
  });

  const readList = t.mock.method(Storage, 'getConversationsList');
  await Promise.all([
    ConversationService.loadSessionsFromStorage(options),
    ConversationService.loadSessionsFromStorage(options)
  ]);
  assert.equal(readList.mock.callCount(), 1);
  const initialActiveId = State.get('sessions').activeId;
  assert.ok(initialActiveId);
  assert.equal(State.get('messages')[0].id, 'system_root');
  assert.deepEqual(State.get('sessions').list.map(s => s.id), ['saved_1']);
  assert.equal(renderedMessages, 1);
  assert.equal(renderedSidebar, 1);

  // 2. Reconexión con conversación activa en curso: actualiza la lista sin reiniciar la conversación activa
  State.replaceMessages([
    { id: 'system_root', role: 'system', content: 'sys' },
    { id: 'u_active', role: 'user', content: 'En curso' }
  ]);
  await Storage.saveConversation(
    { id: 'saved_2', title: 'Guardada 2', createdAt: 2000, updatedAt: 3000 },
    [{ id: 'u2', role: 'user', content: 'Nueva' }]
  );

  await ConversationService.loadSessionsFromStorage(options);
  assert.equal(State.get('sessions').activeId, initialActiveId);
  assert.equal(State.get('messages')[1].content, 'En curso');
  assert.deepEqual(State.get('sessions').list.map(s => s.id), ['saved_2', 'saved_1']);
  assert.equal(renderedMessages, 1, 'No debe repintar ni reiniciar los mensajes de la sesión activa');
  assert.equal(renderedSidebar, 2);

  // 3. Error de lectura o conexión: muestra alerta al usuario
  const { alerts } = useDialogs(t, []);
  t.mock.method(console, 'warn', () => {});
  readList.mock.mockImplementation(async () => { throw new Error('Storage failure'); });

  await ConversationService.loadSessionsFromStorage(options);
  assert.equal(alerts.length, 1);
});

test('ConversationService - borrar el historial borra solo el conjunto y el historial seleccionados e indica cuál en la confirmación', async t => {
  // setupBranch vacía el almacenamiento y da las opciones de app.js.
  let agentsHistory = false;
  const options = { ...(await setupBranch(t)).options, getProject: () => '/repo/a', isAgentsHistory: () => agentsHistory };
  const sessions = [
    { id: 'del_a', title: 'A', project: '/repo/a' },
    { id: 'del_aa', title: 'Agente A', project: '/repo/a', agent: 'informes.diario' },
    { id: 'del_b', title: 'B', project: '/repo/b' },
    { id: 'del_n', title: 'N' }
  ];
  for (const session of sessions) await Storage.saveConversation(session, [{ id: `${session.id}_m`, role: 'user', content: 'hola' }]);
  State.replaceConversation({ sessionId: 'del_b', sessions, messages: [{ id: 'del_b_m', role: 'user', content: 'hola' }] });
  const { confirms } = useDialogs(t, [false, true, true, true, true]);
  const storedIds = async () => (await Storage.getConversationsList()).map(session => session.id).sort();

  await ConversationService.deleteAllSessions({ ...options, getSelectedProject: () => '/repo/empty' });
  assert.equal(confirms.length, 0, 'Sin conversaciones en el conjunto seleccionado no pide confirmación');
  // La vista de tareas pendientes no es un conjunto de proyecto: no borra nada, tampoco el proyecto actual.
  await ConversationService.deleteAllSessions({ ...options, getSelectedProject: () => undefined });
  assert.equal(confirms.length, 0);
  assert.deepEqual(await storedIds(), ['del_a', 'del_aa', 'del_b', 'del_n']);

  await ConversationService.deleteAllSessions({ ...options, getSelectedProject: () => '/repo/a' });
  assert.deepEqual(await storedIds(), ['del_a', 'del_aa', 'del_b', 'del_n'], 'Cancelar no borra nada');
  assert.match(confirms[0].message, /1 conversaciones del proyecto a\b/);
  assert.equal(confirms[0].opts?.checkbox, undefined);

  // Los chats del proyecto, sin tocar sus conversaciones de agentes.
  await ConversationService.deleteAllSessions({ ...options, getSelectedProject: () => '/repo/a' });
  assert.deepEqual(await storedIds(), ['del_aa', 'del_b', 'del_n']);
  assert.deepEqual(State.get('sessions').list.map(session => session.id), ['del_aa', 'del_b', 'del_n']);
  assert.equal(State.get('sessions').activeId, 'del_b', 'La conversación abierta de otro proyecto sigue abierta');

  // Las de agentes de todos los proyectos, sin tocar los chats.
  agentsHistory = true;
  await ConversationService.deleteAllSessions({ ...options, getSelectedProject: () => null });
  assert.match(confirms[2].message, /1 conversaciones de agentes de todos los proyectos\b/);
  assert.deepEqual(await storedIds(), ['del_b', 'del_n']);
  agentsHistory = false;

  await ConversationService.deleteAllSessions({ ...options, getSelectedProject: () => '' });
  assert.match(confirms[3].message, /1 conversaciones del proyecto general\b/);
  assert.deepEqual(await storedIds(), ['del_b']);
  assert.equal(State.get('sessions').activeId, 'del_b');

  await ConversationService.deleteAllSessions({ ...options, getSelectedProject: () => null });
  assert.match(confirms[4].message, /1 conversaciones de todos los proyectos\b/);
  assert.deepEqual(await storedIds(), []);
});

test('ConversationService - borrar la conversación abierta abre otra de su historial y proyecto o un chat nuevo, sin cambiar de proyecto', async t => {
  const options = (await setupBranch(t)).options;
  const switched = [];
  options.onSessionSwitched = conversation => { switched.push(conversation.id); };
  const now = Date.now();
  const sessions = [
    { id: 'h_otro', title: 'Chat de otro proyecto', project: '/repo/b', updatedAt: now },
    { id: 'h_reciente', title: 'Chat reciente', project: '/repo/a', updatedAt: now - 1 },
    { id: 'ag_1', title: 'Agente 1', project: '/repo/a', agent: 'informes.diario', updatedAt: now - 2 },
    { id: 'ag_2', title: 'Agente 2', project: '/repo/a', agent: 'informes.diario', updatedAt: now - 3 }
  ];
  for (const session of sessions) await Storage.saveConversation(session, [{ id: `${session.id}_m`, role: 'user', content: 'hola' }]);
  State.replaceConversation({ sessionId: 'ag_1', sessions, messages: [{ id: 'ag_1_m', role: 'user', content: 'hola' }] });
  useDialogs(t, [true, true, true]);

  // Un agente se sustituye por otro agente del proyecto, aunque haya chats más recientes.
  await ConversationService.deleteSession('ag_1', options);
  assert.equal(State.get('sessions').activeId, 'ag_2');
  // Sin más agentes, un chat nuevo: ni salta a los chats ni cambia de proyecto.
  await ConversationService.deleteSession('ag_2', options);
  assert.ok(!sessions.some(session => session.id === State.get('sessions').activeId));
  assert.deepEqual(switched, ['ag_2']);

  // Un chat sin otro en su proyecto da paso a uno nuevo, nunca al más reciente de otro proyecto.
  State.replaceConversation({ sessionId: 'h_reciente', sessions: State.get('sessions').list, messages: [] });
  await ConversationService.deleteSession('h_reciente', options);
  assert.notEqual(State.get('sessions').activeId, 'h_otro');
  assert.deepEqual(switched, ['ag_2']);
});

test('ConversationService - switchToSession notifica onSessionSwitched con los metadatos de la conversación recuperada', async t => {
  await clearConversations(Storage);
  const session = {
    id: 'sess_history_server',
    title: 'Chat en servidor',
    createdAt: Date.now() - 5000,
    updatedAt: Date.now() - 1000,
    profileId: 'claude',
    serverRun: true
  };
  await Storage.saveConversation(session, [{ id: 'm1', role: 'user', content: 'hola servidor' }]);

  State.replaceConversation({
    sessionId: 'sess_other',
    sessions: [{ id: 'sess_other', title: 'Local Chat' }, session],
    messages: [{ id: 'm_other', role: 'user', content: 'local' }]
  });

  let switchedConversation = null;
  let closedMobile = 0;
  const options = appOptions({
    onSessionSwitched: conv => { switchedConversation = conv; },
    closeMobileSidebar: () => { closedMobile += 1; }
  });

  const switched = await ConversationService.switchToSession('sess_history_server', options);
  assert.equal(switched, true);
  assert.equal(closedMobile, 1);
  assert.equal(await ConversationService.switchToSession('sess_history_server', options), true);
  assert.equal(closedMobile, 2);
  assert.ok(switchedConversation);
  assert.equal(switchedConversation.id, 'sess_history_server');
  assert.equal(switchedConversation.serverRun, true);
  assert.equal(switchedConversation.profileId, 'claude');
  const storedInState = State.get('sessions')?.list?.find(s => s.id === 'sess_history_server');
  assert.equal(storedInState?.serverRun, true);
  assert.equal(storedInState?.profileId, 'claude');

  // Cambiar a otro chat sin modificar el actual conserva su updatedAt original.
  const originalUpdatedAt = storedInState.updatedAt;
  await Storage.saveConversation({ id: 'sess_other', title: 'Local Chat', createdAt: 1000, updatedAt: 2000 }, [{ id: 'm_other', role: 'user', content: 'local' }]);
  assert.equal(await ConversationService.switchToSession('sess_other', options), true);
  assert.equal(State.get('sessions')?.list?.find(s => s.id === 'sess_history_server')?.updatedAt, originalUpdatedAt);
  assert.equal((await Storage.getConversation('sess_history_server')).updatedAt, originalUpdatedAt);
});

test('ConversationService - confirmProjectSwitch avisa solo al abrir un chat de otro proyecto estando conectado y respeta cancelar', async t => {
  await clearConversations(Storage);
  const sA = { id: 'sess_a', title: 'Chat A', project: '/repo/a', createdAt: 1000, updatedAt: 1000 };
  const sB = { id: 'sess_b', title: 'Chat B', project: '/repo/b', createdAt: 2000, updatedAt: 2000 };
  const sG = { id: 'sess_g', title: 'Chat General', createdAt: 3000, updatedAt: 3000 };
  const sAgent = { id: 'sess_agent', title: 'Informe', project: '/repo/b', agent: 'informes.diario', createdAt: 4000, updatedAt: 4000 };
  for (const s of [sA, sB, sG, sAgent]) await Storage.saveConversation(s, [{ id: `${s.id}_m`, role: 'user', content: s.title }]);

  const previousMcp = State.get('mcp');
  t.after(() => State.set('mcp', previousMcp));

  State.replaceConversation({
    sessionId: 'sess_a',
    sessions: [sA, sB, sG, sAgent],
    messages: [{ id: 'sess_a_m', role: 'user', content: 'Chat A' }]
  });
  State.set('mcp', { ...previousMcp, status: 'connected', serverInfo: { cwd: '/repo/a' } });

  const { confirms } = useDialogs(t, [false, true, true]);
  const opts = { ...appOptions({ getProject: () => '/repo/a' }), confirmProjectSwitch: true };

  assert.equal(await ConversationService.switchToSession('sess_b', opts), false);
  assert.equal(confirms.length, 1);
  assert.match(confirms[0].message, /\bb\b/);
  assert.equal(State.get('sessions').activeId, 'sess_a');

  assert.equal(await ConversationService.switchToSession('sess_b', opts), true);
  assert.equal(confirms.length, 2);
  assert.equal(State.get('sessions').activeId, 'sess_b');

  // Sin confirmar si ya pertenece al proyecto activo, si no hay conexión o si no se pide confirmProjectSwitch.
  assert.equal(await ConversationService.switchToSession('sess_a', opts), true);
  assert.equal(confirms.length, 2);

  assert.equal(await ConversationService.switchToSession('sess_g', opts), true);
  assert.equal(confirms.length, 3);
  assert.match(confirms[2].message, /\bgeneral\b/);

  // Supervisar la conversación de un agente de otro proyecto no cambia el de la pestaña: no se pregunta.
  assert.equal(await ConversationService.switchToSession('sess_agent', opts), true);
  assert.equal(confirms.length, 3);

  State.set('mcp', { ...previousMcp, status: 'disconnected', serverInfo: null });
  assert.equal(await ConversationService.switchToSession('sess_b', opts), true);
  assert.equal(confirms.length, 3);
});

test('ConversationService - durante un turno permite borrar chats inactivos, bloquea el activo antes de confirmar y ofrece nueva pestaña al cambiar o crear', async t => {
  await clearConversations(Storage);
  const sActive = { id: 'busy_active', title: 'Activo', project: '/repo/a', createdAt: 1000, updatedAt: 1000 };
  const sOther = { id: 'busy_other', title: 'Otro', project: '/repo/a', createdAt: 2000, updatedAt: 2000 };
  const sProjectB = { id: 'busy_b', title: 'Proyecto B', project: '/repo/b', createdAt: 3000, updatedAt: 3000 };
  for (const s of [sActive, sOther, sProjectB]) await Storage.saveConversation(s, [{ id: `${s.id}_m`, role: 'user', content: s.title }]);

  State.replaceConversation({
    sessionId: 'busy_active',
    sessions: [sActive, sOther, sProjectB],
    messages: [{ id: 'busy_active_m', role: 'user', content: 'Activo' }]
  });
  State.set('streaming', { isGenerating: true });
  t.after(() => State.set('streaming', { isGenerating: false }));

  // 1. Borrar el chat activo bloquea antes de pedir confirmación; borrar un inactivo funciona.
  {
    const { confirms, alerts } = useDialogs(t, [true]);
    await ConversationService.deleteSession('busy_active', appOptions());
    assert.equal(confirms.length, 0);
    assert.equal(alerts.length, 1);

    await ConversationService.deleteSession('busy_other', appOptions());
    assert.equal(confirms.length, 1);
    assert.equal(alerts.length, 1);
    assert.equal(await Storage.getConversation('busy_other'), null);
    assert.deepEqual(State.get('sessions').list.map(s => s.id), ['busy_active', 'busy_b']);
  }

  // 2. deleteAllSessions bloquea antes de confirmar si el lote incluye al activo, y permite borrar otro proyecto.
  {
    const { confirms, alerts } = useDialogs(t, [true]);
    await ConversationService.deleteAllSessions(appOptions({ getSelectedProject: () => '/repo/a', isAgentsHistory: () => false }));
    assert.equal(confirms.length, 0);
    assert.equal(alerts.length, 1);

    await ConversationService.deleteAllSessions(appOptions({ getSelectedProject: () => '/repo/b', isAgentsHistory: () => false }));
    assert.equal(confirms.length, 1);
    assert.equal(alerts.length, 1);
    assert.deepEqual(State.get('sessions').list.map(s => s.id), ['busy_active']);
  }

  // 3. switchToSession y createNewSession ofrecen abrir en nueva pestaña cuando se aporta openInNewTab.
  {
    const opened = [];
    const { confirms, alerts } = useDialogs(t, [true, false, true]);
    const opts = appOptions({ openInNewTab: (id = '') => opened.push(id) });

    assert.equal(await ConversationService.switchToSession('busy_other', opts), false);
    assert.equal(await ConversationService.switchToSession('busy_other', opts), false);
    assert.equal(await ConversationService.createNewSession(opts), false);
    assert.equal(alerts.length, 0);
    assert.equal(confirms.length, 3);
    assert.equal(confirms[0].opts.acceptText, require('../../js/i18n.js').t('chat_open_new_tab'));
    assert.deepEqual(opened, ['busy_other', '']);
  }
});

test('ConversationService - crea un chat vacío mientras está pendiente el guardado del arranque en servidor', async t => {
  const mcp = State.get('mcp');
  const sessions = State.get('sessions');
  const messages = State.get('messages');
  t.after(() => {
    State.set('mcp', mcp);
    State.set('sessions', sessions);
    State.replaceMessages(messages);
  });
  const sessionId = 'server_start_pending';
  State.replaceConversation({
    sessionId,
    messages: [{ id: 'm1', role: 'user', content: 'Ejecuta la tarea' }]
  });
  State.set('mcp', { pendingServerStarts: [sessionId] });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const save = t.mock.method(Storage, 'saveConversation', () => gate);
  const options = appOptions();
  const starting = ConversationService.saveCurrentSession(options, { serverRun: true });
  try {
    assert.equal(await ConversationService.createNewSession(options), true);
    assert.notEqual(State.get('sessions').activeId, sessionId);
    assert.equal(save.mock.callCount(), 1);
    assert.equal(save.mock.calls[0].arguments[0].id, sessionId);
    assert.deepEqual(State.get('mcp').pendingServerStarts, [sessionId]);
  } finally {
    release({ saved: true });
    await starting;
  }
});

test('GenerationController - envío en modo servidor fija estado optimista antes de guardar/arrancar y lo revierte si falla', async t => {
  await clearConversations(Storage);
  const previousMcp = State.get('mcp');
  const previousSessions = State.get('sessions');
  const previousUIConv = globalThis.ChatUIConversation;
  const previousUIComposer = globalThis.ChatUIComposer;
  const previousUIReasoning = globalThis.ChatUIReasoning;
  const previousDebug = globalThis.ChatDebug;
  const renderedErrors = [];
  globalThis.ChatUIConversation = {
    renderErrorCard: (placeholder, info) => renderedErrors.push(info)
  };
  globalThis.ChatUIComposer = {
    clearAttachedFiles() {},
    autoResizeTextarea() {}
  };
  globalThis.ChatUIReasoning = {
    closeReasoningMenu() {}
  };
  globalThis.ChatDebug = {
    addLog() {}
  };
  t.after(() => {
    State.set('mcp', previousMcp);
    State.set('sessions', previousSessions);
    globalThis.ChatUIConversation = previousUIConv;
    globalThis.ChatUIComposer = previousUIComposer;
    globalThis.ChatUIReasoning = previousUIReasoning;
    globalThis.ChatDebug = previousDebug;
  });

  State.replaceConversation({
    sessionId: 'srv_opt_1',
    sessions: [{ id: 'srv_opt_1', title: 'Server Opt' }],
    messages: [{ id: 'm1', role: 'system', content: 'sys' }]
  });
  State.set('mcp', { serverRuns: [] });

  let pendingDuringSave = null;
  const elements = {
    userInput: { value: 'hola servidor' },
    generationStatus: {}
  };
  const result = await GenerationController.handleSendMessage({
    elements,
    runOnServer: true,
    appendUserMessage: () => 'u1',
    createAssistantMessagePlaceholder: () => ({}),
    saveCurrentSession: async () => {
      pendingDuringSave = State.get('mcp').pendingServerStarts;
    },
    startServerRun: async () => {
      throw new Error('fallo de arranque');
    }
  });

  assert.equal(result.error, 'fallo de arranque');
  assert.deepEqual(pendingDuringSave, ['srv_opt_1']);
  assert.deepEqual(State.get('mcp').pendingServerStarts, []);
  assert.deepEqual(State.get('mcp').serverRuns, []);
  assert.equal(renderedErrors.length, 1);
  assert.equal(renderedErrors[0].detail, 'fallo de arranque');
});

test('ConversationService - saveCurrentSession con serverRun no bloquea en el repintado ni en la copia optimista', async t => {
  await clearConversations(Storage);
  const previousMcp = State.get('mcp');
  const previousSessions = State.get('sessions');
  t.after(() => {
    State.set('mcp', previousMcp);
    State.set('sessions', previousSessions);
  });

  State.replaceConversation({
    sessionId: 'srv_decouple_1',
    sessions: [{ id: 'srv_decouple_1', title: 'Server Decouple' }],
    messages: [
      { id: 'm1', role: 'system', content: 'sys' },
      { id: 'u1', role: 'user', content: 'hola' }
    ]
  });
  State.set('mcp', {
    ...previousMcp,
    pendingServerStarts: ['srv_decouple_1']
  });

  t.mock.timers.enable({ apis: ['setTimeout'] });
  let sidebarRendered = 0;
  await ConversationService.saveCurrentSession(
    appOptions({ renderSidebarChats() { sidebarRendered++; } }),
    { serverRun: true, profileId: 'local' }
  );
  // Con la marca optimista sí guarda la conversación en SQLite/IndexedDB y difiere el repintado de la barra.
  assert.equal(sidebarRendered, 0);
  const stored = await Storage.getConversation('srv_decouple_1');
  assert.equal(stored.history.length, 2);
  t.mock.timers.tick(1);
  assert.equal(sidebarRendered, 1);
});

test('GenerationController - rollbackServerRun conserva otras ejecuciones, cancelPendingServerRun aborta y fallo de saveCurrentSession no arranca', async t => {
  await clearConversations(Storage);
  const previousMcp = State.get('mcp');
  const previousSessions = State.get('sessions');
  const previousUIConv = globalThis.ChatUIConversation;
  const previousUIComposer = globalThis.ChatUIComposer;
  const previousUIReasoning = globalThis.ChatUIReasoning;
  const previousDebug = globalThis.ChatDebug;
  const renderedErrors = [];
  globalThis.ChatUIConversation = { renderErrorCard: (_p, info) => renderedErrors.push(info) };
  globalThis.ChatUIComposer = { clearAttachedFiles() {}, autoResizeTextarea() {} };
  globalThis.ChatUIReasoning = { closeReasoningMenu() {} };
  globalThis.ChatDebug = { addLog() {} };
  t.after(() => {
    State.set('mcp', previousMcp);
    State.set('sessions', previousSessions);
    globalThis.ChatUIConversation = previousUIConv;
    globalThis.ChatUIComposer = previousUIComposer;
    globalThis.ChatUIReasoning = previousUIReasoning;
    globalThis.ChatDebug = previousDebug;
  });

  // 1. Rollback conserva cambios concurrentes en otras conversaciones y propaga el fallo real de saveCurrentSession.
  State.replaceConversation({
    sessionId: 'srv_rb_1',
    sessions: [{ id: 'srv_rb_1', title: 'RB 1' }],
    messages: [{ id: 'm1', role: 'system', content: 'sys' }]
  });
  State.set('mcp', { serverRuns: [] });
  const originalSave = Storage.saveConversation;
  Storage.saveConversation = async () => {
    State.set('mcp', {
      serverRuns: [
        ...State.get('mcp').serverRuns,
        { conversationId: 'other_conv', runId: 'r_other', status: 'running' }
      ]
    });
    throw new Error('fallo al guardar');
  };
  t.after(() => { Storage.saveConversation = originalSave; });

  let startCalled = 0;
  const queue = GenerationController.createMessageQueue();
  const files = [{ type: 'text', name: 'datos.txt', content: 'adjunto original', size: 16 }];
  queue.enqueue('srv_rb_1', 'prev', 'hola', files);
  files.length = 0;
  const userInput = { value: 'otro borrador' };
  const failRes = await GenerationController.handleSendMessage({
    elements: { userInput, generationStatus: {} },
    queued: queue.take('srv_rb_1', 'prev'),
    runOnServer: true,
    appendUserMessage: () => 'u1',
    createAssistantMessagePlaceholder: () => ({}),
    saveCurrentSession: overrides => ConversationService.saveCurrentSession(appOptions(), overrides),
    startServerRun: async () => { startCalled++; return { run_id: 'r1' }; }
  });
  assert.equal(failRes.error, 'fallo al guardar');
  assert.match(State.get('messages').at(-1).content, /^hola[\s\S]*adjunto original/);
  assert.equal(userInput.value, 'otro borrador');
  assert.equal(startCalled, 0);
  assert.deepEqual(State.get('mcp').serverRuns, [{ conversationId: 'other_conv', runId: 'r_other', status: 'running' }]);
  assert.equal(renderedErrors.at(-1).detail, 'fallo al guardar');

  // 2. cancelPendingServerRun durante la fase optimista impide llamar a startServerRun y limpia la marca optimista.
  Storage.saveConversation = originalSave;
  State.set('mcp', { serverRuns: [] });
  let releaseSave;
  const saveGate = new Promise(resolve => { releaseSave = resolve; });
  const pendingPromise = GenerationController.handleSendMessage({
    elements: { userInput: { value: 'cancelame' }, generationStatus: {} },
    runOnServer: true,
    appendUserMessage: () => 'u2',
    createAssistantMessagePlaceholder: () => ({}),
    saveCurrentSession: async () => { await saveGate; },
    startServerRun: async () => { startCalled++; return { run_id: 'r2' }; }
  });
  assert.equal(GenerationController.cancelPendingServerRun(), true);
  assert.deepEqual(State.get('mcp').serverRuns, []);
  releaseSave();
  const cancelRes = await pendingPromise;
  assert.equal(cancelRes.cancelled, true);
  assert.equal(startCalled, 0);
});

test('GenerationController - agy-cli pide confirmacion modal cuando falta permiso W en el proyecto', async t => {
  await clearConversations(Storage);
  const Config = require('../../js/config-store.js');
  const ProfileRepo = require('../../js/profile-repository.js');
  const previousMcpState = State.get('mcp');
  const previousChatMCP = globalThis.ChatMCP;
  const previousDialogs = globalThis.ChatDialogs;
  const previousUIConv = globalThis.ChatUIConversation;
  const previousUIComposer = globalThis.ChatUIComposer;
  const previousUIReasoning = globalThis.ChatUIReasoning;
  const previousDebug = globalThis.ChatDebug;

  let checkStatus = 'ask';
  let confirmResult = false;
  let confirmCalls = 0;
  let alertCalls = 0;
  let startPayload = null;
  let savedCalls = 0;

  globalThis.ChatMCP = {
    manager: {
      isConnected: () => true,
      checkProjectWrite: async () => ({ status: checkStatus, cwd: '/tmp/vs' })
    }
  };
  globalThis.ChatDialogs = {
    confirm: async () => { confirmCalls += 1; return confirmResult; },
    alert: async () => { alertCalls += 1; }
  };
  globalThis.ChatUIConversation = { renderErrorCard: () => {}, removeTypingIndicator: () => {}, scrollToBottom: () => {} };
  globalThis.ChatUIComposer = { clearAttachedFiles: () => {}, autoResizeTextarea: () => {} };
  globalThis.ChatUIReasoning = { closeReasoningMenu: () => {} };
  globalThis.ChatDebug = { addLog: () => {} };

  ProfileRepo.registerSessionProfile({
    id: 'p_agy', name: 'Agy', settings: { apiType: 'agy-cli', apiUrl: 'agy-cli://local' }
  });
  Config.activateProfile('p_agy', { sessionOnly: true });

  t.after(() => {
    Config.deactivateProfile();
    State.set('mcp', previousMcpState);
    globalThis.ChatMCP = previousChatMCP;
    globalThis.ChatDialogs = previousDialogs;
    globalThis.ChatUIConversation = previousUIConv;
    globalThis.ChatUIComposer = previousUIComposer;
    globalThis.ChatUIReasoning = previousUIReasoning;
    globalThis.ChatDebug = previousDebug;
  });

  State.replaceConversation({
    sessionId: 'agy_w_1',
    sessions: [{ id: 'agy_w_1', title: 'Agy W' }],
    messages: [{ id: 'm1', role: 'system', content: 'sys' }]
  });
  State.set('mcp', { serverRuns: [] });

  const input = { value: 'edita esto' };
  const cancelledRes = await GenerationController.handleSendMessage({
    elements: { userInput: input, generationStatus: {} },
    runOnServer: true,
    appendUserMessage: () => 'u1',
    createAssistantMessagePlaceholder: () => ({}),
    saveCurrentSession: async () => { savedCalls += 1; },
    startServerRun: async payload => { startPayload = payload; return { run_id: 'r1' }; }
  });
  assert.equal(cancelledRes.cancelled, true);
  assert.equal(confirmCalls, 1);
  assert.equal(savedCalls, 0);
  assert.equal(startPayload, null);
  assert.equal(input.value, 'edita esto');
  assert.deepEqual(State.get('mcp').serverRuns, []);

  checkStatus = 'deny';
  const deniedRes = await GenerationController.handleSendMessage({
    elements: { userInput: input, generationStatus: {} },
    runOnServer: true,
    appendUserMessage: () => 'u1',
    createAssistantMessagePlaceholder: () => ({}),
    saveCurrentSession: async () => { savedCalls += 1; },
    startServerRun: async payload => { startPayload = payload; return { run_id: 'r1' }; }
  });
  assert.equal(deniedRes.cancelled, true);
  assert.equal(alertCalls, 1);
  assert.equal(savedCalls, 0);
  assert.equal(startPayload, null);

  checkStatus = 'ask';
  confirmResult = true;
  const acceptedRes = await GenerationController.handleSendMessage({
    elements: { userInput: input, generationStatus: {} },
    runOnServer: true,
    appendUserMessage: () => 'u2',
    createAssistantMessagePlaceholder: () => ({}),
    saveCurrentSession: async () => { savedCalls += 1; },
    startServerRun: async payload => { startPayload = payload; return { run_id: 'r2' }; }
  });
  assert.equal(acceptedRes.serverRun, true);
  assert.equal(confirmCalls, 2);
  assert.equal(savedCalls, 1);
  assert.equal(startPayload.allowProjectWrite, true);

  State.set('mcp', { serverRuns: [] });
  const command = '/usage "literal"  ';
  const slash = await GenerationController.handleSendMessage({
    elements: { userInput: { value: command }, generationStatus: {} },
    runOnServer: true,
    appendUserMessage: () => 'u3',
    createAssistantMessagePlaceholder: () => ({}),
    saveCurrentSession: async () => { savedCalls += 1; },
    startServerRun: async payload => { startPayload = payload; return { run_id: 'r3' }; }
  });
  assert.equal(slash.serverRun, true);
  assert.equal(confirmCalls, 2);
  assert.equal(startPayload.allowProjectWrite, false);
  assert.deepEqual(State.get('messages').at(-1), {
    id: 'u3', role: 'user', content: command, cliCommand: true
  });
});
