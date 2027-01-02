/**
 * Control de la ejecución en servidor: el agente de una conversación corre en zerochat.py y la página
 * sigue su estado vivo (`mcp.serverRuns`, que mantiene ChatMCP). Decide si la ejecución en servidor está
 * disponible, qué ejecución corresponde a la conversación activa, si esta bloquea el compositor, qué
 * ejecuciones han terminado, cuáles necesitan atención y si hay pasos grabados que la página aún no muestra;
 * arranca y cancela ejecuciones con la política de herramientas vigente.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'));
  } else {
    root.ChatServerRun = factory(root.ChatUtils);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  const { resolveDep } = Utils;
  const getState = () => resolveDep('ChatState', './state.js');
  const getMcpManager = () => resolveDep('ChatMCP', './mcp.js').manager;
  const getToolSecurity = () => resolveDep('ChatToolSecurity', './tool-security.js').manager;

  // Estados que esperan una acción del usuario, los mismos que AGENT_ATTENTION_STATUSES del servidor. Un error
  // cuenta hasta que la conversación se relanza o se borra: abrirla no lo limpia.
  const ATTENTION_STATUSES = Object.freeze(['needs_input', 'error']);

  const getRuns = () => getState().get('mcp').serverRuns;
  const getPendingStarts = () => getState().get('mcp').pendingServerStarts || [];
  const getActiveId = () => getState().getActiveSessionId();

  // El turnId provisional de cada arranque en curso, para reatarse al runId real cuando llega.
  const pendingStartTurns = new Map();

  function isPendingStart(conversationId) {
    return Boolean(conversationId) && getPendingStarts().includes(conversationId);
  }

  function setPendingStart(conversationId, active, turnId = '') {
    if (!conversationId) return;
    if (active && turnId) pendingStartTurns.set(conversationId, String(turnId));
    else pendingStartTurns.delete(conversationId);
    const current = getPendingStarts();
    const has = current.includes(conversationId);
    if (Boolean(active) === has) return;
    const next = active ? [...current, conversationId] : current.filter(id => id !== conversationId);
    getState().set('mcp', { pendingServerStarts: next });
  }

  /** El turnId provisional del arranque en curso de `conversationId`, o ''. */
  function getPendingStartTurnId(conversationId) {
    return isPendingStart(conversationId) ? (pendingStartTurns.get(conversationId) || '') : '';
  }

  /** La ejecución en servidor exige el servidor local conectado. */
  function isAvailable() {
    return getState().get('mcp').status === 'connected';
  }

  /** La conversación se guardó como ejecución en servidor o tiene una en el estado vivo. */
  function isServerConversation(conversation) {
    if (!conversation) return false;
    if (conversation.serverRun) return true;
    return getRuns().some(run => run.conversationId === conversation.id);
  }

  /** Ejecuciones visibles en la interfaz, añadiendo las conversaciones que están guardando antes de `run/start`. */
  function getVisibleRuns() {
    const runs = getRuns();
    const pending = getPendingStarts().filter(id => !runs.some(run => run.conversationId === id && run.status === 'running'));
    if (!pending.length) return runs;
    return [
      ...runs.filter(run => !pending.includes(run.conversationId)),
      ...pending.map(conversationId => ({ conversationId, runId: '', status: 'running' }))
    ];
  }

  /** Última ejecución publicada (o en arranque) de la conversación activa. */
  function getActiveRun() {
    const activeId = getActiveId();
    const live = getRuns().find(run => run.conversationId === activeId) || null;
    if (live?.status === 'running') return live;
    if (isPendingStart(activeId)) return { conversationId: activeId, runId: getPendingStartTurnId(activeId), status: 'running', pendingStart: true };
    return live;
  }

  function isSessionRunning(conversationId) {
    return isPendingStart(conversationId)
      || getRuns().some(run => run.conversationId === conversationId && run.status === 'running');
  }

  function isActiveSessionRunning() {
    return isSessionRunning(getActiveId());
  }

  /** El compositor está ocupado mientras genera la página o el servidor para la conversación activa. */
  function isComposerBusy() {
    return getState().get('streaming').isGenerating || isActiveSessionRunning();
  }

  /** Conversaciones que estaban en curso en `previousRuns` y ya no lo están en `runs`. */
  function finishedRunIds(previousRuns, runs) {
    const running = list => new Set(list.filter(run => run.status === 'running').map(run => run.conversationId));
    const current = running(runs);
    return [...running(previousRuns)].filter(id => !current.has(id));
  }

  /** El estado de una ejecución pide una acción del usuario (las tareas pendientes del historial). */
  function needsAttention(status) {
    return ATTENTION_STATUSES.includes(status);
  }

  /**
   * Conversaciones de `sessions` (todos los proyectos) que necesitan atención según `runs`, por historial (agentes o
   * chats) y estado, y `key`, sus firmas conversación:estado:runId ordenadas y unidas por saltos de línea (con el runId,
   * una ejecución nueva que vuelve a fallar es un aviso nuevo aunque no se viera en marcha entre medias). Plano para que un
   * selector de ChatState lo compare sin cambios. Una ejecución cuya conversación aún no está en la lista no cuenta
   * hasta que la lista la trae.
   */
  function attentionCounts(sessions, runs) {
    const counts = { agentsNeedsInput: 0, agentsError: 0, chatsNeedsInput: 0, chatsError: 0 };
    const entries = [];
    for (const run of runs) {
      if (!needsAttention(run.status)) continue;
      const session = sessions.find(item => item.id === run.conversationId);
      if (!session) continue;
      counts[`${session.agent ? 'agents' : 'chats'}${run.status === 'error' ? 'Error' : 'NeedsInput'}`] += 1;
      entries.push(`${run.conversationId}:${run.status}${run.runId ? `:${run.runId}` : ''}`);
    }
    return { ...counts, key: entries.sort().join('\n') };
  }

  /**
   * De las firmas que había al cerrar el aviso de atención (`dismissedKey`), las que siguen en `key`, en su orden: una
   * conversación que se resuelve sale, y si vuelve a pedir atención ya es nueva. El aviso sigue cerrado mientras el
   * resultado sea igual a `key`, es decir, mientras no aparezca ninguna conversación o estado que no estaba.
   */
  function keepDismissedAttention(dismissedKey, key) {
    const dismissed = new Set(dismissedKey.split('\n'));
    return key.split('\n').filter(entry => entry && dismissed.has(entry)).join('\n');
  }

  /** Arranca la ejecución con la política de herramientas vigente y, al reanudar, la decisión del usuario. */
  function start({ conversationId, profile, toolDecision = null, subagents = false, reasoning = null, allowProjectWrite = false }) {
    const snapshot = getToolSecurity().snapshot();
    return getMcpManager().startServerRun({
      conversationId,
      profile,
      toolSecurity: toolDecision ? { ...snapshot, tool_decision: toolDecision } : snapshot,
      subagents,
      reasoning,
      allowProjectWrite
    });
  }

  function cancelActive() {
    return getMcpManager().cancelServerRun(getActiveId());
  }

  /**
   * La conversación abierta tiene grabado en el servidor algo más nuevo que lo que muestra la página:
   * `run` es de ella y su `conversationUpdatedAt` supera la fecha de la cabecera cargada.
   */
  function hasNewerSavedSteps(run) {
    if (!run || run.conversationId !== getActiveId()) return false;
    const savedAt = run.conversationUpdatedAt;
    const shown = getState().getSession();
    return Number.isFinite(savedAt) && savedAt > (shown?.updatedAt || 0);
  }

  return {
    isAvailable,
    isPendingStart,
    setPendingStart,
    getPendingStartTurnId,
    isServerConversation,
    getVisibleRuns,
    getActiveRun,
    isSessionRunning,
    isActiveSessionRunning,
    isComposerBusy,
    finishedRunIds,
    needsAttention,
    attentionCounts,
    keepDismissedAttention,
    start,
    cancelActive,
    hasNewerSavedSteps
  };
}));
