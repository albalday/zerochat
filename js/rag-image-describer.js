/**
 * Descripción de las imágenes de una rama de la base de conocimiento del servidor (ChatRagImageDescriber).
 *
 * Lo usa el runner de Node en una ejecución `describeImages`: recorre las imágenes sin descripción de la rama con
 * zerochat/run/rag/* (el servidor solo le deja la de su ejecución), pide al modelo una descripción por imagen con la
 * instrucción de la ejecución, el título del documento y el texto que la rodea, y la guarda. No llama al modelo con las
 * que quedan fuera de los topes de tamaño ni con las idénticas a otra ya descrita (`known`), cuya descripción reutiliza.
 * Lo hecho queda guardado imagen a imagen: otra ejecución sigue con las que falten.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'));
  } else {
    root.ChatRagImageDescriber = factory(root.ChatUtils);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  const { resolveDep, dataUrlByteSize } = Utils;
  const getAPI = () => resolveDep('ChatAPI', './api.js');
  const getMessageTurns = () => resolveDep('ChatMessageTurns', './message-turns.js');

  // Fallos seguidos del modelo tras los que se deja la ejecución: su servidor ha dejado de responder.
  const MAX_CONSECUTIVE_FAILURES = 5;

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
   * es la del modelo (apiUrl, apiType, apiKey, model, temperature, reasoningEffort), `limits` lleva minImageBytes y
   * maxImageBytes opcionales. Informa del avance (`onProgress`), de cada imagen que falla (`onWarning`) y del consumo
   * acumulado (`onUsage`). Devuelve el resumen en texto; lanza si el modelo no responde a la primera o falla
   * MAX_CONSECUTIVE_FAILURES veces seguidas.
   */
  async function describeBranchImages({ request, connection, instruction, limits = {}, signal, onProgress, onWarning, onUsage }) {
    const minBytes = Number.isInteger(limits.minImageBytes) ? limits.minImageBytes : 0;
    const maxBytes = Number.isInteger(limits.maxImageBytes) ? limits.maxImageBytes : Infinity;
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

    /** Describe una imagen o la cuenta como omitida o fallida; solo lanza lo que deja la ejecución. */
    const processItem = async item => {
      let target;
      try {
        target = await request('zerochat/run/rag/image', { documentId: item.documentId, imageId: item.imageId });
      } catch (error) {
        fail(item, error);
        return;
      }
      const size = dataUrlByteSize(target.image?.dataUrl);
      if (size < minBytes || size > maxBytes) {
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
          consecutiveFailures = 0;
        } catch (error) {
          if (signal?.aborted) return;
          // Sin ninguna descrita, un modelo inalcanzable deja la ejecución tal cual (el servidor prueba el de respaldo).
          if (error?.modelUnavailable === true && counts.described === 0) throw error;
          consecutiveFailures += 1;
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            throw new Error(`The model failed ${consecutiveFailures} times in a row: ${error?.message || String(error)}`);
          }
          fail(item, error);
          return;
        }
      }
      if (signal?.aborted) return;
      try {
        await request('zerochat/run/rag/describe', { documentId: item.documentId, imageId: item.imageId, text, model });
        counts[target.known ? 'reused' : 'described'] += 1;
      } catch (error) {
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
      `${counts.reused} reused from identical images, ${counts.skipped} skipped by size, ${counts.failed} failed.${stopped}`;
  }

  return { describeBranchImages, MAX_CONSECUTIVE_FAILURES };
}));
