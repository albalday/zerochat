const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const RagStorage = require('../../js/ragStorage.js');
const { BROWSER_RAG_BRANCH_ID, RAG_MAX_NAME_CHARS } = require('../../js/defaults.js');
const { clearRagData } = require('../helpers/rag-data.js');

beforeEach(clearRagData);

test('RagStorage - una sola rama del navegador: guarda, consulta por alias, vacía conservando sus datos y valida entradas', async () => {
  const empty = await RagStorage.getLocalBranch();
  assert.deepEqual([empty.id, empty.name, empty.language], [BROWSER_RAG_BRANCH_ID, '', 'spanish'], 'Existe siempre, sin crearla');
  await RagStorage.updateLocalBranch({ name: 'n'.repeat(RAG_MAX_NAME_CHARS), language: 'english' });
  await assert.rejects(() => RagStorage.updateLocalBranch({ name: 'n'.repeat(RAG_MAX_NAME_CHARS + 1) }), { name: 'ValidationError' });
  await assert.rejects(() => RagStorage.updateLocalBranch({ language: 'klingon' }), { name: 'ValidationError' });
  await RagStorage.updateLocalBranch({ name: 'Arquitectura' });
  await assert.rejects(() => RagStorage.saveDocument({}), { name: 'ValidationError' });

  const document = await RagStorage.saveDocument({
    title: 'manual.pdf',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    fileSize: 4,
    chunks: [
      { order: 0, title: 'CPU', content: 'Instalación del procesador LGA1155.', pageStart: 1, pageEnd: 2 },
      { order: 1, title: 'RAM', content: 'Configuración de memoria DDR3.', pageStart: 3, pageEnd: 3 }
    ]
  });
  const second = await RagStorage.saveDocument({ title: 'dos.txt', fileType: 'txt', chunks: [{ content: 'Dos' }] });

  const stored = await RagStorage.getDocumentById(document.id);
  assert.equal(stored.chunkCount, 2);
  assert.equal(stored.imageCount, 0);
  assert.equal(stored.chunks, undefined);
  assert.equal((await RagStorage.getChunksByDocument(document.id)).length, 2);
  assert.equal((await RagStorage.getChunks()).length, 3);
  assert.equal((await RagStorage.findDocumentByPath('manual.pdf')).id, document.id);

  // Alias comunes de getChunkById: canónico, docId#idx y documentId directo.
  assert.equal((await RagStorage.getChunkById(`${document.id}:chunk:0`)).content, 'Instalación del procesador LGA1155.');
  assert.equal((await RagStorage.getChunkById(`${document.id}#1`)).content, 'Configuración de memoria DDR3.');
  assert.equal((await RagStorage.getChunkById(document.id)).content, 'Instalación del procesador LGA1155.');

  assert.equal(await RagStorage.deleteDocument(second.id), true);
  assert.equal(await RagStorage.getChunkById(`${second.id}:chunk:0`), null);
  await RagStorage.clearDocuments();
  assert.deepEqual([(await RagStorage.getDocuments()).length, (await RagStorage.getChunks()).length], [0, 0]);
  const kept = await RagStorage.getLocalBranch();
  assert.deepEqual([kept.name, kept.language], ['Arquitectura', 'english'], 'Vaciar conserva nombre e idioma');
});

test('RagStorage - coherencia de formatos admitidos con ChatOfficeParser (F-15)', async () => {
  const OfficeParser = require('../../js/office-parser.js');

  const modernOfficeFormats = ['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'];
  for (const ext of modernOfficeFormats) {
    assert.ok(OfficeParser.isOfficeFormat(ext), `${ext} debe ser reconocido por el parser`);
    const doc = await RagStorage.saveDocument({
      title: `archivo.${ext}`,
      fileType: ext,
      chunks: [{ content: `Contenido de prueba para ${ext}` }]
    });
    assert.equal(doc.fileType, ext);
  }
});
