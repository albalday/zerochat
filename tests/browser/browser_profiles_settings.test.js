const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const { createTestBrowser, closeGlobalBrowser, seedConnectionProfiles, getIndexUrl, waitForAppReady, openSavedSession } = require('../helpers/browser-env.js');

describe('Browser UI - profiles_settings', { concurrency: 4 }, () => {
  after(async () => {
    await closeGlobalBrowser();
  });

test('Browser UI - perfiles: teclado, alineación, solo lectura y borrado', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await seedConnectionProfiles(page);
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await page.focus('#active-profile-trigger');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.locator('[data-profile-id="profile:mirror"]').evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#active-profile-popover').isVisible(), false);
    await page.click('#active-profile-trigger');
    await page.click('.header-profile-item:has([data-profile-id="profile:mirror"]) [data-profile-action="edit"]');
    assert.equal(await page.locator('#setting-profile-name').isDisabled(), true);
    await page.click('#btn-close-profiles');

    await page.click('#active-profile-trigger');
    await page.click('.header-profile-item:has([data-profile-id="profile:remote"]) [data-profile-action="edit"]');
    assert.equal(await page.locator('#setting-api-key').isEnabled(), true);
    await page.selectOption('#setting-api-type', 'webllm');
    assert.equal(await page.inputValue('#setting-api-url'), 'webllm://local');
    assert.equal(await page.locator('.api-key-field').isHidden(), true);
    await page.evaluate(() => {
      window.ChatAPI.fetchServerModels = async () => {
        // Una actualización concurrente de la conexión activa no puede
        // sobrescribir el borrador que se está validando en el editor.
        window.ChatConfig.updateRuntime({ modelContextLimit: 8192 });
        return {
          success: true,
          count: 2,
          endpoint: 'webllm://local',
          models: [
            { id: 'model-cached', details: { webllmCache: 'cached', webllmVramMB: 512 } },
            { id: 'model-missing', details: { webllmCache: 'missing', webllmVramMB: 768 } }
          ]
        };
      };
    });
    await page.click('#btn-query-server');
    await page.waitForSelector('#server-query-status.status-success');
    assert.equal(await page.inputValue('#setting-api-type'), 'webllm', 'Query no debe reaplicar el perfil activo sobre el editor');
    assert.equal(await page.inputValue('#setting-api-url'), 'webllm://local');
    assert.equal(await page.inputValue('#setting-model'), 'model-cached');
    assert.deepEqual(await page.locator('#model-select-helper option').evaluateAll(options => options.map(option => option.value)), ['', 'model-cached']);
    // Un agente CLI gestiona su contexto, su prompt y su muestreo: el editor no muestra esos campos y limpia la clave.
    await page.selectOption('#setting-api-type', 'openai');
    await page.fill('#setting-api-key', 'sk-previa');
    await page.selectOption('#setting-api-type', 'agy-cli');
    assert.equal(await page.inputValue('#setting-api-url'), 'agy-cli://local');
    assert.equal(await page.inputValue('#setting-api-key'), '');
    assert.equal(await page.locator('#setting-context-window').isHidden(), true);
    assert.equal(await page.locator('#profile-chapter-behavior').isHidden(), true);
    assert.equal(await page.locator('.api-key-field').isHidden(), true);
    await page.selectOption('#setting-api-type', 'openai');
    assert.equal(await page.locator('#setting-context-window').isVisible(), true);
    assert.equal(await page.locator('#profile-chapter-behavior').isVisible(), true);
    assert.equal(await page.inputValue('#setting-api-url'), 'http://localhost:1234/v1');
    assert.equal(await page.inputValue('#setting-api-key'), '');
    assert.equal(await page.locator('.api-key-field').isVisible(), true);
    await page.click('#btn-close-profiles');
    await page.click('#notice-accept');
    await page.click('#active-profile-trigger');
    await page.click('.header-profile-item:has([data-profile-id="profile:remote"]) [data-profile-action="delete"]');
    await page.click('#notice-accept');
    assert.equal(await page.textContent('#active-profile-name'), 'Espejo');
    assert.equal(await page.evaluate(() => window.ChatConfig.getActive().apiKey), undefined);
    await page.reload({ waitUntil: 'load' });
    assert.equal(await page.textContent('#active-profile-name'), 'Espejo');
    await page.fill('#user-input', 'Mirror regression test');
    await page.click('#btn-send');
    await page.waitForFunction(() => !window.ChatState.get('streaming').isGenerating);
    const reply = await page.evaluate(() => window.ChatState.get('messages').findLast(message => message.role === 'assistant')?.content);
    const payload = JSON.parse(reply.match(/```json\n([^\n]+)\n```$/)[1]);
    assert.ok(payload.messages.some(message => message.content === 'Mirror regression test'));
    assert.ok(Array.isArray(payload.tools));
    assert.match(reply, /^# Bienvenido a ZeroChat/m);
    assert.match(reply, /WebLLM \(experimental\)/);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('Browser UI - editor de perfiles: modelo libre, bloqueo, cierre con confirmación y perfil nuevo vacío', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await openProfilesPage(browser, [
      { id: 'profile:unlocked-test', name: 'Unlocked test', settings: { apiType: 'openai', model: 'test', apiKey: '' } },
      { id: 'profile:locked-test', name: 'Locked test', settings: { apiType: 'openai', model: 'test', apiKey: 'sk-locked', apiKeyLocked: true } }
    ]);

    // 1. Perfil nuevo abre vacío sin pedir nombre ni heredar clave; sin cambios no crea registro
    await openProfileEditor(page, 'profile:locked-test');
    assert.equal(await page.locator('#api-key-locked-status').isVisible(), true);
    assert.equal(await page.locator('#api-key-lock-control').isVisible(), false);
    for (const selector of ['#setting-profile-name', '#setting-api-url', '#setting-api-key', '#setting-model', '#setting-system-prompt', '#setting-temperature']) {
      assert.equal(await page.locator(selector).isDisabled(), true, `${selector} debe quedar bloqueado`);
    }
    await page.click('#btn-save-profile');
    await page.waitForFunction(() => !document.getElementById('profiles-dialog').open);

    await page.click('#active-profile-trigger');
    await page.click('#btn-menu-new-profile');
    await page.waitForFunction(() => document.getElementById('profiles-dialog').open);
    const emptyNew = await page.evaluate(() => ({
      notice: document.getElementById('notice-dialog').open,
      name: document.getElementById('setting-profile-name').value,
      description: document.getElementById('setting-profile-description').value,
      apiKey: document.getElementById('setting-api-key').value,
      locked: document.getElementById('setting-api-key-locked').checked,
      saveDisabled: document.getElementById('btn-save-profile').disabled
    }));
    assert.deepEqual(emptyNew, { notice: false, name: '', description: '', apiKey: '', locked: false, saveDisabled: false });
    const beforeCount = await page.evaluate(() => window.ChatProfileRepository.list().length);
    await page.click('#btn-save-profile');
    await page.waitForFunction(() => !document.getElementById('profiles-dialog').open);
    assert.equal(await page.evaluate(() => window.ChatProfileRepository.list().length), beforeCount);

    // 2. El borrador no bloquea antes de guardar y cerrar con cambios o consulta pide confirmación
    await openProfileEditor(page, 'profile:unlocked-test');
    await page.check('#setting-api-key-locked');
    assert.equal(await page.locator('#setting-profile-name').isDisabled(), false);
    await closeProfileEditor(page, { discard: true });

    await openProfileEditor(page, 'profile:local');
    await closeProfileEditor(page);
    assert.equal(await page.$eval('#notice-dialog', d => d.open), false);

    await openProfileEditor(page, 'profile:local');
    const initialModel = await page.locator('#setting-model').inputValue();
    await page.fill('#setting-model', 'modelo-personalizado');
    assert.equal(await page.textContent('#profile-save-query-hint'), 'Hay cambios pendientes. Guarda el perfil para conservarlos.');
    await page.fill('#setting-model', initialModel);
    assert.equal(await page.textContent('#profile-save-query-hint'), 'Hay cambios pendientes. Guarda el perfil para conservarlos.');
    assert.equal(await page.locator('#profile-chapter-behavior').evaluate(c => c.open), false);
    await page.click('#profile-chapter-behavior summary');
    await page.fill('#setting-system-prompt', 'Instrucción personalizada');
    await page.click('#profile-chapter-behavior summary');
    assert.match(await page.textContent('#profile-summary-behavior'), /^Prompt propio · temperatura /);

    await page.click('#btn-close-profiles');
    await page.waitForFunction(() => document.getElementById('notice-dialog').open);
    await page.click('#notice-cancel');
    await page.waitForFunction(() => !document.getElementById('notice-dialog').open);
    assert.equal(await page.$eval('#profiles-dialog', d => d.open), true);
    await closeProfileEditor(page, { discard: true });

    await openProfileEditor(page, 'profile:local');
    assert.equal(await page.inputValue('#setting-model'), 'google/gemma-4-26b-a4b-qat');
    await page.evaluate(() => {
      window.ChatAPI.fetchServerModels = async () => ({ success: true, count: 1, endpoint: 'http://localhost:1234/v1', models: [{ id: 'google/gemma-4-26b-a4b-qat' }] });
    });
    await page.click('#btn-query-server');
    await page.waitForFunction(() => document.getElementById('profile-save-query-hint').textContent === 'Hay cambios pendientes. Guarda el perfil para conservarlos.');
    await page.mouse.click(10, 10);
    await page.waitForFunction(() => document.getElementById('notice-dialog').open);
    assert.match(await page.textContent('#notice-message'), /no se ha guardado/);
    await page.click('#notice-accept');
    await page.waitForFunction(() => !document.getElementById('profiles-dialog').open);

    // 3. Borrar un perfil bloqueado lo retira de lista y almacenamiento
    await page.click('#active-profile-trigger');
    await page.click('.header-profile-item:has([data-profile-id="profile:locked-test"]) [data-profile-action="delete"]');
    await page.waitForFunction(() => document.getElementById('notice-dialog').open);
    await page.click('#notice-accept');
    await page.waitForFunction(() => window.ChatProfileRepository.get('profile:locked-test') === null);
  } finally {
    await browser.close();
  }
});

test('Browser UI - menú de perfiles: activar perfil, comprobarlo con el límite de LM Studio y guardar Ajustes sin alterar conexión', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await seedConnectionProfiles(page);
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);
    // El servidor de LM Studio publica el contexto cargado del modelo del perfil local; no tiene el del remoto.
    await page.evaluate(() => {
      window.ChatAPI.fetchServerModels = async () => ({
        success: true,
        models: [{ id: 'google/gemma-4-26b-a4b-qat', details: { loaded_context_length: 90112, max_context_length: 262144 } }]
      });
    });
    const checked = () => page.evaluate(() => [document.getElementById('active-profile-trigger').dataset.check, window.ChatConfig.getActive().modelContextLimit]);

    await page.click('#active-profile-trigger');
    const mirror = page.locator('.header-profile-item:has([data-profile-id="profile:mirror"])');
    assert.equal(await mirror.evaluate(item => item.classList.contains('active')), true);
    assert.equal(await mirror.locator('[role="menuitemradio"]').getAttribute('aria-checked'), 'true');
    assert.deepEqual(
      await page.$$eval('.header-profile-item:has([data-profile-id="profile:local"]) [data-profile-action]', b => b.map(x => x.dataset.profileAction)),
      ['inspect', 'edit', 'delete']
    );

    await page.click('[data-profile-id="profile:remote"]');
    await page.waitForFunction(() => document.getElementById('active-profile-trigger').dataset.check === 'error');
    assert.deepEqual(await checked(), ['error', null]);
    assert.match(await page.getAttribute('#active-profile-trigger', 'title'), /no tiene el modelo gemini-3.8-flash/);
    await page.click('#active-profile-trigger');
    await page.click('[data-profile-id="profile:local"]');
    assert.equal(await page.locator('#active-profile-popover').isHidden(), true);
    assert.equal(await page.textContent('#active-profile-name'), 'Local chat');
    await page.waitForFunction(() => document.getElementById('active-profile-trigger').dataset.check === 'ready');
    assert.deepEqual(await checked(), ['ready', 90112]);

    await openProfileEditor(page, 'profile:remote');
    await closeProfileEditor(page);
    await page.click('#btn-open-settings');
    await page.locator('#sidebar-settings-nav [data-section="model"]').evaluate(item => item.click());
    await page.waitForFunction(() => document.getElementById('settings-dialog').open);
    await page.fill('#setting-system-data-prompt', 'Datos propios');
    await page.click('#btn-save-settings');
    await page.waitForFunction(() => !document.getElementById('settings-dialog').open);
    assert.deepEqual(await page.evaluate(() => {
      const { activeProfile, apiType, apiUrl, model, systemDataPrompt } = window.ChatConfig.getActive();
      return { profile: activeProfile.id, apiType, apiUrl, model, systemDataPrompt };
    }), { profile: 'profile:local', apiType: 'openai', apiUrl: 'http://localhost:1234/v1', model: 'google/gemma-4-26b-a4b-qat', systemDataPrompt: 'Datos propios' });
  } finally {
    await browser.close();
  }
});

