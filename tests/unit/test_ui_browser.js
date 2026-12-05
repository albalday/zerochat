const test = require('node:test');
const assert = require('node:assert/strict');
const UIBrowser = require('../../js/ui-browser.js');
const Defaults = require('../../js/defaults.js');
const CONTRACT = require('../fixtures/mcp/contract.json');

const SAVED = { mode: 'own', engine: 'chromium', userBrowser: 'chrome', headless: true, userAgentMode: 'auto', userAgent: '' };
const toSave = config => UIBrowser.configToSave({ config, savedConfig: SAVED });

test('UIBrowser.configToSave - guarda solo una configuración del proyecto cambiada y válida', () => {
  const changed = { ...SAVED, headless: false };
  assert.equal(toSave(changed), changed);
  assert.equal(toSave({ ...SAVED }), null, 'Sin cambios no se guarda');
  assert.equal(UIBrowser.configToSave({ config: null, savedConfig: null }), null);
  assert.equal(toSave({ ...SAVED, userAgentMode: 'custom', userAgent: '' }), null);
  // Los navegadores instalados y el del usuario envían su User-Agent: el personalizado no se pide ni se valida.
  assert.notEqual(toSave({ ...SAVED, engine: 'chrome', userAgentMode: 'custom', userAgent: '' }), null);
  assert.notEqual(toSave({ ...SAVED, mode: 'user', userAgentMode: 'custom', userAgent: '' }), null);
  assert.equal(toSave({ ...SAVED, userAgentMode: 'custom', userAgent: 'UA\ninject' }), null);
  assert.notEqual(toSave({ ...SAVED, userAgentMode: 'custom', userAgent: 'x'.repeat(CONTRACT.userAgentMaxLength) }), null);
  assert.equal(toSave({ ...SAVED, userAgentMode: 'custom', userAgent: 'x'.repeat(CONTRACT.userAgentMaxLength + 1) }), null);
});

test('UIBrowser - motores, navegadores del usuario y tokens de la extensión coinciden con el backend (tests/fixtures/mcp/contract.json)', () => {
  assert.deepEqual(Defaults.USER_BROWSERS, CONTRACT.userBrowsers);
  assert.deepEqual(Defaults.OWN_SYSTEM_ENGINES, CONTRACT.ownSystemEngines);
  assert.deepEqual(Defaults.USER_AGENT_MODES, CONTRACT.userAgentModes);
  for (const token of CONTRACT.extensionTokens.valid) assert.equal(UIBrowser.parseExtensionToken(token), token, token);
  for (const token of CONTRACT.extensionTokens.invalid) assert.equal(UIBrowser.parseExtensionToken(token), null, token);
});

test('UIBrowser - el token admite pegar la línea de entorno que muestra la extensión, con o sin comillas', () => {
  const cases = [
    [' tok_1 ', 'tok_1'],
    [' PLAYWRIGHT_MCP_EXTENSION_TOKEN=tok_1 ', 'tok_1'],
    ['PLAYWRIGHT_MCP_EXTENSION_TOKEN = "tok-2"', 'tok-2'],
    ["'tok_3'", 'tok_3'],
    ['"tok_4\'', null]
  ];
  for (const [value, expected] of cases) assert.equal(UIBrowser.parseExtensionToken(value), expected, value);
});
