const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Describer = require('../../js/rag-image-describer.js');
const { DEFAULT_DESCRIBE_MIN_SIDE } = require('../../js/defaults.js');

const connection = { apiUrl: 'http://127.0.0.1:1234/v1', apiType: 'openai', apiKey: '', model: 'qwen-vl', temperature: 0.2 };
const dataUrlOf = bytes => `data:image/png;base64,${Buffer.alloc(bytes, 1).toString('base64')}`;
const u16 = value => [value >> 8, value & 0xFF];
const u32 = value => [value >>> 24, (value >> 16) & 0xFF, (value >> 8) & 0xFF, value & 0xFF];
/** Data URL de `bytes` bytes que empieza por la cabecera dada (los píxeles no se leen). */
const headed = (mime, header, bytes) => {
  const data = Buffer.alloc(Math.max(bytes, header.length), 1);
  Buffer.from(header).copy(data);
  return `data:${mime};base64,${data.toString('base64')}`;
};
const png = (width, height, bytes = 50) => headed('image/png', [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, ...u32(13),
  ...Buffer.from('IHDR'), ...u32(width), ...u32(height)], bytes);
// Un segmento APP1 antes de la trama, como el EXIF de una foto.
const jpeg = (width, height) => headed('image/jpeg', [0xFF, 0xD8, 0xFF, 0xE1, ...u16(6), 1, 2, 3, 4, 0xFF, 0xC0, ...u16(17), 8,
  ...u16(height), ...u16(width), 3], 50);
const gif = (width, height) => headed('image/gif', [...Buffer.from('GIF89a'), width & 0xFF, width >> 8, height & 0xFF, height >> 8], 50);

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
const picture = (cursor, dataUrl) => image(cursor, 0, { dataUrl });

test('RagImageDescriber - describe las pendientes por páginas, salta por lado, megapíxeles y bytes en el borde y reutiliza las idénticas', async () => {
  const calls = [];
  globalThis.ChatAPI = {
    streamChatCompletion: async params => {
      calls.push(params);
      return { accumulatedText: ` Gráfico ${calls.length} `, stats: { promptTokens: 60, completionTokens: 90 } };
    }
  };
  const { request, saved } = fakeBranch([
    picture(1, png(10, 20)),
    picture(2, png(9, 20)),
    picture(3, png(1000, 1000, 100)),
    picture(4, png(1000, 1001)),
    picture(5, png(10, 10, 101)),
    picture(6, jpeg(10, 30)),
    picture(7, jpeg(30, 9)),
    picture(8, gif(9, 30)),
    picture(9, 'data:image/png;base64,AAAA'),
    picture(11, 'data:image/jp2;base64,AAAADGpQICANCocK'),
    image(12, 50, { known: { text: 'Logo', model: 'otro' } })
  ]);
  const usage = [];
  const warnings = [];
  const summary = await Describer.describeBranchImages({
    request, connection, instruction: 'Describe la imagen.', limits: { minImageSide: 10, maxImageMegapixels: 1, maxImageBytes: 100 },
    onUsage: value => usage.push(value), onWarning: text => warnings.push(text)
  });

  assert.deepEqual(saved.map(({ imageId, text, model }) => [imageId, text, model]), [
    ['img_1', 'Gráfico 1', 'qwen-vl'],
    ['img_3', 'Gráfico 2', 'qwen-vl'],
    ['img_6', 'Gráfico 3', 'qwen-vl'],
    ['img_9', 'Gráfico 4', 'qwen-vl'],
    ['img_12', 'Logo', 'otro']
  ]);
  assert.equal(calls.length, 4, 'Ni las de fuera de los topes, ni las de formato no admitido, ni la idéntica a una descrita llegan al modelo; la de dimensiones desconocidas, sí');
  assert.equal(calls[0].model, 'qwen-vl');
  const [text, sent] = calls[0].messages[0].content;
  assert.match(text.text, /^Describe la imagen\.\n\nDocument: informe\.pdf\nImage label: Figura 1\nPage: 3\n\n.*\nVentas por región$/s);
  assert.equal(sent.image_url.url, png(10, 20));
  assert.equal(usage.at(-1).modelCalls, 4);
  assert.deepEqual(warnings, []);
  assert.equal(summary, 'Described 4 of 11 pending images (12 in the branch): 1 reused from identical images, 6 skipped by size or format, 0 failed.');

  // Sin minImageSide explícito aplica DEFAULT_DESCRIBE_MIN_SIDE (salta N-1 y describe N); con 0 describe las pequeñas.
  const defBranch = fakeBranch([
    picture(1, png(DEFAULT_DESCRIBE_MIN_SIDE - 1, 200)),
    picture(2, png(DEFAULT_DESCRIBE_MIN_SIDE, 200))
  ]);
  await Describer.describeBranchImages({ request: defBranch.request, connection, instruction: 'Describe.' });
  assert.deepEqual(defBranch.saved.map(item => item.imageId), ['img_2']);

  const zeroBranch = fakeBranch([picture(1, png(16, 16))]);
  await Describer.describeBranchImages({ request: zeroBranch.request, connection, instruction: 'Describe.', limits: { minImageSide: 0 } });
  assert.deepEqual(zeroBranch.saved.map(item => item.imageId), ['img_1']);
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

  // El modelo responde pero el servidor no guarda: también son fallos seguidos, y no se sigue gastando llamadas.
  let modelCalls = 0;
  globalThis.ChatAPI = { streamChatCompletion: async () => ({ accumulatedText: `ok ${++modelCalls}`, stats: null }) };
  const unsaved = fakeBranch([...images, image(max + 2, 5)]);
  const rejectSave = async (method, params) => {
    if (method === 'zerochat/run/rag/describe') throw new Error('MCP error (-32602)');
    return unsaved.request(method, params);
  };
  await assert.rejects(Describer.describeBranchImages({ request: rejectSave, connection, instruction: 'x' }),
    new RegExp(`failed ${max} times in a row: MCP error`));
  assert.equal(modelCalls, max);

  globalThis.ChatAPI = {
    streamChatCompletion: async ({ onError }) => {
      onError(Object.assign(new Error('connect ECONNREFUSED'), { modelUnavailable: true }));
      return null;
    }
  };
  await assert.rejects(Describer.describeBranchImages({ request: fakeBranch(images).request, connection, instruction: 'x' }),
    error => error.modelUnavailable === true, 'Sin ninguna descrita, el modelo inalcanzable sube tal cual para el perfil de respaldo');
});
