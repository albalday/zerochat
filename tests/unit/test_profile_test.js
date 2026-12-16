const test = require('node:test');
const assert = require('node:assert/strict');
const ProfileCheck = require('../../js/profile-check.js');

// La prueba recorre ChatAPI y el adaptador reales; solo se simula el servidor (fetch) con respuestas en streaming.
const SETTINGS = { apiType: 'openai', apiUrl: 'http://localhost:1234/v1', apiKey: '', model: 'gemma', temperature: '0.7', reasoningEffort: 'medium' };
const sse = (...deltas) => new Response(
  `${deltas.map(delta => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`).join('')}data: [DONE]\n\n`,
  { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
);
const toolCall = { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'get_current_time', arguments: '{}' } }] };

/** Simula el servidor: `reply(payload, call)` devuelve la respuesta de cada POST. Devuelve los payloads recibidos. */
function serve(t, reply) {
  const payloads = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const payload = JSON.parse(init.body);
    payloads.push(payload);
    return reply(payload, payloads.length);
  });
  return payloads;
}

test('ProfileTest - prueba la respuesta y la llamada a la herramienta e informa de lo que llega en vivo', async t => {
  const payloads = serve(t, payload => (payload.tools ? sse(toolCall) : sse({ reasoning_content: 'pienso' }, { content: 'O' }, { content: 'K' })));
  const events = [];
  const results = await ProfileCheck.testConnection(SETTINGS, { onEvent: event => events.push(event) });

  assert.equal(results.chat.status, 'ok');
  assert.equal(results.chat.reasoning, true);
  assert.deepEqual([results.tools.status, results.tools.toolName], ['called', 'get_current_time']);
  assert.equal(payloads[0].tools, undefined, 'La primera petición no lleva herramientas');
  assert.equal(payloads[1].tools[0].function.name, 'get_current_time');
  assert.equal(events.filter(event => event.type === 'text').at(-1).text, 'OK');
  assert.ok(events.some(event => event.type === 'tool' && event.name === 'get_current_time'));
});

test('ProfileTest - distingue el modelo que no llama a la herramienta del servidor que la rechaza', async t => {
  serve(t, () => sse({ content: 'Son las diez' }));
  assert.equal((await ProfileCheck.testConnection(SETTINGS)).tools.status, 'not_called');

  // Como en el chat, ChatAPI repite la petición sin herramientas si el servidor las rechaza.
  const payloads = serve(t, payload => (payload.tools
    ? new Response(JSON.stringify({ error: { message: 'tools are not supported' } }), { status: 400 })
    : sse({ content: 'OK' })));
  assert.equal((await ProfileCheck.testConnection(SETTINGS)).tools.status, 'rejected');
  assert.equal(payloads.at(-1).tools, undefined);
});

test('ProfileTest - si la respuesta falla no prueba la herramienta, y detenerla la da por cancelada', async t => {
  const payloads = serve(t, () => new Response('Unauthorized', { status: 401 }));
  const failed = await ProfileCheck.testConnection(SETTINGS);
  assert.equal(failed.chat.status, 'error');
  assert.match(failed.chat.message, /401/);
  assert.equal(failed.tools.status, 'skipped');
  assert.equal(payloads.length, 1);

  const controller = new AbortController();
  serve(t, () => {
    controller.abort();
    return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  });
  const cancelled = await ProfileCheck.testConnection(SETTINGS, { signal: controller.signal });
  assert.equal(cancelled.chat.status, 'cancelled');
  assert.equal(cancelled.tools.status, 'skipped');

  // Una señal ya abortada antes de empezar propaga el aborto sin lanzar peticiones.
  const preAborted = new AbortController();
  preAborted.abort();
  let preAbortedCalls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    preAbortedCalls += 1;
    assert.equal(init?.signal?.aborted, true);
    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  });
  const alreadyCancelled = await ProfileCheck.testConnection(SETTINGS, { signal: preAborted.signal });
  assert.equal(alreadyCancelled.chat.status, 'cancelled');
  assert.equal(alreadyCancelled.tools.status, 'skipped');
  assert.ok(preAbortedCalls <= 1);
});
