const { test } = require('node:test');
const assert = require('node:assert/strict');
const Turns = require('../../js/message-turns.js');

test('Turns.extractBaseId - normaliza identificadores y descarta sufijos de turnos', () => {
  assert.equal(Turns.extractBaseId('msg_123_turn_0_assistant'), 'msg_123');
  assert.equal(Turns.extractBaseId('msg_123_turn_1_tool_call_foo'), 'msg_123');
  assert.equal(Turns.extractBaseId('msg_123_final'), 'msg_123');
  assert.equal(Turns.extractBaseId('msg_123'), 'msg_123');
  assert.equal(Turns.extractBaseId(''), '');
  assert.equal(Turns.extractBaseId(null), '');
  assert.equal(Turns.extractBaseId(undefined), '');
  assert.equal(Turns.extractBaseId(123), '');
});

test('Turns.removeLastTurn - retira el último turno completo sin mutar, extrae su prompt y gestiona bordes', () => {
  const history = [
    { id: 'u1', role: 'user', content: 'Question 1' },
    { id: 'a1', role: 'assistant', content: 'Answer 1' },
    { id: 'u2', role: 'user', content: 'Next question' },
    { id: 'a2', role: 'assistant', tool_calls: [{ id: 'c2', function: { name: 'read' } }] },
    { id: 't2', role: 'tool', tool_call_id: 'c2', content: 'Kept result' },
    { id: 'a2_final', role: 'assistant', content: 'Kept answer' }
  ];
  const original = structuredClone(history);
  const res = Turns.removeLastTurn(history);
  assert.deepEqual(res.messages.map(m => m.id), ['u1', 'a1']);
  assert.equal(res.removedPrompt, 'Next question');
  assert.equal(res.removedCount, 4);
  assert.deepEqual(history, original);

  // Turno solo con pregunta multimodal
  const soloUser = Turns.removeLastTurn([
    { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Con imagen' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }
  ]);
  assert.deepEqual(soloUser, { messages: [], removedPrompt: 'Con imagen', removedCount: 1 });

  assert.deepEqual(Turns.removeLastTurn([]), { messages: [], removedPrompt: '', removedCount: 0 });
  assert.deepEqual(Turns.removeLastTurn(null), { messages: [], removedPrompt: '', removedCount: 0 });
  assert.deepEqual(Turns.removeLastTurn([{ id: 's1', role: 'system', content: 'sys' }]), {
    messages: [{ id: 's1', role: 'system', content: 'sys' }],
    removedPrompt: '',
    removedCount: 0
  });
});

test('Turns.hasMatchingToolCall & dropOrphanToolMessages - emparejan llamadas paralelas y descartan huérfanos', () => {
  const assistant = { role: 'assistant', content: null, tool_calls: [{ id: 'call_a', function: { name: 'a' } }, { id: 'call_b', function: { name: 'b' } }] };
  const toolA = { role: 'tool', tool_call_id: 'call_a', name: 'a', content: 'A' };
  assert.equal(Turns.hasMatchingToolCall([assistant], toolA), true);
  assert.equal(Turns.hasMatchingToolCall([assistant, toolA], { tool_call_id: 'call_b', name: 'b' }), true);
  assert.equal(Turns.hasMatchingToolCall([assistant, toolA], { tool_call_id: 'call_x', name: 'x' }), false);
  assert.equal(Turns.hasMatchingToolCall([{ role: 'user', content: 'Hola' }, toolA], toolA), false);
  assert.equal(Turns.hasMatchingToolCall([], toolA), false);

  const dropped = Turns.dropOrphanToolMessages([
    { role: 'user', content: 'Hola' },
    { role: 'tool', tool_call_id: 'call_x', name: 'x', content: 'huérfano' },
    { role: 'assistant', content: 'Fin' }
  ]);
  assert.deepEqual(dropped.map(m => m.role), ['user', 'assistant']);
});

test('Turns.buildToolResultTurn - conserva llamadas existentes y sintetiza el asistente ante huérfanos sin mutar', () => {
  const assistant = {
    role: 'assistant',
    content: null,
    tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
      { id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b"}' } }
    ]
  };
  const emitted = [assistant];

  const first = Turns.buildToolResultTurn(emitted, { role: 'tool', tool_call_id: 'c1', name: 'read_file' }, 'A');
  assert.equal(first.syntheticAssistant, null);
  assert.deepEqual(first.toolMessage, { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: 'A' });
  assert.equal(emitted.length, 1);

  emitted.push(first.toolMessage);
  const second = Turns.buildToolResultTurn(emitted, { role: 'tool', tool_call_id: 'c2', name: 'read_file' }, 'B');
  assert.equal(second.syntheticAssistant, null);
  assert.deepEqual(second.toolMessage, { role: 'tool', tool_call_id: 'c2', name: 'read_file', content: 'B' });

  const orphan = Turns.buildToolResultTurn(emitted, { role: 'tool', tool_call_id: 'c_orphan', name: 'search_web' }, 'C');
  assert.deepEqual(orphan.syntheticAssistant, {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: 'c_orphan', type: 'function', function: { name: 'search_web', arguments: '{}' } }]
  });
  assert.deepEqual(orphan.toolMessage, { role: 'tool', tool_call_id: 'c_orphan', name: 'search_web', content: 'C' });

  const fallback = Turns.buildToolResultTurn([], { role: 'tool' }, 'D');
  assert.match(fallback.toolMessage.tool_call_id, /^call_\d+$/);
  assert.equal(fallback.toolMessage.name, 'tool');
  assert.equal(fallback.syntheticAssistant.tool_calls[0].id, fallback.toolMessage.tool_call_id);
  assert.equal(fallback.syntheticAssistant.tool_calls[0].function.name, 'tool');
});

