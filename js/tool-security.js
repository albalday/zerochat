/**
 * Módulo de Seguridad y Autorización de Herramientas (ChatToolSecurity) para ZeroChat.
 *
 * Caché en memoria del estado de permisos que exporta el backend (SQLite y capa de sesión):
 * - Lecturas síncronas sobre el último estado recibido, sin decisiones propias ni normalización.
 * - Escrituras como parches parciales a `zerochat/security/update`, adoptando el estado que devuelve.
 * - Sin persistencia local. Isomórfico (Node.js y navegador).
 */

(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory();
  } else {
    root.ChatToolSecurity = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Claves del estado exportado por el backend que guarda la caché.
  const POLICY_KEYS = ['allowAll', 'directoryRules', 'defaultDirectoryRules', 'tools', 'servers', 'commandPatterns'];

  const emptyPolicies = () => ({
    allowAll: false,
    directoryRules: [],
    defaultDirectoryRules: [],
    tools: {},
    servers: {},
    commandPatterns: { global: [], project: [], session: [] }
  });

  const POLICY_PRIORITY = { allow: 1, ask: 2, deny: 3 };

  const globMatch = (text, pattern) => {
    let ti = 0, pi = 0, star = -1, match = 0;
    while (ti < text.length) {
      if (pi < pattern.length && pattern[pi] === '*') { star = pi++; match = ti; }
      else if (pi < pattern.length && pattern[pi] === text[ti]) { ti++; pi++; }
      else if (star !== -1) { ti = ++match; pi = star + 1; }
      else return false;
    }
    while (pi < pattern.length && pattern[pi] === '*') pi++;
    return pi === pattern.length;
  };

  const ruleSpecificity = expr => {
    const exact = expr.includes('*') ? 0 : 1;
    const tokens = expr.split(/\s+/).filter(Boolean);
    const fixedTokens = tokens.filter(tok => !tok.includes('*')).length;
    const literalChars = tokens.reduce((sum, tok) => sum + tok.replace(/\*/g, '').length, 0);
    return [exact, fixedTokens, literalChars];
  };

  const compareTuple = (a, b) => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  };

  const entryOf = (map, id) => (typeof id === 'string' && Object.hasOwn(map, id) ? map[id] : null);

  const listOf = (map, keyProp) => Object.entries(map)
    .map(([key, entry]) => ({ [keyProp]: key, ...entry }))
    .sort((a, b) => (b.grantedAt || 0) - (a.grantedAt || 0));

  class ToolSecurityManager {
    constructor() {
      this.mcpClient = null;
      this.onProjectContext = null;
      this.policies = emptyPolicies();
      this.listeners = new Set();
    }

    setMcpClient(client, { onProjectContext = null } = {}) {
      this.mcpClient = client || null;
      this.onProjectContext = typeof onProjectContext === 'function' ? onProjectContext : null;
    }

    /** Adopta el estado de políticas del backend o de una ejecución; solo cambian las claves presentes. */
    applyPolicies(policies) {
      if (!policies || typeof policies !== 'object') return null;
      for (const key of POLICY_KEYS) {
        if (policies[key] !== undefined) this.policies[key] = policies[key];
      }
      this.listeners.forEach(fn => {
        try { fn(this); } catch (e) { console.warn('[ChatToolSecurity] Listener failed:', e); }
      });
      return policies;
    }

    /**
     * Capa de sesión para una ejecución en servidor: lo guardado (allowAll, reglas de directorio, entradas y patrones
     * permanentes) lo lee la ejecución de SQLite, para que esta copia no tape lo que se apruebe después.
     */
    snapshot() {
      const sessionEntries = map => Object.fromEntries(Object.entries(map).filter(([, entry]) => entry?.scope === 'session'));
      return structuredClone({
        tools: sessionEntries(this.policies.tools),
        servers: sessionEntries(this.policies.servers),
        commandPatterns: { session: this.policies.commandPatterns.session }
      });
    }

    _client(action) {
      if (!this.mcpClient) throw new Error(`Local server connection is required to ${action}.`);
      return this.mcpClient;
    }

    async _patchBackend(patch) {
      const res = await this._client('update security policies').request('zerochat/security/update', patch);
      this.applyPolicies(res?.policies);
      if (res?.projectContext) this.onProjectContext?.(res.projectContext);
    }

    /**
     * Resuelve un reto en el backend y refresca las políticas. La tarjeta devuelve el tipo de decisión
     * o un objeto con su patrón de comando o regla de directorio.
     */
    async authorizeChallenge(challengeId, decision, options = {}) {
      const client = this._client('authorize challenges');
      const { decision: decType, commandPattern, directoryRule } = (typeof decision === 'object' && decision !== null)
        ? decision
        : { decision };
      const params = {
        challengeId,
        decision: decType,
        ...(commandPattern ? { commandPattern } : {}),
        ...(directoryRule ? { directoryRule } : {})
      };
      const result = await client.request('zerochat/security/authorize', params, options.signal ? { signal: options.signal } : undefined);
      this.applyPolicies(result?.policies);
      if (result?.projectContext) this.onProjectContext?.(result.projectContext);
      return result;
    }

    subscribe(listener) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }

    getAllowAll() {
      return this.policies.allowAll === true;
    }

    async setAllowAll(allowAll) {
      await this._patchBackend({ allowAll: Boolean(allowAll) });
    }

    getDirectoryRules() {
      return [...this.policies.directoryRules];
    }

    getDefaultDirectoryRules() {
      return [...this.policies.defaultDirectoryRules];
    }

    async setDirectoryRules(rules) {
      await this._patchBackend({ directoryRules: rules });
    }

    async addDirectoryRule(rule) {
      await this._patchBackend({ addDirectoryRules: [rule] });
    }

    getToolPolicy(toolId) {
      return entryOf(this.policies.tools, toolId)?.policy || null;
    }

    /** Política efectiva de una herramienta aplicando reglas exactas y con comodín `*` por especificidad (deny > ask > allow). */
    resolveToolPolicy(toolId) {
      if (typeof toolId !== 'string' || !toolId) return null;
      let bestKey = null;
      let bestPolicy = null;
      for (const [pattern, entry] of Object.entries(this.policies.tools || {})) {
        const policy = entry?.policy;
        if (!policy || !POLICY_PRIORITY[policy]) continue;
        if (pattern !== toolId && toolId === 'run_command') continue;
        if (!globMatch(toolId, pattern)) continue;
        const key = [...ruleSpecificity(pattern), POLICY_PRIORITY[policy]];
        if (!bestKey || compareTuple(key, bestKey) > 0) {
          bestKey = key;
          bestPolicy = policy;
        }
      }
      return bestPolicy;
    }

    /** 'ask' revoca la política guardada salvo con explicitAsk (regla de freno); 'allow' o 'deny' la concede. */
    async setToolPolicy(toolId, policy, { serverName = '', originalName = toolId, explicitAsk = false } = {}) {
      if (policy === 'ask' && !explicitAsk) return this.revokeToolPolicy(toolId);
      await this._patchBackend({ tools: { [toolId]: { policy, serverName, originalName } } });
    }

    async revokeToolPolicy(toolId) {
      await this._patchBackend({ tools: { [toolId]: null } });
    }

    getServerPolicy(serverId) {
      return entryOf(this.policies.servers, serverId)?.policy || null;
    }

    /** 'ask' revoca la política guardada, como setToolPolicy; 'allow' o 'deny' la concede. */
    async setServerPolicy(serverId, policy, { serverName = serverId } = {}) {
      if (policy === 'ask') return this.revokeServerPolicy(serverId);
      await this._patchBackend({ servers: { [serverId]: { policy, serverName } } });
    }

    async revokeServerPolicy(serverId) {
      await this._patchBackend({ servers: { [serverId]: null } });
    }

    /** Patrones de comando que rigen: de todos los proyectos, de este proyecto y de la sesión. */
    getCommandPatterns() {
      const { global = [], project = [], session = [] } = this.policies.commandPatterns || {};
      return { global: [...global], project: [...project], session: [...session] };
    }

    /** Sustituye los patrones de comando guardados (`global` y `project`); los de sesión no se guardan. */
    async setCommandPatterns({ global = [], project = [] } = {}) {
      await this._patchBackend({ commandPatterns: { global, project } });
    }

    async clearAllAuthorizations() {
      const revokeAll = map => Object.fromEntries(Object.keys(map).map(id => [id, null]));
      await this._patchBackend({
        tools: revokeAll(this.policies.tools),
        servers: revokeAll(this.policies.servers),
        commandPatterns: { global: [], project: [] }
      });
    }

    listAuthorizedTools() {
      return listOf(this.policies.tools, 'toolId');
    }

    listAuthorizedServers() {
      return listOf(this.policies.servers, 'serverId');
    }
  }

  return {
    ToolSecurityManager,
    manager: new ToolSecurityManager()
  };
});
