/** Herramienta nativa knowledge_image: imagen de un documento de conocimiento (navegador o servidor) como evidencia visual. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory(require('../../utils.js'));
  else root.ChatBuiltinKnowledgeImageTool = factory(root.ChatUtils);
})(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  const { escapeHtml, resolveDep } = Utils;
  const getCards = () => resolveDep('ChatToolCards', './tool-cards.js');
  const getRagService = () => resolveDep('ChatRagService', './rag-service.js');

  /** Lo que lee el modelo: la referencia, su etiqueta y página y cómo mostrarla en el chat; la imagen va aparte. */
  function modelText(result) {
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

  function createLiveCard(args, ui) {
    const card = ui.createCardWrapper();
    card.innerHTML = getCards().renderCardHtml({
      titleHtml: `<span>${escapeHtml(ui.t('tool_rag_image_title'))}</span>`,
      badgeHtml: `<span class="tool-card-badge status-loading">${ui.SPINNER_SVG} <span>${escapeHtml(ui.t('tool_badge_executing'))}</span></span>`,
      bodyHtml: `<div class="tool-card-result"><code>${escapeHtml(args.ref || '')}</code><div class="rag-image-result"></div></div>`
    });
    return card;
  }

  function updateLiveCard(card, _args, result, elapsedMs, ui) {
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

  function renderHistoricalCard(args, message, ui) {
    const card = createLiveCard(args, ui);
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
    updateLiveCard(card, args, result, 0, ui);
    return card;
  }

  return {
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
    // Con la rama del navegador o alguna del servidor activas; el servidor resuelve las suyas (tools/call o mezcla).
    isAvailable: config => getRagService().hasActiveKnowledge(config),
    execute: (args, context) => context.services.ragService.knowledgeImage(args, context),
    result: {
      toModel: (_args, result) => modelText(result),
      toMarkdown: (args, result) => (result.success
        ? `> **knowledge_image** (${result.imageRef})\n\n`
        : `> **knowledge_image** (${args.ref || ''}) · ${result.error || 'Error'}\n\n`)
    },
    view: { createLiveCard, updateLiveCard, renderHistoricalCard }
  };
});
