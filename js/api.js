/**
 * Módulo para interactuar con la API compatible de OpenAI, Claude, Gemini, Ollama y OpenRouter (ChatAPI).
 * Actúa como orquestador común de transporte HTTP/SSE delegando las particularidades en los adaptadores (ChatProviders).
 * Compatible con file://, http:// y Node.js.
 */

(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'));
  } else {
    root.ChatAPI = factory(root.ChatUtils, root.ChatI18n);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n) {
  'use strict';

  const { resolveDep } = Utils;

  const { registry } = resolveDep('ChatProviders', './providers.js');
  const TextToolCalls = resolveDep('ChatTextToolCalls', './text-tool-calls.js');

  /** Error que el servidor envía dentro del streaming, después de haber respondido 200. */
  class StreamServerError extends Error {
    constructor(serverMessage) {
      super(`The server reported an error during the response: ${serverMessage}`);
      this.name = 'StreamServerError';
      this.serverMessage = serverMessage;
    }
  }

  function mirrorResponse(payload) {
    const i18n = I18n;
    const guidance = [
      i18n.t('mirror_response_intro'),
      i18n.t('mirror_response_about'),
      i18n.t('mirror_response_profile'),
      i18n.t('mirror_response_webllm'),
      i18n.t('mirror_response_request')
    ].join('\n\n');
    return `${guidance}\n\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
  }

  function getContextManager() {
    return resolveDep('ChatContextManager', './context-manager.js');
  }

  /**
   * Estimación aproximada de tokens para textos, delegada en ChatContextManager.
   */
  function estimateTokens(text, chunkCount) {
    if (!text) return 0;
    const estimated = getContextManager().estimateTextTokens(text);
    return chunkCount > 0 ? Math.max(chunkCount, estimated) : estimated;
  }

  /**
   * Consulta los modelos disponibles en el servidor delegando en el adaptador.
   */
  async function fetchServerModels(rawUrl, apiKey, explicitType) {
    const resolvedApiKey = String(apiKey || '').trim();
    let cleanUrl = (rawUrl || 'http://localhost:1234/v1').trim();
    if (cleanUrl.endsWith('/')) cleanUrl = cleanUrl.slice(0, -1);
    if (cleanUrl.endsWith('/chat/completions')) cleanUrl = cleanUrl.replace(/\/chat\/completions$/, '');

    const adapter = registry.resolve(cleanUrl, explicitType);
    if (adapter.getCapabilities().modelListing === false) {
      return {
        success: false,
        error: 'The configured provider does not support model discovery.'
      };
    }
    if (typeof adapter.listModels === 'function') {
      return adapter.listModels();
    }
    const candidateEndpoints = adapter.getModelEndpoints(cleanUrl);

    let lastError = null;

    for (const endpoint of candidateEndpoints) {
      const headers = { ...adapter.buildModelHeaders(endpoint, resolvedApiKey), Accept: 'application/json' };
      let timeoutId = null;
      try {
        const controller = new AbortController();
        timeoutId = setTimeout(() => controller.abort(), 8000);

        const response = await fetch(endpoint, {
          method: 'GET',
          headers: headers,
          signal: controller.signal
        });

        if (!response.ok) {
          lastError = new Error(`HTTP ${response.status}: ${response.statusText}`);
          continue;
        }

        const data = await response.json();
        const extractedModels = adapter.parseModelsResponse(data);

        if (extractedModels && extractedModels.length > 0) {
          extractedModels.sort((a, b) => a.id.localeCompare(b.id));
          return {
            success: true,
            endpoint: endpoint,
            models: extractedModels,
            count: extractedModels.length,
            raw: data
          };
        }
      } catch (err) {
        lastError = err;
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    }

    return {
      success: false,
      error: lastError ? (lastError.message || String(lastError)) : 'Could not get the model list from the queried endpoints.'
    };
  }

  async function downloadLocalModel(model, onProgress, providerId = 'webllm') {
    const adapter = registry.get(providerId);
    if (typeof adapter.downloadModel !== 'function') {
      throw new Error('The configured provider does not support local model downloads.');
    }
    return adapter.downloadModel(model, onProgress);
  }

  async function deleteLocalModel(model, providerId = 'webllm') {
    const adapter = registry.get(providerId);
    if (typeof adapter.deleteModel !== 'function') {
      throw new Error('The configured provider does not support deleting local models.');
    }
    return adapter.deleteModel(model);
  }

  async function cancelLocalModelOperation(model, providerId = 'webllm') {
    const adapter = registry.get(providerId);
    if (typeof adapter.cancelModelOperation !== 'function') return;
    return adapter.cancelModelOperation(model);
  }

  /**
   * Separa el texto en streaming de los bloques <think>, <thought> o <reasoning> que algunos modelos
   * escriben en la respuesta; un bloque puede abrirse en un trozo y cerrarse en otro. Cada trozo da
   * partes { reasoning, text }, y abrir un bloque da una parte de razonamiento aunque llegue vacía
   * para que la interfaz pase a "pensando". Una etiqueta partida entre dos trozos (`</` + `think>`) se
   * retiene hasta el siguiente; `flush()` entrega lo retenido al terminar el stream.
   */
  function createReasoningTagSplitter() {
    const OPEN_TAGS = ['<think>', '<thought>', '<reasoning>'];
    let openTag = null;
    let pending = '';
    // Caracteres del final de `text` que pueden ser el comienzo de una de las etiquetas `tags`.
    const partialTagLength = (text, tags) => {
      const longest = Math.max(...tags.map(tag => tag.length)) - 1;
      for (let length = Math.min(text.length, longest); length > 0; length--) {
        const tail = text.slice(-length).toLowerCase();
        if (tags.some(tag => tag.startsWith(tail))) return length;
      }
      return 0;
    };
    // Parte sin etiqueta completa: retiene el posible comienzo de etiqueta y entrega el resto si queda algo.
    const pushHolding = (parts, reasoning, text, tags) => {
      const held = partialTagLength(text, tags);
      pending = text.slice(text.length - held);
      if (text.length > held) parts.push({ reasoning, text: text.slice(0, text.length - held) });
    };
    function split(chunk) {
      const parts = [];
      let rest = pending + chunk;
      pending = '';
      while (rest) {
        if (!openTag) {
          const open = rest.match(/<(think|thought|reasoning)>/i);
          if (!open) {
            pushHolding(parts, false, rest, OPEN_TAGS);
            break;
          }
          if (open.index > 0) parts.push({ reasoning: false, text: rest.slice(0, open.index) });
          openTag = open[1].toLowerCase();
          parts.push({ reasoning: true, text: '' });
          rest = rest.slice(open.index + open[0].length);
        } else {
          const close = rest.match(new RegExp(`</${openTag}>`, 'i'));
          if (!close) {
            pushHolding(parts, true, rest, [`</${openTag}>`]);
            break;
          }
          if (close.index > 0) parts.push({ reasoning: true, text: rest.slice(0, close.index) });
          openTag = null;
          rest = rest.slice(close.index + close[0].length);
        }
      }
      return parts;
    }
    split.flush = () => {
      const held = pending;
      pending = '';
      return held ? [{ reasoning: Boolean(openTag), text: held }] : [];
    };
    return split;
  }

  async function readServerError(response) {
    try {
      const rawError = await response.text();
      try {
        const errorJson = JSON.parse(rawError);
        return (errorJson && (errorJson.error?.message || errorJson.message || errorJson.error)) || rawError;
      } catch (jsonErr) {
        return rawError;
      }
    } catch (readErr) {
      return response.statusText;
    }
  }

  // Respuestas HTTP con las que el modelo no está disponible: clave rechazada, modelo o URL que no existe, plazo,
  // límite de peticiones y, aparte, cualquier 5xx del proveedor. Un 400 (petición rechazada) no cuenta: con otro
  // modelo fallaría igual.
  const MODEL_UNAVAILABLE_HTTP_STATUSES = new Set([401, 403, 404, 408, 429]);
  // Tipo de error que el runner entrega con zerochat/run/result (error_kind) para un turno que no llegó al modelo.
  const MODEL_UNAVAILABLE = 'model_unavailable';

  /** Marca el error como un fallo de conexión con el modelo (error.modelUnavailable), que permite pasar al perfil de respaldo. */
  function markModelUnavailable(error) {
    error.modelUnavailable = true;
    return error;
  }

  /** POST de la petición: un fallo de red (no una cancelación) es un fallo de conexión con el modelo. */
  async function postStream(endpoint, headers, payload, signal) {
    try {
      return await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload), signal });
    } catch (error) {
      throw error?.name === 'AbortError' ? error : markModelUnavailable(error);
    }
  }

  /**
   * Envía la petición de streaming. Si el servidor rechaza un parámetro, el adaptador lo retira del
   * payload (o, con el razonamiento, lo cambia al nivel admitido más cercano) y se repite una vez;
   * devuelve { response, recoveredReason, adjustedReasoningEffort } o lanza el error HTTP.
   */
  async function fetchStreamResponse({ adapter, endpoint, headers, payload, signal, onProgress, onLog }) {
    let response = adapter.createStreamResponse
      ? await adapter.createStreamResponse({ payload, signal, onProgress })
      : await postStream(endpoint, headers, payload, signal);
    let recoveredReason = '';
    let adjustedReasoningEffort = '';

    if (!response.ok) {
      const serverErrorMsg = await readServerError(response);

      const recovery = adapter.handleHttpError(response.status, serverErrorMsg, payload);
      if (recovery && recovery.retry) {
        recoveredReason = recovery.reason || '';
        adjustedReasoningEffort = recovery.reasoningEffort || '';
        if (onLog) {
          const retryWith = adjustedReasoningEffort ? ` with reasoning "${adjustedReasoningEffort}"` : '';
          onLog({
            type: 'warning',
            text: `HTTP ${response.status}: the server rejected a parameter (${recoveredReason || 'incompatible parameter'}): ${String(serverErrorMsg || '').slice(0, 300)}. Retrying${retryWith}...`
          });
        }
        response = await postStream(endpoint, headers, payload, signal);
      }

      if (!response.ok) {
        // Tras el reintento manda el error de la segunda respuesta, no el de la primera.
        const finalErrorMsg = recovery?.retry ? await readServerError(response) : serverErrorMsg;
        let errorMessage = finalErrorMsg || `HTTP error ${response.status}: ${response.statusText}`;
        if (response.status === 401) {
          errorMessage = 'Invalid or unauthorized API key (401). Check the API key in Settings.';
        } else if (response.status === 404) {
          errorMessage = `Endpoint not found (404). Check the server URL: ${endpoint}`;
        }
        if (onLog) {
          onLog({ type: 'error', text: errorMessage });
          onLog({ type: 'raw', subtype: 'incoming', text: `<<< INCOMING HTTP ${response.status} ${response.statusText}\n${finalErrorMsg || errorMessage}` });
        }
        const error = Object.assign(new Error(errorMessage), { status: response.status });
        throw MODEL_UNAVAILABLE_HTTP_STATUSES.has(response.status) || response.status >= 500 ? markModelUnavailable(error) : error;
      }
    }

    if (!response.body) {
      throw new Error('The server response does not support streaming.');
    }
    return { response, recoveredReason, adjustedReasoningEffort };
  }

  /**
   * Líneas no vacías del cuerpo SSE, sin comentarios ":"; cada línea recibida se registra en bruto. La
   * última línea cuenta aunque el servidor cierre sin su salto de línea.
   */
  async function* readSseLines(reader, onLog) {
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    function* completeLines(lines) {
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        onLog?.({ type: 'raw', subtype: 'incoming', text: rawLine });
        if (!line.startsWith(':')) yield line;
      }
    }
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      yield* completeLines(lines);
    }
    yield* completeLines((buffer + decoder.decode()).split('\n'));
  }

  const callSignature = call => call.thought_signature || call.extra_content?.google?.thought_signature || '';

  /** Fusiona `extra_content` sin perder la firma de Gemini que trajo un delta anterior. */
  function mergeExtraContent(previous, next) {
    if (!previous) return next;
    const merged = { ...previous, ...next };
    if (previous.google || next.google) {
      merged.google = { ...previous.google, ...next.google };
      const signature = next.google?.thought_signature || previous.google?.thought_signature;
      if (signature) merged.google.thought_signature = signature;
    }
    return merged;
  }

  /** Acumula en `calls` (por índice) un delta de llamada a herramienta y devuelve la llamada. */
  function mergeToolCallDelta(calls, delta, thoughtSignature) {
    let idx = delta.index ?? 0;
    // Gemini (compatibilidad OpenAI) envía cada llamada paralela completa y sin `index`: el delta es de
    // la llamada con su id o, si es un id nuevo, de otra llamada.
    if (delta.index === undefined && delta.id && calls[idx] && calls[idx].id !== delta.id) {
      const existing = Object.keys(calls).find(key => calls[key].id === delta.id);
      idx = existing ?? Object.keys(calls).length;
    }
    if (!calls[idx]) {
      calls[idx] = {
        id: delta.id || `call_${Date.now()}_${idx}`,
        type: 'function',
        function: { name: delta.function?.name || '', arguments: '' }
      };
    }
    const call = calls[idx];
    if (delta.id) call.id = delta.id;
    if (delta.function?.name) call.function.name = delta.function.name;
    if (delta.function?.arguments) call.function.arguments += delta.function.arguments;
    if (delta.thought_signature) call.thought_signature = delta.thought_signature;
    if (delta.extra_content) call.extra_content = mergeExtraContent(call.extra_content, delta.extra_content);
    if (delta.provider_specific_fields) call.provider_specific_fields = delta.provider_specific_fields;
    if (thoughtSignature && !call.thought_signature) call.thought_signature = thoughtSignature;
    return call;
  }

  function streamResult({
    accumulatedText = '',
    accumulatedReasoning = '',
    reasoningReplay = null,
    stats = null,
    toolCalls = null,
    truncated = false,
    recoveredReason = '',
    adjustedReasoningEffort = ''
  } = {}) {
    return { accumulatedText, accumulatedReasoning, reasoningReplay, stats, toolCalls, truncated, recoveredReason, adjustedReasoningEffort };
  }

  function createStreamAccumulator({
    adapter,
    toolsList = [],
    onChunk,
    onReasoningChunk,
    onGenerationStatus,
    onToolCallDelta,
    onLog
  }) {
    let accumulatedText = '';
    let accumulatedReasoning = '';
    let replayReasoning = '';
    let replayReasoningField = '';
    let replaySignature = null;
    let truncated = false;
    let recoveredReason = '';
    let adjustedReasoningEffort = '';
    let accumulatedToolCalls = {};
    // Firma de Gemini del paso, aunque llegue en un chunk sin llamadas: va en la primera llamada del lote.
    let stepSignature = '';
    let chunkCount = 0;
    const splitReasoningTags = createReasoningTagSplitter();
    let serverCachedTokens = 0;
    let serverCacheCreationTokens = 0;
    let serverPromptTokens = 0;
    let serverCompletionTokens = 0;
    let serverTotalTokens = 0;
    let serverReasoningTokens = 0;
    const requestStartTime = performance.now();
    let firstTokenTime = null;
    let generationStatus = { phase: '', percent: null, detail: '' };

    function publishGenerationStatus(update = {}) {
      const next = { ...generationStatus, ...update };
      if (next.phase === generationStatus.phase && next.percent === generationStatus.percent && next.detail === generationStatus.detail) return;
      generationStatus = next;
      onGenerationStatus?.(next);
    }
    publishGenerationStatus({ phase: 'connecting' });

    function resolveReasoningMetrics() {
      if (serverReasoningTokens > 0) {
        return { reasoningTokens: serverReasoningTokens, reasoningEstimated: false };
      }
      if (accumulatedReasoning) {
        return { reasoningTokens: estimateTokens(accumulatedReasoning, 0), reasoningEstimated: true };
      }
      return { reasoningTokens: 0, reasoningEstimated: false };
    }

    function getStats() {
      const now = performance.now();
      const totalElapsedSec = ((now - requestStartTime) / 1000).toFixed(2);
      const isEstimated = serverCompletionTokens <= 0;
      const tokens = serverCompletionTokens > 0
        ? serverCompletionTokens
        : estimateTokens(accumulatedText + accumulatedReasoning, chunkCount);
      const { reasoningTokens, reasoningEstimated } = resolveReasoningMetrics();

      if (firstTokenTime) {
        const ttftSec = ((firstTokenTime - requestStartTime) / 1000).toFixed(2);
        const generationElapsedMs = Math.max(now - firstTokenTime, 10);
        const generationElapsedSec = generationElapsedMs / 1000;
        const tokensPerSec = tokens > 0 ? (tokens / generationElapsedSec).toFixed(1) : '0.0';

        return {
          ttftSec,
          generationSec: generationElapsedSec.toFixed(2),
          totalSec: totalElapsedSec,
          tokens,
          tokensPerSec,
          cachedTokens: serverCachedTokens,
          cacheCreationTokens: serverCacheCreationTokens,
          promptTokens: serverPromptTokens,
          completionTokens: serverCompletionTokens,
          totalTokens: serverTotalTokens,
          reasoningTokens,
          reasoningEstimated,
          isEstimated
        };
      }
      return {
        ttftSec: totalElapsedSec,
        generationSec: '0.00',
        totalSec: totalElapsedSec,
        tokens,
        tokensPerSec: '0.0',
        cachedTokens: serverCachedTokens,
        cacheCreationTokens: serverCacheCreationTokens,
        promptTokens: serverPromptTokens,
        completionTokens: serverCompletionTokens,
        totalTokens: serverTotalTokens,
        reasoningTokens,
        reasoningEstimated,
        isEstimated
      };
    }

    const parsesTextToolCalls = toolsList.length > 0;
    let textToolCalls = null;
    let lastVisibleText = '';

    function emitText(piece) {
      accumulatedText += piece;
      chunkCount++;
      if (!onChunk) return;
      if (!parsesTextToolCalls) {
        onChunk(accumulatedText, piece, getStats());
        return;
      }
      const previousVisible = lastVisibleText;
      lastVisibleText = TextToolCalls.visibleText(accumulatedText);
      if (lastVisibleText === previousVisible) return;
      onChunk(lastVisibleText, lastVisibleText.startsWith(previousVisible) ? lastVisibleText.slice(previousVisible.length) : lastVisibleText, getStats());
    }

    function emitReasoning(piece) {
      publishGenerationStatus({ phase: 'thinking', percent: null, detail: '' });
      if (!piece) return;
      accumulatedReasoning += piece;
      if (onReasoningChunk) {
        onReasoningChunk(piece, accumulatedReasoning);
      } else if (onLog) {
        onLog({ type: 'thinking', text: piece });
      }
    }

    /** Entrega las partes del separador de etiquetas: el razonamiento a su canal y el texto visible a la respuesta. */
    function emitSplitParts(parts) {
      for (const part of parts) {
        if (part.reasoning) {
          emitReasoning(part.text);
        } else {
          publishGenerationStatus({ phase: 'generating', percent: null, detail: '' });
          emitText(part.text);
        }
      }
    }

    function getReasoningReplay() {
      if (!replayReasoningField || !replayReasoning) return null;
      const replay = { field: replayReasoningField, text: replayReasoning };
      if (replaySignature !== null) replay.signature = replaySignature;
      return replay;
    }

    function getFinalToolCalls() {
      const callIndices = Object.keys(accumulatedToolCalls);
      if (callIndices.length > 0) {
        const calls = callIndices.map(idx => accumulatedToolCalls[idx]);
        if (stepSignature && !calls.some(callSignature)) calls[0].thought_signature = stepSignature;
        return calls;
      }
      if (parsesTextToolCalls) {
        if (textToolCalls) return textToolCalls;
        const extracted = TextToolCalls.extractToolCalls(accumulatedText);
        if (extracted.toolCalls) {
          accumulatedText = extracted.text;
          textToolCalls = extracted.toolCalls;
          if (onLog) onLog({ type: 'info', text: `Tool calls extracted from the text: ${textToolCalls.map(call => call.function.name).join(', ')}` });
        } else {
          const visible = TextToolCalls.visibleText(accumulatedText).trim();
          if (visible !== accumulatedText.trim() && onLog) {
            onLog({ type: 'warning', text: 'Invalid <tool_call> block removed from the response.' });
          }
          accumulatedText = visible;
        }
        return textToolCalls;
      }
      return null;
    }

    function buildResult() {
      emitSplitParts(splitReasoningTags.flush());
      const toolCalls = getFinalToolCalls();
      return streamResult({
        accumulatedText,
        accumulatedReasoning,
        reasoningReplay: getReasoningReplay(),
        stats: getStats(),
        toolCalls,
        truncated,
        recoveredReason,
        adjustedReasoningEffort
      });
    }

    function applyChunk(parsed) {
      const chunkData = adapter.parseStreamChunk(parsed, { firstTokenTime, accumulatedReasoning, accumulatedText });
      if (chunkData.thoughtSignature && !stepSignature) stepSignature = chunkData.thoughtSignature;

      if (chunkData.cachedTokens > 0) serverCachedTokens = chunkData.cachedTokens;
      if (chunkData.cacheCreationTokens > 0) serverCacheCreationTokens = chunkData.cacheCreationTokens;
      if (typeof chunkData.reasoningSignature === 'string') replaySignature = (replaySignature || '') + chunkData.reasoningSignature;
      if (chunkData.truncatedBy && !truncated) {
        truncated = true;
        onLog?.({ type: 'warning', text: `The server cut the response at the output token limit (${chunkData.truncatedBy}).` });
      }

      if (chunkData.reasoningChunk) {
        if (!firstTokenTime) firstTokenTime = performance.now();
        if (chunkData.reasoningField) {
          replayReasoningField = chunkData.reasoningField;
          replayReasoning += chunkData.reasoningChunk;
        }
        emitReasoning(chunkData.reasoningChunk);
      }

      if (chunkData.textChunk) {
        if (!firstTokenTime) firstTokenTime = performance.now();
        emitSplitParts(splitReasoningTags(chunkData.textChunk));
      }

      if (chunkData.toolCallDeltas && chunkData.toolCallDeltas.length > 0) {
        if (!firstTokenTime) firstTokenTime = performance.now();
        for (const delta of chunkData.toolCallDeltas) {
          const call = mergeToolCallDelta(accumulatedToolCalls, delta, chunkData.thoughtSignature);
          if (onToolCallDelta) onToolCallDelta(call);
        }
      }

      const streamUsage = chunkData.usage || parsed.usage;
      if (streamUsage) {
        const pTokens = streamUsage.prompt_tokens ?? streamUsage.input_tokens ?? streamUsage.prompt_eval_count ?? 0;
        const cTokens = streamUsage.completion_tokens ?? streamUsage.output_tokens ?? streamUsage.eval_count ?? 0;
        const rTokens = streamUsage.completion_tokens_details?.reasoning_tokens ?? streamUsage.reasoning_tokens ?? 0;

        if (pTokens > 0) serverPromptTokens = pTokens;
        if (cTokens > 0) serverCompletionTokens = cTokens;
        if (rTokens > 0) serverReasoningTokens = rTokens;

        if (streamUsage.total_tokens && streamUsage.total_tokens > 0) {
          serverTotalTokens = Math.max(streamUsage.total_tokens, (serverPromptTokens + serverCompletionTokens));
        } else if (serverPromptTokens > 0 || serverCompletionTokens > 0) {
          serverTotalTokens = serverPromptTokens + serverCompletionTokens;
        }

        if (onLog) {
          const { reasoningTokens, reasoningEstimated } = resolveReasoningMetrics();
          const reasoningLog = reasoningTokens > 0 ? ` (Reasoning: ${Utils.formatEstimatedCount(reasoningTokens, reasoningEstimated, String)})` : '';
          const cacheLog = serverCachedTokens > 0 ? ` (⚡ Cache: ${serverCachedTokens} tok)` : '';
          onLog({
            type: 'stats',
            text: `Token usage: Prompt=${serverPromptTokens}, Completion=${serverCompletionTokens}, Total=${serverTotalTokens}${reasoningLog}${cacheLog}`
          });
        }
      }

      return chunkData.error || '';
    }

    return {
      publishGenerationStatus,
      setRecovery(reason, reasoningEffort) {
        recoveredReason = reason;
        adjustedReasoningEffort = reasoningEffort;
      },
      applyChunk,
      buildResult
    };
  }

  /**
   * Orquestador común de streaming HTTP/SSE. Devuelve { accumulatedText, accumulatedReasoning,
   * reasoningReplay, stats, toolCalls, truncated, recoveredReason, adjustedReasoningEffort }, también al cancelar (con lo recibido hasta entonces); un
   * error se entrega a onError y devuelve null.
   */
  async function streamChatCompletion(params) {
    const {
      apiUrl,
      apiType,
      apiKey,
      model,
      messages,
      temperature = 0.7,
      reasoningEffort = 'medium',
      toolChoice = 'auto',
      signal,
      onBeforeRequest,
      onChunk,
      onReasoningChunk,
      onGenerationStatus,
      onToolCallDelta,
      onLog,
      onError
    } = params;

    const effectiveApiKey = String(apiKey || '').trim();

    const adapter = registry.resolve(apiUrl, apiType);
    const endpoint = adapter.normalizeEndpoint(apiUrl);
    const detectedType = adapter.id;
    const headers = adapter.buildHeaders(effectiveApiKey);

    const toolsList = params.tools || [];
    const payload = adapter.buildPayload({
      model,
      messages,
      temperature,
      reasoningEffort,
      toolsList,
      toolChoice: toolChoice || 'auto'
    });

    if (onBeforeRequest) {
      try {
        const debugResult = await onBeforeRequest({ endpoint, headers, payload });
        if (debugResult && debugResult.cancel) {
          onLog?.({ type: 'info', text: 'Request cancelled by the user in the message debugger.' });
          onError?.(new Error('Request cancelled in the message debugger.'));
          return null;
        }
        if (debugResult && debugResult.modifiedPayload) {
          Object.keys(payload).forEach(k => delete payload[k]);
          Object.assign(payload, debugResult.modifiedPayload);
        }
      } catch (err) {
        console.warn('[ChatAPI] onBeforeRequest failed:', err);
      }
    }

    if (signal?.aborted) {
      return streamResult();
    }

    if (adapter.getCapabilities().serverOnly) throw new Error(I18n.t('profile_server_only_browser_unsupported'));

    if (detectedType === 'mirror') {
      const accumulatedText = mirrorResponse(payload);
      const stats = {
        ttftSec: '0.00', generationSec: '0.00', totalSec: '0.00',
        tokens: estimateTokens(accumulatedText, 1), tokensPerSec: '0.0',
        cachedTokens: 0, cacheCreationTokens: 0, promptTokens: 0,
        completionTokens: 0, totalTokens: 0, reasoningTokens: 0, isEstimated: true
      };
      if (onLog) {
        onLog({ type: 'network', text: `MIRROR POST ${endpoint} [OPENAI] | The request was not sent.` });
        onLog({ type: 'raw', subtype: 'outgoing', text: `>>> MIRROR POST ${endpoint}\n${accumulatedText}` });
      }
      if (onChunk) onChunk(accumulatedText, accumulatedText, stats);
      return streamResult({ accumulatedText, stats });
    }

    if (onLog) {
      onLog({
        type: 'network',
        text: `POST ${endpoint} [${detectedType.toUpperCase()}] | Model: ${model || '(none)'} | Reasoning: ${reasoningEffort || 'off'} | Temp: ${payload.temperature ?? '-'}`
      });
      onLog({
        type: 'raw',
        subtype: 'outgoing',
        text: `>>> OUTGOING POST ${endpoint}\n${JSON.stringify(payload, null, 2)}`
      });
    }

    const accumulator = createStreamAccumulator({
      adapter,
      toolsList,
      onChunk,
      onReasoningChunk,
      onGenerationStatus,
      onToolCallDelta,
      onLog
    });

    try {
      const { response, recoveredReason, adjustedReasoningEffort } = await fetchStreamResponse({
        adapter, endpoint, headers, payload, signal, onLog,
        onProgress: progress => {
          accumulator.publishGenerationStatus(progress);
          onLog?.({ type: 'info', text: `${adapter.label || adapter.id}: ${String(progress?.detail || progress?.phase || 'preparing')}` });
        }
      });
      accumulator.setRecovery(recoveredReason, adjustedReasoningEffort);

      const reader = response.body.getReader();
      for await (const line of readSseLines(reader, onLog)) {
        // El espacio tras «data:» es opcional en SSE.
        if (!line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();

        if (dataStr === '[DONE]') {
          const result = accumulator.buildResult();
          if (onLog) {
            const { stats } = result;
            const cacheInfo = stats.cachedTokens > 0 ? ` | ⚡ Cache: ${stats.cachedTokens} tok` : '';
            onLog({
              type: 'stats',
              text: `Streaming finished [DONE] | Total: ${stats.tokens} tokens | ${stats.tokensPerSec} t/s | TTFT: ${stats.ttftSec}s${cacheInfo}`
            });
          }
          return result;
        }

        let streamFailure = '';
        try {
          streamFailure = accumulator.applyChunk(JSON.parse(dataStr));
        } catch (jsonErr) {
          console.warn('[ChatAPI] Ignored unreadable stream chunk:', jsonErr);
          if (onLog) onLog({ type: 'warning', text: `Ignored unreadable stream chunk: ${jsonErr?.message || String(jsonErr)}` });
        }
        if (streamFailure) {
          reader.cancel().catch(() => { /* el stream ya falló: se informa del error del servidor, no del cierre */ });
          throw new StreamServerError(streamFailure);
        }
      }

      return accumulator.buildResult();
    } catch (err) {
      if (err.name === 'AbortError') {
        return accumulator.buildResult();
      }
      console.error('[ChatAPI] streamChatCompletion failed:', err);
      onError?.(err);
      return null;
    }
  }

  /**
   * Obtiene las capacidades del proveedor resuelto para una URL o tipo de API.
   */
  function getProviderCapabilities(rawUrl, explicitType, model) {
    return registry.getCapabilities(rawUrl, model, explicitType);
  }

  /**
   * Diagnostica el endpoint del proveedor y analiza sus capacidades declaradas, inferidas y comprobadas.
   */
  async function inspectProvider(config = {}, options = {}) {
    const { apiUrl, apiType, apiKey, model } = config;
    return registry.inspect(apiUrl, String(apiKey || '').trim(), model, apiType, options);
  }

  return {
    fetchServerModels,
    downloadLocalModel,
    deleteLocalModel,
    cancelLocalModelOperation,
    streamChatCompletion,
    createReasoningTagSplitter,
    getProviderCapabilities,
    inspectProvider,
    MODEL_UNAVAILABLE,
    registry
  };
});
