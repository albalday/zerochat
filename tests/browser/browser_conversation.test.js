const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const { createTestBrowser, closeGlobalBrowser, seedConnectionProfiles, getIndexUrl, waitForAppReady, openSavedSession, startStaticServer, stopStaticServer } = require('../helpers/browser-env.js');

describe('Browser UI - conversation', { concurrency: 2 }, () => {
  after(async () => {
    await closeGlobalBrowser();
  });

test('Browser UI - pintado de mensajes: bloques independientes, copia, cursor, error escapado, imágenes saneadas y resumen plegado', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);
    const result = await page.evaluate(async () => {
      const ui = window.ChatUIConversation;
      const out = {};
      const copied = [];
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => copied.push(text) } });
      const messagesList = document.createElement('div');
      const welcomeBanner = document.createElement('div');
      document.body.append(messagesList);
      const calls = { reused: null, deleted: null, branched: null, telemetry: [] };
      const callbacks = {
        onReuse: text => { calls.reused = text; },
        onDelete: () => { calls.deleted = true; },
        onBranch: wrapper => { calls.branched = wrapper; },
        resetTelemetry: () => calls.telemetry.push('reset'),
        updateTelemetry: () => calls.telemetry.push('update')
      };

      // Cada bloque se pinta sin tocar los demás y conserva el cursor solo en streaming.
      const blocks = document.createElement('div');
      const first = ui.createAssistantBlock(blocks);
      const second = ui.createAssistantBlock(blocks);
      ui.renderAssistantBlock(first, '**First**', { streaming: true });
      const cursorDuringStream = Boolean(first.querySelector('.streaming-cursor'));
      ui.renderAssistantBlock(second, 'Other response');
      const untouched = second.innerHTML;
      ui.renderAssistantBlock(first, '**First**');
      const cursorAfterStream = Boolean(first.querySelector('.streaming-cursor'));
      const firstMarkup = first.innerHTML;
      ui.renderAssistantBlock(first, '**Finished**');
      out.blocks = {
        count: blocks.children.length,
        untouched: second.innerHTML === untouched,
        finished: first.querySelector('strong')?.textContent,
        cursorDuringStream,
        cursorAfterStream
      };

      // Indicador de escritura único.
      ui.showTypingIndicator(messagesList);
      ui.showTypingIndicator(messagesList);
      out.typing = [messagesList.querySelectorAll('#typing-indicator-wrapper').length];
      ui.removeTypingIndicator();
      out.typing.push(messagesList.querySelectorAll('#typing-indicator-wrapper').length);

      // Mensaje del usuario con sus acciones, copia de originalPrompt e imágenes adjuntas saneadas.
      const msgId = ui.appendUserMessage(messagesList, welcomeBanner, {
        text: 'Hola mundo',
        originalPrompt: 'Hola mundo prompt',
        attachedImages: [
          { name: 'segura.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
          { name: 'peligrosa.png', dataUrl: 'javascript:alert(1)' },
          { name: 'xss.png', dataUrl: 'data:text/html,<script>alert(1)</script>' }
        ]
      }, callbacks);
      const user = messagesList.querySelector(`[data-msg-id="${msgId}"]`);
      const [reuse, copy, remove] = user.querySelectorAll('.message-actions button');
      reuse.click();
      await copy.onclick();
      remove.click();
      out.user = {
        idPrefix: msgId.startsWith('msg_usr_'),
        welcomeHidden: welcomeBanner.hidden,
        text: user.querySelector('.message-content').textContent.trim().startsWith('Hola mundo'),
        copyButton: copy.classList.contains('btn-copy-user'),
        reused: calls.reused,
        deleted: Boolean(calls.deleted),
        imageItems: user.querySelectorAll('.message-images-grid .message-image-item').length,
        images: [...user.querySelectorAll('.message-images-grid img')].map(img => [img.getAttribute('src'), img.getAttribute('alt')]),
        scripts: user.querySelectorAll('script').length
      };

      // Marcador del asistente y su tarjeta de error.
      const parts = ui.createAssistantMessagePlaceholder(messagesList, 'test_ast_1', callbacks);
      parts.wrapper.querySelector('.btn-branch-conversation').click();
      out.placeholder = {
        msgId: parts.wrapper.getAttribute('data-msg-id'),
        baseId: parts.wrapper.getAttribute('data-base-id'),
        cursor: Boolean(parts.content.querySelector('.initial-cursor')),
        actionsHidden: parts.actions.hidden,
        statsInFooter: parts.statsContainer.parentNode === parts.footerRow,
        branched: calls.branched === parts.wrapper
      };
      const payload = '<img src=x onerror="window.__probe=true">';
      ui.renderConnectionError(parts, payload, payload);
      out.error = {
        img: Boolean(parts.content.querySelector('img')),
        escaped: (parts.content.innerHTML.match(/&lt;img/g) || []).length,
        title: Boolean(parts.content.querySelector('.message-error-card strong')),
        actionsHidden: parts.actions.hidden
      };

      // Sesión con resumen plegado, turnos, copia completa y paridad de markup histórico/en vivo.
      const elements = { messagesList, welcomeBanner };
      ui.renderSessionMessages(elements, [
        { id: 's1', role: 'system', content: 'Prompt base' },
        { id: 's2', role: 'system', content: 'Resumen **previo** <img src=x onerror="window.__probe=true">', _isSummaryBlock: true },
        { id: 'u1', role: 'user', content: 'Pregunta' },
        { id: 'a1_turn_0_assistant', role: 'assistant', content: '**First**' },
        { id: 'a1_final', role: 'assistant', content: 'Última respuesta del asistente' }
      ], callbacks);
      await messagesList.querySelector('.btn-copy-full').onclick();
      const historicalBlocks = [...messagesList.querySelectorAll('.agentic-turn-block')].map(el => el.innerHTML);
      const banner = messagesList.querySelector('details.branch-summary-banner');
      const assistant = messagesList.querySelector('.message-wrapper.assistant');
      out.session = {
        bannerOpen: banner.open,
        header: Boolean(banner.querySelector('summary.branch-summary-header')),
        markdown: banner.querySelector('strong')?.textContent,
        img: Boolean(banner.querySelector('img')),
        welcomeHidden: welcomeBanner.hidden,
        baseId: assistant.getAttribute('data-base-id'),
        msgIds: assistant.getAttribute('data-msg-ids'),
        sameMarkup: historicalBlocks[0] === firstMarkup,
        copied,
        telemetry: [...calls.telemetry]
      };

      // Sin turnos vuelve la bienvenida y se reinicia la telemetría.
      calls.telemetry.length = 0;
      ui.renderSessionMessages(elements, [{ id: 's1', role: 'system', content: 'Prompt base' }], callbacks);
      out.empty = { welcome: welcomeBanner.parentNode === messagesList, telemetry: [...calls.telemetry] };

      messagesList.remove();
      out.probe = Boolean(window.__probe);
      return out;
    });
    assert.deepEqual(result.blocks, { count: 2, untouched: true, finished: 'Finished', cursorDuringStream: true, cursorAfterStream: false });
    assert.deepEqual(result.typing, [1, 0]);
    assert.deepEqual(result.user, {
      idPrefix: true, welcomeHidden: true, text: true, copyButton: true, reused: 'Hola mundo prompt', deleted: true,
      imageItems: 3, images: [['data:image/png;base64,iVBORw0KGgo=', 'segura.png']], scripts: 0
    });
    assert.deepEqual(result.placeholder, { msgId: 'test_ast_1', baseId: 'test_ast_1', cursor: true, actionsHidden: true, statsInFooter: true, branched: true });
    assert.deepEqual(result.error, { img: false, escaped: 2, title: true, actionsHidden: false });
    assert.deepEqual(result.session, {
      bannerOpen: false, header: true, markdown: 'previo', img: false, welcomeHidden: true,
      baseId: 'a1', msgIds: 'a1_turn_0_assistant,a1_final', sameMarkup: true,
      copied: ['Hola mundo prompt', '**First**\n\nÚltima respuesta del asistente'],
      telemetry: ['update']
    });
    assert.deepEqual(result.empty, { welcome: true, telemetry: ['reset'] });
    assert.equal(result.probe, false);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('Browser UI - el streaming actualiza el texto junto a imágenes en listas y párrafos sin recrearlas', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);
    await page.route(/^https:\/\/x\.org\//, route => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' }));
    const result = await page.evaluate(() => {
      const ui = window.ChatUIConversation;
      const container = document.createElement('div');
      document.body.append(container);
      const list = ui.createAssistantBlock(container);
      ui.renderAssistantBlock(list, '- foo ![a](https://x.org/a.png) bar', { streaming: true });
      const listImg = list.querySelector('img.chat-embedded-image');
      const initial = list.textContent.includes('foo') && list.textContent.includes('bar');
      ui.renderAssistantBlock(list, '- foo ![a](https://x.org/a.png) bar BAZ\n\nfin', { streaming: true });
      const streamed = { sameImg: listImg === list.querySelector('img.chat-embedded-image'), baz: list.textContent.includes('BAZ'), fin: list.textContent.includes('fin') };
      ui.renderAssistantBlock(list, '- foo ![a](https://x.org/a.png) bar BAZ COMPLETO\n\nfin');
      const final = { sameImg: listImg === list.querySelector('img.chat-embedded-image'), text: list.textContent.includes('BAZ COMPLETO') };

      const paragraph = ui.createAssistantBlock(container);
      ui.renderAssistantBlock(paragraph, 'Inicio ![b](https://x.org/b.png) medio', { streaming: true });
      const paragraphImg = paragraph.querySelector('img.chat-embedded-image');
      ui.renderAssistantBlock(paragraph, 'Inicio ![b](https://x.org/b.png) medio EXPANDIDO');
      const inline = { sameImg: paragraphImg === paragraph.querySelector('img.chat-embedded-image'), text: paragraph.textContent.includes('EXPANDIDO') };
      container.remove();
      return { hasImg: Boolean(listImg), initial, streamed, final, inline };
    });
    assert.deepEqual(result, {
      hasImg: true,
      initial: true,
      streamed: { sameImg: true, baz: true, fin: true },
      final: { sameImg: true, text: true },
      inline: { sameImg: true, text: true }
    });
  } finally { await browser.close(); }
});

