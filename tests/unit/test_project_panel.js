const test = require('node:test');
const assert = require('node:assert/strict');
const UIProjectPanel = require('../../js/ui-project-panel.js');

test('UIProjectPanel - pathBreadcrumbs divide rutas POSIX y Windows hasta la raíz', () => {
  assert.deepEqual(UIProjectPanel.pathBreadcrumbs('/'), [{ label: '/', path: '/' }]);
  assert.deepEqual(UIProjectPanel.pathBreadcrumbs('/home/u/repo/'), [
    { label: '/', path: '/' },
    { label: 'home', path: '/home' },
    { label: 'u', path: '/home/u' },
    { label: 'repo', path: '/home/u/repo' }
  ]);
  assert.deepEqual(UIProjectPanel.pathBreadcrumbs('C:\\Users\\u\\repo'), [
    { label: 'C:\\', path: 'C:\\' },
    { label: 'Users', path: 'C:\\Users' },
    { label: 'u', path: 'C:\\Users\\u' },
    { label: 'repo', path: 'C:\\Users\\u\\repo' }
  ]);
  assert.deepEqual(UIProjectPanel.pathBreadcrumbs(''), []);
});

test('UIProjectPanel - fileBreadcrumbs y childPath recorren rutas relativas al proyecto', () => {
  assert.deepEqual(UIProjectPanel.fileBreadcrumbs('/home/yo/app', ''), [{ label: 'app', path: '' }]);
  assert.deepEqual(UIProjectPanel.fileBreadcrumbs('/home/yo/app', 'src/util/'), [
    { label: 'app', path: '' },
    { label: 'src', path: 'src' },
    { label: 'util', path: 'src/util' }
  ]);
  assert.equal(UIProjectPanel.childPath('', 'src'), 'src');
  assert.equal(UIProjectPanel.childPath('src', 'util'), 'src/util');
});

test('UIProjectPanel - recentProjectsList deduplica, excluye el actual, limita a 8 y deja general al final', () => {
  const recent = Array.from({ length: 10 }, (_, i) => `/home/u/p${i + 1}`);
  const list = UIProjectPanel.recentProjectsList({
    current: '/home/u/p2',
    recent: ['/home/u/p1', ...recent, '/home/u/zerochat/general'],
    generalDir: '/home/u/zerochat/general'
  });
  assert.equal(list.filter(item => !item.isGeneral).length, 8);
  assert.equal(list.some(item => item.path === '/home/u/p2'), false);
  assert.deepEqual(list[list.length - 1], {
    path: '/home/u/zerochat/general',
    label: 'general (chats sin proyecto)',
    isGeneral: true
  });
  // Si el proyecto actual ya es general, no se repite en la lista.
  const inGeneral = UIProjectPanel.recentProjectsList({
    current: '/home/u/zerochat/general',
    recent: ['/home/u/p1'],
    generalDir: '/home/u/zerochat/general'
  });
  assert.deepEqual(inGeneral, [{ path: '/home/u/p1', label: 'p1', isGeneral: false }]);
});

test('UIProjectPanel - filesErrorKey distingue sesión caducada, proyecto borrado, error RPC y red', () => {
  assert.equal(UIProjectPanel.filesErrorKey({ status: 401 }), 'files_error_login');
  assert.equal(UIProjectPanel.filesErrorKey({ rpcError: { code: -32003 } }), 'files_error_project_gone');
  assert.equal(UIProjectPanel.filesErrorKey({ rpcError: { code: -32602, message: 'La carpeta no existe.' } }), null);
  assert.equal(UIProjectPanel.filesErrorKey(new TypeError('Failed to fetch')), 'files_error_unreachable');
});