/** Página con los perfiles de prueba y, si se indican, perfiles editables guardados en el repositorio. */
async function openProfilesPage(browser, profiles = []) {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await seedConnectionProfiles(page);
  await page.goto(getIndexUrl(), { waitUntil: 'load' });
  await waitForAppReady(page);
  if (profiles.length) {
    await page.evaluate(async profiles => {
      for (const profile of profiles) await window.ChatProfileRepository.saveEditable(profile);
    }, profiles);
  }
  return page;
}

async function openProfileEditor(page, profileId) {
  await page.click('#active-profile-trigger');
  await page.click(`.header-profile-item:has([data-profile-id="${profileId}"]) [data-profile-action="edit"]`);
  await page.waitForFunction(() => document.getElementById('profiles-dialog').open && !document.getElementById('btn-save-profile').disabled);
}

async function closeProfileEditor(page, { discard = false } = {}) {
  await page.click('#btn-close-profiles');
  if (discard) {
    await page.waitForFunction(() => document.getElementById('notice-dialog').open);
    await page.click('#notice-accept');
  }
  await page.waitForFunction(() => !document.getElementById('profiles-dialog').open);
}

test('Browser UI - el editor guarda con un único botón en ambos repositorios y unifica el panel de perfiles', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);

    // Abrir modal de nuevo perfil
    await page.click('#active-profile-trigger');
    await page.click('#btn-menu-new-profile');
    await page.waitForFunction(() => document.getElementById('profiles-dialog').open);

    assert.notEqual(await page.$('#btn-save-profile'), null);

    // Escribir datos del perfil
    await page.fill('#setting-profile-name', 'Mi Perfil Unificado');
    await page.fill('#setting-api-url', 'http://localhost:11434/v1');
    await page.fill('#setting-model', 'llama3');

    // Mockear saveServerProfile en el cliente MCP
    await page.evaluate(() => {
      window._savedServerProfiles = [];
      const mcp = window.ChatMCP.manager;
      mcp.isProxyConnected = () => true;
      mcp.saveServerProfile = async record => {
        window._savedServerProfiles.push(record);
        return record;
      };
    });

    // Un único botón Guardar persiste en navegador y servidor
    await page.click('#btn-save-profile');
    await page.waitForFunction(() => !document.getElementById('profiles-dialog').open);

    const serverCalls = await page.evaluate(() => window._savedServerProfiles);
    assert.equal(serverCalls.length, 1);
    assert.equal(serverCalls[0].name, 'Mi Perfil Unificado');
    assert.equal(serverCalls[0].settings.model, 'llama3');
    assert.equal(serverCalls[0].id, 'profile:Mi%20Perfil%20Unificado');
    assert.ok(Number(serverCalls[0].updatedAt) > 0);

    assert.equal((await page.textContent('#active-profile-name')).trim(), 'Mi Perfil Unificado');
    const localProfile = await page.evaluate(() => window.ChatProfileRepository.get('profile:Mi%20Perfil%20Unificado'));
    assert.ok(localProfile);
    assert.equal(localProfile.synced, true);
    assert.equal(localProfile.updatedAt, serverCalls[0].updatedAt);
  } finally {
    await browser.close();
  }
});

