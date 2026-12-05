/** Botón de proyecto de la cabecera y su diálogo: carpeta, modo proyecto («Normas en sistema») y acciones según el estado. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'));
  else root.ChatUIProjectPanel = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons);
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons) {
  'use strict';

  const { escapeHtml, projectName } = Utils;
  const { t } = I18n;

  // Acciones cuyo nombre no basta para saber qué hacen.
  const PROJECT_ACTION_TITLES = Object.freeze({
    updateRules: 'project_action_updateRules_title',
    compact: 'project_action_compact_title'
  });
  // Acciones que abren otro diálogo o empiezan un turno: el diálogo del proyecto se cierra antes.
  const CLOSING_ACTIONS = Object.freeze(['changeDirectory', 'deleteProject', 'initialize', 'compact', 'updateRules']);
  // Carpeta personal en Linux, macOS, Termux y Windows: se muestra como ~ para acortar la ruta.
  const HOME_PREFIX = /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/data\/data\/com\.termux\/files\/home|[A-Za-z]:\\Users\\[^\\]+)(?=$|[\\/])/;

  const shortenHomePath = path => String(path || '').replace(HOME_PREFIX, '~');

  const isOpen = elements => elements.projectModal.open;

  function close(elements) {
    if (elements.projectModal.open) elements.projectModal.close();
  }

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

  /** Marca del botón de proyecto: ready (proyecto inyectado), warning (activo pero ilegible) o ''. */
  function getProjectIndicator(config, project) {
    if (config.projectMode !== true) return '';
    if (project.status === 'ready') return 'ready';
    return project.status === 'error' || project.status === 'no_access' ? 'warning' : '';
  }

  /** Refleja el proyecto en el botón de la cabecera (nombre, marca y tooltip) sin abrir el diálogo. */
  function syncProjectButton(elements, config, project) {
    const button = elements.btnProject;
    const indicator = getProjectIndicator(config, project);
    if (indicator) button.setAttribute('data-project-indicator', indicator);
    else button.removeAttribute('data-project-indicator');
    const name = project.cwd ? projectName(project.cwd) : '';
    elements.projectButtonName.textContent = name || t('project_menu_title');
    const indicatorText = indicator === 'ready' ? t('welcome_project_mode_on') : indicator ? getProjectStatusText(config, project) : '';
    const place = name ? t('welcome_project', { name }) : t('project_status_offline');
    button.setAttribute('title', [t('project_btn_title'), place, indicatorText].filter(Boolean).join(' · '));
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

  /** Cuerpo del diálogo: tarjeta del proyecto (nombre, ruta y acciones de carpeta) y la de normas en sistema. */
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

  /**
   * Conecta el botón y el diálogo: `onOpen` se llama al abrirlo (para pintarlo y releer el proyecto) y el panel
   * llama a `handlers` (toggle, initialize, compact, updateRules, changeDirectory, deleteProject).
   */
  function mount(elements, { onOpen, handlers }) {
    const modal = elements.projectModal;
    elements.btnProject.addEventListener('click', () => {
      if (modal.open) return;
      modal.showModal();
      elements.btnProject.setAttribute('aria-expanded', 'true');
      onOpen();
      elements.btnCloseProject.focus();
    });
    elements.btnCloseProject.addEventListener('click', () => close(elements));
    modal.addEventListener('close', () => elements.btnProject.setAttribute('aria-expanded', 'false'));
    modal.addEventListener('click', event => {
      if (event.target === modal) close(elements);
    });
    elements.projectModePanel.addEventListener('change', event => {
      if (event.target.id === 'chk-project-mode' && !event.target.disabled) handlers.toggle(event.target.checked);
    });
    elements.projectModePanel.addEventListener('click', event => {
      const action = event.target.closest('[data-project-action]')?.dataset.projectAction;
      if (!action) return;
      if (CLOSING_ACTIONS.includes(action)) close(elements);
      handlers[action]?.();
    });
  }

  return {
    mount,
    isOpen,
    close,
    renderProjectPanel,
    syncProjectButton,
    syncWelcomeProject
  };
});
