const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ChatState = require('../../js/state.js');
const ChatConfig = require('../../js/config-store.js');
const AgentCore = require('../../js/agent-core.js');
const ToolSecurity = require('../../js/tool-security.js');
const MCP = require('../../js/mcp.js');
const ProjectContext = require('../../js/project-context.js');

// ProjectContext usa los singletons reales; el arnés sustituye solo lo que en Node no existe
// (servidor local, herramientas MCP) o lo que el caso fija (configuración, autorización).
test.afterEach(() => {
  mock.restoreAll();
  localStorage.clear();
});

function contextResponse(files, cwd, decide) {
  const helperPath = `${cwd}/.zerochat/task.py`;
  if (decide({ path: helperPath }) !== 'allow') return { status: 'denied' };
  const helper = files[helperPath];
  if (helper === undefined) return { status: 'missing' };
  if (helper instanceof Error) throw helper;
  if (typeof helper === 'object' && helper.success === false) return { status: 'error', error: helper.error };

  const statePath = `${cwd}/.zerochat/state.md`;
  if (decide({ path: statePath }) !== 'allow') return { status: 'denied' };
  const rawState = files[statePath];
  if (rawState instanceof Error) throw rawState;
  if (typeof rawState === 'object' && rawState.success === false) return { status: 'error', error: rawState.error };
  return { status: 'ok', block: 'Bloque devuelto por el servidor' };
}

function assertProjectSkill(prompt, name) {
  const relative = `skills/zerochat/${name}/SKILL.md`;
  assert.ok(prompt.includes(`~/zerochat/${relative}`));
  assert.ok(fs.existsSync(path.resolve(__dirname, '../..', relative)));
  assert.match(prompt, /Project root: "\/repo"/);
}

function createHarness({ config = {}, connected = true, cwd = '/repo', files = {}, approval = false, readTool = true, writeTool = true, directoryError = null, authorize = null, realSecurity = false } = {}) {
  // Un caso puede crear varios arneses: se restaura antes para no apilar sustituciones.
  mock.restoreAll();
  ChatState.set('mcp', connected ? { status: 'connected', serverInfo: { cwd } } : { status: 'disconnected', serverInfo: null });
  ChatState.setProjectContext({ cwd: '', status: 'disabled' });
  mock.method(ChatConfig, 'getActive', () => ({ projectMode: true, ...config }));
  const calls = [];
  const makeTool = name => new AgentCore.Tool({
    definition: { name, description: name },
    category: 'mcp',
    isAvailable: () => MCP.localToolsAvailable(),
    execute: async () => ({})
  });
  mock.method(AgentCore.registry, 'getTool', name => {
    if (readTool && name === 'read_file') return makeTool('read_file');
    if (writeTool && name === 'write_file') return makeTool('write_file');
    return null;
  });
  const decide = authorize || (() => (approval ? 'ask' : 'allow'));
  mock.method(MCP.manager, 'request', async (method, params) => {
    calls.push({ method, params });
    if (method === 'zerochat/project/context') {
      return contextResponse(files, cwd, decide);
    }
    return {};
  });
  const security = ToolSecurity.manager;
  const rules = [];
  if (!realSecurity) {
    mock.method(security, 'addDirectoryRule', rule => { rules.push(rule); });
  }
  const directoryRequests = [];
  mock.method(MCP.manager, 'setProjectDirectory', async path => {
    directoryRequests.push(path);
    if (directoryError) throw new Error(directoryError);
    return { cwd: path, previous_cwd: cwd };
  });
  return { state: ChatState, context: ProjectContext, calls, security: { rules }, directoryRequests };
}

test('ProjectContext.refresh - estados previos (desactivado, sin servidor o read_file, rechazado, missing, no_access)', async () => {
  const disabled = createHarness({ config: { projectMode: false } });
  await disabled.context.refresh();
  assert.equal(disabled.state.get('project').status, 'disabled');
  assert.equal(disabled.calls.length, 0);

  const offline = createHarness({ connected: false });
  await offline.context.refresh();
  assert.equal(offline.state.get('project').status, 'unavailable');

  const noTool = createHarness({ readTool: false });
  await noTool.context.refresh();
  assert.equal(noTool.state.get('project').status, 'unavailable');
  assert.equal(noTool.calls.length, 0);

  const ask = createHarness({ approval: true, files: { '/repo/.zerochat/task.py': 'helper' } });
  await ask.context.refresh();
  assert.equal(ask.state.get('project').status, 'no_access');
  assert.equal(ask.calls.length, 1);

  const missing = createHarness();
  await missing.context.refresh();
  assert.equal(missing.state.get('project').status, 'missing');
  assert.equal(missing.state.get('project').cwd, '/repo');
});

