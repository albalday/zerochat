const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Describer = require('../../js/rag-image-describer.js');

const connection = { apiUrl: 'http://127.0.0.1:1234/v1', apiType: 'openai', apiKey: '', model: 'qwen-vl', temperature: 0.2 };
const dataUrlOf = bytes => `data:image/png;base64,${Buffer.alloc(bytes, 1).toString('base64')}`;

afterEach(() => { delete globalThis.ChatAPI; });

/** Servidor falso de zerochat/run/rag/*: `images` en orden, dos por página; guarda lo descrito en `saved`. */
function fakeBranch(images) {
  const saved = [];
  const request = async (method, params) => {
    if (method === 'zerochat/run/rag/pending') {
      const rest = images.filter(image => image.cursor > params.after);
      const items = rest.slice(0, 2).map(({ cursor, documentId, imageId }) => ({ cursor, documentId, imageId }));
      return { items, nextCursor: rest.length > 2 ? items[1].cursor : null, stats: { images: images.length + 1, described: 1 } };
    }
    const image = images.find(item => item.imageId === params.imageId);
    if (method === 'zerochat/run/rag/image') {
      return { image: { id: image.imageId, dataUrl: image.dataUrl, label: 'Figura 1', page: 3 }, documentTitle: 'informe.pdf',
               context: 'Ventas por región', known: image.known || null };
    }
    if (method === 'zerochat/run/rag/describe') {
      saved.push(params);
      return { chunks: 1 };
    }
    throw new Error(`unexpected ${method}`);
  };
  return { request, saved };
}

const image = (cursor, bytes, extra = {}) => ({ cursor, documentId: 'doc_a', imageId: `img_${cursor}`, dataUrl: dataUrlOf(bytes), ...extra });

test('RagImageDescriber - describe las pendientes por páginas, salta por tamaño en el borde y reutiliza las idénticas', async () => {
  const calls = [];
  globalThis.ChatAPI = {
    streamChatCompletion: async params => {
      calls.push(params);
      return { accumulatedText: ` Gráfico ${calls.length} `, stats: { promptTokens: 60, completionTokens: 90 } };
    }
  };
  const { request, saved } = fakeBranch([
    image(1, 10),
    image(2, 9),
    image(3, 100),
    image(4, 101),
    image(5, 50, { known: { text: 'Logo', model: 'otro' } })
  ]);
  const usage = [];
  const warnings = [];
  const summary = await Describer.describeBranchImages({
    request, connection, instruction: 'Describe la imagen.', limits: { minImageBytes: 10, maxImageBytes: 100 },
    onUsage: value => usage.push(value), onWarning: text => warnings.push(text)
  });

  assert.deepEqual(saved.map(({ imageId, text, model }) => [imageId, text, model]), [
    ['img_1', 'Gráfico 1', 'qwen-vl'],
    ['img_3', 'Gráfico 2', 'qwen-vl'],
    ['img_5', 'Logo', 'otro']
  ]);
  assert.equal(calls.length, 2, 'Ni las de fuera de tamaño ni la idéntica a una descrita llegan al modelo');
  assert.equal(calls[0].model, 'qwen-vl');
  const [text, picture] = calls[0].messages[0].content;
  assert.match(text.text, /^Describe la imagen\.\n\nDocument: informe\.pdf\nImage label: Figura 1\nPage: 3\n\n.*\nVentas por región$/s);
  assert.equal(picture.image_url.url, dataUrlOf(10));
  assert.equal(usage.at(-1).modelCalls, 2);
  assert.deepEqual(warnings, []);
  assert.equal(summary, 'Described 2 of 5 pending images (6 in the branch): 1 reused from identical images, 2 skipped by size, 0 failed.');
});

test('RagImageDescriber - cuenta la imagen que falla y deja la ejecución tras MAX_CONSECUTIVE_FAILURES fallos seguidos', async () => {
  const max = Describer.MAX_CONSECUTIVE_FAILURES;
  let failNext = max - 1;
  globalThis.ChatAPI = {
    streamChatCompletion: async ({ onError }) => {
      if (failNext-- > 0) {
        onError(new Error('HTTP 500'));
        return null;
      }
      return { accumulatedText: 'ok', stats: null };
    }
  };
  const images = Array.from({ length: max + 1 }, (_, index) => image(index + 1, 5));
  const first = fakeBranch(images);
  const warnings = [];
  const summary = await Describer.describeBranchImages({ request: first.request, connection, instruction: 'x', onWarning: text => warnings.push(text) });
  assert.equal(warnings.length, max - 1, 'N-1 fallos seguidos: sigue con la siguiente');
  assert.match(warnings[0], /^doc_a:img_1: HTTP 500$/);
  assert.match(summary, /Described 2 of .* 4 failed\.$/);

  failNext = max;
  const second = fakeBranch(images);
  await assert.rejects(Describer.describeBranchImages({ request: second.request, connection, instruction: 'x' }),
    new RegExp(`failed ${max} times in a row: HTTP 500`));
  assert.deepEqual(second.saved, []);

  globalThis.ChatAPI = {
    streamChatCompletion: async ({ onError }) => {
      onError(Object.assign(new Error('connect ECONNREFUSED'), { modelUnavailable: true }));
      return null;
    }
  };
  await assert.rejects(Describer.describeBranchImages({ request: fakeBranch(images).request, connection, instruction: 'x' }),
    error => error.modelUnavailable === true, 'Sin ninguna descrita, el modelo inalcanzable sube tal cual para el perfil de respaldo');
});
