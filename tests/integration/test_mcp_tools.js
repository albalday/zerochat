const test = require('node:test');
const assert = require('node:assert/strict');

const AgentCore = require('../../js/agent-core.js');
const MCP = require('../../js/mcp.js');
const ChatState = require('../../js/state.js');
const ToolSecurity = require('../../js/tool-security.js');

test('MCP Tools - Contrato declarativo y descubrimiento de herramientas nativas del sistema', async () => {
  const originalFetch = global.fetch;

  try {
    global.fetch = async (url, options) => {
      const body = JSON.parse(options.body || '{}');
      if (body.method === 'initialize') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2024-11-05',
              serverInfo: { name: 'ZeroChat Local Tools', version: '1.0.0' },
              capabilities: { tools: {} }
            }
          })
        };
      }
      if (body.method === 'tools/list') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'list_directory',
                  description: 'Lista archivos y carpetas de un directorio local, sin recorrer subdirectorios.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      path: { type: 'string', description: 'Ruta del directorio' }
                    }
                  }
                },
                {
                  name: 'read_file',
                  description: 'Lee el contenido de texto de un archivo local.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      path: { type: 'string', description: 'Ruta del archivo' },
                      max_bytes: { type: 'integer', description: 'Límite de bytes' }
                    },
                    required: ['path']
                  }
                },
                {
                  name: 'run_command',
                  description: 'Ejecuta un comando en la terminal local.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      command: { type: 'string', description: 'Comando shell' },
                      cwd: { type: 'string', description: 'Directorio de trabajo' },
                      timeout_seconds: { type: 'integer', description: 'Timeout en segundos' }
                    },
                    required: ['command']
                  }
                }
              ]
            }
          })
        };
      }
      return { ok: false, status: 404, text: async () => 'Not Found' };
    };

    const client = new MCP.McpClient({
      id: 'mcp_proxy',
      name: 'ZeroChat Local Tools',
      url: 'http://127.0.0.1:6388'
    });

    const provider = new MCP.McpToolProvider(client, { id: 'mcp_prov_mcp_proxy' });
    const tools = await provider.discoverTools();

    assert.equal(tools.length, 3);

    // Comprobar metadatos, alias e iconos
    const listDirTool = tools.find(t => t.metadata.originalName === 'list_directory');
    const readFileTool = tools.find(t => t.metadata.originalName === 'read_file');
    const execCmdTool = tools.find(t => t.metadata.originalName === 'run_command');

    assert.ok(listDirTool);
    assert.ok(readFileTool);
    assert.ok(execCmdTool);

    assert.match(listDirTool.metadata.iconSvg, /<svg/);
    assert.match(readFileTool.metadata.iconSvg, /<svg/);
    assert.match(execCmdTool.metadata.iconSvg, /<svg/);

    // Registrar en ToolRegistry
    const registry = new AgentCore.ToolRegistry();
    registry.registerProvider(provider);

    // 1. Con estado DESCONECTADO: no deben incluirse en getActiveDefinitions
    ChatState.set('mcp', { status: 'disconnected' });
    const defsDisconnected = registry.getActiveDefinitions(require('../../js/config-store.js').normalize({}));
    const mcpDefsDisconnected = defsDisconnected.filter(d =>
      d.function.name.includes('list_directory') ||
      d.function.name.includes('read_file') ||
      d.function.name.includes('run_command')
    );
    assert.equal(mcpDefsDisconnected.length, 0);

    // 2. Con estado CONECTADO: deben incluirse en getActiveDefinitions
    ChatState.set('mcp', { status: 'connected' });
    const defsConnected = registry.getActiveDefinitions(require('../../js/config-store.js').normalize({}));
    const mcpDefsConnected = defsConnected.filter(d =>
      d.function.name.includes('list_directory') ||
      d.function.name.includes('read_file') ||
      d.function.name.includes('run_command')
    );
    assert.equal(mcpDefsConnected.length, 3);

    // 3. Con switch desactivado para 'run_command': debe excluirse
    const defsFiltered = registry.getActiveDefinitions(require('../../js/config-store.js').normalize({
      enabledTools: {
        [execCmdTool.name]: false
      }
    }));
    const hasExec = defsFiltered.some(d => d.function.name.includes('run_command'));
    const hasRead = defsFiltered.some(d => d.function.name.includes('read_file'));
    assert.equal(hasExec, false);
    assert.equal(hasRead, true);

    // 4. Desregistro de proveedor
    registry.unregisterProvider('mcp_prov_mcp_proxy');
    assert.equal(Boolean(registry.getTool('list_directory')), false);
    assert.equal(Boolean(registry.getTool('read_file')), false);
    assert.equal(Boolean(registry.getTool('run_command')), false);
  } finally {
    global.fetch = originalFetch;
    ChatState.set('mcp', { status: 'disconnected' });
  }
});


