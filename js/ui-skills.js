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

  function setLevelButtonsDisabled(pane, disabled) {
    pane.querySelectorAll('.skills-level-btn').forEach(btn => {
      btn.disabled = disabled;
    });
  }

  function buildCatalogCard(catalog, expanded) {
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

    const control = document.createElement('div');
    const label = document.createElement('span');
    label.className = 'skills-control-label';
    label.textContent = t('skills_model_view_title');
    control.append(label, group);
    header.append(info, control);
    card.appendChild(header);
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = catalog.skillCount === 1 ? t('skills_count_one') : t('skills_count_many', { count: catalog.skillCount });
    details.open = expanded;
    details.appendChild(summary);
    const cwd = activeCwd();
    details.addEventListener('toggle', async () => {
      if (!details.open || details.childElementCount > 1) return;
      try {
        const { entries } = await getMCP().manager.request('zerochat/skills/catalog', { catalog: catalog.id });
        if (!details.isConnected || cwd !== activeCwd()) return;
        details.replaceChildren(summary, ...entries.map(skill => buildSkillItem(skill, cwd)));
      } catch (error) {
        if (details.isConnected) showError(card, error);
      }
    });
    card.appendChild(details);
    return card;
  }

  function showError(element, error) {
    element.closest('#settings-skills').querySelector('#skills-feedback').textContent =
      t('skills_error', { error: error.message || String(error) });
  }

  function buildSkillItem(skill, cwd) {
    const item = document.createElement('div');
    item.className = 'skills-model-item';
    const name = document.createElement('strong');
    name.textContent = skill.name;
    const description = document.createElement('p');
    description.textContent = skill.description;
    const dialog = item.ownerDocument.getElementById('settings-dialog');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = t('skills_open');
    button.addEventListener('click', async () => {
      const request = (method, params) => {
        if (cwd !== activeCwd()) throw new Error(t('skills_project_changed'));
        return getMCP().manager.request(method, { path: skill.path, ...params });
      };
      let expected;
      try {
        await resolveDep('ChatTextView', './text-view.js').openTextInNewTab(async () => {
          const result = await request('zerochat/skills/read');
          if (typeof result.text !== 'string') throw new Error(t('skills_unviewable'));
          expected = result.sha256;
          return result.text;
        }, {
          title: skill.name + ' · ' + t('skills_shared'),
          loading: t('files_loading'),
          onSave: skill.writable ? async text => {
            try {
              expected = (await request('zerochat/skills/write', { text, expected })).sha256;
            } catch (error) {
              const key = resolveDep('ChatUIProjectPanel', './ui-project-panel.js').filesErrorKey(error);
              if (key !== 'files_error_conflict') throw error;
              throw Object.assign(new Error(t(key)), { conflict: true });
            }
            if (dialog.open && cwd === activeCwd()) await refresh(dialog);
          } : null
        });
      } catch (error) {
        if (item.isConnected) showError(item, error);
      }
    });
    item.append(name, description, button);
    return item;
  }

  function renderPanelData(dialog, data) {
    const pane = dialog.querySelector('#settings-skills');
    if (!pane) return;

    const offlineHint = pane.querySelector('#skills-offline-hint');
    const content = pane.querySelector('#skills-content');
    const readDisabledHint = pane.querySelector('#skills-read-disabled-hint');
    const title = pane.querySelector('#skills-project-title');
    const blockEstimate = pane.querySelector('#skills-block-estimate');
    const blockWarnings = pane.querySelector('#skills-block-warnings');
    const catalogsList = pane.querySelector('#skills-catalogs-list');
    const catalogsEmpty = pane.querySelector('#skills-catalogs-empty');
    const visibleCounter = pane.querySelector('#skills-visible-counter');
    const rawBlockPre = pane.querySelector('#skills-raw-block-pre');

    const connected = Boolean(activeCwd());
    offlineHint.hidden = connected;
    content.hidden = !connected || !data;
    if (!connected || !data) {
      catalogsList.replaceChildren();
      rawBlockPre.textContent = '';
      return;
    }

    readDisabledHint.hidden = isReadToolEnabled();


    title.textContent = t('skills_project_title', { name: Utils.projectName(activeCwd()) });
    const blockText = isReadToolEnabled() && typeof data.block === 'string' ? data.block : '';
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
    const expanded = new Set(Array.from(catalogsList.querySelectorAll('details[open]'),
      details => details.closest('.skills-catalog-card').dataset.catalogId));
    catalogsList.replaceChildren(...catalogs.map(catalog => buildCatalogCard(catalog, expanded.has(catalog.id))));

    const visibleSkills = Array.isArray(data.skills) ? data.skills : [];
    visibleCounter.textContent = t('skills_visible_count', { count: isReadToolEnabled() ? visibleSkills.length : 0 });

    rawBlockPre.textContent = blockText;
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
