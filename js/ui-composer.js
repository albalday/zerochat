/**
 * Módulo de Interfaz de Usuario para el Compositor de Mensajes (ZeroChat).
 * Gestiona el formulario del chat, textarea con auto-ajuste de altura,
 * eventos de teclado (Ctrl/Cmd+Enter envía; Enter inserta salto de línea), portapapeles (imágenes), arrastrar y soltar (drag & drop),
 * renderizado de adjuntos, y sincronización de controles de generación (Enviar / Parar).
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'));
  } else {
    root.ChatUIComposer = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons) {
  'use strict';

  const { resolveDep, formatBytes, setTrustedHtml } = Utils;
  const { t } = I18n;

  const getAttachments = () => resolveDep('ChatAttachments', './attachments.js');
  const getFileParser = () => resolveDep('ChatFileParser', './file-parser.js');
  const getDialogs = () => resolveDep('ChatDialogs', './ui-dialogs.js');
  const getGenerationStatus = () => resolveDep('ChatUIGenerationStatus', './ui-generation-status.js');
  const getServerRun = () => resolveDep('ChatServerRun', './server-run.js');
  const getUpdatePlanMeta = () => resolveDep('ChatBuiltinUpdatePlanTool', './tools/builtin/update-plan.tool.js').metadata;

  // Aviso de atención: firmas conversación:estado que se ven (`shown`) y las que había al cerrarlo (`dismissed`).
  // Solo en memoria de la pestaña: al recargar o abrir otra vuelve a verse.
  const attentionKeys = { shown: '', dismissed: '' };
  let planCollapsed = false;
  let lastPlanItems = [];
  let lastPlanState = { key: '', goal: '', items: [], editable: false };
  const dismissedPlanIndices = new Set();

  const listeners = Utils.createListenerGroup();
  const { listen } = listeners;

  // field-sizing:content ajusta la altura en CSS; esto cubre los navegadores que aún no lo admiten.
  function autoResizeTextarea(elements) {
    if (CSS.supports('field-sizing', 'content')) return;
    const input = elements.userInput;
    if (!input.value) {
      input.style.height = '';
      return;
    }
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  }

  /** Escribe un texto en el compositor y le devuelve el foco, como si lo hubiera tecleado el usuario. */
  function setPromptValue(elements, text) {
    elements.userInput.value = text;
    autoResizeTextarea(elements);
    elements.userInput.focus();
  }

  /** Chip de un adjunto; su botón de quitar lleva el índice que lee el listener delegado de mount(). */
  function createFileChip(file, index) {
    const chip = document.createElement('div');
    chip.className = 'file-chip';

    // Los SVG proceden exclusivamente de Icons.
    const icon = document.createElement('span');
    icon.className = 'file-chip-icon';
    setTrustedHtml(icon, Icons.get(file.type === 'image' ? 'image' : 'file-text', { size: 14 }));

    const name = document.createElement('span');
    name.className = 'file-chip-name';
    name.textContent = file.name;
    name.title = file.name;

    const size = document.createElement('span');
    size.className = 'file-chip-size';
    size.textContent = `(${formatBytes(file.size)})`;

    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'file-chip-remove';
    removeButton.dataset.index = String(index);
    removeButton.title = t('btn_delete');
    removeButton.setAttribute('aria-label', t('btn_delete'));
    setTrustedHtml(removeButton, Icons.get('close', { size: 12 }));

    chip.append(icon, name, size, removeButton);
    return chip;
  }

  function renderAttachedFiles(elements) {
    const files = getAttachments().getFiles();
    elements.attachmentsContainer.replaceChildren(...files.map(createFileChip));
    elements.attachmentsContainer.hidden = files.length === 0;
  }

  function removeAttachedFile(elements, index) {
    getAttachments().removeFileAt(index);
    renderAttachedFiles(elements);
    autoResizeTextarea(elements);
  }

  function clearAttachedFiles(elements) {
    getAttachments().clearFiles();
    renderAttachedFiles(elements);
    elements.fileInput.value = '';
  }

  async function processFiles(elements, files) {
    const Attachments = getAttachments();
    const Dialogs = getDialogs();
    for (const file of files) {
      const check = Attachments.validateFileSize(file);
      if (!check.valid) {
        await Dialogs.alert(t('err_file_too_large', { name: file.name, max: formatBytes(check.maxBytes) }), { type: 'error' });
        continue;
      }
      try {
        Attachments.addFile(await getFileParser().parseFile(file));
      } catch (err) {
        console.error(`Error processing file ${file.name}:`, err);
        await Dialogs.alert(t('err_file_process', { name: file.name, err: err.message || err }), { type: 'error' });
      }
    }
    renderAttachedFiles(elements);
    elements.userInput.focus();
  }

  function handlePasteEvent(event, elements) {
    const images = [...(event.clipboardData?.items || [])]
      .filter(item => item.type.startsWith('image/'))
      .map(item => item.getAsFile())
      .filter(Boolean);
    if (!images.length) return;
    event.preventDefault();
    processFiles(elements, images);
  }

  function syncGenerationControls(elements, isGenerating) {
    elements.btnSend.disabled = isGenerating;
    elements.btnStopStream.hidden = !isGenerating;
    if (!isGenerating) getGenerationStatus().clearStatus(elements.generationStatus);
  }

  function mount(elements, { onSendMessage, onStopGeneration, getLastPrompt, onRemovePlanItem }) {
    listeners.dispose();
    const { chatForm, userInput } = elements;

    listen(chatForm, 'submit', event => {
      event.preventDefault();
      onSendMessage();
    });
    listen(chatForm, 'dragover', event => {
      event.preventDefault();
      chatForm.classList.add('drag-over');
    });
    listen(chatForm, 'dragleave', () => chatForm.classList.remove('drag-over'));
    listen(chatForm, 'drop', event => {
      event.preventDefault();
      chatForm.classList.remove('drag-over');
      if (event.dataTransfer?.files.length) processFiles(elements, Array.from(event.dataTransfer.files));
    });

    listen(userInput, 'keydown', event => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        onSendMessage();
        return;
      }
      const plainArrowUp = event.key === 'ArrowUp' && !event.isComposing && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
      if (!plainArrowUp || userInput.value.trim()) return;
      const lastPrompt = getLastPrompt();
      if (!lastPrompt) return;
      event.preventDefault();
      setPromptValue(elements, lastPrompt);
      userInput.setSelectionRange(lastPrompt.length, lastPrompt.length);
    });
    listen(userInput, 'input', () => autoResizeTextarea(elements));
    listen(userInput, 'paste', event => handlePasteEvent(event, elements));

    listen(elements.attachmentsContainer, 'click', event => {
      const removeButton = event.target.closest('.file-chip-remove');
      if (removeButton) removeAttachedFile(elements, Number(removeButton.dataset.index));
    });
    listen(elements.btnStopStream, 'click', () => onStopGeneration());
    listen(elements.btnStopAgent, 'click', () => onStopGeneration());
    listen(elements.btnDismissAttention, 'click', () => {
      attentionKeys.dismissed = attentionKeys.shown;
      elements.attentionNotice.hidden = true;
      // El botón desaparece con el aviso: el foco vuelve al cuadro de mensaje en vez de perderse en el documento.
      userInput.focus();
    });
    listen(elements.btnTogglePlan, 'click', () => {
      planCollapsed = !planCollapsed;
      syncPlanCardVisibility(elements);
    });
    listen(elements.planCardList, 'click', event => {
      const btn = event.target.closest('.plan-item-remove');
      if (!btn || !lastPlanState.editable) return;
      const index = Number(btn.dataset.index);
      const item = lastPlanState.items[index];
      if (!item || (item.status && item.status !== 'pending')) return;
      dismissedPlanIndices.add(index);
      onRemovePlanItem?.(getUpdatePlanMeta().formatRemovedItemNotice(item.text));
      paintPlanCard(elements);
    });
    listen(elements.btnAttachFile, 'click', () => elements.fileInput.click());
    listen(elements.fileInput, 'change', event => {
      if (event.target.files.length) processFiles(elements, Array.from(event.target.files));
    });
  }

  function formatSupervisionUsage(rawUsage) {
    const usage = resolveDep('ChatMessageTurns', './message-turns.js').normalizeUsageSummary(rawUsage);
    if (!usage) return '';
    const { formatTokenCount, formatEstimatedCount } = Utils;
    const parts = [];
    if (usage.modelCalls > 0) parts.push(t('stat_calls', { count: usage.modelCalls }));
    if (usage.promptTokens > 0) parts.push(t('agent_supervision_usage_in', { tokens: formatTokenCount(usage.promptTokens) }));
    if (usage.completionTokens > 0) parts.push(t('agent_supervision_usage_out', { tokens: formatTokenCount(usage.completionTokens) }));
    if (usage.reasoningTokens > 0) {
      parts.push(t('stat_reasoning_tokens', { tokens: formatEstimatedCount(usage.reasoningTokens, usage.reasoningEstimated) }));
    }
    if (usage.cachedTokens > 0) parts.push(t('stat_cache_tokens', { tokens: formatTokenCount(usage.cachedTokens) }));
    return parts.join(' · ');
  }

  /**
   * Aviso sobre el compositor cuando se abre una conversación de agente en modo supervisión. Con el compositor oculto
   * lleva el botón de detener mientras el agente se ejecuta, y pide conectar el servidor si su pregunta espera respuesta.
   */
  function renderAgentSupervisionNotice(elements, agentName, { usage = null, running = false, needsServer = false } = {}) {
    elements.agentSupervisionNotice.hidden = !agentName;
    elements.btnStopAgent.hidden = !agentName || !running;
    if (!agentName) {
      elements.agentSupervisionText.textContent = '';
      return;
    }
    const base = t('agent_supervision_notice', { agent: agentName });
    const usageText = formatSupervisionUsage(usage);
    const text = usageText ? `${base} (${usageText})` : base;
    elements.agentSupervisionText.textContent = needsServer ? `${text} ${t('agent_supervision_reconnect')}` : text;
  }

  function formatPlanHeaderSummary(items) {
    const tasks = items.filter(item => item.status);
    const base = tasks.length
      ? t('plan_card_summary', { done: tasks.filter(item => item.status === 'done').length, total: tasks.length })
      : t('tool_update_plan_notes', { count: items.length });
    if (!planCollapsed) return base;
    const active = tasks.find(item => item.status === 'in_progress');
    return active ? `${base} · ${active.text}` : base;
  }

  function syncPlanCardVisibility(elements) {
    elements.planCard.classList.toggle('is-collapsed', planCollapsed);
    elements.planCardList.hidden = planCollapsed;
    elements.btnTogglePlan.setAttribute('aria-expanded', String(!planCollapsed));
    if (lastPlanItems.length) elements.planCardSummary.textContent = formatPlanHeaderSummary(lastPlanItems);
  }

  function createPlanItemNode(item, index, editable) {
    const planMeta = getUpdatePlanMeta();
    const li = document.createElement('li');
    const removable = editable && (!item.status || item.status === 'pending');

    if (!item.status) {
      li.className = `plan-item ${planMeta.NOTE_CLASS}`;
      const text = document.createElement('span');
      text.className = 'plan-item-text';
      text.textContent = item.text;
      li.append(text);
    } else {
      li.className = `plan-item ${planMeta.STATUS_CLASSES[item.status]}`;

      const marker = document.createElement('span');
      marker.className = 'plan-item-marker';
      marker.setAttribute('aria-hidden', 'true');

      const statusLabel = document.createElement('span');
      statusLabel.className = 'composer-visually-hidden';
      statusLabel.textContent = `${t(planMeta.STATUS_LABEL_KEYS[item.status])}: `;

      const text = document.createElement('span');
      text.className = 'plan-item-text';
      text.textContent = item.text;

      li.append(marker, statusLabel, text);
    }

    if (removable) {
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'plan-item-remove';
      removeBtn.dataset.index = String(index);
      removeBtn.title = t('plan_item_remove');
      removeBtn.setAttribute('aria-label', t('plan_item_remove'));
      setTrustedHtml(removeBtn, Icons.get('close', { size: 12 }));
      li.append(removeBtn);
    }

    return li;
  }

  function paintPlanCard(elements) {
    const visible = lastPlanState.items
      .map((item, index) => ({ item, index }))
      .filter(({ index }) => !dismissedPlanIndices.has(index));
    const items = visible.map(({ item }) => item);
    lastPlanItems = items;
    if (!items.length) {
      elements.planCard.hidden = true;
      elements.planCardList.replaceChildren();
      elements.planCardSummary.textContent = '';
      return;
    }
    const titleText = lastPlanState.goal || t('plan_card_title');
    elements.planCardTitle.textContent = titleText;
    elements.planCardTitle.title = lastPlanState.goal || '';
    const tasks = items.filter(item => item.status);
    const done = tasks.filter(item => item.status === 'done').length;
    elements.planCard.hidden = false;
    elements.planCard.classList.toggle('is-complete', tasks.length > 0 && done === tasks.length);
    elements.planCardList.replaceChildren(...visible.map(({ item, index }) => createPlanItemNode(item, index, lastPlanState.editable)));
    syncPlanCardVisibility(elements);
  }

  /**
   * Checklist fija sobre el compositor con el plan vigente de `update_plan` en el turno activo.
   * Se oculta al terminar un turno normal o si la última llamada lo vació con `[]`.
   */
  function renderPlanCard(elements, messages, { editable = false } = {}) {
    const plan = getUpdatePlanMeta().extractLatestPlan(messages);
    const items = plan?.items || [];
    const key = plan ? `${plan.assistantIndex}:${plan.callId || ''}` : '';
    if (key !== lastPlanState.key || !items.length) dismissedPlanIndices.clear();
    lastPlanState = { key, goal: plan?.goal || '', items, editable };
    paintPlanCard(elements);
  }

  /**
   * Aviso pasivo sobre el compositor con las conversaciones que necesitan atención (ServerRun.attentionCounts):
   * por historial, cuántas esperan y cuántas fallaron, sin las partes a cero. Oculto si no hay ninguna o si se cerró
   * y desde entonces no ha aparecido ninguna conversación o estado nuevo. Sin la lista viva del servidor (liveLoaded
   * falso: desconectado o reconectando) no se olvida lo cerrado, para que un corte breve no vuelva a abrir el aviso.
   */
  function renderAttentionNotice(elements, counts, { liveLoaded = true } = {}) {
    const detail = (waiting, error) => [
      waiting > 0 ? t('attention_notice_waiting', { count: waiting }) : '',
      error > 0 ? t('attention_notice_error', { count: error }) : ''
    ].filter(Boolean).join(', ');
    const groups = [
      ['attention_notice_agents', detail(counts.agentsNeedsInput, counts.agentsError)],
      ['attention_notice_chats', detail(counts.chatsNeedsInput, counts.chatsError)]
    ].filter(([, text]) => text).map(([key, text]) => t(key, { detail: text }));
    attentionKeys.shown = counts.key;
    if (liveLoaded) attentionKeys.dismissed = getServerRun().keepDismissedAttention(attentionKeys.dismissed, counts.key);
    elements.attentionNotice.hidden = !counts.key || attentionKeys.dismissed === counts.key;
    elements.attentionNotice.classList.toggle('has-error', counts.agentsError + counts.chatsError > 0);
    elements.attentionNoticeText.textContent = groups.length ? t('attention_notice', { groups: groups.join(' · ') }) : '';
  }

  return {
    autoResizeTextarea,
    setPromptValue,
    clearAttachedFiles,
    syncGenerationControls,
    renderAgentSupervisionNotice,
    renderPlanCard,
    renderAttentionNotice,
    mount
  };
}));