test('Browser UI - el selector único incluye switch superior de ejecución en segundo plano y lo bloquea para Espejo y WebLLM', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);

    await page.evaluate(async () => {
      const repo = window.ChatProfileRepository;
      await repo.saveEditable({ id: 'profile:claude', name: 'Claude', settings: { apiType: 'claude', model: 'claude-3-5-sonnet', apiKey: 'sk-1' } });
      await repo.saveEditable({ id: 'profile:webgpu', name: 'WebGPU', settings: { apiType: 'webllm', model: 'Phi-3', apiKey: '' } });
      const mcp = window.ChatMCP.manager;
      mcp.isProxyConnected = () => true;
      mcp.deleteServerProfile = async id => {
        window.deletedServerProfileId = id;
        return true;
      };
      window.ChatState.set('mcp', { status: 'connected' });
      window.ChatDialogs.confirm = async () => true;
    });

    // Con Espejo activo, el switch superior está deshabilitado
    await page.click('#active-profile-trigger');
    await page.waitForFunction(() => !document.getElementById('active-profile-popover').hidden);
    assert.equal(await page.isDisabled('#toggle-background-run'), true);

    // Elegir perfil Claude habilita el switch de segundo plano
    await page.click('[data-profile-id="profile:claude"]');
    await page.click('#active-profile-trigger');
    await page.waitForFunction(() => !document.getElementById('active-profile-popover').hidden);
    assert.equal(await page.isDisabled('#toggle-background-run'), false);

    // Activar switch de ejecución en segundo plano
    await page.click('.profile-background-bar .switch');
    assert.equal(await page.evaluate(() => window.ChatUIProfiles.isServerMode()), true);
    assert.equal(await page.locator('#active-profile-trigger.server-mode').count(), 1);
    assert.equal((await page.textContent('#active-profile-name')).trim(), 'Claude');

    // Al abrir un nuevo chat se conserva el switch activo
    await page.click('#btn-menu-close-profiles');
    await page.click('#btn-sidebar-new-chat');
    assert.equal(await page.evaluate(() => window.ChatUIProfiles.isServerMode()), true);
    assert.equal(await page.locator('#active-profile-trigger.server-mode').count(), 1);

    // Cambiar a un perfil WebLLM apaga y deshabilita el switch
    await page.click('#active-profile-trigger');
    await page.click('[data-profile-id="profile:webgpu"]');
    assert.equal(await page.evaluate(() => window.ChatUIProfiles.isServerMode()), false);
    await page.click('#active-profile-trigger');
    assert.equal(await page.isDisabled('#toggle-background-run'), true);

    // Borrar el perfil Claude conectado también llama a deleteServerProfile
    await page.click('.header-profile-item:has([data-profile-id="profile:claude"]) [data-profile-action="delete"]');
    await page.waitForFunction(() => window.deletedServerProfileId === 'profile:claude');
    assert.equal(await page.evaluate(() => window.ChatProfileRepository.get('profile:claude')), null);
  } finally {
    await browser.close();
  }
});

