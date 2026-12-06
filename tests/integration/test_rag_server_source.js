const { test } = require('node:test');
const assert = require('node:assert/strict');
const MCP = require('../../js/mcp.js');
const ServerSource = require('../../js/rag-server-source.js');

/** Sustituye manager.request por `handler` mientras dura `run`. */
async function withRequests(handler, run) {
  const original = MCP.manager.request;
  const calls = [];
  MCP.manager.request = async (method, params) => {
    calls.push({ method, params });
    return handler(method, params);
  };
  try {
    await run(calls);
  } finally {
    MCP.manager.request = original;
  }
}

test('RagServerSource - sube por partes del tamaño que indica el servidor y borra la subida si una parte falla', async () => {
  const partMaxBytes = 200 * 1024;
  const chunks = Array.from({ length: 6 }, (_, order) => ({ order, title: `S${order}`, content: 'x'.repeat(60 * 1024) }));
  const images = [{ id: 'img_1', dataUrl: `data:image/png;base64,${'A'.repeat(50 * 1024)}` }];
  const document = { id: 'doc_1', title: 'a.pdf', fileType: 'pdf', chunks };

  await withRequests((method) => {
    if (method === 'zerochat/rag/documents/begin') return { documentId: 'doc_1', partMaxBytes };
    if (method === 'zerochat/rag/documents/commit') return { document: { id: 'doc_1' } };
    return {};
  }, async calls => {
    assert.deepEqual(await ServerSource.saveDocument('branch_1', document, images, 'doc_0'), { id: 'doc_1' });
    assert.equal(calls[0].params.document.chunks, undefined, 'Los fragmentos van en las partes, no al empezar');
    assert.equal(calls[0].params.replaceId, 'doc_0');
    const parts = calls.filter(call => call.method === 'zerochat/rag/documents/part');
    assert.ok(parts.length > 1);
    for (const part of parts) assert.ok(Buffer.byteLength(JSON.stringify(part.params)) <= partMaxBytes);
    assert.deepEqual(parts.flatMap(part => part.params.chunks.map(chunk => chunk.order)), [0, 1, 2, 3, 4, 5]);
    assert.equal(parts.flatMap(part => part.params.images).length, 1);
    assert.equal(calls.at(-1).method, 'zerochat/rag/documents/commit');
  });

  await withRequests((method) => {
    if (method === 'zerochat/rag/documents/begin') return { documentId: 'doc_1', partMaxBytes };
    if (method === 'zerochat/rag/documents/part') throw new Error('HTTP 413');
    return { deleted: true };
  }, async calls => {
    await assert.rejects(() => ServerSource.saveDocument('branch_1', document, []), /HTTP 413/);
    assert.deepEqual(calls.at(-1), { method: 'zerochat/rag/documents/delete', params: { branchId: 'branch_1', documentId: 'doc_1' } });
  });
});
