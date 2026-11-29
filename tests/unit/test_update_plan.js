const { test } = require('node:test');
const assert = require('node:assert/strict');
const UpdatePlanTool = require('../../js/tools/builtin/update-plan.tool.js');
const UpdatePlanMeta = UpdatePlanTool.metadata;
const ContextManager = require('../../js/context-manager.js');

const makePlanCall = (items, id = 'call_plan') => ({
  role: 'assistant',
  content: '',
  tool_calls: [{
    id,
    type: 'function',
    function: { name: 'update_plan', arguments: JSON.stringify({ items }) }
  }]
});

const makePlanToolResult = (payload = { ok: true }, id = 'call_plan') => ({
  role: 'tool',
  tool_call_id: id,
  name: 'update_plan',
  content: JSON.stringify(payload)
});

test('update_plan - valida entradas, aplica status por defecto y permite limpiar con []', async () => {
  assert.equal((await UpdatePlanTool.execute({ items: 'not-array' })).success, false);
  assert.equal((await UpdatePlanTool.execute({ items: [{ text: '   ' }] })).success, false);
  assert.equal((await UpdatePlanTool.execute({ items: [{ text: 'Paso', status: 'invalid' }] })).success, false);

  const normalized = UpdatePlanMeta.normalizeItems([{ text: '  Revisar  ' }, { text: 'Editar', status: 'in_progress' }, { text: 'Probar', status: 'done' }]);
  assert.deepEqual(normalized.items, [
    { text: 'Revisar', status: 'pending' },
    { text: 'Editar', status: 'in_progress' },
    { text: 'Probar', status: 'done' }
  ]);

  const cleared = await UpdatePlanTool.execute({ items: [] });
  assert.equal(cleared.success, true);
  assert.equal(cleared.count, 0);
  assert.equal(UpdatePlanTool.result.toModel({ items: [] }, cleared), JSON.stringify({ ok: true, count: 0 }));
});

test('update_plan - topes en el borde exacto (MAX_ITEMS y MAX_ITEM_TEXT_CHARS) con aviso de truncado', async () => {
  const { MAX_ITEMS, MAX_ITEM_TEXT_CHARS } = UpdatePlanMeta;

  // Borde exacto N: sin truncado ni nota.
  const exactItems = Array.from({ length: MAX_ITEMS }, (_, idx) => ({
    text: 'a'.repeat(MAX_ITEM_TEXT_CHARS - 2) + String(idx).padStart(2, '0'),
    status: 'pending'
  }));
  const okExact = await UpdatePlanTool.execute({ items: exactItems });
  assert.equal(okExact.success, true);
  assert.equal(okExact.count, MAX_ITEMS);
  assert.equal(okExact.truncatedItems, 0);
  assert.equal(okExact.truncatedTexts, 0);
  assert.equal(JSON.parse(UpdatePlanTool.result.toModel({ items: exactItems }, okExact)).note, undefined);

  // Borde N+1: trunca lista y texto y avisa en toModel.
  const overItems = [
    ...exactItems,
    { text: 'extra', status: 'pending' }
  ];
  overItems[0] = { text: 'x'.repeat(MAX_ITEM_TEXT_CHARS + 1), status: 'in_progress' };

  const normalized = UpdatePlanMeta.normalizeItems(overItems);
  assert.equal(normalized.items.length, MAX_ITEMS);
  assert.equal(normalized.items[0].text.length, MAX_ITEM_TEXT_CHARS);
  assert.ok(normalized.items[0].text.endsWith('…'));
  assert.equal(normalized.truncatedItems, 1);
  assert.equal(normalized.truncatedTexts, 1);

  const okOver = await UpdatePlanTool.execute({ items: overItems });
  const modelOut = JSON.parse(UpdatePlanTool.result.toModel({ items: overItems }, okOver));
  assert.equal(modelOut.ok, true);
  assert.equal(modelOut.count, MAX_ITEMS);
  assert.match(modelOut.note, /truncated to 20 items \(1 omitted\)/);
  assert.match(modelOut.note, /1 item text\(s\) truncated to 240 chars/);
});

test('update_plan - extractLatestPlan toma la última llamada válida, ignora fallos y respeta el vaciado []', () => {
  const history = [
    { role: 'user', content: 'Haz A y B' },
    makePlanCall([{ text: 'A', status: 'in_progress' }, { text: 'B', status: 'pending' }], 'c1'),
    makePlanToolResult({ ok: true, count: 2 }, 'c1'),
    makePlanCall([{ text: 'Malo', status: 'bogus' }], 'c2'),
    makePlanToolResult({ success: false, error: 'bad status' }, 'c2')
  ];
  const latest = UpdatePlanMeta.extractLatestPlan(history);
  assert.equal(latest.callId, 'c1');
  assert.equal(latest.items.length, 2);

  // Una llamada posterior con [] limpia el plan y no recupera el anterior.
  const clearedHistory = [
    ...history,
    makePlanCall([], 'c3'),
    makePlanToolResult({ ok: true, count: 0 }, 'c3')
  ];
  const afterClear = UpdatePlanMeta.extractLatestPlan(clearedHistory);
  assert.equal(afterClear.callId, 'c3');
  assert.deepEqual(afterClear.items, []);
});

