const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../../js/storage-db.js');
const Storage = require('../../js/storage.js');
const { clearConversations } = require('../helpers/storage-env.js');

test('Storage - la sesión del backend guarda un token válido y solo el origen http(s) de su URL', () => {
  assert.deepEqual(
    Storage.normalizeBackendSession({ token: 'token_seguro-123', url: 'HTTP://LOCALHOST:6388/' }),
    { token: 'token_seguro-123', url: 'http://localhost:6388' }
  );
  assert.deepEqual(Storage.normalizeBackendSession({ token: 'token', url: 'https://zerochat.example' }), { token: 'token', url: 'https://zerochat.example' });
  for (const token of ['', ' token ', 'to\nken', 'x'.repeat(513)]) {
    assert.equal(Storage.normalizeBackendSession({ token, url: 'http://127.0.0.1:6388' }), null, JSON.stringify(token));
  }
  assert.ok(Storage.normalizeBackendSession({ token: 'x'.repeat(512), url: 'http://127.0.0.1:6388' }));
  // El cliente añade las rutas (/mcp/external) y firma la de cada herramienta: la URL es solo un origen.
  for (const url of ['ftp://127.0.0.1', 'javascript:alert(1)', 'http://user:pass@127.0.0.1:6388', 'http://127.0.0.1:6388/api',
    'http://127.0.0.1:6388/?a=1', 'http://127.0.0.1:6388/#x', 'no es una url', undefined]) {
    assert.equal(Storage.normalizeBackendSession({ token: 'token', url }), null, String(url));
  }
});

