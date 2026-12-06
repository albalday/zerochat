/**
 * Visor de diferencias en pestaña nueva: pinta el diff unificado que devuelve zerochat/diff/open
 * con la cabecera de la vista de texto (css/text-view.css) y sus filas en css/diff-view.css.
 * Se construye por DOM y hojas externas para cumplir la CSP sin inline.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') module.exports = factory(require('./i18n.js'));
  else root.ChatDiffView = factory(root.ChatI18n);
}(typeof self !== 'undefined' ? self : this, function (I18n) {
  'use strict';

  const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

  /**
   * Filas del diff unificado ({ type: hunk|meta|add|del|ctx, oldNum, newNum, sign, text }) con los números
   * de línea de cada lado y el recuento de líneas añadidas y borradas. Antes del primer hunk todo es cabecera.
   */
  function parseUnifiedDiff(diffText) {
    const rows = [];
    let oldNum = 0;
    let newNum = 0;
    let inHunk = false;
    let additions = 0;
    let deletions = 0;
    const lines = String(diffText || '').split('\n');
    if (lines.at(-1) === '') lines.pop();
    for (const line of lines) {
      const hunk = HUNK_HEADER.exec(line);
      if (hunk) {
        oldNum = Number(hunk[1]);
        newNum = Number(hunk[2]);
        inHunk = true;
        rows.push({ type: 'hunk', oldNum: '', newNum: '', sign: '@', text: line });
      } else if (inHunk && line.startsWith('+')) {
        additions += 1;
        rows.push({ type: 'add', oldNum: '', newNum: newNum++, sign: '+', text: line.slice(1) });
      } else if (inHunk && line.startsWith('-')) {
        deletions += 1;
        rows.push({ type: 'del', oldNum: oldNum++, newNum: '', sign: '-', text: line.slice(1) });
      } else if (inHunk && line.startsWith(' ')) {
        rows.push({ type: 'ctx', oldNum: oldNum++, newNum: newNum++, sign: ' ', text: line.slice(1) });
      } else {
        rows.push({ type: 'meta', oldNum: '', newNum: '', sign: ' ', text: line });
      }
    }
    return { rows, additions, deletions };
  }

  function element(doc, tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  /** Abre en una pestaña el resultado con diff de zerochat/diff/open; devuelve false si el navegador la bloquea. */
  function openDiffInNewTab(result) {
    const win = window.open('', '_blank');
    if (!win) return false;
    const { t } = I18n;
    const doc = win.document;
    const rootTheme = document.documentElement.getAttribute('data-theme');
    if (rootTheme) doc.documentElement.setAttribute('data-theme', rootTheme);
    if (document.documentElement.lang) doc.documentElement.lang = document.documentElement.lang;

    const fileName = result.fileName || 'diff';
    const meta = element(doc, 'meta');
    meta.setAttribute('charset', 'utf-8');
    const stylesheets = ['css/tokens.css', 'css/text-view.css', 'css/diff-view.css'].map(href => {
      const link = element(doc, 'link');
      link.rel = 'stylesheet';
      link.href = new URL(href, location.href).href;
      return link;
    });
    doc.head.append(meta, element(doc, 'title', '', `Diff: ${fileName}`), ...stylesheets);

    doc.body.className = 'text-view-page';
    const header = element(doc, 'header', 'text-view-header');
    const heading = element(doc, 'h1', 'text-view-title', fileName);
    heading.title = result.relPath || fileName;
    const actions = element(doc, 'div', 'text-view-actions');
    const { rows, additions, deletions } = parseUnifiedDiff(result.diff);
    const modeLabel = result.mode === 'commit' && result.commit
      ? t('diff_view_mode_commit', { commit: String(result.commit).slice(0, 7) })
      : t('diff_view_mode_working_tree');
    actions.append(
      element(doc, 'span', 'diff-view-badge', modeLabel),
      element(doc, 'span', 'diff-view-stat diff-view-stat-add', `+${additions}`),
      element(doc, 'span', 'diff-view-stat diff-view-stat-del', `-${deletions}`)
    );
    if (typeof result.fullFile === 'string') {
      const fullButton = element(doc, 'button', 'text-view-btn', t('diff_view_full_file'));
      fullButton.type = 'button';
      fullButton.addEventListener('click', () => {
        const url = win.URL.createObjectURL(new win.Blob([result.fullFile], { type: 'text/plain;charset=utf-8' }));
        setTimeout(() => win.URL.revokeObjectURL(url), 60000);
        win.open(url, '_blank', 'noopener,noreferrer');
      });
      actions.append(fullButton);
    }
    header.append(heading, actions);

    const table = element(doc, 'table', 'diff-view-table');
    const body = element(doc, 'tbody');
    for (const row of rows) {
      const tr = element(doc, 'tr', `diff-view-row-${row.type}`);
      tr.append(
        element(doc, 'td', 'diff-view-num', row.oldNum),
        element(doc, 'td', 'diff-view-num', row.newNum),
        element(doc, 'td', 'diff-view-sign', row.sign),
        element(doc, 'td', 'diff-view-code', row.text)
      );
      body.append(tr);
    }
    table.append(body);
    doc.body.append(header, table);
    return true;
  }

  return { parseUnifiedDiff, openDiffInNewTab };
}));
