const test = require('node:test');
const assert = require('node:assert/strict');

// Cargar módulos
const AgentCore = require('../../js/agent-core.js');
const MCP = require('../../js/mcp.js');
const ChatState = require('../../js/state.js');
const { mockFetch, rpcResult } = require('../helpers/network-mock.js');

test('MCP - Descubrimiento, invocación, errores JSON-RPC y cabeceras del cliente', async t => {
  mockFetch(t, async (_url, options) => {
      const body = JSON.parse(options.body || '{}');
      if (body.method === 'initialize') {
        return rpcResult(body, () => ({
          protocolVersion: '2024-11-05',
          serverInfo: { name: 'Weather MCP Server', version: '1.2.0' },
          capabilities: { tools: {} }
        }));
      }
      if (body.method === 'tools/list') {
        return rpcResult(body, () => ({
          tools: [
            {
              name: 'weatherz5fzserver_get_weather_forecast',
              description: 'Obtiene el pronóstico del tiempo para una ciudad.',
              metadata: { mcpServerId: 'weather_server', originalName: 'get_weather_forecast' },
              inputSchema: {
                type: 'object',
                properties: {
                  city: { type: 'string', description: 'Nombre de la ciudad' },
                  days: { type: 'number', description: 'Días de previsión' }
                },
                required: ['city']
              }
            }
          ]
        }));
      }
      if (body.method === 'tools/call') {
        if (body.params.arguments?.invalid) {
          return rpcResult(body, () => ({
            content: [{ type: 'text', text: 'Parámetro inválido proporcionado' }],
            isError: true
          }));
        }
        assert.equal(body.params.name, 'calculate_math');
        assert.equal(body.params.arguments.expression, '40 + 2');
        return rpcResult(body, () => ({
          content: [{ type: 'text', text: 'Resultado: 42' }],
          isError: false
        }));
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32601, message: 'Method not found' }
        })
      };
    });

    const client = new MCP.McpClient({
      id: 'weather_server',
      name: 'Weather MCP Server',
      url: 'https://mcp.weather.local/rpc',
      headers: { Authorization: 'Bearer test-secret-token' },
      token: 'session'
    });
    assert.equal(client.buildHeaders().Authorization, 'Bearer test-secret-token');
    assert.equal(client.buildHeaders()['X-ZeroChat-Token'], 'session');

    const provider = new MCP.McpToolProvider(client, { id: 'mcp_prov_test' });
    const tools = await provider.discoverTools();
    assert.equal(tools.length, 1);
    const weatherTool = tools[0];
    assert.equal(weatherTool.category, 'mcp');
    assert.ok(weatherTool.name.includes('weatherz5fzserver_get_weather_forecast'));
    assert.deepEqual(weatherTool.aliases, []);
    assert.equal(weatherTool.metadata.mcpServerName, 'weather_server');
    assert.equal(weatherTool.metadata.originalName, 'get_weather_forecast');
    assert.ok(weatherTool.parameters.required.includes('city'));

    const registry = new AgentCore.ToolRegistry();
    registry.registerProvider(provider);
    assert.equal(Boolean(registry.getTool('get_weather_forecast')), false);
    assert.ok(registry.getTool('weatherz5fzserver_get_weather_forecast'));
    const defs = registry.getActiveDefinitions(require('../../js/config-store.js').normalize({}));
    assert.ok(defs.find(d => d.function.name.includes('get_weather_forecast')));

    const res = await client.callTool('calculate_math', { expression: '40 + 2' });
    assert.equal(res.success, true);
    assert.equal(res.isError, false);
    assert.equal(res.content, 'Resultado: 42');

    await assert.rejects(() => client.request('non_existent_method'), /MCP error \(-32601\): Method not found/);
    const callRes = await client.callTool('some_tool', { invalid: true });
    assert.equal(callRes.success, false);
    assert.equal(callRes.isError, true);
    assert.ok(callRes.content.includes('Parámetro inválido'));
});

test('MCP - Cancelación con AbortSignal, truncado de salida y capturas Base64 como evidencia visual', async t => {
  const screenshotBase64 = 'A'.repeat(70000);
  const client = new MCP.McpClient({
      id: 'local_server',
      name: 'ZeroChat Local Server',
      url: 'https://mcp.local/rpc'
    });

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => client.request('tools/list', {}, { signal: controller.signal }),
      /(aborted|cancel)/i
    );

    mockFetch(t, async (_url, options) => {
      const body = JSON.parse(options.body || '{}');
      const text = body.params?.name === 'read_file'
        ? JSON.stringify({ success: true, path: '/repo/shot.png', mime_type: 'image/png', image_base64: screenshotBase64 })
        : 'X'.repeat(70000);
      return rpcResult(body, () => ({ content: [{ type: 'text', text }], isError: false }));
    });

    const hugeRes = await client.callTool('large_dump', {});
    assert.equal(hugeRes.success, true);
    assert.ok(hugeRes.content.length <= 60100);
    assert.ok(hugeRes.content.includes('[... MCP content truncated due to size limit ...]') || hugeRes.content.includes('[... Contenido MCP truncado por límite de tamaño ...]'));

    const response = await client.callTool('read_file', { path: 'shot.png' });
    assert.equal(response.image_base64, screenshotBase64);
    assert.equal(response.mime_type, 'image/png');
    assert.ok(response.content.includes('attached as visual evidence'));
    assert.equal(response.content.includes(screenshotBase64), false);
    assert.equal(response.content.includes('[... MCP content truncated due to size limit ...]'), false);
});

test('MCP - probeConnection, degradación por salud fallida y conexión silenciosa del arranque', async t => {
  const previousState = ChatState.get('mcp');
  t.after(async () => {
    MCP.manager.setLiveStateWatch(false);
    await MCP.manager.disconnect();
    ChatState.set('mcp', previousState);
  });

  const emptyRes = await MCP.probeConnection('');
  assert.equal(emptyRes.success, false);
  assert.match(emptyRes.error, /Invalid or empty URL/);

  mockFetch(t, async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:6388'); });
  const failRes = await MCP.probeConnection('http://127.0.0.1:6388', { timeoutMs: 500 });
  assert.equal(failRes.success, false);
  assert.match(failRes.error, /Cannot reach the local server/);

  const manager = new MCP.McpManager();
  manager.client = new MCP.McpClient({ url: 'http://127.0.0.1:6388', timeoutMs: 500 });
  ChatState.set('mcp', { ...previousState, status: 'connected', endpoint: 'http://127.0.0.1:6388', tools: [{ id: 'mcp_test_tool' }] });
  manager.target = { url: 'http://127.0.0.1:6388', proxyKey: null };
  await manager.sendHeartbeat();
  assert.equal(ChatState.get('mcp').status, 'error');
  assert.equal(ChatState.get('mcp').tools.length, 0);

  const resInactive = await MCP.manager.connect({ url: 'http://127.0.0.1:6388', timeoutMs: 500, silentOnFailure: true });
  assert.equal(resInactive.available, false);
  assert.equal(resInactive.success, false);

  mockFetch(t, async (_url, options = {}) => {
    if (options.method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', error: { code: -32601, message: 'initialize unavailable' } }) };
    }
    return { ok: false, status: 503, text: async () => 'Service unavailable' };
  });
  assert.equal((await MCP.probeConnection('http://127.0.0.1:6388', { timeoutMs: 500 })).success, false);

  mockFetch(t, async (_url, options) => {
    const body = JSON.parse(options?.body || '{}');
    if (body.method === 'initialize') {
      return rpcResult(body, () => ({
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'mcp-proxy-auto', version: '1.0.0' },
        capabilities: { tools: {} }
      }));
    }
    if (body.method === 'tools/list') {
      return rpcResult(body, () => ({
        tools: [{ name: 'auto_tool', description: 'Herramienta de prueba autoconectada', inputSchema: { type: 'object', properties: {} } }]
      }));
    }
    return { ok: false, status: 404, text: async () => 'Not Found' };
  });

  const probeOk = await MCP.probeConnection('http://127.0.0.1:6388', { timeoutMs: 1000 });
  assert.equal(probeOk.success, true);
  assert.equal(probeOk.serverInfo.name, 'mcp-proxy-auto');

  const resActive = await MCP.manager.connect({ url: 'http://127.0.0.1:6388', timeoutMs: 1000, silentOnFailure: true });
  assert.equal(resActive.success, true);
  assert.equal(resActive.tools.length, 1);
  assert.equal(resActive.tools[0].metadata.originalName, 'auto_tool');
});