test('ProjectContext - applySnapshot fija el estado sin peticiones y refresh relee bajo demanda', async () => {
  const { context, calls, state } = createHarness({
    files: {
      '/repo/.zerochat/task.py': '# helper',
      '/repo/.zerochat/state.md': '- Next task: M1-T2 tests'
    }
  });
  await context.refresh();
  const project = state.get('project');
  assert.equal(project.status, 'ready');
  assert.deepEqual(calls, [{ method: 'zerochat/project/context', params: {} }]);
  assert.equal(ProjectContext.buildPromptBlock(project), 'Bloque devuelto por el servidor');

  const block = 'Bloque de la instantánea';
  const fromSnapshot = createHarness();
  fromSnapshot.context.applySnapshot('/repo', { status: 'ok', block });
  assert.equal(fromSnapshot.calls.length, 0);
  assert.equal(fromSnapshot.state.get('project').status, 'ready');
  assert.equal(ProjectContext.buildPromptBlock(fromSnapshot.state.get('project')), block);

  // Sin instantánea del servidor (null), queda unavailable y nunca pinta falso estado de error.
  fromSnapshot.context.applySnapshot('/repo', null);
  assert.equal(fromSnapshot.state.get('project').status, 'unavailable');
});

test('ProjectContext.refresh - si la lectura de state.md falla, es denegada o queda unavailable, no publica estado listo', async (t) => {
  t.mock.method(console, 'warn', () => {});
  // Error en state.md
  const harnessErr = createHarness({
    files: {
      '/repo/.zerochat/task.py': 'helper',
      '/repo/.zerochat/state.md': { success: false, error: 'Disk read error' },
      '/repo/AGENTS.md': 'rules'
    }
  });
  await harnessErr.context.refresh();
  assert.equal(harnessErr.state.get('project').status, 'error');
  assert.equal(harnessErr.calls.length, 1);

  // Denegado en state.md
  const harnessDenied = createHarness({
    files: {
      '/repo/.zerochat/task.py': 'helper',
      '/repo/.zerochat/state.md': 'state',
      '/repo/AGENTS.md': 'rules'
    },
    authorize: args => (args.path.endsWith('state.md') ? 'deny' : 'allow')
  });
  await harnessDenied.context.refresh();
  assert.equal(harnessDenied.state.get('project').status, 'no_access');
  assert.equal(harnessDenied.calls.length, 1);

  // Unavailable si el servidor deja de ofrecer read_file durante la petición.
  let readToolQueries = 0;
  const toolDynamic = new AgentCore.Tool({
    definition: { name: 'read_file', description: 'read_file' },
    category: 'mcp',
    isAvailable: () => true,
    execute: async () => ({})
  });
  const harnessUnavail = createHarness({
    files: {
      '/repo/.zerochat/task.py': 'helper',
      '/repo/.zerochat/state.md': 'state',
      '/repo/AGENTS.md': 'rules'
    }
  });
  mock.method(AgentCore.registry, 'getTool', name => (name === 'read_file' && ++readToolQueries === 1 ? toolDynamic : null));
  await harnessUnavail.context.refresh();
  assert.equal(harnessUnavail.state.get('project').status, 'unavailable');

  // Fallo de transporte y fallo de lectura en .zerochat/task.py quedan en estado error
  for (const taskFile of [{ success: false, error: 'Permission denied' }, new Error('connection reset')]) {
    const errHarness = createHarness({ files: { '/repo/.zerochat/task.py': taskFile } });
    await errHarness.context.refresh();
    assert.equal(errHarness.state.get('project').status, 'error');
    assert.equal(errHarness.state.get('project').error, taskFile.error || taskFile.message);
  }
});

