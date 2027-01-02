/**
 * Aplicación principal del cliente de chat Web (ZeroChat).
 * Arranca los módulos, reúne los elementos del DOM y cablea entre ellos los eventos de la
 * interfaz. La lógica de cada área vive en su módulo; aquí solo queda la coordinación.
 */

(function () {
  'use strict';

  const {
    ChatAttachments: Attachments, ChatStorage: Storage, ChatI18n: I18n, ChatDebug: Debug, ChatState: State,
    ChatUtils: Utils,
    ChatEngine: Engine, ChatDialogs: Dialogs, ChatConfig: Config,
    ChatProfileRepository: ProfileRepo, ChatProviders: Providers, ChatMCP: MCP,
    ChatUIProject: UIProject, ChatMessageTurns: MessageTurns,
    ChatConversationService: ConversationService, ChatGenerationController: GenerationController,
    ChatUIReasoning: UIReasoning, ChatUIProjectPanel: UIProjectPanel, ChatUIModels: UIModels,
    ChatUISidebar: UISidebar, ChatUISettings: UISettings, ChatUIShell: UIShell,
    ChatUITransfer: UITransfer, ChatUIProfiles: UIProfiles, ChatUIComposer: UIComposer,
    ChatUICommandJobs: UICommandJobs, ChatUIConversation: UIConversation,
    ChatUITelemetry: UITelemetry, ChatUIMcp: UIMcp,
    ChatUIConnection: UIConnection, ChatRagUI: RagUI,
    ChatBackendSession: BackendSession, ChatServerRun: ServerRun, ChatTabAlert: TabAlert,
    ChatProfileCheck: ProfileCheck, ChatContextManager: ContextManager,
    ChatUIProfileTest: UIProfileTest
  } = window;
  const { t } = I18n;

  Config.initialize();

  const getRuntimeConfig = () => Config.getActive();
  const getChatHistory = () => State.get('messages');
  const getCurrentSessionId = () => State.getActiveSessionId();
  const isBusy = () => State.isConversationBusy();

  let elements = {};

  function cacheDomElements() {
    elements = Object.fromEntries(Array.from(document.querySelectorAll('[data-ref]'), node => [
      node.id.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()),
      node
    ]));
    elements.sidebarSettingsItems = document.querySelectorAll('.sidebar-settings-item');
    elements.debugTabs = document.querySelectorAll('.debug-tab');
    elements.themeButtons = document.querySelectorAll('.btn-theme-toggle');
    elements.langButtons = document.querySelectorAll('.btn-lang-toggle');
  }

  function ensureModalsMarkup() {
    UISettings.ensureDialogMarkup();
    UIProfiles.ensureDialogMarkup();
    UIProfileTest.ensureDialogMarkup();
    RagUI.ensureDialogMarkup();
    UITransfer.ensureDialogMarkup();
    Debug.ensureDialogMarkup();
  }

  // ==========================================================================
  // Conversación
  // ==========================================================================

  const buildNewTabUrl = (sessionId = '') => {
    const params = new URLSearchParams(location.search);
    params.delete('project');
    params.delete('chat');
    const session = sessionId ? State.getSession(sessionId) : null;
    const mcp = State.get('mcp');
    const currentCwd = mcp.status === 'connected' ? mcp.serverInfo?.cwd : '';
    const project = session && !ConversationService.isAgentConversation(session) ? (session.project || '') : currentCwd;
    if (project) params.append('project', project);
    if (sessionId) params.append('chat', sessionId);
    const query = params.toString();
    return query ? `${location.pathname}?${query}` : location.pathname;
  };

  const updateNewTabLink = () => {
    elements.btnSidebarNewTab.href = buildNewTabUrl();
  };

  const resetComposerInput = (text = '') => UIComposer.setPromptValue(elements, text);

  function getConversationServiceOptions() {
    return {
      renderSessionMessages,
      // Las compactaciones fuera del turno (rama resumida, Compactar) pasan por el mismo interceptor de depuración.
      openDebugInterceptorModal,
      renderSidebarChats,
      onSessionReset: () => {
        UIComposer.clearAttachedFiles(elements);
        UIReasoning.closeReasoningMenu(elements);
        Debug.clearLogs();
        Debug.setStatus('idle');
        Debug.togglePanel(false);
        resetTelemetryDisplay({ syncState: false });
      },
      onSessionSwitched: async conversation => {
        // Una conversación de agente se supervisa sin cambiar el proyecto, el perfil ni el modo servidor de la pestaña.
        if (ConversationService.isAgentConversation(conversation)) return undefined;
        applySessionServerMode(conversation);
        await applySessionProfileAndReasoning(conversation);
        return UIProject.followConversationProject(conversation).catch(error => console.warn('[App] Could not open the conversation project:', error));
      },
      isServerMode: () => isServerRunEnabled(),
      getProject: () => MCP.currentProject(),
      getSelectedProject: () => UISidebar.getSelectedProject(elements.sidebarProjectFilter, MCP.currentProject()),
      isAgentsHistory: () => UISidebar.isAgentsHistory(),
      openInNewTab: (sessionId = '') => window.open(buildNewTabUrl(sessionId), '_blank', 'noopener'),
      resetComposerInput: () => resetComposerInput(),
      closeMobileSidebar: () => {
        if (UISidebar.isMobile()) UISidebar.closeSidebar(elements);
      }
    };
  }

  const saveCurrentSession = overrides => ConversationService.saveCurrentSession(getConversationServiceOptions(), overrides);
  const switchToSession = sessionId => ConversationService.switchToSession(sessionId, getConversationServiceOptions());
  const createNewSession = () => ConversationService.createNewSession(getConversationServiceOptions());
  const createConversationBranch = wrapper => ConversationService.createConversationBranch(UIConversation.getMessageRef(wrapper), {
    ...getConversationServiceOptions(),
    onSummarizing: active => (active ? UIConversation.showBranchLoadingIndicator(wrapper) : UIConversation.hideBranchLoadingIndicator(wrapper))
  });

  const renderSidebarChats = () => UISidebar.renderSidebarChats(elements, State.get('sessions').list, getCurrentSessionId(), ServerRun.getVisibleRuns(), MCP.currentProject());

  const getActiveProfileId = () => getRuntimeConfig().activeProfile?.id || '';

  const getActiveSession = () => State.getSession();

  function persistActiveSessionSettings(overrides) {
    const existing = getActiveSession();
    if (!existing || ConversationService.isAgentConversation(existing)) return;
    const changed = Object.entries(overrides).some(([key, value]) => existing[key] !== value);
    if (changed) saveCurrentSession(overrides);
  }

  function applySessionServerMode(conversation) {
    if (!conversation || ConversationService.isAgentConversation(conversation)) return;
    UIProfiles.setServerMode(ServerRun.isServerConversation(conversation) && ServerRun.isAvailable());
    RagUI.syncScope();
  }

  async function applySessionProfileAndReasoning(conversation, { warnMissing = true } = {}) {
    if (!conversation || ConversationService.isAgentConversation(conversation)) return;
    let missingProfile = false;
    const savedProfileId = conversation.profileId;
    if (savedProfileId) {
      if (ProfileRepo.get(savedProfileId)) {
        if (getRuntimeConfig().activeProfile?.id !== savedProfileId) {
          UIProfiles.activateConnectionProfile(savedProfileId);
        }
      } else {
        missingProfile = true;
      }
    }
    if (conversation.reasoningEffort) {
      if (getRuntimeConfig().reasoningEffort !== conversation.reasoningEffort) {
        Config.updateRuntime({ reasoningEffort: conversation.reasoningEffort });
      }
    } else {
      Config.resetReasoning();
    }
    UIProfiles.syncActiveProfileTrigger();
    if (missingProfile && warnMissing) {
      await Dialogs.alert(t('chat_profile_unavailable'), { type: 'warning' });
    }
  }

  const isServerRunEnabled = () => ServerRun.isAvailable() && UIProfiles.isServerMode();

  function syncServerRunControl() {
    if (!ServerRun.isAvailable()) {
      if (UIProfiles.isServerMode()) UIProfiles.setServerMode(false);
      else UIProfiles.syncActiveProfileTrigger();
      RagUI.syncScope();
      return;
    }
    const session = getActiveSession();
    if (session) applySessionServerMode(session);
    else {
      UIProfiles.syncActiveProfileTrigger();
      RagUI.syncScope();
    }
  }

  const syncLiveServerRun = () => UIConversation.renderLiveServerRun(
    elements.messagesList, elements.welcomeBanner, ServerRun.getActiveRun()
  );
  const activeAgentSession = () => {
    const session = getActiveSession();
    return ConversationService.isAgentConversation(session) ? session : null;
  };
  const isAgentServerBlocked = () => Boolean(activeAgentSession()) && !ServerRun.isAvailable();
  const isTurnInteractionBlocked = () => isBusy() || ServerRun.isActiveSessionRunning() || isAgentServerBlocked();

  /**
   * Una conversación de agente es de solo lectura: el compositor se oculta y solo aparece para contestar su ask_user
   * pendiente, con el servidor conectado para reanudarla allí. Los retos de herramienta se responden en su tarjeta.
   */
  const isAgentComposerLocked = (history = getChatHistory()) => Boolean(activeAgentSession())
    && !(ServerRun.isAvailable() && MessageTurns.pendingAskUserQuestion(history));

  const messageQueue = GenerationController.createMessageQueue();

  function currentTurnId() {
    if (activeAgentSession()) return null;
    if (isBusy()) return State.get('streaming').turnId;
    const run = ServerRun.getActiveRun();
    return run?.status === 'running' ? run.runId : null;
  }

  function submitOrQueue() {
    if (messageQueue.pending) return;
    if (!ServerRun.isComposerBusy()) return handleSendMessage();
    const slashCommand = isServerRunEnabled() && GenerationController.isCliSlashCommand(elements.userInput.value);
    const files = slashCommand ? [] : Attachments.getFiles();
    if (!messageQueue.enqueue(getCurrentSessionId(), currentTurnId(), elements.userInput.value, files)) return;
    elements.userInput.value = '';
    UIComposer.autoResizeTextarea(elements);
    if (!slashCommand) UIComposer.clearAttachedFiles(elements);
    if (!window.matchMedia('(pointer: coarse)').matches) elements.userInput.focus();
    UIComposer.renderQueuedMessage(elements, messageQueue.pending);
  }

  function cancelQueuedMessage() {
    messageQueue.cancel();
    UIComposer.renderQueuedMessage(elements, null);
  }

  function syncComposerBusyControls() {
    const agent = activeAgentSession();
    const history = getChatHistory();
    const hasPendingAskUser = Boolean(agent && MessageTurns.pendingAskUserQuestion(history));
    const serverAvailable = ServerRun.isAvailable();
    const locked = Boolean(agent) && !(serverAvailable && hasPendingAskUser);
    const wasLocked = elements.chatContainer.classList.contains('composer-locked');
    elements.chatContainer.classList.toggle('agent-supervision', Boolean(agent));
    elements.chatContainer.classList.toggle('composer-locked', locked);
    // La pregunta del agente abre el compositor: el foco va a él para contestarla.
    if (agent && wasLocked && !locked) elements.userInput.focus();
    UIProfiles.syncHeaderReadOnly(elements, agent);
    const activeRun = ServerRun.getActiveRun();
    const historyUsage = agent ? MessageTurns.summarizeHistoryUsage(history) : null;
    const liveRunUsage = agent && !historyUsage && activeRun?.status === 'running'
      ? activeRun.usage
      : null;
    UIComposer.renderAgentSupervisionNotice(elements, agent ? agent.agent : '', {
      usage: historyUsage || liveRunUsage,
      running: Boolean(agent) && ServerRun.isActiveSessionRunning(),
      needsServer: hasPendingAskUser && !serverAvailable
    });
    UIComposer.renderPlanCard(elements, history, {
      editable: GenerationController.isGenerating() && !agent
    });
    UIComposer.syncGenerationControls(elements, ServerRun.isComposerBusy());
  }

  function handleStopCurrentGeneration() {
    cancelQueuedMessage();
    if (GenerationController.cancelPendingServerRun()) return;
    if (ServerRun.isActiveSessionRunning()) {
      ServerRun.cancelActive().catch(error => console.warn('[App] Could not cancel server run:', error));
      return;
    }
    GenerationController.handleStopGeneration();
  }

  async function handleHistoricalToolAuthorization(decision, { toolName, args }) {
    if (isTurnInteractionBlocked()) return;
    const decisionType = (typeof decision === 'object' && decision !== null) ? decision.decision : decision;
    const nextMessages = decisionType === 'deny'
      ? MessageTurns.denyPendingToolApproval(getChatHistory())
      : MessageTurns.prepareConversationForContinuation(getChatHistory());
    State.replaceMessages(nextMessages);
    renderSessionMessages(getChatHistory());
    await saveCurrentSession();
    await handleSendMessage({ resume: true, ...(decisionType === 'deny' ? {} : { toolDecision: { toolName, args, decision } }) });
  }

  const messageCallbacks = {
    onReuse: text => resetComposerInput(text),
    onDelete: () => UIConversation.removeLastTurn({
      messagesList: elements.messagesList,
      welcomeBanner: elements.welcomeBanner,
      saveSession: saveCurrentSession,
      onReuse: text => resetComposerInput(text)
    }),
    onBranch: createConversationBranch,
    onToolAuthorization: handleHistoricalToolAuthorization
  };

  function renderSessionMessages(history) {
    UIConversation.renderSessionMessages(elements, history, {
      ...messageCallbacks,
      resetTelemetry: () => resetTelemetryDisplay(),
      updateTelemetry: () => updateConnectionTokensBadge(null, { forcePopover: true })
    });
    syncLiveServerRun();
  }

  function finishQueuedTurn(sessionId, turnId, completed) {
    const queued = messageQueue.take(sessionId, turnId);
    if (!queued) return false;
    UIComposer.renderQueuedMessage(elements, null);
    if (!completed || sessionId !== getCurrentSessionId() || ServerRun.isComposerBusy()
      || MessageTurns.pendingAskUserQuestion(getChatHistory()) || MessageTurns.pendingToolApproval(getChatHistory())) return false;
    TabAlert.clearDone();
    handleSendMessage({ queued });
    return true;
  }

  /** Envía el compositor. Devuelve { text }, { error } o null si no procede enviar. */
  function handleSendMessage(sendOptions = {}) {
    const agent = activeAgentSession();
    // Lo que se envía en una conversación de agente reanuda su ejecución en el servidor, con su perfil, nunca aquí.
    if (agent && (!ServerRun.isAvailable() || (isAgentComposerLocked() && !sendOptions.resume))) return Promise.resolve(null);
    const runOnServer = Boolean(agent) || isServerRunEnabled();
    const sessionId = getCurrentSessionId();
    const turnId = Utils.createId('turn');
    const sending = GenerationController.handleSendMessage({
      turnId,
      elements,
      appendUserMessage: (text, originalPrompt, attachedImages) => {
        const id = UIConversation.appendUserMessage(
          elements.messagesList, elements.welcomeBanner, { text, originalPrompt, attachedImages }, messageCallbacks
        );
        syncLiveServerRun();
        return id;
      },
      createAssistantMessagePlaceholder: () => UIConversation.createAssistantMessagePlaceholder(elements.messagesList, null, messageCallbacks),
      updateConnectionTokensBadge,
      openDebugInterceptorModal,
      saveCurrentSession,
      runOnServer,
      serverProfile: agent?.profileId || '',
      startServerRun: ({ conversationId, profile, allowProjectWrite }) => ServerRun.start({
        conversationId,
        profile: profile || getActiveProfileId(),
        toolDecision: sendOptions.toolDecision,
        allowProjectWrite,
        ...(!agent ? { reasoning: getRuntimeConfig().reasoningEffort } : {}),
        ...(!agent && UIReasoning.isSubagentsActive(getRuntimeConfig()) ? { subagents: true } : {})
      }),
      ...sendOptions
    });
    if (runOnServer) return sending.then(result => {
      // Con el runId real, el mensaje encolado durante el arranque se reata; sin él, el arranque falló y se descarta.
      if (result?.serverRun && result.runId) messageQueue.rebind(sessionId, turnId, result.runId);
      else finishQueuedTurn(sessionId, turnId, false);
      return result;
    }, error => {
      finishQueuedTurn(sessionId, turnId, false);
      throw error;
    });
    return sending.then(result => {
      finishQueuedTurn(sessionId, turnId, Boolean(result?.completed));
      return result;
    }, error => {
      finishQueuedTurn(sessionId, turnId, false);
      throw error;
    });
  }

  /** Envía un texto como si el usuario lo hubiera escrito en el compositor. */
  function submitComposerText(text, sendOptions) {
    if (text) {
      elements.userInput.value = text;
      elements.userInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return handleSendMessage(sendOptions);
  }

  async function importConversationSession(newSession) {
    Engine.ensureConversationDate(newSession.history, newSession.createdAt);
    const result = State.importConversation(newSession, newSession.history);
    if (!result.ok) throw new Error(result.reason);
    applySessionServerMode(newSession);
    await applySessionProfileAndReasoning(newSession, { warnMissing: false });
    renderSessionMessages(getChatHistory());
    await saveCurrentSession();
    await Dialogs.alert(t('chat_imported_success'), { type: 'success' });
  }

  // ==========================================================================
  // Modelos y perfiles
  // ==========================================================================

  function loadCachedModels() {
    return UIModels.loadCachedModels(elements, {
      apiUrl: elements.settingApiUrl.value,
      apiType: elements.settingApiType.value
    });
  }

  const renderProjectPanel = () => UIProject.renderProjectPanel(elements);

  const syncAskUserCards = () => UIConversation.syncAskUserCards(
    elements.messagesList,
    Boolean(MessageTurns.pendingAskUserQuestion(getChatHistory())) && !isTurnInteractionBlocked()
  );

  // ==========================================================================
  // Depuración, telemetría y configuración visible
  // ==========================================================================

  function syncDebugMessagesState(enabled, persist = true) {
    const value = Boolean(enabled);
    Debug.syncDebugMessagesState(value);
    if (persist) Config.updateRuntime({ enableDebugMessages: value });
  }

  const openDebugInterceptorModal = ({ endpoint, payload }) => Debug.openInterceptorModal({
    endpoint, payload, onSyncDebugState: enabled => syncDebugMessagesState(enabled)
  });

  const applyTheme = theme => UISettings.applyTheme(elements, theme);

  const syncCompactButton = () => {
    elements.btnCompactContext.disabled = isBusy()
      || ServerRun.isActiveSessionRunning()
      || Boolean(activeAgentSession())
      || !ContextManager.hasCompactableHistory(getChatHistory());
  };

  /** Conversaciones de cualquier proyecto que necesitan atención: aviso sobre el compositor y en la pestaña. */
  const getAttentionCounts = (sessions = State.get('sessions'), mcp = State.get('mcp')) => ServerRun.attentionCounts(sessions.list, mcp.serverRuns);
  // La lista de ejecuciones es la del servidor solo tras su primer estado vivo (LIVE_RESET la vacía al desconectar).
  const attentionLiveLoaded = () => Boolean(State.get('mcp').conversationsRev);
  function syncAttention(counts) {
    UIComposer.renderAttentionNotice(elements, counts, { liveLoaded: attentionLiveLoaded() });
    TabAlert.setAttention({
      needsInput: counts.agentsNeedsInput + counts.chatsNeedsInput,
      error: counts.agentsError + counts.chatsError
    });
  }

  function applyLanguage(lang) {
    UISettings.applyLanguage(elements, lang);
    UIReasoning.updateReasoningUI(elements, getRuntimeConfig().reasoningEffort);
    UIReasoning.syncSubagentsIndicator(elements, getRuntimeConfig());
    renderProjectPanel();
    syncLiveServerRun();
    syncComposerBusyControls();
    UIComposer.renderAttentionNotice(elements, getAttentionCounts(), { liveLoaded: attentionLiveLoaded() });
  }

  function updateUIFromConfig() {
    const config = getRuntimeConfig();
    UIProfiles.syncFromConfig(elements);
    syncServerRunControl();
    applyTheme(config.theme);
    applyLanguage(config.language);
    syncDebugMessagesState(config.enableDebugMessages, false);
    updateConnectionTokensBadge(null);
  }

  function updateConnectionTokensBadge(stats, options = {}) {
    if (stats) State.set('telemetry', { stats });
    const vm = UITelemetry.computeTelemetryViewModel({
      stats: stats || State.get('telemetry').stats,
      config: getRuntimeConfig(),
      chatHistory: getChatHistory()
    });
    UITelemetry.renderTelemetry(elements, vm, options);
  }

  function resetTelemetryDisplay({ syncState = true } = {}) {
    if (syncState) State.set('telemetry', { stats: null });
    UITelemetry.resetTelemetry(elements, getRuntimeConfig(), getChatHistory());
  }

  // ==========================================================================
  // Navegación de ajustes en la barra lateral
  // ==========================================================================

  function openSettingsSection(sectionId = 'instructions') {
    UISettings.openSettingsSection(elements, getRuntimeConfig(), sectionId);
    if (sectionId === 'mcp' && MCP.manager.isConnected()) {
      MCP.manager.sendHeartbeat().catch(error => console.warn('[App] Could not refresh MCP live state:', error));
    }
  }

  // ==========================================================================
  // Escuchadores de Eventos
  // ==========================================================================

  function setupEventListeners() {
    UIShell.mount({
      elements,
      isMobile: UISidebar.isMobile,
      onDismissProfiles: () => UIProfiles.closeProfilesModal(false)
    });

    UIComposer.mount(elements, {
      onSendMessage: submitOrQueue,
      onCancelQueued: cancelQueuedMessage,
      onStopGeneration: handleStopCurrentGeneration,
      getLastPrompt: () => MessageTurns.getLastUserPrompt(getChatHistory()),
      onRemovePlanItem: GenerationController.queueTurnNotice
    });
    UICommandJobs.mount({ messagesList: elements.messagesList });
    UIConversation.mountScrollToBottomButton(elements.messagesList, elements.btnScrollBottom);
    UIConversation.mountAskUserOptions(elements.messagesList, {
      isBlocked: isTurnInteractionBlocked,
      onSelectOption: label => {
        // Lo que el usuario ya hubiera escrito acompaña a la opción como aclaración.
        const typed = elements.userInput.value.trim();
        submitComposerText(typed ? `${label}\n\n${typed}` : label);
      }
    });

    // Parada ordenada ante cierre de página o recarga durante generación
    const stopOnUnload = () => {
      if (GenerationController.isGenerating()) GenerationController.handleStopGeneration();
    };
    window.addEventListener('beforeunload', stopOnUnload);
    window.addEventListener('pagehide', stopOnUnload);

    // Barra Lateral de Chats y navegación de configuración
    UISidebar.mount(elements, {
      onSwitchSession: sessionId => ConversationService.switchToSession(sessionId, { ...getConversationServiceOptions(), confirmProjectSwitch: true }),
      onRenameSession: sessionId => ConversationService.renameSession(sessionId, getConversationServiceOptions()),
      onDeleteSession: sessionId => ConversationService.deleteSession(sessionId, getConversationServiceOptions()),
      onExportSession: sessionId => UITransfer.openExportModal(sessionId),
      onNewSession: createNewSession,
      searchConversations: query => Storage.searchConversations(query),
      renderList: renderSidebarChats,
      onSyncSessions: () => ConversationService.loadSessionsFromStorage(getConversationServiceOptions()),
      onDeleteAllSessions: () => ConversationService.deleteAllSessions(getConversationServiceOptions()),
      onOpenSettingsMode: () => UISettings.syncProjectScopeLabels(elements),
      onOpenConnection: () => {
        openSettingsSection('connection');
        if (UISidebar.isMobile()) UISidebar.closeSidebar(elements);
      },
      onSelectSettingsSection: sectionId => {
        openSettingsSection(sectionId);
        if (UISidebar.isMobile()) UISidebar.closeSidebar(elements);
      }
    });

    elements.btnSidebarNewTab.addEventListener('click', updateNewTabLink);
    elements.btnSidebarNewTab.addEventListener('pointerdown', updateNewTabLink);

    // Exportación (disparada desde cada chat en la barra lateral) e importación de conversaciones
    UITransfer.mount({
      elements,
      getActiveSessionId: getCurrentSessionId,
      getSavedSessions: () => State.get('sessions').list,
      getHistory: getChatHistory,
      getSession: id => Storage.getConversation(id),
      getConfig: getRuntimeConfig,
      onSwitchSession: switchToSession,
      onImportSuccess: importConversationSession,
      isBusy: () => ConversationService.blockSessionTransitionIfBusy('chat_import_blocked_generating')
    });

    // Razonamiento (Thinking)
    UIReasoning.mount(elements, {
      getConfig: getRuntimeConfig,
      onSelectLevel: level => {
        Config.updateRuntime({ reasoningEffort: level });
        persistActiveSessionSettings({ reasoningEffort: level });
      },
      onToggleSubagents: enabled => Config.updateRuntime({ subagents: enabled })
    });

    // Proyecto (cabecera)
    UIProjectPanel.mount(elements, {
      onOpen: () => renderProjectPanel(),
      handlers: UIProject.createPanelHandlers({
        elements,
        createNewSession,
        removeProjectSessions: (projectPath, deletedIds) =>
          ConversationService.removeProjectSessions(projectPath, deletedIds, getConversationServiceOptions()),
        refreshSessions: () => ConversationService.loadSessionsFromStorage(getConversationServiceOptions()),
        getChatHistory,
        submitComposerText
      })
    });

    // Panel de Debug & Logs
    Debug.mount(elements, {
      onToggleDebugMessages: enabled => Config.updateRuntime({ enableDebugMessages: enabled })
    });

    // Modal de Configuración & Perfiles
    UISettings.mount({
      elements,
      getRuntimeConfig
    });
    UIProfileTest.mount();
    UIProfiles.mount({
      elements,
      getRuntimeConfig,
      loadCachedModels,
      resetTelemetryDisplay,
      updateUIFromConfig,
      onServerModeChanged: active => {
        RagUI.syncScope();
        persistActiveSessionSettings({
          serverRun: active,
          profileId: getActiveProfileId(),
          reasoningEffort: getRuntimeConfig().reasoningEffort
        });
      },
      onProfileChanged: (profileId, serverRun, reasoningEffort) => {
        persistActiveSessionSettings({ serverRun, profileId, reasoningEffort });
      },
      closeSettingsModal: () => UISettings.closeSettingsModal(elements)
    });

    elements.btnQueryServer.addEventListener('click', async event => {
      event.preventDefault();
      const beforeUrl = elements.settingApiUrl.value;
      const beforeModel = elements.settingModel.value;
      if (await UIModels.handleQueryServer(elements, getRuntimeConfig())
          && (elements.settingApiUrl.value !== beforeUrl || elements.settingModel.value !== beforeModel)) {
        UIProfiles.markEditorDirty();
      }
    });

    const bindPreference = (buttons, attribute, apply, key) => buttons.forEach(button => {
      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        const value = button.getAttribute(attribute);
        apply(value);
        Config.updateRuntime({ [key]: value });
      });
    });
    bindPreference(elements.themeButtons, 'data-theme', applyTheme, 'theme');
    bindPreference(elements.langButtons, 'data-lang', applyLanguage, 'language');

    UITelemetry.mount(elements, () => {
      updateConnectionTokensBadge(null, { forcePopover: true });
      syncCompactButton();
    });
    elements.btnCompactContext.addEventListener('click', async () => {
      elements.btnCompactContext.disabled = true;
      try {
        if (await ConversationService.compactCurrentSession(getConversationServiceOptions())) {
          updateConnectionTokensBadge(null, { forcePopover: true });
        }
      } finally {
        syncCompactButton();
      }
    });
  }

  function subscribeToState() {
    // La conversación se pinta tras actualizar el estado: se sincroniza una vez en la siguiente vuelta.
    let askUserSyncTimer = null;
    const scheduleAskUserSync = () => {
      if (askUserSyncTimer !== null) return;
      askUserSyncTimer = setTimeout(() => {
        askUserSyncTimer = null;
        syncAskUserCards();
      }, 0);
    };

    const syncTurnControls = () => {
      syncComposerBusyControls();
      syncCompactButton();
      scheduleAskUserSync();
    };
    State.subscribe('streaming', syncTurnControls);
    State.subscribe('messages', syncTurnControls);
    State.subscribe(state => state.sessions.activeId, () => {
      cancelQueuedMessage();
      syncComposerBusyControls();
      syncCompactButton();
      syncLiveServerRun();
    });
    syncComposerBusyControls();
    syncCompactButton();

    const syncMcpStatus = status => {
      syncServerRunControl();
      UIReasoning.syncSubagentsIndicator(elements, getRuntimeConfig());
      elements.btnSyncChats.hidden = status !== 'connected';
      syncComposerBusyControls();
      scheduleAskUserSync();
    };
    State.subscribe(state => state.mcp.status, syncMcpStatus);
    syncMcpStatus(State.get('mcp').status);

    State.subscribe(state => state.ui.profileCheck, () => UIProfiles.syncActiveProfileTrigger());
    State.subscribe(state => state.ui.generationStatus, status => UIComposer.generationStatus.render(elements.generationStatus, status));

    State.subscribe(state => state.mcp.pendingServerStarts, () => {
      renderSidebarChats();
      syncTurnControls();
      syncLiveServerRun();
    });
    State.subscribe(
      state => state.mcp.serverRuns,
      (serverRuns, previousRuns) => {
        const finishedIds = ServerRun.finishedRunIds(previousRuns, serverRuns);

        renderSidebarChats();
        syncTurnControls();
        syncLiveServerRun();

        const activeId = getCurrentSessionId();
        const activeRun = ServerRun.getActiveRun();
        const pendingTurnId = ServerRun.getPendingStartTurnId(activeId);
        if (!isBusy() && activeRun?.status === 'running' && messageQueue.pending?.sessionId === activeId) {
          // El runId real de un arranque en curso reata el mensaje encolado; otro runId ajeno lo cancela.
          if (pendingTurnId && activeRun.runId && !activeRun.pendingStart && messageQueue.pending.turnId === pendingTurnId) {
            messageQueue.rebind(activeId, pendingTurnId, activeRun.runId);
          } else if (activeRun.runId !== messageQueue.pending.turnId) {
            cancelQueuedMessage();
          }
        }
        if (finishedIds.includes(activeId)) {
          const finishedRun = serverRuns.find(run => run.conversationId === activeId);
          const turnId = previousRuns.find(run => run.conversationId === activeId).runId;
          if (!finishedRun) {
            // El servidor se desconectó con la ejecución en curso: sin estado final no hay aviso ni recarga.
            finishQueuedTurn(activeId, turnId, false);
          } else {
            // Esperar al usuario o fallar ya lo avisa el recuento de atención.
            const hadQueued = messageQueue.pending?.sessionId === activeId && messageQueue.pending?.turnId === turnId;
            if (!hadQueued && !ServerRun.needsAttention(finishedRun?.status)) TabAlert.notifyDone();
            ConversationService.reloadActiveSession(getConversationServiceOptions(), { force: true })
              .catch(error => console.warn('[App] Could not reload completed server conversation:', error))
              .then(loaded => {
                const run = ServerRun.getActiveRun();
                const sent = finishQueuedTurn(activeId, turnId, loaded
                  && run?.runId === turnId && run.status === 'completed' && !ServerRun.hasNewerSavedSteps(run));
                if (hadQueued && !sent && !ServerRun.needsAttention(finishedRun?.status)) TabAlert.notifyDone();
              });
          }
        } else if (ServerRun.hasNewerSavedSteps(activeRun) && !isBusy()) {
          ConversationService.reloadActiveSession(getConversationServiceOptions())
            .catch(error => console.warn('[App] Could not reload the server conversation:', error));
        }
        if (!finishedIds.some(id => id !== activeId)) return;
        ConversationService.loadSessionsFromStorage(getConversationServiceOptions())
          .catch(error => console.warn('[App] Could not refresh sessions after server run:', error));
      }
    );

    // La barra muestra las conversaciones del proyecto actual: se repinta al conectar o cambiar de proyecto.
    const syncTabProject = () => {
      const mcp = State.get('mcp');
      const project = mcp.status === 'connected' ? MCP.projectOfDirectory(mcp.serverInfo?.cwd) : '';
      TabAlert.setProject(Utils.projectName(project));
    };
    State.subscribe(state => ({ status: state.mcp.status, cwd: state.mcp.status === 'connected' ? state.mcp.serverInfo?.cwd || '' : '' }), () => {
      syncTabProject();
      renderSidebarChats();
      updateNewTabLink();
      UISettings.syncProjectScopeLabels(elements);
      UISettings.refreshVisibleProjectSecrets(elements);
      UISettings.refreshVisibleSkills(elements);
      UISettings.refreshVisibleInstructions(elements);
    });
    syncTabProject();
    // Cambios en SQLite fuera de esta pestaña (p. ej. zerochat --prompt u otra pestaña) refrescan el historial.
    State.subscribe(state => state.mcp.conversationsRev, (rev, previousRev) => {
      if (rev && previousRev && rev !== previousRev && !MCP.manager.consumeLocalConversationsRev(rev)) {
        ConversationService.loadSessionsFromStorage(getConversationServiceOptions())
          .catch(error => console.warn('[App] Could not refresh sessions from backend:', error));
      }
    });
    State.subscribe(state => getAttentionCounts(state.sessions, state.mcp), syncAttention);
    syncAttention(getAttentionCounts());
    UIProject.subscribe(elements);

    Config.subscribe((nextConfig, previousConfig) => {
      if (previousConfig.apiType !== nextConfig.apiType) {
        Promise.resolve(Providers.registry.get(previousConfig.apiType)?.deactivate?.())
          .catch(error => console.error('[App] Provider cleanup failed:', error));
      }
      updateUIFromConfig();
    });
  }

  // ==========================================================================
  // Conexión con el servidor local
  // ==========================================================================

  const backendSession = BackendSession.create({
    loadSessions: () => ConversationService.loadSessionsFromStorage(getConversationServiceOptions())
  });

  function init() {
    ensureModalsMarkup();
    cacheDomElements();
    Debug.setElements(elements);
    Debug.setRawLogsEnabled(true);
    Debug.registerGlobalErrorHandlers(window);
    TabAlert.mount();

    subscribeToState();
    updateUIFromConfig();
    const initialSessionsLoad = ConversationService.loadSessionsFromStorage(getConversationServiceOptions())
      .catch(error => console.warn('[App] Could not load initial sessions:', error));
    setupEventListeners();
    if (UISidebar.isMobile()) UISidebar.closeSidebar(elements);

    RagUI.initRagUI({ serverMode: () => Boolean(activeAgentSession()) || isServerRunEnabled() });
    UIConnection.mount({
      openButton: elements.btnOpenConnection, local: elements.settingLocalBackend,
      remoteFields: elements.connectionRemoteFields, url: elements.settingBackendUrl,
      useProxy: elements.settingUseProxy, proxyKeyField: elements.settingProxyKeyField,
      proxyKey: elements.settingProxyKey, connect: elements.btnBackendConnect,
      disconnect: elements.btnBackendDisconnect, header: elements.backendConnectionHeader,
      title: elements.backendConnectionTitle,
      status: elements.backendConnectionStatus, error: elements.backendConnectionError,
      loginDialog: elements.loginDialog, loginForm: elements.loginForm,
      loginDesc: elements.loginDesc, loginUser: elements.loginUser,
      loginPassword: elements.loginPassword, loginError: elements.loginError,
      loginCancel: elements.loginCancel, loginSubmit: elements.loginSubmit
    }, { connect: backendSession.connectConfigured, disconnect: backendSession.disconnect, login: backendSession.login });
    UIMcp.initMcpUI({
      statusBadge: elements.mcpStatusBadge, statusText: elements.mcpStatusText,
      serverDetails: elements.mcpServerDetails, commandSnippet: elements.mcpTerminalCommand,
      btnCopyCmd: elements.btnMcpCopyCmd, bootstrapCard: elements.mcpBootstrapCard,
      serversCard: elements.mcpServersCard, serversCounter: elements.mcpServersCounter,
      localToolsCard: elements.mcpLocalToolsCard, localToolsCounter: elements.mcpLocalToolsCounter,
      toolsContainer: elements.mcpToolsContainer, serversList: elements.mcpServersList,
      savedAuthsList: elements.mcpSavedAuthsList, btnClearAuths: elements.btnMcpClearAuths
    });

    MCP.manager.setProfileSyncHandler(async serverId => {
      try {
        await MCP.manager.syncProfiles(serverId, {
          onServerChange: UIProfiles.confirmServerProfileSync
        });
        UIProfiles.renderProfileMenu();
        UIProfiles.syncActiveProfileTrigger();
      } catch (error) {
        console.warn('[App] Could not synchronize profiles with backend:', error);
      }
    });
    const launchChatId = BackendSession.parseLaunchChat(location.search);
    if (launchChatId) {
      const cleanParams = new URLSearchParams(location.search);
      cleanParams.delete('chat');
      const cleanQuery = cleanParams.toString();
      history.replaceState(null, '', `${location.pathname}${cleanQuery ? `?${cleanQuery}` : ''}${location.hash}`);
    }
    const startupMcpConnection = backendSession.connectStartup();
    if (launchChatId) {
      startupMcpConnection
        .then(result => (result?.success ? null : initialSessionsLoad))
        .then(() => ConversationService.switchToSession(launchChatId, getConversationServiceOptions()))
        .catch(error => console.warn('[App] Could not open the requested conversation:', error));
    }
    // Al volver a la pestaña se relee enseguida el estado vivo del servidor local (o se reconecta).
    document.addEventListener('visibilitychange', () => {
      MCP.manager.onPageVisibilityChange();
    });
    ProfileCheck.start();
    updateNewTabLink();
    // Registro del Service Worker para aceleración de arranque y soporte offline en móvil.
    UIShell.mountServiceWorker().then(async reloading => {
      if (reloading) return;
      const connection = await startupMcpConnection;
      if (!connection.success) return;
      await UIMcp.reconcileProjectServices(State.get('mcp').externalServers);
    }).catch(error => console.warn('[App] Could not check MCP services on startup:', error));

    document.documentElement.classList.add('zerochat-ready');
    console.log('💬 ZeroChat initialized with autonomous tools and local Orama knowledge.');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
