/**
 * Módulo de Gestión del Estado Global (ChatState) para ZeroChat.
 * Implementa un Store reactivo, desacoplado, predecible y con una única fuente de verdad,
 * sin dependencias de frameworks externos.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./message-turns.js'), require('./defaults.js'));
  } else {
    root.ChatState = factory(root.ChatUtils, root.ChatMessageTurns, root.ChatDefaults);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils, MessageTurns, Defaults) {
  'use strict';

  const { createId, clone } = Utils;

  function isShallowEqual(a, b) {
    if (Object.is(a, b)) return true;
    if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i++) {
      const k = keysA[i];
      if (!Object.prototype.hasOwnProperty.call(b, k) || !Object.is(a[k], b[k])) {
        return false;
      }
    }
    return true;
  }

  // Los selectores reciben instantáneas aisladas, con referencias nuevas en cada pasada.
  // Comparamos el contenido de su resultado cuando devuelve datos planos.
  function isSelectedEqual(a, b, pairs = new WeakMap()) {
    if (Object.is(a, b)) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false;
    } else if (Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) {
      return false;
    }

    if (pairs.has(a)) return pairs.get(a) === b;
    pairs.set(a, b);
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(
      key => Object.hasOwn(b, key) && isSelectedEqual(a[key], b[key], pairs)
    );
  }

  const CANONICAL_SLICES = Object.freeze([
    'config',
    'sessions',
    'messages',
    'streaming',
    'telemetry',
    'ui',
    'mcp',
    'project'
  ]);

  const PROFILE_CHECK_STATUSES = Object.freeze(['unchecked', 'checking', 'ready', 'error']);
  const PROJECT_STATUSES = Object.freeze(['disabled', 'unavailable', 'no_project', 'no_access', 'missing', 'ready', 'error']);

  function createInitialState() {
    const defaultState = {
      // 1. Configuración de la Aplicación y Preferencias (valores por defecto compartidos con ChatConfig)
      config: clone(Defaults.CONFIG_DEFAULTS),

      // 2. Sesiones y Conversación Activa
      sessions: {
        activeId: createId('session'),
        list: []
      },

      // 3. Historial de Mensajes de la Sesión Activa
      messages: [],

      // 4. Estado de Generación / Streaming
      streaming: { isGenerating: false },

      // 5. Telemetría de Contexto y Tokens
      telemetry: { stats: null },

      // 6. Estado de la Interfaz (UI)
      ui: {
        notices: [],
        noticeSequence: 0,
        noticeResult: null,
        attachedFiles: [],
        webllm: { catalog: [], contextKey: '', operation: null },
        generationStatus: { phase: 'idle', percent: null, startedAt: null },
        // Comprobación del perfil activo (ChatProfileCheck): unchecked, checking, ready o error con su motivo.
        profileCheck: { status: 'unchecked', reason: '', message: '' }
      },

      // 7. Estado de Integración MCP (mcp-proxy)
      mcp: {
        // 'disconnected' | 'connecting' | 'connected' | 'error' | 'login_required' (401: falta el token o caducó)
        status: 'disconnected',
        endpoint: Defaults.LOCAL_BACKEND_URL,
        serverInfo: null,
        tools: [],
        externalServers: [],
        externalTools: [],
        latencyMs: null,
        error: null,
        // Comandos de run_command que siguen en marcha en el servidor local.
        commandJobs: [],
        // Playwright del servicio según el latido: { installed }; null sin saberlo.
        playwright: null,
        // El servidor se detiene (y con él los comandos) al cerrar el navegador.
        exitOnClose: false,
        // Ejecuciones agénticas de conversación en el servidor (zerochat --conversation <id>).
        serverRuns: [],
        pendingServerStarts: [],
        conversationsRev: ''
      },

      // 8. Modo proyecto: común a todas las conversaciones (ver js/project-context.js)
      project: {
        cwd: '',
        status: 'disabled',
        error: '',
        block: '',
        checkedAt: null
      }
    };

    return defaultState;
  }

  function createStore() {
    let state = createInitialState();
    const listeners = new Set();
    let isEmitting = false;
    let pendingNotify = false;
    const MAX_NOTIFY_PASSES = 10;

    function validateSliceKey(key) {
      if (!CANONICAL_SLICES.includes(key)) {
        throw new Error(`[ChatState] Write to a non-canonical slice: "${key}". Allowed slices: ${CANONICAL_SLICES.join(', ')}`);
      }
    }

    /**
     * Retorna una instantánea inmutable/clonada del estado global completo.
     */
    function getState() {
      return clone(state);
    }

    /**
     * Retorna una instantánea clonada de una sección específica del estado.
     */
    function get(sliceKey) {
      if (typeof sliceKey !== 'string' || !(sliceKey in state)) {
        return undefined;
      }
      return clone(state[sliceKey]);
    }

    /**
     * Actualiza el estado global de forma atómica y notifica a los suscriptores si hubo cambios reales.
     * Admite un objeto parcial o una función updater `(prevState) => partialState`.
     */
    function setState(partialOrUpdater) {
      const prevState = state;
      const updates = typeof partialOrUpdater === 'function' ? partialOrUpdater(clone(state)) : partialOrUpdater;

      if (!updates || typeof updates !== 'object') {
        return getState();
      }

      let hasChanged = false;
      const nextState = Object.assign({}, state);

      for (const key of Object.keys(updates)) {
        validateSliceKey(key);
        const prevVal = state[key];
        const nextVal = updates[key];

        // Fusión limpia para slices de tipo objeto
        if (
          typeof prevVal === 'object' && prevVal !== null && !Array.isArray(prevVal) &&
          typeof nextVal === 'object' && nextVal !== null && !Array.isArray(nextVal)
        ) {
          const mergedSlice = Object.assign({}, prevVal, nextVal);
          if (!isShallowEqual(prevVal, mergedSlice)) {
            nextState[key] = mergedSlice;
            hasChanged = true;
          }
        } else if (!isShallowEqual(prevVal, nextVal)) {
          nextState[key] = clone(nextVal);
          hasChanged = true;
        }
      }

      if (hasChanged) {
        state = nextState;
        notifyListeners(state, prevState);
      }

      return getState();
    }

    /**
     * Actualiza una sección/slice específica del estado.
     * Ejemplo: `store.set('streaming', { isGenerating: true })`
     */
    function set(sliceKey, update) {
      if (typeof sliceKey !== 'string') return getState();
      validateSliceKey(sliceKey);

      const prevSlice = state[sliceKey];
      let nextSlice;

      if (typeof update === 'function') {
        nextSlice = update(clone(prevSlice));
      } else if (
        typeof prevSlice === 'object' && prevSlice !== null && !Array.isArray(prevSlice) &&
        typeof update === 'object' && update !== null && !Array.isArray(update)
      ) {
        nextSlice = Object.assign({}, prevSlice, update);
      } else {
        nextSlice = update;
      }

      return setState({ [sliceKey]: nextSlice });
    }

    /**
     * Suscribe un listener a cambios del estado.
     * Puede suscribirse a todo el estado, a una clave slice, o a un selector derivado.
     * Retorna una función unsubscribe para cancelar la suscripción.
     *
     * Ejemplos:
     * - `subscribe((newState, prevState) => { ... })`
     * - `subscribe('config', (newConfig, prevConfig) => { ... })`
     * - `subscribe(state => state.streaming.isGenerating, (isGenerating, prevVal) => { ... })`
     */
    function subscribe(selectorOrListener, optionalListener) {
      let listenerEntry;

      if (typeof selectorOrListener === 'function' && typeof optionalListener === 'function') {
        // Modo selector: (state) => selector(state), callback: (selected, prevSelected)
        const selector = selectorOrListener;
        const callback = optionalListener;
        let lastSelectedValue = clone(selector(clone(state)));

        listenerEntry = (nextState) => {
          const currentSelectedValue = selector(nextState);
          if (!isSelectedEqual(lastSelectedValue, currentSelectedValue)) {
            const prev = lastSelectedValue;
            lastSelectedValue = clone(currentSelectedValue);
            callback(clone(currentSelectedValue), prev);
          }
        };
      } else if (typeof selectorOrListener === 'string' && typeof optionalListener === 'function') {
        // Modo clave de slice: 'streaming', callback: (newStreaming, prevStreaming)
        const sliceKey = selectorOrListener;
        const callback = optionalListener;
        let lastSliceValue = state[sliceKey];

        listenerEntry = (nextSnapshot, prevSnapshot, rawNext, rawPrev) => {
          if (rawNext && rawPrev && rawNext[sliceKey] === rawPrev[sliceKey]) return;
          const currentSliceValue = nextSnapshot[sliceKey];
          if (!isShallowEqual(lastSliceValue, currentSliceValue)) {
            const prev = lastSliceValue;
            lastSliceValue = currentSliceValue;
            callback(clone(currentSliceValue), clone(prev));
          }
        };
      } else if (typeof selectorOrListener === 'function') {
        // Modo listener global: callback(newState, prevState)
        listenerEntry = (nextSnapshot, prevSnapshot) => selectorOrListener(nextSnapshot, prevSnapshot);
      } else {
        throw new Error('ChatState.subscribe: invalid arguments');
      }

      listeners.add(listenerEntry);

      return function unsubscribe() {
        listeners.delete(listenerEntry);
      };
    }

    function notifyListeners(nextState, prevState) {
      if (isEmitting) {
        pendingNotify = true;
        return;
      }
      isEmitting = true;
      let currentPrev = prevState;
      let currentNext = nextState;
      let passes = 0;
      try {
        while (true) {
          pendingNotify = false;
          const nextSnapshot = clone(currentNext);
          const prevSnapshot = clone(currentPrev);
          listeners.forEach(fn => {
            try {
              fn(nextSnapshot, prevSnapshot, currentNext, currentPrev);
            } catch (e) {
              console.error('ChatState listener error:', e);
            }
          });
          if (!pendingNotify) break;
          if (++passes >= MAX_NOTIFY_PASSES) {
            console.warn('[ChatState] Max re-entrant notification passes reached.');
            break;
          }
          currentPrev = currentNext;
          currentNext = state;
        }
      } finally {
        isEmitting = false;
        pendingNotify = false;
      }
    }


    function isConversationBusy() {
      return Boolean(state.streaming && state.streaming.isGenerating);
    }

    /** Estado de una conversación recién activada: sin generación, telemetría, adjuntos ni avisos. */
    function freshConversationSlices() {
      return {
        streaming: { isGenerating: false },
        telemetry: { stats: null },
        ui: Object.assign({}, state.ui, { attachedFiles: [], notices: [] })
      };
    }

    /**
     * Activa una conversación de forma atómica sin alterar configuración ni conexiones. Con
     * `sessions` sustituye también el listado. Se deniega durante una inferencia para evitar que
     * callbacks pendientes escriban sobre la sesión nueva.
     */
    function replaceConversation({ sessionId, messages, sessions } = {}) {
      if (isConversationBusy()) return { ok: false, reason: 'generation-active' };
      if (typeof sessionId !== 'string' || !sessionId.trim()) return { ok: false, reason: 'invalid-session-id' };
      if (!Array.isArray(messages)) return { ok: false, reason: 'invalid-messages' };
      if (sessions !== undefined && !Array.isArray(sessions)) return { ok: false, reason: 'invalid-sessions' };

      setState({
        sessions: { activeId: sessionId, list: clone(sessions || state.sessions.list) },
        messages: clone(messages),
        ...freshConversationSlices()
      });
      return { ok: true, state: getState() };
    }

    /**
     * Añade un mensaje individual al historial de la sesión activa tras validación.
     */
    function appendMessage(message) {
      if (!message || typeof message !== 'object') {
        throw new Error('[ChatState] appendMessage: the message must be an object.');
      }
      if (!message.role || typeof message.role !== 'string') {
        throw new Error('[ChatState] appendMessage: the message needs a valid "role".');
      }
      const cloned = clone(message);
      if (!cloned.id) {
        cloned.id = createId('msg');
      }
      setState({ messages: [...state.messages, cloned] });
      return cloned;
    }

    /**
     * Reemplaza el historial de mensajes completo de la sesión activa.
     */
    function replaceMessages(messages) {
      if (!Array.isArray(messages)) {
        throw new Error('[ChatState] replaceMessages: messages must be an Array.');
      }
      setState({ messages: clone(messages) });
      return getState().messages;
    }

    /**
     * Elimina un turno de conversación y sanea tool calls y respuestas huérfanas.
     */
    function removeLastTurn() {
      if (isConversationBusy()) return { ok: false, reason: 'generation-active', removedCount: 0, removedPrompt: '' };
      const currentMessages = state.messages;
      const { messages, removedPrompt, removedCount } = MessageTurns.removeLastTurn(currentMessages);
      if (removedCount > 0) {
        setState({ messages });
      }
      return { ok: true, removedCount, removedPrompt, messages: getState().messages };
    }

    /** Copia del listado con `sessionMeta` fusionada en su sesión o, si no está, al principio. */
    function upsertSession(sessionMeta) {
      const list = clone(state.sessions.list);
      const clonedMeta = clone(sessionMeta);
      const idx = list.findIndex(s => s.id === sessionMeta.id);
      if (idx >= 0) list[idx] = Object.assign({}, list[idx], clonedMeta);
      else list.unshift(clonedMeta);
      return { list, clonedMeta };
    }

    /**
     * Guarda o actualiza los metadatos de una sesión en el listado de sesiones.
     */
    function saveSessionMetadata(sessionMeta) {
      if (!sessionMeta || typeof sessionMeta !== 'object' || !sessionMeta.id) {
        throw new Error('[ChatState] saveSessionMetadata: a session object with a valid id is required.');
      }
      const { list, clonedMeta } = upsertSession(sessionMeta);
      setState({
        sessions: {
          activeId: state.sessions.activeId,
          list
        }
      });
      return clonedMeta;
    }

    /**
     * Elimina una sesión del listado. Si es la activa, pasa a la siguiente o null.
     */
    function removeSession(sessionId) {
      if (typeof sessionId !== 'string' || !sessionId) return { ok: false, reason: 'invalid-id' };
      if (isConversationBusy() && state.sessions.activeId === sessionId) {
        return { ok: false, reason: 'generation-active' };
      }
      const inList = state.sessions.list.some(s => s.id === sessionId);
      if (!inList) {
        return { ok: true, activeId: state.sessions.activeId, list: state.sessions.list };
      }
      const list = state.sessions.list.filter(s => s.id !== sessionId);
      let nextActiveId = state.sessions.activeId;
      if (nextActiveId === sessionId) {
        nextActiveId = list.length > 0 ? list[0].id : null;
      }
      setState({
        sessions: {
          activeId: nextActiveId,
          list
        },
        ui: Object.assign({}, state.ui, { notices: nextActiveId === state.sessions.activeId ? state.ui.notices : [] })
      });
      return { ok: true, activeId: nextActiveId, list };
    }

    /**
     * Importa una conversación con sus metadatos e historial de forma atómica.
     */
    function importConversation(sessionMeta, history = []) {
      if (isConversationBusy()) return { ok: false, reason: 'generation-active' };
      if (!sessionMeta || typeof sessionMeta !== 'object' || !sessionMeta.id) {
        return { ok: false, reason: 'invalid-session-meta' };
      }
      if (!Array.isArray(history)) {
        return { ok: false, reason: 'invalid-history' };
      }

      const { list, clonedMeta } = upsertSession(sessionMeta);
      setState({
        sessions: { activeId: clonedMeta.id, list },
        messages: clone(history),
        ...freshConversationSlices()
      });

      return { ok: true, state: getState() };
    }

    function setProjectContext(patch) {
      if (!patch || typeof patch !== 'object') throw new TypeError('[ChatState] setProjectContext: patch must be an object.');
      const next = Object.assign({}, state.project);
      if (patch.status !== undefined) {
        if (!PROJECT_STATUSES.includes(patch.status)) throw new Error(`[ChatState] setProjectContext: invalid status "${patch.status}".`);
        next.status = patch.status;
      }
      if (patch.cwd !== undefined) next.cwd = String(patch.cwd || '');
      if (patch.error !== undefined) next.error = String(patch.error || '');
      if (patch.block !== undefined) next.block = typeof patch.block === 'string' ? patch.block : '';
      if (patch.checkedAt !== undefined) next.checkedAt = Number.isFinite(patch.checkedAt) ? patch.checkedAt : null;
      setState({ project: next });
      return { ok: true, state: getState() };
    }

    function enqueueNotice(notice) {
      if (!notice || typeof notice.message !== 'string' || typeof notice.title !== 'string' ||
          !['info', 'success', 'error', 'warning'].includes(notice.type) ||
          (notice.mode !== undefined && !['alert', 'confirm', 'prompt'].includes(notice.mode))) throw new TypeError('Invalid notice');
      notice = { ...notice, mode: notice.mode || 'alert', message: notice.message.slice(0, 10000), title: notice.title.slice(0, 200) };
      const queue = state.ui.notices || [];
      const existing = notice.mode === 'alert' && queue.find(item => item.mode === 'alert' && item.message === notice.message && item.title === notice.title && item.type === notice.type);
      if (existing) return existing.id;
      if (queue.length >= 50) throw new RangeError('Notice queue is full');
      const id = (state.ui.noticeSequence || 0) + 1;
      const item = { id, message: notice.message, title: notice.title, type: notice.type, mode: notice.mode };
      if (notice.mode === 'prompt') item.value = String(notice.value ?? '').slice(0, 10000);
      if (notice.mode === 'prompt' && notice.inputType === 'password') item.inputType = 'password';
      if (notice.acceptText) item.acceptText = String(notice.acceptText).slice(0, 100);
      if (notice.cancelText) item.cancelText = String(notice.cancelText).slice(0, 100);
      if (notice.checkbox) item.checkbox = String(notice.checkbox).slice(0, 500);
      if (notice.checkboxDefault !== undefined) item.checkboxDefault = Boolean(notice.checkboxDefault);
      if (notice.items !== undefined) {
        if (!Array.isArray(notice.items) || notice.items.length > 50 ||
            notice.items.some(entry => !entry || typeof entry.id !== 'string' || !entry.id || entry.id.length > 200 || typeof entry.label !== 'string')) throw new TypeError('Invalid notice');
        item.items = notice.items.map(entry => ({ id: entry.id, label: entry.label.slice(0, 200) }));
      }
      setState({ ui: Object.assign({}, state.ui, { notices: queue.concat(item), noticeSequence: id }) });
      return id;
    }

    function dismissNotice(id, accepted = false, value = null, checkboxChecked = false, items = null) {
      if (!(state.ui.notices || []).some(item => item.id === id)) return;
      const targetNotice = state.ui.notices.find(item => item.id === id);
      const result = { id, accepted: accepted === true };
      if (targetNotice && targetNotice.mode === 'prompt') {
        result.value = accepted === true ? String(value ?? '').slice(0, 10000) : null;
      }
      if (targetNotice && targetNotice.checkbox !== undefined) {
        result.checkboxChecked = Boolean(checkboxChecked);
      }
      if (targetNotice && targetNotice.items) {
        const offered = new Set(targetNotice.items.map(entry => entry.id));
        result.items = accepted === true && Array.isArray(items)
          ? [...new Set(items)].filter(itemId => offered.has(itemId))
          : null;
      }
      setState({ ui: Object.assign({}, state.ui, { notices: state.ui.notices.filter(item => item.id !== id), noticeResult: result }) });
    }

    /** Define los archivos adjuntos de la UI en el slice `ui.attachedFiles`. */
    function setAttachments(files) {
      if (!Array.isArray(files)) {
        throw new Error('[ChatState] setAttachments: files must be an Array.');
      }
      setState({
        ui: Object.assign({}, state.ui, { attachedFiles: clone(files) })
      });
      return getState().ui.attachedFiles;
    }

    /**
     * Limpia los archivos adjuntos de la UI.
     */
    function clearAttachments() {
      return setAttachments([]);
    }

    /** Resultado de la comprobación del perfil activo en `ui.profileCheck`: { status, reason, message }. */
    function setProfileCheck({ status, reason = '', message = '' }) {
      if (!PROFILE_CHECK_STATUSES.includes(status)) throw new Error(`[ChatState] setProfileCheck: invalid status "${status}".`);
      set('ui', { profileCheck: { status, reason: String(reason), message: String(message) } });
    }

    /**
     * Actualiza el estado de progreso general de generación en `ui.generationStatus`.
     */
    function setGenerationStatus(update = {}) {
      const raw = typeof update === 'string' ? { text: update } : (update || {});
      const current = (state.ui && state.ui.generationStatus) || { phase: 'idle', percent: null, startedAt: null };
      const phase = String(raw.phase || (raw.text || raw.message ? 'custom' : current.phase || 'idle'));
      const phaseChanged = phase !== current.phase;
      const next = phaseChanged
        ? {
            text: '',
            message: '',
            detail: '',
            percent: null,
            ...raw,
            phase,
            startedAt: Date.now()
          }
        : {
            ...current,
            ...raw,
            phase,
            startedAt: current.startedAt || Date.now()
          };
      setState({
        ui: Object.assign({}, state.ui, { generationStatus: next })
      });
      return getState().ui.generationStatus;
    }

    /**
     * Limpia y reinicia el estado de progreso general de generación a inactivo.
     */
    function clearGenerationStatus() {
      const next = { phase: 'idle', percent: null, text: '', message: '', detail: '', startedAt: null };
      if (!isShallowEqual(state.ui.generationStatus, next)) {
        setState({ ui: { generationStatus: next } });
      }
      return clone(state.ui.generationStatus);
    }

    return {
      getState,
      get,
      setState,
      set,
      subscribe,
      isConversationBusy,
      replaceConversation,
      appendMessage,
      replaceMessages,
      removeLastTurn,
      saveSessionMetadata,
      removeSession,
      importConversation,
      setAttachments,
      clearAttachments,
      setGenerationStatus,
      clearGenerationStatus,
      enqueueNotice,
      dismissNotice,
      setProjectContext,
      setProfileCheck,
      CANONICAL_SLICES
    };
  }

  // Instancia singleton por defecto para la aplicación
  const defaultStore = createStore();

  return {
    createStore,
    CANONICAL_SLICES,
    getState: defaultStore.getState,
    get: defaultStore.get,
    setState: defaultStore.setState,
    set: defaultStore.set,
    subscribe: defaultStore.subscribe,
    isConversationBusy: defaultStore.isConversationBusy,
    replaceConversation: defaultStore.replaceConversation,
    appendMessage: defaultStore.appendMessage,
    replaceMessages: defaultStore.replaceMessages,
    removeLastTurn: defaultStore.removeLastTurn,
    saveSessionMetadata: defaultStore.saveSessionMetadata,
    removeSession: defaultStore.removeSession,
    importConversation: defaultStore.importConversation,
    setAttachments: defaultStore.setAttachments,
    clearAttachments: defaultStore.clearAttachments,
    setGenerationStatus: defaultStore.setGenerationStatus,
    clearGenerationStatus: defaultStore.clearGenerationStatus,
    enqueueNotice: defaultStore.enqueueNotice,
    dismissNotice: defaultStore.dismissNotice,
    setProjectContext: defaultStore.setProjectContext,
    setProfileCheck: defaultStore.setProfileCheck
  };
}));
