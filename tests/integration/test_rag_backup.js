const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const RagStorage = require('../../js/ragStorage.js');
const RagBackup = require('../../js/rag-backup.js');
const LocalSource = require('../../js/rag-local-source.js');
const { clearRagData } = require('../helpers/rag-data.js');

beforeEach(clearRagData);

test('RagBackup - exporta e importa respaldos JSON y gzip de la base del navegador con imágenes reasignadas', async () => {
  await assert.rejects(
    () => RagBackup.importBranch(LocalSource, { schema: 'unsupported-format', version: 99, branch: {}, documents: [] }),
    { message: 'Unsupported knowledge backup format.' }
  );

  // Respaldo JSON plano (v2 sin fuente original).
  const jsonBranch = await RagStorage.createBranch('Respaldo', 'Copia portable');
  await RagStorage.saveDocument({
    branchId: jsonBranch.id,
    title: 'notas.txt',
    path: 'carpeta/notas.txt',
    fileType: 'txt',
    mimeType: 'text/plain',
    fileSize: 5,
    chunks: [{ title: 'Nota', content: 'cinco' }]
  });
  const plain = await RagBackup.exportBranchBlob(LocalSource, jsonBranch.id, { compress: false });
  assert.equal(plain.compressed, false);
  assert.match(plain.filename, /^Respaldo\.zerochat-knowledge\.json$/);
  const backup = JSON.parse(await RagBackup.readBackupText(new File([plain.blob], plain.filename)));
  assert.equal(backup.schema, 'zerochat-knowledge');
  assert.equal(backup.version, 2);
  assert.equal(backup.documents[0].source, undefined);

  await clearRagData();
  const restoredJson = await RagBackup.importBranch(LocalSource, JSON.stringify(backup));
  const restoredDocs = await RagStorage.getDocumentsByBranch(restoredJson.id);
  assert.equal(restoredJson.name, 'Respaldo');
  assert.equal(restoredDocs[0].path, 'carpeta/notas.txt');
  assert.equal((await RagStorage.getChunksByDocument(restoredDocs[0].id))[0].content, 'cinco');

  // Respaldo gzip con imágenes: lectura por extensión o por firma y reasignación de docId.
  const imgBranch = await RagStorage.createBranch('ImagesTest');
  await RagStorage.saveDocument({
    id: 'doc_original',
    branchId: imgBranch.id,
    title: 'doc-with-image.pdf',
    fileType: 'pdf',
    chunks: [{ order: 0, title: 'Sección', content: 'Balance: ![Balance](rag-image://doc_original:img_1)' }]
  }, [{ id: 'img_1', page: 1, mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,1234', label: 'Balance' }]);

  let progressCalled = false;
  const gz = await RagBackup.exportBranchBlob(LocalSource, imgBranch.id, {
    compress: true,
    onProgress: p => { if (p.percent === 100) progressCalled = true; }
  });
  assert.equal(gz.compressed, true);
  assert.ok(gz.filename.endsWith('.zerochat-knowledge.json.gz'));
  assert.ok(progressCalled);

  const decompressedText = await RagBackup.readBackupText(new File([gz.blob], gz.filename));
  assert.equal(await RagBackup.readBackupText(new File([gz.blob], 'renombrada.json')), decompressedText);
  const restoredImgBranch = await RagBackup.importBranch(LocalSource, decompressedText);
  const [restoredImgDoc] = await RagStorage.getDocumentsByBranch(restoredImgBranch.id);
  assert.equal(restoredImgDoc.imageCount, 1);
  assert.equal((await RagStorage.getDocumentImages(restoredImgDoc.id))[0].dataUrl, 'data:image/jpeg;base64,1234');
  const [restoredChunk] = await RagStorage.getChunksByDocument(restoredImgDoc.id);
  assert.ok(restoredChunk.content.includes(`rag-image://${restoredImgDoc.id}:img_1`));
});
