const { test } = require('node:test');
const assert = require('node:assert/strict');
const MCP = require('../../js/mcp.js');
const Config = require('../../js/config-store.js');
const State = require('../../js/state.js');
const Ingestion = require('../../js/ingestionEngine.js');
const ServerSource = require('../../js/rag-sources.js').server;

/** Sustituye manager.request por `handler` mientras dura `run`. */
async function withRequests(handler, run) {
  const original = MCP.manager.request;
  const calls = [];
  MCP.manager.request = async (method, params, options) => {
    calls.push({ method, params, options });
    return handler(method, params, options);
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
    assert.deepEqual(calls.at(-1).method, 'zerochat/rag/documents/delete');
    assert.deepEqual(calls.at(-1).params, { branchId: 'branch_1', documentId: 'doc_1' });
  });

  // Cancelación con AbortSignal durante la subida por partes: corta antes del commit, limpia sin signal y cuenta como cancelled.
  const abortController = new AbortController();
  let partCalls = 0;
  await withRequests((method, _params, options) => {
    if (method === 'zerochat/rag/documents/begin') return { documentId: 'doc_abort', partMaxBytes };
    if (method === 'zerochat/rag/documents/part') {
      partCalls += 1;
      assert.equal(options?.signal, abortController.signal);
      abortController.abort();
      throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    }
    if (method === 'zerochat/rag/documents/delete') {
      assert.equal(options?.signal, undefined, 'La limpieza no se aborta con el signal cancelado');
      return { deleted: true };
    }
    if (method === 'zerochat/rag/documents/find') return { document: null };
    return {};
  }, async calls => {
    const file = new File(['texto para cancelar subida'], 'cancel.txt', { type: 'text/plain' });
    const res = await Ingestion.processDocumentQueue(ServerSource, [file], 'branch_1', null, { signal: abortController.signal });
    assert.equal(partCalls, 1);
    assert.equal(res.cancelled, 1);
    assert.equal(res.failed, 0);
    assert.ok(!calls.some(call => call.method === 'zerochat/rag/documents/commit'));
    assert.equal(calls.at(-1).method, 'zerochat/rag/documents/delete');
  });
});

test('RagServerSource - setActiveBranchIds revierte si falla el servidor y pruneSelections persiste la poda', async () => {
  const originalSave = MCP.manager.saveProjectEnvironment;
  const prevConfig = Config.getActive();
  const prevMcp = State.get('mcp');
  const savedPatches = [];
  try {
    State.set('mcp', { status: 'connected' });
    Config.updateRuntime({ serverRagBranchIds: ['b_keep', 'b_gone'] });

    MCP.manager.saveProjectEnvironment = async patch => {
      savedPatches.push(patch);
      throw new Error('Max branches exceeded');
    };
    await assert.rejects(() => ServerSource.setActiveBranchIds(['b_keep', 'b_extra']), /Max branches exceeded/);
    assert.deepEqual(Config.getActive().serverRagBranchIds, ['b_keep', 'b_gone'], 'Revierte al estado anterior si el servidor rechaza');

    MCP.manager.saveProjectEnvironment = async patch => {
      savedPatches.push(patch);
      return patch;
    };
    ServerSource.pruneSelections(['b_keep']);
    assert.deepEqual(Config.getActive().serverRagBranchIds, ['b_keep']);
    assert.deepEqual(savedPatches.at(-1), { serverRagBranchIds: ['b_keep'] });
  } finally {
    MCP.manager.saveProjectEnvironment = originalSave;
    Config.updateRuntime({ serverRagBranchIds: prevConfig.serverRagBranchIds });
    State.set('mcp', prevMcp);
  }
});
