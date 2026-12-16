/** Herramientas nativas de base de conocimiento: knowledge_search, knowledge_documents, knowledge_read y knowledge_image. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('../../utils.js'), require('../../i18n.js'), require('../../defaults.js'));
  } else {
    root.ChatBuiltinKnowledgeTools = factory(root.ChatUtils, root.ChatI18n, root.ChatDefaults);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Defaults) {
  'use strict';

  const { escapeHtml, resolveDep } = Utils;
  const { t } = I18n;
  const getCards = () => resolveDep('ChatToolCards', './tool-cards.js');
  const getRagService = () => resolveDep('ChatRagService', './rag-service.js');
  // Con la rama del navegador o alguna del servidor activas; el servidor resuelve las suyas (tools/call o mezcla).
  const isAvailable = config => getRagService().hasActiveKnowledge(config);

  const {
    KNOWLEDGE_MAX_QUERY_CHARS,
    KNOWLEDGE_DEFAULT_RESULTS,
    KNOWLEDGE_MAX_RESULTS,
    KNOWLEDGE_READ_MAX_NEIGHBORS
  } = Defaults;

  const searchResultCount = result => Number(String(result.text || result.content || '').match(/^\[KNOWLEDGE SEARCH .*: (\d+) results?\]/)?.[1] || 0);
  const documentsResultCount = result => Number(String(result.text || result.content || '').match(/^\[KNOWLEDGE DOCUMENTS: (\d+)\]/)?.[1] || 0);

  const knowledgeSearch = {
    definition: {
      name: 'knowledge_search',
      description: 'Search the active knowledge branches (documents the user indexed) by key words, ranked by relevance (BM25). '
        + 'Check this first before web search when the question may relate to the user\'s indexed documents. '
        + 'Use short key terms in the documents\' language; returns snippets with chunk_id for knowledge_read. '
        + 'Pass document (a document_id or part of its title) to search a single source.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', maxLength: KNOWLEDGE_MAX_QUERY_CHARS, description: 'Key words to search (no quotes or operators)' },
          document: { type: 'string', maxLength: 256, description: 'Optional document_id or part of a document title to restrict the search' },
          limit: { type: 'integer', description: `Number of results (default ${KNOWLEDGE_DEFAULT_RESULTS}, max ${KNOWLEDGE_MAX_RESULTS})`, default: KNOWLEDGE_DEFAULT_RESULTS }
        },
        required: ['query']
      }
    },
    category: 'rag',
    settings: { showInSettings: false },
    isAvailable,
    execute: (args, context) => context.services.ragService.knowledgeSearch(args, context),
    result: {
      toModel: (_args, result) => (result.success ? result.text : JSON.stringify(result)),
      toMarkdown: (args, result) => `> **knowledge_search** ("${args.query || ''}") [${searchResultCount(result)} results]\n\n`
    },
    view: getCards().createTextResultView({
      icon: 'database',
      title: args => t('tool_rag_search_title', { query: args.query || '' }),
      loadingLabel: () => t('tool_rag_search_loading'),
      placeholderKey: 'tool_rag_search_building',
      successLabel: (result, elapsedMs) => `${t('tool_rag_search_matches', { count: searchResultCount(result), plural: searchResultCount(result) === 1 ? '' : 's' })} (${elapsedMs}ms)`,
      errorKey: 'tool_err_query',
      getText: result => result.text || result.content || ''
    })
  };

  const knowledgeDocuments = {
    definition: {
      name: 'knowledge_documents',
      description: 'List the documents in the active knowledge branches with their document_id, chunks, images, branch and language.',
      parameters: {
        type: 'object',
        properties: {
          filter: { type: 'string', maxLength: 256, description: 'Optional text that the title or path must contain' }
        }
      }
    },
    category: 'rag',
    settings: { showInSettings: false },
    isAvailable,
    execute: (args, context) => context.services.ragService.knowledgeDocuments(args, context),
    result: {
      toModel: (_args, result) => (result.success ? result.text : JSON.stringify(result)),
      toMarkdown: (args, result) => `> **knowledge_documents** (${documentsResultCount(result)} indexed documents${args.filter ? `, filter "${args.filter}"` : ''})\n\n`
    },
    view: getCards().createTextResultView({
      icon: 'layers',
      title: () => t('tool_rag_list_title'),
      loadingLabel: () => t('tool_rag_list_loading'),
      placeholderKey: 'tool_rag_list_retrieving',
      successLabel: (result, elapsedMs) => `${t('tool_rag_list_indexed', { count: documentsResultCount(result), plural: documentsResultCount(result) === 1 ? '' : 's' })} (${elapsedMs}ms)`,
      errorKey: 'tool_err_query',
      getText: result => result.text || result.content || ''
    })
  };

  const knowledgeRead = {
    definition: {
      name: 'knowledge_read',
      description: 'Read the full text of a knowledge chunk by chunk_id (<document_id>:chunk:<n>), or pass a document_id directly to read from chunk 0 without searching first, '
        + `optionally with up to ${KNOWLEDGE_READ_MAX_NEIGHBORS} neighboring chunks before and after. `
        + 'Images appear as ![label](rag-image://...) references for knowledge_image.',
      parameters: {
        type: 'object',
        properties: {
          chunk_id: { type: 'string', maxLength: 200, description: 'chunk_id from knowledge_search or a document_id' },
          before: { type: 'integer', description: `Chunks to include before it (0-${KNOWLEDGE_READ_MAX_NEIGHBORS})`, default: 0 },
          after: { type: 'integer', description: `Chunks to include after it (0-${KNOWLEDGE_READ_MAX_NEIGHBORS})`, default: 0 }
        },
        required: ['chunk_id']
      }
    },
    category: 'rag',
    settings: { showInSettings: false },
    isAvailable,
    execute: (args, context) => context.services.ragService.knowledgeRead(args, context),
    result: {
      toModel: (_args, result) => (result.success ? result.text : JSON.stringify(result)),
      toMarkdown: args => `> **knowledge_read** (${args.chunk_id || ''})\n\n`
    },
    view: getCards().createTextResultView({
      icon: 'file-text',
      title: () => t('tool_rag_read_title'),
      loadingLabel: args => t('tool_rag_read_loading', { chunkId: args.chunk_id || '' }),
      placeholderKey: 'tool_rag_read_retrieving',
      successLabel: result => t('tool_rag_read_retrieved', { chars: (result.text || '').length }),
      errorKey: 'tool_rag_read_not_found',
      getText: result => result.text || result.content || ''
    })
  };

  /** Lo que lee el modelo: la referencia, su etiqueta y página y cómo mostrarla en el chat; la imagen va aparte. */
  function imageModelText(result) {
    if (!result.success) return JSON.stringify(result);
    return JSON.stringify({
      success: true,
      ref: result.imageRef,
      label: result.label,
      markdown: `![${result.label || 'image'}](${result.imageRef})`,
      page: result.page,
      mime_type: result.mimeType
    });
  }

  function createImageLiveCard(args, ui) {
    const card = ui.createCardWrapper();
    card.innerHTML = getCards().renderCardHtml({
      titleHtml: `<span>${escapeHtml(ui.t('tool_rag_image_title'))}</span>`,
      badgeHtml: `<span class="tool-card-badge status-loading">${ui.SPINNER_SVG} <span>${escapeHtml(ui.t('tool_badge_executing'))}</span></span>`,
      bodyHtml: `<div class="tool-card-result"><code>${escapeHtml(args.ref || '')}</code><div class="rag-image-result"></div></div>`
    });
    return card;
  }

  function updateImageLiveCard(card, _args, result, elapsedMs, ui) {
    const success = result.success !== false && !result.error;
    getCards().renderStatusBadge(card.querySelector('.tool-card-badge'), success, ui.t(success ? 'tool_status_success' : 'tool_status_error', { ms: elapsedMs }));
    const resultDiv = card.querySelector('.rag-image-result');
    Utils.setText(resultDiv, success ? result.label || result.imageRef || '' : result.error || '');
    if (success && result.dataUrl) {
      const figure = card.ownerDocument.createElement('figure');
      figure.className = 'rag-image-preview';
      const img = card.ownerDocument.createElement('img');
      img.className = 'rag-image-thumb';
      img.src = result.dataUrl;
      img.alt = result.label || result.imageRef || ui.t('tool_rag_image_title');
      img.loading = 'lazy';
      img.decoding = 'async';
      Utils.makeImageOpenable(img, result.dataUrl, ui.t('image_open_tab'));
      figure.appendChild(img);
      resultDiv.appendChild(figure);
    }
  }

  function renderImageHistoricalCard(args, message, ui) {
    const card = createImageLiveCard(args, ui);
    const imgData = message?.images?.find(item => item?.dataUrl);
    let saved = {};
    try {
      saved = JSON.parse(message?.content || '{}') || {};
    } catch (_) { /* contenido que no es JSON: un error de texto */ }
    const result = {
      success: Boolean(imgData) || saved.success === true,
      imageRef: imgData?.imageRef || saved.ref || args.ref,
      label: saved.label,
      error: saved.error,
      dataUrl: imgData?.dataUrl
    };
    updateImageLiveCard(card, args, result, 0, ui);
    return card;
  }

  const knowledgeImage = {
    definition: {
      name: 'knowledge_image',
      description: 'View an image of a knowledge document referenced as rag-image://<document_id>:<image_id> (needs vision). '
        + 'To show the image to the user in chat, embed ![description](rag-image://<document_id>:<image_id>) directly in Markdown; never use local file paths.',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string', maxLength: 200, description: 'Image reference rag-image://<document_id>:<image_id>' }
        },
        required: ['ref']
      }
    },
    category: 'rag',
    settings: { showInSettings: false },
    isAvailable,
    execute: (args, context) => context.services.ragService.knowledgeImage(args, context),
    result: {
      toModel: (_args, result) => imageModelText(result),
      toMarkdown: (args, result) => (result.success
        ? `> **knowledge_image** (${result.imageRef})\n\n`
        : `> **knowledge_image** (${args.ref || ''}) · ${result.error || 'Error'}\n\n`)
    },
    view: {
      createLiveCard: createImageLiveCard,
      updateLiveCard: updateImageLiveCard,
      renderHistoricalCard: renderImageHistoricalCard
    }
  };

  return [knowledgeSearch, knowledgeDocuments, knowledgeRead, knowledgeImage];
});
