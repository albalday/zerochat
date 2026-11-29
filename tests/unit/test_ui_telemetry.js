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
    assert.equal(vm.turnTotalSec, '2.50');
    assert.equal(vm.cachedTokens, 14000);
    // Total acumulado de toda la conversación para control de costes.
    assert.deepEqual(vm.sessionUsage, {
      modelCalls: 2,
      promptTokens: 25000,
      cachedTokens: 20000,
      cachePercent: 80,
      completionTokens: 1000,
      reasoningTokens: 400,
      reasoningEstimated: true,
      totalSec: '6.00'
    });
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
});
