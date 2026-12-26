/**
 * Dobles reutilizables de fetch, SSE y respuestas JSON-RPC sobre `t.mock.method`
 * para que cada caso restaure `globalThis.fetch` automáticamente al terminar.
 */

const activeFetchMocks = new WeakMap();

/**
 * Sustituye `globalThis.fetch` para el caso `t` de `node:test`. Llamadas sucesivas
 * dentro del mismo `t` reemplazan la implementación sin apilar wrappers.
 */
function mockFetch(t, implementation) {
  const existing = activeFetchMocks.get(t);
  if (existing) {
    existing.mock.mockImplementation(implementation);
    return existing;
  }
  const mocked = t.mock.method(globalThis, 'fetch', implementation);
  activeFetchMocks.set(t, mocked);
  return mocked;
}

/** Respuesta JSON-RPC 2.0 de éxito; si `result` es función, se evalúa al leer `.json()`. */
function rpcResult(body, result) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      jsonrpc: '2.0',
      id: body?.id,
      result: typeof result === 'function' ? result() : result
    })
  };
}

/**
 * Respuesta SSE a partir de chunks (objetos JSON, `{ event, data }` o líneas crudas);
 * añade `data: [DONE]` salvo que `done` sea `false`.
 */
function sseResponse(chunks, { done = true, headers = { 'content-type': 'text/event-stream' } } = {}) {
  const lines = chunks.map(chunk => {
    if (typeof chunk === 'string') return chunk;
    if (chunk && typeof chunk === 'object' && 'event' in chunk && 'data' in chunk) {
      return `event: ${chunk.event}\ndata: ${JSON.stringify(chunk.data)}`;
    }
    return `data: ${JSON.stringify(chunk)}`;
  });
  if (done) lines.push('data: [DONE]');
  return new Response(lines.join('\n\n') + '\n\n', { headers });
}

module.exports = { mockFetch, rpcResult, sseResponse };
