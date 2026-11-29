const test = require('node:test');
const assert = require('node:assert');
const ChatExport = require('../../js/export.js');

test('ChatExport - Generación y Parseo de JSON de conversación', () => {
  const history = [
    { id: 'u1', role: 'user', content: '¿Qué hora es?' },
    { id: 'a1', role: 'assistant', content: 'Son las 12:00.' }
  ];
  const sessionMeta = { id: 'sess_123', title: 'Prueba JSON', createdAt: 100000 };
  const config = { model: 'llama-3', apiUrl: 'http://localhost:11434/v1', apiType: 'ollama' };

  const jsonString = ChatExport.buildJsonExport(sessionMeta, history, config);
  assert.ok(jsonString.length > 50);
  assert.equal(JSON.parse(jsonString).session.usage, undefined);

  const parsed = ChatExport.parseImportedJson(jsonString, 'Fallback');
  assert.ok(parsed.id);
  assert.equal(parsed.title, 'Prueba JSON');
  assert.equal(parsed.history.length, 2);
  assert.equal(parsed.history[0].content, '¿Qué hora es?');
});

test('ChatExport - buildJsonExport incluye session.usage agregado y conserva stats por paso', () => {
  const history = [
    { id: 'u1', role: 'user', content: 'Analiza el informe' },
    { id: 'a1', role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{}' } }], stats: { promptTokens: 400, completionTokens: 80, reasoningTokens: 60, reasoningEstimated: true, cachedTokens: 100 } },
    { id: 't1', role: 'tool', tool_call_id: 'c1', name: 'read_file', content: 'ok' },
    { id: 'a2', role: 'assistant', content: 'Hecho.', stats: { promptTokens: 600, completionTokens: 120, reasoningTokens: 40, cachedTokens: 200 } }
  ];
  const raw = JSON.parse(ChatExport.buildJsonExport({ id: 'sess_usage', title: 'Agente', createdAt: 1000 }, history, { model: 'm' }));
  assert.deepEqual(raw.session.usage, {
    modelCalls: 2,
    promptTokens: 1000,
    completionTokens: 200,
    cachedTokens: 300,
    reasoningTokens: 100,
    reasoningEstimated: true,
    estimated: false
  });
  assert.equal(raw.session.history[1].stats.reasoningTokens, 60);
  assert.equal(raw.session.history[3].stats.reasoningTokens, 40);
});

test('ChatExport - Manejo de errores al importar JSON inválido', () => {
  assert.throws(() => {
    ChatExport.parseImportedJson('{ "invalido": true }');
  }, /valid chat history/);

  assert.throws(() => {
    ChatExport.parseImportedJson('esto no es json');
  });
});
