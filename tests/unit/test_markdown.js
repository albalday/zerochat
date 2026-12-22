const { test } = require('node:test');
const assert = require('node:assert/strict');
const Markdown = require('../../js/markdown.js');

test('Markdown - escapa HTML y renderiza tablas, código, pensamiento y reglas horizontales', () => {
  {
    const safe = Markdown.escapeHtml('<script>alert(1)</script>');
    assert.equal(safe, '&lt;script&gt;alert(1)&lt;/script&gt;');
  }

  {
    const md = '| Col 1 | Col 2 |\n| :--- | :---: |\n| Val A | Val B |';
    const html = Markdown.parseMarkdown(md);
    assert.ok(html.includes('<table class="markdown-table">'), 'Debe generar <table>');
    assert.ok(html.includes('Col 1</th>'), 'Debe contener cabecera');
    assert.ok(html.includes('Val A</td>'), 'Debe contener celda');

    // Un texto alrededor de la tabla queda en sus propios párrafos
    const htmlAlias = Markdown.parseMarkdown('Aquí tienes la tabla:\n| Cab 1 | Cab 2 |\n|---|---|\n| Dato 1 | Dato 2 |\n\nTexto final');
    assert.ok(htmlAlias.includes('<div class="table-container">') && htmlAlias.includes('<table class="markdown-table">'));
    assert.ok(htmlAlias.includes('<p>Aquí tienes la tabla:</p>'), 'El texto antes de la tabla debe estar en su propio párrafo sin romper la tabla');
    assert.ok(htmlAlias.includes('<p>Texto final</p>'));
  }

  {
    const md = '```javascript\nconst x = 10;\n```';
    const html = Markdown.parseMarkdown(md);
    assert.ok(html.includes('code-block-container'), 'Debe contener contenedor de código');
    assert.ok(html.includes('const x = 10;'), 'Debe incluir el código');
  }

  {
    const md = '<thought>Razonando la respuesta</thought>Respuesta final';
    const html = Markdown.parseMarkdown(md);
    assert.ok(html.includes('<details class="thought-block"'), 'Debe generar bloque <details> para pensamiento');
    assert.ok(html.includes('Razonando la respuesta'), 'Debe contener el razonamiento');
    assert.ok(html.includes('Respuesta final'), 'Debe contener la respuesta final');
  }

  {
    const md = `Sección 1\n\n---\n\nSección 2`;
    const html = Markdown.parseMarkdown(md);
    assert.ok(html.includes('<hr>'), 'Debe convertir --- a <hr>');
    assert.ok(html.includes('Sección 1'));
    assert.ok(html.includes('Sección 2'));
    assert.equal(Markdown.parseMarkdown('> hola <b>'), '<blockquote>hola &lt;b&gt;</blockquote>');
    assert.equal(
      Markdown.parseMarkdown('Intro\n## Sección\n- uno\n> cita 1\n> cita 2\n---\nFin'),
      '<p>Intro</p><h2>Sección</h2><ul><li>uno</li></ul><blockquote>cita 1<br>cita 2</blockquote><hr><p>Fin</p>'
    );
    assert.match(Markdown.parseMarkdown('```js\nconst s = "\uD800";\n```'), /data-code="[^"]*%EF%BF%BD/);
  }
});

