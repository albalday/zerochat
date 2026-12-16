/**
 * Fuentes de base de conocimiento vistas por el panel RAG y la ingesta:
 * - `local`: rama única del navegador en IndexedDB (`BROWSER_RAG_BRANCH_ID`).
 * - `server`: ramas en SQLite del servidor local sobre los métodos `zerochat/rag/*`.
 * Ambas comparten las operaciones de rama y documentos, cada una acotada a su rama:
 *   listBranches() -> ramas con metrics { documentCount, totalBytes }, getBranch(id), updateBranch(id, fields),
 *   listDocuments(branchId), findDocumentByPath(branchId, path), saveDocument(branchId, data, images, replaceId),
 *   deleteDocument(branchId, documentId).
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./ragStorage.js'), require('./rag-index.js'), require('./utils.js'), require('./defaults.js'));
  } else {
    root.ChatRagSources = factory(root.ChatRagStorage, root.ChatRagIndex, root.ChatUtils, root.ChatDefaults);
  }
})(typeof self !== 'undefined' ? self : this, function (RagStorage, RagIndex, Utils, Defaults) {
  'use strict';

  const { resolveDep } = Utils;
  const { BROWSER_RAG_BRANCH_ID } = Defaults;
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const clearImages = documentId => resolveDep('ChatMarkdown', './markdown.js').clearRagImagesCache(documentId);

  // --- Base de conocimiento del navegador (IndexedDB) ---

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

  const local = {
    listBranches: async () => [await localBranch()],
    getBranch: async id => (id === BROWSER_RAG_BRANCH_ID ? localBranch() : null),
    async updateBranch(_id, fields) {
      await RagStorage.updateLocalBranch(fields);
      RagIndex.invalidate();
      return localBranch();
    },
    /** Vacía la rama: borra todos sus documentos y conserva su nombre, descripción e idioma. */
    async clearBranch() {
      await RagStorage.clearDocuments();
      RagIndex.invalidate();
      clearImages();
    },
    listDocuments: () => RagStorage.getDocuments(),
    findDocumentByPath: (_branchId, path) => RagStorage.findDocumentByPath(path),
    /** Guarda un documento en la rama; con `replaceId`, sustituye ese documento en la misma operación. */
    async saveDocument(_branchId, data, images = [], replaceId = null) {
      const document = replaceId
        ? await RagStorage.replaceDocument(replaceId, data, images)
        : await RagStorage.saveDocument(data, images);
      RagIndex.invalidate();
      return document;
    },
    /** Borra el documento; devuelve si existía. */
    async deleteDocument(_branchId, documentId) {
      if (!(await RagStorage.deleteDocument(documentId))) return false;
      RagIndex.invalidate();
      clearImages(documentId);
      return true;
    },
    isActive: () => getConfig().getActive().localRagActive,
    setActive: active => getConfig().setLocalRagActive(getMCP().currentProject(), active)
  };

  // --- Base de conocimiento del servidor (SQLite vía zerochat/rag/*) ---

  const getManager = () => getMCP().manager;
  // Subir una parte de varios MB puede tardar más que el plazo de una petición normal.
  const TRANSFER_TIMEOUT_MS = 120000;
  // Margen para el sobre JSON-RPC y los campos de la parte, que no cuentan en los elementos.
  const PART_ENVELOPE_BYTES = 64 * 1024;

  const request = (method, params, options) => getManager().request(method, params, options);
  const jsonBytes = value => new TextEncoder().encode(JSON.stringify(value)).length;

  /** Reparte fragmentos e imágenes en partes cuyo contenido no pasa de `maxBytes`. */
  function splitParts(chunks, images, maxBytes) {
    const parts = [];
    let current = { chunks: [], images: [] };
    let size = 0;
    const add = (kind, item) => {
      const bytes = jsonBytes(item);
      if (bytes > maxBytes) throw new Error('A chunk or image is larger than the server accepts in one upload part.');
      if (size + bytes > maxBytes) {
        parts.push(current);
        current = { chunks: [], images: [] };
        size = 0;
      }
      current[kind].push(item);
      size += bytes;
    };
    chunks.forEach(chunk => add('chunks', chunk));
    images.forEach(image => add('images', image));
    parts.push(current);
    return parts;
  }

  // Instrucción de cada imagen en una ejecución describeImages: la descripción va al texto de sus fragmentos, que se
  // buscan por palabras, así que pide lo visible y en el idioma del documento.
  const IMAGE_DESCRIPTION_PROMPT = 'Describe this image from a document so that it can be found by text search. ' +
    'If the image is dense with text (such as a scanned page, table, form or screenshot), transcribe all visible text, ' +
    'headings, labels and figures in reading order without summarizing. Otherwise, in 2-4 sentences, say what kind of ' +
    'image it is (chart, diagram, photo, logo...) and what it shows, including its visible titles, labels, axis names ' +
    'and figures. Use the surrounding text only to identify what the image refers to; do not invent data that is not ' +
    'visible. Write in the language of the document text, as plain text without preamble.';

  const server = {
    listBranches: async () => (await request('zerochat/rag/branches/list')).branches,
    getBranch: async id => (await request('zerochat/rag/branches/get', { branchId: id })).branch,
    createBranch: async fields => (await request('zerochat/rag/branches/create', { branch: fields })).branch,
    /** Guarda nombre, idioma y descripción; si la rama está activa, el contexto del modelo los toma ya en el próximo turno. */
    async updateBranch(id, fields) {
      const { branch } = await request('zerochat/rag/branches/update', { branchId: id, branch: fields });
      const Config = getConfig();
      const active = Config.getActive().serverRagBranches;
      if (active.some(item => item.id === id)) Config.updateRuntime({ serverRagBranches: active.map(item => (item.id === id ? branch : item)) });
      return branch;
    },
    async deleteBranch(id) {
      await request('zerochat/rag/branches/delete', { branchId: id });
      clearImages();
    },
    listDocuments: async branchId => (await request('zerochat/rag/documents/list', { branchId })).documents,
    findDocumentByPath: async (branchId, path) => (await request('zerochat/rag/documents/find', { branchId, path })).document,
    /** Sube un documento por partes y lo publica; con `replaceId`, el servidor sustituye ese documento al publicarlo. */
    async saveDocument(branchId, data, images = [], replaceId = null, options = {}) {
      const { chunks = [], ...document } = data;
      const signal = options?.signal;
      const { documentId, partMaxBytes } = await request('zerochat/rag/documents/begin', { branchId, document, replaceId }, { signal });
      try {
        for (const part of splitParts(chunks, images, partMaxBytes - PART_ENVELOPE_BYTES)) {
          if (signal?.aborted) throw signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' });
          await request('zerochat/rag/documents/part', { branchId, documentId, ...part }, { timeoutMs: TRANSFER_TIMEOUT_MS, signal });
        }
        return (await request('zerochat/rag/documents/commit', { branchId, documentId }, { signal })).document;
      } catch (error) {
        // Sin signal: la limpieza de la subida interrumpida debe completarse aunque el usuario haya cancelado.
        await request('zerochat/rag/documents/delete', { branchId, documentId })
          .catch(cleanupError => console.warn('[RagServerSource] Could not remove an interrupted upload:', cleanupError));
        throw error;
      }
    },
    async deleteDocument(branchId, documentId) {
      const { deleted } = await request('zerochat/rag/documents/delete', { branchId, documentId });
      clearImages(documentId);
      return deleted;
    },
    /** Imágenes de la rama y cuántas tienen descripción, contadas al momento por el servidor. */
    imageStats: branchId => request('zerochat/rag/images/stats', { branchId }),
    /** Lanza en el proyecto la descripción de las imágenes pendientes de la rama con un perfil del servidor y sus topes. */
    describeImages: (branchId, { profile, minImageSide, maxImageMegapixels, maxImageBytes }) => request('zerochat/rag/images/describe', {
      branchId, profile, minImageSide, maxImageMegapixels, maxImageBytes, prompt: IMAGE_DESCRIPTION_PROMPT
    }),
    activeBranchIds: () => getConfig().getActive().serverRagBranchIds,
    /** Aplica las ramas activas del proyecto y las guarda en su entorno del servidor; revierte si el servidor lo rechaza. */
    async setActiveBranchIds(ids) {
      const Config = getConfig();
      const previous = Config.getActive().serverRagBranchIds;
      const { serverRagBranchIds } = Config.updateRuntime({ serverRagBranchIds: ids });
      try {
        await getManager().saveProjectEnvironment({ serverRagBranchIds });
        return serverRagBranchIds;
      } catch (error) {
        Config.updateRuntime({ serverRagBranchIds: previous });
        throw error;
      }
    },
    /** Quita de la selección del proyecto las ramas que ya no existen en disco (p. ej. borradas a mano) y lo persiste. */
    pruneSelections(existingIds) {
      const active = server.activeBranchIds();
      const kept = active.filter(id => existingIds.includes(id));
      if (kept.length === active.length) return;
      getConfig().updateRuntime({ serverRagBranchIds: kept });
      getManager().saveProjectEnvironment({ serverRagBranchIds: kept })
        .catch(error => console.warn('[RagServerSource] Could not persist pruned server RAG branches:', error));
    }
  };

  return { local, server };
});
