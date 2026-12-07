/**
 * Base de conocimiento del servidor vista por el panel RAG, la ingesta y el respaldo: la misma interfaz que
 * js/rag-local-source.js sobre los métodos zerochat/rag/* (una base SQLite por rama en el servidor). Los documentos
 * se suben ya extraídos en partes de hasta el tamaño que indica el servidor al empezar cada subida.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'));
  } else {
    root.ChatRagServerSource = factory(root.ChatUtils);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  const { resolveDep } = Utils;
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getManager = () => resolveDep('ChatMCP', './mcp.js').manager;
  const clearImages = documentId => resolveDep('ChatMarkdown', './markdown.js').clearRagImagesCache(documentId);
  // Subir o leer una parte de varios MB puede tardar más que el plazo de una petición normal.
  const TRANSFER_TIMEOUT_MS = 120000;
  // Margen para el sobre JSON-RPC y los campos de la parte, que no cuentan en los elementos.
  const PART_ENVELOPE_BYTES = 64 * 1024;

  const request = (method, params, options) => getManager().request(method, params, options);
  const jsonBytes = value => new TextEncoder().encode(JSON.stringify(value)).length;

  const listBranches = async () => (await request('zerochat/rag/branches/list')).branches;
  const getBranch = async id => (await request('zerochat/rag/branches/get', { branchId: id })).branch;
  const createBranch = async fields => (await request('zerochat/rag/branches/create', { branch: fields })).branch;
  const updateBranch = async (id, fields) => (await request('zerochat/rag/branches/update', { branchId: id, branch: fields })).branch;
  async function deleteBranch(id) {
    await request('zerochat/rag/branches/delete', { branchId: id });
    clearImages();
  }
  const listDocuments = async branchId => (await request('zerochat/rag/documents/list', { branchId })).documents;
  const findDocumentByPath = async (branchId, path) => (await request('zerochat/rag/documents/find', { branchId, path })).document;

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

  /** Sube un documento por partes y lo publica; con `replaceId`, el servidor sustituye ese documento al publicarlo. */
  async function saveDocument(branchId, data, images = [], replaceId = null, options = {}) {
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
  }

  async function deleteDocument(branchId, documentId) {
    const { deleted } = await request('zerochat/rag/documents/delete', { branchId, documentId });
    clearImages(documentId);
    return deleted;
  }

  async function readAll(branchId, documentId, kind) {
    const items = [];
    let offset = 0;
    while (offset !== null) {
      const page = await request('zerochat/rag/documents/read', { branchId, documentId, kind, offset }, { timeoutMs: TRANSFER_TIMEOUT_MS });
      items.push(...page.items);
      offset = page.nextOffset;
    }
    return items;
  }

  async function readDocumentContent(branchId, documentId) {
    return { chunks: await readAll(branchId, documentId, 'chunks'), images: await readAll(branchId, documentId, 'images') };
  }

  // Instrucción de cada imagen en una ejecución describeImages: la descripción va al texto de sus fragmentos, que se
  // buscan por palabras, así que pide lo visible y en el idioma del documento.
  const IMAGE_DESCRIPTION_PROMPT = 'Describe this image from a document so that it can be found by text search. ' +
    'In 2-4 sentences, say what kind of image it is (chart, table, diagram, photo, logo...) and what it shows, and ' +
    'transcribe its key visible text: titles, labels, axis names and figures. Use the surrounding text only to identify ' +
    'what the image refers to; do not invent data that is not visible. Write in the language of the document text, as ' +
    'one plain paragraph without preamble.';

  /** Imágenes de la rama y cuántas tienen descripción, contadas al momento por el servidor. */
  const imageStats = branchId => request('zerochat/rag/images/stats', { branchId });

  /** Lanza en el proyecto la descripción de las imágenes pendientes de la rama con un perfil del servidor y sus topes. */
  const describeImages = (branchId, { profile, minImageSide, maxImageMegapixels, maxImageBytes }) => request('zerochat/rag/images/describe', {
    branchId, profile, minImageSide, maxImageMegapixels, maxImageBytes, prompt: IMAGE_DESCRIPTION_PROMPT
  });

  const activeBranchIds = () => getConfig().getActive().serverRagBranchIds;

  /** Aplica las ramas activas del proyecto y las guarda en su entorno del servidor; revierte si el servidor lo rechaza. */
  async function setActiveBranchIds(ids) {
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
  }

  /** Quita de la selección del proyecto las ramas que ya no existen en disco (p. ej. borradas a mano) y lo persiste. */
  function pruneSelections(existingIds) {
    const active = activeBranchIds();
    const kept = active.filter(id => existingIds.includes(id));
    if (kept.length === active.length) return;
    getConfig().updateRuntime({ serverRagBranchIds: kept });
    getManager().saveProjectEnvironment({ serverRagBranchIds: kept })
      .catch(error => console.warn('[RagServerSource] Could not persist pruned server RAG branches:', error));
  }

  return {
    listBranches, getBranch, createBranch, updateBranch, deleteBranch,
    listDocuments, findDocumentByPath, saveDocument, deleteDocument, readDocumentContent,
    imageStats, describeImages, activeBranchIds, setActiveBranchIds, pruneSelections
  };
});