/** Sustituye document y location por un almacén de cookies mínimo (nombre=valor, Max-Age=0 borra) durante `run`. */
async function withCookieJar(run) {
  const jar = new Map();
  const descriptors = {
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    location: Object.getOwnPropertyDescriptor(globalThis, 'location')
  };
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:' } });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      get cookie() { return [...jar].map(([name, value]) => `${name}=${value}`).join('; '); },
      set cookie(text) {
        const [pair, ...attributes] = text.split(';');
        const name = pair.slice(0, pair.indexOf('='));
        if (attributes.includes('Max-Age=0')) jar.delete(name);
        else jar.set(name, pair.slice(pair.indexOf('=') + 1));
      }
    }
  });
  try {
    await run(jar);
  } finally {
    for (const [name, descriptor] of Object.entries(descriptors)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

test('Storage - cada backend guarda su sesión sin pisar la de otro y el arranque toma la última', async t => {
  const LOCAL = 'http://127.0.0.1:6388';
  const REMOTE = 'https://casa.example.org';
  await withCookieJar(async jar => {
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    assert.equal(Storage.setBackendSession({ token: 'local-tok', url: LOCAL }), true);
    now = 2000;
    assert.equal(Storage.setBackendSession({ token: 'remote-tok', url: REMOTE }), true);
    assert.deepEqual(Storage.getBackendSession(LOCAL), { token: 'local-tok', url: LOCAL });
    assert.deepEqual(Storage.getBackendSession(`${REMOTE}/`), { token: 'remote-tok', url: REMOTE });
    assert.deepEqual(Storage.getBackendSession(), { token: 'remote-tok', url: REMOTE });
    assert.equal(Storage.getBackendSession('http://127.0.0.1:7000'), null);
    now = 3000;
    Storage.setBackendSession({ token: 'local-tok-2', url: LOCAL });
    assert.deepEqual(Storage.getBackendSession(), { token: 'local-tok-2', url: LOCAL });
    assert.deepEqual(Storage.getBackendSession(REMOTE), { token: 'remote-tok', url: REMOTE });
    // Una cookie cuyo valor lleva otra URL que la de su nombre no se adopta.
    const [localName, localValue] = [...jar].find(([name]) => name.endsWith(encodeURIComponent(LOCAL)));
    jar.delete(localName);
    jar.set(localName.replace(encodeURIComponent(LOCAL), encodeURIComponent('http://127.0.0.1:7000')), localValue);
    assert.equal(Storage.getBackendSession('http://127.0.0.1:7000'), null);
    assert.equal(Storage.getBackendSession(LOCAL), null);
  });
});

test('Storage - el borrado completo solo elimina claves y cookies propias de ZeroChat', async () => {
  localStorage.setItem('zerochat_language', 'es');
  localStorage.setItem('otra_app_token', 'x');
  sessionStorage.setItem('zerochat_tmp', '1');
  sessionStorage.setItem('otra_app_estado', '2');
  try {
    await withCookieJar(async jar => {
      Storage.setBackendSession({ token: 'a', url: 'http://127.0.0.1:6388' });
      Storage.setBackendSession({ token: 'b', url: 'https://casa.example.org' });
      jar.set('otra_app_sesion', 'def');
      assert.equal(await Storage.clearAllStorage(), true, Storage.getLastClearAllStorageError());
      assert.deepEqual([...jar.keys()], ['otra_app_sesion']);
    });
    assert.equal(localStorage.getItem('zerochat_language'), null);
    assert.equal(localStorage.getItem('otra_app_token'), 'x');
    assert.equal(sessionStorage.getItem('zerochat_tmp'), null);
    assert.equal(sessionStorage.getItem('otra_app_estado'), '2');
  } finally {
    localStorage.removeItem('otra_app_token');
    sessionStorage.removeItem('otra_app_estado');
  }
});

test('Storage - avisa si localStorage rechaza la escritura', t => {
  t.mock.method(localStorage, 'setItem', () => { throw new Error('QuotaExceededError'); });
  t.mock.method(console, 'warn', () => {});
  Storage.setStorageItem('quota_key', 'value');
  assert.equal(console.warn.mock.callCount(), 1);
  assert.match(String(console.warn.mock.calls[0].arguments[0]), /quota_key/);
  assert.equal(Storage.getStorageItem('quota_key'), null);
});

test('Storage IndexedDB - borra conversaciones individuales, todas y el almacenamiento completo', async () => {
  const s1 = 'conv_delete_1';
  const s2 = 'conv_delete_2';

  await Storage.saveConversation({ id: s1, title: 'Chat 1' }, [{ id: 'm1', content: '1' }]);
  await Storage.saveConversation({ id: s2, title: 'Chat 2' }, [{ id: 'm2', content: '2' }]);

  await Storage.deleteConversation(s1);

  const check1 = await Storage.getConversation(s1);
  assert.equal(check1, null);

  const check2 = await Storage.getConversation(s2);
  assert.ok(check2);

  await clearConversations(Storage);
  const emptyList = await Storage.getConversationsList();
  assert.equal(emptyList.length, 0);

  const sessionId = 'conv_clear_all_storage';
  await Storage.saveConversation(
    { id: sessionId, title: 'Chat que debe borrarse' },
    [{ id: 'm1', role: 'user', content: 'Eliminar este historial' }]
  );

  const cleared = await Storage.clearAllStorage();
  assert.equal(cleared, true);
  assert.equal(await Storage.getConversation(sessionId), null);
  assert.equal((await Storage.getConversationsList()).length, 0);
});

test('Storage IndexedDB - preserva el orden, los metadatos de sesión e imágenes y notas de comandos', async () => {
  // 1. Conversación agéntica + perfil + serverRun
  const agenticId = 'test_agentic_turn_session';
  const agenticHistory = [
    { id: 'sum_1', role: 'system', content: 'Resumen previo', _isSummaryBlock: true, _plan: { goal: 'Migrar', items: [{ text: 'Paso 1', status: 'done' }] } },
    { id: 'u1', role: 'user', content: 'Grafica esto', commandNotes: 'Background commands that finished since your last turn: ...' },
    {
      id: 'a1_turn_0_assistant',
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_123', type: 'function', function: { name: 'render_chart', arguments: '{"type":"bar"}' } }]
    },
    {
      id: 'a1_turn_0_tool_call_123',
      role: 'tool',
      tool_call_id: 'call_123',
      name: 'render_chart',
      content: '{"success":true}',
      images: [{ name: 'screenshot.png', dataUrl: `data:image/png;base64,${Buffer.from('tiny-img').toString('base64')}`, mimeType: 'image/png', action: 'screenshot', url: 'http://example.com' }]
    },
    { id: 'a1_final', role: 'assistant', content: 'Aquí tienes el gráfico generado.' }
  ];
  await Storage.saveConversation({ id: agenticId, title: 'Chat con herramientas', profileId: 'deepseek', reasoningEffort: 'high', serverRun: true, agent: 'informes.diario' }, agenticHistory);
  const loaded = await Storage.getConversation(agenticId);
  assert.equal(loaded.history.length, 5);
  assert.equal(loaded.profileId, 'deepseek');
  assert.equal(loaded.reasoningEffort, 'high');
  assert.equal(loaded.serverRun, true);
  assert.equal(loaded.agent, 'informes.diario');
  assert.deepEqual(loaded.history[0]._plan, { goal: 'Migrar', items: [{ text: 'Paso 1', status: 'done' }] });
  assert.equal(loaded.history[1].commandNotes, 'Background commands that finished since your last turn: ...');
  assert.equal('commandNotes' in loaded.history[4], false);
  assert.equal(loaded.history[3].images[0].action, 'screenshot');
  assert.equal(loaded.history[3].images[0].url, 'http://example.com');
  assert.ok(loaded.history[3].images[0].blobId);
  const listItem = (await Storage.getConversationsList()).find(c => c.id === agenticId);
  assert.equal(listItem.profileId, 'deepseek');
  assert.equal(listItem.reasoningEffort, 'high');
  assert.equal(listItem.serverRun, true);
  assert.equal(listItem.agent, 'informes.diario');

  // 2. Orden de mensajes con ids arbitrarios aislado entre conversaciones
  const ordered = ['z', 'a', 'm', 'b'].map((id, index) => ({ id, role: index % 2 ? 'assistant' : 'user', content: `mensaje ${index}` }));
  await Storage.saveConversation({ id: 'conv_order' }, ordered);
  await Storage.saveConversation({ id: 'conv_order' }, [...ordered, { id: 'c', role: 'user', content: 'mensaje 4' }]);
  await Storage.saveConversation({ id: 'conv_other' }, [{ id: 'z', role: 'system', content: 'otro sistema' }]);
  const loadedOrder = await Storage.getConversation('conv_order');
  assert.deepEqual(loadedOrder.history.map(message => message.id), ['z', 'a', 'm', 'b', 'c']);
  assert.deepEqual(Object.keys(loadedOrder.history[0]).sort(), ['content', 'id', 'role']);
});

test('Storage IndexedDB - propaga errores estructurados en lugar de silenciosos fallbacks', async () => {
  const Database = require('../../js/storage-db.js');
  const originalOpen = Database.openDatabase;
  Database.openDatabase = async () => {
    throw new Error('Simulated QuotaExceededError');
  };
  try {
    await assert.rejects(
      Storage.getConversationsList(),
      err => err.code === 'STORAGE_ERROR' && err.message.includes('read the conversation list')
    );
    await assert.rejects(
      Storage.saveConversation({ id: 'err_test' }, []),
      err => err.code === 'STORAGE_ERROR' && err.message.includes('save the conversation')
    );
    await assert.rejects(
      Storage.getConversation('err_test'),
      err => err.code === 'STORAGE_ERROR' && err.message.includes('read the conversation')
    );
    await assert.rejects(
      Storage.deleteConversation('err_test'),
      err => err.code === 'STORAGE_ERROR' && err.message.includes('delete the conversation')
    );
  } finally {
    Database.openDatabase = originalOpen;
  }
});

test('Storage Backend - sincroniza en los dos sentidos con la copia más reciente, replica CRUD y propaga errores del servidor', async t => {
  const MCP = require('../../js/mcp.js');
  let connected = false;
  const backendStore = new Map([
    ['b_conv', {
      id: 'b_conv',
      title: 'Backend Chat',
      createdAt: 100,
      updatedAt: 200,
      messageCount: 1,
      history: [{ id: 'm_b1', role: 'user', content: 'Desde backend' }]
    }]
  ]);
  const backendCalls = [];
  let refuseDelete = false;
  let refuseSave = false;

  t.mock.method(MCP.manager, 'isConnected', () => connected);
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    backendCalls.push({ method, params });
    if (method === 'zerochat/conversations/list') {
      return {
        conversations: Array.from(backendStore.values()).map(({ history, ...header }) => header)
      };
    }
    if (method === 'zerochat/conversations/get') {
      return { conversation: backendStore.get(params.id) || null };
    }
    if (method === 'zerochat/conversations/append') {
      throw Object.assign(new Error('Method not found'), { rpcError: { code: -32601, message: 'Method not found' } });
    }
    if (method === 'zerochat/conversations/save') {
      if (refuseSave) throw new Error('Run in progress');
      const history = params.messages || [];
      const record = { ...params.conversation, messageCount: history.length, history };
      backendStore.set(record.id, record);
      return { conversation: record };
    }
    if (method === 'zerochat/conversations/rename') {
      const existing = backendStore.get(params.id);
      if (existing) {
        existing.title = params.title;
        existing.updatedAt = (existing.updatedAt || Date.now()) + 123;
      }
      return { renamed: Boolean(existing), ...(existing ? { updatedAt: existing.updatedAt } : {}) };
    }
    if (method === 'zerochat/conversations/delete') {
      if (refuseDelete) throw new Error('Run in progress');
      const inScope = record => Boolean(record.agent) === params.agents && (params.all || (record.project || '') === (params.project || ''));
      if (params.all || 'project' in params) backendStore.forEach((record, id) => { if (inScope(record)) backendStore.delete(id); });
      else backendStore.delete(params.id);
      return { deleted: true };
    }
    throw new Error(`Unexpected method: ${method}`);
  });

  await clearConversations(Storage);
  // Guardar conversación local sin conexión
  await Storage.saveConversation(
    { id: 'l_conv', title: 'Local Chat', createdAt: 150, updatedAt: 300 },
    [{ id: 'm_l1', role: 'user', content: 'Desde local' }]
  );

  // 1. Al conectar, getConversationsList guarda las cabeceras remotas sin sus mensajes y sube la local hecha sin conexión
  connected = true;
  backendCalls.length = 0;
  const list = await Storage.getConversationsList();
  assert.deepEqual(list.map(c => c.id), ['l_conv', 'b_conv']);
  assert.deepEqual(backendCalls.map(call => call.method), ['zerochat/conversations/list', 'zerochat/conversations/save'], 'La lista no descarga mensajes');
  assert.equal(list.find(c => c.id === 'b_conv').messagesPending, true);
  assert.equal(backendStore.get('l_conv').updatedAt, 300, 'Se sube con su fecha');
  assert.equal(backendStore.get('l_conv').history[0].content, 'Desde local');
  // Ya sincronizada, no se vuelve a subir
  backendCalls.length = 0;
  await Storage.getConversationsList();
  assert.deepEqual(backendCalls.map(call => call.method), ['zerochat/conversations/list']);

  // Sin servidor, una conversación de la que solo hay cabecera no se abre vacía
  connected = false;
  await assert.rejects(Storage.getConversation('b_conv'), error => error.code === Storage.CONVERSATION_NOT_DOWNLOADED);

  // Abrirla conectado la guarda en IndexedDB y después se lee sin servidor
  connected = true;
  assert.equal((await Storage.getConversation('b_conv')).history[0].content, 'Desde backend');
  connected = false;
  const cachedRemote = await Storage.getConversation('b_conv');
  assert.equal(cachedRemote.history[0].content, 'Desde backend');
  assert.equal(cachedRemote.messagesPending, undefined);

  // Editada sin conexión, al abrirla conectado gana la copia local, más reciente, y se sube con la lista
  await Storage.saveConversation({ ...cachedRemote, updatedAt: 500 }, [...cachedRemote.history, { id: 'm_b2', role: 'user', content: 'Sin conexión' }]);
  connected = true;
  assert.equal((await Storage.getConversation('b_conv')).history.length, 2, 'La copia del servidor, más antigua, no sustituye a la local');
  await Storage.getConversationsList();
  assert.equal(backendStore.get('b_conv').history.length, 2);

  // Editada a la vez sin conexión y en el servidor, gana la más reciente: aquí la del servidor
  connected = false;
  await Storage.saveConversation({ ...cachedRemote, updatedAt: 600 }, [{ id: 'm_b3', role: 'user', content: 'Perdida' }]);
  backendStore.set('b_conv', { ...backendStore.get('b_conv'), updatedAt: 700 });
  connected = true;
  backendCalls.length = 0;
  await Storage.getConversationsList();
  assert.deepEqual(backendCalls.map(call => call.method), ['zerochat/conversations/list'], 'La copia local más antigua no se sube');
  assert.equal((await Storage.getConversation('b_conv')).history.length, 2);

  // Una copia ya sincronizada nunca gana: si el servidor la cambia con un reloj atrasado, gana el servidor
  backendStore.set('b_conv', { ...backendStore.get('b_conv'), updatedAt: 650, history: [{ id: 'm_b4', role: 'user', content: 'Reloj atrasado' }] });
  await Storage.getConversationsList();
  assert.equal((await Storage.getConversation('b_conv')).history[0].content, 'Reloj atrasado');
  connected = false;
  assert.equal((await Storage.getConversation('b_conv')).history[0].content, 'Reloj atrasado', 'Y se guarda aquí');
  connected = true;

  // Una copia ya sincronizada que desaparece del servidor (p. ej. purgada por check_agents) se elimina también en IndexedDB
  backendStore.delete('b_conv');
  const afterServerPrune = await Storage.getConversationsList();
  assert.equal(afterServerPrune.some(c => c.id === 'b_conv'), false);
  connected = false;
  assert.equal(await Storage.getConversation('b_conv'), null);
  connected = true;

  // Si el servidor rechaza subir una (ejecución en marcha), sigue sin sincronizar y se reintenta
  connected = false;
  await Storage.saveConversation({ id: 'run_conv', title: 'Run', createdAt: 800, updatedAt: 800 }, [{ id: 'm_r1', role: 'user', content: 'r' }]);
  connected = true;
  refuseSave = true;
  await Storage.getConversationsList();
  assert.equal(backendStore.has('run_conv'), false);
  refuseSave = false;
  await Storage.getConversationsList();
  assert.equal(backendStore.has('run_conv'), true);
  await Storage.deleteConversation('run_conv');

  // Si el servidor tiene una versión más reciente de una conversación local, sin servidor se abre la copia local
  backendStore.set('l_conv', { id: 'l_conv', title: 'Local Chat', createdAt: 150, updatedAt: 400, messageCount: 0, history: [] });
  await Storage.getConversationsList();
  connected = false;
  assert.equal((await Storage.getConversation('l_conv')).history[0].content, 'Desde local');
  backendStore.delete('l_conv');

  // 2. Conectado: save, rename, get y delete operan sobre el backend
  connected = true;
  backendCalls.length = 0;
  await Storage.saveConversation({ id: 'dual_conv', title: 'Dual Chat' }, [{ id: 'm1', role: 'user', content: 'Hola dual' }]);
  assert.equal(backendCalls.pop().method, 'zerochat/conversations/save');

  await Storage.renameConversation('dual_conv', 'Nuevo Titulo');
  assert.equal(backendCalls.pop().method, 'zerochat/conversations/rename');
  assert.equal((await Storage.getConversation('dual_conv')).title, 'Nuevo Titulo');
  // Al volver a listar, la copia local conserva el updatedAt exacto del servidor y no queda messagesPending.
  const listedAfterRename = await Storage.getConversationsList();
  assert.equal(listedAfterRename.find(item => item.id === 'dual_conv')?.messagesPending, undefined);

  // Si el servidor rechaza el borrado, la copia local se conserva
  refuseDelete = true;
  await assert.rejects(Storage.deleteConversation('dual_conv'), /Run in progress/);
  connected = false;
  assert.ok(await Storage.getConversation('dual_conv'));
  connected = true;
  refuseDelete = false;

  await Storage.deleteConversation('dual_conv');
  assert.equal(backendCalls.pop().method, 'zerochat/conversations/delete');
  assert.equal(await Storage.getConversation('dual_conv'), null);

  // En bloque se borra un solo historial, chats o agentes, de un proyecto o de todos.
  await clearConversations(Storage);
  assert.deepEqual(backendCalls.slice(-2), [false, true].map(agents => ({ method: 'zerochat/conversations/delete', params: { all: true, agents } })));

  await Storage.saveConversation({ id: 'proj_x', title: 'X', project: '/repo/x' }, []);
  await Storage.saveConversation({ id: 'proj_xa', title: 'XA', project: '/repo/x', agent: 'informes.diario' }, []);
  await Storage.saveConversation({ id: 'proj_y', title: 'Y', project: '/repo/y' }, []);
  await Storage.saveConversation({ id: 'proj_g', title: 'G' }, []);
  await Storage.deleteConversations({ project: '/repo/x', agents: false });
  assert.deepEqual(backendCalls.pop(), { method: 'zerochat/conversations/delete', params: { project: '/repo/x', agents: false } });
  assert.equal(await Storage.getConversation('proj_x'), null);
  assert.ok(await Storage.getConversation('proj_xa'), 'Borrar los chats conserva las conversaciones de agentes');
  assert.ok(await Storage.getConversation('proj_y'));
  assert.ok(await Storage.getConversation('proj_g'));

  await Storage.deleteConversations({ project: null, agents: true });
  assert.equal(await Storage.getConversation('proj_xa'), null);
  assert.ok(await Storage.getConversation('proj_y'), 'Borrar los agentes conserva los chats');

  // project debe ser null o string válida (nunca undefined ni solo espacios, para no caer en general).
  backendCalls.length = 0;
  for (const badProject of [undefined, 123, '   ']) {
    await assert.rejects(Storage.deleteConversations({ project: badProject, agents: false }), TypeError);
  }
  assert.deepEqual(backendCalls, []);
  assert.ok(await Storage.getConversation('proj_g'), 'Un project inválido no debe tocar general');

  await Storage.deleteConversations({ project: '', agents: false });
  assert.deepEqual(backendCalls.pop(), { method: 'zerochat/conversations/delete', params: { project: '', agents: false } });
  assert.equal(await Storage.getConversation('proj_g'), null);
  assert.ok(await Storage.getConversation('proj_y'));

  // 3. Sin fallbacks silenciosos: un fallo del servidor conectado se propaga al llamador
  t.mock.method(MCP.manager, 'request', async () => {
    throw new Error('Backend network error');
  });
  await assert.rejects(Storage.getConversationsList(), /Backend network error/);
  await assert.rejects(Storage.getConversation('l_conv'), /Backend network error/);
  await assert.rejects(Storage.saveConversation({ id: 'err_conv', title: 'Err' }, []), /Backend network error/);
});