test('MCP Tools - run_command del servidor local envía la clave de la invocación y se detiene al abortar', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  // La primera petición con ese método, ya llegada o cuando llegue.
  const arrivals = new Map();
  const arrived = method => {
    const call = calls.find(item => item.method === method);
    return call ? Promise.resolve(call) : new Promise(resolve => arrivals.set(method, resolve));
  };
  try {
    global.fetch = async (url, options) => {
      const body = JSON.parse(options.body || '{}');
      calls.push(body);
      arrivals.get(body.method)?.(body);
      arrivals.delete(body.method);
      const reply = result => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, result }) });
      if (body.method === 'initialize') {
        return reply({ protocolVersion: '2024-11-05', serverInfo: { name: 'ZeroChat Local Server', version: '1.0.0' }, capabilities: { tools: {} } });
      }
      if (body.method === 'tools/list') {
        return reply({ tools: [
          { name: 'run_command', description: 'Run a command', inputSchema: { type: 'object', required: ['command'] } },
          { name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', required: ['path'] } },
          { name: 'browser_session', description: 'Browser session', inputSchema: { type: 'object' } }
        ] });
      }
      if (body.method === 'tools/call' && body.params.name === 'run_command') {
        // Simula un comando largo: la petición solo termina al abortarse.
        return new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
      }
      if (body.method === 'tools/call') {
        return reply({ content: [{ type: 'text', text: '{"success": true}' }], isError: false });
      }
      if (body.method === 'zerochat/jobs/stop') return reply({ status: 'stopped' });
      return { ok: false, status: 404 };
    };

    const client = new MCP.McpClient({ id: 'mcp_proxy', name: 'ZeroChat Local Server', url: 'http://127.0.0.1:6388' });
    const tools = await new MCP.McpToolProvider(client, { id: 'mcp_prov_test' }).discoverTools();
    const runTool = tools.find(t => t.name === 'run_command');
    const readTool = tools.find(t => t.name === 'read_file');

    const controller = new AbortController();
    const pending = runTool.execute({ command: 'sleep 100' }, { invocationId: 'inv-clave-1234', signal: controller.signal });
    const toolCall = await arrived('tools/call');
    assert.deepEqual(toolCall.params._meta, { zerochatJobKey: 'inv-clave-1234' }, 'Solo los navegadores llevan la conversación');
    controller.abort();
    await assert.rejects(pending, error => error.name === 'AbortError');
    const stop = await arrived('zerochat/jobs/stop');
    assert.deepEqual(stop.params, { key: 'inv-clave-1234' });

    // Las demás herramientas no llevan clave ni provocan paradas.
    calls.length = 0;
    await readTool.execute({ path: 'x' }, { invocationId: 'inv-otra-12345', signal: new AbortController().signal });
    assert.equal(calls.find(call => call.method === 'tools/call').params._meta, undefined);
    assert.equal(calls.some(call => call.method === 'zerochat/jobs/stop'), false);

    // El navegador lo usa una conversación cada vez: su llamada dice cuál.
    const previousSessions = ChatState.get('sessions');
    ChatState.set('sessions', { ...previousSessions, activeId: 'conv-navegador' });
    calls.length = 0;
    await tools.find(t => t.name === 'browser_session').execute({ name: 'wa' }, { invocationId: 'inv-nav-12345', signal: new AbortController().signal });
    ChatState.set('sessions', previousSessions);
    assert.deepEqual(calls.find(call => call.method === 'tools/call').params._meta, { zerochatConversationId: 'conv-navegador' });
  } finally {
    global.fetch = originalFetch;
  }
});

