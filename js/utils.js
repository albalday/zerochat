/**
 * Módulo Universal de Utilidades Compartidas para ZeroChat.
 * ZeroChat - js/utils.js
 *
 * Centraliza funciones utilitarias esenciales (escapeHtml, fetchWithTimeout,
 * serializeContent, clone, createId, copyToClipboard, resolveDep, etc.) para eliminar
 * duplicación en toda la base de código.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory();
  } else {
    root.ChatUtils = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * Escapa caracteres especiales de HTML para prevenir inyecciones XSS.
   * @param {*} str 
   * @returns {string}
   */
  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const hasUrlScheme = url => /^[a-z][a-z0-9+.-]*:/i.test(url);
  const isWindowsDrivePath = url => /^[a-z]:[\\/]/i.test(url);
  const isLocalFileUrl = url => /^file:\/\/\/(?!\/)/i.test(url);

  /**
   * Valida una URL no confiable para un href y la devuelve sin escapar, o '' si no es apta. Quita antes los
   * controles C0 y DEL, que el navegador descarta al leer el esquema (`java\tscript:`, `\x01javascript:`).
   */
  function validateLinkUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    const cleaned = rawUrl.replace(/[\u0000-\u001F\u007F]/g, '').trim();
    if (/^(?:https?:\/\/|mailto:|tel:)/i.test(cleaned)) return cleaned;
    if (isLocalFileUrl(cleaned) || isWindowsDrivePath(cleaned)) return cleaned;
    if (cleaned && !hasUrlScheme(cleaned) && !/^[\\/]{2}/.test(cleaned)) return cleaned;
    return '';
  }

  /**
   * Resuelve el href de un enlace del chat a una ruta relativa dentro de `projectDir`, o null si es un enlace web,
   * un ancla/consulta o una ruta absoluta fuera del proyecto. Acepta rutas relativas, absolutas del proyecto y file:///.
   */
  function resolveProjectLinkPath(href, projectDir) {
    if (!href || typeof href !== 'string' || /^[?#]/.test(href)) return null;
    const raw = href.split(/[?#]/, 1)[0].trim();
    if (!raw || /^[\\/]{2}/.test(raw)) return null;
    const fromFileUrl = isLocalFileUrl(raw);
    if (!fromFileUrl && hasUrlScheme(raw) && !isWindowsDrivePath(raw)) return null;
    let decoded = fromFileUrl ? raw.replace(/^file:\/\//i, '') : raw;
    // Cada secuencia de %XX se decodifica por separado: un % literal en el nombre no impide decodificar el resto.
    decoded = decoded.replace(/(?:%[0-9a-f]{2})+/gi, match => {
      try {
        return decodeURIComponent(match);
      } catch {
        return match;
      }
    });
    if (fromFileUrl && /^\/[a-z]:[\\/]/i.test(decoded)) decoded = decoded.slice(1);
    const normalized = decoded.replace(/\\/g, '/').replace(/\/+/g, '/');
    const isAbsolute = normalized.startsWith('/') || isWindowsDrivePath(normalized);
    let relativePath;
    if (isAbsolute) {
      if (!projectDir || typeof projectDir !== 'string') return null;
      const root = projectDir.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/(?!^)\/+$/, '');
      const prefix = root.endsWith('/') ? root : `${root}/`;
      const matches = isWindowsDrivePath(prefix)
        ? normalized.toLowerCase().startsWith(prefix.toLowerCase())
        : normalized.startsWith(prefix);
      if (!matches) return null;
      relativePath = normalized.slice(prefix.length);
    } else {
      relativePath = normalized;
    }
    relativePath = relativePath.replace(/^(?:\.\/)+/, '');
    if (!relativePath || relativePath.split('/').some(part => !part || part === '.' || part === '..')) return null;
    return relativePath;
  }

  /** Normaliza una URL no confiable para usarla en un atributo href. */
  function sanitizeUrl(rawUrl) {
    const url = validateLinkUrl(rawUrl);
    return url ? escapeHtml(url) : '#';
  }

  const RAG_IMAGE_REF_PATTERN = /^rag-image:\/\/([a-zA-Z0-9_-]+):([a-zA-Z0-9_.-]+)$/i;

  /** Partes de una referencia rag-image://docId:imgId, o null si no lo es. */
  function parseRagImageRef(value) {
    const match = String(value || '').trim().match(RAG_IMAGE_REF_PATTERN);
    return match ? { documentId: match[1], imageId: match[2] } : null;
  }

  /** Tipos MIME de imagen admitidos en el chat (fuente única para sanitizadores y visión). */
  const IMAGE_MIME_TYPES = Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml'
  });

  /** Tipos MIME ráster seguros admitidos para visión y capturas (excluye SVG). */
  const SAFE_IMAGE_MIME_TYPES = Object.freeze(new Set(
    Object.values(IMAGE_MIME_TYPES).filter(mime => mime !== 'image/svg+xml')
  ));

  const IMAGE_MIME_ALIASES = new Map([['image/jpg', IMAGE_MIME_TYPES.jpg]]);

  function normalizeImageMimeType(mimeType) {
    return IMAGE_MIME_ALIASES.get(mimeType) || mimeType;
  }

  const imageMimePattern = [...new Set([...Object.values(IMAGE_MIME_TYPES), ...IMAGE_MIME_ALIASES.keys()])]
    .map(mime => mime.replace(/\+/g, '\\+')).join('|');
  const DATA_IMAGE_URL_SOURCE = `data:(${imageMimePattern});base64,[A-Za-z0-9+/=\\s]+`;
  const DATA_IMAGE_URL_PATTERN = new RegExp(`^${DATA_IMAGE_URL_SOURCE}$`, 'i');

  /** URL de una llamada: los modelos la envían con nombres distintos. */
  function getUrlArg(args) {
    return args?.url || args?.URL || args?.uri || args?.link || args?.href || args?.path || args?.input || '';
  }

  /**
   * URL del backend (zerochat.py o el proxy inverso que lo publica): solo un origen http(s), sin ruta,
   * credenciales ni consulta, porque el cliente añade las rutas y firma la de cada herramienta. Null si no es válida.
   */
  function normalizeBackendUrl(value) {
    if (typeof value !== 'string' || value.length > 2048) return null;
    let url;
    try {
      url = new URL(value.trim());
    } catch (_) {
      return null;
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  }

  /** JSON de un valor con las claves de sus objetos ordenadas: dos valores iguales dan el mismo texto. */
  function canonicalJson(value) {
    const canonicalize = item => {
      if (Array.isArray(item)) return item.map(canonicalize);
      if (item && typeof item === 'object') {
        return Object.keys(item).sort().reduce((result, key) => {
          result[key] = canonicalize(item[key]);
          return result;
        }, {});
      }
      return item;
    };
    return JSON.stringify(canonicalize(value));
  }

  /**
   * Argumentos de una llamada a herramienta como texto canónico: JSON con las claves ordenadas o, si el texto no es
   * JSON, el texto recortado; '' si no hay argumentos.
   */
  function canonicalToolArguments(rawArgs) {
    if (typeof rawArgs === 'string') {
      const trimmed = rawArgs.trim();
      try { return canonicalJson(JSON.parse(trimmed)); } catch (_) { return trimmed; }
    }
    return rawArgs === undefined || rawArgs === null ? '' : canonicalJson(rawArgs);
  }

  /**
   * La decisión de una tarjeta pausada (`{ toolName, args, decision }`) vale solo para la misma llamada:
   * mismo nombre y mismos argumentos, con las claves ordenadas. Al reanudar, el modelo vuelve a generar
   * el paso, y si pide otra cosa se pregunta de nuevo.
   */
  function matchesToolDecision(toolDecision, toolName, args) {
    if (!toolDecision || toolDecision.toolName !== toolName) return false;
    if (!toolDecision.args || typeof toolDecision.args !== 'object') return false;
    return canonicalJson(toolDecision.args) === canonicalJson(args || {});
  }

  /** Ajustes de conexión de la configuración, normalizados: servidor local o remoto, su URL y la clave del proxy. */
  function normalizeConnectionSettings(config) {
    return {
      localBackend: config?.localBackend !== false,
      backendUrl: normalizeBackendUrl(config?.backendUrl) || '',
      useProxy: config?.useProxy === true,
      proxyKey: typeof config?.proxyKey === 'string' ? config.proxyKey.trim() : ''
    };
  }

  // Nombre de los chats sin proyecto: el de la carpeta ~/zerochat/general del servidor en la que trabajan.
  const NO_PROJECT_NAME = 'general';

  /** Nombre de la carpeta de un proyecto ('/home/yo/app/' -> 'app'). */
  function projectName(path) {
    const parts = String(path || '').split(/[\\/]+/).filter(Boolean);
    return parts[parts.length - 1] || String(path || '');
  }

  /** Parámetros del fragmento de arranque (`#clave=valor&...`). */
  function readLaunchFragment(hash) {
    return new URLSearchParams(String(hash || '').replace(/^#/, ''));
  }

  /**
   * Valida una URL no confiable como origen de imagen y la devuelve sin
   * escapar; quien la interpole en HTML debe escaparla en ese punto.
   */
  function sanitizeImageUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (/^https?:\/\/[^\s"'<>]+$/i.test(trimmed)) return trimmed;
    if (DATA_IMAGE_URL_PATTERN.test(trimmed)) return trimmed.replace(/\s+/g, '');
    if (/^blob:[^\s"'<>]+$/i.test(trimmed) || RAG_IMAGE_REF_PATTERN.test(trimmed)) return trimmed;
    return '';
  }

  /** Abre un documento HTML temporal mediante Blob URL en una nueva pestaña aislada. */
  function openHtmlBlobInNewTab(html, revokeDelayMs) {
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);
    setTimeout(() => URL.revokeObjectURL(blobUrl), revokeDelayMs);
    window.open(blobUrl, '_blank', 'noopener,noreferrer');
  }

  /**
   * Abre de forma segura una imagen en una nueva pestaña dentro de un visor HTML aislado.
   * Cargar la imagen mediante un elemento <img> dentro de un documento HTML evita que
   * cabeceras como 'Content-Disposition: attachment' fuercen la descarga del archivo en vez
   * de mostrarlo, y evita el bloqueo de navegación en data URLs (about:blank#blocked).
   */
  function openImageInNewTab(rawUrl, title) {
    const safeUrl = sanitizeImageUrl(rawUrl);
    if (!safeUrl || parseRagImageRef(safeUrl)) return;

    const imgTitle = String(title || '').trim() || 'ZeroChat Image';

    try {
      openHtmlBlobInNewTab(buildImageViewerHtml(safeUrl, imgTitle), 60000);
      return;
    } catch (_) { /* Blob o createObjectURL no disponibles: se abre la URL directamente */ }

    try {
      window.open(safeUrl, '_blank', 'noopener,noreferrer');
    } catch (_) { /* Ventana emergente bloqueada por el navegador */ }
  }

  /** Documento HTML aislado que muestra una imagen a pantalla completa sobre fondo oscuro. */
  function buildImageViewerHtml(safeUrl, imgTitle) {
    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob: http: https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(imgTitle)}</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background-color: #0d1117;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: auto;
    }
    img {
      max-width: 100%;
      max-height: 100vh;
      object-fit: contain;
      box-shadow: 0 4px 24px rgba(0,0,0,0.5);
    }
  </style>
</head>
<body>
  <img src="${escapeHtml(safeUrl)}" alt="${escapeHtml(imgTitle)}">
</body>
</html>`;
  }

  /** Si un lenguaje o extensión (html, htm, svg) se puede previsualizar con openDocumentInNewTab. */
  function isPreviewable(kind) {
    return ['html', 'htm', 'svg'].includes(String(kind || '').trim().toLowerCase());
  }

  /** Descarga `content` (texto, Blob o bytes) como archivo; devuelve false si el navegador no lo permite. */
  function downloadFile(content, filename, mimeType) {
    try {
      const url = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type: mimeType }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      return true;
    } catch (error) {
      console.error('[ChatUtils] Download failed:', error);
      return false;
    }
  }

  // Permisos del documento previsualizado: sin allow-same-origin su origen es opaco, así que sus
  // scripts no leen las cookies (token del servidor local) ni el almacenamiento de ZeroChat.
  const PREVIEW_SANDBOX = 'allow-scripts allow-forms allow-modals allow-popups';

  /**
   * Abre HTML o SVG (generado por el modelo, no confiable) en una nueva pestaña: una página propia
   * con el documento en un iframe aislado (sandbox sin allow-same-origin).
   */
  function openDocumentInNewTab(content) {
    if (!content) return false;
    const viewerHtml = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ZeroChat Preview</title>
  <style>html, body, iframe { margin: 0; width: 100%; height: 100%; border: 0; display: block; }</style>
</head>
<body>
  <iframe sandbox="${PREVIEW_SANDBOX}" srcdoc="${escapeHtml(content)}"></iframe>
</body>
</html>`;
    try {
      openHtmlBlobInNewTab(viewerHtml, 120000);
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * Configura una imagen para que sea accesible como botón y se abra en nueva pestaña
   * mediante clic o pulsando Enter/Espacio.
   */
  function makeImageOpenable(imgElement, urlOrGetter, title) {
    if (!imgElement) return;
    imgElement.tabIndex = 0;
    imgElement.setAttribute('role', 'button');
    if (title) imgElement.title = title;
    const open = () => {
      const url = typeof urlOrGetter === 'function' ? urlOrGetter() : urlOrGetter;
      // No abrir marcadores SVG de carga ni referencias rag-image:// sin resolver.
      if (url && !/^data:image\/svg\+xml/i.test(url) && !parseRagImageRef(url)) {
        openImageInNewTab(url, imgElement.alt || title);
      }
    };
    imgElement.addEventListener('click', open);
    imgElement.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open();
      }
    });
  }

  /** Codifica bytes en base64 sin desbordar la pila con documentos grandes. */
  function bytesToBase64(uint8Array) {
    if (!uint8Array || uint8Array.length === 0) return '';
    if (typeof Buffer !== 'undefined') return Buffer.from(uint8Array).toString('base64');
    let binary = '';
    const len = uint8Array.byteLength;
    const chunkSize = 0x8000;
    for (let i = 0; i < len; i += chunkSize) {
      binary += String.fromCharCode.apply(null, uint8Array.subarray(i, Math.min(i + chunkSize, len)));
    }
    return btoa(binary);
  }

  /** Decodifica un data URL (o base64 puro) a Uint8Array. */
  function dataUrlToBytes(dataUrl) {
    const commaIdx = dataUrl.indexOf(',');
    const b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  /**
   * Recodifica una imagen en JPEG RGB con el decodificador del navegador. Las zonas transparentes
   * se pintan sobre blanco, porque JPEG no tiene canal alfa y quedarían negras.
   * @param {Blob} blob - Imagen en un formato que el navegador sabe decodificar.
   * @returns {Promise<Uint8Array>} Bytes del JPEG.
   */
  async function encodeImageAsJpeg(blob) {
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0);
      const jpeg = await new Promise((resolve, reject) => {
        canvas.toBlob(result => (result ? resolve(result) : reject(new Error('The image could not be encoded as JPEG.'))), 'image/jpeg', 0.85);
      });
      return new Uint8Array(await jpeg.arrayBuffer());
    } finally {
      bitmap.close();
    }
  }

  /** Formatos que llama.cpp (stb_image) no decodifica y se envían recodificados en JPEG. */
  const needsJpegForVision = mimeType => mimeType === 'image/webp';

  /**
   * Imagen lista para un modelo de visión: WebP pasa a JPEG; el resto de formatos ráster se envía
   * tal cual.
   * @param {Uint8Array} bytes
   * @param {string} mimeType
   * @returns {Promise<{bytes: Uint8Array, mimeType: string, dataUrl: string}>}
   */
  async function toVisionImage(bytes, mimeType) {
    const output = needsJpegForVision(mimeType)
      ? { bytes: await encodeImageAsJpeg(new Blob([bytes], { type: mimeType })), mimeType: 'image/jpeg' }
      : { bytes, mimeType };
    return { ...output, dataUrl: `data:${output.mimeType};base64,${bytesToBase64(output.bytes)}` };
  }

  /** Bytes de la imagen de un data URL en base64, sin decodificarla. */
  function dataUrlByteSize(dataUrl) {
    const comma = String(dataUrl || '').indexOf(',');
    if (comma < 0) return 0;
    const b64 = dataUrl.slice(comma + 1).replace(/\s+/g, '');
    const padding = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
    return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
  }

  /**
   * Igual que toVisionImage para las imágenes extraídas de un documento (`{ mimeType, dataUrl, label… }`):
   * devuelve el mismo objeto si no hay que convertirla.
   */
  async function toVisionImageRecord(image) {
    if (!needsJpegForVision(image.mimeType)) return image;
    const bytes = dataUrlToBytes(image.dataUrl);
    try {
      const { mimeType, dataUrl } = await toVisionImage(bytes, image.mimeType);
      return { ...image, mimeType, dataUrl };
    } catch (error) {
      throw new Error(`The image "${image.label}" could not be decoded.`, { cause: error });
    }
  }

  /**
   * Asigna contenido no confiable como texto, sin interpretarlo como HTML.
   * @param {Element|Object|null|undefined} element
   * @param {*} value
   * @returns {Element|Object|null|undefined}
   */
  function setText(element, value) {
    if (element) element.textContent = value === null || value === undefined ? '' : String(value);
    return element;
  }

  // Temporizador de ocultación de cada aviso, para que uno nuevo no lo oculte el anterior.
  const statusTimers = new WeakMap();

  /** Muestra un aviso de estado (`server-query-status`) en el elemento y lo oculta a los 4 s. */
  function showTimedStatus(element, message, type = 'success') {
    clearTimeout(statusTimers.get(element));
    element.hidden = false;
    element.className = `server-query-status status-${type}`;
    element.textContent = message;
    statusTimers.set(element, setTimeout(() => { element.hidden = true; }, 4000));
  }

  /**
   * Listeners de un montaje que se retiran juntos: `listen(target, type, handler)` enlaza uno,
   * `onDispose(cleanup)` añade otra limpieza (temporizadores) y `dispose()` lo retira todo y deja
   * el grupo listo para el siguiente montaje.
   */
  function createListenerGroup() {
    let controller = new AbortController();
    return {
      listen(target, type, handler, options) {
        target.addEventListener(type, handler, { ...options, signal: controller.signal });
      },
      onDispose(cleanup) {
        controller.signal.addEventListener('abort', cleanup, { once: true });
      },
      dispose() {
        controller.abort();
        controller = new AbortController();
      }
    };
  }

  /**
   * Inserta HTML generado exclusivamente por código propio (por ejemplo SVGs).
   * Nunca debe recibir datos de red, proveedores, herramientas o usuarios.
   * @param {Element|Object|null|undefined} element
   * @param {string} html
   * @returns {Element|Object|null|undefined}
   */
  function setTrustedHtml(element, html) {
    if (element) element.innerHTML = html || '';
    return element;
  }

  /**
   * Realiza una petición fetch con timeout configurable (0: sin plazo). Si options.signal
   * existe, la petición se cancela con la primera de las dos señales.
   * @param {string|Request} resource
   * @param {Object} [options={}]
   * @param {number} [timeoutMs=8000]
   * @returns {Promise<Response>}
   */
  async function fetchWithTimeout(resource, options = {}, timeoutMs = 8000) {
    if (!(timeoutMs > 0)) return fetch(resource, options);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    try {
      return await fetch(resource, { ...options, signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Resuelve tras `ms` milisegundos, o antes si se aborta `signal`. */
  function delay(ms, signal = null) {
    if (signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Serializa el contenido de un mensaje para la API: el texto se conserva y el resto pasa a JSON.
   * @param {*} content
   * @returns {string}
   */
  function serializeContent(content) {
    if (typeof content === 'string') return content;
    if (content === undefined) return '';
    if (typeof content === 'object') return JSON.stringify(content);
    return String(content);
  }

  /**
   * Clona profundamente estructuras de datos JSON serializables.
   * @template T
   * @param {T} value 
   * @returns {T}
   */
  function clone(value) {
    if (value === undefined || value === null) return value;
    try {
      return structuredClone(value);
    } catch (_) {
      // Las funciones no se pueden clonar: la copia JSON las omite.
      return JSON.parse(JSON.stringify(value));
    }
  }

  /**
   * Identificador único con prefijo opcional (`session_…`, `msg_usr_…`).
   * @param {string} [prefix]
   * @returns {string}
   */
  function createId(prefix = '') {
    return prefix ? `${prefix}_${crypto.randomUUID()}` : crypto.randomUUID();
  }

  const copyFeedbackState = new WeakMap();

  /**
   * Copia texto al portapapeles y, si se indica un botón, muestra `feedbackHtml` en él durante
   * dos segundos con la clase `copied`. Devuelve si se pudo copiar.
   * @param {string} text
   * @param {Element} [button]
   * @param {string} [feedbackHtml]
   * @returns {Promise<boolean>}
   */
  async function copyToClipboard(text, button = null, feedbackHtml = '') {
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      console.warn('[ChatUtils] Clipboard write failed:', error);
      return false;
    }
    if (button) {
      const state = copyFeedbackState.get(button) || { originalHtml: button.innerHTML, timer: null };
      clearTimeout(state.timer);
      setTrustedHtml(button, feedbackHtml);
      button.classList.add('copied');
      state.timer = setTimeout(() => {
        setTrustedHtml(button, state.originalHtml);
        button.classList.remove('copied');
        copyFeedbackState.delete(button);
      }, 2000);
      copyFeedbackState.set(button, state);
    }
    return true;
  }

  /**
   * Formatea un tamaño en bytes con la unidad adecuada (ej: 1536 -> "1.5 KB").
   * @param {number} bytes
   * @returns {string}
   */
  function formatBytes(bytes) {
    let value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    const units = ['KB', 'MB', 'GB'];
    let index = -1;
    while (value >= 1024 && index < units.length - 1) {
      value /= 1024;
      index++;
    }
    return `${parseFloat(value.toFixed(1))} ${units[index]}`;
  }

  /**
   * Formatea recuentos compactos de tokens (ej: 850, 12.5k, 128k, 1.2M).
   * @param {number} num
   * @returns {string}
   */
  function formatTokenCount(num) {
    const val = Number(num);
    if (!Number.isFinite(val) || val <= 0) return '0';
    if (val >= 1000000) return `${(val / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
    if (val >= 1000) return `${(val / 1000).toFixed(1).replace(/\.0$/, '')}k`;
    return String(Math.round(val));
  }

  /** Formatea un recuento anteponiendo `~` cuando es estimado. */
  function formatEstimatedCount(count, estimated, formatter = formatTokenCount) {
    return `${estimated ? '~' : ''}${formatter(count)}`;
  }

  /** Formatea una duración en segundos (ej: 4.5 s, 42 s, 6:05, 1:02:15). */
  function formatDuration(seconds) {
    const total = Math.max(0, Number(seconds) || 0);
    if (total < 60) return `${total < 10 ? total.toFixed(1) : Math.floor(total)} s`;
    const whole = Math.floor(total);
    const h = Math.floor(whole / 3600);
    const m = Math.floor((whole % 3600) / 60);
    const s = String(whole % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  /**
   * Resuelve un módulo en tiempo de llamada: el global del navegador o, en Node.js, require().
   * Si no existe, el error se propaga: ningún módulo de ZeroChat es opcional.
   * @param {string} globalName - Nombre en globalThis.
   * @param {string} modulePath - Ruta para require() en Node.js, relativa a js/.
   * @returns {*}
   */
  function resolveDep(globalName, modulePath) {
    if (globalThis[globalName]) return globalThis[globalName];
    if (typeof module === 'object' && module.exports) return require(modulePath);
    throw new Error(`Missing module ${globalName}`);
  }

  const api = {
    escapeHtml,
    sanitizeUrl,
    validateLinkUrl,
    resolveProjectLinkPath,
    sanitizeImageUrl,
    IMAGE_MIME_TYPES,
    SAFE_IMAGE_MIME_TYPES,
    DATA_IMAGE_URL_SOURCE,
    normalizeImageMimeType,
    getUrlArg,
    readLaunchFragment,
    projectName,
    NO_PROJECT_NAME,
    normalizeBackendUrl,
    normalizeConnectionSettings,
    canonicalJson,
    canonicalToolArguments,
    matchesToolDecision,
    openImageInNewTab,
    isPreviewable,
    openDocumentInNewTab,
    downloadFile,
    makeImageOpenable,
    parseRagImageRef,
    setText,
    setTrustedHtml,
    showTimedStatus,
    createListenerGroup,
    fetchWithTimeout,
    delay,
    serializeContent,
    clone,
    createId,
    copyToClipboard,
    formatBytes,
    formatTokenCount,
    formatEstimatedCount,
    formatDuration,
    bytesToBase64,
    dataUrlToBytes,
    encodeImageAsJpeg,
    toVisionImage,
    toVisionImageRecord,
    dataUrlByteSize,
    resolveDep
  };

  return api;
});
