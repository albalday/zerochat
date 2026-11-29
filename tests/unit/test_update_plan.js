const { test } = require('node:test');
const assert = require('node:assert/strict');
const UpdatePlanTool = require('../../js/tools/builtin/update-plan.tool.js');
const UpdatePlanMeta = UpdatePlanTool.metadata;
const ContextManager = require('../../js/context-manager.js');
const AgentCore = require('../../js/agent-core.js');

const makePlanCall = (items, id = 'call_plan', goal = undefined) => ({
  role: 'assistant',
  content: '',
  tool_calls: [{
    id,
    type: 'function',
    function: { name: 'update_plan', arguments: JSON.stringify(goal === undefined ? { items } : { goal, items }) }
  }]
});

const makePlanToolResult = (payload = { ok: true }, id = 'call_plan') => ({
  role: 'tool',
  tool_call_id: id,
  name: 'update_plan',
  content: JSON.stringify(payload)
});

const makeAskUserPause = (question = '¿Sigo?', id = 'call_ask') => ([
  {
    role: 'assistant',
    content: '',
    tool_calls: [{ id, type: 'function', function: { name: 'ask_user', arguments: JSON.stringify({ question }) } }]
  },
  {
    role: 'tool',
    tool_call_id: id,
    name: 'ask_user',
    content: JSON.stringify({ status: 'shown_to_user', endTurn: true })
  }
]);

test('update_plan - valida entradas, goal opcional, status omitido como nota y [] limpia', async () => {
  assert.equal((await UpdatePlanTool.execute({ items: 'not-array' })).success, false);
  assert.equal((await UpdatePlanTool.execute({ goal: 123, items: [] })).success, false);
  assert.equal((await UpdatePlanTool.execute({ items: [{ text: '   ' }] })).success, false);
  assert.equal((await UpdatePlanTool.execute({ items: [{ text: 'Paso', status: 'invalid' }] })).success, false);

  const normalized = UpdatePlanMeta.normalizePlanArgs({
    goal: '  Migrar\n  autenticación  ',
    items: [{ text: '  Hecho confirmado  ' }, { text: 'Editar', status: 'in_progress' }, { text: 'Probar', status: 'done' }]
  });
  assert.equal(normalized.goal, 'Migrar autenticación');
  assert.deepEqual(normalized.items, [
    { text: 'Hecho confirmado' },
    { text: 'Editar', status: 'in_progress' },
    { text: 'Probar', status: 'done' }
  ]);
  assert.equal(UpdatePlanMeta.formatPlanNote(normalized.items, normalized.goal), [
    '[Current turn plan (update_plan):]',
    'Goal: Migrar autenticación',
    '- Hecho confirmado',
    '- [~] Editar',
    '- [x] Probar'
  ].join('\n'));

  const cleared = await UpdatePlanTool.execute({ goal: 'Se descarta', items: [] });
  assert.equal(cleared.success, true);
  assert.equal(cleared.count, 0);
  assert.equal(UpdatePlanTool.result.toModel({ items: [] }, cleared), JSON.stringify({ ok: true, count: 0 }));

  // El resultado devuelve el paso en curso o, si no hay, el primer pendiente; nada si no queda ninguno.
  const nextOf = async items => JSON.parse(UpdatePlanTool.result.toModel({ items }, await UpdatePlanTool.execute({ items }))).next;
  assert.equal(await nextOf([{ text: 'A', status: 'done' }, { text: 'B', status: 'pending' }, { text: 'C', status: 'in_progress' }]), 'C');
  assert.equal(await nextOf([{ text: 'Nota' }, { text: 'A', status: 'done' }, { text: 'B', status: 'pending' }]), 'B');
  assert.equal(await nextOf([{ text: 'Nota' }, { text: 'A', status: 'done' }]), undefined);
});

