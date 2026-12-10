const test = require('node:test');
const assert = require('node:assert/strict');
const BackendSession = require('../../js/backend-session.js');

test('BackendSession.parseLaunchSession solo adopta un servidor de este equipo con puerto válido', () => {
  const rows = [
    ['#token=t&host=127.0.0.1&port=6883', { token: 't', url: 'http://127.0.0.1:6883' }],
    ['#token=t&host=localhost&port=65535', { token: 't', url: 'http://localhost:65535' }],
    ['#token=t&host=127.0.0.1&port=1', { token: 't', url: 'http://127.0.0.1:1' }],
    ['#token=t&host=127.0.0.1&port=0', null],
    ['#token=t&host=127.0.0.1&port=65536', null],
    ['#token=t&host=127.0.0.1&port=80.5', null],
    ['#token=t&host=evil.example&port=6883', null],
    ['#token=t&host=127.0.0.2&port=6883', null],
    ['#host=127.0.0.1&port=6883', null],
    ['', null]
  ];
  for (const [hash, expected] of rows) {
    assert.deepEqual(BackendSession.parseLaunchSession(hash), expected, hash);
  }
  assert.equal(BackendSession.parseLaunchProject('?project=%2Frepo%2Fb'), '/repo/b');
  assert.equal(BackendSession.parseLaunchProject('?foo=1&project=%20%2Frepo%2Fa%20'), '/repo/a');
  assert.equal(BackendSession.parseLaunchProject(''), '');
  assert.equal(BackendSession.parseLaunchChat('?chat=sess_123&project=%2Frepo%2Fb'), 'sess_123');
  assert.equal(BackendSession.parseLaunchChat('?chat=%20sess_456%20'), 'sess_456');
  assert.equal(BackendSession.parseLaunchChat(''), '');
});

test('BackendSession.sessionConnection usa la sesión guardada y la clave del proxy solo si es del destino configurado', () => {
  const LOCAL = 'http://127.0.0.1:6388';
  const remote = { localBackend: false, backendUrl: 'https://casa.example.org/', useProxy: true, proxyKey: '  clave  ' };
  assert.equal(BackendSession.sessionConnection(null, remote, LOCAL), null);
  assert.deepEqual(BackendSession.sessionConnection({ url: 'https://casa.example.org', token: 'tok' }, remote, LOCAL),
    { url: 'https://casa.example.org', token: 'tok', proxyKey: 'clave' });
  // Una sesión de otro servidor no recibe la clave del proxy configurado.
  assert.deepEqual(BackendSession.sessionConnection({ url: LOCAL, token: 'tok' }, remote, LOCAL), { url: LOCAL, token: 'tok', proxyKey: null });
  // Sin configuración guardada, el destino es el servidor local.
  assert.deepEqual(BackendSession.connectionTarget({}, LOCAL), { url: LOCAL, proxyKey: null });
  assert.deepEqual(BackendSession.connectionTarget({ ...remote, useProxy: false }, LOCAL), { url: 'https://casa.example.org', proxyKey: null });
});

test('BackendSession.connectConfigured usa el token guardado de su destino y solo recarga sesiones si conecta', async () => {
  let loadCalls = 0;
  let connectResult = { success: false, status: 401 };
  const connects = [];
  const saved = { 'http://127.0.0.1:6388': { token: 'local-tok', url: 'http://127.0.0.1:6388' } };
  const prev = {
    ChatStorage: global.ChatStorage,
    ChatConfig: global.ChatConfig,
    ChatDefaults: global.ChatDefaults,
    ChatMCP: global.ChatMCP
  };
  let config = { localBackend: false, backendUrl: 'https://casa.example.org' };
  global.ChatStorage = { getBackendSession: url => saved[url] || null };
  global.ChatConfig = { getActive: () => config };
  global.ChatDefaults = { LOCAL_BACKEND_URL: 'http://127.0.0.1:6388' };
  global.ChatMCP = {
    manager: {
      setSessionToken() {},
      connect: async connection => { connects.push(connection.token); return connectResult; }
    }
  };
  try {
    const session = BackendSession.create({
      loadSessions: async () => { loadCalls += 1; }
    });
    // El remoto sin sesión propia no recibe el token del servidor local.
    await session.connectConfigured();
    assert.equal(loadCalls, 0);
    connectResult = { success: true };
    config = { localBackend: true };
    await session.connectConfigured();
    assert.equal(loadCalls, 1);
    assert.deepEqual(connects, [null, 'local-tok']);
  } finally {
    Object.assign(global, prev);
  }
});
