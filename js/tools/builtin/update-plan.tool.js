/**
 * Herramienta nativa update_plan: mantiene un scratchpad o plan ligero durante el turno
 * (conservándolo si el turno se pausa por ask_user), visible para el modelo y el usuario.
 * Cada llamada sustituye la lista entera sin estado en el servidor; `goal` opcional fija el
 * objetivo global de una línea, omitir `status` registra una nota/hecho confirmado sin casilla
 * y pasar `[]` limpia. El resultado devuelve al modelo el paso en curso o el siguiente, y
 * `getPlanStaleness`/`buildStalePlanNotice` le avisan si el plan con pasos abiertos lleva varias
 * vueltas y tiempo sin tocarse.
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
  const NOTE_CLASS = 'plan-item-note';
  const MAX_GOAL_CHARS = 180;
  const MAX_ITEMS = 20;
  const MAX_ITEM_TEXT_CHARS = 240;
  // Con pasos abiertos, se avisa al modelo cuando su última actualización acumula a la vez estas vueltas con
  // herramientas y este tiempo: las ráfagas rápidas y las esperas largas de una sola vuelta no avisan.
  const STALE_PLAN_STEPS = 4;
  const STALE_PLAN_MS = 60 * 1000;

  const PLAN_ICON_SVG = Icons.get('check-circle', { size: 14 });
  const STATUS_MARKERS = {
    pending: '[ ]',
    in_progress: '[~]',
    done: '[x]'
  };

  /**
   * Valida y normaliza `goal` (opcional, una sola línea) de una llamada a `update_plan`.
   */
  function normalizeGoal(rawGoal) {
    if (rawGoal == null) return { goal: '', truncatedGoal: false };
    if (typeof rawGoal !== 'string') return { error: 'goal must be a string.' };
    const compact = rawGoal.replace(/\s+/g, ' ').trim();
    if (!compact) return { goal: '', truncatedGoal: false };
    if (compact.length > MAX_GOAL_CHARS) {
      return { goal: `${compact.slice(0, MAX_GOAL_CHARS - 1)}…`, truncatedGoal: true };
    }
    return { goal: compact, truncatedGoal: false };
  }

  /**
   * Valida y normaliza el array `items` de una llamada a `update_plan`.
   * Si `status` se omite o está vacío, el ítem es una nota/hecho confirmado (sin `status`).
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

      const hasStatus = entry.status != null && String(entry.status).trim() !== '';
      const status = hasStatus ? String(entry.status).trim().toLowerCase() : null;
      if (status && !STATUSES.includes(status)) {
        return { error: `status must be one of: ${STATUSES.join(', ')}.` };
      }

      let text = rawText;
      if (text.length > MAX_ITEM_TEXT_CHARS) {
        text = `${text.slice(0, MAX_ITEM_TEXT_CHARS - 1)}…`;
        truncatedTexts++;
      }
      items.push(status ? { text, status } : { text });
    }

    return { items, truncatedItems, truncatedTexts };
  }

  /** Valida y normaliza el objeto de argumentos completo (`goal` + `items`). */
  function normalizePlanArgs(args) {
    const goalResult = normalizeGoal(args?.goal);
    if (goalResult.error) return { error: goalResult.error };
    const itemsResult = normalizeItems(args?.items);
    if (itemsResult.error) return { error: itemsResult.error };
    return {
      goal: itemsResult.items.length ? goalResult.goal : '',
      items: itemsResult.items,
      truncatedGoal: itemsResult.items.length ? goalResult.truncatedGoal : false,
      truncatedItems: itemsResult.truncatedItems,
      truncatedTexts: itemsResult.truncatedTexts
    };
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

  /** Comprueba si el tramo que termina en `idx` pausó el turno mediante un `ask_user` mostrado al usuario. */
  function isAskUserPauseAt(messages, idx) {
    for (let k = idx; k >= 0 && messages[k]?.role === 'tool'; k--) {
      if (messages[k].name !== 'ask_user') continue;
      try {
        if (JSON.parse(messages[k].content)?.status === 'shown_to_user') return true;
      } catch (_) { /* texto plano */ }
    }
    return false;
  }

  /**
   * Índice inicial del ciclo de vida del plan activo: acotado al turno en curso (puenteando pausas
   * previas de `ask_user` para que sobreviva a la respuesta del usuario). Devuelve -1 si el último
   * turno ya terminó con una respuesta final del asistente sin llamadas a herramientas.
   */
  function findActivePlanScopeStart(messages) {
    let lastIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m && m.role && m.role !== 'system') {
        lastIdx = i;
        break;
      }
    }
    if (lastIdx === -1) return -1;
    const last = messages[lastIdx];
    if (last.role === 'assistant' && !(Array.isArray(last.tool_calls) && last.tool_calls.length > 0)) {
      return -1;
    }

    let start = 0;
    for (let i = lastIdx; i >= 0; i--) {
      const m = messages[i];
      if (!m || m.role !== 'user' || m._toolEvidence || m._turnContinuation) continue;

      let prevIdx = i - 1;
      while (prevIdx >= 0 && messages[prevIdx]?.role === 'system' && !messages[prevIdx]._isSummaryBlock) {
        prevIdx--;
      }
      if (prevIdx < 0) {
        start = 0;
        break;
      }
      if (isAskUserPauseAt(messages, prevIdx)) {
        continue;
      }
      if (messages[prevIdx]?._isSummaryBlock && messages[prevIdx]?._plan) {
        start = prevIdx;
        break;
      }
      start = i;
      break;
    }
    return start;
  }

  /**
   * Busca el último plan vigente dentro del turno activo (incluyendo pausas encadenadas por
   * `ask_user` y un checkpoint de compactación que lo arrastre). Devuelve `null` si el turno ya
   * terminó normalmente o no hay plan en el turno activo; devuelve `{ goal: '', items: [] }` si
   * la última llamada válida lo limpió explícitamente con `[]`.
   */
  function extractLatestPlan(messages = []) {
    if (!Array.isArray(messages) || messages.length === 0) return null;
    const scopeStart = findActivePlanScopeStart(messages);
    if (scopeStart === -1) return null;

    const failedIds = collectFailedCallIds(messages);

    for (let i = messages.length - 1; i >= scopeStart; i--) {
      const msg = messages[i];
      if (!msg) continue;

      if (msg._isSummaryBlock && msg._plan) {
        const normalized = normalizePlanArgs(msg._plan);
        if (!normalized.error) {
          return { goal: normalized.goal, items: normalized.items, assistantIndex: i, callId: null };
        }
        continue;
      }

      if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) continue;

      for (let j = msg.tool_calls.length - 1; j >= 0; j--) {
        const tc = msg.tool_calls[j];
        const name = tc?.function?.name || tc?.name || '';
        if (name !== TOOL_NAME) continue;
        if (tc.id && failedIds.has(tc.id)) continue;

        const args = parseToolCallArgs(tc);
        const normalized = normalizePlanArgs(args);
        if (normalized.error) continue;

        return {
          goal: normalized.goal,
          items: normalized.items,
          assistantIndex: i,
          callId: tc.id || null
        };
      }
    }
    return null;
  }

  const isOpenItem = item => item.status === 'pending' || item.status === 'in_progress';

  /** Paso en curso (el primero `in_progress`) o, si no hay, el primer `pending`; null si no queda ninguno. */
  function findNextItem(items) {
    return items.find(item => item.status === 'in_progress') || items.find(item => item.status === 'pending') || null;
  }

  /**
   * Desfase del plan vigente del turno: clave de su última actualización, pasos abiertos y vueltas del
   * asistente con herramientas posteriores. null si no hay plan o no le quedan pasos abiertos.
   */
  function getPlanStaleness(messages = []) {
    const plan = extractLatestPlan(messages);
    if (!plan) return null;
    const openCount = plan.items.filter(isOpenItem).length;
    if (openCount === 0) return null;

    let steps = 0;
    for (let i = plan.assistantIndex + 1; i < messages.length; i++) {
      const msg = messages[i];
      if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) steps++;
    }
    return { key: plan.callId || `index:${plan.assistantIndex}`, openCount, steps };
  }

  /** Aviso al modelo si el desfase alcanza a la vez `STALE_PLAN_STEPS` vueltas y `STALE_PLAN_MS`; '' si no. */
  function buildStalePlanNotice(staleness, elapsedMs) {
    if (!staleness || staleness.steps < STALE_PLAN_STEPS || !(elapsedMs >= STALE_PLAN_MS)) return '';
    const seconds = Math.round(elapsedMs / 1000);
    return `[${TOOL_NAME} has ${staleness.openCount} open item(s) and has not been updated for ${staleness.steps} steps (${seconds} s). Update their status, or clear it with [] if you no longer track it.]`;
  }

  function formatItemLine(item) {
    return item.status ? `- ${STATUS_MARKERS[item.status]} ${item.text}` : `- ${item.text}`;
  }

  /** Formatea el plan vigente como nota compacta para ContextManager cuando queda fuera de la ventana o al compactar. */
  function formatPlanNote(items = [], goal = '') {
    if (!Array.isArray(items) || items.length === 0) return '';
    const lines = [`[Current turn plan (${TOOL_NAME}):]`];
    if (goal) lines.push(`Goal: ${goal}`);
    lines.push(...items.map(formatItemLine));
    return lines.join('\n');
  }

  /** Aviso breve al modelo cuando el usuario elimina una nota o paso pendiente en mitad del turno. */
  function formatRemovedItemNotice(text) {
    return `[User removed from ${TOOL_NAME}: "${text}". Skip this item and update the plan if needed.]`;
  }

  function buildTruncationNote(truncatedGoal, truncatedItems, truncatedTexts) {
    const parts = [];
    if (truncatedGoal) parts.push(`goal truncated to ${MAX_GOAL_CHARS} chars`);
    if (truncatedItems > 0) parts.push(`truncated to ${MAX_ITEMS} items (${truncatedItems} omitted)`);
    if (truncatedTexts > 0) parts.push(`${truncatedTexts} item text(s) truncated to ${MAX_ITEM_TEXT_CHARS} chars`);
    return parts.join('; ');
  }

  function renderItemsHtml(items, goal = '') {
    if (!items.length) return `<p class="plan-card-empty">${escapeHtml(t('tool_update_plan_cleared'))}</p>`;
    const goalHtml = goal ? `<p class="plan-card-goal">${escapeHtml(goal)}</p>` : '';
    const rows = items.map(item => {
      if (!item.status) {
        return `<li class="plan-item ${NOTE_CLASS}"><span class="plan-item-text">${escapeHtml(item.text)}</span></li>`;
      }
      return `<li class="plan-item ${STATUS_CLASSES[item.status]}">`
        + `<span class="plan-item-marker" aria-hidden="true"></span>`
        + `<span class="plan-item-text">${escapeHtml(item.text)}</span>`
        + `</li>`;
    }).join('');
    return `${goalHtml}<ul class="plan-items-list">${rows}</ul>`;
  }

  function summarizeItems(items) {
    if (!items.length) return t('tool_update_plan_cleared');
    const tasks = items.filter(item => item.status);
    if (!tasks.length) return t('tool_update_plan_notes', { count: items.length });
    const done = tasks.filter(item => item.status === 'done').length;
    return t('tool_update_plan_summary', { done, total: tasks.length });
  }

  function createLiveCard(args, ui) {
    const card = ui.createCardWrapper();
    const normalized = normalizePlanArgs(args);
    const bodyHtml = normalized.error ? '' : renderItemsHtml(normalized.items, normalized.goal);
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
    const normalized = normalizePlanArgs(args);
    const label = success && !normalized.error
      ? summarizeItems(normalized.items)
      : String(result?.error || normalized.error || result?.content || '');
    getCards().renderStatusBadge(card.querySelector('.tool-card-badge'), success, label);
  }

  return {
    definition: {
      name: TOOL_NAME,
      description: 'Keeps a lightweight scratchpad or plan for the current turn (persisting across ask_user pauses), visible to both you and the user. Skip it on short or straightforward tasks. Items with status (pending, in_progress, done) are a checklist you keep current: mark a step done when you finish it and the next one in_progress. If you will not track progress, omit status and keep plain notes or confirmed facts instead. Use optional goal for a one-line overall objective while renewing phase steps. Each call replaces the previous list; pass [] to clear.',
      parameters: {
        type: 'object',
        properties: {
          goal: {
            type: 'string',
            description: `Optional one-line overall goal kept as header while phase steps change (max ${MAX_GOAL_CHARS} chars).`
          },
          items: {
            type: 'array',
            description: `Current list of items (replaces the previous list; max ${MAX_ITEMS} items; pass [] to clear).`,
            items: {
              type: 'object',
              properties: {
                text: { type: 'string', description: `Short item or note text (max ${MAX_ITEM_TEXT_CHARS} chars).` },
                status: { type: 'string', enum: STATUSES, description: 'Optional task status (pending, in_progress, done). Omit for a plain note or confirmed fact.' }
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
      NOTE_CLASS,
      MAX_GOAL_CHARS,
      MAX_ITEMS,
      MAX_ITEM_TEXT_CHARS,
      STALE_PLAN_STEPS,
      STALE_PLAN_MS,
      normalizeGoal,
      normalizeItems,
      normalizePlanArgs,
      extractLatestPlan,
      getPlanStaleness,
      buildStalePlanNotice,
      formatPlanNote,
      formatRemovedItemNotice
    },
    settings: { titleKey: 'agent_update_plan_title', descKey: 'agent_update_plan_desc' },
    promptGuide: '- `update_plan(items=[{text, status?}], goal?)`: Lightweight scratchpad/plan for the current turn; skip on short tasks. With `pending`/`in_progress`/`done`, keep statuses current as steps finish; if you will not track progress, omit `status` for plain notes/facts. `[]` clears.',
    execute: async args => {
      const normalized = normalizePlanArgs(args);
      if (normalized.error) return { success: false, error: normalized.error };
      return {
        success: true,
        count: normalized.items.length,
        next: findNextItem(normalized.items)?.text || '',
        truncatedGoal: normalized.truncatedGoal,
        truncatedItems: normalized.truncatedItems,
        truncatedTexts: normalized.truncatedTexts
      };
    },
    result: {
      toModel: (_args, result) => {
        if (result.success === false) return JSON.stringify({ success: false, error: result.error });
        const payload = { ok: true, count: result.count };
        if (result.next) payload.next = result.next;
        const note = buildTruncationNote(result.truncatedGoal, result.truncatedItems || 0, result.truncatedTexts || 0);
        if (note) payload.note = note;
        return JSON.stringify(payload);
      },
      toMarkdown: (args, result) => {
        if (result.success === false) return `> **${TOOL_NAME}** (error: ${result.error})\n\n`;
        const normalized = normalizePlanArgs(args);
        if (normalized.error || !normalized.items.length) return `> **${TOOL_NAME}** (cleared)\n\n`;
        const header = normalized.goal ? `> **${TOOL_NAME}** — ${normalized.goal}\n` : `> **${TOOL_NAME}**\n`;
        const lines = normalized.items.map(item => `> ${formatItemLine(item)}`).join('\n');
        return `${header}${lines}\n\n`;
      }
    },
    displayMode: 'collapsed',
    view: { createLiveCard, updateLiveCard }
  };
});
