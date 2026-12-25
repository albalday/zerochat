/**
 * Aplicación principal del cliente de chat Web (ZeroChat).
 * Arranca los módulos, reúne los elementos del DOM y cablea entre ellos los eventos de la
 * interfaz. La lógica de cada área vive en su módulo; aquí solo queda la coordinación.
 */

(function () {
  'use strict';

  const {
    ChatStorage: Storage, ChatI18n: I18n, ChatDebug: Debug, ChatState: State,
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
  const getCurrentSessionId = () => State.get('sessions').activeId;
  const isBusy = () => State.isConversationBusy();

  const ELEMENT_IDS = {
    // Barra lateral de chats
    chatSidebar: 'chat-sidebar',
    btnToggleSidebar: 'btn-toggle-sidebar',
    btnCloseSidebar: 'btn-close-sidebar',
    btnSidebarNewTab: 'btn-sidebar-new-tab',
    btnSidebarNewChat: 'btn-sidebar-new-chat',
    sidebarSearchInput: 'sidebar-search-input',
    sidebarProjectFilter: 'sidebar-project-filter',
    sidebarHistorySwitch: 'sidebar-history-switch',
    sidebarChatsList: 'sidebar-chats-list',
    sidebarSearchStatus: 'sidebar-search-status',
    btnImportChatFile: 'btn-import-chat-file',
    importJsonInput: 'import-json-input',
    btnSyncChats: 'btn-sync-chats',
    btnDeleteAllChats: 'btn-delete-all-chats',
    sidebarViewChat: 'sidebar-view-chat',
    sidebarViewSettings: 'sidebar-view-settings',
    btnSidebarBackToChats: 'btn-sidebar-back-to-chats',
    btnCloseSidebarSettings: 'btn-close-sidebar-settings',
    sidebarSettingsProjectLabel: 'sidebar-settings-project-label',
    chatContainer: 'chat-container',
    // Modal de exportación
    exportModal: 'export-modal',
    btnCloseExport: 'btn-close-export',
    btnCancelExport: 'btn-cancel-export',
    btnExportMarkdown: 'btn-export-markdown',
    btnExportJson: 'btn-export-json',
    btnExportHtml: 'btn-export-html',
    btnExportPrint: 'btn-export-print',
    // Perfil activo
    headerProfileMenu: 'header-profile-menu',
    headerReadonlyBadge: 'header-readonly-badge',
    activeProfileTrigger: 'active-profile-trigger',
    activeProfileName: 'active-profile-name',
    activeProfilePopover: 'active-profile-popover',
    toggleBackgroundRun: 'toggle-background-run',
    profileBackgroundHint: 'profile-background-hint',
    activeProfileList: 'active-profile-list',
    btnMenuNewProfile: 'btn-menu-new-profile',
    btnMenuCloseProfiles: 'btn-menu-close-profiles',
    // Telemetría de contexto
    connectionTokensBadge: 'connection-tokens-badge',
    connectionTokensText: 'connection-tokens-text',
    contextHubCachePill: 'context-hub-cache-pill',
    contextHubCacheVal: 'context-hub-cache-val',
    contextHubPopover: 'context-hub-popover',
    btnCloseContextPopover: 'btn-close-context-popover',
    btnCompactContext: 'btn-compact-context',
    contextProgressBar: 'context-progress-bar',
    contextMetricUsedVal: 'context-metric-used-val',
    contextMetricLimitVal: 'context-metric-limit-val',
    contextMetricFreeVal: 'context-metric-free-val',
    contextMetricStatusVal: 'context-metric-status-val',
    contextLimitSource: 'context-limit-source',
    contextMetricCachedReadVal: 'context-metric-cached-read-val',
    contextMetricCachedWriteVal: 'context-metric-cached-write-val',
    contextMetricTurnPromptVal: 'context-metric-turn-prompt-val',
    contextMetricTurnCompletionVal: 'context-metric-turn-completion-val',
    contextMetricTurnReasoningVal: 'context-metric-turn-reasoning-val',
    contextMetricTurnTimeVal: 'context-metric-turn-time-val',
    contextMetricTurnSpeedVal: 'context-metric-turn-speed-val',
    contextMetricTurnLatencyVal: 'context-metric-turn-latency-val',
    contextSessionSection: 'context-session-section',
    contextMetricSessionPromptVal: 'context-metric-session-prompt-val',
    contextMetricSessionCachedVal: 'context-metric-session-cached-val',
    contextMetricSessionCompletionVal: 'context-metric-session-completion-val',
    contextMetricSessionReasoningVal: 'context-metric-session-reasoning-val',
    contextMetricSessionCallsVal: 'context-metric-session-calls-val',
    contextMetricSessionTimeVal: 'context-metric-session-time-val',
    // Conversación y compositor
    btnOpenSettings: 'btn-open-settings',
    btnOpenConnection: 'btn-open-connection',
    messagesList: 'messages-list',
    btnScrollBottom: 'btn-scroll-bottom',
    welcomeBanner: 'welcome-banner',
    welcomeProject: 'welcome-project',
    welcomeProjectText: 'welcome-project-text',
    chatForm: 'chat-form',
    userInput: 'user-input',
    btnSend: 'btn-send',
    btnStopStream: 'btn-stop-stream',
    btnStopAgent: 'btn-stop-agent',
    generationStatus: 'generation-status',
    btnAttachFile: 'btn-attach-file',
    planCard: 'plan-card',
    btnTogglePlan: 'btn-toggle-plan',
    planCardTitle: 'plan-card-title',
    planCardSummary: 'plan-card-summary',
    planCardList: 'plan-card-list',
    agentSupervisionNotice: 'agent-supervision-notice',
    agentSupervisionText: 'agent-supervision-text',
    attentionNotice: 'attention-notice',
    attentionNoticeText: 'attention-notice-text',
    btnDismissAttention: 'btn-dismiss-attention',
    fileInput: 'file-input',
    attachmentsContainer: 'attachments-container',
    // Razonamiento y Subagentes
    btnReasoning: 'btn-reasoning',
    reasoningSubagentsBadge: 'reasoning-subagents-badge',
    reasoningLabel: 'reasoning-label',
    reasoningSubagentsLabel: 'reasoning-subagents-label',
    reasoningModal: 'reasoning-modal',
    reasoningIntensity: 'reasoning-intensity',
    reasoningIntensityValue: 'reasoning-intensity-value',
    btnCloseReasoning: 'btn-close-reasoning',
    chkSubagents: 'chk-subagents',
    // Proyecto (cabecera)
    btnProject: 'btn-project',
    projectButtonName: 'project-button-name',
    projectModal: 'project-modal',
    projectModalTabs: 'project-modal-tabs',
    projectTabOverview: 'project-tab-overview',
    projectTabFiles: 'project-tab-files',
    btnCloseProject: 'btn-close-project',
    projectModePanel: 'project-mode-panel',
    // Panel de Debug & Logs
    btnToggleDebug: 'btn-toggle-debug',
    debugPanel: 'debug-panel',
    debugStatusIndicator: 'debug-status-indicator',
    btnCopyDebug: 'btn-copy-debug',
    btnClearDebug: 'btn-clear-debug',
    btnCloseDebug: 'btn-close-debug',
    debugLogContent: 'debug-log-content',
    chkEnableDebugMessages: 'chk-enable-debug-messages',
    debugMessagesStatusBadge: 'debug-messages-status-badge',
    // Modal de Depuración de Mensajes Salientes (Interceptor)
    debugInterceptorDialog: 'debug-interceptor-dialog',
    btnMaximizeDebugModal: 'btn-maximize-debug-modal',
    debugModalEndpointBadge: 'debug-modal-endpoint-badge',
    btnFormatDebugJson: 'btn-format-debug-json',
    btnCopyDebugJson: 'btn-copy-debug-json',
    txtDebugPayload: 'txt-debug-payload',
    debugJsonError: 'debug-json-error',
    btnDebugSendDisable: 'btn-debug-send-disable',
    btnDebugSend: 'btn-debug-send',
    btnCloseDebugModal: 'btn-close-debug-modal',
    // Modal de Configuración y perfiles
    settingsDialog: 'settings-dialog',
    settingsForm: 'settings-form',
    settingsSectionTitle: 'settings-section-title',
    settingsProjectBadge: 'settings-project-badge',
    btnCloseSettings: 'btn-close-settings',
    btnSaveSettings: 'btn-save-settings',
    btnClearAllData: 'btn-clear-all-data',
    profilesDialog: 'profiles-dialog',
    btnCloseProfiles: 'btn-close-profiles',
    settingProfileName: 'setting-profile-name',
    settingProfileDescription: 'setting-profile-description',
    profileSelectHelper: 'profile-select-helper',
    btnSaveProfile: 'btn-save-profile',
    profileActionFeedback: 'profile-action-feedback',
    profileSaveQueryHint: 'profile-save-query-hint',
    settingApiType: 'setting-api-type',
    settingApiUrl: 'setting-api-url',
    btnQueryServer: 'btn-query-server',
    btnTestProfile: 'btn-test-profile',
    serverQueryStatus: 'server-query-status',
    settingApiKey: 'setting-api-key',
    settingApiKeyLocked: 'setting-api-key-locked',
    apiKeyLockControl: 'api-key-lock-control',
    apiKeyLockedStatus: 'api-key-locked-status',
    settingModel: 'setting-model',
    modelDatalist: 'model-datalist',
    modelSelectHelper: 'model-select-helper',
    webllmParamsPanel: 'webllm-params-panel',
    profileChapterConnection: 'profile-chapter-connection',
    profileSummaryConnection: 'profile-summary-connection',
    profileSummaryWebllm: 'profile-summary-webllm',
    webllmLocalHint: 'webllm-local-hint',
    webllmHelpLink: 'webllm-help-link',
    apiKeyHintText: 'api-key-hint-text',
    apiKeyFreeHelpLink: 'api-key-free-help-link',
    mcpDirectoryRulesProject: 'mcp-directory-rules-project',
    mcpDirectoryRules: 'mcp-directory-rules',
    mcpDirectoryRulesError: 'mcp-directory-rules-error',
    btnResetDirectoryRules: 'btn-reset-directory-rules',
    settingWebllmContextWindow: 'setting-webllm-context-window',
    settingWebllmPrefillChunk: 'setting-webllm-prefill-chunk',
    settingContextWindow: 'setting-context-window',
    settingTemperature: 'setting-temperature',
    temperatureVal: 'temperature-val',
    agentToolsContainer: 'agent-tools-container',
    // Conexión con el servidor local e identificación
    settingLocalBackend: 'setting-local-backend',
    connectionRemoteFields: 'connection-remote-fields',
    settingBackendUrl: 'setting-backend-url',
    settingUseProxy: 'setting-use-proxy',
    settingProxyKeyField: 'setting-proxy-key-field',
    settingProxyKey: 'setting-proxy-key',
    btnBackendConnect: 'btn-backend-connect',
    btnBackendDisconnect: 'btn-backend-disconnect',
    backendConnectionHeader: 'backend-connection-header',
    backendConnectionTitle: 'backend-connection-title',
    backendConnectionStatus: 'backend-connection-status',
    backendConnectionError: 'backend-connection-error',
    loginDialog: 'login-dialog',
    loginForm: 'login-form',
    loginDesc: 'login-desc',
    loginUser: 'login-user',
    loginPassword: 'login-password',
    loginError: 'login-error',
    loginCancel: 'login-cancel',
    loginSubmit: 'login-submit',
    // MCP
    mcpToolsContainer: 'mcp-tools-container',
    mcpLocalToolsCard: 'mcp-local-tools-card',
    mcpLocalToolsCounter: 'mcp-local-tools-counter',
    mcpServersCard: 'mcp-servers-card',
    mcpServersCounter: 'mcp-servers-counter',
    mcpServersList: 'mcp-servers-list',
    mcpStatusBadge: 'mcp-status-badge',
    mcpStatusText: 'mcp-status-text',
    mcpServerDetails: 'mcp-server-details',
    mcpTerminalCommand: 'mcp-terminal-command',
    btnMcpCopyCmd: 'btn-mcp-copy-cmd',
    mcpBootstrapCard: 'mcp-bootstrap-card',
    mcpSavedAuthsList: 'mcp-saved-auths-list',
    btnMcpClearAuths: 'btn-mcp-clear-auths'
  };

  let elements = {};

  function cacheDomElements() {
    elements = Object.fromEntries(Object.entries(ELEMENT_IDS).map(([key, id]) => [key, document.getElementById(id)]));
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
    const session = sessionId ? State.get('sessions').list.find(item => item.id === sessionId) : null;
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

  const renderSidebarChats = () => UISidebar.renderSidebarChats(elements, State.get('sessions').list, getCurrentSessionId(), State.get('mcp').serverRuns, MCP.currentProject());

  const getActiveProfileId = () => getRuntimeConfig().activeProfile?.id || '';

  const getActiveSession = () => State.get('sessions').list.find(s => s.id === getCurrentSessionId());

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

  async function applySessionProfileAndReasoning(conversation) {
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
    if (conversation.reasoningEffort && getRuntimeConfig().reasoningEffort !== conversation.reasoningEffort) {
      Config.updateRuntime({ reasoningEffort: conversation.reasoningEffort });
    }
    UIProfiles.syncActiveProfileTrigger();
    if (missingProfile) {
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
    elements.messagesList, elements.welcomeBanner, ServerRun.getActiveRun(), State.get('mcp').focusRun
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
    const focusRun = State.get('mcp').focusRun;
    const historyUsage = agent ? MessageTurns.summarizeHistoryUsage(history) : null;
    const liveRunUsage = agent && !historyUsage && focusRun && focusRun.conversation_id === agent.id && focusRun.status === 'running'
      ? focusRun.usage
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

  /** Envía el compositor. Devuelve { text }, { error } o null si no procede enviar. */
  function handleSendMessage(sendOptions = {}) {
    const agent = activeAgentSession();
    // Lo que se envía en una conversación de agente reanuda su ejecución en el servidor, con su perfil, nunca aquí.
    if (agent && (!ServerRun.isAvailable() || (isAgentComposerLocked() && !sendOptions.resume))) return Promise.resolve(null);
    const runOnServer = Boolean(agent) || isServerRunEnabled();
    return GenerationController.handleSendMessage({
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
    renderSessionMessages(getChatHistory());
    await saveCurrentSession();
    await Dialogs.alert(t('chat_imported_success'), { type: 'success' });
  }

  // ==========================================================================
  // Modelos y perfiles
  // ==========================================================================

  function loadCachedModels() {
    return UIModels.loadCachedModels(elements, {
      apiUrl: elements.settingApiUrl.value || getRuntimeConfig().apiUrl,
      apiType: elements.settingApiType.value || getRuntimeConfig().apiType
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
    UIProfiles.syncFromConfig(elements, config);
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
    if (sectionId === 'mcp') {
      UIMcp.verifyActiveConnection().catch(error => console.warn('[App] Could not verify the MCP connection:', error));
    }
  }

  // ==========================================================================
  // Escuchadores de Eventos
  // ==========================================================================

  function setupEventListeners() {
    UIShell.mount({
      elements,
      isMobile: UISidebar.isMobile,
      onDismissProfiles: () => UIProfiles.closeProfilesModal(false),
      onDismissSettings: () => UISettings.closeSettingsPanelOnly(elements),
      onDismissSidebar: () => {
        if (!elements.debugPanel.hidden) {
          Debug.togglePanel(false);
          return true;
        }
        if (!elements.contextHubPopover.hidden) {
          elements.btnCloseContextPopover.click();
          return true;
        }
        if (!UISidebar.isMobile() || elements.chatSidebar.classList.contains('sidebar-hidden')) return false;
        if (elements.chatSidebar.classList.contains('mode-settings')) {
          UISidebar.setSidebarMode(elements, 'chat');
        } else {
          UISidebar.closeSidebar(elements);
        }
        return true;
      },
      onNavigatePreviousSession: navigatePreviousSession
    });

    UIComposer.mount(elements, {
      onSendMessage: handleSendMessage,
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
      searchConversations: (query, onProgress) => Storage.searchConversations(query, { onProgress }),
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
      onOpen: () => {
        renderProjectPanel();
        // Al abrirlo se releen las normas y el estado del proyecto: el diálogo no tiene botón de recarga.
        UIProject.refreshProjectContext();
      },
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
      getRuntimeConfig,
      callbacks: {
        loadCachedModels,
        populateProfileSelector: id => UIProfiles.populateProfileSelector(id)
      }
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
      if (await UIModels.handleQueryServer(elements, getRuntimeConfig())) {
        UIProfiles.setProfileQueryState(true);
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

  const MAX_SESSION_BACK_HISTORY = 20;
  const sessionBackStack = [];
  let lastTrackedSessionId = null;
  let navigatingBackSession = false;

  async function navigatePreviousSession() {
    if (GenerationController.isGenerating()) return false;
    const { activeId, list } = State.get('sessions');
    const savedIds = new Set(list.map(item => item.id));
    while (sessionBackStack.length > 0) {
      const target = sessionBackStack.pop();
      if (target === '') {
        if (!savedIds.has(activeId)) continue;
        navigatingBackSession = true;
        try {
          createNewSession();
        } finally {
          navigatingBackSession = false;
        }
        return true;
      }
      if (target === activeId || !savedIds.has(target)) continue;
      navigatingBackSession = true;
      try {
        await ConversationService.switchToSession(target, { ...getConversationServiceOptions(), confirmProjectSwitch: true });
      } finally {
        navigatingBackSession = false;
      }
      return true;
    }
    return false;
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
    lastTrackedSessionId = State.get('sessions').activeId;
    State.subscribe(state => state.sessions.activeId, nextId => {
      const prevId = lastTrackedSessionId;
      lastTrackedSessionId = nextId;
      if (!navigatingBackSession && prevId && nextId && prevId !== nextId) {
        const list = State.get('sessions').list;
        const prevSaved = list.some(item => item.id === prevId);
        const nextSaved = list.some(item => item.id === nextId);
        const entry = prevSaved ? prevId : (nextSaved ? '' : null);
        if (entry !== null && sessionBackStack[sessionBackStack.length - 1] !== entry) {
          sessionBackStack.push(entry);
          if (sessionBackStack.length > MAX_SESSION_BACK_HISTORY) sessionBackStack.shift();
        }
      }
      syncComposerBusyControls();
      syncCompactButton();
      syncLiveServerRun();
      ServerRun.refreshLiveState().catch(() => { /* sin servidor no hay ejecuciones; la espera del estado vivo lo reintenta */ });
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

    // Lo que la ejecución va grabando se trae de SQLite: la página muestra siempre la conversación grabada.
    State.subscribe(state => state.mcp.focusRun, focusRun => {
      syncLiveServerRun();
      if (!ServerRun.hasNewerSavedSteps(focusRun) || isBusy()) return;
      ConversationService.reloadActiveSession(getConversationServiceOptions())
        .catch(error => console.warn('[App] Could not reload the server conversation:', error));
    });

    State.subscribe(
      state => state.mcp.serverRuns,
      (serverRuns, previousRuns) => {
        const finishedIds = ServerRun.finishedRunIds(previousRuns, serverRuns);

        renderSidebarChats();
        syncTurnControls();
        syncLiveServerRun();

        if (finishedIds.length === 0) return;
        const activeId = getCurrentSessionId();
        if (finishedIds.includes(activeId)) {
          // Esperar al usuario o fallar ya lo avisa el recuento de atención.
          const finishedRun = serverRuns.find(run => run.conversationId === activeId);
          if (!ServerRun.needsAttention(finishedRun?.status)) TabAlert.notifyDone();
          ConversationService.reloadActiveSession(getConversationServiceOptions(), { force: true })
            .catch(error => console.warn('[App] Could not reload completed server conversation:', error));
        }
        if (finishedIds.length === 1 && finishedIds[0] === activeId) return;
        ConversationService.loadSessionsFromStorage(getConversationServiceOptions())
          .catch(error => console.warn('[App] Could not refresh sessions after server run:', error));
      }
    );

    // La barra muestra las conversaciones del proyecto actual: se repinta al conectar o cambiar de proyecto.
    State.subscribe(state => ({ status: state.mcp.status, cwd: state.mcp.status === 'connected' ? state.mcp.serverInfo?.cwd || '' : '' }), () => {
      renderSidebarChats();
      updateNewTabLink();
      UISettings.syncProjectScopeLabels(elements);
      UISettings.refreshVisibleProjectSecrets(elements);
      UISettings.refreshVisibleSkills(elements);
      UISettings.refreshVisibleInstructions(elements);
    });
    // Cambios en SQLite fuera de esta pestaña (p. ej. zerochat --prompt u otra pestaña) refrescan el historial.
    State.subscribe(state => state.mcp.conversationsRev, (rev, previousRev) => {
      if (rev && previousRev && rev !== previousRev && !MCP.manager.consumeLocalConversationsRev(rev)) {
        ConversationService.loadSessionsFromStorage(getConversationServiceOptions())
          .catch(error => console.warn('[App] Could not refresh sessions from backend:', error));
      }
    });
    State.subscribe(state => getAttentionCounts(state.sessions, state.mcp), syncAttention);
    syncAttention(getAttentionCounts());
    State.subscribe(state => {
      const active = state.sessions.list.find(item => item.id === state.sessions.activeId);
      return active?.title || active?.agent || '';
    }, title => TabAlert.setChatTitle(title));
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
    loadCachedModels();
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
      if (document.visibilityState !== 'visible') return;
      MCP.manager.onPageVisible();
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
