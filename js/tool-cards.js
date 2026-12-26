/** Tarjetas de herramientas: grupos de llamadas, autorización y la vista que declara cada herramienta. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'));
  else root.ChatToolCards = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons);
}(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons) {
  const { escapeHtml, getUrlArg, resolveDep } = Utils;
  const { t } = I18n;
  const getRegistry = () => resolveDep('ChatAgentCore', './agent-core.js').registry;
  const getMcp = () => resolveDep('ChatMCP', './mcp.js');
  const getMcpResults = () => resolveDep('ChatMcpResults', './mcp-results.js');
  const getDialogs = () => resolveDep('ChatDialogs', './ui-dialogs.js');
  const getDiffView = () => resolveDep('ChatDiffView', './diff-view.js');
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
    if (card.querySelector('.chat-chart-card, .ask-user-card, .wait-tool-card')) {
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

  /**
   * Vista de las herramientas que descargan una URL (fetch_web_page): la tarjeta con su icono,
   * sus textos y su etiqueta de estado.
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

  function appendImageFigure(container, { dataUrl, figureClass, imageClass, alt, caption, openTitle }) {
    const doc = container.ownerDocument;
    const figure = doc.createElement('figure');
    figure.className = figureClass;
    const image = doc.createElement('img');
    image.className = imageClass;
    image.src = dataUrl;
    image.alt = alt;
    image.loading = 'lazy';
    image.decoding = 'async';
    Utils.makeImageOpenable(image, dataUrl, openTitle);
    figure.appendChild(image);
    if (caption) {
      const figcaption = doc.createElement('figcaption');
      figcaption.textContent = caption;
      figure.appendChild(figcaption);
    }
    container.appendChild(figure);
  }

  /** Vista común de herramientas que devuelven una imagen (descarga web o imagen de conocimiento). */
  function createImageResultView({ cardClass = '', titleKey, badgeKey, resultClass, referenceHtml, summary, alt, recover }) {
    const createLiveCard = (args, ui) => {
      const card = ui.createCardWrapper();
      card.innerHTML = renderCardHtml({
        className: cardClass,
        titleHtml: `<span>${escapeHtml(ui.t(titleKey))}</span>`,
        badgeHtml: `<span class="tool-card-badge status-loading">${ui.SPINNER_SVG} <span>${escapeHtml(ui.t(badgeKey))}</span></span>`,
        bodyHtml: `<div class="tool-card-result">${referenceHtml(args)}<div class="${resultClass}"></div></div>`
      });
      return card;
    };
    const updateLiveCard = (card, _args, result, elapsedMs, ui) => {
      const success = isSuccessResult(result);
      renderStatusBadge(card.querySelector('.tool-card-badge'), success, ui.t(success ? 'tool_status_success' : 'tool_status_error', { ms: elapsedMs }));
      const resultDiv = card.querySelector(`.${resultClass}`);
      Utils.setText(resultDiv, success ? summary(result) : result.error || '');
      if (success && result.dataUrl) {
        appendImageFigure(resultDiv, {
          dataUrl: result.dataUrl,
          figureClass: 'rag-image-preview',
          imageClass: 'rag-image-thumb',
          alt: alt(result, ui),
          openTitle: ui.t('image_open_tab')
        });
      }
    };
    return {
      createLiveCard,
      updateLiveCard,
      renderHistoricalCard(args, message, ui) {
        const card = createLiveCard(args, ui);
        const imgData = message?.images?.find(item => item?.dataUrl);
        updateLiveCard(card, args, recover(args, message, imgData), 0, ui);
        return card;
      }
    };
  }

  function appendMcpScreenshot(card, dataUrl, t) {
    appendImageFigure(card.querySelector('.tool-card-result'), {
      dataUrl,
      figureClass: 'mcp-screenshot-preview',
      imageClass: 'mcp-screenshot-image',
      alt: t('mcp_screenshot_alt'),
      caption: t('mcp_screenshot_caption'),
      openTitle: t('image_open_tab')
    });
  }

  function prependHeaderAction(card, { className, icon, title, label, onClick }) {
    if (card.querySelector(`.${className}`)) return;
    const actions = card.querySelector('.tool-card-header-actions');
    if (!actions) return;
    const btn = card.ownerDocument.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.title = title;
    Utils.setTrustedHtml(btn, `${Icons.get(icon, { size: 12 })} <span>${escapeHtml(label)}</span>`);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    actions.prepend(btn);
  }

  function appendFilePreviewAction(card, args, t) {
    const path = String(args?.path || args?.filepath || args?.file || '').trim();
    const content = typeof args?.content === 'string' ? args.content : '';
    if (!path || !content) return;
    if (!Utils.isPreviewable(path.match(/\.([^./\\]+)$/)?.[1])) return;
    prependHeaderAction(card, {
      className: 'btn-file-preview',
      icon: 'external-link',
      title: t('tool_preview_file_title'),
      label: t('tool_preview_file_btn'),
      onClick: () => Utils.openDocumentInNewTab(content)
    });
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

  /** Abre en una pestaña el diff de `path`; sin cambios pendientes ofrece el del último commit. */
  async function openFileDiff(manager, path, t, commitFallback = false) {
    const res = await manager.openFileDiff(path, commitFallback);
    if (res?.has_diff) {
      getDiffView().openDiffInNewTab(res);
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
   * Botón Diff de las escrituras del servidor local: abre el visor de diferencias sobre la ruta
   * absoluta del resultado, que no depende del directorio de proyecto activo al pulsarlo.
   */
  function appendFileDiffAction(card, resultText, t) {
    const path = getWrittenFilePath(resultText);
    if (!path) return;
    prependHeaderAction(card, {
      className: 'btn-file-diff',
      icon: 'git-branch',
      title: t('tool_diff_file_title'),
      label: t('tool_diff_file_btn'),
      onClick: async () => {
        const manager = getMcp().manager;
        if (!manager.isConnected()) {
          await getDialogs().alert(t('tool_diff_file_no_backend'));
          return;
        }
        try {
          await openFileDiff(manager, path, t);
        } catch (err) {
          await getDialogs().alert(err?.message || String(err));
        }
      }
    });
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

    const attachResultExtras = (card, args, resultText, screenshot, ui, allowActions) => {
      if (allowActions) {
        appendFilePreviewAction(card, args, ui.t);
        if (offersFileDiff) appendFileDiffAction(card, resultText, ui.t);
      }
      if (screenshot) appendMcpScreenshot(card, screenshot, ui.t);
      return Boolean(screenshot);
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
        return attachResultExtras(card, args, resultText, mcpResults.getSafeMcpImageDataUrl(result), ui, isSuccess);
      },
      renderHistoricalCard: (args, message, ui) => {
        const out = typeof message?.content === 'string' ? message.content : (message?.content ? JSON.stringify(message.content, null, 2) : '');
        const badge = `<span class="tool-card-badge status-success">${ui.CHECK_SVG} <span>${ui.t('tool_status_success')}</span></span>`;
        const card = renderCard(args, codeBlock(out), badge, ui, true);
        attachResultExtras(card, args, out, getMcpResults().getSafeMcpImageFromMessage(message), ui, true);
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
        promptToolAuthorization(card, call, {
          args,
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
      Utils.setTrustedHtml(cmdHeaderInspectBtn, SEARCH_SVG);
      cmdHeaderInspectBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await getDialogs().alert(cmdHeaderEl.textContent || '', { title: inspectTitle });
      });
      cmdHeaderEl.insertAdjacentElement('afterend', cmdHeaderInspectBtn);
    }
    const badge = card.querySelector('.tool-card-badge');
    renderPendingAuthBadge(badge);

    let authPromptEl = card.querySelector('.tool-card-auth-prompt');
    if (!authPromptEl) {
      authPromptEl = document.createElement('div');
      authPromptEl.className = 'tool-card-auth-prompt';
      (card.querySelector('.tool-card-collapsible-body') || cardEl).prepend(authPromptEl);
    }

    const ruleOffer = options.ruleOffer;
    const decisionActions = new Map();
    const actionButton = (actionKey, { className, icon, label, title = label, attrs = '', resolveDecision }) => {
      decisionActions.set(actionKey, resolveDecision);
      return `<button type="button" class="btn-auth-action ${className}" data-auth-action="${actionKey}"${attrs} title="${escapeHtml(title)}">${icon} <span>${escapeHtml(label)}</span></button>`;
    };
    const isValidCommandLine = line => Boolean(line)
      && !/[;&|<>\n\r]/.test(line)
      && !/^(ask|deny)\s*:/i.test(line)
      && Boolean(line.replace(/^allow\s*:/i, '').trim());
    let cmdInput = null;
    const commandLine = () => cmdInput?.value.trim() || '';

    let contextualButtonsHtml = '';
    if (ruleOffer?.type === 'command') {
      // Con "cd <dir> && git status" (o "cd <dir> ; git status") se ofrece autorizar el patrón "git status *", no cd. Cada botón concede la línea
      // de la caja (editable) con su alcance: esta sesión, este proyecto o todos los proyectos.
      const patternLabel = escapeHtml(t('tool_auth_cmd_pattern_label'));
      const inspectLabel = escapeHtml(t('tool_auth_cmd_inspect_title'));
      const scopeButton = (decision, icon, label, title) => actionButton(`cmd:${decision}`, {
        className: 'btn-auth-allow-cmd',
        icon,
        label,
        title,
        attrs: ` data-decision="${decision}"`,
        resolveDecision: () => {
          const line = commandLine();
          return isValidCommandLine(line) ? { decision, commandPattern: line } : null;
        }
      });
      const presetRow = ruleOffer.family ? `
          <div class="tool-auth-cmd-presets" role="group" aria-label="${escapeHtml(t('tool_auth_cmd_presets_label'))}">
            <button type="button" class="btn-auth-cmd-preset" data-pattern="${escapeHtml(ruleOffer.command)}" aria-pressed="true"><code>${escapeHtml(ruleOffer.command)}</code></button>
            <button type="button" class="btn-auth-cmd-preset" data-pattern="${escapeHtml(ruleOffer.family)}" aria-pressed="false"><code>${escapeHtml(ruleOffer.family)}</code></button>
          </div>` : '';
      contextualButtonsHtml = `
        <div class="tool-auth-cmd-rule" role="group" aria-label="${escapeHtml(t('tool_auth_allow_cmd_title'))}">
          ${scopeButton('allow_session', CLOCK_SVG, t('tool_auth_cmd_session'), t('tool_auth_cmd_session_title'))}
          ${scopeButton('allow_project', FOLDER_SVG, t('tool_auth_cmd_project'), t('tool_auth_cmd_project_title'))}
          ${scopeButton('allow_always', GLOBE_SVG, t('tool_auth_cmd_global'), t('tool_auth_cmd_global_title'))}
          <div class="tool-auth-cmd-input-row">
            <input type="text" class="tool-auth-cmd-input" value="${escapeHtml(ruleOffer.command)}" aria-label="${patternLabel}" title="${escapeHtml(t('tool_auth_allow_cmd_title'))}" spellcheck="false" autocomplete="off">
            <button type="button" class="btn-auth-cmd-inspect" title="${inspectLabel}" aria-label="${inspectLabel}" hidden>${SEARCH_SVG}</button>
          </div>
          ${presetRow}
        </div>
      `;
    } else if (ruleOffer?.type === 'directory') {
      // En un comando la carpeta no se deduce de la tarjeta: el botón la nombra y el título lleva la regla entera.
      const rule = ruleOffer.directoryRule;
      const folderPath = rule.slice(rule.indexOf(':') + 1).replace(/\/\*\*$/, '');
      const folder = folderPath.split('/').filter(Boolean).pop() || folderPath;
      contextualButtonsHtml = actionButton('allow_path', {
        className: 'btn-auth-allow-path',
        icon: SHIELD_SVG,
        label: t('tool_auth_allow_path_btn', { access: ruleOffer.access, folder }),
        title: t('tool_auth_allow_path_title', { rule }),
        resolveDecision: () => ({ decision: 'allow_always', directoryRule: rule })
      });
    }

    const isToolOffer = ruleOffer?.type === 'tool';
    const serverButtonHtml = isToolOffer && ruleOffer.serverId
      ? actionButton('allow_server', {
        className: 'btn-auth-allow-server',
        icon: SERVER_SVG,
        label: t('tool_auth_allow_server_btn', { server: ruleOffer.serverId }),
        title: t('tool_auth_allow_server_title', { server: ruleOffer.serverId }),
        resolveDecision: () => ({ decision: 'allow_server_always' })
      })
      : '';

    const isCommandTool = toolName === 'run_command';
    const sessionLabel = t(isCommandTool ? 'tool_auth_allow_cmd_all_session' : 'tool_auth_allow_session');
    const allowSessionButtonHtml = actionButton('allow_session', {
      className: 'btn-auth-allow-session',
      icon: CLOCK_SVG,
      label: sessionLabel,
      title: isCommandTool ? t('tool_auth_allow_cmd_all_session_title') : sessionLabel,
      resolveDecision: () => 'allow_session'
    });
    const allowAlwaysButtonHtml = isToolOffer
      ? actionButton('allow_always', {
        className: 'btn-auth-allow-always',
        icon: SHIELD_SVG,
        label: t('tool_auth_allow_always'),
        resolveDecision: () => 'allow_always'
      })
      : '';
    const allowOnceButtonHtml = actionButton('allow_once', {
      className: 'btn-auth-allow-once',
      icon: CHECK_SVG,
      label: t('tool_auth_allow_once'),
      resolveDecision: () => 'allow_once'
    });
    const denyButtonHtml = actionButton('deny', {
      className: 'btn-auth-deny',
      icon: ERROR_SVG,
      label: t('tool_auth_deny'),
      resolveDecision: () => 'deny'
    });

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
        ${allowOnceButtonHtml}
        <div class="tool-auth-more">
          <button type="button" class="btn-auth-action btn-auth-more" title="${morePermissionsTitle}" aria-label="${morePermissionsTitle}" aria-expanded="false">${CHEVRON_SVG} <span class="btn-auth-more-label">${morePermissionsLabel}</span></button>
          <div class="tool-auth-more-menu" role="group" aria-label="${morePermissionsTitle}" hidden>
            ${contextualButtonsHtml}
            ${allowSessionButtonHtml}
            ${allowAlwaysButtonHtml}
            ${serverButtonHtml}
          </div>
        </div>
        ${denyButtonHtml}
      </div>
    `;
    keepAuthorizationVisible(cardEl);

    return new Promise((resolve) => {
      let resolved = false;

      const cleanup = () => {
        authPromptEl.remove();
        cardEl.classList.remove('tool-card-auth-active');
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

      const btnMore = authPromptEl.querySelector('.btn-auth-more');
      const moreMenu = authPromptEl.querySelector('.tool-auth-more-menu');

      // Captura antes del stopPropagation de moreMenu: un único punto de despacho para todos los botones de decisión.
      authPromptEl.addEventListener('click', (e) => {
        const btn = e.target.closest?.('button[data-auth-action]');
        if (!btn || !authPromptEl.contains(btn) || btn.disabled) return;
        const resolver = decisionActions.get(btn.dataset.authAction);
        if (!resolver) return;
        e.stopPropagation();
        const decision = resolver();
        if (decision != null) handleDecision(decision);
      }, true);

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

      cmdInput = authPromptEl.querySelector('.tool-auth-cmd-input');
      const inspectBtn = authPromptEl.querySelector('.btn-auth-cmd-inspect');
      const cmdButtons = [...authPromptEl.querySelectorAll('.btn-auth-allow-cmd')];
      const presetButtons = [...authPromptEl.querySelectorAll('.btn-auth-cmd-preset')];
      const syncInspectVisibility = () => {
        if (!cmdInput || !inspectBtn) return;
        inspectBtn.hidden = cmdInput.scrollWidth <= cmdInput.clientWidth + 1;
      };
      const syncPresets = (value) => {
        presetButtons.forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.pattern === value)));
      };
      const syncCommandLine = () => {
        const line = commandLine();
        const valid = isValidCommandLine(line);
        cmdButtons.forEach(button => { button.disabled = !valid; });
        cmdInput?.setAttribute('aria-invalid', String(!valid));
        syncPresets(line);
        syncInspectVisibility();
      };
      cmdInput?.addEventListener('input', syncCommandLine);
      presetButtons.forEach(button => button.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!cmdInput) return;
        cmdInput.value = button.dataset.pattern || '';
        syncCommandLine();
      }));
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
   * abierta pide en ella la autorización y se completa con el resultado.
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
    createImageResultView,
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