test('MCP - publicToolName, aislamiento de herramientas homónimas y validación de nombres', async () => {
  // test_mcp_services.py comprueba la misma tabla contra public_tool_name de Python.
  for (const { server, tool, expected } of require('../fixtures/mcp/public-tool-names.json')) {
    let name = null;
    try { name = MCP.publicToolName(server, tool); } catch (_) {}
    assert.equal(name, expected, `${server}/${tool}`);
  }

  for (const names of [[null], [''], ['x'.repeat(65)], ['read_file', 'read_file']]) {
    const badProvider = new MCP.McpToolProvider({ id: 'mcp_proxy', initialize: async () => ({ success: true }),
      listTools: async () => names.map(name => ({ name })) }, { id: 'mcp_prov_test' });
    await assert.rejects(badProvider.discoverTools(), /Invalid MCP|exceeds|Duplicate/);
  }

  const Security = require('../../js/tool-security.js');
  const servers = {
    browser_service: ['browser_navigate', 'read_file'],
    second: ['browser_navigate', 'read_file'],
    'a-b': ['read_file'], a_b: ['read_file'],
    a: ['b_read_file'], A: ['read_file'], az: ['read_file'],
    _: ['x'], z5fz: ['x'], Z: ['zip', 'z7az'],
    edge: ['read_file', 'readfile', 'Read_file', 'read-file', 'ñ'],
    composio: ['COMPOSIO_SEARCH_TOOLS']
  };
  const rawTools = Object.entries(servers).flatMap(([server, names]) => names.map(originalName => ({
    name: MCP.publicToolName(server, originalName), metadata: { mcpServerId: server, originalName }
  })));
  const provider = new MCP.McpToolProvider({
    id: 'mcp_external', name: 'External host', initialize: async () => ({ success: true }),
    listTools: async () => rawTools,
    callTool: async (name, args) => {
      const { metadata } = rawTools.find(tool => tool.name === name);
      return { server: metadata.mcpServerId, name: metadata.originalName, arguments: args };
    }
  }, { id: 'mcp_prov_test' });
  const tools = await provider.discoverTools();
  assert.equal(new Set(tools.map(t => t.name)).size, tools.length);
  assert.equal(tools[0].name, 'browserz5fzservice_browser_navigate');
  assert.ok(tools.some(tool => tool.name === 'composio_COMPOSIO_SEARCH_TOOLS'));
  const registry = new AgentCore.ToolRegistry();
  registry.registerProvider(provider);
  for (const tool of tools) {
    const result = await registry.getTool(tool.name).execute({ value: 42 }, {});
    assert.equal(result.server, tool.metadata.mcpServerId);
    assert.equal(result.name, tool.metadata.originalName);
    assert.deepEqual(result.arguments, { value: 42 });
  }
  assert.equal(registry.getTool('read_file'), null);
  assert.equal(registry.getTool('mcpbrowserservicebrowsernavigate'), null);
  assert.equal(registry.getTool('mcp__browser_service__browser_navigate'), null);

  const restored = new Security.ToolSecurityManager();
  restored.applyPolicies({ tools: { [tools[0].name]: { policy: 'allow', originalName: 'browser_navigate' } } });
  assert.equal(restored.getToolPolicy(tools[0].name), 'allow');
  assert.equal(restored.getToolPolicy(tools[2].name), null);
  assert.equal(restored.getToolPolicy('browser_navigate'), null);
  assert.equal(restored.getToolPolicy('read_file'), null);
  rawTools[0] = { ...rawTools[0], name: 'wrong_browser_navigate' };
  await assert.rejects(provider.discoverTools(), /Invalid external MCP public name/);
});

test('MCP - autorización externa muestra el servicio de origen y conserva permisos separados', async () => {
  const Security = require('../../js/tool-security.js');
  const provider = new MCP.McpToolProvider({
    id: 'mcp_external', name: 'ZeroChat External MCP Host',
    initialize: async () => ({ success: true }),
    listTools: async () => [
      ['composio', 'COMPOSIO_SEARCH_TOOLS'],
      ['composio', 'COMPOSIO_MULTI_EXECUTE_TOOL'],
      ['playwright', 'browser_navigate']
    ].map(([server, name]) => ({
      name: `${server}_${name}`,
      description: name === 'browser_navigate' ? 'Navigate to a URL' : undefined,
      metadata: { mcpServerId: server, originalName: name }
    }))
  }, { id: 'mcp_prov_test' });
  const [search, execute, browser] = await provider.discoverTools();
  const manager = new Security.ToolSecurityManager();
  const mockClient = {
    async request(method, patch) {
      const tools = { ...(mockClient.state.tools || {}) };
      if (patch.tools) {
        Object.entries(patch.tools).forEach(([k, v]) => { if (v === null) delete tools[k]; else tools[k] = v; });
      }
      const servers = { ...(mockClient.state.servers || {}) };
      if (patch.servers) {
        Object.entries(patch.servers).forEach(([k, v]) => { if (v === null) delete servers[k]; else servers[k] = v; });
      }
      mockClient.state = { ...mockClient.state, ...patch, tools, servers };
      return { policies: mockClient.state };
    },
    state: {}
  };
  manager.setMcpClient(mockClient);
  for (const tool of [search, execute, browser]) {
    assert.equal(tool.description, tool === browser ? 'Navigate to a URL' : tool.metadata.originalName);
    assert.ok(tool.toMarkdown({}, {}).includes(tool.metadata.mcpServerId));
    assert.ok(!tool.toMarkdown({}, {}).includes('ZeroChat External MCP Host'));
  }
  await manager.setToolPolicy(search.name, 'allow');
  assert.equal(manager.getToolPolicy(search.name), 'allow');
  assert.equal(manager.getToolPolicy(execute.name), null);
  await manager.setServerPolicy('composio', 'allow', { serverName: 'composio' });
  assert.equal(manager.listAuthorizedServers()[0].serverName, 'composio');
  assert.equal(manager.getServerPolicy('composio'), 'allow');
  await manager.setToolPolicy(execute.name, 'deny');
  assert.equal(manager.getToolPolicy(execute.name), 'deny');
});

