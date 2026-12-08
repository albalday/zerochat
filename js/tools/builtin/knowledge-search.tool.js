/** Herramienta nativa knowledge_search: busca en las ramas de conocimiento activas del navegador y del servidor. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory(require('../../utils.js'), require('../../i18n.js'), require('../../defaults.js'));
  else root.ChatBuiltinKnowledgeSearchTool = factory(root.ChatUtils, root.ChatI18n, root.ChatDefaults);
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Defaults) {
  'use strict';

  const { t } = I18n;
  const Cards = Utils.resolveDep('ChatToolCards', './tool-cards.js');
  const getRagService = () => Utils.resolveDep('ChatRagService', './rag-service.js');

  const { KNOWLEDGE_MAX_QUERY_CHARS, KNOWLEDGE_DEFAULT_RESULTS, KNOWLEDGE_MAX_RESULTS } = Defaults;
  const resultCount = result => Number(String(result.text || result.content || '').match(/^\[KNOWLEDGE SEARCH .*: (\d+) results?\]/)?.[1] || 0);

  return {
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
    // Con la rama del navegador o alguna del servidor activas; el servidor resuelve las suyas (tools/call o mezcla).
    isAvailable: config => getRagService().hasActiveKnowledge(config),
    execute: (args, context) => context.services.ragService.knowledgeSearch(args, context),
    result: {
      toModel: (_args, result) => (result.success ? result.text : JSON.stringify(result)),
      toMarkdown: (args, result) => `> **knowledge_search** ("${args.query || ''}") [${resultCount(result)} results]\n\n`
    },
    view: Cards.createTextResultView({
      icon: 'database',
      title: args => t('tool_rag_search_title', { query: args.query || '' }),
      loadingLabel: () => t('tool_rag_search_loading'),
      placeholderKey: 'tool_rag_search_building',
      successLabel: (result, elapsedMs) => `${t('tool_rag_search_matches', { count: resultCount(result), plural: resultCount(result) === 1 ? '' : 's' })} (${elapsedMs}ms)`,
      errorKey: 'tool_err_query',
      getText: result => result.text || result.content || ''
    })
  };
});
