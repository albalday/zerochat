const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const RagStorage = require('../../js/ragStorage.js');
const RagIndex = require('../../js/rag-index.js');
const { clearRagData } = require('../helpers/rag-data.js');

beforeEach(async () => {
  await clearRagData();
});

test('RagIndex - indexa con Orama y reconstruye el índice al invalidarlo', async () => {
  await RagStorage.saveDocument({
    title: 'placa-base.md',
    fileType: 'md',
    chunks: [
      { title: 'Memoria', content: 'La placa admite memoria DDR3 a 1600 MHz.' },
      { title: 'Procesador', content: 'El socket LGA1155 acepta procesadores Intel.' }
    ]
  });
  const result = await RagIndex.search('memoria DDR3', { tolerance: 0 });
  assert.ok(result.count >= 1);
  assert.equal(result.hits[0].documentTitle, 'placa-base.md');
  assert.equal(result.hits[0].sectionTitle, 'Memoria');

  await RagStorage.saveDocument({ title: 'dos.txt', chunks: [{ content: 'receta de paella valenciana' }] });
  assert.equal((await RagIndex.search('paella', { tolerance: 0 })).count, 0, 'Sin invalidar, el índice en memoria sigue igual');
  RagIndex.invalidate();
  assert.equal((await RagIndex.search('paella', { tolerance: 0 })).hits[0].documentTitle, 'dos.txt');
});

test('RagIndex - evita falsos positivos en tokens cortos (3M no coincide con TM) y prioriza boost de título', async () => {
  const RagService = require('../../js/rag-service.js');
  const Config = require('../../js/config-store.js');
  Config.updateRuntime({ localRagActive: true });
  await RagStorage.saveDocument({
    title: 'ADOBE_2018_10K.pdf',
    chunks: [
      { title: 'Statement', content: 'Adobe 2018 cash flows capital expenditures TM trademark registered' }
    ]
  });
  await RagStorage.saveDocument({
    title: '3M_2018_10K.pdf',
    chunks: [
      { title: 'Cash Flows', content: 'Purchases of property, plant and equipment 1577 million dollars in 2018' }
    ]
  });

  // 1. "3M" no debe coincidir con "TM" de Adobe por tolerancia difusa
  const res3M = await RagIndex.search('3M');
  assert.equal(res3M.count, 1);
  assert.equal(res3M.hits[0].documentTitle, '3M_2018_10K.pdf');

  // 2. Query compleja con nombre de archivo, comillas y operadores booleanos, preparada por knowledge_search
  try {
    const complex = await RagService.knowledgeSearch({ query: '3M_2018_10K.pdf "Cash Flows" "Capital expenditures" OR "Purchases"' });
    assert.match(complex.text.split('\n')[1], /^1\. 3M_2018_10K\.pdf · Cash Flows/);
  } finally {
    Config.updateRuntime({ localRagActive: false });
  }
});

test('RagIndex - construye un índice perezoso limitado a un documento', async () => {
  const alpha = await RagStorage.saveDocument({
    title: 'Product_Alpha_datasheet.pdf',
    chunks: [
      { title: 'Battery', content: 'Battery runtime is twelve hours.' },
      { title: 'Charging', content: 'Battery charging uses USB-C.' }
    ]
  });
  await RagStorage.saveDocument({
    title: 'Product_Beta_datasheet.pdf',
    chunks: [{ title: 'Battery', content: 'Battery runtime is eight hours.' }]
  });

  const result = await RagIndex.searchDocuments([alpha.id], 'battery runtime', { tolerance: 0, limit: 10 });
  assert.ok(result.hits.length >= 1);
  assert.ok(result.hits.every(hit => hit.documentId === alpha.id));
  assert.ok(result.hits.every(hit => hit.documentTitle === 'Product_Alpha_datasheet.pdf'));
});
