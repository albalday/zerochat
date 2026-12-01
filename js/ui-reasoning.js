/** Menú de intensidad de razonamiento, tipos de subagente y panel del modo proyecto, junto al botón del compositor. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'));
  else root.ChatUIReasoning = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons);
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons) {
  'use strict';

  const { escapeHtml, projectName } = Utils;
  const { t } = I18n;

  const LEVEL_LABEL_KEYS = Utils.resolveDep('ChatDefaults', './defaults.js').REASONING_LEVEL_LABEL_KEYS;
  const INTENSITY_LEVELS = Object.freeze(Object.keys(LEVEL_LABEL_KEYS));
  // Acciones cuyo nombre no basta para saber qué hacen.
  const PROJECT_ACTION_TITLES = Object.freeze({
    updateRules: 'project_action_updateRules_title',
    compact: 'project_action_compact_title'
  });
  // Carpeta personal en Linux, macOS, Termux y Windows: se muestra como ~ para acortar la ruta.
  const HOME_PREFIX = /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/data\/data\/com\.termux\/files\/home|[A-Za-z]:\\Users\\[^\\]+)(?=$|[\\/])/;

  const MAX_SUBAGENT_TYPES = 16; // py/storage/db.py MAX_SUBAGENT_TYPES
  const SUBAGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
  const SUBAGENT_ENGINES = Object.freeze(['zerochat', 'agy']);
  const SUBAGENT_EMPTY_DRAFT = Object.freeze({ index: -1, error: '', name: '', engine: 'zerochat', model: '', profile: '', reasoning: '', description: '' });

  // Manejadores del modo proyecto, fijados en mount().
  let projectHandlers = {};
  // Tipos de subagente que se muestran y el borrador del formulario abierto (null si está cerrado).
  let subagentTypes = [];
  let subagentDraft = null;

  const getModal = elements => elements?.reasoningModal;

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
    subagentDraft = null;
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
    elements.reasoningIntensity.focus();
  }

  function toggleReasoningMenu(elements, appConfig) {
    const modal = getModal(elements);
    const isOpen = modal && (modal.open || !modal.hidden);
    if (isOpen) closeReasoningMenu(elements);
    else openReasoningMenu(elements, appConfig);
  }

  const shortenHomePath = path => String(path || '').replace(HOME_PREFIX, '~');

  /** Acciones disponibles para cada estado del modo proyecto (initialize y compact solo si se puede escribir). */
  function getProjectActions(project, { canInitialize = false, canCompact = false } = {}) {
    switch (project.status) {
      case 'missing': return canInitialize ? ['initialize'] : [];
      // Escribir normas o memoria necesita las herramientas de escritura; leerlas se refresca solo (antes de cada turno).
      case 'ready': return canCompact ? ['updateRules', 'compact'] : [];
      default: return [];
    }
  }

  function getProjectStatusText(config, project) {
    // Sin servidor local no hay carpeta ni herramientas de archivos: se dice aunque el modo proyecto esté apagado.
    if (!project.cwd) return t('project_status_offline');
    if (project.status === 'no_project') return t('project_status_no_project', { name: projectName(project.cwd) });
    if (config.projectMode !== true) return t('project_status_disabled');
    return t(`project_status_${project.status || 'unavailable'}`, { name: projectName(project.cwd), error: project.error || '' });
  }

  /** Marca del botón de razonamiento: ready (proyecto inyectado), warning (activo pero ilegible) o ''. */
  function getProjectIndicator(config, project) {
    if (config.projectMode !== true) return '';
    if (project.status === 'ready') return 'ready';
    return project.status === 'error' || project.status === 'no_access' ? 'warning' : '';
  }

  /** Refleja el proyecto (siempre su nombre) en el botón (marca, nombre accesible y tooltip) sin abrir el panel. */
  function syncProjectIndicator(elements, config, project) {
    const button = elements.btnReasoning;
    const indicator = getProjectIndicator(config, project);
    if (indicator) button.setAttribute('data-project-indicator', indicator);
    else button.removeAttribute('data-project-indicator');
    const place = project.cwd ? t('welcome_project', { name: projectName(project.cwd) }) : '';
    const indicatorText = indicator === 'ready' ? t('welcome_project_mode_on') : indicator ? getProjectStatusText(config, project) : '';
    const projectText = [place, indicatorText].filter(Boolean).join(' · ');
    elements.reasoningProjectLabel.textContent = projectText;
    const titleParts = [t('reasoning_btn_title'), projectText].filter(Boolean);
    button.setAttribute('title', titleParts.join(' · '));
  }

  /** Página de un chat vacío: proyecto del servidor (ruta completa en el tooltip) y modo proyecto activado o no. */
  function syncWelcomeProject(elements, config, project) {
    const enabled = config.projectMode === true && project.status !== 'no_project';
    const cwd = String(project.cwd || '');
    const place = cwd ? t('welcome_project', { name: projectName(cwd) }) : t('welcome_no_project');
    elements.welcomeProjectText.textContent = `${place} · ${t(enabled ? 'welcome_project_mode_on' : 'welcome_project_mode_off')}`;
    elements.welcomeProject.title = cwd;
    elements.welcomeProject.toggleAttribute('data-project-mode-off', !enabled);
  }

  /** Cuerpo de proyecto del modal, lo primero que se ve: tarjeta del proyecto (nombre, ruta y acciones) y la de normas en sistema. */
  function renderProjectPanel(elements, { config, project, canInitialize, canCompact, canChangeDirectory, canDeleteProject, busy }) {
    const connected = Boolean(project.cwd);
    const supported = connected && project.status !== 'no_project';
    const enabled = supported && config.projectMode === true;
    const actions = enabled ? getProjectActions(project, { canInitialize, canCompact }) : [];
    const cwd = String(project.cwd || '');
    const changeLabel = escapeHtml(t('project_action_change_directory'));
    const changeButton = canChangeDirectory
      ? `<button type="button" class="btn-project-directory" data-project-action="changeDirectory" title="${changeLabel}" aria-label="${changeLabel}"${busy ? ' disabled' : ''}>${Icons.get('folder', { size: 15 })}</button>`
      : '';
    const deleteLabel = escapeHtml(t('project_action_deleteProject'));
    const deleteButton = canDeleteProject
      ? `<button type="button" class="btn-project-directory btn-project-delete" data-project-action="deleteProject" title="${deleteLabel}" aria-label="${deleteLabel}"${busy ? ' disabled' : ''}>${Icons.get('trash', { size: 15 })}</button>`
      : '';
    const directoryCardHtml = cwd
      ? `<div class="settings-section-card">
        <div class="project-name">${Icons.get('folder', { size: 18 })}<span>${escapeHtml(projectName(cwd))}</span></div>
        <div class="project-mode-directory"><span class="project-mode-path" title="${escapeHtml(cwd)}">${escapeHtml(shortenHomePath(cwd))}</span>${changeButton}${deleteButton}</div>
      </div>`
      : '';
    let actionsHtml = '';
    if (enabled && project.status === 'missing' && canInitialize) {
      const modeLabel = escapeHtml(t('project_init_mode_label'));
      actionsHtml = `<div class="project-init-controls">
        <select id="project-init-template" class="settings-select" aria-label="${modeLabel}">
          <option value="default">${escapeHtml(t('project_init_mode_software'))}</option>
          <option value="agent">${escapeHtml(t('project_init_mode_agent'))}</option>
        </select>
        <div class="project-mode-actions">
          <button type="button" class="btn-secondary" data-project-action="initialize">${escapeHtml(t('project_action_initialize'))}</button>
        </div>
      </div>`;
    } else if (actions.length) {
      actionsHtml = `<div class="project-mode-actions">${actions.map(action =>
        `<button type="button" class="btn-secondary" data-project-action="${action}"${PROJECT_ACTION_TITLES[action] ? ` title="${escapeHtml(t(PROJECT_ACTION_TITLES[action]))}"` : ''}>${escapeHtml(t(`project_action_${action}`))}</button>`).join('')}</div>`;
    }
    const statusText = getProjectStatusText(config, project);
    const statusAttr = !connected ? 'offline' : (supported ? (enabled ? project.status || '' : 'disabled') : 'no_project');
    const switchTitle = supported ? t('project_mode_tooltip') : statusText;
    elements.projectModePanel.innerHTML = `
      ${directoryCardHtml}
      <div class="settings-section-card">
        <div class="reasoning-agent-toggle-wrapper">
          <div class="reasoning-agent-toggle-info">
            <div class="reasoning-agent-toggle-title">${Icons.get('layers', { size: 13 })}<span>${escapeHtml(t('project_mode_title'))}</span></div>
            <div class="reasoning-agent-toggle-desc project-mode-status" data-project-status="${escapeHtml(statusAttr)}" aria-live="polite">${escapeHtml(statusText)}</div>
          </div>
          <label class="switch switch-sm" title="${escapeHtml(switchTitle)}">
            <input type="checkbox" id="chk-project-mode" aria-label="${escapeHtml(switchTitle)}"${config.projectMode === true && project.status !== 'no_project' ? ' checked' : ''}${supported ? '' : ' disabled'}>
            <span class="slider"></span>
          </label>
        </div>
        ${actionsHtml}
      </div>`;
  }

  const subagentTypeDetail = type => [
    type.engine === 'agy' ? 'agy' : 'ZeroChat',
    type.engine === 'agy' ? type.model : type.profile,
    type.engine === 'agy' ? '' : (type.reasoning ? getReasoningLevelLabel(type.reasoning) : '')
  ].filter(Boolean).join(' · ');

  function subagentField(id, label, control) {
    return `<label class="subagent-field" for="${id}"><span class="label-hint">${escapeHtml(label)}</span>${control}</label>`;
  }

  function subagentFormHtml(draft, profileNames) {
    const option = (value, label, selected) => `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
    const defaultLabel = t('subagent_type_default');
    const engineSelect = `<select id="subagent-engine" class="settings-select" data-subagent-field="engine">${
      SUBAGENT_ENGINES.map(engine => option(engine, engine === 'agy' ? 'agy' : 'ZeroChat', draft.engine === engine)).join('')}</select>`;
    const profiles = [...new Set([...profileNames, ...(draft.profile ? [draft.profile] : [])])];
    const profileSelect = `<select id="subagent-profile" class="settings-select" data-subagent-field="profile">${
      option('', defaultLabel, !draft.profile)}${profiles.map(name => option(name, name, draft.profile === name)).join('')}</select>`;
    const reasoningSelect = `<select id="subagent-reasoning" class="settings-select" data-subagent-field="reasoning">${
      option('', defaultLabel, !draft.reasoning)}${INTENSITY_LEVELS.map(level => option(level, getReasoningLevelLabel(level), draft.reasoning === level)).join('')}</select>`;
    const engineFields = draft.engine === 'agy'
      ? subagentField('subagent-model', t('subagent_type_model'),
        `<input id="subagent-model" class="settings-input" data-subagent-field="model" maxlength="100" placeholder="claude-sonnet-5-5-low" value="${escapeHtml(draft.model)}">`)
      : subagentField('subagent-profile', t('subagent_type_profile'), profileSelect) + subagentField('subagent-reasoning', t('subagent_type_reasoning'), reasoningSelect);
    return `<form class="subagent-form" data-subagent-form novalidate>
      ${subagentField('subagent-name', t('subagent_type_name'),
        `<input id="subagent-name" class="settings-input" data-subagent-field="name" maxlength="32" autocomplete="off" spellcheck="false" value="${escapeHtml(draft.name)}">`)}
      ${subagentField('subagent-engine', t('subagent_type_engine'), engineSelect)}
      ${engineFields}
      ${subagentField('subagent-description', t('subagent_type_description'),
        `<input id="subagent-description" class="settings-input" data-subagent-field="description" maxlength="200" value="${escapeHtml(draft.description)}">`)}
      ${draft.error ? `<p class="subagent-error" role="alert">${escapeHtml(draft.error)}</p>` : ''}
      <div class="project-mode-actions">
        <button type="submit" class="btn-secondary">${escapeHtml(t('subagent_type_save'))}</button>
        <button type="button" class="btn-secondary" data-subagent-action="cancel">${escapeHtml(t('subagent_type_cancel'))}</button>
      </div>
    </form>`;
  }

  /** Tarjeta de tipos de subagente del proyecto: lista, alta y edición. Solo con servidor, que es quien los guarda. */
  function renderSubagentTypes(elements, { types, profileNames = [], connected, busy }) {
    subagentTypes = types;
    const panel = elements.subagentTypesPanel;
    panel.hidden = !connected;
    if (!connected) return;
    const rows = types.map((type, index) => `<div class="subagent-type">
      <div class="subagent-type-info">
        <span class="subagent-type-name">${escapeHtml(type.name)}</span>
        <span class="label-hint">${escapeHtml(subagentTypeDetail(type))}</span>
      </div>
      <button type="button" class="btn-project-directory" data-subagent-action="edit" data-subagent-index="${index}" title="${escapeHtml(t('subagent_type_edit'))}" aria-label="${escapeHtml(t('subagent_type_edit'))}"${busy ? ' disabled' : ''}>${Icons.get('edit', { size: 15 })}</button>
      <button type="button" class="btn-project-directory btn-project-delete" data-subagent-action="delete" data-subagent-index="${index}" title="${escapeHtml(t('subagent_type_delete'))}" aria-label="${escapeHtml(t('subagent_type_delete'))}"${busy ? ' disabled' : ''}>${Icons.get('trash', { size: 15 })}</button>
    </div>`).join('');
    panel.innerHTML = `
      <div class="reasoning-agent-toggle-title">${Icons.get('bot', { size: 13 })}<span>${escapeHtml(t('subagent_types_title'))}</span></div>
      <div class="reasoning-agent-toggle-desc">${escapeHtml(t(types.length ? 'subagent_types_desc' : 'subagent_types_empty'))}</div>
      ${rows}
      ${subagentDraft ? subagentFormHtml(subagentDraft, profileNames)
        : `<div class="project-mode-actions"><button type="button" class="btn-secondary" data-subagent-action="add"${busy || types.length >= MAX_SUBAGENT_TYPES ? ' disabled' : ''}>${escapeHtml(t('subagent_type_add'))}</button></div>`}`;
  }

  /** El tipo que el formulario describe, con solo los campos de su motor, o el motivo por el que no vale. */
  function subagentTypeFromDraft(draft, types) {
    const name = draft.name.trim();
    if (!SUBAGENT_NAME_PATTERN.test(name)) return { error: t('subagent_type_invalid_name') };
    if (types.some((type, index) => type.name === name && index !== draft.index)) return { error: t('subagent_type_duplicate') };
    const type = { name, engine: draft.engine };
    if (draft.description.trim()) type.description = draft.description.trim();
    if (draft.engine === 'agy') {
      if (draft.model.trim()) type.model = draft.model.trim();
    } else {
      if (draft.profile) type.profile = draft.profile;
      if (draft.reasoning) type.reasoning = draft.reasoning;
    }
    return { type };
  }

  function mountSubagentTypes(elements) {
    const panel = elements.subagentTypesPanel;
    const rerender = () => projectHandlers.renderSubagentTypes?.();
    panel.addEventListener('input', event => {
      const field = event.target.dataset?.subagentField;
      if (field && subagentDraft) {
        subagentDraft[field] = event.target.value;
        subagentDraft.error = '';
      }
    });
    panel.addEventListener('change', event => {
      // Cambiar de motor cambia los campos del formulario.
      if (event.target.dataset?.subagentField === 'engine') rerender();
    });
    panel.addEventListener('click', event => {
      const button = event.target.closest('[data-subagent-action]');
      if (!button) return;
      const index = Number(button.dataset.subagentIndex);
      switch (button.dataset.subagentAction) {
        case 'add': subagentDraft = { ...SUBAGENT_EMPTY_DRAFT }; rerender(); break;
        case 'edit': subagentDraft = { ...SUBAGENT_EMPTY_DRAFT, ...subagentTypes[index], index }; rerender(); break;
        case 'cancel': subagentDraft = null; rerender(); break;
        case 'delete': projectHandlers.saveSubagentTypes(subagentTypes.filter((_, i) => i !== index)).then(failure => failure && projectHandlers.showError(failure)); break;
        default:
      }
    });
    panel.addEventListener('submit', async event => {
      event.preventDefault();
      if (!subagentDraft) return;
      const { type, error } = subagentTypeFromDraft(subagentDraft, subagentTypes);
      if (error) {
        subagentDraft.error = error;
        rerender();
        return;
      }
      const next = subagentDraft.index >= 0
        ? subagentTypes.map((existing, i) => (i === subagentDraft.index ? type : existing))
        : [...subagentTypes, type];
      const failure = await projectHandlers.saveSubagentTypes(next);
      if (failure) subagentDraft.error = failure;
      else subagentDraft = null;
      rerender();
    });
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
   * Conecta el panel modal: el control deslizante llama a `onSelectLevel` con el nivel elegido y el panel del
   * proyecto a `handlers` (toggle, initialize, compact, updateRules, changeDirectory, deleteProject y, para los tipos
   * de subagente, saveSubagentTypes (devuelve el error o ''), renderSubagentTypes y showError).
   */
  function mount(elements, { onSelectLevel, handlers }) {
    projectHandlers = handlers;
    const modal = getModal(elements);
    elements.reasoningIntensity.addEventListener('input', event => {
      const level = getReasoningLevelFromIntensity(event.target.value);
      updateReasoningUI(elements, level);
      onSelectLevel(level);
    });
    elements.btnCloseReasoning.addEventListener('click', () => closeReasoningMenu(elements));
    mountSubagentTypes(elements);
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
    elements.projectModePanel.addEventListener('change', event => {
      if (event.target.id === 'chk-project-mode' && !event.target.disabled) projectHandlers.toggle(event.target.checked);
    });
    elements.projectModePanel.addEventListener('click', event => {
      const action = event.target.closest('[data-project-action]')?.dataset.projectAction;
      if (!action) return;
      if (['changeDirectory', 'deleteProject', 'initialize', 'compact', 'updateRules'].includes(action)) {
        closeReasoningMenu(elements);
      }
      projectHandlers[action]?.();
    });
  }

  return {
    mount,
    getReasoningLevelLabel,
    closeReasoningMenu,
    toggleReasoningMenu,
    updateReasoningUI,
    renderProjectPanel,
    renderSubagentTypes,
    syncProjectIndicator,
    syncWelcomeProject
  };
});
