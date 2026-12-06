const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const RagStorage = require('../../js/ragStorage.js');
const { clearRagData } = require('../helpers/rag-data.js');

beforeEach(clearRagData);

test('RagStorage - guarda, consulta por alias, elimina en cascada y valida entradas', async () => {
  await assert.rejects(() => RagStorage.createBranch(''), { name: 'ValidationError' });
  const branch = await RagStorage.createBranch('Arquitectura');
  await assert.rejects(() => RagStorage.saveDocument({ branchId: branch.id }), { name: 'ValidationError' });
  await assert.rejects(() => RagStorage.saveDocument({ branchId: 'inexistente', title: 'a.txt' }), { name: 'NotFoundError' });

  const document = await RagStorage.saveDocument({
    branchId: branch.id,
    title: 'manual.pdf',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    fileSize: 4,
    chunks: [
      { order: 0, title: 'CPU', content: 'Instalación del procesador LGA1155.', pageStart: 1, pageEnd: 2 },
      { order: 1, title: 'RAM', content: 'Configuración de memoria DDR3.', pageStart: 3, pageEnd: 3 }
    ]
  });
  const second = await RagStorage.saveDocument({
    branchId: branch.id, title: 'dos.txt', fileType: 'txt', chunks: [{ content: 'Dos' }]
  }, 'Dos');

  const stored = await RagStorage.getDocumentById(document.id);
  assert.equal(stored.chunkCount, 2);
  assert.equal(stored.imageCount, 0);
  assert.equal(stored.chunks, undefined);
  assert.equal((await RagStorage.getChunksByDocument(document.id)).length, 2);
  assert.equal((await RagStorage.getChunksByBranch(branch.id)).length, 3);

  // Alias comunes de getChunkById: canónico, docId#idx y documentId directo.
  assert.equal((await RagStorage.getChunkById(`${document.id}:chunk:0`)).content, 'Instalación del procesador LGA1155.');
  assert.equal((await RagStorage.getChunkById(`${document.id}#1`)).content, 'Configuración de memoria DDR3.');
  assert.equal((await RagStorage.getChunkById(document.id)).content, 'Instalación del procesador LGA1155.');

  // Eliminación individual y en cascada por rama.
  assert.equal(await RagStorage.deleteDocument(second.id), true);
  assert.equal(await RagStorage.getChunkById(`${second.id}:chunk:0`), null);
  const result = await RagStorage.deleteBranch(branch.id);
  assert.equal(result.deletedDocumentsCount, 1);
  assert.equal((await RagStorage.getDocumentsByBranch(branch.id)).length, 0);
  assert.equal((await RagStorage.getChunksByBranch(branch.id)).length, 0);
});

test('RagStorage - coherencia de formatos admitidos con ChatOfficeParser (F-15)', async () => {
  const OfficeParser = require('../../js/office-parser.js');
  const branch = await RagStorage.createBranch('FormatTest');

  const modernOfficeFormats = ['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'];
  for (const ext of modernOfficeFormats) {
    assert.ok(OfficeParser.isOfficeFormat(ext), `${ext} debe ser reconocido por el parser`);
    const doc = await RagStorage.saveDocument({
      branchId: branch.id,
      title: `archivo.${ext}`,
      fileType: ext,
      chunks: [{ content: `Contenido de prueba para ${ext}` }]
    });
    assert.equal(doc.fileType, ext);
  }
});

