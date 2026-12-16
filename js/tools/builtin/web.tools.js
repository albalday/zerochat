/** Herramientas nativas de acceso web: search_web, fetch_web_page y download_image. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('../../utils.js'), require('../../icons.js'));
  } else {
    root.ChatBuiltinWebTools = factory(root.ChatUtils, root.ChatIcons);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, Icons) {
  'use strict';

  const { escapeHtml, resolveDep } = Utils;
  const getCards = () => resolveDep('ChatToolCards', './tool-cards.js');

  const SEARCH_ICON_SVG = Icons.get('search', { size: 14 });
  const LINK_ICON_SVG = Icons.get('external-link', { size: 12 });
  const IMAGE_SUCCESS_MODEL_PREFIX = 'Image retrieved:';

  const getQuery = args => args.query || args.q || args.search || args.keyword || args.term || args.input || '';

  function createSearchLiveCard(args, ui) {
    const cardDiv = ui.createCardWrapper();
    cardDiv.innerHTML = getCards().renderCardHtml({
      className: 'web-search-card',
      titleHtml: `<span>${SEARCH_ICON_SVG}</span><span>${ui.t('tool_search_title')}</span>`,
      badgeHtml: `<span class="tool-card-badge status-loading">${ui.SPINNER_SVG} <span>${ui.t('tool_badge_searching')}</span></span>`,
      bodyHtml: `<div class="search-query-section"><div class="section-label">${ui.t('tool_search_query')}</div><div class="query-badge">${SEARCH_ICON_SVG} <strong>${escapeHtml(getQuery(args))}</strong></div></div><div class="search-results-section"><div class="section-label search-sources-label">${ui.t('tool_search_searching')}</div><div class="search-results-list tool-loading-placeholder">${ui.SPINNER_SVG} <span>${ui.t('tool_loading_search')}</span></div></div>`
    });
    return cardDiv;
  }

  function updateSearchLiveCard(cardDiv, _args, result, elapsedMs, ui) {
    const success = result.success !== false && !result.error;
    const results = Array.isArray(result.results) ? result.results : [];
    getCards().renderStatusBadge(cardDiv.querySelector('.tool-card-badge'), success, success
      ? ui.t('tool_search_sources_count', { count: result.count || results.length, ms: elapsedMs })
      : ui.t('tool_status_error', { ms: elapsedMs }));
    cardDiv.querySelector('.search-sources-label').textContent = ui.t('tool_search_sources_label');
    const list = cardDiv.querySelector('.search-results-list');
    list.className = 'search-results-list';
    const markdown = result.markdown || result.content;
    if (results.length) {
      list.innerHTML = results.map(item => `<div class="search-result-item"><div><a href="${ui.markdown.sanitizeUrl(item.url)}" target="_blank" rel="noopener noreferrer">${LINK_ICON_SVG} ${escapeHtml(item.title)}</a> <small class="search-result-source">(${escapeHtml(item.source || 'web')})</small></div>${item.snippet ? `<div class="search-result-snippet">${escapeHtml(item.snippet)}</div>` : ''}</div>`).join('');
    } else if (markdown) {
      list.innerHTML = `<div class="search-result-snippet">${ui.markdown.parseMarkdown(markdown)}</div>`;
    } else {
      list.innerHTML = `<div class="search-result-snippet"><em>${ui.t('tool_search_empty')}</em></div>`;
    }
  }

  const searchWeb = {
    definition: {
      name: 'search_web',
      description: 'Searches the internet in real time for up-to-date information, news, articles, and web links using DuckDuckGo.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Search terms or query (e.g. "INE population Ceuta census", "DeepSeek R1").' } },
        required: ['query']
      }
    },
    aliases: ['web_search', 'duckduckgo_search', 'duckduckgo', 'search_internet', 'internet_search', 'search'],
    category: 'web',
    settings: { titleKey: 'agent_search_title', descKey: 'agent_search_desc' },
    execute: (args, context) => context.services.webSearch.search(getQuery(args)),
    result: {
      toModel: (_args, result) => result.markdown || JSON.stringify(result),
      toMarkdown: (args, result) => {
        const resultText = result.markdown || JSON.stringify(result);
        return `> 🔍 **search_web** (${result.count || 0} sources)\n> Query: "${getQuery(args)}"\n> \`\`\`markdown\n> ${resultText.split('\n').join('\n> ')}\n> \`\`\``;
      }
    },
    view: { createLiveCard: createSearchLiveCard, updateLiveCard: updateSearchLiveCard }
  };

  const fetchWebPage = {
    definition: {
      name: 'fetch_web_page',
      description: 'Downloads and reads a public web page, HTML article, PDF or office document (docx, xlsx, pptx, odt, ods, odp) from its URL (e.g. "https://en.wikipedia.org/wiki/Sun", "https://arxiv.org/pdf/2310.06825.pdf"). Returns its readable text, tables and slides; web pages keep image URLs in Markdown format so they can be inspected and displayed in the conversation.',
      parameters: { type: 'object', properties: { url: { type: 'string', description: 'URL of the web page or document to read.' } }, required: ['url'] }
    },
    aliases: [
      'fetch_web', 'fetch_url', 'get_web_page', 'read_web_page', 'web_fetch', 'browse_web', 'browse', 'webpage',
      'download_doc', 'download_pdf', 'fetch_doc', 'fetch_pdf', 'download_document', 'download_pdf_document', 'fetch_pdf_document',
      'download_file', 'getdoc', 'readdoc', 'getpdf', 'readpdf'
    ],
    category: 'web',
    settings: { titleKey: 'agent_web_title', descKey: 'agent_web_desc' },
    execute: (args, context) => context.services.webBrowser.fetchPage(getCards().getUrlArg(args)),
    result: {
      toModel: (_args, result) => JSON.stringify(result),
      toMarkdown: args => `> **fetch_web_page**\n> URL: "${getCards().getUrlArg(args)}"\n\n`
    },
    view: getCards().createWebRequestView({
      icon: 'globe',
      className: 'web-request-card',
      titleKey: 'tool_web_title',
      badgeKey: 'tool_badge_fetching',
      loadingKey: 'tool_loading_web',
      statusLabel: (result, success) => `HTTP ${result.status || (success ? 200 : 500)} ${success ? 'OK' : 'Error'}`
    })
  };

  function createImageLiveCard(args, ui) {
    const card = ui.createCardWrapper();
    const url = getCards().getUrlArg(args);
    card.innerHTML = getCards().renderCardHtml({
      className: 'web-request-card image-request-card',
      titleHtml: `<span>${escapeHtml(ui.t('tool_image_title'))}</span>`,
      badgeHtml: `<span class="tool-card-badge status-loading">${ui.SPINNER_SVG} <span>${escapeHtml(ui.t('tool_badge_downloading'))}</span></span>`,
      bodyHtml: `<div class="tool-card-result"><div class="url-badge"><a href="${Utils.sanitizeUrl(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a></div><div class="web-image-result"></div></div>`
    });
    return card;
  }

  function updateImageLiveCard(card, _args, result, elapsedMs, ui) {
    const success = result.success !== false && !result.error;
    getCards().renderStatusBadge(card.querySelector('.tool-card-badge'), success, ui.t(success ? 'tool_status_success' : 'tool_status_error', { ms: elapsedMs }));
    const resultDiv = card.querySelector('.web-image-result');
    Utils.setText(resultDiv, success ? `${result.mimeType || 'image'} · ${Utils.formatBytes(result.byteSize || 0)}` : result.error || '');
    if (success && result.dataUrl) {
      const figure = card.ownerDocument.createElement('figure');
      figure.className = 'rag-image-preview';
      const img = card.ownerDocument.createElement('img');
      img.className = 'rag-image-thumb';
      img.src = result.dataUrl;
      img.alt = result.fileName || result.url || ui.t('tool_image_title');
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
    const success = Boolean(imgData) || (typeof message?.content === 'string' && message.content.startsWith(IMAGE_SUCCESS_MODEL_PREFIX));
    const result = {
      success,
      url: imgData?.url || getCards().getUrlArg(args),
      mimeType: imgData?.mimeType,
      byteSize: imgData?.byteSize,
      dataUrl: imgData?.dataUrl
    };
    updateImageLiveCard(card, args, result, 0, ui);
    return card;
  }

  const downloadImage = {
    definition: {
      name: 'download_image',
      description: 'Downloads a web image (PNG, JPEG, WebP, GIF) from a URL to visually inspect it. Use only if you have native vision capability.',
      parameters: { type: 'object', properties: { url: { type: 'string', description: 'Direct web URL of the image to download.' } }, required: ['url'] }
    },
    aliases: ['download_web_image', 'fetch_image', 'get_image'],
    category: 'web',
    settings: { titleKey: 'agent_image_title', descKey: 'agent_image_desc' },
    execute: (args, context) => context.services.webBrowser.fetchImage(getCards().getUrlArg(args)),
    result: {
      toModel: (args, result) => (result.success
        ? `${IMAGE_SUCCESS_MODEL_PREFIX} ${result.url || getCards().getUrlArg(args)}. Inspect it visually to answer.`
        : JSON.stringify(result)),
      toMarkdown: args => `> **download_image**\n> URL: "${getCards().getUrlArg(args)}"\n\n`
    },
    view: {
      createLiveCard: createImageLiveCard,
      updateLiveCard: updateImageLiveCard,
      renderHistoricalCard: renderImageHistoricalCard
    }
  };

  return [searchWeb, fetchWebPage, downloadImage];
});
