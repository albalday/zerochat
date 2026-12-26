const test = require('node:test');
const assert = require('node:assert/strict');
const HeadlessAdapters = require('../../js/headless-adapters.js');
const ToolCards = require('../../js/tool-cards.js');

test('HeadlessAdapters - createHeadlessTurnView delega autorizaciones al responder activo, al inyectado o deniega por defecto', async () => {
  globalThis.ChatToolCards = ToolCards;
  ToolCards.setAuthorizationResponder(name => (name === 'read_file' ? 'allow_session' : 'deny'));
  try {
    const view = HeadlessAdapters.createHeadlessTurnView();
    const card = view.cards.open('read_file', {}, 'inv_1');
    assert.equal(card.element, null);
    assert.equal(typeof card.complete, 'function');
    assert.equal(await card.requestAuthorization({ function: { name: 'read_file' } }, { name: 'read_file' }), 'allow_session');
    assert.equal(await card.requestAuthorization({ function: { name: 'run_command' } }, { name: 'run_command' }), 'deny');
  } finally {
    ToolCards.setAuthorizationResponder(null);
  }

  const customView = HeadlessAdapters.createHeadlessTurnView({ getAuthorizationResponder: () => (name => (name === 'write_file' ? 'allow_once' : 'deny')) });
  assert.equal(await customView.cards.open('write_file', {}, 'inv_2').requestAuthorization({ function: { name: 'write_file' } }, { name: 'write_file' }), 'allow_once');

  const noResponderView = HeadlessAdapters.createHeadlessTurnView();
  assert.equal(await noResponderView.cards.open('write_file', {}, 'inv_3').requestAuthorization({ function: { name: 'write_file' } }, { name: 'write_file' }), 'deny');
});

test('HeadlessAdapters - createHeadlessConversationStore interactúa con el backend RPC', async () => {
  assert.throws(() => HeadlessAdapters.createHeadlessConversationStore(null), /must be a function/);

  const calls = [];
  const fakeBackend = async (method, params) => {
    calls.push({ method, params });
    if (method === 'zerochat/conversations/get') {
      return { conversation: { id: params.id, title: 'Test Conv', messages: [] } };
    }
    if (method === 'zerochat/conversations/save') {
      return { ok: true };
    }
    return null;
  };

  const store = HeadlessAdapters.createHeadlessConversationStore(fakeBackend);

  const empty = await store.getConversation('');
  assert.equal(empty, null);

  const conv = await store.getConversation('conv_123');
  assert.deepEqual(conv, { id: 'conv_123', title: 'Test Conv', messages: [] });
  assert.equal(calls[0].method, 'zerochat/conversations/get');
  assert.equal(calls[0].params.id, 'conv_123');

  const savedEmpty = await store.saveConversation({});
  assert.equal(savedEmpty, false);

  const saved = await store.saveConversation({ id: 'conv_123', title: 'Updated' }, [{ role: 'user', content: 'hello' }]);
  assert.equal(saved, true);
  assert.equal(calls[1].method, 'zerochat/conversations/save');
  assert.equal(calls[1].params.conversation.id, 'conv_123');
  assert.equal(calls[1].params.messages.length, 1);

  // Una captura guardada como blob vuelve con su dataUrl al reanudar la conversación.
  const blobs = new Map();
  const blobBackend = async (method, params) => {
    if (method === 'zerochat/blobs/put') blobs.set(params.id, { id: params.id, mimeType: params.mimeType, data: params.data.split(',')[1] });
    if (method === 'zerochat/blobs/get') return { blob: blobs.get(params.id) || null };
    return { ok: true };
  };
  const dataUrl = `data:image/png;base64,${Buffer.from('captura').toString('base64')}`;
  const saveCalls = [];
  const recordingBackend = async (method, params) => {
    saveCalls.push({ method, params });
    return blobBackend(method, params);
  };
  await HeadlessAdapters.createHeadlessConversationStore(recordingBackend)
    .saveConversation({ id: 'conv_img', title: 'Img' }, [{ id: 't1', role: 'tool', content: 'ok', images: [{ dataUrl, mimeType: 'image/png' }] }]);
  const savedImage = saveCalls.find(c => c.method === 'zerochat/conversations/save').params.messages[0].images[0];
  assert.equal(savedImage.dataUrl, undefined);
  const loadBackend = async (method, params) => (method === 'zerochat/conversations/get'
    ? { conversation: { id: 'conv_img', history: [{ id: 't1', role: 'tool', content: 'ok', images: [{ blobId: savedImage.blobId, mimeType: 'image/png' }] }] } }
    : blobBackend(method, params));
  const loaded = await HeadlessAdapters.createHeadlessConversationStore(loadBackend).getConversation('conv_img');
  assert.equal(loaded.history[0].images[0].dataUrl, dataUrl);
});

test('HeadlessAdapters guarda la cola confirmada y conserva el historial con un servidor anterior', async () => {
  const calls = [];
  const previous = { id: 'm1', role: 'user', content: 'primero' };
  const next = { id: 'm2', role: 'assistant', content: 'segundo' };
  const last = { id: 'm3', role: 'user', content: 'tercero' };
  const meta = { id: 'conv_incremental' };
  let legacy = false;
  const store = HeadlessAdapters.createHeadlessConversationStore(async (method, params) => {
    calls.push({ method, params });
    if (method === 'zerochat/conversations/get') return { conversation: { ...meta, history: [previous] } };
    if (method === 'zerochat/conversations/append' && legacy) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    return { conversation: meta };
  });

  const { history } = await store.getConversation(meta.id);
  await store.saveConversation(meta, [...history, next]);
  assert.deepEqual(calls[1], {
    method: 'zerochat/conversations/append',
    params: { conversation: meta, messages: [next], appendFrom: 1, prevMessageId: previous.id }
  });

  legacy = true;
  await store.saveConversation(meta, [...history, next, last]);
  assert.deepEqual(calls.slice(2).map(call => call.method), ['zerochat/conversations/append', 'zerochat/conversations/save']);
  assert.deepEqual(calls[3].params.messages, [previous, next, last]);
});
