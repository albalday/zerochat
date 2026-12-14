const { test } = require('node:test');
const assert = require('node:assert/strict');
const ChatContextManager = require('../../js/context-manager.js');
const ChatModelCatalog = require('../../js/model-catalog.js');

test('ModelCatalog - getModelContextLimit reconoce los formatos de contexto sin recortar por max_tokens', () => {
  const catalog = [
    { id: 'model-openrouter', details: { context_length: 128000 } },
    { id: 'model-vllm', details: { max_model_len: 65536 } },
    { id: 'model-window', details: { context_window: 16384 } },
    { id: 'gemini-2.5-flash', details: { inputTokenLimit: 1048576, outputTokenLimit: 65536 } },
    { id: 'gemma', details: { meta: { n_ctx: 128000, n_ctx_train: 262144 } } },
    { id: 'solo-train', details: { meta: { n_ctx_train: 262144 } } },
    { id: 'ambos', details: { context_length: 200000, meta: { n_ctx: 128000 } } },
    { id: 'con-max-tokens', details: { max_context_length: 131072, max_tokens: 4096 } },
    { id: 'solo-max-tokens', details: { max_tokens: 8192 } },
    { id: 'Llama-3.2-1B-Instruct-q4f16_1-MLC', details: { webllmCache: 'cached' } }
  ];
  const expected = {
    'model-openrouter': 128000, 'model-vllm': 65536, 'model-window': 16384, 'gemini-2.5-flash': 1048576, gemma: 128000, 'solo-train': 262144,
    ambos: 128000, 'con-max-tokens': 131072, 'solo-max-tokens': 8192, 'Llama-3.2-1B-Instruct-q4f16_1-MLC': 4096, 'Other-Model-MLC': 4096, unknown: null
  };
  for (const [model, limit] of Object.entries(expected)) {
    assert.equal(ChatModelCatalog.getModelContextLimit(model, catalog), limit, model);
  }
});

test('ModelCatalog - findModelInCatalog localiza el modelo por id, sin prefijo models/ ni :latest, por ruta y sin distinguir mayúsculas', () => {
  const catalog = [{ id: 'google/gemma-4-26b-a4b-qat' }, { id: 'llama3.2:latest' }, { id: 'models/gemini-2.5-flash' }, { id: 'Qwen/Qwen2.5-Coder-7B' }, 'texto-plano'];
  const rows = [
    ['llama3.2', 'llama3.2:latest'],
    ['gemini-2.5-flash', 'models/gemini-2.5-flash'],
    ['qwen/qwen2.5-coder-7b', 'Qwen/Qwen2.5-Coder-7B'],
    ['gemma-4-26b-a4b-qat', 'google/gemma-4-26b-a4b-qat'],
    ['org/texto-plano', 'texto-plano'],
    [' LLAMA3.2:latest ', 'llama3.2:latest'],
    ['inexistente', null],
    ['', null]
  ];
  for (const [requested, expected] of rows) {
    const found = ChatModelCatalog.findModelInCatalog(catalog, requested);
    assert.equal(found === null ? null : (found.id || found), expected, requested);
  }
  assert.equal(ChatModelCatalog.findModelInCatalog(null, 'llama3.2'), null);
});

test('ContextManager - findActiveTurnStartIndex ignora evidencia visual y notas de continuacion de turno', () => {
  const history = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'Turno anterior' },
    { role: 'assistant', content: 'Respuesta anterior' },
    { role: 'user', content: 'Turno en curso' },
    { role: 'assistant', tool_calls: [{ id: '1', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: '1', name: 'read_file', content: 'ok' },
    { role: 'user', content: 'evidencia', [ChatContextManager.TOOL_EVIDENCE_FLAG]: true },
    { role: 'user', content: 'Nota de cambio de modelo', [ChatContextManager.TURN_CONTINUATION_FLAG]: true }
  ];
  assert.equal(ChatContextManager.findActiveTurnStartIndex(history), 3);
  assert.equal(ChatContextManager.findActiveTurnStartIndex([]), -1);
});

test('ContextManager - truncateToolContent no duplica el texto completo con maxChars muy pequenos', () => {
  const longText = '0123456789'.repeat(20);
  const truncated = ChatContextManager.truncateToolContent(longText, 4, 'read_file');
  assert.ok(!truncated.includes(longText), 'No debe devolver el texto completo por slice(-0)');
  assert.ok(truncated.includes('Truncated by ChatContextManager'));
});
