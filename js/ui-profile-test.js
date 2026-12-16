/**
 * Panel de la prueba de conexión de un perfil (ChatProfileCheck.testConnection): muestra en vivo lo que responde el modelo en cada
 * paso y su resultado, y permite detenerla o repetirla. Las peticiones y respuestas completas van al log de depuración.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'));
  } else {
    root.ChatUIProfileTest = factory(root.ChatUtils, root.ChatI18n);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils, I18n) {
  'use strict';

  const { resolveDep } = Utils;
  const { t } = I18n;

  const getProfileCheck = () => resolveDep('ChatProfileCheck', './profile-check.js');
  const getDebug = () => resolveDep('ChatDebug', './debug.js');
  const getReasoningLabel = effort => resolveDep('ChatUIReasoning', './ui-reasoning.js').getReasoningLevelLabel(effort);

  const STEP_IDS = ['chat', 'tools'];
  let running = null;
  let lastRun = null;

  const dialog = () => document.getElementById('profile-test-dialog');
  const stepElement = (id, part) => dialog().querySelector(`[data-step="${id}"] .profile-test-${part}`);

  /** Texto y tono del resultado de un paso. */
  function describeResult(result) {
    const adjusted = result.adjustedReasoningEffort ? ` · ${t('profile_test_reasoning_adjusted', { level: getReasoningLabel(result.adjustedReasoningEffort) })}` : '';
    switch (result.status) {
      case 'ok': {
        const parts = [t('profile_test_chat_ok')];
        if (result.ttftSec !== null) parts.push(t('profile_test_ttft', { seconds: result.ttftSec }));
        if (result.tokensPerSec !== null) parts.push(t('profile_test_speed', { speed: result.tokensPerSec }));
        if (result.reasoning) parts.push(t('profile_test_reasoning'));
        return { tone: 'ok', text: parts.join(' · ') + adjusted };
      }
      case 'empty': return { tone: 'warn', text: t('profile_test_chat_empty') + adjusted };
      case 'called': return { tone: 'ok', text: t('profile_test_tools_called', { name: result.toolName }) + adjusted };
      case 'not_called': return { tone: 'warn', text: t('profile_test_tools_not_called') + adjusted };
      case 'rejected': return { tone: 'error', text: t('profile_test_tools_rejected') };
      case 'skipped': return { tone: 'muted', text: t('profile_test_skipped') };
      case 'cancelled': return { tone: 'muted', text: t('profile_test_cancelled') };
      case 'timeout': return { tone: 'error', text: t('profile_test_timeout') };
      default: return { tone: 'error', text: t('profile_test_error', { message: result.message || t('notice_error') }) };
    }
  }

  function setStatus(stepId, tone, text) {
    const status = stepElement(stepId, 'status');
    status.dataset.tone = tone;
    status.textContent = text;
  }

  function resetSteps() {
    for (const id of STEP_IDS) {
      setStatus(id, 'muted', t('profile_test_pending'));
      stepElement(id, 'output').textContent = '';
      const reasoning = stepElement(id, 'reasoning');
      reasoning.textContent = '';
      reasoning.hidden = true;
    }
  }

  /** Lo que llega del modelo se pinta como texto plano: nunca se interpreta como HTML. */
  function handleEvent(event) {
    if (event.type === 'start') setStatus(event.step, 'running', t('profile_test_running'));
    else if (event.type === 'text') stepElement(event.step, 'output').textContent = event.text;
    else if (event.type === 'reasoning') {
      const reasoning = stepElement(event.step, 'reasoning');
      reasoning.hidden = false;
      reasoning.textContent = event.text;
    } else if (event.type === 'tool' && event.name) {
      stepElement(event.step, 'output').textContent = `→ ${event.name}()`;
    } else if (event.type === 'done') {
      const { tone, text } = describeResult(event.result);
      setStatus(event.step, tone, text);
    }
  }

  function syncButtons() {
    dialog().querySelector('#btn-profile-test-stop').hidden = !running;
    dialog().querySelector('#btn-profile-test-retry').hidden = Boolean(running);
  }

  async function start(settings) {
    running?.abort();
    const controller = new AbortController();
    running = controller;
    lastRun = settings;
    resetSteps();
    syncButtons();
    try {
      await getProfileCheck().testConnection(settings, {
        signal: controller.signal,
        onEvent: event => { if (running === controller) handleEvent(event); },
        onLog: entry => getDebug().addLog(entry.type, entry.text, entry)
      });
    } finally {
      if (running === controller) running = null;
      if (dialog().open) syncButtons();
    }
  }

  /** Abre el panel y lanza la prueba con los ajustes del editor (`label`: perfil y modelo que se prueban). */
  function open(settings, label) {
    const element = dialog();
    element.querySelector('#profile-test-target').textContent = label;
    if (!element.open) element.showModal();
    return start(settings);
  }

  function getDialogHTML() {
    const step = (id, titleKey, title) => `<section class="profile-test-step" data-step="${id}">
        <div class="profile-test-step-header"><strong data-i18n="${titleKey}">${title}</strong><span class="profile-test-status" data-tone="muted"></span></div>
        <pre class="profile-test-reasoning" hidden></pre>
        <pre class="profile-test-output"></pre>
      </section>`;
    return `<div class="modal-header">
      <div class="modal-title">
        <h3 id="profile-test-title" data-i18n="profile_test_title">Prueba de conexión</h3>
        <p id="profile-test-target" class="label-hint"></p>
      </div>
      <button type="button" id="btn-close-profile-test" class="btn-close" data-i18n-aria="modal_close_aria" aria-label="Cerrar modal"><svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-close"></use></svg></button>
    </div>
    <div class="modal-body profile-test-body" aria-live="polite">
      ${step('chat', 'profile_test_chat_title', '1. Respuesta')}
      ${step('tools', 'profile_test_tools_title', '2. Llamada a una herramienta')}
      <p class="label-hint" data-i18n="profile_test_hint">Cada prueba es una petición real al modelo. Las peticiones y respuestas completas quedan en el log Raw del panel de depuración.</p>
    </div>
    <div class="modal-footer">
      <button type="button" id="btn-profile-test-stop" class="btn-secondary" data-i18n="profile_test_stop" hidden>Detener</button>
      <button type="button" id="btn-profile-test-retry" class="btn-secondary" data-i18n="profile_test_retry">Repetir</button>
    </div>`;
  }

  /** Inserta el marcado del panel, que zerochat.html deja vacío. */
  function ensureDialogMarkup() {
    const element = dialog();
    if (element && !element.firstElementChild) element.innerHTML = getDialogHTML();
  }

  let cleanups = [];

  /** Conecta los botones del panel con un listener delegado. */
  function mount() {
    cleanups.forEach(cleanup => cleanup());
    const element = dialog();
    const onClick = event => {
      const button = event.target.closest('button');
      if (button?.id === 'btn-close-profile-test') element.close();
      else if (button?.id === 'btn-profile-test-stop') running?.abort();
      else if (button?.id === 'btn-profile-test-retry' && lastRun) start(lastRun);
    };
    // Cerrar el panel detiene la prueba en curso y olvida los ajustes, que llevan la API key.
    const onClose = () => {
      running?.abort();
      lastRun = null;
    };
    element.addEventListener('click', onClick);
    element.addEventListener('close', onClose);
    cleanups = [() => element.removeEventListener('click', onClick), () => element.removeEventListener('close', onClose)];
  }

  return { open, ensureDialogMarkup, mount };
}));