test('Storage IndexedDB - guardar o borrar conversaciones recoge blobs sin referencia y respeta los compartidos', async () => {
  const image = text => ({ name: `${text}.png`, mimeType: 'image/png', dataUrl: `data:image/png;base64,${Buffer.from(text).toString('base64')}` });
  const blobIds = async id => (await Storage.getConversation(id)).history.flatMap(msg => (msg.images || []).map(img => img.blobId));
  await clearConversations(Storage);
  await Storage.saveConversation({ id: 'blob_a', title: 'A' }, [
    { id: 'm1', role: 'user', content: 'a', images: [image('propia'), image('editada')] },
    { id: 'm2', role: 'user', content: 'comp', images: [image('compartida')] }
  ]);
  await Storage.saveConversation({ id: 'blob_b', title: 'B' }, [{ id: 'm1', role: 'user', content: 'b', images: [image('compartida')] }]);
  const [own, edited, shared] = await blobIds('blob_a');
  const loose = (await Storage.saveBlob({ dataUrl: image('suelta').dataUrl, mimeType: 'image/png' })).id;

  // Quitar un mensaje con imagen recoge su blob y conserva el resto
  await Storage.saveConversation({ id: 'blob_a', title: 'A' }, [{ id: 'm1', role: 'user', content: 'a', images: [image('propia'), image('compartida')] }]);
  assert.equal(await Storage.getBlob(edited), null);
  assert.ok(await Storage.getBlob(shared));

  await Storage.deleteConversation('blob_a');
  assert.equal(await Storage.getBlob(own), null);
  assert.ok(await Storage.getBlob(shared));

  await clearConversations(Storage);
  assert.equal(await Storage.getBlob(shared), null);
  assert.ok(await Storage.getBlob(loose), 'Un blob que ninguna conversación referenciaba no se toca');
});

