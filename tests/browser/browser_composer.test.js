const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const { withTestApp, closeGlobalBrowser, waitForAppReady } = require('../helpers/browser-env.js');

describe('Browser UI - composer', { concurrency: 2 }, () => {
  after(closeGlobalBrowser);

test('Browser UI - el modo proyecto se activa desde el diálogo de proyecto de la cabecera, persiste y ofrece acciones por estado', async () => {
  const errors = [];
  await withTestApp({
    viewport: { width: 390, height: 844 },
    beforeGoto: page => {
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    }
  }, async page => {

    await page.waitForFunction(() => window.ChatState.get('project').status === 'unavailable');
    // Sin servidor local el botón de la cabecera dice que no hay conexión y no abre el diálogo.
    assert.equal(await page.locator('#btn-project').isDisabled(), true);
    assert.equal(await page.locator('#btn-project').getAttribute('data-project-indicator'), null, 'Sin servidor no hay indicador');
    assert.equal(await page.textContent('#project-button-name'), await page.evaluate(() => window.ChatI18n.t('project_offline_label')));

    // Al abrir el diálogo, se conserva el estado fijado del proyecto sin recomprobarlo.
    await page.evaluate(() => {
      window.__savedEnvs = [];
      window.ChatMCP.manager.saveProjectEnvironment = async patch => {
        window.__savedEnvs.push(patch);
        return patch;
      };
      window.ChatState.setProjectContext({ status: 'ready', cwd: '/home/u/zerochat' });
    });
    await page.click('#btn-project');
    assert.equal(await page.locator('#project-modal').evaluate(el => el.open), true, 'El diálogo modal se abre con showModal');
    assert.equal(await page.locator('#chk-project-mode').isChecked(), true, 'Activo por defecto');
    assert.equal(await page.evaluate(() => window.ChatState.get('project').status), 'ready', 'Abrir el diálogo no altera el estado fijado');
    await page.click('#btn-close-project');
    assert.equal(await page.locator('#project-modal').evaluate(el => el.open), false, 'Cerrar modal oculta el diálogo');
    await page.click('#btn-project');
    assert.equal(await page.locator('#project-modal').evaluate(el => el.open), true);
    const indicator = await page.evaluate(() => {
      const button = document.getElementById('btn-project');
      return { value: button.getAttribute('data-project-indicator'), title: button.title, label: document.getElementById('project-button-name').textContent };
    });
    assert.equal(indicator.value, 'ready');
    assert.equal(await page.locator('#btn-project').isDisabled(), false, 'Con carpeta el botón vuelve a abrir el diálogo');
    assert.match(indicator.title, /zerochat/);
    assert.equal(indicator.label, 'zerochat', 'El botón de la cabecera lleva el nombre del proyecto');
    assert.equal(await page.locator('.project-name').textContent(), 'zerochat', 'El panel destaca el nombre del proyecto');
    // La página del chat vacío dice en qué proyecto se está y si el modo proyecto está activado.
    const welcome = () => page.evaluate(() => ({ text: document.getElementById('welcome-project-text').textContent, title: document.getElementById('welcome-project').title }));
    const expectedWelcome = (place, mode) => page.evaluate(([place, mode]) => `${window.ChatI18n.t(place, { name: 'zerochat' })} · ${window.ChatI18n.t(mode)}`, [place, mode]);
    assert.deepEqual(await welcome(), { text: await expectedWelcome('welcome_project', 'welcome_project_mode_on'), title: '/home/u/zerochat' });

    await page.locator('#project-mode-panel .switch').click();
    assert.equal(await page.evaluate(() => window.ChatConfig.getActive().projectMode), false);
    assert.deepEqual(await page.evaluate(() => window.__savedEnvs), [{ projectMode: false }], 'Persiste projectMode en el entorno del proyecto');
    assert.equal(await page.locator('#btn-project').getAttribute('data-project-indicator'), null, 'Desactivado no hay indicador');
    assert.equal((await welcome()).text, await expectedWelcome('welcome_project', 'welcome_project_mode_off'));

    // Un fallo al guardar en el entorno del proyecto revierte el interruptor y la configuración.
    await page.evaluate(() => {
      window.ChatMCP.manager.saveProjectEnvironment = async () => { throw new Error('save failed'); };
    });
    await page.locator('#project-mode-panel .switch').click();
    await page.waitForFunction(() => window.ChatConfig.getActive().projectMode === false);
    assert.equal(await page.locator('#chk-project-mode').isChecked(), false, 'El interruptor se revierte al fallar el guardado');

    // Si la conexión cae con el diálogo abierto, el panel lo dice y el interruptor no se puede tocar.
    await page.evaluate(() => window.ChatProjectContext.applySnapshot('', null));
    assert.equal(await page.locator('.project-mode-status').getAttribute('data-project-status'), 'offline');
    assert.equal(await page.locator('.project-mode-status').textContent(), await page.evaluate(() => window.ChatI18n.t('project_status_offline')));
    assert.equal(await page.locator('[data-project-action]').count(), 0);
    assert.equal(await page.locator('#chk-project-mode').isDisabled(), true);
    assert.equal(await page.locator('#chk-project-mode').isChecked(), false);
    await page.evaluate(() => window.ChatConfig.updateRuntime({ projectMode: true }));

    await page.evaluate(() => window.ChatState.setProjectContext({ status: 'missing', cwd: '/home/u/repo' }));
    const missing = await page.evaluate(() => ({
      text: document.querySelector('.project-mode-status').textContent,
      actions: [...document.querySelectorAll('[data-project-action]')].map(button => button.dataset.projectAction)
    }));
    assert.match(missing.text, /repo/);
    assert.deepEqual(missing.actions, [], 'Sin herramientas de escritura no se ofrece inicializar');

    // Al terminar una ejecución en servidor/CLI de la conversación activa en estado missing, comprueba si creó .zerochat/task.py.
    await page.evaluate(() => {
      window.__missingRefreshes = 0;
      window.ChatProjectContext.refresh = async () => { window.__missingRefreshes += 1; return window.ChatState.get('project'); };
      window.ChatState.set('mcp', { status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/home/u/repo' }, serverRuns: [] });
      window.ChatState.setProjectContext({ status: 'missing', cwd: '/home/u/repo' });
      const activeId = window.ChatState.getActiveSessionId();
      window.ChatState.set('mcp', { serverRuns: [{ conversationId: activeId, runId: 'r1', status: 'running' }] });
      window.ChatState.set('mcp', { serverRuns: [{ conversationId: activeId, runId: 'r1', status: 'completed' }] });
    });
    assert.equal(await page.evaluate(() => window.__missingRefreshes), 1, 'Refresca tras terminar run en servidor sobre proyecto missing');

    await page.reload({ waitUntil: 'load' });
    await waitForAppReady(page);
    assert.equal(await page.evaluate(() => window.ChatConfig.getActive().projectMode), true, 'Por defecto arranca activo en proyectos sin entorno guardado');
    assert.deepEqual(errors, []);
  });
});

  test('Browser UI - el panel muestra la carpeta de trabajo y la cambia con el selector de carpetas', async () => {
    const errors = [];
    await withTestApp({
      beforeGoto: page => {
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', message => { if (message.type() === 'error' && !/Project directory change failed/.test(message.text())) errors.push(message.text()); });
      }
    }, async page => {
      await page.evaluate(() => {
        window.__directoryCalls = [];
        window.__directoryError = '';
        const manager = window.ChatMCP.manager;
        manager.setProjectDirectory = async path => {
          window.__directoryCalls.push(path);
          // Como McpClient: el mensaje lleva el prefijo técnico y rpcError el motivo del servidor.
          if (window.__directoryError) throw Object.assign(new Error(`MCP error (-32602): ${window.__directoryError}`), { rpcError: { code: -32602, message: window.__directoryError } });
          manager.applyLiveState({ cwd: path });
          return { cwd: path };
        };
        window.ChatState.set('mcp', { status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/home/u/repo' }, tools: [] });
      });
      await page.click('#btn-project');
      const path = page.locator('.project-mode-path');
      await path.waitFor();
      assert.equal(await path.textContent(), '~/repo');
      assert.equal(await path.getAttribute('title'), '/home/u/repo');
      const changeButton = page.locator('[data-project-action="openBrowser"]');
      assert.ok((await changeButton.textContent()).trim().length > 0);
      assert.equal(await changeButton.locator('svg.ui-icon').count(), 1);
      // Sin servidor real que conteste zerochat/project/context: refrescar conserva el estado que fija la prueba.
      await page.evaluate(() => {
        window.__realRefresh = window.ChatProjectContext.refresh;
        window.ChatProjectContext.refresh = async () => window.ChatState.get('project');
      });
      await page.evaluate(() => window.ChatState.setProjectContext({ status: 'ready', cwd: '/home/u/repo' }));
      assert.equal(await page.locator('[data-project-action="updateRules"], [data-project-action="compact"], [data-project-action="reload"]').count(), 0,
        'Sin herramientas de escritura no hay acciones de normas; leer se refresca solo');
      await page.evaluate(() => {
        const { Tool, registry } = window.ChatAgentCore;
        ['read_file', 'write_file'].forEach(name => {
          registry.registerTool(new Tool({
            definition: { name, description: name },
            category: 'native',
            isAvailable: () => true,
            execute: async () => ({ success: true })
          }));
        });
      });
      await page.click('#btn-close-project');
      await page.click('#btn-project');
      assert.equal(await page.locator('[data-project-action="compact"]').count(), 1, 'Ofrece compactar memoria cuando hay herramientas de escritura');
      assert.match(await page.locator('[data-project-action="compact"]').getAttribute('title'), /plan\.md/);
      assert.deepEqual(await page.locator('#project-mode-panel [data-project-action]').evaluateAll(buttons => buttons.map(b => b.dataset.projectAction)),
        ['openBrowser', 'deleteProject', 'updateRules', 'compact']);
      assert.match(await page.locator('[data-project-action="updateRules"]').getAttribute('title'), /AGENTS\.md/);
      // Abrir o cerrar el panel conserva el estado fijado sin recomprobarlo.
      await page.evaluate(() => {
        const context = window.ChatProjectContext;
        const original = context.refresh;
        window.__refreshes = 0;
        context.refresh = (...args) => { window.__refreshes += 1; return original(...args); };
      });
      await page.click('#btn-close-project');
      await page.click('#btn-project');
      assert.equal(await page.evaluate(() => window.__refreshes), 0, 'Abrir el panel no relee las normas');
      await page.evaluate(() => { window.ChatProjectContext.refresh = window.__realRefresh; });

      // Con el modo proyecto apagado el directorio sigue visible.
      await page.evaluate(() => { window.ChatMCP.manager.saveProjectEnvironment = async patch => patch; });
      await page.locator('#project-mode-panel .switch').click();
      assert.equal(await page.evaluate(() => window.ChatConfig.getActive().projectMode), false);
      assert.equal(await page.locator('.project-mode-status').getAttribute('data-project-status'), 'disabled');
      assert.equal(await page.locator('.project-mode-path').textContent(), '~/repo');

      await page.evaluate(() => window.ChatState.set('streaming', { isGenerating: true }));
      assert.equal(await page.locator('[data-project-action="openBrowser"]').isDisabled(), true, 'Desactivado durante la generación');
      await page.evaluate(() => window.ChatState.set('streaming', { isGenerating: false }));
      assert.equal(await page.locator('[data-project-action="openBrowser"]').isDisabled(), false);

      // Recientes y general aparecen directamente en la pestaña Proyecto; «Cambiar carpeta…» abre la subvista integrada.
      await page.evaluate(() => {
        const dirs = { '/home/u/repo': ['src'], '/home/u': ['other', 'repo'], '/home/u/other': [], '/home/u/repo/src': [] };
        window.ChatState.set('mcp', { serverInfo: { ...window.ChatState.get('mcp').serverInfo, noProjectDir: '/home/u/zerochat/general' } });
        window.ChatState.set('sessions', { ...window.ChatState.get('sessions'), list: [{ id: 'l1', title: 'L', project: '/home/u/lib' }, { id: 'g1', title: 'G' }] });
        window.ChatMCP.manager.request = async (method, params) => {
          if (method === 'zerochat/project/browse') {
            if (!(params.path in dirs)) {
              const message = `'${params.path}' no existe o no es un directorio.`;
              throw Object.assign(new Error(`MCP error (-32602): ${message}`), { rpcError: { code: -32602, message } });
            }
            return { path: params.path, parent: params.path.slice(0, params.path.lastIndexOf('/')) || '/', directories: dirs[params.path], total: dirs[params.path].length, truncated: false };
          }
          if (method === 'zerochat/project/create_directory') {
            const path = `${params.parent}/${params.name}`;
            dirs[path] = [];
            return { path };
          }
          if (method === 'zerochat/project/relocate') {
            window.__relocateCalls = [...(window.__relocateCalls || []), params];
            return { from: params.fromPath, to: params.toPath, relocatedConversationIds: ['l1'] };
          }
          if (method === 'zerochat/conversations/list') {
            return { conversations: [{ id: 'l1', title: 'L', project: '/home/u/other', updatedAt: Date.now() + 1000 }] };
          }
          return {};
        };
      });
      await page.click('#btn-close-project');
      await page.click('#btn-project');
      assert.deepEqual(
        await page.$$eval('#project-recent-list .project-recent-name', items => items.map(item => item.textContent)),
        ['lib', await page.evaluate(() => window.ChatI18n.t('folder_picker_general', { name: 'general' }))]
      );

      const listed = () => page.$$eval('#project-browse-list .project-browser-item span', items => items.map(item => item.textContent));
      const crumbs = () => page.$$eval('#project-browse-breadcrumbs .project-crumb', items => items.map(item => item.textContent));
      await page.click('[data-project-action="openBrowser"]');
      await page.waitForFunction(() => document.querySelectorAll('#project-browse-list .project-browser-item').length === 1);
      assert.equal(await page.locator('#project-modal').isVisible(), true, 'La exploración sigue en el mismo modal');
      assert.deepEqual(await crumbs(), ['/', 'home', 'u', 'repo']);
      assert.deepEqual(await listed(), ['src']);
      assert.equal(await page.locator('#project-browse-use').isDisabled(), true, 'En la carpeta actual no hace falta seleccionarla de nuevo');

      // Las migas suben directamente a cualquier nivel padre.
      await page.click('#project-browse-breadcrumbs [data-browse-path="/home/u"]');
      await page.waitForFunction(() => document.querySelector('#project-browse-breadcrumbs .project-crumb-current')?.textContent === 'u');
      assert.deepEqual(await listed(), ['other', 'repo']);
      await page.click('#project-browse-list [data-browse-dir="/home/u/other"]');
      await page.waitForFunction(() => document.querySelector('#project-browse-breadcrumbs .project-crumb-current')?.textContent === 'other');
      assert.equal(await page.textContent('#project-browse-list .label-hint'), await page.evaluate(() => window.ChatI18n.t('folder_picker_empty')));

      // Editar ruta manualmente con una inexistente avisa sin el prefijo técnico y se queda en la carpeta actual.
      await page.click('[data-project-action="toggleBrowsePathEdit"]');
      await page.fill('#project-browse-path-input', '/nope');
      await page.press('#project-browse-path-input', 'Enter');
      await page.waitForFunction(() => /'\/nope' no existe/.test(document.getElementById('project-browse-error').textContent));
      assert.doesNotMatch(await page.textContent('#project-browse-error'), /MCP error/);
      await page.click('[data-project-action="toggleBrowsePathEdit"]');
      assert.deepEqual(await crumbs(), ['/', 'home', 'u', 'other']);

      // Una carpeta nueva se crea en la que se ve y se entra en ella; «Usar esta carpeta» la elige.
      await page.click('#project-browse-new-toggle');
      await page.fill('#project-browse-new-name', 'nuevo');
      await page.press('#project-browse-new-name', 'Enter');
      await page.waitForFunction(() => document.querySelector('#project-browse-breadcrumbs .project-crumb-current')?.textContent === 'nuevo');
      assert.equal(await page.locator('#project-browse-error').isHidden(), true);
      const initialSessionId = await page.evaluate(() => window.ChatState.get('sessions').activeId);
      await page.click('#project-browse-use');
      await page.waitForFunction(() => window.__directoryCalls.length === 1);
      assert.deepEqual(await page.evaluate(() => window.__directoryCalls), ['/home/u/other/nuevo']);
      await page.waitForFunction(() => window.ChatState.get('project').cwd === '/home/u/other/nuevo');
      await page.waitForFunction(prevId => window.ChatState.get('sessions').activeId !== prevId, initialSessionId);
      assert.equal(await page.locator('#project-modal').isVisible(), true, 'El panel sigue abierto para inspeccionar el proyecto recién elegido');
      await page.waitForFunction(() => document.querySelector('.project-mode-path')?.textContent === '~/other/nuevo');

      // Un reciente se elige con un toque sin cerrar el panel; si el servidor la rechaza, avisa sin prefijo técnico.
      await page.evaluate(() => { window.__directoryError = "'/home/u/zerochat/general' no existe o no es un directorio."; });
      await page.click('#project-recent-list [data-project-switch="/home/u/zerochat/general"]');
      await page.waitForFunction(() => /no existe/.test(document.getElementById('notice-message').textContent));
      assert.deepEqual(await page.evaluate(() => window.__directoryCalls), ['/home/u/other/nuevo', '/home/u/zerochat/general']);
      assert.doesNotMatch(await page.locator('#notice-message').textContent(), /MCP error/);
      await page.locator('#notice-accept').click();
      assert.equal(await page.locator('#project-modal').isVisible(), true, 'El panel sigue abierto tras seleccionar un reciente');

      // Cancelar el borrado de un proyecto mantiene abierto el diálogo principal.
      await page.click('[data-project-action="deleteProject"]');
      await page.waitForFunction(() => document.getElementById('notice-dialog').open);
      await page.click('#notice-cancel');
      await page.waitForFunction(() => !document.getElementById('notice-dialog').open);
      assert.equal(await page.locator('#project-modal').isVisible(), true, 'Cancelar borrar no cierra el diálogo de proyecto');

      // Reasignar un proyecto reciente refresca la lista sin error y vuelve al resumen.
      await page.click('#project-recent-list [data-project-relocate="/home/u/lib"]');
      await page.waitForFunction(() => document.querySelector('#project-browse-breadcrumbs .project-crumb-current')?.textContent === 'nuevo');
      await page.click('#project-browse-breadcrumbs [data-browse-path="/home/u/other"]');
      await page.waitForFunction(() => document.querySelector('#project-browse-breadcrumbs .project-crumb-current')?.textContent === 'other');
      await page.click('#project-browse-use');
      await page.waitForFunction(() => document.getElementById('project-recent-list') !== null);
      assert.deepEqual(await page.evaluate(() => window.__relocateCalls), [{ fromPath: '/home/u/lib', toPath: '/home/u/other' }]);
      assert.equal(await page.locator('#notice-dialog').evaluate(el => el.open), false, 'Reasignar no muestra diálogo de error');

      // Volver desde la subvista regresa al resumen sin cambiar nada.
      await page.click('[data-project-action="openBrowser"]');
      await page.click('[data-project-action="backToOverview"]');
      assert.equal(await page.locator('#project-recent-list').isVisible(), true);
      assert.equal(await page.evaluate(() => window.__directoryCalls.length), 2);
      assert.deepEqual(errors, []);
    });
  });

  test('Browser UI - al terminar un turno con comandos en segundo plano se añade un aviso estático y plegado al final del chat', { timeout: 30000 }, async () => {
    const errors = [];
    await withTestApp({
      beforeGoto: page => {
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      }
    }, async page => {

      await page.evaluate(() => {
        // La tarjeta del comando 1 está en esta conversación, archivada en un grupo cerrado.
        const details = document.createElement('details');
        details.className = 'tool-call-group-history';
        details.innerHTML = '<div class="tool-card-wrapper command-card-wrapper" data-job-id="1"><div class="tool-execution-card collapsed"></div></div>';
        document.getElementById('messages-list').appendChild(details);
        window.__running = [
          { id: 1, command: 'npm run dev', status: 'running', started_at: Date.now() - 65000, background: true },
          { id: 2, command: 'pytest -x', status: 'running', started_at: Date.now() - 5000, background: true },
          // Un comando esperado no cuenta: ya se ve en su tarjeta.
          { id: 9, command: 'npm run build', status: 'running', started_at: Date.now() - 3000, background: false }
        ];
        window.__listCalls = 0;
        window.ChatMCP.manager.request = async () => { window.__listCalls++; return { jobs: window.__running }; };
        window.ChatState.set('mcp', { status: 'connected', serverInfo: { name: 'ZeroChat', cwd: '/tmp' }, tools: [] });
        window.__endTurn = () => {
          window.ChatState.set('streaming', { isGenerating: true });
          window.ChatState.set('streaming', { isGenerating: false });
        };
        window.__endTurn();
      });

      const notice = page.locator('#messages-list .command-jobs-card');
      await notice.waitFor({ state: 'visible' });
      const shown = await notice.evaluate(el => ({
        open: el.open,
        last: el === el.parentElement.lastElementChild,
        title: el.querySelector('.command-jobs-card-title').textContent.trim(),
        items: Array.from(el.querySelectorAll('li'), item => [item.querySelector('code').textContent, item.querySelector('.command-jobs-time').textContent, item.querySelector('.command-jobs-link').tagName]),
        buttons: el.querySelectorAll('button').length,
        svg: Boolean(el.querySelector('.command-jobs-card-title svg'))
      }));
      assert.equal(shown.open, false, 'El aviso aparece plegado');
      assert.equal(shown.last, true, 'El aviso se añade al final del chat');
      assert.equal(shown.title, 'Comandos en segundo plano en marcha: 2');
      assert.deepEqual(shown.items.map(([command, , tag]) => [command, tag]), [['npm run dev', 'BUTTON'], ['pytest -x', 'SPAN']]);
      assert.match(shown.items[0][1], /^1:0[5-6]$/);
      assert.equal(shown.buttons, 1, 'Sin botones de detener: solo el enlace a la tarjeta que está a la vista');
      assert.equal(shown.svg, true);

      // No se actualiza: el tiempo queda como estaba (aserción negativa: la espera fija es a propósito).
      const timeBefore = shown.items[1][1];
      await page.waitForTimeout(400);
      assert.equal(await notice.locator('li').nth(1).locator('.command-jobs-time').textContent(), timeBefore);

      // Desplegado, el enlace abre el grupo, despliega la tarjeta y la resalta.
      await notice.locator('summary').click();
      assert.equal(await notice.evaluate(el => el.open), true);
      await notice.locator('button.command-jobs-link').click();
      const opened = await page.evaluate(() => {
        const card = document.querySelector('[data-job-id="1"]');
        return { open: card.closest('details').open, collapsed: card.querySelector('.tool-execution-card').classList.contains('collapsed'), highlighted: card.classList.contains('command-card-highlight') };
      });
      assert.deepEqual(opened, { open: true, collapsed: false, highlighted: true });

      // Cerrar la pestaña detendría el servidor y los comandos: el navegador pide confirmación.
      await page.evaluate(() => window.ChatMCP.manager.applyLiveState({ jobs: window.__running, exit_on_close: true }));
      let beforeUnload = null;
      const dialogSeen = new Promise(resolve => {
        page.once('dialog', async dialog => { beforeUnload = dialog.type(); await dialog.dismiss(); resolve(); });
      });
      await page.evaluate(() => { location.href = 'about:blank#salir'; });
      await dialogSeen;
      assert.equal(beforeUnload, 'beforeunload');

      // Un comando que termina con el turno ya acabado: su línea pasa a su final, con sus últimas líneas.
      await page.evaluate(() => {
        window.__getCalls = [];
        window.ChatMCP.manager.request = async (method, params) => {
          window.__listCalls++;
          if (method === 'zerochat/jobs/get') {
            window.__getCalls.push(params.id);
            return { id: params.id, status: 'exited', exit_code: 1, elapsed_s: 70, tail: 'uno\ndos\ntres\ncuatro\n\ncinco\nERROR: 2 tests failed\n' };
          }
          return { jobs: window.__running };
        };
        window.ChatMCP.manager.applyLiveState({ jobs: window.__running.filter(job => job.id !== 2) });
      });
      await page.waitForFunction(() => document.querySelector('.command-jobs-card li[data-job-id="2"] .command-jobs-tail'));
      const finished = await notice.evaluate(el => ({
        title: el.querySelector('.command-jobs-card-title').textContent.trim(),
        finishedTime: el.querySelector('li[data-job-id="2"] .command-jobs-time').textContent,
        tail: el.querySelector('li[data-job-id="2"] .command-jobs-tail').textContent,
        runningTime: el.querySelector('li[data-job-id="1"] .command-jobs-time').textContent,
        runningTail: Boolean(el.querySelector('li[data-job-id="1"] .command-jobs-tail')),
        hintShown: !el.querySelector('.command-jobs-hint').hidden
      }));
      assert.deepEqual(finished, {
        title: 'Comandos en segundo plano en marcha: 1',
        finishedTime: 'Código 1 · 1:10',
        tail: 'dos\ntres\ncuatro\ncinco\nERROR: 2 tests failed',
        runningTime: shown.items[0][1],
        runningTail: false,
        hintShown: true
      });
      assert.deepEqual(await page.evaluate(() => window.__getCalls), [2], 'Solo pregunta por el que ha terminado, una vez');

      // Cuando terminan todos, el título lo dice y la indicación de que siguen en marcha desaparece.
      await page.evaluate(() => window.ChatMCP.manager.applyLiveState({ jobs: [] }));
      await page.waitForFunction(() => document.querySelector('.command-jobs-card li[data-job-id="1"] .command-jobs-tail'));
      const allDone = await notice.evaluate(el => ({
        title: el.querySelector('.command-jobs-card-title').textContent.trim(),
        hintShown: !el.querySelector('.command-jobs-hint').hidden
      }));
      assert.deepEqual(allDone, { title: 'Comandos en segundo plano terminados: 2', hintShown: false });

      // El turno siguiente sustituye el aviso; sin comandos en marcha, no queda ninguno.
      await page.evaluate(() => {
        window.__running = window.__running.filter(job => job.id !== 2);
        window.__endTurn();
      });
      await page.waitForFunction(() => document.querySelector('.command-jobs-card .command-jobs-card-title')?.textContent.includes(': 1'));
      assert.equal(await page.locator('.command-jobs-card').count(), 1);
      await page.evaluate(() => {
        window.__running = [];
        window.__endTurn();
      });
      await page.waitForFunction(() => document.querySelectorAll('.command-jobs-card').length === 0);

      let secondDialog = null;
      page.once('dialog', async dialog => { secondDialog = dialog.type(); await dialog.dismiss(); });
      await page.evaluate(() => { location.href = 'about:blank#salir'; });
      await page.waitForURL('about:blank#salir');
      assert.equal(secondDialog, null, 'Sin comandos en marcha no se pide confirmación al salir');
      assert.deepEqual(errors, []);
    });
  });
});
