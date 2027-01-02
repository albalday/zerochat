const test = require('node:test');
const assert = require('node:assert');
const ChatUtils = require('../../js/utils.js');
const { mockFetch } = require('../helpers/network-mock.js');

test('ChatUtils - escapa HTML y sanea URLs y orígenes de imagen no confiables', () => {
  assert.strictEqual(ChatUtils.escapeHtml('<script>alert("XSS")&\'test\'</script>'), '&lt;script&gt;alert(&quot;XSS&quot;)&amp;&#39;test&#39;&lt;/script&gt;');
  assert.strictEqual(ChatUtils.escapeHtml(null), '');
  assert.strictEqual(ChatUtils.escapeHtml(undefined), '');

  assert.equal(ChatUtils.sanitizeUrl('https://example.test/" onclick="alert(1)'), 'https://example.test/&quot; onclick=&quot;alert(1)');
  assert.equal(ChatUtils.sanitizeUrl('javascript:alert(1)'), '#');
  assert.equal(ChatUtils.sanitizeUrl('//evil.test/path'), '#');
  for (const hidden of ['\x01javascript:alert(1)', 'java\tscript:alert(1)', 'java\nscript:alert(1)', ' \x00javascript:alert(1)', 'javascript\x7f:alert(1)', '\x03//evil.test']) {
    assert.equal(ChatUtils.sanitizeUrl(hidden), '#', JSON.stringify(hidden));
  }
  assert.equal(ChatUtils.sanitizeUrl('https://e.test/\ta'), 'https://e.test/a');
  assert.equal(ChatUtils.sanitizeUrl('file:///home/yo/nq/RESULTADOS.md#L2'), 'file:///home/yo/nq/RESULTADOS.md#L2');
  assert.equal(ChatUtils.sanitizeUrl('C:\\Users\\yo\\nq\\RESULTADOS.md'), 'C:\\Users\\yo\\nq\\RESULTADOS.md');
  assert.equal(ChatUtils.sanitizeUrl('file://evil.test/share/a.md'), '#');
  assert.equal(ChatUtils.sanitizeUrl('file:////evil.test/share/a.md'), '#');
  assert.equal(ChatUtils.sanitizeUrl('c:alert(1)'), '#');
  assert.equal(ChatUtils.sanitizeImageUrl('https://example.test/a.png'), 'https://example.test/a.png');
  assert.equal(ChatUtils.sanitizeImageUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(ChatUtils.sanitizeImageUrl('javascript:alert(1)'), '');
  assert.equal(ChatUtils.sanitizeImageUrl('data:image/png;base64,AAAA\n BBBB=='), 'data:image/png;base64,AAAABBBB==');
  assert.equal(ChatUtils.sanitizeImageUrl('data:image/png;base64,AAAA.BBBB=='), '');
  assert.equal(ChatUtils.sanitizeImageUrl('data:image/png;base64,AAAA" onerror="alert(1)'), '');
  assert.equal(ChatUtils.sanitizeImageUrl('data:image/png;base64,AAAA<script>'), '');
  assert.equal(ChatUtils.sanitizeImageUrl('https://example.test/a.png" onerror="alert(1)'), '');
  assert.equal(ChatUtils.sanitizeImageUrl('blob:https://example.test/1234 onerror=alert(1)'), '');
  assert.equal(ChatUtils.sanitizeImageUrl('rag-image://doc_1:img.1-a'), 'rag-image://doc_1:img.1-a');
  assert.equal(ChatUtils.sanitizeImageUrl('rag-image://../bad:img_1'), '');
  assert.equal(ChatUtils.sanitizeImageUrl('rag-image://doc_only'), '');
  assert.deepStrictEqual(ChatUtils.parseRagImageRef('RAG-IMAGE://doc_1:img.1-a'), { documentId: 'doc_1', imageId: 'img.1-a' });
  assert.strictEqual(ChatUtils.parseRagImageRef('rag-image://../bad:img_1'), null);
});

test('ChatUtils - fetchWithTimeout combina la señal de quien llama con el plazo', async t => {
  const signals = [];
  mockFetch(t, async (_url, options) => { signals.push(options.signal); return { ok: true }; });
  // Reloj simulado: el plazo vence al avanzarlo, sin esperas reales.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const caller = new AbortController();
  await ChatUtils.fetchWithTimeout('http://x', { signal: caller.signal }, 20);
  t.mock.timers.tick(40);
  assert.equal(signals[0].aborted, false, 'Terminada la petición, el plazo ya no la cancela');

  mockFetch(t, (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
  }));
  const withCaller = new AbortController();
  const timedOut = ChatUtils.fetchWithTimeout('http://x', { signal: withCaller.signal }, 20);
  t.mock.timers.tick(20);
  await assert.rejects(timedOut, /abort/i, 'El plazo se aplica aunque haya señal propia');

  const cancelled = new AbortController();
  const pending = ChatUtils.fetchWithTimeout('http://x', { signal: cancelled.signal }, 0);
  let settled = false;
  pending.catch(() => {}).finally(() => { settled = true; });
  t.mock.timers.tick(10 ** 6);
  await Promise.resolve();
  assert.equal(settled, false, 'Con plazo 0 solo cancela quien llama');
  cancelled.abort();
  await assert.rejects(pending);
});



