/**
 * Herramienta nativa update_plan: mantiene una lista breve de tareas o notas de trabajo
 * durante la conversación, visible para el modelo y el usuario. Cada llamada sustituye la lista
 * entera sin estado en el servidor; pasar [] la limpia.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('../../utils.js'), require('../../i18n.js'), require('../../icons.js'));
  } else {
    root.ChatBuiltinUpdatePlanTool = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons) {
  'use strict';

  const { escapeHtml, resolveDep } = Utils;
  const { t } = I18n;
  const getCards = () => resolveDep('ChatToolCards', './tool-cards.js');

  const TOOL_NAME = 'update_plan';
  const STATUSES = ['pending', 'in_progress', 'done'];
  const STATUS_LABEL_KEYS = {
    pending: 'plan_status_pending',
    in_progress: 'plan_status_in_progress',
    done: 'plan_status_done'
  };
  const STATUS_CLASSES = {
    pending: 'plan-item-pending',
    in_progress: 'plan-item-in-progress',
    done: 'plan-item-done'
  };
  const MAX_ITEMS = 20;
  const MAX_ITEM_TEXT_CHARS = 240;

  const PLAN_ICON_SVG = Icons.get('check-circle', { size: 14 });
  const STATUS_MARKERS = {
    pending: '[ ]',
    in_progress: '[~]',
    done: '[x]'
  };

  /**
   * Valida y normaliza el array `items` de una llamada a `update_plan`.
   * Aplica los topes `MAX_ITEMS` y `MAX_ITEM_TEXT_CHARS` devolviendo contadores de truncado.
   */
  function normalizeItems(rawItems) {
    if (!Array.isArray(rawItems)) return { error: 'items must be an array.' };

    const truncatedItems = Math.max(0, rawItems.length - MAX_ITEMS);
    const slice = rawItems.slice(0, MAX_ITEMS);
    const items = [];
    let truncatedTexts = 0;

    for (const entry of slice) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { error: 'Each item must be an object with a non-empty text field.' };
      }
      const rawText = typeof entry.text === 'string' ? entry.text.trim() : '';
      if (!rawText) return { error: 'Each item must have a non-empty text string.' };

      const status = entry.status == null || entry.status === ''
        ? 'pending'
        : String(entry.status).trim().toLowerCase();
      if (!STATUSES.includes(status)) {
        return { error: `status must be one of: ${STATUSES.join(', ')}.` };
      }

      let text = rawText;
      if (text.length > MAX_ITEM_TEXT_CHARS) {
        text = `${text.slice(0, MAX_ITEM_TEXT_CHARS - 1)}…`;
        truncatedTexts++;
      }
      items.push({ text, status });
    }

    return { items, truncatedItems, truncatedTexts };
  }

  /** Devuelve los tool_call_id cuyo resultado registrado indica fallo explícito (`success: false`). */
  function collectFailedCallIds(messages) {
    const failed = new Set();
    for (const msg of messages) {
      if (msg?.role !== 'tool' || !msg.tool_call_id) continue;
      if (typeof msg.content !== 'string') continue;
      try {
        const parsed = JSON.parse(msg.content);
        if (parsed && parsed.success === false) failed.add(msg.tool_call_id);
      } catch (_) { /* texto plano */ }
    }
    return failed;
  }

  /** Parsea los argumentos de una tool_call (cadena JSON u objeto). */
  function parseToolCallArgs(tc) {
    const raw = tc?.function?.arguments ?? tc?.arguments;
    if (raw && typeof raw === 'object') return raw;
    if (typeof raw !== 'string') return null;
    try {
      return JSON.parse(raw);
    } catch (_) {
      return null;
    }
  }

  /**
   * Busca en `messages` la última llamada válida a `update_plan` de la conversación.
   * Si la última llamada válida pasó `[]`, devuelve `{ items: [], assistantIndex, callId }`
   * para indicar que el plan se limpió explícitamente y no recuperar uno anterior.
   */
  function extractLatestPlan(messages = []) {
    if (!Array.isArray(messages) || messages.length === 0) return null;
    const failedIds = collectFailedCallIds(messages);

    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg?.role !== 'assistant' || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) continue;

      for (let j = msg.tool_calls.length - 1; j >= 0; j--) {
        const tc = msg.tool_calls[j];
        const name = tc?.function?.name || tc?.name || '';
        if (name !== TOOL_NAME) continue;
        if (tc.id && failedIds.has(tc.id)) continue;

        const args = parseToolCallArgs(tc);
        const normalized = normalizeItems(args?.items);
        if (normalized.error) continue;

        return {
          items: normalized.items,
          assistantIndex: i,
          callId: tc.id || null
        };
      }
    }
    return null;
  }

  /** Formatea el plan vigente como nota compacta para ContextManager cuando queda fuera de la ventana. */
  function formatPlanNote(items = []) {
    if (!Array.isArray(items) || items.length === 0) return '';
    const lines = items.map(item => `- ${STATUS_MARKERS[item.status] || '[ ]'} ${item.text}`);
    return `[Current session plan (${TOOL_NAME}):]\n${lines.join('\n')}`;
  }

  function buildTruncationNote(truncatedItems, truncatedTexts) {
    const parts = [];
    if (truncatedItems > 0) parts.push(`truncated to ${MAX_ITEMS} items (${truncatedItems} omitted)`);
    if (truncatedTexts > 0) parts.push(`${truncatedTexts} item text(s) truncated to ${MAX_ITEM_TEXT_CHARS} chars`);
    return parts.join('; ');
  }

  function renderItemsHtml(items) {
    if (!items.length) return `<p class="plan-card-empty">${escapeHtml(t('tool_update_plan_cleared'))}</p>`;
    const rows = items.map(item => (
      `<li class="plan-item ${STATUS_CLASSES[item.status] || STATUS_CLASSES.pending}">`
      + `<span class="plan-item-marker" aria-hidden="true"></span>`
      + `<span class="plan-item-text">${escapeHtml(item.text)}</span>`
      + `</li>`
    )).join('');
    return `<ul class="plan-items-list">${rows}</ul>`;
  }

  function summarizeItems(items) {
    if (!items.length) return t('tool_update_plan_cleared');
    const done = items.filter(item => item.status === 'done').length;
    return t('tool_update_plan_summary', { done, total: items.length });
  }

  function createLiveCard(args, ui) {
    const card = ui.createCardWrapper();
    const normalized = normalizeItems(args?.items);
    const bodyHtml = normalized.error ? '' : renderItemsHtml(normalized.items);
    card.innerHTML = getCards().renderCardHtml({
      className: 'update-plan-tool-card',
      titleHtml: `${PLAN_ICON_SVG}<span>${escapeHtml(t('tool_update_plan_title'))}</span>`,
      badgeHtml: '<span class="tool-card-badge status-loading"></span>',
      bodyHtml
    });
    return card;
  }

  function updateLiveCard(card, args, result) {
    const success = result?.success !== false && !result?.error;
    const normalized = normalizeItems(args?.items);
    const label = success && !normalized.error
      ? summarizeItems(normalized.items)
      : String(result?.error || normalized.error || result?.content || '');
    getCards().renderStatusBadge(card.querySelector('.tool-card-badge'), success, label);
  }

  return {
    definition: {
      name: TOOL_NAME,
      description: 'Maintains a short scratchpad or task list for this conversation, visible to both you and the user. Use it however helps you: tracking steps, short-term notes, or intermediate state. Each call replaces the previous list; pass an empty array to clear it.',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: `Current list of items (replaces the previous list; max ${MAX_ITEMS} items; pass [] to clear).`,
            items: {
              type: 'object',
              properties: {
                text: { type: 'string', description: `Short item or note text (max ${MAX_ITEM_TEXT_CHARS} chars).` },
                status: { type: 'string', enum: STATUSES, description: 'Optional status: pending (default), in_progress, or done.' }
              },
              required: ['text']
            }
          }
        },
        required: ['items']
      }
    },
    category: 'interaction',
    metadata: {
      TOOL_NAME,
      STATUSES,
      STATUS_LABEL_KEYS,
      STATUS_CLASSES,
      MAX_ITEMS,
      MAX_ITEM_TEXT_CHARS,
      normalizeItems,
      extractLatestPlan,
      formatPlanNote
    },
    settings: { titleKey: 'agent_update_plan_title', descKey: 'agent_update_plan_desc' },
    promptGuide: '- `update_plan(items=[{text, status}])`: Maintains a short task list or scratchpad for this conversation (`pending`, `in_progress`, `done`; `[]` clears it).',
    execute: async args => {
      const normalized = normalizeItems(args?.items);
      if (normalized.error) return { success: false, error: normalized.error };
      return {
        success: true,
        count: normalized.items.length,
        truncatedItems: normalized.truncatedItems,
        truncatedTexts: normalized.truncatedTexts
      };
    },
    result: {
      toModel: (_args, result) => {
        if (result.success === false) return JSON.stringify({ success: false, error: result.error });
        const payload = { ok: true, count: result.count };
        const note = buildTruncationNote(result.truncatedItems || 0, result.truncatedTexts || 0);
        if (note) payload.note = note;
        return JSON.stringify(payload);
      },
      toMarkdown: (args, result) => {
        if (result.success === false) return `> **${TOOL_NAME}** (error: ${result.error})\n\n`;
        const normalized = normalizeItems(args?.items);
        if (normalized.error || !normalized.items.length) return `> **${TOOL_NAME}** (cleared)\n\n`;
        const lines = normalized.items.map(item => `> - ${STATUS_MARKERS[item.status] || '[ ]'} ${item.text}`).join('\n');
        return `> **${TOOL_NAME}**\n${lines}\n\n`;
      }
    },
    displayMode: 'collapsed',
    view: { createLiveCard, updateLiveCard }
  };
});
