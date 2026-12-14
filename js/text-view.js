/**
 * Visor y editor de texto en nueva pestaña para ZeroChat.
 * ZeroChat - js/text-view.js
 *
 * Construye por DOM y hojas externas (`css/tokens.css`, `css/text-view.css`) una pestaña
 * con ajuste de tamaño de fuente, copiado, descarga opcional y modo edición con detección
 * de conflictos.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(
      require('./utils.js'),
      require('./i18n.js'),
      require('./icons.js')
    );
  } else {
    root.ChatTextView = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons) {
  'use strict';

  const { setTrustedHtml } = Utils;
  const { t } = I18n;

  const TEXT_VIEW_FONT = { min: 10, max: 28, step: 1, initial: 15 };
  const TEXT_VIEW_STYLE_TIMEOUT_MS = 500;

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

  function setTextViewIcon(button, icon) {
    setTrustedHtml(button, Icons.get(icon, { size: 16 }));
  }

  /** Botón de solo icono de la cabecera: el nombre accesible y el tooltip van en `title`. */
  function createTextViewIconButton(doc, id, icon, title) {
    const button = createTextViewButton(doc, id, '', title);
    button.classList.add('text-view-btn-icon');
    setTextViewIcon(button, icon);
    return button;
  }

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
   * Modo edición de la vista de texto: Editar cambia el <pre> por un <textarea>; Guardar llama a `onSave`
   * y Cancelar vuelve al texto guardado. Avisa al cerrar la pestaña o cancelar con cambios sin guardar.
   */
  function createTextEditor(doc, win, { content, actions, load }) {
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
    const editor = onSave ? createTextEditor(doc, win, { content, actions, load }) : null;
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

  return { openTextInNewTab };
});