test('Turns.getLastUserPrompt - devuelve el texto del último mensaje del usuario', () => {
  assert.equal(Turns.getLastUserPrompt(null), '');
  assert.equal(Turns.getLastUserPrompt([
    { role: 'user', content: 'primero' },
    { role: 'assistant', content: 'respuesta' },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:' } }, { type: 'text', text: 'segundo' }] },
    { role: 'assistant', content: 'otra respuesta' },
    { role: 'tool', content: 'resultado' }
  ]), 'segundo');
});

test('Turns.sanitizeTurnBoundaries - sanea huérfanos, llamadas no respondidas y respuestas paralelas 1:1', () => {
  const sanitized = Turns.sanitizeTurnBoundaries([
    { role: 'user', content: 'primero' },
    { role: 'tool', tool_call_id: 'call_orphan', name: 'orphan', content: 'descartar' },
    {
      role: 'assistant',
      content: 'Buscando...',
      tool_calls: [{ id: 'call_1', function: { name: 'tool_a', arguments: '{}' } }, { id: 'call_2', function: { name: 'tool_b', arguments: '{}' } }]
    },
    { role: 'tool', tool_call_id: 'call_1', name: 'tool_a', content: 'resultado 1' },
    { role: 'assistant', content: 'Texto conservado', tool_calls: [{ id: 'call_unanswered', function: { name: 'tool_c', arguments: '{}' } }] },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_interrupted', function: { name: 'tool_d', arguments: '{}' } }] }
  ]);
  assert.equal(sanitized.length, 4);
  assert.deepEqual(sanitized[1].tool_calls.map(c => c.id), ['call_1']);
  assert.equal(sanitized[3].content, 'Texto conservado');
  assert.equal(sanitized[3].tool_calls, undefined);

  const parallel = Turns.sanitizeTurnBoundaries([
    { role: 'user', content: 'busca' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_a', function: { name: 'search_web', arguments: '{"q":"a"}' } },
        { id: 'call_b', function: { name: 'search_web', arguments: '{"q":"b"}' } },
        { id: 'call_c', function: { name: 'search_web', arguments: '{"q":"c"}' } }
      ]
    },
    { role: 'tool', tool_call_id: 'call_b', name: 'search_web', content: 'B' },
    { role: 'tool', tool_call_id: 'generated_id', name: 'search_web', content: 'sin id propio' }
  ]);
  assert.deepEqual(parallel[1].tool_calls.map(c => c.id), ['call_a', 'call_b']);
});