test('Markdown - imágenes: base64, rag-image y URLs sin doble escape ni inyección de atributos', async () => {
  {
    const sample = `1. Esquema y Distribución
  ![Diagrama Placa Base GA-Z77P-D3](data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=)

  Referencia: Manual Gigabyte.`;

    const html = Markdown.parseMarkdown(sample);
    assert.ok(html.includes('<figure class="chat-image-figure">'), 'Debe envolver la imagen en un tag figure');
    assert.ok(html.includes('<img class="chat-embedded-image"'), 'Debe renderizar etiqueta img');
    assert.ok(html.includes('src="data:image/jpeg;base64,/9j/'), 'Debe incluir el src base64 seguro');
    assert.ok(html.includes('<figcaption class="chat-image-caption">Diagrama Placa Base GA-Z77P-D3</figcaption>'), 'Debe generar el pie de foto figcaption');
  }

  {
    const md = `![Revisión Placa](rag-image://doc_test_123:img_1)`;
    const html = Markdown.parseMarkdown(md);
    assert.ok(html.includes('data-rag-src="rag-image://doc_test_123:img_1"'), 'Debe incluir data-rag-src para resolución segura');
    const svg = html.match(/ src="data:image\/svg\+xml,([^"]+)"/);
    assert.ok(svg, 'Debe usar un SVG provisional');
    assert.match(decodeURIComponent(svg[1]), /^<svg\b.*<\/svg>$/);
    assert.ok(html.includes('<figcaption class="chat-image-caption">Revisión Placa</figcaption>'), 'Debe incluir pie de foto');
  }

  {
    const html = Markdown.parseMarkdown('![a](https://example.test/i.png?w=1&h=2)');
    assert.ok(html.includes('src="https://example.test/i.png?w=1&amp;h=2"'));
    const tableHtml = Markdown.parseMarkdown('| c |\n|---|\n| ![a](https://example.test/i.png?w=1&h=2) |');
    assert.ok(tableHtml.includes('src="https://example.test/i.png?w=1&amp;h=2"'));
    assert.ok(!html.includes('&amp;amp;') && !tableHtml.includes('&amp;amp;'));
  }

  {
    const html = Markdown.parseMarkdown('![a & "b"](https://example.test/i.png)');
    assert.ok(html.includes('alt="a &amp; &quot;b&quot;"') && html.includes('<figcaption class="chat-image-caption">a &amp; &quot;b&quot;</figcaption>'));
    assert.ok(!html.includes('&amp;amp;') && !html.includes('&amp;quot;'));
  }

  {
    // Los marcadores internos \u0001/\u0002 escritos por el modelo no reinsertan marcado ni tablas ya procesados.
    const html = Markdown.parseMarkdown('**x** \u00010\u0001\n\n| c |\n|---|\n| d |\n\n\u00020\u0002');
    assert.equal(html.match(/<strong>/g).length, 1);
    assert.equal(html.match(/<table/g).length, 1);
    assert.ok(!/[\u0000-\u0002]/.test(html));
  }

  {
    const html = Markdown.parseMarkdown('![a](https://example.test/i.png"onerror="alert(1))');
    assert.ok(!html.includes('"onerror') && !html.includes(' onerror='));
  }
});

test('Markdown - el código en línea se muestra literal y no lo alteran otras reglas', () => {
  assert.equal(Markdown.parseMarkdown('- `6*7` = 42\n- `7*6` = 42'), '<ul><li><code>6*7</code> = 42</li><li><code>7*6</code> = 42</li></ul>');
  assert.equal(Markdown.parseMarkdown('usa `a _b_ c` y `**x**` con *cursiva*'), '<p>usa <code>a _b_ c</code> y <code>**x**</code> con <em>cursiva</em></p>');
  assert.equal(Markdown.parseMarkdown('`![x](https://e.test/i.png)` `[l](https://e.test)`'), '<p><code>![x](https://e.test/i.png)</code> <code>[l](https://e.test)</code></p>');
  assert.equal(Markdown.parseMarkdown('`<b>x</b>`'), '<p><code>&lt;b&gt;x&lt;/b&gt;</code></p>');
  assert.equal(
    Markdown.parseMarkdown('`<think>` sin cerrar y `---` siguen literales'),
    '<p><code>&lt;think&gt;</code> sin cerrar y <code>---</code> siguen literales</p>'
  );

  const table = Markdown.parseMarkdown('| a | b |\n|---|---|\n| `2*3*4` | `x | y` |');
  assert.ok(table.includes('<td><code>2*3*4</code></td>'), 'El código de una celda tampoco se convierte en cursiva');
  assert.ok(table.includes('<td><code>x | y</code></td>'), 'Una barra dentro del código no parte la celda');

  assert.equal(Markdown.parseMarkdown('texto \u00000\u0000 raro'), '<p>texto 0 raro</p>', 'Un marcador escrito en la entrada no inyecta código');
});

