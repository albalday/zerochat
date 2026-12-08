/** Herramienta nativa knowledge_documents: catálogo de las ramas de conocimiento activas del navegador y del servidor. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory(require('../../utils.js'), require('../../i18n.js'), require('../../defaults.js'));
  else root.ChatBuiltinKnowledgeDocumentsTool = factory(root.ChatUtils, root.ChatI18n, root.ChatDefaults);
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Defaults) {
  'use strict';

  const { t } = I18n;
  const Cards = Utils.resolveDep('ChatToolCards', './tool-cards.js');
  const getRagService = () => Utils.resolveDep('ChatRagService', './rag-service.js');

  const resultCount = result => Number(String(result.text || result.content || '').match(/^\[KNOWLEDGE DOCUMENTS: (\d+)\]/)?.[1] || 0);

  return {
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
    // Con la rama del navegador o alguna del servidor activas; el servidor resuelve las suyas (tools/call o mezcla).
    isAvailable: config => getRagService().hasActiveKnowledge(config),
    execute: (args, context) => context.services.ragService.knowledgeDocuments(args, context),
    result: {
      toModel: (_args, result) => (result.success ? result.text : JSON.stringify(result)),
      toMarkdown: (args, result) => `> **knowledge_documents** (${resultCount(result)} indexed documents${args.filter ? `, filter "${args.filter}"` : ''})\n\n`
    },
    view: Cards.createTextResultView({
      icon: 'layers',
      title: () => t('tool_rag_list_title'),
      loadingLabel: () => t('tool_rag_list_loading'),
      placeholderKey: 'tool_rag_list_retrieving',
      successLabel: (result, elapsedMs) => `${t('tool_rag_list_indexed', { count: resultCount(result), plural: resultCount(result) === 1 ? '' : 's' })} (${elapsedMs}ms)`,
      errorKey: 'tool_err_query',
      getText: result => result.text || result.content || ''
    })
  };
});