test('Browser UI - un perfil agy-cli solo se lista en modo servidor y al guardarlo se avisa de dónde estará', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);
    await page.evaluate(async () => {
      const repo = window.ChatProfileRepository;
      await repo.saveEditable({ id: 'profile:claude', name: 'Claude', settings: { apiType: 'claude', model: 'claude-3-5-sonnet', apiKey: 'sk-1' } });
      window.ChatMCP.manager.isProxyConnected = () => true;
      window.ChatState.set('mcp', { status: 'connected' });
    });
    const listed = () => page.locator('#active-profile-list [data-profile-id]').evaluateAll(items => items.map(item => item.dataset.profileId));

    // Crear un perfil agy-cli fuera del modo servidor: se guarda, avisa y no se lista ni se activa.
    await page.click('#active-profile-trigger');
    await page.click('#btn-menu-new-profile');
    await page.waitForFunction(() => document.getElementById('profiles-dialog').open);
    await page.fill('#setting-profile-name', 'Agy');
    await page.selectOption('#setting-api-type', 'agy-cli');
    await page.click('#btn-save-profile');
    await page.waitForSelector('#notice-dialog[open]');
    const noticeText = await page.locator('#notice-message').textContent();
    assert.match(noticeText, /Agy.*solo de servidor|server-only/);
    assert.match(noticeText, /sincronizará|sync/);
    await page.click('#notice-accept');
    assert.notEqual(await page.evaluate(() => window.ChatProfileRepository.findByName('Agy')), null, 'El perfil se ha creado');
    assert.equal(await page.evaluate(() => window.ChatConfig.getActive().activeProfile?.name), 'Espejo', 'No se activa');
    await page.click('#active-profile-trigger');
    assert.deepEqual((await listed()).filter(id => id.includes('Agy')), []);

    // Con el modo servidor, que exige un perfil que lo admita, aparece y se puede activar; al salir del modo vuelve a ocultarse.
    await page.click('[data-profile-id="profile:claude"]');
    await page.click('#active-profile-trigger');
    await page.click('.profile-background-bar .switch');
    assert.equal((await listed()).filter(id => id.includes('Agy')).length, 1);
    await page.click('[data-profile-id="profile:Agy"]');
    assert.equal(await page.evaluate(() => window.ChatConfig.getActive().apiType), 'agy-cli');
    // Los perfiles CLI admiten tanto el selector de razonamiento como «Subagentes» en modo servidor.
    await page.click('#btn-reasoning');
    assert.equal(await page.locator('#reasoning-intensity').isHidden(), false);
    assert.equal(await page.locator('#chk-subagents').evaluate(el => el.closest('.settings-section-card').hidden), false);
    await page.click('#btn-close-reasoning');
    // Con él activo no se puede salir del modo servidor: el conmutador se bloquea y dice por qué.
    await page.click('#active-profile-trigger');
    assert.equal(await page.isDisabled('#toggle-background-run'), true);
    assert.match(await page.locator('#profile-background-hint').textContent(), /solo funciona en el servidor|only runs on the server/);
    // Lo que hace la interfaz al recargar o al abrir una conversación que no era de servidor (setServerMode(false)):
    // con el perfil de agy activo y conexión, el modo servidor sigue encendido.
    await page.evaluate(() => window.ChatUIProfiles.setServerMode(false));
    assert.equal(await page.evaluate(() => window.ChatUIProfiles.isServerMode()), true);
    // Al recargar el modo servidor empieza apagado; en cuanto hay conexión, se enciende solo.
    await page.click('#btn-menu-close-profiles');
    await page.reload({ waitUntil: 'load' });
    await waitForAppReady(page);
    assert.equal(await page.evaluate(() => window.ChatConfig.getActive().apiType), 'agy-cli');
    assert.equal(await page.evaluate(() => window.ChatUIProfiles.isServerMode()), false, 'Sin conexión no hay modo servidor');
    await page.evaluate(() => {
      window.ChatMCP.manager.isProxyConnected = () => true;
      window.ChatState.set('mcp', { status: 'connected' });
    });
    await page.waitForFunction(() => window.ChatUIProfiles.isServerMode());
    assert.equal(await page.locator('#active-profile-trigger.server-mode').count(), 1);
    await page.click('#active-profile-trigger');
    // Eligiendo otro perfil se desbloquea y, al salir del modo, el de agy vuelve a ocultarse.
    await page.click('[data-profile-id="profile:claude"]');
    await page.click('#active-profile-trigger');
    assert.equal(await page.isDisabled('#toggle-background-run'), false);
    await page.click('.profile-background-bar .switch');
    assert.equal(await page.evaluate(() => window.ChatUIProfiles.isServerMode()), false);
    assert.deepEqual((await listed()).filter(id => id.includes('Agy')), []);
  } finally {
    await browser.close();
  }
});