test('ProjectContext.readTurnProjectContext - lee el bloque del turno sin alterar el indicador ni inyectar al supervisar otro proyecto', async () => {
  const { context, state, calls } = createHarness({ files: { '/repo/.zerochat/task.py': 'helper' } });
  context.applySnapshot('/repo', { status: 'ok', block: 'Inicial' });
  assert.equal(state.get('project').status, 'ready');

  const session = { id: 'foreign-agent', project: '/another-project' };
  const sessions = state.get('sessions');
  state.set('sessions', { activeId: session.id, list: [session] });
  try {
    const foreignTurn = await context.readTurnProjectContext({ projectMode: true });
    assert.equal(foreignTurn, null);
    assert.equal(calls.length, 0, 'Al supervisar otro proyecto no consulta zerochat/project/context');
    assert.equal(state.get('project').status, 'ready', 'El indicador de la carpeta permanece intacto');
    assert.equal(context.turnContext({ projectMode: true }, foreignTurn).projectContext, null);

    state.set('sessions', { activeId: 'local-chat', list: [{ id: 'local-chat', project: '/repo' }] });
    const disabledReadTurn = await context.readTurnProjectContext({ projectMode: true, enabledTools: { read_file: false } });
    assert.equal(disabledReadTurn, null);
    assert.equal(calls.length, 0, 'Con read_file desactivada en el proyecto no hace petición RPC');

    const localTurn = await context.readTurnProjectContext({ projectMode: true });
    assert.equal(calls.length, 1);
    assert.equal(localTurn.block, 'Bloque devuelto por el servidor');
    assert.equal(state.get('project').block, 'Inicial', 'La lectura de turno no pisa el estado fijado de la cabecera');
  } finally {
    state.set('sessions', sessions);
  }

  // Aprobar un reto en tarjeta propaga projectContext al estado de la carpeta.
  let propagated = null;
  ToolSecurity.manager.setMcpClient({
    async request(method) {
      assert.equal(method, 'zerochat/security/authorize');
      return { authorized: true, policies: {}, projectContext: { status: 'ok', block: 'Desbloqueado' } };
    }
  }, { onProjectContext: ctx => { propagated = ctx; } });
  await ToolSecurity.manager.authorizeChallenge('ch_1', { decision: 'allow_always', directoryRule: 'RWX:./**' });
  assert.deepEqual(propagated, { status: 'ok', block: 'Desbloqueado' });
});

test('ProjectContext.refresh - solo publica el resultado de la llamada más reciente', async () => {
  const harness = createHarness({ files: { '/repo/.zerochat/task.py': 'helper' } });
  const first = harness.context.refresh();
  harness.state.set('mcp', { status: 'disconnected', serverInfo: null });
  const second = harness.context.refresh();
  await Promise.all([first, second]);
  assert.equal(harness.state.get('project').status, 'unavailable');
});

function initCallbacks({ accept = true, onConfirm } = {}) {
  const log = { prompts: [], confirms: [], conversations: 0 };
  return {
    log,
    callbacks: {
      askConfirmation: async details => { log.confirms.push(details); await onConfirm?.(); return accept; },
      startConversation: async () => { log.conversations++; },
      sendPrompt: async prompt => { log.prompts.push(prompt); },
      isBusy: () => false
    }
  };
}

test('ProjectContext.initialize - tras confirmar concede solo .zerochat y envía el arranque', async () => {
  const { context, state, security } = createHarness();
  await context.refresh();
  assert.equal(state.get('project').status, 'missing');
  assert.equal(context.canInitialize(), true);

  const { log, callbacks } = initCallbacks();
  const result = await context.initialize(callbacks);
  assert.deepEqual(result, { ok: true, rule: 'RW:./.zerochat' });
  assert.deepEqual(security.rules, ['RW:./.zerochat']);
  assert.deepEqual(log.confirms, [{ cwd: '/repo', rule: 'RW:./.zerochat' }]);
  assert.equal(log.conversations, 1);
  assert.equal(log.prompts.length, 1);
  assertProjectSkill(log.prompts[0], 'project-init');
  assert.match(log.prompts[0], /type software/);

  const agentHarness = createHarness();
  await agentHarness.context.refresh();
  const agentInit = initCallbacks();
  const agentResult = await agentHarness.context.initialize({ ...agentInit.callbacks, template: 'agent' });
  assert.deepEqual(agentResult, { ok: true, rule: 'RW:./.zerochat' });
  assert.equal(agentInit.log.prompts.length, 1);
  assertProjectSkill(agentInit.log.prompts[0], 'project-init');
  assert.match(agentInit.log.prompts[0], /type agent/);
});

