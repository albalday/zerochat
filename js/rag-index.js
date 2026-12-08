/** Índices Orama en memoria derivados de los fragmentos de la rama del navegador guardados en IndexedDB. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('@orama/orama'), require('./ragStorage.js'));
  } else {
    root.ChatRagIndex = factory(root.ZeroChatOrama, root.ChatRagStorage);
  }
})(typeof self !== 'undefined' ? self : this, function (Orama, RagStorage) {
  'use strict';

  // Índice de toda la rama del navegador y, perezosos, los de un solo documento; `revision` descarta los que terminan
  // de construirse después de una escritura.
  let index = null;
  let build = null;
  const documentIndexes = new Map();
  const documentBuilds = new Map();
  let revision = 0;

  async function createSearchIndex(language, chunks, documents) {
    const documentsById = new Map(documents.map(document => [document.id, document]));
    const db = await Orama.create({
      schema: {
        id: 'string',
        documentId: 'string',
        chunkId: 'string',
        rawTitle: 'string',
        documentTitle: 'string',
        sectionTitle: 'string',
        content: 'string',
        fileType: 'string',
        order: 'number'
      },
      components: { tokenizer: { language: language || 'spanish', stemming: false } }
    });
    if (chunks.length > 0) {
      const records = chunks.map(chunk => {
        const document = documentsById.get(chunk.documentId) || {};
        const rawDocTitle = document.title || '';
        const unsluggedDocTitle = rawDocTitle.replace(/[_\-]+/g, ' ');
        const searchableDocTitle = unsluggedDocTitle !== rawDocTitle
          ? `${rawDocTitle} ${unsluggedDocTitle}`
          : rawDocTitle;
        return {
          id: chunk.id,
          documentId: chunk.documentId,
          chunkId: chunk.id,
          rawTitle: rawDocTitle,
          documentTitle: searchableDocTitle,
          sectionTitle: chunk.title || '',
          content: chunk.content || '',
          fileType: document.fileType || '',
          order: chunk.order || 0
        };
      });
      await Orama.insertMultiple(db, records, 250);
    }
    return db;
  }

  async function buildIndex() {
    if (index) return index;
    if (build) return build;
    const startRevision = revision;
    const pending = (async () => {
      const [branch, chunks, documents] = await Promise.all([RagStorage.getLocalBranch(), RagStorage.getChunks(), RagStorage.getDocuments()]);
      const db = await createSearchIndex(branch.language, chunks, documents);
      if (revision === startRevision) index = db;
      return db;
    })();
    build = pending;
    try {
      return await pending;
    } finally {
      if (build === pending) build = null;
    }
  }

  async function buildDocumentIndex(documentId) {
    if (!documentId) throw new Error('A document is required to build the index.');
    if (documentIndexes.has(documentId)) return documentIndexes.get(documentId);
    if (documentBuilds.has(documentId)) return documentBuilds.get(documentId);
    const startRevision = revision;
    const pending = (async () => {
      const [branch, document] = await Promise.all([RagStorage.getLocalBranch(), RagStorage.getDocumentById(documentId)]);
      if (!document) throw new Error(`Document ${documentId} does not exist.`);
      const db = await createSearchIndex(branch.language, await RagStorage.getChunksByDocument(documentId), [document]);
      if (revision === startRevision) documentIndexes.set(documentId, db);
      return db;
    })();
    documentBuilds.set(documentId, pending);
    try {
      return await pending;
    } finally {
      if (documentBuilds.get(documentId) === pending) documentBuilds.delete(documentId);
    }
  }

  const COMMON_STOPWORDS = new Set([
    'of', 'the', 'in', 'and', 'to', 'for', 'with', 'on', 'at', 'from', 'by', 'an', 'a',
    'de', 'la', 'el', 'los', 'las', 'en', 'y', 'del', 'al', 'por', 'con', 'para'
  ]);

  function prepareSearchQuery(rawQuery) {
    if (!rawQuery) return { cleanedTerm: '', tolerance: 0 };
    // 1. Eliminar extensiones de archivo que solo añaden ruido (.pdf, .txt, etc.)
    let cleaned = String(rawQuery).replace(/\.(?:pdf|txt|md|csv|json)\b/gi, ' ');
    // 2. Eliminar operadores booleanos aislados en mayúsculas
    cleaned = cleaned.replace(/\b(?:OR|AND|NOT)\b/g, ' ');
    // 3. Normalizar guiones y barras bajas a espacios para que "3M_2018_10K" se busque como términos individuales
    cleaned = cleaned.replace(/[_\-]+/g, ' ');
    // 4. Limpiar comillas, corchetes y caracteres conflictivos para el tokenizador
    cleaned = cleaned.replace(/["'()[\]{}#*:;]/g, ' ');
    cleaned = cleaned.replace(/\s+/g, ' ').trim();

    // 5. Filtrar palabras vacías (stopwords) comunes cuando hay múltiples términos
    const tokens = cleaned.split(/\s+/).filter(Boolean);
    const nonStopTokens = tokens.filter(t => !COMMON_STOPWORDS.has(t.toLowerCase()));
    const effectiveTokens = (tokens.length > 2 && nonStopTokens.length > 0) ? nonStopTokens : tokens;
    const finalTerm = effectiveTokens.join(' ');

    // 6. Tolerancia inteligente:
    // Si contiene tokens cortos (<= 3 caracteres como "3M", "AMD", "Q1", "SEC"), usar tolerance 0
    // para evitar falsos positivos por distancia Levenshtein (ej. "3M" <-> "TM" o "PM")
    const hasShortToken = effectiveTokens.some(t => t.length > 0 && t.length <= 3);
    const tolerance = hasShortToken ? 0 : 1;

    return { cleanedTerm: finalTerm || String(rawQuery).trim(), tolerance };
  }

  async function searchIndex(db, term, options = {}) {
    const rawQuery = String(term || '').trim();
    if (!rawQuery) return { count: 0, elapsed: null, hits: [] };
    const { cleanedTerm, tolerance: autoTolerance } = prepareSearchQuery(rawQuery);
    if (!cleanedTerm) return { count: 0, elapsed: null, hits: [] };

    const tolerance = Number.isInteger(options.tolerance) ? options.tolerance : autoTolerance;
    const limit = Number(options.limit) > 0 ? Number(options.limit) : 10;

    const searchParams = {
      term: cleanedTerm,
      properties: ['documentTitle', 'sectionTitle', 'content'],
      boost: {
        documentTitle: 5,
        sectionTitle: 2,
        content: 1
      },
      limit,
      tolerance
    };
    if (options.groupByDocument) {
      searchParams.groupBy = {
        properties: ['documentId'],
        maxResult: Number(options.maxPerDocument) > 0 ? Number(options.maxPerDocument) : 2
      };
    }
    const result = await Orama.search(db, searchParams);
    let rawHits = result.hits || [];
    if (options.groupByDocument && Array.isArray(result.groups)) {
      const groups = result.groups.map(group => Array.isArray(group.result) ? group.result : []);
      const groupedHits = [];
      const maxPerDocument = Number(options.maxPerDocument) > 0 ? Number(options.maxPerDocument) : 2;
      // Una ronda toma el resultado `round` de cada documento; sin ninguno, los grupos están agotados.
      for (let round = 0; round < maxPerDocument && groupedHits.length < limit; round += 1) {
        const before = groupedHits.length;
        for (const group of groups) {
          if (group[round]) groupedHits.push(group[round]);
          if (groupedHits.length >= limit) break;
        }
        if (groupedHits.length === before) break;
      }
      rawHits = groupedHits;
    }
    return {
      count: result.count || 0,
      elapsed: result.elapsed || null,
      hits: rawHits.map(hit => ({
        id: hit.id,
        score: hit.score,
        documentId: hit.document.documentId,
        chunkId: hit.document.chunkId,
        documentTitle: hit.document.rawTitle || hit.document.documentTitle,
        sectionTitle: hit.document.sectionTitle,
        content: hit.document.content,
        order: hit.document.order
      }))
    };
  }

  async function search(term, options = {}) {
    return searchIndex(await buildIndex(), term, options);
  }

  async function searchDocuments(documentIds, term, options = {}) {
    const ids = Array.from(new Set((Array.isArray(documentIds) ? documentIds : [documentIds])
      .map(id => String(id || '').trim()).filter(Boolean)));
    if (ids.length === 0) return { count: 0, elapsed: null, hits: [] };
    const limit = Number(options.limit) > 0 ? Number(options.limit) : 10;
    const results = await Promise.all(ids.map(async documentId => searchIndex(await buildDocumentIndex(documentId), term, { ...options, limit })));
    const hits = results.flatMap(result => result.hits || [])
      .sort((a, b) => (b.score || 0) - (a.score || 0))
      .slice(0, limit);
    return {
      count: results.reduce((total, result) => total + (result.count || 0), 0),
      elapsed: null,
      hits
    };
  }

  /** Descarta los índices tras cualquier escritura en la rama del navegador; se reconstruyen en la próxima búsqueda. */
  function invalidate() {
    index = null;
    build = null;
    documentIndexes.clear();
    documentBuilds.clear();
    revision += 1;
  }

  return { search, searchDocuments, invalidate };
});
