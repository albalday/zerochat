/**
 * Base de conocimiento del navegador (IndexedDB) vista por el panel RAG y la ingesta: una sola rama fija
 * (BROWSER_RAG_BRANCH_ID) que siempre existe. Toda base de conocimiento ofrece esta misma interfaz, con cada
 * operación acotada a su rama:
 *   listBranches() -> ramas con metrics { documentCount, totalBytes }, getBranch(id), updateBranch(id, fields),
 *   deleteBranch(id), listDocuments(branchId), findDocumentByPath(branchId, path),
 *   saveDocument(branchId, data, images, replaceId), deleteDocument(branchId, documentId), y la selección de ramas
 *   activas del proyecto: activeBranchIds(), setActiveBranchIds(ids), pruneSelections(existingIds).
 * La del navegador no crea ramas y borrar la suya la vacía (conserva su nombre, descripción e idioma).
 * Las escrituras invalidan aquí el índice Orama y las imágenes en caché de esta base.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./ragStorage.js'), require('./rag-index.js'), require('./utils.js'), require('./i18n.js'), require('./defaults.js'));
  } else {
    root.ChatRagLocalSource = factory(root.ChatRagStorage, root.ChatRagIndex, root.ChatUtils, root.ChatI18n, root.ChatDefaults);
  }
})(typeof self !== 'undefined' ? self : this, function (RagStorage, RagIndex, Utils, I18n, Defaults) {
  'use strict';

  const { resolveDep } = Utils;
  const { BROWSER_RAG_BRANCH_ID } = Defaults;
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const clearImages = documentId => resolveDep('ChatMarkdown', './markdown.js').clearRagImagesCache(documentId);

  /** La rama del navegador con sus métricas; sin nombre propio, se muestra con el de la base («Navegador»). */
  async function localBranch() {
    const [branch, documents] = await Promise.all([RagStorage.getLocalBranch(), RagStorage.getDocuments()]);
    return {
      ...branch,
      name: branch.name || I18n.t('rag_browser_branch_name'),
      metrics: {
        documentCount: documents.length,
        totalBytes: documents.reduce((sum, document) => sum + (Number(document.fileSize) || 0), 0)
      }
    };
  }

  const listBranches = async () => [await localBranch()];
  const getBranch = async id => (id === BROWSER_RAG_BRANCH_ID ? localBranch() : null);

  async function updateBranch(_id, fields) {
    await RagStorage.updateLocalBranch(fields);
    RagIndex.invalidate();
    return localBranch();
  }

  /** Vacía la rama: borra todos sus documentos y conserva su nombre, descripción e idioma. */
  async function clearBranch() {
    await RagStorage.clearDocuments();
    RagIndex.invalidate();
    clearImages();
  }

  const listDocuments = () => RagStorage.getDocuments();
  const findDocumentByPath = (_branchId, path) => RagStorage.findDocumentByPath(path);

  /** Guarda un documento en la rama; con `replaceId`, sustituye ese documento en la misma operación. */
  async function saveDocument(_branchId, data, images = [], replaceId = null) {
    const document = replaceId
      ? await RagStorage.replaceDocument(replaceId, data, images)
      : await RagStorage.saveDocument(data, images);
    RagIndex.invalidate();
    return document;
  }

  /** Borra el documento; devuelve si existía. */
  async function deleteDocument(_branchId, documentId) {
    if (!(await RagStorage.deleteDocument(documentId))) return false;
    RagIndex.invalidate();
    clearImages(documentId);
    return true;
  }

  const activeBranchIds = () => (getConfig().getActive().localRagActive ? [BROWSER_RAG_BRANCH_ID] : []);

  async function setActiveBranchIds(ids) {
    getConfig().setLocalRagActive(getMCP().currentProject(), ids.includes(BROWSER_RAG_BRANCH_ID));
    return activeBranchIds();
  }

  // La rama del navegador siempre existe: no hay selecciones que podar.
  const pruneSelections = () => {};

  return {
    listBranches, getBranch, updateBranch, deleteBranch: clearBranch,
    listDocuments, findDocumentByPath, saveDocument, deleteDocument,
    activeBranchIds, setActiveBranchIds, pruneSelections
  };
});