test('update_plan - buildStalePlanNotice avisa una sola vez al alcanzar STALE_PLAN_TOOL_CALLS con pasos abiertos', () => {
  const { STALE_PLAN_TOOL_CALLS: K, buildStalePlanNotice } = UpdatePlanMeta;
  const withCalls = (items, count) => {
    const msgs = [{ role: 'user', content: 'Tarea' }, makePlanCall(items, 'p1'), makePlanToolResult({ ok: true }, 'p1')];
    for (let i = 0; i < count; i++) {
      msgs.push(
        { role: 'assistant', content: '', tool_calls: [{ id: `t${i}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: `t${i}`, name: 'read_file', content: 'ok' }
      );
    }
    return msgs;
  };
  const open = [{ text: 'A', status: 'done' }, { text: 'B', status: 'in_progress' }, { text: 'C', status: 'pending' }];

  assert.equal(buildStalePlanNotice(withCalls(open, K - 1)), '');
  assert.equal(buildStalePlanNotice(withCalls(open, K)),
    `[update_plan has 2 open item(s) and has not been updated for ${K} tool calls. Update their status, or clear it with [] if you no longer track it.]`);
  assert.equal(buildStalePlanNotice(withCalls(open, K + 1)), '', 'No se repite en el paso siguiente');
  assert.equal(buildStalePlanNotice(withCalls([{ text: 'Nota' }, { text: 'A', status: 'done' }], K)), '', 'Sin pasos abiertos no avisa');

  // Un lote que cruza el umbral también avisa; una actualización posterior reinicia la cuenta.
  const crossing = withCalls(open, K - 2);
  crossing.push({ role: 'assistant', content: '', tool_calls: ['x', 'y', 'z'].map(id => ({ id, type: 'function', function: { name: 'read_file', arguments: '{}' } })) });
  assert.match(buildStalePlanNotice(crossing), new RegExp(`updated for ${K + 1} tool calls`));
  const updated = [...withCalls(open, K - 1), makePlanCall(open, 'p2'), makePlanToolResult({ ok: true }, 'p2')];
  assert.equal(buildStalePlanNotice(updated), '');
});

test('update_plan - topes en el borde exacto (MAX_GOAL_CHARS, MAX_ITEMS y MAX_ITEM_TEXT_CHARS) con aviso', async () => {
  const { MAX_GOAL_CHARS, MAX_ITEMS, MAX_ITEM_TEXT_CHARS } = UpdatePlanMeta;

  // Borde exacto N: sin truncado ni nota.
  const exactGoal = 'g'.repeat(MAX_GOAL_CHARS);
  const exactItems = Array.from({ length: MAX_ITEMS }, (_, idx) => ({
    text: 'a'.repeat(MAX_ITEM_TEXT_CHARS - 2) + String(idx).padStart(2, '0'),
    status: 'pending'
  }));
  const okExact = await UpdatePlanTool.execute({ goal: exactGoal, items: exactItems });
  assert.equal(okExact.success, true);
  assert.equal(okExact.truncatedGoal, false);
  assert.equal(okExact.truncatedItems, 0);
  assert.equal(okExact.truncatedTexts, 0);
  assert.equal(JSON.parse(UpdatePlanTool.result.toModel({ goal: exactGoal, items: exactItems }, okExact)).note, undefined);

  // Borde N+1: trunca goal, lista y texto y avisa en toModel.
  const overGoal = 'g'.repeat(MAX_GOAL_CHARS + 1);
  const overItems = [...exactItems, { text: 'extra', status: 'pending' }];
  overItems[0] = { text: 'x'.repeat(MAX_ITEM_TEXT_CHARS + 1), status: 'in_progress' };

  const normalized = UpdatePlanMeta.normalizePlanArgs({ goal: overGoal, items: overItems });
  assert.equal(normalized.goal.length, MAX_GOAL_CHARS);
  assert.ok(normalized.goal.endsWith('…'));
  assert.equal(normalized.items.length, MAX_ITEMS);
  assert.equal(normalized.items[0].text.length, MAX_ITEM_TEXT_CHARS);
  assert.ok(normalized.items[0].text.endsWith('…'));

  const okOver = await UpdatePlanTool.execute({ goal: overGoal, items: overItems });
  const modelOut = JSON.parse(UpdatePlanTool.result.toModel({ goal: overGoal, items: overItems }, okOver));
  assert.match(modelOut.note, /goal truncated to 180 chars/);
  assert.match(modelOut.note, /truncated to 20 items \(1 omitted\)/);
  assert.match(modelOut.note, /1 item text\(s\) truncated to 240 chars/);
});

test('update_plan - ciclo de vida acotado al turno: se cierra al terminar, sobrevive a ask_user y respeta []', () => {
  const activeTurn = [
    { role: 'user', content: 'Haz A y B' },
    makePlanCall([{ text: 'A', status: 'in_progress' }, { text: 'B', status: 'pending' }], 'c1', 'Objetivo X'),
    makePlanToolResult({ ok: true, count: 2 }, 'c1'),
    makePlanCall([{ text: 'Malo', status: 'bogus' }], 'c2'),
    makePlanToolResult({ success: false, error: 'bad status' }, 'c2')
  ];
  const latest = UpdatePlanMeta.extractLatestPlan(activeTurn);
  assert.equal(latest.callId, 'c1');
  assert.equal(latest.goal, 'Objetivo X');
  assert.equal(latest.items.length, 2);

  // Al cerrar el turno con respuesta final del asistente, el plan deja de estar activo.
  const closedTurn = [...activeTurn, { role: 'assistant', content: 'Hecho.' }];
  assert.equal(UpdatePlanMeta.extractLatestPlan(closedTurn), null);
  assert.equal(UpdatePlanMeta.extractLatestPlan([...closedTurn, { role: 'user', content: 'Otro tema' }]), null);

  // Si el turno se pausa por ask_user, el plan sigue activo durante la pausa y tras la respuesta del usuario.
  const pausedByAskUser = [...activeTurn, ...makeAskUserPause('¿Opción 1 o 2?')];
  assert.equal(UpdatePlanMeta.extractLatestPlan(pausedByAskUser)?.callId, 'c1');
  const resumedAfterAskUser = [...pausedByAskUser, { role: 'user', content: 'Opción 1' }];
  assert.equal(UpdatePlanMeta.extractLatestPlan(resumedAfterAskUser)?.callId, 'c1');
  // Y cuando ese turno reanudado termina normalmente, vuelve a cerrarse.
  assert.equal(UpdatePlanMeta.extractLatestPlan([...resumedAfterAskUser, { role: 'assistant', content: 'Listo.' }]), null);

  // Una llamada con [] dentro del turno activo limpia el plan.
  const clearedHistory = [...activeTurn, makePlanCall([], 'c3'), makePlanToolResult({ ok: true, count: 0 }, 'c3')];
  assert.deepEqual(UpdatePlanMeta.extractLatestPlan(clearedHistory).items, []);
});

test('update_plan - createLiveCard escapa HTML en goal e ítems y omite casilla en notas', () => {
  const cardEl = { innerHTML: '' };
  const payload = '<img src=x onerror="alert(1)">';
  UpdatePlanTool.view.createLiveCard(
    { goal: payload, items: [{ text: 'Nota confirmada' }, { text: payload, status: 'in_progress' }] },
    { createCardWrapper: () => cardEl }
  );
  assert.ok(!cardEl.innerHTML.includes('<img'));
  assert.ok(cardEl.innerHTML.includes('plan-card-goal'));
  assert.ok(cardEl.innerHTML.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'));
  assert.ok(cardEl.innerHTML.includes('plan-item-note'));
  assert.equal((cardEl.innerHTML.match(/plan-item-marker/g) || []).length, 1);
});

test('ContextManager - protege el plan del turno activo (y pausas ask_user), no el de turnos cerrados, sin tocar system', async () => {
  const systemMsg = { role: 'system', content: 'Base system prompt.' };
  const planItems = [
    { text: 'Investigar bug', status: 'done' },
    { text: 'Aplicar arreglo', status: 'in_progress' },
    { text: 'Pasar pruebas', status: 'pending' }
  ];
  const filler = 'detalle '.repeat(400);

  // 1. Un turno cerrado deja de proteger su plan en el siguiente turno.
  const closedThenNew = [
    systemMsg,
    { role: 'user', content: 'Turno 1' },
    makePlanCall(planItems, 'p1', 'Objetivo viejo'),
    makePlanToolResult({ ok: true, count: 3 }, 'p1'),
    { role: 'assistant', content: filler },
    { role: 'user', content: `Turno 2 ${filler}` },
    { role: 'assistant', content: filler },
    { role: 'user', content: 'Turno 3: tema distinto' }
  ];
  const builtClosed = ContextManager.buildOptimizedContext(closedThenNew, { totalContextLimit: 7000 });
  assert.equal(builtClosed.messages[0].content, systemMsg.content);
  assert.ok(!builtClosed.messages.at(-1).content.includes('Current turn plan'));

  // 2. Corte de exclusión intra-turno (M89): conserva goal e ítems en el user activo sin tocar system.
  const activeTurn = [
    systemMsg,
    { role: 'user', content: 'Resuelve todo en este turno' },
    makePlanCall(planItems, 'p_turn', 'Cerrar incidencia #42'),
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
  assert.ok(activeUserMsg.content.includes('Goal: Cerrar incidencia #42'));
  assert.ok(activeUserMsg.content.includes('Pasar pruebas'));

  // 3. Compactación tras pausa por ask_user: conserva el plan en el checkpoint y no lo duplica en user.
  const askUserHistory = [
    systemMsg,
    { role: 'user', content: 'Investiga' },
    makePlanCall([{ text: 'Nota clave' }, { text: 'Aplicar cambio', status: 'in_progress' }], 'p_ask', 'Meta global'),
    makePlanToolResult({ ok: true, count: 2 }, 'p_ask'),
    ...makeAskUserPause('¿Confirmo?'),
    { role: 'user', content: 'Sí, adelante' }
  ];
  const compressed = await ContextManager.compressHistory({
    messages: askUserHistory,
    summarizeFn: async () => 'Resumen previo.'
  });
  assert.equal(compressed.compressed, true);
  assert.equal(compressed.memoryBlock._plan.goal, 'Meta global');
  assert.equal(compressed.memoryBlock._plan.items.length, 2);
  assert.ok(compressed.memoryBlock.content.includes('Goal: Meta global'));
  assert.equal(UpdatePlanMeta.extractLatestPlan(compressed.messages)?.goal, 'Meta global');

  const builtAfterCompact = ContextManager.buildOptimizedContext(compressed.messages, { totalContextLimit: 128000 });
  assert.equal(builtAfterCompact.messages[0].content, systemMsg.content);
  assert.ok(!builtAfterCompact.messages.at(-1).content.includes('Current turn plan'));

  // 4. Compactación de un turno cerrado NO arrastra el plan antiguo al checkpoint.
  const closedCompressed = await ContextManager.compressHistory({
    messages: [
      systemMsg,
      { role: 'user', content: 'Turno 1' },
      makePlanCall(planItems, 'p_old', 'Viejo'),
      makePlanToolResult({ ok: true, count: 3 }, 'p_old'),
      { role: 'assistant', content: 'Terminado.' },
      { role: 'user', content: 'Nuevo turno' }
    ],
    summarizeFn: async () => 'Resumen.'
  });
  assert.equal(closedCompressed.memoryBlock._plan, undefined);
});

test('AgentRuntime - consumeTurnNotices envía el aviso de ítem eliminado en la siguiente vuelta sin tocar system ni persistirlo', async () => {
  const sentBatches = [];
  const runtime = new AgentCore.AgentRuntime({ registry: AgentCore.registry, executor: AgentCore.executor });
  let stepCalls = 0;
  runtime.requestStep = async ({ messages }) => {
    sentBatches.push(messages);
    stepCalls++;
    if (stepCalls === 1) {
      return {
        text: '',
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'update_plan', arguments: JSON.stringify({ items: [{ text: 'Paso A', status: 'pending' }] }) } }],
        stats: null
      };
    }
    return { text: 'Listo sin Paso A.', toolCalls: [], stats: null };
  };

  let queued = [UpdatePlanMeta.formatRemovedItemNotice('Paso A')];
  const result = await runtime.execute({
    apiUrl: 'http://example.test',
    apiType: 'openai',
    model: 'test-model',
    messages: [{ role: 'system', content: 'Sistema fijo' }, { role: 'user', content: 'Empieza' }],
    dispatchToolCall: async () => ({ success: true, content: '{"ok":true,"count":1}' }),
    consumeTurnNotices: () => {
      const out = queued;
      queued = [];
      return out;
    }
  });

  assert.equal(sentBatches.length, 2);
  assert.equal(sentBatches[0][0].content, 'Sistema fijo');
  assert.equal(sentBatches[1][0].content, 'Sistema fijo', 'El prompt de sistema permanece intacto');
  assert.ok(sentBatches[1].some(m => m.role === 'user' && m.content.includes('User removed from update_plan: "Paso A"')));
  assert.ok(!result.history.some(m => m.role === 'user' && String(m.content).includes('User removed from update_plan')),
    'El aviso efímero no se persiste como mensaje del usuario en el historial');
});
