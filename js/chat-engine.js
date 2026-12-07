/**
 * Motor Agéntico de Mensajería y Streaming (ChatEngine) para ZeroChat.
 * Responsable de:
 * - Construcción y anclaje de mensajes efectivos (System Prompt, Context-Caching, RAG context).
 * - Orquestación del bucle agéntico multi-turno (turnos asistentes y llamadas a herramientas).
 * - Streaming de tokens, reasoning/thinking chunks y cálculo de métricas en tiempo real.
 * - Presentación de la parada por bucle que detecta AgentRuntime.
 */

(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./message-turns.js'), require('./utils.js'), require('./i18n.js'));
  } else {
    root.ChatEngine = factory(root.ChatMessageTurns, root.ChatUtils, root.ChatI18n);
  }
})(typeof self !== 'undefined' ? self : this, function (MessageTurns, Utils, I18n) {
  'use strict';

  function getAPI() {
    return resolveDep('ChatAPI', './api.js');
  }

  function getProjectContext() {
    return resolveDep('ChatProjectContext', './project-context.js');
  }

  function getAgentCore() {
    return resolveDep('ChatAgentCore', './agent-core.js');
  }

  function getContextManager() {
    return resolveDep('ChatContextManager', './context-manager.js');
  }

  function getConfig() {
    return resolveDep('ChatConfig', './config-store.js');
  }

  function getProfiles() {
    return resolveDep('ChatProfileRepository', './profile-repository.js');
  }

  function getMCP() {
    return resolveDep('ChatMCP', './mcp.js');
  }


  const { serializeContent, resolveDep } = Utils;

  /** Genera una referencia de fecha inicial, sin hora y coherente con la zona local (siempre en inglés para el modelo). */
  function getConversationDateAnchor(startedAt = Date.now()) {
    let date = new Date(startedAt);
    if (Number.isNaN(date.getTime())) date = new Date();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(date);
    const value = type => parts.find(part => part.type === type).value;
    const isoDate = `${value('year')}-${value('month')}-${value('day')}`;
    return `[Conversation start date: ${isoDate}, Timezone: ${tz}.]`;
  }

  /** Guarda el ancla una sola vez; el metadato no se transmite en el payload. */
  function ensureConversationDate(chatHistory, startedAt = Date.now()) {
    const root = chatHistory.find(m => m.role === 'system' && !m._isSummaryBlock) || chatHistory[0];
    if (!root) return getConversationDateAnchor(startedAt);
    if (!root.contextDateAnchor) root.contextDateAnchor = getConversationDateAnchor(startedAt);
    return root.contextDateAnchor;
  }


  /** Contexto de sistema con las ramas activas de la base del servidor (nombre, idioma y descripción). */
  function buildServerRagSystemContext(appConfig = {}) {
    if (!getConfig().usesServerRag(appConfig) || !appConfig.serverRagBranches?.length) return '';
    const branches = appConfig.serverRagBranches;
    const summary = branches.map(branch => {
      const details = branch.description ? `${branch.language} — ${branch.description}` : branch.language;
      return `${branch.name} (${details})`;
    }).join(', ');
    const label = branches.length === 1
      ? `[ACTIVE KNOWLEDGE BASE: ${summary}]`
      : `[ACTIVE KNOWLEDGE BASES: ${summary}]`;
    return `${label}\n- When the question may relate to the indexed documents, consult the active knowledge base first (start with knowledge_search using short key terms in each branch's language, or knowledge_documents for the catalog) before falling back to web search. Use knowledge_read for full chunks (or pass a document_id directly to read from the start) and neighbors.\n- Inspect relevant ![description](rag-image://docId:imgId) references with knowledge_image if you have vision. To show a RAG image to the user in chat, embed ![description](rag-image://docId:imgId) directly in Markdown (never local file paths). If the documents do not contain enough evidence, state so directly instead of guessing.`;
  }

  /** Instrucciones del proyecto activo (las predeterminadas si el proyecto no las ha cambiado). */
  function getConfiguredSystemPrompt(appConfig = {}) {
    return String(appConfig.systemDataPrompt || '').trim();
  }

  /**
   * Construye el array de mensajes normalizado y enriquecido para la API de inferencia.
   * @param {Array} chatHistory - Historial de mensajes de la conversación.
   * @param {Object} appConfig - Configuración activa de la aplicación.
   * @param {Object} [options={}] - Opciones de contexto (ej: currentRagSystemContext).
   * @returns {Array} - Array de mensajes listo para streamChatCompletion.
   */
  function buildEffectiveMessages(chatHistory = [], appConfig = {}, options = {}) {
    const rawMessages = (chatHistory || []).filter(m => m && m.role);
    const messages = [];
    // El razonamiento solo se reenvía en el turno en curso, desde el último mensaje del usuario.
    const currentTurnStart = rawMessages.map(m => m.role).lastIndexOf('user');
    const { TOOL_EVIDENCE_FLAG } = getContextManager();
    // La imagen que acompaña al resultado de una herramienta (RAG, descarga o captura del navegador)
    // se entrega como evidencia visual, sin convertirla en un mensaje visible ni en base64 dentro del
    // resultado. Se reúne la de toda la racha de resultados y va en un único mensaje user tras ella:
    // un user entre dos resultados rompería el lote [assistant, tool...] de las llamadas paralelas.
    let pendingEvidence = [];
    const flushEvidence = () => {
      if (pendingEvidence.length === 0) return;
      messages.push({ role: 'user', content: pendingEvidence, [TOOL_EVIDENCE_FLAG]: true });
      pendingEvidence = [];
    };

    rawMessages.forEach((m, index) => {
      if (m.role !== 'tool') flushEvidence();
      if (m.role === 'user') {
        // Aviso de comandos en segundo plano terminados, guardado con el mensaje y no visible en el chat.
        const userText = m.commandNotes ? `${m.commandNotes}\n\n${m.content || ''}` : m.content;
        if (m.images && Array.isArray(m.images) && m.images.length > 0) {
          const contentParts = [];
          if (userText) {
            contentParts.push({ type: 'text', text: userText });
          }
          m.images.forEach(img => {
            if (img && img.dataUrl) {
              contentParts.push({
                type: 'image_url',
                image_url: {
                  url: img.dataUrl
                }
              });
            }
          });
          messages.push({ role: 'user', content: contentParts });
        } else {
          messages.push({ role: 'user', content: userText || '' });
        }
      } else if (m.role === 'assistant') {
        const item = { role: 'assistant', content: m.content !== undefined ? m.content : '' };
        if (m.tool_calls && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
          item.tool_calls = m.tool_calls;
        }
        const replay = m.reasoningReplay;
        if (index > currentTurnStart && replay && typeof replay.field === 'string' && typeof replay.text === 'string') {
          item[replay.field] = replay.text;
          if (typeof replay.signature === 'string') item.reasoning_signature = replay.signature;
        }
        messages.push(item);
      } else if (m.role === 'tool') {
        const toolCallId = m.tool_call_id || `call_${Date.now()}`;
        const toolName = m.name || 'tool';
        const toolContent = serializeContent(m.content);

        if (!MessageTurns.hasMatchingToolCall(messages, { tool_call_id: toolCallId, name: toolName })) {
          messages.push({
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
          });
        }

        messages.push({
          role: 'tool',
          tool_call_id: toolCallId,
          name: toolName,
          content: toolContent
        });

        const image = Array.isArray(m.images) ? m.images.find(item => item?.dataUrl) : null;
        if (image) {
          const provenance = [image.imageRef, image.documentTitle, image.page ? `page ${image.page}` : '', image.url]
            .filter(Boolean).join(' · ');
          pendingEvidence.push(
            { type: 'text', text: `Visual evidence returned by ${toolName}${provenance ? `: ${provenance}` : '.'}` },
            { type: 'image_url', image_url: { url: image.dataUrl } }
          );
        }
      } else if (m.role === 'system') {
        messages.push({
          role: 'system',
          content: m.content || '',
          ...(m._isSummaryBlock ? { _isSummaryBlock: true } : {})
        });
      }
    });
    flushEvidence();

    // 1. Instrucciones base del sistema (máxima estabilidad de prefijo)
    const baseSystemPrompt = getConfiguredSystemPrompt(appConfig);

    const AgentCore = getAgentCore();
    const activeTools = AgentCore.registry.getActiveTools(appConfig);
    const isToolsEnabled = activeTools.length > 0;
    const hasLocalTools = activeTools.some(tool => tool.category === 'mcp' && tool.metadata?.mcpServerId === getMCP().LOCAL_SERVER_ID);

    // 2. Instrucción de flujo para herramientas (estable)
    const toolsGuide = isToolsEnabled ? AgentCore.TOOL_WORKFLOW_INSTRUCTION : '';

    // 3. Contexto del proyecto: directorio (si hay herramientas locales) y normas/estado (modo proyecto).
    const projectBlock = options.projectContext ? getProjectContext().buildPromptBlock(options.projectContext) : '';
    const directoryLine = hasLocalTools && options.projectDirectory
      ? `*Project directory:* ${options.projectDirectory}. Relative paths in local tools resolve against it.`
      : '';

    // 4. Base de conocimiento (estable mientras no cambien las ramas) y fecha inicial persistida.
    const ragContext = options.currentRagSystemContext || buildServerRagSystemContext(appConfig);
    const dateAnchor = ensureConversationDate(chatHistory);

    const fullSystemPrompt = [baseSystemPrompt, toolsGuide, directoryLine, projectBlock, ragContext, dateAnchor]
      .filter(Boolean)
      .join('\n\n');

    if (messages.length > 0 && messages[0].role === 'system' && !messages[0]._isSummaryBlock) {
      if (fullSystemPrompt) {
        messages[0].content = fullSystemPrompt;
      } else {
        messages.shift();
      }
    } else if (fullSystemPrompt) {
      messages.unshift({
        role: 'system',
        content: fullSystemPrompt
      });
    }

    // Asegurar que la conversación comience con un turno de usuario válido tras el mensaje del sistema
    const firstNonSysIdx = messages.findIndex(m => m.role !== 'system');
    if (firstNonSysIdx !== -1 && messages[firstNonSysIdx].role === 'assistant') {
      messages.splice(firstNonSysIdx, 0, {
        role: 'user',
        content: 'Continue'
      });
    }

    // Optimización dinámica de contexto, presupuesto de tokens y ventana deslizante
    const optimization = getContextManager().buildOptimizedContext(messages, {
      model: appConfig.model,
      totalContextLimit: appConfig.modelContextLimit,
      ...options
    });
    return optimization.messages;
  }

  /**
   * Ejecuta el bucle agéntico multi-turno de inferencia, streaming y herramientas.
   * El motor no conoce el DOM: pinta el turno a través de `params.view`
   * (`createBlock({ reset }) → { render(text, options), remove() }`, `scrollToBottom()` y la vista
   * de tarjetas `cards` de AgentCore.dispatchToolCall). En la interfaz la crea
   * ChatUIConversation.createTurnView.
   * `params.activateProfile(profileId)` activa un perfil como el selector de quien lanza el turno; sin
   * ella, switch_model solo cambia el nivel de razonamiento.
   * `params.onStepHistory(history)` recibe el historial tras cada paso con herramientas (el runner lo graba).
   * `params.onUsage(usage)` recibe el consumo acumulado del turno tras cada llamada al modelo (AgentRuntime).
   * @param {Object} params - Parámetros de ejecución.
   * @returns {Promise<{ finalAssistantText?: string, accumulatedMarkdown?: string, loopDetected?: boolean, stepLimit?: boolean, truncated?: boolean, stats?: Object, chatHistory: Array, cancelled?: boolean, error?: any, stepsCount?: number }>}
   */
  async function executeAgentTurnLoop(params) {
    const {
      chatHistory,
      appConfig,
      assistantMsgId,
      currentRagSystemContext = '',
      projectContext = null,
      projectDirectory = '',
      view,
      onReasoningChunk,
      onLog,
      onStats,
      onBeforeRequest,
      onGenerationStatus,
      onProgress,
      onStepHistory,
      onUsage,
      activateProfile = null,
      maxSteps = null
    } = params;
    const AgentCore = getAgentCore();
    const turnBlocks = new Map();
    const turnMarkdown = new Map();

    const getTurnMarkdown = turnIndex => {
      if (!turnMarkdown.has(turnIndex)) {
        turnMarkdown.set(turnIndex, { text: '', toolBlocks: [] });
      }
      return turnMarkdown.get(turnIndex);
    };

    /** Conexión del agente con una configuración: la del turno o la que deja switch_model. */
    const connectionFor = (config, apiKey) => {
      const compaction = createHistoryCompaction({ config, apiKey, projectContext, signal: params.signal, onBeforeRequest });
      return {
        apiUrl: config.apiUrl,
        apiType: config.apiType,
        apiKey,
        model: config.model,
        temperature: config.temperature,
        reasoningEffort: config.reasoningEffort,
        contextOptions: compaction.options,
        summarizeHistory: compaction.summarizeFn
      };
    };
    // Configuración vigente del turno: switch_model la cambia y vale desde el siguiente paso.
    const turn = { appConfig, connection: connectionFor(appConfig, params.apiKey) };
    const modelSwitch = {
      // Solo los mensajes del usuario pueden nombrar un perfil; en un turno no llegan otros nuevos.
      userMessages: chatHistory.filter(message => message?.role === 'user'),
      apply: async ({ profileId, reasoningEffort }) => {
        const Config = getConfig();
        let apiKey = turn.connection.apiKey;
        if (profileId) {
          if (typeof activateProfile !== 'function') throw new Error('Switching the profile is not available here.');
          const profile = await getProfiles().load(profileId);
          if (!profile) throw new Error('The profile no longer exists.');
          await activateProfile(profileId, profile);
          // Esperar a que ProfileCheck publique el modelContextLimit real del nuevo perfil antes del siguiente paso.
          await resolveDep('ChatProfileCheck', './profile-check.js').settled();
          apiKey = profile.settings?.apiKey || '';
        }
        if (reasoningEffort) Config.updateRuntime({ reasoningEffort });
        turn.appConfig = Config.getActive();
        turn.connection = connectionFor(turn.appConfig, apiKey);
        if (typeof params.onModelSwitched === 'function') {
          params.onModelSwitched({
            profileId: turn.appConfig.activeProfile?.id || '',
            reasoningEffort: turn.appConfig.reasoningEffort || ''
          });
        }
        return {
          profile: turn.appConfig.activeProfile?.name || '',
          model: turn.appConfig.model,
          reasoningEffort: turn.appConfig.reasoningEffort
        };
      }
    };

    const result = await AgentCore.runtime.execute({
      ...turn.connection,
      resolveConnection: () => turn.connection,
      messages: chatHistory,
      signal: params.signal,
      onBeforeRequest,
      onGenerationStatus,
      consumeTurnNotices: params.consumeTurnNotices || null,
      loopNotice: `> ⚠️ *${I18n.t('agent_loop_warning_notice')}*`,
      maxSteps,
      createMessageId: (kind, info) => {
        if (kind === 'final') return `${assistantMsgId}_final`;
        if (kind === 'assistant') return `${assistantMsgId}_turn_${info.stepIndex}_assistant`;
        return `${assistantMsgId}_turn_${info.stepIndex}_tool_${info.toolCall?.id || info.toolIndex}_${Date.now()}`;
      },
      prepareMessages: (messages, extraOptions = {}) => buildEffectiveMessages(messages, turn.appConfig, {
        currentRagSystemContext,
        projectContext,
        projectDirectory,
        ...extraOptions
      }),
      resolveToolDefinitions: () => AgentCore.registry.getActiveDefinitions(turn.appConfig),
      dispatchToolCall: async (toolCall, context) => AgentCore.dispatchToolCall(toolCall, {
        cards: view.cards,
        onLog,
        language: appConfig.language,
        activeRagBranchIds: appConfig.activeRagBranchIds,
        modelSwitch,
        ...context
      }),
      callbacks: {
        onGenerationStatus,
        onStepStart: turnIndex => {
          turnBlocks.set(turnIndex, view.createBlock({ reset: turnIndex === 0 }));
          view.scrollToBottom();
          onProgress?.({ kind: 'step', text: String(turnIndex + 1) });
        },
        onCompactionStart: turnIndex => {
          // The notice occupies the block already opened for this step, so it
          // stays above the response, which continues in a fresh block.
          turnBlocks.get(turnIndex).render(I18n.t('chat_context_compacting'));
          turnBlocks.set(turnIndex, view.createBlock());
          view.scrollToBottom();
        },
        onChunk: (text, delta, stats, turnIndex) => {
          turnBlocks.get(turnIndex).render(text, { streaming: true });
          if (stats) onStats?.(stats);
          view.scrollToBottom();
          onProgress?.({ kind: 'stream', text: `step ${turnIndex + 1}: ${text.length} characters` });
        },
        onReasoningChunk: (chunk, _accumulated, turnIndex) => {
          onReasoningChunk?.(chunk);
          onProgress?.({ kind: 'stream', text: `step ${(turnIndex != null ? turnIndex + 1 : 1)}: reasoning` });
        },
        onLog: logData => {
          if (logData?.type !== 'thinking') onLog?.(logData?.type, logData?.text);
        },
        onToolStart: toolCall => {
          onGenerationStatus?.({ phase: 'tool', text: I18n.t('generation_status_tool', { name: toolCall.function.name }) });
        },
        onToolComplete: (execution, turnIndex) => {
          if (execution.markdownBlock) getTurnMarkdown(turnIndex).toolBlocks.push(execution.markdownBlock);
        },
        onStepDone: (turnIndex, step) => {
          const block = turnBlocks.get(turnIndex);
          if (step.type === 'loop_detected') {
            onGenerationStatus?.({ phase: 'error', text: I18n.t('generation_status_loop_detected') });
            onLog?.('error', '[Loop protection]: tools were called repeatedly with the same arguments. Stopping the agent loop.');
          }
          getTurnMarkdown(turnIndex).text = step.text;
          if (step.text) {
            block.render(step.text);
          } else {
            block.remove();
            turnBlocks.delete(turnIndex);
          }
          view.scrollToBottom();
          if (step.history) onStepHistory?.(step.history);
        },
        onUsage: usage => onUsage?.(usage)
      }
    });

    // Al parar o fallar el proveedor se conservan los pasos ya ejecutados, sin las llamadas del lote
    // que no llegaron a correr; el bloque del paso interrumpido se retira porque no se guarda.
    const cancelled = result.status === 'cancelled';
    const interrupted = cancelled || Boolean(result.error);
    const history = interrupted ? MessageTurns.sanitizeTurnBoundaries(result.history) : result.history;
    if (Array.isArray(history)) {
      chatHistory.length = 0;
      chatHistory.push(...history);
    }
    if (interrupted) turnBlocks.get(result.stepsCount)?.remove();
    if (cancelled) return { cancelled: true, chatHistory: history };
    if (result.error) return { error: result.error, stepsCount: result.stepsCount, chatHistory: history };
    // Texto y herramientas de cada paso, en orden; el último paso aporta la respuesta final.
    const accumulatedMarkdown = [...turnMarkdown.entries()]
      .sort(([left], [right]) => left - right)
      .flatMap(([, turn]) => [turn.text, ...turn.toolBlocks])
      .filter(Boolean)
      .join('\n\n');
    return {
      loopDetected: result.status === 'loop_detected',
      stepLimit: result.status === 'step_limit',
      truncated: result.truncated,
      finalAssistantText: result.finalText || '',
      accumulatedMarkdown,
      stats: result.stats,
      chatHistory: result.history
    };
  }

  /**
   * Resumidor para ContextManager.compressHistory: pide al proveedor el checkpoint que sustituye
   * al historial, sin herramientas ni razonamiento. Lo usan la compactación y las ramas resumidas.
   */
  function createHistorySummarizer({ apiUrl, apiType, apiKey = '', model, signal, onBeforeRequest } = {}) {
    return async ({ systemPrompt, messages, options }) => {
      const transcript = Array.isArray(messages)
        ? getContextManager().formatHistoryTranscript(messages, options)
        : String(messages || '');
      const userPrompt = [
        'Here is the conversation history to consolidate into a checkpoint:',
        '',
        '<conversation_history>',
        transcript,
        '</conversation_history>',
        '',
        'Generate the replacement checkpoint now.'
      ].join('\n');

      const response = await getAPI().streamChatCompletion({
        apiUrl,
        apiType,
        apiKey,
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0,
        reasoningEffort: 'none',
        toolChoice: 'none',
        signal,
        onBeforeRequest
      });
      return response?.accumulatedText || '';
    };
  }

  /**
   * Compactación del historial con una configuración: el resumidor y las opciones de ContextManager.compressHistory.
   * Única definición para la compactación automática del turno, las ramas resumidas y el botón Compactar. En modo
   * proyecto el resumen marca lo pendiente de registrar (summarizerAddendum); nunca escribe en el proyecto.
   */
  function createHistoryCompaction({ config, apiKey = '', projectContext = null, signal, onBeforeRequest }) {
    return {
      summarizeFn: createHistorySummarizer({ apiUrl: config.apiUrl, apiType: config.apiType, apiKey, model: config.model, signal, onBeforeRequest }),
      options: {
        totalContextLimit: config.modelContextLimit,
        ...(projectContext?.status === 'ready' ? { summarizerAddendum: getProjectContext().SUMMARIZER_PROJECT_ADDENDUM } : {})
      }
    };
  }

  return {
    getConversationDateAnchor,
    createHistoryCompaction,
    ensureConversationDate,
    getConfiguredSystemPrompt,
    buildEffectiveMessages,
    executeAgentTurnLoop
  };
});
