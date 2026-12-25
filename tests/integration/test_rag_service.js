const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const RagStorage = require('../../js/ragStorage.js');
const RagService = require('../../js/rag-service.js');
const Config = require('../../js/config-store.js');
const MCP = require('../../js/mcp.js');
const Defaults = require('../../js/defaults.js');
const { clearRagData } = require('../helpers/rag-data.js');

const { KNOWLEDGE_MAX_QUERY_CHARS, KNOWLEDGE_LIST_MAX, KNOWLEDGE_READ_MAX_CHARS, KNOWLEDGE_CHUNK_SEPARATOR, KNOWLEDGE_RESULTS_PER_DOCUMENT } = Defaults;
const SERVER_BRANCH = { id: 'manuales', name: 'Manuales', language: 'english', description: 'Service guides' };

/**
 * Servidor simulado: `tools` responde a tools/call por nombre de herramienta y `requests` a zerochat/rag/*.
 * Devuelve las llamadas recibidas.
 */
function serveKnowledge({ tools = {}, requests = {} } = {}) {
  const calls = [];
  const { manager } = MCP;
  manager.isConnected = () => true;
  manager.client = {
    callTool: async (name, args) => {
      calls.push(['tools/call', name, args]);
      const text = tools[name](args);
      return { isError: false, rawResult: { content: [{ type: 'text', text }] } };
    }
  };
  manager.request = async (method, params) => {
    calls.push([method, params]);
    return requests[method](params);
  };
  return calls;
}

const original = { isConnected: MCP.manager.isConnected, client: MCP.manager.client, request: MCP.manager.request };

beforeEach(async () => {
  await clearRagData();
  Config.updateRuntime({ localRagActive: true, serverRagBranchIds: [], serverRagBranches: [] });
});

afterEach(() => {
  Object.assign(MCP.manager, original);
  Config.updateRuntime({ localRagActive: false, serverRagBranchIds: [], serverRagBranches: [] });
});

const activateServer = () => Config.updateRuntime({ serverRagBranchIds: [SERVER_BRANCH.id], serverRagBranches: [SERVER_BRANCH] });

async function saveText(title, contents, images = []) {
  return RagStorage.saveDocument({
    title, fileType: 'md', chunks: contents.map((content, order) => ({ order, title: `S${order}`, content }))
  }, images);
}

test('RagService - detecta un contexto conocido inferior a 32K como insuficiente para RAG', () => {
  assert.equal(RagService.RAG_MIN_CONTEXT_TOKENS, 32768);
  assert.equal(RagService.getInsufficientRagContextLimit({ modelContextLimit: 16384 }), 16384);
  assert.equal(RagService.getInsufficientRagContextLimit({ modelContextLimit: 8000.7 }), 8000);
  assert.equal(RagService.getInsufficientRagContextLimit({ modelContextLimit: 32768 }), null);
  assert.equal(RagService.getInsufficientRagContextLimit({}), null);
});

test('RagService - sin ramas activas no hay herramientas ni contexto; sin conexión solo cuenta la del navegador', async () => {
  Config.updateRuntime({ localRagActive: false });
  assert.equal(RagService.hasActiveKnowledge(Config.getActive()), false);
  assert.match((await RagService.knowledgeSearch({ query: 'x' })).error, /No knowledge branches/);
  activateServer();
  assert.equal(RagService.hasActiveKnowledge(Config.getActive()), false, 'Ramas del servidor sin conexión no cuentan');
  assert.equal(RagService.serverKnowledgeContext(Config.getActive()), '');
  serveKnowledge();
  Config.updateRuntime({ serverRagBranches: [] });
  assert.equal(RagService.hasActiveKnowledge(Config.getActive()), false, 'Una rama activa sin fichero en disco no cuenta');
  activateServer();
  assert.equal(RagService.hasActiveKnowledge(Config.getActive()), true);
  assert.match(RagService.serverKnowledgeContext(Config.getActive()), /^\[ACTIVE KNOWLEDGE BASE: Manuales \(english — Service guides\)\]/);
  Config.updateRuntime({ localRagActive: true });
  await RagStorage.updateLocalBranch({ name: 'Notas', description: 'Apuntes' });
  assert.match(await RagService.buildKnowledgeSystemContext(Config.getActive()),
    /^\[ACTIVE KNOWLEDGE BASES: Notas \(spanish — Apuntes\), Manuales \(english — Service guides\)\]/);
});