test('Browser UI - agrupa llamadas consecutivas de herramientas y conserva su detalle desplegable', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);
    const result = await page.evaluate(() => {
      const ToolCards = window.ChatToolCards;
      const container = document.createElement('div');
      document.body.appendChild(container);
      const first = ToolCards.createLiveToolCard('generic_one', { value: 1 });
      const second = ToolCards.createLiveToolCard('generic_two', { value: 2 });
      ToolCards.appendToolCard(container, first);
      // El runtime crea este bloque vacío entre pasos; no debe partir el grupo.
      const emptyTurn = document.createElement('div');
      emptyTurn.className = 'agentic-turn-block';
      container.appendChild(emptyTurn);
      ToolCards.appendToolCard(container, second);
      const group = container.querySelector('.tool-call-group');
      const history = group.querySelector('.tool-call-group-history');
      const height = () => group.getBoundingClientRect().height;
      const running = {
        groups: container.querySelectorAll('.tool-call-group').length,
        isOpen: history.open,
        hasEmptySeparator: !!container.querySelector('.agentic-turn-block'),
        visibleCards: [...group.querySelectorAll('.tool-card-wrapper')].filter(el => el.checkVisibility()).length,
        status: group.querySelector('.tool-call-group-status').textContent
      };
      // Las tarjetas en curso ya están en el historial plegado: terminar no cambia la altura del grupo.
      const heightRunning = height();
      ToolCards.completeToolCard(first, { success: true });
      const sameHeight = height() === heightRunning;
      history.open = true;
      ToolCards.completeToolCard(second, { success: false });
      const completed = {
        isOpen: history.open,
        status: group.querySelector('.tool-call-group-status').textContent,
        cards: group.querySelectorAll('.tool-card-wrapper').length,
        hasError: group.classList.contains('has-error')
      };
      const expandedCards = group.querySelectorAll('.tool-call-group-cards .tool-card-wrapper').length;
      const limit = ToolCards.MAX_CARDS_PER_GROUP;
      for (let i = 3; i <= limit; i++) {
        ToolCards.appendToolCard(container, ToolCards.createLiveToolCard('generic_step', { step: i }));
      }
      const atLimitGroups = container.querySelectorAll('.tool-call-group').length;
      ToolCards.appendToolCard(container, ToolCards.createLiveToolCard('generic_overflow', { step: limit + 1 }));
      const groupCounts = [...container.querySelectorAll('.tool-call-group')]
        .map(el => el.querySelectorAll('.tool-card-wrapper').length);
      container.remove();
      return { running, sameHeight, completed, expandedCards, atLimitGroups, groupCounts, limit };
    });
    assert.deepEqual(result.running, { groups: 1, isOpen: false, hasEmptySeparator: false, visibleCards: 0, status: '2 · ejecutando generic_two' });
    assert.equal(result.sameHeight, true);
    assert.equal(result.completed.isOpen, true);
    assert.match(result.completed.status, /2/);
    assert.equal(result.completed.cards, 2);
    assert.equal(result.completed.hasError, true);
    assert.equal(result.expandedCards, 2);
    assert.equal(result.atLimitGroups, 1);
    assert.deepEqual(result.groupCounts, [result.limit, 1]);
  } finally { await browser.close(); }
});

