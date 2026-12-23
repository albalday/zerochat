/**
 * Módulo de Gestión Inteligente del Contexto (ChatContextManager) para ZeroChat.
 * Gestiona el presupuesto de tokens,
 * ventana deslizante segura con preservación de pares agénticos, control de resultados de herramientas
 * y sistema de compresión/resumen estructurado del historial.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'));
  } else {
    root.ChatContextManager = factory(root.ChatUtils);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  // ==========================================================================
  // 1. Presupuestos y Ventanas de Contexto
  // ==========================================================================

  const getUpdatePlanMeta = () => Utils.resolveDep('ChatBuiltinUpdatePlanTool', './tools/builtin/update-plan.tool.js').metadata;

  // Respaldo prudente cuando el proveedor no publica el límite de contexto del modelo.
  const DEFAULT_CONTEXT_LIMIT = 128000;
  // Presupuesto de entrada: el contexto menos la salida reservada y un margen de seguridad, con un mínimo.
  const RESERVED_OUTPUT_TOKENS = 4096;
  const SAFETY_MARGIN_RATIO = 0.10;
  const MIN_INPUT_BUDGET = 1024;

  const resolveTotalLimit = options => options?.totalContextLimit || DEFAULT_CONTEXT_LIMIT;

  /**
   * Calcula el presupuesto de entrada disponible deduciendo salida máxima y margen de seguridad.
   */
  function calculateInputBudget(options = {}) {
    const totalLimit = resolveTotalLimit(options);
    const safetyMargin = Math.ceil(totalLimit * SAFETY_MARGIN_RATIO);
    return Math.max(MIN_INPUT_BUDGET, totalLimit - RESERVED_OUTPUT_TOKENS - safetyMargin);
  }

  // ==========================================================================
  // 2. Abstracción de Estimación de Tokens (Token Estimator)
  // ==========================================================================

  // Caracteres por token que asume el estimador para código o JSON y para texto.
  const CODE_CHARS_PER_TOKEN = 2.9;
  const TEXT_CHARS_PER_TOKEN = 3.6;
  // Tokens por imagen: el peor caso medido con un modelo local multimodal (llama.cpp reescala toda imagen grande a unos
  // 4150; una pequeña cuesta ~1100). Un tamaño medio dejaría el contexto corto con capturas grandes.
  const IMAGE_TOKENS = 4200;
  const REASONING_FIELDS = ['reasoning_content', 'reasoning', 'thinking'];

  const { serializeContent } = Utils;

  /**
   * Extrae `{ name, argsText }` de un `tool_call`: los argumentos tal como llegaron o, con `canonical`, en el texto
   * canónico que también usa el control de bucles (Utils.canonicalToolArguments).
   */
  function readToolCallSpec(tc, { canonical = false } = {}) {
    const name = tc?.function?.name || tc?.name || 'tool';
    const rawArgs = tc?.function?.arguments ?? tc?.arguments;
    if (canonical) return { name, argsText: Utils.canonicalToolArguments(rawArgs) };
    if (typeof rawArgs === 'string') return { name, argsText: rawArgs };
    let argsText = '';
    if (rawArgs && typeof rawArgs === 'object') {
      try { argsText = JSON.stringify(rawArgs); } catch (_) { argsText = ''; }
    }
    return { name, argsText };
  }

  /**
   * Estimador genérico y tolerante para cadenas de texto.
   * Aplica coeficientes según naturaleza del contenido (texto vs código/JSON).
   */
  function estimateTextTokens(text = '') {
    if (!text || typeof text !== 'string') return 0;

    // Código o JSON (densidad de caracteres de puntuación alta)
    const isCodeOrJson = text.includes('{') || text.includes('function') || text.includes('const ') || text.includes('```');
    const ratio = isCodeOrJson ? CODE_CHARS_PER_TOKEN : TEXT_CHARS_PER_TOKEN;

    return Math.max(1, Math.ceil(text.length / ratio));
  }

  /**
   * Estima los tokens de un único mensaje (incluyendo multimodales, tool_calls, tool results,
   * imágenes adjuntas antes de convertirse en image_url, commandNotes y reasoningReplay).
   */
  function estimateMessageTokens(message) {
    if (!message || typeof message !== 'object') return 0;

    let tokens = 4; // Overhead por mensaje (role, estructura)

    // Contenido textual o array multimodal
    if (typeof message.content === 'string') {
      tokens += estimateTextTokens(message.content);
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (!part) continue;
        if (part.type === 'text' && part.text) {
          tokens += estimateTextTokens(part.text);
        } else if (part.type === 'image_url' || part.type === 'image') {
          tokens += IMAGE_TOKENS;
        }
      }
    }

    // Imágenes adjuntas en el historial antes de expandirse a bloques image_url (user y tool)
    if (Array.isArray(message.images) && message.images.length > 0 && !Array.isArray(message.content)) {
      for (const img of message.images) {
        if (img && img.dataUrl) tokens += IMAGE_TOKENS;
      }
    }

    // Notas internas de comandos en segundo plano terminados
    if (typeof message.commandNotes === 'string' && message.commandNotes) {
      tokens += estimateTextTokens(message.commandNotes);
    }

    // Razonamiento reenviado dentro del turno en curso (buildEffectiveMessages o workingMessages)
    let hasInlineReasoning = false;
    for (const field of REASONING_FIELDS) {
      if (typeof message[field] === 'string' && message[field]) {
        tokens += estimateTextTokens(message[field]);
        hasInlineReasoning = true;
      }
    }
    if (!hasInlineReasoning && typeof message.reasoningReplay?.text === 'string' && message.reasoningReplay.text) {
      tokens += estimateTextTokens(message.reasoningReplay.text);
    }

    // Tool calls emitidas por el asistente
    if (Array.isArray(message.tool_calls)) {
      for (const tc of message.tool_calls) {
        tokens += 10; // Overhead de tool call
        if (tc) {
          const { name, argsText } = readToolCallSpec(tc);
          tokens += estimateTextTokens(name) + estimateTextTokens(argsText);
        }
      }
    }

    return tokens;
  }

  /**
   * Estima los tokens totales de las definiciones Function Calling enviadas en `payload.tools`.
   */
  function estimateToolDefinitionsTokens(tools = []) {
    if (!Array.isArray(tools) || tools.length === 0) return 0;
    let tokens = 0;
    for (const tool of tools) {
      if (!tool || typeof tool !== 'object') continue;
      tokens += 12; // Overhead por definición
      try {
        tokens += estimateTextTokens(JSON.stringify(tool));
      } catch (_) { /* definición no serializable */ }
    }
    return tokens;
  }

  /**
   * Estima los tokens totales de una lista de mensajes.
   */
  function estimateHistoryTokens(messages = []) {
    if (!Array.isArray(messages)) return 0;
    return messages.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
  }

  // ==========================================================================
  // 3. Control y Poda de Resultados de Herramientas (Tool Results)
  // ==========================================================================

  const DEFAULT_MAX_ACTIVE_TOOL_CHARS = 64000;      // Red de seguridad del turno en curso (por encima de los 60.000 de web, MCP y read_file)
  const DEFAULT_MAX_HISTORICAL_TOOL_CHARS = 4000;   // Poda para herramientas de turnos pasados ya cerrados
  const ACTIVE_BATCH_BUDGET_RATIO = 0.30;           // Fracción máxima de inputBudget para la suma de resultados tool de un mismo paso
  const ACTIVE_RECENT_BUDGET_RATIO = 0.45;          // Fracción máxima de inputBudget reservada a pasos recientes completos del turno en curso
  const WINDOW_HYSTERESIS_TARGET_RATIO = 0.65;      // Objetivo de histéresis al recortar el turno en curso para preservar la caché KV varios pasos
  const CHARS_PER_TOKEN_ESTIMATE = 3;               // Relación conservadora caracteres/token para convertir presupuestos
  const EXCLUDED_STEPS_NOTE_MAX_CHARS = 4000;       // Tope de la nota sintética determinista que resume las llamadas excluidas del turno activo
  // La nota lleva argumentos JSON: se reserva lo que el estimador cuenta para una nota del tope con su separador.
  const EXCLUDED_STEPS_NOTE_RESERVE_TOKENS = Math.ceil((EXCLUDED_STEPS_NOTE_MAX_CHARS + 2) / CODE_CHARS_PER_TOKEN);
  const EXCLUDED_CALL_ARG_MAX_CHARS = 160;          // Tope por argumento canónico en la nota sintética de pasos excluidos

  /**
   * Reparte un presupuesto total de caracteres entre varios elementos: los que caben en la cuota
   * inicial se conservan íntegros y su sobrante se redistribuye equitativamente entre los demás.
   */
  function allocateProportionalLimits(lengths, totalBudget, { minShare = 150, maxPerItem = Infinity } = {}) {
    const initialShare = Math.floor(totalBudget / lengths.length);
    let remaining = totalBudget;
    const limits = new Array(lengths.length);
    const oversized = [];

    lengths.forEach((len, idx) => {
      if (len <= initialShare) {
        limits[idx] = len;
        remaining -= len;
      } else {
        oversized.push(idx);
      }
    });

    if (oversized.length > 0) {
      const share = Math.min(maxPerItem, Math.max(minShare, Math.floor(remaining / oversized.length)));
      for (const idx of oversized) limits[idx] = share;
    }

    return { limits, hasOversized: oversized.length > 0 };
  }

  /**
   * Construye una nota sintética determinista (sin llamar al modelo) que lista las llamadas a herramientas
   * de los pasos del turno en curso excluidos por la ventana deslizante, para que el modelo no repita lecturas ya hechas.
   */
  function buildExcludedStepsNote(excludedActiveBlocks) {
    const entries = [];
    for (const block of excludedActiveBlocks) {
      const assistant = block[0];
      if (!assistant || assistant.role !== 'assistant' || !Array.isArray(assistant.tool_calls)) continue;
      for (const tc of assistant.tool_calls) {
        const { name, argsText: rawArgs } = readToolCallSpec(tc, { canonical: true });
        const argsText = rawArgs.length > EXCLUDED_CALL_ARG_MAX_CHARS
          ? `${rawArgs.slice(0, EXCLUDED_CALL_ARG_MAX_CHARS)}…`
          : rawArgs;
        entries.push(argsText && argsText !== '{}' ? `- ${name}(${argsText})` : `- ${name}()`);
      }
    }
    if (entries.length === 0) return null;

    const header = `[Earlier tool calls in this turn omitted from context (${excludedActiveBlocks.length} steps, ${entries.length} calls) to stay within the context window — do not repeat them unless needed]:\n`;
    const full = header + entries.join('\n');
    if (full.length <= EXCLUDED_STEPS_NOTE_MAX_CHARS) return full;

    // Conservar las llamadas más recientes que quepan (las que el modelo más probablemente repetiría), con el aviso de
    // las más antiguas omitidas delante de ellas: la nota mide `used` más ese aviso.
    const omittedNotice = omitted => `[... ${omitted} earlier tool call(s) omitted from this summary due to size limit ...]`;
    let used = header.length;
    let first = entries.length;
    while (first > 1) {
      const next = used + 1 + entries[first - 1].length;
      if (next + omittedNotice(first - 1).length > EXCLUDED_STEPS_NOTE_MAX_CHARS) break;
      used = next;
      first--;
    }
    return `${header}${[omittedNotice(first), ...entries.slice(first)].join('\n')}`;
  }

  /**
   * Reparte un presupuesto agregado de caracteres entre los mensajes `tool` de un mismo bloque atómico
   * (lote de llamadas paralelas), respetando también el techo individual `maxPerToolChars`.
   * Los resultados cortos se conservan íntegros y su sobrante se reparte entre los más largos.
   */
  function capToolBatchBlock(block, maxPerToolChars, maxBatchChars) {
    const toolEntries = [];
    block.forEach((m, idx) => {
      if (m && m.role === 'tool') toolEntries.push({ idx, text: serializeContent(m.content) });
    });
    if (toolEntries.length === 0) return block;

    const cappedLengths = toolEntries.map(({ text }) => Math.min(text.length, maxPerToolChars));
    const totalAfterIndividual = cappedLengths.reduce((acc, len) => acc + len, 0);

    // Si el lote completo cabe en maxBatchChars (o solo hay una herramienta), basta el techo individual.
    let limits = null;
    if (toolEntries.length > 1 && maxBatchChars && totalAfterIndividual > maxBatchChars) {
      ({ limits } = allocateProportionalLimits(cappedLengths, maxBatchChars, { minShare: 0, maxPerItem: maxPerToolChars }));
    }

    const byIdx = new Map(toolEntries.map((entry, pos) => [entry.idx, { text: entry.text, limit: limits ? limits[pos] : maxPerToolChars }]));
    return block.map((m, idx) => {
      const entry = byIdx.get(idx);
      return entry ? { ...m, content: truncateToolContent(entry.text, entry.limit, m.name) } : m;
    });
  }

  /**
   * Trunca de forma equilibrada una salida multisección (como múltiples fragmentos devueltos por knowledge_read).
   * En lugar de cortar el 70% central de todo el texto (lo que elimina por completo fragmentos enteros del medio),
   * distribuye el presupuesto proporcionalmente entre las secciones para que cada fragmento conserve su cabecera,
   * contexto y datos numéricos clave. Devuelve null si el reparto no cabe en `maxChars` (muchas secciones cortas:
   * la cuota mínima por sección y sus avisos superarían el tope).
   */
  function truncateMultiSectionToolContent(sections, maxChars, toolName) {
    const separator = '\n\n---\n\n';
    const availableBudget = maxChars - separator.length * (sections.length - 1);
    if (availableBudget <= 0) return null;

    const { limits, hasOversized } = allocateProportionalLimits(sections.map(s => s.length), availableBudget, { minShare: 150 });
    if (!hasOversized) return sections.join(separator);

    const result = sections.map((sec, idx) => (sec.length <= limits[idx]
      ? sec
      : truncateMiddle(sec, limits[idx], omitted => `[... Truncated fragment ${idx + 1}: ${omitted} characters omitted from ${toolName} ...]`)
    )).join(separator);
    return result.length <= maxChars ? result : null;
  }

  /**
   * Conserva hasta el 70 % inicial y el 20 % final del tope, dejando espacio para el aviso de truncado.
   */
  function truncateMiddle(str, maxChars, notice) {
    const separator = '\n\n';
    const maxHead = Math.max(0, Math.floor(maxChars * 0.7));
    const maxTail = Math.max(0, Math.floor(maxChars * 0.2));
    let kept = maxHead + maxTail;
    let marker = notice(str.length - kept);
    // Al recortar más contenido puede crecer el número de dígitos del aviso.
    while (kept + marker.length + 2 * separator.length > maxChars) {
      kept = maxChars - marker.length - 2 * separator.length;
      if (kept <= 0) {
        marker = notice(str.length);
        if (marker.length <= maxChars) return marker;
        const shortMarker = '[... Truncated ...]';
        return shortMarker.length <= maxChars ? shortMarker : '…'.slice(0, maxChars);
      }
      marker = notice(str.length - kept);
    }
    const headLen = Math.ceil(kept * maxHead / (maxHead + maxTail));
    const tailLen = kept - headLen;
    const head = str.slice(0, headLen);
    const tail = tailLen > 0 ? str.slice(-tailLen) : '';
    return [head, marker, tail].join(separator);
  }

  /**
   * Trunca de forma segura el contenido de un resultado de herramienta; una salida en secciones `---` (fragmentos de
   * knowledge_read) reparte el tope entre ellas para no perder fragmentos enteros si el reparto cabe en el tope.
   */
  function truncateToolContent(content, maxChars = DEFAULT_MAX_ACTIVE_TOOL_CHARS, toolName = 'tool') {
    const str = serializeContent(content);
    if (str.length <= maxChars) {
      return str;
    }

    // Si el contenido contiene múltiples secciones separadas por '---' (típico de knowledge_read)
    if (str.includes('\n\n---\n\n')) {
      const sections = str.split('\n\n---\n\n');
      const balanced = sections.length > 1 ? truncateMultiSectionToolContent(sections, maxChars, toolName) : null;
      if (balanced !== null) return balanced;
    }

    return truncateMiddle(str, maxChars, omitted => `[... Truncated by ChatContextManager: ${omitted} characters omitted from the ${toolName} output ...]`);
  }

  /**
   * Compacta y poda los resultados de herramientas de turnos pasados completados.
   */
  function pruneHistoricalToolMessage(m) {
    if (!m || m.role !== 'tool') return m;
    const contentStr = serializeContent(m.content);
    if (contentStr.length <= DEFAULT_MAX_HISTORICAL_TOOL_CHARS) return m;
    return { ...m, content: truncateToolContent(contentStr, DEFAULT_MAX_HISTORICAL_TOOL_CHARS, m.name || 'tool') };
  }

  // ==========================================================================
  // 4. Ventana Deslizante con Preservación de Pares Agénticos (Pair-Safe Sliding Window)
  // ==========================================================================

  // Marca del mensaje user con la evidencia visual de una racha de resultados (ChatEngine); no viaja al proveedor.
  const TOOL_EVIDENCE_FLAG = '_toolEvidence';
  // Marca del mensaje user que no abre turno (la nota de cambio de modelo de AgentRuntime): el turno en curso sigue
  // siendo el del último mensaje de la persona, que no se poda ni queda fuera de la ventana. No viaja al proveedor.
  const TURN_CONTINUATION_FLAG = '_turnContinuation';
  const isTurnStartMessage = m => Boolean(m && m.role === 'user' && !m[TOOL_EVIDENCE_FLAG] && !m[TURN_CONTINUATION_FLAG]);
  const normalizeExtraInputTokens = options => (
    Number.isFinite(options?.extraInputTokens) && options.extraInputTokens > 0
      ? Math.round(options.extraInputTokens)
      : 0
  );
  function stripInternalFlags(message) {
    if (!message[TOOL_EVIDENCE_FLAG] && !message[TURN_CONTINUATION_FLAG]) return message;
    const { [TOOL_EVIDENCE_FLAG]: _evidence, [TURN_CONTINUATION_FLAG]: _continuation, ...rest } = message;
    return rest;
  }

  /**
   * Agrupa los mensajes en bloques atómicos indivisibles para no romper sintaxis de Function Calling.
   * Un bloque puede ser:
   * - Un mensaje regular de usuario, asistente, sistema o un mensaje `tool` huérfano.
   * - Un par asistente (con tool_calls) + sus correspondientes mensajes tool (role: 'tool') y, si la
   *   hay, la evidencia visual de esos resultados.
   */
  function groupIntoAtomicBlocks(messages = []) {
    const blocks = [];
    let i = 0;

    while (i < messages.length) {
      const current = messages[i];

      // Asistente con llamadas a herramientas + sus respuestas tool + su evidencia visual
      if (current.role === 'assistant' && Array.isArray(current.tool_calls) && current.tool_calls.length > 0) {
        const block = [current];
        i++;
        while (i < messages.length && messages[i].role === 'tool') {
          block.push(messages[i]);
          i++;
        }
        if (i < messages.length && messages[i][TOOL_EVIDENCE_FLAG]) {
          block.push(messages[i]);
          i++;
        }
        blocks.push(block);
        continue;
      }

      // Mensaje regular (user, assistant, system) o mensaje tool huérfano en bloque individual
      blocks.push([current]);
      i++;
    }

    return blocks;
  }

  /**
   * Techo de los resultados de herramientas de un bloque del turno en curso: individual (DEFAULT_MAX_ACTIVE_TOOL_CHARS)
   * y agregado por lote, ambos acotados al presupuesto de entrada.
   */
  function createActiveBlockCap(inputBudget) {
    const batchChars = Math.max(
      DEFAULT_MAX_HISTORICAL_TOOL_CHARS,
      Math.floor(inputBudget * ACTIVE_BATCH_BUDGET_RATIO * CHARS_PER_TOKEN_ESTIMATE)
    );
    const perToolChars = Math.min(DEFAULT_MAX_ACTIVE_TOOL_CHARS, batchChars);
    return block => capToolBatchBlock(block, perToolChars, batchChars);
  }

  /** Añade `text` al final del contenido (texto o partes multimodales) de una copia de `message`. */
  function appendTextToMessage(message, text) {
    if (Array.isArray(message.content)) return { ...message, content: [...message.content, { type: 'text', text }] };
    return { ...message, content: message.content ? `${message.content}\n\n${text}` : text };
  }

  /** Adjunta una nota textual al primer mensaje de un bloque atómico. */
  const appendNoteToBlock = (block, note) => [appendTextToMessage(block[0], note), ...block.slice(1)];

  /**
   * Poda los pasos del turno en curso (`blocks` desde `lastUserBlockIdx + 1`) cuando no caben en el presupuesto:
   * reaplica el corte recordado, reserva ACTIVE_RECENT_BUDGET_RATIO para los pasos recientes completos y, si aun así
   * se supera, poda también los recientes hasta el objetivo de histéresis. Actualiza `blocks` y `blockTokens` y
   * devuelve el nuevo corte de poda y si la ventana debe avanzar también el de exclusión.
   */
  function pruneActiveTurn(blocks, blockTokens, { lastUserBlockIdx, pruneEndIdx: previousPruneEndIdx, excludeEndIdx, fixedTokens, lastBlockTokens, inputBudget, pruneBlock }) {
    let pruneEndIdx = previousPruneEndIdx;
    const firstKeptIdx = Math.max(lastUserBlockIdx + 1, excludeEndIdx + 1);
    const applyPrune = bIdx => {
      blocks[bIdx] = pruneBlock(blocks[bIdx]);
      blockTokens[bIdx] = estimateHistoryTokens(blocks[bIdx]);
    };

    for (let bIdx = lastUserBlockIdx + 1; bIdx <= pruneEndIdx; bIdx++) applyPrune(bIdx);

    let total = fixedTokens + blockTokens[lastUserBlockIdx];
    for (let bIdx = firstKeptIdx; bIdx < blocks.length; bIdx++) total += blockTokens[bIdx];
    if (total <= inputBudget) return { pruneEndIdx, exclusionCutDue: false };

    const pruneAt = bIdx => {
      const before = blockTokens[bIdx];
      applyPrune(bIdx);
      if (bIdx >= firstKeptIdx) total -= before - blockTokens[bIdx];
    };

    // Pasos recientes completos hasta la reserva (contando el último bloque); los anteriores se podan.
    const recentCapTokens = Math.max(lastBlockTokens, Math.floor(inputBudget * ACTIVE_RECENT_BUDGET_RATIO));
    let recentUsed = lastBlockTokens;
    let newPruneEndIdx = lastUserBlockIdx;
    for (let bIdx = blocks.length - 1; bIdx > lastUserBlockIdx; bIdx--) {
      if (bIdx <= pruneEndIdx) {
        newPruneEndIdx = Math.max(newPruneEndIdx, bIdx);
        break;
      }
      if (recentUsed + blockTokens[bIdx] > recentCapTokens) {
        newPruneEndIdx = bIdx;
        break;
      }
      recentUsed += blockTokens[bIdx];
    }
    for (let bIdx = pruneEndIdx + 1; bIdx <= newPruneEndIdx; bIdx++) pruneAt(bIdx);
    pruneEndIdx = Math.max(pruneEndIdx, newPruneEndIdx);

    // Si sigue sin caber, se podan también los recientes (nunca el último bloque) hasta el objetivo de histéresis.
    const targetTokens = Math.floor(inputBudget * WINDOW_HYSTERESIS_TARGET_RATIO);
    if (total > inputBudget) {
      for (let bIdx = pruneEndIdx + 1; bIdx < blocks.length; bIdx++) {
        pruneAt(bIdx);
        pruneEndIdx = bIdx;
        if (total <= targetTokens) break;
      }
    }
    return { pruneEndIdx, exclusionCutDue: total > targetTokens };
  }

  /**
   * Ventana deslizante contigua de más reciente a más antiguo: se detiene en el primer bloque que no cabe (sin huecos),
   * respeta el corte de exclusión recordado y conserva siempre el `user` del turno en curso, al que adjunta la nota de
   * los pasos del turno que quedan fuera. Si hace falta un corte nuevo, abre margen hasta el objetivo de histéresis.
   */
  function slideWindow(blocks, blockTokens, { lastUserBlockIdx, excludeEndIdx, exclusionCutDue, fixedTokens, inputBudget }) {
    const hasActiveTurn = lastUserBlockIdx !== -1;
    const userBlock = hasActiveTurn ? blocks[lastUserBlockIdx] : null;
    const userTokens = hasActiveTurn ? blockTokens[lastUserBlockIdx] : 0;
    const hadExcludedActive = hasActiveTurn && excludeEndIdx > lastUserBlockIdx;

    let keptWithPreviousCut = 0;
    for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
      if (bIdx !== lastUserBlockIdx && bIdx > excludeEndIdx) keptWithPreviousCut += blockTokens[bIdx];
    }
    const needsNewCut = exclusionCutDue
      || fixedTokens + userTokens + (hadExcludedActive ? EXCLUDED_STEPS_NOTE_RESERVE_TOKENS : 0) + keptWithPreviousCut > inputBudget;
    const noteReserve = hadExcludedActive || (needsNewCut && hasActiveTurn) ? EXCLUDED_STEPS_NOTE_RESERVE_TOKENS : 0;
    const reservedTokens = fixedTokens + userTokens + noteReserve;
    const windowLimit = needsNewCut
      ? Math.max(reservedTokens, Math.floor(inputBudget * WINDOW_HYSTERESIS_TARGET_RATIO))
      : inputBudget;

    const included = [];
    let remaining = windowLimit - reservedTokens;
    let reachedUser = false;
    let cutIdx = -1;
    let newExcludeEndIdx = excludeEndIdx;
    for (let bIdx = blocks.length - 1; bIdx >= 0; bIdx--) {
      if (bIdx === lastUserBlockIdx) {
        included.unshift(userBlock);
        reachedUser = true;
        continue;
      }
      if (bIdx <= excludeEndIdx) {
        cutIdx = bIdx;
        break;
      }
      if (blockTokens[bIdx] > remaining) {
        newExcludeEndIdx = Math.max(newExcludeEndIdx, bIdx);
        cutIdx = bIdx;
        break;
      }
      included.unshift(blocks[bIdx]);
      remaining -= blockTokens[bIdx];
    }

    if (userBlock && !reachedUser) {
      const excludedActive = blocks.slice(lastUserBlockIdx + 1, cutIdx + 1);
      const note = excludedActive.length > 0 ? buildExcludedStepsNote(excludedActive) : null;
      included.unshift(note ? appendNoteToBlock(userBlock, note) : userBlock);
    }
    return { included, excludeEndIdx: newExcludeEndIdx };
  }

  /**
   * Si la última llamada válida a update_plan del turno activo (o pausado por ask_user) quedó fuera
   * de la ventana o del corte de exclusión, la adjunta al user activo (nunca al prompt de sistema).
   */
  function preserveExcludedPlan(conversationMessages, includedBlocks, finalLastBlock, hasActiveTurn, opensTurn) {
    const planMeta = getUpdatePlanMeta();
    const latestPlan = planMeta.extractLatestPlan(conversationMessages);
    if (!latestPlan || latestPlan.items.length === 0) return { includedBlocks, finalLastBlock };

    const planMsg = conversationMessages[latestPlan.assistantIndex];
    const planIncluded = includedBlocks.some(block => block.includes(planMsg)) || finalLastBlock.includes(planMsg);
    if (planIncluded) return { includedBlocks, finalLastBlock };

    const planNote = planMeta.formatPlanNote(latestPlan.items, latestPlan.goal);
    if (hasActiveTurn) {
      const userIdx = includedBlocks.findLastIndex(opensTurn);
      if (userIdx !== -1) {
        return {
          includedBlocks: includedBlocks.map((block, idx) => (idx === userIdx ? appendNoteToBlock(block, planNote) : block)),
          finalLastBlock
        };
      }
    } else if (opensTurn(finalLastBlock)) {
      return { includedBlocks, finalLastBlock: appendNoteToBlock(finalLastBlock, planNote) };
    }
    return { includedBlocks, finalLastBlock };
  }

  /**
   * Construye el contexto optimizado aplicando presupuesto, poda y ventana deslizante.
   * `options.activeTurnCut` (`{ cut: null }`, uno por ejecución del bucle) guarda entre pasos el corte de poda y
   * exclusión del turno en curso para que el prefijo enviado no cambie en cada paso; sin él no hay histéresis.
   */
  function buildOptimizedContext(rawMessages = [], options = {}) {
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) return [];

    // 1. Separar mensajes del Sistema (Header crítico) y bloques de Memoria
    const systemMessages = [];
    const conversationMessages = [];
    for (const m of rawMessages) {
      if (m && m.role === 'system') systemMessages.push(m);
      else if (m && m.role) conversationMessages.push(m);
    }
    if (conversationMessages.length === 0) return systemMessages;

    const inputBudget = calculateInputBudget(options);

    // 2. El último bloque atómico (último user o paso en curso) se envía siempre, con el techo activo.
    const atomicBlocks = groupIntoAtomicBlocks(conversationMessages);
    const lastBlock = atomicBlocks.pop();
    const capActiveBlock = createActiveBlockCap(inputBudget);
    const processedLastBlock = capActiveBlock(lastBlock);

    const lastBlockTokens = estimateHistoryTokens(processedLastBlock);
    // Lo que se envía siempre: sistema, definiciones de herramientas, calibración y último bloque.
    const fixedTokens = estimateHistoryTokens(systemMessages)
      + estimateToolDefinitionsTokens(options.toolDefinitions)
      + normalizeExtraInputTokens(options)
      + lastBlockTokens;

    // 3. Los turnos cerrados (antes del último user) se podan; los pasos del turno en curso llevan el techo activo y
    // solo se podan si el turno no cabe. Sin un user en curso (el último bloque es el user) no hay turno activo.
    const opensTurn = block => isTurnStartMessage(block[0]);
    const lastTurnStartsAtLastBlock = opensTurn(lastBlock);
    const lastUserBlockIdx = lastTurnStartsAtLastBlock ? -1 : atomicBlocks.findLastIndex(opensTurn);
    const hasActiveTurn = lastUserBlockIdx !== -1;

    // Al podar un bloque se retira también su evidencia visual: el resultado textual ya describe la imagen.
    const pruneBlock = block => block
      .filter(m => !m?.[TOOL_EVIDENCE_FLAG])
      .map(m => (m.role === 'tool' ? pruneHistoricalToolMessage(m) : m));
    const blocks = atomicBlocks.map((block, bIdx) => (
      lastTurnStartsAtLastBlock || bIdx < lastUserBlockIdx ? pruneBlock(block) : capActiveBlock(block)
    ));
    const blockTokens = blocks.map(estimateHistoryTokens);

    // Histéresis: el corte de poda y exclusión de la ejecución avanza de una vez y se mantiene mientras los pasos
    // nuevos quepan, preservando el prefijo de la caché KV. Solo vale para el mismo presupuesto y turno.
    const activeTurnCut = options.activeTurnCut || null;
    let previousCut = hasActiveTurn ? activeTurnCut?.cut || null : null;
    if (previousCut && (previousCut.budget !== inputBudget || previousCut.userBlockIdx !== lastUserBlockIdx)) previousCut = null;
    const lastIdx = blocks.length - 1;
    const excludeEndIdx = previousCut ? Math.min(previousCut.excludeEndIdx, lastIdx) : -1;
    let pruneEndIdx = previousCut ? Math.min(previousCut.pruneEndIdx, lastIdx) : lastUserBlockIdx;
    let exclusionCutDue = false;
    if (hasActiveTurn) {
      ({ pruneEndIdx, exclusionCutDue } = pruneActiveTurn(blocks, blockTokens, {
        lastUserBlockIdx, pruneEndIdx, excludeEndIdx, fixedTokens, lastBlockTokens, inputBudget, pruneBlock
      }));
    }

    // 4. Ventana deslizante contigua y preservación del plan activo si quedó fuera
    const window = slideWindow(blocks, blockTokens, { lastUserBlockIdx, excludeEndIdx, exclusionCutDue, fixedTokens, inputBudget });
    if (activeTurnCut) {
      activeTurnCut.cut = hasActiveTurn && (pruneEndIdx > lastUserBlockIdx || window.excludeEndIdx >= 0)
        ? { budget: inputBudget, userBlockIdx: lastUserBlockIdx, pruneEndIdx, excludeEndIdx: window.excludeEndIdx }
        : null;
    }

    const { includedBlocks, finalLastBlock } = preserveExcludedPlan(
      conversationMessages, window.included, processedLastBlock, hasActiveTurn, opensTurn
    );

    // 5. Ensamblado final de la lista de mensajes, sin las marcas internas
    return [
      ...systemMessages,
      ...includedBlocks.flat(),
      ...finalLastBlock
    ].map(stripInternalFlags);
  }

  // ==========================================================================
  // 5. Sistema de Compresión y Resumen Inteligente de Memoria (Memory Compression)
  // ==========================================================================

  const SUMMARIZER_SYSTEM_PROMPT = `You consolidate a conversation checkpoint. Create one concise, cumulative summary of the checkpoint supplied, if any, and every subsequent message supplied. Preserve user goals, decisions, verified facts, tool calls and their results, open questions, and details needed to continue. Do not mention this instruction or omit relevant information merely because of its source.`;
  // Se compacta cuando hay historial suficiente y lo que se enviaría alcanza esta fracción del presupuesto de entrada,
  const MIN_HISTORY_LENGTH_TO_COMPRESS = 8;
  const COMPRESSION_THRESHOLD_RATIO = 0.70;
  // con al menos estos mensajes de turnos cerrados desde el último checkpoint
  const MIN_MESSAGES_TO_COMPRESS = 2;
  // y si esos turnos cerrados ocupan al menos esta fracción del presupuesto.
  const MIN_COMPRESSIBLE_BUDGET_RATIO = 0.20;
  // Tope de caracteres de la transcripción para el resumidor: 80 % del presupuesto de entrada × 2,5 chars/token (mínimo 2000).
  const TRANSCRIPT_MIN_CHARS = 2000;
  const TRANSCRIPT_BUDGET_CHARS_FACTOR = 0.8 * 2.5;

  /**
   * Índice del mensaje `user` que abre el turno en curso (descartando evidencia visual y notas de continuación); -1 si no hay ninguno.
   */
  function findActiveTurnStartIndex(messages = []) {
    return Array.isArray(messages) ? messages.findLastIndex(isTurnStartMessage) : -1;
  }

  /**
   * Lo que compressHistory resumiría: el checkpoint previo y el diálogo hasta el turno en curso (si se conserva).
   */
  function compressibleDialogue(messages, keepActiveTurn = true) {
    const lastCheckpointIndex = messages.findLastIndex(m => m && m._isSummaryBlock);
    const checkpoint = lastCheckpointIndex !== -1 ? messages[lastCheckpointIndex] : null;
    const activeTurnStart = keepActiveTurn ? findActiveTurnStartIndex(messages) : -1;
    const compressibleEnd = activeTurnStart !== -1 ? activeTurnStart : messages.length;
    const dialogue = messages.slice(lastCheckpointIndex + 1, compressibleEnd).filter(m => m && m.role && m.role !== 'system');
    return { checkpoint, activeTurnStart, compressibleEnd, dialogue };
  }

  /**
   * Evalúa si una conversación amerita compresión según presupuesto y volumen real de turnos cerrados.
   */
  function shouldCompress(messages = [], options = {}) {
    if (!Array.isArray(messages) || messages.length < MIN_HISTORY_LENGTH_TO_COMPRESS) {
      return false;
    }

    const { compressibleEnd, dialogue } = compressibleDialogue(messages, options.keepActiveTurn !== false);
    if (dialogue.length < MIN_MESSAGES_TO_COMPRESS) {
      return false;
    }

    const inputBudget = calculateInputBudget(options);
    // Se mide lo que buildOptimizedContext enviaría, no el historial crudo: los resultados de turnos cerrados van podados
    // y sin sus imágenes, y los del turno en curso con su techo individual y por lote.
    const asSentClosed = m => {
      if (!m || m.role !== 'tool') return m;
      const { images: _images, ...pruned } = pruneHistoricalToolMessage(m);
      return pruned;
    };
    const closedSent = messages.slice(0, compressibleEnd).map(asSentClosed);
    const capActiveBlock = createActiveBlockCap(inputBudget);
    const activeSent = groupIntoAtomicBlocks(messages.slice(compressibleEnd)).flatMap(capActiveBlock);
    const totalTokens = estimateHistoryTokens(closedSent)
      + estimateHistoryTokens(activeSent)
      + estimateToolDefinitionsTokens(options.toolDefinitions)
      + normalizeExtraInputTokens(options);
    if (totalTokens < (inputBudget * COMPRESSION_THRESHOLD_RATIO)) {
      return false;
    }

    // Evitar gastar una llamada al resumidor e invalidar la caché cuando los turnos cerrados apenas ocupan contexto.
    const compressibleTokens = estimateHistoryTokens(dialogue.map(asSentClosed));
    return compressibleTokens >= (inputBudget * MIN_COMPRESSIBLE_BUDGET_RATIO);
  }

  /**
   * Construye una transcripción neutral en texto plano del historial para el resumidor.
   * Evita enviar turnos conversacionales nativos (role: 'assistant'/'tool') que inducen
   * inercia de rol agéntico o emisión de nuevas llamadas a herramientas.
   * Acota siempre la transcripción al presupuesto de entrada del modelo resumidor (`calculateInputBudget`).
   */
  function formatHistoryTranscript(messages = [], options = {}) {
    if (!Array.isArray(messages) || messages.length === 0) return '';
    const lines = [];

    for (const m of messages) {
      if (!m || !m.role) continue;
      if (m._isSummaryBlock) {
        lines.push(`[Previous Checkpoint Summary]:\n${m.content || ''}`);
        continue;
      }
      if (m.role === 'user') {
        let text = '';
        if (typeof m.content === 'string') {
          text = m.content;
        } else if (Array.isArray(m.content)) {
          text = m.content.filter(part => part?.type === 'text').map(part => part.text || '').join('\n');
        }
        if (m.commandNotes) text = text ? `${m.commandNotes}\n${text}` : m.commandNotes;
        if (text) lines.push(`User: ${text}`);
      } else if (m.role === 'assistant') {
        const text = typeof m.content === 'string' ? m.content.trim() : '';
        const toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
        const parts = [];
        if (text) parts.push(text);
        if (toolCalls.length > 0) {
          const updatePlanToolName = getUpdatePlanMeta().TOOL_NAME;
          const callDescs = toolCalls.map(tc => {
            const { name, argsText } = readToolCallSpec(tc);
            // Los argumentos (p. ej. el contenido de write_file) tienen el mismo tope que los resultados,
            // salvo update_plan, cuya lista se conserva entera para que el resumen no la recorte.
            if (!argsText) return name;
            const argSummary = name === updatePlanToolName
              ? argsText
              : truncateToolContent(argsText, DEFAULT_MAX_HISTORICAL_TOOL_CHARS, name);
            return `${name}(${argSummary})`;
          });
          parts.push(`[Called tools: ${callDescs.join(', ')}]`);
        }
        if (parts.length > 0) lines.push(`Assistant: ${parts.join('\n')}`);
      } else if (m.role === 'tool') {
        const name = m.name || 'tool';
        lines.push(`Tool (${name}): ${truncateToolContent(m.content, DEFAULT_MAX_HISTORICAL_TOOL_CHARS, name)}`);
      }
    }

    const transcript = lines.join('\n\n');
    const maxTranscriptChars = Math.max(TRANSCRIPT_MIN_CHARS, Math.floor(calculateInputBudget(options) * TRANSCRIPT_BUDGET_CHARS_FACTOR));
    // Corte simple, sin el reparto por secciones de truncateToolContent: un `---` dentro de un resultado no divide la transcripción.
    if (transcript.length <= maxTranscriptChars) return transcript;
    return truncateMiddle(transcript, maxTranscriptChars, omitted => `[... Transcript truncated: ${omitted} characters omitted to fit the summarizer budget ...]`);
  }

  /** Hay diálogo tras el último checkpoint que resumir a petición del usuario (fuera de un turno en marcha). */
  function hasCompactableHistory(messages) {
    return Array.isArray(messages) && compressibleDialogue(messages, false).dialogue.length > 0;
  }

  /** Detecta si el texto del resumidor es una llamada a herramienta serializada en JSON en lugar de un resumen. */
  function isSerializedToolCall(text) {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object') return false;
      if (parsed.name && (parsed.arguments !== undefined || parsed.parameters !== undefined)) return true;
      return Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0;
    } catch (_) {
      return false;
    }
  }

  /**
   * Plan activo que vivía en turnos compactados sin una llamada más reciente en el turno activo,
   * para conservarlo dentro del checkpoint.
   */
  function resolvePreservedPlan(activeTurnMessages, messages) {
    const planMeta = getUpdatePlanMeta();
    if (planMeta.extractLatestPlan(activeTurnMessages)) return null;
    const latestPlan = planMeta.extractLatestPlan(messages);
    if (!latestPlan || latestPlan.items.length === 0) return null;
    return {
      plan: { ...(latestPlan.goal ? { goal: latestPlan.goal } : {}), items: latestPlan.items },
      note: planMeta.formatPlanNote(latestPlan.items, latestPlan.goal)
    };
  }

  /**
   * Comprime y consolida de forma segura los turnos antiguos de una conversación.
   * Por defecto (`keepActiveTurn: true`) resume solo los turnos cerrados anteriores al último mensaje `user`
   * y conserva intactos ese mensaje `user` y los pasos del turno en curso.
   */
  async function compressHistory({ messages = [], summarizeFn = null, options = {} } = {}) {
    if (!Array.isArray(messages) || messages.length === 0) return { messages: [], compressed: false };

    const { checkpoint, activeTurnStart, compressibleEnd, dialogue } = compressibleDialogue(messages, options.keepActiveTurn !== false);
    if (dialogue.length === 0 || typeof summarizeFn !== 'function') return { messages, compressed: false };

    const toSummarize = checkpoint ? [checkpoint, ...dialogue] : dialogue;
    let summaryContent = '';
    try {
      const addendum = typeof options.summarizerAddendum === 'string' ? options.summarizerAddendum.trim() : '';
      summaryContent = await summarizeFn({
        systemPrompt: addendum ? `${SUMMARIZER_SYSTEM_PROMPT}\n\n${addendum}` : SUMMARIZER_SYSTEM_PROMPT,
        messages: toSummarize,
        options
      });
    } catch (_) {
      return { messages, compressed: false };
    }

    const trimmedSummary = typeof summaryContent === 'string' ? summaryContent.trim() : '';
    if (!trimmedSummary || isSerializedToolCall(trimmedSummary)) return { messages, compressed: false };

    const systemMessages = messages.filter(m => m && m.role === 'system' && !m._isSummaryBlock);
    const activeTurnMessages = activeTurnStart !== -1
      ? messages.slice(activeTurnStart).filter(m => m && m.role && m.role !== 'system')
      : [];
    const preserved = resolvePreservedPlan(activeTurnMessages, messages);
    const now = Date.now();
    const memoryBlock = {
      id: `summary_${now}`,
      role: 'system',
      content: preserved ? `${trimmedSummary}\n\n${preserved.note}` : trimmedSummary,
      _isSummaryBlock: true,
      ...(preserved ? { _plan: preserved.plan } : {}),
      _compressedMetadata: {
        timestamp: now,
        originalMessagesCount: toSummarize.length,
        originalEstimatedTokens: estimateHistoryTokens(toSummarize),
        replacesThroughIndex: compressibleEnd - 1
      }
    };

    return {
      messages: [...systemMessages, memoryBlock, ...activeTurnMessages],
      compressed: true
    };
  }

  /**
   * Calcula el estado de ocupación del contexto para el indicador de telemetría.
   */
  function getContextDiagnostics(messages = [], options = {}) {
    const totalLimit = resolveTotalLimit(options);
    const isEstimated = options.usedTokens === undefined || options.usedTokens === null;
    const usedTokens = !isEstimated ? Number(options.usedTokens) : estimateHistoryTokens(messages);
    const percentUsed = totalLimit > 0 ? Math.min(100, (usedTokens / totalLimit) * 100) : 0;

    return {
      totalLimit,
      usedTokens,
      percentUsed: Number(percentUsed.toFixed(1)),
      isEstimated
    };
  }

  return {
    calculateInputBudget,
    estimateTextTokens,
    estimateMessageTokens,
    estimateToolDefinitionsTokens,
    estimateHistoryTokens,
    truncateToolContent,
    buildOptimizedContext,
    TOOL_EVIDENCE_FLAG,
    TURN_CONTINUATION_FLAG,
    findActiveTurnStartIndex,
    getContextDiagnostics,
    shouldCompress,
    hasCompactableHistory,
    compressHistory,
    formatHistoryTranscript
  };
}));
