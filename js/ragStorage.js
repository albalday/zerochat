/**
 * Persistencia de la base de conocimiento local en ZeroChatDB. Documentos, imágenes extraídas y
 * fragmentos se guardan en almacenes separados; los índices de búsqueda son datos derivados.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./storage-db.js'), require('./defaults.js'));
  } else {
    root.ChatRagStorage = factory(root.ChatUtils, root.ZeroChatDB, root.ChatDefaults);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, Database, Defaults) {
  'use strict';

  const { createId } = Utils;
  const { RAG_FILE_TYPES, RAG_LANGUAGE_LABEL_KEYS, RAG_MAX_NAME_CHARS, RAG_MAX_DESCRIPTION_CHARS } = Defaults;
  const { STORES, openDatabase, requestResult, transactionDone, deleteByIndex, getAllByIndex } = Database;
  const DOCUMENT_STORES = [STORES.ragDocuments, STORES.ragImages, STORES.ragChunks];

  class RagStorageError extends Error {
    constructor(message, details = {}) { super(message); this.name = 'RagStorageError'; this.details = details; }
  }
  class ValidationError extends RagStorageError {
    constructor(message, details = {}) { super(message, details); this.name = 'ValidationError'; }
  }
  class QuotaExceededError extends RagStorageError {
    constructor(details = {}) { super('The browser storage quota has been exceeded.', details); this.name = 'QuotaExceededError'; }
  }
  class NotFoundError extends RagStorageError {
    constructor(message, details = {}) { super(message, details); this.name = 'NotFoundError'; }
  }

  function isQuotaError(error) {
    return error?.name === 'QuotaExceededError';
  }

  /** Traduce los fallos de escritura a errores propios: cuota agotada o fallo genérico con su acción. */
  function writeError(action, error) {
    if (isQuotaError(error)) return new QuotaExceededError({ error });
    return new RagStorageError(`The ${action} failed: ${error.message || error}`, { error });
  }

  async function readStore(storeName, read) {
    const db = await openDatabase();
    return read(db.transaction(storeName, 'readonly').objectStore(storeName));
  }

  function validateBranch(input) {
    if (!input || typeof input !== 'object') {
      throw new ValidationError('The branch name is required.');
    }
    const name = String(input.name || '').trim();
    if (!name) throw new ValidationError('The branch name is required.');
    if (name.length > RAG_MAX_NAME_CHARS) throw new ValidationError(`The branch name cannot exceed ${RAG_MAX_NAME_CHARS} characters.`);
    const description = String(input.description || '').trim();
    if (description.length > RAG_MAX_DESCRIPTION_CHARS) throw new ValidationError(`The branch description cannot exceed ${RAG_MAX_DESCRIPTION_CHARS} characters.`);
    const language = String(input.language || 'spanish').trim().toLowerCase() || 'spanish';
    if (!Object.prototype.hasOwnProperty.call(RAG_LANGUAGE_LABEL_KEYS, language)) {
      throw new ValidationError(`Unsupported branch language: ${language}.`);
    }
    const now = Date.now();
    return {
      id: String(input.id || createId('branch')),
      name,
      description,
      language,
      createdAt: Number(input.createdAt) || now,
      updatedAt: Number(input.updatedAt) || now
    };
  }

  function validateChunk(chunk, index, document) {
    if (!chunk || typeof chunk !== 'object' || !String(chunk.content || '').trim()) {
      throw new ValidationError(`Chunk ${index + 1} contains no text.`);
    }
    const order = Number.isInteger(chunk.order) ? chunk.order : index;
    return {
      id: String(chunk.id || `${document.id}:chunk:${order}`),
      branchId: document.branchId,
      documentId: document.id,
      order,
      title: String(chunk.title || `Chunk ${order + 1}`).trim(),
      content: String(chunk.content),
      charCount: String(chunk.content).length,
      pageStart: Number.isFinite(chunk.pageStart) ? chunk.pageStart : null,
      pageEnd: Number.isFinite(chunk.pageEnd) ? chunk.pageEnd : null,
      createdAt: Number(chunk.createdAt) || document.createdAt
    };
  }

  function validateDocument(data) {
    if (!data || typeof data !== 'object') throw new ValidationError('The document must be an object.');
    if (!String(data.branchId || '').trim()) throw new ValidationError('The document requires a branch.');
    if (!String(data.title || '').trim()) throw new ValidationError('The document title is required.');
    const fileType = String(data.fileType || 'txt').toLowerCase();
    if (!RAG_FILE_TYPES.includes(fileType)) throw new ValidationError(`Unsupported file type: ${fileType}.`);
    const now = Date.now();
    const document = {
      id: String(data.id || createId('doc')),
      branchId: String(data.branchId).trim(),
      title: String(data.title).trim(),
      path: String(data.path || data.title).trim(),
      fileType,
      mimeType: String(data.mimeType || ''),
      fileSize: Number(data.fileSize) || 0,
      chunkCount: 0,
      imageCount: Math.max(0, Math.floor(Number(data.imageCount) || 0)),
      createdAt: Number(data.createdAt) || now,
      updatedAt: Number(data.updatedAt) || now
    };
    const chunks = (Array.isArray(data.chunks) ? data.chunks : []).map((chunk, index) => validateChunk(chunk, index, document));
    document.chunkCount = chunks.length;
    return { document, chunks };
  }

  async function createBranch(nameOrData, description = '', language = '') {
    const branch = validateBranch(typeof nameOrData === 'string'
      ? { name: nameOrData, description, language }
      : nameOrData);
    try {
      const db = await openDatabase();
      const tx = db.transaction(STORES.ragBranches, 'readwrite');
      tx.objectStore(STORES.ragBranches).add(branch);
      await transactionDone(tx);
      return branch;
    } catch (error) {
      throw writeError('branch creation', error);
    }
  }

  async function getBranches() {
    const branches = await readStore(STORES.ragBranches, store => requestResult(store.getAll()));
    return branches.sort((a, b) => b.createdAt - a.createdAt);
  }

  async function getBranchById(id) {
    if (!id) return null;
    return (await readStore(STORES.ragBranches, store => requestResult(store.get(String(id))))) || null;
  }

  async function requireBranch(id) {
    const branch = await getBranchById(id);
    if (!branch) throw new NotFoundError(`Branch ${id} does not exist.`);
    return branch;
  }

  async function updateBranch(id, updates = {}) {
    const current = await requireBranch(id);
    const next = validateBranch({ ...current, ...updates, id: current.id, createdAt: current.createdAt, updatedAt: Date.now() });
    const db = await openDatabase();
    const tx = db.transaction(STORES.ragBranches, 'readwrite');
    tx.objectStore(STORES.ragBranches).put(next);
    await transactionDone(tx);
    return next;
  }

  async function deleteBranch(id) {
    await requireBranch(id);
    const docs = await getDocumentsByBranch(id);
    const db = await openDatabase();
    const tx = db.transaction([STORES.ragBranches, ...DOCUMENT_STORES], 'readwrite');
    tx.objectStore(STORES.ragBranches).delete(id);
    await Promise.all(DOCUMENT_STORES.map(name => deleteByIndex(tx.objectStore(name), 'by_branchId', id)));
    await transactionDone(tx);
    return { success: true, deletedBranchId: id, deletedDocumentsCount: docs.length };
  }

  function writeDocument(tx, document, chunks, images) {
    tx.objectStore(STORES.ragDocuments).add(document);
    if (images.length > 0) {
      tx.objectStore(STORES.ragImages).put({ documentId: document.id, branchId: document.branchId, images });
    }
    for (const chunk of chunks) tx.objectStore(STORES.ragChunks).add(chunk);
  }

  async function removeDocumentRecords(tx, id) {
    tx.objectStore(STORES.ragDocuments).delete(id);
    tx.objectStore(STORES.ragImages).delete(id);
    await deleteByIndex(tx.objectStore(STORES.ragChunks), 'by_documentId', id);
  }

  /** Guarda un documento con sus fragmentos e imágenes; si `replaceId` existe, lo sustituye en la misma transacción. */
  async function storeDocument(data, images, replaceId = null) {
    const docImages = Array.isArray(images) ? images : [];
    const { document, chunks } = validateDocument({ ...data, imageCount: docImages.length });
    try {
      const db = await openDatabase();
      const tx = db.transaction(DOCUMENT_STORES, 'readwrite');
      if (replaceId) await removeDocumentRecords(tx, replaceId);
      writeDocument(tx, document, chunks, docImages);
      await transactionDone(tx);
    } catch (error) {
      throw writeError(replaceId ? 'document replacement' : 'document save', error);
    }
    await updateBranch(document.branchId, { updatedAt: Date.now() });
    return document;
  }

  async function saveDocument(data, images = []) {
    await requireBranch(data?.branchId);
    return storeDocument(data, images);
  }

  async function replaceDocument(oldDocId, data, images = []) {
    const existing = await getDocumentById(oldDocId);
    if (!existing) throw new NotFoundError(`Document ${oldDocId} does not exist.`);
    return storeDocument({ ...data, branchId: existing.branchId }, images, oldDocId);
  }

  async function findDocumentByPath(branchId, path) {
    if (!branchId || !path) return null;
    const cleanPath = String(path).trim();
    const docs = await getDocumentsByBranch(branchId);
    return docs.find(doc => doc.path === cleanPath) || null;
  }

  async function getDocumentImages(documentId) {
    if (!documentId) return [];
    const record = await readStore(STORES.ragImages, store => requestResult(store.get(String(documentId))));
    return record?.images || [];
  }

  async function getDocumentImage(documentId, imageId) {
    const cleanId = String(imageId || '').trim();
    const images = await getDocumentImages(documentId);
    return images.find(img => img.id === cleanId) || null;
  }

  async function getDocumentsByBranch(branchId) {
    if (!branchId) return [];
    const docs = await readStore(STORES.ragDocuments, store => getAllByIndex(store, 'by_branchId', branchId));
    return docs.sort((a, b) => b.createdAt - a.createdAt);
  }

  async function getDocumentById(id) {
    if (!id) return null;
    return (await readStore(STORES.ragDocuments, store => requestResult(store.get(String(id))))) || null;
  }

  async function getChunksByBranch(branchId) {
    if (!branchId) return [];
    const chunks = await readStore(STORES.ragChunks, store => getAllByIndex(store, 'by_branchId', branchId));
    return chunks.sort((a, b) => a.createdAt - b.createdAt || a.order - b.order);
  }

  async function getChunksByDocument(documentId) {
    if (!documentId) return [];
    const chunks = await readStore(STORES.ragChunks, store => getAllByIndex(store, 'by_documentId', documentId));
    return chunks.sort((a, b) => a.order - b.order);
  }

  /** Formas que usa el modelo para citar un fragmento: doc:chunk:N, doc#N, doc/N o doc:N. */
  function parseChunkAlias(id) {
    const match = id.match(/^([a-zA-Z0-9_-]+)[#:/](?:chunk:?)?(\d+)$/i);
    return match ? { docId: match[1], order: Number.parseInt(match[2], 10) } : null;
  }

  /** Busca un fragmento por su id, un alias o el id del documento (su primer fragmento). */
  async function getChunkById(id) {
    if (!id) return null;
    const cleanId = String(id).trim();
    const exact = await readStore(STORES.ragChunks, store => requestResult(store.get(cleanId)));
    if (exact) return exact;
    const alias = parseChunkAlias(cleanId);
    const docChunks = await getChunksByDocument(alias ? alias.docId : cleanId);
    if (!alias) return docChunks[0] || null;
    return docChunks.find(chunk => chunk.order === alias.order) || docChunks[alias.order] || null;
  }

  async function deleteDocument(id) {
    if (!(await getDocumentById(id))) return false;
    const db = await openDatabase();
    const tx = db.transaction(DOCUMENT_STORES, 'readwrite');
    await removeDocumentRecords(tx, id);
    await transactionDone(tx);
    return true;
  }

  return {
    createBranch, getBranches, getBranchById, updateBranch, deleteBranch,
    saveDocument, replaceDocument, findDocumentByPath, getDocumentsByBranch, getDocumentById,
    getChunksByBranch, getChunksByDocument, getChunkById, deleteDocument,
    getDocumentImages, getDocumentImage
  };
});
