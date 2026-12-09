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

function buildAes256Pdf({ revision = 6, userPassword = '', literalEncryptStrings = false, pageInObjStm = false, pageText = 'Quarterly revenue 2026' } = {}) {
  const crypto = require('node:crypto');
  const zlib = require('node:zlib');

  function r6Hash(password, salt) {
    const algos = ['sha256', 'sha384', 'sha512'];
    let k = crypto.createHash('sha256').update(Buffer.concat([password, salt])).digest();
    let round = 0;
    let lastByte = 0;
    while (round < 64 || lastByte > round - 32) {
      const unit = Buffer.concat([password, k]);
      const repeated = Buffer.concat(Array.from({ length: 64 }, () => unit));
      const cipher = crypto.createCipheriv('aes-128-cbc', k.subarray(0, 16), k.subarray(16, 32));
      cipher.setAutoPadding(false);
      const e = Buffer.concat([cipher.update(repeated), cipher.final()]);
      let sumMod3 = 0;
      for (let i = 0; i < 16; i++) sumMod3 = (sumMod3 + e[i]) % 3;
      k = crypto.createHash(algos[sumMod3]).update(e).digest();
      lastByte = e[e.length - 1];
      round++;
    }
    return k.subarray(0, 32);
  }

  function formatPdfBytes(buf, asLiteral) {
    if (!asLiteral) return `<${buf.toString('hex')}>`;
    let out = '(';
    for (const b of buf) {
      if (b === 0x5C) out += '\\\\';
      else if (b === 0x28) out += '\\(';
      else if (b === 0x29) out += '\\)';
      else if (b === 0x0A) out += '\\n';
      else if (b === 0x0D) out += '\\r';
      else out += String.fromCharCode(b);
    }
    return out + ')';
  }

  function encryptStream(fileKey, plain, ivSeed) {
    const iv = Buffer.alloc(16, ivSeed);
    const cipher = crypto.createCipheriv('aes-256-cbc', fileKey, iv);
    return Buffer.concat([iv, cipher.update(plain), cipher.final()]);
  }

  const passwordBuf = Buffer.from(userPassword, 'utf8');
  const fileKey = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex');
  // Incluye bytes especiales (0x0A, 0x0D, 0x28, 0x29, 0x5C) en la sal para probar escapes literales.
  const valSalt = Buffer.from([0x0A, 0x0D, 0x28, 0x29, 0x5C, 0x41, 0x42, 0x43]);
  const keySalt = Buffer.from([0x5C, 0x28, 0x29, 0x0A, 0x0D, 0x44, 0x45, 0x46]);

  const uHash = revision === 6
    ? r6Hash(passwordBuf, valSalt)
    : crypto.createHash('sha256').update(Buffer.concat([passwordBuf, valSalt])).digest();
  const ueKey = revision === 6
    ? r6Hash(passwordBuf, keySalt)
    : crypto.createHash('sha256').update(Buffer.concat([passwordBuf, keySalt])).digest();
  const uEntry = Buffer.concat([uHash, valSalt, keySalt]);

  const ueCipher = crypto.createCipheriv('aes-256-cbc', ueKey, Buffer.alloc(16, 0));
  ueCipher.setAutoPadding(false);
  const ueEntry = Buffer.concat([ueCipher.update(fileKey), ueCipher.final()]);

  const contentPlain = zlib.deflateSync(Buffer.from(`BT /F1 12 Tf (${pageText}) Tj ET`, 'latin1'));
  const contentEnc = encryptStream(fileKey, contentPlain, 0x11);

  const chunks = [Buffer.from('%PDF-1.7\n', 'latin1')];
  const pushText = (s) => chunks.push(Buffer.from(s, 'latin1'));
  const pushStreamObj = (num, dict, streamBytes) => {
    pushText(`${num} 0 obj\n<< ${dict} /Length ${streamBytes.length} >>\nstream\n`);
    chunks.push(streamBytes);
    pushText('\nendstream\nendobj\n');
  };

  pushText('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  pushText('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  if (pageInObjStm) {
    const pageDict = '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>';
    const header = '3 0 ';
    const objStmPlain = zlib.deflateSync(Buffer.from(header + pageDict, 'latin1'));
    const objStmEnc = encryptStream(fileKey, objStmPlain, 0x22);
    pushStreamObj(6, `/Type /ObjStm /N 1 /First ${header.length} /Filter /FlateDecode`, objStmEnc);
  } else {
    pushText('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n');
  }
  pushStreamObj(4, '/Filter /FlateDecode', contentEnc);
  pushText(
    `5 0 obj\n<< /Filter /Standard /V 5 /R ${revision} /Length 256 ` +
    `/CF << /StdCF << /AuthEvent /DocOpen /CFM /AESV3 /Length 32 >> >> ` +
    `/StmF /StdCF /StrF /StdCF /P -3904 ` +
    `/U ${formatPdfBytes(uEntry, literalEncryptStrings)} ` +
    `/UE ${formatPdfBytes(ueEntry, literalEncryptStrings)} >>\nendobj\n`
  );
  pushText('trailer\n<< /Root 1 0 R /Encrypt 5 0 R >>\n%%EOF\n');

  const full = Buffer.concat(chunks);
  return full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
}

test('FileParser - descifra PDFs AES-256 sin contraseña de apertura (V5/R6 con ObjStm y literales, V5/R5) y rechaza los que tienen contraseña', async () => {
  const r6Buf = buildAes256Pdf({
    revision: 6,
    userPassword: '',
    literalEncryptStrings: true,
    pageInObjStm: true,
    pageText: 'Quarterly revenue 2026'
  });
  const r6Text = await FileParser.extractTextFromPdf(r6Buf);
  assert.match(r6Text, /Quarterly revenue 2026/);

  const r5Buf = buildAes256Pdf({
    revision: 5,
    userPassword: '',
    literalEncryptStrings: false,
    pageInObjStm: false,
    pageText: 'Legacy R5 report'
  });
  const r5Text = await FileParser.extractTextFromPdf(r5Buf);
  assert.match(r5Text, /Legacy R5 report/);

  const lockedBuf = buildAes256Pdf({
    revision: 6,
    userPassword: 'open-password',
    literalEncryptStrings: true,
    pageInObjStm: true,
    pageText: 'Secret text'
  });
  const lockedText = await FileParser.extractTextFromPdf(lockedBuf);
  assert.doesNotMatch(lockedText, /Secret text/);
  assert.match(lockedText, /no selectable text could be extracted/i);
});

test('FileParser - extrae texto de Form XObjects (incluidos anidados) y corta ciclos Do', async () => {
  const zlib = require('node:zlib');
  const buildPdf = (objects) => {
    const chunks = [Buffer.from('%PDF-1.7\n', 'latin1')];
    for (const obj of objects) {
      if (obj.stream) {
        chunks.push(Buffer.from(`${obj.num} 0 obj\n<< ${obj.dict} /Length ${obj.stream.length} >>\nstream\n`, 'latin1'));
        chunks.push(obj.stream);
        chunks.push(Buffer.from('\nendstream\nendobj\n', 'latin1'));
      } else {
        chunks.push(Buffer.from(`${obj.num} 0 obj\n${obj.body}\nendobj\n`, 'latin1'));
      }
    }
    chunks.push(Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'));
    const full = Buffer.concat(chunks);
    return full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
  };

  // Página 1 normal + Página 2 importada como Form XObject (PDFlib+PDI) con Form anidado
  // y /Font << ... >> antes de /XObject << ... >> dentro de /Resources.
  const formPdf = buildPdf([
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>' },
    { num: 3, body: '<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>' },
    { num: 4, body: '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 9 0 R >> /XObject << /Fm0 7 0 R >> >> /Contents 6 0 R >>' },
    { num: 5, dict: '/Filter /FlateDecode', stream: zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Direct page one) Tj ET', 'latin1')) },
    { num: 6, dict: '/Filter /FlateDecode', stream: zlib.deflateSync(Buffer.from('q 1 0 0 1 0 0 cm /Fm0 Do Q', 'latin1')) },
    { num: 7, dict: '/Type /XObject /Subtype /Form /Resources << /XObject << /FmInner 8 0 R >> >> /Filter /FlateDecode',
      stream: zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Imported form header) Tj ET\n/FmInner Do\nBT /F1 12 Tf (Imported form footer) Tj ET', 'latin1')) },
    { num: 8, dict: '/Type /XObject /Subtype /Form /Filter /FlateDecode',
      stream: zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Nested inner table) Tj ET', 'latin1')) },
    { num: 9, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' }
  ]);

  const extracted = await FileParser.extractTextFromPdf(formPdf);
  assert.match(extracted, /--- Page 1 ---\nDirect page one/);
  assert.match(extracted, /--- Page 2 ---[\s\S]*Imported form header[\s\S]*Nested inner table[\s\S]*Imported form footer/);

  // Ciclo Form A -> Form B -> Form A: debe terminar sin bucle y extraer ambos textos.
  const cyclicPdf = buildPdf([
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: '<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Fa 5 0 R /Fb 6 0 R >> >> /Contents 4 0 R >>' },
    { num: 4, dict: '', stream: Buffer.from('/Fa Do', 'latin1') },
    { num: 5, dict: '/Type /XObject /Subtype /Form', stream: Buffer.from('BT (Alpha) Tj ET /Fb Do', 'latin1') },
    { num: 6, dict: '/Type /XObject /Subtype /Form', stream: Buffer.from('BT (Beta) Tj ET /Fa Do', 'latin1') }
  ]);

  const cyclicText = await FileParser.extractTextFromPdf(cyclicPdf);
  assert.match(cyclicText, /Alpha[\s\S]*Beta/);
});
