/**
 * Ciclo de vida de los servicios MCP externos gestionados por el servidor local:
 * arranque en segundo plano, autorización OAuth, parada y configuración.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'));
  } else {
    root.ChatMcpExternal = factory(root.ChatUtils, root.ChatI18n);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, I18n) {
  'use strict';

  // Estados de service_status en py/mcp/manager.py; tests/fixtures/mcp/contract.json (serviceStatuses) es la lista
  // común que comprueban las pruebas de los dos lados.
  /** Arrancando: instala sus dependencias o espera el handshake (y la autorización OAuth). */
  const isBusy = status => status === 'installing' || status === 'starting';
  /** En marcha con sus herramientas registradas: es el único que se puede detener. */
  const isRunning = status => status === 'running';
  /** En marcha o arrancando: no hay que volver a arrancarlo. */
  const isActive = status => isRunning(status) || isBusy(status);
  /** Detenido o caído; sin conexión (status null) no se puede arrancar. */
  const canStart = status => status === 'stopped' || status === 'error';
  const McpStatus = Object.freeze({ isBusy, isRunning, isActive, canStart });

  const { resolveDep, delay } = Utils;
  const START_POLL_MS = 1000;
  const START_DEADLINE_MS = 1200000;

  const getConfig = () => resolveDep('ChatConfig', './config-store.js');
  const getState = () => resolveDep('ChatState', './state.js');

  /** Cambia en ChatState los campos de un servicio externo; su tarjeta en Ajustes › MCP los pinta. */
  function updateExternalServerState(serverId, changes) {
    getState().set('mcp', current => ({
      ...current,
      externalServers: current.externalServers.map(server => (server.id === serverId ? { ...server, ...changes } : server))
    }));
  }

  /** Pide el arranque y espera su resultado en el estado que publica el pulso central. */
  async function startExternalServer(manager, serverId, onProgress) {
    const started = await manager.request('zerochat/external/servers/start', { serverId });
    manager.restartLiveWatch();
    await manager.applyLiveState(started);

    const State = getState();
    const startingError = (server, timeout = false) => Object.assign(
      new Error(timeout ? `MCP server '${serverId}' is still starting.` : `MCP server '${serverId}' did not start: ${server?.status || 'unknown'}`),
      { code: timeout ? 'EXTERNAL_START_WAIT_TIMEOUT' : 'EXTERNAL_START_STATUS_UNAVAILABLE', externalServer: server }
    );
    const inspect = (snapshot, resolve, reject) => {
      const server = snapshot.servers?.find(item => item.id === serverId);
      onProgress?.(server);
      if (McpStatus.isRunning(server?.status)) resolve(snapshot);
      else if (!McpStatus.isBusy(server?.status)) reject(startingError(server));
    };
    if (typeof document === 'undefined') {
      // El runner espera la disponibilidad de las herramientas antes de arrancar el turno.
      const deadline = Date.now() + START_DEADLINE_MS;
      let snapshot = started;
      while (true) {
        const server = snapshot.servers?.find(item => item.id === serverId);
        if (!server && snapshot.unchanged) {
          snapshot = { ...snapshot, servers: State.get('mcp').externalServers };
          continue;
        }
        onProgress?.(server);
        if (McpStatus.isRunning(server?.status)) return snapshot;
        if (!McpStatus.isBusy(server?.status)) throw startingError(server);
        if (Date.now() >= deadline) throw startingError(server, true);
        await delay(START_POLL_MS);
        snapshot = await manager.readLiveState();
      }
    }

    let unsubscribe;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        unsubscribe = State.subscribe('mcp', snapshot => {
          if (snapshot.status !== 'connected') reject(startingError());
          else inspect({ servers: snapshot.externalServers }, resolve, reject);
        });
        timer = setTimeout(() => {
          reject(startingError(State.get('mcp').externalServers.find(item => item.id === serverId), true));
        }, START_DEADLINE_MS);
        inspect({ servers: State.get('mcp').externalServers }, resolve, reject);
      });
    } finally {
      clearTimeout(timer);
      unsubscribe?.();
    }
  }

  async function stopExternalServer(manager, serverId) {
    const result = await manager.request('zerochat/external/servers/stop', { serverId });
    await manager.applyLiveState(result);
    return result;
  }

  async function configureExternalServer(manager, serverId, options) {
    const result = await manager.request('zerochat/external/servers/configure', { serverId, options });
    await manager.applyLiveState(result);
    return result;
  }

  /** Guarda (o borra con `value` null) un secreto que declara el servicio; la respuesta trae la lista sin valores. */
  async function setExternalServerSecret(manager, serverId, name, value) {
    const result = await manager.request('zerochat/external/servers/secret', { serverId, name, value });
    await manager.applyLiveState(result);
    return result;
  }

  /**
   * Inicia o detiene un servicio externo y refleja el progreso en ChatState. La autorización OAuth que
   * pida el arranque se abre una vez en otra pestaña. Devuelve true si la acción terminó correctamente.
   */
  async function runExternalServerAction(manager, serverId, action) {
    updateExternalServerState(serverId, { status: action === 'start' ? 'starting' : 'stopped', error: null, oauthUrl: null });
    let didAutoOpenOAuth = false;
    const reportProgress = server => {
      const url = server?.oauthUrl;
      if (url && !didAutoOpenOAuth && typeof window !== 'undefined' && /^https?:\/\//i.test(url)) {
        didAutoOpenOAuth = true;
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    };
    try {
      if (action === 'start') await manager.startExternalServer(serverId, reportProgress);
      else await manager.stopExternalServer(serverId);
      return true;
    } catch (error) {
      const stillPending = action === 'start' && (error.code === 'EXTERNAL_START_WAIT_TIMEOUT' ||
        (error.code === 'EXTERNAL_START_STATUS_UNAVAILABLE' && !error.externalServer));
      if (!error.code?.startsWith('EXTERNAL_START_')) console.error(`[MCP] Error trying to ${action} external server:`, error);
      updateExternalServerState(serverId, {
        status: error.externalServer?.status || (stillPending ? 'starting' : (action === 'start' ? 'stopped' : 'running')),
        error: I18n.t(stillPending ? 'mcp_external_start_wait_timeout' : 'mcp_external_action_error'),
        ...(error.externalServer?.oauthUrl ? { oauthUrl: error.externalServer.oauthUrl } : {})
      });
      return false;
    }
  }

  /**
   * Ejecuta `action` con el servicio detenido y lo vuelve a arrancar si estaba en marcha.
   * Devuelve false si no se pudo detener o volver a arrancar.
   */
  async function withExternalServerStopped(manager, serverId, action = async () => {}) {
    const server = getState().get('mcp').externalServers.find(item => item.id === serverId);
    const wasRunning = McpStatus.isRunning(server?.status);
    if (wasRunning && !await manager.runExternalServerAction(serverId, 'stop')) return false;
    let restarted = true;
    try {
      await action();
    } finally {
      if (wasRunning) restarted = await manager.runExternalServerAction(serverId, 'start');
    }
    return restarted;
  }

  const reconcileQueues = new WeakMap();

  /** Identificadores de servicios MCP externos requeridos por el entorno del proyecto activo. */
  function desiredExternalServers(appConfig = getConfig().getActive()) {
    const ids = Array.isArray(appConfig?.mcpServers) ? appConfig.mcpServers : [];
    return [...new Set(ids.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))];
  }

  /**
   * Concilia en serie los servicios externos en ejecución con el proyecto activo: detiene los que
   * sobran y arranca los habilitados que siguen
   * detenidos. Devuelve `{ started, stopped, failed }` con sus ids.
   */
  function reconcileProjectServers(manager, appConfig = getConfig().getActive(), servers = getState().get('mcp').externalServers) {
    const prev = reconcileQueues.get(manager) || Promise.resolve();
    const run = prev.catch(() => { /* la conciliación anterior ya registró su error */ }).then(async () => {
      const State = getState();
      const started = [];
      const stopped = [];
      const failed = [];
      if (State.get('mcp').status !== 'connected') return { started, stopped, failed };

      const desired = new Set(desiredExternalServers(appConfig));
      const initialServers = servers || State.get('mcp').externalServers || [];

      for (const server of initialServers) {
        if (!server?.id || desired.has(server.id)) continue;
        if (!McpStatus.isRunning(server.status) && !McpStatus.isBusy(server.status)) continue;
        if (await manager.runExternalServerAction(server.id, 'stop')) stopped.push(server.id);
      }

      for (const serverId of desired) {
        const liveList = State.get('mcp').externalServers || [];
        const current = liveList.find(item => item?.id === serverId) || initialServers.find(item => item?.id === serverId);
        if (!current || current.lazy || !McpStatus.canStart(current.status)) continue;
        if (await manager.runExternalServerAction(serverId, 'start')) started.push(serverId);
        else failed.push(serverId);
      }

      return { started, stopped, failed };
    });
    reconcileQueues.set(manager, run);
    return run;
  }

  return {
    isBusy,
    isRunning,
    isActive,
    canStart,
    startExternalServer,
    stopExternalServer,
    configureExternalServer,
    setExternalServerSecret,
    runExternalServerAction,
    withExternalServerStopped,
    reconcileProjectServers
  };
});