test('Storage IndexedDB - gestión, deduplicación y validación de bordes en blobs', async () => {
  const text = 'Hello ZeroChat Blob!';
  const base64Data = Buffer.from(text).toString('base64');
  const dataUrl = `data:text/plain;base64,${base64Data}`;
  const crypto = require('node:crypto');
  const expectedSha = crypto.createHash('sha256').update(Buffer.from(text)).digest('hex');

  const saved = await Storage.saveBlob({ dataUrl, mimeType: 'text/plain' });
  assert.equal(saved.id, expectedSha);
  assert.equal(saved.mimeType, 'text/plain');
  assert.equal(saved.size, Buffer.from(text).length);
  assert.equal(saved.dataUrl, dataUrl);

  const retrieved = await Storage.getBlob(expectedSha);
  assert.equal(retrieved.id, expectedSha);
  assert.equal(retrieved.dataUrl, dataUrl);
  assert.equal(await Storage.getBlob('0'.repeat(64)), null);
  assert.equal((await Storage.saveBlob({ dataUrl })).id, expectedSha);

  const bytes = new Uint8Array(Buffer.from('binary-content'));
  const binarySha = crypto.createHash('sha256').update(Buffer.from('binary-content')).digest('hex');
  const savedBinary = await Storage.saveBlob({ bytes, mimeType: 'application/octet-stream' });
  assert.equal(savedBinary.id, binarySha);
  assert.equal(savedBinary.size, bytes.length);
  assert.match(savedBinary.dataUrl, /^data:application\/octet-stream;base64,/);

  await assert.rejects(Storage.saveBlob(null), /Blob data is required/);
  await assert.rejects(Storage.saveBlob({}), /Blob data cannot be empty/);
  await assert.rejects(Storage.saveBlob({ bytes: new Uint8Array(0) }), /Blob data cannot be empty/);
  await assert.rejects(Storage.saveBlob({ bytes, id: 'not-a-sha256' }), /Invalid blob id/);
  await assert.rejects(Storage.saveBlob({ bytes, id: 'a'.repeat(64) }), /does not match SHA-256/);
  await assert.rejects(
    Storage.saveBlob({ bytes, dataUrl: 'data:application/octet-stream;base64,AA==' }),
    /bytes do not match dataUrl/
  );
  // Borde exacto N y N+1 en MAX_BLOB_SIZE.
  const atLimit = await Storage.saveBlob({
    bytes: new Uint8Array(Storage.MAX_BLOB_SIZE),
    mimeType: 'application/octet-stream'
  });
  assert.equal(atLimit.size, Storage.MAX_BLOB_SIZE);
  assert.match(atLimit.id, Storage.BLOB_ID_PATTERN);
  await assert.rejects(
    Storage.saveBlob({ bytes: new Uint8Array(Storage.MAX_BLOB_SIZE + 1), mimeType: 'application/octet-stream' }),
    /exceeds maximum allowed/
  );
});

test('Storage.saveConversation marca synced incluso si el backend responde antes que la escritura local', { timeout: 5000 }, async t => {
  const MCP = require('../../js/mcp.js');
  await clearConversations(Storage);
  let connected = true;
  const rpcCalls = [];
  const backendResponse = Promise.withResolvers();
  const remoteRecord = { id: 'race_conv', title: 'Race', createdAt: 100, updatedAt: 500, messageCount: 1 };
  t.mock.method(MCP.manager, 'isConnected', () => connected);
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    rpcCalls.push(method);
    if (method === 'zerochat/conversations/save') {
      backendResponse.resolve();
      return { conversation: params.conversation, conversationsRev: 'rev-race' };
    }
    if (method === 'zerochat/conversations/list') return { conversations: [remoteRecord] };
    throw new Error(`Unexpected RPC ${method}`);
  });

  // La escritura local empieza después de que el backend responda.
  const originalOpen = Database.openDatabase;
  t.mock.method(Database, 'openDatabase', async () => {
    await backendResponse.promise;
    return originalOpen();
  });
  await Storage.saveConversation(
    { id: 'race_conv', title: 'Race', createdAt: 100, updatedAt: 500 },
    [{ id: 'm1', role: 'user', content: 'hola' }]
  );

  rpcCalls.length = 0;
  await Storage.getConversationsList();
  assert.deepEqual(rpcCalls, ['zerochat/conversations/list'], 'La copia local quedó synced y no se re-sube');
  connected = false;
  await clearConversations(Storage);
});

test('Storage - una lista antigua solo purga las copias sincronizadas que no han cambiado', async t => {
  const { manager } = require('../../js/mcp.js');
  await clearConversations(Storage);
  let connected = true;
  t.mock.method(manager, 'isConnected', () => connected);
  let listRequested;
  const requested = new Promise(resolve => { listRequested = resolve; });
  let releaseList;
  const response = new Promise(resolve => { releaseList = resolve; });
  t.mock.method(manager, 'request', async (method, params) => {
    if (method === 'zerochat/conversations/save') return { conversation: params.conversation };
    if (method === 'zerochat/conversations/list') {
      listRequested();
      return response;
    }
    throw new Error(`Unexpected RPC ${method}`);
  });
  const save = (id, updatedAt) => Storage.saveConversation(
    { id, title: id, createdAt: 100, updatedAt },
    [{ id: 'm1', role: 'user', content: String(updatedAt) }]
  );
  await save('deleted', 100);
  await save('edited', 100);
  const listing = Storage.getConversationsList();
  await requested;
  await save('edited', 200);
  await save('new', 300);
  releaseList({ conversations: [] });

  assert.deepEqual((await listing).map(item => item.id), ['new', 'edited']);
  connected = false;
  assert.equal((await Storage.getConversation('new')).history[0].content, '300');
  assert.equal((await Storage.getConversation('edited')).history[0].content, '200');
  assert.equal(await Storage.getConversation('deleted'), null);
});

test('Storage.searchConversations busca en servidor sin descargar pendientes y combina locales sin sincronizar', async t => {
  const MCP = require('../../js/mcp.js');
  await clearConversations(Storage);
  await Storage.saveConversation(
    { id: 's_title', title: 'Informe financiero', createdAt: 100, updatedAt: 100 },
    [{ id: 'm1', role: 'user', content: 'Hola mundo' }]
  );
  await Storage.saveConversation(
    { id: 's_text', title: 'Charla general', createdAt: 200, updatedAt: 200 },
    [{ id: 'm2', role: 'assistant', content: 'Revisar el archivo Caddyfile del proxy' }]
  );
  await Storage.saveConversation(
    { id: 's_parts', title: 'Multimodal', createdAt: 300, updatedAt: 300 },
    [{ id: 'm3', role: 'user', content: [{ type: 'text', text: 'Fragmento multimodal secreto' }] }]
  );

  // Sin conexión busca en IndexedDB (títulos, texto y contenido multimodal).
  let connected = false;
  let getCalls = 0;
  t.mock.method(MCP.manager, 'isConnected', () => connected);
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    if (method === 'zerochat/conversations/search') {
      if (params.query === 'caddyfile') return { ids: ['s_remote'] };
      return { ids: [] };
    }
    if (method === 'zerochat/conversations/get') {
      getCalls += 1;
      if (params.id === 's_text' && params.knownUpdatedAt === 200) return { unchanged: true, updatedAt: 200 };
      return { conversation: null };
    }
    if (method === 'zerochat/conversations/save') return { conversation: params.conversation, conversationsRev: 'rev-1' };
    throw new Error(`Unexpected RPC ${method}`);
  });

  assert.deepEqual(Array.from(await Storage.searchConversations('caddyfile')).sort(), ['s_text']);
  assert.deepEqual(Array.from(await Storage.searchConversations('secreto')), ['s_parts']);
  assert.deepEqual(Array.from(await Storage.searchConversations('financiero')), ['s_title']);

  // Con servidor conectado consulta zerochat/conversations/search sin descargar conversaciones pendientes
  // y combina las coincidencias locales aún sin sincronizar (`s_text`).
  connected = true;
  assert.deepEqual(Array.from(await Storage.searchConversations('caddyfile')).sort(), ['s_remote', 's_text']);
  assert.equal(getCalls, 0);

  // Al abrir una conversación ya sincronizada envía knownUpdatedAt y reutiliza la copia local ante unchanged.
  await Storage.saveConversation(
    { id: 's_text', title: 'Charla general', createdAt: 200, updatedAt: 200 },
    [{ id: 'm2', role: 'assistant', content: 'Revisar el archivo Caddyfile del proxy' }]
  );
  const loaded = await Storage.getConversation('s_text');
  assert.equal(getCalls, 1);
  assert.equal(loaded.history[0].content, 'Revisar el archivo Caddyfile del proxy');

  connected = false;
  await clearConversations(Storage);
});

