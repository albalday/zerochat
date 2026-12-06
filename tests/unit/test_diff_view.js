const { test } = require('node:test');
const assert = require('node:assert/strict');
const DiffView = require('../../js/diff-view.js');

test('DiffView.parseUnifiedDiff numera cada lado desde la cabecera del hunk, cuenta cambios y deja como texto lo previo', () => {
  const diff = [
    'diff --git a/x.txt b/x.txt',
    '--- a/x.txt',
    '+++ b/x.txt',
    '@@ -10,3 +10,3 @@ function f() {',
    ' antes',
    '-<script>viejo</script>',
    '+nuevo',
    ' después',
    '[Diff truncated at 5 bytes]',
    ''
  ].join('\n');
  const { rows, additions, deletions } = DiffView.parseUnifiedDiff(diff);
  assert.deepEqual([additions, deletions], [1, 1]);
  assert.deepEqual(rows.map(row => [row.type, row.oldNum, row.newNum, row.sign, row.text]), [
    ['meta', '', '', ' ', 'diff --git a/x.txt b/x.txt'],
    ['meta', '', '', ' ', '--- a/x.txt'],
    ['meta', '', '', ' ', '+++ b/x.txt'],
    ['hunk', '', '', '@', '@@ -10,3 +10,3 @@ function f() {'],
    ['ctx', 10, 10, ' ', 'antes'],
    ['del', 11, '', '-', '<script>viejo</script>'],
    ['add', '', 11, '+', 'nuevo'],
    ['ctx', 12, 12, ' ', 'después'],
    ['meta', '', '', ' ', '[Diff truncated at 5 bytes]']
  ]);
});