test('update_plan - createLiveCard escapa HTML no confiable en el texto de los ítems', () => {
  const cardEl = { innerHTML: '' };
  const payload = '<img src=x onerror="alert(1)">';
  UpdatePlanTool.view.createLiveCard(
    { items: [{ text: payload, status: 'in_progress' }] },
    { createCardWrapper: () => cardEl }
  );
  assert.ok(!cardEl.innerHTML.includes('<img'));
  assert.ok(cardEl.innerHTML.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'));
});

test('ContextManager - conserva el plan vigente si cae fuera de la ventana o del corte intra-turno, sin tocar el system prompt', () => {
  const systemMsg = { role: 'system', content: 'Base system prompt.' };
  const planItems = [
    { text: 'Investigar bug', status: 'done' },
    { text: 'Aplicar arreglo', status: 'in_progress' },
    { text: 'Pasar pruebas', status: 'pending' }
  ];

  // 1. Cuando el plan sigue dentro de la ventana: no se duplica ni toca system.
  const smallHistory = [
    systemMsg,
    { role: 'user', content: 'Empieza' },
    makePlanCall(planItems, 'p1'),
    makePlanToolResult({ ok: true, count: 3 }, 'p1'),
    { role: 'assistant', content: 'Listo.' },
    { role: 'user', content: 'Sigue' }
  ];
  const inWindow = ContextManager.buildOptimizedContext(smallHistory, { totalContextLimit: 128000 });
  assert.equal(inWindow.messages[0].content, systemMsg.content);
  assert.ok(!inWindow.messages.at(-1).content.includes('Current session plan'));

  // 2. Cuando el plan cae fuera de la ventana deslizante entre turnos: se adjunta al user activo, nunca al system.
  const filler = 'detalle '.repeat(400);
  const longMultiTurn = [
    systemMsg,
    { role: 'user', content: 'Turno 1' },
    makePlanCall(planItems, 'p1'),
    makePlanToolResult({ ok: true, count: 3 }, 'p1'),
    { role: 'assistant', content: filler },
    { role: 'user', content: `Turno 2 ${filler}` },
    { role: 'assistant', content: filler },
    { role: 'user', content: `Turno 3 ${filler}` },
    { role: 'assistant', content: filler },
    { role: 'user', content: 'Turno 4: continúa' }
  ];
  const cutMultiTurn = ContextManager.buildOptimizedContext(longMultiTurn, { totalContextLimit: 7000 });
  assert.equal(cutMultiTurn.messages[0].content, systemMsg.content, 'El prompt de sistema no cambia (preserva caché KV)');
  const lastUser = cutMultiTurn.messages.at(-1);
  assert.equal(lastUser.role, 'user');
  assert.ok(lastUser.content.includes('Current session plan (update_plan)'));
  assert.ok(lastUser.content.includes('Aplicar arreglo'));

  // 3. Cuando cae fuera por el corte de exclusión intra-turno (M89): se adjunta al user del turno activo.
  const activeTurn = [
    systemMsg,
    { role: 'user', content: 'Resuelve todo en este turno' },
    makePlanCall(planItems, 'p_turn'),
    makePlanToolResult({ ok: true, count: 3 }, 'p_turn')
  ];
  for (let i = 0; i < 10; i++) {
    activeTurn.push({
      role: 'assistant',
      content: `Paso ${i}: ${filler}`,
      tool_calls: [{ id: `t_${i}`, type: 'function', function: { name: 'read_file', arguments: `{"path":"f${i}.js"}` } }]
    });
    activeTurn.push({ role: 'tool', tool_call_id: `t_${i}`, name: 'read_file', content: filler });
  }
  const cutIntraTurn = ContextManager.buildOptimizedContext(activeTurn, { totalContextLimit: 8000 });
  assert.equal(cutIntraTurn.messages[0].content, systemMsg.content);
  const activeUserMsg = cutIntraTurn.messages.find(m => m.role === 'user');
  assert.ok(activeUserMsg.content.includes('Current session plan (update_plan)'));
  assert.ok(activeUserMsg.content.includes('Pasar pruebas'));

  // 4. formatHistoryTranscript conserva enteros los argumentos de update_plan aunque superen 800 caracteres.
  const bigPlan = Array.from({ length: 12 }, (_, idx) => ({ text: `Paso largo numero ${idx} ${'z'.repeat(80)}`, status: 'pending' }));
  const transcript = ContextManager.formatHistoryTranscript([makePlanCall(bigPlan, 'p_big')]);
  assert.ok(transcript.includes('Paso largo numero 11'));
  assert.ok(!transcript.includes('Truncated by ChatContextManager'));
});
