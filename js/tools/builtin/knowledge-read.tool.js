/** Herramienta nativa knowledge_read: texto de un fragmento con sus vecinos, de la rama del navegador o del servidor. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory(require('../../utils.js'), require('../../i18n.js'), require('../../defaults.js'));
  else root.ChatBuiltinKnowledgeReadTool = factory(root.ChatUtils, root.ChatI18n, root.ChatDefaults);
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Defaults) {
  'use strict';

  const { t } = I18n;
  const Cards = Utils.resolveDep('ChatToolCards', './tool-cards.js');
  const getRagService = () => Utils.resolveDep('ChatRagService', './rag-service.js');

  const { KNOWLEDGE_READ_MAX_NEIGHBORS } = Defaults;

  return {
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
    // Con la rama del navegador o alguna del servidor activas; el servidor resuelve las suyas (tools/call o mezcla).
    isAvailable: config => getRagService().hasActiveKnowledge(config),
    execute: (args, context) => context.services.ragService.knowledgeRead(args, context),
    result: {
      toModel: (_args, result) => (result.success ? result.text : JSON.stringify(result)),
      toMarkdown: args => `> **knowledge_read** (${args.chunk_id || ''})\n\n`
    },
    view: Cards.createTextResultView({
      icon: 'file-text',
      title: () => t('tool_rag_read_title'),
      loadingLabel: args => t('tool_rag_read_loading', { chunkId: args.chunk_id || '' }),
      placeholderKey: 'tool_rag_read_retrieving',
      successLabel: result => t('tool_rag_read_retrieved', { chars: (result.text || '').length }),
      errorKey: 'tool_rag_read_not_found',
      getText: result => result.text || result.content || ''
    })
  };
});