test('ChatUtils.createListenerGroup - dispose retira listeners y limpiezas, y el grupo admite un nuevo montaje', () => {
  const group = ChatUtils.createListenerGroup();
  const target = new EventTarget();
  const calls = [];
  group.listen(target, 'ping', () => calls.push('first'));
  group.onDispose(() => calls.push('cleanup'));
  target.dispatchEvent(new Event('ping'));
  group.dispose();
  target.dispatchEvent(new Event('ping'));
  assert.deepStrictEqual(calls, ['first', 'cleanup']);

  group.listen(target, 'ping', () => calls.push('second'));
  target.dispatchEvent(new Event('ping'));
  group.dispose();
  group.dispose();
  assert.deepStrictEqual(calls, ['first', 'cleanup', 'second'], 'Cada limpieza corre una sola vez');
});

test('Utils.matchesToolDecision solo acepta la llamada aprobada, con los argumentos en cualquier orden', () => {
  const decision = { toolName: 'run_command', args: { command: 'npm test', timeout_seconds: 60 }, decision: 'allow_once' };
  assert.strictEqual(ChatUtils.matchesToolDecision(decision, 'run_command', { timeout_seconds: 60, command: 'npm test' }), true);
  assert.strictEqual(ChatUtils.matchesToolDecision(decision, 'run_command', { command: 'rm -rf build', timeout_seconds: 60 }), false);
  assert.strictEqual(ChatUtils.matchesToolDecision(decision, 'run_command', { command: 'npm test' }), false);
  assert.strictEqual(ChatUtils.matchesToolDecision(decision, 'write_file', { command: 'npm test', timeout_seconds: 60 }), false);
  // Sin argumentos aprobados no vale para ninguna llamada.
  assert.strictEqual(ChatUtils.matchesToolDecision({ toolName: 'run_command', decision: 'allow_once' }, 'run_command', {}), false);
  assert.strictEqual(ChatUtils.matchesToolDecision(null, 'run_command', {}), false);
  assert.strictEqual(ChatUtils.canonicalJson({ b: [{ d: 1, c: 2 }], a: 1 }), '{"a":1,"b":[{"c":2,"d":1}]}');
});

test('Utils.formatDuration formatea segundos, minutos y horas', () => {
  for (const [seconds, expected] of [[3.14, '3.1 s'], [-1, '0.0 s'], [42.7, '42 s'], [72, '1:12'], [3725, '1:02:05'], ['x', '0.0 s']]) {
    assert.equal(ChatUtils.formatDuration(seconds), expected, String(seconds));
  }
});

test('Utils.resolveProjectLinkPath resuelve rutas relativas, absolutas del proyecto y file:/// y rechaza el resto', () => {
  const unix = '/home/alberto/vs/nq';
  const win = 'C:\\Users\\alberto\\nq';
  const cases = [
    ['RESULTADOS.md', unix, 'RESULTADOS.md'],
    ['./docs/Mi%20informe.md#L2', unix, 'docs/Mi informe.md'],
    ['100%.md', unix, '100%.md'],
    ['/home/alberto/vs/nq/examples/hermanos.rs', unix, 'examples/hermanos.rs'],
    ['/home/alberto/vs/nq/RESULTADOS.md', `${unix}/`, 'RESULTADOS.md'],
    ['/home/alberto/vs/nq/./docs/a.md?v=1#L5', unix, 'docs/a.md'],
    ['file:///home/alberto/vs/nq/examples/hermanos.rs#L10-L20', unix, 'examples/hermanos.rs'],
    ['file:///home/yo/otro%20proyecto/docs/Mi%20informe.md', '/home/yo/otro proyecto', 'docs/Mi informe.md'],
    // Un % literal en el nombre no impide decodificar %20 de la misma ruta.
    ['./docs/Mi%20informe/100%.md', unix, 'docs/Mi informe/100%.md'],
    ['file:///home/yo/otro%20proyecto/100%.md', '/home/yo/otro proyecto', '100%.md'],
    ['/home/yo/otro%20proyecto/docs/%2e%2e/100%.md', '/home/yo/otro proyecto', null],
    ['C:\\Users\\alberto\\nq\\docs\\a.md', win, 'docs/a.md'],
    ['file:///c:/Users/alberto/nq/docs/a.md#L3', win, 'docs/a.md'],
    ['file:///c:/a.md', 'C:\\', 'a.md'],
    // Bordes y rechazos: prefijo hermano, raíz del proyecto, traversal, fuera del proyecto, host remoto y web.
    ['/home/alberto/vs/nq-extra/RESULTADOS.md', unix, null],
    ['/home/alberto/vs/nq', unix, null],
    ['/home/alberto/vs/nq/', unix, null],
    ['/home/alberto/vs/nq/../zerochat/AGENTS.md', unix, null],
    ['../zerochat/AGENTS.md', unix, null],
    ['/etc/passwd', unix, null],
    ['file:///etc/passwd', unix, null],
    ['file://evil.test/home/alberto/vs/nq/a.md', unix, null],
    ['file:////evil.test/share/a.md', unix, null],
    ['C:/Users/alberto/otro/a.md', win, null],
    ['/home/alberto/vs/nq/RESULTADOS.md', '', null],
    ['https://example.org/a.md', unix, null],
    ['//example.org/a.md', unix, null],
    ['mailto:a@example.org', unix, null],
    ['#seccion', unix, null],
    ['?q=1', unix, null]
  ];
  for (const [href, projectDir, expected] of cases) {
    assert.strictEqual(ChatUtils.resolveProjectLinkPath(href, projectDir), expected, `${href} (${projectDir})`);
  }
});
