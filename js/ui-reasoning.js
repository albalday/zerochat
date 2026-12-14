/** Menú de intensidad de razonamiento e interruptor «Subagentes», junto al botón del compositor. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory(require('./utils.js'), require('./i18n.js'));
  else root.ChatUIReasoning = factory(root.ChatUtils, root.ChatI18n);
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n) {
  'use strict';

  const { t } = I18n;

  const LEVEL_LABEL_KEYS = Utils.resolveDep('ChatDefaults', './defaults.js').REASONING_LEVEL_LABEL_KEYS;
  const INTENSITY_LEVELS = Object.freeze(Object.keys(LEVEL_LABEL_KEYS));
  const getModal = elements => elements?.reasoningModal;
  // Lo que admite el perfil activo: un agente CLI gestiona su razonamiento, y «Subagentes» pide capacidad de herramientas.
  const activeCapabilities = config => Utils.resolveDep('ChatProviders', './providers.js').registry
    .resolve(config?.apiUrl, config?.apiType).getCapabilities();
  // «Subagentes» da las herramientas del controlador que publica el servidor local: sin él no hay nada que encender.
  const subagentsOffered = config => activeCapabilities(config).tools !== false
    && Utils.resolveDep('ChatState', './state.js').get('mcp').status === 'connected';
  const isSubagentsActive = config => config?.subagents === true && subagentsOffered(config);

  function getReasoningIntensity(level) {
    const index = INTENSITY_LEVELS.indexOf(String(level || 'none').toLowerCase().trim());
    return index >= 0 ? index : 0;
  }

  function getReasoningLevelFromIntensity(intensity) {
    const parsed = Number.parseInt(intensity, 10);
    return INTENSITY_LEVELS[Math.max(0, Math.min(INTENSITY_LEVELS.length - 1, Number.isFinite(parsed) ? parsed : 0))];
  }

  const normalizeLevel = level => getReasoningLevelFromIntensity(getReasoningIntensity(level));
  const getReasoningLevelLabel = level => t(LEVEL_LABEL_KEYS[normalizeLevel(level)]);

  function syncReasoningIntensity(elements, level) {
    const intensity = getReasoningIntensity(level);
    const label = getReasoningLevelLabel(level);
    elements.reasoningIntensity.value = String(intensity);
    elements.reasoningIntensity.style.setProperty('--reasoning-intensity', `${intensity * 25}%`);
    elements.reasoningIntensity.setAttribute('aria-valuetext', label);
    elements.reasoningIntensityValue.textContent = label;
  }

  function closeReasoningMenu(elements) {
    const modal = getModal(elements);
    if (modal.open) modal.close();
    modal.hidden = true;
    elements.btnReasoning.setAttribute('aria-expanded', 'false');
  }

  function openReasoningMenu(elements, appConfig) {
    const modal = getModal(elements);
    modal.hidden = false;
    if (!modal.open) modal.showModal();
    elements.btnReasoning.setAttribute('aria-expanded', 'true');
    syncReasoningIntensity(elements, appConfig.reasoningEffort || 'medium');
    elements.chkSubagents.checked = appConfig.subagents === true;
    const capabilities = activeCapabilities(appConfig);
    const intensityCard = elements.reasoningIntensity.closest('.settings-section-card');
    intensityCard.hidden = capabilities.reasoning === false;
    elements.chkSubagents.closest('.settings-section-card').hidden = !subagentsOffered(appConfig);
    (intensityCard.hidden ? elements.btnCloseReasoning : elements.reasoningIntensity).focus();
  }

  function toggleReasoningMenu(elements, appConfig) {
    const modal = getModal(elements);
    const isOpen = modal && (modal.open || !modal.hidden);
    if (isOpen) closeReasoningMenu(elements);
    else openReasoningMenu(elements, appConfig);
  }

  /** Refleja «Subagentes» en el botón (icono, nombre accesible y tooltip) sin abrir el panel. */
  function syncSubagentsIndicator(elements, config) {
    const button = elements.btnReasoning;
    const subagentsOn = isSubagentsActive(config);
    button.toggleAttribute('data-subagents', subagentsOn);
    elements.reasoningSubagentsBadge.toggleAttribute('hidden', !subagentsOn);
    const subagentsText = subagentsOn ? t('subagents_title') : '';
    elements.reasoningSubagentsLabel.textContent = subagentsText;
    button.setAttribute('title', [t('reasoning_btn_title'), subagentsText].filter(Boolean).join(' · '));
  }

  function updateReasoningUI(elements, level) {
    const normalized = normalizeLevel(level);
    elements.reasoningLabel.textContent = getReasoningLevelLabel(normalized);
    elements.btnReasoning.classList.toggle('active', normalized !== 'none');
    INTENSITY_LEVELS.forEach(name => elements.btnReasoning.classList.toggle(`active-${name}`, normalized === name && name !== 'none'));
    syncReasoningIntensity(elements, normalized);
    elements.btnReasoning.querySelector('#reasoning-gauge-needle').setAttribute('transform', `rotate(${-60 + getReasoningIntensity(normalized) * 30} 12 15)`);
  }

  /**
   * Conecta el panel modal: el control deslizante llama a `onSelectLevel` con el nivel elegido y el interruptor
   * «Subagentes» a `onToggleSubagents`.
   */
  function mount(elements, { onSelectLevel, onToggleSubagents, getConfig }) {
    const modal = getModal(elements);
    elements.btnReasoning.addEventListener('click', event => {
      event.stopPropagation();
      toggleReasoningMenu(elements, getConfig());
    });
    elements.reasoningIntensity.addEventListener('input', event => {
      const level = getReasoningLevelFromIntensity(event.target.value);
      updateReasoningUI(elements, level);
      onSelectLevel(level);
    });
    elements.btnCloseReasoning.addEventListener('click', () => closeReasoningMenu(elements));
    elements.chkSubagents.addEventListener('change', event => onToggleSubagents(event.target.checked));
    document.addEventListener('click', event => {
      if (!modal || modal.hidden) return;
      if (!modal.contains(event.target) && !elements.btnReasoning.contains(event.target)) {
        closeReasoningMenu(elements);
      }
    });
    if (modal) {
      modal.addEventListener('cancel', event => {
        event.preventDefault();
        closeReasoningMenu(elements);
        elements.btnReasoning.focus();
      });
      modal.addEventListener('close', () => {
        closeReasoningMenu(elements);
      });
      modal.addEventListener('click', event => {
        if (event.target === modal) {
          closeReasoningMenu(elements);
          elements.btnReasoning.focus();
        }
      });
    }
  }

  return {
    mount,
    getReasoningLevelLabel,
    closeReasoningMenu,
    updateReasoningUI,
    syncSubagentsIndicator,
    isSubagentsActive
  };
});
