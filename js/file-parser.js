/**
 * Módulo de procesamiento y extracción de contenido de archivos (ChatFileParser).
 * Compatible con file:// y http:// sin dependencias externas.
 * Soporta:
 * - Documentos PDF (extracción y descompresión de texto en streams FlateDecode y objetos BT/ET).
 * - Archivos de código y texto plano (.txt, .md, .js, .py, .html, .css, .json, .csv, etc.).
 * - Imágenes (.png, .jpg, .jpeg, .webp, .gif, .svg).
 */

(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'));
  } else {
    root.ChatFileParser = factory(root.ChatUtils);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  const { formatBytes, bytesToBase64, encodeImageAsJpeg, toVisionImage, resolveDep } = Utils;

  // Imágenes de un documento ofimático que se envían al modelo junto al texto (si admite visión).
  const MAX_OFFICE_ATTACHMENT_IMAGES = 4;
  // Códigos de un rango beginbfrange: el espacio de códigos de dos bytes de una CMap.
  const MAX_CMAP_RANGE_CODES = 0xFFFF;

  const getOfficeParser = () => resolveDep('ChatOfficeParser', './office-parser.js');

  function isPdfDelimiterOrWs(charCode) {
    return charCode <= 32 || charCode === 40 || charCode === 41 || charCode === 60 || 
           charCode === 62 || charCode === 91 || charCode === 93 || charCode === 47 || charCode === 37;
  }

  function decodePdfEscapes(str) {
    if (!str) return '';
    return str.replace(/\\([0-7]{1,3})/g, (m, oct) => {
      const code = parseInt(oct, 8);
      return String.fromCharCode(code);
    }).replace(/\\([nrtbf\\()])/g, (m, esc) => {
      switch (esc) {
        case 'n': return '\n';
        case 'r': return '\r';
        case 't': return '\t';
        case 'b': return '\b';
        case 'f': return '\f';
        default: return esc;
      }
    });
  }

  function parseCMapData(text, cmap) {
    if (!text || typeof text !== 'string') return;

    // 1. Extraer bloques beginbfchar ... endbfchar
    const bfcharBlockRegex = /beginbfchar([\s\S]*?)endbfchar/g;
    let block;
    while ((block = bfcharBlockRegex.exec(text)) !== null) {
      const blockText = block[1];
      const bfcharRegex = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
      let cm;
      while ((cm = bfcharRegex.exec(blockText)) !== null) {
        const src = cm[1].toLowerCase();
        const dstHex = cm[2];
        let dstChar = '';
        for (let k = 0; k < dstHex.length; k += 4) {
          const code = parseInt(dstHex.slice(k, k + 4), 16);
          if (!isNaN(code)) dstChar += String.fromCharCode(code);
        }
        if (dstChar) {
          cmap.set(src, dstChar);
          if (src.length === 2) cmap.set('00' + src, dstChar);
        }
      }
    }

    // 2. Extraer bloques beginbfrange ... endbfrange
    const bfrangeBlockRegex = /beginbfrange([\s\S]*?)endbfrange/g;
    while ((block = bfrangeBlockRegex.exec(text)) !== null) {
      const blockText = block[1];

      // 2a. beginbfrange con array de destinos: <start> <end> [ <dest1> <dest2> ... ]
      const bfrangeArrayRegex = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([\s\S]*?)\]/g;
      let cm;
      while ((cm = bfrangeArrayRegex.exec(blockText)) !== null) {
        const start = parseInt(cm[1], 16);
        const end = parseInt(cm[2], 16);
        const len = cm[1].length;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start > MAX_CMAP_RANGE_CODES) continue;
        const destMatches = cm[3].match(/<([0-9a-fA-F]+)>/g) || [];
        for (let s = start, idx = 0; s <= end && idx < destMatches.length; s++, idx++) {
          const srcHex = s.toString(16).padStart(len, '0').toLowerCase();
          const dstHex = destMatches[idx].replace(/[<>]/g, '');
          let dstChar = '';
          for (let k = 0; k < dstHex.length; k += 4) {
            const code = parseInt(dstHex.slice(k, k + 4), 16);
            if (!isNaN(code)) dstChar += String.fromCharCode(code);
          }
          if (dstChar) {
            cmap.set(srcHex, dstChar);
            if (srcHex.length === 2) cmap.set('00' + srcHex, dstChar);
          }
        }
      }

      // 2b. beginbfrange con destino simple: <start> <end> <destStart>
      const cleanBlockText = blockText.replace(/<[0-9a-fA-F]+>\s*<[0-9a-fA-F]+>\s*\[[\s\S]*?\]/g, '');
      const bfrangeSimpleRegex = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
      while ((cm = bfrangeSimpleRegex.exec(cleanBlockText)) !== null) {
        const start = parseInt(cm[1], 16);
        const end = parseInt(cm[2], 16);
        const destStart = parseInt(cm[3], 16);
        const len = cm[1].length;
        // Un rango válido no pasa del espacio de códigos de dos bytes: uno mayor es hostil y se ignora.
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start > MAX_CMAP_RANGE_CODES) continue;
        for (let s = start; s <= end; s++) {
          const srcHex = s.toString(16).padStart(len, '0').toLowerCase();
          const dstCode = destStart + (s - start);
          const dstChar = String.fromCharCode(dstCode);
          cmap.set(srcHex, dstChar);
          if (srcHex.length === 2) cmap.set('00' + srcHex, dstChar);
        }
      }
    }
  }

  function findPdfStreamBounds(text, streamIdx, endStreamIdx) {
    let dataStart = streamIdx + 6;
    if (text.charCodeAt(dataStart) === 13) dataStart++;
    if (text.charCodeAt(dataStart) === 10) dataStart++;
    // /Length directo del diccionario (no /Length1 ni referencia indirecta "N G R");
    // solo se acepta si cae justo antes de EOL + endstream.
    const dictStart = text.lastIndexOf('obj', streamIdx);
    const lengthMatch = dictStart === -1
      ? null
      : text.substring(dictStart + 3, streamIdx).match(/\/Length\s+(\d+)\b(?!\s+\d+\s+R)/);
    if (lengthMatch) {
      const lengthEnd = dataStart + Number(lengthMatch[1]);
      if (lengthEnd <= endStreamIdx && /^[\r\n ]*$/.test(text.substring(lengthEnd, endStreamIdx))) {
        return { dataStart, dataEnd: lengthEnd };
      }
    }
    // Último recurso: recortar EOL finales, que puede cortar un byte legítimo de datos.
    let dataEnd = endStreamIdx;
    while (dataEnd > dataStart) {
      const code = text.charCodeAt(dataEnd - 1);
      if (code === 10 || code === 13 || code === 32) dataEnd--;
      else break;
    }
    return { dataStart, dataEnd };
  }

  async function parseCMaps(allObjects, fullText, bytes, objOffsets, security = null) {
    const cmap = new Map();
    const toUnicodeObjNums = new Set();
    const cmapByObject = new Map();

    // Buscar referencias /ToUnicode en fullText y en todos los objetos (incluidos los de ObjStm)
    const toUnicodeRegex = /\/ToUnicode\s+(\d+)\s+\d+\s+R/g;
    let m;
    while ((m = toUnicodeRegex.exec(fullText)) !== null) {
      toUnicodeObjNums.add(m[1]);
    }

    for (const [num, body] of allObjects.entries()) {
      let bm;
      const bRegex = /\/ToUnicode\s+(\d+)\s+\d+\s+R/g;
      while ((bm = bRegex.exec(body)) !== null) {
        toUnicodeObjNums.add(bm[1]);
      }
      // Si el objeto ya contiene directamente CMap
      if (body.includes('beginbfchar') || body.includes('beginbfrange')) {
        parseCMapData(body, cmap);
      }
    }

    for (const objNum of toUnicodeObjNums) {
      const localCmap = new Map();
      const body = allObjects.get(String(objNum));
      if (body && (body.includes('beginbfchar') || body.includes('beginbfrange'))) {
        parseCMapData(body, localCmap);
        parseCMapData(body, cmap);
        cmapByObject.set(String(objNum), localCmap);
        continue;
      }

      const offset = objOffsets.get(String(objNum));
      if (offset !== undefined) {
        const streamIdx = fullText.indexOf('stream', offset);
        const endStreamIdx = fullText.indexOf('endstream', streamIdx);
        if (streamIdx !== -1 && endStreamIdx !== -1) {
          const { dataStart, dataEnd } = findPdfStreamBounds(fullText, streamIdx, endStreamIdx);
          try {
            const rawBytes = bytes.subarray(dataStart, dataEnd);
            const generation = Number(body?.match(/^\s*\d+\s+(\d+)\s+obj/)?.[1] || 0);
            const streamBytes = security?.encrypted
              ? await decryptPdfObjectBytes(rawBytes, security, Number(objNum), generation)
              : rawBytes;
            if (!streamBytes) continue;
            const decomp = await decompressDeflateData(streamBytes);
            const toParse = decomp ? new TextDecoder('latin1').decode(decomp) : (streamBytes ? new TextDecoder('latin1').decode(streamBytes) : '');
            if (toParse && (toParse.includes('beginbfchar') || toParse.includes('beginbfrange'))) {
              parseCMapData(toParse, localCmap);
              parseCMapData(toParse, cmap);
              cmapByObject.set(String(objNum), localCmap);
            }
          } catch (e) { /* CMap dañado: se extrae el texto sin él */ }
        }
      }
      if (localCmap.size > 0) cmapByObject.set(String(objNum), localCmap);
    }

    // Los códigos CID solo son únicos dentro de una fuente. Mantener también
    // los mapas por nombre de recurso (/F1, /F2...) evita que el último CMap
    // leído corrompa texto y cifras pertenecientes a otra fuente.
    const cmapByFontObject = new Map();
    for (const [objNum, body] of allObjects.entries()) {
      const match = body.match(/\/ToUnicode\s+(\d+)\s+\d+\s+R/);
      if (!match) continue;
      const localCmap = cmapByObject.get(String(match[1]));
      if (localCmap) cmapByFontObject.set(String(objNum), localCmap);
    }

    const byFontName = new Map();
    for (const body of allObjects.values()) {
      const resourceRegex = /\/([^\s/<>\[\]()]+)\s+(\d+)\s+\d+\s+R/g;
      let resourceMatch;
      while ((resourceMatch = resourceRegex.exec(body)) !== null) {
        const localCmap = cmapByFontObject.get(String(resourceMatch[2]));
        if (localCmap && !byFontName.has(resourceMatch[1])) {
          byFontName.set(resourceMatch[1], localCmap);
        }
      }
    }
    cmap.byFontName = byFontName;

    return cmap;
  }

  function mapPdfLiteralString(lit, cmap) {
    const raw = decodePdfEscapes(lit);
    if (!cmap || cmap.size === 0 || !raw) return raw;

    let decoded = '';
    let hasMapping = false;
    for (let k = 0; k < raw.length; k++) {
      const c1 = raw.charCodeAt(k);
      const hex1 = c1.toString(16).padStart(2, '0').toLowerCase();

      // Probar secuencia de 2 bytes (UTF-16BE / 2-byte CID)
      if (k + 1 < raw.length) {
        const c2 = raw.charCodeAt(k + 1);
        const hex2 = hex1 + c2.toString(16).padStart(2, '0').toLowerCase();
        if (cmap.has(hex2)) {
          decoded += cmap.get(hex2);
          hasMapping = true;
          k++;
          continue;
        }
      }

      // Probar byte nulo + carácter en UTF-16BE estándar
      if (c1 === 0 && k + 1 < raw.length) {
        const c2 = raw.charCodeAt(k + 1);
        const hex2 = '00' + c2.toString(16).padStart(2, '0').toLowerCase();
        if (cmap.has(hex2)) {
          decoded += cmap.get(hex2);
          hasMapping = true;
        } else if (c2 >= 32 && c2 <= 126) {
          decoded += raw.charAt(k + 1);
        }
        k++;
        continue;
      }

      // Probar 1 byte mapeado en CMap
      if (cmap.has(hex1)) {
        decoded += cmap.get(hex1);
        hasMapping = true;
      } else if (c1 >= 32 && c1 <= 126) {
        decoded += raw.charAt(k);
      }
    }

    return (hasMapping || decoded.length >= raw.length * 0.5) ? decoded : raw;
  }

  function readPdfLiteralString(str, start, len) {
    let depth = 1;
    let j = start + 1;
    let lit = '';
    while (j < len && depth > 0) {
      const sc = str.charCodeAt(j);
      if (sc === 92 /* \ */) {
        lit += str.charAt(j) + (j + 1 < len ? str.charAt(j + 1) : '');
        j += 2;
        continue;
      }
      if (sc === 40 /* ( */) depth++;
      else if (sc === 41 /* ) */) {
        depth--;
        if (depth === 0) { j++; break; }
      }
      lit += str.charAt(j);
      j++;
    }
    return { text: lit, nextIndex: j };
  }

  function readPdfHexString(str, start, len) {
    if (start + 1 < len && str.charCodeAt(start + 1) === 60 /* < */) {
      return { hex: null, nextIndex: start + 2 };
    }
    let j = start + 1;
    let hex = '';
    while (j < len && str.charCodeAt(j) !== 62 /* > */) {
      const hc = str.charCodeAt(j);
      if ((hc >= 48 && hc <= 57) || (hc >= 65 && hc <= 70) || (hc >= 97 && hc <= 102)) {
        hex += str.charAt(j);
      }
      j++;
    }
    if (j < len && str.charCodeAt(j) === 62) j++;
    return { hex, nextIndex: j };
  }

  function decodePdfHexString(hex, cmap) {
    if (!hex) return '';
    let decoded = '';
    for (let k = 0; k < hex.length; k += 4) {
      const chunk = hex.slice(k, k + 4).toLowerCase();
      if (cmap.has(chunk)) decoded += cmap.get(chunk);
      else {
        const sub2 = hex.slice(k, k + 2).toLowerCase();
        if (cmap.has(sub2)) {
          decoded += cmap.get(sub2);
          k -= 2;
        } else {
          const code = parseInt(chunk, 16);
          if (!isNaN(code) && code >= 32 && code < 127) decoded += String.fromCharCode(code);
        }
      }
    }
    return decoded;
  }

  function parsePdfStreamText(streamString, cmap = new Map()) {
    if (!streamString || typeof streamString !== 'string') return '';

    let out = [];
    let inTextObject = false;
    let activeCmap = cmap;
    const len = streamString.length;
    let i = 0;

    while (i < len) {
      const c = streamString.charCodeAt(i);

      // Check BT (Begin Text)
      if (c === 66 /* B */ && i + 1 < len && streamString.charCodeAt(i + 1) === 84 /* T */) {
        const prev = i > 0 ? streamString.charCodeAt(i - 1) : 32;
        const next = i + 2 < len ? streamString.charCodeAt(i + 2) : 32;
        if (isPdfDelimiterOrWs(prev) && isPdfDelimiterOrWs(next)) {
          inTextObject = true;
          i += 2;
          continue;
        }
      }

      // Check ET (End Text)
      if (c === 69 /* E */ && i + 1 < len && streamString.charCodeAt(i + 1) === 84 /* T */) {
        const prev = i > 0 ? streamString.charCodeAt(i - 1) : 32;
        const next = i + 2 < len ? streamString.charCodeAt(i + 2) : 32;
        if (isPdfDelimiterOrWs(prev) && isPdfDelimiterOrWs(next)) {
          inTextObject = false;
          out.push('\n');
          i += 2;
          continue;
        }
      }

      if (!inTextObject) {
        i++;
        continue;
      }

      // Seleccionar el ToUnicode de la fuente activa indicada por el operador
      // PDF "/Fname size Tf". El mapa agregado queda como fallback.
      if (c === 47 /* / */ && cmap && cmap.byFontName) {
        const fontMatch = streamString.substring(i).match(/^\/([^\s/<>\[\]()]+)\s+[-+]?(?:\d+\.?\d*|\.\d+)\s+Tf\b/);
        if (fontMatch) {
          activeCmap = cmap.byFontName.get(fontMatch[1]) || cmap;
        }
      }

      // Literal string: (texto)
      if (c === 40 /* ( */) {
        const { text: lit, nextIndex } = readPdfLiteralString(streamString, i, len);
        if (lit) out.push(mapPdfLiteralString(lit, activeCmap));
        i = nextIndex;
        continue;
      }

      // Hex string: <hex>
      if (c === 60 /* < */) {
        const { hex, nextIndex } = readPdfHexString(streamString, i, len);
        if (hex) {
          const decoded = decodePdfHexString(hex, activeCmap);
          if (decoded) out.push(decoded);
        }
        i = nextIndex;
        continue;
      }

      // Array TJ: [(str) num (str)] TJ
      if (c === 91 /* [ */) {
        let j = i + 1;
        let arrText = '';
        while (j < len && streamString.charCodeAt(j) !== 93 /* ] */) {
          const ac = streamString.charCodeAt(j);
          if (ac === 40 /* ( */) {
            const { text: lit, nextIndex } = readPdfLiteralString(streamString, j, len);
            arrText += mapPdfLiteralString(lit, activeCmap);
            j = nextIndex;
            continue;
          } else if (ac === 60 /* < */) {
            const { hex, nextIndex } = readPdfHexString(streamString, j, len);
            if (hex) arrText += decodePdfHexString(hex, activeCmap);
            j = nextIndex;
            continue;
          } else if ((ac >= 48 && ac <= 57) || ac === 45 /* - */) {
            let numStr = '';
            while (j < len && ((streamString.charCodeAt(j) >= 48 && streamString.charCodeAt(j) <= 57) || streamString.charCodeAt(j) === 45 || streamString.charCodeAt(j) === 46)) {
              numStr += streamString.charAt(j);
              j++;
            }
            const num = parseFloat(numStr);
            if (!isNaN(num) && num < -100) arrText += ' ';
            continue;
          }
          j++;
        }
        if (j < len && streamString.charCodeAt(j) === 93) j++;
        if (arrText) out.push(arrText);
        i = j;
        continue;
      }

      // Operadores de salto de línea T*, Td, TD
      if (c === 84 /* T */ && i + 1 < len) {
        const nextC = streamString.charCodeAt(i + 1);
        if (nextC === 42 /* * */ || nextC === 100 /* d */ || nextC === 68 /* D */) {
          const after = i + 2 < len ? streamString.charCodeAt(i + 2) : 32;
          if (isPdfDelimiterOrWs(after)) {
            out.push('\n');
            i += 2;
            continue;
          }
        }
      }

      i++;
    }

    return out.join('').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
  }

  /**
   * Junta glifos sueltos ("C a s h" → "CASH", "1 , 5 0 0" → "1,500"). Solo
   * une letras y cifras aisladas: los bordes impiden pegar la última letra de
   * una palabra a las siguientes ("with A Significant" no es "witHASignificant").
   */
  function collapseSpacedLettersAndNumbers(text) {
    if (!text || text.length < 3) return text;
    let out = text.replace(/(?<![\p{L}\p{N}])(?:[A-Za-z]\s+){2,}[A-Za-z](?![\p{L}\p{N}])/gu, (match) => {
      const parts = match.split(/\s{2,}/);
      return parts.map(p => p.replace(/\s+/g, '').toUpperCase()).join(' ');
    });

    out = out.replace(/(?<![\p{L}\p{N}])(?:[\d.,\-+()\/]\s+){2,}[\d.,\-+()\/](?![\p{L}\p{N}])/gu, (match) => {
      return match.replace(/\s+/g, '');
    });

    return out;
  }

  /**
   * Algunos generadores PDF emiten cada glifo como una operación de texto
   * independiente. El extractor conserva esas operaciones como líneas, por lo
   * que una página termina siendo "C\na\ns\nh\n\nF\nl\no\nw". Solo normalizamos
   * páginas donde este patrón es dominante para no alterar documentos que
   * realmente contienen listas de una letra o tablas verticales.
   */
  function collapseVerticallySplitGlyphs(text) {
    if (!text || typeof text !== 'string') return text;

    return text.split(/(?=--- Page \d+ ---\n)/).map(section => {
      const firstNewline = section.indexOf('\n');
      if (firstNewline < 0) return section;

      const heading = section.slice(0, firstNewline + 1);
      const body = section.slice(firstNewline + 1);
      const nonEmptyLines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (nonEmptyLines.length < 20) return section;

      const singleGlyphLines = nonEmptyLines.filter(line => Array.from(line).length === 1).length;
      if (singleGlyphLines / nonEmptyLines.length < 0.65) return section;

      const blocks = body.split(/\r?\n\s*\r?\n+/).map(block => {
        const lines = block.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        if (lines.length >= 2 && lines.every(line => Array.from(line).length === 1)) {
          return lines.join('');
        }
        return lines.join(' ');
      }).filter(Boolean);

      return heading + blocks.join(' ') + '\n\n';
    }).join('');
  }

  /** Junta los glifos espaciados de cada línea (collapseSpacedLettersAndNumbers), sin unir líneas distintas. */
  function collapseSpacedGlyphs(text) {
    return text.split('\n').map(collapseSpacedLettersAndNumbers).join('\n');
  }

  /** Un flujo de PDF que descomprimido pasa del tope: se omite sin seguir descomprimiéndolo. */
  const streamTooLarge = () => Object.assign(new Error('PDF stream exceeds the decompression limit'), { code: 'PDF_STREAM_TOO_LARGE' });
  const maxStreamBytes = () => resolveDep('ChatIngestionEngine', './ingestionEngine.js').MAX_DECOMPRESSED_TEXT_BYTES;
  const STREAM_OMITTED_NOTICE = '[... A compressed PDF stream exceeds the 50 MB limit once decompressed and was skipped ...]';
  const PDF_NO_TEXT_NOTICE = '[Attached PDF document: no selectable text could be extracted. The PDF may contain only scanned images or be password protected.]';

  /** Lee lo descomprimido hasta `maxBytes`; si pasa, cancela y lanza PDF_STREAM_TOO_LARGE. */
  async function readDecompressed(readable, maxBytes) {
    const reader = readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        reader.cancel().catch(() => { /* ya se sabe que pasa del tope */ });
        throw streamTooLarge();
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  /** Flujo FlateDecode descomprimido, null si no lo es, o PDF_STREAM_TOO_LARGE si pasa de MAX_DECOMPRESSED_TEXT_BYTES. */
  async function decompressDeflateData(uint8Array) {
    if (!uint8Array || uint8Array.length === 0) return null;
    const maxBytes = maxStreamBytes();

    if (typeof DecompressionStream !== 'undefined') {
      try {
        const ds = new DecompressionStream('deflate');
        const writer = ds.writable.getWriter();
        const writePromise = writer.write(uint8Array).then(() => writer.close()).catch(() => { /* el error del flujo llega al lector, que lo trata */ });
        const buf = await readDecompressed(ds.readable, maxBytes);
        await writePromise;
        return buf;
      } catch (e) {
        if (e.code === 'PDF_STREAM_TOO_LARGE') throw e;
        /* se prueba la siguiente estrategia de descompresión */
      }

      try {
        let rawSlice = uint8Array;
        const isZlib = uint8Array.length > 6 && (uint8Array[0] & 0x0F) === 8 && (((uint8Array[0] << 8) | uint8Array[1]) % 31 === 0);
        if (isZlib) {
          rawSlice = uint8Array.subarray(2, uint8Array.length - 4);
        }
        const dsRaw = new DecompressionStream('deflate-raw');
        const writer = dsRaw.writable.getWriter();
        const writePromise = writer.write(rawSlice).then(() => writer.close()).catch(() => { /* el error del flujo llega al lector, que lo trata */ });
        const buf = await readDecompressed(dsRaw.readable, maxBytes);
        await writePromise;
        return buf;
      } catch (e) {
        if (e.code === 'PDF_STREAM_TOO_LARGE') throw e;
        /* se prueba la siguiente estrategia de descompresión */
      }
    }

    if (typeof require !== 'undefined') {
      try {
        const zlib = require('zlib');
        return zlib.inflateSync(uint8Array, { maxOutputLength: maxBytes });
      } catch (e) {
        if (e.code === 'ERR_BUFFER_TOO_LARGE') throw streamTooLarge();
        try {
          const zlib = require('zlib');
          return zlib.inflateRawSync(uint8Array, { maxOutputLength: maxBytes });
        } catch (e2) {
          if (e2.code === 'ERR_BUFFER_TOO_LARGE') throw streamTooLarge();
          /* zlib no disponible o datos no comprimidos */
        }
      }
    }

    return null;
  }

  const PDF_PASSWORD_PADDING = new Uint8Array([
    0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41,
    0x64, 0x00, 0x4E, 0x56, 0xFF, 0xFA, 0x01, 0x08,
    0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68, 0x3E, 0x80,
    0x2F, 0x0C, 0xA9, 0xFE, 0x64, 0x53, 0x69, 0x7A
  ]);

  function concatByteArrays(...arrays) {
    const result = new Uint8Array(arrays.reduce((total, value) => total + value.length, 0));
    let offset = 0;
    for (const value of arrays) {
      result.set(value, offset);
      offset += value.length;
    }
    return result;
  }

  function hexToBytes(hex) {
    const clean = String(hex || '').replace(/\s+/g, '');
    if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(clean)) return null;
    const bytes = new Uint8Array(clean.length / 2);
    for (let index = 0; index < bytes.length; index++) bytes[index] = parseInt(clean.slice(index * 2, index * 2 + 2), 16);
    return bytes;
  }

  function md5Bytes(input) {
    const source = input instanceof Uint8Array ? input : new Uint8Array(input || []);
    const paddedLength = Math.ceil((source.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLength);
    padded.set(source);
    padded[source.length] = 0x80;
    const view = new DataView(padded.buffer);
    const bitLength = source.length * 8;
    view.setUint32(paddedLength - 8, bitLength >>> 0, true);
    view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x100000000), true);

    const shifts = [
      7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
      5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
      4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
      6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
    ];
    const constants = Array.from({ length: 64 }, (_, index) => Math.floor(Math.abs(Math.sin(index + 1)) * 0x100000000) >>> 0);
    let a0 = 0x67452301;
    let b0 = 0xEFCDAB89;
    let c0 = 0x98BADCFE;
    let d0 = 0x10325476;

    for (let offset = 0; offset < paddedLength; offset += 64) {
      const words = Array.from({ length: 16 }, (_, index) => view.getUint32(offset + index * 4, true));
      let a = a0, b = b0, c = c0, d = d0;
      for (let index = 0; index < 64; index++) {
        let f, wordIndex;
        if (index < 16) {
          f = (b & c) | (~b & d);
          wordIndex = index;
        } else if (index < 32) {
          f = (d & b) | (~d & c);
          wordIndex = (5 * index + 1) % 16;
        } else if (index < 48) {
          f = b ^ c ^ d;
          wordIndex = (3 * index + 5) % 16;
        } else {
          f = c ^ (b | ~d);
          wordIndex = (7 * index) % 16;
        }
        const sum = (a + f + constants[index] + words[wordIndex]) >>> 0;
        const rotated = ((sum << shifts[index]) | (sum >>> (32 - shifts[index]))) >>> 0;
        const previousD = d;
        d = c;
        c = b;
        b = (b + rotated) >>> 0;
        a = previousD;
      }
      a0 = (a0 + a) >>> 0;
      b0 = (b0 + b) >>> 0;
      c0 = (c0 + c) >>> 0;
      d0 = (d0 + d) >>> 0;
    }

    const digest = new Uint8Array(16);
    const digestView = new DataView(digest.buffer);
    digestView.setUint32(0, a0, true);
    digestView.setUint32(4, b0, true);
    digestView.setUint32(8, c0, true);
    digestView.setUint32(12, d0, true);
    return digest;
  }

  function rc4Bytes(key, input) {
    const state = new Uint8Array(256);
    for (let index = 0; index < 256; index++) state[index] = index;
    let j = 0;
    for (let index = 0; index < 256; index++) {
      j = (j + state[index] + key[index % key.length]) & 0xFF;
      const swap = state[index]; state[index] = state[j]; state[j] = swap;
    }
    const output = new Uint8Array(input.length);
    let i = 0;
    j = 0;
    for (let index = 0; index < input.length; index++) {
      i = (i + 1) & 0xFF;
      j = (j + state[i]) & 0xFF;
      const swap = state[i]; state[i] = state[j]; state[j] = swap;
      output[index] = input[index] ^ state[(state[i] + state[j]) & 0xFF];
    }
    return output;
  }

  function bytesEqual(left, right, length = Math.min(left?.length || 0, right?.length || 0)) {
    if (!left || !right || left.length < length || right.length < length) return false;
    for (let index = 0; index < length; index++) if (left[index] !== right[index]) return false;
    return true;
  }

  function extractPdfDictBytes(dictBody, keyName) {
    const source = String(dictBody || '');
    const keyRegex = new RegExp(`\\/${keyName}(?=[\\s<(/])`, 'g');
    const match = keyRegex.exec(source);
    if (!match) return null;
    let index = match.index + match[0].length;
    while (index < source.length && /\s/.test(source[index])) index++;
    if (index >= source.length) return null;

    if (source[index] === '<' && source[index + 1] !== '<') {
      const end = source.indexOf('>', index + 1);
      if (end === -1) return null;
      return hexToBytes(source.slice(index + 1, end));
    }
    if (source[index] !== '(') return null;

    const bytes = [];
    let depth = 1;
    index++;
    while (index < source.length && depth > 0) {
      const ch = source[index];
      if (ch === '\\') {
        index++;
        if (index >= source.length) break;
        const next = source[index];
        if (next === '\r') {
          if (source[index + 1] === '\n') index++;
        } else if (next === '\n') {
          // Continuación de línea en cadena literal PDF.
        } else if (next >= '0' && next <= '7') {
          let oct = next;
          if (source[index + 1] >= '0' && source[index + 1] <= '7') {
            oct += source[++index];
            if (source[index + 1] >= '0' && source[index + 1] <= '7') oct += source[++index];
          }
          bytes.push(parseInt(oct, 8) & 0xFF);
        } else if (next === 'n') bytes.push(0x0A);
        else if (next === 'r') bytes.push(0x0D);
        else if (next === 't') bytes.push(0x09);
        else if (next === 'b') bytes.push(0x08);
        else if (next === 'f') bytes.push(0x0C);
        else bytes.push(next.charCodeAt(0) & 0xFF);
      } else if (ch === '(') {
        depth++;
        bytes.push(0x28);
      } else if (ch === ')') {
        depth--;
        if (depth > 0) bytes.push(0x29);
      } else if (ch === '\r') {
        if (source[index + 1] === '\n') index++;
        bytes.push(0x0A);
      } else {
        bytes.push(ch.charCodeAt(0) & 0xFF);
      }
      index++;
    }
    return depth === 0 ? new Uint8Array(bytes) : null;
  }

  /** Algoritmo 2.B de ISO 32000-2 (§7.6.4.3.4) para derivar hashes R6 con WebCrypto. */
  async function computePdfR6Hash(subtle, passwordBytes, saltBytes) {
    const HASH_ALGORITHMS = ['SHA-256', 'SHA-384', 'SHA-512'];
    let key = new Uint8Array(await subtle.digest('SHA-256', concatByteArrays(passwordBytes, saltBytes)));
    let round = 0;
    let lastByte = 0;

    while (round < 64 || lastByte > round - 32) {
      const unit = concatByteArrays(passwordBytes, key);
      const repeated = new Uint8Array(unit.length * 64);
      for (let i = 0; i < 64; i++) repeated.set(unit, i * unit.length);

      const aesKey = await subtle.importKey('raw', key.subarray(0, 16), { name: 'AES-CBC' }, false, ['encrypt']);
      const encrypted = new Uint8Array(await subtle.encrypt(
        { name: 'AES-CBC', iv: key.subarray(16, 32) },
        aesKey,
        repeated
      ));
      // WebCrypto añade un bloque PKCS#7 de 16 bytes; el algoritmo 2.B usa AES-128-CBC sin padding.
      const e = encrypted.subarray(0, repeated.length);

      let sumMod3 = 0;
      for (let i = 0; i < 16; i++) sumMod3 = (sumMod3 + e[i]) % 3;
      key = new Uint8Array(await subtle.digest(HASH_ALGORITHMS[sumMod3], e));
      lastByte = e[e.length - 1];
      round++;
    }
    return key.subarray(0, 32);
  }

  async function decryptAes256CbcNoPadding(subtle, keyBytes, ciphertext) {
    if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) return null;
    const key = await subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']);
    // Añadimos un bloque de padding PKCS#7 válido (16 bytes de 0x10) cifrado con el último bloque como IV.
    const lastBlock = ciphertext.subarray(ciphertext.length - 16);
    const padBlock = new Uint8Array(await subtle.encrypt(
      { name: 'AES-CBC', iv: lastBlock },
      key,
      new Uint8Array(0)
    ));
    const decrypted = await subtle.decrypt(
      { name: 'AES-CBC', iv: new Uint8Array(16) },
      key,
      concatByteArrays(ciphertext, padBlock)
    );
    return new Uint8Array(decrypted);
  }

  async function createPdfSecurityContext(allObjects, fullText, bytes = null, objOffsets = null) {
    const encryptRef = String(fullText || '').match(/\/Encrypt\s+(\d+)\s+(\d+)\s+R/i);
    if (!encryptRef) return null;
    const rawBody = allObjects.get(encryptRef[1]);
    if (!rawBody) return { encrypted: true, supported: false };
    // TextDecoder('latin1') usa windows-1252 y altera 0x80-0x9F; leemos los bytes crudos para literales binarios.
    const encryptOffset = objOffsets?.get(encryptRef[1]);
    const encryptionBody = (bytes && encryptOffset !== undefined)
      ? Array.from(bytes.subarray(encryptOffset, encryptOffset + rawBody.length), b => String.fromCharCode(b)).join('')
      : rawBody;
    const filter = encryptionBody.match(/\/Filter\s*\/([A-Za-z0-9]+)/)?.[1] || '';
    const version = Number(encryptionBody.match(/\/V\s+(\d+)/)?.[1] || 0);
    const revision = Number(encryptionBody.match(/\/R\s+(\d+)/)?.[1] || 0);
    if (filter !== 'Standard') return { encrypted: true, supported: false };

    if (version === 5 && (revision === 5 || revision === 6)) {
      const subtle = globalThis.crypto?.subtle;
      const userKey = extractPdfDictBytes(encryptionBody, 'U');
      const userEncryptedKey = extractPdfDictBytes(encryptionBody, 'UE');
      if (!subtle || !userKey || userKey.length < 48 || !userEncryptedKey || userEncryptedKey.length !== 32) {
        return { encrypted: true, supported: false };
      }
      const stmFilter = encryptionBody.match(/\/StmF\s*\/([A-Za-z0-9]+)/)?.[1] || '';
      const cfm = encryptionBody.match(/\/CFM\s*\/([A-Za-z0-9]+)/)?.[1] || '';
      if (cfm && cfm !== 'AESV3' && cfm !== 'None') return { encrypted: true, supported: false };
      const encryptStreams = stmFilter !== 'Identity' && cfm !== 'None';

      const emptyPassword = new Uint8Array(0);
      const validationSalt = userKey.subarray(32, 40);
      const keySalt = userKey.subarray(40, 48);
      try {
        const expectedHash = revision === 6
          ? await computePdfR6Hash(subtle, emptyPassword, validationSalt)
          : new Uint8Array(await subtle.digest('SHA-256', validationSalt));
        if (!bytesEqual(expectedHash, userKey, 32)) {
          return { encrypted: true, supported: false };
        }
        const ueKey = revision === 6
          ? await computePdfR6Hash(subtle, emptyPassword, keySalt)
          : new Uint8Array(await subtle.digest('SHA-256', keySalt));
        const fileKey = await decryptAes256CbcNoPadding(subtle, ueKey, userEncryptedKey);
        if (!fileKey || fileKey.length !== 32) return { encrypted: true, supported: false };
        const aesKey = await subtle.importKey('raw', fileKey, { name: 'AES-CBC' }, false, ['decrypt']);
        return {
          encrypted: true,
          supported: true,
          algorithm: 'aes-256',
          encryptStreams,
          fileKey,
          aesKey
        };
      } catch (e) {
        return { encrypted: true, supported: false };
      }
    }

    const ownerKey = extractPdfDictBytes(encryptionBody, 'O');
    const userKey = extractPdfDictBytes(encryptionBody, 'U');
    const fileId = hexToBytes(String(fullText || '').match(/\/ID\s*\[\s*<([0-9A-Fa-f\s]+)>/)?.[1]);
    const permissions = Number(encryptionBody.match(/\/P\s+(-?\d+)/)?.[1]);
    if (![1, 2].includes(version) || ![2, 3].includes(revision) || !ownerKey || !userKey || !fileId || !Number.isFinite(permissions)) {
      return { encrypted: true, supported: false };
    }

    const keyLength = revision === 2 ? 5 : Math.min(16, Math.max(5, Number(encryptionBody.match(/\/Length\s+(\d+)/)?.[1] || 40) / 8));
    const permissionBytes = new Uint8Array(4);
    new DataView(permissionBytes.buffer).setInt32(0, permissions, true);
    let digest = md5Bytes(concatByteArrays(PDF_PASSWORD_PADDING, ownerKey, permissionBytes, fileId));
    if (revision >= 3) {
      for (let round = 0; round < 50; round++) digest = md5Bytes(digest.slice(0, keyLength));
    }
    const fileKey = digest.slice(0, keyLength);
    let expectedUserKey;
    if (revision === 2) {
      expectedUserKey = rc4Bytes(fileKey, PDF_PASSWORD_PADDING);
    } else {
      expectedUserKey = md5Bytes(concatByteArrays(PDF_PASSWORD_PADDING, fileId));
      expectedUserKey = rc4Bytes(fileKey, expectedUserKey);
      for (let round = 1; round <= 19; round++) {
        const roundKey = fileKey.map(value => value ^ round);
        expectedUserKey = rc4Bytes(roundKey, expectedUserKey);
      }
    }
    const valid = bytesEqual(expectedUserKey, userKey, revision === 2 ? 32 : 16);
    return { encrypted: true, supported: valid, algorithm: 'rc4', encryptStreams: true, fileKey };
  }

  async function decryptPdfObjectBytes(input, security, objectNumber, generationNumber = 0) {
    if (!security?.supported || !security.fileKey || !input) return null;
    if (security.encryptStreams === false) return input;
    if (security.algorithm === 'aes-256') {
      const subtle = globalThis.crypto?.subtle;
      if (!subtle || !security.aesKey || input.length < 32 || input.length % 16 !== 0) return null;
      try {
        const iv = input.subarray(0, 16);
        const decrypted = await subtle.decrypt({ name: 'AES-CBC', iv }, security.aesKey, input.subarray(16));
        return new Uint8Array(decrypted);
      } catch (e) {
        return null;
      }
    }
    const suffix = new Uint8Array([
      objectNumber & 0xFF, (objectNumber >>> 8) & 0xFF, (objectNumber >>> 16) & 0xFF,
      generationNumber & 0xFF, (generationNumber >>> 8) & 0xFF
    ]);
    const digest = md5Bytes(concatByteArrays(security.fileKey, suffix));
    const objectKey = digest.slice(0, Math.min(security.fileKey.length + 5, 16));
    return rc4Bytes(objectKey, input);
  }

  /** Imágenes del PDF por número de objeto, hasta el tope de imágenes de Office; `omitted` cuenta las que pasan de él. */
  async function extractImagesFromPdfObjects(allObjects, objOffsets, bytes, security = null) {
    const imagesByObjNum = new Map();
    const maxImages = getOfficeParser().MAX_IMAGES;
    let imgCounter = 1;
    let omitted = 0;

    for (const [num, body] of allObjects.entries()) {
      if (!/\/Subtype\s*\/Image\b/i.test(body)) continue;

      const widthMatch = body.match(/\/Width\s+(\d+)/);
      const heightMatch = body.match(/\/Height\s+(\d+)/);
      const width = widthMatch ? parseInt(widthMatch[1], 10) : 0;
      const height = heightMatch ? parseInt(heightMatch[1], 10) : 0;

      // Filtrar elementos gráficos irrelevantes o viñetas diminutas
      if (width < 30 || height < 30 || (width * height < 2500)) continue;

      const sIdx = body.indexOf('stream');
      const eIdx = body.indexOf('endstream', sIdx);
      if (sIdx === -1 || eIdx === -1) continue;

      const { dataStart: dStart, dataEnd: dEnd } = findPdfStreamBounds(body, sIdx, eIdx);

      const offset = objOffsets.get(String(num)) || 0;
      const rawBytes = bytes.subarray(offset + dStart, offset + dEnd);
      if (!rawBytes || rawBytes.length < 50) continue;

      const generation = Number(body.match(/^\s*\d+\s+(\d+)\s+obj/)?.[1] || 0);
      const imageBytes = security?.encrypted
        ? await decryptPdfObjectBytes(rawBytes, security, Number(num), generation)
        : rawBytes;
      if (!imageBytes || imageBytes.length < 50) continue;

      const isDct = /\/Filter\s*(?:\/DCTDecode|\[\s*\/DCTDecode\s*\])/i.test(body);
      const isJpx = /\/Filter\s*(?:\/JPXDecode|\[\s*\/JPXDecode\s*\])/i.test(body);

      const isCmyk = body.includes('DeviceCMYK') || body.includes('/ColorSpace/DeviceCMYK') || body.includes('/ColorSpace /DeviceCMYK');

      let mimeType = '';
      if ((isDct || (imageBytes[0] === 0xFF && imageBytes[1] === 0xD8)) && imageBytes[0] === 0xFF && imageBytes[1] === 0xD8) {
        mimeType = 'image/jpeg';
      } else if (isJpx && imageBytes.length >= 12 && imageBytes[4] === 0x6A && imageBytes[5] === 0x50) {
        mimeType = 'image/jp2';
      } else if (imageBytes[0] === 0x89 && imageBytes[1] === 0x50 && imageBytes[2] === 0x4E && imageBytes[3] === 0x47) {
        mimeType = 'image/png';
      }
      if (!mimeType) continue;
      // Pasado el tope se cuentan sin codificarlas: un PDF que cita mil veces la misma imagen no multiplica la memoria.
      if (imagesByObjNum.size >= maxImages) {
        omitted++;
        continue;
      }
      imagesByObjNum.set(String(num), {
        id: `img_${imgCounter++}`,
        objNum: String(num),
        width,
        height,
        sizeBytes: imageBytes.length,
        mimeType,
        isCmyk: Boolean(isCmyk),
        dataUrl: `data:${mimeType};base64,${bytesToBase64(imageBytes)}`
      });
    }

    return { imagesByObjNum, omitted };
  }

  function extractBalancedPdfDict(text, startIdx) {
    if (!text || startIdx < 0 || text.slice(startIdx, startIdx + 2) !== '<<') return '';
    let depth = 0;
    let inLiteral = false;
    let literalDepth = 0;
    for (let i = startIdx; i < text.length - 1; i++) {
      const ch = text[i];
      if (inLiteral) {
        if (ch === '\\') { i++; continue; }
        if (ch === '(') literalDepth++;
        else if (ch === ')') {
          literalDepth--;
          if (literalDepth <= 0) inLiteral = false;
        }
        continue;
      }
      if (ch === '(') { inLiteral = true; literalDepth = 1; continue; }
      if (ch === '<' && text[i + 1] === '<') { depth++; i++; continue; }
      if (ch === '>' && text[i + 1] === '>') {
        depth--;
        i++;
        if (depth === 0) return text.slice(startIdx + 2, i - 1);
      }
    }
    return '';
  }

  function extractPdfSubDict(body, keyName, allObjects) {
    if (!body) return '';
    const match = body.match(new RegExp(`\\/${keyName}\\s*(?:(<<)|(\\d+)\\s+\\d+\\s+R)`));
    if (!match) return '';
    if (match[1]) {
      const dictStart = match.index + match[0].length - 2;
      return extractBalancedPdfDict(body, dictStart);
    }
    const target = allObjects.get(match[2]) || '';
    const nestedStart = target.indexOf('<<');
    return nestedStart !== -1 ? extractBalancedPdfDict(target, nestedStart) : target;
  }

  function extractXObjectDict(body, allObjects) {
    const resources = extractPdfSubDict(body, 'Resources', allObjects);
    if (!resources) return '';
    return extractPdfSubDict(resources, 'XObject', allObjects);
  }

  function parseXObjectMap(xobjDict) {
    const map = new Map();
    if (!xobjDict) return map;
    const regex = /\/([^\s/<>\[\]()]+)\s+(\d+)\s+\d+\s+R/g;
    let match;
    while ((match = regex.exec(xobjDict)) !== null) {
      map.set(match[1], match[2]);
    }
    return map;
  }

  /** Extrae texto y objetos de imagen de un PDF de forma interna. */
  async function extractPdfInternal(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const decoder = new TextDecoder('latin1');
    const fullText = decoder.decode(bytes);

    // 1. Mapeo de objetos directos PDF
    const allObjects = new Map();
    const objOffsets = new Map();
    const objRegex = /(\d+)\s+(\d+)\s+obj/g;
    let m;
    while ((m = objRegex.exec(fullText)) !== null) {
      objOffsets.set(m[1], m.index);
    }

    for (const [num, offset] of objOffsets.entries()) {
      const endObj = fullText.indexOf('endobj', offset);
      if (endObj !== -1) {
        allObjects.set(num, fullText.substring(offset, endObj + 6));
      }
    }

    // 2. Contexto de seguridad (el diccionario /Encrypt nunca puede estar en un /ObjStm)
    const security = await createPdfSecurityContext(allObjects, fullText, bytes, objOffsets);

    // 3. Descomprimir todos los flujos de objetos comprimidos (/Type /ObjStm) antes de extraer CMaps
    for (const [num, body] of Array.from(allObjects.entries())) {
      if (body.includes('/Type/ObjStm') || body.includes('/Type /ObjStm')) {
        const sIdx = body.indexOf('stream');
        const eIdx = body.indexOf('endstream', sIdx);
        if (sIdx !== -1 && eIdx !== -1) {
          const { dataStart: dStart, dataEnd: rEnd } = findPdfStreamBounds(body, sIdx, eIdx);

          const offset = objOffsets.get(num) || 0;
          const rawStream = bytes.subarray(offset + dStart, offset + rEnd);
          try {
            const generation = Number(body.match(/^\s*\d+\s+(\d+)\s+obj/)?.[1] || 0);
            const streamBytes = security?.encrypted
              ? await decryptPdfObjectBytes(rawStream, security, Number(num), generation)
              : rawStream;
            if (!streamBytes) continue;
            const decomp = await decompressDeflateData(streamBytes);
            if (decomp) {
              const decStr = decoder.decode(decomp);
              const nMatch = body.match(/\/N\s+(\d+)/);
              const firstMatch = body.match(/\/First\s+(\d+)/);
              const n = nMatch ? parseInt(nMatch[1]) : 0;
              const first = firstMatch ? parseInt(firstMatch[1]) : 0;
              const header = decStr.substring(0, first).trim().split(/\s+/);
              for (let i = 0; i < header.length; i += 2) {
                const oNum = header[i];
                const oOffset = parseInt(header[i + 1]);
                const nextOffset = (i + 3 < header.length) ? parseInt(header[i + 3]) : decStr.length - first;
                const oBody = decStr.substring(first + oOffset, first + nextOffset);
                allObjects.set(oNum, oBody);
              }
            }
          } catch (e) { /* flujo de objetos dañado: se omite */ }
        }
      }
    }

    // 3b. Extracción de CMaps / ToUnicode e imágenes XObject (/Subtype /Image)
    const cmap = await parseCMaps(allObjects, fullText, bytes, objOffsets, security);
    const { imagesByObjNum, omitted: omittedImages } = await extractImagesFromPdfObjects(allObjects, objOffsets, bytes, security);
    const assignedImages = new Set();
    const allExtractedImages = [];

    // 4. Resolución del catálogo y árbol jerárquico de páginas (Page Tree)
    let catalogObjNum = null;
    for (const [num, body] of allObjects.entries()) {
      if (/\/Type\s*\/Catalog\b/.test(body)) {
        catalogObjNum = num;
        break;
      }
    }

    const catalogBody = catalogObjNum ? (allObjects.get(catalogObjNum) || '') : '';
    const pagesMatch = catalogBody.match(/\/Pages\s+(\d+)\s+\d+\s+R/);

    // Cada nodo del árbol de páginas se visita una vez y con profundidad acotada: evita ciclos, DAG y desbordes de pila.
    const MAX_PDF_KIDS_DEPTH = 128;
    const pagesList = [];
    const visitedNodes = new Set();
    function traverse(nodeObjNum, depth = 0) {
      if (depth > MAX_PDF_KIDS_DEPTH || visitedNodes.has(String(nodeObjNum))) return;
      visitedNodes.add(String(nodeObjNum));
      const body = allObjects.get(String(nodeObjNum));
      if (!body) return;
      if (/\/Type\s*\/Page\b/i.test(body) && !/\/Type\s*\/Pages\b/i.test(body)) {
        pagesList.push(nodeObjNum);
        return;
      }
      const kidsMatch = body.match(/\/Kids\s*\[([\s\S]*?)\]/);
      if (kidsMatch) {
        const refs = kidsMatch[1].match(/(\d+)\s+\d+\s+R/g) || [];
        for (const ref of refs) {
          const kidNum = ref.match(/^(\d+)/)[1];
          traverse(kidNum, depth + 1);
        }
      }
    }
    if (pagesMatch) traverse(pagesMatch[1]);

    let pages = [];
    let pageNum = 1;

    async function decodePdfObjectStream(objNum) {
      const objBody = allObjects.get(String(objNum));
      if (!objBody) return '';
      const streamIdx = objBody.indexOf('stream');
      const endStreamIdx = objBody.indexOf('endstream', streamIdx);
      if (streamIdx === -1 || endStreamIdx === -1) return '';

      const { dataStart, dataEnd: rawEnd } = findPdfStreamBounds(objBody, streamIdx, endStreamIdx);
      const offset = objOffsets.get(String(objNum));
      const rawBytes = offset !== undefined
        ? bytes.subarray(offset + dataStart, offset + rawEnd)
        : new Uint8Array(Array.from(objBody.substring(dataStart, rawEnd), ch => ch.charCodeAt(0)));

      const generation = Number(objBody.match(/^\s*\d+\s+(\d+)\s+obj/)?.[1] || 0);
      const streamBytes = security?.encrypted
        ? await decryptPdfObjectBytes(rawBytes, security, Number(objNum), generation)
        : rawBytes;
      if (!streamBytes) return '';
      const decompressed = await decompressDeflateData(streamBytes);
      return decoder.decode(decompressed || streamBytes);
    }

    const MAX_PDF_FORM_DEPTH = 16;
    const MAX_PDF_FORM_CALLS_PER_PAGE = 256;

    async function collectStreamText(streamString, xobjMap, pageItems, formRefBodies, state, depth = 0) {
      if (!streamString) return;
      const doRegex = /\/([^\s/<>\[\]()]+)\s+Do\b/g;
      let lastIndex = 0;
      let match;

      while ((match = doRegex.exec(streamString)) !== null) {
        const formObjNum = xobjMap.get(match[1]);
        if (!formObjNum) continue;
        const formBody = allObjects.get(String(formObjNum));
        if (!formBody || !/\/Subtype\s*\/Form\b/i.test(formBody)) continue;

        const before = streamString.slice(lastIndex, match.index);
        if (before) {
          const parsedBefore = parsePdfStreamText(before, cmap);
          if (parsedBefore && parsedBefore.length > 0) pageItems.push(parsedBefore);
        }
        lastIndex = match.index + match[0].length;

        if (depth >= MAX_PDF_FORM_DEPTH || state.activeForms.has(formObjNum) || state.formCalls >= MAX_PDF_FORM_CALLS_PER_PAGE) {
          continue;
        }
        state.formCalls++;
        state.activeForms.add(formObjNum);
        try {
          const formXobjDict = extractXObjectDict(formBody, allObjects);
          formRefBodies.push(formBody, formXobjDict);
          const formStream = await decodePdfObjectStream(formObjNum);
          const nestedMap = formXobjDict ? parseXObjectMap(formXobjDict) : xobjMap;
          await collectStreamText(formStream, nestedMap, pageItems, formRefBodies, state, depth + 1);
        } catch (e) {
          if (e.code === 'PDF_STREAM_TOO_LARGE') pageItems.push(STREAM_OMITTED_NOTICE);
        } finally {
          state.activeForms.delete(formObjNum);
        }
      }

      const tail = streamString.slice(lastIndex);
      if (tail) {
        const parsedTail = parsePdfStreamText(tail, cmap);
        if (parsedTail && parsedTail.length > 0) pageItems.push(parsedTail);
      }
    }

    // A. Extracción secuencial basada en el Page Tree
    if (pagesList.length > 0) {
      for (const pageObjNum of pagesList) {
        const body = allObjects.get(String(pageObjNum));
        if (!body) continue;

        const contentsMatch = body.match(/\/Contents\s+(?:\[([\s\S]*?)\]|(\d+)\s+\d+\s+R)/);
        let contentObjs = [];
        if (contentsMatch) {
          if (contentsMatch[1]) {
            contentObjs = (contentsMatch[1].match(/(\d+)\s+\d+\s+R/g) || []).map(r => r.match(/^(\d+)/)[1]);
          } else if (contentsMatch[2]) {
            contentObjs = [contentsMatch[2]];
          }
        }

        // Detectar recursos /XObject directos e indirectos de la página (con respaldo en /Parent si se heredan)
        let xobjDict = extractXObjectDict(body, allObjects);
        if (!xobjDict) {
          let parentMatch = body.match(/\/Parent\s+(\d+)\s+\d+\s+R/);
          const seenParents = new Set([String(pageObjNum)]);
          while (parentMatch && !xobjDict && !seenParents.has(parentMatch[1])) {
            seenParents.add(parentMatch[1]);
            const parentBody = allObjects.get(parentMatch[1]) || '';
            xobjDict = extractXObjectDict(parentBody, allObjects);
            parentMatch = parentBody.match(/\/Parent\s+(\d+)\s+\d+\s+R/);
          }
        }
        const pageXobjMap = parseXObjectMap(xobjDict);
        const formRefBodies = [];
        const formState = { activeForms: new Set(), formCalls: 0 };

        let pageItems = [];

        // Extraer contenido de streams de texto de la página y Form XObjects invocados con Do
        for (const cNum of contentObjs) {
          try {
            const streamString = await decodePdfObjectStream(cNum);
            if (streamString) {
              await collectStreamText(streamString, pageXobjMap, pageItems, formRefBodies, formState, 0);
            }
          } catch (e) {
            // Flujo de página dañado: se omite y se sigue con el resto; uno que pasa del tope deja el aviso.
            if (e.code === 'PDF_STREAM_TOO_LARGE') pageItems.push(STREAM_OMITTED_NOTICE);
          }
        }

        // Asociar imágenes de esta página (incluidas las referenciadas dentro de sus Form XObjects)
        const pageImages = [];
        let combinedRefs = null;
        for (const [imgObjNum, imgData] of imagesByObjNum.entries()) {
          if (assignedImages.has(imgObjNum)) continue;
          if (combinedRefs === null) {
            combinedRefs = body + ' ' + xobjDict + ' ' + formRefBodies.join(' ');
            for (const cNum of contentObjs) {
              const cBody = allObjects.get(String(cNum));
              if (cBody) combinedRefs += ' ' + cBody;
            }
          }
          if (combinedRefs.includes(imgObjNum + ' 0 R')) {
            assignedImages.add(imgObjNum);
            imgData.page = pageNum;
            imgData.label = `Diagram / image (page ${pageNum})`;
            pageImages.push(imgData);
            allExtractedImages.push(imgData);
          }
        }

        for (const img of pageImages) {
          pageItems.push(`\n![${img.label}](rag-image://__DOC_ID__:${img.id})\n`);
        }

        const pageText = pageItems.join('\n\n').replace(/[ \t]+/g, ' ').trim();
        if (pageText.length > 0) {
          pages.push(`--- Page ${pageNum} ---\n${pageText}`);
        }
        pageNum++;
      }
    }

    // Si quedaron imágenes no asociadas directamente al árbol de páginas, asignarlas
    for (const [imgObjNum, imgData] of imagesByObjNum.entries()) {
      if (!assignedImages.has(imgObjNum)) {
        assignedImages.add(imgObjNum);
        imgData.page = 1;
        imgData.label = `Diagram / image (page 1)`;
        allExtractedImages.push(imgData);
        if (pages.length > 0) {
          pages[0] += `\n\n![${imgData.label}](rag-image://__DOC_ID__:${imgData.id})\n\n`;
        }
      }
    }

    // B. Fallback a escaneo lineal si el árbol de páginas no produjo resultados
    if (pages.length === 0) {
      let currentPageItems = [];
      let pos = 0;
      const len = fullText.length;
      pageNum = 1;

      while (pos < len) {
        const streamIdx = fullText.indexOf('stream', pos);
        if (streamIdx === -1) break;

        const prevChar = streamIdx > 0 ? fullText.charCodeAt(streamIdx - 1) : 32;
        if (prevChar <= 32 || prevChar === 62 || prevChar === 47) {
          const endStreamIdx = fullText.indexOf('endstream', streamIdx + 6);
          if (endStreamIdx !== -1) {
            const { dataStart, dataEnd: rawEnd } = findPdfStreamBounds(fullText, streamIdx, endStreamIdx);
            const dictStart = Math.max(0, streamIdx - 400);
            const dictSlice = fullText.substring(dictStart, streamIdx);
            const isDCT = dictSlice.includes('DCTDecode');
            const isFlate = dictSlice.includes('FlateDecode');
            const isFontOrMeta = dictSlice.includes('/Font') || dictSlice.includes('/Metadata') || dictSlice.includes('/ICCBased');

            const byteOffset = dataStart;
            const byteLen = rawEnd - dataStart;
            const rawStreamBytes = bytes.subarray(byteOffset, byteOffset + byteLen);

            if (!isFontOrMeta && !isDCT) {
              let streamString = '';
              const objNumMatch = dictSlice.match(/(\d+)\s+(\d+)\s+obj[^\w]*$/);
              const objNum = objNumMatch ? Number(objNumMatch[1]) : 0;
              const generation = objNumMatch ? Number(objNumMatch[2]) : 0;
              const streamBytes = (security?.encrypted && objNum)
                ? await decryptPdfObjectBytes(rawStreamBytes, security, objNum, generation)
                : rawStreamBytes;
              if (streamBytes && isFlate) {
                try {
                  const decompressed = await decompressDeflateData(streamBytes);
                  if (decompressed) streamString = decoder.decode(decompressed);
                } catch (e) {
                  if (e.code !== 'PDF_STREAM_TOO_LARGE') throw e;
                  currentPageItems.push(STREAM_OMITTED_NOTICE);
                }
              } else if (streamBytes && !isDCT) {
                streamString = decoder.decode(streamBytes);
              }

              if (streamString) {
                const parsed = parsePdfStreamText(streamString, cmap);
                if (parsed && parsed.trim().length > 0) {
                  currentPageItems.push(parsed.trim());
                }
              }
            }

            if (currentPageItems.length >= 4) {
              const pageText = currentPageItems.join('\n\n').trim();
              if (pageText.length > 0) {
                pages.push(`--- Page ${pageNum} ---\n${pageText}`);
                pageNum++;
                currentPageItems = [];
              }
            }

            pos = endStreamIdx + 9;
            continue;
          }
        }
        pos = streamIdx + 6;
      }

      if (currentPageItems.length > 0) {
        const pageText = currentPageItems.join('\n\n').trim();
        if (pageText.length > 0) {
          pages.push(`--- Page ${pageNum} ---\n${pageText}`);
        }
      }
    }

    // Fallback si no se pudieron dividir por páginas
    if (pages.length === 0) {
      const directText = parsePdfStreamText(fullText);
      if (directText && directText.trim().length > 0) {
        pages.push(`--- Page 1 ---\n${directText.trim()}`);
      }
    }

    let finalCleanText = pages.join('\n\n').trim();

    if (finalCleanText) {
      finalCleanText = collapseVerticallySplitGlyphs(finalCleanText);
      finalCleanText = collapseSpacedGlyphs(finalCleanText);
    }

    if (!finalCleanText) {
      if (allExtractedImages.length > 0) {
        const imageReferences = allExtractedImages
          .map(image => `![${image.label || `Extracted image (page ${image.page || 1})`}](rag-image://__DOC_ID__:${image.id})`)
          .join('\n\n');
        finalCleanText = `--- Page 1 ---\n${PDF_NO_TEXT_NOTICE}\n\n[${allExtractedImages.length} embedded image(s) recovered from the PDF.]\n\n${imageReferences}`;
      } else {
        finalCleanText = PDF_NO_TEXT_NOTICE;
      }
    }

    if (omittedImages > 0) {
      finalCleanText += `\n\n[Image omitted: ${omittedImages} more image(s), over the limit of ${getOfficeParser().MAX_IMAGES} per document.]`;
    }

    return {
      text: finalCleanText,
      images: allExtractedImages
    };
  }

  /** Extrae únicamente el texto plano de un PDF sin dependencias externas. */
  async function extractTextFromPdf(arrayBuffer) {
    const res = await extractPdfInternal(arrayBuffer);
    return res.text;
  }

  /** Extrae texto estructurado e imágenes incrustadas de un PDF. */
  async function parsePdfDocument(arrayBuffer) {
    return await extractPdfInternal(arrayBuffer);
  }

  /**
   * Lee y procesa cualquier tipo de archivo (PDF, documento ofimático, texto, código, imagen).
   */
  async function parseFile(file) {
    const OfficeParser = getOfficeParser();
    if (OfficeParser.getOfficeFormat(file.name, file.type)) {
      const { format, text, images } = await OfficeParser.parseOfficeFile(file);
      const attached = images.slice(0, MAX_OFFICE_ATTACHMENT_IMAGES);
      return {
        name: file.name,
        size: file.size,
        type: 'office',
        format,
        documentKind: OfficeParser.getOfficeDocumentKind(format),
        content: OfficeParser.replaceImageReferences(text, attached.length),
        images: attached.map(image => ({ name: `${file.name}: ${image.label}`, dataUrl: image.dataUrl, mimeType: image.mimeType })),
        preview: `${file.name} (${formatBytes(file.size)})`
      };
    }

    const isPdf = file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf';
    const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg)$/i.test(file.name);

    if (isPdf) {
      const arrayBuffer = await file.arrayBuffer();
      const extractedText = await extractTextFromPdf(arrayBuffer);
      return {
        name: file.name,
        size: file.size,
        type: 'pdf',
        content: String(extractedText),
        preview: `${file.name} (${formatBytes(file.size)})`
      };
    }

    if (isImage) {
      const fileMime = file.type || (file.name.toLowerCase().endsWith('.png') ? 'image/png' : file.name.toLowerCase().endsWith('.webp') ? 'image/webp' : file.name.toLowerCase().endsWith('.gif') ? 'image/gif' : file.name.toLowerCase().endsWith('.svg') ? 'image/svg+xml' : 'image/jpeg');
      const { mimeType, dataUrl } = await toVisionImage(new Uint8Array(await file.arrayBuffer()), fileMime);
      return {
        name: file.name,
        size: file.size,
        type: 'image',
        mimeType,
        content: `[Imagen adjunta: ${file.name} (${formatBytes(file.size)})]`,
        dataUrl,
        preview: `${file.name} (${formatBytes(file.size)})`
      };
    }

    // Archivos de texto o código
    const text = await readFileAsText(file);
    return {
      name: file.name,
      size: file.size,
      type: 'text',
      content: text,
      preview: `${file.name} (${formatBytes(file.size)})`
    };
  }

  function readFileAsText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    });
  }

  /** Devuelve el número de componentes declarado en la cabecera SOF de un JPEG, o 0 si no se encuentra. */
  function getJpegComponentCount(bytes) {
    if (!bytes || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return 0;
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xFF) return 0;
      const marker = bytes[offset + 1];
      if (marker === 0xFF) { offset++; continue; }
      if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) { offset += 2; continue; }
      if (marker === 0xD9 || marker === 0xDA) return 0;
      const isSof = marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC;
      if (isSof) return offset + 9 < bytes.length ? bytes[offset + 9] : 0;
      offset += 2 + ((bytes[offset + 2] << 8) | bytes[offset + 3]);
    }
    return 0;
  }

  const ADOBE_CMYK_SEGMENT = new Uint8Array([
    0xFF, 0xEE, 0x00, 0x0E, 0x41, 0x64, 0x6F, 0x62, 0x65, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x00
  ]);

  /**
   * Invierte las muestras de un JPEG CMYK baseline (x → 256 - x) sin decodificarlo.
   * Los navegadores interpretan todo JPEG CMYK con la convención invertida de Adobe, pero en un PDF
   * DCTDecode entrega los valores sin invertir. Negar un coeficiente DCT equivale a complementar sus
   * bits de magnitud, así que basta con recorrer el flujo Huffman y voltear esos bits.
   * Devuelve null si el JPEG no es baseline (progresivo, aritmético, etc.).
   */
  function invertJpegCmykSamples(bytes) {
    const u16 = p => (bytes[p] << 8) | bytes[p + 1];
    if (u16(0) !== 0xFFD8) return null;
    const dcTables = [];
    const acTables = [];
    const parts = [bytes.subarray(0, 2)];
    let frame = null;
    let restartInterval = 0;
    let hasAdobe = false;
    let offset = 2;

    const buildTable = p => {
      const map = new Map();
      let code = 0;
      let k = p + 16;
      for (let len = 1; len <= 16; len++) {
        for (let i = 0; i < bytes[p + len - 1]; i++) map.set((len << 16) | code++, bytes[k++]);
        code <<= 1;
      }
      return { map, next: k };
    };

    while (offset + 2 <= bytes.length) {
      if (bytes[offset] !== 0xFF) return null;
      const marker = bytes[offset + 1];
      if (marker === 0xD9) { parts.push(bytes.subarray(offset, offset + 2)); break; }
      if (offset + 4 > bytes.length) return null;
      const segmentEnd = offset + 2 + u16(offset + 2);
      if (marker === 0xC4) {
        for (let p = offset + 4; p < segmentEnd;) {
          const info = bytes[p];
          const { map, next } = buildTable(p + 1);
          ((info >> 4) ? acTables : dcTables)[info & 0x0F] = map;
          p = next;
        }
      } else if (marker === 0xC0 || marker === 0xC1) {
        const components = [];
        for (let i = 0; i < bytes[offset + 9]; i++) {
          const q = offset + 10 + i * 3;
          components.push({ id: bytes[q], h: bytes[q + 1] >> 4, v: bytes[q + 1] & 0x0F });
        }
        frame = { height: u16(offset + 5), width: u16(offset + 7), components };
      } else if (marker >= 0xC2 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
        return null;
      } else if (marker === 0xDD) {
        restartInterval = u16(offset + 4);
      } else if (marker === 0xEE && bytes[offset + 4] === 0x41 && bytes[offset + 5] === 0x64) {
        hasAdobe = true;
      }
      parts.push(bytes.subarray(offset, segmentEnd));
      const scanHeader = offset;
      offset = segmentEnd;
      if (marker !== 0xDA) continue;
      if (!frame) return null;

      const scan = [];
      for (let i = 0; i < bytes[scanHeader + 4]; i++) {
        const q = scanHeader + 5 + i * 2;
        const component = frame.components.find(c => c.id === bytes[q]);
        if (!component) return null;
        scan.push({ ...component, dc: dcTables[bytes[q + 1] >> 4], ac: acTables[bytes[q + 1] & 0x0F] });
      }
      // JPEG admite factores de muestreo de 1 a 4: otro valor (0 daría infinitos MCU) no es una imagen válida.
      if (frame.components.some(c => c.h < 1 || c.h > 4 || c.v < 1 || c.v > 4)) return null;
      const hMax = Math.max(...frame.components.map(c => c.h));
      const vMax = Math.max(...frame.components.map(c => c.v));
      const totalMcus = scan.length === 1
        ? Math.ceil(Math.ceil(frame.width * scan[0].h / hMax) / 8) * Math.ceil(Math.ceil(frame.height * scan[0].v / vMax) / 8)
        : Math.ceil(frame.width / (8 * hMax)) * Math.ceil(frame.height / (8 * vMax));
      const blocks = scan.map(c => ({ c, count: scan.length === 1 ? 1 : c.h * c.v }));

      for (let mcu = 0; mcu < totalMcus;) {
        const data = [];
        while (offset < bytes.length) {
          if (bytes[offset] !== 0xFF) {
            data.push(bytes[offset++]);
            continue;
          }
          if (bytes[offset + 1] !== 0x00) break;
          data.push(0xFF);
          offset += 2;
        }
        const buf = Uint8Array.from(data);
        let bit = 0;
        // Los datos se acaban antes que los MCU declarados en una imagen dañada u hostil: se deja de decodificar.
        const readBit = () => {
          if (bit >= buf.length * 8) throw new Error('Truncated JPEG data');
          return (buf[bit >> 3] >> (7 - (bit++ & 7))) & 1;
        };
        const flipBits = n => { for (let i = 0; i < n; i++, bit++) buf[bit >> 3] ^= 1 << (7 - (bit & 7)); };
        const decode = map => {
          let code = 0;
          for (let len = 1; len <= 16; len++) {
            code = (code << 1) | readBit();
            const symbol = map.get((len << 16) | code);
            if (symbol !== undefined) return symbol;
          }
          throw new Error('Invalid Huffman code in the JPEG');
        };
        const segmentMcus = restartInterval ? Math.min(restartInterval, totalMcus - mcu) : totalMcus - mcu;
        for (let m = 0; m < segmentMcus; m++) {
          for (const { c, count } of blocks) {
            for (let b = 0; b < count; b++) {
              flipBits(decode(c.dc));
              for (let k = 1; k < 64;) {
                const rs = decode(c.ac);
                if ((rs & 0x0F) === 0) {
                  if (rs >> 4 !== 15) break;
                  k += 16;
                  continue;
                }
                k += (rs >> 4) + 1;
                flipBits(rs & 0x0F);
              }
            }
          }
        }
        mcu += segmentMcus;
        const stuffed = [];
        for (const byte of buf) {
          stuffed.push(byte);
          if (byte === 0xFF) stuffed.push(0x00);
        }
        parts.push(Uint8Array.from(stuffed));
        if (bytes[offset] === 0xFF && bytes[offset + 1] >= 0xD0 && bytes[offset + 1] <= 0xD7) {
          parts.push(bytes.subarray(offset, offset + 2));
          offset += 2;
        }
      }
    }
    // Sin marcador Adobe, algunos navegadores no aplican la inversión: se añade uno CMYK (transform 0).
    if (!hasAdobe) parts.splice(1, 0, ADOBE_CMYK_SEGMENT);
    return concatByteArrays(...parts);
  }

  /**
   * Convierte un Data URL JPEG CMYK / YCCK extraído de un PDF a un Data URL JPEG sRGB bajo demanda.
   * La decodificación la hace el navegador (Utils.encodeImageAsJpeg).
   */
  async function convertCmykDataUrlToRgb(dataUrl) {
    const prefix = 'data:image/jpeg;base64,';
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix)) return dataUrl;
    try {
      const bin = atob(dataUrl.substring(prefix.length));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      if (getJpegComponentCount(bytes) !== 4) return dataUrl;

      const pdfConvention = invertJpegCmykSamples(bytes);
      if (!pdfConvention) console.warn('Non-baseline CMYK JPEG: shown without correcting the PDF color convention.');
      const jpeg = await encodeImageAsJpeg(new Blob([pdfConvention || bytes], { type: 'image/jpeg' }));
      return `${prefix}${bytesToBase64(jpeg)}`;
    } catch (error) {
      console.warn('No se pudo convertir la imagen CMYK a RGB:', error);
      return dataUrl;
    }
  }

  return {
    parseFile,
    extractTextFromPdf,
    parsePdfDocument,
    convertCmykDataUrlToRgb,
    collapseSpacedGlyphs,
    collapseVerticallySplitGlyphs,
    parsePdfStreamText,
    findPdfStreamBounds,
    PDF_NO_TEXT_NOTICE
  };
});