test('Browser UI - cambiar de serverId con perfiles previos pregunta antes de fusionar y cancelar conserva los locales', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);

    // Simular perfiles previamente sincronizados con srv-A y conectar ahora a srv-B.
    const resultPromise = page.evaluate(async () => {
      const repo = window.ChatProfileRepository;
      await repo.syncWithBackend({
        serverId: 'srv-A',
        listRemote: async () => [{ id: 'profile:a', name: 'De A', hasApiKey: false, updatedAt: 1000, settings: { apiType: 'openai', model: 'm-a' } }],
        saveRemote: async p => p
      });
      const mcp = window.ChatMCP.manager;
      mcp.clients.set('mcp_proxy', {
        request: async method => {
          if (method === 'zerochat/profiles/list') {
            return { profiles: [{ id: 'profile:b', name: 'De B', hasApiKey: false, updatedAt: 2000, settings: { apiType: 'ollama', model: 'm-b' } }] };
          }
          return {};
        }
      });
      return mcp.syncProfiles('srv-B', { onServerChange: window.ChatUIProfiles.confirmServerProfileSync });
    });

    // Debe abrirse el diálogo; al cancelar, no sincroniza ni borra los perfiles locales.
    await page.waitForFunction(() => document.getElementById('notice-dialog').open);
    await page.click('#notice-cancel');

    const syncResult = await resultPromise;
    assert.equal(syncResult.cancelled, true);
    const localIds = await page.evaluate(() => window.ChatProfileRepository.list().map(p => p.id));
    assert.ok(localIds.includes('profile:a'));
  } finally {
    await browser.close();
  }
});

