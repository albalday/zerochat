const { test } = require('node:test');
const assert = require('node:assert/strict');
const I18n = require('../../js/i18n.js');

test('I18n - cada clave tiene traducción en todos los idiomas configurados', () => {
  const { LANGUAGES, TRANSLATIONS } = I18n;
  const invalid = Object.entries(TRANSLATIONS)
    .filter(([, values]) => !Array.isArray(values) || values.length !== LANGUAGES.length || values.some(v => typeof v !== 'string'))
    .map(([key]) => key);
  assert.deepEqual(invalid, [], `Claves sin traducción completa para [${LANGUAGES.join(', ')}]`);
});

test('I18n - t() resuelve cada idioma y devuelve la clave si no existe', () => {
  const prev = I18n.getLanguage();
  try {
    I18n.setLanguage('es');
    assert.equal(I18n.t('notice_cancel'), I18n.TRANSLATIONS.notice_cancel[0]);
    I18n.setLanguage('en');
    assert.equal(I18n.t('notice_cancel'), I18n.TRANSLATIONS.notice_cancel[1]);
    assert.equal(I18n.t('clave_inexistente_xyz'), 'clave_inexistente_xyz');
    assert.equal(I18n.t('toString'), 'toString');
  } finally {
    I18n.setLanguage(prev);
  }
});

test('I18n - t() inserta los valores literalmente, sin patrones especiales de replace', () => {
  const t = I18n.t;
  const template = t('profile_summary_temperature');
  const value = 'precio $& y $` fin $1 $$';
  assert.equal(t('profile_summary_temperature', { val: value }), template.replace('{val}', () => value));
  assert.equal(t('profile_summary_temperature', { val: 0 }), template.replace('{val}', '0'));
  assert.equal(t('profile_summary_temperature', { other: 'x' }), template);
});