test('Storage guarda y recarga incrementalmente cuando el prefijo coincide y hace fallback si cambia', async t => {
  const MCP = require('../../js/mcp.js');
  await clearConversations(Storage);
  const saveCalls = [];
  const getCalls = [];
  let connected = true;
  let forceFullSave = false;
  t.mock.method(MCP.manager, 'isConnected', () => connected);
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    if (method === 'zerochat/conversations/save' || method === 'zerochat/conversations/append') {
      saveCalls.push({ method, ...params });
      if (method === 'zerochat/conversations/append' && forceFullSave) {
        forceFullSave = false;
        return { fullSaveRequired: true };
      }
      return { conversation: params.conversation, conversationsRev: `rev-${saveCalls.length}` };
    }
    if (method === 'zerochat/conversations/get') {
      getCalls.push(params);
      if (params.afterPosition === 3 && params.expectedPrevId === 'm3') {
        return {
          conversation: {
            id: 'inc_chat', title: 'Inc', createdAt: 100, updatedAt: 400, messageCount: 4,
            incremental: true, afterPosition: 3,
            history: [{ id: 'm4', role: 'assistant', content: 'cuatro' }]
          }
        };
      }
      return { conversation: null };
    }
    if (method === 'zerochat/conversations/list') {
      return { conversations: [{ id: 'inc_chat', title: 'Inc', createdAt: 100, updatedAt: 400, messageCount: 4 }] };
    }
    throw new Error(`Unexpected RPC ${method}`);
  });

  const m1 = { id: 'm1', role: 'user', content: 'uno' };
  const m2 = { id: 'm2', role: 'assistant', content: 'dos' };
  const m3 = { id: 'm3', role: 'user', content: 'tres' };
  await Storage.saveConversation({ id: 'inc_chat', title: 'Inc', createdAt: 100, updatedAt: 100 }, [m1, m2]);
  assert.equal(saveCalls.length, 1);
  assert.equal(saveCalls[0].method, 'zerochat/conversations/save');
  assert.equal(saveCalls[0].messages.length, 2);

  // Añadir m3 usa zerochat/conversations/append enviando solo [m3] con appendFrom=2 y prevMessageId='m2'
  // aunque el orden de claves de m1/m2 en memoria difiera del guardado (canonicalJson).
  await Storage.saveConversation(
    { id: 'inc_chat', title: 'Inc', createdAt: 100, updatedAt: 200 },
    [{ content: m1.content, role: m1.role, id: m1.id }, m2, m3]
  );
  assert.equal(saveCalls.length, 2);
  assert.equal(saveCalls[1].method, 'zerochat/conversations/append');
  assert.equal(saveCalls[1].appendFrom, 2);
  assert.equal(saveCalls[1].prevMessageId, 'm2');
  assert.deepEqual(saveCalls[1].messages.map(m => m.id), ['m3']);

  // Si el servidor pide fullSaveRequired, reintenta con zerochat/conversations/save completo.
  forceFullSave = true;
  await Storage.saveConversation({ id: 'inc_chat', title: 'Inc', createdAt: 100, updatedAt: 250 }, [m1, m2, m3, { id: 'm3b', role: 'assistant', content: '3b' }]);
  assert.equal(saveCalls.length, 4);
  assert.equal(saveCalls[2].method, 'zerochat/conversations/append');
  assert.equal(saveCalls[3].method, 'zerochat/conversations/save');
  assert.equal(saveCalls[3].messages.length, 4);

  // Editar un mensaje anterior (m1) envía el historial completo directamente.
  await Storage.saveConversation({ id: 'inc_chat', title: 'Inc', createdAt: 100, updatedAt: 300 }, [{ ...m1, content: 'uno editado' }, m2, m3]);
  assert.equal(saveCalls.length, 5);
  assert.equal(saveCalls[4].method, 'zerochat/conversations/save');

  // Tras marcarla pendiente (updatedAt remota 400), getConversation pide afterPosition=3 y concatena m4.
  await Storage.getConversationsList();
  const reloaded = await Storage.getConversation('inc_chat');
  assert.equal(getCalls.length, 1);
  assert.equal(getCalls[0].afterPosition, 3);
  assert.equal(getCalls[0].expectedPrevId, 'm3');
  assert.deepEqual(reloaded.history.map(m => m.id), ['m1', 'm2', 'm3', 'm4']);

  connected = false;
  await clearConversations(Storage);
});

test('Storage recompone la lista incremental sin borrar cabeceras que el servidor omite por intactas', async t => {
  const MCP = require('../../js/mcp.js');
  await clearConversations(Storage);
  const old = { id: 'list_old', title: 'Sale', createdAt: 1, updatedAt: 2, messageCount: 0 };
  const keep = { id: 'list_keep', title: 'Sigue', createdAt: 1, updatedAt: 3, messageCount: 0 };
  const edited = { id: 'list_edit', title: 'Antes', createdAt: 1, updatedAt: 4, messageCount: 0 };
  const added = { ...old, id: 'list_new', title: 'Entra' };
  const calls = [];
  const replies = [
    { snapshot: 'first', totalCount: 3, conversations: [old, keep, edited] },
    { snapshot: 'second', totalCount: 3, deletedIds: [old.id], conversations: [added, { ...edited, title: 'Después' }] },
    { conversations: [keep] }
  ];
  t.mock.method(MCP.manager, 'isConnected', () => true);
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    assert.equal(method, 'zerochat/conversations/list');
    calls.push(params);
    return replies.shift();
  });

  await Storage.getConversationsList();
  const next = await Storage.getConversationsList();
  assert.deepEqual(next.map(({ id, title }) => [id, title]), [
    [edited.id, 'Después'], [keep.id, keep.title], [added.id, added.title]
  ]);
  assert.deepEqual((await Storage.getConversationsList()).map(item => item.id), [keep.id]);
  assert.deepEqual(calls, [{ sinceSnapshot: '' }, { sinceSnapshot: 'first' }, { sinceSnapshot: 'second' }]);
});

test('Storage.saveRemoteConversation sube como blob la captura inline y no la repite en el siguiente guardado', async () => {
  const calls = [];
  const backend = async (method, params) => {
    calls.push({ method, params });
    return { ok: true };
  };
  const dataUrl = `data:image/png;base64,${Buffer.alloc(1024, 7).toString('base64')}`;
  const messages = [{ id: 't1', role: 'tool', content: 'captura', tool_call_id: 'call_1', images: [{ dataUrl, mimeType: 'image/png', url: 'http://example.com' }] }];

  await Storage.saveRemoteConversation(backend, { id: 'conv_inline_image', title: 'Captura' }, messages);
  await Storage.saveRemoteConversation(backend, { id: 'conv_inline_image', title: 'Captura' }, messages);

  const puts = calls.filter(c => c.method === 'zerochat/blobs/put');
  assert.equal(puts.length, 1);
  const saves = calls.filter(c => c.method === 'zerochat/conversations/save');
  assert.equal(saves.length, 2, 'Cada guardado es una sola petición');
  const [image] = saves[0].params.messages[0].images;
  assert.equal(image.blobId, puts[0].params.id);
  assert.equal(image.size, 1024, 'El tamaño guardado son los bytes decodificados, no la longitud base64');
  assert.equal(image.dataUrl, undefined);
  assert.equal(messages[0].images[0].dataUrl, dataUrl);
});