test('Browser UI - completing one tool preserves user-opened groups and previous executions', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const result = await page.evaluate(() => {
      const cards = ChatToolCards;
      const container = document.createElement('div');
      document.body.appendChild(container);
      const isCollapsed = card => card.querySelector('.tool-execution-card').classList.contains('collapsed');
      const create = name => {
        const card = cards.createLiveToolCard(name, { value: 1 });
        cards.appendToolCard(container, card);
        ChatMarkdown.attachContentListeners(card);
        return card;
      };
      const finish = (card, name, success = true) => {
        const output = { success };
        cards.updateLiveToolCard(card, name, {}, output, 1);
        cards.completeToolCard(card, output);
        ChatMarkdown.attachContentListeners(card);
      };
      const first = create('first_execution');
      const second = create('second_execution');
      finish(first, 'first_execution');
      finish(second, 'second_execution');
      const group = first.closest('.tool-call-group');
      const history = group.querySelector('details');
      const untouched = !history.open && isCollapsed(first) && isCollapsed(second);
      history.querySelector('summary').click();
      first.querySelector('.tool-card-header').click();
      second.querySelector('.btn-tool-collapse').click();
      const userOpened = history.open && !isCollapsed(first) && !isCollapsed(second);
      const third = create('third_execution');
      const fourth = create('fourth_execution');
      const activeUnaffected = isCollapsed(fourth);
      finish(third, 'third_execution');
      const afterThird = history.open && !isCollapsed(first) && !isCollapsed(second)
        && isCollapsed(third) && isCollapsed(fourth);
      third.querySelector('.btn-tool-collapse').click();
      finish(fourth, 'fourth_execution', false);
      const afterFourth = history.open && !isCollapsed(first) && !isCollapsed(second)
        && !isCollapsed(third) && isCollapsed(fourth);
      // A separate group also retains its automatic closed state.
      const separator = document.createElement('p');
      separator.textContent = 'Assistant response';
      container.appendChild(separator);
      const fifth = create('fifth_execution');
      finish(fifth, 'fifth_execution');
      const otherHistory = fifth.closest('.tool-call-group').querySelector('details');
      const independentGroups = !otherHistory.open && isCollapsed(fifth) && history.open
        && !isCollapsed(first) && !isCollapsed(second) && !isCollapsed(third);
      history.querySelector('summary').click();
      const sixth = create('sixth_execution');
      finish(sixth, 'sixth_execution');
      const userClosed = !history.open && !isCollapsed(first) && !isCollapsed(second)
        && !isCollapsed(third) && !otherHistory.open;
      container.remove();
      return { untouched, userOpened, activeUnaffected, afterThird, afterFourth, independentGroups, userClosed };
    });
    for (const [name, value] of Object.entries(result)) assert.equal(value, true, name);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('Browser UI - el botón volver al final y el desplegable de herramientas mantienen la visibilidad', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await seedConnectionProfiles(page);
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);

    const button = page.locator('#btn-scroll-bottom');
    assert.equal(await button.isHidden(), true, 'Sin conversación no hay nada debajo');
    await page.evaluate(() => {
      const list = document.getElementById('messages-list');
      const ui = window.ChatUIConversation;
      const { content } = ui.createAssistantMessagePlaceholder(list, 'scroll_msg', { onReuse() {}, onDelete() {}, onBranch() {} });
      ui.renderAssistantBlock(ui.createAssistantBlock(content), 'Línea.\n\n'.repeat(80));
      list.scrollTo({ top: list.scrollHeight, behavior: 'instant' });
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await button.isHidden(), true, 'Al final no se muestra');
    await page.evaluate(() => document.getElementById('messages-list').scrollTo({ top: 0, behavior: 'instant' }));
    await button.waitFor({ state: 'visible', timeout: 3000 });
    await button.click();
    await button.waitFor({ state: 'hidden', timeout: 3000 });
    const atBottom = await page.evaluate(() => {
      const list = document.getElementById('messages-list');
      return list.scrollHeight - list.scrollTop - list.clientHeight <= 1;
    });
    assert.equal(atBottom, true);

    await page.evaluate(() => {
      const list = document.getElementById('messages-list');
      const ui = window.ChatUIConversation;
      const callbacks = { onReuse() {}, onDelete() {}, onBranch() {} };
      const { content } = ui.createAssistantMessagePlaceholder(list, 'reveal_msg', callbacks);
      ui.renderAssistantBlock(ui.createAssistantBlock(content), 'Texto previo.\n\n'.repeat(60));
      const cards = window.ChatToolCards;
      const card = cards.createLiveToolCard('reveal_check', { value: 1 });
      card.id = 'reveal-card';
      cards.appendToolCard(content, card);
      const output = { success: true, result: 'line\n'.repeat(40) };
      cards.updateLiveToolCard(card, 'reveal_check', {}, output, 1);
      cards.completeToolCard(card, output);
      window.ChatMarkdown.attachContentListeners(card);
      card.closest('.tool-call-group').querySelector('details').open = true;
      list.scrollTo({ top: list.scrollHeight, behavior: 'instant' });
    });
    const header = '#reveal-card .tool-card-header';
    const cardVisible = () => page.waitForFunction(() => {
      const list = document.getElementById('messages-list');
      const card = document.querySelector('#reveal-card .tool-execution-card');
      return !card.classList.contains('collapsed')
        && card.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom;
    }, null, { timeout: 3000 });
    await page.click(header);
    await cardVisible();
    await page.click(header);
    await page.click(header);
    await cardVisible();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});


