/**
 * Base de conocimiento del navegador (IndexedDB) vista por el panel RAG y la ingesta: una sola rama fija
 * (BROWSER_RAG_BRANCH_ID) que siempre existe. Con js/rag-server-source.js comparte las operaciones de rama y
 * documentos, cada una acotada a su rama:
 *   listBranches() -> ramas con metrics { documentCount, totalBytes }, getBranch(id), updateBranch(id, fields),
 *   listDocuments(branchId), findDocumentByPath(branchId, path), saveDocument(branchId, data, images, replaceId),
 *   deleteDocument(branchId, documentId).
 * Propias de esta: clearBranch() la vacía (no se crea ni se borra; conserva nombre, descripción e idioma) e
 * isActive()/setActive(active) leen y guardan si está activa en el proyecto, solo en este navegador.
 * Las escrituras invalidan aquí el índice Orama y las imágenes en caché de esta base.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./ragStorage.js'), require('./rag-index.js'), require('./utils.js'), require('./defaults.js'));
  } else {
    root.ChatRagLocalSource = factory(root.ChatRagStorage, root.ChatRagIndex, root.ChatUtils, root.ChatDefaults);
  }
})(typeof self !== 'undefined' ? self : this, function (RagStorage, RagIndex, Utils, Defaults) {
  'use strict';

  const { resolveDep } = Utils;
  const { BROWSER_RAG_BRANCH_ID } = Defaults;
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const clearImages = documentId => resolveDep('ChatMarkdown', './markdown.js').clearRagImagesCache(documentId);

  /** La rama del navegador con sus métricas (sin nombre propio, el panel la llama «Navegador»). */
  async function localBranch() {
    const [branch, documents] = await Promise.all([RagStorage.getLocalBranch(), RagStorage.getDocuments()]);
    return {
      ...branch,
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

  const isActive = () => getConfig().getActive().localRagActive;
  const setActive = active => getConfig().setLocalRagActive(getMCP().currentProject(), active);

  return {
    listBranches, getBranch, updateBranch, clearBranch,
    listDocuments, findDocumentByPath, saveDocument, deleteDocument,
    isActive, setActive
  };
});
