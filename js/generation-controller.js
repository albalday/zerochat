/**
 * Controlador del Ciclo de Vida de Generación e Inferencia (ZeroChat).
 * Orquesta el envío de mensajes, streaming SSE, llamadas a herramientas,
 * control de aborto, captura inmutable de configuración y finalización atómica.
 *
 * handleSendMessage recibe de app.js los elementos del DOM y los callbacks que dependen de su
 * cableado: appendUserMessage, createAssistantMessagePlaceholder, updateConnectionTokensBadge,
 * openDebugInterceptorModal y saveCurrentSession (el modo ejecución usa su propio bucle, js/run-node.js). Devuelve
 * { text } con la respuesta final o { error } si no la hubo.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'));
  } else {
    root.ChatGenerationController = factory(root.ChatUtils, root.ChatI18n);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils, I18n) {
  'use strict';

  const { resolveDep, escapeHtml, matchesToolDecision } = Utils;
  const { t } = I18n;

  const getState = () => resolveDep('ChatState', './state.js');
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getEngine = () => resolveDep('ChatEngine', './chat-engine.js');
  const getAttachments = () => resolveDep('ChatAttachments', './attachments.js');
  const getUIConversation = () => resolveDep('ChatUIConversation', './ui-conversation.js');
  const getUIComposer = () => resolveDep('ChatUIComposer', './ui-composer.js');
  const getGenerationStatus = () => resolveDep('ChatUIComposer', './ui-composer.js').generationStatus;
  const getDebug = () => resolveDep('ChatDebug', './debug.js');
  const getStorage = () => resolveDep('ChatStorage', './storage.js');
  const getTabAlert = () => resolveDep('ChatTabAlert', './tab-alert.js');

  let currentAbortController = null;
  let pendingServerStart = null;
  let pendingTurnNotices = [];

  function queueTurnNotice(text) {
    if (currentAbortController && text) pendingTurnNotices.push(text);
  }

  function consumeTurnNotices() {
    if (!pendingTurnNotices.length) return [];
    const batch = pendingTurnNotices;
    pendingTurnNotices = [];
    return batch;
  }

  function isGenerating() {
    return getState().isConversationBusy() || currentAbortController !== null;
  }

  function handleStopGeneration() {
    currentAbortController?.abort();
  }

  /**
   * Cancela un arranque en modo servidor que aún está preparando o guardando antes de `zerochat/run/start`,
   * revirtiendo de inmediato su estado optimista. Devuelve `true` si había un arranque optimista en curso.
   */
  function cancelPendingServerRun() {
    const activeId = getState().get('sessions')?.activeId;
    if (!pendingServerStart || pendingServerStart.sessionId !== activeId || pendingServerStart.aborted) {
      return false;
    }
    pendingServerStart.aborted = true;
    pendingServerStart.rollback();
    return true;
  }

  /**
   * Ejecuta una inferencia auxiliar (p. ej. el resumen de una rama) como generación en curso:
   * bloquea envíos y cambios de sesión, habilita el botón de parar y entrega a la tarea su señal.
   */
  async function runCancellableTask(task) {
    if (isGenerating()) throw new Error('A generation is already running.');
    const State = getState();
    const controller = new AbortController();
    currentAbortController = controller;
    State.set('streaming', { isGenerating: true });
    try {
      return await task(controller.signal);
    } finally {
      if (currentAbortController === controller) currentAbortController = null;
      State.set('streaming', { isGenerating: false });
    }
  }

  async function finishGeneration(elements, { skipSave, saveCurrentSession, notifyDone = false }) {
    getUIConversation().removeTypingIndicator();
    getGenerationStatus().clearStatus(elements.generationStatus);
    getState().set('streaming', { isGenerating: false });
    currentAbortController = null;

    // En táctiles, enfocar el composer despliega el teclado virtual sin que el usuario lo pida.
    if (!window.matchMedia('(pointer: coarse)').matches) elements.userInput.focus();
    if (!skipSave) await saveCurrentSession();
    getUIConversation().scrollToBottom(elements.messagesList);
    if (notifyDone) getTabAlert().notifyDone();
  }

  /** Contexto RAG inicial de las ramas activas (del navegador y del servidor); vacío si no hay o no se pudo recuperar. */
  async function loadRagSystemContext(elements, config) {
    const RagService = resolveDep('ChatRagService', './rag-service.js');
    if (!RagService.hasActiveKnowledge(config)) return '';
    getGenerationStatus().setStatus(elements.generationStatus, { phase: 'rag', text: t('generation_status_rag') });
    try {
      return await RagService.buildKnowledgeSystemContext(config);
    } catch (err) {
      console.warn('[GenerationController] Could not load the initial RAG context:', err);
      getDebug().addLog('warning', `[RAG] Could not load the initial context: ${err?.message || String(err)}`);
      return '';
    }
  }

  function resolveServerRunTarget(config, options, savedSession) {
    const ProfileRepo = resolveDep('ChatProfileRepository', './profile-repository.js');
    const { activeProfile } = config;
    // serverProfile: el perfil propio de la conversación (la de un agente), por encima del de la pestaña.
    const targetProfile = options.serverProfile || activeProfile?.id || savedSession?.profileId || ProfileRepo.DEFAULT_SERVER_PROFILE_ID;
    const profileSettings = options.serverProfile
      ? ProfileRepo.get(options.serverProfile)?.settings
      : (activeProfile ? config : ProfileRepo.get(savedSession?.profileId)?.settings);
    const capabilities = profileSettings
      ? resolveDep('ChatProviders', './providers.js').registry.resolve(profileSettings.apiUrl, profileSettings.apiType).getCapabilities()
      : {};
    return { targetProfile, capabilities };
  }

  async function confirmAgyProjectWrite({ requiresProjectWrite, conversationId, toolDecision }) {
    if (!requiresProjectWrite || toolDecision) return { ok: true, allowProjectWrite: false };
    const mcp = resolveDep('ChatMCP', './mcp.js').manager;
    if (!mcp.isConnected()) {
      return { ok: true, allowProjectWrite: false };
    }
    const check = await mcp.checkProjectWrite(conversationId);
    const Dialogs = resolveDep('ChatDialogs', './ui-dialogs.js');
    if (check?.status === 'deny') {
      await Dialogs.alert(t('agy_project_write_denied_rule', { cwd: check.cwd || '' }), { type: 'error' });
      return { ok: false, allowProjectWrite: false };
    }
    if (check?.status === 'ask') {
      const accepted = await Dialogs.confirm(t('agy_project_write_confirm', { cwd: check.cwd || '' }), { type: 'warning' });
      return { ok: Boolean(accepted), allowProjectWrite: Boolean(accepted) };
    }
    return { ok: true, allowProjectWrite: false };
  }

  async function handleSendMessage(options) {
    const { elements, resume = false } = options;
    const State = getState();
    const Attachments = getAttachments();
    const UIConversation = getUIConversation();
    const Debug = getDebug();
    const status = getGenerationStatus();

    const inputText = elements.userInput.value;
    const rawText = inputText.trim();
    const currentFiles = Attachments.getFiles();
    const getSessionId = () => State.get('sessions').activeId;
    const generationSessionId = getSessionId();
    const isServerRunning = (State.get('mcp')?.serverRuns || []).some(
      run => run?.conversationId === generationSessionId && run.status === 'running'
    );
    if (!resume && ((!rawText && currentFiles.length === 0) || State.isConversationBusy() || isServerRunning)) {
      return { error: 'There is nothing to send or a generation is already running.' };
    }
    if (resume && (State.isConversationBusy() || isServerRunning)) {
      return { error: 'A generation is already running.' };
    }

    const config = getConfig().getActive();
    let serverTargetProfile = '';
    let allowProjectWrite = false;
    let slashCommand = false;
    let rollbackServerRun = null;
    let pendingEntry = null;
    if (options.runOnServer) {
      const savedSession = State.get('sessions')?.list?.find(s => s.id === generationSessionId);
      const target = resolveServerRunTarget(config, options, savedSession);
      serverTargetProfile = target.targetProfile;
      slashCommand = !resume && target.capabilities.slashCommands === true && inputText.startsWith('/');
      if (target.capabilities.requiresProjectWrite && !slashCommand && !options.toolDecision) {
        const writeApproval = await confirmAgyProjectWrite({
          requiresProjectWrite: true,
          conversationId: generationSessionId,
          toolDecision: options.toolDecision
        });
        if (!writeApproval.ok) return { cancelled: true };
        allowProjectWrite = writeApproval.allowProjectWrite;
      }

      const currentMcp = State.get('mcp') || {};
      const prevRuns = currentMcp.serverRuns || [];
      const prevFocus = currentMcp.focusRun || null;
      const prevRunForSession = prevRuns.find(item => item.conversationId === generationSessionId) || null;
      const prevFocusForSession = prevFocus?.conversation_id === generationSessionId ? prevFocus : null;
      const nextMcp = {
        serverRuns: [
          ...prevRuns.filter(item => item.conversationId !== generationSessionId),
          { conversationId: generationSessionId, runId: '', status: 'running', optimistic: true }
        ]
      };
      if (getSessionId() === generationSessionId) {
        nextMcp.focusRun = {
          conversation_id: generationSessionId,
          run_id: '',
          status: 'running',
          step_text: '',
          optimistic: true
        };
      }
      State.set('mcp', nextMcp);
      rollbackServerRun = () => {
        const latestMcp = State.get('mcp') || {};
        const latestRuns = latestMcp.serverRuns || [];
        const withoutOptimistic = latestRuns.filter(
          item => !(item.conversationId === generationSessionId && item.optimistic)
        );
        const nextRuns = prevRunForSession && !withoutOptimistic.some(item => item.conversationId === generationSessionId)
          ? [...withoutOptimistic, prevRunForSession]
          : withoutOptimistic;
        const restore = { serverRuns: nextRuns };
        if (latestMcp.focusRun?.conversation_id === generationSessionId && latestMcp.focusRun?.optimistic) {
          restore.focusRun = prevFocusForSession;
        }
        State.set('mcp', restore);
      };
      pendingEntry = { sessionId: generationSessionId, aborted: false, rollback: rollbackServerRun };
      pendingServerStart = pendingEntry;
    }

    let userMsgId = null;
    try {
      if (!resume) {
        const { fullPrompt, displayText, imageAttachments } = Attachments.buildAttachmentsPayload(
          slashCommand ? inputText : rawText, slashCommand ? [] : currentFiles
        );
        if (imageAttachments.length > 0) {
          const Storage = getStorage();
          await Promise.all(imageAttachments.map(async img => {
            if (img.blobId || !img.dataUrl) return;
            try {
              const record = await Storage.saveBlob({
                dataUrl: img.dataUrl,
                mimeType: img.mimeType,
                size: img.size
              });
              img.blobId = record.id;
            } catch (err) {
              console.warn('[GenerationController] Could not pre-save image blob:', err);
            }
          }));
        }
        userMsgId = options.appendUserMessage(displayText, slashCommand ? inputText : rawText, imageAttachments);
        State.appendMessage({ id: userMsgId, role: 'user', content: fullPrompt, ...(slashCommand ? { cliCommand: true } : {}), ...(imageAttachments.length > 0 ? { images: imageAttachments } : {}) });
      }

      elements.userInput.value = '';
      if (!slashCommand) getUIComposer().clearAttachedFiles(elements);
      getUIComposer().autoResizeTextarea(elements);
      resolveDep('ChatUIReasoning', './ui-reasoning.js').closeReasoningMenu(elements);

      if (options.runOnServer) {
        if (pendingEntry.aborted) return { cancelled: true };
        await options.saveCurrentSession({
          serverRun: true,
          profileId: serverTargetProfile,
          ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {})
        });
        if (pendingEntry.aborted) return { cancelled: true };
        const result = await options.startServerRun({
          conversationId: generationSessionId,
          profile: serverTargetProfile,
          allowProjectWrite
        });
        return { serverRun: true, conversationId: generationSessionId, runId: result?.run_id || '' };
      }
    } catch (err) {
      if (rollbackServerRun) {
        if (!pendingEntry?.aborted) rollbackServerRun();
        const errorMessage = err?.message || String(err);
        Debug.addLog('error', `[ServerRun] ${errorMessage}`);
        UIConversation.renderErrorCard(options.createAssistantMessagePlaceholder(), {
          title: t('notice_error'),
          detail: errorMessage
        });
        return { error: errorMessage };
      }
      throw err;
    } finally {
      if (pendingEntry && pendingServerStart === pendingEntry) pendingServerStart = null;
    }

    const isCurrentSession = () => getSessionId() === generationSessionId;

    if ((State.get('mcp')?.serverRuns || []).some(run => run?.conversationId === generationSessionId)) {
      resolveDep('ChatMCP', './mcp.js').manager.cancelServerRun(generationSessionId).catch(error => console.warn('[GenerationController] Could not cancel the server run:', error));
    }

    // Al reanudar un paso pausado, la decisión del usuario contesta el reto del backend de esa misma
    // llamada; el backend la registra al resolver el reto (salvo «solo esta vez», que no guarda nada).
    const toolDecision = options.toolDecision;
    if (toolDecision) {
      const ToolCards = resolveDep('ChatToolCards', './tool-cards.js');
      ToolCards.setAuthorizationResponder((toolName, args) => {
        if (!matchesToolDecision(toolDecision, toolName, args)) return null;
        ToolCards.setAuthorizationResponder(null);
        return toolDecision.decision;
      });
    }

    State.set('streaming', { isGenerating: true });
    status.setStatus(elements.generationStatus, { phase: 'generating' });
    currentAbortController = new AbortController();

    UIConversation.showTypingIndicator(elements.messagesList);
    const parts = options.createAssistantMessagePlaceholder();
    const { wrapper, content, actions, btnCopy, statsContainer, msgId: assistantMsgId } = parts;
    UIConversation.removeTypingIndicator();
    const scrollToBottom = () => UIConversation.scrollToBottom(elements.messagesList);

    if (!config.model.trim()) {
      UIConversation.renderErrorCard(parts, {
        title: t('err_no_model_title'),
        hintHtml: t('err_no_model_desc', { url: escapeHtml(config.apiUrl) })
      });
      await finishGeneration(elements, { skipSave: false, saveCurrentSession: options.saveCurrentSession, notifyDone: true });
      return { error: 'No model is configured.' };
    }

    const ProjectContext = resolveDep('ChatProjectContext', './project-context.js');
    // Cada paso cerrado queda grabado, como en el runner: si la pestaña se cierra a mitad del turno, se conserva lo hecho.
    let stepSave = Promise.resolve();
    let turnMetaOverrides = {};
    const saveTurnSession = () => options.saveCurrentSession(
      Object.keys(turnMetaOverrides).length ? turnMetaOverrides : undefined
    );

    let cancelled = false;
    pendingTurnNotices = [];
    try {
      const [currentRagSystemContext, commandNotes, , , activeProfile] = await Promise.all([
        loadRagSystemContext(elements, config),
        resolveDep('ChatMCP', './mcp.js').manager.buildCommandNotes(State.get('messages')),
        config.projectMode === true
          ? ProjectContext.refresh().catch(error => console.warn('[GenerationController] Could not refresh project context:', error))
          : Promise.resolve(),
        ProjectContext.refreshSkills().catch(error => console.warn('[GenerationController] Could not refresh skills:', error)),
        resolveDep('ChatProfileRepository', './profile-repository.js').load(config.activeProfile?.id)
      ]);
      // Los comandos en segundo plano que han terminado sin que el modelo lo viera se le comunican
      // con este mensaje; la nota queda guardada en él para que el historial no cambie en otros turnos.
      if (commandNotes) {
        const targetId = userMsgId || State.get('messages').findLast(message => message.role === 'user')?.id;
        if (targetId) {
          State.replaceMessages(State.get('messages').map(message => (message.id === targetId ? { ...message, commandNotes } : message)));
        }
      }
      // Instantánea del proyecto para todo el turno, como el resto de la configuración capturada: con el modo proyecto,
      // releída antes del turno (como en el runner), por si las normas o el estado cambiaron fuera de la pestaña.
      const { projectContext, projectDirectory, skills } = ProjectContext.turnContext(config);
      const loopResult = await getEngine().executeAgentTurnLoop({
        apiKey: activeProfile?.settings?.apiKey || '',
        chatHistory: State.get('messages'),
        appConfig: config,
        // switch_model cambia de perfil como el selector (activateConnectionProfile es síncrona).
        activateProfile: profileId => resolveDep('ChatUIProfiles', './ui-profiles.js').activateConnectionProfile(profileId),
        onModelSwitched: switched => {
          turnMetaOverrides = {
            ...turnMetaOverrides,
            ...(switched?.profileId ? { profileId: switched.profileId } : {}),
            ...(switched?.reasoningEffort ? { reasoningEffort: switched.reasoningEffort } : {})
          };
        },
        assistantMsgId,
        currentRagSystemContext,
        projectContext,
        projectDirectory,
        skills,
        signal: currentAbortController.signal,
        consumeTurnNotices,
        view: UIConversation.createTurnView(content, { scrollToBottom }),
        onBeforeRequest: config.enableDebugMessages ? options.openDebugInterceptorModal : null,
        onReasoningChunk: chunk => {
          if (!isCurrentSession()) return;
          Debug.addLog('thinking', chunk);
          Debug.setStatus('streaming', t('debug_status_thinking'));
        },
        onGenerationStatus: update => {
          if (isCurrentSession()) status.setStatus(elements.generationStatus, update);
        },
        onStepHistory: history => {
          if (!isCurrentSession()) return;
          State.replaceMessages(history);
          stepSave = stepSave.then(() => saveTurnSession())
            .catch(error => console.warn('[GenerationController] Could not save the step:', error));
        },
        onLog: (type, text) => {
          if (isCurrentSession()) Debug.addLog(type, text);
        },
        onStats: stats => {
          if (!isCurrentSession()) return;
          UIConversation.renderMessageStats(statsContainer, stats);
          options.updateConnectionTokensBadge(stats);
        }
      });

      if (!isCurrentSession()) {
        console.warn('[GenerationController] Inference discarded after a session change.');
        return { error: 'The conversation changed during the generation.' };
      }

      if (loopResult.chatHistory) {
        State.replaceMessages(loopResult.chatHistory);
        UIConversation.setAssistantGroupMessageIds(wrapper, State.get('messages'));
      }

      if (loopResult.cancelled) {
        cancelled = true;
        if (!wrapper.querySelector('.tool-call-group, .agentic-turn-block')) wrapper.remove();
        Debug.setStatus('idle');
        return { error: 'The generation was cancelled.' };
      }

      if (loopResult.loopDetected) {
        Debug.setStatus('error', t('debug_status_loop_detected'));
        Debug.addLog('error', t('agent_loop_warning_notice'));
      } else if (loopResult.error) {
        if (currentAbortController.signal.aborted) {
          cancelled = true;
          return { error: 'The generation was cancelled.' };
        }
        const message = loopResult.error.message || String(loopResult.error);
        Debug.setStatus('error', t('debug_status_error'));
        Debug.addLog('error', message);
        if (loopResult.error.name === 'StreamServerError') {
          UIConversation.renderStreamError(parts, loopResult.error.serverMessage);
        } else {
          UIConversation.renderConnectionError(parts, message, config.apiUrl);
        }
        if (loopResult.error.modelUnavailable === true) resolveDep('ChatProfileCheck', './profile-check.js').reportTurn(loopResult.error);
        // Sin conexión con el modelo y sin ningún paso hecho: la ejecución puede repetir el turno con su perfil de respaldo.
        const modelUnavailable = loopResult.error.modelUnavailable === true && loopResult.stepsCount === 0;
        return modelUnavailable ? { error: message, errorKind: resolveDep('ChatAPI', './api.js').MODEL_UNAVAILABLE } : { error: message };
      } else {
        Debug.setStatus('done', t('debug_status_done'));
      }
      // El modelo respondió: el punto del selector queda en verde aunque la comprobación al activarlo fallara.
      resolveDep('ChatProfileCheck', './profile-check.js').reportTurn();

      if (loopResult.truncated) UIConversation.renderTruncationNotice(content);

      if (loopResult.stats) {
        const MessageTurns = resolveDep('ChatMessageTurns', './message-turns.js');
        const ContextManager = resolveDep('ChatContextManager', './context-manager.js');
        const history = Array.isArray(loopResult.chatHistory) ? loopResult.chatHistory : [];
        const lastUserIdx = ContextManager.findActiveTurnStartIndex(history);
        const turnMessages = lastUserIdx >= 0 ? history.slice(lastUserIdx + 1) : history;
        const turnStats = MessageTurns.summarizeHistoryUsage(turnMessages) || loopResult.stats;
        UIConversation.renderMessageStats(statsContainer, turnStats);
        options.updateConnectionTokensBadge(loopResult.stats, { forcePopover: true });
      }
      actions.hidden = false;
      UIConversation.bindMessageCopy(btnCopy, () => loopResult.accumulatedMarkdown || loopResult.finalAssistantText || '');
      if (loopResult.loopDetected) return { error: 'The agent loop was stopped after repeated tool calls.' };
      return { text: loopResult.finalAssistantText };
    } catch (err) {
      console.error('[GenerationController] Agent inference failed:', err);
      if (currentAbortController.signal.aborted || err?.name === 'AbortError') {
        cancelled = true;
        return { error: 'The generation was cancelled.' };
      }
      const generationError = err?.message || String(err);
      Debug.setStatus('error', t('debug_status_error'));
      Debug.addLog('error', generationError);
      UIConversation.renderConnectionError(parts, generationError, config.apiUrl);
      return { error: generationError };
    } finally {
      pendingTurnNotices = [];
      if (toolDecision) resolveDep('ChatToolCards', './tool-cards.js').setAuthorizationResponder(null);
      await stepSave;
      await finishGeneration(elements, {
        skipSave: !isCurrentSession(),
        saveCurrentSession: saveTurnSession,
        notifyDone: !cancelled && isCurrentSession()
      });
    }
  }

  return {
    handleSendMessage,
    handleStopGeneration,
    cancelPendingServerRun,
    runCancellableTask,
    queueTurnNotice,
    isGenerating
  };
}));
