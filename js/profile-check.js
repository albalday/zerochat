/**
 * Comprobación del perfil activo, la misma en la interfaz y en el runner de Node: cada vez que cambian el perfil
 * activo o su conexión (tipo, URL o modelo) consulta con su API key el listado de modelos del servidor y publica si
 * el modelo está listo (ui.profileCheck: estado y motivo) y su límite de contexto (config.modelContextLimit), real si
 * el servidor lo publica y, si no, null para que el gestor de contexto use el calculado. No guarda nada en el perfil.
 * La interfaz la repite con recheck() al pulsar el perfil activo, y un perfil que solo funciona en el
 * servidor local, al conectar con él. Después, el resultado real de cada turno (reportTurn) es el que pone el estado.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'));
  } else {
    root.ChatProfileCheck = factory(root.ChatUtils);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  const { resolveDep } = Utils;
  const getState = () => resolveDep('ChatState', './state.js');
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getProfiles = () => resolveDep('ChatProfileRepository', './profile-repository.js');
  const getApi = () => resolveDep('ChatAPI', './api.js');
  const getProviders = () => resolveDep('ChatProviders', './providers.js');
  const getModelCatalog = () => resolveDep('ChatModelCatalog', './model-catalog.js');

  let sequence = 0;
  let latest = Promise.resolve();
  let unsubscribe = null;
  let unsubscribeConnection = null;

  // Un perfil que solo funciona en el servidor local (un agente CLI) se comprueba a través de él.
  const isServerOnly = config => getProviders().registry.isServerOnly(config);

  /** Lo que decide la comprobación: cambia al activar otro perfil, al guardarlo de nuevo o al cambiar su conexión. */
  const checkKey = config => JSON.stringify([
    config.activeProfile?.id || '', config.activeProfile?.updatedAt || 0,
    config.apiType, config.apiUrl, config.model, config.contextWindow || '', config.webllmConfig?.context_window_size || ''
  ]);

  /** Motivo de un listado fallido: la clave rechazada, otro error HTTP del servidor o el servidor que no responde. */
  function failureReason(message) {
    if (/\bHTTP 40[13]\b/.test(message)) return 'auth';
    if (/\bHTTP \d{3}\b/.test(message)) return 'server';
    return 'unreachable';
  }

  /**
   * Resultado de comprobar una conexión: { status, reason, message, contextLimit }. `unchecked` cuando no se puede
   * comprobar por red (WebLLM, que da su ventana de contexto, o un proveedor sin listado).
   */
  async function evaluate(config) {
    const manualNum = Number(config.contextWindow);
    const manualLimit = Number.isFinite(manualNum) && manualNum > 0 ? Math.floor(manualNum) : null;
    if (config.apiType === 'webllm') {
      const size = manualLimit || Number(config.webllmConfig?.context_window_size) || getModelCatalog().WEBLLM_DEFAULT_CONTEXT;
      return { status: 'unchecked', reason: '', message: '', contextLimit: size };
    }
    const unchecked = reason => ({ status: 'unchecked', reason, message: '', contextLimit: manualLimit });
    const capabilities = getProviders().registry.resolve(config.apiUrl, config.apiType).getCapabilities();
    // Un perfil sin modelo que usa el suyo por defecto (un agente CLI) no tiene nada que buscar en la lista.
    if (capabilities.modelListing === false || (capabilities.modelOptional && !config.model)) return unchecked('');
    let listing;
    try {
      // Un perfil de sesión sin clave la pide al servidor: si no responde, se informa como un fallo de conexión.
      const apiKey = (await getProfiles().load(config.activeProfile?.id))?.settings?.apiKey || '';
      listing = await getApi().fetchServerModels(config.apiUrl, apiKey, config.apiType);
    } catch (error) {
      listing = { success: false, error: error?.message || String(error) };
    }
    if (!listing.success) {
      const message = String(listing.error || '');
      return { status: 'error', reason: failureReason(message), message, contextLimit: manualLimit };
    }
    const models = Array.isArray(listing.models) ? listing.models : [];
    const ModelCatalog = getModelCatalog();
    if (!ModelCatalog.findModelInCatalog(models, config.model)) {
      return { status: 'error', reason: 'model_not_found', message: config.model, contextLimit: manualLimit };
    }
    return { status: 'ready', reason: '', message: '', contextLimit: manualLimit || ModelCatalog.getModelContextLimit(config.model, models) };
  }

  /** Comprueba la configuración dada y publica el resultado, salvo que otra comprobación posterior la haya relevado. */
  async function run(config) {
    const current = ++sequence;
    getState().setProfileCheck({ status: 'checking' });
    let result;
    try {
      result = await evaluate(config);
    } catch (error) {
      // Un fallo inesperado no deja el perfil en «Comprobando» para siempre.
      const message = error?.message || String(error);
      result = { status: 'error', reason: failureReason(message), message, contextLimit: null };
    }
    const { contextLimit, ...status } = result;
    if (current !== sequence) return;
    getConfig().updateRuntime({ modelContextLimit: contextLimit });
    getState().setProfileCheck(status);
  }

  /** Comprueba el perfil activo ahora y cada vez que cambien el perfil o su conexión. */
  function start() {
    unsubscribe?.();
    unsubscribeConnection?.();
    latest = run(getConfig().getActive());
    unsubscribe = getConfig().subscribe((next, previous) => {
      if (checkKey(next) !== checkKey(previous)) latest = run(next);
    });
    // La primera comprobación llega antes que la conexión con el servidor local: un perfil que depende de él se
    // vuelve a comprobar al conectar, en vez de quedarse en error hasta que se pulse.
    unsubscribeConnection = getState().subscribe(state => state.mcp.status, status => {
      const config = getConfig().getActive();
      if (status === 'connected' && isServerOnly(config)) latest = run(config);
    });
  }

  /**
   * Vuelve a comprobar el perfil activo aunque no haya cambiado: el servidor pudo arrancar, cargar el modelo o
   * aceptar la clave después de la última comprobación.
   */
  function recheck() {
    latest = run(getConfig().getActive());
    return latest;
  }

  /**
   * El resultado real de un turno con el perfil activo: sin error, su modelo respondió (ready); con un fallo que no
   * llegó al modelo (error.modelUnavailable de ChatAPI), error con su motivo según el código HTTP, si lo hubo.
   */
  function reportTurn(error = null) {
    if (!error) {
      getState().setProfileCheck({ status: 'ready' });
      return;
    }
    const reason = error.status === 401 || error.status === 403 ? 'auth' : error.status ? 'server' : 'unreachable';
    getState().setProfileCheck({ status: 'error', reason, message: error.message || String(error) });
  }

  /** Espera a la última comprobación lanzada (el runner, antes de su primer turno). */
  const settled = () => latest;

  // --- Prueba de conexión de un perfil (dos peticiones reales en streaming: chat + herramienta) ---
  // Plazo de cada petición: un modelo que razona mucho o un servidor que no contesta no deja la prueba abierta.
  const STEP_TIMEOUT_MS = 60000;
  const TEST_TOOL = {
    type: 'function',
    function: { name: 'get_current_time', description: 'Returns the current local time.', parameters: { type: 'object', properties: {} } }
  };
  const TEST_STEPS = [
    { id: 'chat', prompt: 'Reply with just: OK', tools: [] },
    { id: 'tools', prompt: 'Call the get_current_time tool now. Do not answer with text.', tools: [TEST_TOOL] }
  ];

  /**
   * Resultado de un paso a partir de lo que devolvió streamChatCompletion: { status, ...detalles }.
   * chat: ok | empty | error; tools: called | not_called | rejected (ChatAPI reintentó sin ellas, como haría en el
   * chat) | error. Ambos: cancelled | timeout.
   */
  function evaluateTestStep(stepId, { result, error, cancelled, timedOut }) {
    if (timedOut) return { status: 'timeout' };
    if (cancelled) return { status: 'cancelled' };
    if (error || !result) return { status: 'error', message: error?.message || String(error || '') };
    const common = { adjustedReasoningEffort: result.adjustedReasoningEffort || '' };
    if (stepId === 'tools') {
      if (result.recoveredReason === 'tools_rejected') return { ...common, status: 'rejected' };
      const calls = result.toolCalls || [];
      return calls.length
        ? { ...common, status: 'called', toolName: calls[0].function?.name || '' }
        : { ...common, status: 'not_called' };
    }
    const stats = result.stats || {};
    return {
      ...common,
      status: result.accumulatedText.trim() ? 'ok' : 'empty',
      reasoning: Boolean(result.accumulatedReasoning),
      ttftSec: stats.ttftSec ?? null,
      tokensPerSec: stats.isEstimated ? null : stats.tokensPerSec ?? null
    };
  }

  async function runTestStep(step, settings, { signal, onEvent, onLog }) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, STEP_TIMEOUT_MS);
    const forwardAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    signal?.addEventListener('abort', forwardAbort);
    let error = null;
    try {
      const result = await getApi().streamChatCompletion({
        apiUrl: settings.apiUrl,
        apiType: settings.apiType,
        apiKey: settings.apiKey,
        model: settings.model,
        temperature: settings.temperature,
        reasoningEffort: settings.reasoningEffort,
        messages: [{ role: 'user', content: step.prompt }],
        tools: step.tools,
        signal: controller.signal,
        onChunk: text => onEvent({ step: step.id, type: 'text', text }),
        onReasoningChunk: (_piece, text) => onEvent({ step: step.id, type: 'reasoning', text }),
        onToolCallDelta: call => onEvent({ step: step.id, type: 'tool', name: call?.function?.name || '' }),
        onLog,
        onError: err => { error = err; }
      });
      return evaluateTestStep(step.id, { result, error, cancelled: Boolean(signal?.aborted), timedOut });
    } catch (err) {
      return evaluateTestStep(step.id, { result: null, error: err, cancelled: Boolean(signal?.aborted), timedOut });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forwardAbort);
    }
  }

  /**
   * Prueba la conexión de `settings` (apiUrl, apiType, apiKey, model, temperature, reasoningEffort). `onEvent` recibe
   * lo que va llegando ({ step, type: 'start' | 'text' | 'reasoning' | 'tool' | 'done', ... }); si la prueba de chat
   * no responde, la de herramientas no se lanza. Devuelve { chat, tools } con el resultado de cada paso.
   */
  async function testConnection(settings, { signal, onEvent = () => {}, onLog } = {}) {
    const results = {};
    for (const step of TEST_STEPS) {
      if (step.id === 'tools' && results.chat.status !== 'ok' && results.chat.status !== 'empty') {
        results.tools = { status: 'skipped' };
      } else {
        onEvent({ step: step.id, type: 'start' });
        results[step.id] = await runTestStep(step, settings, { signal, onEvent, onLog });
      }
      onEvent({ step: step.id, type: 'done', result: results[step.id] });
    }
    return results;
  }

  return { start, recheck, reportTurn, settled, testConnection };
}));
