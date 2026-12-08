/**
 * Las cuatro herramientas knowledge_* sobre las ramas activas del turno: la del navegador (IndexedDB + Orama) si está
 * activa y las del servidor activas en el proyecto si hay conexión. Solo con ramas del servidor delega en su
 * herramienta (tools/call, también en el runner de Node); solo con la del navegador resuelve aquí; con las dos, mezcla
 * la búsqueda por (términos cubiertos, reciprocal rank fusion) y el catálogo con el mismo tope, y lleva cada lectura o
 * imagen a la base que tiene el documento. Textos, topes y formato son los de py/tools/knowledge.py.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./defaults.js'));
  } else {
    root.ChatRagService = factory(root.ChatUtils, root.ChatDefaults);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, Defaults) {
  'use strict';

  const { resolveDep, SAFE_IMAGE_MIME_TYPES } = Utils;
  const {
    KNOWLEDGE_MAX_QUERY_CHARS, KNOWLEDGE_MAX_QUERY_TERMS, KNOWLEDGE_DEFAULT_RESULTS, KNOWLEDGE_MAX_RESULTS, KNOWLEDGE_RESULTS_PER_DOCUMENT,
    KNOWLEDGE_LIST_MAX, KNOWLEDGE_READ_MAX_NEIGHBORS, KNOWLEDGE_READ_MAX_CHARS, KNOWLEDGE_CHUNK_SEPARATOR, KNOWLEDGE_RRF_K
  } = Defaults;
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getManager = () => resolveDep('ChatMCP', './mcp.js').manager;
  const getFileParser = () => resolveDep('ChatFileParser', './file-parser.js');
  const getIngestion = () => resolveDep('ChatIngestionEngine', './ingestionEngine.js');
  // La rama del navegador se carga al usarla: el runner de Node, que solo consulta el servidor, no tiene IndexedDB ni Orama.
  const getStorage = () => resolveDep('ChatRagStorage', './ragStorage.js');
  const getIndex = () => resolveDep('ChatRagIndex', './rag-index.js');

  const NO_BRANCHES = 'No knowledge branches are active for this project. Ask the user to activate one in the RAG panel.';
  const ID_PATTERN = '[A-Za-z0-9_-]{1,80}';
  const CHUNK_RE = new RegExp(`^(${ID_PATTERN})(?:[#:/](?:chunk:?)?(\\d{1,6}))?$`, 'i');
  const IMAGE_RE = new RegExp(`^(?:rag-image://)?(${ID_PATTERN}):([A-Za-z0-9_.-]{1,80})$`);
  // Como el tokenizador unicode61 de FTS5: letras y dígitos; '_' separa términos.
  const TERM_RE = /[\p{L}\p{N}\p{M}]+/gu;
  const STOPWORDS = new Set([
    'a', 'al', 'an', 'and', 'at', 'by', 'con', 'de', 'del', 'el', 'en', 'for', 'from',
    'in', 'la', 'las', 'los', 'of', 'on', 'para', 'por', 'the', 'to', 'un', 'una', 'with', 'y'
  ]);
  // Extracto de un acierto de la rama del navegador, del tamaño aproximado del snippet de FTS5.
  const SNIPPET_MAX_CHARS = 320;

  // ==========================================================================
  // Ramas activas
  // ==========================================================================

  // serverRagBranches solo trae las ramas activas que existen en disco: una borrada a mano no ofrece las herramientas.
  const serverActive = config => config.serverRagBranches.length > 0 && getManager().isConnected();

  /** Hay alguna rama de conocimiento activa para el turno: la del navegador o alguna del servidor conectado. */
  const hasActiveKnowledge = config => config.localRagActive === true || serverActive(config);

  /** La rama del navegador para el modelo: sin nombre propio, «Browser». */
  async function localBranch() {
    const branch = await getStorage().getLocalBranch();
    return { id: branch.id, name: branch.name || 'Browser', language: branch.language, description: branch.description };
  }

  /** Ramas activas del turno con nombre, idioma y descripción: la del navegador primero. */
  async function activeBranches(config) {
    return [
      ...(config.localRagActive === true ? [await localBranch()] : []),
      ...(serverActive(config) ? config.serverRagBranches : [])
    ];
  }

  const formatBranch = branch => `${branch.name} (${branch.description ? `${branch.language} — ${branch.description}` : branch.language})`;

  /** Contexto de sistema con las ramas activas (nombre, idioma y descripción) y cómo usar las herramientas. */
  function formatKnowledgeContext(branches) {
    if (!branches.length) return '';
    const summary = branches.map(formatBranch).join(', ');
    const label = branches.length === 1 ? `[ACTIVE KNOWLEDGE BASE: ${summary}]` : `[ACTIVE KNOWLEDGE BASES: ${summary}]`;
    return `${label}\n- When the question may relate to the indexed documents, consult the active knowledge base first (start with knowledge_search using short key terms in each branch's language, or knowledge_documents for the catalog) before falling back to web search. Use knowledge_read for full chunks (or pass a document_id directly to read from the start) and neighbors.\n- Inspect relevant ![description](rag-image://docId:imgId) references with knowledge_image if you have vision. To show a RAG image to the user in chat, embed ![description](rag-image://docId:imgId) directly in Markdown (never local file paths). If the documents do not contain enough evidence, state so directly instead of guessing.`;
  }

  /** Contexto de sistema de las ramas del servidor activas, sin leer el navegador (runner de Node). */
  const serverKnowledgeContext = config => formatKnowledgeContext(serverActive(config) ? config.serverRagBranches : []);

  const buildKnowledgeSystemContext = async config => formatKnowledgeContext(await activeBranches(config));

  // ==========================================================================
  // Delegación en el servidor
  // ==========================================================================

  const errorResult = error => ({ success: false, error });

  /** Ejecuta la herramienta knowledge_* del servidor y devuelve su texto (el error JSON de Python, como error). */
  async function serverTool(name, args, signal) {
    const result = await getManager().client.callTool(name, args, { signal });
    const text = (result.rawResult?.content || []).filter(item => item?.type === 'text').map(item => item.text).join('\n\n');
    if (!result.isError) return { success: true, text };
    try {
      return errorResult(JSON.parse(text).error || text);
    } catch (_) {
      return errorResult(text);
    }
  }

  // ==========================================================================
  // Rama del navegador
  // ==========================================================================

  const foldDiacritics = text => String(text).toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '');

  function queryTerms(query) {
    let terms = [...new Set(String(query).toLowerCase().match(TERM_RE) || [])];
    if (terms.length > 2) {
      const meaningful = terms.filter(term => !STOPWORDS.has(term));
      if (meaningful.length) terms = meaningful;
    }
    return terms.slice(0, KNOWLEDGE_MAX_QUERY_TERMS);
  }

  /** Términos de la consulta presentes en los campos (sin tildes); con un solo término, 1. */
  function matchedTerms(normTerms, ...fields) {
    if (normTerms.size <= 1) return 1;
    const haystack = new Set(foldDiacritics(fields.join(' ')).match(TERM_RE) || []);
    return [...normTerms].filter(term => haystack.has(term)).length;
  }

  /** Extracto de una línea alrededor del primer término encontrado. */
  function snippet(content, terms) {
    const text = String(content).replace(/\s+/g, ' ').trim();
    if (text.length <= SNIPPET_MAX_CHARS) return text;
    const folded = foldDiacritics(text);
    const found = terms.map(term => folded.indexOf(foldDiacritics(term))).filter(index => index >= 0);
    const start = found.length ? Math.max(0, Math.min(...found) - Math.floor(SNIPPET_MAX_CHARS / 3)) : 0;
    const end = Math.min(text.length, start + SNIPPET_MAX_CHARS);
    return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
  }

  const clampLimit = raw => Math.max(1, Math.min(Number.parseInt(raw, 10) || KNOWLEDGE_DEFAULT_RESULTS, KNOWLEDGE_MAX_RESULTS));
  const clampNeighbors = raw => Math.max(0, Math.min(Number.parseInt(raw, 10) || 0, KNOWLEDGE_READ_MAX_NEIGHBORS));

  /** Documentos de la rama del navegador que nombra `document` (id exacto, o parte del título o la ruta). */
  async function matchingDocumentIds(document) {
    const needle = document.toLowerCase();
    return (await getStorage().getDocuments())
      .filter(doc => doc.id === document || doc.title.toLowerCase().includes(needle) || doc.path.toLowerCase().includes(needle))
      .map(doc => doc.id);
  }

  /** Mejores fragmentos de la rama del navegador con su posición y sus términos cubiertos, como knowledge_search_hits. */
  async function localSearchHits(branch, terms, document, limit) {
    let result;
    if (document) {
      const ids = await matchingDocumentIds(document);
      result = ids.length ? await getIndex().searchDocuments(ids, terms.join(' '), { limit }) : { hits: [] };
    } else {
      result = await getIndex().search(terms.join(' '), { limit, groupByDocument: true, maxPerDocument: KNOWLEDGE_RESULTS_PER_DOCUMENT });
    }
    const normTerms = new Set(terms.map(foldDiacritics));
    const chunks = await Promise.all(result.hits.map(hit => getStorage().getChunkById(hit.chunkId)));
    return result.hits.map((hit, index) => ({
      branch: branch.name,
      rank: index + 1,
      matched: matchedTerms(normTerms, hit.sectionTitle, hit.documentTitle, hit.content),
      chunkId: hit.chunkId,
      documentId: hit.documentId,
      title: hit.sectionTitle,
      docTitle: hit.documentTitle,
      pageStart: chunks[index]?.pageStart ?? null,
      pageEnd: chunks[index]?.pageEnd ?? null,
      snippet: snippet(hit.content, terms)
    }));
  }

  function pagesLabel(start, end) {
    if (start === null || start === undefined) return '';
    return end === null || end === undefined || end === start ? ` (page ${start})` : ` (pages ${start}-${end})`;
  }

  /** Orden de reciprocal rank fusion: más términos cubiertos y, a igualdad, mejor posición en su rama. */
  const byFusion = (a, b) => (b.matched - a.matched) || ((1 / (KNOWLEDGE_RRF_K + b.rank)) - (1 / (KNOWLEDGE_RRF_K + a.rank)));

  function formatSearch(query, branches, hits) {
    const names = branches.map(branch => branch.name).join(', ');
    const lines = [`[KNOWLEDGE SEARCH "${query.trim()}" in ${names}: ${hits.length} result${hits.length === 1 ? '' : 's'}]`];
    hits.forEach((hit, index) => {
      const branchNote = branches.length > 1 ? ` [branch: ${hit.branch}]` : '';
      lines.push(`${index + 1}. ${hit.docTitle} · ${hit.title}${pagesLabel(hit.pageStart, hit.pageEnd)}${branchNote}`);
      lines.push(`   chunk_id: ${hit.chunkId}`);
      lines.push(`   ${hit.snippet}`);
    });
    lines.push(hits.length
      ? 'Read a full chunk (and its neighbors) with knowledge_read; if nothing fits, try other key terms or knowledge_documents.'
      : 'No matches: try other key terms, the document language, or knowledge_documents.');
    return lines.join('\n');
  }

  // ==========================================================================
  // Herramientas
  // ==========================================================================

  const turnConfig = () => getConfig().getActive();

  async function knowledgeSearch(args, { signal } = {}) {
    const config = turnConfig();
    if (!hasActiveKnowledge(config)) return errorResult(NO_BRANCHES);
    if (config.localRagActive !== true) return serverTool('knowledge_search', args, signal);
    const query = String(args.query ?? '');
    if (query.length > KNOWLEDGE_MAX_QUERY_CHARS) return errorResult(`query cannot exceed ${KNOWLEDGE_MAX_QUERY_CHARS} characters.`);
    const document = String(args.document ?? '').trim();
    const terms = queryTerms(query);
    if (!terms.length) return errorResult('The query has no searchable words.');
    const limit = clampLimit(args.limit);
    const branch = await localBranch();
    const [local, remote] = await Promise.all([
      localSearchHits(branch, terms, document, limit),
      serverActive(config)
        ? getManager().request('zerochat/rag/search', { query, document, limit }, { signal })
        : { branches: [], hits: [] }
    ]);
    const hits = [...local, ...remote.hits].sort(byFusion).slice(0, limit);
    return { success: true, text: formatSearch(query, [branch, ...remote.branches], hits) };
  }

  async function knowledgeDocuments(args, { signal } = {}) {
    const config = turnConfig();
    if (!hasActiveKnowledge(config)) return errorResult(NO_BRANCHES);
    if (config.localRagActive !== true) return serverTool('knowledge_documents', args, signal);
    const filter = String(args.filter ?? '');
    const needle = filter.trim().toLowerCase();
    const [branch, documents, remote] = await Promise.all([
      localBranch(),
      getStorage().getDocuments(),
      serverActive(config)
        ? getManager().request('zerochat/rag/documents', { filter }, { signal })
        : { branches: [], documents: [], total: 0 }
    ]);
    const local = documents
      .filter(doc => !needle || doc.title.toLowerCase().includes(needle) || doc.path.toLowerCase().includes(needle))
      .sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0))
      .map(doc => ({ id: doc.id, title: doc.title, chunks: doc.chunkCount, images: doc.imageCount, branch: branch.name, language: branch.language }));
    const total = local.length + remote.total;
    const lines = [
      `[KNOWLEDGE DOCUMENTS: ${total}]`,
      `Branches: ${[branch, ...remote.branches].map(formatBranch).join(', ')}`,
      ...[...local, ...remote.documents].slice(0, KNOWLEDGE_LIST_MAX)
        .map(doc => `- ${doc.title} (document_id: ${doc.id}, chunks: ${doc.chunks}, images: ${doc.images}) [branch: ${doc.branch}, ${doc.language}]`)
    ];
    if (total > KNOWLEDGE_LIST_MAX) lines.push(`[... ${total - KNOWLEDGE_LIST_MAX} more documents not shown: pass filter to narrow the list]`);
    return { success: true, text: lines.join('\n') };
  }

  /** Fragmentos de la rama del navegador con sus vecinos, acotados a KNOWLEDGE_READ_MAX_CHARS como knowledge_read. */
  async function readLocalChunks(branch, document, order, before, after) {
    const chunks = await getStorage().getChunksByDocument(document.id);
    const total = chunks.length;
    const rows = chunks.filter(chunk => chunk.order >= order - before && chunk.order <= order + after);
    if (!rows.length) return errorResult(`The document has ${total} chunks (0 to ${total - 1}).`);
    const parts = [];
    let used = 0;
    let truncatedAt = null;
    for (const row of rows) {
      const text = `--- ${row.id} · ${row.title}${pagesLabel(row.pageStart, row.pageEnd)} ---\n${row.content}`;
      const separator = parts.length ? KNOWLEDGE_CHUNK_SEPARATOR.length : 0;
      if (used + separator + text.length > KNOWLEDGE_READ_MAX_CHARS) {
        const remaining = Math.max(0, KNOWLEDGE_READ_MAX_CHARS - used - separator);
        if (remaining) parts.push(text.slice(0, remaining));
        truncatedAt = row.id;
        break;
      }
      parts.push(text);
      used += separator + text.length;
    }
    let body = parts.join(KNOWLEDGE_CHUNK_SEPARATOR);
    if (truncatedAt) body += `\n[truncated at ${KNOWLEDGE_READ_MAX_CHARS} characters: read ${truncatedAt} on its own to see the rest]`;
    const last = rows.at(-1).order;
    const next = last + 1 < total ? ` · next: ${document.id}:chunk:${last + 1}]` : ']';
    return { success: true, text: `${body}\n[${document.title} · branch ${branch.name} · chunks ${rows[0].order}-${last} of 0-${total - 1}${next}` };
  }

  async function knowledgeRead(args, { signal } = {}) {
    const config = turnConfig();
    if (!hasActiveKnowledge(config)) return errorResult(NO_BRANCHES);
    if (config.localRagActive !== true) return serverTool('knowledge_read', args, signal);
    const chunkId = String(args.chunk_id ?? '').trim();
    const parsed = chunkId.match(CHUNK_RE);
    if (!parsed) return errorResult('chunk_id must look like <document_id>:chunk:<n> or be a document_id.');
    const document = await getStorage().getDocumentById(parsed[1]);
    if (!document) {
      return serverActive(config) ? serverTool('knowledge_read', args, signal) : errorResult(`Chunk ${chunkId} is not in the active knowledge branches.`);
    }
    return readLocalChunks(await localBranch(), document, Number(parsed[2] || 0), clampNeighbors(args.before), clampNeighbors(args.after));
  }

  /** Imagen de la rama del navegador con los mismos formatos y tope que la ingesta y knowledge_image. */
  async function readLocalImage(ref, documentId, imageId) {
    const image = await getStorage().getDocumentImage(documentId, imageId);
    if (!image?.dataUrl) return errorResult(`Image ${ref} is not in the active knowledge branches.`);
    const dataUrl = image.isCmyk ? await getFileParser().convertCmykDataUrlToRgb(image.dataUrl) : image.dataUrl;
    const [header, data = ''] = String(dataUrl).split(',', 2);
    const rawMime = header.startsWith('data:') ? header.slice(5).split(';')[0].trim().toLowerCase() : '';
    const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    if (!SAFE_IMAGE_MIME_TYPES.has(mimeType)) return errorResult(`Image format '${mimeType || 'unknown'}' is not supported for vision.`);
    const bytes = Math.floor(data.length * 3 / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
    if (bytes <= 0) return errorResult('The stored image is empty.');
    const { MAX_RAG_IMAGE_BYTES } = getIngestion();
    if (bytes > MAX_RAG_IMAGE_BYTES) return errorResult(`Image exceeds the maximum size of ${MAX_RAG_IMAGE_BYTES} bytes.`);
    return { success: true, imageRef: ref, label: String(image.label || ''), page: Number.isFinite(image.page) ? image.page : null, mimeType, dataUrl: `data:${mimeType};base64,${data}` };
  }

  /** Imagen de una rama del servidor como la devuelve su knowledge_image ({ label, page, mime_type, image_base64 }). */
  async function readServerImage(ref, args, signal) {
    const result = await serverTool('knowledge_image', args, signal);
    if (!result.success) return result;
    const image = JSON.parse(result.text);
    if (image.success === false) return errorResult(image.error);
    return { success: true, imageRef: ref, label: String(image.label || ''), page: image.page ?? null, mimeType: image.mime_type, dataUrl: `data:${image.mime_type};base64,${image.image_base64}` };
  }

  async function knowledgeImage(args, { signal } = {}) {
    const config = turnConfig();
    if (!hasActiveKnowledge(config)) return errorResult(NO_BRANCHES);
    const ref = String(args.ref ?? '').trim();
    const parsed = ref.match(IMAGE_RE);
    if (!parsed) return errorResult('ref must look like rag-image://<document_id>:<image_id>.');
    // Sin esquema, la referencia no se mostraría en el chat (Utils.sanitizeImageUrl solo admite rag-image://).
    const canonicalRef = `rag-image://${parsed[1]}:${parsed[2]}`;
    if (config.localRagActive === true && await getStorage().getDocumentById(parsed[1])) return readLocalImage(canonicalRef, parsed[1], parsed[2]);
    if (serverActive(config)) return readServerImage(canonicalRef, { ...args, ref: canonicalRef }, signal);
    return errorResult(`Image ${ref} is not in the active knowledge branches.`);
  }

  // Por debajo de este contexto el esquema de herramientas, el protocolo y unos pocos fragmentos
  // fuerzan la compactación casi de inmediato y el RAG deja de ser fiable.
  const RAG_MIN_CONTEXT_TOKENS = 32768;

  /** Devuelve el límite de contexto conocido si es insuficiente para RAG; null si basta o se desconoce. */
  function getInsufficientRagContextLimit(config = {}) {
    const limit = Number(config.modelContextLimit);
    return Number.isFinite(limit) && limit > 0 && limit < RAG_MIN_CONTEXT_TOKENS ? Math.floor(limit) : null;
  }

  return {
    RAG_MIN_CONTEXT_TOKENS, getInsufficientRagContextLimit,
    hasActiveKnowledge, buildKnowledgeSystemContext, serverKnowledgeContext,
    knowledgeSearch, knowledgeDocuments, knowledgeRead, knowledgeImage
  };
});
