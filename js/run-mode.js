/**
 * Modo ejecución desatendida (zerochat.py --prompt, --conversation y --run-file), solo en el runner de
 * Node.js: pide el prompt o carga la conversación existente, informa del paso en curso, termina en
 * needs_input si el servidor pausa una herramienta sin permiso (tool_approval), exporta si se pidió
 * (--export) y devuelve el resultado o el estado de espera al usuario (needs_input).
 * Todo viaja por JSON-RPC zerochat/run/*.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'));
  } else {
    root.ChatRunMode = factory(root.ChatUtils);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

  const { resolveDep } = Utils;
  const getState = () => resolveDep('ChatState', './state.js');
  const getMcpManager = () => resolveDep('ChatMCP', './mcp.js').manager;
  const getProfiles = () => resolveDep('ChatProfileRepository', './profile-repository.js');
  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getProfileCheck = () => resolveDep('ChatProfileCheck', './profile-check.js');
  const getMessageTurns = () => resolveDep('ChatMessageTurns', './message-turns.js');

  // El streaming informa como mucho cada este intervalo; el resto de avisos, siempre.
  const STREAM_PROGRESS_INTERVAL_MS = 2000;
  const CONNECT_ATTEMPTS = 30;
  const CONNECT_RETRY_MS = 1000;

  /** Envía cada aviso de progreso, salvo los de streaming más seguidos que el intervalo, que se descartan. */
  function createProgressReporter(send, intervalMs = STREAM_PROGRESS_INTERVAL_MS) {
    let lastStreamAt = -Infinity;
    return event => {
      if (event.kind === 'stream') {
        const now = Date.now();
        if (now - lastStreamAt < intervalMs) return;
        lastStreamAt = now;
      }
      send(event);
    };
  }

  async function waitForBackend(startupConnection, connectBackend) {
    let connection = await startupConnection;
    for (let attempt = 1; !connection.success && attempt < CONNECT_ATTEMPTS; attempt++) {
      await new Promise(resolve => setTimeout(resolve, CONNECT_RETRY_MS));
      connection = await connectBackend();
    }
    if (!connection.success) throw new Error('Could not connect to the local server.');
  }

  /**
   * Ejecuta la petición: `startupConnection` es la conexión del arranque, `connectBackend` la
   * reintenta, `activateSessionProfile` activa sin guardarlo el perfil pedido (nombre o id),
   * `submitComposerText` envía el prompt como el usuario (o continúa con `{ resume: true }`), con el
   * tope `maxSteps`, y devuelve { text }, { error } o { limit }, `exportConversation` da la
   * conversación activa en un formato de ChatExport, `switchToSession` cambia a una conversación
   * existente y `startNewSession` abre sin --conversation la conversación nueva cuyo id eligió el
   * servidor (el de --run-file o uno propio). En una ejecución describeImages, `describeImages` describe las imágenes
   * de la rama en lugar del turno, con el prompt como instrucción, y devuelve { text } o { error }.
   */
  async function start(runId, {
    startupConnection,
    connectBackend,
    activateSessionProfile,
    submitComposerText,
    describeImages,
    exportConversation,
    switchToSession,
    startNewSession
  }) {
    const send = (method, params = {}) => getMcpManager().request(method, { run_id: runId, ...params });
    const report = createProgressReporter(event => {
      send('zerochat/run/progress', event).catch(error => console.warn('[RunMode] Could not report progress:', error));
    });
    // El consumo acumulado tras cada llamada al modelo, en orden: el resultado espera al último para que la
    // fila de la ejecución quede con el total aunque el proceso termine justo después.
    let usageSent = Promise.resolve();
    const reportUsage = usage => {
      usageSent = usageSent.then(() => send('zerochat/run/usage', {
        model_calls: usage.modelCalls,
        prompt_tokens: usage.promptTokens,
        completion_tokens: usage.completionTokens,
        cached_tokens: usage.cachedTokens,
        reasoning_tokens: usage.reasoningTokens,
        estimated: usage.estimated
      })).catch(error => console.warn('[RunMode] Could not report usage:', error));
    };
    try {
      await waitForBackend(startupConnection, connectBackend);
      const {
        prompt,
        profile,
        profile_data: profileData,
        profiles: serverProfiles,
        export: exportFormat,
        conversation_id: conversationId,
        new_conversation_id: newConversationId,
        max_steps: maxSteps = null,
        max_tokens: maxTokens = null,
        project_mode: projectMode = null,
        language,
        reasoning = null,
        subagents = false,
        is_agent_run: isAgentRun = false,
        system_prompt: agentSystemPrompt = null,
        describe_images: describeOptions = null
      } = await send('zerochat/run/prompt');
      const activeLanguage = resolveDep('ChatI18n', './i18n.js').setLanguage(language);
      // --run-file decide si se inyectan las normas y el estado del proyecto; --prompt y --conversation, no (null).
      if (typeof projectMode === 'boolean') getConfig().updateRuntime({ projectMode });
      // «Subagentes» solo en una ejecución controladora (controller: true o un chat lanzado con «Subagentes»): ofrece las
      // herramientas del controlador que publica su servidor.
      getConfig().updateRuntime({ sessionOnly: true, language: activeLanguage, isAgentRun, agentSystemPrompt, subagents: subagents === true });
      // El runner no tiene base de conocimiento del navegador: solo consulta las ramas del servidor del proyecto.
      getConfig().updateRuntime({ localRagActive: false });

      const isConversationMode = Boolean(conversationId);
      if (!isConversationMode && (typeof prompt !== 'string' || !prompt)) {
        throw new Error('The local server returned no prompt.');
      }

      // Los perfiles del servidor quedan en memoria para esta ejecución: el de la ejecución y los que
      // switch_model puede activar si el usuario los nombra. La credencial del runner no los puede listar.
      // Llegan sin API key: la de uno se pide al servidor al activarlo; la del de la ejecución viene en profile_data.
      getProfiles().setSessionKeyLoader(async id => (await send('zerochat/run/profile', { id }))?.profile);
      for (const serverProfile of Array.isArray(serverProfiles) ? serverProfiles : []) {
        try {
          getProfiles().registerSessionProfile(serverProfile, { keyless: true });
        } catch (error) {
          console.warn('[RunMode] Skipping an invalid server profile:', error);
        }
      }
      if (profileData) getProfiles().registerSessionProfile(profileData);

      const activateNamed = async name => {
        const match = getProfiles().findByName(name) || getProfiles().get(name);
        if (!match) throw new Error(`Profile not found: ${name}`);
        await activateSessionProfile(match.id);
        report({ kind: 'profile', text: match.name });
      };
      if (profile) await activateNamed(profile);

      // La comprobación del perfil, como en la interfaz, solo para el límite de contexto real: si el turno no llega al
      // modelo, lo dice su resultado (error_kind) y el servidor lo repite con el perfil de respaldo.
      getProfileCheck().start();
      await getProfileCheck().settled();

      if (isConversationMode) {
        await switchToSession(conversationId);
      } else if (newConversationId) {
        // El runner de Node solo puede guardar la conversación que eligió el servidor, y quien lanzó la ejecución
        // la busca por ese id.
        await startNewSession(newConversationId);
      }
      // Prevalecen el razonamiento explícito de la ejecución y, en chats humanos, el guardado en la conversación.
      const savedReasoning = !isAgentRun && isConversationMode ? getState().getSession(conversationId)?.reasoningEffort : null;
      const effectiveReasoning = typeof reasoning === 'string' ? reasoning : savedReasoning;
      if (typeof effectiveReasoning === 'string' && effectiveReasoning) {
        getConfig().updateRuntime({ reasoningEffort: effectiveReasoning });
      }

      await getMcpManager().reconcileProjectServers();

      let generated = null;
      if (describeOptions) {
        generated = await describeImages(prompt, describeOptions, {
          request: send,
          onProgress: text => report({ kind: 'status', text }),
          onWarning: text => report({ kind: 'warning', text }),
          onUsage: reportUsage
        });
      } else if (isConversationMode && (!prompt || typeof prompt !== 'string')) {
        const State = getState();
        const messages = State.get('messages');
        const cleaned = getMessageTurns().prepareConversationForContinuation(messages);
        if (cleaned.length !== messages.length) {
          State.replaceMessages(cleaned);
        }
        generated = await submitComposerText('', { resume: true, onProgress: report, onUsage: reportUsage, maxSteps, maxTokens });
      } else {
        generated = await submitComposerText(prompt, { onProgress: report, onUsage: reportUsage, maxSteps, maxTokens });
      }

      const question = getMessageTurns().pendingAskUserQuestion(getState().get('messages'));
      const pendingAuth = getMessageTurns().pendingToolApproval(getState().get('messages'));
      if (question) report({ kind: 'user_request', text: question });

      // La conversación queda guardada con la pausa, nueva o no: se reanuda por su id.
      let result;
      if (generated?.error) {
        result = { error: generated.error, errorKind: generated.errorKind };
      } else if (generated?.limit) {
        result = { limit: generated.limit };
      } else if (question) {
        result = { needs_input: { kind: 'ask_user', text: question } };
      } else if (pendingAuth) {
        result = { needs_input: { kind: 'tool_approval', text: pendingAuth } };
      } else {
        result = { text: generated?.text || '' };
      }

      if (exportFormat) {
        try {
          await send('zerochat/run/export', { content: await exportConversation(exportFormat) });
        } catch (error) {
          console.error('[RunMode] Could not export the conversation:', error);
        }
      }

      await usageSent;
      if (result.needs_input) {
        await send('zerochat/run/result', { needs_input: result.needs_input });
      } else if (result.limit) {
        await send('zerochat/run/result', { limit: result.limit });
      } else if (result.error) {
        await send('zerochat/run/result', { error: result.error, ...(result.errorKind ? { error_kind: result.errorKind } : {}) });
      } else {
        await send('zerochat/run/result', { text: result.text });
      }
    } catch (error) {
      console.error('[RunMode] Unattended run failed:', error);
      await usageSent;
      await send('zerochat/run/result', { error: error?.message || String(error) })
        .catch(sendError => console.error('[RunMode] Could not send the result:', sendError));
    } finally {
      getProfiles().clearSessionProfile();
      window.close();
    }
  }

  return {
    createProgressReporter,
    start
  };
}));
