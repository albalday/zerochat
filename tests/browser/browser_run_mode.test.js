const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createTestBrowser, closeGlobalBrowser, startStaticServer, stopStaticServer, waitForAppReady } = require('../helpers/browser-env.js');

// Ejecución en servidor desde la interfaz web: switch, pasos grabados y reanudación en bandeja HITL.

const BACKEND_PORT = 6391;
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'POST, OPTIONS'
};

describe('Browser UI - ejecución en servidor', { concurrency: 2 }, () => {
  // Un servidor y un navegador para todo el bloque: cada página abre su propio contexto aislado.
  let server;
  let browser;

  before(async () => {
    server = await startStaticServer();
    browser = await createTestBrowser();
  });

  after(async () => {
    await browser?.close();
    if (server) await stopStaticServer(server);
    await closeGlobalBrowser();
  });

  test('Browser UI - Nueva conversación mantiene acotadas las copias del historial', async t => {
    const page = await browser.newPage();
    const warnings = [];
    page.on('console', message => {
      if (message.text().includes('[ChatState] Max re-entrant notification passes reached.')) {
        warnings.push(message.text());
      }
    });
    try {
      await page.goto(`http://127.0.0.1:${server.address().port}/zerochat.html`);
      await waitForAppReady(page);

      const measure = (count, status) => page.evaluate(async ({ count, status }) => {
        const sessionId = 'outgoing';
        const sessions = Array.from({ length: count }, (_, index) => ({
          id: `saved_${index}`, title: 'Saved', updatedAt: Date.now()
        }));
        const running = status === 'running';
        ChatState.replaceConversation({
          sessionId, sessions, messages: running ? [{ id: 'prompt', role: 'user', content: 'sleep' }] : []
        });
        ChatState.set('mcp', { serverRuns: status ? [{ conversationId: sessionId, status }] : [] });
        const frame = () => new Promise(requestAnimationFrame);
        await frame();
        await frame();

        let copies = 0;
        const clone = window.structuredClone;
        window.structuredClone = value => {
          if (value?.list?.length === count && typeof value.activeId === 'string') copies++;
          return clone(value);
        };
        try {
          const startedAt = performance.now();
          document.getElementById('btn-sidebar-new-chat').click();
          await frame();
          await frame();
          return {
            copies,
            elapsedMs: performance.now() - startedAt,
            opened: ChatState.get('sessions').activeId !== sessionId,
            runs: ChatState.get('mcp').serverRuns.map(run => run.status)
          };
        } finally {
          window.structuredClone = clone;
        }
      }, { count, status });

      for (const status of [null, 'completed', 'running']) {
        const small = await measure(100, status);
        const large = await measure(450, status);
        t.diagnostic(`450 sesiones, ${status ?? 'sin ejecución'}: ${Math.round(large.elapsedMs)} ms, ${large.copies} copias`);
        assert.ok(small.opened && large.opened);
        assert.deepEqual(large.runs, status ? [status] : []);
        assert.ok(large.copies <= small.copies + 10, `Copias con 100 y 450 sesiones: ${small.copies} y ${large.copies}`);
      }
      assert.deepEqual(warnings, []);
    } finally {
      await page.close();
    }
  });

  test('Browser UI - Ejecutar en servidor con perfil de servidor: switch, pasos grabados, cambio de chat y reanudación de permisos y ask_user', async () => {
    const page = await browser.newPage();
    const savedConversations = new Map();
    const startCalls = [];
    const cancelCalls = [];
    const rpcMethods = [];
    let currentRuns = [];
    let serverDown = false;
    let startGate = null;
    let releaseStart = null;

    const json = (route, body) => route.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: JSON.stringify(body) });
    await page.route(`http://127.0.0.1:${BACKEND_PORT}/**`, async route => {
      if (serverDown) return route.abort();
      const request = route.request();
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
      const { id, method, params } = JSON.parse(request.postData());
      rpcMethods.push(method);
      const reply = result => json(route, { jsonrpc: '2.0', id, result });
      const liveState = () => ({
        serverId: 'srv-run-mode-test',
        cwd: '/tmp/run',
        jobs: [],
        exit_on_close: false,
        servers: [],
        runs: currentRuns
      });
      if (method === 'initialize') {
        return reply({
          protocolVersion: '2024-11-05',
          serverInfo: { name: 'ZeroChat Local Server', version: '9.5', cwd: '/tmp/run', os: 'linux' },
          capabilities: { tools: {} },
          liveState: liveState()
        });
      }
      if (method === 'zerochat/heartbeat') return reply(liveState());
      if (method === 'zerochat/profiles/list') {
        return reply({
          profiles: [{
            id: 'profile:server',
            name: 'server',
            hasApiKey: false,
            updatedAt: 1000,
            settings: { apiUrl: 'http://127.0.0.1:9/v1', apiType: 'openai', model: 'server-model' }
          }]
        });
      }
      if (method === 'zerochat/conversations/list') {
        const list = [...savedConversations.values()].map(({ history: _h, ...meta }) => meta);
        return reply({ conversations: list });
      }
      if (method === 'zerochat/conversations/get') {
        return reply({ conversation: savedConversations.get(params.id) || null });
      }
      if (method === 'zerochat/conversations/save') {
        const record = { ...params.conversation, history: params.messages || params.conversation.history || [] };
        savedConversations.set(record.id, record);
        return reply({ conversation: record });
      }
      if (method === 'zerochat/conversations/delete') {
        savedConversations.delete(params.id);
        return reply({ deleted: true });
      }
      if (method === 'tools/list') {
        return reply({
          tools: ['run_command', 'write_file'].map(name => ({
            name,
            description: name,
            inputSchema: { type: 'object', properties: {} }
          }))
        });
      }
      if (method === 'zerochat/run/start') {
        startCalls.push(params);
        if (startGate) await startGate;
        const runId = `srv_run_${startCalls.length}`;
        currentRuns = [{
          conversation_id: params.conversation_id,
          run_id: runId,
          status: 'running',
          step_text: '1',
          conversation_updated_at: savedConversations.get(params.conversation_id)?.updatedAt ?? null
        }];
        return reply({ run_id: runId, conversation_id: params.conversation_id, status: 'running' });
      }
      if (method === 'zerochat/run/cancel') {
        cancelCalls.push(params);
        currentRuns = currentRuns.filter(r => r.conversation_id !== params.conversation_id);
        return reply({ cancelled: true });
      }
      return json(route, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported ${method}` } });
    });

    const fragment = new URLSearchParams({ token: 'srv-token', host: '127.0.0.1', port: String(BACKEND_PORT) });
    await page.goto(`http://127.0.0.1:${server.address().port}/zerochat.html#${fragment}`, { waitUntil: 'load' });
    await page.waitForFunction(() => document.documentElement.classList.contains('zerochat-ready') &&
      window.ChatState.get('mcp').status === 'connected' &&
      window.ChatProfileRepository.get('profile:server') !== null);

    await page.evaluate(async () => {
      await window.ChatUIProfiles.activateConnectionProfile('profile:server');
      window.ChatUIProfiles.setServerMode(true);
      window.ChatConfig.updateRuntime({ subagents: true });
    });
    assert.equal(await page.locator('#active-profile-trigger.server-mode').count(), 1);
    assert.equal((await page.locator('#active-profile-name').textContent()).trim(), 'server');
    await page.locator('#user-input').fill('Analiza el repositorio');
    await page.locator('#btn-send').click();

    await page.waitForFunction(() => (
      document.querySelector('.server-run-live-wrapper') !== null
      && window.ChatState.get('mcp').serverRuns.some(run => run.runId === 'srv_run_1')
    ));
    const activeConvId = await page.evaluate(() => window.ChatState.get('sessions').activeId);
    assert.equal(startCalls.length, 1);
    assert.equal(startCalls[0].conversation_id, activeConvId);
    assert.equal(startCalls[0].profile, 'profile:server');
    assert.equal(startCalls[0].subagents, true);

    // Un paso que la ejecución graba llega con el siguiente latido: la página recarga la conversación grabada
    // sin cerrar el diálogo abierto (p. ej. un secreto a medio escribir) ni quitar los adjuntos del compositor.
    await page.evaluate(() => {
      window.ChatState.setAttachments([{ name: 'notas.txt', content: 'hola', size: 4 }]);
      window.__secretPrompt = window.ChatDialogs.prompt('Valor del secreto', '', { inputType: 'password' });
    });
    await page.locator('#notice-input').fill('s3cret');
    const runningRecord = savedConversations.get(activeConvId);
    runningRecord.history.push({ id: 'srv_step_1', role: 'assistant', content: 'Analizando **código**' });
    runningRecord.updatedAt += 1000;
    const otherRun = { conversation_id: 'other_run', run_id: 'other', status: 'running' };
    currentRuns = [...currentRuns, otherRun];
    await page.evaluate(() => window.ChatMCP.manager.readLiveState());
    currentRuns = [
      { ...currentRuns[0], conversation_updated_at: runningRecord.updatedAt },
      { ...otherRun, status: 'completed' }
    ];
    await page.evaluate(() => window.ChatMCP.manager.readLiveState());
    await page.waitForFunction(() => document.querySelector('.message-wrapper.assistant:not(.server-run-live-wrapper) strong')?.textContent === 'código');
    assert.deepEqual(await page.evaluate(() => ({
      dialogOpen: document.getElementById('notice-dialog').open,
      typed: document.getElementById('notice-input').value,
      attachments: window.ChatState.get('ui').attachedFiles.map(file => file.name)
    })), { dialogOpen: true, typed: 's3cret', attachments: ['notas.txt'] });
    await page.locator('#notice-accept').click();
    assert.equal(await page.evaluate(() => window.__secretPrompt), 's3cret');
    await page.evaluate(() => window.ChatState.setAttachments([]));
    const liveView = await page.evaluate(() => ({
      banner: document.querySelector('.server-run-banner-title')?.textContent,
      step: document.querySelector('.server-run-step')?.textContent,
      heartbeatActive: window.ChatMCP.manager.liveWatchAbort !== null,
      sendHidden: document.getElementById('btn-send').hidden,
      stopVisible: !document.getElementById('btn-stop-stream').hidden,
      sidebarRunningIcon: Boolean(document.querySelector(`.sidebar-chat-item[data-session-id="${window.ChatState.get('sessions').activeId}"] .sidebar-chat-status-icon.running`))
    }));
    assert.deepEqual(liveView, {
      banner: 'Ejecutándose en el servidor',
      step: '1',
      heartbeatActive: true,
      sendHidden: true,
      stopVisible: true,
      sidebarRunningIcon: true
    });

    // Permite abrir una conversación nueva mientras la primera sigue corriendo en el servidor.
    await page.fill('#user-input', 'Solo en el chat original');
    await page.press('#user-input', 'Enter');
    assert.equal(await page.locator('#user-input').inputValue(), '');
    assert.equal(await page.textContent('#queued-preview'), 'Solo en el chat original');
    const beforeNewChat = rpcMethods.length;
    const keepsLiveWatch = await page.evaluate(async () => {
      const manager = window.ChatMCP.manager;
      manager.scheduleLiveWatch(25000);
      const watch = manager.liveWatchAbort;
      document.getElementById('btn-sidebar-new-chat').click();
      await new Promise(requestAnimationFrame);
      return manager.liveWatchAbort === watch && !watch.signal.aborted;
    });
    assert.equal(keepsLiveWatch, true);
    await page.waitForFunction(prevId => window.ChatState.get('sessions').activeId !== prevId, activeConvId);
    assert.equal(await page.isHidden('#queued-message'), true);
    const newSessionView = await page.evaluate(() => ({
      liveWrapper: Boolean(document.querySelector('.server-run-live-wrapper')),
      sendHidden: document.getElementById('btn-send').hidden,
      stopHidden: document.getElementById('btn-stop-stream').hidden
    }));
    assert.deepEqual(newSessionView, { liveWrapper: false, sendHidden: false, stopHidden: true });
    assert.deepEqual(rpcMethods.slice(beforeNewChat), [], 'Crear el chat vacío no emite peticiones al backend');

    // Volver a la conversación en ejecución restaura su vista en vivo.
    await page.locator(`.sidebar-chat-item[data-session-id="${activeConvId}"]`).evaluate(el => el.click());
    await page.waitForFunction(id => window.ChatState.get('sessions').activeId === id, activeConvId);
    assert.equal(await page.locator('.server-run-live-wrapper').count(), 1);

    const setHidden = hidden => page.evaluate(value => {
      Object.defineProperty(document, 'hidden', { configurable: true, value });
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: value ? 'hidden' : 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    await setHidden(true);

    // La ejecución en el servidor se pausa pidiendo permiso de write_file (needs_input).
    const convRecord = savedConversations.get(activeConvId);
    convRecord.history.push(
      {
        id: 'msg_ast_1_turn_0_assistant',
        role: 'assistant',
        content: 'Necesito escribir un archivo.',
        tool_calls: [{ id: 'call_w1', type: 'function', function: { name: 'write_file', arguments: '{"path":"out.txt","content":"hola"}' } }]
      },
      {
        id: 'msg_ast_1_turn_0_tool_call_w1',
        role: 'tool',
        tool_call_id: 'call_w1',
        name: 'write_file',
        content: JSON.stringify({ success: false, awaitingApproval: true, error: 'Execution paused waiting for user authorization.' })
      }
    );
    currentRuns = [{
      conversation_id: activeConvId,
      run_id: 'srv_run_1',
      status: 'needs_input',
      pending: { kind: 'tool_approval', text: 'write_file' }
    }];
    await setHidden(false);
    await page.waitForFunction(() => document.querySelector('.tool-card-auth-prompt .btn-auth-allow-once') !== null);

    const pausedView = await page.evaluate(id => ({
      liveWrapper: Boolean(document.querySelector('.server-run-live-wrapper')),
      needsInputIcon: Boolean(document.querySelector(`.sidebar-chat-item[data-session-id="${id}"] .sidebar-chat-status-icon.needs-input`)),
      authPrompt: Boolean(document.querySelector('.tool-card-auth-prompt'))
    }), activeConvId);
    assert.deepEqual(pausedView, { liveWrapper: false, needsInputIcon: true, authPrompt: true });

    // Al pulsar "Permitir una vez", retira el paso pausado y relanza la ejecución en el servidor con esa decisión.
    await page.locator('.tool-card-auth-prompt .btn-auth-allow-once').click();
    await page.waitForFunction(() => (
      document.querySelector('.server-run-live-wrapper') !== null
      && window.ChatState.get('mcp').serverRuns.some(run => run.runId === 'srv_run_2')
    ));
    assert.equal(startCalls.length, 2);
    // La decisión viaja con los argumentos de la llamada aprobada: solo vale para ella.
    assert.deepEqual(startCalls[1].tool_security.tool_decision, { toolName: 'write_file', args: { path: 'out.txt', content: 'hola' }, decision: 'allow_once' });

    // Ahora el servidor pausa en ask_user y el usuario responde pulsando una opción.
    const convAfterResume = savedConversations.get(activeConvId);
    convAfterResume.history.push(
      {
        id: 'msg_ast_2_turn_0_assistant',
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_ask_1', type: 'function', function: { name: 'ask_user', arguments: JSON.stringify({ question: '¿Qué entorno usar?', options: [{ label: 'Producción' }, { label: 'Staging' }] }) } }]
      },
      {
        id: 'msg_ast_2_turn_0_tool_call_ask_1',
        role: 'tool',
        tool_call_id: 'call_ask_1',
        name: 'ask_user',
        content: JSON.stringify({ status: 'shown_to_user', note: 'The user\'s answer will arrive as the next user message.' })
      }
    );
    currentRuns = [{
      conversation_id: activeConvId,
      run_id: 'srv_run_2',
      status: 'needs_input',
      pending: { kind: 'ask_user', text: '¿Qué entorno usar?' }
    }];
    await page.evaluate(() => window.ChatMCP.manager.readLiveState());
    await page.waitForFunction(() => {
      const btn = document.querySelector('.ask-user-option[data-ask-option="Staging"]');
      return btn && !btn.disabled;
    });
    await page.locator('.ask-user-option[data-ask-option="Staging"]').click();
    await page.waitForFunction(() => (
      document.querySelector('.server-run-live-wrapper') !== null
      && window.ChatState.get('mcp').serverRuns.some(run => run.runId === 'srv_run_3')
    ));
    assert.equal(startCalls.length, 3);
    assert.equal(savedConversations.get(activeConvId).history.at(-1).content, 'Staging');

    // Completar la ejecución en el servidor
    currentRuns = [];
    await page.evaluate(() => window.ChatMCP.manager.readLiveState());
    await page.waitForFunction(() => document.querySelector('.server-run-live-wrapper') === null);

    // Crear una nueva conversación: conserva el modo y perfil de servidor activo
    await page.locator('#btn-sidebar-new-chat').click();
    await page.waitForFunction(id => window.ChatState.get('sessions').activeId !== id, activeConvId);
    assert.equal(await page.evaluate(() => window.ChatUIProfiles.isServerMode()), true);
    assert.equal(await page.locator('#active-profile-trigger.server-mode').count(), 1);
    assert.equal(await page.evaluate(() => window.ChatConfig.getActive().activeProfile?.name), 'server');

    // Desactivar modo servidor en el borrador para probar la recuperación desde el historial
    await page.evaluate(() => window.ChatUIProfiles.setServerMode(false));
    assert.equal(await page.evaluate(() => window.ChatUIProfiles.isServerMode()), false);
    assert.equal(await page.locator('#active-profile-trigger.server-mode').count(), 0);

    // Recuperar la conversación lanzada al servidor desde el historial: activa modo servidor y recupera su perfil
    await page.locator(`.sidebar-chat-item[data-session-id="${activeConvId}"]`).click();
    await page.waitForFunction(() => window.ChatUIProfiles.isServerMode());
    assert.equal(await page.locator('#active-profile-trigger.server-mode').count(), 1);
    const restoredServerProfile = await page.evaluate(() => window.ChatConfig.getActive().activeProfile?.name);
    assert.equal(restoredServerProfile, 'server');

    // Crear un nuevo chat conserva el modo y perfil de servidor elegido y no sobrescribe el chat previo
    await page.locator('#btn-sidebar-new-chat').click();
    await page.waitForFunction(id => window.ChatState.get('sessions').activeId !== id, activeConvId);
    assert.equal(await page.evaluate(() => window.ChatUIProfiles.isServerMode()), true);
    assert.equal(await page.locator('#active-profile-trigger.server-mode').count(), 1);
    const newConvId = await page.evaluate(() => window.ChatState.get('sessions').activeId);

    // Enviar mensaje en modo servidor
    await page.locator('#user-input').fill('Prompt en chat nuevo');
    await page.locator('#btn-send').click();
    await page.waitForFunction(() => (
      document.querySelector('.server-run-live-wrapper') !== null
      && window.ChatState.get('mcp').serverRuns.some(run => run.runId === 'srv_run_4')
    ));

    // Comprobar que la ejecución en servidor se lanzó con newConvId, no con activeConvId
    assert.equal(startCalls.length, 4);
    const lastStartCall = startCalls.at(-1);
    assert.equal(lastStartCall?.conversation_id, newConvId);
    assert.notEqual(lastStartCall?.conversation_id, activeConvId);

    // Comprobar que activeConvId sigue intacta en el almacenamiento
    assert.equal(savedConversations.get(activeConvId).history.at(-1).content, 'Staging');

    // Al completarse con step_text y respuesta del modelo, la tarjeta queda minimizada antes de la respuesta
    const newConvRecord = savedConversations.get(newConvId);
    const updatedAt = (newConvRecord.updatedAt || 0) + 1000;
    newConvRecord.updatedAt = updatedAt;
    newConvRecord.history.push({ id: 'msg_ast_new_1', role: 'assistant', content: 'Respuesta final del servidor.' });
    currentRuns = [{
      conversation_id: newConvId,
      run_id: 'srv_run_4',
      status: 'completed',
      step_text: 'Paso final de progreso',
      conversation_updated_at: updatedAt
    }];
    await page.evaluate(() => window.ChatMCP.manager.readLiveState());
    await page.waitForFunction(() => (
      document.querySelector('.server-run-banner.is-completed.is-collapsed') !== null
      && document.querySelector('.message-wrapper.assistant:not(.server-run-live-wrapper)') !== null
    ));

    const completedView = await page.evaluate(() => {
      const wrapper = document.querySelector('.server-run-live-wrapper');
      const banner = wrapper?.querySelector('.server-run-banner');
      const stepEl = wrapper?.querySelector('.server-run-step');
      const lastAssistant = [...document.querySelectorAll('.message-wrapper.assistant:not(.server-run-live-wrapper)')].at(-1);
      return {
        title: wrapper?.querySelector('.server-run-banner-title')?.textContent,
        isCollapsed: banner?.classList.contains('is-collapsed'),
        stepHidden: stepEl?.hidden,
        stepText: stepEl?.textContent,
        beforeLastAssistant: Boolean(wrapper && lastAssistant && wrapper.nextElementSibling === lastAssistant)
      };
    });
    assert.deepEqual(completedView, {
      title: 'Ejecución en el servidor completada',
      isCollapsed: true,
      stepHidden: true,
      stepText: 'Paso final de progreso',
      beforeLastAssistant: true
    });

    // Al pulsar el botón de desplegar se muestra la caja de diálogo
    await page.locator('.server-run-toggle-btn').click();
    assert.equal(await page.evaluate(() => document.querySelector('.server-run-step')?.hidden), false);

    // Al enviar otro turno, la tarjeta completada del turno anterior desaparece y arranca la nueva
    await page.locator('#user-input').fill('Siguiente turno');
    await page.locator('#btn-send').click();
    await page.waitForFunction(() => (
      document.querySelector('.server-run-banner:not(.is-completed)') !== null
      && window.ChatState.get('mcp').serverRuns.some(run => run.runId === 'srv_run_5')
    ));

    const finishRun = async status => {
      const record = savedConversations.get(newConvId);
      record.updatedAt += 1000;
      record.history.push({ id: 'reply_' + status, role: 'assistant', content: status });
      currentRuns = [{ ...currentRuns[0], status, conversation_updated_at: record.updatedAt }];
      await page.evaluate(() => window.ChatMCP.manager.readLiveState());
    };
    await page.fill('#user-input', 'En espera');
    await page.press('#user-input', 'Enter');
    await setHidden(true);
    const titleBeforeComplete = await page.title();
    await finishRun('completed');
    await page.waitForFunction(() => window.ChatServerRun.getActiveRun()?.runId === 'srv_run_6');
    assert.equal(await page.title(), titleBeforeComplete, 'No marca Listo al encadenar el siguiente turno en servidor');
    await setHidden(false);
    assert.deepEqual(savedConversations.get(newConvId).history.slice(-2).map(m => m.content), ['completed', 'En espera']);
    await page.fill('#user-input', 'No contestar automáticamente');
    await page.press('#user-input', 'Enter');
    await finishRun('needs_input');
    await page.waitForFunction(() => window.ChatState.get('messages').at(-1).content === 'needs_input');
    assert.equal(startCalls.length, 6);

    // Cambiar el modo servidor durante un turno local conserva el pendiente y lo despacha al modo activo.
    await page.evaluate(() => {
      window.ChatUIProfiles.setServerMode(false);
      window.ChatAPI.streamChatCompletion = () => new Promise(resolve => {
        window.__finishLocal = () => resolve({ accumulatedText: 'Turno local', toolCalls: null, stats: null });
      });
    });
    await page.fill('#user-input', 'Primero local');
    await page.press('#user-input', 'Enter');
    await page.waitForFunction(() => typeof window.__finishLocal === 'function');
    await page.fill('#user-input', 'Siguiente al servidor');
    await page.press('#user-input', 'Enter');
    await page.evaluate(() => {
      window.ChatUIProfiles.setServerMode(true);
      window.__finishLocal();
    });
    await page.waitForFunction(() => window.ChatServerRun.getActiveRun()?.runId === 'srv_run_7');
    assert.equal(startCalls.length, 7);
    assert.equal(savedConversations.get(newConvId).history.at(-1).content, 'Siguiente al servidor');

    // Encolar con Enter durante el arranque de run/start y descartar el pendiente al desconectarse.
    await finishRun('completed');
    await page.waitForFunction(() => (
      !window.ChatServerRun.isComposerBusy()
      && window.ChatState.get('messages').at(-1)?.content === 'completed'
    ));
    startGate = new Promise(resolve => { releaseStart = resolve; });
    await page.fill('#user-input', 'Primer mensaje');
    await page.press('#user-input', 'Enter');
    await page.waitForFunction(() => window.ChatState.get('mcp').pendingServerStarts.length === 1);

    // Enter encola el segundo mensaje con el turnId provisional del arranque en curso.
    await page.fill('#user-input', 'Segundo mensaje');
    await page.press('#user-input', 'Enter');
    assert.equal(await page.textContent('#queued-preview'), 'Segundo mensaje');

    // Llega el runId real: el mensaje encolado se reata a él y sigue vivo al publicarse serverRuns.
    releaseStart();
    await page.waitForFunction(() => window.ChatState.get('mcp').pendingServerStarts.length === 0);
    assert.equal(startCalls.length, 8);
    await page.evaluate(() => window.ChatMCP.manager.readLiveState());
    await page.waitForFunction(() => window.ChatState.get('mcp').serverRuns.some(run => run.runId === 'srv_run_8'));
    assert.equal(await page.textContent('#queued-preview'), 'Segundo mensaje');

    // El backend se desconecta con la ejecución activa: se descarta el encolado sin avisar Listo.
    await setHidden(true);
    serverDown = true;
    await page.evaluate(() => window.ChatMCP.manager.disconnect());
    await page.waitForFunction(() => (
      window.ChatState.get('mcp').status === 'disconnected'
      && window.ChatState.get('mcp').serverRuns.length === 0
    ));
    assert.equal(await page.isHidden('#queued-message'), true);
    // Al desconectar el título vuelve al del proyecto vacío; lo que no debe aparecer es el aviso de turno terminado.
    assert.doesNotMatch(await page.title(), /^(Listo|Done) ·/, 'Desconectar no marca Listo con un turno encolado descartado');
    await setHidden(false);
  });

  test('Browser UI - dos proyectos comparten un pulso y la segunda pestaña lo continúa al desconectar la primera', async () => {
    const context = await browser.newContext();
    const url = `http://127.0.0.1:${BACKEND_PORT}`;
    const requests = [];
    let releaseFirstPulse;
    let announceFirstPulse;
    const firstPulseStarted = new Promise(resolve => { announceFirstPulse = resolve; });
    const firstPulseGate = new Promise(resolve => { releaseFirstPulse = resolve; });
    const jobsFor = cwd => [{ id: cwd === '/left' ? 1 : 2, status: 'running', background: true, output_bytes: 10 }];
    try {
      await context.route(`${url}/**`, async route => {
        const request = route.request();
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
        const { id, method, params } = JSON.parse(request.postData());
        const cwd = decodeURIComponent(request.headers()['x-zerochat-project'] || '/left');
        const base = { serverId: 'live-coordination', cwd, exit_on_close: false, servers: [], runs: [] };
        let result = {};
        if (method === 'initialize') {
          result = {
            protocolVersion: '2024-11-05', serverInfo: { name: 'ZeroChat', cwd },
            heartbeatProjectLimit: 32, liveState: { ...base, jobs: [] }
          };
        } else if (method === 'zerochat/heartbeat') {
          requests.push({ cwd, projects: params.projects });
          if (requests.length === 1) {
            announceFirstPulse();
            await firstPulseGate;
          }
          result = {
            ...base, rev: 'coord-' + requests.length, jobs: jobsFor(cwd),
            project_states: (params.projects || []).map(path => ({ cwd: path, jobs: jobsFor(path) }))
          };
        }
        await route.fulfill({ headers: CORS, json: { jsonrpc: '2.0', id, result } });
      });
      const [left, right] = await Promise.all([context.newPage(), context.newPage()]);
      const open = async (page, cwd) => {
        await page.goto(`http://127.0.0.1:${server.address().port}/zerochat.html`, { waitUntil: 'load' });
        await waitForAppReady(page);
        await page.evaluate(async ({ url, cwd }) => {
          const manager = window.ChatMCP.manager;
          manager.setInitialProject(cwd);
          const result = await manager.connect({ url, token: 'live-token', reconcile: false });
          if (!result.success) throw new Error(result.error);
        }, { url, cwd });
      };
      await open(left, '/left');
      await open(right, '/right');
      await left.waitForFunction(() => [...window.ChatMCP.manager.livePeers.values()].some(peer => peer.cwd === '/right'));

      const leftPulse = left.evaluate(() => window.ChatMCP.manager.runLivePulse());
      await Promise.race([firstPulseStarted, leftPulse.then(() => assert.fail('La primera pestaña no consultó el latido'))]);
      await right.evaluate(() => window.ChatMCP.manager.runLivePulse());
      assert.deepEqual(requests, [{ cwd: '/left', projects: ['/right'] }]);
      releaseFirstPulse();
      await leftPulse;
      await right.waitForFunction(() => window.ChatState.get('mcp').commandJobs[0]?.id === 2);
      assert.equal(await left.evaluate(() => window.ChatState.get('mcp').commandJobs[0]?.id), 1);

      await left.evaluate(() => window.ChatMCP.manager.stop());
      await right.waitForFunction(() => window.ChatMCP.manager.livePeers.size === 0);
      await right.evaluate(() => window.ChatMCP.manager.runLivePulse());
      assert.deepEqual(requests[1], { cwd: '/right', projects: undefined });
    } finally {
      releaseFirstPulse();
      await context.close();
    }
  });
});
