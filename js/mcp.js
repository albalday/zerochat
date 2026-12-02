/**
 * Integración MCP (Model Context Protocol) de ZeroChat con el servidor local zerochat.py.
 *
 * - Transporte JSON-RPC 2.0 por POST.
 * - El servidor local expone sus herramientas (`mcp_proxy`) y las de los servicios MCP externos que
 *   gestiona por stdio (`mcp_external`); el navegador no lanza procesos.
 * - Las cabeceras y tokens solo viven en el cliente HTTP: nunca llegan al prompt ni al ejecutor de
 *   JavaScript. Cada herramienta indica el servidor del que procede.
 * - Las peticiones tienen plazo (AbortController) y las respuestas se truncan para no desbordar el
 *   contexto.
 */

(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./icons.js'), require('./defaults.js'), require('./mcp-status.js'), require('./mcp-results.js'));
  } else {
    root.ChatMCP = factory(root.ChatUtils, root.ChatI18n, root.ChatIcons, root.ChatDefaults, root.ChatMcpStatus, root.ChatMcpResults);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Icons, Defaults, McpStatus, McpResults) {
  'use strict';

  const { fetchWithTimeout, resolveDep } = Utils;
  const { formatToolCallResult, formatMcpMarkdown, getResultText } = McpResults;

  // Shared wire contract with public_tool_name in zerochat.py: keep a-y, A-Z
  // and 0-9, and escape anything else as z<hex code point>z. The lowercase z is
  // escaped too because it opens every escape; tool components keep underscores.
  function publicToolName(serverId, originalName) {
    const encode = (value, tool = false) => {
      if (typeof value !== 'string' || !value || value.length > 256) {
        throw new Error('Invalid MCP name component');
      }
      // MCP function names and the registry preserve ASCII case.  Keeping it
      // makes names supplied by a remote service readable to people and models.
      return Array.from(value, ch => /^[a-yA-Z0-9]$/.test(ch) || (tool && ch === '_')
        ? ch : `z${ch.codePointAt(0).toString(16)}z`).join('');
    };
    const name = serverId === null ? encode(originalName, true)
      : `${encode(serverId)}_${encode(originalName, true)}`;
    if (name.length > 64) throw new Error('MCP public name exceeds 64 characters');
    return name;
  }

  const PROXY_ID = 'mcp_proxy';
  const EXTERNAL_PROVIDER_ID = 'mcp_prov_mcp_external';
  const DEFAULT_TIMEOUT_MS = 15000;
  const LOCAL_COMMAND_TOOL = 'run_command';
  const LOCAL_WAIT_TOOL = 'check_command';

  /**
   * Los chats sin proyecto (los hechos sin conexión o en la carpeta general) guardan el proyecto vacío y trabajan
   * en la carpeta general del servidor conectado, que el navegador sin conexión no conoce.
   */
  const noProjectDirectory = () => getState().get('mcp').serverInfo?.noProjectDir || '';
  /** Proyecto que se guarda para la carpeta `cwd` del servidor: vacío para la carpeta general. */
  const projectOfDirectory = cwd => (cwd && cwd === noProjectDirectory() ? '' : cwd || '');
  /** Carpeta del servidor en la que trabaja el proyecto guardado `project`: la carpeta general para el vacío. */
  const directoryOfProject = project => project || noProjectDirectory();
  /** Proyecto del servidor conectado (vacío sin conexión o en la carpeta general). */
  function currentProject() {
    const mcp = getState().get('mcp');
    return mcp.status === 'connected' ? projectOfDirectory(mcp.serverInfo?.cwd) : '';
  }

  /**
   * Las herramientas del servidor local actúan en su directorio: solo están disponibles con el servidor
   * conectado y si la conversación activa es de ese proyecto (o aún no se ha guardado). Así una conversación
   * cuyo proyecto ya no existe, o una sin proyecto fuera de la carpeta general, nunca actúa en otra carpeta.
   */
  function localToolsAvailable() {
    const State = getState();
    const mcp = State.get('mcp');
    if (mcp.status !== 'connected') return false;
    const { activeId, list } = State.get('sessions');
    const session = list.find(item => item.id === activeId);
    return !session || directoryOfProject(session.project) === mcp.serverInfo?.cwd;
  }
  const BROWSER_ACTION_TOOL = 'browser_action';
  const PLAYWRIGHT_SERVER_ID = 'playwright';

  /** Playwright del servicio instalado según el último latido; null mientras no se sabe. */
  const playwrightInstalled = () => getState().get('mcp').playwright?.installed ?? null;
  /** browser_action se puede usar ahora: Playwright instalado y un Chromium con el que navegar. */
  const browserActionAvailable = () => getState().get('mcp').playwright?.browserAction?.available === true;
  // Lo que el servidor retiene cada latido sin cambios. La firma `rev` no cuenta lo que cambia sin parar
  // (tiempo y última línea de cada comando), así que esta espera es también cada cuánto se refresca.
  const HEARTBEAT_WAIT_MS = 10000;
  const HEARTBEAT_TIMEOUT_MS = HEARTBEAT_WAIT_MS + Utils.LONG_POLL_MARGIN_MS;
  const RECONNECT_INTERVAL_MS = 10000;
  // Código con el que el servidor avisa de que la carpeta del proyecto de la pestaña ya no existe.
  const PROJECT_GONE_CODE = -32003;
  // Plazo de los sondeos al servidor local (conexión, comprobación y reconexión).
  const PROBE_TIMEOUT_MS = 1500;
  // Lo que el servidor local informa en vivo, vacío mientras no hay conexión.
  const LIVE_RESET = Object.freeze({ serverInfo: null, tools: [], externalServers: [], externalTools: [], commandJobs: [], exitOnClose: false, playwright: null, serverRuns: [], focusRun: null, conversationsRev: '' });
  const UNREACHABLE_SERVER_ERROR = 'Cannot reach the local server at that address and port. Make sure zerochat is running in your terminal.';

  const getAgentCore = () => resolveDep('ChatAgentCore', './agent-core.js');
  const getState = () => resolveDep('ChatState', './state.js');
  const getCommandCard = () => resolveDep('ChatCommandCard', './command-card.js');
  const getToolCards = () => resolveDep('ChatToolCards', './tool-cards.js');
  const getSecurity = () => resolveDep('ChatToolSecurity', './tool-security.js');
  const getMcpExternal = () => resolveDep('ChatMcpExternal', './mcp-external.js');
  const getProfiles = () => resolveDep('ChatProfileRepository', './profile-repository.js');
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getDebug = () => resolveDep('ChatDebug', './debug.js');

  /** Cabeceras del proxy inverso: X-ZeroChat-Proxy enruta hacia zerochat.py y Authorization lleva su clave. */
  const proxyHeaders = proxyKey => (proxyKey === null ? {} : { 'X-ZeroChat-Proxy': '1', Authorization: `Bearer ${proxyKey}` });

  /**
   * El proyecto es de la pestaña: viaja en cada petición al servidor local, que lo usa como carpeta de
   * trabajo y no lo guarda. Sin proyecto todavía (la primera conexión), el servidor usa el suyo por defecto.
   */
  function projectHeaders() {
    const cwd = getState().get('mcp').serverInfo?.cwd;
    return cwd ? { 'X-ZeroChat-Project': encodeURIComponent(cwd) } : {};
  }
  // Un 401 (sin token, caducado o de otro día) pide identificarse con la cuenta del sistema.
  const failureStatus = error => (error?.status === 401 ? 'login_required' : 'error');

  // Escrituras del servidor local cuyo resultado lleva la ruta absoluta del fichero (botón Diff).
  const FILE_WRITE_TOOLS = new Set(['write_file', 'edit_file']);
  const WEB_FETCH_CONTROL_MARGIN_MS = 5000;
  // Plazo de la instalación de webdiff en el backend (120 s) más margen para recibir su error.
  const DIFF_TOOL_SETUP_TIMEOUT_MS = 130000;

  /**
   * Sondea de forma no destructiva un endpoint MCP para verificar conectividad y latencia.
   */
  async function probeConnection(url, options = {}) {
    const timeoutMs = options.timeoutMs || 4000;
    const startTime = performance.now();
    const normalizedUrl = (url || '').trim();
    if (!normalizedUrl) return { success: false, error: 'Invalid or empty URL', latencyMs: 0 };

    const client = new McpClient({ url: normalizedUrl, timeoutMs, token: options.token, headers: options.headers });
    const latency = () => Math.max(1, Math.round(performance.now() - startTime));
    const describe = message => (/Failed to fetch|NetworkError|ECONNREFUSED/.test(message) ? UNREACHABLE_SERVER_ERROR : message);
    try {
      const initResult = await client.initialize({ timeoutMs });
      if (initResult.success) {
        return {
          success: true,
          latencyMs: latency(),
          serverInfo: initResult.serverInfo,
          capabilities: initResult.capabilities,
          tools: initResult.tools,
          policies: initResult.policies,
          projectContext: initResult.projectContext,
          projectEnvironment: initResult.projectEnvironment,
          liveState: initResult.liveState
        };
      }
      return { success: false, error: describe(initResult.error), status: initResult.status, latencyMs: latency() };
    } catch (err) {
      return { success: false, error: describe(err.message || 'Connection error'), latencyMs: latency() };
    }
  }

  /** La conexión con el servidor local se ha perdido: fallo de red o de servidor, o 401 (el token caducó). */
  function isTransportFailure(error) {
    if (!error || error.name === 'AbortError') return false;
    if (error.status === 401) return true;
    const message = String(error.message || error).toLowerCase();
    return /network|fetch|econnrefused|timeout|http 5\d\d/.test(message);
  }

  const formatJsonRpcError = error => `MCP error${error.code ? ` (${error.code})` : ''}: ${error.message || JSON.stringify(error)}`;
  /** Motivo de un error para el usuario: el mensaje del servidor JSON-RPC sin el prefijo técnico del cliente. */
  const errorReason = error => String(error?.rpcError?.message || error?.message || error);

  /**
   * Cliente de Protocolo MCP (Model Context Protocol) basado en JSON-RPC 2.0 sobre HTTP.
   */
  class McpClient {
    constructor(config = {}) {
      this.id = config.id || `mcp_server_${Date.now()}`;
      this.name = config.name || 'MCP Server';
      this.url = (config.url || '').trim().replace(/\/+$/, '');
      this.headers = config.headers || {};
      this.timeoutMs = config.timeoutMs || DEFAULT_TIMEOUT_MS;
      this.token = config.token || null;
      this.requestId = 1;
      this.serverCapabilities = null;
      this.serverInfo = null;
    }

    /** Solo el servidor local procesa llamadas internas con privilegios de sistema. */
    get isLocalServer() {
      return this.id === PROXY_ID;
    }

    /**
     * Construye las cabeceras HTTP necesarias, incluyendo autenticación si está configurada.
     */
    buildHeaders() {
      const headers = {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-ZeroChat-Client': '1'
      };
      if (this.token) {
        headers['Authorization'] = `Bearer ${this.token}`;
        headers['X-ZeroChat-Token'] = this.token;
      }
      return Object.assign(headers, this.headers, this.isLocalServer ? projectHeaders() : {});
    }

    buildRequestHeaders(targetUrl, body, options) {
      const headers = this.buildHeaders();
      if (options?.headers) {
        Object.assign(headers, options.headers);
      }
      return headers;
    }

    /**
     * Despacha una petición JSON-RPC 2.0 al endpoint del servidor MCP.
     */
    async request(method, params = {}, options = {}) {
      if (!this.url) throw new Error(`MCP server '${this.name}' has no URL.`);
      const id = this.requestId++;
      const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      // Con señal propia (las herramientas) cancela quien llama: un comando puede durar minutos.
      const res = await fetchWithTimeout(this.url, {
        method: 'POST',
        headers: await this.buildRequestHeaders(this.url, body, options),
        body,
        signal: options.signal
      }, options.timeoutMs ?? (options.signal ? 0 : this.timeoutMs));
      if (!res.ok) {
        const errorText = await res.text().catch(() => '');
        throw Object.assign(new Error(`MCP server responded with HTTP ${res.status}: ${errorText.slice(0, 200)}`), { status: res.status });
      }
      const data = await res.json();
      if (data.error) throw Object.assign(new Error(formatJsonRpcError(data.error)), { rpcError: data.error });
      return data.result;
    }

    /**
     * Negocia el protocolo e inicializa la sesión MCP (initialize).
     */
    async initialize(options = {}) {
      let result;
      try {
        result = await this.request('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: { roots: { listChanged: false }, sampling: {} },
          clientInfo: { name: 'ZeroChat', version: Defaults.APP_VERSION }
        }, options);
      } catch (err) {
        return { success: false, error: err.message, status: err.status };
      }

      this.serverCapabilities = result?.capabilities || {};
      this.serverInfo = result?.serverInfo || { name: this.name, version: 'unknown' };
      return {
        success: true,
        serverInfo: this.serverInfo,
        capabilities: this.serverCapabilities,
        tools: Array.isArray(result?.tools) ? result.tools : null,
        policies: result?.policies || null,
        projectContext: result?.projectContext || null,
        projectEnvironment: result?.projectEnvironment || null,
        liveState: result?.liveState || null
      };
    }

    /**
     * Descubre las herramientas disponibles en el servidor MCP (tools/list).
     */
    async listTools(options = {}) {
      const result = await this.request('tools/list', {}, options);
      return Array.isArray(result?.tools) ? result.tools : [];
    }

    /**
     * Invoca una herramienta en el servidor MCP (tools/call).
     */
    async callTool(name, args = {}, options = {}) {
      const startTime = performance.now();
      const params = {
        name,
        arguments: args,
        ...(options.meta ? { _meta: options.meta } : {})
      };
      const result = await this.request('tools/call', params, options);
      const elapsed = parseFloat((performance.now() - startTime).toFixed(2));
      return formatToolCallResult(result, { name, serverName: this.name, args, elapsed });
    }
  }

  /**
   * Ejecuta una petición de run_command del servidor local deteniendo su trabajo si se aborta:
   * el comando sigue vivo aunque se cancele la petición, y el servidor conoce la clave de la
   * invocación antes de devolver su job_id.
   */
  async function withCommandJobStop(client, jobKey, signal, run, stopMethod = 'zerochat/jobs/stop') {
    if (!jobKey) return run();
    const stopJob = () => {
      client.request(stopMethod, { key: jobKey }).catch(() => { /* el trabajo ya terminó o el servidor no está: no queda nada que parar */ });
    };
    signal?.addEventListener('abort', stopJob, { once: true });
    try {
      return await run();
    } finally {
      signal?.removeEventListener('abort', stopJob);
    }
  }

  /** Resumen serializable de una herramienta para ChatState y los ajustes. */
  function summarizeTool(tool) {
    return {
      name: tool.name,
      description: tool.metadata.description,
      inputSchema: tool.parameters,
      defaultEnabled: tool.settings.defaultEnabled,
      metadata: {
        mcpServerName: tool.metadata.mcpServerName,
        mcpServerId: tool.metadata.mcpServerId,
        originalName: tool.metadata.originalName
      }
    };
  }

  /**
   * Proveedor de herramientas MCP integrado en la arquitectura AgentCore (McpToolProvider).
   */
  class McpToolProvider {
    constructor(client, options = {}) {
      this.client = client;
      this.id = options.id || `mcp_prov_${client.id}`;
      this.name = options.name || client.name;
      this.serverName = client.name;
      this.serverUrl = client.url;
      this.onTransportFailure = options.onTransportFailure || null;
      this.cachedTools = [];
    }

    /**
     * Descubre las herramientas remotas del servidor MCP y las transforma en instancias Tool.
     */
    async discoverTools(options = {}) {
      const { Tool } = getAgentCore();
      const rawTools = Array.isArray(options.tools) ? options.tools : await this.client.listTools(options);
      const toolInstances = [];

      for (const rt of rawTools) {
        const external = Boolean(rt.metadata?.mcpServerId);
        const isProxy = !external && this.client.id === PROXY_ID;
        const sourceServer = external ? rt.metadata.mcpServerId : this.client.id;
        const serverName = external ? sourceServer : this.serverName;
        const toolName = external ? rt.metadata.originalName : rt.name;
        // run_command del servidor local: tarjeta propia y detención del comando al abortar.
        const isLocalCommand = isProxy && toolName === LOCAL_COMMAND_TOOL;
        // check_command: su tarjeta muestra la espera y abortar el turno corta la espera, no el comando.
        const isLocalWait = isProxy && toolName === LOCAL_WAIT_TOOL;
        const isBrowserAction = isProxy && toolName === BROWSER_ACTION_TOOL;
        const usesBrowser = isBrowserAction || (isProxy && getAgentCore().PLAYWRIGHT_LOCAL_TOOLS.has(toolName)) || (external && sourceServer === PLAYWRIGHT_SERVER_ID);
        // check_agents, launch_agent…: el servidor las marca; se encienden con «Subagentes», no en Ajustes.
        const isController = isProxy && rt.metadata?.controller === true;
        const namespacedName = publicToolName(isProxy ? null : sourceServer, toolName);
        if (external && rt.name !== namespacedName) throw new Error('Invalid external MCP public name');
        if (toolInstances.some(tool => tool.name === namespacedName)) throw new Error('Duplicate MCP public name');

        const replaces = external && Array.isArray(rt.metadata?.replaces) ? rt.metadata.replaces.filter(name => typeof name === 'string') : [];
        for (const name of replaces) {
          const native = getAgentCore().registry.getTool(name);
          if (!native || native.category === 'mcp' || !native.settings.showInSettings) {
            console.warn(`[ChatMCP] ${namespacedName} declares it replaces ${name}, which is not a native tool the user can turn off: ignored.`);
          }
        }

        toolInstances.push(new Tool({
          // El nombre público ya identifica el servidor; repetirlo en la descripción gasta contexto.
          definition: { name: namespacedName, description: rt.description || toolName, parameters: rt.inputSchema },
          category: 'mcp',
          // Una espera tiene que verse sin desplegarla.
          displayMode: isLocalWait ? 'expanded' : undefined,
          isAvailable: config => (!isProxy || localToolsAvailable()) && (!isBrowserAction || browserActionAvailable())
            && (!isController || config?.subagents === true),
          // Un servicio externo declara en su service.json si la herramienta empieza activada.
          settings: { showInSettings: !isController, defaultEnabled: !external || rt.metadata?.enabledByDefault !== false },
          metadata: {
            iconSvg: Icons.get('plug', { size: 14 }),
            mcpServerName: serverName,
            mcpServerUrl: this.serverUrl,
            originalName: toolName,
            mcpServerId: sourceServer,
            // Herramientas nativas que esta sustituye mientras está activa (AgentCore.ToolRegistry.replacementOf).
            replaces,
            controller: isController,
            localCommand: isLocalCommand,
            description: rt.description || ''
          },
          execute: async (args, context) => {
            const jobKey = isLocalCommand || isLocalWait ? context.invocationId : null;
            // Un navegador lo usa una conversación cada vez: el servidor necesita saber cuál lo pide.
            const conversationId = usesBrowser ? getState().get('sessions').activeId : null;
            const meta = { ...(jobKey ? { zerochatJobKey: jobKey } : {}), ...(conversationId ? { zerochatConversationId: conversationId } : {}) };
            try {
              return await withCommandJobStop(this.client, jobKey, context.signal, () => this.client.callTool(rt.name, args, {
                signal: context.signal,
                timeoutMs: options.timeoutMs,
                meta: Object.keys(meta).length ? meta : undefined
              }), isLocalWait ? 'zerochat/jobs/end_wait' : undefined);
            } catch (error) {
              if ((isProxy || external) && isTransportFailure(error)) await this.onTransportFailure?.(error);
              throw error;
            }
          },
          result: {
            toModel: (args, result) => getResultText(result),
            toMarkdown: (args, result) => formatMcpMarkdown(toolName, args, result, serverName)
          },
          view: isLocalCommand
            ? getCommandCard().createView()
            : isLocalWait
              ? getCommandCard().createWaitView()
              : getToolCards().createMcpToolView(toolName, serverName, isProxy && FILE_WRITE_TOOLS.has(toolName))
        }));
      }

      this.cachedTools = toolInstances;
      return toolInstances;
    }

    /**
     * Devuelve las herramientas descubiertas registradas en este proveedor.
     */
    getTools() {
      return this.cachedTools;
    }
  }

  /**
   * Conexión con el servidor local: sus herramientas, las de los servicios MCP externos que gestiona,
   * los comandos en segundo plano y el directorio del proyecto.
   */
  class McpManager {
    constructor() {
      this.clients = new Map();
      this.sessionToken = null;
      this.healthCheckPromise = null;
      this.projectRecovery = null;
      // Destino de la conexión ({ url, proxyKey }), que se vigila aunque la conexión falle.
      this.target = null;
      // Seguimiento del servidor: su señal corta el bucle de latidos, y la de la petición en curso
      // solo esa espera, para releer enseguida (cambio de proyecto o desconexión).
      this.liveWatchAbort = null;
      this.heartbeatLoop = null;
      this.heartbeatRequestAbort = null;
      this.reconnectTimer = null;
      this.heartbeatCheckInFlight = false;
      this.liveStateSeq = 0;
      this.liveStateRev = '';
      this.serverLogSeq = 0;
      // Últimos servicios externos que informó el servidor, para no pisar en cada latido lo que la
      // interfaz muestra de una acción en curso, y cuáles estaban en marcha.
      this.liveServers = null;
      this.liveRunning = null;
      this.liveExternalTools = null;
      this.projectSnapshot = null;
      this.profileSyncHandler = null;
      this.profileSyncPromise = null;
      this.initialProject = '';
    }

    /** Proyecto pedido en la URL de la pestaña al abrirla, antes de conectar con el servidor. */
    setInitialProject(project) {
      this.initialProject = typeof project === 'string' ? project.trim() : '';
    }

    /** Instantánea del contexto de proyecto entregada por initialize o set_directory para `cwd`, de un solo uso. */
    recordProjectContext(cwd, data) {
      this.projectSnapshot = data ? { cwd: cwd || '', data } : null;
    }

    /** Aplica y respalda el entorno guardado por el servidor para `cwd` (`general` si vacío). */
    applyProjectEnvironment(cwd, env) {
      if (env && typeof env === 'object') getConfig().applyProjectEnvironment(projectOfDirectory(cwd), env);
    }

    /** Guarda el entorno de ejecución del proyecto activo en SQLite (si conectado) y en el respaldo local offline. */
    async saveProjectEnvironment(patch) {
      const Config = getConfig();
      const projectKey = currentProject();
      if (this.isProxyConnected()) {
        const res = await this.requestExternalControl('zerochat/project/environment/set', patch);
        if (res?.projectEnvironment) return Config.saveProjectEnvironmentBackup(projectKey, res.projectEnvironment);
      }
      const base = Config.getProjectEnvironment(projectKey) || {};
      return Config.saveProjectEnvironmentBackup(projectKey, { ...base, ...patch, updatedAt: Date.now() });
    }

    takeProjectContext(cwd) {
      const snapshot = this.projectSnapshot;
      this.projectSnapshot = null;
      return snapshot && snapshot.cwd === cwd ? snapshot.data : null;
    }

    setProfileSyncHandler(handler) {
      this.profileSyncHandler = typeof handler === 'function' ? handler : null;
    }

    setSessionToken(token) {
      this.sessionToken = token ? String(token).trim() : null;
      for (const client of this.clients.values()) client.token = this.sessionToken;
    }

    /** Cierra el cliente y retira del registro las herramientas de su proveedor. */
    dropClient(clientId) {
      if (clientId === PROXY_ID) {
        getSecurity().manager.setMcpClient(null);
        getAgentCore().registry.unregisterProvider(EXTERNAL_PROVIDER_ID);
      }
      getAgentCore().registry.unregisterProvider(`mcp_prov_${clientId}`);
      this.clients.delete(clientId);
    }

    /** Descubre las herramientas de un cliente y las registra; devuelve los resúmenes de las que ve Ajustes › MCP. */
    async registerClient(client, options = {}) {
      const provider = new McpToolProvider(client, options);
      const tools = await provider.discoverTools(options);
      getAgentCore().registry.registerProvider(provider);
      this.clients.set(client.id, client);
      // Las del controlador no salen en Ajustes: las enciende «Subagentes» y no piden permiso.
      return tools.filter(tool => !tool.metadata.controller).map(summarizeTool);
    }

    /**
     * Publica en ChatState el estado vivo que informa el servidor local, en initialize, en el latido o
     * en la respuesta de un control: el directorio del proyecto (que siguen el modo proyecto y la regla de lectura por
     * defecto), los comandos en segundo plano en marcha (los esperados ya se ven en su tarjeta), si el
     * servidor se detiene al cerrar el navegador, Playwright (instalado y browser_action disponible)
     * y los servicios externos, cuyas herramientas se vuelven a registrar si cambian los que están en
     * marcha. Solo lee los campos presentes y solo escribe los que cambian, no en cada latido.
     */
    async applyLiveState(payload) {
      const State = getState();
      const current = State.get('mcp');
      if (current.status !== 'connected' || !payload) return false;
      if (typeof payload.rev === 'string') {
        this.liveStateRev = payload.rev;
      }
      if (Number.isInteger(payload.server_log_seq) && payload.server_log_seq < this.serverLogSeq) {
        this.serverLogSeq = 0;
      }
      if (Array.isArray(payload.server_logs) && payload.server_logs.length > 0) {
        const Debug = getDebug();
        for (const entry of payload.server_logs) {
          if (!entry || !Number.isInteger(entry.seq) || entry.seq <= this.serverLogSeq) continue;
          this.serverLogSeq = entry.seq;
          Debug.addLog(entry.level === 'error' ? 'error' : 'warning', `[server] ${entry.text || ''}`);
        }
      }
      if (payload.policies) {
        getSecurity().manager.applyPolicies(payload.policies);
      }
      const next = {};
      const cwd = typeof payload.cwd === 'string' ? payload.cwd.trim() : '';
      if (cwd && current.serverInfo && current.serverInfo.cwd !== cwd) {
        next.serverInfo = { ...current.serverInfo, cwd };
      }
      if (Array.isArray(payload.jobs)) {
        const jobs = payload.jobs
          .filter(job => job && Number.isInteger(job.id) && job.status === 'running' && job.background === true)
          .map(job => ({
            id: job.id,
            command: typeof job.command === 'string' ? job.command : '',
            startedAt: Number.isFinite(job.started_at) ? job.started_at : Date.now(),
            lastLine: typeof job.last_line === 'string' ? job.last_line : ''
          }));
        if (JSON.stringify(jobs) !== JSON.stringify(current.commandJobs)) next.commandJobs = jobs;
      }
      let serverRuns = current.serverRuns;
      if (Array.isArray(payload.runs)) {
        const incoming = payload.runs
          .filter(run => run && typeof run.conversation_id === 'string' && typeof run.status === 'string')
          .map(run => ({
            conversationId: run.conversation_id,
            runId: typeof run.run_id === 'string' ? run.run_id : '',
            status: run.status
          }));
        const incomingIds = new Set(incoming.map(run => run.conversationId));
        const optimisticRuns = (current.serverRuns || []).filter(
          run => run?.optimistic && !incomingIds.has(run.conversationId)
        );
        serverRuns = [...incoming, ...optimisticRuns];
        if (JSON.stringify(serverRuns) !== JSON.stringify(current.serverRuns)) next.serverRuns = serverRuns;
      }
      if ('focus_run' in payload) {
        const incomingFocus = payload.focus_run && typeof payload.focus_run === 'object' ? payload.focus_run : null;
        const keepOptimisticFocus = !incomingFocus
          && current.focusRun?.optimistic
          && serverRuns.some(run => run.optimistic && run.conversationId === current.focusRun.conversation_id);
        const focusRun = keepOptimisticFocus ? current.focusRun : incomingFocus;
        if (JSON.stringify(focusRun) !== JSON.stringify(current.focusRun)) next.focusRun = focusRun;
      }
      if (typeof payload.conversations_rev === 'string' && payload.conversations_rev !== current.conversationsRev) {
        next.conversationsRev = payload.conversations_rev;
      }
      if (typeof payload.exit_on_close === 'boolean' && payload.exit_on_close !== current.exitOnClose) next.exitOnClose = payload.exit_on_close;
      if (typeof payload.playwright?.installed === 'boolean') {
        const playwright = { installed: payload.playwright.installed, browserAction: { available: payload.playwright.browserAction?.available === true } };
        if (JSON.stringify(playwright) !== JSON.stringify(current.playwright)) next.playwright = playwright;
      }
      let running = this.liveRunning;
      if (Array.isArray(payload.servers) && JSON.stringify(payload.servers) !== this.liveServers) {
        this.liveServers = JSON.stringify(payload.servers);
        next.externalServers = payload.servers;
        running = payload.servers.filter(server => McpStatus.isRunning(server?.status)).map(server => `${server.id}:${server.toolCount}`).join();
      }
      const externalToolsSig = Array.isArray(payload.externalTools)
        ? payload.externalTools.map(tool => tool?.name || '').join(',')
        : this.liveExternalTools;
      if (Object.keys(next).length === 0 && externalToolsSig === this.liveExternalTools) return false;
      if (Object.keys(next).length > 0) State.set('mcp', next);
      if (running !== this.liveRunning || externalToolsSig !== this.liveExternalTools) {
        this.liveRunning = running;
        this.liveExternalTools = externalToolsSig;
        await this.refreshExternalTools(running !== '' || Boolean(externalToolsSig), payload.externalTools);
      }
      return true;
    }

    async markProxyUnavailable(error) {
      const message = error?.message || String(error || 'MCP connection unavailable');
      await this.disconnectProxy();
      getState().set('mcp', { status: failureStatus(error), error: message });
      return { success: false, error: message };
    }

    async verifyProxyConnection({ timeoutMs = PROBE_TIMEOUT_MS } = {}) {
      if (this.healthCheckPromise) return this.healthCheckPromise;
      const State = getState();
      const current = State.get('mcp');
      if (current.status !== 'connected') return { success: false, skipped: true };
      const run = (async () => {
        const probe = await this.probeTarget(timeoutMs);
        if (!probe.success) {
          await this.markProxyUnavailable(Object.assign(new Error(probe.error), { status: probe.status }));
          return { success: false, probe };
        }
        this.recordProjectContext(probe.serverInfo?.cwd, probe.projectContext);
        State.set('mcp', { status: 'connected', serverInfo: probe.serverInfo, latencyMs: probe.latencyMs, error: null });
        if (probe.policies) getSecurity().manager.applyPolicies(probe.policies);
        await this.applyLiveState(probe.liveState);
        return { success: true, probe };
      })();
      this.healthCheckPromise = run;
      try {
        return await run;
      } finally {
        this.healthCheckPromise = null;
      }
    }

    /**
     * Activa o detiene el seguimiento del servidor local: long-poll (`since_rev`, `wait_ms`) mientras
     * está conectado y reintentos de reconexión cada 10 s mientras está caído.
     */
    setLiveStateWatch(enabled) {
      if (!enabled) {
        this.liveWatchAbort?.abort();
        this.liveWatchAbort = null;
        this.liveStateRev = '';
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        return;
      }
      if (!this.liveWatchAbort) {
        this.liveWatchAbort = new AbortController();
        this.scheduleLiveWatch();
      }
    }

    /** Corta la espera del latido en curso para que la siguiente lectura empiece sin `since_rev`. */
    restartLiveWait() {
      this.liveStateRev = '';
      this.heartbeatRequestAbort?.abort();
    }

    scheduleLiveWatch() {
      const watch = this.liveWatchAbort;
      if (!watch) return;
      if (this.isProxyConnected()) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        if (!this.heartbeatLoop) {
          this.heartbeatLoop = this.runHeartbeatLoop(watch.signal).finally(() => {
            this.heartbeatLoop = null;
            this.scheduleLiveWatch();
          });
        }
        return;
      }
      if (this.target && !this.reconnectTimer) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.sendHeartbeat().finally(() => this.scheduleLiveWatch());
        }, RECONNECT_INTERVAL_MS);
      }
    }

    async runHeartbeatLoop(signal) {
      await Utils.delay(0, signal);
      await Utils.runLongPoll({
        signal,
        idleDelayMs: RECONNECT_INTERVAL_MS,
        poll: () => this.heartbeatStep(signal),
        // Un latido fallido comprueba la conexión: si se perdió, toca reconectar.
        onError: async () => {
          await this.verifyProxyConnection();
          return !this.isProxyConnected();
        }
      });
    }

    async heartbeatStep(signal) {
      if (!this.isProxyConnected()) return { stop: true };
      const request = new AbortController();
      this.heartbeatRequestAbort = request;
      const prevRev = this.liveStateRev;
      const seq = ++this.liveStateSeq;
      const focusId = getState().get('sessions')?.activeId || null;
      const params = {
        log_seq: this.serverLogSeq,
        ...(focusId ? { focus_conversation_id: focusId } : {}),
        ...(prevRev ? { since_rev: prevRev, wait_ms: HEARTBEAT_WAIT_MS } : {})
      };
      try {
        const payload = await this.requestExternalControl('zerochat/heartbeat', params, {
          timeoutMs: HEARTBEAT_TIMEOUT_MS,
          signal: AbortSignal.any([signal, request.signal])
        });
        if (seq === this.liveStateSeq && !request.signal.aborted && !signal.aborted) await this.applyLiveState(payload);
        return { changed: typeof payload?.rev === 'string' && payload.rev !== prevRev };
      } catch (error) {
        if (request.signal.aborted && !signal.aborted) return { changed: true };
        throw error;
      } finally {
        if (this.heartbeatRequestAbort === request) this.heartbeatRequestAbort = null;
      }
    }

    /** Al volver a la pestaña se relee enseguida el estado vivo o se reconecta, en cualquier modo de servidor. */
    async onPageVisible() {
      if (this.isProxyConnected() || this.target) await this.sendHeartbeat();
    }

    /**
     * Conecta con zerochat.py en el host y puerto indicados, registra sus herramientas y publica el
     * estado vivo de initialize. Con silentOnFailure (la comprobación del arranque) un servidor apagado
     * deja el estado en 'disconnected' en lugar de 'error'. Con sesión, el latido (o la vuelta a la
     * pestaña) vigila este destino aunque falle: conecta en cuanto el servidor arranca o vuelve.
     */
    /** Sondea el destino de la conexión con el token de la sesión. */
    probeTarget(timeoutMs = PROBE_TIMEOUT_MS) {
      const headers = { ...proxyHeaders(this.target.proxyKey), ...projectHeaders() };
      if (!headers['X-ZeroChat-Project'] && this.initialProject) {
        headers['X-ZeroChat-Project'] = encodeURIComponent(this.initialProject);
      }
      return probeConnection(this.target.url, { timeoutMs, token: this.sessionToken, headers });
    }

    /**
     * Conecta con zerochat.py en `url` (con `proxyKey`, a través del proxy inverso), registra sus
     * herramientas y publica el estado vivo de initialize. Un 401 deja el estado en 'login_required'.
     * Con silentOnFailure (la conexión del arranque) un servidor apagado deja el estado en
     * 'disconnected' en lugar de 'error'. El latido (o la vuelta a la pestaña) vigila este destino
     * aunque falle: conecta en cuanto el servidor arranca o vuelve.
     */
    async connectProxy({ url, proxyKey = null, timeoutMs = PROBE_TIMEOUT_MS, silentOnFailure = false, token = null, reconcile = false }) {
      if (token) this.setSessionToken(token);
      this.target = { url, proxyKey };
      this.setLiveStateWatch(true);
      const State = getState();
      if (!silentOnFailure) State.set('mcp', { status: 'connecting', endpoint: url, error: null });

      const probe = await this.probeTarget(timeoutMs);
      if (!probe.success) {
        if (this.clients.has(PROXY_ID)) await this.disconnectProxy();
        const status = probe.status === 401 ? 'login_required' : silentOnFailure ? 'disconnected' : 'error';
        State.set('mcp', {
          status,
          endpoint: url,
          error: status === 'disconnected' ? null : probe.error,
          latencyMs: status === 'disconnected' ? null : probe.latencyMs,
          ...LIVE_RESET
        });
        return { success: false, available: false, probe, error: probe.error };
      }

      this.dropClient(PROXY_ID);
      const client = new McpClient({ id: PROXY_ID, name: probe.serverInfo.name || 'zerochat', url, token: this.sessionToken, headers: proxyHeaders(proxyKey) });
      let tools = [];
      let error = null;
      try {
        tools = await this.registerClient(client, {
          tools: probe.tools,
          onTransportFailure: failure => this.markProxyUnavailable(failure)
        });
        getSecurity().manager.setMcpClient(client);
        getSecurity().manager.applyPolicies(probe.policies);
      } catch (err) {
        error = err.message;
      }

      this.recordProjectContext(probe.serverInfo?.cwd, probe.projectContext);
      this.applyProjectEnvironment(probe.serverInfo?.cwd, probe.projectEnvironment);
      State.set('mcp', {
        status: error ? 'error' : 'connected',
        endpoint: url,
        serverInfo: probe.serverInfo,
        tools,
        latencyMs: probe.latencyMs,
        error
      });
      if (error) return { success: false, available: true, probe, error, tools };
      this.initialProject = '';

      // initialize trae los servicios externos y el resto del estado vivo.
      this.liveServers = null;
      this.liveRunning = null;
      this.liveExternalTools = null;
      await this.applyLiveState(probe.liveState);
      this.scheduleLiveWatch();
      if (reconcile) await this.reconcileProjectServers();
      if (this.profileSyncHandler && probe.liveState?.serverId) {
        await this.profileSyncHandler(probe.liveState.serverId);
      }
      return { success: true, available: true, probe, tools };
    }

    /**
     * Desconecta el servidor local y sus servicios externos y deja el estado en desconectado.
     */
    async disconnectProxy() {
      this.dropClient(PROXY_ID);
      this.restartLiveWait();
      this.serverLogSeq = 0;
      this.projectSnapshot = null;
      getProfiles().clearSessionProfile();
      getState().set('mcp', { status: 'disconnected', latencyMs: null, error: null, ...LIVE_RESET });
      return { success: true };
    }

    /**
     * Lee de inmediato el latido (zerochat/heartbeat) y publica su estado vivo; devuelve lo leído o falla
     * si el servidor no responde.
     */
    async readLiveState() {
      const seq = ++this.liveStateSeq;
      const focusId = getState().get('sessions')?.activeId || null;
      const params = {
        log_seq: this.serverLogSeq,
        ...(focusId ? { focus_conversation_id: focusId } : {})
      };
      const payload = await this.requestExternalControl('zerochat/heartbeat', params, { timeoutMs: HEARTBEAT_TIMEOUT_MS });
      if (seq !== this.liveStateSeq) return payload;
      // Otra pestaña, el modelo o una instalación pueden haber cambiado el estado del servidor.
      await this.applyLiveState(payload);
      return payload;
    }

    /**
     * Comprueba o refresca de inmediato el estado del servidor local (p. ej. al volver a la pestaña).
     * Conectado, publica su estado vivo (`applyLiveState`) y, si no responde, comprueba la conexión.
     * Sin conexión, sondea el destino y reconecta si responde.
     */
    async sendHeartbeat() {
      if (this.heartbeatCheckInFlight) return;
      this.heartbeatCheckInFlight = true;
      let reconnect = false;
      try {
        if (this.isProxyConnected()) {
          try {
            await this.readLiveState();
          } catch (_) {
            await this.verifyProxyConnection();
          }
        } else if (this.target) {
          const probe = await this.probeTarget();
          reconnect = probe.success;
          // Muestra la causa actual: tras un reinicio otro día, el 401 del token caducado y no el fallo de red anterior.
          const status = failureStatus(probe);
          const current = getState().get('mcp');
          if (!probe.success && (probe.error !== current.error || status !== current.status)) getState().set('mcp', { status, error: probe.error });
        }
      } finally {
        this.heartbeatCheckInFlight = false;
      }
      // Fuera del bloqueo, para que connectProxy publique el estado vivo de la nueva conexión.
      if (reconnect) await this.connectProxy({ ...this.target, silentOnFailure: true, reconcile: true });
    }

    /**
     * La carpeta del proyecto de la pestaña ya no existe: vuelve al proyecto por defecto del servidor
     * (initialize lo devuelve cuando falta la carpeta) y avisa con `onProjectLost`, que fija la interfaz.
     * Las conversaciones del proyecto perdido se quedan sin herramientas locales.
     */
    recoverLostProject() {
      // Varias peticiones pueden fallar a la vez: una sola recuperación y un solo aviso.
      this.projectRecovery ||= (async () => {
        const lost = getState().get('mcp').serverInfo?.cwd || '';
        const probe = await this.probeTarget();
        if (!probe.success) {
          await this.verifyProxyConnection();
          return false;
        }
        this.recordProjectContext(probe.serverInfo?.cwd, probe.projectContext);
        this.applyProjectEnvironment(probe.serverInfo?.cwd, probe.projectEnvironment);
        getState().set('mcp', { serverInfo: probe.serverInfo });
        getSecurity().manager.applyPolicies(probe.policies);
        await this.applyLiveState(probe.liveState);
        await this.reconcileProjectServers();
        this.onProjectLost?.({ project: lost, fallback: probe.serverInfo?.cwd || '' });
        return true;
      })().finally(() => { this.projectRecovery = null; });
      return this.projectRecovery;
    }

    /**
     * Se identifica en el destino de la conexión con el usuario y la contraseña de la cuenta del
     * sistema que ejecuta zerochat.py (zerochat/login) y devuelve el token diario. La contraseña no se
     * guarda. Un error de identificación lleva en `rpcError` su código (-32001 fallo, -32002 bloqueo).
     */
    async login(user, password) {
      const client = new McpClient({ url: this.target.url, headers: proxyHeaders(this.target.proxyKey) });
      const result = await client.request('zerochat/login', { user, password });
      if (typeof result?.token !== 'string' || !result.token) throw new Error('The local server did not return a session token.');
      return result.token;
    }

    /** Petición de control al servidor local (comandos, servicios externos, proyecto). */
    async requestExternalControl(method, params = {}, options = {}) {
      const client = this.clients.get(PROXY_ID);
      if (!client) throw new Error('The local tool server is not connected.');
      try {
        return await client.request(method, params, options);
      } catch (error) {
        // El servidor rechaza la petición antes de atenderla: tras volver al proyecto por defecto se repite.
        if (error?.rpcError?.code !== PROJECT_GONE_CODE || !await this.recoverLostProject()) throw error;
        return client.request(method, params, options);
      }
    }

    /** Comprueba si el proxy del backend local está conectado y activo. */
    isProxyConnected() {
      const State = getState();
      return this.clients.has(PROXY_ID) && State.get('mcp')?.status === 'connected';
    }

    /**
     * Descarga un recurso web a través del backend local autorizado. La petición de control espera
     * un margen sobre el plazo HTTP para recibir el error de plazo del propio backend.
     */
    async fetchWebResource(url, { accept, timeoutMs, maxBytes, binary }) {
      return this.requestExternalControl('zerochat/web/fetch', {
        url,
        accept,
        timeout_s: timeoutMs / 1000,
        max_bytes: maxBytes,
        binary
      }, { timeoutMs: timeoutMs + WEB_FETCH_CONTROL_MARGIN_MS });
    }

    /** Vuelve a leer del servidor los comandos en marcha, tras lanzar o detener alguno. */
    async refreshCommandJobs() {
      try {
        const result = await this.requestExternalControl('zerochat/jobs/list', {});
        return await this.applyLiveState({ jobs: result?.jobs });
      } catch (_) {
        return false;
      }
    }

    /**
     * Nota en inglés para el modelo con los comandos en segundo plano de esta conversación que
     * han terminado sin que los haya visto terminar. Vacía si no hay ninguno.
     */
    async buildCommandNotes(messages) {
      return getCommandCard().buildCommandNotes(
        messages,
        ids => this.requestExternalControl('zerochat/jobs/report', { ids }, { timeoutMs: 3000 })
      );
    }

    /** Cambia el proyecto de esta pestaña (las demás siguen en el suyo): a petición del usuario o al abrir una conversación de otro proyecto. */
    async setProjectDirectory(path) {
      this.liveStateSeq += 1;
      const result = await this.requestExternalControl('zerochat/project/set_directory', { path });
      this.liveStateSeq += 1;
      this.restartLiveWait();
      this.recordProjectContext(result?.cwd, result?.projectContext);
      this.applyProjectEnvironment(result?.cwd, result?.projectEnvironment);
      await this.applyLiveState({ cwd: result?.cwd, policies: result?.policies });
      await this.reconcileProjectServers();
      return result;
    }

    /** Borra los datos de ZeroChat del proyecto actual y, si se confirma, también su directorio en disco. */
    async deleteProjectDirectory({ deleteDirectory = false, confirmPath = '' } = {}) {
      this.liveStateSeq += 1;
      const result = await this.requestExternalControl('zerochat/project/delete', { deleteDirectory, confirmPath });
      // Sin carpeta de respaldo (la carpeta sigue en disco) se recarga la misma: políticas y entorno ya borrados.
      const nextDir = result?.fallback || directoryOfProject(currentProject());
      if (nextDir) {
        await this.setProjectDirectory(nextDir);
      }
      return result;
    }

    listProjectSecrets() {
      return this.requestExternalControl('zerochat/project/secrets/list', {});
    }

    setProjectSecret(name, value) {
      return this.requestExternalControl('zerochat/project/secrets/set', { name, value });
    }

    deleteProjectSecret(name) {
      return this.requestExternalControl('zerochat/project/secrets/delete', { name });
    }

    checkProjectWrite(conversationId = null) {
      return this.requestExternalControl('zerochat/security/check_project_write', {
        ...(conversationId ? { conversation_id: conversationId } : {})
      });
    }

    /**
     * Lanza en segundo plano en el servidor local un turno de continuación (`zerochat --conversation <id>`).
     * Actualiza el estado vivo de `serverRuns` y mantiene activo el seguimiento por long-poll.
     */
    async startServerRun({ conversationId, profile, prompt = null, toolSecurity = null, subagents = false, reasoning = null, allowProjectWrite = false }) {
      const params = {
        conversation_id: conversationId,
        profile,
        ...(prompt ? { prompt } : {}),
        ...(toolSecurity ? { tool_security: toolSecurity } : {}),
        ...(subagents === true ? { subagents: true } : {}),
        ...(typeof reasoning === 'string' && reasoning ? { reasoning } : {}),
        ...(allowProjectWrite === true ? { allow_project_write: true } : {})
      };
      const result = await this.requestExternalControl('zerochat/run/start', params);
      this.liveStateSeq += 1;
      const State = getState();
      const current = State.get('mcp');
      const runEntry = {
        conversationId: result?.conversation_id || conversationId,
        runId: result?.run_id || '',
        status: result?.status || 'running'
      };
      const nextRuns = [
        ...current.serverRuns.filter(item => item.conversationId !== runEntry.conversationId),
        runEntry
      ];
      const nextState = { serverRuns: nextRuns };
      if (State.get('sessions')?.activeId === runEntry.conversationId) {
        nextState.focusRun = {
          conversation_id: runEntry.conversationId,
          run_id: runEntry.runId,
          status: runEntry.status,
          step_text: ''
        };
      }
      State.set('mcp', nextState);
      this.setLiveStateWatch(Boolean(this.target));
      return result;
    }

    /** Cancela una ejecución de conversación en marcha en el servidor local (`zerochat/run/cancel`). */
    async cancelServerRun(conversationId) {
      const result = await this.requestExternalControl('zerochat/run/cancel', { conversation_id: conversationId });
      await this.readLiveState().catch(() => { /* la espera del estado vivo lo trae en cuanto el servidor responda */ });
      return result;
    }

    /** Carga los perfiles de conexión almacenados en el backend local (SQLite). */
    async listServerProfiles() {
      const client = this.clients.get(PROXY_ID);
      if (!client) throw new Error('No local server connection.');
      const result = await client.request('zerochat/profiles/list', {});
      return Array.isArray(result?.profiles) ? result.profiles : [];
    }

    /** Guarda (crea o actualiza) un perfil en el backend local. */
    async saveServerProfile(profileData) {
      const client = this.clients.get(PROXY_ID);
      if (!client) throw new Error('No local server connection.');
      const result = await client.request('zerochat/profiles/save', { profile: profileData });
      if (!result?.profile) throw new Error('Invalid profile response from server.');
      return result.profile;
    }

    /** Elimina un perfil en el backend local. */
    async deleteServerProfile(profileId) {
      const client = this.clients.get(PROXY_ID);
      if (!client) throw new Error('No local server connection.');
      const result = await client.request('zerochat/profiles/delete', { id: profileId });
      return result?.deleted === true;
    }

    /**
     * Perfil del servidor con su API key, solo para abrirlo en el editor al pulsar el usuario Editar: el listado
     * no lleva claves (hasApiKey) y el servidor deja constancia de esta entrega en su registro.
     */
    async revealServerProfile(profileId) {
      const client = this.clients.get(PROXY_ID);
      if (!client) throw new Error('No local server connection.');
      const result = await client.request('zerochat/profiles/reveal', { id: profileId });
      if (!result?.profile) throw new Error('Invalid profile response from server.');
      return result.profile;
    }

    /** Sincroniza el repositorio de perfiles del navegador con el servidor conectado (`serverId`). */
    async syncProfiles(serverId, options = {}) {
      if (!serverId || typeof serverId !== 'string') return null;
      if (this.profileSyncPromise) return this.profileSyncPromise;
      const client = this.clients.get(PROXY_ID);
      if (!client) return null;
      const run = (async () => {
        const result = await getProfiles().syncWithBackend({
          serverId,
          listRemote: () => this.listServerProfiles(),
          saveRemote: profileData => this.saveServerProfile(profileData),
          revealRemote: id => this.revealServerProfile(id),
          ...options
        });
        if (!result?.cancelled) getConfig().refreshActiveProfile();
        return result;
      })();
      this.profileSyncPromise = run;
      try {
        return await run;
      } finally {
        this.profileSyncPromise = null;
      }
    }

    /**
     * Solicita al backend abrir el visor externo de diffs para un fichero; con `commitFallback`,
     * si no hay cambios pendientes, el del último commit que lo modificó.
     */
    async openFileDiff(path, commitFallback = false) {
      return this.requestExternalControl('zerochat/diff/open', { path, commit_fallback: commitFallback });
    }

    /** Deja `tool` como visor gráfico global de Git; con webdiff puede instalarlo antes, de ahí el plazo amplio. */
    async configureDiffTool(tool) {
      return this.requestExternalControl('zerochat/diff/configure', { tool }, { timeoutMs: DIFF_TOOL_SETUP_TIMEOUT_MS });
    }

    refreshExternalTools(anyRunning, rawTools) {
      return getMcpExternal().refreshExternalTools(this, anyRunning, rawTools, {
        externalProviderId: EXTERNAL_PROVIDER_ID,
        proxyId: PROXY_ID,
        McpToolProvider,
        summarizeTool
      });
    }

    startExternalServer(serverId, onWait) {
      return getMcpExternal().startExternalServer(this, serverId, onWait);
    }

    stopExternalServer(serverId) {
      return getMcpExternal().stopExternalServer(this, serverId);
    }

    configureExternalServer(serverId, options) {
      return getMcpExternal().configureExternalServer(this, serverId, options);
    }

    setExternalServerSecret(serverId, name, value) {
      return getMcpExternal().setExternalServerSecret(this, serverId, name, value);
    }

    runExternalServerAction(serverId, action) {
      return getMcpExternal().runExternalServerAction(this, serverId, action);
    }

    withExternalServerStopped(serverId, action) {
      return getMcpExternal().withExternalServerStopped(this, serverId, action);
    }

    reconcileProjectServers(appConfig, servers) {
      return getMcpExternal().reconcileProjectServers(this, appConfig, servers);
    }
  }

  const manager = new McpManager();

  return {
    McpClient,
    proxyHeaders,
    McpToolProvider,
    McpManager,
    probeConnection,
    publicToolName,
    errorReason,
    playwrightInstalled,
    browserActionAvailable,
    localToolsAvailable,
    manager,
    projectOfDirectory,
    directoryOfProject,
    currentProject,
    withCommandJobStop,
    PROXY_ID,
    PROJECT_GONE_CODE,
    LOCAL_COMMAND_TOOL
  };
});