test('RagService - solo la rama del navegador: busca con tope por documento, filtra por documento y lista con su formato', async () => {
  const alpha = await saveText('alpha.md', ['turbina eólica uno', 'turbina dos', 'turbina tres', 'turbina cuatro']);
  await saveText('beta.md', ['turbina beta']);
  const fiscal = await saveText('fiscal.md', ['ingresos del ejercicio 2018']);
  assert.match((await RagService.knowledgeSearch({ query: ' , ' })).error, /no searchable words/);
  const query = 'turbina '.padEnd(KNOWLEDGE_MAX_QUERY_CHARS - 1) + '😀';
  assert.equal((await RagService.knowledgeSearch({ query })).success, true);
  assert.match((await RagService.knowledgeSearch({ query: query + '😀' })).error,
    new RegExp(`cannot exceed ${KNOWLEDGE_MAX_QUERY_CHARS} characters`));

  const search = await RagService.knowledgeSearch({ query: 'turbina', limit: 20 });
  assert.match(search.text, /^\[KNOWLEDGE SEARCH "turbina" in Browser: \d+ results\]/);
  assert.equal(search.text.match(new RegExp(`chunk_id: ${alpha.id}:`, 'g')).length, KNOWLEDGE_RESULTS_PER_DOCUMENT);
  assert.doesNotMatch(search.text, /\[branch:/, 'Con una sola rama no se anota');
  const only = await RagService.knowledgeSearch({ query: 'eolica turbina', document: 'ALPHA' });
  assert.equal(only.text.match(/chunk_id: /g).length, 4, 'Con un documento no hay tope por documento');
  assert.match(only.text.split('\n')[1], /^1\. alpha\.md · S0$/, 'Más términos cubiertos van primero, sin tildes');

  // Como en el servidor: «FY2018» se busca como «2018»; con 3 cifras el término sigue entero.
  assert.match((await RagService.knowledgeSearch({ query: 'FY2018' })).text, new RegExp(`chunk_id: ${fiscal.id}:`));
  assert.match((await RagService.knowledgeSearch({ query: 'FY201' })).text, /: 0 results\]/);

  const listing = await RagService.knowledgeDocuments({ filter: 'beta' });
  assert.equal(listing.text, '[KNOWLEDGE DOCUMENTS: 1]\nBranches: Browser (spanish)\n'
    + `- beta.md (document_id: ${(await RagStorage.findDocumentByPath('beta.md')).id}, chunks: 1, images: 0) [branch: Browser, spanish]`);
});