test('Storage.hydrateRemoteImages deduplica blobs y evita que saveRemoteConversation los re-suba', async () => {
  const calls = [];
  const rawB64 = Buffer.from('imagen-compartida').toString('base64');
  const blobId = 'b'.repeat(64);
  const backend = async (method, params) => {
    calls.push({ method, params });
    if (method === 'zerochat/blobs/get') {
      return { blob: { id: blobId, mimeType: 'image/png', size: 17, data: rawB64 } };
    }
    return { ok: true };
  };
  const history = [
    { id: 'm1', role: 'user', content: 'uno', images: [{ blobId, mimeType: 'image/png' }] },
    { id: 'm2', role: 'user', content: 'dos', images: [{ blobId, mimeType: 'image/png' }] }
  ];

  await Storage.hydrateRemoteImages(backend, history);
  assert.equal(calls.filter(c => c.method === 'zerochat/blobs/get').length, 1, 'Solo descarga una vez cada blobId único');
  assert.equal(history[0].images[0].dataUrl, `data:image/png;base64,${rawB64}`);
  assert.equal(history[1].images[0].dataUrl, `data:image/png;base64,${rawB64}`);

  calls.length = 0;
  await Storage.saveRemoteConversation(backend, { id: 'conv_headless_reuse', title: 'Reuse' }, history);
  assert.equal(calls.filter(c => c.method === 'zerochat/blobs/put').length, 0, 'No re-sube un blob recién hidratado del mismo backend');
  const saved = calls.find(c => c.method === 'zerochat/conversations/save');
  assert.equal(saved.params.messages[0].images[0].blobId, blobId);
  assert.equal(saved.params.messages[0].images[0].dataUrl, undefined);
});

test('Storage - clearAllStorage elimina datos RAG y cachés sin borrar bases ajenas', async () => {
  const db = await Database.openDatabase();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(Database.STORES.ragDocuments, 'readwrite');
    tx.objectStore(Database.STORES.ragDocuments).put({ id: 'document', content: 'test' });
    tx.oncomplete = resolve;
    tx.onerror = reject;
  });
  await new Promise(resolve => {
    const request = indexedDB.open('unrelated-file-origin-database');
    request.onsuccess = () => { request.result.close(); resolve(); };
  });
  const originalCaches = global.caches;
  const deleted = [];
  global.caches = { keys: async () => ['webllm/model', 'webllm/wasm'], delete: async name => { deleted.push(name); return true; } };
  try {
    assert.equal(await Storage.clearAllStorage(), true);
    assert.deepEqual(await indexedDB.databases(), [{ name: 'unrelated-file-origin-database', version: 1 }]);
    assert.deepEqual(deleted.sort(), ['webllm/model', 'webllm/wasm']);
  } finally {
    global.caches = originalCaches;
    await Database.closeDatabase();
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase('unrelated-file-origin-database');
      request.onsuccess = resolve;
      request.onerror = () => reject(request.error);
    });
  }
});

test('Storage - clearAllStorage tolera Service Worker no disponible e informa errores de caché sin saltar IndexedDB', async () => {
  await Database.openDatabase();
  const originalCaches = global.caches;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(global, 'navigator');
  global.caches = { keys: async () => { throw new Error('Storage denied'); } };
  try {
    assert.equal(await Storage.clearAllStorage(), false);
    assert.match(Storage.getLastClearAllStorageError(), /^Cache Storage: Storage denied$/);
    assert.deepEqual(await indexedDB.databases(), []);

    global.caches = originalCaches;
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: {
        serviceWorker: {
          getRegistrations: async () => {
            throw new Error("Failed to get ServiceWorkerRegistration objects: The URL protocol of the current origin ('null') is not supported.");
          }
        }
      }
    });
    assert.equal(await Storage.clearAllStorage(), true);
  } finally {
    global.caches = originalCaches;
    if (navigatorDescriptor) Object.defineProperty(global, 'navigator', navigatorDescriptor);
    else delete global.navigator;
  }
});

test('Storage.saveConversation adopta en local el updatedAt devuelto por el servidor aunque el reloj cliente vaya adelantado', async t => {
  const MCP = require('../../js/mcp.js');
  await clearConversations(Storage);
  let connected = true;
  t.mock.method(MCP.manager, 'isConnected', () => connected);
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    if (method === 'zerochat/conversations/save') {
      return { conversation: { ...params.conversation, updatedAt: 5000 } };
    }
    throw new Error(`Unexpected RPC ${method}`);
  });

  try {
    const res = await Storage.saveConversation(
      { id: 'clock_skew_conv', title: 'Clock', createdAt: 1000, updatedAt: 99999 },
      [{ id: 'm1', role: 'user', content: '/usage' }]
    );
    assert.deepEqual(res, { saved: true, updatedAt: 5000 });
    connected = false;
    const list = await Storage.getConversationsList();
    assert.equal(list.find(c => c.id === 'clock_skew_conv')?.updatedAt, 5000);
  } finally {
    connected = false;
    await clearConversations(Storage);
  }
});

test('Storage no pide cola incremental sobre mensajes locales no sincronizados ni tras marcarlos pendientes', async t => {
  const MCP = require('../../js/mcp.js');
  await clearConversations(Storage);
  let connected = false;
  const getParams = [];
  const serverConv = {
    id: 'offline_diverge',
    title: 'Diverge',
    createdAt: 100,
    updatedAt: 300,
    messageCount: 3,
    history: [
      { id: 'm1', role: 'user', content: 'versión servidor' },
      { id: 'm2', role: 'assistant', content: 'respuesta servidor' },
      { id: 'm3', role: 'user', content: 'turno nuevo servidor' }
    ]
  };
  t.mock.method(MCP.manager, 'isConnected', () => connected);
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    if (method === 'zerochat/conversations/list') {
      const { history: _h, ...header } = serverConv;
      return { conversations: [header] };
    }
    if (method === 'zerochat/conversations/get') {
      getParams.push(params);
      // Si el cliente pidiera afterPosition con el mismo id m2, el servidor solo devolvería m3 y corrompería m1.
      if (params.afterPosition === 2 && params.expectedPrevId === 'm2') {
        return { conversation: { ...serverConv, incremental: true, afterPosition: 2, history: [serverConv.history[2]] } };
      }
      return { conversation: serverConv };
    }
    throw new Error(`Unexpected RPC ${method}`);
  });

  try {
    // 1. Edición offline más antigua que el servidor, leída directamente sin listar antes.
    await Storage.saveConversation(
      { id: 'offline_diverge', title: 'Diverge', createdAt: 100, updatedAt: 200 },
      [
        { id: 'm1', role: 'user', content: 'edición offline descartada' },
        { id: 'm2', role: 'assistant', content: 'respuesta servidor' }
      ]
    );
    connected = true;
    const direct = await Storage.getConversation('offline_diverge');
    assert.equal(getParams[0].afterPosition, undefined);
    assert.equal(direct.history[0].content, 'versión servidor');

    // 2. Edición offline más antigua marcada como messagesPending por getConversationsList antes de abrirla.
    connected = false;
    await Storage.saveConversation(
      { id: 'offline_diverge', title: 'Diverge', createdAt: 100, updatedAt: 250 },
      [
        { id: 'm1', role: 'user', content: 'otra edición offline descartada' },
        { id: 'm2', role: 'assistant', content: 'respuesta servidor' }
      ]
    );
    connected = true;
    getParams.length = 0;
    await Storage.getConversationsList();
    const afterList = await Storage.getConversation('offline_diverge');
    assert.equal(getParams[0].afterPosition, undefined);
    assert.equal(afterList.history[0].content, 'versión servidor');
    assert.equal(afterList.history.length, 3);
  } finally {
    connected = false;
    await clearConversations(Storage);
  }
});

