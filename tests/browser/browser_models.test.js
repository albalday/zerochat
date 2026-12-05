const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const { withTestApp, closeGlobalBrowser } = require('../helpers/browser-env.js');

// Consulta de modelos sobre el editor de perfiles real. La red se sustituye en ChatAPI (fetchServerModels).

/**
 * Página con el editor de perfiles preparado. `window.appElements()` devuelve los elementos con id
 * en camelCase, como el mapa de elementos de app.js.
 */
async function withEditor({ apiType = 'openai', apiUrl = 'http://localhost:1234/v1', model = '' } = {}, fn) {
  await withTestApp(async page => {
    page.setDefaultTimeout(5000);
    await page.evaluate(({ apiType, apiUrl, model }) => {
      window.appElements = () => Object.fromEntries([...document.querySelectorAll('[id]')]
        .map(element => [element.id.replace(/-([a-z0-9])/g, (_match, char) => char.toUpperCase()), element]));
      const elements = window.appElements();
      elements.profilesDialog.showModal();
      elements.settingApiType.value = apiType;
      elements.settingApiUrl.value = apiUrl;
      elements.settingModel.value = model;
      window.stubModels = (models, extra = {}) => {
        window.queriedUrls = [];
        window.ChatAPI.fetchServerModels = async url => {
          window.queriedUrls.push(url);
          return { success: true, count: models.length, endpoint: `${url}/models`, models, ...extra };
        };
      };
      window.optionValues = select => [...select.querySelectorAll('option')].map(option => option.value);
    }, { apiType, apiUrl, model });
    await fn(page);
  });
}

describe('Browser UI - consulta de modelos', { concurrency: 2 }, () => {
  after(async () => {
    await closeGlobalBrowser();
  });

  test('Browser UI - consultar el servidor rellena la lista, elige el primero y usa el endpoint por defecto', async () => {
    await withEditor({ apiUrl: '' }, async page => {
      const result = await page.evaluate(async () => {
        window.stubModels([{ id: 'gpt-4o' }, { id: 'claude-3-7-sonnet' }]);
        const elements = window.appElements();
        const ok = await window.ChatUIModels.handleQueryServer(elements, {});
        return {
          ok,
          urls: window.queriedUrls,
          apiUrl: elements.settingApiUrl.value,
          datalist: window.optionValues(elements.modelDatalist),
          helper: window.optionValues(elements.modelSelectHelper),
          model: elements.settingModel.value,
          status: elements.serverQueryStatus.className,
          buttonDisabled: elements.btnQueryServer.disabled
        };
      });
      assert.equal(result.ok, true);
      assert.deepEqual(result.urls, ['http://localhost:1234/v1']);
      assert.equal(result.apiUrl, 'http://localhost:1234/v1');
      assert.deepEqual(result.datalist, ['gpt-4o', 'claude-3-7-sonnet']);
      assert.deepEqual(result.helper, ['', 'gpt-4o', 'claude-3-7-sonnet']);
      assert.equal(result.model, 'gpt-4o');
      assert.match(result.status, /status-success/);
      assert.equal(result.buttonDisabled, false);
    });
  });

  test('Browser UI - un bloqueo CORS de Ollama muestra cómo permitir el origen', async () => {
    await withEditor({ apiType: 'ollama', apiUrl: 'http://localhost:11434' }, async page => {
      const result = await page.evaluate(async () => {
        window.ChatAPI.fetchServerModels = async () => ({ success: false, error: 'NetworkError when attempting to fetch resource.' });
        const elements = window.appElements();
        const ollama = [await window.ChatUIModels.handleQueryServer(elements, {}), elements.serverQueryStatus.textContent];
        elements.settingApiType.value = 'openai';
        const openai = [await window.ChatUIModels.handleQueryServer(elements, {}), elements.serverQueryStatus.textContent];
        return { ollama, openai };
      });
      assert.equal(result.ollama[0], false);
      assert.match(result.ollama[1], /OLLAMA_ORIGINS=\*/);
      assert.equal(result.openai[0], false);
      assert.doesNotMatch(result.openai[1], /OLLAMA_ORIGINS/);
    });
  });

  test('Browser UI - la caché de modelos es propia de cada conexión y conserva el contexto cargado', async () => {
    await withEditor({}, async page => {
      const limits = await page.evaluate(async () => {
        window.stubModels([{ id: 'same-model', details: { max_context_length: 262144, loaded_context_length: 90112 } }]);
        const elements = window.appElements();
        await window.ChatUIModels.handleQueryServer(elements, {});
        window.ChatUIModels.loadCachedModels(elements, { apiType: 'openai', apiUrl: 'https://api.example.test/v1' });
        const remote = window.ChatModelCatalog.getContextLimit('same-model');
        window.ChatUIModels.loadCachedModels(elements, { apiType: 'openai', apiUrl: 'http://localhost:1234/v1' });
        return { remote, local: window.ChatModelCatalog.getContextLimit('same-model') };
      });
      assert.deepEqual(limits, { remote: null, local: 90112 }, 'El contexto cargado manda sobre el nominal');
    });
  });
});
