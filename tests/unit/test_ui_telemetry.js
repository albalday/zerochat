const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const UITelemetry = require('../../js/ui-telemetry.js');

describe('ChatUITelemetry - computeTelemetryViewModel', () => {
  const baseConfig = { model: 'test-model', apiType: 'openai', modelContextLimit: 128000 };

  test('sin stats ni historial con métricas devuelve sessionUsage nulo y razonamiento en cero', () => {
    const vm = UITelemetry.computeTelemetryViewModel({
      stats: null,
      config: baseConfig,
      chatHistory: [{ role: 'user', content: 'Hola' }]
    });
    assert.equal(vm.sessionUsage, null);
    assert.equal(vm.turnReasoning, 0);
    assert.equal(vm.turnReasoningEstimated, false);
    assert.equal(vm.badgeCachedTokens, 0);
  });

  test('al reabrir historial sin stats vivos usa el último paso para el detalle y suma toda la conversación', () => {
    const chatHistory = [
      { role: 'user', content: 'Revisa los logs' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc1', function: { name: 'run_command', arguments: '{}' } }],
        stats: { promptTokens: 10000, completionTokens: 400, tokens: 400, reasoningTokens: 250, reasoningEstimated: true, cachedTokens: 6000, totalSec: '3.50' }
      },
      { role: 'tool', tool_call_id: 'tc1', name: 'run_command', content: '{"ok":true}' },
      {
        role: 'assistant',
        content: 'Listo.',
        stats: { promptTokens: 15000, completionTokens: 600, tokens: 600, reasoningTokens: 150, cachedTokens: 14000, ttftSec: '0.40', tokensPerSec: '50.0', totalSec: '2.50' }
      }
    ];
    const vm = UITelemetry.computeTelemetryViewModel({ stats: null, config: baseConfig, chatHistory });

    // La píldora de caché del compositor solo refleja caché viva del paso en curso.
    assert.equal(vm.badgeCachedTokens, 0);
    // El detalle del último paso se rellena desde el último assistant guardado.
    assert.equal(vm.turnPrompt, 15000);
    assert.equal(vm.turnCompletion, 600);
    assert.equal(vm.turnReasoning, 150);
    assert.equal(vm.turnReasoningEstimated, false);
    assert.equal(vm.turnTotalSec, '6.00');
    assert.equal(vm.cachedTokens, 14000);
    // El total de sesión expone el porcentaje de caché sobre entrada además del resumen.
    assert.ok(vm.sessionUsage);
    assert.equal(vm.sessionUsage.modelCalls, 2);
    assert.equal(vm.sessionUsage.cachePercent, 80);
    assert.equal(vm.sessionUsage.reasoningEstimated, true);
    assert.equal(vm.sessionUsage.totalSec, '6.00');

    // Si el turno guardó tiempo real de pared (turnSec), el tiempo de sesión lo prioriza sobre el de modelo.
    const withWall = UITelemetry.computeTelemetryViewModel({
      stats: null,
      config: baseConfig,
      chatHistory: [
        ...chatHistory,
        ...chatHistory.slice(0, -1),
        { ...chatHistory.at(-1), stats: { ...chatHistory.at(-1).stats, turnSec: '95.40' } }
      ]
    });
    assert.equal(withWall.turnTotalSec, '95.40');
    assert.equal(withWall.sessionUsage.totalSec, '101.40');
  });

  test('con stats en vivo refleja la caché en la píldora y prioriza el detalle del paso vivo', () => {
    const vm = UITelemetry.computeTelemetryViewModel({
      stats: { promptTokens: 4000, completionTokens: 200, cachedTokens: 3000, reasoningTokens: 80, reasoningEstimated: true, totalSec: '1.20', ttftSec: '0.30', tokensPerSec: '60.0' },
      config: baseConfig,
      chatHistory: [{ role: 'user', content: 'Hola' }]
    });
    assert.equal(vm.badgeCachedTokens, 3000);
    assert.equal(vm.turnReasoning, 80);
    assert.equal(vm.turnReasoningEstimated, true);
    assert.equal(vm.turnTotalSec, '1.20');
    assert.equal(vm.usedTokens, 4000);
  });

  test('con un agente CLI, el contexto es el que informa su sesión, sin estimar; sin ese dato no se muestra', () => {
    const agyConfig = { model: 'claude-sonnet-5-5-low', apiType: 'agy-cli', apiUrl: 'agy-cli://local', modelContextLimit: 128000 };
    const before = UITelemetry.computeTelemetryViewModel({ stats: null, config: agyConfig, chatHistory: [{ role: 'user', content: 'Hola' }] });
    assert.equal(before.hidden, true, 'Antes del primer turno no hay dato cierto que mostrar');
    const agentTurn = { agentTurn: true, isEstimated: false, promptTokens: 47000, completionTokens: 300, cachedTokens: 39000,
      cacheCreationTokens: 7, reasoningTokens: 0, totalSec: '12.50', contextTokens: 15962, contextLimit: 1000000 };
    const chatHistory = [{ role: 'user', content: 'Hola' }, { role: 'assistant', content: 'Hecho', stats: agentTurn },
      { role: 'user', content: 'Otra' }, { role: 'assistant', content: 'Hecho', stats: agentTurn }];
    const vm = UITelemetry.computeTelemetryViewModel({ stats: null, config: agyConfig, chatHistory });
    assert.equal(vm.hidden, false);
    assert.deepEqual([vm.usedTokens, vm.totalLimit, vm.isEstimated, vm.contextLimitSource], [15962, 1000000, false, 'server']);
    assert.equal(vm.cacheCreationTokens, 7);
    assert.equal(vm.sessionUsage.modelCalls, null, 'Las llamadas al modelo de un agente no se conocen');
    assert.equal(vm.sessionUsage.promptTokens, 94000);
    assert.equal(UITelemetry.computeTelemetryViewModel({ stats: null, config: baseConfig, chatHistory: [] }).hidden, false);
  });
});