test('Storage.getConversationsList no sobrescribe cabeceras actualizadas en paralelo por writePendingHeaders', async t => {
  const MCP = require('../../js/mcp.js');
  await clearConversations(Storage);
  let connected = true;
  t.mock.method(MCP.manager, 'isConnected', () => connected);
  const remoteHeader = { id: 'race_pending', title: 'Remota', createdAt: 100, updatedAt: 200, messageCount: 1 };
  const remoteFull = { ...remoteHeader, history: [{ id: 'm2', role: 'user', content: 'descargada' }] };
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    if (method === 'zerochat/conversations/list') return { conversations: [remoteHeader] };
    if (method === 'zerochat/conversations/get') return { conversation: remoteFull };
    if (method === 'zerochat/conversations/save') return { conversation: params.conversation };
    throw new Error(`Unexpected RPC ${method}`);
  });

  // Guarda versión inicial sincronizada (updatedAt 100).
  await Storage.saveConversation(
    { id: 'race_pending', title: 'Inicial', createdAt: 100, updatedAt: 100 },
    [{ id: 'm1', role: 'user', content: 'inicial' }]
  );

  // Intercepta openDatabase para descargar la conversación completa justo entre la lectura local y writePendingHeaders.
  const originalOpen = Database.openDatabase;
  let openCount = 0;
  let raced = false;
  t.mock.method(Database, 'openDatabase', async () => {
    openCount += 1;
    // En getConversationsList: 1=before, 2=localRecords, 3=writePendingHeaders.
    if (openCount === 3 && !raced) {
      raced = true;
      await Storage.getConversation('race_pending');
    }
    return originalOpen();
  });

  try {
    const listed = await Storage.getConversationsList();
    const item = listed.find(c => c.id === 'race_pending');
    assert.equal(item.updatedAt, 200);
    assert.equal(item.messagesPending, undefined, 'writePendingHeaders no debe remarcar messagesPending sobre la descarga paralela');
  } finally {
    connected = false;
    await clearConversations(Storage);
  }
});

test('Storage.saveConversation unifica retorno inválido y con deferLocal no expone ventana synced:false ni pisa versiones más nuevas', async t => {
  const MCP = require('../../js/mcp.js');
  await clearConversations(Storage);
  assert.deepEqual(await Storage.saveConversation({}), { saved: false, updatedAt: null });

  let connected = true;
  const rpcCalls = [];
  const serverRecord = { id: 'defer_conv', title: 'Defer', createdAt: 100, updatedAt: 500, messageCount: 1 };
  t.mock.method(MCP.manager, 'isConnected', () => connected);
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    rpcCalls.push(method);
    if (method === 'zerochat/conversations/save') {
      return { conversation: { ...params.conversation, updatedAt: 500 } };
    }
    if (method === 'zerochat/conversations/list') return { conversations: [serverRecord] };
    throw new Error(`Unexpected RPC ${method}`);
  });

  const blockBgWrite = Promise.withResolvers();
  const bgWriteStarted = Promise.withResolvers();
  const bgWriteDone = Promise.withResolvers();
  const originalOpen = Database.openDatabase;
  let interceptNextOpen = true;
  t.mock.method(Database, 'openDatabase', async () => {
    if (interceptNextOpen) {
      interceptNextOpen = false;
      bgWriteStarted.resolve();
      await blockBgWrite.promise;
      const db = await originalOpen();
      const origTx = db.transaction.bind(db);
      return new Proxy(db, {
        get(target, prop) {
          if (prop !== 'transaction') return Reflect.get(target, prop, target);
          return (...args) => {
            const tx = origTx(...args);
            tx.addEventListener('complete', () => bgWriteDone.resolve(), { once: true });
            tx.addEventListener('abort', () => bgWriteDone.resolve(), { once: true });
            return tx;
          };
        }
      });
    }
    return originalOpen();
  });

  try {
    const res = await Storage.saveConversation(
      { id: 'defer_conv', title: 'Defer', createdAt: 100, updatedAt: 400 },
      [{ id: 'm1', role: 'user', content: 'paso 0' }],
      { deferLocal: true }
    );
    assert.deepEqual(res, { saved: true, updatedAt: 500 });
    await bgWriteStarted.promise;

    // Mientras la escritura diferida sigue pendiente, getConversationsList no re-sube la conversación.
    rpcCalls.length = 0;
    await Storage.getConversationsList();
    assert.deepEqual(rpcCalls, ['zerochat/conversations/list']);

    // Si entretanto llega una versión más nueva (updatedAt 600), la escritura diferida antigua (500) no la pisa.
    connected = false;
    await Storage.saveConversation(
      { id: 'defer_conv', title: 'Más nueva', createdAt: 100, updatedAt: 600 },
      [{ id: 'm1', role: 'user', content: 'paso 1' }]
    );
    blockBgWrite.resolve();
    await bgWriteDone.promise;
    const current = await Storage.getConversation('defer_conv');
    assert.equal(current.updatedAt, 600);
    assert.equal(current.history[0].content, 'paso 1');
  } finally {
    blockBgWrite.resolve();
    connected = false;
    await clearConversations(Storage);
  }
});

test('Storage.renameConversation rechaza títulos en blanco, bloquea cabeceras sin descargar offline y sincroniza las descargadas', async t => {
  const MCP = require('../../js/mcp.js');
  await clearConversations(Storage);
  let connected = true;
  const rpcCalls = [];
  const serverConvs = new Map([
    ['pend_ren', {
      id: 'pend_ren', title: 'Original', createdAt: 100, updatedAt: 200, messageCount: 2,
      history: [{ id: 'm1', role: 'user', content: 'uno' }, { id: 'm2', role: 'assistant', content: 'dos' }]
    }],
    ['dl_ren', {
      id: 'dl_ren', title: 'Descargada', createdAt: 100, updatedAt: 200, messageCount: 1,
      history: [{ id: 'm1', role: 'user', content: 'hola' }]
    }]
  ]);
  t.mock.method(MCP.manager, 'isConnected', () => connected);
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    rpcCalls.push({ method, params });
    if (method === 'zerochat/conversations/list') {
      return { conversations: [...serverConvs.values()].map(({ history: _h, ...header }) => header) };
    }
    if (method === 'zerochat/conversations/rename') {
      const conv = serverConvs.get(params.id);
      conv.title = params.title;
      conv.updatedAt = 500;
      return { renamed: true, updatedAt: 500 };
    }
    if (method === 'zerochat/conversations/save') {
      serverConvs.set(params.conversation.id, { ...params.conversation, history: params.messages, updatedAt: 500 });
      return { conversation: { ...params.conversation, updatedAt: 500 } };
    }
    if (method === 'zerochat/conversations/get') return { conversation: serverConvs.get(params.id) || null };
    throw new Error(`Unexpected RPC ${method}`);
  });

  try {
    // 1. Títulos vacíos, solo espacios, no string o que superan MAX_CONVERSATION_TITLE_LENGTH (N+1) no llaman al servidor ni tocan IndexedDB.
    await Storage.getConversationsList();
    await Storage.getConversation('dl_ren');
    rpcCalls.length = 0;
    assert.equal(await Storage.renameConversation('pend_ren', '   '), false);
    assert.equal(await Storage.renameConversation('pend_ren', null), false);
    await assert.rejects(
      Storage.renameConversation('pend_ren', 't'.repeat(Storage.MAX_CONVERSATION_TITLE_LENGTH + 1)),
      /cannot exceed 256 characters/
    );
    assert.deepEqual(rpcCalls, []);

    // 2. Sin conexión, una cabecera no descargada rechaza con CONVERSATION_NOT_DOWNLOADED; una descargada acepta N, rechaza N+1 y se sube al conectar.
    connected = false;
    t.mock.method(Date, 'now', () => 300);
    await assert.rejects(
      Storage.renameConversation('pend_ren', 'Offline'),
      error => error?.code === Storage.CONVERSATION_NOT_DOWNLOADED
    );
    await assert.rejects(
      Storage.renameConversation('dl_ren', 't'.repeat(Storage.MAX_CONVERSATION_TITLE_LENGTH + 1)),
      /cannot exceed 256 characters/
    );
    const maxTitle = 'a'.repeat(Storage.MAX_CONVERSATION_TITLE_LENGTH);
    assert.equal(await Storage.renameConversation('dl_ren', maxTitle), true);
    assert.equal((await Storage.getConversationsList()).find(c => c.id === 'dl_ren')?.title, maxTitle);
    assert.equal(await Storage.renameConversation('dl_ren', '  Renombrada offline  '), true);
    connected = true;
    rpcCalls.length = 0;
    const listed = await Storage.getConversationsList();
    assert.deepEqual(rpcCalls.map(c => c.method), ['zerochat/conversations/list', 'zerochat/conversations/save']);
    assert.equal(serverConvs.get('dl_ren').title, 'Renombrada offline');
    assert.equal(listed.find(c => c.id === 'dl_ren')?.title, 'Renombrada offline');
    assert.equal(listed.find(c => c.id === 'dl_ren')?.updatedAt, 500);

    // 3. Una conversación descargada que recibe mensajes remotos nuevos queda messagesPending conservando sus
    // mensajes locales; renombrar sin conexión rechaza para no pisar los mensajes remotos al reconectar.
    serverConvs.set('dl_ren', {
      id: 'dl_ren', title: 'Renombrada offline', createdAt: 100, updatedAt: 600, messageCount: 2,
      history: [{ id: 'm1', role: 'user', content: 'hola' }, { id: 'm2', role: 'assistant', content: 'nuevo' }]
    });
    await Storage.getConversationsList();
    connected = false;
    await assert.rejects(
      Storage.renameConversation('dl_ren', 'Pisar'),
      error => error?.code === Storage.CONVERSATION_NOT_DOWNLOADED
    );
    connected = true;
    await Storage.getConversationsList();
    assert.equal(serverConvs.get('dl_ren').history.length, 2);
  } finally {
    connected = false;
    await clearConversations(Storage);
  }
});