test('Browser UI - borrar respuesta respeta bloqueo en streaming y, al parar, elimina también sus respuestas tool y estado transitorio', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);

    const sessionId = 'test_session_delete_tools';
    const baseId = 'msg_ast_interactive_test';
    const history = [
      { id: 'usr_msg_0', role: 'user', content: 'Hola inicial' },
      { id: 'ast_msg_0', role: 'assistant', content: 'Hola, dime.' },
      { id: 'usr_msg_1', role: 'user', content: '¿Qué hora es?' },
      {
        id: `${baseId}_turn_0_assistant`,
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_time_ui', type: 'function', function: { name: 'execute_javascript', arguments: '{"code":"2+2"}' } }]
      },
      { id: `${baseId}_turn_0_tool_call_time_ui`, role: 'tool', tool_call_id: 'call_time_ui', name: 'execute_javascript', content: '4' },
      { id: `${baseId}_final`, role: 'assistant', content: 'Son exactamente las 12:00 UTC.' }
    ];
    await page.evaluate(({ sessionId, history }) => window.ChatStorage.saveConversation({ id: sessionId, title: 'Test Delete Tools' }, history), { sessionId, history });
    await page.reload({ waitUntil: 'load' });
    await waitForAppReady(page);

    await page.evaluate(() => {
      window.ChatState.set('telemetry', { stats: { tokens: 99 } });
      window.ChatAttachments.addFile({ name: 'stale.txt', type: 'text', size: 1, content: 'x' });
    });
    await page.locator(`.sidebar-chat-item[data-session-id="${sessionId}"]`).evaluate(item => item.click());
    await page.waitForSelector('.message-wrapper.assistant:last-of-type .btn-delete:not([hidden])');

    const restored = await page.evaluate(() => ({
      messages: window.ChatState.get('messages'),
      telemetry: window.ChatState.get('telemetry'),
      attachedFilesCount: window.ChatAttachments.getFiles().length,
      deleteHiddenStates: [...document.querySelectorAll('.message-wrapper .btn-delete')].map(btn => btn.hidden)
    }));
    assert.equal(restored.messages.length, 6);
    assert.deepEqual(restored.messages[3].tool_calls, history[3].tool_calls);
    assert.deepEqual(restored.telemetry, { stats: null });
    assert.equal(restored.attachedFilesCount, 0);
    // Solo las burbujas del último turno (user + assistant) muestran la papelera.
    assert.deepEqual(restored.deleteHiddenStates, [true, true, false, false]);

    // Durante streaming el borrado no modifica DOM ni almacenamiento.
    const duringStreaming = await page.evaluate(async id => {
      window.ChatState.set('streaming', { isGenerating: true });
      // removeLastTurn sale en el acto con la conversación ocupada: tras el clic no queda nada pendiente.
      document.querySelectorAll('.message-wrapper.user .btn-delete')[1].click();
      const persisted = await window.ChatStorage.getConversation(id);
      const stateIds = window.ChatState.get('messages').map(message => message.id);
      window.ChatState.set('streaming', { isGenerating: false });
      return { wrapperCount: document.querySelectorAll('.message-wrapper').length, stateCount: stateIds.length, persistedCount: persisted.history.length };
    }, sessionId);
    assert.deepEqual(duringStreaming, { wrapperCount: 4, stateCount: 6, persistedCount: 6 });

    // Al dejar de generar, pulsar la papelera en la última respuesta retira el último turno entero y coloca el prompt en el composer.
    await page.locator('.message-wrapper.assistant .btn-delete:not([hidden])').click();
    await page.waitForFunction(async id => (await window.ChatStorage.getConversation(id)).history.length === 2, sessionId);
    const after = await page.evaluate(async id => ({
      wrapperRoles: [...document.querySelectorAll('.message-wrapper')].map(el => el.classList.contains('user') ? 'user' : 'assistant'),
      deleteHiddenStates: [...document.querySelectorAll('.message-wrapper .btn-delete')].map(btn => btn.hidden),
      composerValue: document.getElementById('user-input').value,
      roles: (await window.ChatStorage.getConversation(id)).history.map(message => message.role)
    }), sessionId);
    assert.deepEqual(after.wrapperRoles, ['user', 'assistant']);
    assert.deepEqual(after.deleteHiddenStates, [false, false]);
    assert.equal(after.composerValue, '¿Qué hora es?');
    assert.deepEqual(after.roles, ['user', 'assistant']);
  } finally {
    await browser.close();
  }
});

