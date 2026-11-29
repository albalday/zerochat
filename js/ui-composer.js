/**
 * Módulo de Interfaz de Usuario para el Compositor de Mensajes (ZeroChat).
 * Gestiona el formulario del chat, textarea con auto-ajuste de altura,
 * eventos de teclado (Enter / Shift+Enter), portapapeles (imágenes), arrastrar y soltar (drag & drop),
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

  function mount(elements, { onSendMessage, onStopGeneration, getLastPrompt }) {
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
      if (event.key === 'Enter' && !event.shiftKey) {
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
    listen(elements.btnAttachFile, 'click', () => elements.fileInput.click());
    listen(elements.fileInput, 'change', event => {
      if (event.target.files.length) processFiles(elements, Array.from(event.target.files));
    });
  }

  /**
   * Aviso pasivo sobre el compositor cuando se abre una conversación de agente en modo supervisión.
   */
  function renderAgentSupervisionNotice(elements, agentName) {
    elements.agentSupervisionNotice.hidden = !agentName;
    elements.agentSupervisionText.textContent = agentName ? t('agent_supervision_notice', { agent: agentName }) : '';
  }

  function formatPlanHeaderSummary(items) {
    const done = items.filter(item => item.status === 'done').length;
    const base = t('plan_card_summary', { done, total: items.length });
    if (!planCollapsed) return base;
    const active = items.find(item => item.status === 'in_progress');
    return active ? `${base} · ${active.text}` : base;
  }

  function syncPlanCardVisibility(elements) {
    elements.planCard.classList.toggle('is-collapsed', planCollapsed);
    elements.planCardList.hidden = planCollapsed;
    elements.btnTogglePlan.setAttribute('aria-expanded', String(!planCollapsed));
    if (lastPlanItems.length) elements.planCardSummary.textContent = formatPlanHeaderSummary(lastPlanItems);
  }

  function createPlanItemNode(item) {
    const planMeta = getUpdatePlanMeta();
    const li = document.createElement('li');
    li.className = `plan-item ${planMeta.STATUS_CLASSES[item.status] || planMeta.STATUS_CLASSES.pending}`;

    const marker = document.createElement('span');
    marker.className = 'plan-item-marker';
    marker.setAttribute('aria-hidden', 'true');

    const statusLabel = document.createElement('span');
    statusLabel.className = 'composer-visually-hidden';
    statusLabel.textContent = `${t(planMeta.STATUS_LABEL_KEYS[item.status] || planMeta.STATUS_LABEL_KEYS.pending)}: `;

    const text = document.createElement('span');
    text.className = 'plan-item-text';
    text.textContent = item.text;

    li.append(marker, statusLabel, text);
    return li;
  }

  /**
   * Checklist fija sobre el compositor con el último plan válido de `update_plan` en la conversación.
   * Se oculta si no hay plan o si la última llamada lo vació con `[]`.
   */
  function renderPlanCard(elements, messages) {
    const plan = getUpdatePlanMeta().extractLatestPlan(messages);
    const items = plan?.items || [];
    lastPlanItems = items;
    if (!items.length) {
      elements.planCard.hidden = true;
      elements.planCardList.replaceChildren();
      elements.planCardSummary.textContent = '';
      return;
    }
    const done = items.filter(item => item.status === 'done').length;
    elements.planCard.hidden = false;
    elements.planCard.classList.toggle('is-complete', done === items.length);
    elements.planCardList.replaceChildren(...items.map(createPlanItemNode));
    syncPlanCardVisibility(elements);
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
