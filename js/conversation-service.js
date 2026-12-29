/**
 * Servicio de Dominio para Gestión de Conversaciones y Sesiones de Chat (ZeroChat).
 * Coordina el ciclo de vida de las sesiones (crear, guardar, renombrar, borrar, cambiar de sesión,
 * bifurcar ramas / branching y persistir en State y Storage).
 *
 * Las opciones que recibe cada operación son los callbacks de app.js: los de presentación
 * (renderSessionMessages, renderSidebarChats, onSessionReset, onSessionSwitched, resetComposerInput
 * y closeMobileSidebar) y los que leen la interfaz (isServerMode y getProject).
 * El servicio no toca el DOM.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./message-turns.js'));
  } else {
    root.ChatConversationService = factory(root.ChatUtils, root.ChatI18n, root.ChatMessageTurns);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils, I18n, MessageTurns) {
  'use strict';

  const { resolveDep, createId, clone, projectName, NO_PROJECT_NAME } = Utils;
  const { t } = I18n;

  const getState = () => resolveDep('ChatState', './state.js');
  const getStorage = () => resolveDep('ChatStorage', './storage.js');
  const getBackendClient = () => resolveDep('ChatMCP', './mcp.js').manager.client;
  const getDialogs = () => resolveDep('ChatDialogs', './ui-dialogs.js');
  const getEngine = () => resolveDep('ChatEngine', './chat-engine.js');
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getGenerationController = () => resolveDep('ChatGenerationController', './generation-controller.js');

  const getHistory = () => getState().get('messages');
  const getActiveSessionId = () => getState().get('sessions').activeId;
  const getSavedSessions = () => getState().get('sessions').list;

  function createInitialChatHistory() {
    const Engine = getEngine();
    return [{
      id: 'system_root',
      role: 'system',
      content: '',
      contextDateAnchor: Engine.getConversationDateAnchor()
    }];
  }

  async function blockSessionTransitionIfBusy(messageKey, { onOpenNewTab } = {}) {
    if (!getState().isConversationBusy()) return false;
    if (typeof onOpenNewTab === 'function') {
      const accepted = await getDialogs().confirm(t(messageKey), {
        title: t('notice_warning'),
        type: 'warning',
        acceptText: t('chat_open_new_tab')
      });
      if (accepted) onOpenNewTab();
      return true;
    }
    await getDialogs().alert(t(messageKey));
    return true;
  }

  async function activateConversation(sessionId, history, blockedMessageKey, options) {
    if (!getState().replaceConversation({ sessionId, messages: history }).ok) {
      await getDialogs().alert(t(blockedMessageKey));
      return false;
    }
    options.onSessionReset();
    return true;
  }

  /** Muestra la sesión activa tras cambiarla; en móvil cierra la barra lateral. */
  function showActiveSession(options, { resetComposer }) {
    options.renderSessionMessages(getHistory());
    options.renderSidebarChats();
    if (resetComposer) options.resetComposerInput();
    options.closeMobileSidebar();
  }

  let loadSessionsSeq = 0;
  let sessionsRead = null;

  function readSessionsList() {
    const client = getBackendClient();
    const revision = client ? getState().get('mcp').conversationsRev : JSON.stringify(getSavedSessions());
    const key = [client, revision];
    if (sessionsRead && key.every((part, index) => part === sessionsRead.key[index])) return sessionsRead.promise;
    const promise = getStorage().getConversationsList().catch(async error => {
      console.warn('[ConversationService] Could not load saved conversations:', error);
      await getDialogs().alert(t('chat_storage_read_error'), { type: 'error' });
      return [];
    }).finally(() => {
      if (sessionsRead?.promise === promise) sessionsRead = null;
    });
    sessionsRead = { key, promise };
    return promise;
  }

  async function loadSessionsFromStorage(options) {
    const seq = ++loadSessionsSeq;
    const sessions = await readSessionsList();
    if (seq !== loadSessionsSeq) return;
    if (getHistory().length > 0) {
      getState().set('sessions', { activeId: getActiveSessionId(), list: sessions });
      options.renderSidebarChats();
      return;
    }
    getState().replaceConversation({ sessionId: createId('session'), sessions, messages: createInitialChatHistory() });
    options.renderSessionMessages(getHistory());
    options.renderSidebarChats();
  }

  function deriveTitle(history) {
    const firstUser = history.find(message => message.role === 'user');
    const candidate = String(firstUser?.content || '').split('\n')[0].replace(/[#*`_>[\]]/g, '').trim();
    return candidate.length > 35 ? `${candidate.substring(0, 32)}…` : candidate;
  }

  /**
   * Modo servidor, perfil (siempre id) y razonamiento de una sesión: prevalecen `overrides`, luego lo
   * guardado en `base` (para no pisar chats existentes con el estado global) y por último el estado activo.
   */
  function resolveSessionMode(options, base, overrides = {}) {
    const serverRun = overrides.serverRun !== undefined ? Boolean(overrides.serverRun) : options.isServerMode();
    const activeConfig = getConfig().getActive();
    const activeProfile = activeConfig?.activeProfile;
    const { DEFAULT_SERVER_PROFILE_ID } = resolveDep('ChatProfileRepository', './profile-repository.js');
    const profileId = overrides.profileId || base?.profileId || activeProfile?.id || (serverRun ? DEFAULT_SERVER_PROFILE_ID : '');
    const reasoningEffort = overrides.reasoningEffort || base?.reasoningEffort || activeConfig?.reasoningEffort || '';
    return { serverRun, profileId, ...(reasoningEffort ? { reasoningEffort } : {}) };
  }

  /**
   * Construye la cabecera de una sesión (título, fechas, proyecto, perfil y modo servidor)
   * conservando los datos fijos (`createdAt`, `project`, `title`) cuando `existing` ya existe.
   */
  function buildSessionMetadata({ sessionId, existing = null, history = [], options = {}, overrides = {}, now = Date.now() }) {
    // El proyecto se fija al crear la conversación: la del directorio del servidor en ese momento.
    const project = existing ? '' : options.getProject();
    const session = {
      ...(existing || { id: sessionId, title: '', createdAt: now, ...(project ? { project } : {}) }),
      updatedAt: now,
      messageCount: history.length,
      ...resolveSessionMode(options, existing, overrides)
    };
    if (!session.title) session.title = deriveTitle(history) || t('chat_untitled');
    return session;
  }

  let cleanSession = null;
  // Dos guardados del mismo chat pueden empezar en el mismo milisegundo.
  const pendingSaves = new Map();
  let reloadSessionSeq = 0;
  let conversationRead = null;

  const historySignature = history => JSON.stringify(history);
  const isSessionServerRunning = sessionId => resolveDep('ChatServerRun', './server-run.js').isSessionRunning(sessionId);

  async function saveCurrentSession(options, overrides = {}) {
    const State = getState();
    const Storage = getStorage();
    const history = getHistory();
    const sessionId = getActiveSessionId();
    if (!overrides.serverRun && isSessionServerRunning(sessionId)) {
      options.renderSidebarChats();
      return;
    }

    const existing = getSavedSessions().find(session => session.id === sessionId);
    if (!history.some(message => message.role === 'user' || message._isSummaryBlock)) {
      if (existing) {
        State.removeSession(sessionId);
        try {
          await Storage.deleteConversation(sessionId);
        } catch (error) {
          console.warn('[ConversationService] Could not delete empty conversation:', error);
        }
        options.renderSidebarChats();
      }
      return;
    }

    const signature = historySignature(history);
    if (Object.keys(overrides).length === 0 && existing && cleanSession?.id === sessionId && cleanSession.signature === signature) {
      return;
    }

    const session = buildSessionMetadata({ sessionId, existing, history, options, overrides });

    const serverRunStart = Boolean(overrides.serverRun);
    pendingSaves.set(sessionId, session);
    State.saveSessionMetadata(session);
    try {
      const saved = await Storage.saveConversation(session, history, { deferLocal: serverRunStart });
      const current = getSavedSessions().find(item => item.id === sessionId);
      if (pendingSaves.get(sessionId) === session && current?.updatedAt === session.updatedAt && current.title === session.title) {
        if (Number.isFinite(saved?.updatedAt) && saved.updatedAt !== session.updatedAt) {
          State.saveSessionMetadata({ id: sessionId, updatedAt: saved.updatedAt });
        }
        cleanSession = { id: sessionId, signature };
      }
    } catch (error) {
      console.warn('[ConversationService] Could not save conversation:', error);
      if (serverRunStart) throw error;
      await getDialogs().alert(t('chat_storage_save_error'), { type: 'error' });
    } finally {
      if (pendingSaves.get(sessionId) === session) pendingSaves.delete(sessionId);
    }
    if (serverRunStart) setTimeout(() => options.renderSidebarChats(), 0);
    else options.renderSidebarChats();
  }

  /** Conversación de un agente de --run-file: se supervisa, no se conversa en ella. */
  const isAgentConversation = session => Boolean(session?.agent);

  async function switchToSession(sessionId, options) {
    const { force = false, saveCurrent = true, confirmProjectSwitch = false } = options;
    if (!force && sessionId === getActiveSessionId()) {
      options.closeMobileSidebar();
      return true;
    }
    const onOpenNewTab = typeof options.openInNewTab === 'function' ? () => options.openInNewTab(sessionId) : null;
    if (await blockSessionTransitionIfBusy('chat_switch_blocked_generating', { onOpenNewTab })) return false;

    const targetSession = getSavedSessions().find(session => session.id === sessionId);
    // Supervisar un agente no cambia el proyecto de la pestaña: no hay nada que confirmar.
    if (confirmProjectSwitch && targetSession && !isAgentConversation(targetSession) && getState().get('mcp').status === 'connected') {
      const currentProject = options.getProject();
      const targetProject = targetSession.project || '';
      if (targetProject !== currentProject) {
        const name = targetProject ? projectName(targetProject) : NO_PROJECT_NAME;
        if (!await getDialogs().confirm(t('chat_switch_project_confirm', { name }))) return false;
        if (await blockSessionTransitionIfBusy('chat_switch_blocked_generating', { onOpenNewTab })) return false;
      }
    }

    if (saveCurrent) await saveCurrentSession(options);

    const loaded = await readConversation(sessionId);
    if (!loaded) return false;
    const { conversation, history } = loaded;

    if (!await activateConversation(conversation.id, history, 'chat_switch_blocked_generating', options)) return false;
    recordLoadedConversation(conversation, history);
    showActiveSession(options, { resetComposer: false });
    await options.onSessionSwitched(conversation);
    return true;
  }

  /** Lee una conversación guardada con su historial listo para mostrar; avisa y devuelve null si no se puede. */
  async function readConversation(sessionId) {
    let conversation = null;
    try {
      conversation = await getStorage().getConversation(sessionId);
    } catch (error) {
      console.warn('[ConversationService] Could not read conversation:', error);
      const notDownloaded = error?.code === getStorage().CONVERSATION_NOT_DOWNLOADED;
      await getDialogs().alert(t(notDownloaded ? 'chat_not_downloaded' : 'chat_storage_read_error'), { type: 'error' });
      return null;
    }
    if (!conversation) return null;
    const history = conversation.history.length > 0 ? [...conversation.history] : createInitialChatHistory();
    getEngine().ensureConversationDate(history, conversation.createdAt);
    return { conversation, history };
  }

  /** La conversación mostrada coincide con la guardada; su cabecera leída se fusiona con la de la lista. */
  function recordLoadedConversation(conversation, history) {
    cleanSession = { id: conversation.id, signature: historySignature(history) };
    const { history: _history, ...header } = conversation;
    getState().saveSessionMetadata({ ...header, messageCount: history.length });
  }

  function readActiveConversation(sessionId) {
    const { serverRuns, conversationsRev } = getState().get('mcp');
    const run = serverRuns.find(item => item.conversationId === sessionId);
    const key = [getBackendClient(), sessionId, conversationsRev, run?.conversationUpdatedAt];
    if (conversationRead && key.every((part, index) => part === conversationRead.key[index])) return conversationRead.promise;
    const promise = readConversation(sessionId).finally(() => {
      if (conversationRead?.promise === promise) conversationRead = null;
    });
    conversationRead = { key, promise };
    return promise;
  }

  /**
   * Trae lo que una ejecución en el servidor grabó en la conversación abierta. Es la misma conversación,
   * no un cambio: solo se sustituyen los mensajes y la cabecera, y siguen abiertos los diálogos, paneles y
   * adjuntos (al vaciar los avisos se cerraba, p. ej., la petición de un secreto a medio escribir).
   */
  async function reloadActiveSession(options, { force = false } = {}) {
    const sessionId = getActiveSessionId();
    const seq = ++reloadSessionSeq;
    const loaded = await readActiveConversation(sessionId);
    if (!loaded) return false;
    // Mientras se leía pudo cambiarse de conversación, empezar una inferencia o llegar una recarga más reciente.
    if (seq !== reloadSessionSeq || getActiveSessionId() !== sessionId || getState().isConversationBusy()) return false;
    const current = getSavedSessions().find(session => session.id === sessionId);
    if (!force && current?.updatedAt && loaded.conversation.updatedAt && loaded.conversation.updatedAt < current.updatedAt) return false;
    getState().replaceMessages(loaded.history);
    recordLoadedConversation(loaded.conversation, loaded.history);
    options.renderSessionMessages(getHistory());
    options.renderSidebarChats();
    return true;
  }

  async function createNewSession(options) {
    const { saveCurrent = true } = options;
    const onOpenNewTab = typeof options.openInNewTab === 'function' ? () => options.openInNewTab() : null;
    if (await blockSessionTransitionIfBusy('chat_new_blocked_generating', { onOpenNewTab })) return false;
    // showActiveSession repinta la barra justo después: evitamos el repintado intermedio al guardar.
    if (saveCurrent) await saveCurrentSession({ ...options, renderSidebarChats: () => {} });
    if (!await activateConversation(createId('session'), createInitialChatHistory(), 'chat_new_blocked_generating', options)) return false;
    showActiveSession(options, { resetComposer: true });
    return true;
  }

  /** Índice del último mensaje del historial que pertenece a la respuesta de anclaje. */
  function getBranchBoundaryIndex({ msgId, baseId, explicitIds }, history) {
    const messageIds = new Set([...explicitIds, msgId, baseId].filter(Boolean));
    let boundary = -1;
    history.forEach((message, index) => {
      if (messageIds.has(message.id) || messageIds.has(MessageTurns.extractBaseId(message.id))) boundary = index;
    });
    return boundary;
  }

  /** Copia profunda de los mensajes con identificadores propios de la sesión destino. */
  function renumberForSession(messages, sessionId) {
    return clone(messages).map((message, index) => ({ ...message, id: `msg_${sessionId}_${index}` }));
  }

  function cloneBranchHistory(history, boundary, sessionId) {
    return renumberForSession(MessageTurns.sanitizeTurnBoundaries(history.slice(0, boundary + 1)), sessionId);
  }

  function shouldOfferBranchSummary(history, boundary) {
    const dialogue = history.slice(0, boundary + 1).filter(message => message.role !== 'system');
    return dialogue.filter(message => message.role === 'user').length >= 2 || dialogue.length >= 4;
  }

  /**
   * Compacta `messages` con la misma compactación que un turno (ChatEngine.createHistoryCompaction): perfil activo,
   * modo proyecto e interceptor de depuración. `extraOptions` añade opciones de compressHistory.
   */
  async function compressWithTurnCompaction(messages, signal, options, extraOptions = {}) {
    const config = getConfig().getActive();
    const activeProfile = await resolveDep('ChatProfileRepository', './profile-repository.js').load(config.activeProfile?.id);
    const { projectContext } = resolveDep('ChatProjectContext', './project-context.js').turnContext(config);
    const compaction = getEngine().createHistoryCompaction({
      config,
      apiKey: activeProfile?.settings?.apiKey || '',
      projectContext,
      signal,
      onBeforeRequest: config.enableDebugMessages ? options.openDebugInterceptorModal : null
    });
    return resolveDep('ChatContextManager', './context-manager.js').compressHistory({
      messages,
      summarizeFn: compaction.summarizeFn,
      options: { ...compaction.options, ...extraOptions }
    });
  }

  /** Historial de la rama con el contexto previo resumido; null si no se pudo resumir. */
  async function summarizeBranchHistory(history, boundary, sessionId, signal, options) {
    // La respuesta de anclaje se conserva literal tras el resumen, así que no se resume.
    const compacted = await compressWithTurnCompaction(history.slice(0, boundary), signal, options, { keepActiveTurn: false });
    return compacted.compressed
      ? renumberForSession(MessageTurns.sanitizeTurnBoundaries([...compacted.messages, history[boundary]]), sessionId)
      : null;
  }

  /**
   * Compacta a petición la conversación activa en un bloque de resumen (fuera de un turno en marcha,
   * todos los turnos ya cerrados pasan al resumen). Mientras resume, la conversación está ocupada y el
   * botón de parar lo cancela. Devuelve true si se compactó.
   */
  async function compactCurrentSession(options) {
    const State = getState();
    const sessionId = getActiveSessionId();
    const activeSession = getSavedSessions().find(session => session.id === sessionId);
    // Una conversación de agente es de solo lectura y una con ejecución en servidor activa la escribe el servidor.
    if (isAgentConversation(activeSession) || isSessionServerRunning(sessionId)) return false;
    if (await blockSessionTransitionIfBusy('chat_new_blocked_generating')) return false;
    let result = null;
    let cancelled = false;
    try {
      result = await getGenerationController().runCancellableTask(async signal => {
        State.setGenerationStatus({ phase: 'custom', text: t('chat_compact_running') });
        const compacted = await compressWithTurnCompaction(getHistory(), signal, options, { keepActiveTurn: false });
        cancelled = signal.aborted;
        return compacted;
      });
    } catch (error) {
      console.warn('[ConversationService] Could not compact conversation:', error);
    } finally {
      State.clearGenerationStatus();
    }
    if (cancelled) return false;
    if (!result?.compressed) {
      await getDialogs().alert(t('chat_compact_failed'), { type: 'error' });
      return false;
    }
    if (getActiveSessionId() !== sessionId || State.isConversationBusy() || isSessionServerRunning(sessionId)) return false;
    // Es la misma conversación: se sustituyen los mensajes y la telemetría sin borrar adjuntos, avisos ni depuración.
    State.replaceMessages(result.messages);
    State.set('telemetry', { stats: null });
    options.renderSessionMessages(getHistory());
    options.renderSidebarChats();
    await saveCurrentSession(options);
    return true;
  }

  /** Decide si la rama se resume; null si el usuario cancela la bifurcación. */
  async function askBranchMode(history, boundary) {
    if (!shouldOfferBranchSummary(history, boundary)) return { summarize: false };
    const decision = await getDialogs().confirm(t('chat_branch_dialog_message'), {
      title: t('chat_branch_dialog_title'),
      acceptText: t('chat_branch_dialog_accept'),
      cancelText: t('notice_cancel'),
      checkbox: t('chat_branch_dialog_checkbox'),
      checkboxDefault: true
    });
    return decision.accepted ? { summarize: decision.checkboxChecked } : null;
  }

  /**
   * Historial de una rama resumida. Si el resumen falla, ofrece bifurcar con el historial
   * completo; null si se cancela o la conversación quedó ocupada. `onSummarizing(active)` muestra
   * y retira el indicador de progreso en la respuesta de anclaje.
   */
  async function buildSummarizedBranchHistory(history, boundary, sessionId, options) {
    const { onSummarizing } = options;
    const State = getState();
    onSummarizing(true);
    let cancelled = false;
    let summarized = null;
    try {
      // Mientras se resume, la conversación cuenta como ocupada y el botón de parar la cancela.
      summarized = await getGenerationController().runCancellableTask(async signal => {
        State.setGenerationStatus({ phase: 'custom', text: t('chat_branch_summarizing') });
        const result = await summarizeBranchHistory(history, boundary, sessionId, signal, options);
        cancelled = signal.aborted;
        return result;
      });
    } catch (err) {
      console.warn('[ConversationService] Could not summarize the branch history:', err);
    } finally {
      State.clearGenerationStatus();
      onSummarizing(false);
    }

    if (cancelled || await blockSessionTransitionIfBusy('chat_new_blocked_generating')) return null;
    if (summarized) return summarized;
    const useFullHistory = await getDialogs().confirm(t('chat_branch_summary_failed'), {
      title: t('chat_branch_dialog_title'),
      acceptText: t('chat_branch_dialog_accept'),
      cancelText: t('notice_cancel')
    });
    return useFullHistory ? cloneBranchHistory(history, boundary, sessionId) : null;
  }

  /**
   * Crea una rama de la conversación hasta la respuesta `anchor` ({ msgId, baseId, explicitIds },
   * de ChatUIConversation.getMessageRef). `options.onSummarizing` pinta el progreso del resumen.
   */
  async function createConversationBranch(anchor, options) {
    if (await blockSessionTransitionIfBusy('chat_new_blocked_generating')) return false;

    const history = getHistory();
    const boundary = getBranchBoundaryIndex(anchor, history);
    if (boundary < 0) return false;

    await saveCurrentSession(options);
    if (await blockSessionTransitionIfBusy('chat_new_blocked_generating')) return false;

    const mode = await askBranchMode(history, boundary);
    if (!mode || await blockSessionTransitionIfBusy('chat_new_blocked_generating')) return false;

    const { list, activeId } = getState().get('sessions');
    const parentSession = list.find(session => session.id === activeId);
    const branchSessionId = createId('session');
    const branchHistory = mode.summarize
      ? await buildSummarizedBranchHistory(history, boundary, branchSessionId, options)
      : cloneBranchHistory(history, boundary, branchSessionId);
    if (!branchHistory) return false;

    const now = Date.now();
    const branchSession = {
      id: branchSessionId,
      title: t('chat_branch_title', { title: parentSession?.title || t('chat_untitled') }),
      createdAt: now,
      updatedAt: now,
      messageCount: branchHistory.length,
      ...resolveSessionMode(options, parentSession),
      // La rama es del mismo proyecto que la conversación de la que sale.
      ...(parentSession?.project ? { project: parentSession.project } : {})
    };

    const Storage = getStorage();
    try {
      await Storage.saveConversation(branchSession, branchHistory);
    } catch (error) {
      console.warn('[ConversationService] Could not save branch conversation:', error);
      await getDialogs().alert(t('chat_branch_error'), { type: 'error' });
      return false;
    }
    if (!await activateConversation(branchSessionId, branchHistory, 'chat_new_blocked_generating', options)) {
      try {
        await Storage.deleteConversation(branchSessionId);
      } catch (_) { /* intento de limpieza */ }
      return false;
    }
    getState().saveSessionMetadata(branchSession);
    showActiveSession(options, { resetComposer: true });
    await options.onSessionSwitched(branchSession);
    return true;
  }

  async function deleteSession(sessionId, options) {
    const isActive = () => sessionId === getActiveSessionId();
    if (isActive() && await blockSessionTransitionIfBusy('chat_delete_blocked_generating')) return;
    if (!await getDialogs().confirm(t('chat_delete_confirm'))) return;
    if (isActive() && await blockSessionTransitionIfBusy('chat_delete_blocked_generating')) return;

    const activeId = getActiveSessionId();
    const deleted = getSavedSessions().find(session => session.id === sessionId);
    // Sale de la lista solo si se borró del almacenamiento: si falla, sigue visible y se puede reintentar.
    try {
      await getStorage().deleteConversation(sessionId);
    } catch (error) {
      console.warn('[ConversationService] Could not delete conversation:', error);
      await getDialogs().alert(t('chat_delete_history_err'), { type: 'error' });
      return;
    }
    if (!getState().removeSession(sessionId).ok) {
      await getDialogs().alert(t('chat_delete_blocked_generating'));
      return;
    }

    // La abierta se sustituye por otra de su mismo historial (chats o agentes) y proyecto, o por un chat nuevo:
    // borrar no salta de un historial a otro ni cambia el proyecto del servidor sin confirmarlo.
    const remaining = getSavedSessions();
    const substitute = remaining.find(session => Boolean(session.agent) === Boolean(deleted?.agent)
      && (session.project || '') === (deleted?.project || ''));
    if (activeId === sessionId && substitute) {
      await switchToSession(substitute.id, { ...options, force: true, saveCurrent: false });
    } else if (activeId === sessionId || remaining.length === 0) {
      await createNewSession({ ...options, saveCurrent: false });
    } else {
      options.renderSidebarChats();
    }
  }

  /** Elimina localmente todas las conversaciones de un proyecto ya borrado en el servidor. */
  async function removeProjectSessions(projectPath, deletedIds, options) {
    const activeId = getActiveSessionId();
    const ids = new Set(deletedIds || []);
    for (const session of getSavedSessions()) {
      if (session.project === projectPath) ids.add(session.id);
    }
    let activeDeleted = false;
    for (const id of ids) {
      if (id === activeId) activeDeleted = true;
      await getStorage().deleteConversation(id).catch(error => console.warn(`[ConversationService] Could not delete conversation ${id}:`, error));
      getState().removeSession(id);
    }
    const remaining = getSavedSessions();
    if (remaining.length === 0 || activeDeleted) {
      await createNewSession({ ...options, saveCurrent: false });
    } else {
      options.renderSidebarChats();
    }
  }

  /**
   * Borra las conversaciones del historial a la vista (`isAgentsHistory()`: las de agentes o los chats, nunca
   * los dos) en el conjunto del filtro: todas si `getSelectedProject()` devuelve `null`, las de la carpeta general
   * si devuelve `''`, o las de ese proyecto. La vista de tareas pendientes (`undefined`) no se borra en bloque.
   */
  async function deleteAllSessions(options) {
    const targetProject = options.getSelectedProject();
    if (targetProject === undefined) return;
    const agents = options.isAgentsHistory();
    const inTarget = session => Boolean(session.agent) === agents
      && (targetProject === null || (session.project || '') === targetProject);
    const targetSessions = getSavedSessions().filter(inTarget);
    if (targetSessions.length === 0) return;
    const includesActive = () => targetSessions.some(session => session.id === getActiveSessionId());
    if (includesActive() && await blockSessionTransitionIfBusy('chat_delete_blocked_generating')) return;
    const count = targetSessions.length;
    const message = targetProject === null
      ? t(agents ? 'chat_delete_all_agents_confirm' : 'chat_delete_all_confirm', { count })
      : t(agents ? 'chat_delete_project_agents_confirm' : 'chat_delete_project_confirm', { name: targetProject ? projectName(targetProject) : NO_PROJECT_NAME, count });
    if (!await getDialogs().confirm(message)) return;
    if (includesActive() && await blockSessionTransitionIfBusy('chat_delete_blocked_generating')) return;

    try {
      await getStorage().deleteConversations({ project: targetProject, agents });
    } catch (error) {
      console.warn('[ConversationService] Could not delete conversations:', error);
      await getDialogs().alert(t('chat_delete_history_err'), { type: 'error' });
      return;
    }
    const activeId = getActiveSessionId();
    const list = getSavedSessions().filter(session => !inTarget(session));
    const keepActive = list.some(session => session.id === activeId);
    getState().set('sessions', { activeId: keepActive ? activeId : null, list });
    if (keepActive) options.renderSidebarChats();
    else await createNewSession({ ...options, saveCurrent: false });
  }

  async function renameSession(sessionId, options) {
    const current = getSavedSessions().find(session => session.id === sessionId);
    if (!current) return;
    const newTitle = (await getDialogs().prompt(t('prompt_rename_conversation'), current.title))?.trim();
    if (!newTitle) return;
    // La sesión pudo borrarse mientras el diálogo estaba abierto.
    const session = getSavedSessions().find(item => item.id === sessionId);
    if (!session) return;
    try {
      await getStorage().renameConversation(sessionId, newTitle);
      getState().saveSessionMetadata({ ...session, title: newTitle, updatedAt: Date.now() });
    } catch (error) {
      console.warn('[ConversationService] Could not rename conversation:', error);
      const notDownloaded = error?.code === getStorage().CONVERSATION_NOT_DOWNLOADED;
      await getDialogs().alert(t(notDownloaded ? 'chat_not_downloaded' : 'chat_storage_save_error'), { type: 'error' });
    }
    options.renderSidebarChats();
  }

  return {
    isAgentConversation,
    blockSessionTransitionIfBusy,
    loadSessionsFromStorage,
    buildSessionMetadata,
    saveCurrentSession,
    switchToSession,
    reloadActiveSession,
    createNewSession,
    createConversationBranch,
    compactCurrentSession,
    deleteSession,
    removeProjectSessions,
    deleteAllSessions,
    renameSession
  };
}));