/** Servidor local falso: responde initialize (con `tools`, `policies` y `liveState`) y el latido; `state.server` lo apaga o cambia su token. */
function fakeLocalServer(state) {
  return async (url, options) => {
    if (state.server === 'down') throw new TypeError('Failed to fetch');
    if (state.server === 'newToken') return { ok: false, status: 401, text: async () => 'Unauthorized' };
    const body = options?.body ? JSON.parse(options.body) : {};
    const reply = result => rpcResult(body, result);
    const liveState = state.live ? {
      externalTools: [{ name: 'sqlite_query', description: 'Query SQLite', metadata: { mcpServerId: 'sqlite', originalName: 'query' } }],
      ...state.live
    } : null;
    if (body.method === 'initialize') {
      return reply({
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'zerochat' },
        capabilities: {},
        tools: [{ name: 'edit_file' }],
        policies: state.policies || { allowAll: false, directoryRules: ['RWX:/repo/**'] },
        liveState
      });
    }
    if (body.method === 'zerochat/heartbeat') {
      state.beats = (state.beats || 0) + 1;
      return reply(liveState);
    }
    return reply({});
  };
}

test('MCP - connect publica el estado vivo de initialize y registra las herramientas de los servicios externos en marcha', async t => {
  const Security = require('../../js/tool-security.js');
  const state = { server: 'up', live: { cwd: '/repo', jobs: [], exit_on_close: true, servers: [{ id: 'sqlite', status: 'running', toolCount: 1 }] } };
  const fetchMock = t.mock.method(global, 'fetch', fakeLocalServer(state));
  const manager = new MCP.McpManager();
  try {
    const connResult = await manager.connect({ url: 'http://127.0.0.1:6388', token: 'tok' });
    assert.equal(connResult.success, true);
    assert.equal(fetchMock.mock.callCount(), 1, 'Una sola petición (initialize) trae herramientas locales, externas y políticas');
    assert.deepEqual(Security.manager.getDirectoryRules(), ['RWX:/repo/**']);
    assert.equal(state.beats, undefined, 'sin esperar al latido');
    assert.equal(ChatState.get('mcp').exitOnClose, true);
    assert.deepEqual(ChatState.get('mcp').externalServers.map(server => server.id), ['sqlite']);
    assert.deepEqual(ChatState.get('mcp').externalTools.map(tool => tool.name), ['sqlite_query']);
    assert.ok(AgentCore.registry.getTool('sqlite_query'), 'sqlite_query debe estar registrada en el registry');

    // Reconectar connect no debe destruir las herramientas externas
    const reconnectResult = await manager.connect({ url: 'http://127.0.0.1:6388' });
    assert.equal(reconnectResult.success, true);
    assert.ok(AgentCore.registry.getTool('sqlite_query'), 'sqlite_query debe seguir registrada tras reconectar');

    // El latido es el método zerochat/heartbeat del servidor local.
    const beatsBefore = state.beats || 0;
    await manager.sendHeartbeat();
    assert.ok(state.beats > beatsBefore);
    await manager.disconnect();
  } finally {
    manager.setLiveStateWatch(false);
  }
});

test('MCP - connect en la carpeta general respalda su entorno y conserva la rama RAG local', async t => {
  const ChatConfig = require('../../js/config-store.js');
  const ChatStorage = require('../../js/storage.js');
  const previousMcp = ChatState.get('mcp');
  const previousConfig = ChatState.get('config');
  const previousGeneral = localStorage.getItem('zerochat_general_environment_v1');
  const previousRag = localStorage.getItem('zerochat_local_rag_selection_v1');
  const manager = new MCP.McpManager();
  t.mock.method(global, 'fetch', async (url, options) => {
    const body = options?.body ? JSON.parse(options.body) : {};
    const reply = result => rpcResult(body, result);
    if (body.method === 'initialize') {
      return reply({
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'zerochat', cwd: '/home/yo/general', noProjectDir: '/home/yo/general' },
        capabilities: {},
        tools: [],
        policies: { allowAll: false, directoryRules: [] },
        projectEnvironment: { saved: true, projectMode: false, enabledTools: {}, mcpServers: [], serverRagBranchIds: [], updatedAt: 100 },
        liveState: { cwd: '/home/yo/general', jobs: [], exit_on_close: true, servers: [] }
      });
    }
    return reply({});
  });
  try {
    ChatConfig.setLocalRagActive('', true);
    const connResult = await manager.connect({ url: 'http://127.0.0.1:6388', token: 'tok' });
    assert.equal(connResult.success, true);
    assert.equal(ChatStorage.loadGeneralEnvironment()?.projectMode, false, 'El entorno de general se respalda en el navegador');
    assert.equal(ChatConfig.getActive().localRagActive, true);
  } finally {
    manager.setLiveStateWatch(false);
    ChatState.set('mcp', previousMcp);
    ChatState.set('config', previousConfig);
    if (previousGeneral === null) localStorage.removeItem('zerochat_general_environment_v1');
    else localStorage.setItem('zerochat_general_environment_v1', previousGeneral);
    if (previousRag === null) localStorage.removeItem('zerochat_local_rag_selection_v1');
    else localStorage.setItem('zerochat_local_rag_selection_v1', previousRag);
  }
});

test('MCP - con sesión, el latido conecta cuando el servidor local arranca o vuelve tras un reinicio', async t => {
  const state = { server: 'down', live: { cwd: '/repo', jobs: [], exit_on_close: true, servers: [] } };
  t.mock.method(global, 'fetch', fakeLocalServer(state));
  const manager = new MCP.McpManager();
  try {
    // La página abre con la sesión guardada y el servidor apagado: el latido queda vigilando.
    const failed = await manager.connect({ url: 'http://127.0.0.1:6388', token: 'tok' });
    assert.equal(failed.success, false);
    assert.equal(ChatState.get('mcp').status, 'error');
    assert.notEqual(manager.liveWatchAbort, null, 'el seguimiento vigila el destino aunque la conexión falle');

    // Mientras sigue caído, el latido no cambia el estado.
    const downState = ChatState.get('mcp');
    await manager.sendHeartbeat();
    assert.deepEqual(ChatState.get('mcp'), downState);

    // El servidor arranca: el latido conecta.
    state.server = 'up';
    await manager.sendHeartbeat();
    assert.equal(ChatState.get('mcp').status, 'connected');

    // El servidor cae: el latido lo detecta y sigue en marcha.
    state.server = 'down';
    await manager.sendHeartbeat();
    assert.equal(ChatState.get('mcp').status, 'error');
    assert.equal(manager.isConnected(), false);
    assert.notEqual(manager.liveWatchAbort, null);

    // Vuelve con otro token diario: se pide identificarse en lugar de mostrar el fallo de red anterior.
    state.server = 'newToken';
    await manager.sendHeartbeat();
    assert.equal(ChatState.get('mcp').status, 'login_required');
    assert.match(ChatState.get('mcp').error, /HTTP 401/);

    // Vuelve aceptando la sesión: el siguiente latido reconecta sin recargar la página.
    state.server = 'up';
    await manager.sendHeartbeat();
    assert.equal(ChatState.get('mcp').status, 'connected');
    assert.equal(manager.isConnected(), true);

    // Desconectar a petición del usuario detiene el latido: ni la vuelta a la pestaña reconecta.
    await manager.stop();
    assert.equal(ChatState.get('mcp').status, 'disconnected');
    assert.equal(manager.liveWatchAbort, null);
    await manager.onPageVisible();
    assert.equal(ChatState.get('mcp').status, 'disconnected');
    assert.equal(manager.isConnected(), false);
  } finally {
    manager.setLiveStateWatch(false);
  }
});