test('Browser UI - el autoscroll sigue el final salvo que el usuario suba por rueda, arrastre, teclas o toque, y lo retoma al volver o con force', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage({ hasTouch: true });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);
    const result = await page.evaluate(async () => {
      const ui = window.ChatUIConversation;
      const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      // Contenedor con layout real: 200 px visibles y líneas de 40 px.
      const createContainer = async (lines = 20) => {
        const container = document.createElement('div');
        container.tabIndex = 0;
        container.style.cssText = 'position:fixed;top:0;left:0;width:300px;height:200px;overflow-y:auto;scroll-behavior:smooth';
        document.body.appendChild(container);
        container.addLines = n => {
          for (let i = 0; i < n; i++) {
            const line = document.createElement('p');
            line.style.cssText = 'height:40px;margin:0';
            container.appendChild(line);
          }
        };
        container.addLines(lines);
        ui.scrollToBottom(container);
        await frame();
        return container;
      };
      const atBottom = container => container.scrollHeight - container.scrollTop - container.clientHeight <= 1;
      /** El usuario se desplaza a `top` (rueda, barra o dedo): el navegador emite scroll. */
      const userScrollTo = async (container, top) => {
        container.scrollTo({ top, behavior: 'instant' });
        await frame();
      };
      /** Llega un chunk nuevo y la aplicación pide seguir el final. */
      const stream = container => {
        container.addLines(10);
        ui.scrollToBottom(container);
        return container.scrollTop;
      };
      const out = {};

      const follow = await createContainer();
      out.followed = atBottom(follow);
      stream(follow);
      out.followedNewContent = atBottom(follow);

      const wheel = await createContainer();
      wheel.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await userScrollTo(wheel, 100);
      out.wheelKept = stream(wheel);

      const dragged = await createContainer();
      await userScrollTo(dragged, 300);
      out.dragKept = stream(dragged);

      const keyed = await createContainer();
      keyed.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }));
      await userScrollTo(keyed, 120);
      out.keyKept = stream(keyed);

      const touched = await createContainer();
      const touch = clientY => [new Touch({ identifier: 1, target: touched, clientY })];
      touched.dispatchEvent(new TouchEvent('touchstart', { touches: touch(100) }));
      touched.dispatchEvent(new TouchEvent('touchmove', { touches: touch(180) }));
      await userScrollTo(touched, 80);
      out.touchKept = stream(touched);

      const back = await createContainer();
      back.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await userScrollTo(back, 100);
      await userScrollTo(back, back.scrollHeight);
      stream(back);
      out.resumedAtBottom = atBottom(back);

      back.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }));
      await userScrollTo(back, 40);
      ui.scrollToBottom(back, { force: true });
      out.forced = atBottom(back);

      document.querySelectorAll('body > div[tabindex="0"]').forEach(container => container.remove());
      return out;
    });
    assert.deepEqual(result, {
      followed: true,
      followedNewContent: true,
      wheelKept: 100,
      dragKept: 300,
      keyKept: 120,
      touchKept: 80,
      resumedAtBottom: true,
      forced: true
    });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('Browser UI - ask_user habilita solo la pregunta pendiente y envía la opción elegida', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await waitForAppReady(page);
    await page.evaluate(() => {
      const ask = (id, question, options) => [
        { id: `${id}_turn_0_assistant`, role: 'assistant', content: null, tool_calls: [{ id: `call_${id}`, type: 'function', function: { name: 'ask_user', arguments: JSON.stringify({ question, options }) } }] },
        { id: `${id}_tool`, role: 'tool', tool_call_id: `call_${id}`, name: 'ask_user', content: '{"status":"shown_to_user"}' }
      ];
      const history = [
        { id: 'u1', role: 'user', content: 'Revisa' },
        ...ask('a1', '¿Primera?', ['Uno', 'Dos']),
        { id: 'u2', role: 'user', content: 'Uno' },
        ...ask('a2', '¿Aplico <b>el</b> cambio?', [{ label: 'Aplicar', description: 'Escribe AGENTS.md' }, { label: 'Cancelar' }])
      ];
      window.ChatState.replaceMessages(history);
      window.ChatUIConversation.renderSessionMessages({
        messagesList: document.getElementById('messages-list'),
        welcomeBanner: document.getElementById('welcome-banner')
      }, history, { onReuse() {}, onDelete() {}, onBranch() {}, resetTelemetry() {}, updateTelemetry() {} });
    });
    await page.waitForFunction(() => document.querySelectorAll('.ask-user-card [data-ask-option]:not(:disabled)').length === 2);
    const cards = await page.evaluate(() => [...document.querySelectorAll('.ask-user-card')].map(card => ({
      answered: card.classList.contains('ask-user-answered'),
      enabled: [...card.querySelectorAll('[data-ask-option]')].filter(button => !button.disabled).map(button => button.dataset.askOption),
      grouped: !!card.closest('.tool-call-group'),
      question: card.querySelector('.ask-user-question').textContent.trim()
    })));
    assert.deepEqual(cards.map(card => card.answered), [true, false]);
    assert.deepEqual(cards[1].enabled, ['Aplicar', 'Cancelar']);
    assert.equal(cards[1].question, '¿Aplico <b>el</b> cambio?', 'La pregunta se muestra como texto');
    assert.equal(cards.some(card => card.grouped), false, 'La pregunta queda fuera de los grupos de herramientas');

    await page.fill('#user-input', 'con una nota');
    await page.click('.ask-user-card:last-of-type [data-ask-option="Aplicar"]');
    await page.waitForFunction(() => window.ChatState.get('messages').some(message => message.role === 'user' && message.content.startsWith('Aplicar')));
    const sent = await page.evaluate(() => ({
      content: window.ChatState.get('messages').filter(message => message.role === 'user').pop().content,
      enabled: document.querySelectorAll('.ask-user-card [data-ask-option]:not(:disabled)').length
    }));
    assert.equal(sent.content, 'Aplicar\n\ncon una nota');
    assert.equal(sent.enabled, 0, 'Tras responder no queda ninguna opción activa');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

/** Utilidades de las pruebas del subagente: distinguen sus peticiones y simulan la respuesta del proveedor. */
async function installSubagentTestHelpers(page) {
  await page.evaluate(() => {
    window.__subagentTest = {
      isSubagent: params => params.messages.some(message => typeof message.content === 'string' && message.content.startsWith('[Subagent task]')),
      reply: (params, text, toolCalls = []) => {
        return { accumulatedText: text, toolCalls, stats: null };
      }
    };
  });
}

test('Browser UI - la conversación de un agente se supervisa en solo lectura sin cambiar el perfil y solo se contesta su ask_user con servidor', async () => {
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
    await page.evaluate(async () => {
      const now = Date.now();
      await window.ChatStorage.saveConversation({ id: 'ag1', title: 'Informe', agent: 'informes.diario', profileId: 'Remoto chat', serverRun: true, createdAt: now, updatedAt: now }, [
        { id: 'u1', role: 'user', content: 'Haz el informe' },
        { id: 'a1', role: 'assistant', content: 'Necesito un dato.' },
        { id: 'a2', role: 'assistant', content: null, tool_calls: [{ id: 'call_q', type: 'function', function: { name: 'ask_user', arguments: '{"question":"¿Mes?","options":["Octubre","Noviembre"]}' } }] },
        { id: 't1', role: 'tool', tool_call_id: 'call_q', name: 'ask_user', content: '{"status":"shown_to_user"}' }
      ]);
      // La llamada pausada repite herramienta con una anterior del mismo turno que sí se ejecutó: su tarjeta es la suya.
      await window.ChatStorage.saveConversation({ id: 'ag_auth', title: 'Permiso', agent: 'informes.diario', serverRun: true, createdAt: now - 500, updatedAt: now - 500 }, [
        { id: 'u1', role: 'user', content: 'Ejecuta' },
        { id: 'a0', role: 'assistant', content: null, tool_calls: [{ id: 'call_ok', type: 'function', function: { name: 'run_command', arguments: '{"command":"date"}' } }] },
        { id: 't0', role: 'tool', tool_call_id: 'call_ok', name: 'run_command', content: '{"success":true,"status":"exited","exit_code":0,"output":"2026-11-25"}' },
        { id: 'a1', role: 'assistant', content: null, tool_calls: [{ id: 'call_w', type: 'function', function: { name: 'run_command', arguments: '{"command":"ls ~"}' } }] },
        { id: 't1', role: 'tool', tool_call_id: 'call_w', name: 'run_command', content: '{"awaitingApproval":true}' }
      ]);
      await window.ChatStorage.saveConversation({ id: 'h1', title: 'Humana', createdAt: now - 1000, updatedAt: now - 1000 }, [{ id: 'hu', role: 'user', content: 'Hola' }]);
    });
    const composer = () => page.evaluate(() => {
      const badge = document.getElementById('header-readonly-badge');
      const shown = selector => [...document.querySelectorAll(`#messages-list ${selector}`)].some(el => getComputedStyle(el).display !== 'none');
      return {
        supervision: document.getElementById('chat-container').classList.contains('agent-supervision'),
        profileMenuHidden: document.getElementById('header-profile-menu').hidden,
        readonlyBadgeHidden: badge.hidden,
        readonlyTitle: badge.title,
        notice: document.getElementById('agent-supervision-notice').hidden ? '' : document.getElementById('agent-supervision-text').textContent,
        form: getComputedStyle(document.getElementById('chat-form')).display !== 'none',
        stop: !document.getElementById('btn-stop-agent').hidden,
        reuse: shown('.btn-reuse'),
        branch: shown('.btn-branch-conversation')
      };
    });

    // Como el usuario: en la barra, la conversación está en el historial de agentes.
    await page.reload({ waitUntil: 'load' });
    await waitForAppReady(page);
    assert.equal(await page.evaluate(() => window.ChatConfig.getActive().activeProfile?.id), 'profile:local', 'Tras recargar, antes de abrir el agente');
    await page.click('#sidebar-history-switch [data-history="agents"]');
    await page.locator('.sidebar-chat-item[data-session-id="ag1"]').evaluate(item => item.click());
    await page.waitForFunction(() => window.ChatState.get('sessions').activeId === 'ag1');
    assert.deepEqual(await composer(), {
      supervision: true,
      profileMenuHidden: true,
      readonlyBadgeHidden: false,
      readonlyTitle: await page.evaluate(() => window.ChatI18n.t('agent_supervision_header_title_profile', { agent: 'informes.diario', profile: 'Remoto chat' })),
      // Sin servidor el compositor sigue oculto aunque haya pregunta: el aviso pide conectarlo para contestarla.
      notice: await page.evaluate(() => `${window.ChatI18n.t('agent_supervision_notice', { agent: 'informes.diario' })} ${window.ChatI18n.t('agent_supervision_reconnect')}`),
      form: false, stop: false, reuse: false, branch: true
    });
    assert.equal(await page.evaluate(() => window.ChatConfig.getActive().activeProfile?.id), 'profile:local');
    assert.equal(await page.locator('.ask-user-card [data-ask-option="Octubre"]').isDisabled(), true);

    // Con el servidor conectado, el ask_user pendiente abre el compositor y habilita sus opciones.
    await page.evaluate(() => window.ChatState.set('mcp', { ...window.ChatState.get('mcp'), status: 'connected' }));
    await page.waitForFunction(() => !document.querySelector('.ask-user-card [data-ask-option="Octubre"]')?.disabled);
    assert.deepEqual(await page.evaluate(() => [
      getComputedStyle(document.getElementById('chat-form')).display !== 'none', document.activeElement?.id
    ]), [true, 'user-input']);
    // Contestar reanuda en el servidor con el perfil de la conversación, no con el de la pestaña.
    await page.evaluate(() => {
      window.__runs = [];
      window.ChatServerRun.start = async params => { window.__runs.push(params); return { run_id: 'r1' }; };
      window.ChatMCP.manager.requestExternalControl = async () => ({ conversation: { id: 'ag1' } });
    });
    await page.fill('#user-input', 'Octubre');
    await page.click('#btn-send');
    await page.waitForFunction(() => window.__runs.length === 1);
    assert.deepEqual(await page.evaluate(() => window.__runs[0]), { conversationId: 'ag1', profile: 'Remoto chat', toolDecision: undefined, allowProjectWrite: false });
    // Contestada la pregunta, el compositor se oculta; mientras el agente se ejecuta, el aviso lleva el botón de detener.
    await page.evaluate(() => {
      window.__cancelled = [];
      window.ChatMCP.manager.cancelServerRun = async id => { window.__cancelled.push(id); };
      window.ChatState.set('mcp', { ...window.ChatState.get('mcp'), serverRuns: [{ conversationId: 'ag1', status: 'running' }] });
    });
    assert.deepEqual(await page.evaluate(() => [
      getComputedStyle(document.getElementById('chat-form')).display !== 'none', document.getElementById('btn-stop-agent').hidden
    ]), [false, false]);
    await page.click('#btn-stop-agent');
    assert.deepEqual(await page.evaluate(() => window.__cancelled), ['ag1']);
    await page.evaluate(() => window.ChatState.set('mcp', { ...window.ChatState.get('mcp'), status: 'disconnected' }));

    // Sin servidor conectado, un reto de herramienta pendiente de agente no muta el historial al pulsar denegar.
    await page.locator('.sidebar-chat-item[data-session-id="ag_auth"]').evaluate(item => item.click());
    await page.waitForFunction(() => window.ChatState.get('sessions').activeId === 'ag_auth');
    assert.equal(
      await page.getAttribute('#header-readonly-badge', 'title'),
      await page.evaluate(() => window.ChatI18n.t('agent_supervision_header_title', { agent: 'informes.diario' }))
    );
    await page.click('.tool-auth-actions .btn-auth-deny');
    assert.equal(await page.evaluate(() => JSON.parse(window.ChatState.get('messages').at(-1).content).awaitingApproval), true);

    // Una conversación humana, en el historial de chats, vuelve al compositor normal.
    await page.click('#sidebar-history-switch [data-history="user"]');
    await page.locator('.sidebar-chat-item[data-session-id="h1"]').evaluate(item => item.click());
    await page.waitForFunction(() => window.ChatState.get('sessions').activeId === 'h1');
    assert.deepEqual(await composer(), {
      supervision: false, profileMenuHidden: false, readonlyBadgeHidden: true, readonlyTitle: '',
      notice: '', form: true, stop: false, reuse: true, branch: false
    });
  } finally {
    await browser.close();
  }
});

