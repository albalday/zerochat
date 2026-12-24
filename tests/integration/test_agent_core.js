const test = require('node:test');
const assert = require('node:assert/strict');

const AgentCore = require('../../js/agent-core.js');
const ConfigStore = require('../../js/config-store.js');
const { createCardView } = require('../helpers/turn-view.js');

const { Tool, ToolRegistry, ToolExecutor, AgentRuntime } = AgentCore;
const makeTool = ({ name, description, parameters, ...options }) => new Tool({ definition: { name, description, parameters }, ...options });
const call = (name, args = {}) => ({ id: `call_${name}`, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });

test('AgentCore - ToolRegistry resuelve nativas/alias y conserva mayúsculas en MCP', () => {
  const registry = new ToolRegistry();

  for (const name of ['execute_javascript', 'search_web', 'fetch_web_page', 'render_chart']) {
    assert.equal(registry.getTool(name).name, name);
  }
  assert.equal(registry.getTool('executejs').name, 'execute_javascript');
  assert.equal(registry.getTool('run_js').name, 'execute_javascript');
  assert.equal(registry.getTool('eval_javascript').name, 'execute_javascript');
  assert.equal(registry.getTool('searchweb').name, 'search_web');
  assert.equal(registry.getTool('duckduckgo').name, 'search_web');
  assert.equal(registry.getTool('Search-Web').name, 'search_web');
  assert.equal(registry.getTool('fetchwebpage').name, 'fetch_web_page');
  assert.equal(registry.getTool('download_doc').name, 'fetch_web_page');
  assert.equal(registry.getTool('downloadpdf').name, 'fetch_web_page');
  assert.equal(registry.getTool('renderchart').name, 'render_chart');
  assert.equal(registry.getTool('unknown_tool'), null);

  const jsDef = registry.getActiveDefinitions(ConfigStore.normalize({})).find(d => d.function.name === 'execute_javascript');
  assert.equal(jsDef.type, 'function');
  assert.ok(jsDef.function.parameters.required.includes('code'));

  const upper = makeTool({ name: 'composio_SEARCH', category: 'mcp', execute: async () => ({}) });
  const lower = makeTool({ name: 'composio_search', category: 'mcp', execute: async () => ({}) });
  registry.registerTool(upper);
  registry.registerTool(lower);
  assert.equal(registry.getTool('composio_SEARCH'), upper);
  assert.equal(registry.getTool('composio_search'), lower);
  assert.equal(registry.getTool('COMPOSIO_SEARCH'), null);
  registry.unregisterTool('composio_SEARCH');
  assert.equal(registry.getTool('composio_SEARCH'), null);
  assert.equal(registry.getTool('composio_search'), lower);
});

test('AgentCore - ToolExecutor valida autorización, errores, argumentos y cancelación antes de ejecutar', async () => {
  let executed = false;
  const registry = new ToolRegistry();
  registry.registerTool(makeTool({ name: 'mcp_blocked_run', category: 'mcp', execute: async () => ({ requiresAuthorization: true, challengeId: 'ch-1' }) }));
  registry.registerTool(makeTool({ name: 'failing_tool', execute: async () => { throw new Error('Fallo crítico simulado'); } }));
  registry.registerTool(makeTool({ name: 'guarded_tool', execute: async () => { executed = true; return { success: true }; } }));
  const executor = new ToolExecutor(registry);

  const authRes = await executor.executeToolCall(call('mcp_blocked_run'));
  assert.equal(authRes.success, false);
  assert.match(authRes.error, /explicit user authorization/i);

  const failRes = await executor.executeToolCall(call('failing_tool'));
  assert.equal(failRes.success, false);
  assert.equal(failRes.error, 'Fallo crítico simulado');
  assert.ok(failRes.executionTimeMs >= 0);

  const notFoundRes = await executor.executeToolCall(call('non_existent_tool'));
  assert.equal(notFoundRes.success, false);
  assert.match(notFoundRes.error, /not registered/);

  const badArgs = await executor.executeToolCall(call('guarded_tool', 'code = "alert(1)'));
  assert.equal(executed, false);
  assert.equal(badArgs.success, false);
  assert.match(badArgs.error, /Invalid tool arguments/);

  const controller = new AbortController();
  controller.abort();
  const aborted = await executor.executeToolCall(call('guarded_tool'), { signal: controller.signal });
  assert.equal(executed, false);
  assert.equal(aborted.success, false);
  assert.match(aborted.error, /cancelled/i);

  assert.equal(executor.parseArguments('url: "https://example.com"'), null);
  assert.equal(executor.parseArguments('[1, 2]'), null);
  assert.equal(executor.parseArguments('"texto"'), null);
  assert.deepEqual(executor.parseArguments(''), {});
  assert.deepEqual(executor.parseArguments('{"a":1}'), { a: 1 });
});

