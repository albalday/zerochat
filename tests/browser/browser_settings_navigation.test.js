const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const { closeGlobalBrowser, appPage } = require('../helpers/browser-env.js');

describe('Browser UI - Navegación de Configuración Móvil y Sidebar', { concurrency: 1 }, () => {
  after(closeGlobalBrowser);

  /**
   * Abre los ajustes desde la barra lateral en la sección indicada. Con el diálogo modal abierto la
   * barra queda detrás, así que el clic se envía al elemento como en el resto de esta suite.
   */
  async function openSettings(page, section) {
    if (await page.locator('#sidebar-view-settings').isHidden()) await page.click('#btn-open-settings');
    await page.locator(`#sidebar-settings-nav [data-section="${section}"]`).evaluate(item => item.click());
    await page.waitForFunction(id => document.getElementById('settings-dialog').open && document.getElementById(`settings-${id}`).classList.contains('active'), section);
  }

  test('Browser UI - la sección MCP se aplica al momento: sin Guardar ni cambios pendientes', appPage({ viewport: { width: 1280, height: 800 } }, async page => {
      page.setDefaultTimeout(5000);
      await openSettings(page, 'mcp');
      assert.equal(await page.locator('#btn-save-settings').isHidden(), true);
      // Un interruptor real de herramienta MCP dentro de la sección.
      await page.evaluate(() => window.ChatUIMcp.renderToolsList(document.getElementById('mcp-tools-container'), [
        { name: 'mcp_demo_read', description: 'Lee', inputSchema: { type: 'object', properties: {} }, metadata: { mcpServerName: 'demo', originalName: 'read' } }
      ], window.ChatConfig.getActive().enabledTools));
      await page.locator('#mcp-tools-container .mcp-tool-card input[type="checkbox"]').first().evaluate(input => input.click());
      assert.equal(await page.$eval('#settings-dialog', dialog => dialog.dataset.settingsDirty), 'false');
      await page.click('#btn-close-settings');
      await page.waitForFunction(() => !document.getElementById('settings-dialog').open);
      assert.equal(await page.evaluate(() => document.getElementById('notice-dialog').open), false, 'Cerrar no pide confirmación');

      await openSettings(page, 'instructions');
      assert.equal(await page.locator('#btn-save-settings').isHidden(), true);
      await openSettings(page, 'permissions');
      await page.fill('#mcp-directory-rules', 'R:/workspace/**');
      await openSettings(page, 'mcp');
      assert.equal(await page.locator('#btn-save-settings').isVisible(), true, 'Con cambios de otra sección se puede guardar desde MCP');
  }));

  test('Browser UI - Instrucciones globales abre, guarda y restablece desde el editor', appPage({ viewport: { width: 1280, height: 800 } }, async page => {
      page.setDefaultTimeout(5000);
      await openSettings(page, 'instructions');
      const pane = page.locator('#settings-instructions');
      const format = pane.locator('[data-instruction="format"]');
      const open = format.locator('[data-open-instruction]');
      const reset = format.locator('#btn-reset-format-instructions');
      assert.equal(await pane.locator('[data-instruction]').count(), 3);
      assert.equal(await page.locator('.sidebar-settings-project-group [data-section="instructions"]').count(), 0);
      assert.equal(await page.locator('#settings-project-badge').isHidden(), true);
      assert.equal(await pane.locator('#instructions-offline-hint').isVisible(), true);
      assert.equal(await open.isDisabled(), true);

      await page.evaluate(() => {
        const defaults = window.ChatDefaults.CONFIG_DEFAULTS.instructions;
        window.ChatMCP.manager.client = {
          async request(method, params) {
            if (method === 'zerochat/instructions/read' && params.id === 'format') {
              return { text: defaults.format, sha256: 'default' };
            }
            if (method === 'zerochat/instructions/write' && params.id === 'format') {
              if (params.reset && params.expected === 'custom') return { sha256: 'default', instructions: defaults };
              if (params.expected === 'default') {
                return { sha256: 'custom', instructions: { ...defaults, format: params.text, formatCustomized: true, formatSha256: 'custom' } };
              }
            }
            throw new Error(`Unexpected request: ${method}`);
          }
        };
        window.ChatState.set('mcp', { status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/workspace' } });
      });
      const [editor] = await Promise.all([page.waitForEvent('popup'), open.click()]);
      await editor.click('#tv-edit');
      await editor.fill('textarea', 'Mi formato');
      await editor.click('#tv-save');
      await editor.waitForFunction(() => document.getElementById('tv-content').textContent === 'Mi formato');
      await editor.close();
      assert.equal(await page.evaluate(() => window.ChatStorage.loadInstructions().format), 'Mi formato');
      assert.match(await format.locator('.instruction-status').textContent(), /Personalizado/);
      assert.equal(await page.locator('#btn-save-settings').isHidden(), true);

      await reset.click();
      await reset.waitFor({ state: 'hidden' });
      assert.match(await format.locator('.instruction-status').textContent(), /Predeterminado/);
      assert.equal(await page.evaluate(() => window.ChatStorage.loadInstructions().formatCustomized), false);
  }));

  test('Browser UI - guardar aplica reglas y política MCP, y una regla inválida muestra el error', appPage({ viewport: { width: 1280, height: 800 } }, async page => {
      page.setDefaultTimeout(5000);
      await page.evaluate(() => {
        const client = {
          async request(method, params) {
            if (method === 'zerochat/security/update') {
              if (params.directoryRules?.some(r => {
                const m = /^([RWX]+):/.exec(r);
                return !m || new Set(m[1]).size !== m[1].length;
              })) {
                throw new Error('Invalid directory rule. Use R, W, X followed by :path.');
              }
              const currentRules = params.directoryRules !== undefined ? params.directoryRules : window.ChatToolSecurity.manager.getDirectoryRules();
              const currentAllowAll = params.allowAll !== undefined ? params.allowAll : window.ChatToolSecurity.manager.getAllowAll();
              return { policies: {
                directoryRules: currentRules,
                defaultDirectoryRules: ['RWX:/workspace/**', 'RWX:/tmp/**'],
                allowAll: currentAllowAll
              }};
            }
            return {};
          }
        };
        window.ChatToolSecurity.manager.setMcpClient(client);
        window.ChatState.set('mcp', { status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/workspace' } });
        window.ChatToolSecurity.manager.applyPolicies({
          directoryRules: ['RWX:/workspace/**', 'RWX:/tmp/**'],
          defaultDirectoryRules: ['RWX:/workspace/**', 'RWX:/tmp/**']
        });
      });
      await openSettings(page, 'tools');
      await page.locator('.switch:has([data-tool-id="search_web"])').click();
      assert.notEqual(await page.evaluate(() => window.ChatConfig.getActive().enabledTools.search_web), false, 'El interruptor espera a Guardar');

      await openSettings(page, 'permissions');
      assert.equal(await page.isChecked('#mcp-allow-all'), false);
      assert.equal(await page.inputValue('#mcp-directory-rules'), 'RWX:/workspace/**\nRWX:/tmp/**', 'El campo arranca con la regla editable del proyecto');
      assert.equal(await page.locator('#btn-reset-directory-rules').isHidden(), true, 'El botón de restablecer se oculta cuando ya coincide con los predeterminados');
      await page.fill('#mcp-directory-rules', 'R:/workspace/**\nW:/tmp\n\n');
      assert.equal(await page.locator('#btn-reset-directory-rules').isVisible(), true, 'El botón de restablecer aparece al apartarse de los predeterminados');
      await page.locator('.switch:has(#mcp-allow-all)').click();
      await openSettings(page, 'instructions');
      await page.click('#btn-save-settings');
      await page.waitForFunction(() => !document.getElementById('settings-dialog').open);
      assert.deepEqual(await page.evaluate(() => ({
        rules: window.ChatToolSecurity.manager.getDirectoryRules(),
        allowAll: window.ChatToolSecurity.manager.getAllowAll(),
        searchWeb: window.ChatConfig.getActive().enabledTools.search_web
      })), { rules: ['R:/workspace/**', 'W:/tmp'], allowAll: true, searchWeb: false });

      await openSettings(page, 'permissions');
      assert.equal(await page.locator('#mcp-directory-rules-project').isVisible(), true);
      assert.equal(await page.textContent('#mcp-directory-rules-project'), 'Proyecto: workspace');
      assert.equal(await page.textContent('#sidebar-settings-project-label'), 'Proyecto: workspace');
      assert.equal(await page.textContent('#settings-project-badge'), 'Proyecto: workspace');
      assert.equal(await page.getAttribute('#mcp-directory-rules-project', 'title'), '/workspace');
      assert.equal(await page.inputValue('#mcp-directory-rules'), 'R:/workspace/**\nW:/tmp', 'El campo muestra las reglas guardadas editables');
      assert.equal(await page.locator('#btn-reset-directory-rules').isVisible(), true);
      await page.click('#btn-reset-directory-rules');
      assert.equal(await page.inputValue('#mcp-directory-rules'), 'RWX:/workspace/**\nRWX:/tmp/**');
      assert.equal(await page.locator('#btn-reset-directory-rules').isHidden(), true);
      assert.equal(await page.$eval('#settings-dialog', dialog => dialog.dataset.settingsDirty), 'true');
      assert.deepEqual(await page.evaluate(() => window.ChatToolSecurity.manager.getDirectoryRules()), ['R:/workspace/**', 'W:/tmp'], 'Restablecer rellena el campo sin guardar hasta pulsar Guardar');
      await page.click('#btn-save-settings');
      await page.waitForFunction(() => !document.getElementById('settings-dialog').open);
      assert.deepEqual(await page.evaluate(() => window.ChatToolSecurity.manager.getDirectoryRules()), ['RWX:/workspace/**', 'RWX:/tmp/**']);
      await openSettings(page, 'permissions');
      assert.equal(await page.locator('#btn-reset-directory-rules').isHidden(), true);

      assert.deepEqual(
        await page.$$eval('.sidebar-settings-project-group .sidebar-settings-item', els => els.map(el => el.dataset.section)),
        ['tools', 'skills', 'mcp', 'permissions'],
        'El bloque de proyecto agrupa exactamente las cinco secciones de proyecto'
      );

      // En una sección global como Conexión, el distintivo de proyecto en cabecera se oculta.
      await page.click('#btn-close-settings');
      await page.waitForFunction(() => !document.getElementById('settings-dialog').open);
      await page.click('#btn-sidebar-back-to-chats');
      await page.click('#btn-open-connection');
      await page.waitForFunction(() => {
        const dlg = document.getElementById('settings-dialog');
        return dlg && dlg.open && document.getElementById('settings-connection')?.classList.contains('active');
      });
      assert.equal(await page.locator('#settings-project-badge').isVisible(), false);
      await page.click('#btn-close-settings');
      await page.waitForFunction(() => !document.getElementById('settings-dialog').open);

      // Simular cambio de directorio del proyecto
      await page.evaluate(() => {
        window.ChatState.set('mcp', { status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/workspace-nuevo' } });
        window.ChatToolSecurity.manager.applyPolicies({ directoryRules: ['RWX:/workspace-nuevo/**'] });
      });
      await openSettings(page, 'permissions');
      assert.equal(await page.textContent('#mcp-directory-rules-project'), 'Proyecto: workspace-nuevo');
      assert.equal(await page.textContent('#sidebar-settings-project-label'), 'Proyecto: workspace-nuevo');
      assert.equal(await page.textContent('#settings-project-badge'), 'Proyecto: workspace-nuevo');
      assert.equal(await page.getAttribute('#mcp-directory-rules-project', 'title'), '/workspace-nuevo');
      assert.equal(await page.inputValue('#mcp-directory-rules'), 'RWX:/workspace-nuevo/**', 'La regla del proyecto cambia tras cambio de directorio');

      await page.fill('#mcp-directory-rules', 'Z:/invalid');
      await page.click('#btn-save-settings');
      await page.waitForFunction(() => document.getElementById('mcp-directory-rules-error').textContent !== '');
      const errText = await page.textContent('#mcp-directory-rules-error');
      assert.match(errText, /Invalid directory rule/, 'El error del backend se muestra en el formulario');
      assert.equal(await page.evaluate(() => document.getElementById('settings-dialog').open), true, 'Una regla inválida no cierra los ajustes');
  }));

  test('Browser UI - el navegador de la tarjeta de Playwright se guarda en el proyecto y el token al momento sin mostrarse', appPage({ viewport: { width: 1280, height: 800 } }, async page => {
      page.setDefaultTimeout(5000);
      await page.evaluate(() => {
        window.__tokenCalls = [];
        window.__envPatches = [];
        window.ChatDialogs.confirm = async () => true;
        window.ChatMCP.manager.client = ({
          async request(method, params) {
            if (method === 'zerochat/browser/engines/list') {
              return { extensionTokenConfigured: false, engines: [{ id: 'chromium', installed: true }], systemBrowsers: { chrome: true }, extensions: {} };
            }
            if (method === 'zerochat/browser/extension_token/set') {
              window.__tokenCalls.push(params.token);
              return { extensionTokenConfigured: params.token !== null };
            }
            if (method === 'zerochat/project/environment/set') {
              if (params.browserConfig.headless) throw new Error('backend save failed');
              window.__envPatches.push(params);
              return { projectEnvironment: { saved: true, mcpServers: [], enabledTools: {}, browserConfig: params.browserConfig, updatedAt: 1 } };
            }
            return {};
          }
        });
        window.ChatConfig.updateRuntime({ browserConfig: { mode: 'own', engine: 'chromium', userBrowser: 'chrome', headless: true, userAgentMode: 'auto', userAgent: '' } });
        window.ChatState.set('mcp', {
          status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/p' }, playwright: { installed: true },
          externalServers: [{ id: 'playwright', status: 'stopped', displayName: { es: 'Playwright' } }]
        });
      });
      await openSettings(page, 'mcp');
      await page.evaluate(() => { document.querySelector('details.mcp-server-item[data-server-id="playwright"]').open = true; });
      await page.waitForSelector('[data-browser-root] input[name="browser-show-window"]');

      await page.locator('[data-browser-root] input[name="browser-show-window"]').check();
      await page.waitForFunction(() => window.__envPatches.length === 1);
      assert.equal(await page.evaluate(() => window.__envPatches[0].browserConfig.headless), false, 'El cambio se guarda en el entorno del proyecto');
      assert.equal(await page.evaluate(() => window.ChatConfig.getActive().browserConfig.headless), false);

      await page.selectOption('#browser-user-agent-mode', 'custom');
      await page.waitForSelector('#browser-user-agent-error');
      assert.equal(await page.evaluate(() => window.__envPatches.length), 1, 'Un User-Agent personalizado vacío no se guarda');
      await page.selectOption('#browser-user-agent-mode', 'rotate');
      await page.waitForFunction(() => window.__envPatches.length === 2);

      await page.locator('input[name="browser-mode"][value="user"]').check();
      const badge = '[data-browser-action="token-set"] >> xpath=../preceding-sibling::span[@role="status"]';
      assert.equal(await page.textContent(badge), 'Sin guardar');
      assert.equal(await page.locator('[data-browser-action="token-delete"]').count(), 0);

      await page.click('[data-browser-action="token-set"]');
      await page.waitForSelector('#notice-dialog[open] #notice-input');
      assert.equal(await page.locator('#notice-input').getAttribute('type'), 'password');
      await page.locator('#notice-input').fill('mal token!');
      await page.locator('#notice-accept').click();
      await page.waitForSelector('[data-browser-root] .status-error');
      assert.match(await page.textContent('[data-browser-root] .status-error'), /letras, cifras/, 'un token no válido no se envía');
      await page.click('[data-browser-action="token-set"]');
      await page.waitForSelector('#notice-dialog[open] #notice-input');
      await page.locator('#notice-input').fill('PLAYWRIGHT_MCP_EXTENSION_TOKEN="tok_1"');
      await page.locator('#notice-accept').click();
      await page.waitForSelector('[data-browser-action="token-delete"]');
      assert.equal(await page.textContent(badge), 'Guardado');
      assert.doesNotMatch(await page.innerHTML('[data-browser-root]'), /tok_1/, 'el token no queda en la página');

      await page.click('[data-browser-action="token-delete"]');
      await page.waitForFunction(() => !document.querySelector('[data-browser-action="token-delete"]'));
      assert.deepEqual(await page.evaluate(() => window.__tokenCalls), ['tok_1', null]);

      // Un borrador sin guardar no se arrastra a otro proyecto con la misma configuración guardada.
      await page.locator('input[name="browser-mode"][value="own"]').check();
      const showWindow = page.locator('[data-browser-root] input[name="browser-show-window"]');
      await showWindow.uncheck();
      await page.waitForSelector('[data-browser-root] .status-error');
      assert.equal(await showWindow.isChecked(), false);
      assert.equal(await page.evaluate(() => window.ChatConfig.getActive().browserConfig.headless), false);
      await page.evaluate(() => {
        window.ChatState.set('mcp', {
          status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/otro-proyecto' }, playwright: { installed: true },
          externalServers: [{ id: 'playwright', status: 'stopped', displayName: { es: 'Playwright' } }]
        });
      });
      await page.waitForFunction(() => !document.getElementById('settings-dialog').open);
      await openSettings(page, 'mcp');
      await page.evaluate(() => { document.querySelector('details.mcp-server-item[data-server-id="playwright"]').open = true; });
      await showWindow.waitFor();
      assert.equal(await showWindow.isChecked(), true, 'El nuevo proyecto muestra la configuración guardada');
  }));

  test('Browser UI - un fallo al guardar en MCP revierte el interruptor', appPage({ viewport: { width: 1280, height: 800 } }, async page => {
      page.setDefaultTimeout(5000);
      await page.evaluate(() => {
        window.ChatMCP.manager.client = ({
          async request(method) {
            if (method === 'zerochat/project/environment/set') {
              window.__envSetFailed = true;
              throw new Error('backend save failed');
            }
            return {};
          }
        });
        window.ChatToolSecurity.manager.setMcpClient(window.ChatMCP.manager.client);
        window.ChatState.set('mcp', {
          status: 'connected',
          serverInfo: { name: 'ZeroChat', cwd: '/p' },
          playwright: { installed: true },
          tools: [{ name: 'mcp_demo_read', description: 'Lee', defaultEnabled: true, inputSchema: { type: 'object', properties: {} }, metadata: { mcpServerName: 'demo', originalName: 'read' } }]
        });
        window.ChatToolSecurity.manager.applyPolicies({ allowAll: false, directoryRules: ['RWX:/p/**'] });
      });

      // Fallo al persistir interruptor en Ajustes › MCP revierte estado y checkbox.
      await openSettings(page, 'mcp');
      await page.locator('#mcp-tools-container .mcp-tool-card input[type="checkbox"]').first().evaluate(input => input.click());
      await page.waitForFunction(() => window.__envSetFailed && document.querySelector('#mcp-tools-container .mcp-tool-card input[type="checkbox"]')?.checked === true && window.ChatConfig.getActive().enabledTools.mcp_demo_read === undefined);
  }));

  test('Browser UI - conectar y guardar otra sección no sobrescribe permisos ni pisa ediciones en curso', appPage({ viewport: { width: 1280, height: 800 } }, async page => {
      page.setDefaultTimeout(5000);
      await page.evaluate(() => {
        window.__securityUpdates = [];
        window.ChatToolSecurity.manager.setMcpClient(null);
        window.ChatState.set('mcp', { status: 'disconnected', serverInfo: null });
      });

      // Abre Conexión desconectado, luego llega la conexión con políticas reales y pulsa Guardar.
      await page.click('#btn-open-connection');
      await page.waitForFunction(() => document.getElementById('settings-dialog')?.open && document.getElementById('settings-connection')?.classList.contains('active'));
      assert.equal(await page.inputValue('#mcp-directory-rules'), '');

      await page.evaluate(() => {
        const client = {
          async request(method, params) {
            if (method === 'zerochat/security/update') {
              window.__securityUpdates.push(params);
              return { policies: { ...window.ChatToolSecurity.manager.policies, ...params } };
            }
            return {};
          }
        };
        window.ChatToolSecurity.manager.setMcpClient(client);
        window.ChatState.set('mcp', { status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/general', noProjectDir: '/general' } });
        window.ChatToolSecurity.manager.applyPolicies({
          allowAll: true,
          directoryRules: ['RWX:./**', 'RWX:/tmp/**'],
          defaultDirectoryRules: ['RWX:./**', 'RWX:/tmp/**']
        });
      });

      assert.equal(await page.inputValue('#mcp-directory-rules'), 'RWX:./**\nRWX:/tmp/**', 'Al conectar con Ajustes abierto se refrescan las reglas');
      assert.equal(await page.isChecked('#mcp-allow-all'), true, 'Al conectar con Ajustes abierto se refresca permitir todo');

      await page.click('#btn-save-settings');
      await page.waitForFunction(() => !document.getElementById('settings-dialog').open);
      assert.deepEqual(await page.evaluate(() => window.__securityUpdates), [], 'Guardar Conexión sin tocar Permisos no envía zerochat/security/update');

      // Una actualización externa de políticas respeta el campo en edición y actualiza el no editado.
      await openSettings(page, 'permissions');
      await page.fill('#mcp-directory-rules', 'R:./**');
      await page.evaluate(() => {
        window.ChatToolSecurity.manager.applyPolicies({
          allowAll: false,
          directoryRules: ['RWX:./**', 'RWX:/tmp/**', 'R:/extra/**']
        });
      });
      assert.equal(await page.inputValue('#mcp-directory-rules'), 'R:./**', 'No pisa la edición pendiente en reglas');
      assert.equal(await page.isChecked('#mcp-allow-all'), false, 'Sí actualiza el interruptor no editado');

      // Perder la conexión con Permisos editados cierra el panel sin guardar nada.
      await page.evaluate(() => {
        window.ChatToolSecurity.manager.setMcpClient(null);
        window.ChatState.set('mcp', { status: 'disconnected', serverInfo: null });
      });
      await page.waitForFunction(() => !document.getElementById('settings-dialog').open);
      assert.deepEqual(await page.evaluate(() => window.__securityUpdates), [], 'Desconectar cierra sin enviar cambios');

      // Editar permisos en un proyecto y cambiar de servidor/proyecto desde Conexión nunca filtra la edición al nuevo proyecto.
      await page.evaluate(() => {
        const makeClient = project => ({
          async request(method, params) {
            if (method === 'zerochat/security/update') {
              window.__securityUpdates.push({ project, params });
              return { policies: { ...window.ChatToolSecurity.manager.policies, ...params } };
            }
            return {};
          }
        });
        window.__makeClient = makeClient;
        window.ChatToolSecurity.manager.setMcpClient(makeClient('A'));
        window.ChatToolSecurity.manager.applyPolicies({ allowAll: false, directoryRules: ['RWX:/proj-a/**'], defaultDirectoryRules: ['RWX:/proj-a/**'] });
        window.ChatState.set('mcp', { status: 'connected', endpoint: 'http://127.0.0.1:6388', serverInfo: { name: 'ZeroChat', cwd: '/proj-a' } });
      });
      await openSettings(page, 'permissions');
      await page.locator('.switch:has(#mcp-allow-all)').click();
      assert.equal(await page.isChecked('#mcp-allow-all'), true);

      await page.locator('#btn-open-connection').evaluate(button => button.click());
      await page.waitForFunction(() => document.getElementById('settings-connection')?.classList.contains('active'));
      await page.evaluate(() => {
        window.ChatToolSecurity.manager.setMcpClient(null);
        window.ChatState.set('mcp', { status: 'disconnected', serverInfo: null });
        window.ChatToolSecurity.manager.setMcpClient(window.__makeClient('B'));
        window.ChatToolSecurity.manager.applyPolicies({ allowAll: false, directoryRules: ['RWX:/proj-b/**'], defaultDirectoryRules: ['RWX:/proj-b/**'] });
        window.ChatState.set('mcp', { status: 'connected', endpoint: 'http://127.0.0.1:6388', serverInfo: { name: 'ZeroChat', cwd: '/proj-b' } });
      });
      assert.equal(await page.isChecked('#mcp-allow-all'), false, 'La edición pendiente de A se descarta al cambiar a B');
      await page.click('#btn-save-settings');
      await page.waitForFunction(() => !document.getElementById('settings-dialog').open);
      assert.deepEqual(await page.evaluate(() => window.__securityUpdates), [], 'El proyecto B no recibe los permisos editados en A');
  }));
});
