/** Tarjetas de herramientas: grupos de llamadas, autorización y la vista que declara cada herramienta. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'));
  else root.ChatToolCards = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons);
}(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons) {
  const { escapeHtml, resolveDep } = Utils;
  const { t } = I18n;
  const getRegistry = () => resolveDep('ChatAgentCore', './agent-core.js').registry;
  const getMcp = () => resolveDep('ChatMCP', './mcp.js');
  const getMcpResults = () => resolveDep('ChatMcpResults', './mcp-results.js');
  const getDialogs = () => resolveDep('ChatDialogs', './ui-dialogs.js');
  const getTabAlert = () => resolveDep('ChatTabAlert', './tab-alert.js');
  const getView = name => getRegistry().getTool(name)?.view || null;

  const SPINNER_SVG = Icons.get('spinner', { size: 12, strokeWidth: 2.5, className: 'ui-icon-spin' });
  const CHECK_SVG = Icons.get('check', { size: 12, strokeWidth: 2.5 });
  const ERROR_SVG = Icons.get('x-circle', { size: 12, strokeWidth: 2.5 });
  const CHEVRON_SVG = Icons.get('chevron-down', { size: 12 });
  const SHIELD_SVG = Icons.get('shield', { size: 12 });
  const CLOCK_SVG = Icons.get('clock', { size: 12 });
  const SERVER_SVG = Icons.get('server', { size: 12 });
  const FOLDER_SVG = Icons.get('folder', { size: 12 });
  const GLOBE_SVG = Icons.get('globe', { size: 12 });
  const SEARCH_SVG = Icons.get('search', { size: 14 });
  const DEFAULT_TOOL_ICON = Icons.get('settings', { size: 14 });

  const TOOL_CALLS_SVG = '<svg class="ui-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m14 6 4 4-8 8-4-4z"></path><path d="m5 19-2 2"></path><path d="m17 7 2-2"></path></svg>';

  // Un subagente anida grupos dentro de su tarjeta: cada grupo solo gestiona sus zonas directas.
  const GROUP_CARDS = ':scope > .tool-call-group-history > .tool-call-group-cards';
  const GROUP_ACTIVE_CARDS = ':scope > .tool-call-group-active-cards';
  const MAX_CARDS_PER_GROUP = 20;

  const groupCards = group => Array.from(group.querySelectorAll(`${GROUP_CARDS} > .tool-card-wrapper, ${GROUP_ACTIVE_CARDS} > .tool-card-wrapper`));

  // Quien contesta las autorizaciones sin usuario (el modo ejecución); null, las contesta el usuario.
  let authorizationResponder = null;

  /**
   * `responder(toolName, args)` devuelve la decisión de cada petición de autorización en vez de esperar
   * un clic, o null para que la conteste el usuario.
   */
  function setAuthorizationResponder(responder) {
    authorizationResponder = responder;
  }

  function getAuthorizationResponder() {
    return authorizationResponder;
  }

  function getToolCallGroup(container) {
    const lastChild = container.lastElementChild;
    if (!lastChild?.classList.contains('tool-call-group')) return null;
    return groupCards(lastChild).length < MAX_CARDS_PER_GROUP ? lastChild : null;
  }

  function updateToolCallGroup(group) {
    if (!group) return;
    const cards = groupCards(group);
    const running = cards.filter(card => card.dataset.toolCallStatus === 'running');
    const isRunning = running.length > 0;
    const failed = cards.filter(card => card.dataset.toolCallStatus === 'error').length;
    const count = cards.length;
    group.classList.toggle('is-running', isRunning);
    group.classList.toggle('has-error', !isRunning && failed > 0);
    group.querySelector(':scope > .tool-call-group-history > .tool-call-group-summary > .tool-call-group-status').textContent = isRunning
      ? t('tool_calls_group_running', { count, name: running.at(-1).dataset.toolName || '' })
      : t('tool_calls_group_complete', { count, failed });
  }

  function createToolCallGroup(container) {
    const group = container.ownerDocument.createElement('div');
    group.className = 'tool-call-group is-running';
    group.innerHTML = `<details class="tool-call-group-history"><summary class="tool-call-group-summary">${TOOL_CALLS_SVG}<span class="tool-call-group-label">${escapeHtml(t('tool_calls_group_title'))}</span><span class="tool-call-group-status"></span></summary><div class="tool-call-group-cards"></div></details><div class="tool-call-group-active-cards"></div>`;
    container.appendChild(group);
    return group;
  }

  function appendToolCard(container, card, options = {}) {
    // Las visualizaciones, las preguntas al usuario y las esperas son resultado principal, no ruido de ejecución.
    // El subagente ya agrupa sus propias herramientas: dentro de un grupo quedaría doblemente
    // enmarcado y, mientras se ejecuta, el grupo no podría ocultarlo.
    if (card.querySelector('.chat-chart-card, .ask-user-card, .subagent-card, .wait-tool-card')) {
      container.appendChild(card);
      return null;
    }
    // Cada paso del runtime crea un bloque de asistente antes de saber si emitirá
    // texto. Si queda vacío, no representa una respuesta y no debe cortar el grupo.
    const trailingAssistantBlock = container.lastElementChild;
    if (trailingAssistantBlock?.classList.contains('agentic-turn-block') && !trailingAssistantBlock.textContent.trim()) {
      trailingAssistantBlock.remove();
    }
    // También la tarjeta en curso entra en el historial plegado: si apareciera a la vista y se
    // ocultara al terminar, el grupo crecería y encogería con cada llamada. El resumen dice cuál se ejecuta.
    const group = getToolCallGroup(container) || createToolCallGroup(container);
    const pendingAuth = card.dataset.toolCallStatus === 'pending_auth';
    if (!pendingAuth) {
      card.dataset.toolCallStatus = options.completed ? (options.success === false ? 'error' : 'success') : 'running';
    }
    group.querySelector(pendingAuth ? GROUP_ACTIVE_CARDS : GROUP_CARDS).appendChild(card);
    if (pendingAuth) group.classList.add('tool-call-group-auth-active');
    updateToolCallGroup(group);
    return group;
  }

  /** Lleva la tarjeta a la zona visible de su grupo o a su historial plegado; devuelve el grupo. */
  function placeCardInGroup(card, visible) {
    const group = card.closest('.tool-call-group');
    group?.querySelector(visible ? GROUP_ACTIVE_CARDS : GROUP_CARDS).appendChild(card);
    return group;
  }

  function completeToolCard(card, result) {
    card.dataset.toolCallStatus = result?.awaitingApproval ? 'pending_auth' : (result?.success === false || result?.error ? 'error' : 'success');
    updateToolCallGroup(placeCardInGroup(card, false));
  }

  /** Lleva a la zona visible del grupo una tarjeta cuya tarea sigue en marcha tras terminar la llamada. */
  function reactivateToolCard(card) {
    card.dataset.toolCallStatus = 'running';
    updateToolCallGroup(placeCardInGroup(card, true));
  }

  function createCardWrapper(extraClass = '') {
    const cardDiv = document.createElement('div');
    cardDiv.className = extraClass ? `tool-card-wrapper ${extraClass}` : 'tool-card-wrapper';
    return cardDiv;
  }

  // HTML slots are internal markup: callers must escape external text before passing it.
  function renderCardHtml({ titleHtml = '', badgeHtml = '', bodyHtml = '', className = '', collapsed = false, collapsible = true, buttonTitle = '', titleSuffixHtml = '' } = {}) {
    const classes = ['tool-execution-card', ...String(className).split(/\s+/).filter(c => c && c !== 'tool-execution-card' && c !== 'collapsed')];
    if (collapsed) classes.push('collapsed');
    const label = buttonTitle || t(collapsed ? 'tool_btn_expand' : 'tool_btn_collapse');
    return `<div class="${escapeHtml(classes.join(' '))}"><div class="tool-card-header"><div class="tool-card-title">${titleHtml}</div>${titleSuffixHtml}<div class="tool-card-header-actions">${badgeHtml}${collapsible ? `<button type="button" class="btn-tool-collapse" title="${escapeHtml(label)}">${CHEVRON_SVG}</button>` : ''}</div></div><div class="tool-card-collapsible-body">${bodyHtml}</div></div>`;
  }

  /** Insignia de resultado: correcto o error, con el texto ya traducido. */
  function renderStatusBadge(badge, success, label) {
    badge.className = `tool-card-badge ${success ? 'status-success' : 'status-error'}`;
    badge.innerHTML = `${success ? CHECK_SVG : ERROR_SVG} <span>${escapeHtml(label)}</span>`;
  }

  function renderPendingAuthBadge(badge) {
    if (!badge) return;
    badge.className = 'tool-card-badge status-pending-auth';
    badge.innerHTML = `${SHIELD_SVG} <span>${t('tool_auth_badge')}</span>`;
  }

  const isSuccessResult = result => result.success !== false && !result.error;

  /** URL de una llamada: los modelos la envían con nombres distintos. */
  function getUrlArg(args) {
    return args.url || args.URL || args.uri || args.link || args.href || args.path || args.input || '';
  }

  /**
   * Vista de las herramientas que descargan una URL (fetch_web_page, download_doc): la misma
   * tarjeta con el icono, los textos y la etiqueta de estado de cada una.
   */
  function createWebRequestView({ icon, className, titleKey, badgeKey, loadingKey, statusLabel }) {
    const iconSvg = Icons.get(icon, { size: 14 });
    return {
      createLiveCard(args, ui) {
        const cardDiv = ui.createCardWrapper();
        const url = getUrlArg(args);
        cardDiv.innerHTML = renderCardHtml({
          className,
          titleHtml: `<span>${iconSvg}</span><span>${t(titleKey)}</span>`,
          badgeHtml: `<span class="tool-card-badge status-loading">${SPINNER_SVG} <span>${t(badgeKey)}</span></span>`,
          bodyHtml: `<div class="web-card-section web-request-section"><div class="section-label">${t('tool_web_requested_url')}</div><div class="url-badge"><a href="${ui.markdown.sanitizeUrl(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a></div></div><div class="web-card-section web-response-section"><div class="section-label section-response-label">${t('tool_web_receiving')}</div><div class="web-response-body tool-loading-placeholder">${SPINNER_SVG} <span>${t(loadingKey)}</span></div></div>`
        });
        return cardDiv;
      },
      updateLiveCard(cardDiv, _args, result, elapsedMs) {
        const success = isSuccessResult(result);
        const content = result.content || result.error || '';
        renderStatusBadge(cardDiv.querySelector('.tool-card-badge'), success, `${statusLabel(result, success)} (${elapsedMs}ms)`);
        cardDiv.querySelector('.section-response-label').textContent = t('tool_web_content_received', { size: `${content.length} chars` });
        const body = cardDiv.querySelector('.web-response-body');
        body.className = 'web-response-body';
        body.innerHTML = `<code>${escapeHtml(content.slice(0, 1500))}${content.length > 1500 ? '...' : ''}</code>`;
      }
    };
  }

  /**
   * Vista de las herramientas cuyo resultado es texto (las de conocimiento local): título,
   * insignia de estado y el comienzo del texto. Las etiquetas llegan ya traducidas.
   */
  function createTextResultView({ icon, title, loadingLabel, placeholderKey, successLabel, errorKey, getText }) {
    const iconSvg = Icons.get(icon, { size: 14 });
    return {
      createLiveCard(args, ui) {
        const card = ui.createCardWrapper();
        card.innerHTML = renderCardHtml({
          className: 'rag-execution-card',
          titleHtml: `<span>${iconSvg}</span><span>${escapeHtml(title(args))}</span>`,
          badgeHtml: `<span class="tool-card-badge status-loading">${SPINNER_SVG} <span>${escapeHtml(loadingLabel(args))}</span></span>`,
          bodyHtml: `<div class="tool-card-result"><div class="tool-loading-placeholder">${SPINNER_SVG} <span>${t(placeholderKey)}</span></div></div>`
        });
        return card;
      },
      updateLiveCard(card, _args, result, elapsedMs) {
        const success = isSuccessResult(result);
        renderStatusBadge(card.querySelector('.tool-card-badge'), success, success ? successLabel(result, elapsedMs) : (result.error || t(errorKey)));
        const text = success ? getText(result) : (result.error || '');
        card.querySelector('.tool-card-result').innerHTML = `<pre class="tool-result-pre"><code>${escapeHtml(text.slice(0, 3000))}${text.length > 3000 ? `\n${escapeHtml(t('tool_card_truncated'))}` : ''}</code></pre>`;
      }
    };
  }

  function appendMcpScreenshot(card, dataUrl, t) {
    const figure = card.ownerDocument.createElement('figure');
    figure.className = 'mcp-screenshot-preview';
    const image = card.ownerDocument.createElement('img');
    image.className = 'mcp-screenshot-image';
    image.src = dataUrl;
    image.alt = t('mcp_screenshot_alt');
    image.loading = 'lazy';
    image.decoding = 'async';
    Utils.makeImageOpenable(image, dataUrl, t('image_open_tab'));
    const caption = card.ownerDocument.createElement('figcaption');
    caption.textContent = t('mcp_screenshot_caption');
    figure.append(image, caption);
    card.querySelector('.tool-card-result').appendChild(figure);
  }

  function appendFilePreviewAction(card, args, t) {
    const path = String(args?.path || args?.filepath || args?.file || '').trim();
    const content = typeof args?.content === 'string' ? args.content : '';
    if (!path || !content) return;
    if (!Utils.isPreviewable(path.match(/\.([^./\\]+)$/)?.[1])) return;

    if (card.querySelector('.btn-file-preview')) return;
    const actions = card.querySelector('.tool-card-header-actions');
    if (!actions) return;

    const btn = card.ownerDocument.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-file-preview';
    btn.title = t('tool_preview_file_title');
    Utils.setTrustedHtml(btn, `${Icons.get('external-link', { size: 12 })} <span>${escapeHtml(t('tool_preview_file_btn'))}</span>`);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      Utils.openDocumentInNewTab(content);
    });
    actions.prepend(btn);
  }

  /** Ruta absoluta que devuelve write_file/edit_file del servidor local; '' si el resultado no la trae. */
  function getWrittenFilePath(resultText) {
    try {
      const path = JSON.parse(resultText)?.path;
      return typeof path === 'string' ? path : '';
    } catch (_) {
      return '';
    }
  }

  /**
   * Abre el visor de diffs de `path`. Sin visor gráfico en Git ofrece configurar el que propone el
   * backend, mostrando sus órdenes git config exactas; sin cambios pendientes ofrece el último commit.
   */
  async function openFileDiff(manager, path, t, commitFallback = false) {
    const res = await manager.openFileDiff(path, commitFallback);
    if (res?.setup) {
      const { tool, install, commands } = res.setup;
      const key = install ? 'tool_diff_file_ask_install_webdiff' : 'tool_diff_file_ask_configure_detected';
      if (await getDialogs().confirm(t(key, { tool, cmd: commands.join(' && ') }))) {
        await manager.configureDiffTool(tool);
        await openFileDiff(manager, path, t, commitFallback);
      }
      return;
    }
    if (res?.html) {
      const blob = new Blob([res.html], { type: 'text/html' });
      const url = URL.createObjectURL(blob);
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    if (res?.has_diff !== false) return;
    if (!res.has_commit_history) {
      await getDialogs().alert(t('tool_diff_file_no_changes'));
    } else if (await getDialogs().confirm(t('tool_diff_file_no_changes_ask_commit'))) {
      await openFileDiff(manager, path, t, true);
    }
  }

  /**
   * Botón Diff de las escrituras del servidor local: abre el visor de git del sistema sobre la ruta
   * absoluta del resultado, que no depende del directorio de proyecto activo al pulsarlo.
   */
  function appendFileDiffAction(card, resultText, t) {
    const path = getWrittenFilePath(resultText);
    if (!path) return;

    if (card.querySelector('.btn-file-diff')) return;
    const actions = card.querySelector('.tool-card-header-actions');
    if (!actions) return;

    const btn = card.ownerDocument.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-file-diff';
    btn.title = t('tool_diff_file_title');
    Utils.setTrustedHtml(btn, `${Icons.get('git-branch', { size: 12 })} <span>${escapeHtml(t('tool_diff_file_btn'))}</span>`);
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const manager = getMcp().manager;
      if (!manager.isProxyConnected()) {
        await getDialogs().alert(t('tool_diff_file_no_backend'));
        return;
      }
      try {
        await openFileDiff(manager, path, t);
      } catch (err) {
        await getDialogs().alert(err?.message || String(err));
      }
    });
    actions.prepend(btn);
  }

  /** Vista de tarjeta de una herramienta MCP; `offersFileDiff` añade el botón Diff a sus resultados. */
  function createMcpToolView(toolName, serverName, offersFileDiff) {
    const iconSvg = Icons.get('plug', { size: 14 });
    const codeBlock = text => `<pre class="tool-card-code"><code>${escapeHtml(text)}</code></pre>`;

    const renderCard = (args, contentHtml, badgeHtml, ui, collapsed) => {
      const card = ui.createCardWrapper('mcp-card');
      const argStr = args && Object.keys(args).length ? escapeHtml(JSON.stringify(args, null, 2)) : '';
      card.innerHTML = renderCardHtml({
        collapsed,
        titleHtml: `${iconSvg}<span>${escapeHtml(toolName)}</span>`,
        titleSuffixHtml: `<span class="tool-card-tag">${escapeHtml(serverName)}</span>`,
        badgeHtml,
        bodyHtml: `${argStr ? `<div class="mcp-input-summary"><code>${argStr}</code></div>` : ''}<div class="tool-card-result">${contentHtml}</div>`
      });
      return card;
    };

    return {
      createLiveCard: (args, ui) => {
        const running = `${ui.SPINNER_SVG} <span>${ui.t('tool_badge_executing')}</span>`;
        return renderCard(args, `<div class="tool-loading-placeholder">${running}</div>`, `<span class="tool-card-badge status-loading">${running}</span>`, ui, false);
      },
      updateLiveCard: (card, args, result, elapsedMs, ui) => {
        const isSuccess = result.success !== false && !result.error && !result.isError;
        const badge = card.querySelector('.tool-card-badge');
        badge.className = `tool-card-badge ${isSuccess ? 'status-success' : 'status-error'}`;
        badge.innerHTML = isSuccess
          ? `${ui.CHECK_SVG} <span>${ui.t('tool_status_success')} (${elapsedMs}ms)</span>`
          : `${ui.ERROR_SVG} <span>${ui.t('tool_status_error', { ms: elapsedMs })}</span>`;
        const mcpResults = getMcpResults();
        const resultText = mcpResults.getResultText(result);
        card.querySelector('.tool-card-result').innerHTML = codeBlock(resultText);
        if (isSuccess) {
          appendFilePreviewAction(card, args, ui.t);
          if (offersFileDiff) appendFileDiffAction(card, resultText, ui.t);
        }
        const screenshot = mcpResults.getSafeMcpImageDataUrl(result);
        if (!screenshot) return false;
        appendMcpScreenshot(card, screenshot, ui.t);
        return true;
      },
      renderHistoricalCard: (args, message, ui) => {
        const out = typeof message?.content === 'string' ? message.content : (message?.content ? JSON.stringify(message.content, null, 2) : '');
        const badge = `<span class="tool-card-badge status-success">${ui.CHECK_SVG} <span>${ui.t('tool_status_success')}</span></span>`;
        const card = renderCard(args, codeBlock(out), badge, ui, true);
        appendFilePreviewAction(card, args, ui.t);
        if (offersFileDiff) appendFileDiffAction(card, out, ui.t);
        const screenshot = getMcpResults().getSafeMcpImageFromMessage(message);
        if (screenshot) appendMcpScreenshot(card, screenshot, ui.t);
        return card;
      }
    };
  }

  // Contexto que reciben las vistas de las herramientas.
  const viewContext = () => ({
    markdown: resolveDep('ChatMarkdown', './markdown.js'),
    charts: resolveDep('ChatCharts', './charts.js'),
    t,
    createCardWrapper,
    SPINNER_SVG,
    CHECK_SVG,
    ERROR_SVG,
    CHEVRON_SVG
  });

  const resolveToolDisplayMode = name => getRegistry().getTool(name)?.displayMode || null;

  function keepAuthorizationVisible(element, overlayElement = null) {
    const reveal = () => {
      if (!element.isConnected) return;
      const messagesList = element.closest('#messages-list');
      if (!messagesList) {
        element.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        return;
      }
      const elementRect = element.getBoundingClientRect();
      const overlayRect = overlayElement?.isConnected ? overlayElement.getBoundingClientRect() : null;
      const listRect = messagesList.getBoundingClientRect();
      const bottom = Math.max(elementRect.bottom, overlayRect?.bottom || -Infinity);
      const rawOverflow = bottom - listRect.bottom + 16;
      if (rawOverflow <= 0) return;
      // En tarjetas muy altas (p. ej. write_file), no empujar el diálogo de aprobación fuera por arriba.
      const overflow = Math.min(rawOverflow, Math.max(0, elementRect.top - listRect.top - 8));
      if (overflow <= 0) return;
      const targetTop = Math.min(messagesList.scrollHeight - messagesList.clientHeight, messagesList.scrollTop + overflow);
      const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      messagesList.scrollTo({ top: targetTop, behavior: reducedMotion ? 'auto' : 'smooth' });
    };
    requestAnimationFrame(() => requestAnimationFrame(reveal));
  }

  function collapseCard(card) {
    const cardEl = card.querySelector('.tool-execution-card, .chat-chart-card');
    if (!cardEl) return;
    cardEl.classList.add('collapsed');
    const btn = cardEl.querySelector('.btn-tool-collapse');
    if (btn) btn.title = t('tool_btn_expand');
  }

  function expandCard(card) {
    const cardEl = card.querySelector('.tool-execution-card, .chat-chart-card');
    if (!cardEl) return;
    cardEl.classList.remove('collapsed');
    const btn = cardEl.querySelector('.btn-tool-collapse');
    if (btn) btn.title = t('tool_btn_collapse');
  }

  /** Tarjeta de una herramienta sin vista propia: nombre, argumentos y estado. */
  function createGenericCard(name, args, completed) {
    const card = createCardWrapper();
    const hasArgs = Object.keys(args).length > 0;
    const icon = Icons.has(name) ? Icons.get(name, { size: 14 }) : (getRegistry().getTool(name)?.metadata.iconSvg || DEFAULT_TOOL_ICON);
    const badge = completed
      ? `<span class="tool-card-badge status-success">${CHECK_SVG} <span>${t('tool_status_success')}</span></span>`
      : `<span class="tool-card-badge status-loading">${SPINNER_SVG} <span>${t('tool_badge_executing')}</span></span>`;
    card.innerHTML = renderCardHtml({
      collapsed: completed,
      titleHtml: `<span>${icon}</span><span>${escapeHtml(name)}</span>`,
      badgeHtml: badge,
      bodyHtml: hasArgs ? `<div class="tool-card-result"><pre class="tool-card-code"><code>${escapeHtml(JSON.stringify(args, null, 2))}</code></pre></div>` : ''
    });
    return card;
  }

  function createLiveToolCard(name, args) {
    const view = getView(name);
    const card = view ? view.createLiveCard(args, viewContext()) : createGenericCard(name, args, false);
    card.dataset.toolName = name;
    const displayMode = resolveToolDisplayMode(name) || 'collapsed';
    if (displayMode === 'collapsed') collapseCard(card);
    return card;
  }

  /**
   * Muestra el resultado sin cambiar si la tarjeta está desplegada; la vista puede devolver true para
   * desplegarla (una captura, un comando que sigue en segundo plano).
   */
  function updateLiveToolCard(card, name, args, result, elapsedMs) {
    const view = getView(name);
    let keepExpanded = false;
    if (view) {
      keepExpanded = view.updateLiveCard(card, args, result, elapsedMs, viewContext()) === true;
    } else if (result?.awaitingApproval) {
      renderPendingAuthBadge(card.querySelector('.tool-card-badge'));
    } else {
      renderStatusBadge(card.querySelector('.tool-card-badge'), isSuccessResult(result), isSuccessResult(result)
        ? `${t('tool_status_success')} (${elapsedMs}ms)`
        : t('tool_status_error', { ms: elapsedMs }));
    }
    if (keepExpanded) expandCard(card);
  }

  /**
   * Resultado guardado en un mensaje `tool`: su contenido es lo que recibió el modelo, en JSON o
   * en texto. `content` conserva siempre el texto original.
   */
  function parseToolMessage(message) {
    const content = typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '');
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { content, ...parsed };
    } catch (_) { /* el resultado es texto */ }
    return { content };
  }

  /** Tarjeta de una llamada del historial: la vista la reconstruye con el mensaje `tool` guardado. */
  function renderHistoricalToolCard(call, message, options = {}) {
    let args;
    try {
      args = typeof call.function.arguments === 'object' ? call.function.arguments : JSON.parse(call.function.arguments || '{}');
    } catch (e) {
      args = { input: call.function.arguments || '' };
    }
    if (!args || typeof args !== 'object') args = {};
    const toolName = call.function.name;
    const view = getView(toolName);
    const displayMode = resolveToolDisplayMode(toolName) || 'collapsed';
    let card;
    let keepExpanded = message?.images?.some(image => image.action === 'screenshot') || false;
    const parsedMessage = parseToolMessage(message);
    const awaitingApproval = Boolean(parsedMessage?.awaitingApproval);
    if (view?.renderHistoricalCard) {
      card = view.renderHistoricalCard(args, awaitingApproval ? null : message, viewContext());
    } else if (view) {
      const ui = viewContext();
      card = view.createLiveCard(args, ui);
      if (!awaitingApproval) {
        keepExpanded = view.updateLiveCard(card, args, parsedMessage, 0, ui) === true || keepExpanded;
      }
    } else {
      card = createGenericCard(toolName, args, displayMode === 'collapsed' && !awaitingApproval);
    }
    card.dataset.toolName = toolName;
    if (awaitingApproval) {
      renderPendingAuthBadge(card.querySelector('.tool-card-badge'));
      card.dataset.toolCallStatus = 'pending_auth';
      expandCard(card);
      if (typeof options.onAuthorizationDecision === 'function') {
        const metadata = getRegistry().getTool(toolName)?.metadata || {};
        promptToolAuthorization(card, call, {
          args,
          serverName: metadata.mcpServerName || '',
          serverId: metadata.mcpServerId || '',
          toolName,
          ruleOffer: parsedMessage.ruleOffer,
          interactive: true
        }).then(decision => {
          options.onAuthorizationDecision?.(decision, {
            toolCall: call,
            toolMessage: message,
            toolName,
            args
          });
        });
      }
    } else if (displayMode === 'collapsed' && !keepExpanded) {
      collapseCard(card);
    }
    return card;
  }

  /**
   * Muestra en la tarjeta de la herramienta la petición de autorización y espera la decisión:
   * 'allow_once', 'allow_session', 'allow_always', 'deny' o un objeto con la regla concedida.
   */
  function promptToolAuthorization(card, toolCall, options = {}) {
    const toolName = toolCall.function.name;
    const serverName = options.serverName || '';
    const serverId = options.serverId && options.serverId !== 'mcp_proxy' ? options.serverId : '';
    const signal = options.signal;

    // La tarjeta sale del historial plegado de su grupo y se despliega para que la petición quede a
    // la vista; en cuanto se decide, vuelve como estaba: no queda abierta solo por haber preguntado.
    const cardEl = card.querySelector('.tool-execution-card') || card;
    const toolGroup = card.closest('.tool-call-group');
    const wasCollapsed = cardEl.classList.contains('collapsed');
    const wasInHistory = Boolean(card.parentElement?.matches('.tool-call-group-cards'));
    if (wasInHistory) placeCardInGroup(card, true);
    cardEl.classList.remove('collapsed');
    cardEl.classList.add('tool-card-auth-active');
    toolGroup?.classList.add('tool-call-group-auth-active');
    const cmdHeaderEl = cardEl.querySelector('.command-card-command');
    const cmdHeaderPrevText = cmdHeaderEl ? cmdHeaderEl.textContent : null;
    let cmdHeaderInspectBtn = null;
    if (cmdHeaderEl) {
      if (cmdHeaderEl.title && cmdHeaderEl.title !== cmdHeaderPrevText) {
        cmdHeaderEl.textContent = cmdHeaderEl.title;
      }
      const inspectTitle = t('tool_auth_command_inspect_title');
      cmdHeaderInspectBtn = document.createElement('button');
      cmdHeaderInspectBtn.type = 'button';
      cmdHeaderInspectBtn.className = 'btn-auth-cmd-inspect btn-auth-header-inspect';
      cmdHeaderInspectBtn.title = inspectTitle;
      cmdHeaderInspectBtn.setAttribute('aria-label', inspectTitle);
      cmdHeaderInspectBtn.hidden = true;
      Utils.setTrustedHtml(cmdHeaderInspectBtn, SEARCH_SVG);
      cmdHeaderInspectBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await getDialogs().alert(cmdHeaderEl.textContent || '', { title: inspectTitle });
      });
      cmdHeaderEl.insertAdjacentElement('afterend', cmdHeaderInspectBtn);
    }
    let headerInspectRaf = 0;
    const syncHeaderInspect = () => {
      headerInspectRaf = 0;
      if (!cmdHeaderEl || !cmdHeaderInspectBtn || !cmdHeaderInspectBtn.isConnected) return;
      cmdHeaderInspectBtn.hidden = cmdHeaderEl.scrollHeight <= cmdHeaderEl.clientHeight + 1;
    };
    const scheduleHeaderInspect = () => {
      if (headerInspectRaf) return;
      headerInspectRaf = requestAnimationFrame(syncHeaderInspect);
    };
    const cmdHeaderObserver = cmdHeaderEl && typeof ResizeObserver === 'function'
      ? new ResizeObserver(scheduleHeaderInspect)
      : null;
    cmdHeaderObserver?.observe(cmdHeaderEl);
    requestAnimationFrame(scheduleHeaderInspect);

    const badge = card.querySelector('.tool-card-badge');
    renderPendingAuthBadge(badge);

    let authPromptEl = card.querySelector('.tool-card-auth-prompt');
    if (!authPromptEl) {
      authPromptEl = document.createElement('div');
      authPromptEl.className = 'tool-card-auth-prompt';
      (card.querySelector('.tool-card-collapsible-body') || cardEl).prepend(authPromptEl);
    }

    const ruleOffer = options.ruleOffer;
    let contextualButtonsHtml = '';
    if (ruleOffer?.type === 'command') {
      // Con "cd <dir> && git status" (o "cd <dir> ; git status") se ofrece autorizar el patrón "git status *", no cd. Cada botón concede la línea
      // de la caja (editable) con su alcance: esta sesión, este proyecto o todos los proyectos.
      const patternLabel = escapeHtml(t('tool_auth_cmd_pattern_label'));
      const inspectLabel = escapeHtml(t('tool_auth_cmd_inspect_title'));
      const scopeButton = (decision, icon, label, title) => `<button type="button" class="btn-auth-action btn-auth-allow-cmd" data-decision="${decision}" title="${escapeHtml(title)}">${icon} <span>${escapeHtml(label)}</span></button>`;
      contextualButtonsHtml = `
        <div class="tool-auth-cmd-rule" role="group" aria-label="${escapeHtml(t('tool_auth_allow_cmd_title'))}">
          ${scopeButton('allow_session', CLOCK_SVG, t('tool_auth_cmd_session'), t('tool_auth_cmd_session_title'))}
          ${scopeButton('allow_project', FOLDER_SVG, t('tool_auth_cmd_project'), t('tool_auth_cmd_project_title'))}
          ${scopeButton('allow_always', GLOBE_SVG, t('tool_auth_cmd_global'), t('tool_auth_cmd_global_title'))}
          <div class="tool-auth-cmd-input-row">
            <input type="text" class="tool-auth-cmd-input" value="${escapeHtml(ruleOffer.command)}" aria-label="${patternLabel}" title="${escapeHtml(t('tool_auth_allow_cmd_title'))}" spellcheck="false" autocomplete="off">
            <button type="button" class="btn-auth-cmd-inspect" title="${inspectLabel}" aria-label="${inspectLabel}" hidden>${SEARCH_SVG}</button>
          </div>
        </div>
      `;
    } else if (ruleOffer?.type === 'directory') {
      // En un comando la carpeta no se deduce de la tarjeta: el botón la nombra y el título lleva la regla entera.
      const rule = ruleOffer.directoryRule;
      const folderPath = rule.slice(rule.indexOf(':') + 1).replace(/\/\*\*$/, '');
      const folder = folderPath.split('/').filter(Boolean).pop() || folderPath;
      contextualButtonsHtml = `
        <button type="button" class="btn-auth-action btn-auth-allow-path" title="${escapeHtml(t('tool_auth_allow_path_title', { rule }))}">${SHIELD_SVG} <span>${escapeHtml(t('tool_auth_allow_path_btn', { access: ruleOffer.access, folder }))}</span></button>
      `;
    }

    let serverButtonHtml = '';
    if (serverId) {
      const sLabel = serverName || serverId;
      serverButtonHtml = `
        <button type="button" class="btn-auth-action btn-auth-allow-server" title="${escapeHtml(t('tool_auth_allow_server_title', { server: sLabel }))}">${SERVER_SVG} <span>${escapeHtml(t('tool_auth_allow_server_btn', { server: sLabel }))}</span></button>
      `;
    }

    // En un comando, sesión y "siempre" se conceden sobre la línea de la caja, no sobre run_command entero.
    const isCommandOffer = ruleOffer?.type === 'command';
    const allowSessionButtonHtml = isCommandOffer
      ? ''
      : `<button type="button" class="btn-auth-action btn-auth-allow-session" title="${escapeHtml(t('tool_auth_allow_session'))}">${CLOCK_SVG} <span>${t('tool_auth_allow_session')}</span></button>`;
    // run_command solo se permite para siempre con un patrón; un comando compuesto no admite ninguno.
    const allowAlwaysButtonHtml = isCommandOffer || toolName === getMcp().LOCAL_COMMAND_TOOL
      ? ''
      : `<button type="button" class="btn-auth-action btn-auth-allow-always" title="${escapeHtml(t('tool_auth_allow_always'))}">${SHIELD_SVG} <span>${t('tool_auth_allow_always')}</span></button>`;

    const morePermissionsLabel = t('tool_auth_more_permissions');
    const morePermissionsTitle = escapeHtml(t('tool_auth_more_permissions_title'));
    authPromptEl.innerHTML = `
      <div class="tool-auth-header">
        <div class="tool-auth-title-row">
          <span class="tool-auth-shield-icon">${SHIELD_SVG}</span>
          <strong class="tool-auth-title">${t('tool_auth_title')}</strong>
        </div>
        <p class="tool-auth-desc">${t('tool_auth_desc')}</p>
      </div>
      <div class="tool-auth-actions">
        <button type="button" class="btn-auth-action btn-auth-allow-once" title="${escapeHtml(t('tool_auth_allow_once'))}">${CHECK_SVG} <span>${t('tool_auth_allow_once')}</span></button>
        <div class="tool-auth-more">
          <button type="button" class="btn-auth-action btn-auth-more" title="${morePermissionsTitle}" aria-label="${morePermissionsTitle}" aria-expanded="false">${CHEVRON_SVG} <span class="btn-auth-more-label">${morePermissionsLabel}</span></button>
          <div class="tool-auth-more-menu" role="group" aria-label="${morePermissionsTitle}" hidden>
            ${allowSessionButtonHtml}
            ${allowAlwaysButtonHtml}
            ${contextualButtonsHtml}
            ${serverButtonHtml}
          </div>
        </div>
        <button type="button" class="btn-auth-action btn-auth-deny" title="${escapeHtml(t('tool_auth_deny'))}">${ERROR_SVG} <span>${t('tool_auth_deny')}</span></button>
      </div>
    `;
    keepAuthorizationVisible(cardEl);

    return new Promise((resolve) => {
      let resolved = false;

      const cleanup = () => {
        authPromptEl.remove();
        cardEl.classList.remove('tool-card-auth-active');
        if (headerInspectRaf) cancelAnimationFrame(headerInspectRaf);
        headerInspectRaf = 0;
        cmdHeaderObserver?.disconnect();
        cmdHeaderInspectBtn?.remove();
        if (cmdHeaderEl && cmdHeaderPrevText !== null) cmdHeaderEl.textContent = cmdHeaderPrevText;
        if (wasCollapsed) collapseCard(card);
        const activeGroup = toolGroup || card.closest('.tool-call-group');
        if (wasInHistory || options.interactive) {
          placeCardInGroup(card, false);
          updateToolCallGroup(activeGroup);
        }
        if (!activeGroup?.querySelector('.tool-card-auth-active')) {
          activeGroup?.classList.remove('tool-call-group-auth-active');
        }
        if (signal && abortHandler) {
          signal.removeEventListener('abort', abortHandler);
        }
      };

      const handleDecision = (decision) => {
        if (resolved) return;
        resolved = true;
        cleanup();
        if (!document.querySelector('.tool-card-auth-active')) getTabAlert().clearPermission();

        const decisionType = (typeof decision === 'object' && decision !== null) ? decision.decision : decision;

        if (decisionType === 'deny') {
          if (badge) {
            badge.className = 'tool-card-badge status-error';
            badge.innerHTML = `${ERROR_SVG} <span>${t('tool_auth_denied_badge')}</span>`;
          }
          const resEl = card.querySelector('.tool-card-result');
          if (resEl) {
            resEl.innerHTML = `<div class="tool-auth-denied-notice">${escapeHtml(t('tool_auth_denied_msg'))}</div>`;
          }
        } else {
          // Permitido: restaurar badge a ejecutando
          if (badge) {
            badge.className = 'tool-card-badge status-loading';
            badge.innerHTML = `${SPINNER_SVG} <span>${t('tool_badge_executing')}</span>`;
          }
        }

        resolve(decision);
      };

      const btnAllowOnce = authPromptEl.querySelector('.btn-auth-allow-once');
      const btnAllowSession = authPromptEl.querySelector('.btn-auth-allow-session');
      const btnAllowAlways = authPromptEl.querySelector('.btn-auth-allow-always');
      const btnAllowServer = authPromptEl.querySelector('.btn-auth-allow-server');
      const btnAllowPath = authPromptEl.querySelector('.btn-auth-allow-path');
      const btnDeny = authPromptEl.querySelector('.btn-auth-deny');
      const btnMore = authPromptEl.querySelector('.btn-auth-more');
      const moreMenu = authPromptEl.querySelector('.tool-auth-more-menu');

      btnMore?.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = btnMore.getAttribute('aria-expanded') === 'true';
        btnMore.setAttribute('aria-expanded', String(!isOpen));
        if (moreMenu) moreMenu.hidden = isOpen;
        if (!isOpen) {
          keepAuthorizationVisible(cardEl, moreMenu);
          requestAnimationFrame(syncInspectVisibility);
        }
      });
      moreMenu?.addEventListener('click', (e) => e.stopPropagation());

      btnAllowOnce?.addEventListener('click', (e) => {
        e.stopPropagation();
        handleDecision('allow_once');
      });

      btnAllowSession?.addEventListener('click', (e) => {
        e.stopPropagation();
        handleDecision('allow_session');
      });

      btnAllowAlways?.addEventListener('click', (e) => {
        e.stopPropagation();
        handleDecision('allow_always');
      });

      btnAllowServer?.addEventListener('click', (e) => {
        e.stopPropagation();
        handleDecision({
          decision: 'allow_server_always'
        });
      });

      const cmdInput = authPromptEl.querySelector('.tool-auth-cmd-input');
      const inspectBtn = authPromptEl.querySelector('.btn-auth-cmd-inspect');
      const cmdButtons = [...authPromptEl.querySelectorAll('.btn-auth-allow-cmd')];
      // La línea vale si el ejecutable no lleva "*" (el backend valida el resto del patrón).
      const commandLine = () => cmdInput?.value.trim() || '';
      const isValidCommandLine = line => Boolean(line) && !line.split(/\s+/)[0].includes('*');
      const syncInspectVisibility = () => {
        if (!cmdInput || !inspectBtn) return;
        inspectBtn.hidden = cmdInput.scrollWidth <= cmdInput.clientWidth + 1;
      };
      const syncCommandLine = () => {
        const valid = isValidCommandLine(commandLine());
        cmdButtons.forEach(button => { button.disabled = !valid; });
        cmdInput?.setAttribute('aria-invalid', String(!valid));
        syncInspectVisibility();
      };
      cmdInput?.addEventListener('input', syncCommandLine);
      inspectBtn?.addEventListener('click', async (e) => {
        e.stopPropagation();
        await getDialogs().alert(commandLine(), { title: t('tool_auth_cmd_pattern_label') });
      });
      // Enter no decide: el alcance lo elige uno de los botones.
      cmdInput?.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') e.preventDefault();
      });
      syncCommandLine();
      cmdButtons.forEach(button => button.addEventListener('click', (e) => {
        e.stopPropagation();
        const line = commandLine();
        if (!isValidCommandLine(line)) return;
        handleDecision({ decision: button.dataset.decision, commandPattern: line });
      }));

      btnAllowPath?.addEventListener('click', (e) => {
        e.stopPropagation();
        handleDecision({ decision: 'allow_always', directoryRule: ruleOffer.directoryRule });
      });

      btnDeny?.addEventListener('click', (e) => {
        e.stopPropagation();
        handleDecision('deny');
      });

      let abortHandler = null;
      if (signal) {
        abortHandler = () => handleDecision('deny');
        if (signal.aborted) {
          handleDecision('deny');
        } else {
          signal.addEventListener('abort', abortHandler, { once: true });
        }
      }
      if (authorizationResponder && !options.interactive) {
        const autoDecision = authorizationResponder(toolName, options.args);
        if (autoDecision) handleDecision(autoDecision);
      }
      if (!resolved) getTabAlert().notifyPermission();
    });
  }

  /**
   * Vista de tarjetas en vivo dentro de `container` para AgentCore.dispatchToolCall: cada tarjeta
   * abierta pide en ella la autorización y se completa con el resultado. `nest` abre otra vista
   * dentro de la tarjeta, donde el subagente pinta las suyas.
   */
  function createCardView(container, { attachListeners, scrollToBottom }) {
    return {
      open(name, args, invocationId) {
        const element = createLiveToolCard(name, args);
        element.dataset.invocationId = invocationId;
        appendToolCard(container, element);
        attachListeners(element);
        scrollToBottom();
        return {
          element,
          attachListeners,
          nest: nestedContainer => createCardView(nestedContainer, { attachListeners, scrollToBottom }),
          requestAuthorization(toolCall, authorization) {
            scrollToBottom();
            return promptToolAuthorization(element, toolCall, authorization);
          },
          complete(result, elapsedMs) {
            updateLiveToolCard(element, name, args, result, elapsedMs);
            completeToolCard(element, result);
            attachListeners(element);
            scrollToBottom();
          }
        };
      }
    };
  }

  return {
    MAX_CARDS_PER_GROUP,
    createCardView,
    renderCardHtml,
    renderStatusBadge,
    getUrlArg,
    createWebRequestView,
    createTextResultView,
    createMcpToolView,
    createLiveToolCard,
    updateLiveToolCard,
    renderHistoricalToolCard,
    appendToolCard,
    completeToolCard,
    reactivateToolCard,
    promptToolAuthorization,
    setAuthorizationResponder,
    getAuthorizationResponder
  };
}));