test('MCP - un 401 pide identificarse y zerochat/login da el token con el que se conecta, a través del proxy si se usa', async t => {
  const requests = [];
  let validToken = 'hoy';
  t.mock.method(global, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, method: body.method, headers: options.headers, params: body.params });
    const reply = result => rpcResult(body, result);
    if (body.method === 'zerochat/login') {
      return body.params.password === 'buena'
        ? reply({ token: validToken })
        : { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, error: { code: -32001, message: 'Usuario o contraseña incorrectos.' } }) };
    }
    if (options.headers['X-ZeroChat-Token'] !== validToken) return { ok: false, status: 401, text: async () => 'Unauthorized' };
    if (body.method === 'initialize') return reply({ protocolVersion: '2024-11-05', serverInfo: { name: 'zerochat' }, capabilities: {}, liveState: { exit_on_close: false, servers: [] } });
    return reply(body.method === 'tools/list' ? { tools: [] } : {});
  });
  const manager = new MCP.McpManager();
  const url = 'https://zerochat.example';
  try {
    // Sesión de ayer: también en la conexión silenciosa del arranque se pide identificarse.
    const expired = await manager.connect({ url, proxyKey: 'clave-caddy', token: 'ayer', silentOnFailure: true });
    assert.equal(expired.success, false);
    assert.equal(ChatState.get('mcp').status, 'login_required');

    await assert.rejects(manager.login('ana', 'mala'), error => error.rpcError?.code === -32001);
    assert.equal(await manager.login('ana', 'buena'), 'hoy');
    const login = requests.filter(request => request.method === 'zerochat/login').at(-1);
    assert.equal(login.url, url);
    assert.deepEqual(login.params, { user: 'ana', password: 'buena' });

    assert.equal((await manager.connect({ url, proxyKey: 'clave-caddy', token: 'hoy' })).success, true);
    assert.equal(ChatState.get('mcp').status, 'connected');
    // Con el proxy, Authorization lleva su clave y X-ZeroChat-Proxy lo enruta; el token va en X-ZeroChat-Token.
    for (const request of requests) {
      assert.equal(request.headers['X-ZeroChat-Proxy'], '1', request.method);
      assert.equal(request.headers.Authorization, 'Bearer clave-caddy', request.method);
    }
    assert.equal(requests.at(-1).headers['X-ZeroChat-Token'], 'hoy');

    // El token caduca con la conexión abierta: el latido lo detecta y pide identificarse de nuevo.
    validToken = 'mañana';
    await manager.onPageVisible();
    assert.equal(ChatState.get('mcp').status, 'login_required');
    assert.equal(manager.isConnected(), false);

    // Sin proxy no se envía su cabecera.
    requests.length = 0;
    await manager.connect({ url: 'http://127.0.0.1:6388', token: 'mañana' });
    assert.equal(requests[0].headers['X-ZeroChat-Proxy'], undefined);
  } finally {
    manager.setLiveStateWatch(false);
    await manager.disconnect();
  }
});

test('MCP - el latido periódico y la vuelta a la pestaña funcionan igual con y sin auto-cierre', async t => {
  const state = { server: 'up', live: { cwd: '/repo', jobs: [], exit_on_close: false, servers: [] } };
  t.mock.method(global, 'fetch', fakeLocalServer(state));
  const manager = new MCP.McpManager();
  try {
    assert.equal((await manager.connect({ url: 'http://127.0.0.1:6388', token: 'tok' })).success, true);
    assert.notEqual(manager.liveWatchAbort, null, 'sin auto-cierre también hay seguimiento activo');
    // Otra pestaña cambia el directorio: se ve al volver a esta sin esperar al siguiente tick.
    state.live = { ...state.live, cwd: '/otro' };
    const beatsBefore = state.beats || 0;
    await manager.onPageVisible();
    assert.ok(state.beats > beatsBefore);
    assert.equal(ChatState.get('mcp').serverInfo.cwd, '/otro');

    // El servidor se reinicia: al volver se detecta la caída y luego reconecta.
    state.server = 'down';
    await manager.onPageVisible();
    assert.equal(ChatState.get('mcp').status, 'error');
    assert.notEqual(manager.liveWatchAbort, null);
    state.server = 'up';
    await manager.onPageVisible();
    assert.equal(ChatState.get('mcp').status, 'connected');

    // Con auto-cierre mantiene el latido en segundo plano y también relee al volver a la pestaña.
    state.live = { ...state.live, exit_on_close: true };
    await manager.connect({ url: 'http://127.0.0.1:6388' });
    assert.notEqual(manager.liveWatchAbort, null);
    const beats = state.beats || 0;
    await manager.onPageVisible();
    assert.ok(state.beats > beats);
  } finally {
    manager.setLiveStateWatch(false);
    await manager.disconnect();
  }
});

test('MCP - una lectura del latido colgada se corta al cumplirse su intervalo para no bloquear los siguientes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(global, 'fetch', (url, options) => new Promise((_, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }));
  const manager = new MCP.McpManager();
  manager.client = (new MCP.McpClient({ id: 'mcp_proxy', url: 'http://127.0.0.1:6388', token: 'tok' }));

  let settled = false;
  const read = manager.readLiveState().finally(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(4499);
  await Promise.resolve();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await assert.rejects(read, { name: 'AbortError' });
});

test('MCP - el arranque acepta el estado publicado mientras se aplica la respuesta inicial', async t => {
  const previousMcp = ChatState.get('mcp');
  const previousDocument = globalThis.document;
  t.after(() => {
    ChatState.set('mcp', previousMcp);
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });
  globalThis.document = {};
  ChatState.set('mcp', { status: 'connected', externalServers: [{ id: 'ejemplo', status: 'stopped' }] });
  const manager = new MCP.McpManager();
  t.mock.method(manager, 'request', async () => ({ servers: [{ id: 'ejemplo', status: 'starting' }] }));
  t.mock.method(manager, 'applyLiveState', async () => {
    ChatState.set('mcp', { externalServers: [{ id: 'ejemplo', status: 'running' }] });
  });
  const result = await manager.startExternalServer('ejemplo');
  assert.equal(result.servers[0].status, 'running');
});

test('MCP - el runner sigue el arranque MCP con pulsos cortos y recoge la autorización OAuth', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const manager = new MCP.McpManager();
  let pulses = 0;
  const api = t.mock.method(manager, 'request', async method => {
    if (method === 'zerochat/external/servers/start') return { servers: [{ id: 'ejemplo', status: 'installing' }] };
    const server = ++pulses === 1
      ? { id: 'ejemplo', status: 'starting', oauthUrl: 'https://example.com/oauth' }
      : { id: 'ejemplo', status: 'running' };
    return { servers: [server] };
  });
  const progress = [];
  const started = manager.startExternalServer('ejemplo', server => progress.push(server));
  for (let i = 0; i < 2; i++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(1000);
  }
  assert.equal((await started).servers[0].status, 'running');
  assert.equal(progress[1].oauthUrl, 'https://example.com/oauth');
  assert.deepEqual(api.mock.calls.map(call => call.arguments[0]), [
    'zerochat/external/servers/start', 'zerochat/heartbeat', 'zerochat/heartbeat'
  ]);
});

