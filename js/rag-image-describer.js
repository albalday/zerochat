/**
 * Descripción de las imágenes de una rama de la base de conocimiento del servidor (ChatRagImageDescriber).
 *
 * Lo usa el runner de Node en una ejecución `describeImages`: recorre las imágenes sin descripción de la rama con
 * zerochat/run/rag/* (el servidor solo le deja la de su ejecución), pide al modelo una descripción por imagen con la
 * instrucción de la ejecución, el título del documento y el texto que la rodea, y la guarda. No llama al modelo con las
 * de formato que los modelos de visión no admiten (como el JPEG 2000 de los PDF), ni con las que quedan fuera de los
 * topes (lado menor y megapíxeles, leídos de la cabecera, y bytes), ni con las idénticas a otra
 * ya descrita (`known`), cuya descripción reutiliza.
 * Lo hecho queda guardado imagen a imagen: otra ejecución sigue con las que falten.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./defaults.js'));
  } else {
    root.ChatRagImageDescriber = factory(root.ChatUtils, root.ChatDefaults);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils, Defaults) {
  'use strict';

  const { resolveDep, dataUrlByteSize, SAFE_IMAGE_MIME_TYPES } = Utils;
  const { DEFAULT_DESCRIBE_MIN_SIDE } = Defaults;
  const getAPI = () => resolveDep('ChatAPI', './api.js');
  const getMessageTurns = () => resolveDep('ChatMessageTurns', './message-turns.js');

  // Fallos seguidos del modelo tras los que se deja la ejecución: su servidor ha dejado de responder.
  const MAX_CONSECUTIVE_FAILURES = 5;
  const PIXELS_PER_MEGAPIXEL = 1000 * 1000;
  // Marcadores JPEG SOFn que llevan las dimensiones (C4, C8 y CC son otros segmentos).
  const isJpegFrameMarker = marker => marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC;

  /**
   * Ancho y alto de una imagen PNG, GIF o JPEG de un data URL, leídos de su cabecera sin decodificar los píxeles;
   * null si el formato no los da (SVG, otros) o los datos no se pueden leer.
   */
  function imageDimensions(dataUrl) {
    const text = String(dataUrl || '');
    let bytes;
    try {
      bytes = Uint8Array.from(atob(text.slice(text.indexOf(',') + 1)), char => char.charCodeAt(0));
    } catch {
      return null;
    }
    const u16 = at => (bytes[at] << 8) | bytes[at + 1];
    const u32 = at => ((bytes[at] << 24) >>> 0) + (bytes[at + 1] << 16) + (bytes[at + 2] << 8) + bytes[at + 3];
    const sized = (width, height) => (width > 0 && height > 0 ? { width, height } : null);
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
      return sized(u32(16), u32(20));
    }
    if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
      return sized(bytes[6] | (bytes[7] << 8), bytes[8] | (bytes[9] << 8));
    }
    if (bytes[0] !== 0xFF || bytes[1] !== 0xD8) return null;
    let offset = 2;
    while (offset + 9 <= bytes.length) {
      if (bytes[offset] !== 0xFF) return null;
      const marker = bytes[offset + 1];
      if (marker === 0xFF) { offset += 1; continue; }
      if (isJpegFrameMarker(marker)) return sized(u16(offset + 7), u16(offset + 5));
      // RSTn, SOI, EOI y TEM no tienen longitud; tras SOS ya no hay cabecera de trama que buscar.
      if ((marker >= 0xD0 && marker <= 0xD8) || marker === 0x01) { offset += 2; continue; }
      if (marker === 0xD9 || marker === 0xDA) return null;
      offset += 2 + u16(offset + 2);
    }
    return null;
  }

  /**
   * Si la imagen no se describe: formato que los modelos de visión no admiten o fuera de los topes (con dimensiones
   * desconocidas solo cuenta el de bytes).
   */
  function outsideLimits(dataUrl, { minSide, maxPixels, maxBytes }) {
    const mimeType = /^data:([^;,]+)/i.exec(String(dataUrl || ''))?.[1].toLowerCase();
    if (!SAFE_IMAGE_MIME_TYPES.has(mimeType) || dataUrlByteSize(dataUrl) > maxBytes) return true;
    const size = imageDimensions(dataUrl);
    return Boolean(size) && (Math.min(size.width, size.height) < minSide || size.width * size.height > maxPixels);
  }

  function describePrompt(instruction, target) {
    const { image, documentTitle, context } = target;
    return [
      instruction,
      '',
      `Document: ${documentTitle}`,
      image.label ? `Image label: ${image.label}` : '',
      image.page ? `Page: ${image.page}` : '',
      '',
      'Text around the image in the document:',
      context || '(none)'
    ].filter((line, index, lines) => line !== '' || lines[index - 1] !== '').join('\n');
  }

  /** La descripción del modelo para una imagen y las métricas de la llamada; lanza el error del proveedor. */
  async function requestDescription(connection, instruction, target, signal) {
    let failure = null;
    const result = await getAPI().streamChatCompletion({
      ...connection,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: describePrompt(instruction, target) },
          { type: 'image_url', image_url: { url: target.image.dataUrl } }
        ]
      }],
      signal,
      onError: error => { failure = error; }
    });
    if (failure) throw failure;
    const text = String(result?.accumulatedText || '').trim();
    if (!text && !signal?.aborted) throw new Error('The model returned an empty description.');
    return { text, stats: result?.stats || null };
  }

  function progressText(done, total, counts) {
    return `${done}/${total} images · described ${counts.described} · reused ${counts.reused} · skipped ${counts.skipped} · failed ${counts.failed}`;
  }

  /**
   * Describe las imágenes pendientes de la rama. `request(method, params)` llama a zerochat/run/rag/*, `connection`
   * es la del modelo (apiUrl, apiType, apiKey, model, temperature, reasoningEffort), `limits` lleva minImageSide,
   * maxImageMegapixels y maxImageBytes opcionales. Informa del avance (`onProgress`), de cada imagen que falla (`onWarning`) y del consumo
   * acumulado (`onUsage`). Devuelve el resumen en texto; lanza si el modelo no responde a la primera o falla
   * MAX_CONSECUTIVE_FAILURES veces seguidas.
   */
  async function describeBranchImages({ request, connection, instruction, limits = {}, signal, onProgress, onWarning, onUsage }) {
    const bounds = {
      minSide: Number.isInteger(limits.minImageSide) ? limits.minImageSide : DEFAULT_DESCRIBE_MIN_SIDE,
      maxPixels: Number.isInteger(limits.maxImageMegapixels) ? limits.maxImageMegapixels * PIXELS_PER_MEGAPIXEL : Infinity,
      maxBytes: Number.isInteger(limits.maxImageBytes) ? limits.maxImageBytes : Infinity
    };
    const counts = { described: 0, reused: 0, skipped: 0, failed: 0 };
    const usage = getMessageTurns().createUsageAccumulator();
    let consecutiveFailures = 0;
    let done = 0;
    let total = 0;
    let branchImages = 0;
    let after = 0;

    const fail = (item, error) => {
      counts.failed += 1;
      onWarning?.(`${item.documentId}:${item.imageId}: ${error?.message || String(error)}`);
    };

    /** Suma un fallo seguido del modelo o al guardar; al llegar a MAX_CONSECUTIVE_FAILURES deja la ejecución. */
    const failInARow = error => {
      consecutiveFailures += 1;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        throw new Error(`Description failed ${consecutiveFailures} times in a row: ${error?.message || String(error)}`);
      }
    };

    /** Describe una imagen o la cuenta como omitida o fallida; solo lanza lo que deja la ejecución. */
    const processItem = async item => {
      let target;
      try {
        target = await request('zerochat/run/rag/image', { documentId: item.documentId, imageId: item.imageId });
      } catch (error) {
        fail(item, error);
        return;
      }
      if (outsideLimits(target.image?.dataUrl, bounds)) {
        counts.skipped += 1;
        return;
      }
      let text = target.known?.text;
      let model = target.known?.model;
      if (!target.known) {
        try {
          const described = await requestDescription(connection, instruction, target, signal);
          getMessageTurns().addStepUsage(usage, described.stats, { assumeEstimated: true });
          onUsage?.({ ...usage });
          ({ text } = described);
          model = connection.model || 'unknown model';
        } catch (error) {
          if (signal?.aborted) return;
          // Sin ninguna descrita, un modelo inalcanzable deja la ejecución tal cual (el servidor prueba el de respaldo).
          if (error?.modelUnavailable === true && counts.described === 0) throw error;
          failInARow(error);
          fail(item, error);
          return;
        }
      }
      if (signal?.aborted) return;
      try {
        await request('zerochat/run/rag/describe', { documentId: item.documentId, imageId: item.imageId, text, model });
        counts[target.known ? 'reused' : 'described'] += 1;
        consecutiveFailures = 0;
      } catch (error) {
        // Lo que no se guarda cuenta como fallo seguido: describir sin poder guardar solo gasta llamadas.
        failInARow(error);
        fail(item, error);
      }
    };

    while (after !== null && !signal?.aborted) {
      const page = await request('zerochat/run/rag/pending', { after });
      if (after === 0) {
        branchImages = page.stats.images;
        total = page.stats.images - page.stats.described;
        onProgress?.(progressText(done, total, counts));
      }
      for (const item of page.items) {
        if (signal?.aborted) break;
        await processItem(item);
        done += 1;
        onProgress?.(progressText(done, total, counts));
      }
      after = page.nextCursor;
    }

    const stopped = signal?.aborted ? ' Stopped before the end.' : '';
    return `Described ${counts.described} of ${total} pending images (${branchImages} in the branch): ` +
      `${counts.reused} reused from identical images, ${counts.skipped} skipped by size or format, ${counts.failed} failed.${stopped}`;
  }

  return { describeBranchImages, MAX_CONSECUTIVE_FAILURES };
}));