test('Markdown - normaliza notación matemática y LaTeX a Unicode dentro de delimitadores', () => {
  // Flechas y operadores comunes dentro de $...$ o \(...\)
  assert.equal(Markdown.parseMarkdown('A $\\rightarrow$ B'), '<p>A → B</p>');
  assert.equal(Markdown.parseMarkdown('$\\alpha \\le \\beta$'), '<p>α ≤ β</p>');
  assert.equal(Markdown.parseMarkdown('\\(x \\approx y\\)'), '<p>x ≈ y</p>');
  assert.equal(Markdown.parseMarkdown('$x \\approx y$'), '<p>x ≈ y</p>');

  // Bloques display math y fracciones
  assert.equal(Markdown.parseMarkdown('$$\\frac{a + b}{c}$$'), '<p>(a + b)/c</p>');
  assert.equal(Markdown.parseMarkdown('\\[x = \\frac{1}{2}\\]'), '<p>x = 1/2</p>');
  assert.equal(Markdown.parseMarkdown('raíz $\\sqrt{x}$'), '<p>raíz √(x)</p>');

  // Superíndices y subíndices dentro de delimitadores
  assert.equal(Markdown.parseMarkdown('$x^{2} + y^{2} = z^{2}$'), '<p>x² + y² = z²</p>');
  assert.equal(Markdown.parseMarkdown('$x^2 + y^2$'), '<p>x² + y²</p>');
  assert.equal(Markdown.parseMarkdown('$x_{1} + x_{n}$'), '<p>x₁ + xₙ</p>');

  // Variables matemáticas simples con $
  assert.equal(Markdown.parseMarkdown('donde $x$ es la variable'), '<p>donde x es la variable</p>');

  // Conserva precios y rangos monetarios
  assert.equal(Markdown.parseMarkdown('cuesta $50 y la oferta es $40'), '<p>cuesta $50 y la oferta es $40</p>');
  assert.equal(Markdown.parseMarkdown('rango $10-$20'), '<p>rango $10-$20</p>');
  assert.equal(Markdown.parseMarkdown('Precio $5/$10 al mes'), '<p>Precio $5/$10 al mes</p>');

  // F-03: No corrompe rutas Windows, URLs ni variables snake_case
  assert.equal(Markdown.parseMarkdown('Ruta: C:\\data\\in\\times.txt'), '<p>Ruta: C:\\data\\in\\times.txt</p>');
  assert.equal(Markdown.parseMarkdown('Archivo nombre_archivo_con_guiones y metodo_test()'), '<p>Archivo nombre_archivo_con_guiones y metodo_test()</p>');

  // Dentro de código inline y bloques de código se conserva literal
  assert.equal(Markdown.parseMarkdown('usa `$\\rightarrow$` literal'), '<p>usa <code>$\\rightarrow$</code> literal</p>');
  assert.ok(Markdown.parseMarkdown('```latex\n\\rightarrow\n```').includes('\\rightarrow'));

  // Dentro de tablas
  const table = Markdown.parseMarkdown('| Símbolo | Significado |\n|---|---|\n| $\\rightarrow$ | flecha |');
  assert.ok(table.includes('<td>→</td>'));
});

test('Markdown - solo los bloques de código HTML y SVG incluyen botón de vista previa', () => {
  assert.ok(Markdown.parseMarkdown('```html\n<div class="folleto"><h1>Hola</h1></div>\n```').includes('btn-preview-code'), 'Bloque HTML debe tener botón de vista previa');
  assert.ok(Markdown.parseMarkdown('```svg\n<svg><circle r="10"/></svg>\n```').includes('btn-preview-code'), 'Bloque SVG debe tener botón de vista previa');
  assert.ok(!Markdown.parseMarkdown('```javascript\nconst a = 1;\n```').includes('btn-preview-code'), 'Bloque JS no debe tener botón de vista previa');
});


