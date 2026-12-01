/**
 * Valores predeterminados compartidos por el arranque y la configuración.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory();
  } else {
    root.ChatDefaults = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const WEBLLM_MOBILE_CONTEXT_WINDOW_SIZE = 4096;
  const WEBLLM_DESKTOP_CONTEXT_WINDOW_SIZE = 16384;

  // Se usa el dispositivo y no el ancho de ventana: lo que limita es la memoria de la GPU.
  function isMobileDevice(nav = navigator) {
    if (typeof nav.userAgentData?.mobile === 'boolean') return nav.userAgentData.mobile;
    return /Android|iPhone|iPad|iPod|Mobile/i.test(String(nav.userAgent || ''));
  }

  function getWebllmDefaultContextWindowSize(nav) {
    return isMobileDevice(nav) ? WEBLLM_MOBILE_CONTEXT_WINDOW_SIZE : WEBLLM_DESKTOP_CONTEXT_WINDOW_SIZE;
  }

  // Idioma inicial de la interfaz: el del navegador si es inglés; en otro caso, español.
  function getBrowserLanguage(nav = navigator) {
    const language = String(nav.languages?.[0] || nav.language || '').toLowerCase();
    return language.startsWith('en') ? 'en' : 'es';
  }

  // Versión publicada en el título de zerochat.html, que actualiza `npm run bump`.
  const APP_VERSION = (typeof document !== 'undefined' && document.title.match(/v?(\d+\.\d+(?:\.\d+)?)/)?.[1]) || 'dev';

  const DEFAULT_THEME = 'dark';
  const DEFAULT_SYSTEM_DATA_PROMPT = '[Format: Always use standard Markdown and plain text. For documents, reports and structured content, use standard Markdown elements (headings #/##/###, lists, quotes, and Markdown tables). Embed images using standard Markdown ![caption](url). Never output raw HTML tags (e.g. <div>, <table>, <p>, <img>) or HTML code blocks unless the user explicitly requests HTML web development code. For tabular data, always format it as a valid Markdown table with headers. Use direct Unicode symbols (→, ≤, ≥, ≈, ≠, ×, ÷, ±, ²) for mathematics and logic; never output LaTeX commands (\\rightarrow, \\le, \\frac) or delimiters ($ or $$).]';

  /** Herramientas de navegación de Ajustes › Navegador: ninguna, browser_action o Playwright MCP. */
  const BROWSER_TOOLS = Object.freeze(['none', 'browser_action', 'playwright']);
  /** Navegadores del usuario que maneja la extensión de Playwright. */
  const USER_BROWSERS = Object.freeze(['chrome', 'msedge', 'chromium']);
  /** Canales del sistema que también pueden usarse en modo propio headless de Playwright. */
  const OWN_SYSTEM_ENGINES = Object.freeze(['chrome', 'msedge', 'system-chromium']);
  /** Modos de User-Agent de los motores de Playwright en modo propio (los navegadores instalados envían el suyo). */
  const USER_AGENT_MODES = Object.freeze(['auto', 'rotate', 'custom']);

  /** Configuración de ejecución por defecto: estado inicial de ChatState y base de ChatConfig.normalize. */
  // Servidor local de este equipo en su puerto por defecto: la conexión salvo que se elija otra.
  const LOCAL_BACKEND_URL = 'http://127.0.0.1:6388';

  const CONFIG_DEFAULTS = Object.freeze({
    activeProfile: null,
    apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: '', modelContextLimit: null, contextWindow: null,
    systemPrompt: '', systemDataPrompt: DEFAULT_SYSTEM_DATA_PROMPT, temperature: '0.7', reasoningEffort: 'medium',
    modelReasoningConfig: null,
    enabledTools: Object.freeze({ execute_javascript: true, search_web: true, fetch_web_page: true, download_doc: true, render_chart: true }),
    enableRawLogs: false, enableContextCache: true,
    apiKeyLocked: false,
    theme: DEFAULT_THEME, language: getBrowserLanguage(), enableDebugMessages: false,
    activeRagBranchIds: Object.freeze([]),
    mcpServers: Object.freeze([]),
    browser: 'browser_action',
    // Conexión: el servidor local por defecto o uno remoto (su URL y, tras un proxy inverso, la clave del proxy).
    localBackend: true, backendUrl: '', useProxy: false, proxyKey: '',
    projectMode: true,
    // Tipos de subagente del proyecto (nombre, motor y modelo o perfil): sin ellos el servidor no publica el controlador.
    subagentTypes: Object.freeze([]),
    webllmConfig: Object.freeze({
      context_window_size: String(getWebllmDefaultContextWindowSize()),
      prefill_chunk_size: 'default'
    })
  });

  // Niveles de razonamiento, de menos a más, con la clave i18n de su etiqueta: única fuente del selector,
  // de los adaptadores y de switch_model (py/run_mode/state.py RUN_REASONING_LEVELS, misma lista por paridad).
  const REASONING_LEVEL_LABEL_KEYS = Object.freeze({
    none: 'reasoning_intensity_none',
    low: 'reasoning_level_low',
    medium: 'reasoning_level_medium',
    high: 'reasoning_level_high',
    xhigh: 'reasoning_intensity_max'
  });

  return Object.freeze({
    APP_VERSION,
    REASONING_LEVEL_LABEL_KEYS,
    BROWSER_TOOLS,
    USER_BROWSERS,
    OWN_SYSTEM_ENGINES,
    USER_AGENT_MODES,
    DEFAULT_SYSTEM_DATA_PROMPT,
    CONFIG_DEFAULTS,
    LOCAL_BACKEND_URL,
    WEBLLM_CONTEXT_WINDOW_SIZES: Object.freeze([4096, 8192, 16384, 32768, 65536, 131072]),
    WEBLLM_DEFAULT_CONTEXT_WINDOW_SIZE: getWebllmDefaultContextWindowSize(),
    getWebllmDefaultContextWindowSize
  });
});
