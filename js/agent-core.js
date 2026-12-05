/**
 * Núcleo agéntico de ZeroChat (ChatAgentCore).
 *
 * Model -> AgentRuntime -> ToolExecutor -> ToolRegistry -> Tool
 */

(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'));
  } else {
    root.ChatAgentCore = factory(root.ChatUtils);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  const { resolveDep, createId } = Utils;

  const getAPI = () => resolveDep('ChatAPI', './api.js');
  const getContextManager = () => resolveDep('ChatContextManager', './context-manager.js');
  const getMessageTurns = () => resolveDep('ChatMessageTurns', './message-turns.js');
  const getToolSecurity = () => resolveDep('ChatToolSecurity', './tool-security.js');
  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const getMcpResults = () => resolveDep('ChatMcpResults', './mcp-results.js');
  const getUpdatePlanMeta = () => resolveDep('ChatBuiltinUpdatePlanTool', './tools/builtin/update-plan.tool.js').metadata;

  const BUILTIN_TOOL_MODULES = [
    ['ChatBuiltinExecuteJavascriptTool', './tools/builtin/execute-javascript.tool.js'],
    ['ChatBuiltinSearchWebTool', './tools/builtin/search-web.tool.js'],
    ['ChatBuiltinFetchWebPageTool', './tools/builtin/fetch-web-page.tool.js'],
    ['ChatBuiltinDownloadImageTool', './tools/builtin/download-image.tool.js'],
    ['ChatBuiltinRenderChartTool', './tools/builtin/render-chart.tool.js'],
    ['ChatBuiltinListDocumentsTool', './tools/builtin/list-documents.tool.js'],
    ['ChatBuiltinSearchKnowledgeBaseTool', './tools/builtin/search-knowledge-base.tool.js'],
    ['ChatBuiltinReadKnowledgeChunkTool', './tools/builtin/read-knowledge-chunk.tool.js'],
    ['ChatBuiltinReadKnowledgeImageTool', './tools/builtin/read-knowledge-image.tool.js'],
    ['ChatBuiltinAskUserTool', './tools/builtin/ask-user.tool.js'],
    ['ChatBuiltinWaitTool', './tools/builtin/wait.tool.js'],
    ['ChatBuiltinSwitchModelTool', './tools/builtin/switch-model.tool.js'],
    ['ChatBuiltinUpdatePlanTool', './tools/builtin/update-plan.tool.js'],
    ['ChatBuiltinDelegateTaskTool', './tools/builtin/delegate-task.tool.js']
  ];

  // Dependencias que las herramientas reciben en context.services.
  const TOOL_SERVICES = {
    sandbox: ['ChatSandbox', './sandbox.js'],
    webSearch: ['ChatWebSearch', './web-search.js'],
    webBrowser: ['ChatWebBrowser', './web-browser.js'],
    ragService: ['ChatRagService', './rag-service.js'],
    agent: ['ChatAgentCore', './agent-core.js'],
    engine: ['ChatEngine', './chat-engine.js'],
    profiles: ['ChatProfileRepository', './profile-repository.js']
  };

  /** Servicios resueltos al usarlos. */
  function createToolServices() {
    const services = {};
    for (const [name, [globalName, modulePath]] of Object.entries(TOOL_SERVICES)) {
      Object.defineProperty(services, name, {
        enumerable: true,
        get: () => resolveDep(globalName, modulePath)
      });
    }
    return services;
  }

  const TOOL_WORKFLOW_INSTRUCTION = "*Workflow instruction:* After using tools, answer the user's question directly, clearly, and concisely. Use findings only as evidence, citing sources briefly or via inline links. Avoid lengthy or redundant summaries of consulted sources and do not show raw tool output.";

  // Texto que acompaña a una llamada emitida como texto: no es respuesta para el usuario.
  const TOOL_CALL_TEXT = /^(?:<\||<tool_call|<function_call|call:|\{"name"|```json\n\{"name")/;

  // Mensaje de usuario que solo ve el proveedor tras un cambio de modelo con switch_model.
  const MODEL_SWITCH_NOTE = '[The user\'s instruction switched the model at this point. Continue the task where it left off.]';

  const createCancelledError = () => new Error('Agent execution cancelled by the user.');
  /** Resultado que cede el turno al usuario: ask_user (endTurn en su resultado) o una pausa por autorización. */
  const endsTurn = result => result.endTurn === true || (result.success && result.result?.endTurn === true);

  /** Interruptor de una herramienta en la configuración, o su valor por defecto. */
  function isToolEnabled(enabledTools = {}, name, defaultEnabled = true) {
    return enabledTools[name] !== undefined ? enabledTools[name] !== false : defaultEnabled;
  }

  const PLAYWRIGHT_LOCAL_TOOLS = new Set(['browser_fill_secret', 'browser_session']);

  /**
   * Navegador al que pertenece una herramienta: 'playwright' para las de Playwright MCP y sus locales
   * (Ajustes › Navegador lo enciende o lo apaga); null para el resto de herramientas.
   */
  function browserOfTool(tool) {
    if (PLAYWRIGHT_LOCAL_TOOLS.has(tool.name) || tool.metadata.mcpServerId === 'playwright') return 'playwright';
    return null;
  }

  /** Herramienta de navegación activa según la configuración de ejecución. */
  const activeBrowserTool = appConfig => appConfig.browser;

  function withoutReasoningReplay(message) {
    if (!message.reasoningReplay) return message;
    const { reasoningReplay, ...rest } = message;
    return rest;
  }

  const quote = text => String(text).split('\n').join('\n> ');

  /** Herramienta registrable: definición Function Calling, ejecución, serialización y vista opcional. */
  class Tool {
    constructor({ definition, aliases = [], category = 'general', metadata = {}, settings = {}, promptGuide = null, isAvailable = () => true, execute, result = {}, displayMode = 'collapsed', view = null }) {
      if (!definition?.name) throw new Error('A tool needs a definition with a name.');
      if (typeof execute !== 'function') throw new Error(`Tool ${definition.name} needs an execute function.`);
      this.name = definition.name;
      // Un servidor MCP puede publicar herramientas sin descripción: se usa el nombre.
      this.description = definition.description || this.name;
      this.parameters = definition.parameters || { type: 'object', properties: {} };
      this.aliases = aliases;
      this.category = category;
      this.metadata = metadata;
      this.settings = {
        titleKey: settings.titleKey || `agent_${this.name}_title`,
        descKey: settings.descKey || `agent_${this.name}_desc`,
        defaultEnabled: settings.defaultEnabled !== false,
        showInSettings: settings.showInSettings !== false
      };
      this.promptGuide = promptGuide;
      this.isAvailable = isAvailable;
      this.execute = execute;
      this.result = result;
      this.displayMode = displayMode;
      this.view = view;
    }

    getDefinition() {
      return { type: 'function', function: { name: this.name, description: this.description, parameters: this.parameters } };
    }

    /** Línea de la herramienta en la guía del prompt de sistema. */
    getPromptGuide() {
      return this.promptGuide || `- \`${this.name}\`: ${this.description}`;
    }

    /** Contenido del mensaje `tool` que recibe el modelo. */
    toModel(args, result) {
      if (this.result.toModel) return this.result.toModel(args, result);
      return typeof result === 'object' ? JSON.stringify(result) : String(result ?? '');
    }

    /** Bloque Markdown de la llamada para copiar y exportar la respuesta. */
    toMarkdown(args, result) {
      if (this.result.toMarkdown) return this.result.toMarkdown(args, result);
      return `> ⚙️ **${this.name}**\n> \`\`\`json\n> ${quote(JSON.stringify(result, null, 2))}\n> \`\`\``;
    }
  }

  /** Herramientas nativas: cada módulo exporta la especificación de su Tool. */
  const builtinProvider = {
    id: 'builtin',
    tools: null,
    getTools() {
      this.tools ||= BUILTIN_TOOL_MODULES.map(([globalName, modulePath]) => new Tool(resolveDep(globalName, modulePath)));
      return this.tools;
    }
  };

  const normalizeAlias = name => String(name).trim().toLowerCase().replace(/[^a-z0-9_]/g, '');

  /** Registro de herramientas por proveedor. Las MCP se resuelven solo por su nombre exacto. */
  class ToolRegistry {
    constructor() {
      this.tools = new Map();
      this.aliasMap = new Map();
      this.providers = new Map();
      this.registerProvider(builtinProvider);
    }

    registerProvider(provider) {
      this.providers.set(provider.id, provider);
      provider.getTools().forEach(tool => this.registerTool(tool));
    }

    registerTool(tool) {
      if (!(tool instanceof Tool)) throw new Error('Only Tool instances can be registered.');
      this.tools.set(tool.name, tool);
      if (tool.category === 'mcp') return tool;
      for (const alias of [tool.name, ...tool.aliases].map(normalizeAlias)) {
        this.aliasMap.set(alias, tool.name);
        this.aliasMap.set(alias.replace(/_/g, ''), tool.name);
      }
      return tool;
    }

    /** Herramienta por su nombre o, si no es MCP, por un alias con o sin guiones bajos. */
    getTool(rawName) {
      const exactName = String(rawName || '').trim();
      if (this.tools.has(exactName)) return this.tools.get(exactName);
      const alias = normalizeAlias(exactName);
      const name = this.aliasMap.get(alias) || this.aliasMap.get(alias.replace(/_/g, ''));
      return name ? this.tools.get(name) : null;
    }

    unregisterProvider(providerId) {
      const provider = this.providers.get(providerId);
      if (!provider) return;
      this.providers.delete(providerId);
      provider.getTools().forEach(tool => this.unregisterTool(tool.name));
    }

    unregisterTool(name) {
      const tool = this.tools.get(name);
      if (!tool) return;
      this.tools.delete(name);
      for (const [alias, target] of this.aliasMap) {
        if (target === name) this.aliasMap.delete(alias);
      }
    }

    /**
     * Una herramienta está activa si está disponible en su contexto (por ejemplo, RAG exige una
     * rama activa) y, cuando se configura en la interfaz, si su interruptor está encendido; las de
     * navegador, si son de la herramienta de navegación elegida en Ajustes › Navegador.
     */
    /** Disponible y encendida en Ajustes (o sin interruptor), sin contar si otra la sustituye. */
    isToolEnabledNow(tool, appConfig) {
      if (!tool.isAvailable(appConfig)) return false;
      const browser = browserOfTool(tool);
      // Las herramientas de un navegador (p. ej. browser_fill_secret o una de Playwright) pueden apagarse por separado en el proyecto.
      if (browser) return browser === activeBrowserTool(appConfig) && (tool.name === browser || isToolEnabled(appConfig.enabledTools, tool.name, true));
      if (!tool.settings.showInSettings) return isToolEnabled(appConfig.enabledTools, tool.name, true);
      return isToolEnabled(appConfig.enabledTools, tool.name, tool.settings.defaultEnabled);
    }

    /**
     * Herramienta MCP activa que sustituye a la nativa `tool` (la declara en `metadata.replaces`), o null. Solo se
     * sustituyen herramientas nativas que el usuario puede desactivar en Ajustes: un servicio no puede hacer más que
     * él con un interruptor (las de la base de conocimiento, sin interruptor, nunca). Al apagarse la MCP, la nativa vuelve.
     */
    replacementOf(tool, appConfig) {
      if (tool.category === 'mcp' || !tool.settings.showInSettings) return null;
      return this.listTools().find(candidate => candidate.category === 'mcp'
        && candidate.metadata.replaces?.includes(tool.name)
        && this.isToolEnabledNow(candidate, appConfig)) || null;
    }

    isToolActive(tool, appConfig) {
      return this.isToolEnabledNow(tool, appConfig) && !this.replacementOf(tool, appConfig);
    }

    getActiveTools(appConfig) {
      return this.listTools().filter(tool => this.isToolActive(tool, appConfig));
    }

    /** Definiciones Function Calling de las herramientas activas según la configuración. */
    getActiveDefinitions(appConfig) {
      return this.getActiveTools(appConfig).map(tool => tool.getDefinition());
    }

    /** Guía textual de las herramientas activas para el prompt de sistema. */
    getActivePromptGuide(appConfig) {
      const guides = this.getActiveTools(appConfig).map(tool => tool.getPromptGuide());
      if (guides.length === 0) return '';
      return `\n\n[AVAILABLE TOOLS AND FUNCTIONS]:\nYou can use the following tools when needed to answer accurately:\n${guides.join('\n')}\n${TOOL_WORKFLOW_INSTRUCTION}`;
    }

    listTools() {
      return Array.from(this.tools.values());
    }
  }

  /** Ejecuta llamadas a herramientas tras pasar la política de ChatToolSecurity. */
  class ToolExecutor {
    constructor(registry) {
      this.registry = registry;
    }

    /**
     * Parsea los argumentos de una llamada a herramienta. Devuelve `null` si no
     * son un objeto JSON válido: nunca se adivinan argumentos que el modelo no emitió.
     */
    parseArguments(rawArgs) {
      if (rawArgs === undefined || rawArgs === null || rawArgs === '') return {};
      if (typeof rawArgs === 'object') return Array.isArray(rawArgs) ? null : rawArgs;

      const str = String(rawArgs).trim();
      if (!str) return {};
      try {
        const parsed = JSON.parse(str);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch (e) {
        return null;
      }
    }

    /** Herramienta y argumentos de una llamada; `args` es `null` si no son un objeto JSON válido. */
    resolveCall(toolCall) {
      const rawName = toolCall?.function?.name || '';
      const parsed = this.parseArguments(toolCall?.function?.arguments);
      // Copia estable: el diálogo de autorización puede esperar al usuario.
      return { rawName, tool: this.registry.getTool(rawName), args: parsed && Utils.clone(parsed) };
    }

    /**
     * Ejecuta una llamada a herramienta y mide su duración. Los errores se devuelven en el
     * resultado, nunca se lanzan.
     */
    executeToolCall(toolCall, context = {}) {
      return this.executeResolved(this.resolveCall(toolCall), toolCall, context);
    }

    async executeResolved({ rawName, tool, args }, toolCall, context) {
      const failure = (error, extra = {}) => ({ success: false, toolName: tool?.name || rawName, error, result: null, executionTimeMs: 0, ...extra });
      if (!tool) return failure(`Tool '${rawName}' is not registered.`);
      const base = { tool, args };
      if (!args) return failure('Invalid tool arguments: expected a JSON object. The tool was not executed.', base);

      const startTime = performance.now();
      const elapsed = () => parseFloat((performance.now() - startTime).toFixed(2));
      try {
        if (context.signal?.aborted) throw new Error('Tool execution cancelled by the user.');

        // La conexión del agente (con su API key) solo llega a las herramientas que lanzan otro agente.
        const { agent, ...toolContext } = context;
        if (tool.category === 'agent') toolContext.agent = agent;
        let result = await tool.execute(args, {
          ...toolContext,
          language: context.language || 'es',
          services: createToolServices()
        });

        if (result?.awaitingApproval) {
          // En una ejecución desatendida el servidor no pregunta: pausa el turno hasta que la persona responda en la interfaz.
          return failure('Execution paused waiting for user authorization.', {
            ...base, awaitingApproval: true, ruleOffer: result.ruleOffer, endTurn: true,
            result: { endTurn: true, awaitingApproval: true }, executionTimeMs: elapsed()
          });
        }
        if (result?.requiresAuthorization) {
          const { error, ...authorization } = await this.authorize(result, { tool, args, toolCall, context, elapsed });
          if (error) return failure(error, { ...base, ...authorization });
          result = authorization.result;
        }
        return { ...base, success: result?.success !== false, toolName: tool.name, result, error: result?.error, executionTimeMs: elapsed() };
      } catch (err) {
        return failure(err.message || String(err), { ...base, executionTimeMs: elapsed() });
      }
    }

    /**
     * Resuelve el reto de autorización de una herramienta. El backend decide la autorización; el
     * navegador solo pregunta al usuario cuando emite un reto y, si acepta, lo ejecuta. Devuelve
     * `{ result }` o `{ error }` con los campos que acompañan al fallo.
     */
    async authorize(challenge, { tool, args, toolCall, context, elapsed }) {
      const { challengeId, ruleOffer } = challenge;
      if (typeof context.requestToolAuthorization !== 'function') {
        return { error: 'The tool requires explicit user authorization.', requiresAuthorization: true, challengeId };
      }
      const decision = await context.requestToolAuthorization(toolCall, {
        args: challenge.arguments || args,
        serverName: challenge.serverName || tool.metadata?.mcpServerName || '',
        serverId: challenge.serverId || tool.metadata?.mcpServerId || '',
        toolName: challenge.toolName || tool.name,
        challengeId,
        ruleOffer,
        details: challenge.details,
        signal: context.signal
      });
      const decisionType = (typeof decision === 'object' && decision !== null) ? decision.decision : decision;
      if (context.signal?.aborted) return { error: 'Tool execution cancelled.' };
      const security = getToolSecurity().manager;
      if (decisionType === 'deny') {
        if (security.mcpClient) await security.authorizeChallenge(challengeId, 'deny').catch(() => { /* el reto caduca en el servidor sin ejecutarse */ });
        return { error: 'Execution denied by the user.' };
      }
      if (!security.mcpClient) return { result: challenge };
      // Autorizar ejecuta el reto: un run_command del servidor local se detiene igual al abortar.
      const jobKey = tool.metadata?.localCommand ? context.invocationId : null;
      const authRes = await getMCP().withCommandJobStop(security.mcpClient, jobKey, context.signal,
        () => security.authorizeChallenge(challengeId, decision, { signal: context.signal })
      ).catch(err => ({ error: err.message }));
      if (authRes?.error || !authRes?.authorized) return { error: authRes?.error || 'Challenge authorization failed.' };
      return { result: getMcpResults().formatToolCallResult(authRes.result, { name: tool.name, args, elapsed: elapsed() }) };
    }

    /**
     * Ejecuta una llamada con su tarjeta en vivo: la abre en la vista `cards` del turno, pide en
     * ella la autorización, la completa con el resultado y prepara el texto para el modelo y el
     * Markdown. La herramienta recibe su tarjeta en `context.toolCard`.
     */
    async dispatchToolCall(toolCall, options = {}) {
      const { cards, onLog } = options;
      const resolved = this.resolveCall(toolCall);
      const rawFuncName = resolved.rawName;
      const parsedArgs = resolved.args || {};
      // Identifica esta invocación ante la herramienta y su tarjeta mientras se ejecuta.
      const invocationId = createId();
      const toolCard = cards ? cards.open(rawFuncName, parsedArgs, invocationId) : null;

      // Unos argumentos inválidos se registran tal como llegaron, no como el `{}` de la tarjeta.
      const loggedArgs = resolved.args ? JSON.stringify(resolved.args, null, 2) : String(toolCall?.function?.arguments);
      onLog?.('tool', `${rawFuncName}:\n${loggedArgs}`);
      onLog?.('raw', `>>> TOOL CALL ${rawFuncName}:\n${loggedArgs}`);

      const execRes = await this.executeResolved(resolved, toolCall, {
        ...options,
        invocationId,
        toolCard,
        requestToolAuthorization: toolCard
          ? (pendingToolCall, authorization) => toolCard.requestAuthorization(pendingToolCall, authorization)
          : undefined
      });
      const shownResult = execRes.result || { success: false, error: execRes.error };
      toolCard?.complete(shownResult, execRes.executionTimeMs);

      const tool = execRes.tool;
      let resultText;
      try {
        // Una llamada que no llegó a ejecutarse (argumentos, autorización, excepción) no tiene resultado que serializar.
        resultText = tool && execRes.result !== null ? tool.toModel(parsedArgs, execRes.result) : execRes.error;
        if (typeof resultText !== 'string') resultText = JSON.stringify(resultText);
      } catch (err) {
        resultText = `Error serializing result of ${rawFuncName}: ${err.message || String(err)}`;
      }

      onLog?.('tool', `${rawFuncName} output (${execRes.executionTimeMs}ms):\n${resultText.substring(0, 300)}`);
      onLog?.('raw', `<<< TOOL RESULT ${rawFuncName} (${execRes.executionTimeMs}ms):\n${resultText}`);

      let markdownBlock;
      try {
        markdownBlock = tool
          ? tool.toMarkdown(parsedArgs, shownResult)
          : `> ⚙️ **${rawFuncName}**\n> \`\`\`\n> ${quote(resultText.slice(0, 300))}\n> \`\`\``;
      } catch (err) {
        markdownBlock = `> ❌ **${rawFuncName}**: ${err.message || String(err)}`;
      }

      return { ...execRes, args: parsedArgs, resultText, markdownBlock };
    }
  }


  // Un bucle es el mismo lote de herramientas repetido 5 veces seguidas (aaaaa) o dos
  // lotes alternados 5 veces (ababababab). Ciclos como test -> editar -> test no cuentan
  // porque cada edición cambia los argumentos. El texto narrativo que acompaña a las llamadas
  // no reinicia el control.
  const LOOP_REPETITIONS = 5;
  const LOOP_MAX_PERIOD = 2;
  const LOOP_HISTORY_SIZE = LOOP_REPETITIONS * LOOP_MAX_PERIOD;
  // Esperas del servidor local: repetir la misma llamada mientras lo vigilado avanza no es un bucle.
  const WAIT_TOOLS = new Set(['check_command', 'check_agents']);
  // Margen acotado de esperas reales agotadas (wait_elapsed con wait_seconds >= 10) sobre un comando silencioso en marcha.
  const SILENT_COMMAND_WAIT_MIN_SECONDS = 10;
  const SILENT_COMMAND_WAIT_GRACE = 6;

  /**
   * Lo que una espera vio de lo vigilado, para compararlo con la llamada idéntica anterior: una firma de su estado
   * (la del comando, o estado, actividad y consumo de cada agente), `progress` si trajo salida nueva de un comando en
   * marcha y `silentWait` si agotó una espera real (`wait_elapsed` con `wait_seconds >= 10`) en un comando en marcha.
   * null si no es una espera o su resultado no se puede leer.
   */
  function waitActivity(toolName, resultText, args) {
    if (!WAIT_TOOLS.has(toolName) || typeof resultText !== 'string') return null;
    let parsed;
    try { parsed = JSON.parse(resultText); } catch (_) { return null; }
    if (!parsed || typeof parsed !== 'object' || parsed.success === false) return null;
    if (toolName === 'check_command') {
      const waitedSeconds = Number(args?.wait_seconds ?? 0);
      const silentWait = parsed.status === 'running'
        && !parsed.new_output
        && parsed.returned_because === 'wait_elapsed'
        && Number.isFinite(waitedSeconds)
        && waitedSeconds >= SILENT_COMMAND_WAIT_MIN_SECONDS;
      return {
        progress: parsed.status === 'running' && Boolean(parsed.new_output),
        silentWait,
        signature: `${parsed.status}:${parsed.exit_code ?? ''}`
      };
    }
    const agents = Array.isArray(parsed.agents) ? parsed.agents : [parsed];
    return {
      signature: JSON.stringify(agents.map(agent => [agent.conversation_id, agent.status, agent.updated_at, agent.step_text, agent.usage ?? null]))
    };
  }

  /**
   * Contenido del mensaje `tool` de una ejecución. Las imágenes (de RAG o capturas del servidor
   * local, cuyo texto ya describe el base64) viajan como metadatos del mensaje y ChatEngine las
   * envía como evidencia visual en la siguiente petición.
   */
  function toToolMessageContent(execResult) {
    const { success, result, resultText, tool, args } = execResult;
    // Una herramienta que se ejecutó y falló entrega su propio texto: la salida y el aviso de un
    // comando con error o con el plazo agotado son lo que el modelo necesita para corregirse.
    if (!success && result && !execResult.awaitingApproval && typeof resultText === 'string' && resultText) return { content: resultText, images: null };
    if (!success || result === undefined) {
      const payload = { success: false, error: execResult.error || 'Unknown error executing tool.' };
      if (execResult.awaitingApproval) {
        payload.awaitingApproval = true;
        // La regla que ofreció el backend, para pintar la petición al reanudar la conversación.
        if (execResult.ruleOffer) payload.ruleOffer = execResult.ruleOffer;
      }
      return { content: JSON.stringify(payload), images: null };
    }
    const content = resultText ?? tool.toModel(args, result);
    if (result?.dataUrl && result.mimeType) {
      return { content, images: [{ dataUrl: result.dataUrl, imageRef: result.imageRef, documentTitle: result.documentTitle, page: result.page, url: result.url, mimeType: result.mimeType, byteSize: result.byteSize }] };
    }
    if (!result?.image_base64) return { content, images: null };
    const mimeType = result.mime_type || 'image/png';
    const dataUrl = result.image_base64.startsWith('data:') ? result.image_base64 : `data:${mimeType};base64,${result.image_base64}`;
    return { content, images: [{ dataUrl, mimeType, action: result.action || 'screenshot', url: result.url }] };
  }

  /**
   * Bucle agéntico (ReAct): pide al modelo, ejecuta sus herramientas y repite. No hay límite de
   * pasos: termina con la respuesta final, un bucle, una herramienta que cede el turno
   * (ask_user), la cancelación o un error.
   */
  class AgentRuntime {
    constructor({ registry, executor }) {
      this.registry = registry;
      this.executor = executor;
    }

    /** Huella de una llamada (nombre y argumentos con las claves ordenadas) para detectar bucles. */
    getToolCallFingerprint(toolCall) {
      return `${toolCall.function?.name || ''}:${Utils.canonicalToolArguments(toolCall.function?.arguments)}`;
    }

    getToolBatchFingerprint(toolCalls) {
      return JSON.stringify(toolCalls.map(toolCall => this.getToolCallFingerprint(toolCall)));
    }

    /**
     * Devuelve el periodo del ciclo con que termina el historial de lotes
     * (1 = aaaaa, 2 = ababababab) o 0 si no termina en bucle.
     */
    detectLoop(fingerprints) {
      for (let period = 1; period <= LOOP_MAX_PERIOD; period++) {
        const span = period * LOOP_REPETITIONS;
        if (fingerprints.length < span) continue;
        const tail = fingerprints.slice(-span);
        if (tail.every((fp, i) => fp === tail[i % period])) return period;
      }
      return 0;
    }

    /**
     * Control de bucles de un turno: devuelve una función que registra cada lote de herramientas y
     * devuelve el periodo del bucle en que ha entrado (0 si no hay). El texto narrativo que acompaña
     * a un lote de herramientas no reinicia el historial.
     */
    createLoopGuard() {
      const history = [];
      // Última actividad que vio cada espera (por la huella de su llamada), contador de lotes con avance
      // y contador de esperas reales agotadas sin salida en comandos en marcha (acotado por SILENT_COMMAND_WAIT_GRACE).
      const lastActivity = new Map();
      const silentWaitCounts = new Map();
      let progressMarks = 0;
      const track = toolCalls => {
        history.push(this.getToolBatchFingerprint(toolCalls));
        if (history.length > LOOP_HISTORY_SIZE) history.shift();
        return this.detectLoop(history);
      };
      /**
       * Tras ejecutar el lote: si alguna espera (check_command, check_agents) vio avance respecto a la misma llamada
       * anterior, o agotó una espera real sobre un comando en marcha dentro del margen de silencio, el lote deja de
       * contar como repetición. Un comando terminado, un sondeo sin espera o un comando silencioso pasado el margen
       * siguen contando, y la quinta repetición se detiene.
       */
      track.observe = (toolCalls, results) => {
        let progressed = false;
        toolCalls.forEach((call, index) => {
          const result = results[index] || {};
          // Lo que recibe el modelo: el texto ya preparado o, sin él, el del resultado.
          const text = result.resultText ?? (result.tool && result.result != null ? result.tool.toModel(result.args, result.result) : null);
          const activity = waitActivity(call.function?.name, text, result.args);
          if (!activity) return;
          const key = this.getToolCallFingerprint(call);
          const changed = lastActivity.has(key) && lastActivity.get(key) !== activity.signature;
          if (activity.progress || changed) {
            progressed = true;
            silentWaitCounts.delete(key);
          } else if (activity.silentWait) {
            const count = (silentWaitCounts.get(key) || 0) + 1;
            silentWaitCounts.set(key, count);
            if (count <= SILENT_COMMAND_WAIT_GRACE) progressed = true;
          } else {
            silentWaitCounts.delete(key);
          }
          lastActivity.set(key, activity.signature);
        });
        if (progressed && history.length > 0) history[history.length - 1] = `progress:${++progressMarks}`;
      };
      return track;
    }

    /**
     * Ejecuta en orden las llamadas de un paso hasta que se cancele el turno. Devuelve los
     * resultados y los mensajes tool para el historial.
     */
    async executeToolBatch(toolCalls, { stepIndex, toolContext, signal, dispatchToolCall, offeredTools, createMessageId, callbacks }) {
      const results = [];
      const toolMessages = [];

      for (const [toolIndex, call] of toolCalls.entries()) {
        if (signal.aborted) break;
        callbacks.onToolStart?.(call);

        // Solo se ejecuta lo que se ofreció al modelo en este paso: una herramienta registrada pero desactivada
        // (Ajustes, subagents false o sustituida por una MCP) pedida por su nombre se rechaza.
        const name = call.function?.name || '';
        const execResult = this.registry.getTool(name) && !offeredTools.has(name)
          ? { success: false, toolName: name, error: `Tool '${name}' is not available in this conversation: it is disabled or not active. It was not executed.`, result: null, executionTimeMs: 0 }
          : await dispatchToolCall(call, toolContext);
        results.push(execResult);

        const { content, images } = toToolMessageContent(execResult);
        callbacks.onToolComplete?.(execResult, stepIndex);

        const toolMessage = {
          id: createMessageId('tool', { stepIndex, toolCall: call, toolIndex }),
          role: 'tool',
          tool_call_id: call.id || createId('call'),
          name: call.function?.name || 'tool',
          content
        };
        if (images) toolMessage.images = images;
        toolMessages.push(toolMessage);
        // Lo que cede el turno (ask_user, pausa por autorización) para el lote: el resto espera a la respuesta.
        if (endsTurn(execResult)) break;
      }

      return { results, toolMessages };
    }

    /** Texto de un paso con herramientas que solo repite la llamada emitida como texto. */
    isToolCallText(text) {
      const trimmed = text.trim();
      return TOOL_CALL_TEXT.test(trimmed) || Boolean(this.registry.getTool(trimmed.match(/^([a-z_]+)\(/)?.[1]));
    }

    /**
     * Pide un paso al modelo y devuelve su texto, sus llamadas a herramientas y sus métricas. Lanza
     * el error del proveedor; al cancelar devuelve lo recibido hasta entonces.
     */
    async requestStep(request, stepIndex, callbacks) {
      let streamedText = '';
      let streamError = null;
      const result = await getAPI().streamChatCompletion({
        ...request,
        onGenerationStatus: status => callbacks.onGenerationStatus?.(status),
        onReasoningChunk: (chunk, accumulated) => callbacks.onReasoningChunk?.(chunk, accumulated, stepIndex),
        onLog: logData => callbacks.onLog?.(logData),
        onChunk: (fullTextSoFar, delta, stats) => {
          streamedText = fullTextSoFar;
          callbacks.onChunk?.(fullTextSoFar, delta, stats, stepIndex);
        },
        onError: error => { streamError = error; }
      });
      if (streamError) throw streamError;
      return {
        text: result.accumulatedText || streamedText,
        toolCalls: result.toolCalls || [],
        reasoningReplay: result.reasoningReplay || null,
        stats: result.stats,
        truncated: result.truncated === true,
        reasoningRejected: result.recoveredReason === 'reasoning_rejected',
        adjustedReasoningEffort: result.adjustedReasoningEffort || ''
      };
    }

    async execute(params = {}) {
      const {
        apiUrl,
        apiType,
        apiKey,
        model,
        messages = [],
        temperature = 0.7,
        reasoningEffort = 'medium',
        signal = null,
        prepareMessages = null,
        resolveToolDefinitions = null,
        dispatchToolCall = (toolCall, context) => this.executor.executeToolCall(toolCall, context),
        summarizeHistory = null,
        contextOptions = {},
        // Conexión de cada paso (switch_model): si se da, se pide antes de cada llamada al modelo y sus
        // campos sustituyen a los de arriba.
        resolveConnection = null,
        createMessageId = kind => createId(`msg_${kind}`),
        // Aviso que cierra el turno al detectar un bucle; lo redacta quien lanza el agente.
        loopNotice = '',
        // Llamadas al modelo de este turno como mucho (maxSteps de --run-file); null, sin tope.
        maxSteps = null,
        onBeforeRequest = null,
        consumeTurnNotices = null,
        callbacks = {}
      } = params;

      const ContextManager = getContextManager();
      const startTime = performance.now();

      // Sin signal externo se usa uno que nunca se aborta.
      const abortSignal = signal || new AbortController().signal;
      // Contexto de cada herramienta. `agent` es lo que necesita la que lanza otro agente
      // (delegate_task): conexión, contexto y despacho de este; ToolExecutor no lo entrega al resto.
      let connection = { apiUrl, apiType, apiKey, model, temperature, reasoningEffort, contextOptions, summarizeHistory };
      const toolContext = { signal: abortSignal, agent: null };
      const setAgentContext = () => {
        toolContext.agent = { ...connection, onBeforeRequest, prepareMessages, resolveToolDefinitions, dispatchToolCall };
      };
      setAgentContext();

      let stepIndex = 0;
      let workingMessages = [...messages];
      let finalText = '';
      let lastStats = null;
      // Desfase calibrado entre los promptTokens reales del servidor y el estimador local en el paso anterior.
      let calibratedInputOffset = 0;
      // Corte de poda y exclusión del turno en curso que ContextManager conserva entre pasos (histéresis de la caché
      // KV); es de esta ejecución y se descarta al compactar o cambiar de modelo.
      const activeTurnCut = { cut: null };
      // Consumo acumulado de todas las llamadas al modelo del turno (callbacks.onUsage tras cada una).
      const usage = getMessageTurns().createUsageAccumulator();
      let toolCallCount = 0;
      const trackToolBatch = this.createLoopGuard();
      let compressionUnavailable = false;
      let status = 'completed';
      let executionError = null;
      // Algún paso del turno terminó en el límite de tokens de salida.
      let truncated = false;
      // Un servidor que rechaza el parámetro de razonamiento lo rechazaría en cada paso: tras el
      // primer rechazo, el resto del turno se envía sin él.
      let stepReasoningEffort = reasoningEffort;

      // Avisos efímeros de mitad de turno anclados tras un mensaje (cambio de modelo con switch_model,
      // ítems quitados del plan por el usuario o plan de update_plan sin actualizar): no se persisten ni
      // tocan el system prompt; llevan TURN_CONTINUATION_FLAG para que ContextManager mantenga abierto el
      // mismo turno.
      const boundaryNotices = new Map();
      const addBoundaryNotice = (message, text) => {
        if (!message || !text) return;
        const list = boundaryNotices.get(message) || [];
        list.push(text);
        boundaryNotices.set(message, list);
      };
      const withBoundaryNotices = (msgs, withFlag) => (boundaryNotices.size === 0
        ? msgs
        : msgs.flatMap(message => {
          const notices = boundaryNotices.get(message);
          if (!notices) return [message];
          return [message, ...notices.map(content => (
            withFlag ? { role: 'user', content, [ContextManager.TURN_CONTINUATION_FLAG]: true } : { role: 'user', content }
          ))];
        }));

      // Reloj del plan vigente de update_plan en esta ejecución: arranca al ver cada actualización (y al
      // reanudar tras ask_user, sin contar la espera del usuario) y avisa una sola vez por actualización.
      const planWatch = { key: null, since: 0, notified: false };
      const checkStalePlan = () => {
        const planMeta = getUpdatePlanMeta();
        const staleness = planMeta.getPlanStaleness(workingMessages);
        if (!staleness) return '';
        const now = performance.now();
        if (staleness.key !== planWatch.key) {
          Object.assign(planWatch, { key: staleness.key, since: now, notified: false });
          return '';
        }
        if (planWatch.notified) return '';
        const notice = planMeta.buildStalePlanNotice(staleness, now - planWatch.since);
        if (notice) {
          planWatch.notified = true;
          callbacks.onLog?.({ type: 'info', text: `Stale plan notice sent to the model: ${notice}` });
        }
        return notice;
      };

      /** Toma la conexión vigente: otro modelo, u otro nivel de razonamiento, vale desde este paso. */
      const refreshConnection = async () => {
        if (!resolveConnection) return;
        const next = { ...connection, ...(await resolveConnection()) };
        const sameModel = ['apiUrl', 'apiType', 'model'].every(key => next[key] === connection[key]);
        if (!sameModel) {
          // El razonamiento que se reenvía, un resumen que falló y la calibración son del modelo anterior.
          workingMessages = workingMessages.map(withoutReasoningReplay);
          compressionUnavailable = false;
          calibratedInputOffset = 0;
          activeTurnCut.cut = null;
          // Para el modelo nuevo, lo anterior es un turno cerrado (como al cambiar en el selector): un
          // proveedor que valida las llamadas del turno en curso (las firmas de Gemini 3) no recibe como
          // suyas las del otro modelo.
          if (workingMessages.length > 0) addBoundaryNotice(workingMessages.at(-1), MODEL_SWITCH_NOTE);
        }
        if (!sameModel || next.reasoningEffort !== connection.reasoningEffort) stepReasoningEffort = next.reasoningEffort;
        connection = next;
        setAgentContext();
      };

      /** Cierra el turno con el último mensaje del asistente. */
      const finish = (type, text, stepStats = null) => {
        finalText = text;
        const finalMsg = { id: createMessageId('final', { stepIndex }), role: 'assistant', content: text };
        const compact = getMessageTurns().compactStepStats(stepStats);
        if (compact) finalMsg.stats = compact;
        workingMessages.push(finalMsg);
        callbacks.onStepDone?.(stepIndex, { type, text });
      };

      try {
        while (true) {
          if (abortSignal.aborted) throw createCancelledError();
          // Sin cerrar el turno: el historial acaba en los resultados del último paso y se reanuda desde ahí.
          if (maxSteps !== null && stepIndex >= maxSteps) {
            status = 'step_limit';
            break;
          }
          await refreshConnection();
          const staleNotice = checkStalePlan();
          if (stepIndex > 0 && workingMessages.length > 0) {
            const queued = typeof consumeTurnNotices === 'function' ? consumeTurnNotices() : null;
            const pendingNotices = Array.isArray(queued) ? [...queued] : [];
            if (staleNotice) pendingNotices.push(staleNotice);
            if (pendingNotices.length > 0) addBoundaryNotice(workingMessages.at(-1), pendingNotices.join('\n'));
          }
          callbacks.onStepStart?.(stepIndex);

          const stepToolDefinitions = resolveToolDefinitions ? await resolveToolDefinitions() : [];
          const prepareStepMessages = msgs => (prepareMessages
            ? prepareMessages(
              withBoundaryNotices(msgs, true),
              { toolDefinitions: stepToolDefinitions, extraInputTokens: calibratedInputOffset, activeTurnCut })
            : withBoundaryNotices(msgs, false));

          // Evaluar shouldCompress sobre workingMessages (sin evidencia visual desmarcada) sumando el coste real
          // del prompt de sistema efectivo, las definiciones de herramientas y la calibración con promptTokens.
          let preparedMessages = await prepareStepMessages(workingMessages);
          const effectiveSystemTokens = ContextManager.estimateHistoryTokens(
            preparedMessages.filter(m => m && m.role === 'system' && !m._isSummaryBlock),
            connection.model
          );
          const workingSystemTokens = ContextManager.estimateHistoryTokens(
            workingMessages.filter(m => m && m.role === 'system' && !m._isSummaryBlock),
            connection.model
          );
          const extraSystemTokens = Math.max(0, effectiveSystemTokens - workingSystemTokens);

          const compactionOptions = {
            ...connection.contextOptions,
            model: connection.model,
            toolDefinitions: stepToolDefinitions,
            extraInputTokens: calibratedInputOffset + extraSystemTokens
          };
          if (!compressionUnavailable && connection.summarizeHistory && ContextManager.shouldCompress(workingMessages, compactionOptions)) {
            callbacks.onCompactionStart?.(stepIndex);
            const compacted = await ContextManager.compressHistory({
              messages: workingMessages,
              summarizeFn: connection.summarizeHistory,
              options: compactionOptions
            });
            if (compacted.compressed) {
              workingMessages = compacted.messages;
              // Los índices del corte eran del historial anterior a la compactación.
              activeTurnCut.cut = null;
              preparedMessages = await prepareStepMessages(workingMessages);
            } else {
              // Un resumen que falla no avanzará en esta ejecución: repetirlo en cada paso solo añade llamadas.
              compressionUnavailable = true;
            }
          }

          const estimatedStepInput = ContextManager.estimateHistoryTokens(preparedMessages, connection.model)
            + ContextManager.estimateToolDefinitionsTokens(stepToolDefinitions);

          const step = await this.requestStep({
            apiUrl: connection.apiUrl,
            apiType: connection.apiType,
            apiKey: connection.apiKey,
            model: connection.model,
            messages: preparedMessages,
            temperature: connection.temperature,
            reasoningEffort: stepReasoningEffort,
            tools: stepToolDefinitions,
            signal: abortSignal,
            onBeforeRequest
          }, stepIndex, callbacks);

          let { text, toolCalls } = step;
          if (step.truncated) truncated = true;
          if (step.adjustedReasoningEffort && stepReasoningEffort) {
            callbacks.onLog?.({ type: 'warning', text: `The server does not accept reasoning "${stepReasoningEffort}": the rest of this turn uses "${step.adjustedReasoningEffort}".` });
            stepReasoningEffort = step.adjustedReasoningEffort;
          } else if (step.reasoningRejected && stepReasoningEffort) {
            stepReasoningEffort = '';
            callbacks.onLog?.({ type: 'warning', text: 'The server rejected the reasoning parameter: the rest of this turn is sent without it.' });
          }
          if (abortSignal.aborted) {
            if (!text) throw createCancelledError();
            // Al detener se conserva como respuesta el texto recibido, sin ejecutar herramientas.
            toolCalls = [];
          }
          lastStats = step.stats || lastStats;
          if (step.stats && Number.isFinite(step.stats.promptTokens) && step.stats.promptTokens > 0) {
            calibratedInputOffset = Math.max(0, Math.round(step.stats.promptTokens - estimatedStepInput));
          }
          getMessageTurns().addStepUsage(usage, step.stats, { assumeEstimated: true });
          callbacks.onUsage?.({ ...usage });

          // Sin llamadas a herramientas, el paso es la respuesta final.
          if (toolCalls.length === 0) {
            if (!text.trim() && workingMessages.at(-1)?.role === 'tool') {
              callbacks.onLog?.({ type: 'warning', text: 'Model ended the tool loop without producing a response.' });
            }
            finish('final_response', text, step.stats);
            break;
          }

          // El nombre que se guarda y se reenvía es el registrado, aunque el modelo use un alias.
          for (const call of toolCalls) {
            const tool = this.registry.getTool(call.function?.name);
            if (tool) call.function.name = tool.name;
          }
          if (this.isToolCallText(text)) text = '';

          if (trackToolBatch(toolCalls) > 0) {
            status = 'loop_detected';
            finish('loop_detected', [text, loopNotice].filter(Boolean).join('\n\n'), step.stats);
            break;
          }

          const offeredTools = new Set(stepToolDefinitions.map(definition => definition?.function?.name));
          const batch = await this.executeToolBatch(toolCalls, {
            stepIndex, toolContext, signal: abortSignal, dispatchToolCall, offeredTools, createMessageId, callbacks
          });
          toolCallCount += batch.results.length;
          trackToolBatch.observe(toolCalls, batch.results);

          // Cada assistant con tool_calls va seguido de los mensajes tool de sus resultados: solo se guardan las
          // llamadas ejecutadas (el lote se corta al ceder el turno o al cancelar).
          const assistantMsg = {
            id: createMessageId('assistant', { stepIndex }),
            role: 'assistant',
            content: text || null,
            tool_calls: toolCalls.slice(0, batch.results.length)
          };
          const stepStats = getMessageTurns().compactStepStats(step.stats);
          if (stepStats) assistantMsg.stats = stepStats;
          // Solo vive durante el turno: buildEffectiveMessages lo reenvía y el historial devuelto lo omite.
          if (step.reasoningReplay) assistantMsg.reasoningReplay = step.reasoningReplay;
          workingMessages.push(assistantMsg, ...batch.toolMessages);
          // El historial de un paso cerrado (assistant con sus tool) permite grabar lo hecho antes de acabar el turno.
          callbacks.onStepDone?.(stepIndex, { type: 'tool_execution', text, history: workingMessages.map(withoutReasoningReplay) });

          stepIndex++;

          // Una herramienta puede ceder el turno al usuario (ask_user) o requerir aprobación interactiva:
          // el bucle termina y la respuesta del usuario llega como el siguiente mensaje.
          if (batch.results.some(endsTurn)) break;
        }
      } catch (err) {
        status = abortSignal.aborted ? 'cancelled' : 'error';
        executionError = abortSignal.aborted ? createCancelledError() : err;
      }

      // `status`: completed, loop_detected, step_limit, cancelled o error (con `error`).
      return {
        status,
        finalText,
        stepsCount: stepIndex,
        truncated,
        toolCallCount,
        history: workingMessages.map(withoutReasoningReplay),
        usage,
        stats: {
          tokens: lastStats?.tokens || 0,
          tokensPerSec: lastStats?.tokensPerSec || 0,
          cachedTokens: lastStats?.cachedTokens || 0,
          cacheCreationTokens: lastStats?.cacheCreationTokens || 0,
          promptTokens: lastStats?.promptTokens || 0,
          completionTokens: lastStats?.completionTokens || 0,
          totalTokens: lastStats?.totalTokens || 0,
          reasoningTokens: lastStats?.reasoningTokens || 0,
          reasoningEstimated: lastStats?.reasoningEstimated === true,
          ttftSec: lastStats?.ttftSec || 0,
          totalSec: lastStats?.totalSec || ((performance.now() - startTime) / 1000).toFixed(2),
          isEstimated: lastStats?.isEstimated ?? true
        },
        error: executionError
      };
    }
  }

  const registry = new ToolRegistry();
  const executor = new ToolExecutor(registry);
  const runtime = new AgentRuntime({ registry, executor });

  return {
    PLAYWRIGHT_LOCAL_TOOLS,
    TOOL_WORKFLOW_INSTRUCTION,
    isToolEnabled,
    browserOfTool,
    Tool,
    ToolRegistry,
    ToolExecutor,
    AgentRuntime,
    registry,
    executor,
    runtime,
    dispatchToolCall: (toolCall, options) => executor.dispatchToolCall(toolCall, options)
  };
});