test('RagService - lee fragmentos del navegador con vecinos, alias y el tope de caracteres en el borde exacto', async () => {
  const header = (docId, order) => `--- ${docId}:chunk:${order} · S${order} ---\n`.length;
  const parts = await saveText('partes.md', Array.from({ length: 10 }, (_, i) => `parte ${i}`));
  const read = await RagService.knowledgeRead({ chunk_id: `${parts.id}:chunk:5`, before: 9, after: 1 });
  assert.match(read.text, /chunks 2-6 of 0-9 · next: .*:chunk:7\]$/);
  assert.ok(read.text.includes(KNOWLEDGE_CHUNK_SEPARATOR));
  for (const alias of [`${parts.id}#5`, `${parts.id}/5`, `${parts.id}:5`]) {
    assert.match((await RagService.knowledgeRead({ chunk_id: alias })).text, /parte 5/);
  }
  assert.match((await RagService.knowledgeRead({ chunk_id: parts.id })).text, /parte 0/);
  assert.match((await RagService.knowledgeRead({ chunk_id: 'doc_x:chunk:0' })).error, /not in the active/);
  assert.match((await RagService.knowledgeRead({ chunk_id: `${parts.id}:chunk:99` })).error, /has 10 chunks/);

  // Dos fragmentos que suman justo KNOWLEDGE_READ_MAX_CHARS con cabeceras y separador, y uno más.
  const second = KNOWLEDGE_READ_MAX_CHARS - header('doc_n', 0) - 30000 - KNOWLEDGE_CHUNK_SEPARATOR.length - header('doc_n', 1);
  const pair = (id, extra) => RagStorage.saveDocument({ id, title: `${id}.md`, chunks: [
    { order: 0, title: 'S0', content: 'a'.repeat(30000) }, { order: 1, title: 'S1', content: 'b'.repeat(second - 1) + '😀' + 'x'.repeat(extra) }
  ] });
  await pair('doc_n', 0);
  await pair('doc_m', 1);
  const exact = (await RagService.knowledgeRead({ chunk_id: 'doc_n', after: 1 })).text;
  assert.doesNotMatch(exact, /\[truncated/);
  const over = (await RagService.knowledgeRead({ chunk_id: 'doc_m', after: 1 })).text;
  const [body, footer] = over.split('\n[truncated');
  assert.equal([...body].length, KNOWLEDGE_READ_MAX_CHARS);
  assert.ok(body.endsWith('😀'));
  assert.ok(footer.startsWith(` at ${KNOWLEDGE_READ_MAX_CHARS} characters`));
});

