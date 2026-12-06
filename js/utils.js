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

  /**
   * Valida una URL no confiable para un href y la devuelve sin escapar, o '' si no es apta. Quita antes los
   * controles C0 y DEL, que el navegador descarta al leer el esquema (`java\tscript:`, `\x01javascript:`).
   */
  function validateLinkUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    const cleaned = rawUrl.replace(/[\u0000-\u001F\u007F]/g, '').trim();
    if (/^(?:https?:\/\/|mailto:|tel:)/i.test(cleaned)) return cleaned;
    if (cleaned && !/^[a-z][a-z0-9+.-]*:/i.test(cleaned) && !/^[\\/]{2}/.test(cleaned)) return cleaned;
    return '';
  }

  /** Normaliza una URL no confiable para usarla en un atributo href. */
  function sanitizeUrl(rawUrl) {
    const url = validateLinkUrl(rawUrl);
    return url ? escapeHtml(url) : '#';
  }

  /**
   * Valida una URL no confiable como origen de imagen y la devuelve sin
   * escapar; quien la interpole en HTML debe escaparla en ese punto.
   */
  /** Partes de una referencia rag-image://docId:imgId, o null si no lo es. */
  function parseRagImageRef(value) {
    const match = String(value || '').trim().match(/^rag-image:\/\/([^:\s]+):([^\s:]+)$/i);
    return match ? { documentId: match[1], imageId: match[2] } : null;
  }

  /** Tipos MIME de imagen admitidos en el chat. */
  const IMAGE_MIME_TYPES = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml'
  };

  /** Tipos MIME de imagen ráster seguros admitidos para visión y capturas. */
  const SAFE_IMAGE_MIME_TYPES = Object.freeze(new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif'
  ]));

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

  /** Nombre de la carpeta de un proyecto ('/home/yo/app/' -> 'app'). */
  // Nombre de los chats sin proyecto: el de la carpeta ~/zerochat/general del servidor en la que trabajan.
  const NO_PROJECT_NAME = 'general';

  /** Clave de entorno guardado de un proyecto: la carpeta, o NO_PROJECT_NAME para los chats sin proyecto. */
  function projectEnvironmentKey(projectKey) {
    return String(projectKey || '').trim() || NO_PROJECT_NAME;
  }

  /** Une a la carpeta `base` del servidor la ruta relativa `relativePath`, con el separador de `base`. */
  function joinPath(base, relativePath) {
    const text = String(base || '');
    const separator = text.includes('\\') && !text.includes('/') ? '\\' : '/';
    const trimmed = text.replace(/[\\/]+$/, '');
    return `${trimmed}${separator}${relativePath.split('/').join(separator)}`;
  }

  function projectName(path) {
    const parts = String(path || '').split(/[\\/]+/).filter(Boolean);
    return parts[parts.length - 1] || String(path || '');
  }

  /** Parámetros del fragmento de arranque (`#clave=valor&...`). */
  function readLaunchFragment(hash) {
    return new URLSearchParams(String(hash || '').replace(/^#/, ''));
  }

  function sanitizeImageUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (/^https?:\/\/[^\s"'<>]+$/i.test(trimmed)) return trimmed;
    if (/^data:image\/(?:png|jpeg|jpg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=\s.]+$/i.test(trimmed)) return trimmed.replace(/\s+/g, '');
    if (/^blob:[^\s"'<>]+$/i.test(trimmed) || /^rag-image:\/\/[a-zA-Z0-9_-]+:[a-zA-Z0-9_.-]+$/i.test(trimmed)) return trimmed;
    return '';
  }

  /**
   * Abre de forma segura una imagen en una nueva pestaña dentro de un visor HTML aislado.
   * Cargar la imagen mediante un elemento <img> dentro de un documento HTML evita que
   * cabeceras como 'Content-Disposition: attachment' fuercen la descarga del archivo en vez
   * de mostrarlo, y evita el bloqueo de navegación en data URLs (about:blank#blocked).
   */
  function openImageInNewTab(rawUrl, title) {
    const safeUrl = sanitizeImageUrl(rawUrl);
    if (!safeUrl || safeUrl.startsWith('rag-image://')) return;

    const imgTitle = String(title || '').trim() || 'ZeroChat Image';

    try {
      const viewerHtml = `<!DOCTYPE html>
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

      const blob = new Blob([viewerHtml], { type: 'text/html;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      window.open(blobUrl, '_blank', 'noopener,noreferrer');
      return;
    } catch (_) { /* Fallback a apertura directa si Blob o createObjectURL fallan */ }

    try {
      window.open(safeUrl, '_blank', 'noopener,noreferrer');
    } catch (_) { /* Ventana emergente bloqueada por el navegador */ }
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

  const TEXT_VIEW_FONT = { min: 10, max: 28, step: 1, initial: 15 };

  function createTextViewButton(doc, id, label, title = label) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.id = id;
    button.className = 'text-view-btn';
    button.textContent = label;
    if (title) {
      button.title = title;
      button.setAttribute('aria-label', title);
    }
    return button;
  }

  /** Botón de solo icono de la cabecera: el nombre accesible y el tooltip van en `title`. */
  function createTextViewIconButton(doc, id, icon, title) {
    const button = createTextViewButton(doc, id, '', title);
    button.classList.add('text-view-btn-icon');
    setTextViewIcon(button, icon);
    return button;
  }

  function setTextViewIcon(button, icon) {
    setTrustedHtml(button, resolveDep('ChatIcons', './icons.js').get(icon, { size: 16 }));
  }

  const TEXT_VIEW_STYLE_TIMEOUT_MS = 500;

  /** Oculta el cuerpo hasta que carguen las hojas externas (o venza el margen) para evitar el parpadeo sin estilo. */
  function revealWhenStylesLoaded(doc, win, links) {
    doc.body.hidden = true;
    let pending = links.length;
    let done = false;
    const reveal = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!win.closed) doc.body.hidden = false;
    };
    const timer = setTimeout(reveal, TEXT_VIEW_STYLE_TIMEOUT_MS);
    const step = () => {
      if (--pending <= 0) reveal();
    };
    for (const link of links) {
      if (link.sheet) {
        step();
        continue;
      }
      link.addEventListener('load', step, { once: true });
      link.addEventListener('error', step, { once: true });
    }
  }

  /**
   * Abre una pestaña al pulsar, para que el navegador no la bloquee como ventana emergente, con una
   * vista de texto (cabecera con tamaño de letra ajustable, copiar y descarga opcional) y lo que
   * devuelva `load`. Se construye por DOM y hojas externas para cumplir la CSP sin inline.
   * Si `load` devuelve null, la pestaña se cierra sin más; si falla, se cierra y el error sigue.
   * Con `onSave(text)` ofrece editar: guarda con él y, si rechaza, muestra su mensaje y sigue editando;
   * si el error trae `conflict`, ofrece recargar con `load` descartando lo editado.
   */
  async function openTextInNewTab(load, { title = '', loading = '', onDownload = null, onSave = null } = {}) {
    const win = window.open('', '_blank');
    if (!win) return false;
    const { t } = resolveDep('ChatI18n', './i18n.js');
    const doc = win.document;
    const rootTheme = document.documentElement.getAttribute('data-theme');
    if (rootTheme) doc.documentElement.setAttribute('data-theme', rootTheme);
    if (document.documentElement.lang) doc.documentElement.lang = document.documentElement.lang;

    const metaCharset = doc.createElement('meta');
    metaCharset.setAttribute('charset', 'utf-8');
    const metaViewport = doc.createElement('meta');
    metaViewport.name = 'viewport';
    metaViewport.content = 'width=device-width, initial-scale=1';
    const titleEl = doc.createElement('title');
    titleEl.textContent = title;
    const tokensLink = doc.createElement('link');
    tokensLink.rel = 'stylesheet';
    tokensLink.href = new URL('css/tokens.css', location.href).href;
    const viewLink = doc.createElement('link');
    viewLink.rel = 'stylesheet';
    viewLink.href = new URL('css/text-view.css', location.href).href;
    doc.head.append(metaCharset, metaViewport, titleEl, tokensLink, viewLink);

    doc.body.className = 'text-view-page';
    revealWhenStylesLoaded(doc, win, [tokensLink, viewLink]);
    const header = doc.createElement('header');
    header.className = 'text-view-header';
    const heading = doc.createElement('h1');
    heading.className = 'text-view-title';
    heading.textContent = title;
    heading.title = title;

    const actions = doc.createElement('div');
    actions.className = 'text-view-actions';
    const decreaseBtn = createTextViewButton(doc, 'tv-font-decrease', 'A−', t('text_view_font_decrease'));
    const increaseBtn = createTextViewButton(doc, 'tv-font-increase', 'A+', t('text_view_font_increase'));
    const copyLabel = t('text_view_copy');
    const copyBtn = createTextViewIconButton(doc, 'tv-copy', 'copy', copyLabel);
    copyBtn.disabled = true;
    actions.append(decreaseBtn, increaseBtn, copyBtn);

    const downloadBtn = onDownload ? createTextViewIconButton(doc, 'tv-download', 'download', t('text_view_download')) : null;
    if (downloadBtn) {
      downloadBtn.disabled = true;
      actions.append(downloadBtn);
    }

    const content = doc.createElement('pre');
    content.id = 'tv-content';
    content.className = 'text-view-content';
    content.textContent = loading;
    const editor = onSave ? createTextEditor(doc, win, t, { content, actions, load }) : null;
    header.append(heading, ...(editor ? [editor.status] : []), actions);
    doc.body.append(header, content, ...(editor ? [editor.textarea] : []));

    let fontSize = TEXT_VIEW_FONT.initial;
    const applyFontSize = next => {
      fontSize = Math.min(TEXT_VIEW_FONT.max, Math.max(TEXT_VIEW_FONT.min, next));
      content.style.fontSize = `${fontSize}px`;
      if (editor) editor.textarea.style.fontSize = `${fontSize}px`;
      decreaseBtn.disabled = fontSize <= TEXT_VIEW_FONT.min;
      increaseBtn.disabled = fontSize >= TEXT_VIEW_FONT.max;
    };
    applyFontSize(fontSize);

    decreaseBtn.addEventListener('click', () => applyFontSize(fontSize - TEXT_VIEW_FONT.step));
    increaseBtn.addEventListener('click', () => applyFontSize(fontSize + TEXT_VIEW_FONT.step));

    let copyTimer = null;
    copyBtn.addEventListener('click', () => {
      const clipboard = win.navigator?.clipboard || navigator.clipboard;
      if (!clipboard?.writeText) return;
      clipboard.writeText(editor?.editing() ? editor.textarea.value : content.textContent).then(() => {
        setTextViewIcon(copyBtn, 'check');
        copyBtn.title = t('text_view_copied');
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
          if (win.closed) return;
          setTextViewIcon(copyBtn, 'copy');
          copyBtn.title = copyLabel;
        }, 1500);
      }, () => { /* Clipboard access denied */ });
    });

    if (downloadBtn) {
      downloadBtn.addEventListener('click', () => {
        Promise.resolve(onDownload()).catch(() => { /* Caller reports download error */ });
      });
    }
    editor?.bind(onSave);

    try {
      const text = await load();
      if (text === null || win.closed) {
        if (!win.closed) win.close();
        return false;
      }
      content.textContent = text;
      copyBtn.disabled = false;
      if (downloadBtn) downloadBtn.disabled = false;
      if (editor) editor.ready();
      return true;
    } catch (error) {
      if (!win.closed) win.close();
      throw error;
    }
  }

  /**
   * Modo edición de la vista de texto: Editar cambia el <pre> por un <textarea>; Guardar llama a `onSave`
   * y Cancelar vuelve al texto guardado. Avisa al cerrar la pestaña o cancelar con cambios sin guardar.
   */
  function createTextEditor(doc, win, t, { content, actions, load }) {
    const status = doc.createElement('span');
    status.className = 'text-view-status';
    status.setAttribute('role', 'status');
    status.hidden = true;
    const textarea = doc.createElement('textarea');
    textarea.className = 'text-view-content text-view-editor';
    textarea.spellcheck = false;
    textarea.hidden = true;
    textarea.setAttribute('aria-label', t('text_view_edit'));
    const editBtn = createTextViewIconButton(doc, 'tv-edit', 'edit', t('text_view_edit'));
    const saveBtn = createTextViewButton(doc, 'tv-save', t('btn_save_short'));
    const cancelBtn = createTextViewButton(doc, 'tv-cancel', t('btn_cancel'));
    const reloadBtn = createTextViewButton(doc, 'tv-reload', t('text_view_reload'));
    editBtn.disabled = true;
    saveBtn.hidden = true;
    cancelBtn.hidden = true;
    reloadBtn.hidden = true;
    actions.append(editBtn, saveBtn, cancelBtn, reloadBtn);

    let editing = false;
    let saving = false;
    // El textarea entrega los saltos de línea como LF: un fichero CRLF sin tocar no cuenta como cambiado.
    const dirty = () => editing && textarea.value !== content.textContent.replace(/\r\n?/g, '\n');
    const setStatus = (text, isError = false) => {
      status.textContent = text;
      status.classList.toggle('text-view-status-error', isError);
      status.hidden = !text;
    };
    const setEditing = next => {
      editing = next;
      content.hidden = next;
      textarea.hidden = !next;
      editBtn.hidden = next;
      saveBtn.hidden = !next;
      cancelBtn.hidden = !next;
      reloadBtn.hidden = true;
      doc.body.classList.toggle('text-view-editing', next);
      if (next) {
        textarea.value = content.textContent;
        // Al asignar el valor el cursor queda al final: se edita desde el principio, como se estaba leyendo.
        textarea.setSelectionRange(0, 0);
        textarea.focus();
        textarea.scrollTop = 0;
      }
    };
    const confirmDiscard = () => !dirty() || win.confirm(t('text_view_discard_confirm'));

    win.addEventListener('beforeunload', event => {
      if (!dirty()) return;
      event.preventDefault();
      event.returnValue = '';
    });

    return {
      status,
      textarea,
      editing: () => editing,
      ready: () => { editBtn.disabled = false; },
      bind(onSave) {
        editBtn.addEventListener('click', () => {
          setStatus('');
          setEditing(true);
        });
        cancelBtn.addEventListener('click', () => {
          if (!confirmDiscard()) return;
          setStatus('');
          setEditing(false);
        });
        saveBtn.addEventListener('click', async () => {
          if (saving) return;
          saving = true;
          saveBtn.disabled = true;
          setStatus(t('text_view_saving'));
          try {
            const text = textarea.value;
            await onSave(text);
            if (win.closed) return;
            content.textContent = text;
            setEditing(false);
            setStatus(t('text_view_saved'));
          } catch (error) {
            if (win.closed) return;
            setStatus(error?.message || String(error), true);
            reloadBtn.hidden = !error?.conflict;
          } finally {
            saving = false;
            saveBtn.disabled = false;
          }
        });
        reloadBtn.addEventListener('click', async () => {
          if (!confirmDiscard()) return;
          try {
            const text = await load();
            if (win.closed) return;
            if (text === null) {
              win.close();
              return;
            }
            content.textContent = text;
            setStatus('');
            setEditing(false);
          } catch (error) {
            if (!win.closed) setStatus(error?.message || String(error), true);
          }
        });
      }
    };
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
      const blob = new Blob([viewerHtml], { type: 'text/html;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 120000);
      window.open(blobUrl, '_blank', 'noopener,noreferrer');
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
      if (url && !url.startsWith('data:image/svg+xml') && !url.startsWith('rag-image://')) {
        api.openImageInNewTab(url, imgElement.alt || title);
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

  /**
   * Asigna contenido no confiable como texto, sin interpretarlo como HTML.
   * @param {Element|Object|null|undefined} element
   * @param {*} value
   * @returns {Element|Object|null|undefined}
   */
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

  /**
   * Igual que toVisionImage para las imágenes extraídas de un documento (`{ mimeType, dataUrl, label… }`):
   * devuelve el mismo objeto si no hay que convertirla.
   */
  /** Bytes de la imagen de un data URL en base64, sin decodificarla. */
  function dataUrlByteSize(dataUrl) {
    const comma = String(dataUrl || '').indexOf(',');
    if (comma < 0) return 0;
    const b64 = dataUrl.slice(comma + 1).replace(/\s+/g, '');
    const padding = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
    return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
  }

  async function toVisionImageRecord(image) {
    if (!needsJpegForVision(image.mimeType)) return image;
    const binary = atob(image.dataUrl.slice(image.dataUrl.indexOf(',') + 1));
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    try {
      const { mimeType, dataUrl } = await toVisionImage(bytes, image.mimeType);
      return { ...image, mimeType, dataUrl };
    } catch (error) {
      throw new Error(`The image "${image.label}" could not be decoded.`, { cause: error });
    }
  }

  function setText(element, value) {
    if (element) element.textContent = value === null || value === undefined ? '' : String(value);
    return element;
  }

  /**
   * Elimina el contenido de un contenedor sin analizar HTML.
   * @param {Element} element
   * @returns {Element}
   */
  function clearElement(element) {
    element.replaceChildren();
    return element;
  }

  /**
   * Añade un elemento cuyo contenido se asigna siempre mediante textContent.
   * @param {Element} parent
   * @param {string} tagName
   * @param {*} value
   * @param {{ className?: string }} [options]
   * @returns {Element}
   */
  function appendTextElement(parent, tagName, value, options = {}) {
    const element = parent.ownerDocument.createElement(tagName);
    if (options.className) element.className = options.className;
    setText(element, value);
    parent.appendChild(element);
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
      listen(target, type, handler) {
        target.addEventListener(type, handler, { signal: controller.signal });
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
    const controller = new AbortController();
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    try {
      return await fetch(resource, { ...options, signal });
    } finally {
      clearTimeout(timer);
    }
  }

  // Long-poll con el servidor local: lo que el servidor retiene cada petición, margen de red sobre esa
  // espera y por debajo de qué duración una respuesta sin cambios no ha esperado nada en el servidor.
  const LONG_POLL_WAIT_MS = 25000;
  const LONG_POLL_MARGIN_MS = 5000;
  const LONG_POLL_FAST_MS = 500;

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
   * Repite `poll()` hasta que se aborte `signal` o devuelva `{ stop: true }`. Cada vuelta es una petición
   * que el servidor retiene hasta que algo cambia o vence su espera: si vuelve enseguida sin cambios
   * (`changed` falso) o falla, espera `idleDelayMs` antes de la siguiente para no girar en vacío. Un fallo
   * con `signal` abortada termina el bucle; los demás se pasan a `onError`, que devuelve true para parar.
   */
  async function runLongPoll({ signal, poll, idleDelayMs, onError = null }) {
    while (!signal.aborted) {
      const startedAt = Date.now();
      let outcome = null;
      try {
        outcome = await poll();
      } catch (error) {
        if (signal.aborted) return;
        if (onError && await onError(error)) return;
      }
      if (signal.aborted || outcome?.stop) return;
      if (!outcome?.changed && Date.now() - startedAt < LONG_POLL_FAST_MS) await delay(idleDelayMs, signal);
    }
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
      clearTimeout(button._copyFeedbackTimer);
      if (button._copyOriginalHtml === undefined) button._copyOriginalHtml = button.innerHTML;
      button.innerHTML = feedbackHtml;
      button.classList.add('copied');
      button._copyFeedbackTimer = setTimeout(() => {
        button.innerHTML = button._copyOriginalHtml;
        button._copyOriginalHtml = undefined;
        button.classList.remove('copied');
      }, 2000);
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
   * Formatea números de forma compacta (ej: 1500 -> 1.5k).
   * @param {number} val 
   * @returns {string|number}
   */
  function formatShortValue(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return '0';
    return num >= 1000 ? (num / 1000).toFixed(1) + 'k' : num;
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
    sanitizeImageUrl,
    IMAGE_MIME_TYPES,
    SAFE_IMAGE_MIME_TYPES,
    readLaunchFragment,
    projectName,
    joinPath,
    NO_PROJECT_NAME,
    projectEnvironmentKey,
    normalizeBackendUrl,
    normalizeConnectionSettings,
    canonicalJson,
    canonicalToolArguments,
    matchesToolDecision,
    openImageInNewTab,
    isPreviewable,
    openDocumentInNewTab,
    openTextInNewTab,
    downloadFile,
    makeImageOpenable,
    parseRagImageRef,
    setText,
    clearElement,
    appendTextElement,
    setTrustedHtml,
    showTimedStatus,
    createListenerGroup,
    fetchWithTimeout,
    LONG_POLL_WAIT_MS,
    LONG_POLL_MARGIN_MS,
    delay,
    runLongPoll,
    serializeContent,
    clone,
    createId,
    copyToClipboard,
    formatShortValue,
    formatBytes,
    formatTokenCount,
    formatEstimatedCount,
    formatDuration,
    bytesToBase64,
    encodeImageAsJpeg,
    toVisionImage,
    toVisionImageRecord,
    dataUrlByteSize,
    resolveDep
  };

  return api;
});
