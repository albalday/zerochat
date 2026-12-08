const RagStorage = require('../../js/ragStorage.js');
const RagIndex = require('../../js/rag-index.js');

/**
 * Deja la rama del navegador vacía y sin nombre con la API de la aplicación: vaciarla elimina sus documentos,
 * fragmentos e imágenes, y se invalida su índice.
 */
async function clearRagData() {
  await RagStorage.clearDocuments();
  await RagStorage.updateLocalBranch({ name: '', description: '', language: 'spanish' });
  RagIndex.invalidate();
}

module.exports = { clearRagData };