test('MCP Tools - respuesta a retos de autorización mediante executeToolCall y resolución interactiva', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  try {
    global.fetch = async (url, options) => {
      const body = JSON.parse(options.body || '{}');
      calls.push(body);
      const reply = result => ({
        ok: true,
        status: 200,
        json: async () => ({ jsonrpc: '2.0', id: body.id, result })
      });
      if (body.method === 'tools/call') {
        return reply({
          requiresAuthorization: true,
          challengeId: 'ch-challenge-99',
          toolName: 'run_command',
          serverName: 'mcp-proxy',
          arguments: { command: 'git status' },
          ruleOffer: { type: 'command', command: 'git' },
          content: [{ type: 'text', text: 'Esta herramienta requiere autorización del usuario.' }]
        });
      }
      if (body.method === 'zerochat/security/authorize') {
        return reply({
          authorized: true,
          challengeId: body.params.challengeId,
          result: {
            content: [{ type: 'text', text: 'On branch dev\nnothing to commit' }],
            isError: false
          }
        });
      }
      return { ok: false, status: 404 };
    };

    const client = new MCP.McpClient({ id: 'mcp_proxy', name: 'mcp-proxy', url: 'http://127.0.0.1:6388' });
    ToolSecurity.manager.setMcpClient(client);

    const registry = new AgentCore.ToolRegistry();
    const executor = new AgentCore.ToolExecutor(registry);
    registry.registerTool(new AgentCore.Tool({
      definition: { name: 'run_command', description: 'Run command' },
      category: 'mcp',
      metadata: { mcpServerId: 'mcp_proxy', mcpServerName: 'mcp-proxy' },
      execute: async (args, ctx) => client.callTool('run_command', args, ctx),
      result: {
        toModel: (args, res) => res.content || '',
        toMarkdown: (args, res) => res.content || ''
      }
    }));

    const authRequests = [];
    const execRes = await executor.executeToolCall({
      id: 'tc-1',
      function: {
        name: 'run_command',
        arguments: JSON.stringify({ command: 'git status' })
      }
    }, {
      requestToolAuthorization: async (toolCall, details) => {
        authRequests.push(details);
        return { decision: 'allow_always' };
      }
    });

    // Una sola pregunta: la decisión dada en el navegador resuelve también el reto del servidor.
    assert.equal(authRequests.length, 1);
    assert.equal(authRequests[0].toolName, 'run_command');

    assert.equal(execRes.success, true);
    assert.ok(execRes.result.content.includes('On branch dev'));

    const authCall = calls.find(c => c.method === 'zerochat/security/authorize');
    assert.ok(authCall);
    assert.equal(authCall.params.challengeId, 'ch-challenge-99');
    assert.equal(authCall.params.decision, 'allow_always');
  } finally {
    global.fetch = originalFetch;
    ToolSecurity.manager.setMcpClient(null);
  }
});

test('MCP Tools - «Subagentes» da las del controlador solo con el servidor local y las knowledge_* del servidor no se registran', async () => {
  const originalFetch = global.fetch;
  const previousMcp = ChatState.get('mcp');
  const calls = [];
  const reply = result => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: calls.at(-1).id, result }) });
  try {
    global.fetch = async (_url, options) => {
      const body = JSON.parse(options.body || '{}');
      calls.push(body);
      if (body.method === 'tools/list') {
        return reply({ tools: [
          { name: 'read_file', description: 'Read', inputSchema: { type: 'object', properties: {} } },
          { name: 'check_agents', description: 'Agents', inputSchema: { type: 'object', properties: {} }, metadata: { controller: true } },
          { name: 'knowledge_search', description: 'Search', inputSchema: { type: 'object', properties: {} }, metadata: { knowledge: true } }
        ] });
      }
      return reply({ content: [{ type: 'text', text: '{"success": true}' }], isError: false });
    };
    const ChatConfig = require('../../js/config-store.js');
    const client = new MCP.McpClient({ id: 'mcp_proxy', name: 'ZeroChat Local Server', url: 'http://127.0.0.1:6388' });
    const tools = await new MCP.McpToolProvider(client, { id: 'mcp_prov_test' }).discoverTools();
    const readFile = tools.find(tool => tool.name === 'read_file');
    const checkAgents = tools.find(tool => tool.name === 'check_agents');
    // Las nativas knowledge_* son su único dueño en ToolRegistry: consultan las del servidor por tools/call.
    assert.equal(tools.some(tool => tool.name === 'knowledge_search'), false);
    const enabled = config => [readFile, checkAgents].map(tool => AgentCore.registry.isToolEnabledNow(tool, config));
    const on = ChatConfig.normalize({ subagents: true });
    const off = ChatConfig.normalize({ subagents: false, enabledTools: { check_agents: true } });

    assert.equal(checkAgents.settings.showInSettings, false, 'Sin interruptor en Ajustes: lo enciende «Subagentes»');
    ChatState.set('mcp', { status: 'connected', serverInfo: { cwd: '/home/user/proj' } });
    assert.deepEqual(enabled(on), [true, true], 'Con servidor local, agentes del controlador');
    assert.deepEqual(enabled(off), [true, false], 'Apagado, ni un enabledTools guardado las enciende');
    ChatState.set('mcp', { status: 'disconnected' });
    assert.deepEqual(enabled(on), [false, false], 'Sin servidor local, nada');
  } finally {
    global.fetch = originalFetch;
    ChatState.set('mcp', previousMcp);
  }
});

