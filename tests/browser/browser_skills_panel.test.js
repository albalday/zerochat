const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const { closeGlobalBrowser, withTestApp } = require('../helpers/browser-env.js');

describe('Browser UI - Panel de catálogos de skills', { concurrency: 1 }, () => {
  after(async () => {
    await closeGlobalBrowser();
  });

  async function openSkillsSection(page) {
    if (await page.locator('#sidebar-view-settings').isHidden()) await page.click('#btn-open-settings');
    await page.locator('#sidebar-settings-nav [data-section="skills"]').evaluate(item => item.click());
    await page.waitForFunction(() => document.getElementById('settings-dialog').open && document.getElementById('settings-skills').classList.contains('active'));
  }

  test('Browser UI - sin conexión muestra el aviso offline y oculta el contenido y Guardar', async () => {
    await withTestApp({ viewport: { width: 1280, height: 800 } }, async page => {
      page.setDefaultTimeout(5000);
      await openSkillsSection(page);
      assert.equal(await page.locator('#skills-offline-hint').isVisible(), true);
      assert.equal(await page.locator('#skills-content').isVisible(), false);
      assert.equal(await page.locator('#btn-save-settings').isHidden(), true);
    });
  });

  test('Browser UI - lista catálogos, cambia niveles por proyecto, estima tamaño y muestra qué ve el modelo', async () => {
    await withTestApp({ viewport: { width: 1280, height: 800 } }, async page => {
      page.setDefaultTimeout(5000);

      await page.evaluate(() => {
        const longDescription = `${'A'.repeat(170)} final`;
        let levels = {};
        window.__skillEnvPatches = [];

        const buildSkillsResponse = () => {
          const softwareLevel = levels.software || 'active';
          const generalLevel = levels.general || 'names';
          const opsLevel = levels.ops || 'hidden';

          const catalogs = [
            {
              id: 'general',
              displayName: 'General',
              description: '',
              orientation: 'general',
              source: null,
              level: generalLevel,
              defaultLevel: 'names',
              skillCount: 1,
              truncated: false,
              effectiveMode: generalLevel
            },
            {
              id: 'software',
              displayName: 'Software Craft',
              description: 'Skills de desarrollo <img src=x onerror=window.__xss=1>',
              orientation: 'software',
              source: null,
              level: softwareLevel,
              defaultLevel: 'active',
              skillCount: 2,
              truncated: false,
              effectiveMode: softwareLevel === 'active' ? 'names' : softwareLevel
            },
            {
              id: 'ops',
              displayName: 'ops',
              description: 'Operaciones',
              orientation: 'agent',
              source: null,
              level: opsLevel,
              defaultLevel: 'hidden',
              skillCount: 3,
              truncated: true,
              effectiveMode: opsLevel
            }
          ];

          const allSkills = [
            { name: 'note-taking', label: 'note-taking', description: 'Quick notes', blockDescription: 'Quick notes', path: '/home/u/zerochat/skills/note-taking/SKILL.md', catalog: 'general', mode: generalLevel },
            { name: 'code-review', label: 'code-review [software/cr]', description: 'Code review checklist', blockDescription: 'Code review checklist', path: '/home/u/zerochat/skills/software/cr/SKILL.md', catalog: 'software', mode: catalogs[1].effectiveMode },
            { name: 'deploy-check', label: 'deploy-check', description: `Deploy ${longDescription} <script>alert(1)</script>`, blockDescription: `Deploy ${'A'.repeat(152)}…`, path: '/home/u/zerochat/skills/ops/deploy-check/SKILL.md', catalog: 'ops', mode: opsLevel }
          ];
          const skills = allSkills.filter(skill => {
            const cat = catalogs.find(item => item.id === skill.catalog);
            return cat && cat.level !== 'hidden';
          });
          const block = skills.length
            ? `*Available skills:* Base path: /home/u/zerochat/skills\n${skills.map(s => `- ${s.name}`).join('\n')}`
            : '';

          return {
            skills,
            catalogs,
            projectType: 'software',
            truncated: softwareLevel === 'active',
            catalogsTruncated: false,
            block
          };
        };

        const client = {
          async listTools() {
            return [{ name: 'read_file', description: 'Read file', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }];
          },
          async request(method, params) {
            if (method === 'zerochat/skills/list') return buildSkillsResponse();
            if (method === 'zerochat/skills/catalog') {
              const writable = params.catalog === 'software';
              const name = writable ? 'code-review' : 'deploy-check';
              return { entries: [{ name, description: name, path: '/skills/' + params.catalog + '/' + name + '/SKILL.md', writable }] };
            }
            if (method === 'zerochat/skills/write') {
              window.__savedSkill = params;
              return { sha256: 'def' };
            }
            if (method === 'zerochat/skills/read') return { text: '# Deploy', sha256: 'abc' };
            if (method === 'zerochat/project/environment/set') {
              window.__skillEnvPatches.push(params);
              if (params.skillCatalogLevels !== undefined) levels = { ...params.skillCatalogLevels };
              const next = buildSkillsResponse();
              return {
                projectEnvironment: {
                  systemDataPrompt: null,
                  enabledTools: {},
                  mcpServers: [],
                  browserConfig: null,
                  serverRagBranchIds: [],
                  skillCatalogLevels: { ...levels },
                  saved: true,
                  updatedAt: Date.now()
                },
                skills: next
              };
            }
            return {};
          }
        };
        window.ChatMCP.manager.client = client;
        const provider = new window.ChatMCP.McpToolProvider(client, { id: 'mcp_proxy', name: 'ZeroChat' });
        return provider.discoverTools().then(tools => {
          window.ChatAgentCore.registry.registerProvider(provider);
          window.ChatState.set('mcp', { status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/workspace', noProjectDir: '/home/u/zerochat/general' }, tools });
        });
      });

      await openSkillsSection(page);
      await page.waitForFunction(() => document.querySelectorAll('#skills-catalogs-list .skills-catalog-card').length === 3);

      assert.equal(await page.locator('#settings-project-badge').textContent(), 'Proyecto: workspace');
      assert.equal(await page.locator('#skills-project-title').textContent(), 'Skills del proyecto «workspace»');
      assert.equal(await page.locator('#skills-read-disabled-hint').isHidden(), true);
      assert.match(await page.locator('#skills-block-estimate').textContent(), /\/ 8[.,]?000 car\. \(~\d+ tok\)/);
      assert.match(await page.locator('#skills-block-warnings').textContent(), /solo nombres/);
      assert.match(await page.locator('#skills-block-warnings').textContent(), /se recortó/);

      // Seguridad XSS: descripciones con HTML quedan como texto literal.
      assert.equal(await page.evaluate(() => window.__xss === undefined && document.querySelector('#settings-skills img') === null), true);

      // Botón activo inicial del selector de 3 estados y recuento de skills.
      assert.equal(await page.locator('.skills-catalog-card[data-catalog-id="software"] .skills-level-btn[data-level="active"]').getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('.skills-catalog-card[data-catalog-id="general"] .skills-level-btn[data-level="names"]').getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('.skills-catalog-card[data-catalog-id="ops"] .skills-level-btn[data-level="hidden"]').getAttribute('aria-pressed'), 'true');

      // Cambiar 'ops' a 'active' y 'general' a 'hidden' guarda inmediatamente sin ensuciar el formulario.
      await page.click('.skills-catalog-card[data-catalog-id="ops"] .skills-level-btn[data-level="active"]');
      await page.waitForFunction(() => document.querySelector('.skills-catalog-card[data-catalog-id="ops"] .skills-level-btn[data-level="active"]')?.getAttribute('aria-pressed') === 'true');
      assert.equal(await page.$eval('#settings-dialog', dialog => dialog.dataset.settingsDirty), 'false');

      await page.click('.skills-catalog-card[data-catalog-id="general"] .skills-level-btn[data-level="hidden"]');
      await page.waitForFunction(() => document.querySelector('.skills-catalog-card[data-catalog-id="general"] .skills-level-btn[data-level="hidden"]')?.getAttribute('aria-pressed') === 'true');

      assert.deepEqual(
        await page.evaluate(() => window.__skillEnvPatches),
        [
          { skillCatalogLevels: { ops: 'active' } },
          { skillCatalogLevels: { ops: 'active', general: 'hidden' } }
        ]
      );

      await page.click('#skills-preview-card summary');
      assert.equal(await page.locator('#skills-visible-counter').textContent(), '2 en prompt');
      assert.match(await page.locator('#skills-raw-block-pre').textContent(), /\*Available skills:\*/);

      // Volver 'ops' a su nivel predeterminado ('hidden') elimina la sobreescritura.
      await page.click('.skills-catalog-card[data-catalog-id="ops"] .skills-level-btn[data-level="hidden"]');
      await page.waitForFunction(() => document.querySelector('#skills-visible-counter').textContent === '1 en prompt');
      assert.deepEqual(
        await page.evaluate(() => window.__skillEnvPatches.at(-1)),
        { skillCatalogLevels: { general: 'hidden' } }
      );

      const hidden = page.locator('.skills-catalog-card[data-catalog-id="ops"]');
      await hidden.locator('summary').click();
      const [viewer] = await Promise.all([page.waitForEvent('popup'), hidden.getByRole('button', { name: 'Abrir SKILL.md' }).click()]);
      await viewer.locator('#tv-content').waitFor();
      assert.equal(await viewer.locator('#tv-content').textContent(), '# Deploy');
      assert.equal(await viewer.locator('#tv-edit').count(), 0);
      await viewer.close();

      const software = page.locator('.skills-catalog-card[data-catalog-id="software"]');
      await software.locator('summary').click();
      const [editor] = await Promise.all([page.waitForEvent('popup'), software.getByRole('button', { name: 'Abrir SKILL.md' }).click()]);
      await editor.click('#tv-edit');
      await editor.fill('textarea', '# Review');
      await editor.click('#tv-save');
      await editor.waitForFunction(() => document.getElementById('tv-content').textContent === '# Review');
      assert.deepEqual(await page.evaluate(() => window.__savedSkill), {
        path: '/skills/software/code-review/SKILL.md', text: '# Review', expected: 'abc'
      });
      await editor.close();

      // Aviso cuando read_file está desactivada + cambio de idioma a inglés.
      await page.evaluate(() => {
        const cfg = window.ChatConfig.getActive();
        window.ChatConfig.updateRuntime({ enabledTools: { ...cfg.enabledTools, read_file: false }, language: 'en' });
        window.ChatUISettings.applyLanguage({
          langButtons: document.querySelectorAll('.btn-lang-toggle'),
          sidebarSettingsProjectLabel: document.getElementById('sidebar-settings-project-label'),
          settingsProjectBadge: document.getElementById('settings-project-badge'),
          mcpDirectoryRulesProject: document.getElementById('mcp-directory-rules-project'),
          settingsDialog: document.getElementById('settings-dialog')
        }, 'en');
      });
      await page.waitForFunction(() => document.getElementById('skills-project-title').textContent.includes('Skills for project'));
      assert.equal(await page.locator('#skills-read-disabled-hint').isVisible(), true);
      assert.equal(await page.locator('.skills-catalog-card[data-catalog-id="software"] .skills-level-btn[data-level="active"]').textContent(), 'Names and descriptions');

      // F-04: supervisar una conversación de otro proyecto no dispara un falso aviso de read_file desactivada.
      await page.evaluate(() => {
        const cfg = window.ChatConfig.getActive();
        window.ChatConfig.updateRuntime({ enabledTools: { ...cfg.enabledTools, read_file: true } });
        window.ChatState.set('sessions', current => ({
          ...current,
          activeId: 'agent_other',
          list: [...current.list, { id: 'agent_other', title: 'Agente', agent: 'demo', project: '/otro-proyecto', updatedAt: Date.now() }]
        }));
      });
      await openSkillsSection(page);
      await page.waitForFunction(() => document.getElementById('skills-read-disabled-hint').hidden === true);

      // F-03: cambiar a otro proyecto cuya lectura falla limpia los catálogos del proyecto anterior y un guardado lento del viejo no pisa al nuevo.
      await page.evaluate(() => {
        let resolveStaleSave;
        window.__staleSave = new Promise(resolve => { resolveStaleSave = resolve; });
        window.__finishStaleSave = () => resolveStaleSave({
          projectEnvironment: {
            systemDataPrompt: null,
            enabledTools: {},
            mcpServers: [],
            browserConfig: null,
            serverRagBranchIds: [],
            skillCatalogLevels: { software: 'hidden' },
            saved: true,
            updatedAt: Date.now()
          },
          skills: { skills: [], catalogs: [], projectType: 'software', truncated: false, catalogsTruncated: false, block: '' }
        });
        window.ChatMCP.manager.client = {
          async request(method) {
            if (method === 'zerochat/project/environment/set') return window.__staleSave;
            if (method === 'zerochat/skills/list') throw new Error('boom');
            return {};
          }
        };
      });
      await page.click('.skills-catalog-card[data-catalog-id="software"] .skills-level-btn[data-level="hidden"]');
      await page.evaluate(() => {
        window.ChatState.set('mcp', { status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/workspace-b', noProjectDir: '/home/u/zerochat/general' } });
      });
      await page.waitForFunction(() => document.getElementById('skills-feedback').textContent.includes('boom'));
      assert.equal(await page.locator('#skills-content').isHidden(), true);
      assert.equal(await page.locator('#skills-catalogs-list .skills-catalog-card').count(), 0);
      await page.evaluate(async () => {
        window.__finishStaleSave();
        await window.__staleSave;
      });
      assert.notEqual(await page.evaluate(() => window.ChatConfig.getActive().skillCatalogLevels.software), 'hidden');
    });
  });
});