test('Browser UI - abrir una conversación guardada con otro perfil no cambia el perfil activo de la pestaña', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await seedConnectionProfiles(page);
    await page.addInitScript(() => localStorage.setItem('zerochat_runtime_config_v2', JSON.stringify({ activeProfile: { id: 'profile:local' } })));
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);

    // El perfil de la pestaña se fija antes de cargar, como los perfiles: Chromium guarda localStorage con retraso y una
    // recarga justo después de activarlo desde el menú podía leer la configuración anterior (Mirror) con la suite cargada.
    // Lo que se prueba es que abrir la conversación no lo cambie.
    await page.evaluate(() => window.ChatStorage.saveConversation(
      { id: 'chat-remote-profile', title: 'Con perfil remoto', profileId: 'Remoto chat', createdAt: Date.now(), updatedAt: Date.now() },
      [{ id: 'chat-remote-profile_m', role: 'user', content: 'hola' }]
    ));
    await openSavedSession(page, 'chat-remote-profile');
    assert.equal(await page.evaluate(() => window.ChatConfig.getActive().activeProfile?.id), 'profile:local');
  } finally {
    await browser.close();
  }
});


test('Browser UI - el perfil activo se vuelve a comprobar al pulsarlo o inspeccionarlo y, si falló, al volver a la pestaña o terminar un turno', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await seedConnectionProfiles(page);
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);
    // El servidor solo tiene el modelo del perfil local: el remoto queda en error. Se cuentan las comprobaciones repetidas.
    await page.evaluate(() => {
      window.ChatAPI.fetchServerModels = async () => ({ success: true, models: [{ id: 'google/gemma-4-26b-a4b-qat' }] });
      const recheck = window.ChatProfileCheck.recheck;
      window.__rechecks = 0;
      window.ChatProfileCheck.recheck = () => { window.__rechecks += 1; return recheck(); };
    });
    const rechecks = () => page.evaluate(() => window.__rechecks);
    const status = () => page.evaluate(() => window.ChatState.get('ui').profileCheck.status);
    // Cada disparador espera a que termine la comprobación anterior: mientras dura no está en error.
    const settled = () => page.waitForFunction(() => window.ChatState.get('ui').profileCheck.status !== 'checking');
    const autoTriggers = async () => {
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await settled();
      await page.evaluate(() => {
        window.ChatState.set('streaming', { isGenerating: true });
        window.ChatState.set('streaming', { isGenerating: false });
      });
      await settled();
    };

    await page.click('#active-profile-trigger');
    await page.click('[data-profile-id="profile:remote"]');
    await page.waitForFunction(() => window.ChatState.get('ui').profileCheck.status === 'error');
    assert.equal(await rechecks(), 0, 'Activar otro perfil ya lo comprueba sin repetir');
    await page.click('#active-profile-trigger');
    await page.click('[data-profile-id="profile:remote"]');
    assert.equal(await rechecks(), 1);

    // En error, volver a la pestaña y terminar un turno lo comprueban de nuevo.
    await settled();
    await autoTriggers();
    assert.equal(await rechecks(), 3);

    // Listo, no.
    await page.click('#active-profile-trigger');
    await page.click('[data-profile-id="profile:local"]');
    await page.waitForFunction(() => window.ChatState.get('ui').profileCheck.status === 'ready');
    await autoTriggers();
    assert.equal(await rechecks(), 3);
    assert.equal(await status(), 'ready');

    // Inspeccionar el perfil activo lo comprueba; otro perfil, no.
    await page.click('#active-profile-trigger');
    await page.click('.header-profile-item:has([data-profile-id="profile:remote"]) [data-profile-action="inspect"]');
    await page.waitForFunction(() => document.getElementById('inspector-dialog').open);
    assert.equal(await rechecks(), 3);
    await page.evaluate(() => document.getElementById('inspector-dialog').close());
    await page.click('#active-profile-trigger');
    await page.click('.header-profile-item:has([data-profile-id="profile:local"]) [data-profile-action="inspect"]');
    await page.waitForFunction(() => document.getElementById('inspector-dialog').open);
    assert.equal(await rechecks(), 4);
  } finally {
    await browser.close();
  }
});

});