test('ProjectContext.initialize - cancelar, cambiar de estado o sin herramientas/missing no concede permisos', async () => {
  const { context, security } = createHarness();
  await context.refresh();
  const { log, callbacks } = initCallbacks({ accept: false });
  assert.deepEqual(await context.initialize(callbacks), { ok: false, reason: 'cancelled' });
  assert.deepEqual(security.rules, []);
  assert.equal(log.prompts.length, 0);

  const changed = createHarness();
  await changed.context.refresh();
  const { log: log2, callbacks: cb2 } = initCallbacks({ onConfirm: () => changed.state.setProjectContext({ cwd: '/other' }) });
  assert.deepEqual(await changed.context.initialize(cb2), { ok: false, reason: 'state-changed' });
  assert.deepEqual(changed.security.rules, []);
  assert.equal(log2.prompts.length, 0);

  const noWrite = createHarness({ writeTool: false });
  await noWrite.context.refresh();
  assert.equal(noWrite.context.canInitialize(), false);
  const first = initCallbacks();
  assert.deepEqual(await noWrite.context.initialize(first.callbacks), { ok: false, reason: 'unavailable' });
  assert.equal(first.log.confirms.length, 0);

  const ready = createHarness({ files: { '/repo/.zerochat/task.py': 'helper' } });
  await ready.context.refresh();
  const second = initCallbacks();
  assert.deepEqual(await ready.context.initialize(second.callbacks), { ok: false, reason: 'unavailable' });
  assert.equal(second.log.confirms.length, 0);
});

test('ProjectContext.initialize - registra la regla real para permitir escribir en .zerochat', async () => {
  const manager = ToolSecurity.manager;
  const mockClient = {
    async request(method, params) {
      if (method === 'zerochat/security/update') {
        return { policies: { directoryRules: params.addDirectoryRules || [] } };
      }
      return {};
    }
  };
  manager.setMcpClient(mockClient);
  manager.applyPolicies({ directoryRules: [] });
  const { context } = createHarness({ realSecurity: true });
  await context.refresh();
  const result = await context.initialize(initCallbacks().callbacks);
  assert.equal(result.ok, true);
  assert.ok(manager.getDirectoryRules().includes('RW:./.zerochat'));
});


test('ProjectContext.changeDirectory - pide el directorio al servidor y respeta cancelación, cambio de estado o indisponibilidad', async () => {
  const { context, directoryRequests } = createHarness();
  assert.equal(context.canChangeDirectory(), true);
  const asked = [];
  assert.deepEqual(await context.changeDirectory({ askPath: cwd => { asked.push(cwd); return '  /other  '; } }), { ok: true, cwd: '/other' });
  assert.deepEqual(asked, ['/repo']);
  assert.deepEqual(directoryRequests, ['/other']);

  const cancelled = createHarness();
  assert.deepEqual(await cancelled.context.changeDirectory({ askPath: () => null }), { ok: false, reason: 'cancelled' });
  assert.deepEqual(await cancelled.context.changeDirectory({ askPath: () => '/repo' }), { ok: false, reason: 'cancelled' });
  assert.equal(cancelled.directoryRequests.length, 0);

  const moved = createHarness();
  const askPath = () => { moved.state.set('mcp', { status: 'connected', serverInfo: { cwd: '/elsewhere' } }); return '/other'; };
  assert.deepEqual(await moved.context.changeDirectory({ askPath }), { ok: false, reason: 'state-changed' });
  let busy = false;
  assert.deepEqual(await moved.context.changeDirectory({ askPath: () => { busy = true; return '/other'; }, isBusy: () => busy }), { ok: false, reason: 'state-changed' });
  assert.equal(moved.directoryRequests.length, 0);

  const neverAsk = () => { throw new Error('no debe preguntar'); };
  const offline = createHarness({ connected: false });
  assert.equal(offline.context.canChangeDirectory(), false);
  assert.deepEqual(await offline.context.changeDirectory({ askPath: neverAsk }), { ok: false, reason: 'unavailable' });
  const busyH = createHarness();
  assert.deepEqual(await busyH.context.changeDirectory({ askPath: neverAsk, isBusy: () => true }), { ok: false, reason: 'unavailable' });
  await assert.rejects(() => busyH.context.changeDirectory({}), TypeError);
});

