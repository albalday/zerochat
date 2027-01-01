const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const { closeGlobalBrowser, appPage, waitForAppReady } = require('../helpers/browser-env.js');

// Envío de mensajes, estado de generación y errores de proveedor sobre la aplicación real.
// El proveedor se sustituye en ChatAPI.streamChatCompletion.

/** Sustituye la respuesta del proveedor por `respond` (una función que se evalúa en la página). */
function useProvider(page, respond) {
  return page.evaluate(source => {
    // eslint-disable-next-line no-new-func
    window.ChatAPI.streamChatCompletion = new Function(`return (${source});`)();
  }, respond.toString());
}

/** Escribe y envía un mensaje como el usuario y espera a que termine la generación. */
async function send(page, text) {
  await page.fill('#user-input', text);
  await page.click('#btn-send');
  await page.waitForFunction(() => !window.ChatState.get('streaming').isGenerating);
}

const lastAssistant = page => page.locator('#messages-list .message-wrapper.assistant').last();
const savedSessions = page => page.evaluate(async () => (await window.ChatStorage.getConversationsList()).length);

describe('Browser UI - generación, estado y paneles auxiliares', { concurrency: 2 }, () => {
  after(closeGlobalBrowser);

  test('Browser UI - sin modelo, un error del proveedor o un error en el streaming se muestran escapados en su tarjeta', appPage(async page => {
      page.on('console', () => {});
      await page.evaluate(() => window.ChatConfig.updateRuntime({ model: '', apiUrl: 'http://x/<img src=x onerror="window.__probe=1">', apiType: 'openai' }));
      await send(page, 'Hola');
      const noModel = lastAssistant(page);
      assert.match(await noModel.textContent(), new RegExp(await page.evaluate(() => window.ChatI18n.t('err_no_model_title'))));
      assert.equal(await noModel.locator('.message-content img').count(), 0, 'apiUrl no debe interpretarse como HTML');
      assert.match(await noModel.locator('.message-error-card-hint').textContent(), /<img src=x onerror="window.__probe=1">/);
      assert.equal(await savedSessions(page), 1);

      await page.evaluate(() => window.ChatConfig.updateRuntime({ model: 'test-model', apiUrl: 'http://127.0.0.1:9/v1' }));
      await useProvider(page, async () => { throw new Error('<img src=x onerror="window.__probe=1">'); });
      await send(page, 'Question');
      assert.equal(await lastAssistant(page).locator('.message-content .message-error-card').count(), 1);
      assert.equal(await lastAssistant(page).locator('.message-content img').count(), 0);
      assert.equal(await lastAssistant(page).locator('.message-actions').isVisible(), true);

      // Un fallo tras un paso con herramientas deja la tarjeta del paso y lo guarda en el historial.
      await useProvider(page, async params => {
        if (params.messages.some(message => message.role === 'tool')) throw new Error('Overloaded');
        const args = JSON.stringify({ type: 'bar', labels: ['A'], datasets: [{ label: 'a', data: [1] }] });
        return { accumulatedText: '', toolCalls: [{ id: 'call_chart', type: 'function', function: { name: 'render_chart', arguments: args } }], stats: null };
      });
      await send(page, 'Chart');
      assert.equal(await lastAssistant(page).locator('.message-content .tool-card-wrapper').count(), 1);
      assert.equal(await lastAssistant(page).locator('.message-content > .message-error-card').count(), 1);
      const saved = await page.evaluate(async () => {
        const id = window.ChatState.get('sessions').activeId;
        return (await window.ChatStorage.getConversation(id)).history.slice(-2).map(message => message.role);
      });
      assert.deepEqual(saved, ['assistant', 'tool']);

      // El proveedor real de Claude recibe un evento de error dentro del stream SSE: se recarga la
      // página para recuperar el ChatAPI.streamChatCompletion original.
      await page.route(/127\.0\.0\.1:9\/v1\/messages/, route => route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded <b>"}}\n\n'
      }));
      await page.reload({ waitUntil: 'load' });
      await page.waitForFunction(() => document.documentElement.classList.contains('zerochat-ready') && window.ChatState.get('messages').length > 0);
      await page.evaluate(() => {
        window.ChatConfig.updateRuntime({ model: 'test-model', apiUrl: 'http://127.0.0.1:9/v1', apiType: 'openai' });
        const real = window.ChatAPI.streamChatCompletion;
        window.ChatAPI.streamChatCompletion = params => real({ ...params, apiType: 'claude' });
      });
      await send(page, 'Question');
      const card = lastAssistant(page).locator('.message-error-card');
      assert.match(await card.textContent(), new RegExp(await page.evaluate(() => window.ChatI18n.t('err_server_stream_title'))));
      assert.match(await card.textContent(), /Overloaded <b>/);
      assert.equal(await card.locator('.message-error-card-hint').count(), 0, 'Un error del servidor no lleva la pista de conexión');
      assert.equal(await page.evaluate(() => Boolean(window.__probe)), false);
  }));

  test('Browser UI - Enter muestra el pendiente y permite cancelarlo o encolar un adjunto', appPage(async page => {
    const appTitle = await page.title();
    await useProvider(page, async () => {
      window.__turnCalls = (window.__turnCalls || 0) + 1;
      const key = window.__turnCalls === 1 ? '__finishFirst' : '__finishSecond';
      await new Promise(resolve => { window[key] = resolve; });
      return { accumulatedText: 'Hecho', toolCalls: null, stats: null };
    });
    const input = page.locator('#user-input');
    await input.fill('Primero');
    await input.press('Enter');
    await page.waitForFunction(() => window.__finishFirst !== undefined);
    assert.equal(await page.isHidden('#btn-send'), true);
    assert.equal(await page.isVisible('#btn-stop-stream'), true);
    await input.fill('Cancelar este mensaje');
    await input.press('Enter');
    assert.equal(await page.isVisible('#queued-message'), true);
    assert.equal(await page.textContent('#queued-preview'), 'Cancelar este mensaje');
    await input.fill('Borrador');
    await page.click('#btn-cancel-queued');
    assert.equal(await page.isHidden('#queued-message'), true);
    assert.equal(await input.inputValue(), 'Borrador');
    assert.equal(await page.isVisible('#btn-stop-stream'), true);
    await input.fill('');
    // Enter también encola un adjunto sin texto.
    await page.locator('#file-input').setInputFiles({ name: 'nota.txt', mimeType: 'text/plain', buffer: Buffer.from('contenido') });
    await page.locator('.file-chip-name').waitFor();
    await input.press('Enter');
    assert.equal(await page.locator('.file-chip-name').count(), 0);
    assert.equal(await page.textContent('#queued-preview'), 'nota.txt');
    await input.fill('Borrador');
    await input.press('Enter');
    const users = () => page.evaluate(() => window.ChatState.get('messages').filter(m => m.role === 'user').map(m => m.content));
    assert.deepEqual(await users(), ['Primero']);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
      window.__finishFirst();
    });
    await page.waitForFunction(() => window.__finishSecond !== undefined);
    assert.equal(await page.isHidden('#queued-message'), true);
    assert.equal(await page.title(), appTitle, 'No avisa como terminado mientras corre el turno encolado');
    await page.evaluate(() => window.__finishSecond());
    const expectedDoneTitle = await page.evaluate(title => window.ChatI18n.t('tab_alert_done', { title }), appTitle);
    await page.waitForFunction(expected => !window.ChatState.get('streaming').isGenerating && document.title === expected, expectedDoneTitle);
    const sent = await users();
    assert.equal(sent.length, 2);
    assert.match(sent[1], /nota\.txt[\s\S]*contenido/);
    assert.equal(await input.inputValue(), 'Borrador');
    assert.equal(await page.isVisible('#btn-send'), true);
  }));

  test('Browser UI - un fallo descarta solo el pendiente de su pestaña', appPage(async page => {
    const other = await page.context().newPage();
    await other.goto(page.url());
    await waitForAppReady(other);
    for (const [tab, text] of [[page, 'Uno'], [other, 'Dos']]) {
      await useProvider(tab, async () => {
        if (window.__finishTurn) return { accumulatedText: 'Hecho', toolCalls: null, stats: null };
        await new Promise((resolve, reject) => {
          window.__failTurn = () => reject(new Error('Overloaded'));
          window.__finishTurn = resolve;
        });
        return { accumulatedText: 'Hecho', toolCalls: null, stats: null };
      });
      await tab.fill('#user-input', 'Inicio');
      await tab.press('#user-input', 'Enter');
      await tab.waitForFunction(() => typeof window.__failTurn === 'function');
      await tab.fill('#user-input', text);
      await tab.press('#user-input', 'Enter');
    }
    await page.evaluate(() => window.__failTurn());
    await page.locator('#btn-send').waitFor();
    await page.waitForFunction(() => document.querySelector('.message-error-card'));
    await page.locator('#queued-message').waitFor({ state: 'hidden' });
    assert.equal(await other.isVisible('#queued-message'), true);
    assert.equal(await page.evaluate(() => window.ChatState.get('messages').filter(m => m.role === 'user').length), 1);
    await other.evaluate(() => window.__finishTurn());
    await other.waitForFunction(() => window.ChatState.get('messages').some(m => m.role === 'user' && m.content === 'Dos'));
  }));

  test('Browser UI - el resultado real de cada turno pone el punto del perfil activo', appPage(async page => {
      const check = () => page.evaluate(() => window.ChatState.get('ui').profileCheck);
      await page.waitForFunction(() => window.ChatState.get('ui').profileCheck.status !== 'checking');
      await page.evaluate(() => window.ChatState.setProfileCheck({ status: 'error', reason: 'unreachable', message: 'x' }));
      await useProvider(page, async () => ({ accumulatedText: 'Hola', toolCalls: null, stats: null }));
      await send(page, 'Hola');
      assert.equal((await check()).status, 'ready', 'El modelo respondió aunque la comprobación fallara');
      await useProvider(page, async () => { throw Object.assign(new Error('Invalid key'), { modelUnavailable: true, status: 401 }); });
      await send(page, 'Otra');
      assert.deepEqual(await check(), { status: 'error', reason: 'auth', message: 'Invalid key' });
  }));

  test('Browser UI - una respuesta cortada conserva el texto y avisa, y parar a mitad conserva el mensaje del usuario', appPage(async page => {
      await useProvider(page, async () => ({ accumulatedText: 'Parcial', toolCalls: null, stats: null, truncated: true }));
      await send(page, 'Hola');
      assert.match(await lastAssistant(page).locator('.message-content').textContent(), /Parcial/);
      assert.equal(await lastAssistant(page).locator('.message-notice').textContent(), await page.evaluate(() => window.ChatI18n.t('chat_response_truncated')));
      assert.equal(await page.evaluate(() => window.ChatState.get('messages').at(-1).content), 'Parcial');

      await page.click('#btn-sidebar-new-chat');
      await page.waitForFunction(() => window.ChatState.get('messages').length === 1);
      await useProvider(page, params => new Promise((_resolve, reject) => {
        params.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }));
      await page.fill('#user-input', 'Detén la tarea');
      await page.click('#btn-send');
      await page.waitForFunction(() => window.ChatState.get('streaming').isGenerating);
      await page.fill('#user-input', 'No enviar');
      await page.press('#user-input', 'Enter');
      await page.click('#btn-stop-stream');
      assert.equal(await page.isHidden('#queued-message'), true);
      await page.waitForFunction(() => !window.ChatState.get('streaming').isGenerating);
      assert.deepEqual(await page.evaluate(() => window.ChatState.get('messages').filter(m => m.role === 'user').map(m => m.content)), ['Detén la tarea']);
      assert.equal(await page.evaluate(() => window.ChatState.isConversationBusy()), false);
      assert.equal(await savedSessions(page), 2);
  }));

  test('Browser UI - con el modo proyecto, las normas y el estado se releen antes de cada turno', appPage(async page => {
      await useProvider(page, async () => ({ accumulatedText: 'Hecho', toolCalls: null, stats: null }));
      await page.evaluate(() => {
        const context = window.ChatProjectContext;
        const original = context.readTurnProjectContext;
        window.__turnReads = 0;
        context.readTurnProjectContext = (config, ...args) => {
          if (window.ChatState.get('streaming').isGenerating && config?.projectMode === true) window.__turnReads += 1;
          return original(config, ...args);
        };
      });
      for (const [projectMode, expected] of [[true, 1], [false, 0]]) {
        await page.evaluate(mode => { window.__turnReads = 0; window.ChatConfig.updateRuntime({ projectMode: mode }); }, projectMode);
        await send(page, 'Hola');
        assert.equal(await page.evaluate(() => window.__turnReads), expected, `projectMode=${projectMode}`);
      }
  }));

  test('Browser UI - cada paso con herramientas queda guardado antes de que termine el turno', appPage(async page => {
      await page.evaluate(() => {
        window.ChatConfig.updateRuntime({ enabledTools: { ...window.ChatConfig.getActive().enabledTools, execute_javascript: true } });
        let step = 0;
        window.ChatAPI.streamChatCompletion = () => {
          step += 1;
          if (step === 1) {
            return Promise.resolve({ accumulatedText: '', stats: null,
              toolCalls: [{ id: 'call_js', type: 'function', function: { name: 'execute_javascript', arguments: JSON.stringify({ code: 'return 6 * 7;' }) } }] });
          }
          // El segundo paso no termina hasta que la prueba lo suelta: lo guardado es solo el primero.
          return new Promise(resolve => { window.__finishTurn = () => resolve({ accumulatedText: 'Son 42.', toolCalls: [], stats: null }); });
        };
      });
      await page.fill('#user-input', 'Calcula');
      await page.click('#btn-send');
      await page.waitForFunction(() => typeof window.__finishTurn === 'function');
      const saved = await page.waitForFunction(async () => {
        const id = window.ChatState.get('sessions').activeId;
        const history = (await window.ChatStorage.getConversation(id))?.history || [];
        return history.some(message => message.role === 'tool' && message.name === 'execute_javascript') && history.map(message => message.role);
      });
      assert.deepEqual(await saved.jsonValue(), ['system', 'user', 'assistant', 'tool']);
      assert.equal(await page.evaluate(() => window.ChatState.get('streaming').isGenerating), true);

      await page.evaluate(() => window.__finishTurn());
      await page.waitForFunction(() => !window.ChatState.get('streaming').isGenerating);
      const final = await page.evaluate(async () => (await window.ChatStorage.getConversation(window.ChatState.get('sessions').activeId)).history);
      assert.equal(final.at(-1).content, 'Son 42.');
  }));

  test('Browser UI - borrar todos los datos pide confirmación, detiene la generación, limpia y recarga; si falla avisa sin recargar', appPage(async page => {
      await useProvider(page, async () => ({ accumulatedText: 'ok', toolCalls: null, stats: null }));
      await send(page, 'Conversación a borrar');
      assert.equal(await savedSessions(page), 1);
      await page.click('#btn-open-settings');

      // Cancelar no toca nada.
      await page.locator('#sidebar-view-settings #btn-clear-all-data').click();
      await page.waitForFunction(() => document.getElementById('notice-dialog').open);
      await page.click('#notice-cancel');
      await page.waitForFunction(() => !document.getElementById('notice-dialog').open);
      assert.equal(await savedSessions(page), 1);

      // Si el borrado falla se avisa con el motivo y la página no se recarga.
      await page.evaluate(() => {
        window.__beforeReload = true;
        window.ChatStorage.clearAllStorage = async () => false;
        window.ChatStorage.getLastClearAllStorageError = () => 'IndexedDB blocked';
      });
      await page.locator('#sidebar-view-settings #btn-clear-all-data').click();
      await page.waitForFunction(() => document.getElementById('notice-dialog').open);
      await page.click('#notice-accept');
      await page.waitForFunction(() => document.getElementById('notice-dialog').open && /IndexedDB blocked/.test(document.getElementById('notice-message').textContent));
      assert.equal(await page.textContent('#notice-message'), await page.evaluate(() => window.ChatI18n.t('clear_all_data_failed_detail', { detail: 'IndexedDB blocked' })));
      await page.click('#notice-accept');
      assert.equal(await page.evaluate(() => window.__beforeReload), true, 'Sin recarga');

      // Con el almacenamiento real: detiene la generación en curso, borra y recarga.
      await page.reload({ waitUntil: 'load' });
      await page.waitForFunction(() => document.documentElement.classList.contains('zerochat-ready') && window.ChatState.get('messages').length > 0);
      await useProvider(page, params => new Promise((_resolve, reject) => {
        params.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }));
      await page.fill('#user-input', 'En curso');
      await page.click('#btn-send');
      await page.waitForFunction(() => window.ChatState.get('streaming').isGenerating);
      await page.click('#btn-open-settings');
      await page.locator('#sidebar-view-settings #btn-clear-all-data').evaluate(button => button.click());
      await page.waitForFunction(() => document.getElementById('notice-dialog').open);
      await Promise.all([page.waitForEvent('load'), page.click('#notice-accept')]);
      await page.waitForFunction(() => document.documentElement.classList.contains('zerochat-ready') && window.ChatState.get('messages').length > 0);
      assert.equal(await savedSessions(page), 0, 'Las conversaciones se han borrado');
  }));

  test('Browser UI - título y favicon avisan cuando un turno termina o pide permiso en segundo plano y se limpian al volver, y cuentan las conversaciones que necesitan atención', appPage({
    beforeGoto: async page => { await page.clock.install(); }
  }, async page => {
      const setHidden = hidden => page.evaluate(value => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
        document.dispatchEvent(new Event('visibilitychange'));
      }, hidden);
      const appTitle = await page.title();
      const baseFavicon = await page.getAttribute('#app-favicon', 'href');
      assert.ok(baseFavicon.startsWith('data:image/svg+xml,'));
      assert.ok(!decodeURIComponent(baseFavicon).includes('<circle'));

      // 1. Fin de turno en segundo plano: añade un aviso al título de la aplicación y un punto verde al favicon.
      await page.evaluate(() => {
        window.ChatAPI.streamChatCompletion = () => new Promise(resolve => { window.__resolveTurn = resolve; });
      });
      await page.fill('#user-input', 'Segundo plano');
      await page.click('#btn-send');
      await page.waitForFunction(() => window.ChatState.get('streaming').isGenerating);
      await setHidden(true);
      await page.evaluate(() => window.__resolveTurn({ accumulatedText: 'Hecho', toolCalls: null, stats: null }));
      await page.waitForFunction(() => !window.ChatState.get('streaming').isGenerating);
      const expectedDoneTitle = await page.evaluate(title => window.ChatI18n.t('tab_alert_done', { title }), appTitle);
      await page.waitForFunction(expected => document.title === expected, expectedDoneTitle);
      const doneFavicon = decodeURIComponent(await page.getAttribute('#app-favicon', 'href'));
      assert.ok(doneFavicon.includes('<circle'));

      // Al volver a la pestaña, se restaura el título de la aplicación y su favicon.
      await setHidden(false);
      assert.equal(await page.title(), appTitle);
      assert.ok(!decodeURIComponent(await page.getAttribute('#app-favicon', 'href')).includes('<circle'));

      // 2. Cancelar en segundo plano no muestra aviso de turno terminado.
      await useProvider(page, params => new Promise((_resolve, reject) => {
        params.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }));
      await page.fill('#user-input', 'Cancelar');
      await page.click('#btn-send');
      await page.waitForFunction(() => window.ChatState.get('streaming').isGenerating);
      await setHidden(true);
      await page.evaluate(() => window.ChatGenerationController.handleStopGeneration());
      await page.waitForFunction(() => !window.ChatState.get('streaming').isGenerating);
      assert.equal(await page.title(), appTitle);

      // 3. Petición de permiso en segundo plano prevalece sobre "Listo" y se limpia al volver o al responder.
      await page.evaluate(() => {
        const card = window.ChatToolCards.createLiveToolCard('run_command', { command: 'ls' });
        document.getElementById('messages-list').appendChild(card);
        window.__authCard = card;
        window.__pendingAuth = window.ChatToolCards.promptToolAuthorization(card, { function: { name: 'run_command' } }, { args: { command: 'ls' } });
        window.ChatTabAlert.notifyDone();
      });
      assert.equal(await page.title(), await page.evaluate(title => window.ChatI18n.t('tab_alert_permission', { title }), appTitle));
      assert.ok(decodeURIComponent(await page.getAttribute('#app-favicon', 'href')).includes('<circle'));

      await setHidden(false);
      assert.equal(await page.title(), appTitle);
      assert.ok(!decodeURIComponent(await page.getAttribute('#app-favicon', 'href')).includes('<circle'));
      await page.evaluate(() => {
        window.__authCard.querySelector('.btn-auth-deny').click();
        return window.__pendingAuth;
      });

      // Abrir una conversación guardada conserva el título de la aplicación.
      const chatId = await page.evaluate(() => window.ChatState.get('sessions').activeId);
      await page.click('#btn-sidebar-new-chat');
      await page.waitForFunction(id => window.ChatState.get('sessions').activeId !== id, chatId);
      await page.click(`.sidebar-chat-item[data-session-id="${chatId}"]`);
      await page.waitForFunction(id => window.ChatState.get('sessions').activeId === id, chatId);
      assert.equal(await page.title(), appTitle);
      await page.click('#btn-sidebar-new-chat');
      await page.waitForFunction(id => window.ChatState.get('sessions').activeId !== id, chatId);
      const baseTitle = appTitle;

      // 4. Conversaciones de cualquier proyecto que necesitan atención: tarjeta sobre el compositor, número en el título
      // y punto en el favicon (rojo si alguna falló); con la pestaña oculta, si llega una nueva el título alterna con el
      // aviso hasta volver a ella.
      const tr = (key, params) => page.evaluate(([key, params]) => window.ChatI18n.t(key, params), [key, params]);
      const setRuns = runs => page.evaluate(runs => window.ChatState.set('mcp', { ...window.ChatState.get('mcp'), serverRuns: runs }), runs);
      await page.evaluate(() => {
        const sessions = window.ChatState.get('sessions');
        window.ChatState.set('sessions', { ...sessions, list: [...sessions.list,
          { id: 'at1', title: 'Espera', project: '/repo/otro', updatedAt: Date.now() },
          { id: 'at2', title: 'Informe', agent: 'informes.diario', updatedAt: Date.now() }] });
      });
      const waiting = { conversationId: 'at1', runId: 'r1', status: 'needs_input' };
      await setRuns([waiting]);
      const chatsDetail = await tr('attention_notice_chats', { detail: await tr('attention_notice_waiting', { count: 1 }) });
      assert.deepEqual(await page.$eval('#attention-notice', notice => [notice.hidden, notice.textContent.trim()]),
        [false, await tr('attention_notice', { groups: chatsDetail })]);
      assert.equal(await page.title(), `(1) ${baseTitle}`);
      // Cerrarlo oculta solo la tarjeta, hasta que aparezca algo que no estaba.
      await page.click('#btn-dismiss-attention');
      assert.equal(await page.isHidden('#attention-notice'), true);
      assert.equal(await page.title(), `(1) ${baseTitle}`);
      await setRuns([{ ...waiting }]);
      assert.equal(await page.isHidden('#attention-notice'), true);
      const danger = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--danger').trim());
      assert.ok(!decodeURIComponent(await page.getAttribute('#app-favicon', 'href')).includes(`fill="${danger}"`));

      await setHidden(true);
      await setRuns([waiting, { conversationId: 'at2', runId: 'r2', status: 'error' }]);
      assert.ok(decodeURIComponent(await page.getAttribute('#app-favicon', 'href')).includes(`fill="${danger}"`));
      assert.equal(await page.isHidden('#attention-notice'), false, 'Una conversación nueva vuelve a mostrar la tarjeta cerrada');
      const agentsDetail = await tr('attention_notice_agents', { detail: await tr('attention_notice_error', { count: 1 }) });
      assert.equal(await page.textContent('#attention-notice-text'), await tr('attention_notice', { groups: `${agentsDetail} · ${chatsDetail}` }));
      await page.clock.runFor(1600);
      await page.waitForFunction(expected => document.title === expected, await tr('tab_alert_attention', { count: 2, title: baseTitle }));

      await setHidden(false);
      assert.equal(await page.title(), `(2) ${baseTitle}`);
      await setRuns([]);
      assert.equal(await page.title(), baseTitle);
      assert.equal(await page.isHidden('#attention-notice'), true);
      assert.ok(!decodeURIComponent(await page.getAttribute('#app-favicon', 'href')).includes('<circle'));

      // 5. Tarjeta de plan (update_plan) sobre el compositor: goal en cabecera, tareas + notas sin casilla,
      // eliminación en mitad del turno, ciclo de vida (se cierra al terminar turno y sobrevive a ask_user) y scroll.
      assert.equal(await page.isHidden('#plan-card'), true);
      const xssItem = '<img src=x onerror="window.__planXss=true">Paso seguro';
      await page.evaluate(text => {
        const longHistory = Array.from({ length: 12 }, (_, idx) => ({
          role: idx % 2 === 0 ? 'user' : 'assistant',
          content: `Mensaje ${idx}\n${'Texto de relleno para llenar el chat. '.repeat(12)}`
        }));
        window.ChatState.replaceMessages([
          ...longHistory,
          { role: 'user', content: 'Planifica' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: 'p1',
              type: 'function',
              function: {
                name: 'update_plan',
                arguments: JSON.stringify({
                  goal: 'Refactorizar módulo de pagos',
                  items: [
                    { text: 'Hecho confirmado sin casilla' },
                    { text: 'Analizar', status: 'done' },
                    { text, status: 'in_progress' },
                    { text: 'Verificar', status: 'pending' }
                  ]
                })
              }
            }]
          },
          { role: 'tool', tool_call_id: 'p1', name: 'update_plan', content: '{"ok":true,"count":4}' }
        ]);
      }, xssItem);

      assert.equal(await page.isHidden('#plan-card'), false);
      assert.equal(await page.textContent('#plan-card-title'), 'Refactorizar módulo de pagos');
      assert.equal(await page.textContent('#plan-card-summary'), '1/3');
      assert.equal(await page.locator('#plan-card-list .plan-item').count(), 4);
      assert.equal(await page.locator('#plan-card-list .plan-item-note').count(), 1);
      assert.equal(await page.locator('#plan-card-list .plan-item-note .plan-item-marker').count(), 0);
      assert.equal(await page.locator('#plan-card-list .plan-item-remove').count(), 0, 'Sin turno en marcha no muestra botones de quitar');
      assert.equal(await page.evaluate(() => Boolean(window.__planXss)), false);
      assert.equal(await page.locator('#plan-card-list .plan-item-in-progress .plan-item-text').textContent(), xssItem);

      // Durante un turno en marcha, muestra × solo en notas y pasos pendientes y permite quitarlos al instante.
      await page.evaluate(() => window.ChatState.set('streaming', { isGenerating: true }));
      assert.equal(await page.locator('#plan-card-list .plan-item-remove').count(), 2);
      await page.click('#plan-card-list .plan-item-pending .plan-item-remove');
      assert.equal(await page.locator('#plan-card-list .plan-item').count(), 3);
      assert.equal(await page.textContent('#plan-card-summary'), '1/2');
      await page.evaluate(() => window.ChatState.set('streaming', { isGenerating: false }));

      // Plegar muestra el paso en curso en la cabecera de una línea y oculta la lista; al desplegar de nuevo
      // estando al final del chat, el scroll se mantiene pegado al final sin tapar el último mensaje.
      await page.click('#btn-toggle-plan');
      assert.equal(await page.isHidden('#plan-card-list'), true);
      assert.ok((await page.textContent('#plan-card-summary')).includes('1/2 · '));
      await page.evaluate(() => window.ChatUIConversation.scrollToBottom(document.getElementById('messages-list'), { force: true }));
      await page.click('#btn-toggle-plan');
      assert.equal(await page.isHidden('#plan-card-list'), false);
      await page.waitForFunction(() => {
        const list = document.getElementById('messages-list');
        return (list.scrollHeight - list.scrollTop - list.clientHeight) <= 40;
      });

      // Solo notas (sin goal ni status): vuelve al título por defecto y muestra contador de notas.
      await page.evaluate(() => {
        window.ChatState.replaceMessages([
          ...window.ChatState.get('messages'),
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'p_notes', type: 'function', function: { name: 'update_plan', arguments: JSON.stringify({ items: [{ text: 'Nota 1' }, { text: 'Nota 2' }] }) } }]
          },
          { role: 'tool', tool_call_id: 'p_notes', name: 'update_plan', content: '{"ok":true,"count":2}' }
        ]);
      });
      assert.equal(await page.textContent('#plan-card-title'), await tr('plan_card_title'));
      assert.equal(await page.textContent('#plan-card-summary'), await tr('tool_update_plan_notes', { count: 2 }));

      // Pausa por ask_user conserva la tarjeta durante la espera y tras contestar; cerrar turno la oculta.
      await page.evaluate(() => {
        window.ChatState.replaceMessages([
          ...window.ChatState.get('messages'),
          { role: 'assistant', content: '', tool_calls: [{ id: 'a1', type: 'function', function: { name: 'ask_user', arguments: '{"question":"¿Sigo?"}' } }] },
          { role: 'tool', tool_call_id: 'a1', name: 'ask_user', content: '{"status":"shown_to_user","endTurn":true}' }
        ]);
      });
      assert.equal(await page.isHidden('#plan-card'), false);
      await page.evaluate(() => {
        window.ChatState.replaceMessages([...window.ChatState.get('messages'), { role: 'user', content: 'Sí' }]);
      });
      assert.equal(await page.isHidden('#plan-card'), false);
      await page.evaluate(() => {
        window.ChatState.replaceMessages([...window.ChatState.get('messages'), { role: 'assistant', content: 'Terminado.' }]);
      });
      assert.equal(await page.isHidden('#plan-card'), true);

      // 6. Panel de logs: puntito rojo solo en error con panel cerrado (se quita al abrir) y pestaña Errores (error + warning).
      assert.equal(await page.$eval('#btn-toggle-debug', el => el.classList.contains('has-error')), false);
      await page.evaluate(() => {
        window.ChatDebug.addLog('thinking', 'pensando...');
        window.ChatDebug.addLog('warning', 'aviso menor');
      });
      assert.equal(await page.$eval('#btn-toggle-debug', el => el.classList.contains('has-error')), false, 'Un warning no enciende el puntito rojo');
      await page.evaluate(() => window.ChatDebug.addLog('error', 'fallo real'));
      assert.equal(await page.$eval('#btn-toggle-debug', el => el.classList.contains('has-error')), true);

      await page.click('#btn-toggle-debug');
      assert.equal(await page.isHidden('#debug-panel'), false);
      assert.equal(await page.isHidden('#btn-toggle-debug'), true);
      assert.equal(await page.$eval('#btn-toggle-debug', el => el.classList.contains('has-error')), false);

      await page.click('[data-debug-tab="errors"]');
      const visibleTypes = await page.$$eval('#debug-log-content .debug-entry', nodes => (
        nodes.filter(node => !node.hidden).map(node => node.dataset.type)
      ));
      assert.deepEqual(visibleTypes, ['warning', 'error']);

      await page.click('#btn-close-debug');
      assert.equal(await page.isHidden('#debug-panel'), true);
      assert.equal(await page.isHidden('#btn-toggle-debug'), false);
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'btn-toggle-debug');

      // Un bucle inocuo de ResizeObserver se registra como warning (no enciende has-error).
      const roEntry = await page.evaluate(() => {
        window.dispatchEvent(new ErrorEvent('error', { message: 'ResizeObserver loop completed with undelivered notifications.' }));
        const entries = [...document.querySelectorAll('#debug-log-content .debug-entry')];
        const last = entries[entries.length - 1];
        return {
          hasError: document.getElementById('btn-toggle-debug').classList.contains('has-error'),
          type: last?.dataset.type || '',
          text: last?.textContent || ''
        };
      });
      assert.equal(roEntry.hasError, false);
      assert.equal(roEntry.type, 'warning');
      assert.match(roEntry.text, /ResizeObserver loop/);

      // 7. Métricas persistidas en historial: pie multi-llamada vs simple, supervisión de agente y totales en telemetría.
      await page.evaluate(async () => {
        const history = [
          { id: 'u_m0', role: 'user', content: 'Hola' },
          { id: 'a_m0_final', role: 'assistant', content: 'Buenas.', stats: { promptTokens: 500, completionTokens: 50, tokens: 50, cachedTokens: 200, ttftSec: '0.30', tokensPerSec: '55.0', totalSec: '0.90' } },
          { id: 'u_m1', role: 'user', content: 'Informe diario' },
          { id: 'a_m1_turn_0_assistant', role: 'assistant', content: null, tool_calls: [{ id: 'tc1', function: { name: 'search_web', arguments: '{"query":"x"}' } }], stats: { promptTokens: 800, completionTokens: 120, tokens: 120, reasoningTokens: 90, reasoningEstimated: true, cachedTokens: 400, totalSec: '1.10' } },
          { id: 't_m1_turn_0_tool', role: 'tool', tool_call_id: 'tc1', name: 'search_web', content: '{"ok":true}' },
          { id: 'a_m1_final', role: 'assistant', content: 'Resumen listo.', stats: { promptTokens: 1200, completionTokens: 200, tokens: 200, reasoningTokens: 110, cachedTokens: 600, ttftSec: '0.45', tokensPerSec: '40.0', totalSec: '2.40', turnSec: '65.20' } }
        ];
        const session = { id: 'sess_agent_metrics', title: 'Informe', agent: 'informes.diario', createdAt: Date.now(), updatedAt: Date.now() };
        window.ChatState.set('sessions', { activeId: session.id, list: [session] });
        window.ChatState.set('telemetry', { stats: null });
        window.ChatState.replaceMessages(history);
        window.ChatUIConversation.renderSessionMessages(
          { messagesList: document.getElementById('messages-list'), welcomeBanner: document.getElementById('welcome-banner') },
          history,
          { onBranch: () => {}, onDelete: () => {}, onReuse: () => {}, onToolAuthorization: null, resetTelemetry: () => {}, updateTelemetry: () => {} }
        );
        window.ChatUIComposer.renderAgentSupervisionNotice(
          {
            agentSupervisionNotice: document.getElementById('agent-supervision-notice'),
            agentSupervisionText: document.getElementById('agent-supervision-text'),
            btnStopAgent: document.getElementById('btn-stop-agent')
          },
          session.agent,
          { usage: window.ChatMessageTurns.summarizeHistoryUsage(history) }
        );
      });
      const footers = await page.$$eval('.message-stats', els => els.map(el => ({
        calls: el.querySelector('.stat-item-calls')?.textContent.trim() || '',
        ttft: el.querySelector('.stat-item-ttft')?.textContent.trim() || '',
        speed: el.querySelector('.stat-item-speed')?.textContent.trim() || '',
        reasoning: el.querySelector('.stat-item-reasoning')?.textContent.trim() || '',
        reasoningTitle: el.querySelector('.stat-item-reasoning')?.title || ''
      })));
      assert.equal(footers.length, 2);
      // Turno simple (1 llamada): mantiene 1º token y velocidad, sin contador de llamadas.
      assert.equal(footers[0].calls, '');
      assert.ok(footers[0].ttft.length > 0 && footers[0].speed.length > 0);
      // Turno con herramientas (>1 llamada): muestra contador de llamadas, oculta 1º token y velocidad, y muestra razonamiento.
      assert.ok(footers[1].calls.length > 0);
      assert.equal(footers[1].ttft, '');
      assert.equal(footers[1].speed, '');
      assert.ok(footers[1].reasoning.startsWith('~') && footers[1].reasoningTitle.length > 0);
      const supervisionText = await page.$eval('#agent-supervision-text', el => el.textContent);
      assert.match(supervisionText, /informes\.diario/);
      assert.match(supervisionText, /1:06/);
      assert.match(supervisionText, /~/);
      const runningSupervisionText = await page.evaluate(() => {
        window.ChatUIComposer.renderAgentSupervisionNotice(
          {
            agentSupervisionNotice: document.getElementById('agent-supervision-notice'),
            agentSupervisionText: document.getElementById('agent-supervision-text'),
            btnStopAgent: document.getElementById('btn-stop-agent')
          },
          'informes.diario',
          { usage: window.ChatMessageTurns.summarizeHistoryUsage(window.ChatState.get('messages')), running: true }
        );
        return document.getElementById('agent-supervision-text').textContent;
      });
      assert.doesNotMatch(runningSupervisionText, /1:06/);

      // Abrir el panel de telemetría: muestra razonamiento del último paso y la sección de totales rellena.
      // El panel vive en el compositor, oculto al supervisar un agente: se abre con la misma conversación como humana.
      await page.evaluate(() => {
        const sessions = window.ChatState.get('sessions');
        window.ChatState.set('sessions', { ...sessions, list: sessions.list.map(({ agent: _agent, ...session }) => session) });
        window.ChatState.replaceMessages([...window.ChatState.get('messages')]);
      });
      await page.click('#connection-tokens-badge');
      assert.equal(await page.isHidden('#context-hub-popover'), false);
      assert.equal(await page.isHidden('#context-session-section'), false);
      const telemetryPopover = await page.evaluate(() => ({
        turnReasoning: document.getElementById('context-metric-turn-reasoning-val').textContent.trim(),
        sessionCalls: document.getElementById('context-metric-session-calls-val').textContent.trim(),
        sessionPrompt: document.getElementById('context-metric-session-prompt-val').textContent.trim(),
        sessionCached: document.getElementById('context-metric-session-cached-val').textContent.trim(),
        sessionCompletion: document.getElementById('context-metric-session-completion-val').textContent.trim(),
        sessionReasoning: document.getElementById('context-metric-session-reasoning-val').textContent.trim(),
        sessionTime: document.getElementById('context-metric-session-time-val').textContent.trim()
      }));
      assert.notEqual(telemetryPopover.turnReasoning, '-');
      assert.notEqual(telemetryPopover.sessionCalls, '0');
      assert.notEqual(telemetryPopover.sessionPrompt, '0 tok');
      assert.match(telemetryPopover.sessionCached, /%\)/);
      assert.notEqual(telemetryPopover.sessionCompletion, '0 tok');
      assert.ok(telemetryPopover.sessionReasoning.startsWith('~'));
      assert.notEqual(telemetryPopover.sessionTime, '-');
      await page.click('#btn-close-context-popover');
  }));
});
