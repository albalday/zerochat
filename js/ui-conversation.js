/**
 * Módulo UI de Conversación y Canvas de Mensajes (ZeroChat).
 * Encargado del renderizado de la lista de mensajes, turnos de usuario, placeholders del asistente,
 * tarjetas de herramientas recuperadas, acciones de mensaje (copiar, reusar, borrar, ramificar),
 * listeners de código, e indicadores visuales (typing y botón para volver al final).
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'), require('./message-turns.js'));
  } else {
    root.ChatUIConversation = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons, root.ChatMessageTurns);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons, MessageTurns) {
  'use strict';

  const { resolveDep, createId, copyToClipboard, escapeHtml, sanitizeImageUrl, makeImageOpenable } = Utils;
  const { t } = I18n;
  const { extractBaseId } = MessageTurns;

  const getState = () => resolveDep('ChatState', './state.js');
  const getMarkdown = () => resolveDep('ChatMarkdown', './markdown.js');
  const getToolCards = () => resolveDep('ChatToolCards', './tool-cards.js');
  const getDebug = () => resolveDep('ChatDebug', './debug.js');

  // Última ejecución en servidor vista por conversación en esta sesión (en memoria, sin persistir).
  // Permite conservar la caja de diálogo colapsada tras terminar el turno hasta que llegue otro turno o se borre.
  const lastServerRunByConversation = new Map();

  function dismissStoredServerRun(conversationId) {
    if (!conversationId) return;
    const prev = lastServerRunByConversation.get(conversationId);
    if (prev && prev.runId) {
      lastServerRunByConversation.set(conversationId, { runId: prev.runId, dismissed: true });
    } else {
      lastServerRunByConversation.delete(conversationId);
    }
  }

  function createActionButton(doc, { className, icon, titleKey, onClick }) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = `btn-msg-action ${className}`.trim();
    button.innerHTML = Icons.get(icon, { size: 14 });
    button.title = t(titleKey);
    button.setAttribute('aria-label', t(titleKey));
    if (onClick) button.addEventListener('click', onClick);
    return button;
  }

  /** El botón copia el texto que devuelva getText en el momento del clic. */
  function bindMessageCopy(button, getText) {
    button.onclick = () => copyToClipboard(getText(), button, Icons.get('check', { size: 14 }));
  }

  /**
   * Tarjeta de error al final de un mensaje, tras los pasos ya ejecutados del turno, que se guardan
   * en el historial: `detail` es texto; `hintHtml`, HTML propio ya escapado.
   */
  function renderErrorCard({ content, actions }, { title, detail = '', hintHtml = '' }) {
    content.querySelector('.initial-cursor')?.remove();
    const card = content.ownerDocument.createElement('div');
    card.className = 'message-error-card';
    card.innerHTML = `
      <span class="message-error-card-icon">${Icons.get('alert-triangle', { size: 18 })}</span>
      <div>
        <strong>${escapeHtml(title)}</strong>
        ${detail ? `<p>${escapeHtml(detail)}</p>` : ''}
        ${hintHtml ? `<p class="message-error-card-hint">${hintHtml}</p>` : ''}
      </div>`;
    content.appendChild(card);
    actions.hidden = false;
  }

  function renderConnectionError(parts, message, url) {
    renderErrorCard(parts, {
      title: t('err_server_connect_title'),
      detail: message,
      hintHtml: t('err_server_connect_hint', { url: escapeHtml(url) })
    });
  }

  /** Error que el servidor envió dentro del streaming: ya había conectado, así que no se sugiere revisar la URL. */
  function renderStreamError(parts, serverMessage) {
    renderErrorCard(parts, { title: t('err_server_stream_title'), detail: serverMessage });
  }

  /** Aviso bajo una respuesta que el servidor cortó en el límite de salida; el texto recibido se conserva. */
  function renderTruncationNotice(content) {
    const notice = content.ownerDocument.createElement('p');
    notice.className = 'message-notice';
    notice.textContent = t('chat_response_truncated');
    content.appendChild(notice);
  }

  function injectStreamingCursor(html) {
    if (!html || html.trim() === '') return '<span class="streaming-cursor"></span>';
    const trimmed = html.trimEnd();
    const match = trimmed.match(/(<\/(?:p|li|h[1-6]|span|code|strong|em|td|blockquote|figcaption|figure)>)$/i);
    if (match) {
      const closingTag = match[1];
      return trimmed.slice(0, -closingTag.length) + '<span class="streaming-cursor"></span>' + closingTag;
    }
    return trimmed + '<span class="streaming-cursor"></span>';
  }

  function createAssistantBlock(container) {
    const block = container.ownerDocument.createElement('div');
    block.className = 'agentic-turn-block';
    container.appendChild(block);
    return block;
  }

  /**
   * Vista de un turno del asistente en `container` para ChatEngine.executeAgentTurnLoop: un bloque
   * de texto por paso y las tarjetas de sus herramientas. El primer bloque sustituye al cursor
   * inicial del marcador.
   */
  function createTurnView(container, { scrollToBottom }) {
    return {
      createBlock({ reset = false } = {}) {
        if (reset) container.replaceChildren();
        const block = createAssistantBlock(container);
        return {
          render: (text, options) => renderAssistantBlock(block, text, options),
          remove: () => block.remove()
        };
      },
      scrollToBottom,
      cards: getToolCards().createCardView(container, { attachListeners: getMarkdown().attachContentListeners, scrollToBottom })
    };
  }

  /**
   * Reconcilia los bloques de Markdown dentro de un turno sin destruir los elementos previos.
   * Conserva las instancias de imagen ya insertadas para evitar recargas, pérdidas de tamaño y parpadeos.
   */
  function updateBlockChildren(block, targetHtml) {
    const doc = block.ownerDocument;
    const template = doc.createElement('template');
    template.innerHTML = targetHtml;
    const newNodes = Array.from(template.content.childNodes).filter(node => node.nodeType !== 3 || node.textContent.trim() !== '');

    Array.from(block.childNodes).forEach(node => {
      if (node.nodeType === 3 && node.textContent.trim() === '') node.remove();
    });
    const currentNodes = Array.from(block.childNodes);

    const maxLen = Math.max(newNodes.length, currentNodes.length);
    for (let i = 0; i < maxLen; i++) {
      const cur = currentNodes[i];
      const next = newNodes[i];

      if (!cur && next) {
        block.appendChild(next);
      } else if (cur && !next) {
        cur.remove();
      } else if (cur && next) {
        if (cur.isEqualNode(next)) {
          continue;
        }

        if (cur.nodeType === 1 && next.nodeType === 1 && cur.tagName === next.tagName) {
          // Si el bloque es una figura dedicada exclusivamente a una imagen, sincronizamos sus atributos y pie
          if (cur.matches?.('figure.chat-image-figure') && next.matches?.('figure.chat-image-figure')) {
            const curImg = cur.querySelector?.('img.chat-embedded-image');
            const nextImg = next.querySelector?.('img.chat-embedded-image');
            if (curImg && nextImg && curImg.getAttribute('src') === nextImg.getAttribute('src')) {
              if (curImg.getAttribute('alt') !== nextImg.getAttribute('alt')) {
                curImg.setAttribute('alt', nextImg.getAttribute('alt') || '');
              }
              if (curImg.getAttribute('title') !== nextImg.getAttribute('title')) {
                curImg.setAttribute('title', nextImg.getAttribute('title') || '');
              }
              const curCaption = cur.querySelector?.('.chat-image-caption');
              const nextCaption = next.querySelector?.('.chat-image-caption');
              if (curCaption && nextCaption) {
                if (curCaption.textContent !== nextCaption.textContent) {
                  curCaption.textContent = nextCaption.textContent;
                }
              } else if (!curCaption && nextCaption) {
                cur.appendChild(nextCaption.cloneNode(true));
              } else if (curCaption && !nextCaption) {
                curCaption.remove();
              }
              const curCursor = cur.querySelector?.('.streaming-cursor');
              const nextCursor = next.querySelector?.('.streaming-cursor');
              if (!curCursor && nextCursor) {
                cur.appendChild(nextCursor.cloneNode(true));
              } else if (curCursor && !nextCursor) {
                curCursor.remove();
              }
              continue;
            }
          }
        }

        // Si el bloque actual contiene imágenes embebidas que se conservan en el nuevo bloque
        // (por ejemplo, dentro de listas <li>, párrafos <p> o tablas <td>), trasplantamos las
        // instancias de <img> existentes al nuevo elemento para no destruirlas ni provocar parpadeos.
        if (cur.nodeType === 1 && next.nodeType === 1 && cur.querySelectorAll && next.querySelectorAll) {
          const curImgs = Array.from(cur.querySelectorAll('img.chat-embedded-image'));
          if (curImgs.length > 0) {
            const nextImgs = Array.from(next.querySelectorAll('img.chat-embedded-image'));
            for (const curImg of curImgs) {
              const src = curImg.getAttribute('src');
              const matchIdx = nextImgs.findIndex(ni => ni.getAttribute('src') === src);
              if (matchIdx !== -1) {
                const nextImg = nextImgs[matchIdx];
                nextImgs.splice(matchIdx, 1);
                if (curImg.getAttribute('alt') !== nextImg.getAttribute('alt')) {
                  curImg.setAttribute('alt', nextImg.getAttribute('alt') || '');
                }
                if (curImg.getAttribute('title') !== nextImg.getAttribute('title')) {
                  curImg.setAttribute('title', nextImg.getAttribute('title') || '');
                }
                nextImg.parentNode?.replaceChild(curImg, nextImg);
              }
            }
          }
        }

        block.replaceChild(next, cur);
      }
    }
  }

  function renderAssistantBlock(block, text, { streaming = false } = {}) {
    const Markdown = getMarkdown();
    const html = Markdown.parseMarkdown(text);
    const targetHtml = streaming ? injectStreamingCursor(html) : html;
    updateBlockChildren(block, targetHtml);
    Markdown.attachContentListeners(block);
  }

  const SCROLL_STICK_THRESHOLD_PX = 40;
  const SCROLL_UP_KEYS = new Set(['PageUp', 'ArrowUp', 'Home']);
  // Estado efímero de vista ligado a cada contenedor DOM; no se comparte entre subsistemas.
  const scrollStates = new WeakMap();

  function distanceFromBottom(container) {
    return container.scrollHeight - container.scrollTop - container.clientHeight;
  }

  // Los gestos hacia arriba despegan la vista al instante: el siguiente chunk podría
  // devolverla al final antes de que llegue el evento scroll correspondiente.
  function getScrollState(container) {
    let state = scrollStates.get(container);
    if (state) return state;
    state = { stick: true, lastTop: container.scrollTop, touchY: null };
    scrollStates.set(container, state);

    const release = () => { state.stick = false; };
    container.addEventListener('wheel', event => {
      if (event.deltaY < 0) release();
    }, { passive: true });
    container.addEventListener('keydown', event => {
      if (SCROLL_UP_KEYS.has(event.key)) release();
    });
    container.addEventListener('touchstart', event => {
      state.touchY = event.touches?.[0]?.clientY ?? null;
    }, { passive: true });
    container.addEventListener('touchmove', event => {
      const y = event.touches?.[0]?.clientY;
      if (state.touchY !== null && typeof y === 'number' && y > state.touchY) release();
      state.touchY = y ?? state.touchY;
    }, { passive: true });
    container.addEventListener('scroll', () => {
      const top = container.scrollTop;
      if (distanceFromBottom(container) <= SCROLL_STICK_THRESHOLD_PX) {
        state.stick = true;
      } else if (top < state.lastTop) {
        // Arrastre de la barra u otro desplazamiento ascendente sin gesto previo detectado.
        release();
      }
      state.lastTop = top;
    }, { passive: true });
    container.addEventListener('load', event => {
      if (event.target && event.target.tagName === 'IMG') {
        scrollToBottom(container);
      }
    }, true);
    if (typeof ResizeObserver === 'function') {
      let resizeScheduled = false;
      new ResizeObserver(() => {
        if (!state.stick || resizeScheduled) return;
        resizeScheduled = true;
        requestAnimationFrame(() => {
          resizeScheduled = false;
          if (!state.stick) return;
          scrollToBottom(container);
          state.lastTop = container.scrollTop;
        });
      }).observe(container);
    }
    return state;
  }

  function scrollToBottom(container, { force = false } = {}) {
    const state = getScrollState(container);
    if (force) state.stick = true;
    if (!state.stick) return;
    // 'instant' evita que el scroll-behavior: smooth del CSS compita con el gesto del usuario.
    container.scrollTo({ top: container.scrollHeight, behavior: 'instant' });
  }

  /**
   * Muestra `button` mientras la vista no está al final de `container`; al pulsarlo vuelve al
   * final y la deja pegada. Se reevalúa al desplazarse, al cambiar el contenido y al redimensionar.
   */
  function mountScrollToBottomButton(container, button) {
    let pending = false;
    const update = () => {
      pending = false;
      button.hidden = container.hidden || distanceFromBottom(container) <= SCROLL_STICK_THRESHOLD_PX;
    };
    const schedule = () => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(update);
    };
    container.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    if (typeof ResizeObserver === 'function') new ResizeObserver(schedule).observe(container);
    new MutationObserver(schedule).observe(container, {
      childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'open', 'hidden']
    });
    button.addEventListener('click', () => {
      scrollToBottom(container, { force: true });
      button.hidden = true;
    });
    schedule();
  }

  let typingIndicatorEl = null;

  function showTypingIndicator(container) {
    if (typingIndicatorEl) return;
    const wrapper = container.ownerDocument.createElement('div');
    wrapper.id = 'typing-indicator-wrapper';
    wrapper.className = 'message-wrapper assistant';
    wrapper.innerHTML = '<div class="message-row assistant"><div class="typing-indicator"><span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span></div></div>';
    typingIndicatorEl = wrapper;
    container.appendChild(wrapper);
    scrollToBottom(container);
  }

  function removeTypingIndicator() {
    typingIndicatorEl?.remove();
    typingIndicatorEl = null;
  }

  /**
   * Mensajes del historial que representa un wrapper: su id, el id base de su turno y, en un grupo
   * del asistente, los ids de todos sus mensajes. Es la referencia que recibe
   * ChatConversationService.createConversationBranch.
   */
  function getMessageRef(wrapper) {
    const msgId = wrapper.getAttribute('data-msg-id') || '';
    return {
      msgId,
      baseId: wrapper.getAttribute('data-base-id') || extractBaseId(msgId),
      explicitIds: (wrapper.getAttribute('data-msg-ids') || '').split(',').filter(Boolean)
    };
  }

  /** Asocia al wrapper del asistente los mensajes de la respuesta en curso: los posteriores al último del usuario. */
  function setAssistantGroupMessageIds(wrapper, history) {
    const lastUserIndex = history.findLastIndex(message => message.role === 'user');
    const ids = history.slice(lastUserIndex + 1).map(message => message.id);
    if (ids.length > 0) wrapper.setAttribute('data-msg-ids', ids.join(','));
  }

  /** Borra el turno del mensaje y, si queda la conversación vacía, vuelve a mostrar la bienvenida. */
  function syncLastTurnDeleteButtons(container) {
    const wrappers = [...container.querySelectorAll('.message-wrapper:not(.server-run-live-wrapper)')];
    const lastUserIdx = wrappers.findLastIndex(el => el.classList.contains('user'));
    wrappers.forEach((el, idx) => {
      const btn = el.querySelector('.btn-delete');
      if (btn) btn.hidden = lastUserIdx < 0 || idx < lastUserIdx;
    });
  }

  function removeLastTurn({ messagesList, welcomeBanner, saveSession, onReuse }) {
    const State = getState();
    if (State.isConversationBusy()) return;

    const result = State.removeLastTurn();
    if (!result.ok || result.removedCount === 0) return;

    const wrappers = [...messagesList.querySelectorAll('.message-wrapper:not(.server-run-live-wrapper)')];
    const lastUserIdx = wrappers.findLastIndex(el => el.classList.contains('user'));
    if (lastUserIdx >= 0) {
      for (let i = lastUserIdx; i < wrappers.length; i++) wrappers[i].remove();
    }
    syncLastTurnDeleteButtons(messagesList);
    const activeId = getState().get('sessions')?.activeId;
    dismissStoredServerRun(activeId);
    messagesList.querySelector('.server-run-live-wrapper')?.remove();
    getDebug().addLog('system', t('msg_deleted_log', { count: result.removedCount }));
    if (!messagesList.querySelector('.message-wrapper')) {
      messagesList.appendChild(welcomeBanner);
      welcomeBanner.hidden = false;
    }
    if (result.removedPrompt) onReuse?.(result.removedPrompt);
    saveSession();
  }

  /** Estructura común de un mensaje: wrapper > row > content-wrapper > [content, footer > actions]. */
  function createMessageSkeleton(container, role, msgId) {
    const doc = container.ownerDocument;
    const wrapper = doc.createElement('div');
    wrapper.className = `message-wrapper ${role}`;
    wrapper.setAttribute('data-msg-id', msgId);
    wrapper.innerHTML = `<div class="message-row ${role}"><div class="message-content-wrapper"><div class="message-content"></div><div class="message-footer-row"><div class="message-actions"></div></div></div></div>`;
    return {
      doc,
      wrapper,
      row: wrapper.querySelector('.message-row'),
      content: wrapper.querySelector('.message-content'),
      footerRow: wrapper.querySelector('.message-footer-row'),
      actions: wrapper.querySelector('.message-actions')
    };
  }

  function insertMessage(container, wrapper, isNew, scrollOptions) {
    container.appendChild(wrapper);
    if (isNew) {
      wrapper.classList.add('is-new-message');
      wrapper.addEventListener('animationend', () => wrapper.classList.remove('is-new-message'), { once: true });
    }
    scrollToBottom(container, scrollOptions);
  }

  function renderImageThumbnails(doc, content, images) {
    const grid = doc.createElement('div');
    grid.className = 'message-images-grid';
    for (const image of images) {
      const item = doc.createElement('div');
      item.className = 'message-image-item';
      const name = image.name || '';
      const safeUrl = sanitizeImageUrl(image.dataUrl);
      if (safeUrl) {
        const img = doc.createElement('img');
        img.src = safeUrl;
        img.alt = name;
        img.className = 'message-image-thumb';
        const title = name ? `${name} — ${t('image_open_tab')}` : t('image_open_tab');
        makeImageOpenable(img, safeUrl, title);
        item.appendChild(img);
      } else if (image.blobId) {
        const img = doc.createElement('img');
        img.alt = name;
        img.className = 'message-image-thumb';
        resolveDep('ChatStorage', './storage.js').getBlob(image.blobId).then(blob => {
          if (blob?.dataUrl) {
            const url = sanitizeImageUrl(blob.dataUrl);
            if (url) {
              img.src = url;
              const title = name ? `${name} — ${t('image_open_tab')}` : t('image_open_tab');
              makeImageOpenable(img, url, title);
            }
          }
        }).catch(err => console.warn('[UIConversation] Could not load blob thumbnail:', err));
        item.appendChild(img);
      }
      const caption = doc.createElement('div');
      caption.className = 'message-image-caption';
      caption.textContent = name;
      item.appendChild(caption);
      grid.appendChild(item);
    }
    content.appendChild(grid);
  }

  function appendUserMessage(container, welcomeBanner, { text = '', originalPrompt = text, attachedImages = [], existingMsgId }, { onReuse, onDelete }) {
    welcomeBanner.hidden = true;
    const msgId = existingMsgId || createId('msg_usr');
    const { doc, wrapper, content, actions } = createMessageSkeleton(container, 'user', msgId);
    content.textContent = text;
    if (attachedImages.length > 0) renderImageThumbnails(doc, content, attachedImages);

    const btnCopy = createActionButton(doc, { className: 'btn-copy-user', icon: 'copy', titleKey: 'btn_copy_user_title' });
    bindMessageCopy(btnCopy, () => originalPrompt || text);
    actions.append(
      createActionButton(doc, { className: 'btn-reuse', icon: 'edit', titleKey: 'btn_reuse_title', onClick: () => onReuse(originalPrompt || text) }),
      btnCopy,
      createActionButton(doc, { className: 'btn-delete', icon: 'trash', titleKey: 'btn_undo_last_turn_title', onClick: () => onDelete() })
    );

    if (!existingMsgId) {
      dismissStoredServerRun(getState().get('sessions')?.activeId);
      container.querySelector('.server-run-live-wrapper')?.remove();
    }
    insertMessage(container, wrapper, !existingMsgId, { force: true });
    syncLastTurnDeleteButtons(container);
    return msgId;
  }

  function createAssistantMessagePlaceholder(container, existingMsgId, { onBranch, onDelete }) {
    const rawId = existingMsgId || createId('msg_ast');
    const baseId = extractBaseId(rawId) || rawId;
    const { doc, wrapper, content, footerRow, actions } = createMessageSkeleton(container, 'assistant', existingMsgId ? rawId : baseId);
    wrapper.setAttribute('data-base-id', baseId);
    content.innerHTML = '<span class="streaming-cursor initial-cursor"></span>';
    actions.hidden = true;

    const statsContainer = doc.createElement('div');
    statsContainer.className = 'message-stats';
    statsContainer.hidden = true;
    footerRow.prepend(statsContainer);

    const btnBranch = createActionButton(doc, { className: 'btn-branch-conversation', icon: 'git-branch', titleKey: 'btn_branch_title', onClick: () => onBranch(wrapper) });
    const btnCopy = createActionButton(doc, { className: 'btn-copy-full', icon: 'copy', titleKey: 'btn_copy_title' });
    actions.append(
      btnBranch,
      btnCopy,
      createActionButton(doc, { className: 'btn-delete', icon: 'trash', titleKey: 'btn_undo_last_turn_title', onClick: () => onDelete() })
    );

    insertMessage(container, wrapper, !existingMsgId);
    syncLastTurnDeleteButtons(container);
    return { wrapper, content, footerRow, actions, btnCopy, statsContainer, msgId: wrapper.getAttribute('data-msg-id') };
  }

  function renderContextSummaryBanner(container, summaryBlock) {
    const banner = container.ownerDocument.createElement('details');
    banner.className = 'branch-summary-banner';
    banner.innerHTML = `<summary class="branch-summary-header"><span class="branch-summary-title">${Icons.get('git-branch', { size: 14 })}<span>${escapeHtml(t('chat_branch_summary_title'))}</span></span></summary>
      <div class="branch-summary-body">${getMarkdown().parseMarkdown(summaryBlock.content)}</div>`;
    container.appendChild(banner);
    getMarkdown().attachContentListeners(banner);
    return banner;
  }

  function setBranchButtonState(button, { loading, label = t('btn_branch_title') }) {
    button.disabled = loading;
    button.classList.toggle('is-loading', loading);
    button.innerHTML = loading ? Icons.get('spinner', { size: 14, className: 'ui-icon-spin' }) : Icons.get('git-branch', { size: 14 });
    button.title = label;
    button.setAttribute('aria-label', label);
  }

  function showBranchLoadingIndicator(wrapper, label = t('chat_branch_summarizing')) {
    setBranchButtonState(wrapper.querySelector('.btn-branch-conversation'), { loading: true, label });
    let indicator = wrapper.querySelector('.branch-progress-indicator');
    if (!indicator) {
      indicator = wrapper.ownerDocument.createElement('div');
      indicator.className = 'branch-progress-indicator';
      indicator.setAttribute('role', 'status');
      indicator.setAttribute('aria-live', 'polite');
      indicator.innerHTML = Icons.get('spinner', { size: 14, className: 'ui-icon-spin' });
      const textSpan = wrapper.ownerDocument.createElement('span');
      textSpan.textContent = label;
      indicator.appendChild(textSpan);
      wrapper.querySelector('.message-footer-row').before(indicator);
    }
    return indicator;
  }

  function hideBranchLoadingIndicator(wrapper) {
    wrapper.querySelector('.branch-progress-indicator')?.remove();
    setBranchButtonState(wrapper.querySelector('.btn-branch-conversation'), { loading: false });
  }

  function renderMessageStats(statsContainer, stats) {
    if (!statsContainer || !stats || typeof stats !== 'object') return;
    const clockSvg = Icons.get('clock', { size: 11 });
    const parts = [];
    const calls = Number(stats.modelCalls) || 0;
    const isMultiCall = calls > 1;
    if (isMultiCall) {
      parts.push(`<span class="stat-item stat-item-calls" title="${escapeHtml(t('stat_calls_title'))}">${Icons.get('layers', { size: 11 })} <span>${escapeHtml(t('stat_calls', { count: calls }))}</span></span>`);
    } else {
      if (stats.ttftSec && Number(stats.ttftSec) > 0) {
        parts.push(`<span class="stat-item stat-item-ttft" title="${escapeHtml(t('stat_ttft_title'))}">${clockSvg} <span>${escapeHtml(t('stat_ttft', { sec: stats.ttftSec }))}</span></span>`);
      }
      if (stats.tokensPerSec && Number(stats.tokensPerSec) > 0) {
        parts.push(`<span class="stat-item stat-item-speed" title="${escapeHtml(t('stat_speed_title'))}">${Icons.get('zap', { size: 11 })} <span>${escapeHtml(t('stat_speed', { speed: stats.tokensPerSec }))}</span></span>`);
      }
    }
    const wallSec = Number(stats.turnSec) || 0;
    const modelSec = Number(stats.totalSec) || 0;
    const displaySec = wallSec > 0 ? wallSec : modelSec;
    if (displaySec > 0) {
      const formattedTotal = Utils.formatDuration(displaySec);
      const hasBreakdown = wallSec > 0 && modelSec > 0 && Math.abs(wallSec - modelSec) >= 0.5;
      const totalTitle = hasBreakdown
        ? t('stat_total_time_breakdown_title', { total: formattedTotal, model: Utils.formatDuration(modelSec) })
        : t('stat_total_time_title');
      parts.push(`<span class="stat-item stat-item-total" title="${escapeHtml(totalTitle)}">${clockSvg} <span>${escapeHtml(formattedTotal)}</span></span>`);
    }
    const tokenCount = Number(stats.tokens) || Number(stats.completionTokens) || 0;
    if (tokenCount > 0) {
      parts.push(`<span class="stat-item stat-item-tokens" title="${escapeHtml(t('stat_tokens_title'))}">${Icons.get('file-text', { size: 11 })} <span>${escapeHtml(t('stat_tokens', { tokens: Utils.formatTokenCount(tokenCount) }))}</span></span>`);
    }
    const reasoningCount = Number(stats.reasoningTokens) || 0;
    if (reasoningCount > 0) {
      const titleKey = stats.reasoningEstimated ? 'stat_reasoning_estimated_title' : 'stat_reasoning_title';
      parts.push(`<span class="stat-item stat-item-reasoning" title="${escapeHtml(t(titleKey))}">${Icons.get('brain', { size: 11 })} <span>${escapeHtml(t('stat_reasoning_tokens', { tokens: Utils.formatEstimatedCount(reasoningCount, stats.reasoningEstimated) }))}</span></span>`);
    }
    const cachedCount = Number(stats.cachedTokens) || 0;
    if (cachedCount > 0) {
      parts.push(`<span class="stat-item stat-item-cache" title="${escapeHtml(t('stat_cache_title'))}">${Icons.get('database', { size: 11 })} <span>${escapeHtml(t('stat_cache_tokens', { tokens: Utils.formatTokenCount(cachedCount) }))}</span></span>`);
    }
    if (parts.length === 0) {
      statsContainer.hidden = true;
      return;
    }
    statsContainer.hidden = false;
    statsContainer.innerHTML = parts.join('<span class="stat-sep">•</span>');
  }

  /** Pinta un grupo de mensajes del asistente (turnos y herramientas) en un solo bloque. */
  function renderAssistantGroup(messagesList, group, callbacks, { isLastGroup = false } = {}) {
    const groupMsgIds = group.map(message => message.id);
    const groupBaseId = group.map(message => extractBaseId(message.id)).find((base, index) => base !== group[index].id)
      || extractBaseId(group[0].id);
    const { wrapper, content, actions, btnCopy, statsContainer } = createAssistantMessagePlaceholder(messagesList, groupBaseId, callbacks);
    wrapper.setAttribute('data-msg-ids', groupMsgIds.join(','));
    content.innerHTML = '';

    const ToolCards = getToolCards();
    const markdownParts = [];
    const lastAssistant = isLastGroup ? group.findLast(message => message.role === 'assistant') : null;
    for (const [index, item] of group.entries()) {
      if (item.role !== 'assistant') continue;
      if (item.content) {
        const block = createAssistantBlock(content);
        if (item.cliCommand === true) {
          const output = block.ownerDocument.createElement('pre');
          output.className = 'tool-result-pre';
          output.textContent = item.content;
          block.appendChild(output);
        } else {
          renderAssistantBlock(block, item.content);
        }
        markdownParts.push(item.content);
      }
      const onAuthorizationDecision = item === lastAssistant ? callbacks.onToolAuthorization : null;
      // Los resultados de este paso son los mensajes tool que lo siguen: una llamada solo toma el suyo, por su id o,
      // si no lo tiene, por su posición en el lote, y nunca el de otra llamada del turno a la misma herramienta.
      const stepResults = [];
      for (let next = index + 1; next < group.length && group[next].role === 'tool'; next++) stepResults.push(group[next]);
      for (const [callIndex, toolCall] of (item.tool_calls || []).entries()) {
        const toolMsg = toolCall.id
          ? stepResults.find(message => message.tool_call_id === toolCall.id)
          : stepResults[callIndex];
        const card = ToolCards.renderHistoricalToolCard(toolCall, toolMsg, { onAuthorizationDecision });
        const success = !toolMsg?.content || !/"success"\s*:\s*false|"error"\s*:/i.test(toolMsg.content);
        ToolCards.appendToolCard(content, card, { completed: true, success });
      }
    }

    if (content.children.length === 0) {
      content.innerHTML = `<p><em>${escapeHtml(t('no_text_response'))}</em></p>`;
    }
    const fullAssistantMarkdown = markdownParts.join('\n\n');
    bindMessageCopy(btnCopy, () => fullAssistantMarkdown || content.innerText);
    const groupStats = MessageTurns.summarizeHistoryUsage(group);
    if (groupStats) renderMessageStats(statsContainer, groupStats);
    actions.hidden = false;
    getMarkdown().attachContentListeners(content);
  }

  function placeServerRunWrapper(messagesList, wrapper, ended) {
    if (!ended) {
      if (messagesList.lastElementChild !== wrapper) messagesList.appendChild(wrapper);
      return;
    }
    const wrappers = [...messagesList.querySelectorAll('.message-wrapper:not(.server-run-live-wrapper)')];
    const lastUser = wrappers.findLast(el => el.classList.contains('user'));
    const lastAssistant = wrappers.findLast(el => el.classList.contains('assistant'));
    const assistantFollowsLastUser = Boolean(lastAssistant) && (
      !lastUser
      || Boolean(lastUser.compareDocumentPosition(lastAssistant) & 4) // DOCUMENT_POSITION_FOLLOWING
    );
    if (assistantFollowsLastUser) {
      if (wrapper.nextElementSibling !== lastAssistant) messagesList.insertBefore(wrapper, lastAssistant);
    } else if (messagesList.lastElementChild !== wrapper) {
      messagesList.appendChild(wrapper);
    }
  }

  function syncServerRunBannerToggle(bannerEl, toggleBtn, stepEl, stepText, collapsed) {
    const hasStep = Boolean(stepText);
    bannerEl.classList.toggle('is-collapsed', hasStep && collapsed);
    stepEl.hidden = !hasStep || collapsed;
    toggleBtn.hidden = !hasStep;
    if (!hasStep) return;
    const label = t(collapsed ? 'server_run_btn_expand' : 'server_run_btn_collapse');
    toggleBtn.setAttribute('aria-expanded', String(!collapsed));
    toggleBtn.title = label;
    toggleBtn.setAttribute('aria-label', label);
  }

  /**
   * Muestra o actualiza el bloque de ejecución en servidor: mientras corre va al final con el paso en vivo;
   * al terminar, si tuvo texto en su caja de diálogo (o terminó en error/límite), se coloca antes de la última
   * respuesta del asistente y se minimiza automáticamente en memoria durante la sesión hasta el siguiente turno.
   */
  function renderLiveServerRun(messagesList, welcomeBanner, activeRun, focusRun) {
    const activeSessionId = getState().get('sessions')?.activeId;
    const conversationId = activeSessionId || activeRun?.conversationId || focusRun?.conversation_id || '';
    const focus = focusRun && (!conversationId || focusRun.conversation_id === conversationId) ? focusRun : null;
    const prev = conversationId ? lastServerRunByConversation.get(conversationId) : null;
    const hasActiveStatus = Boolean(activeRun && ['running', 'error', 'limit'].includes(activeRun.status));

    let entry = null;
    if (hasActiveStatus) {
      const runId = activeRun.runId || focus?.run_id || '';
      const ended = activeRun.status !== 'running';
      const isNewRun = Boolean(
        !prev
        || prev.dismissed
        || (runId && prev.runId && prev.runId !== runId)
        || (focus?.optimistic && prev.status !== 'running')
      );
      const focusStep = typeof focus?.step_text === 'string' ? focus.step_text.trim() : '';
      const stepText = focusStep || (!isNewRun && !focus?.optimistic ? (prev?.stepText || '') : '');
      const errorText = typeof focus?.error === 'string' && focus.error.trim()
        ? focus.error.trim()
        : (!isNewRun ? (prev?.error || '') : '');
      let collapsed = !isNewRun ? Boolean(prev?.collapsed) : false;
      if (ended && stepText && (!prev || prev.status === 'running' || isNewRun)) collapsed = true;
      entry = { runId, status: activeRun.status, stepText, error: errorText, collapsed, dismissed: false };
      if (conversationId) lastServerRunByConversation.set(conversationId, entry);
    } else {
      const focusStep = typeof focus?.step_text === 'string' ? focus.step_text.trim() : '';
      const focusRunId = focus?.run_id || '';
      const isNeedsInput = focus?.status === 'needs_input';
      const focusEnded = Boolean(focus && ['completed', 'error', 'limit'].includes(focus.status));
      const sameStoredRun = Boolean(prev && (!focusRunId || !prev.runId || prev.runId === focusRunId));
      const wasDismissed = Boolean(prev?.dismissed && (!focusRunId || prev.runId === focusRunId));
      const stepText = isNeedsInput
        ? ''
        : (focusEnded && focusStep
          ? focusStep
          : (sameStoredRun && !wasDismissed ? (prev?.stepText || '') : ''));

      if (!wasDismissed && stepText) {
        const status = focusEnded ? focus.status : 'completed';
        const errorText = typeof focus?.error === 'string' && focus.error.trim()
          ? focus.error.trim()
          : (sameStoredRun ? (prev?.error || '') : '');
        const collapsed = sameStoredRun && prev && prev.status !== 'running'
          ? Boolean(prev.collapsed)
          : true;
        entry = { runId: focusRunId || prev?.runId || '', status, stepText, error: errorText, collapsed, dismissed: false };
        if (conversationId) lastServerRunByConversation.set(conversationId, entry);
      } else {
        if (conversationId && !wasDismissed) lastServerRunByConversation.delete(conversationId);
        messagesList.querySelector('.server-run-live-wrapper')?.remove();
        return null;
      }
    }

    const ended = entry.status !== 'running';
    const isError = entry.status === 'error' || entry.status === 'limit';
    welcomeBanner.hidden = true;
    let wrapper = messagesList.querySelector('.server-run-live-wrapper');
    if (!wrapper) {
      const doc = messagesList.ownerDocument;
      wrapper = doc.createElement('div');
      wrapper.className = 'message-wrapper assistant server-run-live-wrapper';
      wrapper.innerHTML = `<div class="message-row assistant"><div class="message-content-wrapper"><div class="message-content"><div class="server-run-banner"><span class="server-run-banner-icon">${Icons.get('clock', { size: 14 })}</span><span class="server-run-banner-title"></span><button type="button" class="server-run-toggle-btn" hidden>${Icons.get('chevron-down', { size: 14 })}</button><span class="server-run-step" hidden></span></div></div></div></div>`;
      messagesList.appendChild(wrapper);
    }
    placeServerRunWrapper(messagesList, wrapper, ended);

    const bannerEl = wrapper.querySelector('.server-run-banner');
    bannerEl.classList.toggle('is-error', isError);
    bannerEl.classList.toggle('is-completed', entry.status === 'completed');

    const titleEl = wrapper.querySelector('.server-run-banner-title');
    if (entry.status === 'limit') {
      titleEl.textContent = t('server_run_limit_banner', { reason: entry.error || t('notice_error') });
    } else if (entry.status === 'error') {
      titleEl.textContent = t('server_run_error_banner', { error: entry.error || t('notice_error') });
    } else if (entry.status === 'completed') {
      titleEl.textContent = t('server_run_completed_banner');
    } else {
      titleEl.textContent = t('server_run_active_banner');
    }

    const stepEl = wrapper.querySelector('.server-run-step');
    const toggleBtn = wrapper.querySelector('.server-run-toggle-btn');
    stepEl.textContent = entry.stepText;
    syncServerRunBannerToggle(bannerEl, toggleBtn, stepEl, entry.stepText, entry.collapsed);
    toggleBtn.onclick = () => {
      entry.collapsed = !entry.collapsed;
      syncServerRunBannerToggle(bannerEl, toggleBtn, stepEl, entry.stepText, entry.collapsed);
    };

    if (!ended) scrollToBottom(messagesList);
    return wrapper;
  }

  function renderSessionMessages(elements, history, callbacks) {
    const { messagesList, welcomeBanner } = elements;
    messagesList.innerHTML = '';

    const summaryBlock = history.find(message => message._isSummaryBlock);
    if (summaryBlock) renderContextSummaryBanner(messagesList, summaryBlock);

    const messages = history.filter(message => message.role !== 'system');
    if (messages.length === 0 && !summaryBlock) {
      messagesList.appendChild(welcomeBanner);
      welcomeBanner.hidden = false;
      callbacks.resetTelemetry();
      return;
    }
    welcomeBanner.hidden = true;

    let i = 0;
    while (i < messages.length) {
      const msg = messages[i];
      if (msg.role === 'user') {
        appendUserMessage(messagesList, welcomeBanner, {
          text: msg.content,
          attachedImages: msg.images || [],
          existingMsgId: msg.id
        }, callbacks);
        i++;
        continue;
      }
      const group = [];
      while (i < messages.length && messages[i].role !== 'user') group.push(messages[i++]);
      renderAssistantGroup(messagesList, group, callbacks, { isLastGroup: i === messages.length });
    }

    scrollToBottom(messagesList, { force: true });
    callbacks.updateTelemetry();
  }

  /** Solo la última pregunta de ask_user, si sigue pendiente, admite elegir opción. */
  function syncAskUserCards(messagesList, pending) {
    const cards = [...messagesList.querySelectorAll('.ask-user-card')];
    cards.forEach((card, index) => {
      const active = pending && index === cards.length - 1;
      card.classList.toggle('ask-user-answered', !active);
      card.querySelectorAll('[data-ask-option]').forEach(button => { button.disabled = !active; });
    });
  }

  /** Enlaza las opciones rápidas de ask_user en el contenedor de mensajes. */
  function mountAskUserOptions(messagesList, { isBlocked, onSelectOption }) {
    messagesList.addEventListener('click', event => {
      const button = event.target.closest('[data-ask-option]');
      if (!button || button.disabled || isBlocked()) return;
      const label = button.getAttribute('data-ask-option');
      if (!label) return;
      messagesList.querySelectorAll('[data-ask-option]').forEach(option => { option.disabled = true; });
      onSelectOption(label);
    });
  }

  return {
    bindMessageCopy,
    renderErrorCard,
    renderConnectionError,
    renderStreamError,
    renderTruncationNotice,
    createAssistantBlock,
    renderAssistantBlock,
    createTurnView,
    getMessageRef,
    setAssistantGroupMessageIds,
    scrollToBottom,
    mountScrollToBottomButton,
    syncAskUserCards,
    mountAskUserOptions,
    showTypingIndicator,
    removeTypingIndicator,
    removeLastTurn,
    appendUserMessage,
    createAssistantMessagePlaceholder,
    renderLiveServerRun,
    renderMessageStats,
    renderSessionMessages,
    showBranchLoadingIndicator,
    hideBranchLoadingIndicator
  };
}));
