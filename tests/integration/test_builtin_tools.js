const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const AgentCore = require('../../js/agent-core.js');

const ROOT_DIR = path.resolve(__dirname, '../..');
const BUILTIN_DIR = path.join(ROOT_DIR, 'js/tools/builtin');
const getTool = name => AgentCore.registry.getTool(name);

// Claves de la especificación documentadas en la lista inicial de js/tools/README.md, sin lo que va
// entre paréntesis (firmas y subclaves) ni lo que sigue a los dos puntos.
function documentedToolKeys() {
  const readme = fs.readFileSync(path.join(ROOT_DIR, 'js/tools/README.md'), 'utf-8');
  const bullets = readme.split('\n\n').find(block => block.startsWith('- `definition`')).split('\n');
  return bullets.flatMap(line => {
    const head = line.replace(/\([^)]*\)/g, '').split(':')[0];
    return Array.from(head.matchAll(/`([\w$]+)`/g), match => match[1]);
  }).sort();
}

test('Builtin Tools - las especificaciones solo usan las claves documentadas en js/tools/README.md', () => {
  const documented = documentedToolKeys();
  const accepted = AgentCore.Tool.toString().match(/constructor\(\{(.*?)\}\)\s*\{/)[1]
    .split(',').map(part => part.split('=')[0].trim()).sort();
  assert.deepEqual(documented, accepted, 'README.md y el constructor de Tool deben listar las mismas claves');
  for (const file of fs.readdirSync(BUILTIN_DIR).filter(name => name.endsWith('.tool.js'))) {
    const undocumented = Object.keys(require(path.join(BUILTIN_DIR, file))).filter(key => !documented.includes(key));
    assert.deepEqual(undocumented, [], `${file} usa claves sin documentar`);
  }
});

test('Builtin Tools - execute_javascript limpia las marcas de código y formatea la salida', async () => {
  const tool = getTool('execute_javascript');
  let receivedCode = '';
  const result = await tool.execute({ javascript: '```javascript\nreturn 21 * 2;\n```' }, {
    services: { sandbox: { execute: async code => { receivedCode = code; return { success: true, result: '42' }; } } }
  });

  assert.equal(receivedCode, 'return 21 * 2;');
  assert.equal(tool.toModel({}, result), '42');
  assert.equal(tool.toModel({}, { success: true, result: 0 }), '0');
  assert.equal(tool.toModel({}, { success: true, logs: ['a', 'b'] }), 'a\nb');
  assert.equal(tool.toModel({}, { success: false, error: 'boom' }), 'Error: boom');
  assert.match(tool.toMarkdown({ code: 'return 21 * 2;' }, result), /execute_javascript[\s\S]*return 21 \* 2;[\s\S]*42/);
  assert.ok(!tool.description.toLowerCase().includes('sandbox'), 'El modelo no lee la palabra sandbox');
});

test('Builtin Tools - fetch_web_page acepta los nombres de URL que usan los modelos', async () => {
  const urls = [];
  const webBrowser = { fetchPage: async url => { urls.push(url); return { success: true, content: 'Página' }; } };
  const page = await getTool('fetch_web_page').execute({ href: 'https://example.com/article' }, { services: { webBrowser } });
  await getTool('fetch_web_page').execute({ URL: 'https://example.com/document.pdf' }, { services: { webBrowser } });

  assert.deepEqual(urls, ['https://example.com/article', 'https://example.com/document.pdf']);
  assert.equal(getTool('fetch_web_page').toModel({}, page), JSON.stringify(page));
  assert.match(getTool('fetch_web_page').toMarkdown({ url: 'https://example.com/document.pdf' }, page), /fetch_web_page[\s\S]*document\.pdf/);
});

test('Builtin Tools - las herramientas knowledge_* delegan en el servicio RAG y dan al modelo su texto o su error', async () => {
  const calls = [];
  const reply = (kind, value) => async (args, context) => { calls.push([kind, args, context.signal]); return value; };
  const ragService = {
    knowledgeSearch: reply('search', { success: true, text: '[KNOWLEDGE SEARCH "x" in Browser: 2 results]' }),
    knowledgeDocuments: reply('documents', { success: true, text: '[KNOWLEDGE DOCUMENTS: 1]' }),
    knowledgeRead: reply('read', { success: false, error: 'Chunk c9 is not in the active knowledge branches.' }),
    knowledgeImage: reply('image', { success: true, imageRef: 'rag-image://d:i', label: 'Logo', page: 2, mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' })
  };
  const signal = new AbortController().signal;
  const context = { signal, services: { ragService } };
  const run = async (name, args) => getTool(name).toModel(args, await getTool(name).execute(args, context));

  assert.equal(await run('knowledge_search', { query: 'x' }), '[KNOWLEDGE SEARCH "x" in Browser: 2 results]');
  assert.equal(await run('knowledge_documents', { filter: 'a' }), '[KNOWLEDGE DOCUMENTS: 1]');
  assert.deepEqual(JSON.parse(await run('knowledge_read', { chunk_id: 'c9' })), { success: false, error: 'Chunk c9 is not in the active knowledge branches.' });
  assert.deepEqual(JSON.parse(await run('knowledge_image', { ref: 'rag-image://d:i' })),
    { success: true, ref: 'rag-image://d:i', label: 'Logo', markdown: '![Logo](rag-image://d:i)', page: 2, mime_type: 'image/png' });
  assert.deepEqual(calls.map(([kind, args, received]) => [kind, args, received === signal]), [
    ['search', { query: 'x' }, true], ['documents', { filter: 'a' }, true], ['read', { chunk_id: 'c9' }, true], ['image', { ref: 'rag-image://d:i' }, true]
  ]);
  assert.match(getTool('knowledge_search').toMarkdown({ query: 'x' }, { text: '[KNOWLEDGE SEARCH "x" in Browser: 2 results]' }), /\[2 results\]/);
  assert.match(getTool('knowledge_documents').toMarkdown({ filter: 'Walmart' }, { text: '[KNOWLEDGE DOCUMENTS: 1]' }), /1 indexed documents, filter "Walmart"/);
});

test('Builtin Tools - wait espera unos segundos o hasta una hora local, y se corta con el turno', async t => {
  const tool = getTool('wait');
  assert.equal(AgentCore.registry.getTool('sleep'), tool, 'Los modelos la llaman también sleep');
  const maxSeconds = tool.parameters.properties.seconds.maximum;
  for (const args of [{}, { seconds: 5, until: '10:00' }, { seconds: 0 }, { seconds: maxSeconds + 1 }, { until: '24:00' }, { until: '9.30' }]) {
    const result = await tool.execute(args, {});
    assert.equal(result.success, false, JSON.stringify(args));
  }

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(2026, 10, 15, 10, 0, 0).getTime() });
  const settle = async ms => {
    for (let step = 0; step < ms; step += 1000) {
      t.mock.timers.tick(1000);
      await Promise.resolve();
    }
  };
  const bySeconds = tool.execute({ seconds: 90 }, {});
  await settle(90000);
  const seconds = await bySeconds;
  assert.deepEqual(seconds, { success: true, until: '10:01:30', waited_s: 90 });
  assert.deepEqual(JSON.parse(tool.toModel({}, seconds)), { success: true, until: '10:01:30', waited_s: 90, note: 'Wait finished, continue.' });

  // Una hora que ya ha pasado hoy (son las 10:01:30) es la de mañana.
  const tomorrow = tool.execute({ until: '9:30' }, {});
  const untilTomorrow = (23 * 3600 + 28 * 60 + 30) * 1000;
  await settle(untilTomorrow);
  assert.deepEqual(await tomorrow, { success: true, until: '09:30:00', waited_s: untilTomorrow / 1000 });

  const controller = new AbortController();
  const stopped = tool.execute({ until: '12:00:30' }, { signal: controller.signal });
  await settle(5000);
  controller.abort();
  await assert.rejects(stopped, /cancelled by the user/);

  const atLimit = tool.execute({ seconds: maxSeconds });
  t.mock.timers.tick(maxSeconds * 1000);
  assert.equal((await atLimit).waited_s, maxSeconds);
});

test('Builtin Tools - ask_user valida opciones y cede el turno', async () => {
  const tool = getTool('ask_user');

  assert.equal((await tool.execute({ question: '', options: ['a', 'b'] })).success, false);
  assert.equal((await tool.execute({ question: '¿Cuál?', options: [{ label: 'Solo' }] })).success, false);
  assert.equal((await tool.execute({ question: '¿Cuál?', options: ['a', 'b', 'c', 'd', 'e'] })).success, false);
  assert.equal((await tool.execute({ question: '¿Cuál?', options: [{ label: 'Igual' }, { label: 'igual' }] })).success, false, 'Etiquetas duplicadas no cuentan como opciones distintas');

  const result = await tool.execute({ question: ' ¿Aplico el cambio? ', options: [{ label: 'Aplicar', description: 'Escribe AGENTS.md' }, 'Cancelar'] });
  assert.deepEqual(result, {
    success: true,
    endTurn: true,
    question: '¿Aplico el cambio?',
    options: [{ label: 'Aplicar', description: 'Escribe AGENTS.md' }, { label: 'Cancelar', description: '' }]
  });
  assert.match(tool.toModel({}, result), /next user message/);
  assert.match(tool.toMarkdown({}, result), /ask_user\*\*: ¿Aplico el cambio\?[\s\S]*- Aplicar — Escribe AGENTS\.md/);

});

