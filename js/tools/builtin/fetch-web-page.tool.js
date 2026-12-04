/** Herramienta nativa fetch_web_page. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory(require('../../utils.js'));
  else root.ChatBuiltinFetchWebPageTool = factory(root.ChatUtils);
})(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  const Cards = Utils.resolveDep('ChatToolCards', './tool-cards.js');

  return {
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
    promptGuide: '- `fetch_web_page(url="...")`: Downloads and extracts clean text from public web pages, HTML articles, PDFs and office documents (docx, xlsx, pptx, odt, ods, odp).',
    execute: (args, context) => context.services.webBrowser.fetchPage(Cards.getUrlArg(args)),
    result: {
      toModel: (_args, result) => JSON.stringify(result),
      toMarkdown: args => `> **fetch_web_page**\n> URL: "${Cards.getUrlArg(args)}"\n\n`
    },
    view: Cards.createWebRequestView({
      icon: 'globe',
      className: 'web-request-card',
      titleKey: 'tool_web_title',
      badgeKey: 'tool_badge_fetching',
      loadingKey: 'tool_loading_web',
      statusLabel: (result, success) => `HTTP ${result.status || (success ? 200 : 500)} ${success ? 'OK' : 'Error'}`
    })
  };
});
