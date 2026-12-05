/**
 * Prueba de conexión de un perfil: dos peticiones reales por el mismo camino que una conversación
 * (ChatAPI.streamChatCompletion), que solo lee respuestas en streaming. La primera comprueba que el modelo responde y si
 * razona; la segunda, si el modelo llama a una herramienta. No guarda nada: ni conversación, ni telemetría, ni el
 * estado de ChatProfileCheck.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'));
  } else {
    root.ChatProfileTest = factory(root.ChatUtils);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  const { resolveDep } = Utils;
  const getApi = () => resolveDep('ChatAPI', './api.js');

  // Plazo de cada petición: un modelo que razona mucho o un servidor que no contesta no deja la prueba abierta.
  const STEP_TIMEOUT_MS = 60000;
  const TEST_TOOL = {
    type: 'function',
    function: { name: 'get_current_time', description: 'Returns the current local time.', parameters: { type: 'object', properties: {} } }
  };
  const STEPS = [
    { id: 'chat', prompt: 'Reply with just: OK', tools: [] },
    { id: 'tools', prompt: 'Call the get_current_time tool now. Do not answer with text.', tools: [TEST_TOOL] }
  ];

  /**
   * Resultado de un paso a partir de lo que devolvió streamChatCompletion: { status, ...detalles }.
   * chat: ok | empty | error; tools: called | not_called | rejected (ChatAPI reintentó sin ellas, como haría en el
   * chat) | error. Ambos: cancelled | timeout.
   */
  function evaluateStep(stepId, { result, error, cancelled, timedOut }) {
    if (timedOut) return { status: 'timeout' };
    if (cancelled) return { status: 'cancelled' };
    if (error || !result) return { status: 'error', message: error?.message || String(error || '') };
    const common = { adjustedReasoningEffort: result.adjustedReasoningEffort || '', recoveredReason: result.recoveredReason || '' };
    if (stepId === 'tools') {
      if (result.recoveredReason === 'tools_rejected') return { ...common, status: 'rejected' };
      const calls = result.toolCalls || [];
      return calls.length
        ? { ...common, status: 'called', toolName: calls[0].function?.name || '' }
        : { ...common, status: 'not_called' };
    }
    const stats = result.stats || {};
    return {
      ...common,
      status: result.accumulatedText.trim() ? 'ok' : 'empty',
      reasoning: Boolean(result.accumulatedReasoning),
      ttftSec: stats.ttftSec ?? null,
      tokensPerSec: stats.isEstimated ? null : stats.tokensPerSec ?? null
    };
  }

  async function runStep(step, settings, { signal, onEvent, onLog }) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, STEP_TIMEOUT_MS);
    const forwardAbort = () => controller.abort();
    signal?.addEventListener('abort', forwardAbort);
    let error = null;
    try {
      const result = await getApi().streamChatCompletion({
        apiUrl: settings.apiUrl,
        apiType: settings.apiType,
        apiKey: settings.apiKey,
        model: settings.model,
        temperature: settings.temperature,
        reasoningEffort: settings.reasoningEffort,
        messages: [{ role: 'user', content: step.prompt }],
        tools: step.tools,
        signal: controller.signal,
        onChunk: text => onEvent({ step: step.id, type: 'text', text }),
        onReasoningChunk: (_piece, text) => onEvent({ step: step.id, type: 'reasoning', text }),
        onToolCallDelta: call => onEvent({ step: step.id, type: 'tool', name: call?.function?.name || '' }),
        onLog,
        onError: err => { error = err; }
      });
      return evaluateStep(step.id, { result, error, cancelled: Boolean(signal?.aborted), timedOut });
    } catch (err) {
      return evaluateStep(step.id, { result: null, error: err, cancelled: Boolean(signal?.aborted), timedOut });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forwardAbort);
    }
  }

  /**
   * Prueba la conexión de `settings` (apiUrl, apiType, apiKey, model, temperature, reasoningEffort). `onEvent` recibe
   * lo que va llegando ({ step, type: 'start' | 'text' | 'reasoning' | 'tool' | 'done', ... }); si la prueba de chat
   * no responde, la de herramientas no se lanza. Devuelve { chat, tools } con el resultado de cada paso.
   */
  async function run(settings, { signal, onEvent = () => {}, onLog } = {}) {
    const results = {};
    for (const step of STEPS) {
      if (step.id === 'tools' && results.chat.status !== 'ok' && results.chat.status !== 'empty') {
        results.tools = { status: 'skipped' };
      } else {
        onEvent({ step: step.id, type: 'start' });
        results[step.id] = await runStep(step, settings, { signal, onEvent, onLog });
      }
      onEvent({ step: step.id, type: 'done', result: results[step.id] });
    }
    return results;
  }

  return { run };
}));
