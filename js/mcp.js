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
    module.exports = factory(require('./utils.js'), require('./icons.js'), require('./defaults.js'), require('./mcp-external.js'), require('./mcp-results.js'));
  } else {
    root.ChatMCP = factory(root.ChatUtils, root.ChatIcons, root.ChatDefaults, root.ChatMcpExternal, root.ChatMcpResults);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, Icons, Defaults, McpStatus, McpResults) {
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

  // Identificador del servidor local en las herramientas (mcpServerId) y sus dos proveedores en el registro.
  const LOCAL_SERVER_ID = 'mcp_proxy';
  const LOCAL_PROVIDER_ID = 'mcp_prov_mcp_proxy';
  const EXTERNAL_PROVIDER_ID = 'mcp_prov_mcp_external';
  const DEFAULT_TIMEOUT_MS = 15000;
  const REQUEST_GZIP_MIN_BYTES = 8192;
  const LOCAL_COMMAND_TOOL = 'run_command';
  const LOCAL_WAIT_TOOL = 'check_command';
  const LOCAL_AGENT_WAIT_TOOL = 'check_agents';
  // Tope de cada petición HTTP de espera (debajo del headersTimeout de 300 s de undici) y tope total encadenado.
  const TOOL_WAIT_CHUNK_SECONDS = 240;
  const TOOL_LONG_WAIT_MAX_SECONDS = 1800;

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
  const PLAYWRIGHT_SERVER_ID = 'playwright';

  /** Playwright del servicio instalado según el último latido; null mientras no se sabe. */
  const playwrightInstalled = () => getState().get('mcp').playwright?.installed ?? null;
  // El pulso en reposo queda por debajo del watchdog de 60 s.
  const HEARTBEAT_IDLE_MS = 25000;
  const HEARTBEAT_BUSY_MS = 1000;
  const HEARTBEAT_TIMEOUT_MS = 4500;
  const HEARTBEAT_PEER_GRACE_MS = 500;
  const RECONNECT_INTERVAL_MS = 10000;
  // Código con el que el servidor avisa de que la carpeta del proyecto de la pestaña ya no existe.
  const PROJECT_GONE_CODE = -32003;
  // Plazo de los sondeos al servidor local (conexión, comprobación y reconexión), holgado para túneles y redes lentas.
  const PROBE_TIMEOUT_MS = 4500;
  // Lo que el servidor local informa en vivo, vacío mientras no hay conexión.
  const LIVE_RESET = Object.freeze({ serverInfo: null, tools: [], externalServers: [], externalTools: [], commandJobs: [], exitOnClose: false, playwright: null, serverRuns: [], conversationsRev: '' });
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

  /**
   * Sondea de forma no destructiva un endpoint MCP para verificar conectividad y latencia.
   */
  async function probeConnection(url, options = {}) {
    const timeoutMs = options.timeoutMs ?? 4000;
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
          skills: initResult.skills,
          projectEnvironment: initResult.projectEnvironment,
          instructions: initResult.instructions,
          heartbeatProjectLimit: initResult.heartbeatProjectLimit,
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

  /** Comprime con gzip un cuerpo JSON grande si CompressionStream está disponible y reduce su tamaño. */
  async function compressRequestBody(text) {
    if (typeof CompressionStream !== 'function' || typeof Response !== 'function' || typeof Blob !== 'function') return null;
    try {
      const raw = new TextEncoder().encode(text);
      const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'));
      const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
      return compressed.byteLength < raw.byteLength ? compressed : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Cliente de Protocolo MCP (Model Context Protocol) basado en JSON-RPC 2.0 sobre HTTP.
   */
  class McpClient {
    constructor(config = {}) {
      this.id = config.id || `mcp_server_${Date.now()}`;
      this.name = config.name || 'MCP Server';
      this.url = (config.url || '').trim().replace(/\/+$/, '');
      this.headers = config.headers || {};
      this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      this.token = config.token || null;
      this.requestId = 1;
      this.serverCapabilities = null;
      this.serverInfo = null;
    }

    /** Solo el servidor local procesa llamadas internas con privilegios de sistema. */
    get isLocalServer() {
      return this.id === LOCAL_SERVER_ID;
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
      // Con proxy inverso, `this.headers` sobrescribe Authorization con la clave del proxy; el token sigue en X-ZeroChat-Token.
      return Object.assign(headers, this.headers, this.isLocalServer ? projectHeaders() : {});
    }

    buildRequestHeaders(options) {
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
      const jsonBody = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      const headers = this.buildRequestHeaders(options);
      let body = jsonBody;
      if (method !== 'zerochat/login' && jsonBody.length >= REQUEST_GZIP_MIN_BYTES) {
        const compressed = await compressRequestBody(jsonBody);
        if (compressed) {
          body = compressed;
          headers['Content-Encoding'] = 'gzip';
        }
      }
      // Con señal propia (las herramientas) cancela quien llama: un comando puede durar minutos.
      const res = await fetchWithTimeout(this.url, {
        method: 'POST',
        headers,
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
        policies: result?.policies || result?.liveState?.policies || null,
        projectContext: result?.projectContext || null,
        skills: result?.skills || null,
        projectEnvironment: result?.projectEnvironment || null,
        instructions: result?.instructions || null,
        heartbeatProjectLimit: result?.heartbeatProjectLimit,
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

  /**
   * Encadena llamadas HTTP de espera (<= TOOL_WAIT_CHUNK_SECONDS) para check_command y check_agents cuando el modelo
   * pide wait_seconds > 240 s, sin despertar al modelo entre tramos y respetando el headersTimeout de Node/navegadores.
   */
  async function callLongWait(client, toolName, args, callOptions) {
    const requested = Number(args?.wait_seconds);
    if (!Number.isFinite(requested) || requested <= TOOL_WAIT_CHUNK_SECONDS) {
      return client.callTool(toolName, args, callOptions);
    }
    let remaining = Math.min(Math.floor(requested), TOOL_LONG_WAIT_MAX_SECONDS);
    let totalWaited = 0;
    let lastResult = null;
    while (remaining > 0) {
      const chunk = Math.min(remaining, TOOL_WAIT_CHUNK_SECONDS);
      remaining -= chunk;
      const options = remaining > 0
        ? { ...callOptions, meta: { ...callOptions.meta, zerochatIntermediateWait: true } }
        : callOptions;
      lastResult = await client.callTool(toolName, { ...args, wait_seconds: chunk }, options);
      let parsed;
      try { parsed = JSON.parse(lastResult.content); } catch (_) { return lastResult; }
      if (!Number.isFinite(parsed?.waited_s)) return lastResult;
      totalWaited += parsed.waited_s;
      // Un servidor anterior puede entregar ya datos consumidos. No descartarlos en otro tramo.
      if (parsed.returned_because !== 'wait_elapsed' || !remaining || callOptions.signal?.aborted
          || parsed.wait_continues !== true) {
        parsed.waited_s = Math.round(totalWaited * 10) / 10;
        const serialized = JSON.stringify(parsed);
        return { ...lastResult, content: serialized, rawResult: parsed };
      }
    }
    return lastResult;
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
   * Proveedor de AgentCore con las herramientas del servidor local: las suyas (sin metadata.mcpServerId) o las de
   * los servicios MCP externos que gestiona, todas por el mismo cliente.
   */
  class McpToolProvider {
    constructor(client, { id, onTransportFailure = null }) {
      this.client = client;
      this.id = id;
      this.onTransportFailure = onTransportFailure;
      this.cachedTools = [];
    }

    /**
     * Descubre las herramientas remotas del servidor MCP y las transforma en instancias Tool.
     */
    async discoverTools(options = {}) {
      const { Tool } = getAgentCore();
      const rawTools = Array.isArray(options.tools) ? options.tools : await this.client.listTools(options);
      const toolInstances = [];
      const seenNames = new Set();

      for (const rt of rawTools) {
        const external = Boolean(rt.metadata?.mcpServerId);
        const isLocal = !external;
        const sourceServer = external ? rt.metadata.mcpServerId : LOCAL_SERVER_ID;
        const serverName = external ? sourceServer : this.client.name;
        const toolName = external ? rt.metadata.originalName : rt.name;
        // run_command del servidor local: tarjeta propia y detención del comando al abortar.
        const isLocalCommand = isLocal && toolName === LOCAL_COMMAND_TOOL;
        // check_command: su tarjeta muestra la espera y abortar el turno corta la espera, no el comando.
        const isLocalWait = isLocal && toolName === LOCAL_WAIT_TOOL;
        const isLocalAgentWait = isLocal && toolName === LOCAL_AGENT_WAIT_TOOL;
        const usesBrowser = (isLocal && getAgentCore().PLAYWRIGHT_LOCAL_TOOLS.has(toolName)) || (external && sourceServer === PLAYWRIGHT_SERVER_ID);
        // check_agents, launch_agent…: el servidor las marca; se encienden con «Subagentes», no en Ajustes.
        const isController = isLocal && rt.metadata?.controller === true;
        // knowledge_*: el servidor las marca y no se registran; las nativas del mismo nombre las llaman (o mezclan con la
        // rama del navegador), así que su dueño en ToolRegistry no cambia al conectar ni al desconectar.
        if (isLocal && rt.metadata?.knowledge === true) continue;
        const namespacedName = publicToolName(isLocal ? null : sourceServer, toolName);
        if (external && rt.name !== namespacedName) throw new Error('Invalid external MCP public name');
        if (seenNames.has(namespacedName)) throw new Error('Duplicate MCP public name');
        seenNames.add(namespacedName);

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
          isAvailable: config => (!isLocal || localToolsAvailable())
            && (!isController || config?.subagents === true),
          // Un servicio externo declara en su service.json si la herramienta empieza activada.
          settings: { showInSettings: !isController, defaultEnabled: !external || rt.metadata?.enabledByDefault !== false },
          metadata: {
            iconSvg: Icons.get('plug', { size: 14 }),
            mcpServerName: serverName,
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
              const callOptions = {
                signal: context.signal,
                timeoutMs: options.timeoutMs,
                meta: Object.keys(meta).length ? meta : undefined
              };
              const invoke = () => (isLocalWait || isLocalAgentWait
                ? callLongWait(this.client, rt.name, args, callOptions)
                : this.client.callTool(rt.name, args, callOptions));
              return await withCommandJobStop(this.client, jobKey, context.signal, invoke, isLocalWait ? 'zerochat/jobs/end_wait' : undefined);
            } catch (error) {
              if (isTransportFailure(error)) await this.onTransportFailure?.(error);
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
              : getToolCards().createMcpToolView(toolName, serverName, isLocal && FILE_WRITE_TOOLS.has(toolName))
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
      // Cliente del servidor local conectado, o null.
      this.client = null;
      this.sessionToken = null;
      this.healthCheckPromise = null;
      this.projectRecovery = null;
      // Destino de la conexión ({ url, proxyKey }), que se vigila aunque la conexión falle.
      this.target = null;
      this.liveWatchAbort = null;
      this.heartbeatRefresh = null;
      this.liveTimer = null;
      this.liveChannel = null;
      this.livePeers = new Map();
      this.liveProjectLimit = 0;
      this.liveMinSnapshotTime = 0;
      this.liveBusy = false;
      this.heartbeatCheckInFlight = false;
      this.liveStateSeq = 0;
      this.liveStateRev = '';
      this.liveToolsRev = '';
      this.localConversationsRev = '';
      this.serverLogSeq = 0;
      this.connectSeq = 0;
      this.connectInFlight = 0;
      this.externalToolsSeq = 0;
      // Últimos servicios externos que informó el servidor, para no pisar en cada latido lo que la
      // interfaz muestra de una acción en curso, y cuáles estaban en marcha.
      this.liveServers = null;
      this.liveRunning = null;
      this.liveExternalTools = null;
      this.projectSnapshot = null;
      this.skillsSnapshot = null;
      this.profileSyncHandler = null;
      this.profileSyncPromise = null;
      // Proyecto de esta pestaña (?project= inicial o último cwd confirmado): se reenvía al reconectar al mismo servidor.
      this.tabProject = '';
    }

    /** Registra la revisión devuelta por una mutación propia para que el siguiente latido no recargue la lista entera. */
    recordLocalConversationsRev(rev) {
      if (typeof rev === 'string' && rev) this.localConversationsRev = rev;
    }

    /** Devuelve true si `rev` corresponde a la última mutación de esta misma pestaña y la consume. */
    consumeLocalConversationsRev(rev) {
      if (!rev || rev !== this.localConversationsRev) return false;
      this.localConversationsRev = '';
      return true;
    }

    /** Proyecto pedido en la URL de la pestaña al abrirla, antes de conectar con el servidor. */
    setInitialProject(project) {
      this.tabProject = typeof project === 'string' ? project.trim() : '';
    }

    /** Instantánea del contexto de proyecto entregada por initialize o set_directory para `cwd`, de un solo uso. */
    recordProjectContext(cwd, data) {
      this.projectSnapshot = data ? { cwd: cwd || '', data } : null;
    }

    /** Instantánea del catálogo de skills entregada por initialize o set_directory para `cwd`, de un solo uso. */
    recordSkills(cwd, data) {
      this.skillsSnapshot = data ? { cwd: cwd || '', data } : null;
    }

    /** Aplica las instantáneas de proyecto entregadas por initialize o set_directory. */
    applyProjectSnapshot(cwd, data = {}, { applyEnvironment = true } = {}) {
      this.recordProjectContext(cwd, data.projectContext);
      this.recordSkills(cwd, data.skills);
      if (applyEnvironment) this.applyProjectEnvironment(cwd, data.projectEnvironment);
      if (data.policies) getSecurity().manager.applyPolicies(data.policies);
    }

    /**
     * Aplica y respalda el entorno guardado por el servidor para `cwd` (`general` si vacío). Las ramas RAG activas
     * cuyo fichero ya no existe (fuera de `serverRagBranches`, p. ej. borradas a mano) salen de la selección del
     * proyecto sin pedir la lista de ramas; aún sin estado conectado (connect) basta con tener la sesión.
     */
    applyProjectEnvironment(cwd, env) {
      if (!env || typeof env !== 'object') return;
      const project = projectOfDirectory(cwd);
      const { serverRagBranchIds, serverRagBranches } = getConfig().applyProjectEnvironment(project, env);
      if (!env.saved || !this.client) return;
      const kept = serverRagBranchIds.filter(id => serverRagBranches.some(branch => branch.id === id));
      if (kept.length === serverRagBranchIds.length) return;
      getConfig().updateRuntime({ serverRagBranchIds: kept });
      this.writeProjectEnvironment(project, { serverRagBranchIds: kept })
        .catch(error => console.warn('[MCP] Could not persist pruned server RAG branches:', error));
    }

    /** Guarda en SQLite el entorno del proyecto `project` de la sesión y lo respalda en el navegador. */
    async writeProjectEnvironment(project, patch) {
      const Config = getConfig();
      const res = await this.request('zerochat/project/environment/set', patch);
      if (Array.isArray(res.projectEnvironment?.serverRagBranches)) {
        Config.updateRuntime({ serverRagBranches: res.projectEnvironment.serverRagBranches });
      }
      if (res.skills) this.recordSkills(directoryOfProject(project), res.skills);
      return Config.backupProjectEnvironment(project, res.projectEnvironment);
    }

    /** Guarda el entorno del proyecto activo en SQLite; sin conexión, en el respaldo local de general. */
    async saveProjectEnvironment(patch) {
      if (this.isConnected()) return this.writeProjectEnvironment(currentProject(), patch);
      const Config = getConfig();
      return Config.backupProjectEnvironment('', { ...Config.getGeneralEnvironment(), ...patch, updatedAt: Date.now() });
    }

    takeProjectContext(cwd) {
      const snapshot = this.projectSnapshot;
      this.projectSnapshot = null;
      return snapshot && snapshot.cwd === cwd ? snapshot.data : null;
    }

    takeSkills(cwd) {
      const snapshot = this.skillsSnapshot;
      this.skillsSnapshot = null;
      return snapshot && snapshot.cwd === cwd ? snapshot.data : null;
    }

    setProfileSyncHandler(handler) {
      this.profileSyncHandler = typeof handler === 'function' ? handler : null;
    }

    setSessionToken(token) {
      this.sessionToken = token ? String(token).trim() : null;
      if (this.client) this.client.token = this.sessionToken;
    }

    /** Suelta el cliente y retira del registro las herramientas del servidor local y de sus servicios externos. */
    dropClient() {
      getSecurity().manager.setMcpClient(null);
      getAgentCore().registry.unregisterProvider(LOCAL_PROVIDER_ID);
      getAgentCore().registry.unregisterProvider(EXTERNAL_PROVIDER_ID);
      this.client = null;
      this.liveToolsRev = '';
    }

    /**
     * Registra las herramientas del cliente recién conectado y lo deja como cliente del servidor local; devuelve
     * los resúmenes de las que ve Ajustes › MCP (las del controlador las enciende «Subagentes» y no piden permiso).
     */
    async registerClient(client, rawTools) {
      const provider = new McpToolProvider(client, { id: LOCAL_PROVIDER_ID, onTransportFailure: failure => this.markUnavailable(failure) });
      const tools = await provider.discoverTools({ tools: rawTools });
      getAgentCore().registry.registerProvider(provider);
      this.client = client;
      return tools.filter(tool => !tool.metadata.controller).map(summarizeTool);
    }

    /** Vuelve a registrar las herramientas de los servicios externos, o las retira si no hay ninguno en marcha. */
    async refreshExternalTools(anyRunning, rawTools) {
      const seq = ++this.externalToolsSeq;
      const registry = getAgentCore().registry;
      registry.unregisterProvider(EXTERNAL_PROVIDER_ID);
      let tools = [];
      if (anyRunning && this.client) {
        try {
          const provider = new McpToolProvider(this.client, { id: EXTERNAL_PROVIDER_ID, onTransportFailure: failure => this.markUnavailable(failure) });
          tools = (await provider.discoverTools({ tools: rawTools })).map(summarizeTool);
          if (seq !== this.externalToolsSeq || !this.client) return;
          registry.registerProvider(provider);
        } catch (error) {
          console.warn('[MCP] Could not list the external MCP tools:', error);
        }
      }
      if (seq !== this.externalToolsSeq) return;
      getState().set('mcp', { externalTools: tools });
    }

    /**
     * Publica en ChatState el estado vivo que informa el servidor local, en initialize, en el latido o
     * en la respuesta de un control: el directorio del proyecto (que siguen el modo proyecto y la regla de lectura por
     * defecto), los comandos en segundo plano en marcha (los esperados ya se ven en su tarjeta), si el
     * servidor se detiene al cerrar el navegador, si Playwright está instalado
     * y los servicios externos, cuyas herramientas se vuelven a registrar si cambian los que están en
     * marcha. Solo lee los campos presentes y solo escribe los que cambian, no en cada latido.
     */
    async applyLiveState(payload) {
      const State = getState();
      const current = State.get('mcp');
      if (current.status !== 'connected' || !payload) return false;
      if (typeof payload.busy === 'boolean') this.liveBusy = payload.busy;
      if (typeof payload.rev === 'string') {
        this.liveStateRev = payload.rev;
      }
      if (typeof payload.externalToolsRev === 'string') {
        this.liveToolsRev = payload.externalToolsRev;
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
      if (cwd) this.tabProject = cwd;
      if (cwd && current.serverInfo && current.serverInfo.cwd !== cwd) {
        next.serverInfo = { ...current.serverInfo, cwd };
      }
      if (Array.isArray(payload.jobs)) {
        const prevJobsById = new Map((current.commandJobs || []).map(job => [job.id, job]));
        const jobs = payload.jobs
          .filter(job => job && Number.isInteger(job.id) && job.status === 'running')
          .map(job => ({
            id: job.id,
            command: typeof job.command === 'string' ? job.command : '',
            startedAt: Number.isFinite(job.started_at) ? job.started_at : (prevJobsById.get(job.id)?.startedAt ?? Date.now()),
            lastLine: typeof job.last_line === 'string' ? job.last_line : '',
            background: job.background === true,
            key: job.key || '',
            outputBytes: Number.isFinite(job.output_bytes) ? job.output_bytes : 0
          }));
        if (JSON.stringify(jobs) !== JSON.stringify(current.commandJobs)) next.commandJobs = jobs;
      }
      if (Array.isArray(payload.runs)) {
        const incoming = payload.runs
          .filter(run => run && typeof run.conversation_id === 'string' && typeof run.status === 'string')
          .map(run => ({
            conversationId: run.conversation_id,
            runId: typeof run.run_id === 'string' ? run.run_id : '',
            status: run.status,
            stepText: run.step_text || '',
            error: run.error || '',
            usage: run.usage ?? null,
            conversationUpdatedAt: run.conversation_updated_at ?? null
          }));
        const incomingIds = new Set(incoming.map(run => run.conversationId));
        const optimisticRuns = (current.serverRuns || []).filter(
          run => run?.optimistic && !incomingIds.has(run.conversationId)
        );
        const serverRuns = [...incoming, ...optimisticRuns];
        if (JSON.stringify(serverRuns) !== JSON.stringify(current.serverRuns)) next.serverRuns = serverRuns;
      }
      if (typeof payload.conversations_rev === 'string' && payload.conversations_rev !== current.conversationsRev) {
        next.conversationsRev = payload.conversations_rev;
      }
      if (typeof payload.exit_on_close === 'boolean' && payload.exit_on_close !== current.exitOnClose) next.exitOnClose = payload.exit_on_close;
      if (typeof payload.playwright?.installed === 'boolean') {
        const playwright = { ...payload.playwright };
        if (JSON.stringify(playwright) !== JSON.stringify(current.playwright)) next.playwright = playwright;
      }
      let running = this.liveRunning;
      const serializedServers = Array.isArray(payload.servers) ? JSON.stringify(payload.servers) : null;
      if (serializedServers !== null && serializedServers !== this.liveServers) {
        this.liveServers = serializedServers;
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

    async markUnavailable(error) {
      const message = error?.message || String(error || 'MCP connection unavailable');
      await this.disconnect();
      getState().set('mcp', { status: failureStatus(error), error: message });
      return { success: false, error: message };
    }

    async verifyConnection({ timeoutMs = PROBE_TIMEOUT_MS } = {}) {
      if (this.healthCheckPromise) return this.healthCheckPromise;
      const State = getState();
      const current = State.get('mcp');
      if (current.status !== 'connected' || !this.target) return { success: false, skipped: true };
      const run = (async () => {
        const probe = await this.probeTarget(timeoutMs);
        if (!probe.success) {
          await this.markUnavailable(Object.assign(new Error(probe.error), { status: probe.status }));
          return { success: false, probe };
        }
        this.tabProject = probe.serverInfo?.cwd || '';
        this.restartLiveWatch();
        if (probe.instructions) getConfig().applyInstructions(probe.instructions);
        this.applyProjectSnapshot(probe.serverInfo?.cwd, probe, { applyEnvironment: false });
        State.set('mcp', { status: 'connected', serverInfo: probe.serverInfo, latencyMs: probe.latencyMs, error: null });
        await this.applyLiveState(probe.liveState);
        await this.openLiveChannel(probe);
        return { success: true, probe };
      })();
      this.healthCheckPromise = run;
      try {
        return await run;
      } finally {
        this.healthCheckPromise = null;
      }
    }

    closeLiveChannel() {
      if (this.liveChannel) {
        this.announceLivePeer('leave');
        this.liveChannel.close();
        this.liveChannel = null;
      }
      this.livePeers.clear();
    }

    /** Coordina pestañas con el mismo destino y credenciales, sin publicarlas en el canal. */
    async openLiveChannel(probe) {
      this.closeLiveChannel();
      if (typeof document === 'undefined' || !globalThis.navigator?.locks || !globalThis.BroadcastChannel
          || !globalThis.crypto?.subtle || !probe.liveState?.serverId) return;
      const client = this.client;
      const identity = JSON.stringify([this.target?.url, this.target?.proxyKey, this.sessionToken, probe.liveState.serverId]);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
      if (this.client !== client || !this.isConnected()) return;
      const key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      this.livePeerId = crypto.randomUUID();
      this.liveProjectLimit = probe.heartbeatProjectLimit || 0;
      this.liveChannel = new BroadcastChannel(`zerochat-live-${key}`);
      this.liveChannel.onmessage = ({ data }) => {
        this.receiveLiveMessage(data).catch(error => console.warn('[MCP] Could not sync live state:', error));
      };
      this.announceLivePeer('join');
    }

    announceLivePeer(kind = 'presence') {
      this.liveChannel?.postMessage({
        kind, peer: this.livePeerId, cwd: this.tabProject, rev: this.liveStateRev,
        toolsRev: this.liveToolsRev, logSeq: this.serverLogSeq
      });
    }

    projectLiveState(payload, primary) {
      if (primary === this.tabProject) return payload;
      const project = payload.project_states?.find(item => item.cwd === this.tabProject);
      if (!project) return null;
      return { ...payload, ...project, jobs: project.jobs, policies: project.policies };
    }

    async receiveLiveMessage(message) {
      if (!message?.peer || !this.liveChannel) return;
      if (message.kind === 'leave') {
        this.livePeers.delete(message.peer);
      } else if (message.kind === 'snapshot') {
        if (message.startedAt < this.liveMinSnapshotTime) return;
        const payload = this.projectLiveState(message.payload, message.cwd);
        if (!payload) return;
        if (payload.gone) {
          await this.recoverLostProject();
          return;
        }
        // El pulso puede traer solo un delta que esta pestaña todavía no tiene como base.
        if ((payload.unchanged && payload.rev !== this.liveStateRev)
            || (payload.externalToolsRev && !payload.externalTools && payload.externalToolsRev !== this.liveToolsRev)) {
          this.announceLivePeer();
          return;
        }
        await this.applyLiveState(payload);
        this.announceLivePeer();
        this.scheduleLiveWatch(this.liveInterval() + HEARTBEAT_PEER_GRACE_MS);
      } else if (message.kind === 'presence' || message.kind === 'join') {
        this.livePeers.set(message.peer, { ...message, seenAt: Date.now() });
        if (message.kind === 'join') this.announceLivePeer();
      }
    }

    liveInterval() {
      const State = getState();
      const mcp = State.get('mcp');
      return State.get('streaming').isGenerating || this.liveBusy || mcp.serverRuns.some(run => run.status === 'running') || mcp.commandJobs.length
        || mcp.externalServers.some(server => ['starting', 'installing'].includes(server.status))
        ? HEARTBEAT_BUSY_MS : HEARTBEAT_IDLE_MS;
    }

    setLiveStateWatch(enabled) {
      if (!enabled) {
        this.liveWatchAbort?.abort();
        this.liveWatchAbort = null;
        this.liveStateRev = '';
        this.liveToolsRev = '';
        this.liveBusy = false;
        this.liveStateSeq += 1;
        clearTimeout(this.liveTimer);
        this.liveTimer = null;
        this.closeLiveChannel();
      } else if (!this.liveWatchAbort) {
        this.liveWatchAbort = new AbortController();
        this.scheduleLiveWatch();
      }
    }

    /** Reprograma un pulso tras una acción sobre el servidor o un cambio de proyecto. */
    restartLiveWatch() {
      this.liveStateSeq += 1;
      this.liveMinSnapshotTime = Date.now();
      this.liveStateRev = '';
      this.announceLivePeer();
      this.scheduleLiveWatch(0);
    }

    scheduleLiveWatch(delay = this.isConnected() ? this.liveInterval() : RECONNECT_INTERVAL_MS) {
      clearTimeout(this.liveTimer);
      this.liveTimer = null;
      if (!this.liveWatchAbort || (this.connectInFlight && !this.isConnected())
          || (!this.isConnected() && !this.target)
          || (typeof document !== 'undefined' && document.hidden && !getState().get('mcp').exitOnClose)) return;
      this.liveTimer = setTimeout(() => {
        this.liveTimer = null;
        this.runLivePulse().catch(error => console.warn('[MCP] Could not refresh live state:', error));
      }, delay);
    }

    async runLivePulse() {
      let delay;
      const watch = this.liveWatchAbort;
      const channel = this.liveChannel;
      try {
        if (!channel || !this.isConnected()) {
          await this.sendHeartbeat();
          return;
        }
        // El cerrojo solo dura el POST. Si una pestaña se oculta o desaparece, otra continúa al vencer su plazo.
        await navigator.locks.request(channel.name, { ifAvailable: true }, async lock => {
          if (channel !== this.liveChannel || watch?.signal.aborted) return;
          if (!lock) {
            delay = HEARTBEAT_BUSY_MS;
            return;
          }
          await this.sendHeartbeat({ coordinated: true });
        });
      } finally {
        if (watch === this.liveWatchAbort && this.liveTimer === null) this.scheduleLiveWatch(delay);
      }
    }

    async onPageVisible() {
      if (this.liveChannel) {
        this.announceLivePeer('join');
        this.scheduleLiveWatch(0);
      } else if (this.isConnected() || this.target) {
        await this.sendHeartbeat();
        this.scheduleLiveWatch();
      }
    }

    onPageVisibilityChange() {
      if (document.hidden) this.scheduleLiveWatch();
      else return this.onPageVisible();
    }

    /** Sondea el destino de la conexión con el token de la sesión. */
    probeTarget(timeoutMs = PROBE_TIMEOUT_MS, { reuseProject = true } = {}) {
      if (!this.target) return Promise.resolve({ success: false, error: 'No MCP target configured', latencyMs: 0 });
      const project = reuseProject ? (this.tabProject || getState().get('mcp').serverInfo?.cwd || '') : '';
      const headers = {
        ...proxyHeaders(this.target.proxyKey),
        ...(project ? { 'X-ZeroChat-Project': encodeURIComponent(project) } : {})
      };
      return probeConnection(this.target.url, { timeoutMs, token: this.sessionToken, headers });
    }

    /**
     * Conecta con zerochat.py en `url` (con `proxyKey`, a través del proxy inverso), registra sus
     * herramientas y publica el estado vivo de initialize. Un 401 deja el estado en 'login_required'.
     * Con silentOnFailure (la conexión del arranque) un servidor apagado deja el estado en
     * 'disconnected' en lugar de 'error'. El latido (o la vuelta a la pestaña) vigila este destino
     * aunque falle: conecta en cuanto el servidor arranca o vuelve.
     */
    async connect({ url, proxyKey = null, timeoutMs = PROBE_TIMEOUT_MS, silentOnFailure = false, token = null, reconcile = false, initialProbe = null }) {
      const seq = ++this.connectSeq;
      this.connectInFlight += 1;
      try {
        if (token) this.setSessionToken(token);
        const switchingServer = Boolean(this.target && this.target.url !== url);
        if (switchingServer) this.tabProject = '';
        this.target = { url, proxyKey };
        this.setLiveStateWatch(false);
        const State = getState();
        if (!silentOnFailure) State.set('mcp', { status: 'connecting', endpoint: url, error: null });

        const probe = initialProbe || await this.probeTarget(timeoutMs, { reuseProject: !switchingServer });
        if (seq !== this.connectSeq) return { success: false, available: false, superseded: true };
        if (!probe.success) {
          if (this.client) await this.disconnect();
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

        this.dropClient();
        const client = new McpClient({ id: LOCAL_SERVER_ID, name: probe.serverInfo.name || 'zerochat', url, token: this.sessionToken, headers: proxyHeaders(proxyKey) });
        let tools = [];
        let error = null;
        try {
          tools = await this.registerClient(client, probe.tools);
          getSecurity().manager.setMcpClient(client);
          getSecurity().manager.applyPolicies(probe.policies);
        } catch (err) {
          this.dropClient();
          error = err.message;
        }
        if (seq !== this.connectSeq) {
          if (this.client === client) this.dropClient();
          return { success: false, available: true, superseded: true };
        }
        if (error) {
          State.set('mcp', {
            status: 'error',
            endpoint: url,
            serverInfo: probe.serverInfo,
            tools: [],
            latencyMs: probe.latencyMs,
            error
          });
          return { success: false, available: true, probe, error, tools: [] };
        }

        if (probe.instructions) getConfig().applyInstructions(probe.instructions);
        this.applyProjectSnapshot(probe.serverInfo?.cwd, {
          projectContext: probe.projectContext,
          skills: probe.skills,
          projectEnvironment: probe.projectEnvironment
        });
        State.set('mcp', {
          status: 'connected',
          endpoint: url,
          serverInfo: probe.serverInfo,
          tools,
          latencyMs: probe.latencyMs,
          error: null
        });
        this.tabProject = probe.serverInfo?.cwd || '';

        // initialize trae los servicios externos y el resto del estado vivo.
        this.liveServers = null;
        this.liveRunning = null;
        this.liveExternalTools = null;
        await this.applyLiveState(probe.liveState);
        if (seq !== this.connectSeq) return { success: false, available: true, superseded: true };
        await this.openLiveChannel(probe);
        if (seq !== this.connectSeq) return { success: false, available: true, superseded: true };
        this.setLiveStateWatch(true);
        if (reconcile) await this.reconcileProjectServers();
        if (this.profileSyncHandler && probe.liveState?.serverId) {
          await this.profileSyncHandler(probe.liveState.serverId);
        }
        return { success: true, available: true, probe, tools };
      } finally {
        this.connectInFlight -= 1;
        if (seq === this.connectSeq && this.target) {
          this.setLiveStateWatch(true);
          this.scheduleLiveWatch();
        }
      }
    }

    /**
     * Desconecta el servidor local y sus servicios externos y deja el estado en desconectado.
     */
    async disconnect() {
      const wasWatching = Boolean(this.liveWatchAbort);
      this.dropClient();
      this.setLiveStateWatch(false);
      this.localConversationsRev = '';
      this.serverLogSeq = 0;
      this.projectSnapshot = null;
      this.skillsSnapshot = null;
      getProfiles().clearSessionProfile();
      getState().set('mcp', { status: 'disconnected', latencyMs: null, error: null, ...LIVE_RESET });
      if (wasWatching && this.target) this.setLiveStateWatch(true);
      return { success: true };
    }

    /**
     * Desconexión pedida por el usuario: olvida el destino y detiene el latido y los reintentos, para que
     * la pestaña no vuelva a conectar sola hasta el siguiente connect.
     */
    async stop() {
      this.connectSeq += 1;
      this.target = null;
      this.setLiveStateWatch(false);
      return this.disconnect();
    }

    /**
     * Lee de inmediato el latido (zerochat/heartbeat) y publica su estado vivo; devuelve lo leído o falla
     * si el servidor no responde.
     */
    readLiveState({ incremental = false, coordinated = false } = {}) {
      if (this.heartbeatRefresh?.seq === this.liveStateSeq) return this.heartbeatRefresh.promise;
      const seq = ++this.liveStateSeq;
      const signal = this.liveWatchAbort?.signal;
      const channel = coordinated ? this.liveChannel : null;
      const startedAt = Date.now();
      const cwd = this.tabProject;
      const peers = [];
      if (channel) {
        for (const [id, peer] of this.livePeers) {
          if (startedAt - peer.seenAt > 3 * HEARTBEAT_IDLE_MS) this.livePeers.delete(id);
          else peers.push(peer);
        }
      }
      const projects = [...new Set(peers.map(peer => peer.cwd).filter(path => path && path !== cwd))]
        .sort().slice(0, this.liveProjectLimit);
      const recipients = peers.filter(peer => peer.cwd === cwd || projects.includes(peer.cwd));
      const prevRev = incremental && recipients.every(peer => peer.rev === this.liveStateRev) ? this.liveStateRev : '';
      const toolsRev = recipients.every(peer => peer.toolsRev === this.liveToolsRev) ? this.liveToolsRev : '';
      const params = {
        log_seq: Math.min(this.serverLogSeq, ...recipients.map(peer => peer.logSeq)),
        ...(prevRev ? { since_rev: prevRev } : {}),
        ...(toolsRev ? { since_tools_rev: toolsRev } : {}),
        ...(projects.length ? { projects } : {})
      };
      const promise = this.request('zerochat/heartbeat', params, { timeoutMs: HEARTBEAT_TIMEOUT_MS, signal })
        .then(async payload => {
          if (seq === this.liveStateSeq && !signal?.aborted) {
            await this.applyLiveState(payload);
            if (channel && channel === this.liveChannel) {
              channel.postMessage({ kind: 'snapshot', peer: this.livePeerId, payload, startedAt, cwd });
            }
          }
          return payload;
        }).finally(() => {
          if (this.heartbeatRefresh?.seq === seq) this.heartbeatRefresh = null;
        });
      this.heartbeatRefresh = { seq, promise };
      return promise;
    }

    /**
     * Comprueba o refresca de inmediato el estado del servidor local (p. ej. al volver a la pestaña).
     * Conectado, publica su estado vivo (`applyLiveState`) y, si no responde, comprueba la conexión.
     * Sin conexión, sondea el destino y reconecta si responde.
     */
    async sendHeartbeat({ coordinated = false } = {}) {
      if (this.heartbeatCheckInFlight || (this.connectInFlight > 0 && !this.isConnected())) return;
      this.heartbeatCheckInFlight = true;
      let reconnectProbe = null;
      try {
        if (this.isConnected()) {
          const watch = this.liveWatchAbort;
          try {
            await this.readLiveState({ incremental: true, coordinated });
          } catch (_) {
            if (!watch?.signal.aborted) await this.verifyConnection();
          }
        } else if (this.target) {
          const probe = await this.probeTarget();
          if (probe.success) reconnectProbe = probe;
          // Muestra la causa actual: tras un reinicio otro día, el 401 del token caducado y no el fallo de red anterior.
          const status = failureStatus(probe);
          const current = getState().get('mcp');
          if (!probe.success && (probe.error !== current.error || status !== current.status)) getState().set('mcp', { status, error: probe.error });
        }
      } finally {
        this.heartbeatCheckInFlight = false;
      }
      // Fuera del bloqueo, para que connect publique el estado vivo de la nueva conexión sin repetir initialize.
      if (reconnectProbe) await this.connect({ ...this.target, silentOnFailure: true, reconcile: true, initialProbe: reconnectProbe });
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
          await this.verifyConnection();
          return false;
        }
        this.tabProject = probe.serverInfo?.cwd || '';
        this.restartLiveWatch();
        if (probe.instructions) getConfig().applyInstructions(probe.instructions);
        this.applyProjectSnapshot(probe.serverInfo?.cwd, probe);
        getState().set('mcp', { serverInfo: probe.serverInfo });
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
      if (!this.target) throw new Error('No MCP target configured.');
      const client = new McpClient({ url: this.target.url, headers: proxyHeaders(this.target.proxyKey) });
      const result = await client.request('zerochat/login', { user, password });
      if (typeof result?.token !== 'string' || !result.token) throw new Error('The local server did not return a session token.');
      return result.token;
    }

    /** Petición de control al servidor local (comandos, servicios externos, proyecto). */
    async request(method, params = {}, options = {}) {
      const client = this.client;
      if (!client) throw new Error('The local tool server is not connected.');
      try {
        return await client.request(method, params, options);
      } catch (error) {
        // El servidor rechaza la petición antes de atenderla: tras volver al proyecto por defecto se repite.
        if (options.recoverProject === false || error?.rpcError?.code !== PROJECT_GONE_CODE || !await this.recoverLostProject()) throw error;
        return client.request(method, params, options);
      }
    }

    /** Comprueba si el proxy del backend local está conectado y activo. */
    isConnected() {
      const State = getState();
      return Boolean(this.client) && State.get('mcp')?.status === 'connected';
    }

    /**
     * Descarga un recurso web a través del backend local autorizado. La petición de control espera
     * un margen sobre el plazo HTTP para recibir el error de plazo del propio backend.
     */
    async fetchWebResource(url, { accept, timeoutMs, maxBytes, binary }) {
      return this.request('zerochat/web/fetch', {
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
        const result = await this.request('zerochat/jobs/list', {});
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
        ids => this.request('zerochat/jobs/report', { ids }, { timeoutMs: 3000 })
      );
    }

    /** Cambia el proyecto de esta pestaña (las demás siguen en el suyo): a petición del usuario o al abrir una conversación de otro proyecto. */
    async setProjectDirectory(path) {
      this.liveStateSeq += 1;
      const result = await this.request('zerochat/project/set_directory', { path });
      this.liveStateSeq += 1;
      this.applyProjectSnapshot(result?.cwd, {
        projectContext: result?.projectContext,
        skills: result?.skills,
        projectEnvironment: result?.projectEnvironment
      });
      await this.applyLiveState({ cwd: result?.cwd, policies: result?.policies });
      this.restartLiveWatch();
      await this.reconcileProjectServers();
      return result;
    }

    /** Borra los datos de ZeroChat del proyecto actual (o de `path`) y, si se confirma, también su directorio en disco. */
    async deleteProjectDirectory({ path = '', deleteDirectory = false, confirmPath = '' } = {}) {
      const targetPath = String(path || '').trim();
      const currentDir = directoryOfProject(currentProject());
      const deletingOther = Boolean(targetPath && targetPath !== currentDir);
      this.liveStateSeq += 1;
      const result = await this.request('zerochat/project/delete', {
        ...(targetPath ? { path: targetPath } : {}),
        deleteDirectory,
        confirmPath
      });
      if (!deletingOther) {
        // Sin carpeta de respaldo (la carpeta sigue en disco) se recarga la misma: políticas y entorno ya borrados.
        const nextDir = result?.fallback || currentDir;
        if (nextDir) {
          await this.setProjectDirectory(nextDir);
        }
      }
      return result;
    }

    /** Reasigna los datos de ZeroChat de un proyecto (`fromPath`, aunque ya no exista) a un directorio existente (`toPath`). */
    async relocateProjectDirectory({ fromPath = '', toPath = '' } = {}) {
      const from = String(fromPath || '').trim();
      const to = String(toPath || '').trim();
      const currentDir = directoryOfProject(currentProject());
      const relocatingCurrent = !from || from === currentDir;
      this.liveStateSeq += 1;
      const result = await this.request('zerochat/project/relocate', {
        ...(from ? { fromPath: from } : {}),
        toPath: to
      });
      if (relocatingCurrent && result?.to) {
        await this.setProjectDirectory(result.to);
      }
      return result;
    }

    listProjectSecrets() {
      return this.request('zerochat/project/secrets/list', {});
    }

    setProjectSecret(name, value) {
      return this.request('zerochat/project/secrets/set', { name, value });
    }

    deleteProjectSecret(name) {
      return this.request('zerochat/project/secrets/delete', { name });
    }

    getNotifySettings() {
      return this.request('zerochat/notify/get', {});
    }

    saveNotifySettings(settings) {
      return this.request('zerochat/notify/set', settings);
    }

    testNotify() {
      return this.request('zerochat/notify/test', {});
    }

    checkProjectWrite(conversationId = null) {
      return this.request('zerochat/security/check_project_write', {
        ...(conversationId ? { conversation_id: conversationId } : {})
      });
    }

    /**
     * Lanza en segundo plano en el servidor local un turno de continuación (`zerochat --conversation <id>`).
     * Publica la ejecución en `serverRuns` y adelanta el siguiente pulso.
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
      const result = await this.request('zerochat/run/start', params);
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
      State.set('mcp', { serverRuns: nextRuns });
      if (this.target) {
        this.setLiveStateWatch(true);
        this.scheduleLiveWatch(HEARTBEAT_BUSY_MS);
      }
      return result;
    }

    /** Cancela una ejecución de conversación en marcha en el servidor local (`zerochat/run/cancel`). */
    async cancelServerRun(conversationId) {
      const result = await this.request('zerochat/run/cancel', { conversation_id: conversationId });
      this.restartLiveWatch();
      return result;
    }

    /** Carga los perfiles de conexión almacenados en el backend local (SQLite). */
    async listServerProfiles() {
      const result = await this.request('zerochat/profiles/list', {});
      return Array.isArray(result?.profiles) ? result.profiles : [];
    }

    /** Guarda (crea o actualiza) un perfil en el backend local. */
    async saveServerProfile(profileData) {
      const result = await this.request('zerochat/profiles/save', { profile: profileData });
      if (!result?.profile) throw new Error('Invalid profile response from server.');
      return result.profile;
    }

    /** Elimina un perfil en el backend local. */
    async deleteServerProfile(profileId) {
      const result = await this.request('zerochat/profiles/delete', { id: profileId });
      return result?.deleted === true;
    }

    /**
     * Perfil del servidor con su API key, solo para abrirlo en el editor al pulsar el usuario Editar: el listado
     * no lleva claves (hasApiKey) y el servidor deja constancia de esta entrega en su registro.
     */
    async revealServerProfile(profileId) {
      const result = await this.request('zerochat/profiles/reveal', { id: profileId });
      if (!result?.profile) throw new Error('Invalid profile response from server.');
      return result.profile;
    }

    /** Sincroniza el repositorio de perfiles del navegador con el servidor conectado (`serverId`). */
    async syncProfiles(serverId, options = {}) {
      if (!serverId || typeof serverId !== 'string') return null;
      if (this.profileSyncPromise) return this.profileSyncPromise;
      if (!this.client) return null;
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
     * Pide al backend el diff HTML de un fichero; con `commitFallback`,
     * si no hay cambios pendientes, el del último commit que lo modificó.
     */
    async openFileDiff(path, commitFallback = false) {
      return this.request('zerochat/diff/open', { path, commit_fallback: commitFallback });
    }

    startExternalServer(serverId, onProgress) {
      return getMcpExternal().startExternalServer(this, serverId, onProgress);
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
    McpToolProvider,
    McpManager,
    probeConnection,
    publicToolName,
    errorReason,
    playwrightInstalled,
    localToolsAvailable,
    manager,
    projectOfDirectory,
    directoryOfProject,
    currentProject,
    withCommandJobStop,
    LOCAL_SERVER_ID,
    PROJECT_GONE_CODE,
    TOOL_WAIT_CHUNK_SECONDS,
    TOOL_LONG_WAIT_MAX_SECONDS,
    LOCAL_COMMAND_TOOL
  };
});