test('AgentCore - dispatchToolCall y executeToolBatch respetan contratos toModel/toMarkdown, isError y errores previos', async () => {
  const commandText = JSON.stringify({ success: false, status: 'timeout', job_id: 3, output: 'Arrancando ComfyUI...', note: 'Killed after 30 s. Re-run it with background=true.' });
  const registry = new ToolRegistry();
  registry.registerTool(makeTool({
    name: 'delegated_result',
    execute: async () => ({ success: true, payload: 42 }),
    result: { toModel: (_args, result) => `model:${result.payload}`, toMarkdown: (_args, result) => `> export:${result.payload}` }
  }));
  registry.registerTool(makeTool({ name: 'default_result', execute: async () => ({ success: true, value: 'x' }) }));
  registry.registerTool(makeTool({
    name: 'run_command',
    category: 'mcp',
    execute: async () => ({ success: false, isError: true, content: commandText }),
    result: { toModel: (_args, result) => result.content }
  }));
  registry.registerTool(makeTool({
    name: 'mcp_screenshot',
    category: 'mcp',
    execute: async () => ({ success: true, content: 'Captured.', image_base64: 'iVBORw0KGgo=', mime_type: 'image/png', url: 'https://example.com' }),
    result: { toModel: (_args, result) => result.content }
  }));
  registry.registerTool(makeTool({
    name: 'mcp_screenshot_dataurl',
    category: 'mcp',
    execute: async () => ({ success: true, content: 'Captured.', image_base64: 'data:image/jpeg;base64,/9j/4AAQ', mime_type: 'image/jpeg', action: 'capture' }),
    result: { toModel: (_args, result) => result.content }
  }));
  const executor = new ToolExecutor(registry);

  const custom = await executor.dispatchToolCall(call('delegated_result'));
  assert.equal(custom.resultText, 'model:42');
  assert.equal(custom.markdownBlock, '> export:42');

  const fallback = await executor.dispatchToolCall(call('default_result'));
  assert.equal(fallback.resultText, '{"success":true,"value":"x"}');
  assert.match(fallback.markdownBlock, /\*\*default_result\*\*/);

  const logs = [];
  const invalidRes = await executor.dispatchToolCall(call('delegated_result', '{"a":1}{"b":2}'), { onLog: (_t, text) => logs.push(text) });
  assert.match(invalidRes.resultText, /^Invalid tool arguments/);
  assert.ok(logs.some(text => text.includes('{"a":1}{"b":2}')));

  const runtime = new AgentRuntime({ registry, executor });
  const batch = (toolCalls) => runtime.executeToolBatch(toolCalls, {
    trackToolBatch: runtime.createLoopGuard(),
    stepIndex: 0,
    toolContext: {},
    signal: new AbortController().signal,
    dispatchToolCall: (toolCall, context) => runtime.executor.dispatchToolCall(toolCall, context),
    offeredTools: new Set(registry.listTools().map(tool => tool.name)),
    createMessageId: () => 'msg',
    callbacks: {}
  });
  const { toolMessages } = await batch([call('run_command', { command: './myui run bego-plata' })]);
  assert.equal(toolMessages[0].content, commandText);
  const { toolMessages: shots } = await batch([call('mcp_screenshot'), call('mcp_screenshot_dataurl')]);
  assert.deepEqual(shots[0].images, [{
    dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    mimeType: 'image/png',
    action: 'screenshot',
    url: 'https://example.com'
  }]);
  assert.deepEqual(shots[1].images, [{
    dataUrl: 'data:image/jpeg;base64,/9j/4AAQ',
    mimeType: 'image/jpeg',
    action: 'capture',
    url: undefined
  }]);
  const { toolMessages: missing } = await batch([call('no_existe')]);
  assert.deepEqual(JSON.parse(missing[0].content), { success: false, error: "Tool 'no_existe' is not registered." });
});