test('Browser UI - el subagente de delegate_task muestra sus herramientas en su tarjeta y devuelve solo el informe', async () => {
  const browser = await createTestBrowser();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(getIndexUrl(), { waitUntil: 'load' });
    await page.setViewportSize({ width: 400, height: 800 });
    await waitForAppReady(page);
    await installSubagentTestHelpers(page);
    const result = await page.evaluate(async () => {
      const { isSubagent, reply } = window.__subagentTest;
      const API = window.ChatAPI;
      const original = API.streamChatCompletion;
      const subagentRequests = [];
      let parentRequests = 0;
      API.streamChatCompletion = async params => {
        if (isSubagent(params)) {
          subagentRequests.push({ messages: params.messages.map(message => ({ role: message.role, content: message.content })), tools: params.tools.map(tool => tool.function.name) });
          return subagentRequests.length === 1
            ? reply(params, 'Calculo el valor.', [{ id: 'sub_1', type: 'function', function: { name: 'execute_javascript', arguments: JSON.stringify({ code: 'return 6 * 7;' }) } }])
            : reply(params, 'El valor es **42**.');
        }
        parentRequests++;
        return parentRequests === 1
          ? reply(params, '', [
            { id: 'parent_1', type: 'function', function: { name: 'delegate_task', arguments: JSON.stringify({ task: 'Compute 6 * 7 <b>now</b>.' }) } },
            { id: 'parent_2', type: 'function', function: { name: 'execute_javascript', arguments: JSON.stringify({ code: 'return 1;' }) } }
          ])
          : reply(params, 'Listo.');
      };
      const container = document.createElement('div');
      document.getElementById('messages-list').appendChild(container);
      try {
        const loop = await window.ChatEngine.executeAgentTurnLoop({
          chatHistory: [{ role: 'user', content: 'Mensaje privado del agente principal' }],
          appConfig: window.ChatConfig.normalize({ apiUrl: 'http://127.0.0.1:9/v1', apiType: 'openai', model: 'test-model', systemPrompt: 'Main system prompt', enabledTools: { execute_javascript: true, search_web: false, fetch_web_page: false, download_doc: false, download_image: false, render_chart: true }, subagents: true }),
          assistantMsgId: 'asst_subagent',
          view: window.ChatUIConversation.createTurnView(container, { scrollToBottom() {} }),
          onReasoningChunk() {},
          onLog() {},
          onStats() {},
          onGenerationStatus() {}
        });
        const card = [...container.querySelectorAll('.subagent-card')];
        const outer = card[0]?.closest('.tool-card-wrapper');
        const steps = card[0]?.querySelector('.subagent-steps');
        const topGroup = container.querySelector(':scope > .tool-call-group');
        return {
          topGroupStatus: topGroup?.querySelector('.tool-call-group-status')?.textContent,
          parentCardsInTopGroup: topGroup?.querySelectorAll(':scope > .tool-call-group-history > .tool-call-group-cards > .tool-card-wrapper').length,
          finalText: loop.finalAssistantText,
          delegated: loop.chatHistory.find(message => message.role === 'tool' && message.name === 'delegate_task')?.content,
          parentSawSubagentTool: loop.chatHistory.some(message => message.tool_call_id === 'sub_1'),
          cards: card.length,
          outerStandalone: outer?.parentElement === container && !outer.closest('.tool-call-group'),
          stepTextBeforeTools: steps?.firstElementChild?.classList.contains('subagent-step-text') && steps.firstElementChild.nextElementSibling?.classList.contains('tool-call-group'),
          emptyStepBlocks: [...(steps?.querySelectorAll('.subagent-step-text') || [])].filter(block => !block.textContent.trim()).length,
          nestedCards: steps?.querySelectorAll('.tool-call-group .tool-card-wrapper').length,
          stepText: steps?.querySelector('.subagent-step-text')?.textContent.trim(),
          task: card[0]?.querySelector('.subagent-task')?.innerHTML,
          report: card[0]?.querySelector('.subagent-report strong')?.textContent,
          badge: card[0]?.querySelector('.tool-card-badge')?.className,
          collapsed: card[0]?.classList.contains('collapsed'),
          modelTagDisplay: getComputedStyle(card[0].querySelector('.subagent-model')).display,
          subagentRequests
        };
      } finally {
        API.streamChatCompletion = original;
        container.remove();
      }
    });
    assert.equal(result.finalText, 'Listo.');
    assert.equal(result.delegated, 'El valor es **42**.');
    assert.equal(result.parentSawSubagentTool, false, 'Los pasos del subagente no entran en el historial principal');
    assert.equal(result.cards, 1);
    assert.equal(result.outerStandalone, true, 'El subagente no se mete en el grupo de llamadas: ya agrupa las suyas');
    assert.match(result.topGroupStatus, /^1\b/, 'El grupo principal no cuenta las herramientas del subagente');
    assert.equal(result.parentCardsInTopGroup, 1, 'La llamada siguiente del agente principal no cae dentro de la tarjeta del subagente');
    assert.equal(result.stepTextBeforeTools, true, 'El texto de cada paso precede a sus herramientas');
    assert.equal(result.emptyStepBlocks, 0);
    assert.equal(result.nestedCards, 1, 'La herramienta del subagente se pinta dentro de su tarjeta');
    assert.equal(result.stepText, 'Calculo el valor.');
    assert.equal(result.task, 'Compute 6 * 7 &lt;b&gt;now&lt;/b&gt;.');
    assert.equal(result.report, '42');
    assert.match(result.badge, /status-success/);
    assert.equal(result.collapsed, true);
    assert.equal(result.modelTagDisplay, 'none', 'Sin perfil «Subagente» no hay etiqueta de modelo, tampoco en móvil');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('Browser UI - el HTML exportado se abre solo, sin scripts, con el aspecto del chat y desplazamiento normal', async () => {
  const server = await startStaticServer();
  const browser = await createTestBrowser();
  try {
    const port = server.address().port;
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
    await waitForAppReady(page);
    await page.evaluate(() => {
      const elements = {
        messagesList: document.getElementById('messages-list'),
        welcomeBanner: document.getElementById('welcome-banner')
      };
      window.ChatState.replaceConversation({
        sessionId: 'export_html_test',
        messages: [{ id: 'u1', role: 'user', content: 'Hola' }],
        sessions: [{ id: 'export_html_test', title: 'Export', createdAt: 1000, updatedAt: 1000 }]
      });
      window.ChatUIConversation.renderSessionMessages(elements, window.ChatState.get('messages'), {
        resetTelemetry: () => {},
        updateTelemetry: () => {}
      });
    });
    const html = await page.evaluate(async () => (await window.ChatUITransfer.buildConversationExport('html')).content);
    assert.doesNotMatch(html, /<script/i);
    const expected = await page.evaluate(() => {
      const bubble = document.querySelector('.message-row.user .message-content');
      return { theme: document.documentElement.dataset.theme, background: getComputedStyle(bubble).backgroundColor };
    });
    const exported = await browser.newPage();
    await exported.setContent(html);
    const view = await exported.evaluate(() => {
      const bubble = document.querySelector('.message-row.user .message-content');
      const icon = document.querySelector('.messages-list use');
      return {
        theme: document.documentElement.dataset.theme,
        user: bubble.textContent.trim(),
        background: getComputedStyle(bubble).backgroundColor,
        overflow: getComputedStyle(document.body).overflowY,
        actions: document.querySelectorAll('.message-actions').length,
        iconResolved: !icon || Boolean(document.getElementById(icon.getAttribute('href').slice(1)))
      };
    });
    assert.deepEqual(view, { theme: expected.theme, user: 'Hola', background: expected.background, overflow: 'visible', actions: 0, iconResolved: true });
  } finally {
    await browser.close();
    await stopStaticServer(server);
  }
});

test('Browser UI - arranque con ?chat=<id> abre esa conversación, limpia la URL y HTML/Imprimir aborta si falla el cambio', async () => {
  const server = await startStaticServer();
  const browser = await createTestBrowser();
  try {
    const port = server.address().port;
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
    await waitForAppReady(page);
    await page.evaluate(async () => {
      await window.ChatStorage.saveConversation(
        { id: 'tab_target_1', title: 'Chat en pestaña', createdAt: 1000, updatedAt: 2000 },
        [{ id: 'm1', role: 'user', content: 'Mensaje en nueva pestaña' }]
      );
      await window.ChatStorage.saveConversation(
        { id: 'tab_other_2', title: 'Otro chat', createdAt: 1000, updatedAt: 2000 },
        [{ id: 'm2', role: 'user', content: 'Otro' }]
      );
    });
    await page.goto(`http://127.0.0.1:${port}/?chat=tab_target_1`, { waitUntil: 'load' });
    await waitForAppReady(page);
    await page.waitForFunction(() => window.ChatState?.get('sessions')?.activeId === 'tab_target_1');
    const urlAfter = await page.evaluate(() => location.search);
    assert.equal(urlAfter, '');
    const msgText = await page.locator('.message-row.user .message-content').textContent();
    assert.match(msgText, /Mensaje en nueva pestaña/);

    // Si hay un turno en marcha, exportar HTML de otro chat aborta sin generar el HTML del chat activo.
    const exportPromise = page.evaluate(() => {
      window.ChatState.set('streaming', { isGenerating: true });
      return window.ChatUITransfer.buildConversationExport('html', 'tab_other_2');
    });
    await page.locator('#notice-cancel').click();
    const htmlExport = await exportPromise;
    await page.evaluate(() => window.ChatState.set('streaming', { isGenerating: false }));
    assert.equal(htmlExport, null);
  } finally {
    await browser.close();
    await stopStaticServer(server);
  }
});

});
