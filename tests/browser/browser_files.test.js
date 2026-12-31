const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const { createTestBrowser, closeGlobalBrowser, startStaticServer, stopStaticServer, waitForAppReady } = require('../helpers/browser-env.js');

const PROJECT = '/home/yo/app';

/**
 * Abre la aplicación conectada al proyecto de prueba y entra en la pestaña «Ficheros» del diálogo de Proyecto,
 * redirigiendo `zerochat/files/*` a un manejador de pruebas (que puede devolver datos o lanzar `{ rpcError }` / error).
 */
async function openFilesTab(handle) {
  const server = await startStaticServer();
  const browser = await createTestBrowser();
  const page = await browser.newPage();
  const errors = [];
  const calls = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/zerochat.html`, { waitUntil: 'load' });
  await waitForAppReady(page);

  await page.exposeFunction('__filesRpc', async (method, params, headers) => {
    calls.push({ method, params, ...(headers && { headers }) });
    try {
      return { ok: true, result: await handle(method, params || {}) };
    } catch (error) {
      return { ok: false, error: { code: error.code, message: error.message || String(error) } };
    }
  });

  await page.evaluate(project => {
    window.ChatProjectContext.refresh = async () => window.ChatState.get('project');
    window.ChatMCP.manager.request = async (method, params, options) => {
      const response = await window.__filesRpc(method, params, options?.headers);
      if (!response.ok) {
        const message = response.error?.message || 'Error';
        throw Object.assign(new Error(`MCP error (${response.error?.code ?? -32000}): ${message}`), {
          rpcError: response.error
        });
      }
      return response.result;
    };
    window.ChatState.set('mcp', { status: 'connected', serverInfo: { name: 'ZeroChat', cwd: project }, tools: [] });
    window.ChatState.setProjectContext({ status: 'missing', cwd: project });
  }, PROJECT);

  await page.click('#btn-project');
  await page.click('#project-tab-files');

  return {
    page,
    calls,
    errors,
    close: async () => {
      await browser.close();
      await stopStaticServer(server);
    }
  };
}

describe('Browser UI - pestaña Ficheros del panel de proyecto', { concurrency: 2 }, () => {
  after(closeGlobalBrowser);

  test('Los enlaces del chat a ficheros del proyecto abren el visor de la conversación', async () => {
    const files = await openFilesTab(method => method === 'zerochat/files/list'
      ? { path: '', entries: [], total: 0 }
      : { text: 'Informe', sha256: 'abc' });
    const { page } = files;
    try {
      await page.click('#btn-close-project');
      await page.evaluate(() => {
        const session = { id: 'agent', project: '/home/yo/otro proyecto' };
        window.ChatState.set('sessions', { activeId: session.id, list: [session] });
        const ui = window.ChatUIConversation;
        const block = ui.createAssistantBlock(document.getElementById('messages-list'));
        ui.renderAssistantBlock(
          block,
          '[Informe](./docs/Mi%20informe.md#L2) [Abs](/home/yo/otro%20proyecto/examples/hermanos.rs) [File](file:///home/yo/otro%20proyecto/RESULTADOS.md#L10) [Web](https://example.org/a.md)'
        );
      });
      const expectedHeader = { 'X-ZeroChat-Project': encodeURIComponent('/home/yo/otro proyecto') };
      for (const [index, expectedPath] of [
        [1, 'docs/Mi informe.md'],
        [2, 'examples/hermanos.rs'],
        [3, 'RESULTADOS.md']
      ]) {
        const [popup] = await Promise.all([
          page.waitForEvent('popup'),
          page.click(`.agentic-turn-block a:nth-child(${index})`)
        ]);
        await popup.waitForFunction(() => document.getElementById('tv-content')?.textContent === 'Informe');
        assert.deepEqual(files.calls.at(-1), {
          method: 'zerochat/files/read',
          params: { path: expectedPath },
          headers: expectedHeader
        });
        await popup.close();
      }
      await page.context().route('https://example.org/a.md', route => route.fulfill({ body: 'Web' }));
      const [web] = await Promise.all([page.waitForEvent('popup'), page.click('.agentic-turn-block a:last-child')]);
      await web.waitForURL('https://example.org/a.md');
      assert.deepEqual(files.errors, []);
    } finally {
      await files.close();
    }
  });

  test('Browser UI - la pestaña Ficheros explica los errores del servidor (proyecto inexistente)', async () => {
    const files = await openFilesTab(() => { throw { code: -32003, message: 'gone' }; });
    try {
      await files.page.waitForFunction(() => /ya no existe/.test(document.getElementById('project-files-status')?.textContent || ''));
      assert.deepEqual(files.calls[0], { method: 'zerochat/files/list', params: { path: '' } });
      assert.deepEqual(files.errors, []);
    } finally {
      await files.close();
    }
  });

  test('Browser UI - la lista de ficheros pone las carpetas primero y se recorre con las migas', async () => {
    const tree = {
      '': [
        { name: 'src', type: 'dir', size: null, modified: Date.UTC(2026, 10, 1) },
        { name: 'README.md', type: 'file', size: 2048, modified: Date.UTC(2026, 10, 2) }
      ],
      src: [{ name: 'util', type: 'dir', size: null, modified: Date.UTC(2026, 10, 3) }],
      'src/util': []
    };
    const files = await openFilesTab((method, params) => ({
      path: params.path,
      entries: tree[params.path],
      total: tree[params.path].length,
      truncated: false
    }));
    const { page } = files;
    try {
      const rows = () => page.locator('#project-files-list .project-files-entry').evaluateAll(items => items.map(item => ({
        name: item.querySelector('.project-files-name').textContent,
        dir: item.classList.contains('project-files-entry-dir'),
        icon: Boolean(item.querySelector('.project-files-icon svg')),
        size: item.querySelector('.project-files-size').textContent
      })));
      const crumbs = () => page.locator('#project-files-breadcrumbs .project-crumb').evaluateAll(nodes => nodes.map(n => n.textContent));

      await page.waitForFunction(() => document.querySelectorAll('#project-files-list .project-files-entry').length === 2);
      assert.deepEqual(await rows(), [
        { name: 'src', dir: true, icon: true, size: '' },
        { name: 'README.md', dir: false, icon: true, size: '2 KB' }
      ]);
      assert.deepEqual(await crumbs(), ['app']);

      await page.click('[data-files-dir="src"]');
      await page.waitForFunction(() => document.querySelector('#project-files-list .project-files-name')?.textContent === 'util');
      await page.click('[data-files-dir="src/util"]');
      await page.waitForFunction(() => /vacía/.test(document.getElementById('project-files-status')?.textContent || ''));
      assert.deepEqual(await crumbs(), ['app', 'src', 'util']);

      // Las migas suben directamente.
      await page.click('#project-files-breadcrumbs [data-files-crumb="src"]');
      await page.waitForFunction(() => document.querySelector('#project-files-list .project-files-name')?.textContent === 'util');
      assert.deepEqual(files.calls.map(call => call.params.path), ['', 'src', 'src/util', 'src']);
      assert.deepEqual(files.errors, []);
    } finally {
      await files.close();
    }
  });

  test('Browser UI - con clics rápidos entre carpetas se queda la última, aunque la anterior responda después', async () => {
    const tree = {
      '': [{ name: 'lenta', type: 'dir', size: null, modified: 0 }, { name: 'rapida', type: 'dir', size: null, modified: 0 }],
      lenta: [{ name: 'de-lenta.txt', type: 'file', size: 1, modified: 0 }],
      rapida: [{ name: 'de-rapida.txt', type: 'file', size: 1, modified: 0 }]
    };
    let releaseSlow;
    const slow = new Promise(resolve => { releaseSlow = resolve; });
    const files = await openFilesTab(async (method, params) => {
      if (params.path === 'lenta') await slow;
      return { path: params.path, entries: tree[params.path], total: tree[params.path].length, truncated: false };
    });
    const { page } = files;
    try {
      await page.waitForFunction(() => document.querySelectorAll('#project-files-list .project-files-entry').length === 2);
      await page.evaluate(() => {
        const { manager } = ChatMCP;
        const request = manager.request;
        let processed;
        window.slowFilesProcessed = new Promise(resolve => { processed = resolve; });
        manager.request = async (method, params) => {
          const result = await request(method, params);
          if (method === 'zerochat/files/list' && params.path === 'lenta') {
            // Entrega primero la promesa a loadFiles y señala después que ya pudo procesarla.
            queueMicrotask(() => queueMicrotask(() => processed(true)));
          }
          return result;
        };
      });
      await page.click('[data-files-dir="lenta"]');
      await page.click('[data-files-dir="rapida"]');
      await page.waitForFunction(() => document.querySelector('#project-files-list .project-files-name')?.textContent === 'de-rapida.txt');
      releaseSlow();
      await page.evaluate(() => window.slowFilesProcessed);
      assert.equal(await page.locator('#project-files-list .project-files-name').first().textContent(), 'de-rapida.txt');
      assert.deepEqual(files.errors, []);
    } finally {
      await files.close();
    }
  });

  test('Browser UI - un fichero de texto se abre con tamaño ajustable y descarga, y cualquier fichero se descarga desde la lista', async () => {
    let stall = false;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 250, 251]);
    const readme = Buffer.from('# Hola\n', 'utf-8');
    const files = await openFilesTab((method, params) => {
      if (method === 'zerochat/files/list') {
        return {
          path: '',
          total: 2,
          truncated: false,
          entries: [
            { name: 'README.md', type: 'file', size: readme.length, modified: Date.UTC(2026, 10, 2) },
            { name: 'logo.png', type: 'file', size: png.length, modified: Date.UTC(2026, 10, 2) }
          ]
        };
      }
      if (method === 'zerochat/files/read') {
        return params.path === 'README.md'
          ? { path: 'README.md', size: readme.length, binary: false, text: '# Hola\n' }
          : { path: params.path, size: png.length, binary: true };
      }
      if (params.path === 'README.md') {
        return { path: 'README.md', name: 'README.md', size: readme.length, version: 'text-v1', data: readme.toString('base64'), next: readme.length, done: true };
      }
      if (stall && params.offset > 0) {
        return { version: 'png-v1', size: png.length, data: '', next: params.offset, done: false };
      }
      // Dos páginas: el cliente las une en orden.
      const half = params.offset === 0 ? png.subarray(0, 6) : png.subarray(6);
      return { path: params.path, name: 'logo.png', size: png.length, version: 'png-v1', data: half.toString('base64'), next: params.offset + half.length, done: params.offset > 0 };
    });
    const { page } = files;
    try {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
      await page.waitForFunction(() => document.querySelectorAll('#project-files-list [data-files-open]').length === 2);

      // Abrir texto en pestaña nueva: tamaño ajustable, copiar y descargar.
      const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('[data-files-open="README.md"]')]);
      await popup.waitForFunction(() => document.getElementById('tv-content')?.textContent === '# Hola\n');
      assert.equal(await popup.locator('h1').textContent(), 'README.md');
      await popup.click('#tv-font-increase');
      assert.equal(await popup.locator('#tv-content').evaluate(el => el.style.fontSize), '16px');
      await popup.click('#tv-font-decrease');
      assert.equal(await popup.locator('#tv-content').evaluate(el => el.style.fontSize), '15px');
      await popup.click('#tv-copy');
      await popup.waitForFunction(() => document.getElementById('tv-copy').title === 'Copiado');
      assert.equal(await popup.evaluate(() => navigator.clipboard.readText()), '# Hola\n');
      const [popupDownload] = await Promise.all([page.waitForEvent('download'), popup.click('#tv-download')]);
      assert.equal(popupDownload.suggestedFilename(), 'README.md');
      await popup.close();

      // Descargar un fichero de texto directamente desde la lista.
      const [textDownload] = await Promise.all([page.waitForEvent('download'), page.click('[data-files-download="README.md"]')]);
      assert.equal(textDownload.suggestedFilename(), 'README.md');
      const textChunks = [];
      for await (const chunk of await textDownload.createReadStream()) textChunks.push(chunk);
      assert.deepEqual(Buffer.concat(textChunks), readme);

      // Un fichero binario se descarga al pulsarlo, uniendo las páginas en orden.
      const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-files-open="logo.png"]')]);
      assert.equal(download.suggestedFilename(), 'logo.png');
      const chunks = [];
      for await (const chunk of await download.createReadStream()) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), png);
      assert.deepEqual(
        files.calls.filter(call => call.method === 'zerochat/files/download' && call.params.path === 'logo.png').map(call => call.params.offset),
        [0, 6]
      );
      stall = true;
      const downloads = [];
      page.on('download', item => downloads.push(item));
      await page.click('[data-files-download="logo.png"]');
      await page.waitForFunction(() => /descarga está incompleta/.test(document.querySelector('#project-files-status').textContent));
      assert.equal(files.calls.at(-1).params.version, 'png-v1');
      assert.deepEqual(downloads, []);
      assert.deepEqual(files.errors, []);
    } finally {
      await files.close();
    }
  });

  test('Browser UI - editar guarda con el hash leído, avisa del conflicto y recargar trae la versión del disco', async () => {
    let disk = { text: 'uno\r\n', sha256: 'h1' };
    const files = await openFilesTab((method, params) => {
      if (method === 'zerochat/files/list') {
        return { path: '', total: 1, truncated: false, entries: [{ name: 'a.txt', type: 'file', size: 5, modified: 0 }] };
      }
      if (method === 'zerochat/files/read') return { path: 'a.txt', size: disk.text.length, binary: false, ...disk };
      if (params.expected !== disk.sha256) throw { code: -32004, message: 'changed' };
      disk = { text: params.text, sha256: `${disk.sha256}+` };
      return { path: 'a.txt', size: params.text.length, sha256: disk.sha256 };
    });
    const { page } = files;
    try {
      await page.waitForFunction(() => document.querySelector('[data-files-open="a.txt"]'));
      const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('[data-files-open="a.txt"]')]);
      popup.on('dialog', dialog => dialog.accept());
      await popup.waitForFunction(() => !document.getElementById('tv-edit').disabled);

      // Dos guardados seguidos: el segundo usa el hash que devolvió el primero.
      for (const text of ['dos\n', 'tres\n']) {
        await popup.click('#tv-edit');
        await popup.fill('textarea', text);
        await popup.click('#tv-save');
        await popup.waitForFunction(expected => document.getElementById('tv-content').textContent === expected && !document.getElementById('tv-content').hidden, text);
      }
      assert.deepEqual(files.calls.filter(call => call.method === 'zerochat/files/write').map(call => call.params.expected), ['h1', 'h1+']);

      await page.evaluate(() => {
        const { serverInfo } = ChatState.get('mcp');
        ChatState.set('mcp', { serverInfo: { ...serverInfo, cwd: '/otro-proyecto' } });
      });
      await popup.click('#tv-edit');
      await popup.fill('textarea', 'borrador');
      await popup.click('#tv-save');
      await popup.waitForFunction(() => /servidor y proyecto originales/.test(document.querySelector('.text-view-status').textContent));
      assert.equal(await popup.locator('textarea').inputValue(), 'borrador');
      assert.equal(files.calls.filter(call => call.method === 'zerochat/files/write').length, 2);
      await page.evaluate(cwd => {
        const { serverInfo } = ChatState.get('mcp');
        ChatState.set('mcp', { serverInfo: { ...serverInfo, cwd } });
      }, PROJECT);
      await popup.click('#tv-cancel');

      // Otro cambia el fichero: el guardado no pisa, avisa y recargar trae lo del disco.
      disk = { text: 'de otro\n', sha256: 'h9' };
      await popup.click('#tv-edit');
      await popup.fill('textarea', 'mío\n');
      await popup.click('#tv-save');
      await popup.waitForFunction(() => /ha cambiado en disco/.test(document.querySelector('.text-view-status').textContent));
      assert.equal(await popup.locator('textarea').inputValue(), 'mío\n');
      await popup.click('#tv-reload');
      await popup.waitForFunction(() => document.getElementById('tv-content').textContent === 'de otro\n' && document.querySelector('textarea').hidden);
      assert.equal(disk.text, 'de otro\n');
      assert.deepEqual(files.errors, []);
    } finally {
      await files.close();
    }
  });

  test('Browser UI - borrar un fichero pide confirmación y una carpeta exige teclear su ruta', async () => {
    const entries = [
      { name: 'src', type: 'dir', size: null, modified: 0 },
      { name: 'a\rb.txt', type: 'file', size: 1, modified: 0 }
    ];
    const files = await openFilesTab((method, params) => {
      if (method === 'zerochat/files/delete') {
        entries.splice(entries.findIndex(entry => entry.name === params.path), 1);
        return { deleted: params.path };
      }
      return { path: '', total: entries.length, truncated: false, entries: [...entries] };
    });
    const { page } = files;
    const deletes = () => files.calls.filter(call => call.method === 'zerochat/files/delete').map(call => call.params);
    const answer = async (button, typed = null) => {
      await page.waitForFunction(() => document.getElementById('notice-dialog').open);
      if (typed !== null) await page.fill('#notice-input', typed);
      await page.click(button);
      await page.waitForFunction(() => !document.getElementById('notice-dialog').open);
    };
    try {
      await page.waitForFunction(() => document.querySelectorAll('#project-files-list [data-files-delete]').length === 2);

      // Cancelar o teclear otra ruta no borra nada.
      await page.click('[data-files-delete-dir="false"]');
      await answer('#notice-cancel');
      await page.click('[data-files-delete="src"]');
      await answer('#notice-accept', 'sr');
      await page.waitForFunction(() => /no coincide/.test(document.getElementById('project-files-status')?.textContent || ''));
      assert.deepEqual(deletes(), []);

      await page.click('[data-files-delete="src"]');
      await answer('#notice-accept', ' src ');
      await page.waitForFunction(() => !document.querySelector('[data-files-delete="src"]'));
      await page.click('[data-files-delete-dir="false"]');
      await answer('#notice-accept');
      await page.waitForFunction(() => !document.querySelector('[data-files-delete-dir="false"]'));
      assert.deepEqual(deletes(), [{ path: 'src', confirmPath: 'src' }, { path: 'a\rb.txt', confirmPath: '' }]);
      assert.deepEqual(files.errors, []);
    } finally {
      await files.close();
    }
  });
});