test('AgentCore - la detección de bucles ignora el orden de las claves pero no el de las llamadas', () => {
  const agent = AgentCore.runtime;
  const tc1 = { function: { name: 'search_web', arguments: '{"query":"ceuta"}' } };
  const tcDiff = { function: { name: 'search_web', arguments: '{"query":"melilla"}' } };
  const tcOrdered = { function: { name: 'search_web', arguments: '{"query":"ceuta","filters":{"language":"es","year":2026}}' } };
  const tcReordered = { function: { name: 'search_web', arguments: '{"filters":{"year":2026,"language":"es"},"query":"ceuta"}' } };

  assert.equal(agent.getToolCallFingerprint(tc1), agent.getToolCallFingerprint({ function: { ...tc1.function } }));
  assert.notEqual(agent.getToolCallFingerprint(tc1), agent.getToolCallFingerprint(tcDiff));
  assert.equal(agent.getToolCallFingerprint(tcOrdered), agent.getToolCallFingerprint(tcReordered));
  assert.notEqual(agent.getToolBatchFingerprint([tc1, tcDiff]), agent.getToolBatchFingerprint([tcDiff, tc1]));
});

test('AgentCore - las definiciones y la guía del prompt siguen los interruptores y la disponibilidad', () => {
  const registry = new ToolRegistry();
  const config = enabledTools => ConfigStore.normalize({ enabledTools });

  const names = registry.getActiveDefinitions(config({ search_web: false })).map(d => d.function.name);
  assert.ok(names.includes('execute_javascript'));
  assert.ok(names.includes('fetch_web_page'));
  assert.ok(!names.includes('search_web'));
  // Las de conocimiento no tienen interruptor: dependen de que haya ramas activas, la del navegador o, con conexión,
  // alguna del servidor (entonces las mismas herramientas nativas las consultan).
  const knowledgeNames = ['knowledge_search', 'knowledge_documents', 'knowledge_read', 'knowledge_image'];
  const knowledgeOffered = cfg => knowledgeNames.filter(name => registry.getActiveDefinitions(cfg).some(d => d.function.name === name));
  assert.deepEqual(knowledgeOffered(config({})), []);
  assert.deepEqual(knowledgeOffered(ConfigStore.normalize({ localRagActive: true })), knowledgeNames);
  const { manager } = require('../../js/mcp.js');
  const previousIsConnected = manager.isConnected;
  const serverOnly = ConfigStore.normalize({
    serverRagBranchIds: ['manuales'],
    serverRagBranches: [{ id: 'manuales', name: 'Manuales', language: 'spanish', description: '' }]
  });
  try {
    manager.isConnected = () => true;
    assert.deepEqual(knowledgeOffered(serverOnly), knowledgeNames);
    manager.isConnected = () => false;
    assert.deepEqual(knowledgeOffered(serverOnly), []);
  } finally {
    manager.isConnected = previousIsConnected;
  }

  // Las herramientas de Playwright y sus locales solo con Playwright entre los servicios MCP del proyecto.
  registry.registerTool(makeTool({ name: 'browser_fill_secret', category: 'mcp', settings: { showInSettings: true }, metadata: { mcpServerId: 'mcp_proxy' }, execute: async () => '' }));
  registry.registerTool(makeTool({ name: 'browser_session', category: 'mcp', settings: { showInSettings: true }, metadata: { mcpServerId: 'mcp_proxy' }, execute: async () => '' }));
  registry.registerTool(makeTool({ name: 'playwright_browser_click', category: 'mcp', settings: { showInSettings: true }, metadata: { mcpServerId: 'playwright' }, execute: async () => '' }));
  const browserTools = (mcpServers, enabledTools = {}) => registry.getActiveDefinitions(ConfigStore.normalize({ mcpServers, enabledTools }))
    .map(d => d.function.name).filter(name => ['browser_fill_secret', 'browser_session', 'playwright_browser_click'].includes(name));
  assert.deepEqual(browserTools(['playwright']), ['browser_fill_secret', 'browser_session', 'playwright_browser_click']);
  assert.deepEqual(browserTools(['playwright'], { browser_fill_secret: false }), ['browser_session', 'playwright_browser_click'],
    'enabledTools puede quitar herramientas concretas de Playwright sin apagar el navegador');
  assert.deepEqual(browserTools(['mail']), []);

  // enabledTools también desactiva herramientas sin interruptor en Ajustes (p. ej. RAG o del controlador).
  const ragOff = registry.getActiveDefinitions(ConfigStore.normalize({ localRagActive: true, enabledTools: { knowledge_documents: false } })).map(d => d.function.name);
  assert.ok(!ragOff.includes('knowledge_documents') && ragOff.includes('knowledge_search'));
});

