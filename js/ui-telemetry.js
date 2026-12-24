/**
 * Telemetría de contexto y tokens del compositor (ChatUITelemetry): el botón con el uso del
 * contexto y su semáforo, y el panel con el detalle, que solo se rellena mientras está abierto.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'));
  } else {
    root.ChatUITelemetry = factory(root.ChatUtils, root.ChatI18n);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n) {
  'use strict';

  const { resolveDep, formatTokenCount, formatEstimatedCount, formatDuration } = Utils;
  const { t } = I18n;

  const getContextManager = () => resolveDep('ChatContextManager', './context-manager.js');
  const getMessageTurns = () => resolveDep('ChatMessageTurns', './message-turns.js');
  const getProviders = () => resolveDep('ChatProviders', './providers.js');
  const STATUS_CLASSES = ['status-warning', 'status-critical'];
  const LIMIT_SOURCE_KEYS = { server: 'context_limit_source_server', assumed: 'context_limit_source_assumed' };
  const HEALTH_KEYS = { ok: 'context_status_ok', warning: 'context_status_warning', critical: 'context_status_critical' };

  function findLastSavedStats(chatHistory) {
    if (!Array.isArray(chatHistory)) return null;
    for (let i = chatHistory.length - 1; i >= 0; i--) {
      const msg = chatHistory[i];
      if (msg?.role !== 'assistant' || !msg.stats || typeof msg.stats !== 'object') continue;
      // El detalle pertenece a la última llamada, la duración al turno que la contiene.
      const throughLastStep = i === chatHistory.length - 1 ? chatHistory : chatHistory.slice(0, i + 1);
      const start = getContextManager().findActiveTurnStartIndex(throughLastStep);
      const turn = getMessageTurns().summarizeHistoryUsage(throughLastStep.slice(Math.max(0, start)));
      return { ...msg.stats, turnSec: turn?.turnSec || turn?.totalSec };
    }
    return null;
  }

  /** Capacidad de contexto exacta en miles: 90112 → 90.112K. */
  function formatContextCapacity(num) {
    const value = Number(num);
    if (!Number.isFinite(value) || value <= 0) return '0';
    if (value < 1000) return String(Math.round(value));
    return `${(value / 1000).toFixed(3).replace(/\.?0+$/, '')}K`;
  }

  function getContextHealthStatus(percentUsed) {
    const pct = Number(percentUsed) || 0;
    if (pct >= 85) return 'critical';
    if (pct >= 60) return 'warning';
    return 'ok';
  }

  /**
   * Métricas para el botón y el panel. Los diagnósticos los calcula ChatContextManager con los
   * tokens de prompt que haya informado el servidor.
   */
  function computeTelemetryViewModel({ stats, config, chatHistory }) {
    const lastStats = stats || findLastSavedStats(chatHistory);
    // Un agente externo informa del contexto que ocupa su sesión y de su tamaño: es lo único cierto, porque lo que
    // envía a su modelo no es el historial de ZeroChat. Sin ese dato (antes de su primer turno) no se muestra nada.
    const agentContext = lastStats?.contextLimit > 0 ? lastStats : null;
    const managesOwnContext = getProviders().registry.resolve(config.apiUrl, config.apiType).getCapabilities().contextWindow === false;
    const livePromptTokens = stats?.promptTokens || 0;
    const diag = getContextManager().getContextDiagnostics(chatHistory, {
      totalContextLimit: agentContext ? agentContext.contextLimit : config.modelContextLimit,
      usedTokens: agentContext ? agentContext.contextTokens || 0 : (livePromptTokens > 0 ? livePromptTokens : null)
    });
    const { totalLimit, usedTokens, percentUsed, isEstimated } = diag;
    const contextLimitSource = agentContext || config.modelContextLimit ? 'server' : 'assumed';
    const prefix = isEstimated && usedTokens > 0 ? '~' : '';
    const badgeCachedTokens = stats?.cachedTokens || 0;
    const cachedTokens = lastStats?.cachedTokens || 0;
    const turnReasoning = lastStats?.reasoningTokens || 0;
    const rawSessionUsage = getMessageTurns().summarizeHistoryUsage(chatHistory);
    const sessionUsage = rawSessionUsage
      ? {
          modelCalls: rawSessionUsage.modelCallsUnknown ? null : rawSessionUsage.modelCalls,
          promptTokens: rawSessionUsage.promptTokens,
          cachedTokens: rawSessionUsage.cachedTokens,
          cachePercent: rawSessionUsage.promptTokens > 0
            ? Math.min(100, Math.round((rawSessionUsage.cachedTokens / rawSessionUsage.promptTokens) * 100))
            : null,
          completionTokens: rawSessionUsage.completionTokens,
          reasoningTokens: rawSessionUsage.reasoningTokens,
          reasoningEstimated: rawSessionUsage.reasoningEstimated === true && rawSessionUsage.reasoningTokens > 0,
          totalSec: rawSessionUsage.turnSec || rawSessionUsage.totalSec || null
        }
      : null;

    return {
      hidden: managesOwnContext && !agentContext,
      usedTokens,
      totalLimit,
      remainingTokens: Math.max(0, totalLimit - usedTokens),
      percentUsed,
      isEstimated,
      badgeText: `${prefix}${formatTokenCount(usedTokens)} / ${formatTokenCount(totalLimit)}${contextLimitSource === 'assumed' ? '*' : ''}`,
      healthStatus: getContextHealthStatus(percentUsed),
      contextLimitSource,
      badgeCachedTokens,
      badgeCachedFormatted: formatTokenCount(badgeCachedTokens),
      cachedTokens,
      cacheCreationTokens: lastStats?.cacheCreationTokens || 0,
      turnPrompt: lastStats?.promptTokens || 0,
      turnCompletion: lastStats?.completionTokens || lastStats?.tokens || 0,
      turnReasoning,
      turnReasoningEstimated: lastStats?.reasoningEstimated === true && turnReasoning > 0,
      turnTotalSec: lastStats?.turnSec || lastStats?.totalSec || null,
      turnSpeed: lastStats?.tokensPerSec || null,
      turnLatency: lastStats?.ttftSec || null,
      sessionUsage
    };
  }

  const tokens = value => `${value.toLocaleString()} tok`;
  const formatReasoningTokens = (count, estimated) => (count > 0 ? formatEstimatedCount(count, estimated, tokens) : '-');
  const formatSeconds = sec => (sec && Number(sec) > 0 ? formatDuration(sec) : '-');

  function setHealthClass(element, healthStatus) {
    element.classList.remove(...STATUS_CLASSES);
    if (healthStatus !== 'ok') element.classList.add(`status-${healthStatus}`);
  }

  function updateBadge(elements, vm) {
    elements.connectionTokensText.textContent = vm.badgeText;
    setHealthClass(elements.connectionTokensBadge, vm.healthStatus);
    elements.contextHubCacheVal.textContent = vm.badgeCachedFormatted;
    elements.contextHubCachePill.hidden = vm.badgeCachedTokens <= 0;
    elements.connectionTokensBadge.title = t('context_hub_btn_title');
    elements.connectionTokensBadge.hidden = vm.hidden === true;
  }

  function updatePopover(elements, vm) {
    const bar = elements.contextProgressBar;
    bar.classList.remove('warning', 'critical');
    if (vm.healthStatus !== 'ok') bar.classList.add(vm.healthStatus);
    bar.style.width = `${Math.min(100, Math.max(0, vm.percentUsed))}%`;

    elements.contextMetricUsedVal.textContent = tokens(vm.usedTokens) + (vm.isEstimated && vm.usedTokens > 0 ? ' (est.)' : '');
    elements.contextMetricLimitVal.textContent = `${formatContextCapacity(vm.totalLimit)} tok`;
    elements.contextLimitSource.textContent = t(LIMIT_SOURCE_KEYS[vm.contextLimitSource]);
    elements.contextMetricFreeVal.textContent = `${formatContextCapacity(vm.remainingTokens)} tok`;

    const status = elements.contextMetricStatusVal;
    status.className = `context-metric-val status-${vm.healthStatus}`;
    status.textContent = t(HEALTH_KEYS[vm.healthStatus]);

    elements.contextMetricCachedReadVal.textContent = tokens(vm.cachedTokens);
    elements.contextMetricCachedWriteVal.textContent = tokens(vm.cacheCreationTokens);
    elements.contextMetricTurnPromptVal.textContent = vm.turnPrompt > 0 ? tokens(vm.turnPrompt) : '-';
    elements.contextMetricTurnCompletionVal.textContent = vm.turnCompletion > 0 ? tokens(vm.turnCompletion) : '-';
    elements.contextMetricTurnReasoningVal.textContent = formatReasoningTokens(vm.turnReasoning, vm.turnReasoningEstimated);
    elements.contextMetricTurnTimeVal.textContent = formatSeconds(vm.turnTotalSec);
    elements.contextMetricTurnSpeedVal.textContent = vm.turnSpeed ? `${vm.turnSpeed} t/s` : '-';
    elements.contextMetricTurnLatencyVal.textContent = vm.turnLatency ? `${vm.turnLatency}s` : '-';

    const session = vm.sessionUsage;
    elements.contextSessionSection.hidden = !session;
    if (session) {
      elements.contextMetricSessionPromptVal.textContent = tokens(session.promptTokens);
      elements.contextMetricSessionCachedVal.textContent = session.cachedTokens > 0
        ? `${tokens(session.cachedTokens)}${session.cachePercent !== null ? ` (${session.cachePercent}%)` : ''}`
        : tokens(0);
      elements.contextMetricSessionCompletionVal.textContent = tokens(session.completionTokens);
      elements.contextMetricSessionReasoningVal.textContent = formatReasoningTokens(session.reasoningTokens, session.reasoningEstimated);
      elements.contextMetricSessionCallsVal.textContent = session.modelCalls === null ? '-' : String(session.modelCalls);
      elements.contextMetricSessionTimeVal.textContent = formatSeconds(session.totalSec);
    }
  }

  /** Actualiza siempre el botón; el panel, solo si está abierto o se pide con `forcePopover`. */
  function renderTelemetry(elements, vm, { forcePopover = false } = {}) {
    updateBadge(elements, vm);
    if (forcePopover || !elements.contextHubPopover.hidden) updatePopover(elements, vm);
  }

  /** Deja la telemetría en el estado de una conversación sin estadísticas del servidor. */
  function resetTelemetry(elements, config, chatHistory = []) {
    renderTelemetry(elements, computeTelemetryViewModel({ stats: null, config, chatHistory }), { forcePopover: true });
  }

  /**
   * Conecta la apertura y el cierre del panel (botón, cerrar, clic fuera y Escape). `onOpen` se
   * llama al abrirlo para rellenarlo.
   */
  function mount(elements, onOpen) {
    const badge = elements.connectionTokensBadge;
    const popover = elements.contextHubPopover;

    // En móvil el panel ocupa el área del chat: desde la cabecera hasta el compositor.
    function fitPopoverToChatArea() {
      const composer = popover.closest('.chat-input-container');
      const header = document.querySelector('.app-header');
      popover.style.setProperty('--context-hub-top', `${Math.max(0, header.getBoundingClientRect().bottom)}px`);
      popover.style.setProperty('--context-hub-bottom', `${Math.max(0, window.innerHeight - composer.getBoundingClientRect().top)}px`);
    }

    function setOpen(open) {
      if (open) fitPopoverToChatArea();
      popover.hidden = !open;
      badge.setAttribute('aria-expanded', String(open));
      badge.classList.toggle('active', open);
      if (open) onOpen();
    }

    badge.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      setOpen(popover.hidden);
    });
    elements.btnCloseContextPopover.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    });
    document.addEventListener('click', event => {
      if (!popover.hidden && !popover.contains(event.target) && !badge.contains(event.target)) setOpen(false);
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !popover.hidden) setOpen(false);
    });
    window.addEventListener('resize', () => {
      if (!popover.hidden) fitPopoverToChatArea();
    });
  }

  return {
    formatContextCapacity,
    computeTelemetryViewModel,
    renderTelemetry,
    resetTelemetry,
    mount
  };
});