test('Storage.getConversationsList relee IndexedDB tras uploadUnsynced para devolver el updatedAt del servidor', async t => {
  const MCP = require('../../js/mcp.js');
  await clearConversations(Storage);
  let connected = false;
  t.mock.method(MCP.manager, 'isConnected', () => connected);
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    if (method === 'zerochat/conversations/list') return { conversations: [] };
    if (method === 'zerochat/conversations/save') {
      return { conversation: { ...params.conversation, updatedAt: 777 } };
    }
    throw new Error(`Unexpected RPC ${method}`);
  });

  try {
    await Storage.saveConversation(
      { id: 'skew_upload', title: 'Local', createdAt: 100, updatedAt: 99999 },
      [{ id: 'm1', role: 'user', content: 'hola' }]
    );
    connected = true;
    const list = await Storage.getConversationsList();
    assert.equal(list.find(c => c.id === 'skew_upload')?.updatedAt, 777);
  } finally {
    connected = false;
    await clearConversations(Storage);
  }
});

test('Storage preserva campos extra y valores falsy en mensajes y extrae el MIME real de dataUrl en runner sin consultar blobs/has', async () => {
  await clearConversations(Storage);
  // 1. Campos extra nuevos y valores falsy (false, 0) sobreviven en IndexedDB igual que en SQLite.
  await Storage.saveConversation({ id: 'extra_fields', title: 'Extra' }, [
    { id: 'm1', role: 'user', content: 'hola', cliCommand: false, customFlag: 0, extraMeta: { version: 2 } }
  ]);
  const loaded = await Storage.getConversation('extra_fields');
  assert.equal(loaded.history[0].cliCommand, false);
  assert.equal(loaded.history[0].customFlag, 0);
  assert.deepEqual(loaded.history[0].extraMeta, { version: 2 });

  // 2. En el runner, externalizeInlineImages extrae el MIME del dataUrl si img.mimeType falta,
  // no consulta zerochat/blobs/has y usa append en pasos siguientes con capturas inline.
  const calls = [];
  const backend = async (method, params) => {
    calls.push({ method, params });
    return { conversation: params.conversation };
  };
  const pngUrl = `data:image/png;base64,${Buffer.from('png-inline-bytes').toString('base64')}`;
  const m1 = { id: 'r1', role: 'tool', content: 'ok', images: [{ dataUrl: pngUrl }] };
  const m2 = { id: 'r2', role: 'assistant', content: 'hecho' };
  const m3 = { id: 'r3', role: 'user', content: 'siguiente', images: [{ blobId: 'f'.repeat(64), mimeType: 'image/png' }] };

  await Storage.saveRemoteConversation(backend, { id: 'runner_mime', title: 'Runner' }, [m1]);
  assert.equal(calls.find(c => c.method === 'zerochat/blobs/put')?.params.mimeType, 'image/png');
  assert.equal(calls.find(c => c.method === 'zerochat/conversations/save')?.params.messages[0].images[0].mimeType, 'image/png');

  calls.length = 0;
  // Paso siguiente con m1 clonado (como entrega ChatState.get): usa append sin re-subir ni consultar blobs/has.
  await Storage.saveRemoteConversation(backend, { id: 'runner_mime', title: 'Runner' }, [{ ...m1, images: [{ ...m1.images[0] }] }, m2, m3]);
  assert.deepEqual(calls.map(c => c.method), ['zerochat/conversations/append']);
  await clearConversations(Storage);
});

test('Storage.getConversation no marca syncedBlobIds ni guarda en IndexedDB un blob remoto cuyo hash no coincide', async t => {
  const MCP = require('../../js/mcp.js');
  await clearConversations(Storage);
  let connected = true;
  const wrongId = 'c'.repeat(64);
  const badPayload = Buffer.from('contenido-corrupto').toString('base64');
  let getBlobCalls = 0;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(MCP.manager, 'isConnected', () => connected);
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    if (method === 'zerochat/conversations/get') {
      return {
        conversation: {
          id: 'bad_blob_conv', title: 'Bad Blob', createdAt: 100, updatedAt: 200, messageCount: 1,
          history: [{ id: 'm1', role: 'user', content: 'img', images: [{ blobId: wrongId, mimeType: 'image/png' }] }]
        }
      };
    }
    if (method === 'zerochat/blobs/get') {
      getBlobCalls += 1;
      return { blob: { id: wrongId, mimeType: 'image/png', size: 18, data: badPayload } };
    }
    if (method === 'zerochat/blobs/has') return { existing: [], missing: params.ids };
    if (method === 'zerochat/conversations/save') return { conversation: params.conversation };
    throw new Error(`Unexpected RPC ${method}`);
  });

  try {
    const conv = await Storage.getConversation('bad_blob_conv');
    assert.equal(getBlobCalls, 1);
    assert.equal(conv.history[0].images[0].dataUrl, undefined);
    assert.equal(await Storage.getBlob(wrongId), null);
  } finally {
    connected = false;
    await clearConversations(Storage);
  }
});

test('Storage.clearAllStorage reinicia el cursor incremental de cabeceras remotas', async t => {
  const MCP = require('../../js/mcp.js');
  await clearConversations(Storage);
  const calls = [];
  t.mock.method(MCP.manager, 'isConnected', () => true);
  t.mock.method(MCP.manager, 'request', async (method, params) => {
    if (method === 'zerochat/conversations/list') {
      calls.push(params);
      return { snapshot: 'snap-1', totalCount: 0, conversations: [] };
    }
    throw new Error(`Unexpected RPC ${method}`);
  });

  await Storage.getConversationsList();
  assert.equal(await Storage.clearAllStorage(), true);
  await Storage.getConversationsList();
  assert.deepEqual(calls, [{ sinceSnapshot: '' }, { sinceSnapshot: '' }]);
});
