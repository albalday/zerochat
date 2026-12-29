const { test } = require('node:test');
const assert = require('node:assert/strict');
const Api = require('../../js/api.js');
const { mockFetch, sseResponse } = require('../helpers/network-mock.js');

test('Api - streamChatCompletion publica estados sin exponer el pensamiento, reenvía solo reasoningReplay de campo y respeta AbortSignal', async t => {
  const controller = new AbortController();
  controller.abort();
  const aborted = await Api.streamChatCompletion({
    apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test',
    messages: [{ role: 'user', content: 'test' }], signal: controller.signal
  });
  assert.deepEqual(aborted, {
    accumulatedText: '', accumulatedReasoning: '', reasoningReplay: null,
    stats: null, toolCalls: null, truncated: false, recoveredReason: '', adjustedReasoningEffort: ''
  });

  const states = [];
  const reasoningChunks = [];
  const logEvents = [];
  mockFetch(t, async () => sseResponse([
    { choices: [{ delta: { reasoning: 'private ' } }] },
    { choices: [{ delta: { reasoning_content: 'chain' } }] },
    { choices: [{ delta: { content: 'Visible' } }] }
  ]));
  const res = await Api.streamChatCompletion({
    apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test', messages: [],
    onGenerationStatus: status => states.push(status),
    onReasoningChunk: chunk => reasoningChunks.push(chunk),
    onLog: entry => logEvents.push(entry)
  });
  assert.equal(res.accumulatedText, 'Visible');
  assert.deepEqual(states.map(status => status.phase), ['connecting', 'thinking', 'generating']);
  assert.equal(states.some(status => JSON.stringify(status).includes('private')), false);
  assert.deepEqual(reasoningChunks, ['private ', 'chain']);
  assert.equal(logEvents.filter(l => l.type === 'thinking').length, 0);
  assert.deepEqual(res.reasoningReplay, { field: 'reasoning_content', text: 'private chain' });

  // Las etiquetas <think> en el texto no tienen campo en el que devolverlas.
  mockFetch(t, async () => sseResponse([{ choices: [{ delta: { content: '<think>oculto</think>Hecho' } }] }]));
  const fromTags = await Api.streamChatCompletion({ apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test', messages: [] });
  assert.equal(fromTags.accumulatedReasoning, 'oculto');
  assert.equal(fromTags.reasoningReplay, null);
});

test('Api - createReasoningTagSplitter separa los bloques de razonamiento aunque abarquen varios trozos', () => {
  const text = value => ({ reasoning: false, text: value });
  const thought = value => ({ reasoning: true, text: value });
  const rows = [
    [['Hola'], [[text('Hola')]]],
    [['a<think>b</think>c'], [[text('a'), thought(''), thought('b'), text('c')]]],
    // Abre en un trozo y cierra en otro, con la etiqueta en mayúsculas
    [['pre<THOUGHT>uno', ' dos', '</thought>fin'], [[text('pre'), thought(''), thought('uno')], [thought(' dos')], [text('fin')]]],
    // Solo cierra la etiqueta que abrió: </think> dentro de <reasoning> es razonamiento
    [['<reasoning>x</think>y</reasoning>'], [[thought(''), thought('x</think>y')]]],
    [['<think>', '</think>', 'z'], [[thought('')], [], [text('z')]]],
    // Etiquetas partidas entre trozos: se retienen hasta completarse y no tragan la respuesta
    [['<think>a</', 'think>b'], [[thought(''), thought('a')], [text('b')]]],
    [['x<th', 'ink>y</think>z'], [[text('x')], [thought(''), thought('y'), text('z')]]],
    // Un comienzo de etiqueta que no lo era se entrega en el trozo siguiente
    [['a <', 'b'], [[text('a ')], [text('<b')]]]
  ];
  for (const [chunks, expected] of rows) {
    const split = Api.createReasoningTagSplitter();
    assert.deepEqual(chunks.map(split), expected, JSON.stringify(chunks));
  }
  // Lo retenido al cerrar el stream se entrega con flush
  const split = Api.createReasoningTagSplitter();
  assert.deepEqual(split('fin <'), [text('fin ')]);
  assert.deepEqual(split.flush(), [text('<')]);
  assert.deepEqual(split.flush(), []);
});

test('Api - corta en límite de salida, ignora chunks ilegibles, reintenta parámetros rechazados y entrega errores del stream', async (t) => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  // 1. finish_reason: length vs stop
  mockFetch(t, async () => sseResponse([
    { choices: [{ delta: { content: 'Texto' } }] },
    { choices: [{ delta: {}, finish_reason: 'length' }] }
  ]));
  const logs = [];
  const cut = await Api.streamChatCompletion({ apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test', messages: [], onLog: entry => logs.push(entry) });
  assert.equal(cut.truncated, true);
  assert.equal(cut.accumulatedText, 'Texto');
  assert.ok(logs.some(entry => entry.type === 'warning' && /output token limit/.test(entry.text)));

  // La última línea sin salto final y «data:» sin espacio también cuentan
  mockFetch(t, async () => new Response('data:{"choices":[{"delta":{"content":"Uno "}}]}\n\ndata: {"choices":[{"delta":{"content":"dos"}}]}'));
  const tail = await Api.streamChatCompletion({ apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test', messages: [] });
  assert.equal(tail.accumulatedText, 'Uno dos');

  mockFetch(t, async () => sseResponse([{ choices: [{ delta: { content: 'Texto' }, finish_reason: 'stop' }] }]));
  assert.equal((await Api.streamChatCompletion({ apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test', messages: [] })).truncated, false);

  // 2. Fragmentos SSE ilegibles se ignoran con warning sin abortar
  logs.length = 0;
  mockFetch(t, async () => sseResponse(['data: {broken', { choices: [{ delta: { content: 'Visible' } }] }]));
  const okRes = await Api.streamChatCompletion({ apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test', messages: [], onLog: entry => logs.push(entry) });
  assert.equal(okRes.accumulatedText, 'Visible');
  assert.ok(logs.some(entry => entry.type === 'warning' && /Ignored unreadable stream chunk/.test(entry.text)));

  // 3. Reintento ante 400 por reasoning_effort
  const bodies = [];
  mockFetch(t, async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    return bodies.length === 1
      ? new Response(JSON.stringify({ error: { message: 'Invalid value for reasoning_effort: xhigh' } }), { status: 400 })
      : sseResponse([{ choices: [{ delta: { content: 'ok' } }] }]);
  });
  const retried = await Api.streamChatCompletion({ apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test', messages: [], reasoningEffort: 'xhigh' });
  assert.equal(retried.recoveredReason, 'reasoning_rejected');
  assert.equal(bodies[0].reasoning_effort, 'xhigh');
  assert.equal('reasoning_effort' in bodies[1], false);

  // Si el reintento también falla, el error que llega es el de la segunda respuesta
  let retryError = null;
  let attempt = 0;
  mockFetch(t, async () => (++attempt === 1
    ? new Response(JSON.stringify({ error: { message: 'Invalid value for reasoning_effort: xhigh' } }), { status: 400 })
    : new Response(JSON.stringify({ error: { message: 'Model not loaded' } }), { status: 400 })));
  await Api.streamChatCompletion({ apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test', messages: [], reasoningEffort: 'xhigh', onError: err => { retryError = err; } });
  assert.equal(retryError.message, 'Model not loaded');

  // Fallos que no llegaron al modelo (red, 401/403/404/408/429, 5xx) se marcan; un 400 o una cancelación no.
  const failure = async (fetchImpl, signal) => {
    let error = null;
    mockFetch(t, fetchImpl);
    await Api.streamChatCompletion({ apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test', messages: [], signal, onError: err => { error = err; } }).catch(err => { error = err; });
    return error;
  };
  for (const status of [401, 403, 404, 408, 429, 500, 503]) {
    const error = await failure(async () => new Response('{}', { status }));
    assert.deepEqual([error.modelUnavailable, error.status], [true, status], `HTTP ${status}`);
  }
  assert.equal((await failure(async () => { throw new TypeError('fetch failed'); })).modelUnavailable, true);
  const tlsErr = await failure(async () => {
    const cause = Object.assign(new Error('unable to verify'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
    throw new TypeError('fetch failed', { cause });
  });
  assert.deepEqual([tlsErr.modelUnavailable, tlsErr.message], [true, 'fetch failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE)']);
  assert.equal((await failure(async () => new Response('{}', { status: 400 }))).modelUnavailable, undefined);
  const abort = new AbortController();
  abort.abort();
  assert.equal((await failure(async () => { throw new DOMException('aborted', 'AbortError'); }, abort.signal))?.modelUnavailable, undefined);

  // 4. Error dentro del stream va a onError
  logs.length = 0;
  mockFetch(t, async () => sseResponse([
    { choices: [{ delta: { content: 'Medio' } }] },
    { error: { message: 'Upstream timeout' } },
    { choices: [{ delta: { content: ' no llega' } }] }
  ], { done: false }));
  let received = null;
  const failed = await Api.streamChatCompletion({
    apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test', messages: [],
    onError: err => { received = err; }, onLog: entry => logs.push(entry)
  });
  assert.equal(failed, null);
  assert.equal(received.name, 'StreamServerError');
  assert.equal(received.serverMessage, 'Upstream timeout');
  assert.equal(logs.some(entry => entry.type === 'warning' && /unreadable/.test(entry.text)), false);

  // 5. [DONE] cancela el reader aunque el servidor deje abierto el stream, y mirror entrega stats completo
  let cancelled = false;
  mockFetch(t, async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Fin"}}]}\n\ndata: [DONE]\n\n'));
    },
    cancel() { cancelled = true; }
  })));
  const doneRes = await Api.streamChatCompletion({ apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test', messages: [] });
  assert.equal(doneRes.accumulatedText, 'Fin');
  assert.equal(cancelled, true);

  const mirrorRes = await Api.streamChatCompletion({ apiUrl: 'mirror://local', apiType: 'mirror', model: 'mirror', messages: [{ role: 'user', content: 'hola' }] });
  assert.deepEqual(Object.keys(mirrorRes.stats).sort(), Object.keys(doneRes.stats).sort());
  assert.equal(mirrorRes.stats.reasoningEstimated, false);
});

test('Api - onBeforeRequest puede modificar el payload o cancelar el envío sin invocar fetch (Debug Messages)', async t => {
  let interceptedEndpoint = '';
  let fetchBodySent = null;
  mockFetch(t, async (_url, options) => {
    fetchBodySent = JSON.parse(options.body);
    return sseResponse([{ choices: [{ delta: { content: 'Respuesta' } }] }]);
  });

  const res = await Api.streamChatCompletion({
    apiUrl: 'http://localhost:1234/v1',
    apiType: 'openai',
    model: 'test-model',
    messages: [{ role: 'user', content: 'Pregunta original' }],
    onBeforeRequest: async ({ endpoint, payload }) => {
      interceptedEndpoint = endpoint;
      return {
        cancel: false,
        modifiedPayload: {
          ...payload,
          messages: [{ role: 'user', content: 'Pregunta editada en Debug' }]
        }
      };
    }
  });
  assert.ok(interceptedEndpoint.includes('/chat/completions'));
  assert.equal(fetchBodySent.messages[0].content, 'Pregunta editada en Debug');
  assert.equal(res.accumulatedText, 'Respuesta');

  let fetchCalled = false;
  mockFetch(t, async () => {
    fetchCalled = true;
    throw new Error('No debe realizar fetch si fue cancelado');
  });
  let error = null;
  const cancelledRes = await Api.streamChatCompletion({
    apiUrl: 'http://localhost:1234/v1',
    apiType: 'openai',
    model: 'test-model',
    messages: [{ role: 'user', content: 'Prueba cancelada' }],
    onBeforeRequest: async () => ({ cancel: true }),
    onError: value => { error = value; }
  });
  assert.equal(fetchCalled, false);
  assert.equal(cancelledRes, null);
  assert.match(error.message, /cancelled in the message debugger/);
});

test('Api - Messages API y Gemini: tool_use, deltas sin index, firma de razonamiento y <tool_call> en texto', async t => {
  const claudeEvents = [
    { type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 100 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'dos ciudades' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_a', name: 'get_weather', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"city":' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"Madrid"}' } },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_b', name: 'get_weather', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"city":"Paris"}' } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 30 } },
    { type: 'message_stop' }
  ];
  mockFetch(t, async () => sseResponse(claudeEvents.map(event => ({ event: event.type, data: event })), { done: false }));
  const claudeRes = await Api.streamChatCompletion({ apiUrl: 'http://localhost:1234/v1', apiType: 'claude', model: 'test', messages: [{ role: 'user', content: 'x' }] });
  assert.deepEqual(claudeRes.toolCalls.map(call => [call.id, call.function.name, call.function.arguments]), [
    ['toolu_a', 'get_weather', '{"city":"Madrid"}'],
    ['toolu_b', 'get_weather', '{"city":"Paris"}']
  ]);
  assert.deepEqual(claudeRes.reasoningReplay, { field: 'thinking', text: 'dos ciudades', signature: 'sig' });
  assert.equal(claudeRes.stats.promptTokens, 120);
  assert.equal(claudeRes.stats.completionTokens, 30);
  assert.ok(claudeRes.stats.reasoningTokens > 0, 'Sin reasoning_tokens del servidor, estima desde el pensamiento expuesto');
  assert.equal(claudeRes.stats.reasoningEstimated, true);

  // El límite max_tokens aprendido por Claude en un proxy no afecta a otro endpoint con el mismo modelo.
  const seenMaxTokens = [];
  mockFetch(t, async (url, init) => {
    const body = JSON.parse(init.body);
    seenMaxTokens.push([url, body.max_tokens]);
    if (url.startsWith('https://proxy-claude.test') && body.max_tokens > 8192) {
      return new Response(JSON.stringify({ error: { message: 'max_tokens: 32000 > 8192, which is the maximum allowed number of output tokens' } }), { status: 400 });
    }
    return sseResponse([{ event: 'message_stop', data: { type: 'message_stop' } }], { done: false });
  });
  await Api.streamChatCompletion({ apiUrl: 'https://proxy-claude.test/v1', apiType: 'claude', model: 'claude-iso-api', messages: [{ role: 'user', content: 'x' }] });
  await Api.streamChatCompletion({ apiUrl: 'https://direct-claude.test/v1', apiType: 'claude', model: 'claude-iso-api', messages: [{ role: 'user', content: 'x' }] });
  assert.deepEqual(seenMaxTokens, [
    ['https://proxy-claude.test/v1/messages', 32000],
    ['https://proxy-claude.test/v1/messages', 8192],
    ['https://direct-claude.test/v1/messages', 32000]
  ]);

  // Cuando el servidor envía reasoning_tokens explícitos, prevalecen sin marcarse como estimados.
  const openaiReasoningChunks = [
    { choices: [{ delta: { reasoning_content: 'analizando el caso paso a paso' } }] },
    { choices: [{ delta: { content: 'Listo.' } }] },
    { usage: { prompt_tokens: 80, completion_tokens: 45, total_tokens: 125, completion_tokens_details: { reasoning_tokens: 37 } } }
  ];
  const statsLogs = [];
  mockFetch(t, async () => sseResponse(openaiReasoningChunks));
  const exactRes = await Api.streamChatCompletion({
    apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test-model',
    messages: [{ role: 'user', content: 'test' }],
    onLog: entry => statsLogs.push(entry)
  });
  assert.equal(exactRes.stats.reasoningTokens, 37);
  assert.equal(exactRes.stats.reasoningEstimated, false);
  assert.ok(statsLogs.some(entry => entry.type === 'stats' && entry.text.includes('(Reasoning: 37)')));

  // Sin reasoning_tokens del servidor, el log de stats anota la estimación con ~.
  const estLogs = [];
  mockFetch(t, async () => sseResponse([
    { choices: [{ delta: { reasoning_content: 'pensamiento largo de prueba para estimar tokens' } }] },
    { choices: [{ delta: { content: 'OK' } }] },
    { usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } }
  ]));
  const estRes = await Api.streamChatCompletion({
    apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test-model',
    messages: [{ role: 'user', content: 'test' }],
    onLog: entry => estLogs.push(entry)
  });
  assert.ok(estRes.stats.reasoningTokens > 0);
  assert.equal(estRes.stats.reasoningEstimated, true);
  assert.ok(estLogs.some(entry => entry.type === 'stats' && entry.text.includes(`(Reasoning: ~${estRes.stats.reasoningTokens})`)));

  // <tool_call> en texto con herramientas se extrae y no se muestra en streaming; sin herramientas o inválido se respeta/descarta
  const pieces = ['Voy a buscar. <tool', '_call>\n{"name": "search_web", ', '"arguments": {"query": "webgpu"}}\n</tool_call>'];
  mockFetch(t, async () => sseResponse(pieces.map(content => ({ choices: [{ delta: { content } }] }))));
  const visibleChunks = [];
  const textToolRes = await Api.streamChatCompletion({
    apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test-model',
    messages: [{ role: 'user', content: 'test' }],
    tools: [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object', properties: {} } } }],
    onChunk: text => visibleChunks.push(text)
  });
  assert.ok(visibleChunks.every(text => !text.includes('<tool')));
  assert.equal(visibleChunks.at(-1), 'Voy a buscar. ');
  assert.equal(textToolRes.accumulatedText, 'Voy a buscar.');
  assert.deepEqual(textToolRes.toolCalls[0].function, { name: 'search_web', arguments: '{"query":"webgpu"}' });

  const brokenPieces = ['Respuesta. ', '<tool_call>\n{"name": "search_web", "arguments": '];
  mockFetch(t, async () => sseResponse(brokenPieces.map(content => ({ choices: [{ delta: { content } }] }))));
  const logs = [];
  const brokenRes = await Api.streamChatCompletion({
    apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test-model',
    messages: [{ role: 'user', content: 'test' }],
    tools: [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object', properties: {} } } }],
    onLog: entry => logs.push(entry)
  });
  assert.equal(brokenRes.toolCalls, null);
  assert.equal(brokenRes.accumulatedText, 'Respuesta.');
  assert.ok(logs.some(entry => entry.type === 'warning' && entry.text.includes('<tool_call>')));

  const literal = 'Ejemplo: <tool_call>{"name": "search_web", "arguments": {}}</tool_call>';
  mockFetch(t, async () => sseResponse([{ choices: [{ delta: { content: literal } }] }]));
  const plainRes = await Api.streamChatCompletion({
    apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: 'test-model', messages: [{ role: 'user', content: 'test' }]
  });
  assert.equal(plainRes.accumulatedText, literal);
  assert.equal(plainRes.toolCalls, null);
});

/** Respuesta SSE de Gemini (compatibilidad OpenAI) con los chunks dados; devuelve las llamadas acumuladas. */
async function streamGeminiToolCalls(t, chunks) {
  mockFetch(t, async () => sseResponse(chunks));
  const res = await Api.streamChatCompletion({
    apiUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiType: 'gemini',
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'test' }],
    tools: [{ type: 'function', function: { name: 'search_web', parameters: { type: 'object', properties: {} } } }]
  });
  return res.toolCalls;
}

test('ChatAPI - la firma y deltas de Gemini sin index se asignan por id', async t => {
  const call = (id, query) => ({ id, type: 'function', function: { name: 'search_web', arguments: JSON.stringify({ query }) } });
  const fromReasoning = await streamGeminiToolCalls(t, [
    { choices: [{ delta: { reasoning_content: 'plan', extra_content: { google: { thought_signature: 'sig_reasoning' } } } }] },
    { choices: [{ delta: { tool_calls: [call('a', 'uno')] } }] },
    { choices: [{ delta: { tool_calls: [call('b', 'dos')] } }] }
  ]);
  assert.deepEqual(fromReasoning.map(item => item.thought_signature), ['sig_reasoning', undefined]);

  const fromClosingChunk = await streamGeminiToolCalls(t, [
    { choices: [{ delta: { tool_calls: [call('a', 'uno')] } }] },
    { choices: [{ finish_reason: 'tool_calls', thought_signature: 'sig_close' }] }
  ]);
  assert.equal(fromClosingChunk[0].thought_signature, 'sig_close');

  const toolCalls = await streamGeminiToolCalls(t, [
    { choices: [{ delta: { tool_calls: [{ id: 'a', type: 'function', function: { name: 'search_web', arguments: '{"query":"uno"}' }, extra_content: { google: { thought_signature: 'sig_a' } } }] } }] },
    { choices: [{ delta: { tool_calls: [{ id: 'b', type: 'function', function: { name: 'search_web', arguments: '{"query":"dos"}' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ id: 'b', extra_content: { google: { cached: true } } }] } }] },
    { choices: [{ delta: { tool_calls: [{ id: 'a', extra_content: { trace: 'x' } }] } }] }
  ]);
  assert.deepEqual(toolCalls.map(item => item.id), ['a', 'b']);
  assert.deepEqual(toolCalls[0].extra_content, { google: { thought_signature: 'sig_a' }, trace: 'x' });
  assert.deepEqual(toolCalls[1].extra_content, { google: { cached: true } });
  assert.deepEqual(toolCalls.map(item => item.function.arguments), ['{"query":"uno"}', '{"query":"dos"}']);

  // Índices no contiguos seguidos de un delta sin index no colisionan con una llamada existente.
  const sparse = await streamGeminiToolCalls(t, [
    { choices: [{ delta: { tool_calls: [{ index: 0, ...call('a', 'uno') }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 2, ...call('b', 'dos') }] } }] },
    { choices: [{ delta: { tool_calls: [call('c', 'tres')] } }] }
  ]);
  assert.deepEqual(sparse.map(item => item.id), ['a', 'b', 'c']);
});
