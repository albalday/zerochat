/**
 * Copias de seguridad de ramas de conocimiento (formato zerochat-knowledge v2), comunes a toda base de
 * conocimiento con la interfaz de js/rag-local-source.js: una copia de una base se restaura en cualquier otra.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./ingestionEngine.js'));
  } else {
    root.ChatRagBackup = factory(root.ChatUtils, root.ChatIngestionEngine);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, Ingestion) {
  'use strict';

  const { createId } = Utils;
  const BACKUP_SCHEMA = 'zerochat-knowledge';
  const BACKUP_VERSION = 2;
  // Texto de una copia comprimida: cerca del límite de cadenas del navegador, que la importación no puede pasar.
  const MAX_BACKUP_TEXT_BYTES = 512 * 1024 * 1024;

  const yieldToUi = () => new Promise(resolve => setTimeout(resolve, 0));

  /** Informa del progreso y cede el hilo cada diez documentos. */
  async function reportProgress(onProgress, current, total, docTitle) {
    if (typeof onProgress !== 'function') return;
    onProgress({ current, total, percent: Math.round((current / total) * 100), docTitle });
    if (current % 10 === 0) await yieldToUi();
  }

  async function buildDocumentExport(source, branchId, document) {
    const { chunks, images } = await source.readDocumentContent(branchId, document.id);
    return {
      id: document.id,
      title: document.title,
      path: document.path,
      fileType: document.fileType,
      mimeType: document.mimeType,
      fileSize: document.fileSize,
      imageCount: document.imageCount,
      images: images.length > 0 ? images : undefined,
      chunks: chunks.map(({ order, title, content, pageStart, pageEnd }) => ({ order, title, content, pageStart, pageEnd }))
    };
  }

  /**
   * Copia de seguridad de una rama de `source` como Blob JSON, comprimido con gzip si el navegador lo permite
   * y no se pide lo contrario. Los documentos se serializan uno a uno para no duplicar la rama en memoria.
   */
  async function exportBranchBlob(source, branchId, { compress = true, onProgress } = {}) {
    const branch = await source.getBranch(branchId);
    if (!branch) throw new Error(`Branch ${branchId} does not exist.`);
    const documents = await source.listDocuments(branchId);
    const safeName = String(branch.name).normalize('NFKD')
      .replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'knowledge';
    const header = JSON.stringify({
      schema: BACKUP_SCHEMA,
      version: BACKUP_VERSION,
      exportedAt: new Date().toISOString(),
      branch: { name: branch.name, description: branch.description, language: branch.language }
    });

    const encoder = new TextEncoder();
    let index = 0;
    let stream = new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode(`${header.slice(0, -1)},"documents":[\n`)); },
      async pull(controller) {
        if (index >= documents.length) {
          controller.enqueue(encoder.encode('\n]}'));
          controller.close();
          return;
        }
        const document = documents[index++];
        controller.enqueue(encoder.encode((index > 1 ? ',\n' : '') + JSON.stringify(await buildDocumentExport(source, branchId, document))));
        await reportProgress(onProgress, index, documents.length, document.title);
      }
    });
    const compressed = compress && typeof CompressionStream !== 'undefined';
    if (compressed) stream = stream.pipeThrough(new CompressionStream('gzip'));
    const blob = await new Response(stream).blob();
    return {
      blob: compressed ? blob : new Blob([blob], { type: 'application/json' }),
      compressed,
      filename: `${safeName}.zerochat-knowledge.json${compressed ? '.gz' : ''}`
    };
  }

  async function isGzipBlob(blob) {
    const bytes = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    return bytes[0] === 0x1F && bytes[1] === 0x8B;
  }

  /**
   * Texto de un fichero de copia de seguridad de exportBranchBlob. Se descomprime si es gzip por su
   * extensión o, aunque lo hayan renombrado, por su firma.
   */
  async function readBackupText(file) {
    if (file.name.toLowerCase().endsWith('.gz') || await isGzipBlob(file)) {
      // Se corta al pasar del tope en lugar de agotar la memoria hasta el límite de cadenas del navegador.
      return Ingestion.readGzipText(file, MAX_BACKUP_TEXT_BYTES);
    }
    return file.text();
  }

  /** Cambia las referencias rag-image:// de los fragmentos al nuevo id del documento. */
  function remapImageReferences(chunks, oldDocId, newDocId) {
    if (!oldDocId || oldDocId === newDocId) return chunks;
    const from = `rag-image://${oldDocId}:`;
    const to = `rag-image://${newDocId}:`;
    return chunks.map(chunk => chunk.content?.includes(from) ? { ...chunk, content: chunk.content.split(from).join(to) } : chunk);
  }

  /**
   * Restaura una copia de seguridad como rama nueva de `source`, con ids de documento nuevos para no chocar con
   * los existentes; si algo falla, borra la rama a medio importar.
   */
  async function importBranch(source, backup, onProgress) {
    let data = backup;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); }
      catch (error) { throw new Error('The backup is not valid JSON.', { cause: error }); }
    }
    if (!data || data.schema !== BACKUP_SCHEMA || data.version !== BACKUP_VERSION || !data.branch || !Array.isArray(data.documents)) {
      throw new Error('Unsupported knowledge backup format.');
    }
    const branch = await source.createBranch(data.branch);
    try {
      let current = 0;
      for (const document of data.documents) {
        const targetDocId = createId('doc');
        await source.saveDocument(branch.id, {
          id: targetDocId,
          title: document.title,
          path: document.path,
          fileType: document.fileType,
          mimeType: document.mimeType,
          fileSize: document.fileSize,
          chunks: remapImageReferences(Array.isArray(document.chunks) ? document.chunks : [], document.id, targetDocId)
        }, document.images || []);
        await reportProgress(onProgress, ++current, data.documents.length, document.title);
      }
      return branch;
    } catch (error) {
      try {
        await source.deleteBranch(branch.id);
      } catch (rollbackError) {
        console.warn('[RagBackup] Import rollback failed:', rollbackError);
      }
      throw error;
    }
  }

  return { exportBranchBlob, readBackupText, importBranch };
});
