/**
 * Panel de catálogos de skills por proyecto (Ajustes > Skills): muestra los catálogos descubiertos con
 * su recuento, permite elegir su nivel de visibilidad (`active`, `names`, `hidden`) en el proyecto activo,
 * estima el tamaño del bloque en el prompt y detalla qué skills ve el modelo.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./defaults.js'));
  } else {
    root.ChatUISkills = factory(root.ChatUtils, root.ChatI18n, root.ChatDefaults);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Defaults) {
  'use strict';

  const { resolveDep } = Utils;
  const { t } = I18n;

  const getState = () => resolveDep('ChatState', './state.js');
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const getAgentCore = () => resolveDep('ChatAgentCore', './agent-core.js');
  const getProjectContext = () => resolveDep('ChatProjectContext', './project-context.js');
  const getContextManager = () => resolveDep('ChatContextManager', './context-manager.js');

  const PROJECT_TYPE_KEYS = {
    general: 'skills_project_type_general',
    software: 'skills_project_type_software',
    agent: 'skills_project_type_agent'
  };

  const ORIENTATION_KEYS = {
    general: 'skills_orientation_general',
    software: 'skills_orientation_software',
    agent: 'skills_orientation_agent'
  };

  const LEVEL_LABEL_KEYS = {
    active: 'skills_level_active',
    names: 'skills_level_names',
    hidden: 'skills_level_hidden'
  };

  const listeners = Utils.createListenerGroup();
  let lastData = null;
  let lastCwd = '';
  let refreshSequence = 0;
  let saving = false;

  function activeCwd() {
    const mcp = getState().get('mcp');
    return mcp.status === 'connected' ? String(mcp.serverInfo?.cwd || '').trim() : '';
  }

  const isReadToolEnabled = () => getAgentCore().isToolEnabled(getConfig().getActive().enabledTools, 'read_file', true);

  function createBadge(text, className = 'skills-meta-badge') {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = text;
    return span;
  }

  function setLevelButtonsDisabled(pane, disabled) {
    pane.querySelectorAll('.skills-level-btn').forEach(btn => {
      btn.disabled = disabled;
    });
  }

  function buildCatalogCard(catalog) {
    const card = document.createElement('div');
    card.className = 'skills-catalog-card';
    card.dataset.catalogId = catalog.id;

    const header = document.createElement('div');
    header.className = 'skills-catalog-header';

    const info = document.createElement('div');
    info.className = 'skills-catalog-info';

    const titleRow = document.createElement('div');
    titleRow.className = 'skills-catalog-title-row';

    const title = document.createElement('strong');
    title.className = 'skills-catalog-name';
    title.textContent = catalog.displayName || catalog.id;
    titleRow.appendChild(title);

    if (catalog.displayName && catalog.displayName !== catalog.id) {
      titleRow.appendChild(createBadge(catalog.id, 'skills-meta-badge skills-meta-id'));
    }

    const countText = catalog.skillCount === 1
      ? t('skills_count_one')
      : t('skills_count_many', { count: catalog.skillCount || 0 });
    titleRow.appendChild(createBadge(countText));

    if (catalog.orientation && ORIENTATION_KEYS[catalog.orientation]) {
      titleRow.appendChild(createBadge(t(ORIENTATION_KEYS[catalog.orientation])));
    }

    info.appendChild(titleRow);

    if (catalog.description) {
      const desc = document.createElement('p');
      desc.className = 'toggle-card-desc skills-catalog-desc';
      desc.textContent = catalog.description;
      info.appendChild(desc);
    }

    const notes = [];
    if (catalog.level === 'active' && catalog.effectiveMode === 'names') {
      notes.push(t('skills_effective_demoted'));
    }
    if (catalog.defaultLevel && catalog.level !== catalog.defaultLevel && LEVEL_LABEL_KEYS[catalog.defaultLevel]) {
      notes.push(t('skills_custom_default', { level: t(LEVEL_LABEL_KEYS[catalog.defaultLevel]) }));
    }
    if (catalog.truncated) {
      notes.push(t('skills_catalog_truncated'));
    }
    if (notes.length > 0) {
      const metaNote = document.createElement('p');
      metaNote.className = 'label-hint skills-catalog-note';
      metaNote.textContent = notes.join(' · ');
      info.appendChild(metaNote);
    }

    const group = document.createElement('div');
    group.className = 'skills-level-group';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', t('skills_level_group_aria', { name: catalog.displayName || catalog.id }));

    for (const level of Defaults.SKILL_CATALOG_LEVELS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `skills-level-btn${catalog.level === level ? ' is-active' : ''}`;
      btn.dataset.catalogId = catalog.id;
      btn.dataset.level = level;
      btn.dataset.defaultLevel = catalog.defaultLevel || '';
      btn.setAttribute('aria-pressed', String(catalog.level === level));
      btn.disabled = saving;
      btn.textContent = t(LEVEL_LABEL_KEYS[level]);
      group.appendChild(btn);
    }

    header.append(info, group);
    card.appendChild(header);
    return card;
  }

  function buildSkillItem(skill) {
    const item = document.createElement('div');
    item.className = 'skills-model-item';

    const top = document.createElement('div');
    top.className = 'skills-model-item-header';

    const name = document.createElement('strong');
    name.className = 'skills-model-item-name';
    name.textContent = skill.label || skill.name;
    top.appendChild(name);

    top.appendChild(createBadge(skill.catalog));
    const isNamesOnly = skill.mode === 'names';
    top.appendChild(createBadge(
      t(isNamesOnly ? 'skills_skill_mode_names' : 'skills_skill_mode_active'),
      `skills-meta-badge ${isNamesOnly ? 'skills-mode-names' : 'skills-mode-active'}`
    ));

    const body = document.createElement('p');
    body.className = 'toggle-card-desc skills-model-item-desc';
    body.textContent = isNamesOnly
      ? t('skills_skill_names_only_hint')
      : (skill.blockDescription ?? skill.description ?? '');

    item.append(top, body);

    if (skill.path) {
      const pathEl = document.createElement('div');
      pathEl.className = 'label-hint skills-model-item-path';
      pathEl.textContent = skill.path;
      item.appendChild(pathEl);
    }
    return item;
  }

  function renderPanelData(dialog, data) {
    const pane = dialog.querySelector('#settings-skills');
    if (!pane) return;

    const offlineHint = pane.querySelector('#skills-offline-hint');
    const content = pane.querySelector('#skills-content');
    const readDisabledHint = pane.querySelector('#skills-read-disabled-hint');
    const projectTypeBadge = pane.querySelector('#skills-project-type-badge');
    const blockEstimate = pane.querySelector('#skills-block-estimate');
    const blockWarnings = pane.querySelector('#skills-block-warnings');
    const catalogsList = pane.querySelector('#skills-catalogs-list');
    const catalogsEmpty = pane.querySelector('#skills-catalogs-empty');
    const visibleCounter = pane.querySelector('#skills-visible-counter');
    const modelList = pane.querySelector('#skills-model-list');
    const modelEmpty = pane.querySelector('#skills-model-empty');
    const rawBlockDetails = pane.querySelector('#skills-raw-block-details');
    const rawBlockPre = pane.querySelector('#skills-raw-block-pre');

    const connected = Boolean(activeCwd());
    offlineHint.hidden = connected;
    content.hidden = !connected || !data;
    if (!connected || !data) {
      catalogsList.replaceChildren();
      modelList.replaceChildren();
      rawBlockPre.textContent = '';
      rawBlockDetails.hidden = true;
      return;
    }

    readDisabledHint.hidden = isReadToolEnabled();

    const typeKey = PROJECT_TYPE_KEYS[data.projectType] || 'skills_project_type_general';
    projectTypeBadge.textContent = t(typeKey);

    const blockText = typeof data.block === 'string' ? data.block : '';
    const blockChars = blockText.length;
    const blockTokens = blockText ? getContextManager().estimateTextTokens(blockText) : 0;
    blockEstimate.textContent = t('skills_block_estimate', {
      chars: blockChars.toLocaleString(I18n.getLanguage()),
      maxChars: Defaults.MAX_SKILLS_BLOCK_CHARS.toLocaleString(I18n.getLanguage()),
      tokens: blockTokens.toLocaleString(I18n.getLanguage())
    });

    const catalogs = Array.isArray(data.catalogs) ? data.catalogs : [];
    const warnings = [];
    if (data.catalogsTruncated) warnings.push(t('skills_catalogs_truncated'));
    if (catalogs.some(cat => cat.level === 'active' && cat.effectiveMode === 'names')) {
      warnings.push(t('skills_block_demoted'));
    }
    if (data.truncated) {
      warnings.push(t('skills_block_truncated', {
        maxChars: Defaults.MAX_SKILLS_BLOCK_CHARS.toLocaleString(I18n.getLanguage())
      }));
    }
    blockWarnings.textContent = warnings.join(' ');
    blockWarnings.hidden = warnings.length === 0;

    catalogsEmpty.hidden = catalogs.length > 0;
    catalogsList.replaceChildren(...catalogs.map(buildCatalogCard));

    const visibleSkills = Array.isArray(data.skills) ? data.skills : [];
    visibleCounter.textContent = t('skills_visible_count', { count: visibleSkills.length });
    modelEmpty.hidden = visibleSkills.length > 0;
    modelList.replaceChildren(...visibleSkills.map(buildSkillItem));

    rawBlockPre.textContent = blockText;
    rawBlockDetails.hidden = blockText.length === 0;
  }

  async function fetchCurrentSkills(cwd) {
    if (isReadToolEnabled()) {
      const data = await getProjectContext().refreshSkills();
      if (data) return data;
    }
    const mcp = getMCP().manager;
    return mcp.takeSkills(cwd) || mcp.request('zerochat/skills/list', {});
  }

  async function refresh(dialog) {
    const pane = dialog?.querySelector('#settings-skills');
    if (!pane) return;
    const sequence = ++refreshSequence;
    const feedback = pane.querySelector('#skills-feedback');
    const cwd = activeCwd();
    feedback.textContent = '';

    if (!cwd) {
      lastData = null;
      lastCwd = '';
      renderPanelData(dialog, null);
      return;
    }

    if (lastCwd && lastCwd !== cwd) {
      lastData = null;
      lastCwd = '';
      renderPanelData(dialog, null);
    } else if (lastData && lastCwd === cwd) {
      renderPanelData(dialog, lastData);
    }

    try {
      const data = await fetchCurrentSkills(cwd);
      if (sequence !== refreshSequence || activeCwd() !== cwd) return;
      lastData = data;
      lastCwd = cwd;
      renderPanelData(dialog, data);
    } catch (error) {
      if (sequence !== refreshSequence || activeCwd() !== cwd) return;
      feedback.textContent = t('skills_error', { error: error?.message || String(error) });
    }
  }

  async function updateCatalogLevel(dialog, pane, catalogId, level, defaultLevel) {
    if (saving || !Defaults.SKILL_CATALOG_LEVELS.includes(level)) return;
    const currentCatalog = lastData?.catalogs?.find(cat => cat.id === catalogId);
    if (!currentCatalog || currentCatalog.level === level) return;

    const cwd = activeCwd();
    if (!cwd) return;

    const feedback = pane.querySelector('#skills-feedback');
    feedback.textContent = '';
    const currentLevels = getConfig().getActive().skillCatalogLevels || {};
    const nextLevels = { ...currentLevels };
    if (defaultLevel && level === defaultLevel) delete nextLevels[catalogId];
    else nextLevels[catalogId] = level;

    const sequence = ++refreshSequence;
    saving = true;
    setLevelButtonsDisabled(pane, true);
    try {
      const env = await getMCP().manager.saveProjectEnvironment({ skillCatalogLevels: nextLevels });
      if (activeCwd() !== cwd) return;
      getConfig().updateRuntime({ skillCatalogLevels: env.skillCatalogLevels });
      const data = await fetchCurrentSkills(cwd);
      if (sequence !== refreshSequence || activeCwd() !== cwd) return;
      if (data) {
        lastData = data;
        lastCwd = cwd;
      }
      renderPanelData(dialog, lastData);
    } catch (error) {
      if (sequence !== refreshSequence || activeCwd() !== cwd) return;
      feedback.textContent = t('skills_save_error', { error: error?.message || String(error) });
    } finally {
      saving = false;
      setLevelButtonsDisabled(pane, false);
    }
  }

  function render(dialog) {
    if (lastData && lastCwd === activeCwd()) renderPanelData(dialog, lastData);
  }

  function mount(dialog) {
    listeners.dispose();
    const pane = dialog?.querySelector('#settings-skills');
    if (!pane) return;
    listeners.listen(pane, 'click', event => {
      const btn = event.target.closest('.skills-level-btn');
      if (!btn || !pane.contains(btn)) return;
      const { catalogId, level, defaultLevel } = btn.dataset;
      if (catalogId && level) {
        updateCatalogLevel(dialog, pane, catalogId, level, defaultLevel);
      }
    });
  }

  return { mount, refresh, render };
});