test('ProjectContext.updateRules - tras confirmar pide sincronizar task.py, AGENTS.md y agents/ con lo actual, y respeta cancelación o indisponibilidad', async () => {
  const { state, context } = createHarness();
  state.setProjectContext({ status: 'ready', cwd: '/repo' });
  const confirmations = [];
  const prompts = [];
  let conversationStarted = false;
  const result = await context.updateRules({
    askConfirmation: details => { confirmations.push(details); return true; },
    startConversation: () => { conversationStarted = true; },
    sendPrompt: prompt => { prompts.push(prompt); }
  });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(confirmations, [{ cwd: '/repo', name: 'repo' }]);
  assert.equal(conversationStarted, true);
  assertProjectSkill(prompts[0], 'project-update');

  assert.deepEqual(await context.updateRules({ askConfirmation: () => false, sendPrompt: () => { throw new Error('no debe enviar'); } }), { ok: false, reason: 'cancelled' });
  let busy = false;
  assert.deepEqual(await context.updateRules({ askConfirmation: () => { busy = true; return true; }, isBusy: () => busy, sendPrompt: () => { throw new Error('no debe enviar'); } }), { ok: false, reason: 'state-changed' });
  const noWrite = createHarness({ writeTool: false });
  noWrite.state.setProjectContext({ status: 'ready', cwd: '/repo' });
  assert.deepEqual(await noWrite.context.updateRules({ askConfirmation: () => true, sendPrompt: () => {} }), { ok: false, reason: 'unavailable' });
  const notReady = createHarness();
  notReady.state.setProjectContext({ status: 'missing', cwd: '/repo' });
  assert.deepEqual(await notReady.context.updateRules({ askConfirmation: () => true, sendPrompt: () => {} }), { ok: false, reason: 'unavailable' });
  await assert.rejects(() => context.updateRules({}), TypeError);
});

test('ProjectContext.compact - lanza el prompt tras confirmación y respeta cancelación, cambio de estado o indisponibilidad', async () => {
  const { state, context } = createHarness();
  state.setProjectContext({ status: 'ready', cwd: '/repo' });
  assert.equal(context.canCompact(), true);

  const confirmations = [];
  const prompts = [];
  let conversationStarted = false;
  const result = await context.compact({
    askConfirmation: details => { confirmations.push(details); return true; },
    startConversation: () => { conversationStarted = true; },
    sendPrompt: prompt => { prompts.push(prompt); }
  });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(confirmations, [{ cwd: '/repo', name: 'repo' }]);
  assert.equal(conversationStarted, true);
  assertProjectSkill(prompts[0], 'project-compact');

  assert.deepEqual(await context.compact({ askConfirmation: () => false, sendPrompt: () => { throw new Error('no debe enviar'); } }), { ok: false, reason: 'cancelled' });
  let busy = false;
  assert.deepEqual(await context.compact({ askConfirmation: () => { busy = true; return true; }, isBusy: () => busy, sendPrompt: () => { throw new Error('no debe enviar'); } }), { ok: false, reason: 'state-changed' });

  const noWrite = createHarness({ writeTool: false });
  noWrite.state.setProjectContext({ status: 'ready', cwd: '/repo' });
  assert.equal(noWrite.context.canCompact(), false);
  assert.deepEqual(await noWrite.context.compact({ askConfirmation: () => true, sendPrompt: () => {} }), { ok: false, reason: 'unavailable' });
  const notReady = createHarness();
  notReady.state.setProjectContext({ status: 'missing', cwd: '/repo' });
  assert.deepEqual(await notReady.context.compact({ askConfirmation: () => true, sendPrompt: () => {} }), { ok: false, reason: 'unavailable' });
});