test('McpToolProvider - encadena tramos <= 240 s en check_command y check_agents hasta 1800 s', async () => {
  const MCP = require('../../js/mcp.js');
  const originalFetch = global.fetch;
  const waitedChunks = [];
  const replies = [];
  let callIndex = 0;
  const reply = (id, result) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result }) });
  try {
    global.fetch = async (_url, options) => {
      const body = JSON.parse(options.body || '{}');
      if (body.method === 'tools/list') {
        return reply(body.id, { tools: [
          { name: 'check_command', description: 'Check', inputSchema: { type: 'object', properties: {} } },
          { name: 'check_agents', description: 'Agents', inputSchema: { type: 'object', properties: {} }, metadata: { controller: true } }
        ] });
      }
      waitedChunks.push({ name: body.params.name, wait: body.params.arguments.wait_seconds });
      const payload = replies[Math.min(callIndex++, replies.length - 1)];
      return reply(body.id, { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false });
    };
    const client = new MCP.McpClient({ id: 'mcp_proxy', name: 'ZeroChat Local Server', url: 'http://127.0.0.1:6388' });
    const tools = await new MCP.McpToolProvider(client, { id: 'mcp_prov_test' }).discoverTools();
    const checkCommand = tools.find(tool => tool.name === 'check_command');
    const checkAgents = tools.find(tool => tool.name === 'check_agents');
    const signal = new AbortController().signal;

    // check_command: pide 600 s (3 tramos: 240, 240, 120), acumula salida y tiempo y corta si termina antes.
    replies.push(
      { success: true, status: 'running', new_output: 'a\n', returned_because: 'wait_elapsed', waited_s: 240 },
      { success: true, status: 'running', new_output: 'b\n', returned_because: 'wait_elapsed', waited_s: 240 },
      { success: true, status: 'exited', exit_code: 0, new_output: 'c\n', returned_because: 'command_finished', waited_s: 12.5 }
    );
    const cmdRes = await checkCommand.execute({ job_id: 1, wait_seconds: 600 }, { signal, invocationId: 'inv1' });
    const cmdJson = JSON.parse(cmdRes.content);
    assert.deepEqual(waitedChunks, [
      { name: 'check_command', wait: 240 },
      { name: 'check_command', wait: 240 },
      { name: 'check_command', wait: 120 }
    ]);
    assert.equal(cmdJson.new_output, 'a\nb\nc\n');
    assert.equal(cmdJson.waited_s, 492.5);
    assert.equal(cmdJson.returned_because, 'command_finished');

    // check_agents: recorta a 1800 s (7 × 240 + 120 = 8 tramos) y devuelve el último estado con waited_s acumulado.
    waitedChunks.length = 0;
    replies.length = 0;
    callIndex = 0;
    replies.push({ success: true, agents: [{ conversation_id: 'c1', status: 'running' }], returned_because: 'wait_elapsed', waited_s: 100 });
    const agRes = await checkAgents.execute({ wait_seconds: 5000 }, { signal, invocationId: 'inv2' });
    const agJson = JSON.parse(agRes.content);
    assert.deepEqual(waitedChunks.map(item => item.wait), [240, 240, 240, 240, 240, 240, 240, 120]);
    assert.equal(agJson.waited_s, 800);
    assert.equal(agJson.returned_because, 'wait_elapsed');
  } finally {
    global.fetch = originalFetch;
  }
});
