/**
 * Base de conocimiento del navegador (IndexedDB) vista por el panel RAG, la ingesta y el respaldo. Toda base
 * de conocimiento ofrece esta misma interfaz, con cada operación acotada a su rama:
 *   listBranches() -> ramas con metrics { documentCount, totalBytes }, getBranch(id), createBranch(fields),
 *   updateBranch(id, fields), deleteBranch(id), listDocuments(branchId), findDocumentByPath(branchId, path),
 *   saveDocument(branchId, data, images, replaceId), deleteDocument(branchId, documentId),
 *   readDocumentContent(branchId, documentId) -> { chunks, images }, y la selección de ramas activas del
 *   proyecto: activeBranchIds(), setActiveBranchIds(ids), pruneSelections(existingIds).
 * Las escrituras invalidan aquí el índice Orama y las imágenes en caché de esta base.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./ragStorage.js'), require('./rag-index.js'), require('./utils.js'));
  } else {
    root.ChatRagLocalSource = factory(root.ChatRagStorage, root.ChatRagIndex, root.ChatUtils);
  }
})(typeof self !== 'undefined' ? self : this, function (RagStorage, RagIndex, Utils) {
  'use strict';

  const { resolveDep } = Utils;
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const clearImages = documentId => resolveDep('ChatMarkdown', './markdown.js').clearRagImagesCache(documentId);

  async function listBranches() {
    const branches = await RagStorage.getBranches();
    return Promise.all(branches.map(async branch => {
      const documents = await RagStorage.getDocumentsByBranch(branch.id);
      return {
        ...branch,
        metrics: {
          documentCount: documents.length,
          totalBytes: documents.reduce((sum, document) => sum + (Number(document.fileSize) || 0), 0)
        }
      };
    }));
  }

  const getBranch = id => RagStorage.getBranchById(id);
  const createBranch = fields => RagStorage.createBranch(fields);

  async function updateBranch(id, fields) {
    const branch = await RagStorage.updateBranch(id, fields);
    RagIndex.invalidateBranch(id);
    return branch;
  }

  async function deleteBranch(id) {
    if (!(await RagStorage.getBranchById(id))) return;
    await RagStorage.deleteBranch(id);
    RagIndex.invalidateBranch(id);
    clearImages();
  }

  const listDocuments = branchId => RagStorage.getDocumentsByBranch(branchId);
  const findDocumentByPath = (branchId, path) => RagStorage.findDocumentByPath(branchId, path);

  /** Guarda un documento en la rama; con `replaceId`, sustituye ese documento de la rama en la misma operación. */
  async function saveDocument(branchId, data, images = [], replaceId = null) {
    const payload = { ...data, branchId };
    const document = replaceId
      ? await RagStorage.replaceDocument(replaceId, payload, images)
      : await RagStorage.saveDocument(payload, images);
    RagIndex.invalidateBranch(branchId);
    return document;
  }

  /** Borra el documento si pertenece a la rama; devuelve si lo borró. */
  async function deleteDocument(branchId, documentId) {
    const document = await RagStorage.getDocumentById(documentId);
    if (!document || document.branchId !== branchId) return false;
    await RagStorage.deleteDocument(documentId);
    RagIndex.invalidateBranch(branchId);
    clearImages(documentId);
    return true;
  }

  async function readDocumentContent(branchId, documentId) {
    const document = await RagStorage.getDocumentById(documentId);
    if (!document || document.branchId !== branchId) throw new Error(`Document ${documentId} does not exist in branch ${branchId}.`);
    const [chunks, images] = await Promise.all([RagStorage.getChunksByDocument(documentId), RagStorage.getDocumentImages(documentId)]);
    return { chunks, images };
  }

  const activeBranchIds = () => getConfig().getActive().activeRagBranchIds;
  const setActiveBranchIds = ids => getConfig().setActiveRagBranchIds(getMCP().currentProject(), ids);
  const pruneSelections = existingIds => getConfig().pruneRagBranchSelections(existingIds);

  return {
    listBranches, getBranch, createBranch, updateBranch, deleteBranch,
    listDocuments, findDocumentByPath, saveDocument, deleteDocument, readDocumentContent,
    activeBranchIds, setActiveBranchIds, pruneSelections
  };
});