test('Turns.compactStepStats, addStepUsage, summarizeHistoryUsage y normalizeUsageSummary', () => {
  assert.equal(Turns.compactStepStats(null), null);
  assert.equal(Turns.compactStepStats({ promptTokens: 0, reasoningEstimated: true }), null);
  assert.deepEqual(Turns.compactStepStats({
    promptTokens: 400.4,
    completionTokens: 80,
    tokens: 80,
    reasoningTokens: 60,
    reasoningEstimated: true,
    cachedTokens: 100,
    ttftSec: 0.456,
    tokensPerSec: 32.54,
    totalSec: 1.2,
    turnSec: 45.678,
    isEstimated: true,
    reasoningText: 'no debe guardarse'
  }), {
    promptTokens: 400,
    completionTokens: 80,
    tokens: 80,
    reasoningTokens: 60,
    reasoningEstimated: true,
    cachedTokens: 100,
    ttftSec: '0.46',
    tokensPerSec: '32.5',
    totalSec: '1.20',
    turnSec: '45.68',
    estimated: true
  });

  // Acumulador en vivo (assumeEstimated) frente a historial persistido.
  const live = Turns.createUsageAccumulator();
  Turns.addStepUsage(live, { promptTokens: 500, completionTokens: 20, cachedTokens: 300, reasoningTokens: 10, isEstimated: false }, { assumeEstimated: true });
  assert.equal(live.estimated, false);
  Turns.addStepUsage(live, null, { assumeEstimated: true });
  assert.deepEqual(live, { modelCalls: 2, promptTokens: 500, completionTokens: 20, cachedTokens: 300, reasoningTokens: 10, estimated: true });

  assert.equal(Turns.summarizeHistoryUsage([]), null);
  assert.equal(Turns.summarizeHistoryUsage([{ role: 'assistant', content: 'sin métricas' }]), null);
  const summary = Turns.summarizeHistoryUsage([
    { role: 'user', content: 'Hola' },
    { role: 'assistant', content: null, stats: { promptTokens: 800, completionTokens: 120, reasoningTokens: 90, reasoningEstimated: true, cachedTokens: 400, totalSec: '1.10' } },
    { role: 'assistant', content: 'Fin.', stats: { promptTokens: 1200, completionTokens: 200, reasoningTokens: 110, cachedTokens: 600, ttftSec: '0.45', tokensPerSec: '40.0', totalSec: '2.40' } }
  ]);
  assert.deepEqual(summary, {
    modelCalls: 2,
    promptTokens: 2000,
    completionTokens: 320,
    tokens: 320,
    cachedTokens: 1000,
    reasoningTokens: 200,
    reasoningEstimated: true,
    estimated: false,
    ttftSec: '0.45',
    tokensPerSec: '40.0',
    totalSec: '3.50'
  });

  // Con turnSec (tiempo real de pared del turno), se suma por turno y los turnos antiguos sin él aportan su totalSec.
  const mixed = Turns.summarizeHistoryUsage([
    { role: 'user', content: 'Turno antiguo' },
    { role: 'assistant', content: 'Ok', stats: { totalSec: '4.00', tokens: 10 } },
    { role: 'user', content: 'Turno con herramientas' },
    { role: 'assistant', content: null, stats: { totalSec: '1.50', tokens: 20 } },
    { role: 'assistant', content: 'Hecho', stats: { totalSec: '2.00', turnSec: '65.25', tokens: 30 } }
  ]);
  assert.equal(mixed.totalSec, '7.50');
  assert.equal(mixed.turnSec, '69.25');

  // normalizeUsageSummary acepta snake_case de runs.usage, conserva turnSec/totalSec y descarta objetos vacíos.
  assert.equal(Turns.normalizeUsageSummary({ model_calls: 0 }), null);
  assert.deepEqual(Turns.normalizeUsageSummary({
    model_calls: 3, prompt_tokens: 1500, completion_tokens: 200, cached_tokens: 900, reasoning_tokens: 50, estimated: true
  }), {
    modelCalls: 3, promptTokens: 1500, completionTokens: 200, cachedTokens: 900, reasoningTokens: 50, reasoningEstimated: false, estimated: true
  });
  assert.deepEqual(Turns.normalizeUsageSummary({
    modelCalls: 2, promptTokens: 100, completionTokens: 20, totalSec: '3.50', turnSec: '69.25'
  }), {
    modelCalls: 2, promptTokens: 100, completionTokens: 20, cachedTokens: 0, reasoningTokens: 0, reasoningEstimated: false, estimated: false, turnSec: '69.25', totalSec: '3.50'
  });
});

