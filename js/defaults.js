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

  function getWebllmDefaultContextWindowSize() {
    return isMobileDevice() ? WEBLLM_MOBILE_CONTEXT_WINDOW_SIZE : WEBLLM_DESKTOP_CONTEXT_WINDOW_SIZE;
  }

  // Idioma inicial de la interfaz: el del navegador si es inglés; en otro caso, español.
  function getBrowserLanguage(nav = navigator) {
    const language = String(nav.languages?.[0] || nav.language || '').toLowerCase();
    return language.startsWith('en') ? 'en' : 'es';
  }

  // Versión publicada en el título de zerochat.html, que actualiza `npm run bump`.
  const APP_VERSION = (typeof document !== 'undefined' && document.title.match(/v?(\d+\.\d+(?:\.\d+)?)/)?.[1]) || 'dev';

  const DEFAULT_THEME = 'dark';
  const DEFAULT_FORMAT_PROMPT = 'Format responses in standard Markdown (headings, lists, tables with headers, and ![caption](url) for images). Do not use raw HTML for formatting. Use plain Unicode symbols (→, ≤, ≥, ≈, ≠, ×, ÷, ±, ²) for math instead of LaTeX ($ or \\commands).';

  /** Navegadores del usuario que maneja la extensión de Playwright. */
  const USER_BROWSERS = Object.freeze(['chrome', 'msedge', 'chromium']);
  /** Canales del sistema que también pueden usarse en modo propio headless de Playwright. */
  const OWN_SYSTEM_ENGINES = Object.freeze(['chrome', 'msedge', 'system-chromium']);
  /** Modos de User-Agent de los motores de Playwright en modo propio (los navegadores instalados envían el suyo). */
  const USER_AGENT_MODES = Object.freeze(['auto', 'rotate', 'custom']);

  /** Configuración de ejecución por defecto: estado inicial de ChatState y base de ChatConfig.normalize. */
  // Servidor local de este equipo en su puerto por defecto: la conexión salvo que se elija otra.
  const LOCAL_BACKEND_URL = 'http://127.0.0.1:6388';

  const INSTRUCTION_FILE_IDS = Object.freeze(['format', 'global', 'learned']);
  const MAX_FORMAT_INSTRUCTIONS_CHARS = 8192;
  const MAX_GLOBAL_INSTRUCTIONS_CHARS = 16384;
  const MAX_LEARNED_INSTRUCTIONS_CHARS = 4096;
  const LEARNED_INSTRUCTIONS_HEADER = '*Learned user context:*';

  // Sin perfil activo la conexión es Espejo: cada envío responde con la bienvenida y la petición, sin salir a la red.
  const CONFIG_DEFAULTS = Object.freeze({
    activeProfile: null,
    apiUrl: 'mirror://local', apiType: 'mirror', model: 'mirror', modelContextLimit: null, contextWindow: null,
    instructions: Object.freeze({ format: DEFAULT_FORMAT_PROMPT, formatCustomized: false, global: '', learned: '' }),
    isAgentRun: false, agentSystemPrompt: '',
    temperature: '0.7', reasoningEffort: 'medium',
    modelReasoningConfig: null,
    enabledTools: Object.freeze({ execute_javascript: true, search_web: true, fetch_web_page: true, render_chart: true }),
    enableRawLogs: false, enableContextCache: true,
    apiKeyLocked: false,
    theme: DEFAULT_THEME, language: getBrowserLanguage(), enableDebugMessages: false,
    // Rama del navegador activa en el proyecto (selección guardada solo en este navegador).
    localRagActive: false,
    serverRagBranchIds: Object.freeze([]),
    serverRagBranches: Object.freeze([]),
    skillCatalogLevels: Object.freeze({}),
    mcpServers: Object.freeze([]),
    // Navegador de Playwright del proyecto: lo da el servidor con el entorno del proyecto (null sin él).
    browserConfig: null,
    // Conexión: el servidor local por defecto o uno remoto (su URL y, tras un proxy inverso, la clave del proxy).
    localBackend: true, backendUrl: '', useProxy: false, proxyKey: '',
    projectMode: true,
    // «Subagentes» del panel de razonamiento: herramientas del controlador con el servidor local, apagado hasta que se encienda.
    subagents: false,
    webllmConfig: Object.freeze({
      context_window_size: String(getWebllmDefaultContextWindowSize()),
      prefill_chunk_size: 'default'
    })
  });

  // Niveles de visibilidad de catálogos de skills por proyecto (py/core/limits.py SKILL_CATALOG_LEVELS).
  const SKILL_CATALOG_LEVELS = Object.freeze(['active', 'names', 'hidden']);
  // Tope del bloque de skills (py/tools/skills.py MAX_SKILLS_BLOCK_CHARS).
  const MAX_SKILLS_BLOCK_CHARS = 8000;

  // Niveles de razonamiento, de menos a más, con la clave i18n de su etiqueta: única fuente del selector,
  // de los adaptadores y de switch_model (py/run_mode/state.py RUN_REASONING_LEVELS, misma lista por paridad).
  const REASONING_LEVEL_LABEL_KEYS = Object.freeze({
    none: 'reasoning_intensity_none',
    low: 'reasoning_level_low',
    medium: 'reasoning_level_medium',
    high: 'reasoning_level_high',
    xhigh: 'reasoning_intensity_max'
  });

  // Contratos compartidos de RAG con py/rag/store.py (comprobados por tests/architecture/test_backend_hygiene.js).
  const RAG_FILE_TYPES = Object.freeze(['pdf', 'txt', 'md', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp']);
  const RAG_LANGUAGE_LABEL_KEYS = Object.freeze({
    spanish: 'rag_lang_spanish',
    english: 'rag_lang_english',
    french: 'rag_lang_french',
    german: 'rag_lang_german',
    italian: 'rag_lang_italian',
    portuguese: 'rag_lang_portuguese'
  });
  const RAG_MAX_NAME_CHARS = 200;
  // Id fijo de la única rama del navegador: el ':' no cabe en los ids de rama del servidor ([A-Za-z0-9_-]), así que
  // nunca coincide con un <id>.db de ~/zerochat/rag/.
  const BROWSER_RAG_BRANCH_ID = 'browser:local';
  // Topes y formato de las herramientas knowledge_*, los de py/tools/knowledge.py (misma comprobación de paridad).
  const KNOWLEDGE_MAX_QUERY_CHARS = 500;
  const KNOWLEDGE_MAX_QUERY_TERMS = 32;
  const KNOWLEDGE_DEFAULT_RESULTS = 8;
  const KNOWLEDGE_MAX_RESULTS = 20;
  const KNOWLEDGE_RESULTS_PER_DOCUMENT = 3;
  const KNOWLEDGE_LIST_MAX = 200;
  const KNOWLEDGE_READ_MAX_NEIGHBORS = 3;
  const KNOWLEDGE_READ_MAX_CHARS = 40000;
  const KNOWLEDGE_CHUNK_SEPARATOR = '\n\n---\n\n';
  const KNOWLEDGE_RRF_K = 60;
  // Un año pegado a letras se busca por partes, como en py/tools/knowledge.py: «FY2018» → «2018», «2024Q1» → «2024 q1».
  const KNOWLEDGE_YEAR_TERM_PATTERN = '^[a-z]+([0-9]{4})$|^([0-9]{4})([a-z]+[0-9]?)$';
  // Palabras vacías que se quitan de una consulta de más de dos términos.
  const KNOWLEDGE_STOPWORDS = Object.freeze([
    'a', 'al', 'an', 'and', 'at', 'by', 'con', 'de', 'del', 'el', 'en', 'for', 'from',
    'in', 'la', 'las', 'los', 'of', 'on', 'para', 'por', 'the', 'to', 'un', 'una', 'with', 'y'
  ]);
  const RAG_MAX_DESCRIPTION_CHARS = 1000;
  // Con el lado menor por debajo de esto suelen ser iconos, viñetas y logos, que no merecen una llamada al modelo: un
  // gráfico o una tabla legibles rara vez miden menos.
  const DEFAULT_DESCRIBE_MIN_SIDE = 100;

  return Object.freeze({
    APP_VERSION,
    REASONING_LEVEL_LABEL_KEYS,
    SKILL_CATALOG_LEVELS,
    MAX_SKILLS_BLOCK_CHARS,
    RAG_FILE_TYPES,
    RAG_LANGUAGE_LABEL_KEYS,
    RAG_MAX_NAME_CHARS,
    RAG_MAX_DESCRIPTION_CHARS,
    BROWSER_RAG_BRANCH_ID,
    KNOWLEDGE_MAX_QUERY_CHARS,
    KNOWLEDGE_MAX_QUERY_TERMS,
    KNOWLEDGE_DEFAULT_RESULTS,
    KNOWLEDGE_MAX_RESULTS,
    KNOWLEDGE_RESULTS_PER_DOCUMENT,
    KNOWLEDGE_LIST_MAX,
    KNOWLEDGE_READ_MAX_NEIGHBORS,
    KNOWLEDGE_READ_MAX_CHARS,
    KNOWLEDGE_CHUNK_SEPARATOR,
    KNOWLEDGE_RRF_K,
    KNOWLEDGE_STOPWORDS,
    KNOWLEDGE_YEAR_TERM_PATTERN,
    DEFAULT_DESCRIBE_MIN_SIDE,
    USER_BROWSERS,
    OWN_SYSTEM_ENGINES,
    USER_AGENT_MODES,
    DEFAULT_FORMAT_PROMPT, INSTRUCTION_FILE_IDS, LEARNED_INSTRUCTIONS_HEADER,
    MAX_FORMAT_INSTRUCTIONS_CHARS, MAX_GLOBAL_INSTRUCTIONS_CHARS, MAX_LEARNED_INSTRUCTIONS_CHARS,
    CONFIG_DEFAULTS,
    LOCAL_BACKEND_URL,
    WEBLLM_CONTEXT_WINDOW_SIZES: Object.freeze([4096, 8192, 16384, 32768, 65536, 131072]),
    WEBLLM_DEFAULT_CONTEXT_WINDOW_SIZE: getWebllmDefaultContextWindowSize()
  });
});