test('AgentCore - una herramienta MCP activa sustituye a las nativas que declara en replaces, y al apagarse vuelven', () => {
  const registry = new ToolRegistry();
  const config = enabledTools => ConfigStore.normalize({ enabledTools });
  const mcpTool = (name, replaces, defaultEnabled = true) => makeTool({
    name, category: 'mcp', settings: { showInSettings: true, defaultEnabled }, metadata: { mcpServerId: 'brave', replaces }, execute: async () => ''
  });
  registry.registerTool(mcpTool('brave_brave_web_search', ['search_web', 'knowledge_search']));
  // Empieza apagada por su service.json: mientras no se encienda no sustituye a nadie.
  registry.registerTool(mcpTool('brave_brave_news_search', ['fetch_web_page'], false));
  const active = enabledTools => registry.getActiveDefinitions(config(enabledTools)).map(d => d.function.name);
  const web = enabledTools => active(enabledTools).filter(name => ['search_web', 'brave_brave_web_search', 'fetch_web_page', 'brave_brave_news_search'].includes(name));

  assert.deepEqual(web({}), ['fetch_web_page', 'brave_brave_web_search']);
  assert.equal(registry.replacementOf(registry.getTool('search_web'), config({})).name, 'brave_brave_web_search');
  // Una herramienta sin interruptor en Ajustes (las de la base de conocimiento) no se puede sustituir.
  assert.equal(registry.replacementOf(registry.getTool('knowledge_search'), config({})), null);
  // Apagar la MCP en Ajustes devuelve la nativa; encender la que empezaba apagada la activa con su sustitución.
  assert.deepEqual(web({ brave_brave_web_search: false }), ['search_web', 'fetch_web_page']);
  assert.deepEqual(web({ brave_brave_news_search: true }), ['brave_brave_web_search', 'brave_brave_news_search']);
});

test('AgentCore - cada invocación de dispatchToolCall recibe un invocationId propio en su contexto', async () => {
  const seen = [];
  AgentCore.registry.registerTool(new AgentCore.Tool({
    definition: { name: 'probe_invocation_id', description: 'Probe', parameters: { type: 'object', properties: {} } },
    execute: async (_args, context) => { seen.push(context.invocationId); return { success: true }; },
    result: { toModel: () => 'ok' }
  }));
  const toolCall = { id: 'call_probe', type: 'function', function: { name: 'probe_invocation_id', arguments: '{}' } };
  const cards = createCardView();
  await AgentCore.dispatchToolCall(toolCall, { cards });
  await AgentCore.dispatchToolCall(toolCall);
  assert.equal(seen.length, 2);
  assert.equal(cards.opened[0].invocationId, seen[0], 'La tarjeta lleva el invocationId de su ejecución');
  assert.ok(seen.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(id)));
  assert.notEqual(seen[0], seen[1]);
});