test('Turns.pendingAskUserQuestion toma la pregunta de ask_user de los mensajes tool del final del turno', () => {
  const askCall = (id, question) => ({ id, type: 'function', function: { name: 'ask_user', arguments: JSON.stringify({ question, options: ['A', 'B'] }) } });
  const readCall = { id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{}' } };
  const tool = (id, name, content = name === 'ask_user' ? JSON.stringify({ status: 'shown_to_user' }) : '{}') => ({ role: 'tool', tool_call_id: id, name, content });
  const user = { role: 'user', content: 'hola' };
  const rows = [
    [[user, { role: 'assistant', tool_calls: [askCall('a1', ' ¿Sigo? ')] }, tool('a1', 'ask_user')], '¿Sigo?'],
    // Varias herramientas en el mismo paso: ask_user no tiene que ser la última.
    [[user, { role: 'assistant', tool_calls: [askCall('a1', '¿Cuál?'), readCall] }, tool('a1', 'ask_user'), tool('r1', 'read_file')], '¿Cuál?'],
    // Un ask_user de un turno anterior, ya contestado, no cuenta.
    [[user, { role: 'assistant', tool_calls: [askCall('a1', '¿Cuál?')] }, tool('a1', 'ask_user'), user, { role: 'assistant', content: 'Hecho' }], null],
    [[user, { role: 'assistant', tool_calls: [readCall] }, tool('r1', 'read_file')], null],
    [[user, { role: 'assistant', tool_calls: [{ id: 'a1', function: { name: 'ask_user', arguments: 'no json' } }] }, tool('a1', 'ask_user')], 'ask_user'],
    // Un ask_user fallido no es una pregunta pendiente (no tapa una autorización del mismo paso).
    [[user, { role: 'assistant', tool_calls: [askCall('a1', '¿Cuál?'), readCall] }, tool('a1', 'ask_user', JSON.stringify({ success: false, error: 'options' })), tool('r1', 'read_file')], null],
    [[], null]
  ];
  for (const [messages, expected] of rows) assert.equal(Turns.pendingAskUserQuestion(messages), expected, JSON.stringify(messages));
});

test('Turns - pendingToolApproval y prepareConversationForContinuation detectan y retiran pasos con awaitingApproval', () => {
  const tool = (name, content) => ({ role: 'tool', name, content });
  const user = { role: 'user', content: 'hola' };
  const rows = [
    [[user, tool('write_file', JSON.stringify({ success: false, awaitingApproval: true }))], 'write_file'],
    [[user, tool('read_file', '{}'), tool('run_command', JSON.stringify({ awaitingApproval: true }))], 'run_command'],
    [[user, tool('write_file', JSON.stringify({ awaitingApproval: true })), user, { role: 'assistant', content: 'ok' }], null],
    [[user, tool('write_file', JSON.stringify({ success: true }))], null],
    [[user, tool('write_file', 'not json')], null],
    [[], null]
  ];
  for (const [messages, expected] of rows) {
    assert.equal(Turns.pendingToolApproval(messages), expected, JSON.stringify(messages));
  }

  const assistantCall = { role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'write_file' } }] };
  const toolPending = { role: 'tool', tool_call_id: 'c1', name: 'write_file', content: JSON.stringify({ awaitingApproval: true }) };
  assert.deepEqual(Turns.prepareConversationForContinuation([user, assistantCall, toolPending]), [user]);
  const normalHistory = [user, { role: 'assistant', content: 'respuesta' }];
  assert.deepEqual(Turns.prepareConversationForContinuation(normalHistory), normalHistory);

  // denyPendingToolApproval reemplaza solo los mensajes tool pendientes del último turno sin mutar el original.
  const toolOk = { role: 'tool', tool_call_id: 'c0', name: 'read_file', content: JSON.stringify({ success: true }) };
  const pendingHistory = [user, assistantCall, toolOk, toolPending];
  const original = structuredClone(pendingHistory);
  const denied = Turns.denyPendingToolApproval(pendingHistory);
  assert.deepEqual(pendingHistory, original);
  assert.deepEqual(denied[2], toolOk);
  assert.deepEqual(JSON.parse(denied[3].content), { success: false, error: 'Execution denied by the user.' });
  assert.deepEqual(Turns.denyPendingToolApproval(normalHistory), normalHistory);
});
