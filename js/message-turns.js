/** Pure conversation-turn rules shared by state, engine, service and views. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory();
  } else {
    root.ChatMessageTurns = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function extractBaseId(id) {
    if (!id || typeof id !== 'string') return '';
    return id.replace(/(?:_turn_\d+_(?:assistant|tool.*)|_final)$/, '');
  }

  // A tool result belongs to the assistant turn that opened the current run of tool results.
  function hasMatchingToolCall(messages, toolMessage) {
    if (!Array.isArray(messages) || !toolMessage) return false;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.role === 'tool') continue;
      return message?.role === 'assistant' && Array.isArray(message.tool_calls) &&
        message.tool_calls.some(call => call && (call.id === toolMessage.tool_call_id ||
          (call.function && call.function.name === toolMessage.name)));
    }
    return false;
  }

  /**
   * Normaliza un mensaje `tool` y, si no tiene llamada coincidente en el historial ya emitido,
   * devuelve también el turno sintético de `assistant` que la declara (sin mutar `messages`).
   */
  function buildToolResultTurn(messages, toolMessage, content) {
    const toolCallId = toolMessage?.tool_call_id || `call_${Date.now()}`;
    const toolName = toolMessage?.name || 'tool';
    const resultMessage = {
      role: 'tool',
      tool_call_id: toolCallId,
      name: toolName,
      content
    };
    const syntheticAssistant = hasMatchingToolCall(messages, resultMessage) ? null : {
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: toolCallId,
        type: 'function',
        function: {
          name: toolName,
          arguments: '{}'
        }
      }]
    };
    return { syntheticAssistant, toolMessage: resultMessage };
  }

  function dropOrphanToolMessages(messages) {
    if (!Array.isArray(messages)) return [];
    const sanitized = [];
    for (const message of messages) {
      if (message?.role === 'tool' && !hasMatchingToolCall(sanitized, message)) continue;
      sanitized.push(message);
    }
    return sanitized;
  }

  /**
   * Retira el último turno completo de la conversación (el último mensaje `user` y toda su
   * respuesta/tools posteriores) y devuelve `{ messages, removedPrompt, removedCount }`.
   */
  function removeLastTurn(history) {
    if (!Array.isArray(history) || history.length === 0) {
      return { messages: [], removedPrompt: '', removedCount: 0 };
    }
    const lastUserIndex = history.findLastIndex(message => message?.role === 'user');
    if (lastUserIndex < 0) {
      return { messages: history.slice(), removedPrompt: '', removedCount: 0 };
    }
    return {
      messages: history.slice(0, lastUserIndex),
      removedPrompt: getLastUserPrompt(history),
      removedCount: history.length - lastUserIndex
    };
  }

  function getLastUserPrompt(messages) {
    if (!Array.isArray(messages)) return '';
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.role !== 'user') continue;
      if (typeof message.content === 'string') return message.content;
      const textPart = Array.isArray(message.content) ? message.content.find(part => part?.type === 'text') : null;
      return textPart?.text || '';
    }
    return '';
  }

  /**
   * Sanea los límites de turnos en un historial:
   * 1. Descarta mensajes 'tool' huérfanos (sin llamada previa del asistente).
   * 2. Limpia tool_calls de turnos del asistente que no fueron respondidas por mensajes 'tool'
   *    (p. ej. al bifurcar o tras interrupción), evitando llamadas abiertas que provocan
   *    errores 400 en las APIs de proveedores.
   */
  function sanitizeTurnBoundaries(messages) {
    if (!Array.isArray(messages)) return [];
    const withValidTools = dropOrphanToolMessages(messages);
    const result = [];

    for (let i = 0; i < withValidTools.length; i++) {
      const current = withValidTools[i];
      if (!current) continue;

      if (current.role === 'assistant' && Array.isArray(current.tool_calls) && current.tool_calls.length > 0) {
        // Cada resultado responde a una sola llamada: la de su id o, si no la hay, la primera
        // pendiente con su nombre (llamadas paralelas a la misma herramienta).
        const answeredCalls = new Set();
        for (let j = i + 1; j < withValidTools.length; j++) {
          const next = withValidTools[j];
          if (next?.role !== 'tool') break;
          const pending = current.tool_calls.filter(call => call && !answeredCalls.has(call));
          const answered = pending.find(call => call.id === next.tool_call_id) ||
            pending.find(call => call.function?.name === next.name);
          if (answered) answeredCalls.add(answered);
        }

        const validCalls = current.tool_calls.filter(call => answeredCalls.has(call));
        if (validCalls.length === 0) {
          if (typeof current.content === 'string' && current.content.trim()) {
            const { tool_calls: _tc, ...rest } = current;
            result.push(rest);
          }
          continue;
        }

        result.push({ ...current, tool_calls: validCalls });
        continue;
      }

      result.push(current);
    }

    return result;
  }

  const positiveInt = value => {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
  };

  const positiveFixed = (value, digits) => {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? num.toFixed(digits) : '';
  };

  /**
   * Compacta las métricas de un paso del modelo para guardarlas en `message.stats` (sin texto
   * de pensamiento ni campos nulos). Devuelve `null` si no hay ninguna cifra útil.
   */
  function compactStepStats(stats) {
    if (!stats || typeof stats !== 'object') return null;
    const out = {};
    const promptTokens = positiveInt(stats.promptTokens);
    const completionTokens = positiveInt(stats.completionTokens);
    const tokens = positiveInt(stats.tokens);
    const reasoningTokens = positiveInt(stats.reasoningTokens);
    const cachedTokens = positiveInt(stats.cachedTokens);
    if (promptTokens > 0) out.promptTokens = promptTokens;
    if (completionTokens > 0) out.completionTokens = completionTokens;
    if (tokens > 0) out.tokens = tokens;
    if (reasoningTokens > 0) out.reasoningTokens = reasoningTokens;
    if (stats.reasoningEstimated === true && reasoningTokens > 0) out.reasoningEstimated = true;
    if (cachedTokens > 0) out.cachedTokens = cachedTokens;
    const ttftSec = positiveFixed(stats.ttftSec, 2);
    const tokensPerSec = positiveFixed(stats.tokensPerSec, 1);
    const totalSec = positiveFixed(stats.totalSec, 2);
    const turnSec = positiveFixed(stats.turnSec, 2);
    if (ttftSec) out.ttftSec = ttftSec;
    if (tokensPerSec) out.tokensPerSec = tokensPerSec;
    if (totalSec) out.totalSec = totalSec;
    if (turnSec) out.turnSec = turnSec;
    if (stats.estimated === true || stats.isEstimated === true) out.estimated = true;
    return Object.keys(out).length > 0 ? out : null;
  }

  /** Acumulador inicial de consumo por llamadas al modelo (compartido por AgentRuntime e historial). */
  function createUsageAccumulator() {
    return {
      modelCalls: 0,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      estimated: false
    };
  }

  /**
   * Suma a `usage` los tokens de una llamada al modelo. `promptTokens` ya incluye los de caché.
   * Con `assumeEstimated: true` (paso vivo en AgentRuntime), una llamada sin `isEstimated: false`
   * marca el total como estimado; en el historial solo lo marca un `estimated`/`isEstimated` explícito.
   */
  function addStepUsage(usage, stats, { assumeEstimated = false } = {}) {
    usage.modelCalls += 1;
    if (!stats || typeof stats !== 'object') {
      usage.estimated = true;
      return usage;
    }
    usage.promptTokens += positiveInt(stats.promptTokens);
    const stepCompletion = positiveInt(stats.completionTokens);
    const stepTokens = positiveInt(stats.tokens);
    usage.completionTokens += stepCompletion || stepTokens;
    if ('tokens' in usage) usage.tokens += stepTokens || stepCompletion;
    usage.cachedTokens += positiveInt(stats.cachedTokens);
    const stepReasoning = positiveInt(stats.reasoningTokens);
    usage.reasoningTokens += stepReasoning;
    if ('reasoningEstimated' in usage && stats.reasoningEstimated === true && stepReasoning > 0) {
      usage.reasoningEstimated = true;
    }
    const isEst = assumeEstimated
      ? (stats.isEstimated !== false && stats.estimated !== false)
      : (stats.estimated === true || stats.isEstimated === true);
    if (isEst) usage.estimated = true;
    return usage;
  }

  /**
   * Resume las métricas `stats` guardadas en una secuencia de mensajes `assistant` (un turno
   * completo o todo el historial). Devuelve `null` si ningún mensaje tiene métricas.
   */
  function summarizeHistoryUsage(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return null;
    const summary = { ...createUsageAccumulator(), tokens: 0, reasoningEstimated: false };
    let totalSecSum = 0;
    let turnSecSum = 0;
    let hasTurnSec = false;
    let blockModelSec = 0;
    let blockTurnSec = 0;
    let blockHasTurnSec = false;
    let lastTtftSec = '';
    let lastTokensPerSec = '';

    const flushBlock = () => {
      if (blockHasTurnSec) {
        turnSecSum += blockTurnSec;
        hasTurnSec = true;
      } else if (blockModelSec > 0) {
        turnSecSum += blockModelSec;
      }
      blockModelSec = 0;
      blockTurnSec = 0;
      blockHasTurnSec = false;
    };

    for (const message of messages) {
      if (message?.role === 'user') {
        flushBlock();
        continue;
      }
      if (message?.role !== 'assistant' || !message.stats || typeof message.stats !== 'object') continue;
      const st = message.stats;
      addStepUsage(summary, st);
      // Un turno entero de un agente externo: sus llamadas al modelo no se conocen, así que el total tampoco.
      if (st.agentTurn === true) summary.modelCallsUnknown = true;
      const sec = Number(st.totalSec);
      if (Number.isFinite(sec) && sec > 0) {
        totalSecSum += sec;
        blockModelSec += sec;
      }
      const wall = Number(st.turnSec);
      if (Number.isFinite(wall) && wall > 0) {
        blockTurnSec += wall;
        blockHasTurnSec = true;
      }
      if (st.ttftSec && Number(st.ttftSec) > 0) lastTtftSec = String(st.ttftSec);
      if (st.tokensPerSec && Number(st.tokensPerSec) > 0) lastTokensPerSec = String(st.tokensPerSec);
    }
    flushBlock();

    if (summary.modelCalls === 0) return null;
    if (lastTtftSec) summary.ttftSec = lastTtftSec;
    if (lastTokensPerSec) summary.tokensPerSec = lastTokensPerSec;
    if (totalSecSum > 0) summary.totalSec = totalSecSum.toFixed(2);
    if (hasTurnSec && turnSecSum > 0) summary.turnSec = turnSecSum.toFixed(2);
    return summary;
  }

  /** Normaliza un resumen de consumo tanto de `runs.usage` (snake_case) como de `summarizeHistoryUsage` (camelCase). */
  function normalizeUsageSummary(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const modelCalls = positiveInt(raw.modelCalls ?? raw.model_calls);
    const promptTokens = positiveInt(raw.promptTokens ?? raw.prompt_tokens);
    const completionTokens = positiveInt(raw.completionTokens ?? raw.completion_tokens ?? raw.tokens);
    const cachedTokens = positiveInt(raw.cachedTokens ?? raw.cached_tokens);
    const reasoningTokens = positiveInt(raw.reasoningTokens ?? raw.reasoning_tokens);
    const turnSec = positiveFixed(raw.turnSec ?? raw.turn_sec, 2);
    const totalSec = positiveFixed(raw.totalSec ?? raw.total_sec, 2);
    if (modelCalls === 0 && promptTokens === 0 && completionTokens === 0 && reasoningTokens === 0 && !turnSec && !totalSec) return null;
    return {
      modelCalls,
      promptTokens,
      completionTokens,
      cachedTokens,
      reasoningTokens,
      reasoningEstimated: raw.reasoningEstimated === true && reasoningTokens > 0,
      estimated: raw.estimated === true,
      ...(turnSec ? { turnSec } : {}),
      ...(totalSec ? { totalSec } : {})
    };
  }

  /**
   * Pregunta de ask_user con la que terminó el turno (entre los mensajes tool del final del
   * historial), o null. ask_user cede el turno, así que la generación ya terminó con ella.
   */
  function pendingAskUserQuestion(messages) {
    // Solo cuenta un ask_user que llegó a mostrarse: uno fallido no cede el turno ni tapa una autorización pendiente.
    const shown = message => {
      try { return JSON.parse(message.content)?.status === 'shown_to_user'; } catch (_) { return false; }
    };
    const asked = [];
    for (let i = messages.length - 1; i >= 0 && messages[i].role === 'tool'; i--) {
      if (messages[i].name === 'ask_user' && shown(messages[i])) asked.push(messages[i]);
    }
    if (asked.length === 0) return null;
    const assistant = messages.findLast(message => message.role === 'assistant' && Array.isArray(message.tool_calls));
    const calls = (assistant?.tool_calls || []).filter(call => call.function?.name === 'ask_user');
    const call = calls.find(item => asked.some(message => message.tool_call_id === item.id)) || calls[0];
    try {
      const question = JSON.parse(call?.function?.arguments || '{}').question;
      if (typeof question === 'string' && question.trim()) return question.trim();
    } catch (_) { /* argumentos sin JSON: basta el nombre de la herramienta */ }
    return 'ask_user';
  }

  /**
   * Nombre de la herramienta que quedó pendiente de autorización en el último turno, o null.
   */
  function pendingToolApproval(messages) {
    if (!Array.isArray(messages)) return null;
    for (let i = messages.length - 1; i >= 0 && messages[i].role === 'tool'; i--) {
      try {
        const parsed = JSON.parse(messages[i].content || '{}');
        if (parsed?.awaitingApproval) return messages[i].name || 'tool';
      } catch (_) { /* contenido no json */ }
    }
    return null;
  }

  /**
   * Si el último turno se quedó pausado esperando autorización, retira ese paso incompleto
   * (el assistant con sus llamadas y los mensajes tool correspondientes) para que la reanudación
   * vuelva a invocar al modelo con las nuevas políticas concedidas.
   */
  function prepareConversationForContinuation(messages) {
    if (!pendingToolApproval(messages)) return messages;
    const lastAssistantIdx = messages.findLastIndex(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
    return lastAssistantIdx !== -1 ? messages.slice(0, lastAssistantIdx) : messages;
  }

  /**
   * Sustituye las respuestas de herramientas pendientes de autorización del último turno por un
   * rechazo explícito del usuario para continuar la conversación sin ejecutarlas.
   */
  function denyPendingToolApproval(messages) {
    if (!Array.isArray(messages) || !pendingToolApproval(messages)) return Array.isArray(messages) ? messages : [];
    const next = messages.slice();
    for (let i = next.length - 1; i >= 0 && next[i]?.role === 'tool'; i--) {
      try {
        if (JSON.parse(next[i].content || '{}')?.awaitingApproval) {
          next[i] = { ...next[i], content: JSON.stringify({ success: false, error: 'Execution denied by the user.' }) };
        }
      } catch (_) { /* texto plano */ }
    }
    return next;
  }

  return {
    extractBaseId,
    hasMatchingToolCall,
    buildToolResultTurn,
    dropOrphanToolMessages,
    removeLastTurn,
    getLastUserPrompt,
    sanitizeTurnBoundaries,
    compactStepStats,
    createUsageAccumulator,
    addStepUsage,
    summarizeHistoryUsage,
    normalizeUsageSummary,
    pendingAskUserQuestion,
    pendingToolApproval,
    prepareConversationForContinuation,
    denyPendingToolApproval
  };
});