test('MCP - cabecera de proyecto, disponibilidad por carpeta, caída de carpeta y carrera con setProjectDirectory', async () => {
  const previousMcp = ChatState.get('mcp');
  const previousSessions = ChatState.get('sessions');
  const manager = new MCP.McpManager();
  try {
    const local = new MCP.McpClient({ id: 'mcp_proxy', url: 'http://127.0.0.1:6883' });
    const external = new MCP.McpClient({ id: 'otro', url: 'https://mcp.example.com' });
    ChatState.set('mcp', { ...previousMcp, serverInfo: null });
    assert.equal(local.buildHeaders()['X-ZeroChat-Project'], undefined, 'Sin proyecto el servidor usa el suyo por defecto');
    ChatState.set('mcp', { ...previousMcp, serverInfo: { cwd: '/home/yo/año nuevo' } });
    assert.equal(decodeURIComponent(local.buildHeaders()['X-ZeroChat-Project']), '/home/yo/año nuevo');
    assert.match(local.buildHeaders()['X-ZeroChat-Project'], /^[\x20-\x7e]+$/, 'Una cabecera HTTP solo admite ASCII');
    assert.equal(external.buildHeaders()['X-ZeroChat-Project'], undefined);

    // Disponibilidad por proyecto de la conversación activa y carpeta general
    const provider = new MCP.McpToolProvider({ id: 'mcp_proxy', name: 'ZeroChat', initialize: async () => ({ success: true }), listTools: async () => [{ name: 'read_file' }] }, { id: 'mcp_prov_test' });
    const [readFile] = await provider.discoverTools();
    ChatState.set('mcp', { ...previousMcp, status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/repo', noProjectDir: '/home/u/zerochat/general' } });
    const withProject = project => {
      ChatState.set('sessions', { activeId: 's1', list: project === undefined ? [] : [{ id: 's1', title: 'x', ...(project ? { project } : {}) }] });
      return readFile.isAvailable();
    };
    assert.equal(withProject('/repo'), true);
    assert.equal(withProject(undefined), true);
    assert.equal(withProject(''), false);
    assert.equal(withProject('/otro'), false);
    ChatState.set('mcp', { ...ChatState.get('mcp'), serverInfo: { ...ChatState.get('mcp').serverInfo, cwd: '/home/u/zerochat/general' } });
    assert.equal(withProject(''), true);
    assert.equal(MCP.projectOfDirectory('/home/u/zerochat/general'), '');
    assert.equal(MCP.directoryOfProject(''), '/home/u/zerochat/general');
    ChatState.set('mcp', { ...ChatState.get('mcp'), status: 'disconnected' });
    assert.equal(withProject('/repo'), false);

    // Si la carpeta desaparece (-32003), vuelve al proyecto por defecto y repite
    ChatState.set('mcp', { ...previousMcp, status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/repo/borrado' } });
    const calls = [];
    manager.client = ({ request: async method => {
      calls.push(method);
      if (ChatState.get('mcp').serverInfo.cwd === '/repo/borrado') throw Object.assign(new Error('gone'), { rpcError: { code: -32003 } });
      return { method };
    } });
    manager.probeTarget = async () => ({ success: true, serverInfo: { name: 'ZeroChat', cwd: '/repo/inicio' }, liveState: null });
    const lost = [];
    manager.onProjectLost = info => lost.push(info);
    const results = await Promise.all(['zerochat/conversations/list', 'zerochat/jobs/list'].map(method => manager.request(method)));
    assert.deepEqual(results.map(result => result.method), ['zerochat/conversations/list', 'zerochat/jobs/list']);
    assert.equal(calls.length, 4);
    assert.deepEqual(lost, [{ project: '/repo/borrado', fallback: '/repo/inicio' }]);
    assert.equal(ChatState.get('mcp').serverInfo.cwd, '/repo/inicio');

    // setProjectDirectory invalida un readLiveState en vuelo para que no revierta cwd
    let resolveHeartbeat;
    const heartbeatDeferred = new Promise(resolve => { resolveHeartbeat = resolve; });
    manager.client = ({
      request: async (method, params) => {
        if (method === 'zerochat/heartbeat') return heartbeatDeferred;
        if (method === 'zerochat/project/set_directory') return { cwd: params.path };
        return {};
      }
    });
    ChatState.set('mcp', { ...previousMcp, status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/repo/a' } });
    const pendingRead = manager.readLiveState();
    await manager.setProjectDirectory('/repo/b');
    assert.equal(ChatState.get('mcp').serverInfo.cwd, '/repo/b');
    resolveHeartbeat({ ok: true, cwd: '/repo/a' });
    await pendingRead;
    assert.equal(ChatState.get('mcp').serverInfo.cwd, '/repo/b');
  } finally {
    ChatState.set('mcp', previousMcp);
    ChatState.set('sessions', previousSessions);
  }
});

test('MCP - applyLiveState publica el estado vivo del servidor y solo escribe lo que cambia', async t => {
  const Security = require('../../js/tool-security.js');
  const previousState = ChatState.get('mcp');
  const manager = new MCP.McpManager();
  try {
    ChatState.set('mcp', { ...previousState, status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/repo' }, commandJobs: [], exitOnClose: false, playwright: null });
    assert.equal(MCP.playwrightInstalled(), null, 'Sin latido no se sabe si hay Playwright');

    const writes = [];
    const unsubscribe = ChatState.subscribe('mcp', value => writes.push(value));
    const jobs = [
      { id: 1, key: 'inv-a', command: 'npm run dev', status: 'running', started_at: 1000, background: true, elapsed_s: 3, last_line: 'ready in 300 ms' },
      { id: 2, command: 'npm test', status: 'exited', started_at: 2000, background: true },
      { id: 4, command: 'npm run build', status: 'running', started_at: 3000, background: false },
      { id: 'x', command: 'malo', status: 'running', background: true }
    ];
    const heartbeat = {
      ok: true,
      cwd: '/otro',
      policies: { directoryRules: ['RWX:/otro/**'] },
      jobs,
      exit_on_close: true,
      playwright: { installed: true, enginesRev: 4, installing: true }
    };
    assert.equal(await manager.applyLiveState(heartbeat), true);
    assert.equal(writes.length, 1, 'Un latido es una sola escritura');
    const mcp = ChatState.get('mcp');
    assert.deepEqual(mcp.commandJobs, [
      { id: 1, command: 'npm run dev', startedAt: 1000, lastLine: 'ready in 300 ms', background: true, key: 'inv-a', outputBytes: 0 },
      { id: 4, command: 'npm run build', startedAt: 3000, lastLine: '', background: false, key: '', outputBytes: 0 }
    ]);
    assert.equal(mcp.exitOnClose, true);
    assert.equal(mcp.serverInfo.cwd, '/otro');
    assert.deepEqual(Security.manager.getDirectoryRules(), ['RWX:/otro/**']);
    assert.deepEqual(mcp.playwright, { installed: true, enginesRev: 4, installing: true });
    // El mismo estado con otro tiempo transcurrido no vuelve a escribir.
    assert.equal(await manager.applyLiveState({ ...heartbeat, jobs: [{ ...jobs[0], elapsed_s: 13 }, ...jobs.slice(1)] }), false);
    assert.equal(writes.length, 1);

    // Un control solo trae su campo y deja el resto como estaba.
    const requests = [];
    manager.client = ({
      request: async method => {
        requests.push(method);
        return { jobs: [] };
      }
    });
    assert.equal(await manager.refreshCommandJobs(), true);
    assert.deepEqual(requests, ['zerochat/jobs/list']);
    assert.deepEqual(ChatState.get('mcp').commandJobs, []);
    assert.equal(ChatState.get('mcp').exitOnClose, true);
    // Con el servicio quitado durante la sesión, Playwright deja de estar instalado.
    assert.equal(await manager.applyLiveState({ playwright: { installed: false } }), true);
    assert.equal(MCP.playwrightInstalled(), false);
    assert.equal(await manager.applyLiveState({ playwright: {} }), false, 'Playwright sin installed no se publica');

    // Los servicios externos: solo se escriben si cambia lo que informa el servidor, y las
    // herramientas externas se registran de forma síncrona solo cuando llega externalTools y cambia.
    const mailTool = { name: 'mail_send', description: 'Send', inputSchema: { type: 'object', properties: {} }, metadata: { mcpServerId: 'mail', originalName: 'send' } };
    const servers = [{ id: 'mail', status: 'running', toolCount: 1 }, { id: 'ejemplo', status: 'stopped', toolCount: 0 }];
    assert.equal(await manager.applyLiveState({ servers, externalTools: [mailTool] }), true);
    assert.deepEqual(ChatState.get('mcp').externalServers, servers);
    assert.deepEqual(ChatState.get('mcp').externalTools.map(tool => tool.name), ['mail_send']);
    // Lo que muestra la interfaz de una acción en curso sigue mientras el servidor no cambie.
    ChatState.set('mcp', { externalServers: [servers[0], { ...servers[1], status: 'starting' }] });
    assert.equal(await manager.applyLiveState({ servers }), false);
    assert.equal(ChatState.get('mcp').externalServers[1].status, 'starting');
    // Un pulso con since_tools_rev igual (sin externalTools) no pisa ni re-consulta las herramientas registradas.
    const starting = [servers[0], { ...servers[1], status: 'starting' }];
    assert.equal(await manager.applyLiveState({ servers: starting }), true);
    assert.deepEqual(ChatState.get('mcp').externalServers, starting);
    assert.deepEqual(ChatState.get('mcp').externalTools.map(tool => tool.name), ['mail_send']);
    // El que estaba en marcha muere y el servidor envía externalTools vacío: se retiran sus herramientas.
    await manager.applyLiveState({ servers: [{ ...servers[0], status: 'error', toolCount: 0 }, starting[1]], externalTools: [] });
    assert.deepEqual(ChatState.get('mcp').externalTools, []);
    AgentCore.registry.unregisterProvider('mcp_external');
    unsubscribe?.();

    ChatState.set('mcp', { ...ChatState.get('mcp'), status: 'disconnected' });
    assert.equal(await manager.applyLiveState(heartbeat), false, 'sin conexión no se publica');
  } finally {
    ChatState.set('mcp', previousState);
  }
});

test('MCP - buildCommandNotes redacta en inglés los comandos en segundo plano terminados sin que el modelo lo viera', async () => {
  const manager = new MCP.McpManager();
  const requests = [];
  manager.client = ({
    request: async (method, params) => {
      requests.push({ method, params });
      return { reports: [
        { id: 4, command: 'npm test\necho fin', status: 'exited', exit_code: 1, elapsed_s: 192, stop_reason: null, tail: 'FAIL a.test.js\n1 failed', log_file: '/tmp/z/job-4.log' },
        { id: 6, command: 'npm run dev', status: 'stopped', exit_code: -15, elapsed_s: 30, stop_reason: 'user', tail: '', log_file: '/tmp/z/job-6.log' }
      ] };
    }
  });
  const tool = (name, data) => ({ role: 'tool', name, tool_call_id: `c${Math.random()}`, content: JSON.stringify(data) });
  const messages = [
    { role: 'user', content: 'lanza las pruebas' },
    tool('run_command', { success: true, status: 'running', job_id: 4, output: '' }),
    tool('run_command', { success: true, status: 'running', job_id: 5, output: '' }),
    tool('check_command', { success: true, status: 'exited', job_id: 5, exit_code: 0, new_output: '' }),
    tool('run_command', { success: true, status: 'running', job_id: 6, output: '' }),
    tool('read_file', { success: true, status: 'running', job_id: 7 }),
    { role: 'tool', name: 'run_command', content: 'MCP error (-32602): Argumento no permitido: cwd' }
  ];
  const note = await manager.buildCommandNotes(messages);
  assert.deepEqual(requests, [{ method: 'zerochat/jobs/report', params: { ids: [4, 6] } }]);
  assert.equal(note, [
    'Background commands that finished since your last turn:',
    '- job_id 4 `npm test` exited with code 1 after 3:12.',
    '  Last lines:',
    '    FAIL a.test.js',
    '    1 failed',
    '- job_id 6 `npm run dev` was stopped by the user after 30 s.',
    'For more output, read the log file with read_file or search_files: job_id 4: /tmp/z/job-4.log; job_id 6: /tmp/z/job-6.log.'
  ].join('\n'));

  // Sin comandos pendientes no se consulta al servidor; si falla, no hay nota.
  requests.length = 0;
  assert.equal(await manager.buildCommandNotes(messages.slice(0, 1)), '');
  assert.equal(requests.length, 0);
  manager.client = ({ request: async () => { throw new Error('offline'); } });
  assert.equal(await manager.buildCommandNotes(messages), '');
});

test('MCP - startServerRun, cancelServerRun y readLiveState', async () => {
  const previousConfig = ChatState.get('config');
  const previousMcp = ChatState.get('mcp');
  const previousSessions = ChatState.get('sessions');
  const manager = new MCP.McpManager();
  manager.target = { url: 'http://127.0.0.1:6388', proxyKey: null };
  const calls = [];
  let heartbeatResponse = {
    ok: true,
    rev: 'rev_1',
    externalToolsRev: 'tools_1',
    exit_on_close: false,
    runs: [{ conversation_id: 'conv_srv_1', run_id: 'run_srv_1', status: 'running', step_text: 'step 1' }]
  };
  manager.client = ({
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === 'zerochat/run/start') {
        return { ok: true, run_id: 'run_srv_1', conversation_id: params.conversation_id, status: 'running' };
      }
      if (method === 'zerochat/run/cancel') {
        heartbeatResponse = {
          ok: true,
          rev: 'rev_3',
          exit_on_close: false,
          runs: []
        };
        return { ok: true, cancelled: true };
      }
      if (method === 'zerochat/heartbeat') {
        return heartbeatResponse;
      }
      return {};
    }
  });

  try {
    ChatState.set('mcp', { ...previousMcp, status: 'connected', serverRuns: [] });
    ChatState.set('sessions', { activeId: 'conv_srv_1', list: [] });

    ChatState.set('config', { ...previousConfig, language: 'en' });
    // 1. startServerRun publica el estado 'running' y activa el seguimiento de latido sin temporizador de 2 s
    const started = await manager.startServerRun({
      conversationId: 'conv_srv_1',
      profile: 'Server',
      toolSecurity: { allowAll: false }
    });
    assert.equal(calls[0].params.language, 'en');
    assert.equal(started.run_id, 'run_srv_1');
    assert.deepEqual(ChatState.get('mcp').serverRuns, [
      { conversationId: 'conv_srv_1', runId: 'run_srv_1', status: 'running' }
    ]);
    assert.notEqual(manager.liveWatchAbort, null);

    // 2. readLiveState publica el progreso y la revisión del servidor.
    await manager.readLiveState();
    assert.deepEqual(calls[1], {
      method: 'zerochat/heartbeat',
      params: { log_seq: 0 }
    });
    assert.equal(ChatState.get('mcp').serverRuns[0]?.stepText, 'step 1');
    assert.equal(manager.liveStateRev, 'rev_1');

    // Al cambiar de conversación y volver, sigue manteniendo el seguimiento activo único.
    ChatState.set('sessions', { activeId: 'conv_otra', list: [] });
    await manager.readLiveState();
    assert.deepEqual(calls[2].params, { log_seq: 0, since_tools_rev: 'tools_1' });
    assert.notEqual(manager.liveWatchAbort, null);
    ChatState.set('sessions', { activeId: 'conv_srv_1', list: [] });
    await manager.readLiveState();
    assert.notEqual(manager.liveWatchAbort, null);

    // 3. Cuando la tarea pasa a needs_input y exit_on_close es true, actualiza rev y estado
    heartbeatResponse = {
      ok: true,
      rev: 'rev_2',
      exit_on_close: true,
      runs: [{ conversation_id: 'conv_srv_1', run_id: 'run_srv_1', status: 'needs_input' }]
    };
    await manager.readLiveState();
    assert.equal(ChatState.get('mcp').serverRuns[0].status, 'needs_input');
    assert.equal(manager.liveStateRev, 'rev_2');

    // 4. cancelServerRun invoca zerochat/run/cancel y relee el estado vivo
    await manager.cancelServerRun('conv_srv_1');
    assert.deepEqual(calls[5], {
      method: 'zerochat/run/cancel',
      params: { conversation_id: 'conv_srv_1' }
    });
    await manager.readLiveState();
    assert.deepEqual(ChatState.get('mcp').serverRuns, []);
    assert.equal(manager.liveStateRev, 'rev_3');
    assert.notEqual(manager.liveWatchAbort, null);
  } finally {
    ChatState.set('config', previousConfig);
    manager.setLiveStateWatch(false);
    assert.equal(manager.liveWatchAbort, null);
    ChatState.set('mcp', previousMcp);
    ChatState.set('sessions', previousSessions);
  }
});

test('MCP - deleteProjectDirectory sin carpeta de respaldo recarga la carpeta actual', async t => {
  const previousMcp = ChatState.get('mcp');
  t.after(() => ChatState.set('mcp', previousMcp));
  ChatState.set('mcp', { ...previousMcp, status: 'connected', serverInfo: { ...previousMcp.serverInfo, cwd: '/proj/a' } });
  const manager = MCP.manager;
  t.mock.method(manager, 'request', async () => ({ deleted: true, fallback: null }));
  const reloaded = t.mock.method(manager, 'setProjectDirectory', async () => ({}));
  await manager.deleteProjectDirectory({ deleteDirectory: false });
  assert.deepEqual(reloaded.mock.calls.map(call => call.arguments[0]), ['/proj/a']);
});

test('MCP - deleteProjectDirectory sobre otro proyecto envía path y no cambia la carpeta actual', async t => {
  const previousMcp = ChatState.get('mcp');
  t.after(() => ChatState.set('mcp', previousMcp));
  ChatState.set('mcp', { ...previousMcp, status: 'connected', serverInfo: { ...previousMcp.serverInfo, cwd: '/proj/a' } });
  const manager = MCP.manager;
  const req = t.mock.method(manager, 'request', async () => ({ deleted: '/proj/gone', fallback: null }));
  const reloaded = t.mock.method(manager, 'setProjectDirectory', async () => ({}));
  await manager.deleteProjectDirectory({ path: '/proj/gone', deleteDirectory: false });
  assert.deepEqual(req.mock.calls[0].arguments, ['zerochat/project/delete', { path: '/proj/gone', deleteDirectory: false, confirmPath: '' }]);
  assert.equal(reloaded.mock.calls.length, 0);
});

test('MCP - relocateProjectDirectory solo cambia la carpeta activa si se reasigna el proyecto actual', async t => {
  const previousMcp = ChatState.get('mcp');
  t.after(() => ChatState.set('mcp', previousMcp));
  ChatState.set('mcp', { ...previousMcp, status: 'connected', serverInfo: { ...previousMcp.serverInfo, cwd: '/proj/a' } });
  const manager = MCP.manager;
  const req = t.mock.method(manager, 'request', async (_m, p) => ({ from: p.fromPath, to: p.toPath, relocatedConversationIds: [] }));
  const switched = t.mock.method(manager, 'setProjectDirectory', async () => ({}));
  await manager.relocateProjectDirectory({ fromPath: '/proj/gone', toPath: '/proj/moved' });
  assert.deepEqual(req.mock.calls[0].arguments, ['zerochat/project/relocate', { fromPath: '/proj/gone', toPath: '/proj/moved' }]);
  assert.equal(switched.mock.calls.length, 0);
  await manager.relocateProjectDirectory({ fromPath: '/proj/a', toPath: '/proj/a2' });
  assert.deepEqual(switched.mock.calls.map(call => call.arguments[0]), ['/proj/a2']);
});

test('MCP - setProjectDirectory aplica projectEnvironment guardado y concilia arranque/parada de MCPs', async t => {
  const ChatConfig = require('../../js/config-store.js');
  const previousMcp = ChatState.get('mcp');
  const manager = MCP.manager;
  const envEvents = [];
  const savedEnvs = {
    '/proj/a': {
      saved: true,
      enabledTools: { search_web: false },
      mcpServers: ['mail', 'playwright'],
      updatedAt: 100
    },
    '/proj/b': { saved: false, enabledTools: {}, mcpServers: [], updatedAt: 0 }
  };
  const serverStates = { mail: 'stopped', playwright: 'stopped' };
  const listServers = () => [
    { id: 'mail', status: serverStates.mail, displayName: { es: 'Correo' } },
    { id: 'playwright', status: serverStates.playwright, displayName: { es: 'Playwright' } }
  ];
  const previousClient = manager.client;
  manager.client = ({
    async request(method, params) {
      if (method === 'zerochat/project/set_directory') {
        const cwd = params.path;
        return {
          cwd,
          policies: { allowAll: false, tools: {}, servers: {}, directoryRules: [`RWX:${cwd}/**`], commandPatterns: { global: [], project: [], session: [] } },
          projectEnvironment: savedEnvs[cwd] || savedEnvs['/proj/b']
        };
      }
      if (method === 'zerochat/external/servers/start') {
        serverStates[params.serverId] = 'running';
        envEvents.push(`start:${params.serverId}`);
        return { servers: listServers(), externalTools: [] };
      }
      if (method === 'zerochat/external/servers/stop') {
        serverStates[params.serverId] = 'stopped';
        envEvents.push(`stop:${params.serverId}`);
        return { servers: listServers(), externalTools: [] };
      }
      if (method === 'tools/list') return { tools: [] };
      return {};
    }
  });
  ChatState.set('mcp', { status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/proj/init' }, externalServers: listServers() });
  t.after(() => {
    if (previousClient) manager.client = (previousClient);
    else manager.client = null;
    ChatState.set('mcp', previousMcp);
  });

  await manager.setProjectDirectory('/proj/a');
  assert.equal(ChatConfig.getActive().enabledTools.search_web, false);
  assert.deepEqual(ChatConfig.getActive().mcpServers, ['mail', 'playwright']);
  assert.deepEqual(envEvents, ['start:mail', 'start:playwright']);

  envEvents.length = 0;
  await manager.setProjectDirectory('/proj/b');
  assert.deepEqual(ChatConfig.getActive().mcpServers, []);
  assert.deepEqual(envEvents, ['stop:mail', 'stop:playwright']);
});

test('MCP - servicios lazy registran herramientas cacheadas sin arrancarse en reconcileProjectServers', async (t) => {
  const manager = MCP.manager;
  const previousMcp = ChatState.get('mcp');
  const previousClient = manager.client;
  const started = [];
  const servers = [
    { id: 'brave', status: 'stopped', lazy: true, toolCount: 0 },
    { id: 'mail', status: 'stopped', toolCount: 0 }
  ];
  const externalTools = [
    {
      name: 'brave_brave_web_search',
      description: 'Web search',
      inputSchema: { type: 'object' },
      metadata: { mcpServerId: 'brave', originalName: 'brave_web_search', enabledByDefault: true, replaces: ['search_web'] }
    }
  ];
  manager.client = ({
    async request(method, params) {
      if (method === 'zerochat/external/servers/start') {
        started.push(params.serverId);
        servers[1] = { id: 'mail', status: 'running', toolCount: 0 };
        return { servers: [...servers], externalTools };
      }
      return {};
    }
  });
  ChatState.set('mcp', { ...previousMcp, status: 'connected', externalServers: [], externalTools: [] });
  manager.liveServers = null;
  manager.liveExternalTools = null;
  t.after(() => {
    AgentCore.registry.unregisterProvider('mcp_external');
    if (previousClient) manager.client = (previousClient);
    else manager.client = null;
    ChatState.set('mcp', previousMcp);
  });

  await manager.applyLiveState({ servers, externalTools });
  assert.ok(AgentCore.registry.getTool('brave_brave_web_search'));
  assert.deepEqual(ChatState.get('mcp').externalTools.map(tool => tool.name), ['brave_brave_web_search']);

  await manager.reconcileProjectServers({ mcpServers: ['brave', 'mail'] });
  assert.deepEqual(started, ['mail']);
});

test('MCP - mantiene el proyecto de la pestaña tras desconectar y reconectar al mismo servidor, pero no al cambiar de servidor', async (t) => {
  const previousMcp = ChatState.get('mcp');
  const manager = new MCP.McpManager();
  const initProjects = [];

  mockFetch(t, async (url, options = {}) => {
    const body = JSON.parse(options.body || '{}');
    const rawProject = options.headers?.['X-ZeroChat-Project'];
    const requestedProject = rawProject ? decodeURIComponent(rawProject) : null;
    if (body.method === 'initialize') {
      initProjects.push({ url, project: requestedProject });
      const defaultCwd = url.includes('7777') ? '/repo/remoto' : '/repo/default';
      return rpcResult(body, () => ({
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'ZeroChat', cwd: requestedProject || defaultCwd },
        capabilities: { tools: {} },
        tools: []
      }));
    }
    if (body.method === 'zerochat/project/set_directory') {
      return rpcResult(body, () => ({ cwd: body.params.path }));
    }
    return rpcResult(body, {});
  });

  t.after(() => {
    manager.setLiveStateWatch(false);
    manager.dropClient();
    ChatState.set('mcp', previousMcp);
  });

  const first = await manager.connect({ url: 'http://127.0.0.1:6388', timeoutMs: 500 });
  assert.equal(first.success, true);
  assert.equal(ChatState.get('mcp').serverInfo.cwd, '/repo/default');

  await manager.setProjectDirectory('/repo/otro');
  assert.equal(ChatState.get('mcp').serverInfo.cwd, '/repo/otro');

  // Caída de conexión: serverInfo pasa a null pero el proyecto de la pestaña se recuerda
  await manager.markUnavailable(new Error('network error'));
  assert.equal(ChatState.get('mcp').serverInfo, null);

  initProjects.length = 0;
  await manager.sendHeartbeat();
  assert.equal(ChatState.get('mcp').status, 'connected');
  assert.equal(ChatState.get('mcp').serverInfo.cwd, '/repo/otro');
  assert.ok(initProjects.length >= 1);
  assert.ok(initProjects.every(call => call.project === '/repo/otro'), 'Al reconectar al mismo servidor se reenvía el proyecto anterior');

  // Al cambiar a otro servidor distinto no se arrastra el proyecto del servidor anterior
  initProjects.length = 0;
  const switched = await manager.connect({ url: 'http://127.0.0.1:7777', timeoutMs: 500 });
  assert.equal(switched.success, true);
  assert.equal(ChatState.get('mcp').serverInfo.cwd, '/repo/remoto');
  assert.deepEqual(initProjects, [{ url: 'http://127.0.0.1:7777', project: null }]);
});

test('MCP - connect descarta respuestas obsoletas en llamadas concurrentes', async (t) => {
  const previousMcp = ChatState.get('mcp');
  const manager = new MCP.McpManager();

  let releaseFirst;
  const firstPending = new Promise(resolve => { releaseFirst = resolve; });
  mockFetch(t, async (url, options = {}) => {
    const body = JSON.parse(options.body || '{}');
    if (body.method === 'initialize') {
      if (url.includes('6388')) await firstPending;
      return rpcResult(body, () => ({
        protocolVersion: '2024-11-05',
        serverInfo: { name: url.includes('7777') ? 'Second' : 'First', cwd: url.includes('7777') ? '/repo/b' : '/repo/a' },
        capabilities: { tools: {} },
        tools: []
      }));
    }
    return rpcResult(body, {});
  });

  t.after(() => {
    manager.setLiveStateWatch(false);
    manager.dropClient();
    ChatState.set('mcp', previousMcp);
  });

  const firstPromise = manager.connect({ url: 'http://127.0.0.1:6388', timeoutMs: 500 });
  const secondResult = await manager.connect({ url: 'http://127.0.0.1:7777', timeoutMs: 500 });
  assert.equal(secondResult.success, true);
  releaseFirst();
  assert.equal((await firstPromise).superseded, true);
  assert.equal(ChatState.get('mcp').serverInfo.name, 'Second');
  assert.equal(manager.client.url, 'http://127.0.0.1:7777');
});
