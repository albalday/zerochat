/**
 * Botón de proyecto de la cabecera y diálogo unificado del proyecto:
 * - Pestaña «Proyecto»: carpeta activa, cambio rápido de proyectos recientes + general, subvista de
 *   exploración/creación de carpetas (con migas de pan y ruta editable) y «Normas en sistema».
 * - Pestaña «Ficheros»: navegador de ficheros del proyecto activo (zerochat/files/*) con migas de pan,
 *   apertura de texto en pestaña nueva y descarga directa.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'));
  } else {
    root.ChatUIProjectPanel = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons) {
  'use strict';

  const { escapeHtml, projectName, formatBytes, downloadFile, NO_PROJECT_NAME, resolveDep } = Utils;
  const { t } = I18n;

  /** Une a la carpeta `base` del servidor la ruta relativa `relativePath`, con el separador de `base`. */
  function joinPath(base, relativePath) {
    const text = String(base || '');
    const separator = text.includes('\\') && !text.includes('/') ? '\\' : '/';
    const trimmed = text.replace(/[\\/]+$/, '');
    return `${trimmed}${separator}${relativePath.split('/').join(separator)}`;
  }

  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const request = (method, params) => getMCP().manager.request(method, params);
  const errorReason = error => getMCP().errorReason(error);
  const getDialogs = () => resolveDep('ChatDialogs', './ui-dialogs.js');

  const MAX_RECENT = 8;

  // Acciones cuyo nombre no basta para saber qué hacen.
  const PROJECT_ACTION_TITLES = Object.freeze({
    updateRules: 'project_action_updateRules_title',
    compact: 'project_action_compact_title'
  });
  // Acciones que inician un turno de chat: el diálogo del proyecto se cierra antes.
  const CLOSING_ACTIONS = Object.freeze(['initialize', 'compact', 'updateRules']);
  // Carpeta personal en Linux, macOS, Termux y Windows: se muestra como ~ para acortar la ruta.
  const HOME_PREFIX = /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/data\/data\/com\.termux\/files\/home|[A-Za-z]:\\Users\\[^\\]+)(?=$|[\\/])/;

  const shortenHomePath = path => String(path || '').replace(HOME_PREFIX, '~');

  /** Migas de pan clicables de una ruta absoluta POSIX o Windows para el explorador de carpetas. */
  function pathBreadcrumbs(rawPath) {
    const raw = String(rawPath || '').trim();
    if (!raw) return [];
    const winMatch = raw.match(/^([A-Za-z]:)(?:[\\/]|$)/);
    if (winMatch) {
      const root = `${winMatch[1]}\\`;
      const rest = raw.slice(winMatch[1].length).replace(/^[\\/]+|[\\/]+$/g, '');
      const parts = rest ? rest.split(/[\\/]+/).filter(Boolean) : [];
      return [
        { label: root, path: root },
        ...parts.map((part, index) => ({ label: part, path: `${root}${parts.slice(0, index + 1).join('\\')}` }))
      ];
    }
    const clean = raw.replace(/\/+$/, '');
    if (!clean || clean === '/') return [{ label: '/', path: '/' }];
    const parts = clean.replace(/^\/+/, '').split('/').filter(Boolean);
    return [
      { label: '/', path: '/' },
      ...parts.map((part, index) => ({ label: part, path: `/${parts.slice(0, index + 1).join('/')}` }))
    ];
  }

  /** Migas de pan relativas dentro del proyecto activo para la pestaña «Ficheros». */
  function fileBreadcrumbs(project, relPath) {
    const clean = String(relPath || '').replace(/^\/+|\/+$/g, '');
    const parts = clean ? clean.split('/') : [];
    return [
      { label: projectName(project), path: '' },
      ...parts.map((part, index) => ({ label: part, path: parts.slice(0, index + 1).join('/') }))
    ];
  }

  /** Ruta relativa de una entrada dentro de `relPath`. */
  function childPath(relPath, name) {
    return relPath ? `${relPath}/${name}` : name;
  }

  /**
   * Lista deduplicada de proyectos alternativos para cambiar en un clic: proyectos recientes
   * (más reciente primero, sin el actual ni `generalDir`) y `general` al final si no es el actual.
   */
  function recentProjectsList({ current = '', recent = [], generalDir = '' } = {}) {
    const items = [];
    const seen = new Set();
    if (current) seen.add(current);
    if (generalDir) seen.add(generalDir);
    for (const path of recent) {
      if (!path || seen.has(path)) continue;
      seen.add(path);
      items.push({ path, label: projectName(path), isGeneral: false });
      if (items.length >= MAX_RECENT) break;
    }
    if (generalDir && generalDir !== current) {
      items.push({ path: generalDir, label: t('folder_picker_general', { name: NO_PROJECT_NAME }), isGeneral: true });
    }
    return items;
  }

  // El fichero cambió en disco desde que se abrió (FILE_CONFLICT_CODE de py/tools/project_files.py).
  const FILE_CONFLICT_CODE = -32004;

  /** Clave i18n para errores conocidos de zerochat/files/*; null si el error RPC ya trae mensaje útil. */
  function filesErrorKey(error) {
    if (error?.code === 'FILE_DOWNLOAD_CHANGED') return 'files_error_download_changed';
    if (error?.code === 'FILE_PROJECT_CHANGED') return 'files_error_project_changed';
    if (error?.status === 401) return 'files_error_login';
    if (error?.rpcError?.code === getMCP().PROJECT_GONE_CODE) return 'files_error_project_gone';
    if (error?.rpcError?.code === FILE_CONFLICT_CODE) return 'files_error_conflict';
    if (error?.rpcError) return null;
    return 'files_error_unreachable';
  }

  const formatDate = ms => new Date(ms).toLocaleString(I18n.getLanguage(), { dateStyle: 'short', timeStyle: 'short' });

  const isOpen = elements => elements.projectModal.open;

  function close(elements) {
    if (elements.projectModal.open) elements.projectModal.close();
  }

  /** Acciones disponibles sobre un proyecto ya inicializado (requieren herramientas de escritura). */
  function getReadyProjectActions(project, canCompact) {
    return project.status === 'ready' && canCompact ? ['updateRules', 'compact'] : [];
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
    // Sin servidor local no hay carpeta: carpeta tachada, «Sin conexión» a la vista y el diálogo no se abre.
    button.disabled = !project.cwd;
    const name = project.cwd ? projectName(project.cwd) : '';
    const label = elements.projectButtonName;
    if (name) label.removeAttribute('data-i18n');
    else label.setAttribute('data-i18n', 'project_offline_label');
    label.textContent = name || t('project_offline_label');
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

  // Estado transitorio del diálogo abierto (se reinicia al abrir).
  const panelState = {
    view: 'overview',
    props: null,
    browse: { path: '', dirs: [], total: 0, truncated: false, error: '', editPath: false, newFolder: false, relocateFrom: '', seq: 0 },
    files: { project: '', path: '', listing: null, statusText: '', statusError: false, seq: 0 }
  };

  function resetPanelState() {
    panelState.view = 'overview';
    panelState.browse = { path: '', dirs: [], total: 0, truncated: false, error: '', editPath: false, newFolder: false, relocateFrom: '', seq: panelState.browse.seq + 1 };
    panelState.files.listing = null;
    panelState.files.seq++;
    panelState.files.statusText = '';
    panelState.files.statusError = false;
  }

  function syncTabs(elements) {
    const connected = Boolean(panelState.props?.project?.cwd);
    elements.projectModalTabs.hidden = !connected;
    const filesActive = connected && panelState.view === 'files';
    elements.projectTabOverview.setAttribute('aria-selected', String(!filesActive));
    elements.projectTabFiles.setAttribute('aria-selected', String(filesActive));
  }

  function buildOverviewHtml(props) {
    const { config, project, recentProjects = [], generalDir = '', canInitialize, canCompact, canChangeDirectory, canDeleteProject, busy } = props;
    const connected = Boolean(project.cwd);
    const supported = connected && project.status !== 'no_project';
    const enabled = supported && config.projectMode === true;
    const actions = enabled ? getReadyProjectActions(project, canCompact) : [];
    const cwd = String(project.cwd || '');

    const changeButton = canChangeDirectory
      ? `<button type="button" class="btn-secondary btn-project-browse" data-project-action="openBrowser"${busy ? ' disabled' : ''}>${Icons.get('folder', { size: 14 })}<span>${escapeHtml(t('project_action_change_directory'))}</span></button>`
      : '';
    const deleteLabel = escapeHtml(t('project_action_deleteProject'));
    const deleteButton = canDeleteProject
      ? `<button type="button" class="btn-project-directory btn-project-delete" data-project-action="deleteProject" title="${deleteLabel}" aria-label="${deleteLabel}"${busy ? ' disabled' : ''}>${Icons.get('trash', { size: 15 })}</button>`
      : '';

    const directoryCardHtml = cwd
      ? `<div class="settings-section-card">
        <div class="project-active-header">
          <div class="project-name">${Icons.get('folder', { size: 18 })}<span>${escapeHtml(projectName(cwd))}</span></div>
          <div class="project-active-actions">${changeButton}${deleteButton}</div>
        </div>
        <div class="project-mode-directory"><span class="project-mode-path" title="${escapeHtml(cwd)}">${escapeHtml(shortenHomePath(cwd))}</span></div>
      </div>`
      : '';

    const relocateLabel = escapeHtml(t('project_action_relocateProject'));
    const recentItems = connected ? recentProjectsList({ current: cwd, recent: recentProjects, generalDir }) : [];
    const recentCardHtml = recentItems.length
      ? `<div class="settings-section-card project-recent-card">
        <div class="project-section-title">${escapeHtml(t('project_recent_title'))}</div>
        <div class="project-recent-list" id="project-recent-list">${recentItems.map(item =>
          `<div class="project-recent-row">
            <button type="button" class="project-recent-item" data-project-switch="${escapeHtml(item.path)}" title="${escapeHtml(item.path)}"${busy ? ' disabled' : ''}>
              ${Icons.get('folder', { size: 15 })}
              <span class="project-recent-name">${escapeHtml(item.label)}</span>
              <span class="project-recent-path">${escapeHtml(shortenHomePath(item.path))}</span>
            </button>${item.isGeneral ? '' : `<button type="button" class="btn-project-directory" data-project-relocate="${escapeHtml(item.path)}" title="${relocateLabel}" aria-label="${relocateLabel}: ${escapeHtml(item.label)}"${busy ? ' disabled' : ''}>${Icons.get('edit', { size: 14 })}</button><button type="button" class="btn-project-directory btn-project-delete" data-project-delete="${escapeHtml(item.path)}" title="${deleteLabel}" aria-label="${deleteLabel}: ${escapeHtml(item.label)}"${busy ? ' disabled' : ''}>${Icons.get('trash', { size: 14 })}</button>`}
          </div>`).join('')}
        </div>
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
    return `${directoryCardHtml}${recentCardHtml}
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

  function buildBrowseHtml(props) {
    const browse = panelState.browse;
    const currentCwd = String(props?.project?.cwd || '');
    const busy = Boolean(props?.busy);
    const crumbs = pathBreadcrumbs(browse.path);
    const crumbsHtml = crumbs.map((crumb, index) => {
      const isLast = index === crumbs.length - 1;
      const sep = index > 0 && !(index === 1 && (crumbs[0].label === '/' || crumbs[0].label.endsWith('\\')))
        ? '<span class="project-crumb-sep" aria-hidden="true">/</span>'
        : '';
      const node = isLast
        ? `<span class="project-crumb project-crumb-current">${escapeHtml(crumb.label)}</span>`
        : `<button type="button" class="project-crumb" data-browse-path="${escapeHtml(crumb.path)}" title="${escapeHtml(crumb.path)}">${escapeHtml(crumb.label)}</button>`;
      return sep + node;
    }).join('');

    const editLabel = escapeHtml(t('folder_picker_edit_path'));
    const locationBarHtml = browse.editPath
      ? `<form id="project-browse-path-form" class="project-inline-form">
          <input type="text" id="project-browse-path-input" class="form-input" maxlength="4096" spellcheck="false" autocomplete="off" value="${escapeHtml(browse.path)}" aria-label="${escapeHtml(t('folder_picker_path_label'))}">
          <button type="submit" class="btn-secondary">${escapeHtml(t('folder_picker_open'))}</button>
          <button type="button" class="btn-project-directory" data-project-action="toggleBrowsePathEdit" title="${escapeHtml(t('notice_cancel'))}" aria-label="${escapeHtml(t('notice_cancel'))}">${Icons.get('close', { size: 15 })}</button>
        </form>`
      : `<div class="project-location-bar">
          <nav id="project-browse-breadcrumbs" class="project-breadcrumbs" aria-label="${escapeHtml(t('folder_picker_path_label'))}">${crumbsHtml}</nav>
          <button type="button" class="btn-project-directory" data-project-action="toggleBrowsePathEdit" title="${editLabel}" aria-label="${editLabel}">${Icons.get('edit', { size: 14 })}</button>
        </div>`;

    const newFormHtml = browse.newFolder
      ? `<form id="project-browse-new-form" class="project-inline-form">
          <input type="text" id="project-browse-new-name" class="form-input" maxlength="255" spellcheck="false" autocomplete="off" placeholder="${escapeHtml(t('folder_picker_new_name'))}" aria-label="${escapeHtml(t('folder_picker_new_name'))}">
          <button type="submit" class="btn-secondary">${escapeHtml(t('folder_picker_create'))}</button>
        </form>`
      : '';

    const listHtml = browse.dirs.length
      ? browse.dirs.map(name => {
          const full = joinPath(browse.path, name);
          return `<button type="button" class="project-browser-item" data-browse-dir="${escapeHtml(full)}" title="${escapeHtml(full)}">${Icons.get('folder', { size: 15 })}<span>${escapeHtml(name)}</span>${Icons.get('chevron-right', { size: 14, className: 'project-browser-chevron' })}</button>`;
        }).join('')
      : `<p class="label-hint project-browser-empty">${escapeHtml(t('folder_picker_empty'))}</p>`;

    const truncatedHtml = browse.truncated
      ? `<p id="project-browse-truncated" class="label-hint">${escapeHtml(t('folder_picker_truncated', { shown: browse.dirs.length, total: browse.total }))}</p>`
      : '';
    const errorHtml = browse.error
      ? `<p id="project-browse-error" class="label-hint project-panel-error" role="alert">${escapeHtml(browse.error)}</p>`
      : '<p id="project-browse-error" class="label-hint project-panel-error" role="alert" hidden></p>';
    const relocateFrom = String(browse.relocateFrom || '');
    const generalDir = String(props?.generalDir || '');
    const relocateBannerHtml = relocateFrom
      ? `<p class="label-hint">${escapeHtml(t('project_relocate_banner', { name: projectName(relocateFrom), path: shortenHomePath(relocateFrom) }))}</p>`
      : '';
    const canUse = relocateFrom
      ? Boolean(browse.path) && browse.path !== relocateFrom && browse.path !== generalDir && !busy
      : Boolean(browse.path) && browse.path !== currentCwd && !busy;
    const useLabel = t(relocateFrom ? 'project_relocate_use' : 'folder_picker_use');

    return `<div class="project-subview">
      <div class="project-subview-header">
        <button type="button" class="btn-secondary btn-project-back" data-project-action="backToOverview">${Icons.get('arrow-left', { size: 14 })}<span>${escapeHtml(t('project_browser_back'))}</span></button>
        <div class="project-subview-actions">
          <button type="button" id="project-browse-new-toggle" class="btn-secondary" data-project-action="toggleNewFolder">${Icons.get('plus', { size: 14 })}<span>${escapeHtml(t('folder_picker_new'))}</span></button>
          <button type="button" id="project-browse-use" class="btn-primary btn-project-use" data-project-action="useBrowsedFolder"${canUse ? '' : ' disabled'}>${escapeHtml(useLabel)}</button>
        </div>
      </div>
      ${relocateBannerHtml}
      ${locationBarHtml}
      ${newFormHtml}
      <div id="project-browse-list" class="project-browser-list">${listHtml}</div>
      ${truncatedHtml}
      ${errorHtml}
    </div>`;
  }

  // El parser HTML convierte los retornos de carro literales en saltos de línea.
  const escapeFilePath = path => escapeHtml(path).replaceAll('\r', '&#13;');

  function buildFilesHtml(props) {
    const cwd = String(props?.project?.cwd || '');
    const files = panelState.files;
    const crumbs = fileBreadcrumbs(cwd, files.path);
    const crumbsHtml = crumbs.map((crumb, index) => {
      const isLast = index === crumbs.length - 1;
      const sep = index ? '<span class="project-crumb-sep" aria-hidden="true">/</span>' : '';
      const node = isLast
        ? `<span class="project-crumb project-crumb-current">${escapeHtml(crumb.label)}</span>`
        : `<button type="button" class="project-crumb" data-files-crumb="${escapeFilePath(crumb.path)}">${escapeHtml(crumb.label)}</button>`;
      return sep + node;
    }).join('');

    const statusHtml = files.statusText
      ? `<p id="project-files-status" class="project-files-status${files.statusError ? ' project-files-status-error' : ''}" role="status">${escapeHtml(files.statusText)}</p>`
      : '<p id="project-files-status" class="project-files-status" role="status" hidden></p>';

    const entries = files.listing?.entries || [];
    const rowsHtml = entries.map(entry => {
      const isDir = entry.type === 'dir';
      const entryPath = childPath(files.listing.path, entry.name);
      const safeName = escapeHtml(entry.name);
      const safePath = escapeFilePath(entryPath);
      const iconHtml = `<span class="project-files-icon">${Icons.get(isDir ? 'folder' : 'file-text', { size: 15 })}</span>`;
      const nameHtml = isDir
        ? `<button type="button" class="project-files-name project-files-dir" data-files-dir="${safePath}" title="${safeName}">${safeName}</button>`
        : `<button type="button" class="project-files-name project-files-open" data-files-open="${safePath}" title="${safeName}">${safeName}</button>`;
      const sizeHtml = `<span class="project-files-size">${isDir ? '' : escapeHtml(formatBytes(entry.size))}</span>`;
      const dateHtml = `<span class="project-files-date">${escapeHtml(formatDate(entry.modified))}</span>`;
      const dlLabel = escapeHtml(t('files_download_file', { name: entry.name }));
      const downloadHtml = isDir
        ? ''
        : `<button type="button" class="project-files-action" data-files-download="${safePath}" title="${dlLabel}" aria-label="${dlLabel}">${Icons.get('download', { size: 15 })}</button>`;
      const delLabel = escapeHtml(t('files_delete_entry', { name: entry.name }));
      const deleteHtml = `<button type="button" class="project-files-action project-files-delete" data-files-delete="${safePath}" data-files-delete-dir="${isDir}" title="${delLabel}" aria-label="${delLabel}">${Icons.get('trash', { size: 15 })}</button>`;
      const actionsHtml = `<span class="project-files-actions">${downloadHtml}${deleteHtml}</span>`;
      return `<li class="project-files-entry ${isDir ? 'project-files-entry-dir' : 'project-files-entry-file'}">${iconHtml}${nameHtml}${sizeHtml}${dateHtml}${actionsHtml}</li>`;
    }).join('');

    return `<div class="project-files-view">
      <nav id="project-files-breadcrumbs" class="project-breadcrumbs project-files-breadcrumbs" aria-label="${escapeHtml(t('folder_picker_path_label'))}">${crumbsHtml}</nav>
      ${statusHtml}
      <ul id="project-files-list" class="project-files-list">${rowsHtml}</ul>
    </div>`;
  }

  function renderCurrentView(elements) {
    if (!panelState.props) return;
    if (!panelState.props.project?.cwd && panelState.view !== 'overview') {
      panelState.view = 'overview';
    }
    syncTabs(elements);
    let html;
    if (panelState.view === 'browse') html = buildBrowseHtml(panelState.props);
    else if (panelState.view === 'files') html = buildFilesHtml(panelState.props);
    else html = buildOverviewHtml(panelState.props);
    elements.projectModePanel.innerHTML = html;
  }

  /** Actualiza los datos del diálogo y repinta la vista activa sin interrumpir la exploración en curso. */
  function renderProjectPanel(elements, props) {
    const prevCwd = panelState.props?.project?.cwd || '';
    const nextCwd = props?.project?.cwd || '';
    panelState.props = props;
    if (!nextCwd && panelState.view !== 'overview') {
      panelState.view = 'overview';
      renderCurrentView(elements);
      return;
    }
    if (panelState.view === 'overview') {
      renderCurrentView(elements);
      return;
    }
    if (panelState.view === 'browse') {
      syncTabs(elements);
      const useBtn = elements.projectModePanel.querySelector('#project-browse-use');
      if (useBtn) useBtn.disabled = !panelState.browse.path || panelState.browse.path === nextCwd || Boolean(props.busy);
      return;
    }
    if (panelState.view === 'files') {
      syncTabs(elements);
      if (nextCwd && nextCwd !== prevCwd) loadFiles(elements, '');
    }
  }

  async function loadBrowse(elements, targetPath, { closeEdit = false, focusUse = false } = {}) {
    const seq = ++panelState.browse.seq;
    panelState.browse.error = '';
    let listing;
    try {
      listing = await request('zerochat/project/browse', { path: targetPath });
    } catch (error) {
      if (seq !== panelState.browse.seq) return false;
      panelState.browse.error = errorReason(error);
      renderCurrentView(elements);
      if (panelState.browse.editPath) elements.projectModePanel.querySelector('#project-browse-path-input')?.focus();
      return false;
    }
    if (seq !== panelState.browse.seq) return false;
    panelState.browse.path = listing.path;
    panelState.browse.dirs = Array.isArray(listing.directories) ? listing.directories : [];
    panelState.browse.total = Number(listing.total || panelState.browse.dirs.length);
    panelState.browse.truncated = Boolean(listing.truncated);
    panelState.browse.error = '';
    if (closeEdit) panelState.browse.editPath = false;
    renderCurrentView(elements);
    if (focusUse) elements.projectModePanel.querySelector('#project-browse-use')?.focus();
    return true;
  }

  async function createBrowseFolder(elements, name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) return;
    try {
      const created = await request('zerochat/project/create_directory', { parent: panelState.browse.path, name: trimmed });
      panelState.browse.newFolder = false;
      panelState.browse.error = '';
      await loadBrowse(elements, created.path, { closeEdit: true, focusUse: true });
    } catch (error) {
      panelState.browse.error = errorReason(error);
      renderCurrentView(elements);
      elements.projectModePanel.querySelector('#project-browse-new-name')?.focus();
    }
  }

  function projectFileRequest() {
    const { manager } = getMCP();
    const serverUrl = manager.client?.url;
    const cwd = panelState.props?.project?.cwd;
    return (method, params) => {
      const { status, serverInfo } = resolveDep('ChatState', './state.js').get('mcp');
      if (status !== 'connected' || serverInfo?.cwd !== cwd || manager.client?.url !== serverUrl) {
        throw Object.assign(new Error(t('files_error_project_changed')), { code: 'FILE_PROJECT_CHANGED' });
      }
      return manager.request(method, params, { recoverProject: false });
    };
  }

  /** Bytes de un fichero, pedidos por páginas en base64 hasta que el servidor dice que ha terminado. */
  async function fetchFileBytes(path, requestFile) {
    const pieces = [];
    let offset = 0;
    let version;
    let name = path.split('/').pop();
    for (;;) {
      const page = await requestFile('zerochat/files/download', { path, offset, ...(offset ? { version } : {}) });
      name = page.name || name;
      const binary = atob(page.data || '');
      const next = offset + binary.length;
      version ??= page.version;
      if (!version || page.version !== version || next !== page.next || next > page.size
          || page.done !== (next === page.size) || (!page.done && next === offset)) {
        throw Object.assign(new Error(), { code: 'FILE_DOWNLOAD_CHANGED' });
      }
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      pieces.push(bytes);
      if (page.done) break;
      offset = next;
    }
    return { name, blob: new Blob(pieces, { type: 'application/octet-stream' }) };
  }

  function setFilesStatus(elements, text, isError = false) {
    panelState.files.statusText = text;
    panelState.files.statusError = isError;
    const statusEl = elements.projectModePanel.querySelector('#project-files-status');
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.classList.toggle('project-files-status-error', isError);
    statusEl.hidden = !text;
  }

  async function loadFiles(elements, relPath) {
    const cwd = panelState.props?.project?.cwd || '';
    if (!cwd) return null;
    const seq = ++panelState.files.seq;
    if (panelState.files.project !== cwd) panelState.files.listing = null;
    panelState.files.project = cwd;
    panelState.files.path = relPath;
    panelState.files.statusText = t('files_loading');
    panelState.files.statusError = false;
    renderCurrentView(elements);
    try {
      const listing = await request('zerochat/files/list', { path: relPath });
      if (seq !== panelState.files.seq || panelState.view !== 'files') return null;
      panelState.files.path = listing.path || '';
      panelState.files.listing = listing;
      if (!listing.entries?.length) {
        panelState.files.statusText = t('files_empty');
      } else if (listing.truncated) {
        panelState.files.statusText = t('files_truncated', { shown: listing.entries.length, total: listing.total });
      } else {
        panelState.files.statusText = '';
      }
      panelState.files.statusError = false;
      renderCurrentView(elements);
      elements.projectModePanel.scrollTop = 0;
      return listing;
    } catch (error) {
      if (seq !== panelState.files.seq || panelState.view !== 'files') return null;
      const key = filesErrorKey(error);
      panelState.files.listing = { path: relPath, entries: [] };
      panelState.files.statusText = key ? t(key) : errorReason(error);
      panelState.files.statusError = true;
      renderCurrentView(elements);
      return null;
    }
  }

  async function downloadFileEntry(elements, relPath, requestFile = projectFileRequest()) {
    const name = relPath.split('/').pop();
    try {
      setFilesStatus(elements, t('files_downloading', { name }));
      const file = await fetchFileBytes(relPath, requestFile);
      downloadFile(file.blob, file.name);
      setFilesStatus(elements, '');
    } catch (error) {
      const key = error?.rpcError?.code === FILE_CONFLICT_CODE ? 'files_error_download_changed' : filesErrorKey(error);
      setFilesStatus(elements, key ? t(key) : errorReason(error), true);
    }
  }

  /**
   * Borra un fichero tras confirmarlo; una carpeta, tecleando su ruta relativa (el servidor la vuelve a comprobar
   * y la borra con todo su contenido), como al borrar un proyecto. Después recarga la carpeta actual.
   */
  async function deleteFileEntry(elements, relPath, isDir) {
    const requestFile = projectFileRequest();
    const Dialogs = getDialogs();
    let confirmPath = '';
    if (isDir) {
      const typed = await Dialogs.prompt(t('files_delete_dir_prompt', { path: relPath }), '', { type: 'warning' });
      if (typed === null) return;
      confirmPath = typed === relPath ? typed : typed.trim();
      if (confirmPath !== relPath) {
        setFilesStatus(elements, t('files_delete_dir_mismatch'), true);
        return;
      }
    } else if (!await Dialogs.confirm(t('files_delete_file_confirm', { path: relPath }), { type: 'warning' })) {
      return;
    }
    try {
      await requestFile('zerochat/files/delete', { path: relPath, confirmPath });
      await loadFiles(elements, panelState.files.path);
    } catch (error) {
      const key = filesErrorKey(error);
      setFilesStatus(elements, key ? t(key) : errorReason(error), true);
    }
  }

  /** Guarda el texto editado si el fichero sigue como se leyó (expected); el error lleva el mensaje para la pestaña. */
  async function saveFileEntry(relPath, text, expected, requestFile) {
    try {
      return await requestFile('zerochat/files/write', { path: relPath, text, expected });
    } catch (error) {
      const key = filesErrorKey(error);
      const failure = new Error(key ? t(key) : errorReason(error));
      failure.conflict = error?.rpcError?.code === FILE_CONFLICT_CODE;
      throw failure;
    }
  }

  async function openFileEntry(elements, relPath) {
    const requestFile = projectFileRequest();
    const name = relPath.split('/').pop();
    try {
      let download = false;
      let expected = '';
      await resolveDep('ChatTextView', './text-view.js').openTextInNewTab(async () => {
        const result = await requestFile('zerochat/files/read', { path: relPath });
        if (result.binary || result.too_large) {
          download = true;
          return null;
        }
        expected = result.sha256;
        return result.text;
      }, {
        title: name,
        loading: t('files_loading'),
        onDownload: () => downloadFileEntry(elements, relPath, requestFile),
        onSave: async text => {
          expected = (await saveFileEntry(relPath, text, expected, requestFile)).sha256;
        }
      });
      if (download) await downloadFileEntry(elements, relPath, requestFile);
    } catch (error) {
      const key = filesErrorKey(error);
      setFilesStatus(elements, key ? t(key) : errorReason(error), true);
    }
  }

  /**
   * Conecta el botón y el diálogo: `onOpen` se llama al abrirlo (para pintarlo y releer el proyecto) y el panel
   * llama a `handlers` (toggle, selectDirectory, initialize, compact, updateRules, deleteProject).
   */
  function mount(elements, { onOpen, handlers }) {
    const modal = elements.projectModal;
    elements.btnProject.addEventListener('click', () => {
      if (modal.open) return;
      resetPanelState();
      modal.showModal();
      elements.btnProject.setAttribute('aria-expanded', 'true');
      onOpen();
      elements.btnCloseProject.focus();
    });
    elements.btnCloseProject.addEventListener('click', () => close(elements));
    modal.addEventListener('close', () => {
      elements.btnProject.setAttribute('aria-expanded', 'false');
      resetPanelState();
    });
    modal.addEventListener('click', event => {
      if (event.target === modal) close(elements);
    });
    elements.projectModalTabs.addEventListener('click', event => {
      const tab = event.target.closest('[data-project-tab]')?.dataset.projectTab;
      if (!tab || !panelState.props?.project?.cwd) return;
      if (tab === 'overview') {
        panelState.view = 'overview';
        renderCurrentView(elements);
      } else if (tab === 'files') {
        const cwd = panelState.props.project.cwd;
        const startPath = panelState.files.project === cwd ? panelState.files.path : '';
        panelState.view = 'files';
        loadFiles(elements, startPath);
      }
    });
    elements.projectModePanel.addEventListener('change', event => {
      if (event.target.id === 'chk-project-mode' && !event.target.disabled) handlers.toggle(event.target.checked);
    });
    elements.projectModePanel.addEventListener('submit', event => {
      if (event.target.id === 'project-browse-path-form') {
        event.preventDefault();
        const value = event.target.querySelector('#project-browse-path-input')?.value.trim();
        if (value) loadBrowse(elements, value, { closeEdit: true });
      } else if (event.target.id === 'project-browse-new-form') {
        event.preventDefault();
        const input = event.target.querySelector('#project-browse-new-name');
        if (input) createBrowseFolder(elements, input.value);
      }
    });
    elements.projectModePanel.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      if (event.target.id === 'project-browse-path-input' && panelState.browse.editPath) {
        event.preventDefault();
        event.stopPropagation();
        panelState.browse.editPath = false;
        renderCurrentView(elements);
      } else if (event.target.id === 'project-browse-new-name' && panelState.browse.newFolder) {
        event.preventDefault();
        event.stopPropagation();
        panelState.browse.newFolder = false;
        renderCurrentView(elements);
      }
    });
    elements.projectModePanel.addEventListener('click', event => {
      const relocatePath = event.target.closest('[data-project-relocate]')?.dataset.projectRelocate;
      if (relocatePath) {
        if (panelState.props?.busy || !panelState.props?.project?.cwd) return;
        panelState.view = 'browse';
        panelState.browse.editPath = false;
        panelState.browse.newFolder = false;
        panelState.browse.relocateFrom = relocatePath;
        panelState.browse.error = '';
        panelState.browse.path = panelState.props.project.cwd;
        panelState.browse.dirs = [];
        panelState.browse.truncated = false;
        renderCurrentView(elements);
        loadBrowse(elements, panelState.props.project.cwd);
        return;
      }
      const deletePath = event.target.closest('[data-project-delete]')?.dataset.projectDelete;
      if (deletePath) {
        if (panelState.props?.busy) return;
        handlers.deleteProject?.(deletePath);
        return;
      }
      const switchPath = event.target.closest('[data-project-switch]')?.dataset.projectSwitch;
      if (switchPath) {
        if (panelState.props?.busy) return;
        handlers.selectDirectory?.(switchPath);
        return;
      }
      const browseTarget = event.target.closest('[data-browse-path], [data-browse-dir]');
      if (browseTarget) {
        loadBrowse(elements, browseTarget.dataset.browsePath ?? browseTarget.dataset.browseDir, { closeEdit: true });
        return;
      }
      const filesTarget = event.target.closest('[data-files-crumb], [data-files-dir]');
      if (filesTarget) {
        loadFiles(elements, filesTarget.dataset.filesCrumb ?? filesTarget.dataset.filesDir);
        return;
      }
      const filesOpen = event.target.closest('[data-files-open]');
      if (filesOpen) {
        openFileEntry(elements, filesOpen.dataset.filesOpen);
        return;
      }
      const filesDownload = event.target.closest('[data-files-download]');
      if (filesDownload) {
        downloadFileEntry(elements, filesDownload.dataset.filesDownload);
        return;
      }
      const filesDelete = event.target.closest('[data-files-delete]');
      if (filesDelete) {
        deleteFileEntry(elements, filesDelete.dataset.filesDelete, filesDelete.dataset.filesDeleteDir === 'true');
        return;
      }
      const action = event.target.closest('[data-project-action]')?.dataset.projectAction;
      if (!action) return;
      if (action === 'openBrowser') {
        if (panelState.props?.busy || !panelState.props?.project?.cwd) return;
        panelState.view = 'browse';
        panelState.browse.editPath = false;
        panelState.browse.newFolder = false;
        panelState.browse.relocateFrom = '';
        panelState.browse.error = '';
        panelState.browse.path = panelState.props.project.cwd;
        panelState.browse.dirs = [];
        panelState.browse.truncated = false;
        renderCurrentView(elements);
        loadBrowse(elements, panelState.props.project.cwd);
        return;
      }
      if (action === 'backToOverview') {
        panelState.view = 'overview';
        panelState.browse.relocateFrom = '';
        renderCurrentView(elements);
        return;
      }
      if (action === 'toggleBrowsePathEdit') {
        panelState.browse.editPath = !panelState.browse.editPath;
        renderCurrentView(elements);
        if (panelState.browse.editPath) {
          const input = elements.projectModePanel.querySelector('#project-browse-path-input');
          input?.focus();
          input?.select();
        }
        return;
      }
      if (action === 'toggleNewFolder') {
        panelState.browse.newFolder = !panelState.browse.newFolder;
        renderCurrentView(elements);
        if (panelState.browse.newFolder) elements.projectModePanel.querySelector('#project-browse-new-name')?.focus();
        return;
      }
      if (action === 'useBrowsedFolder') {
        const chosen = panelState.browse.path;
        const relocateFrom = panelState.browse.relocateFrom;
        if (relocateFrom) {
          if (!chosen || chosen === relocateFrom || panelState.props?.busy) return;
          Promise.resolve(handlers.relocateProject?.(relocateFrom, chosen)).then(result => {
            if (result?.ok && isOpen(elements) && panelState.view === 'browse') {
              panelState.browse.relocateFrom = '';
              panelState.view = 'overview';
              renderCurrentView(elements);
            }
          });
          return;
        }
        if (!chosen || chosen === panelState.props?.project?.cwd || panelState.props?.busy) return;
        Promise.resolve(handlers.selectDirectory?.(chosen)).then(result => {
          if (result?.ok && isOpen(elements) && panelState.view === 'browse') {
            panelState.view = 'overview';
            renderCurrentView(elements);
          }
        });
        return;
      }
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
    syncWelcomeProject,
    pathBreadcrumbs,
    fileBreadcrumbs,
    childPath,
    recentProjectsList,
    filesErrorKey
  };
});