test('RagService - imagen del navegador como evidencia visual con los formatos de visión', async () => {
  const document = await saveText('diagrama.md', ['![Diagrama](rag-image://x:img_1)'], [
    { id: 'img_1', page: 2, label: 'Diagrama', dataUrl: 'data:image/jpg;base64,AAAA' },
    { id: 'img_svg', label: 'Svg', dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' }
  ]);
  const image = await RagService.knowledgeImage({ ref: `${document.id}:img_1` });
  assert.deepEqual(image, { success: true, imageRef: `rag-image://${document.id}:img_1`, label: 'Diagrama', page: 2, mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,AAAA' });
  assert.match((await RagService.knowledgeImage({ ref: `rag-image://${document.id}:img_svg` })).error, /not supported for vision/);
  assert.match((await RagService.knowledgeImage({ ref: 'imagen.png' })).error, /ref must look like/);
  assert.match((await RagService.knowledgeImage({ ref: 'rag-image://doc_x:img_1' })).error, /not in the active/);
});

test('RagService - solo ramas del servidor: las cuatro herramientas delegan en tools/call', async () => {
  Config.updateRuntime({ localRagActive: false });
  activateServer();
  const calls = serveKnowledge({
    tools: {
      knowledge_search: () => '[KNOWLEDGE SEARCH "x" in Manuales: 0 results]',
      knowledge_read: () => JSON.stringify({ success: false, error: 'Chunk x is not in the active knowledge branches.' }),
      knowledge_image: () => JSON.stringify({ success: true, ref: 'rag-image://d:i', label: 'Logo', page: 1, mime_type: 'image/png', image_base64: 'AAAA' })
    }
  });
  MCP.manager.client.callTool = (callTool => async (name, args) => {
    const result = await callTool(name, args);
    return name === 'knowledge_read' ? { ...result, isError: true } : result;
  })(MCP.manager.client.callTool);

  assert.deepEqual(await RagService.knowledgeSearch({ query: 'x' }), { success: true, text: '[KNOWLEDGE SEARCH "x" in Manuales: 0 results]' });
  assert.deepEqual(await RagService.knowledgeRead({ chunk_id: 'x' }), { success: false, error: 'Chunk x is not in the active knowledge branches.' });
  assert.deepEqual(await RagService.knowledgeImage({ ref: 'rag-image://d:i' }),
    { success: true, imageRef: 'rag-image://d:i', label: 'Logo', page: 1, mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' });
  assert.deepEqual(calls.map(call => call[1]), ['knowledge_search', 'knowledge_read', 'knowledge_image']);
});

test('RagService - mezcla: búsqueda por términos cubiertos y RRF, catálogo con tope común y lectura o imagen en la base del documento', async () => {
  activateServer();
  const local = await saveText('local.md', ['turbina eólica local'], [{ id: 'img_1', label: 'Local', dataUrl: 'data:image/png;base64,AAAA' }]);
  let serverTotal = KNOWLEDGE_LIST_MAX - 1;
  const serverHit = (rank, matched, chunkId) => ({ branch: 'Manuales', rank, matched, chunkId, documentId: 'doc_s', title: 'T', docTitle: 'server.pdf', pageStart: 3, pageEnd: 4, snippet: 's' });
  const calls = serveKnowledge({
    tools: {
      knowledge_read: () => 'server chunk text',
      knowledge_image: () => JSON.stringify({ success: true, ref: 'rag-image://doc_s:img_9', label: 'Server', page: null, mime_type: 'image/png', image_base64: 'BBBB' })
    },
    requests: {
      'zerochat/rag/search': () => ({ branches: [SERVER_BRANCH], hits: [serverHit(1, 2, 'doc_s:chunk:0'), serverHit(2, 1, 'doc_s:chunk:1')] }),
      'zerochat/rag/documents': () => ({
        branches: [SERVER_BRANCH],
        documents: [{ id: 'doc_s', title: 'server.pdf', chunks: 2, images: 0, branch: 'Manuales', language: 'english' }],
        total: serverTotal
      })
    }
  });

  // Local (2 términos, puesto 1) y servidor (2 términos, puesto 1) empatan en términos y posición: el orden es estable;
  // el del servidor con 1 término va detrás, y cada acierto lleva su rama.
  const search = await RagService.knowledgeSearch({ query: 'turbina eolica', limit: 2 });
  const lines = search.text.split('\n');
  assert.match(lines[0], /in Browser, Manuales: 2 results\]$/);
  assert.equal(lines[1], '1. local.md · S0 [branch: Browser]');
  assert.equal(lines[4], '2. server.pdf · T (pages 3-4) [branch: Manuales]');
  assert.doesNotMatch(search.text, /doc_s:chunk:1/, 'Recorta la mezcla a limit');
  assert.deepEqual(calls[0], ['zerochat/rag/search', { query: 'turbina eolica', document: '', limit: 2 }]);

  // Tope de catálogo sobre la suma de las dos bases: N documentos sin aviso, N+1 con él.
  const atCap = await RagService.knowledgeDocuments({});
  assert.match(atCap.text, new RegExp(`^\\[KNOWLEDGE DOCUMENTS: ${KNOWLEDGE_LIST_MAX}\\]\\nBranches: Browser \\(spanish\\), Manuales \\(english — Service guides\\)`));
  assert.doesNotMatch(atCap.text, /more documents not shown/);
  assert.ok(atCap.text.indexOf(local.id) < atCap.text.indexOf('doc_s'), 'La rama del navegador va primero');
  serverTotal += 1;
  assert.match((await RagService.knowledgeDocuments({})).text, /\[\.\.\. 1 more documents not shown: pass filter to narrow the list\]$/);

  // Un documento del navegador se lee aquí; uno que no está en él, en el servidor.
  assert.match((await RagService.knowledgeRead({ chunk_id: `${local.id}:chunk:0` })).text, /turbina eólica local/);
  assert.deepEqual(await RagService.knowledgeRead({ chunk_id: 'doc_s:chunk:0', after: 1 }), { success: true, text: 'server chunk text' });
  assert.deepEqual(calls.at(-1), ['tools/call', 'knowledge_read', { chunk_id: 'doc_s:chunk:0', after: 1 }]);
  assert.equal((await RagService.knowledgeImage({ ref: `rag-image://${local.id}:img_1` })).label, 'Local');
  assert.equal((await RagService.knowledgeImage({ ref: 'rag-image://doc_s:img_9' })).dataUrl, 'data:image/png;base64,BBBB');
  assert.deepEqual(calls.at(-1), ['tools/call', 'knowledge_image', { ref: 'rag-image://doc_s:img_9' }]);
});