test('Markdown - enlaces e imágenes: conservan URL/consulta, no aplican formato interno y descartan esquemas ocultos', () => {
  const href = '<a href="https://e.com/a__b__c" target="_blank" rel="noopener noreferrer">';
  assert.equal(Markdown.parseMarkdown('ver [**doc**](https://e.com/a__b__c) ya'), `<p>ver ${href}<strong>doc</strong></a> ya</p>`);
  const table = Markdown.parseMarkdown('| a |\n|---|\n| [x](https://e.com/a__b__c) ![i](https://e.com/*x*.png) |');
  assert.ok(table.includes(`<td>${href}x</a> <img`));
  assert.ok(table.includes('src="https://e.com/*x*.png"'));
  assert.equal(Markdown.parseMarkdown('[a](https://e.com/?a=1&b=2)'), '<p><a href="https://e.com/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">a</a></p>');
  assert.equal(
    Markdown.parseMarkdown('([Mercury](https://en.wikipedia.org/wiki/Mercury_(planet))) y [$x^2$](https://e.com/$x$/v1)'),
    '<p>(<a href="https://en.wikipedia.org/wiki/Mercury_(planet)" target="_blank" rel="noopener noreferrer">Mercury</a>) y <a href="https://e.com/$x$/v1" target="_blank" rel="noopener noreferrer">x²</a></p>'
  );
  assert.ok(
    Markdown.parseMarkdown('![planeta](https://e.com/$x$/Mercury_(planet).png)').includes('src="https://e.com/$x$/Mercury_(planet).png"')
  );
  assert.equal(Markdown.parseMarkdown('[x](\x03javascript:void%280%29)'), '<p>x</p>');
});

test('Markdown - resolvedRagImagesCache respeta el tope N/N+1 y clearRagImagesCache invalida por documento o todo', async t => {
  const RagStorage = require('../../js/ragStorage.js');
  let reads = 0;
  t.mock.method(RagStorage, 'getDocumentImage', async (docId, imgId) => {
    reads += 1;
    return { dataUrl: `data:image/png;base64,${docId}_${imgId}` };
  });
  Markdown.clearRagImagesCache();

  const limit = Markdown.MAX_RESOLVED_RAG_IMAGES_CACHE;
  for (let i = 0; i < limit; i++) await Markdown.loadRagImage(`rag-image://doc${i}:img0`);
  assert.equal(reads, limit);
  // Con N entradas la primera sigue en caché; al añadir la N+1 se expulsa la más antigua.
  await Markdown.loadRagImage('rag-image://doc0:img0');
  assert.equal(reads, limit);
  await Markdown.loadRagImage(`rag-image://doc${limit}:img0`);
  assert.equal(reads, limit + 1);
  // doc1 era ahora la más antigua (doc0 se refrescó), así que doc1 se expulsó.
  await Markdown.loadRagImage('rag-image://doc1:img0');
  assert.equal(reads, limit + 2);

  Markdown.clearRagImagesCache('doc0');
  await Markdown.loadRagImage('rag-image://doc0:img0');
  assert.equal(reads, limit + 3);

  // Si un documento se invalida mientras su lectura está en vuelo, la respuesta tardía no vuelve a poblar la caché.
  let finishPendingRead;
  RagStorage.getDocumentImage.mock.mockImplementation(async (docId, imgId) => {
    reads += 1;
    if (docId === 'docRace' && reads === limit + 4) {
      await new Promise(resolve => { finishPendingRead = resolve; });
      return { dataUrl: 'data:image/png;base64,STALE' };
    }
    return { dataUrl: `data:image/png;base64,${docId}_${imgId}_fresh` };
  });
  const stalePromise = Markdown.loadRagImage('rag-image://docRace:img0');
  const untouchedPromise = Markdown.loadRagImage('rag-image://docOther:img0');
  Markdown.clearRagImagesCache('docRace');
  finishPendingRead();
  assert.equal(await stalePromise, null);
  assert.equal(await untouchedPromise, 'data:image/png;base64,docOther_img0_fresh');
  assert.equal(await Markdown.loadRagImage('rag-image://docRace:img0'), 'data:image/png;base64,docRace_img0_fresh');
  assert.equal(reads, limit + 6);
  Markdown.clearRagImagesCache();
});
