/**
 * Interfaz del conocimiento (RAG), del navegador o del servidor: diálogo con dos vistas internas (lista de ramas con activación
 * y acciones rápidas, y vista de detalle para editar una rama e indexar sus documentos).
 * Se organiza en tres zonas: modelo (estado y consultas a la base de conocimiento, sin DOM),
 * vista (plantillas y escrituras en el DOM, sin consultas) y controlador (acciones y eventos
 * delegados enlazados una sola vez en initRagUI).
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'), require('./defaults.js'));
  else root.ChatRagUI = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons, root.ChatDefaults);
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons, Defaults) {
  'use strict';

  const { escapeHtml, formatBytes, resolveDep, showTimedStatus } = Utils;
  const { t } = I18n;
  const { RAG_LANGUAGE_LABEL_KEYS, RAG_MAX_NAME_CHARS, RAG_MAX_DESCRIPTION_CHARS } = Defaults;
  const ingestion = () => resolveDep('ChatIngestionEngine', './ingestionEngine.js');
  const backup = () => resolveDep('ChatRagBackup', './rag-backup.js');
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getState = () => resolveDep('ChatState', './state.js');
  const getDialogs = () => resolveDep('ChatDialogs', './ui-dialogs.js');
  const getRagService = () => resolveDep('ChatRagService', './rag-service.js');
  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const getProfiles = () => resolveDep('ChatProfileRepository', './profile-repository.js');
  const getProviders = () => resolveDep('ChatProviders', './providers.js');
  const $ = id => document.getElementById(id);

  // ==========================================================================
  // 1. Modelo: estado y consultas
  // ==========================================================================

  const DEFAULT_LANGUAGE = 'spanish';

  // Vista activa ('list' | 'detail'), última lista de ramas cargada y rama en el editor.
  let activeView = 'list';
  let cachedBranches = [];
  let showingServer = false;
  let editor = { creating: false, id: '', name: '', description: '', language: DEFAULT_LANGUAGE };
  let currentIngestionController = null;
  let renderSeq = 0;

  /** Estado del editor para una rama, o vacío para crear una nueva. */
  function editorFor(branch) {
    return branch
      ? { creating: false, id: branch.id, name: branch.name || '', description: branch.description || '', language: branch.language || DEFAULT_LANGUAGE }
      : { creating: true, id: '', name: '', description: '', language: DEFAULT_LANGUAGE };
  }

  /** Los campos difieren de la rama cargada en el editor, o hay algo escrito para una rama nueva. */
  function hasPendingChanges({ name, description, language }) {
    if (activeView !== 'detail') return false;
    if (editor.creating) return Boolean(name || description || language !== DEFAULT_LANGUAGE);
    return name !== editor.name || description !== editor.description || language !== editor.language;
  }

  const canSaveBranch = fields => Boolean(fields.name) && (editor.creating || hasPendingChanges(fields));

  const isConnected = () => getState().get('mcp')?.status === 'connected';
  let isServerMode = () => false;

  /**
   * El panel gestiona la base del servidor si es la elegida, o si la conversación se ejecuta en el servidor (que solo
   * consulta esa), y hay conexión; si no, la del navegador. Ambas con la interfaz de js/rag-local-source.js.
   */
  const usesServer = () => getConfig().usesServerRag(getConfig().getActive()) || (isServerMode() && isConnected());
  const source = () => (usesServer()
    ? resolveDep('ChatRagServerSource', './rag-server-source.js')
    : resolveDep('ChatRagLocalSource', './rag-local-source.js'));

  const getActiveBranchIds = () => source().activeBranchIds();

  /** Guarda las ramas activas del proyecto (sin vacíos ni repetidos) y las devuelve. */
  const setActiveBranchIds = ids => source().setActiveBranchIds(ids);

  /** Descarta de la selección de todos los proyectos las ramas que ya no existen en `branches`. */
  const pruneSelections = branches => source().pruneSelections(branches.map(branch => branch.id));

  /** Ramas activas tras activar o desactivar una. */
  function toggledBranchIds(branchId) {
    const id = String(branchId).trim();
    const active = getActiveBranchIds();
    return active.includes(id) ? active.filter(item => item !== id) : [...active, id];
  }

  /** Idiomas distintos de las ramas indicadas, reutilizando la lista ya cargada si está disponible. */
  async function getBranchLanguages(branchIds, branches = cachedBranches) {
    const list = branches.length ? branches : await source().listBranches();
    return [...new Set(list
      .filter(branch => branchIds.includes(branch.id))
      .map(branch => String(branch.language || DEFAULT_LANGUAGE).trim().toLowerCase()))];
  }

  const KB = 1024;
  // Con el lado menor por debajo de esto suelen ser iconos, viñetas y logos, que no merecen una llamada al modelo: un
  // gráfico o una tabla legibles rara vez miden menos.
  const DEFAULT_DESCRIBE_MIN_SIDE = 100;
  // Por encima, hasta un modelo de visión grande (Qwen-VL admite unos 16 MP) reescala la imagen y la llamada se alarga.
  const DEFAULT_DESCRIBE_MAX_MEGAPIXELS = 16;

  /**
   * Perfiles con los que el runner puede describir imágenes: de modelo con visión, no agentes CLI ni WebLLM, que no
   * llaman al modelo desde el runner de Node, ni Espejo, que no llama a ninguno.
   */
  function describeProfiles() {
    const { registry } = getProviders();
    return getProfiles().list().filter(({ settings = {} }) => settings.apiType !== 'webllm' && !registry.isServerOnly(settings)
      && !registry.isMirror(settings)
      && registry.resolve(settings.apiUrl, settings.apiType).getCapabilities(settings.model).vision !== false);
  }

  /** Topes de la descripción a partir de los campos (lado en px, megapíxeles y KB), o null si alguno no vale. */
  function describeLimits(minSide, maxMegapixels, maxKb) {
    const maxAllowed = ingestion().MAX_RAG_IMAGE_BYTES / KB;
    if (!Number.isInteger(minSide) || minSide < 0 || !Number.isInteger(maxMegapixels) || maxMegapixels < 1
      || !Number.isFinite(maxKb) || maxKb <= 0 || maxKb > maxAllowed) return null;
    return { minImageSide: minSide, maxImageMegapixels: maxMegapixels, maxImageBytes: Math.round(maxKb * KB) };
  }

  // ==========================================================================
  // 2. Vista: plantillas y DOM
  // ==========================================================================

  const PROGRESS_KEYS = {
    extracting: 'rag_progress_extracting',
    chunking: 'rag_progress_chunking',
    saving: 'rag_progress_saving',
    skipped: 'rag_progress_skipped',
    cancelled: 'rag_progress_cancelled',
    error: 'rag_progress_error'
  };

  function formatBranchMetrics(metrics) {
    const count = Number(metrics?.documentCount) || 0;
    return t('rag_branch_summary_format', { count, plural: count === 1 ? '' : 's', bytes: formatBytes(metrics?.totalBytes || 0) });
  }

  function formatBranchLanguage(lang) {
    const clean = String(lang || DEFAULT_LANGUAGE).toLowerCase().trim();
    return RAG_LANGUAGE_LABEL_KEYS[clean] ? t(RAG_LANGUAGE_LABEL_KEYS[clean]) : clean.charAt(0).toUpperCase() + clean.slice(1);
  }

  function formatDocumentMetrics(document) {
    const images = !Number.isInteger(document.imageCount) || document.imageCount < 0
      ? t('rag_image_count_reload')
      : t(document.imageCount === 1 ? 'rag_image_count_singular' : 'rag_image_count_plural', { count: document.imageCount });
    return t('rag_doc_metrics_format', { chunks: document.chunkCount || 0, size: formatBytes(document.fileSize), images });
  }

  function progressMessage({ status, fileName, detail }) {
    if (status === 'completed') return t(detail.replaced ? 'rag_progress_replaced' : 'rag_progress_indexed', { name: fileName, chunks: detail.chunks, images: detail.images });
    return t(PROGRESS_KEYS[status], { name: fileName, error: detail.error });
  }

  function progressMarkup(event) {
    const itemClass = event.status === 'error' ? 'error' : (event.status === 'cancelled' || event.status === 'skipped') ? 'skipped' : '';
    return `<div class="rag-ingestion-progress-item ${itemClass}"><strong>${escapeHtml(event.fileName)}</strong><span>${escapeHtml(progressMessage(event))}</span><progress max="100" value="${Number(event.percent) || 0}"></progress></div>`;
  }

  /** Traduce los contadores distintos de cero de una lista de pares [clave, valor]. */
  function countParts(counts) {
    return counts.filter(([, count]) => count > 0).map(([key, count]) => t(key, { count }));
  }

  /** Progreso global de la ingesta; tras pulsar detener, el botón queda desactivado hasta que termina. */
  function globalProgressMarkup(event, stopping) {
    const processed = Number(event.processedFiles) || 0;
    const overallPercent = Math.round(Number(event.overallPercent) || 0);
    const parts = countParts([
      ['rag_count_new', processed],
      ['rag_count_replaced', Number(event.replacedFiles) || 0],
      ['rag_count_skipped', Number(event.skippedFiles) || 0],
      ['rag_count_failed', Number(event.failedFiles) || 0]
    ]);
    const status = parts.length ? parts.join(' · ') : t('rag_ingestion_status', { processed });
    const header = t('rag_ingestion_global', { finished: Number(event.finishedFiles) || 0, total: Number(event.totalFiles) || 0 });
    const stopLabel = escapeHtml(t(stopping ? 'rag_ingestion_stopping' : 'rag_btn_stop_ingestion'));
    return `<div class="rag-ingestion-global-progress"><div><strong>${escapeHtml(header)}</strong><span>${escapeHtml(status)}</span></div><progress max="100" value="${overallPercent}"></progress><div class="rag-ingestion-global-actions"><span>${overallPercent}%</span><button type="button" class="btn-danger-outline rag-stop-ingestion-btn" data-rag-stop-ingestion title="${stopLabel}"${stopping ? ' disabled' : ''}>${Icons.get('stop', { size: 11 })} <span>${stopLabel}</span></button></div></div>`;
  }

  function ingestionResultMarkup(result) {
    const count = key => Number(result[key]) || 0;
    const totalIndexed = count('processed') + count('replaced');
    const failed = count('failed');
    let header = t('rag_ingestion_complete', { processed: totalIndexed, failed, total: count('total') });
    if (count('cancelled') > 0) {
      let summaryText = `${t('rag_ingestion_status', { processed: totalIndexed })} · ${t('rag_count_not_indexed', { count: failed })}`;
      const extra = countParts([['rag_count_replaced', count('replaced')], ['rag_count_skipped', count('skipped')], ['rag_count_cancelled', count('cancelled')]]);
      if (extra.length) summaryText += ` (${extra.join(', ')})`;
      header = `${t('rag_ingestion_cancelled')}: ${summaryText}`;
    }
    const errors = result.errors || [];
    const errorList = errors.length
      ? `<div class="rag-ingestion-progress-recent">${errors.map(error => `<div class="rag-ingestion-progress-item error"><strong>${escapeHtml(error.fileName)}</strong><span>${escapeHtml(error.error)}</span></div>`).join('')}</div>`
      : '';
    return `<div class="rag-ingestion-global-progress${failed ? ' error' : ''}"><div><strong>${escapeHtml(header)}</strong></div>${errorList}</div>`;
  }

  function paintToolbarStatus(activeCount) {
    const button = $('btn-open-rag');
    button.classList.toggle('active', activeCount > 0);
    if (activeCount === 0) button.title = t('btn_rag_title');
    else button.title = activeCount === 1 ? t('rag_toolbar_active_single') : t('rag_toolbar_active_multi', { count: activeCount });
  }

  /** Selector de base, solo con el servidor conectado; en ejecución en el servidor, una nota en su lugar. */
  function paintSourcePicker(connected, serverMode, ragSource) {
    $('rag-source-group').hidden = !connected || serverMode;
    $('rag-source-note').hidden = !serverMode;
    $('rag-source-select').value = ragSource;
  }

  function paintView(view) {
    activeView = view;
    $('rag-list-view').hidden = view !== 'list';
    $('rag-detail-view').hidden = view !== 'detail';
  }

  /** Lista principal de ramas con interruptor de activación, métricas y acciones rápidas. */
  function paintBranchList(branches, activeIds) {
    const activeCount = branches.filter(branch => activeIds.includes(branch.id)).length;
    $('rag-bulk-actions').hidden = branches.length === 0;
    $('btn-rag-activate-all').disabled = branches.length === 0 || activeCount === branches.length;
    $('btn-rag-toggle-master').disabled = activeCount === 0;

    const list = $('rag-active-branch-list');
    if (!branches.length) {
      list.innerHTML = `<div class="rag-empty-state">${escapeHtml(t('rag_no_branches'))}</div>`;
      return;
    }

    const openTitle = escapeHtml(t('rag_open_branch_title'));
    const exportTitle = escapeHtml(t('rag_export_branch'));
    const deleteTitle = escapeHtml(t('rag_delete_branch'));

    list.innerHTML = branches.map(branch => {
      const id = escapeHtml(branch.id);
      const isActive = activeIds.includes(branch.id);
      const toggleLabel = escapeHtml(t('rag_branch_toggle_aria', { name: branch.name }));
      const descHtml = branch.description ? `<span class="toggle-card-desc">${escapeHtml(branch.description)}</span>` : '';
      return `
      <div class="setting-toggle-card rag-branch-card${isActive ? ' active' : ''}" data-branch-id="${id}">
        <label class="switch switch-sm rag-branch-switch" title="${toggleLabel}">
          <input type="checkbox" data-rag-toggle="${id}" aria-label="${toggleLabel}"${isActive ? ' checked' : ''}>
          <span class="slider"></span>
        </label>
        <button type="button" class="rag-branch-open-btn" data-rag-open="${id}" title="${openTitle}">
          <strong>${escapeHtml(branch.name)}</strong>
          ${descHtml}
          <span class="rag-branch-metrics">${escapeHtml(formatBranchMetrics(branch.metrics))} · <span class="rag-branch-lang-inline">${Icons.get('globe', { size: 12 })} <span>${escapeHtml(formatBranchLanguage(branch.language))}</span></span></span>
        </button>
        <div class="rag-branch-row-actions">
          <button type="button" class="btn-secondary rag-row-icon-btn" data-rag-export="${id}" title="${exportTitle}" aria-label="${exportTitle}">${Icons.get('download', { size: 14 })}</button>
          <button type="button" class="btn-danger-outline rag-row-icon-btn" data-rag-delete="${id}" title="${deleteTitle}" aria-label="${deleteTitle}">${Icons.get('trash', { size: 14 })}</button>
          <button type="button" class="btn-secondary rag-row-icon-btn" data-rag-open="${id}" title="${openTitle}" aria-label="${openTitle}">${Icons.get('chevron-right', { size: 14 })}</button>
        </div>
      </div>`;
    }).join('');
  }

  /** Imágenes descritas de una rama del servidor y lanzamiento de su descripción con un perfil y topes de tamaño. */
  function imagesCardMarkup(stats, profiles, activeProfileId) {
    const pending = stats.images - stats.described;
    const maxKb = ingestion().MAX_RAG_IMAGE_BYTES / KB;
    const options = profiles.map(profile => `<option value="${escapeHtml(profile.name)}"${profile.id === activeProfileId ? ' selected' : ''}>${escapeHtml(profile.name)}</option>`).join('');
    const hint = profiles.length ? t('rag_images_hint') : t('rag_images_no_profiles');
    return `
      <div class="settings-section-card rag-images-card">
        <div><strong>${escapeHtml(t('rag_images_title'))}</strong> <span class="toggle-card-desc">${escapeHtml(t('rag_images_status', { described: stats.described, images: stats.images }))}</span></div>
        <div class="toggle-card-desc">${escapeHtml(hint)}</div>
        <div class="rag-images-launch">
          <select id="rag-describe-profile" class="combobox-select-helper" aria-label="${escapeHtml(t('rag_images_profile'))}" title="${escapeHtml(t('rag_images_profile'))}">${options}</select>
          <label>${escapeHtml(t('rag_images_min_side'))} <input type="number" id="rag-describe-min-side" min="0" step="1" value="${DEFAULT_DESCRIBE_MIN_SIDE}"></label>
          <label>${escapeHtml(t('rag_images_max_mp'))} <input type="number" id="rag-describe-max-mp" min="1" step="1" value="${DEFAULT_DESCRIBE_MAX_MEGAPIXELS}"></label>
          <label>${escapeHtml(t('rag_images_max_kb'))} <input type="number" id="rag-describe-max" min="1" max="${maxKb}" step="1" value="${maxKb}"></label>
          <button type="button" class="btn-primary" data-rag-describe${pending === 0 || !profiles.length ? ' disabled' : ''}>${Icons.get('image', { size: 12 })} <span>${escapeHtml(t('rag_images_describe'))}</span></button>
        </div>
        <div id="rag-describe-feedback" class="server-query-status" hidden></div>
      </div>`;
  }

  /** Zona de documentos de la rama: dropzone, progreso de ingesta, imágenes (en el servidor) y archivos indexados. */
  function paintWorkspace(branchId, documents, ingestionResult, imagesHtml = '') {
    const workspace = $('rag-manage-workspace');
    workspace.hidden = false;
    const deleteDocTitle = escapeHtml(t('rag_delete_doc_title'));
    const documentCards = documents.length ? documents.map(document => `
        <div class="rag-document-card" data-document-id="${escapeHtml(document.id)}">
          <div><strong>${escapeHtml(document.title)}</strong><div class="toggle-card-desc">${escapeHtml(formatDocumentMetrics(document))}</div></div>
          <button type="button" class="btn-danger-outline btn-rag-delete-document" data-delete-document="${escapeHtml(document.id)}" title="${deleteDocTitle}" aria-label="${deleteDocTitle}">${Icons.get('trash', { size: 13 })}</button>
        </div>`).join('') : `<div class="rag-empty-state">${escapeHtml(t('rag_branch_empty_docs'))}</div>`;

    workspace.innerHTML = `
      <label class="rag-dropzone" id="rag-dropzone" data-branch-id="${escapeHtml(branchId)}">
        <strong>${escapeHtml(t('rag_dropzone_title'))}</strong>
        <span>${escapeHtml(t('rag_dropzone_hint'))}</span>
        <input id="rag-file-input" type="file" multiple hidden>
      </label>
      <div id="rag-ingestion-progress">${ingestionResult ? ingestionResultMarkup(ingestionResult) : ''}</div>
      ${imagesHtml}
      <div class="rag-documents-list">${documentCards}</div>`;
  }

  /** Pinta el progreso de una ingesta en el área de trabajo donde empezó, aunque luego se repinte otra. */
  function createIngestionProgressView() {
    const container = $('rag-ingestion-progress');
    return (latest, recent, stopping) => {
      container.innerHTML = `${globalProgressMarkup(latest, stopping)}<div class="rag-ingestion-progress-recent">${recent.map(progressMarkup).join('')}</div>`;
    };
  }

  function paintStopping(button) {
    button.disabled = true;
    button.textContent = t('rag_ingestion_stopping');
  }

  function readBranchFields() {
    return {
      name: $('rag-branch-name-input').value.trim(),
      description: $('rag-branch-desc-input').value.trim(),
      language: ($('rag-branch-lang-select').value || DEFAULT_LANGUAGE).trim().toLowerCase()
    };
  }

  function paintEditor(state) {
    $('rag-branch-feedback').hidden = true;
    $('rag-detail-title').textContent = state.creating ? t('rag_new_branch_title') : state.name;
    $('rag-detail-actions').hidden = state.creating;
    $('rag-branch-name-input').value = state.name;
    $('rag-branch-desc-input').value = state.description;
    $('rag-branch-lang-select').value = state.language;
    if (state.creating) {
      const workspace = $('rag-manage-workspace');
      workspace.hidden = true;
      workspace.innerHTML = '';
    }
  }

  const focusBranchName = () => $('rag-branch-name-input').focus();

  function setSaveEnabled(enabled) {
    $('btn-rag-save-branch').disabled = !enabled;
  }

  const showBranchFeedback = (message, type) => showTimedStatus($('rag-branch-feedback'), message, type);

  /** Muestra el progreso en el texto del botón y restaura su contenido al terminar. */
  async function withButtonProgress(button, operation) {
    const previousHtml = button.innerHTML;
    button.disabled = true;
    try {
      return await operation(text => { button.textContent = text; });
    } finally {
      button.disabled = false;
      button.innerHTML = previousHtml;
    }
  }

  /** Diálogo de conocimiento con dos vistas internas: lista de ramas y detalle/documentos de una rama. */
  function getRagModalHTML() {
    return `<div class="modal-header settings-section-header">
      <div class="modal-title">
        <h3 class="reasoning-modal-title">
          ${Icons.get('database', { size: 18 })}
          <span data-i18n="rag_modal_title">Conocimiento (RAG)</span>
        </h3>
      </div>
      <div class="settings-header-actions">
        <a id="rag-help-link" class="rag-help-icon-link" href="help/rag.html" target="_blank" rel="noopener noreferrer" data-i18n-href="rag_help_href" data-i18n-title="rag_help_link_label" data-i18n-aria="rag_help_link_label" title="Ayuda de RAG" aria-label="Ayuda de RAG">
          ${Icons.get('help-circle', { size: 17 })}
        </a>
        <button type="button" id="btn-close-rag" class="btn-close" data-i18n-aria="modal_close_aria" aria-label="Cerrar modal">
          <svg class="ui-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"><use href="#icon-close"></use></svg>
        </button>
      </div>
    </div>
    <div class="modal-body rag-modal-body">
      <div id="rag-list-view" class="rag-modal-content">
        <div class="rag-list-toolbar">
          <div class="rag-list-toolbar-group">
            <button type="button" id="btn-rag-new-branch" class="btn-primary">
              ${Icons.get('plus', { size: 14 })}
              <span data-i18n="rag_btn_new_branch">Nueva rama</span>
            </button>
            <button type="button" id="btn-rag-import-branch" class="btn-secondary">
              ${Icons.get('upload', { size: 14 })}
              <span data-i18n="rag_import_branch">Restaurar</span>
            </button>
            <input id="rag-import-input" type="file" accept="application/json,.json,.gz,.json.gz,application/gzip" hidden>
          </div>
          <div id="rag-source-group" class="rag-list-toolbar-group" hidden>
            <label for="rag-source-select" data-i18n="rag_source_label" data-i18n-title="rag_source_title" title="">Base</label>
            <select id="rag-source-select" class="combobox-select-helper" data-i18n-title="rag_source_title" title="">
              <option value="browser" data-i18n="rag_source_browser">Navegador</option>
              <option value="server" data-i18n="rag_source_server">Servidor</option>
            </select>
          </div>
          <span id="rag-source-note" class="toggle-card-desc" data-i18n="rag_server_mode_note" hidden></span>
          <div id="rag-bulk-actions" class="rag-list-toolbar-group" hidden>
            <button type="button" id="btn-rag-activate-all" class="btn-secondary" data-i18n="rag_activate_all">Activar todas</button>
            <button type="button" id="btn-rag-toggle-master" class="btn-secondary" data-i18n="rag_disable_all">Desactivar todas</button>
          </div>
        </div>
        <div id="rag-active-branch-list" class="rag-active-branch-list"></div>
      </div>
      <div id="rag-detail-view" class="rag-modal-content" hidden>
        <div class="rag-detail-header">
          <button type="button" id="btn-rag-back" class="btn-secondary btn-project-back">
            ${Icons.get('arrow-left', { size: 14 })}
            <span data-i18n="rag_btn_back">Ramas</span>
          </button>
          <span id="rag-detail-title" class="rag-detail-title"></span>
          <div id="rag-detail-actions" class="rag-detail-actions" hidden>
            <button type="button" id="btn-rag-export-branch" class="btn-secondary" data-i18n-title="rag_export_branch" title="Respaldo">
              ${Icons.get('download', { size: 13 })}
              <span class="btn-text-responsive" data-i18n="rag_export_branch">Respaldo</span>
            </button>
            <button type="button" id="btn-rag-delete-branch" class="btn-danger-outline" data-i18n-title="rag_delete_branch" title="Eliminar">
              ${Icons.get('trash', { size: 13 })}
              <span class="btn-text-responsive" data-i18n="rag_delete_branch">Eliminar</span>
            </button>
          </div>
        </div>
        <div class="settings-section-card rag-branch-details-card">
          <div class="rag-branch-fields-grid">
            <div class="form-field">
              <label for="rag-branch-name-input"><strong data-i18n="rag_branch_name_label">Nombre</strong></label>
              <input type="text" id="rag-branch-name-input" maxlength="${RAG_MAX_NAME_CHARS}" data-i18n-placeholder="rag_branch_name_placeholder" placeholder="Nombre de la rama (ej: Manuales)" autocomplete="off">
            </div>
            <div class="form-field">
              <label for="rag-branch-lang-select"><strong data-i18n="rag_branch_lang">Idioma</strong></label>
              <select id="rag-branch-lang-select" class="combobox-select-helper">
                ${Object.entries(RAG_LANGUAGE_LABEL_KEYS).map(([lang, key]) => `<option value="${lang}"${lang === DEFAULT_LANGUAGE ? ' selected' : ''} data-i18n="${key}">${escapeHtml(t(key))}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="rag-branch-desc-row">
            <div class="form-field rag-branch-desc-field">
              <label for="rag-branch-desc-input"><strong data-i18n="rag_branch_desc">Descripción (opcional)</strong></label>
              <input type="text" id="rag-branch-desc-input" maxlength="${RAG_MAX_DESCRIPTION_CHARS}" data-i18n-placeholder="rag_branch_desc_placeholder" placeholder="Descripción sobre el contenido de esta rama" autocomplete="off">
            </div>
            <button type="button" id="btn-rag-save-branch" class="btn-primary" data-i18n-title="rag_btn_save" title="Guardar" disabled>
              ${Icons.get('save', { size: 13 })}
              <span data-i18n="rag_btn_save">Guardar</span>
            </button>
          </div>
          <div id="rag-branch-feedback" class="server-query-status" hidden></div>
        </div>
        <div id="rag-manage-workspace" class="rag-manage-workspace" hidden></div>
      </div>
    </div>`;
  }

  /** Inserta el marcado del diálogo de conocimiento, que zerochat.html deja vacío. */
  function ensureDialogMarkup() {
    const dialog = $('rag-modal');
    if (!dialog.firstElementChild) dialog.innerHTML = getRagModalHTML();
  }

  // ==========================================================================
  // 3. Controlador: acciones y eventos
  // ==========================================================================

  const reportError = error => console.error('[RagUI]', error);
  const showActionError = error => getDialogs().alert(getMCP().errorReason(error), { type: 'error' }).catch(reportError);

  const updateToolbarStatus = () => paintToolbarStatus(getActiveBranchIds().length);

  async function changeActiveBranches(ids) {
    const active = await setActiveBranchIds(ids);
    updateToolbarStatus();
    return active;
  }

  /** Avisa si las ramas activas están en idiomas distintos: la búsqueda léxica depende del idioma. */
  async function warnAboutMixedBranchLanguages(branchIds, branches) {
    if (branchIds.length < 2) return;
    const languages = await getBranchLanguages(branchIds, branches);
    if (languages.length < 2) return;
    await getDialogs().alert(t('rag_mixed_languages_warning', { languages: languages.map(formatBranchLanguage).join(', ') }), { type: 'info' });
  }

  async function warnAboutSmallContext() {
    const RagService = getRagService();
    const limit = RagService.getInsufficientRagContextLimit(getConfig().getActive());
    if (limit) await getDialogs().alert(t('rag_small_context_warning', { limit, min: RagService.RAG_MIN_CONTEXT_TOKENS }), { type: 'warning' });
  }

  /** Activa ramas y avisa de idiomas mezclados o de un contexto insuficiente para el RAG. */
  async function activateWithNotices(activeIds, activated, branches) {
    await warnAboutMixedBranchLanguages(activeIds, branches);
    if (activated) await warnAboutSmallContext();
  }

  const syncSaveButton = () => setSaveEnabled(canSaveBranch(readBranchFields()));

  /** Carga en el editor una rama, o lo deja vacío para una nueva. */
  function loadEditor(branch) {
    editor = editorFor(branch);
    paintEditor(editor);
    syncSaveButton();
  }

  async function renderListView() {
    const seq = ++renderSeq;
    showingServer = usesServer();
    paintSourcePicker(isConnected(), isServerMode(), getConfig().getActive().ragSource);
    const branches = await source().listBranches();
    if (seq !== renderSeq) return;
    cachedBranches = branches;
    pruneSelections(branches);
    paintView('list');
    paintBranchList(branches, getActiveBranchIds());
  }

  function openNewBranchView() {
    renderSeq += 1;
    paintView('detail');
    loadEditor(null);
    focusBranchName();
  }

  /** Abre la vista de detalle de una rama con sus datos y documentos. */
  async function openBranchDetail(branchId, ingestionResult) {
    const seq = ++renderSeq;
    const server = usesServer();
    const [branch, documents, imageStats] = await Promise.all([
      source().getBranch(branchId),
      source().listDocuments(branchId),
      server ? source().imageStats(branchId) : null
    ]);
    if (seq !== renderSeq) return;
    if (!branch) {
      await renderListView();
      return;
    }
    paintView('detail');
    loadEditor(branch);
    const imagesHtml = imageStats?.images > 0 ? imagesCardMarkup(imageStats, describeProfiles(), getConfig().getActive().activeProfile?.id) : '';
    paintWorkspace(branch.id, documents, ingestionResult, imagesHtml);
  }

  async function backToList() {
    if (hasPendingChanges(readBranchFields()) && !await getDialogs().confirm(t('confirm_rag_branch_unsaved_changes'))) return;
    await renderListView();
  }

  async function closeDialog() {
    if (hasPendingChanges(readBranchFields()) && !await getDialogs().confirm(t('confirm_rag_branch_unsaved_changes'))) return;
    $('rag-modal').close();
  }

  async function deleteDocument(branchId, documentId) {
    if (!await getDialogs().confirm(t('rag_delete_doc_confirm'))) return;
    if (!await source().deleteDocument(branchId, documentId)) return;
    await openBranchDetail(branchId);
  }

  /** Pregunta qué hacer con un archivo ya indexado en la rama: reemplazarlo u omitirlo. */
  async function askDuplicate({ fullPath }) {
    const { accepted, applyToAll } = await getDialogs().askDuplicate(t('rag_duplicate_prompt', { name: fullPath }), {
      title: t('rag_duplicate_title'),
      acceptText: t('rag_btn_replace'),
      cancelText: t('rag_btn_ignore'),
      checkbox: t('rag_duplicate_apply_all')
    });
    return { action: accepted ? 'replace' : 'ignore', applyToAll };
  }

  /** Indexa los archivos en la rama mostrando el progreso; solo hay una ingesta a la vez. */
  async function ingestFiles(files, branchId) {
    if (!files.length || currentIngestionController) return;
    const { MAX_DOCUMENT_SIZE } = ingestion();
    const oversized = files.filter(file => file.size > MAX_DOCUMENT_SIZE);
    if (oversized.length > 0) {
      await getDialogs().alert(t('err_file_too_large', { name: oversized.map(file => file.name).join(', '), max: formatBytes(MAX_DOCUMENT_SIZE) }), { type: 'error' });
    }
    const validFiles = files.filter(file => file.size <= MAX_DOCUMENT_SIZE);
    if (!validFiles.length) return;

    const paintProgress = createIngestionProgressView();
    const events = new Map();
    const abortController = new AbortController();
    currentIngestionController = abortController;
    try {
      const result = await ingestion().processDocumentQueue(source(), validFiles, branchId, event => {
        events.set(event.fileIndex, event);
        paintProgress(event, [...events.values()].slice(-12).reverse(), abortController.signal.aborted);
      }, { signal: abortController.signal, onDuplicateConflict: askDuplicate });
      if (activeView === 'detail' && editor.id === branchId) await openBranchDetail(branchId, result);
      else if (activeView === 'list') await renderListView();
    } finally {
      currentIngestionController = null;
    }
  }

  /** Lanza la descripción de las imágenes de la rama como agente del proyecto, que se sigue en el historial de Agentes. */
  async function launchImageDescription(button) {
    const feedback = $('rag-describe-feedback');
    const limits = describeLimits(Number($('rag-describe-min-side').value), Number($('rag-describe-max-mp').value), Number($('rag-describe-max').value));
    if (!limits) {
      showTimedStatus(feedback, t('rag_images_invalid_sizes', { max: ingestion().MAX_RAG_IMAGE_BYTES / KB }), 'error');
      return;
    }
    button.disabled = true;
    try {
      await source().describeImages(editor.id, { profile: $('rag-describe-profile').value, ...limits });
      showTimedStatus(feedback, t('rag_images_launched'), 'success');
    } catch (error) {
      button.disabled = false;
      showTimedStatus(feedback, getMCP().errorReason(error), 'error');
    }
  }

  function stopIngestion(button) {
    paintStopping(button);
    currentIngestionController?.abort();
  }

  async function saveOrUpdateBranch() {
    const fields = readBranchFields();
    if (!fields.name) {
      showBranchFeedback(t('rag_branch_name_empty'), 'error');
      focusBranchName();
      return;
    }
    setSaveEnabled(false);
    try {
      const creating = editor.creating;
      const branch = creating
        ? await source().createBranch(fields)
        : await source().updateBranch(editor.id, fields);
      paintView('detail');
      loadEditor(branch);
      if (creating) paintWorkspace(branch.id, [], null);
      updateToolbarStatus();
      showBranchFeedback(t(creating ? 'rag_branch_created' : 'rag_branch_updated', { name: branch.name }), 'success');
    } catch (error) {
      showBranchFeedback(getMCP().errorReason(error), 'error');
    } finally {
      syncSaveButton();
    }
  }

  async function deleteBranch(branchId) {
    if (!branchId || !await getDialogs().confirm(t('rag_delete_branch_confirm'))) return;
    await source().deleteBranch(branchId);
    await renderListView();
    updateToolbarStatus();
  }

  async function exportBranch(branchId, button) {
    if (!branchId) return;
    await withButtonProgress(button, async setText => {
      setText(t('rag_export_starting'));
      const { blob, filename } = await backup().exportBranchBlob(source(), branchId, {
        compress: true,
        onProgress: ({ current, total, percent }) => setText(t('rag_export_progress', { percent, current, total }))
      });
      Utils.downloadFile(blob, filename);
      setText(t('rag_export_done'));
      await new Promise(resolve => setTimeout(resolve, 1500));
    });
  }

  async function importBranchFile(file) {
    const branch = await withButtonProgress($('btn-rag-import-branch'), async setText => {
      setText(t('rag_import_decompressing'));
      let text;
      try {
        text = await backup().readBackupText(file);
      } catch (error) {
        if (error.name === 'RangeError' || error.code === 'ERR_STRING_TOO_LONG' || error.code === 'DECOMPRESSED_TOO_LARGE') throw new Error(t('rag_import_too_large'));
        throw error;
      }
      if (!text) throw new Error(t('rag_import_empty'));
      setText(t('rag_import_starting'));
      return backup().importBranch(source(), text, ({ current, total, percent }) => setText(t('rag_import_progress', { percent, current, total })));
    });
    await renderListView();
    updateToolbarStatus();
    await getDialogs().alert(t('notice_branch_restored', { name: branch.name }), { type: 'success' });
  }

  async function refresh() {
    if ($('rag-modal').open) {
      if (activeView === 'detail' && !editor.creating && editor.id) await openBranchDetail(editor.id);
      else if (activeView === 'detail' && editor.creating) $('rag-detail-title').textContent = t('rag_new_branch_title');
      else await renderListView();
    }
    updateToolbarStatus();
  }

  async function openModal() {
    paintView('list');
    renderListView().catch(reportError);
    $('rag-modal').showModal();
  }

  function bindListView() {
    $('btn-rag-new-branch').addEventListener('click', openNewBranchView);
    $('rag-source-select').addEventListener('change', event => {
      getConfig().updateRuntime({ ragSource: event.target.value });
    });
    const importInput = $('rag-import-input');
    $('btn-rag-import-branch').addEventListener('click', () => importInput.click());
    importInput.addEventListener('change', async () => {
      try {
        if (importInput.files[0]) await importBranchFile(importInput.files[0]);
      } catch (error) {
        await getDialogs().alert(t('notice_import_error', { err: error.message || error }), { type: 'error' });
      } finally {
        importInput.value = '';
      }
    });
    $('btn-rag-toggle-master').addEventListener('click', async () => {
      try {
        await changeActiveBranches([]);
      } catch (error) {
        await showActionError(error);
      }
    });
    $('btn-rag-activate-all').addEventListener('click', async () => {
      try {
        const branches = cachedBranches.length ? cachedBranches : await source().listBranches();
        const activeIds = await changeActiveBranches(branches.map(branch => branch.id));
        await activateWithNotices(activeIds, activeIds.length > 0, branches);
      } catch (error) {
        paintBranchList(cachedBranches, getActiveBranchIds());
        await showActionError(error);
      }
    });

    const list = $('rag-active-branch-list');
    list.addEventListener('change', async event => {
      const toggle = event.target.closest('[data-rag-toggle]');
      if (!toggle) return;
      const branchId = toggle.dataset.ragToggle;
      try {
        const activeIds = await changeActiveBranches(toggledBranchIds(branchId));
        await activateWithNotices(activeIds, activeIds.includes(branchId), cachedBranches);
      } catch (error) {
        paintBranchList(cachedBranches, getActiveBranchIds());
        await showActionError(error);
      }
    });
    list.addEventListener('click', event => {
      const openButton = event.target.closest('[data-rag-open]');
      if (openButton) {
        openBranchDetail(openButton.dataset.ragOpen).catch(showActionError);
        return;
      }
      const exportButton = event.target.closest('[data-rag-export]');
      if (exportButton) {
        exportBranch(exportButton.dataset.ragExport, exportButton)
          .catch(error => getDialogs().alert(t('notice_export_error', { err: error.message || error }), { type: 'error' }));
        return;
      }
      const deleteButton = event.target.closest('[data-rag-delete]');
      if (deleteButton) deleteBranch(deleteButton.dataset.ragDelete).catch(showActionError);
    });
  }

  /** Eventos del área de trabajo, que se vuelve a pintar: borrar documentos, detener la ingesta y añadir archivos. */
  function bindWorkspace() {
    const workspace = $('rag-manage-workspace');
    const dropzoneOf = event => event.target.closest('#rag-dropzone');
    workspace.addEventListener('click', event => {
      const deleteButton = event.target.closest('[data-delete-document]');
      if (deleteButton) deleteDocument(editor.id, deleteButton.dataset.deleteDocument).catch(showActionError);
      const stopButton = event.target.closest('[data-rag-stop-ingestion]');
      if (stopButton) stopIngestion(stopButton);
      const describeButton = event.target.closest('[data-rag-describe]');
      if (describeButton) launchImageDescription(describeButton).catch(reportError);
    });
    workspace.addEventListener('change', event => {
      if (event.target.id !== 'rag-file-input') return;
      ingestFiles(Array.from(event.target.files), dropzoneOf(event).dataset.branchId).catch(reportError);
      event.target.value = '';
    });
    workspace.addEventListener('dragover', event => {
      const dropzone = dropzoneOf(event);
      if (!dropzone) return;
      event.preventDefault();
      dropzone.classList.add('drag-over');
    });
    workspace.addEventListener('dragleave', event => dropzoneOf(event)?.classList.remove('drag-over'));
    workspace.addEventListener('drop', event => {
      const dropzone = dropzoneOf(event);
      if (!dropzone) return;
      event.preventDefault();
      dropzone.classList.remove('drag-over');
      ingestFiles(Array.from(event.dataTransfer.files), dropzone.dataset.branchId).catch(reportError);
    });
  }

  function bindDetailView() {
    $('btn-close-rag').addEventListener('click', closeDialog);
    $('btn-rag-back').addEventListener('click', () => backToList().catch(reportError));
    $('rag-modal').addEventListener('cancel', event => {
      if (!hasPendingChanges(readBranchFields())) return;
      event.preventDefault();
      closeDialog();
    });
    const handleSave = () => {
      if (canSaveBranch(readBranchFields())) saveOrUpdateBranch().catch(reportError);
    };
    $('btn-rag-save-branch').addEventListener('click', handleSave);
    for (const id of ['rag-branch-name-input', 'rag-branch-desc-input']) {
      $(id).addEventListener('input', syncSaveButton);
      $(id).addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        handleSave();
      });
    }
    $('rag-branch-lang-select').addEventListener('change', syncSaveButton);
    $('btn-rag-delete-branch').addEventListener('click', () => deleteBranch(editor.id).catch(showActionError));
    $('btn-rag-export-branch').addEventListener('click', () => exportBranch(editor.id, $('btn-rag-export-branch'))
      .catch(error => getDialogs().alert(t('notice_export_error', { err: error.message || error }), { type: 'error' })));
    bindWorkspace();
  }

  /** Sincroniza el panel y el botón de la barra al cambiar de base (modo servidor, conexión o selector). */
  function syncSource() {
    const nextServer = usesServer();
    if (nextServer !== showingServer) {
      showingServer = nextServer;
      cachedBranches = [];
      activeView = 'list';
      if (!$('rag-modal').open && nextServer && getActiveBranchIds().length > 0) {
        source().listBranches().then(pruneSelections).catch(reportError);
      }
    }
    refresh().catch(reportError);
  }

  /**
   * Conecta el diálogo de conocimiento; el marcado se inserta antes con ensureDialogMarkup.
   * `serverMode()` dice si la conversación se ejecuta en el servidor, donde el panel muestra la base del servidor.
   */
  function initRagUI({ serverMode }) {
    isServerMode = serverMode;
    showingServer = usesServer();
    $('btn-open-rag').addEventListener('click', () => openModal().catch(reportError));
    bindListView();
    bindDetailView();
    updateToolbarStatus();
    source().listBranches().then(pruneSelections).catch(reportError);
    getConfig().subscribe((next, prev) => {
      if (next?.ragSource !== prev?.ragSource) {
        syncSource();
        return;
      }
      const selectionChanged = JSON.stringify(next?.activeRagBranchIds) !== JSON.stringify(prev?.activeRagBranchIds)
        || JSON.stringify(next?.serverRagBranchIds) !== JSON.stringify(prev?.serverRagBranchIds);
      if (!selectionChanged) return;
      updateToolbarStatus();
      if ($('rag-modal').open && activeView === 'list') paintBranchList(cachedBranches, getActiveBranchIds());
    });
    getState().subscribe('mcp', (next, prev) => {
      if (next?.status !== prev?.status) syncSource();
    });
    getState().subscribe('sessions', (next, prev) => {
      if (next?.activeId !== prev?.activeId) syncSource();
    });
    I18n.onChange(() => refresh().catch(error => console.warn('[RagUI] Could not refresh after a language change:', error)));
  }

  return {
    initRagUI,
    syncSource,
    ensureDialogMarkup
  };
});
