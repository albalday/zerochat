const { test } = require('node:test');
const assert = require('node:assert/strict');
const FileParser = require('../../js/file-parser.js');

test('FileParser - compacta glifos espaciados línea a línea y preserva el texto normal', () => {
  assert.equal(FileParser.collapseSpacedGlyphs('C a s h\nC a p i t a l   E x p e n d i t u r e s\n1 , 5 0 0'), 'CASH\nCAPITAL EXPENDITURES\n1,500');
  // Solo se juntan letras y cifras aisladas, nunca el final o el inicio de una palabra.
  const prose = 'Revenue grew with A Significant margin in 2019 - 2020\nThe report of the company shows that the results for the year are in line with the plan.';
  assert.equal(FileParser.collapseSpacedGlyphs(prose), prose);
});

test('FileParser - compacta páginas PDF que contienen un glifo por línea', () => {
  const extracted = [
    '--- Page 60 ---',
    'C', 'a', 's', 'h', '',
    'F', 'l', 'o', 'w', 's', '',
    'f', 'r', 'o', 'm', '',
    'I', 'n', 'v', 'e', 's', 't', 'i', 'n', 'g', '',
    'A', 'c', 't', 'i', 'v', 'i', 't', 'i', 'e', 's', '',
    '(', '1', ',', '5', '7', '7', ')'
  ].join('\n');

  const normalized = FileParser.collapseVerticallySplitGlyphs(extracted);
  assert.match(normalized, /Cash Flows from Investing Activities \(1,577\)/);
  assert.doesNotMatch(normalized, /C\na\ns\nh/);
});

test('FileParser - usa el mapa ToUnicode de la fuente PDF activa', () => {
  const aggregate = new Map([['0001', 'X']]);
  aggregate.byFontName = new Map([
    ['F1', new Map([['0001', 'A']])],
    ['F2', new Map([['0001', 'B']])]
  ]);

  const stream = 'BT /F1 12 Tf <0001> Tj /F2 12 Tf <0001> Tj ET';
  assert.equal(FileParser.parsePdfStreamText(stream, aggregate), 'AB');
});


test('FileParser.parseFile - un documento ofimático se adjunta como Markdown con sus imágenes para modelos con visión', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const bytes = fs.readFileSync(path.resolve(__dirname, '../fixtures/office/pandoc.odt'));
  const parsed = await FileParser.parseFile(new File([bytes], 'informe.odt', { type: '' }));
  assert.equal(parsed.type, 'office');
  assert.equal(parsed.format, 'odt');
  assert.equal(parsed.documentKind, 'OpenDocument text');
  assert.match(parsed.content, /^# Informe trimestral$/m);
  assert.match(parsed.content, /\[Image: Image 1 \(page 1\) \(attached image 1\)\]/);
  assert.doesNotMatch(parsed.content, /rag-image:/);
  assert.deepEqual(parsed.images.map(image => [image.name, image.mimeType]), [['informe.odt: Image 1 (page 1)', 'image/png']]);
  assert.match(parsed.images[0].dataUrl, /^data:image\/png;base64,/);

  await assert.rejects(FileParser.parseFile(new File([new Uint8Array([0xD0, 0xCF, 0x11, 0xE0])], 'acta.doc')),
    /Word 97-2003 files \(\.doc\) are not supported/);
});

test('FileParser.findPdfStreamBounds - usa /Length directo y recorta EOL solo como último recurso', () => {
  const rows = [
    ['/Length directo con datos terminados en 0x0A', '1 0 obj\n<< /Length 3 >>\nstream\nAB\n\nendstream', 'AB\n'],
    ['/Length directo con datos terminados en 0x0D', '1 0 obj\n<< /Length 3 >>\nstream\r\nAB\r\r\nendstream', 'AB\r'],
    ['/Length directo sin EOL antes de endstream', '1 0 obj\n<< /Length 2 >>\nstream\nABendstream', 'AB'],
    ['/Length1 no es /Length', '1 0 obj\n<< /Length1 3 >>\nstream\nAB\n\nendstream', 'AB'],
    ['/Length indirecto: recorte de EOL', '1 0 obj\n<< /Length 3 0 R >>\nstream\nAB\n\nendstream', 'AB'],
    ['/Length corto que no cae en endstream: recorte de EOL', '1 0 obj\n<< /Length 1 >>\nstream\nAB\nendstream', 'AB'],
    ['/Length que rebasa endstream: recorte de EOL', '1 0 obj\n<< /Length 9 >>\nstream\nAB\nendstream', 'AB'],
    ['Sin cabecera obj: recorte de EOL', '<< /Length 3 >>\nstream\nAB\n\nendstream', 'AB']
  ];
  for (const [name, text, expected] of rows) {
    const streamIdx = text.indexOf('stream');
    const { dataStart, dataEnd } = FileParser.findPdfStreamBounds(text, streamIdx, text.indexOf('endstream', streamIdx));
    assert.equal(text.substring(dataStart, dataEnd), expected, name);
  }
});
