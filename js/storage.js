/**
 * Almacenamiento de ZeroChat (ChatStorage):
 * - Preferencias y documentos ligeros en localStorage, con el prefijo propio de la aplicación.
 * - Sesión efímera de cada backend en su propia cookie.
 * - Conversaciones y mensajes en IndexedDB (ZeroChatDB), en el orden de la conversación.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./storage-db.js'));
  } else {
    root.ChatStorage = factory(root.ChatUtils, root.ZeroChatDB);
  }
})(typeof self !== 'undefined' ? self : this, function (Utils, Database) {
  'use strict';

  const { createId, normalizeBackendUrl, resolveDep, canonicalJson, dataUrlByteSize, dataUrlToBytes } = Utils;
  const { STORES, requestResult, transactionDone, deleteAndVisitByIndex, getAllByIndex } = Database;

  const STORAGE_PREFIX = 'zerochat_';
  const BACKEND_SESSION_COOKIE_PREFIX = 'zerochat_backend_session_v2_';
  const BACKEND_SESSION_MAX_AGE_SECONDS = 26 * 60 * 60;
  // Claves gestionadas por el esquema de IndexedDB que no se copian tal cual del mensaje original.
  const INTERNAL_MESSAGE_RECORD_KEYS = new Set(['id', 'messageId', 'conversationId', 'position', 'role', 'content', 'blobIds']);
  // Tope de tamaño de un blob en bytes: coincide con MAX_BLOB_SIZE en py/storage/db.py.
  const MAX_BLOB_SIZE = 50 * 1024 * 1024;
  // Formato de identificador de blob (SHA-256 hex): coincide con BLOB_ID_PATTERN en py/storage/db.py.
  const BLOB_ID_PATTERN = /^[0-9a-f]{64}$/;
  // IDs por consulta de zerochat/blobs/has: coincide con MAX_BLOB_IDS_PER_CHECK en py/storage/db.py.
  const MAX_BLOB_IDS_PER_CHECK = 1000;
  // Tope de longitud de título: coincide con MAX_CONVERSATION_TITLE_LENGTH en py/storage/db.py.
  const MAX_CONVERSATION_TITLE_LENGTH = 256;
  const BLOB_TRANSFER_CONCURRENCY = 4;
  let lastClearAllStorageError = '';
  const memoryStorageFallback = new Map();
  const syncedBlobIds = new Set();
  const syncedPrefixByConv = new Map();
  const externalizedImageIds = new WeakMap();
  let syncedBlobClient;
  let remoteConversationList = null;
  let conversationListSeq = 0;

  function ensureBlobSyncCache(cacheKey = getMCP().manager.client || null) {
    if (cacheKey !== syncedBlobClient) {
      syncedBlobIds.clear();
      syncedPrefixByConv.clear();
      syncedBlobClient = cacheKey;
    }
  }

  /** Extrae el tipo MIME de un data URL (`data:<mime>;...`), o `fallback` si no lo trae. */
  function parseDataUrlMimeType(dataUrl, fallback = 'application/octet-stream') {
    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
      const scIdx = dataUrl.indexOf(';');
      if (scIdx > 5) return dataUrl.slice(5, scIdx).trim() || fallback;
    }
    return fallback;
  }

  /** Resumen en tiempo O(1) de un data URL para detectar cambios sin serializar megabytes de base64. */
  function inlineDataUrlDigest(dataUrl) {
    const len = dataUrl.length;
    let hash = 2166136261;
    const step = Math.max(1, Math.floor(len / 64));
    for (let i = 0; i < len; i += step) {
      hash ^= dataUrl.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `${len}:${dataUrl.slice(0, 64)}:${dataUrl.slice(-64)}:${hash >>> 0}`;
  }

  /** Firma determinista (independiente del orden de claves y sin serializar dataUrl en imágenes) para el prefijo sincronizado. */
  function messageFingerprint(msg) {
    if (!Array.isArray(msg?.images) || !msg.images.some(img => img?.dataUrl)) return canonicalJson(msg);
    const images = msg.images.map(img => {
      if (!img || typeof img !== 'object' || !img.dataUrl) return img;
      const { dataUrl, ...rest } = img;
      return img.blobId ? { ...rest, blobId: img.blobId } : { ...rest, _inlineImage: inlineDataUrlDigest(dataUrl) };
    });
    return canonicalJson({ ...msg, images });
  }

  function buildSyncedPrefix(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return null;
    const lastId = messages[messages.length - 1]?.id;
    if (typeof lastId !== 'string' || !lastId) return null;
    return {
      count: messages.length,
      lastId,
      fingerprints: messages.map(messageFingerprint)
    };
  }

  /** Ejecuta `worker` sobre `items` con concurrencia acotada para evitar round-trips en serie sobre redes lentas. */
  async function runBounded(items, concurrency, worker) {
    for (let i = 0; i < items.length; i += concurrency) {
      await Promise.all(items.slice(i, i + concurrency).map(worker));
    }
  }

  function getWebStorage() {
    try {
      if (typeof localStorage !== 'undefined') return localStorage;
    } catch (_) {
      // Web storage unavailable or blocked by environment
    }
    return {
      getItem: key => memoryStorageFallback.get(key) ?? null,
      setItem: (key, value) => memoryStorageFallback.set(key, String(value ?? '')),
      removeItem: key => memoryStorageFallback.delete(key)
    };
  }

  function setStorageItem(name, value) {
    try {
      getWebStorage().setItem(`${STORAGE_PREFIX}${name}`, String(value ?? ''));
    } catch (error) {
      console.warn(`[ChatStorage] Could not save ${name} in localStorage:`, error);
    }
  }

  const getStorageItem = name => {
    try {
      return getWebStorage().getItem(`${STORAGE_PREFIX}${name}`);
    } catch (_) {
      return null;
    }
  };

  const deleteStorageItem = name => {
    try {
      getWebStorage().removeItem(`${STORAGE_PREFIX}${name}`);
    } catch (_) {
      // Storage unavailable or read-only
    }
  };

  /** Sesión con el backend: su URL y el token diario que dio al abrir la página o al identificarse. */
  function normalizeBackendSession(session) {
    if (!session || typeof session !== 'object' || Array.isArray(session)) return null;
    const token = typeof session.token === 'string' ? session.token : '';
    const url = normalizeBackendUrl(session.url);
    if (!token || token.length > 512 || token.trim() !== token || /[\u0000-\u001f\u007f]/.test(token)) return null;
    return url ? { token, url } : null;
  }

  // Con file:// no hay cookies: el backend local solo existe cuando la página se sirve por HTTP.
  const cookiesAvailable = () => typeof document !== 'undefined' && location.protocol !== 'file:';

  // Una cookie por backend, con nombre derivado de su URL: identificarse en uno no pisa el token de otro.
  const backendSessionCookieName = url => `${BACKEND_SESSION_COOKIE_PREFIX}${encodeURIComponent(url)}`;

  function writeCookie(name, value, maxAgeSeconds) {
    const secure = location.protocol === 'https:' ? ';Secure' : '';
    document.cookie = `${name}=${encodeURIComponent(value)};Max-Age=${maxAgeSeconds};Path=/;SameSite=Strict${secure}`;
  }

  /** Cookies de sesión de backend de esta página: `[nombre, valor sin decodificar]`. */
  function backendSessionCookies() {
    return document.cookie.split(';').map(part => part.trim())
      .filter(part => part.startsWith(BACKEND_SESSION_COOKIE_PREFIX))
      .map(part => [part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1)]);
  }

  /** Sesiones guardadas válidas, cada una con el instante en que se guardó (`savedAt`). */
  function readBackendSessions() {
    if (!cookiesAvailable()) return [];
    return backendSessionCookies().flatMap(([name, value]) => {
      try {
        const stored = JSON.parse(decodeURIComponent(value));
        const session = normalizeBackendSession(stored);
        // El nombre ata la cookie a su URL: un valor con otra URL no se adopta.
        if (!session || name !== backendSessionCookieName(session.url)) return [];
        return [{ ...session, savedAt: Number.isFinite(stored.savedAt) ? stored.savedAt : 0 }];
      } catch (_) {
        return [];
      }
    });
  }

  function setBackendSession(session, maxAgeSeconds = BACKEND_SESSION_MAX_AGE_SECONDS) {
    const normalized = normalizeBackendSession(session);
    if (!normalized || !Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 1 || !cookiesAvailable()) return false;
    writeCookie(backendSessionCookieName(normalized.url), JSON.stringify({ ...normalized, savedAt: Date.now() }), maxAgeSeconds);
    return getBackendSession(normalized.url) !== null;
  }

  /** Sesión guardada del backend `url` o, sin `url`, la última que se guardó; null si no hay. */
  function getBackendSession(url) {
    const sessions = readBackendSessions();
    const session = url === undefined
      ? sessions.reduce((latest, item) => (!latest || item.savedAt > latest.savedAt ? item : latest), null)
      : sessions.find(item => item.url === normalizeBackendUrl(url));
    return session ? { token: session.token, url: session.url } : null;
  }

  function loadStorageObject(name, fallback = null) {
    const raw = getStorageItem(name);
    if (!raw) return fallback;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function saveStorageObject(name, value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${label} must be an object.`);
    }
    setStorageItem(name, JSON.stringify(value));
  }

  const loadRuntimeConfigV2 = () => loadStorageObject('runtime_config_v2', null);

  function saveRuntimeConfigV2(config) {
    saveStorageObject('runtime_config_v2', config, 'The runtime configuration');
    return true;
  }

  // Respaldo del entorno de general: sin servidor no hay otro proyecto, así que es el único que se lee.
  const loadGeneralEnvironment = () => loadStorageObject('general_environment_v1', null);
  const saveGeneralEnvironment = environment => saveStorageObject('general_environment_v1', environment, 'The project environment');

  const loadInstructions = () => loadStorageObject('instructions_v1', null);
  const saveInstructions = instructions => saveStorageObject('instructions_v1', instructions, 'The global instructions');

  // Proyectos con la rama RAG del navegador activa ({ [proyecto]: true }): vive en este navegador y el servidor no la guarda.
  const loadLocalRagSelections = () => loadStorageObject('local_rag_selection_v1', {});
  const saveLocalRagSelections = selections => saveStorageObject('local_rag_selection_v1', selections, 'The local RAG selection');

  // El origen (albalday.github.io) es compartido con otras aplicaciones: el borrado completo solo
  // toca las claves propias de ZeroChat.
  function removeOwnedStorageKeys(storage) {
    const keys = [];
    for (let i = 0; i < storage.length; i++) keys.push(storage.key(i));
    keys.filter(key => key.startsWith(STORAGE_PREFIX)).forEach(key => storage.removeItem(key));
  }

  // Errores con los que Chromium rechaza OPFS y Service Workers en file://, donde ZeroChat no los usa.
  const isUnsupportedOriginError = error => ['SecurityError', 'NotSupportedError', 'InvalidStateError'].includes(error?.name)
    || /origin .*not supported|URL protocol .*not supported/i.test(error?.message || '');

  const RESET_OPERATIONS = [
    ['localStorage', () => removeOwnedStorageKeys(localStorage)],
    ['sessionStorage', () => removeOwnedStorageKeys(sessionStorage)],
    ['Cookies', () => {
      if (cookiesAvailable()) backendSessionCookies().forEach(([name]) => writeCookie(name, '', 0));
    }],
    ['ZeroChat IndexedDB', () => Database.deleteOriginDatabases()],
    ['Cache Storage', async () => {
      if (typeof caches === 'undefined') return;
      const results = await Promise.allSettled((await caches.keys()).map(name => caches.delete(name)));
      if (results.some(result => result.status === 'rejected')) throw new Error('Cache Storage deletion failed.');
    }],
    ['OPFS', async () => {
      if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return;
      try {
        const root = await navigator.storage.getDirectory();
        const removals = [];
        for await (const name of root.keys()) removals.push(root.removeEntry(name, { recursive: true }));
        const results = await Promise.allSettled(removals);
        if (results.some(result => result.status === 'rejected')) throw new Error('OPFS deletion failed.');
      } catch (error) {
        if (!isUnsupportedOriginError(error)) throw error;
      }
    }],
    ['Service Workers', async () => {
      if (typeof navigator === 'undefined' || !navigator.serviceWorker?.getRegistrations) return;
      try {
        await Promise.all((await navigator.serviceWorker.getRegistrations()).map(registration => registration.unregister()));
      } catch (error) {
        if (!isUnsupportedOriginError(error)) throw error;
      }
    }]
  ];

  /** Borra todos los datos locales de ZeroChat; si algo falla, getLastClearAllStorageError() da el motivo. */
  async function clearAllStorage() {
    memoryStorageFallback.clear();
    syncedBlobIds.clear();
    syncedPrefixByConv.clear();
    syncedBlobClient = undefined;
    remoteConversationList = null;
    lastClearAllStorageError = '';
    const results = await Promise.allSettled(RESET_OPERATIONS.map(async ([, run]) => run()));
    const failures = results
      .map((result, index) => result.status === 'rejected'
        ? `${RESET_OPERATIONS[index][0]}: ${result.reason?.message || result.reason || 'unknown error'}`
        : '')
      .filter(Boolean);
    lastClearAllStorageError = failures.join(' · ');
    if (failures.length) console.warn('[ChatStorage] Complete local-data reset failed:', lastClearAllStorageError);
    return failures.length === 0;
  }

  const getLastClearAllStorageError = () => lastClearAllStorageError;

  // ==========================================================================
  // Conversaciones y mensajes en IndexedDB
  // ==========================================================================

  /** Ejecuta una operación de IndexedDB; si falla, avisa y propaga el error estructurado. */
  async function attempt(action, operation) {
    try {
      return await operation(await Database.openDatabase());
    } catch (error) {
      console.warn(`[ChatStorage] Could not ${action}:`, error);
      const wrapped = new Error(`Could not ${action}: ${error?.message || String(error)}`, { cause: error });
      wrapped.code = 'STORAGE_ERROR';
      wrapped.action = action;
      throw wrapped;
    }
  }

  const getMCP = () => resolveDep('ChatMCP', './mcp.js');
  const isBackendConnected = () => getMCP().manager.isConnected();
  const requestBackend = (method, params = {}, options = {}) => getMCP().manager.request(method, params, options);
  const ackConversationsRev = res => {
    if (typeof res?.conversationsRev === 'string' && res.conversationsRev) {
      getMCP().manager.recordLocalConversationsRev(res.conversationsRev);
    }
  };

  const conversationRange = id => IDBKeyRange.bound([id, -Infinity], [id, Infinity]);

  // Código del error al abrir sin servidor una conversación de la que solo se tiene la cabecera.
  const CONVERSATION_NOT_DOWNLOADED = 'CONVERSATION_NOT_DOWNLOADED';

  function toConversationHeader(record) {
    const { id, title, createdAt, updatedAt, messageCount, profileId, reasoningEffort, serverRun, project, agent, messagesPending } = record;
    return {
      id,
      title,
      createdAt,
      updatedAt,
      messageCount,
      ...(profileId ? { profileId } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(serverRun !== undefined ? { serverRun } : {}),
      ...(project ? { project } : {}),
      ...(agent ? { agent } : {}),
      ...(messagesPending ? { messagesPending: true } : {})
    };
  }

  /**
   * Registro de IndexedDB de una conversación con `messageCount` mensajes. `synced` marca la copia que
   * coincide con la del servidor; sin ella, la conversación se sube al conectar (getConversationsList).
   */
  function toConversationRecord(sessionMeta, messageCount, now = Date.now(), synced = false) {
    return {
      id: sessionMeta.id,
      title: sessionMeta.title || '',
      createdAt: sessionMeta.createdAt || now,
      updatedAt: sessionMeta.updatedAt || now,
      messageCount,
      ...(sessionMeta.profileId ? { profileId: sessionMeta.profileId } : {}),
      ...(sessionMeta.reasoningEffort ? { reasoningEffort: sessionMeta.reasoningEffort } : {}),
      ...(sessionMeta.serverRun !== undefined ? { serverRun: Boolean(sessionMeta.serverRun) } : {}),
      ...(sessionMeta.project ? { project: sessionMeta.project } : {}),
      ...(sessionMeta.agent ? { agent: sessionMeta.agent } : {}),
      ...(synced ? { synced: true } : {})
    };
  }

  const blobIdsOf = messages => messages.flatMap(msg => (Array.isArray(msg?.images) ? msg.images : [])
    .map(img => img?.blobId).filter(Boolean));

  async function deleteOrphanBlobs(tx, candidates) {
    if (candidates.size === 0) return;
    const byBlobId = tx.objectStore(STORES.messages).index('by_blobId');
    const blobs = tx.objectStore(STORES.blobs);
    await Promise.all(Array.from(candidates, async blobId => {
      if ((await requestResult(byBlobId.getKey(blobId))) === undefined) blobs.delete(blobId);
    }));
  }

  function toMessageRecord(message, conversationId, position, messageId) {
    const blobIds = Array.from(new Set(blobIdsOf([message])));
    const record = {
      id: `${conversationId}:${position}`,
      messageId,
      conversationId,
      position,
      role: message.role || 'user',
      content: message.content !== undefined ? message.content : '',
      ...(blobIds.length > 0 ? { blobIds } : {})
    };
    for (const [key, value] of Object.entries(message)) {
      if (!INTERNAL_MESSAGE_RECORD_KEYS.has(key) && value !== undefined) record[key] = value;
    }
    return record;
  }

  const fromMessageRecord = ({ id: _recordId, messageId, conversationId, position, blobIds, ...message }) => ({
    id: messageId,
    ...message
  });

  /** Registros de las conversaciones, de la más reciente a la más antigua, sin sus mensajes. */
  function readLocalConversationRecords() {
    return attempt('read the conversation list', async db => {
      const store = db.transaction(STORES.conversations, 'readonly').objectStore(STORES.conversations);
      return (await requestResult(store.index('by_updatedAt').getAll())).reverse();
    });
  }

  const readLocalConversationsList = async () => (await readLocalConversationRecords()).map(toConversationHeader);

  function readLocalConversationRecord(sessionId) {
    return attempt('read the conversation', async db => requestResult(db.transaction(STORES.conversations, 'readonly').objectStore(STORES.conversations).get(sessionId)));
  }

  async function readLocalConversation(sessionId) {
    const conversation = await attempt('read the conversation', async db => {
      const tx = db.transaction([STORES.conversations, STORES.messages], 'readonly');
      const conversation = await requestResult(tx.objectStore(STORES.conversations).get(sessionId));
      if (!conversation) return null;
      const messages = await getAllByIndex(tx.objectStore(STORES.messages), 'by_conversation', conversationRange(sessionId));
      return { ...toConversationHeader(conversation), history: messages.map(fromMessageRecord) };
    });
    // Una cabecera remota más reciente deja pendiente la copia local, pero sus mensajes siguen aquí y se abren.
    if (conversation?.messagesPending && conversation.history.length === 0) {
      const error = new Error(`Conversation ${sessionId} has not been downloaded from the server`);
      error.code = CONVERSATION_NOT_DOWNLOADED;
      throw error;
    }
    return conversation;
  }

  /** Borra todos los mensajes de una conversación en un solo barrido, entregando cada blobId referenciado. */
  function deleteConversationMessages(messageStore, sessionId, onBlobId) {
    return deleteAndVisitByIndex(messageStore, 'by_conversation', conversationRange(sessionId), record => {
      for (const blobId of blobIdsOf([record])) onBlobId(blobId);
    });
  }

  function writeLocalConversation(sessionMeta, messages = [], { synced = false, onlyIfNotNewer = false } = {}) {
    const sessionId = sessionMeta.id;
    return attempt('save the conversation', async db => {
      const tx = db.transaction([STORES.conversations, STORES.messages, STORES.blobs], 'readwrite');
      const conversations = tx.objectStore(STORES.conversations);
      if (onlyIfNotNewer) {
        const current = await requestResult(conversations.get(sessionId));
        if (current && (current.updatedAt || 0) > (sessionMeta.updatedAt || 0)) {
          await transactionDone(tx);
          return false;
        }
      }
      conversations.put(toConversationRecord(sessionMeta, messages.length, Date.now(), synced));
      const messageStore = tx.objectStore(STORES.messages);
      const newBlobIds = new Set(blobIdsOf(messages));
      const candidates = new Set();
      await deleteConversationMessages(messageStore, sessionId, blobId => {
        if (!newBlobIds.has(blobId)) candidates.add(blobId);
      });
      const seenIds = new Set();
      messages.forEach((message, position) => {
        const messageId = message.id && !seenIds.has(message.id) ? message.id : createId(`msg_${sessionId}`);
        seenIds.add(messageId);
        messageStore.put(toMessageRecord(message, sessionId, position, messageId));
      });
      await deleteOrphanBlobs(tx, candidates);
      await transactionDone(tx);
      return true;
    });
  }

  function recordMatchesSnapshot(current, previous) {
    if (!previous) return !current;
    return Boolean(current)
      && current.updatedAt === previous.updatedAt
      && current.synced === previous.synced
      && current.messagesPending === previous.messagesPending
      && current.title === previous.title
      && current.unsyncedMessages === previous.unsyncedMessages
      && current.titlePendingSync === previous.titlePendingSync;
  }

  /** Guarda en una transacción las cabeceras remotas cuyos mensajes se descargarán al abrirlas. */
  function writePendingHeaders(headers, expected = null) {
    return attempt('save the conversation headers', async db => {
      const tx = db.transaction(STORES.conversations, 'readwrite');
      const store = tx.objectStore(STORES.conversations);
      const now = Date.now();
      await Promise.all(headers.map(async header => {
        const current = await requestResult(store.get(header.id));
        if (expected && !recordMatchesSnapshot(current, expected.get(header.id))) return;
        // Conserva si los mensajes locales venían de una edición offline descartada para no pedir cola incremental sobre ellos.
        const hasUnsyncedMessages = Boolean(current && (!current.synced || current.unsyncedMessages));
        store.put({
          ...toConversationRecord(header, header.messageCount || 0, now, true),
          messagesPending: true,
          ...(hasUnsyncedMessages ? { unsyncedMessages: true } : {})
        });
      }));
      await transactionDone(tx);
    });
  }

  /**
   * La copia local gana a la del servidor solo con cambios sin subir y sin ser más antigua. Una ya
   * sincronizada no ha cambiado desde entonces: si difiere, la del servidor es la nueva, aunque un reloj
   * desfasado entre dispositivos diga otra cosa.
   */
  const localWins = (local, remote) => !local.synced && !local.messagesPending && (local.updatedAt || 0) >= (remote.updatedAt || 0);
  const pendingTitleWins = (local, remote) => Boolean(local?.titlePendingSync) && (local.updatedAt || 0) >= (remote.updatedAt || 0);

  /** Marca como sincronizada la copia local si sigue siendo la que se subió (`expectedUpdatedAt`) y adopta la fecha del servidor. */
  function markSynced(sessionId, expectedUpdatedAt, syncedUpdatedAt = expectedUpdatedAt) {
    return attempt('save the conversation', async db => {
      const tx = db.transaction(STORES.conversations, 'readwrite');
      const store = tx.objectStore(STORES.conversations);
      const record = await requestResult(store.get(sessionId));
      if (record && record.updatedAt === expectedUpdatedAt) {
        const { unsyncedMessages: _unsynced, titlePendingSync: _pendingTitle, ...clean } = record;
        store.put({ ...clean, updatedAt: syncedUpdatedAt, synced: true });
      }
      await transactionDone(tx);
    });
  }

  const blobCacheKeyFor = backend => (backend === requestBackend ? (getMCP().manager.client || null) : backend);

  /** Agrupa por `blobId` las referencias de imágenes que aún no tienen `dataUrl` hidratado. */
  function collectUnhydratedImageRefs(messages) {
    const refsByBlobId = new Map();
    if (!Array.isArray(messages)) return refsByBlobId;
    for (const msg of messages) {
      if (!Array.isArray(msg?.images)) continue;
      for (const img of msg.images) {
        if (!img?.blobId || img.dataUrl) continue;
        let refs = refsByBlobId.get(img.blobId);
        if (!refs) {
          refs = [];
          refsByBlobId.set(img.blobId, refs);
        }
        refs.push(img);
      }
    }
    return refsByBlobId;
  }

  /** Transforma las imágenes de cada mensaje que cumpla `shouldTransform`, preservando el resto intactos. */
  async function mapMessageImages(messages, { shouldTransform = imgs => imgs.length > 0, mapImage }) {
    if (!Array.isArray(messages)) return [];
    const out = [];
    for (const msg of messages) {
      if (!Array.isArray(msg?.images) || !shouldTransform(msg.images)) {
        out.push(msg);
        continue;
      }
      const images = [];
      for (const img of msg.images) {
        const mapped = await mapImage(img);
        if (mapped !== undefined) images.push(mapped);
      }
      out.push({ ...msg, images });
    }
    return out;
  }

  /** Hidrata en paralelo (con deduplicación por `blobId`) las imágenes pendientes usando `resolveDataUrl`. */
  async function hydrateImagesWith(messages, resolveDataUrl) {
    const refsByBlobId = collectUnhydratedImageRefs(messages);
    if (refsByBlobId.size === 0) return messages;
    await runBounded(Array.from(refsByBlobId.entries()), BLOB_TRANSFER_CONCURRENCY, async ([blobId, refs]) => {
      const dataUrl = await resolveDataUrl(blobId);
      if (dataUrl) {
        for (const img of refs) img.dataUrl = dataUrl;
      }
    });
    return messages;
  }

  /**
   * Sube al servidor las imágenes que aún llevan su dataUrl (las capturas de una ejecución sin IndexedDB) y las
   * sustituye por su `blobId`: incrustadas, la conversación guardada cargaría con todas ellas en cada guardado.
   */
  async function externalizeInlineImages(backend, messages) {
    ensureBlobSyncCache(blobCacheKeyFor(backend));
    return mapMessageImages(messages, {
      shouldTransform: images => images.some(img => img?.dataUrl),
      mapImage: async img => {
        if (!img?.dataUrl) return img;
        // Una imagen hidratada o ya externalizada lleva su blobId confirmado: no se decodifica ni se re-sube.
        const cachedBlobId = img.blobId || externalizedImageIds.get(img);
        if (cachedBlobId && syncedBlobIds.has(cachedBlobId)) return toLightweightImage(img, cachedBlobId);
        const blobId = cachedBlobId || (await computeBlobId(dataUrlToBytes(img.dataUrl)));
        if (!syncedBlobIds.has(blobId)) {
          const mimeType = img.mimeType || parseDataUrlMimeType(img.dataUrl, 'image/jpeg');
          await backend('zerochat/blobs/put', { id: blobId, mimeType, data: img.dataUrl });
          syncedBlobIds.add(blobId);
        }
        externalizedImageIds.set(img, blobId);
        return toLightweightImage(img, blobId);
      }
    });
  }

  /** Repone el dataUrl de las imágenes de una conversación del servidor, que la guarda como blobs (para quien no usa IndexedDB). */
  async function hydrateRemoteImages(backend, messages, sessionId) {
    ensureBlobSyncCache(blobCacheKeyFor(backend));
    const hydrated = await hydrateImagesWith(messages, async blobId => {
      try {
        const blob = (await backend('zerochat/blobs/get', { id: blobId }))?.blob;
        if (!blob?.data) return null;
        syncedBlobIds.add(blobId);
        return `data:${blob.mimeType};base64,${blob.data}`;
      } catch (error) {
        console.warn('[ChatStorage] Could not fetch remote blob:', error);
        return null;
      }
    });
    if (sessionId) recordSyncedPrefix(sessionId, hydrated, { backend, clearIfInvalid: true });
    return hydrated;
  }

  function recordSyncedPrefix(sessionId, messages, { backend = requestBackend, clearIfInvalid = false } = {}) {
    ensureBlobSyncCache(blobCacheKeyFor(backend));
    const prefix = buildSyncedPrefix(messages || []);
    if (prefix) syncedPrefixByConv.set(sessionId, prefix);
    else if (clearIfInvalid) syncedPrefixByConv.delete(sessionId);
  }

  /** Guarda solo la cola nueva cuando coincide el prefijo confirmado, también en el runner. */
  async function saveRemoteConversation(backend, sessionMeta, preparedMessages = []) {
    ensureBlobSyncCache(blobCacheKeyFor(backend));
    const prepare = async messages => {
      const list = await externalizeInlineImages(backend, messages);
      await syncPendingBlobs(backend, list);
      return list;
    };
    const prev = syncedPrefixByConv.get(sessionMeta.id);
    const canAppend = Boolean(
      prev && prev.count > 0 && preparedMessages.length > prev.count
      && prev.fingerprints.every((fp, idx) => messageFingerprint(preparedMessages[idx]) === fp)
    );
    let saved = null;
    if (canAppend) {
      const tail = preparedMessages.slice(prev.count);
      const list = await prepare(tail);
      try {
        saved = await backend('zerochat/conversations/append', {
          conversation: sessionMeta,
          messages: list,
          appendFrom: prev.count,
          prevMessageId: prev.lastId
        });
      } catch (error) {
        // Si el backend es anterior y no implementa append (-32601), caemos al guardado completo sin perder datos.
        if (error?.rpcError?.code !== -32601 && !(backend !== requestBackend && error?.status === 403)) throw error;
      }
    }
    if (!saved || saved.fullSaveRequired) {
      const messages = await prepare(preparedMessages);
      saved = await backend('zerochat/conversations/save', { conversation: sessionMeta, messages });
    }
    recordSyncedPrefix(sessionMeta.id, preparedMessages, { backend, clearIfInvalid: true });
    return saved;
  }

  async function uploadConversation(sessionMeta, preparedMessages) {
    const saved = await saveRemoteConversation(requestBackend, sessionMeta, preparedMessages);
    ackConversationsRev(saved);
    return saved?.conversation || null;
  }

  async function syncPendingRename(record) {
    const res = await requestBackend('zerochat/conversations/rename', { id: record.id, title: record.title });
    ackConversationsRev(res);
    const syncedAt = Number(res?.updatedAt) || record.updatedAt;
    await attempt('rename the conversation', async db => {
      const tx = db.transaction(STORES.conversations, 'readwrite');
      const store = tx.objectStore(STORES.conversations);
      const current = await requestResult(store.get(record.id));
      if (current && current.updatedAt === record.updatedAt && current.titlePendingSync) {
        const { titlePendingSync: _pendingTitle, ...rest } = current;
        store.put({ ...rest, updatedAt: syncedAt, synced: true });
      }
      await transactionDone(tx);
    });
    return syncedAt;
  }

  /**
   * Sube las conversaciones locales sin sincronizar. Un fallo (el servidor rechaza guardar la de una
   * ejecución en marcha) deja esa conversación sin sincronizar para el siguiente intento.
   */
  async function uploadUnsynced(records, pendingRenames = []) {
    for (const record of records) {
      try {
        const { history, ...header } = await readLocalConversation(record.id);
        const serverSaved = await uploadConversation(header, history);
        const syncedAt = Number.isFinite(serverSaved?.updatedAt) ? serverSaved.updatedAt : header.updatedAt;
        await markSynced(header.id, header.updatedAt, syncedAt);
      } catch (error) {
        console.warn(`[ChatStorage] Could not upload conversation ${record.id}:`, error);
      }
    }
    for (const record of pendingRenames) {
      try {
        await syncPendingRename(record);
      } catch (error) {
        console.warn(`[ChatStorage] Could not sync rename for conversation ${record.id}:`, error);
      }
    }
  }

  async function readRemoteConversationHeaders(baseline) {
    const read = sinceSnapshot => requestBackend('zerochat/conversations/list', { sinceSnapshot });
    let result = await read(baseline?.snapshot || '');
    if (Array.isArray(result.deletedIds) && baseline) {
      const headers = new Map(baseline.headers);
      for (const id of result.deletedIds) headers.delete(id);
      for (const header of result.conversations) headers.set(header.id, header);
      if (headers.size === result.totalCount) return { snapshot: result.snapshot, headers };
      result = await read('');
    }
    return {
      snapshot: result.snapshot,
      headers: new Map((result.conversations || []).map(header => [header.id, header]))
    };
  }

  function headerMatches(local, remote) {
    const { messagesPending: _pending, ...localHeader } = toConversationHeader(local);
    return canonicalJson(localHeader) === canonicalJson(toConversationHeader(remote));
  }

  /**
   * Cabeceras de las conversaciones, de la más reciente a la más antigua, sin sus mensajes.
   * Con el backend conectado se sincroniza en los dos sentidos y gana la copia más reciente: guarda en
   * IndexedDB las cabeceras remotas nuevas o más recientes, pendientes de descargar sus mensajes al
   * abrirlas, borra las locales ya sincronizadas que desaparecieron del servidor y sube las locales sin
   * sincronizar (hechas sin conexión) que el servidor no tiene más recientes.
   * Los borrados sin conexión no se recuerdan: una conversación borrada sin conexión vuelve a bajar del servidor.
   */
  async function getConversationsList() {
    const seq = ++conversationListSeq;
    if (!isBackendConnected()) return readLocalConversationsList();
    const client = getMCP().manager.client;
    const isCurrent = () => seq === conversationListSeq && getMCP().manager.client === client && isBackendConnected();

    // Solo se puede inferir un borrado remoto de las copias sincronizadas antes de pedir la lista.
    const before = await readLocalConversationRecords();
    // La copia local se lee tras la respuesta del servidor: una edición hecha mientras llegaba no se pisa.
    const baseline = remoteConversationList?.client === client ? remoteConversationList : null;
    const { snapshot, headers: remoteMap } = await readRemoteConversationHeaders(baseline);
    const localRecords = await readLocalConversationRecords();
    if (!isCurrent()) return localRecords.map(toConversationHeader);
    const localMap = new Map(localRecords.map(item => [item.id, item]));
    const stale = [];
    for (const remote of remoteMap.values()) {
      const local = localMap.get(remote.id);
      const changedAtSameDate = local?.updatedAt === remote.updatedAt && snapshot
        && remote !== baseline?.headers.get(remote.id) && !headerMatches(local, remote);
      if (!local || (!localWins(local, remote) && !pendingTitleWins(local, remote) && (local.updatedAt !== remote.updatedAt || changedAtSameDate))) {
        stale.push(remote);
      }
    }
    const missing = before.filter(local => !remoteMap.has(local.id) && (local.synced || local.messagesPending));
    const unsynced = localRecords.filter(local => {
      const remote = remoteMap.get(local.id);
      return remote ? localWins(local, remote) : !local.synced && !local.messagesPending;
    });
    const pendingRenames = localRecords.filter(local => {
      const remote = remoteMap.get(local.id);
      return Boolean(remote && pendingTitleWins(local, remote));
    });
    if (isCurrent() && stale.length > 0) await writePendingHeaders(stale, localMap);
    if (isCurrent() && missing.length > 0) {
      const expected = new Map(missing.map(item => [item.id, item]));
      // El servidor borra los blobs que solo usaban las conversaciones desaparecidas: hay que volver a comprobarlos.
      syncedBlobIds.clear();
      await deleteLocalConversations('prune deleted conversations', expected.keys(), expected);
    }
    if (isCurrent()) {
      remoteConversationList = snapshot ? { client, snapshot, headers: remoteMap } : null;
      await uploadUnsynced(unsynced, pendingRenames);
    }
    return stale.length > 0 || missing.length > 0 || unsynced.length > 0 || pendingRenames.length > 0
      ? readLocalConversationsList()
      : localRecords.map(toConversationHeader);
  }

  /**
   * Conversación completa con sus mensajes en orden; null si no existe. Con el backend conectado se
   * descarga y, si aquí faltaba o estaba pendiente, se guarda; sin él, una pendiente abre la copia
   * local que tenga y, si no tiene mensajes, lanza un error con el código CONVERSATION_NOT_DOWNLOADED.
   */
  async function getConversation(sessionId) {
    if (!sessionId) return null;
    const conversation = await readConversation(sessionId);
    if (conversation) await hydrateMessageImages(conversation.history);
    return conversation;
  }

  async function buildRemoteGetParams(sessionId, local) {
    const canSkipUnchanged = Boolean(local && local.synced && !local.messagesPending && Number.isFinite(local.updatedAt));
    // Solo se pide cola incremental si los mensajes locales proceden de una copia sincronizada con el servidor.
    const canFetchIncremental = Boolean(local && local.synced && !local.unsyncedMessages && local.messageCount > 0);
    let localHistory = null;
    const params = { id: sessionId };
    if (canSkipUnchanged) {
      params.knownUpdatedAt = local.updatedAt;
    } else if (canFetchIncremental) {
      try {
        const localConv = await readLocalConversation(sessionId);
        if (localConv?.history?.length > 0) {
          const lastId = localConv.history[localConv.history.length - 1]?.id;
          if (typeof lastId === 'string' && lastId) {
            localHistory = localConv.history;
            params.afterPosition = localHistory.length;
            params.expectedPrevId = lastId;
          }
        }
      } catch (_) {
        // Sin mensajes locales descargados (CONVERSATION_NOT_DOWNLOADED): se pide completa.
      }
    }
    return { params, canSkipUnchanged, localHistory };
  }

  /**
   * Gana la copia más reciente: la local si tiene cambios sin subir (hechos sin conexión) y no es más
   * antigua que la del servidor; si no, la del servidor, que se guarda aquí si aquí faltaba o era otra.
   */
  async function readConversation(sessionId) {
    const local = await readLocalConversationRecord(sessionId);
    if (isBackendConnected()) {
      const { params, canSkipUnchanged, localHistory } = await buildRemoteGetParams(sessionId, local);
      const res = await requestBackend('zerochat/conversations/get', params);
      if (res?.unchanged === true && canSkipUnchanged) {
        const loaded = await readLocalConversation(sessionId);
        if (loaded) recordSyncedPrefix(sessionId, loaded.history);
        return loaded;
      }
      let remote = res?.conversation;
      if (remote) {
        if (remote.incremental === true && localHistory && remote.afterPosition === localHistory.length) {
          const { incremental: _inc, afterPosition: _pos, ...rest } = remote;
          remote = { ...rest, history: [...localHistory, ...(remote.history || [])] };
        }
        const latestLocal = await readLocalConversationRecord(sessionId);
        if (latestLocal && localWins(latestLocal, remote)) return readLocalConversation(sessionId);
        if (latestLocal && pendingTitleWins(latestLocal, remote)) {
          const syncedAt = await syncPendingRename(latestLocal);
          remote = { ...remote, title: latestLocal.title, updatedAt: syncedAt };
        }
        if (!latestLocal || latestLocal.messagesPending || latestLocal.updatedAt !== remote.updatedAt || latestLocal.titlePendingSync) {
          await writeLocalConversation(remote, remote.history || [], { synced: true });
        }
        recordSyncedPrefix(sessionId, remote.history);
        return remote;
      }
    }
    return readLocalConversation(sessionId);
  }

  /** Referencia ligera a una imagen: sin su dataUrl, con el `blobId` donde queda guardado el contenido. */
  function toLightweightImage(img, blobId) {
    const { dataUrl: _dropDataUrl, ...rest } = img;
    return {
      ...rest,
      name: img.name || '',
      blobId: blobId || '',
      mimeType: img.mimeType || parseDataUrlMimeType(img.dataUrl, 'image/jpeg'),
      size: typeof img.size === 'number' ? img.size : (img.dataUrl ? dataUrlByteSize(img.dataUrl) : 0)
    };
  }

  /**
   * Extrae los blobs de imágenes para guardarlos en el store blobs y deja solo referencias ligeras en messages.
   */
  function prepareMessagesForStorage(messages) {
    return mapMessageImages(messages, {
      mapImage: async img => {
        if (!img || typeof img !== 'object') return undefined;
        let blobId = img.blobId;
        if (!blobId && img.dataUrl) {
          const blobRecord = await saveBlob({ dataUrl: img.dataUrl, mimeType: img.mimeType, size: img.size });
          blobId = blobRecord.id;
        }
        return toLightweightImage(img, blobId);
      }
    });
  }

  /** Hidrata las imágenes de los mensajes recuperando su dataUrl desde IndexedDB o el backend (deduplicado y en paralelo). */
  function hydrateMessageImages(messages) {
    const connected = isBackendConnected();
    return hydrateImagesWith(messages, async blobId => {
      let blob = await getBlob(blobId);
      if (!blob && connected) {
        try {
          const res = await requestBackend('zerochat/blobs/get', { id: blobId });
          if (res?.blob?.data) {
            const expectedId = String(blobId).trim().toLowerCase();
            if (res.blob.id && String(res.blob.id).trim().toLowerCase() !== expectedId) {
              throw new Error(`Remote blob id (${res.blob.id}) does not match requested id (${expectedId})`);
            }
            blob = await saveBlob({
              id: expectedId,
              mimeType: res.blob.mimeType,
              dataUrl: `data:${res.blob.mimeType};base64,${res.blob.data}`
            });
            ensureBlobSyncCache();
            syncedBlobIds.add(blobId);
          }
        } catch (error) {
          // Si el servidor falla o no tiene el blob, se continúa sin interrumpir la carga del mensaje.
          console.warn('[ChatStorage] Could not fetch remote blob:', error);
        }
      }
      return blob?.dataUrl || null;
    });
  }

  /** Sube al backend los blobs pendientes antes de guardar la conversación. */
  async function syncPendingBlobs(backend, messages) {
    // El runner no tiene IndexedDB local desde el que subir blobs faltantes: sus imágenes inline ya salen en externalizeInlineImages.
    if (backend !== requestBackend) return;
    const blobIds = blobIdsOf(messages);
    if (blobIds.length === 0) return;
    const uniqueIds = Array.from(new Set(blobIds)).filter(id => !syncedBlobIds.has(id));
    if (uniqueIds.length === 0) return;
    const missing = [];
    for (let start = 0; start < uniqueIds.length; start += MAX_BLOB_IDS_PER_CHECK) {
      const batch = await backend('zerochat/blobs/has', { ids: uniqueIds.slice(start, start + MAX_BLOB_IDS_PER_CHECK) });
      missing.push(...(batch.missing || []));
    }
    const missingSet = new Set(missing);
    for (const id of uniqueIds) {
      if (!missingSet.has(id)) syncedBlobIds.add(id);
    }
    await runBounded(missing, BLOB_TRANSFER_CONCURRENCY, async blobId => {
      const blob = await getBlob(blobId);
      if (blob?.dataUrl) {
        await requestBackend('zerochat/blobs/put', {
          id: blob.id,
          mimeType: blob.mimeType,
          data: blob.dataUrl
        });
        syncedBlobIds.add(blobId);
      }
    });
  }

  /**
   * Guarda una conversación y sustituye todos sus mensajes; conectado, también en el servidor, con la misma
   * fecha. Sin conexión queda sin sincronizar y se sube al conectar.
   */
  async function saveConversation(sessionMeta, messages = [], { deferLocal = false } = {}) {
    if (!sessionMeta?.id) return { saved: false, updatedAt: null };
    const meta = { ...sessionMeta, updatedAt: sessionMeta.updatedAt || Date.now() };
    const preparedMessages = await prepareMessagesForStorage(messages);
    let syncedAt = meta.updatedAt;
    if (isBackendConnected()) {
      if (deferLocal) {
        let serverSaved;
        try {
          serverSaved = await uploadConversation(meta, preparedMessages);
        } catch (error) {
          writeLocalConversation(meta, preparedMessages, { onlyIfNotNewer: true })
            .catch(localError => console.warn('[ChatStorage] Background local save failed:', localError));
          throw error;
        }
        if (Number.isFinite(serverSaved?.updatedAt)) syncedAt = serverSaved.updatedAt;
        // Se graba directamente como synced tras confirmar el servidor para evitar la ventana intermedia sin sincronizar.
        writeLocalConversation({ ...meta, updatedAt: syncedAt }, preparedMessages, { synced: true, onlyIfNotNewer: true })
          .catch(error => console.warn('[ChatStorage] Background local save failed:', error));
      } else {
        const localWrite = writeLocalConversation(meta, preparedMessages);
        const [, serverSaved] = await Promise.all([localWrite, uploadConversation(meta, preparedMessages)]);
        if (Number.isFinite(serverSaved?.updatedAt)) syncedAt = serverSaved.updatedAt;
        await markSynced(meta.id, meta.updatedAt, syncedAt);
      }
    } else {
      await writeLocalConversation(meta, preparedMessages);
    }
    return { saved: true, updatedAt: syncedAt };
  }

  /**
   * Borra las conversaciones `ids` de IndexedDB con sus mensajes y los blobs que solo ellas usaban.
   */
  function deleteLocalConversations(action, ids, expected = null) {
    return attempt(action, async db => {
      const tx = db.transaction([STORES.conversations, STORES.messages, STORES.blobs], 'readwrite');
      const conversations = tx.objectStore(STORES.conversations);
      const messages = tx.objectStore(STORES.messages);
      const candidates = new Set();
      const deleted = [];
      for (const id of ids) {
        if (expected) {
          const previous = expected.get(id);
          const current = await requestResult(conversations.get(id));
          if (!recordMatchesSnapshot(current, previous)) continue;
        }
        deleted.push(id);
        conversations.delete(id);
        await deleteConversationMessages(messages, id, blobId => candidates.add(blobId));
      }
      await deleteOrphanBlobs(tx, candidates);
      await transactionDone(tx);
      for (const id of deleted) syncedPrefixByConv.delete(id);
    });
  }

  /**
   * Borra las conversaciones `ids` de IndexedDB con sus mensajes y los blobs que solo ellas usaban. Con el
   * backend conectado, primero borra en el servidor las que selecciona `params` de zerochat/conversations/delete:
   * si lo rechaza, la copia local se conserva.
   */
  async function removeConversations(action, ids, params) {
    if (isBackendConnected()) {
      ackConversationsRev(await requestBackend('zerochat/conversations/delete', params));
      // El servidor borra los blobs que solo usaban estas conversaciones: hay que volver a comprobarlos.
      syncedBlobIds.clear();
    }
    await deleteLocalConversations(action, ids);
  }

  async function deleteConversation(sessionId) {
    if (sessionId) await removeConversations('delete the conversation', [sessionId], { id: sessionId });
  }

  /**
   * Borra en bloque un historial: las conversaciones de agentes (`agents` true) o los chats (false), de un
   * proyecto (`project`, vacío para la carpeta general) o de todos (null). Nunca los dos historiales a la vez.
   */
  async function deleteConversations({ project, agents }) {
    if (typeof agents !== 'boolean') throw new TypeError('agents must be a boolean');
    if (project !== null && typeof project !== 'string') {
      throw new TypeError('project must be a string or null');
    }
    const target = project === null ? null : project.trim();
    if (project !== null && project && !target) {
      throw new TypeError('project cannot be whitespace only');
    }
    const ids = (await readLocalConversationsList())
      .filter(item => Boolean(item.agent) === agents && (target === null || (item.project || '') === target))
      .map(item => item.id);
    await removeConversations('delete the conversations', ids, target === null ? { all: true, agents } : { project: target, agents });
  }

  async function renameConversation(sessionId, newTitle) {
    if (!sessionId || typeof newTitle !== 'string') return false;
    const title = newTitle.trim();
    if (!title) return false;
    if ([...title].length > MAX_CONVERSATION_TITLE_LENGTH) {
      throw new Error(`Conversation title cannot exceed ${MAX_CONVERSATION_TITLE_LENGTH} characters`);
    }
    const remoteResult = isBackendConnected()
      ? await requestBackend('zerochat/conversations/rename', { id: sessionId, title })
      : null;
    ackConversationsRev(remoteResult);
    const updatedAt = Number(remoteResult?.updatedAt) || Date.now();
    return attempt('rename the conversation', async db => {
      const tx = db.transaction(STORES.conversations, 'readwrite');
      const store = tx.objectStore(STORES.conversations);
      const conversation = await requestResult(store.get(sessionId));
      // Renombrada sin conexión, se sube al conectar; conectada, conserva la fecha exacta de SQLite.
      if (conversation) {
        const { synced: _synced, titlePendingSync: _pendingTitle, ...record } = conversation;
        const syncFields = remoteResult
          ? (conversation.synced ? { synced: true } : {})
          : (conversation.messagesPending ? { titlePendingSync: true } : {});
        store.put({ ...record, title, updatedAt, ...syncFields });
      }
      await transactionDone(tx);
      return Boolean(conversation);
    });
  }

  async function computeBlobId(bytes) {
    const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  /**
   * Guarda un blob en IndexedDB indexado por su hash SHA-256 (deduplicado automáticamente).
   * Admite { dataUrl, mimeType, size?, id? } o { bytes, mimeType, size?, id? }.
   */
  async function saveBlob(blob) {
    if (!blob || typeof blob !== 'object') throw new Error('Blob data is required');
    let bytes = blob.bytes;
    let dataUrl = blob.dataUrl;
    const mimeType = blob.mimeType || parseDataUrlMimeType(dataUrl, 'application/octet-stream');

    if (bytes && dataUrl) {
      const decoded = dataUrlToBytes(dataUrl);
      if (!bytesEqual(bytes, decoded)) {
        throw new Error('Blob bytes do not match dataUrl');
      }
    } else if (!bytes && dataUrl) {
      bytes = dataUrlToBytes(dataUrl);
    } else if (bytes && !dataUrl) {
      dataUrl = `data:${mimeType};base64,${Utils.bytesToBase64(bytes)}`;
    }

    if (!bytes || bytes.length === 0) throw new Error('Blob data cannot be empty');
    if (bytes.length > MAX_BLOB_SIZE) {
      throw new Error(`Blob size (${bytes.length} bytes) exceeds maximum allowed (${MAX_BLOB_SIZE} bytes)`);
    }

    const computedId = await computeBlobId(bytes);
    let id = computedId;
    if (blob.id !== undefined && blob.id !== null) {
      const expectedId = String(blob.id).trim().toLowerCase();
      if (!BLOB_ID_PATTERN.test(expectedId)) {
        throw new Error('Invalid blob id (must be a 64-character SHA-256 hex digest)');
      }
      if (expectedId !== computedId) {
        throw new Error(`Blob id (${expectedId}) does not match SHA-256 of data (${computedId})`);
      }
      id = expectedId;
    }
    const size = bytes.length;
    const now = Date.now();
    const record = {
      id,
      mimeType,
      size,
      dataUrl,
      createdAt: blob.createdAt || now
    };

    await attempt('save blob', async db => {
      const tx = db.transaction(STORES.blobs, 'readwrite');
      tx.objectStore(STORES.blobs).put(record);
      await transactionDone(tx);
    });

    return record;
  }

  /** Recupera un blob de IndexedDB por su id (hash SHA-256). */
  async function getBlob(id) {
    if (!id || typeof id !== 'string') return null;
    return attempt('get blob', async db => {
      const tx = db.transaction(STORES.blobs, 'readonly');
      const record = await requestResult(tx.objectStore(STORES.blobs).get(id.trim().toLowerCase()));
      return record || null;
    });
  }

  function messageText(record) {
    if (typeof record?.content === 'string') return record.content;
    if (!Array.isArray(record?.content)) return '';
    return record.content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n');
  }

  /** Busca en IndexedDB; con `onlyUnsynced`, solo en conversaciones locales aún no subidas al servidor. */
  function searchLocalConversations(needle, { onlyUnsynced = false } = {}) {
    return attempt('search conversations', db => new Promise((resolve, reject) => {
      const tx = db.transaction([STORES.conversations, STORES.messages], 'readonly');
      const matches = new Set();
      const scopeIds = onlyUnsynced ? new Set() : null;
      tx.objectStore(STORES.conversations).getAll().onsuccess = event => {
        for (const conv of event.target.result || []) {
          if (onlyUnsynced && (conv.synced || conv.messagesPending)) continue;
          if (scopeIds) scopeIds.add(conv.id);
          if (conv.title?.toLowerCase().includes(needle)) matches.add(conv.id);
        }
      };
      tx.objectStore(STORES.messages).openCursor().onsuccess = event => {
        const cursor = event.target.result;
        if (!cursor) return;
        const record = cursor.value;
        const cid = record?.conversationId;
        if (cid && (!scopeIds || scopeIds.has(cid)) && !matches.has(cid) && messageText(record).toLowerCase().includes(needle)) {
          matches.add(cid);
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve(matches);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    }));
  }

  /**
   * IDs de conversaciones cuyo título o contenido de mensajes coincide con `query`.
   * Con el backend conectado busca en SQLite en el servidor (sin descargar conversaciones pendientes)
   * y añade los resultados de conversaciones locales todavía sin sincronizar.
   */
  async function searchConversations(query, { onProgress = null } = {}) {
    const needle = String(query || '').toLowerCase().trim();
    if (!needle) return new Set();
    onProgress?.({ phase: 'searching' });
    if (isBackendConnected()) {
      const [remoteRes, localMatches] = await Promise.all([
        requestBackend('zerochat/conversations/search', { query: needle }),
        searchLocalConversations(needle, { onlyUnsynced: true })
      ]);
      const matches = new Set(Array.isArray(remoteRes?.ids) ? remoteRes.ids : []);
      for (const id of localMatches) matches.add(id);
      return matches;
    }
    return searchLocalConversations(needle);
  }

  return {
    setStorageItem,
    getStorageItem,
    deleteStorageItem,
    normalizeBackendSession,
    setBackendSession,
    getBackendSession,
    loadRuntimeConfigV2,
    saveRuntimeConfigV2,
    loadGeneralEnvironment,
    saveGeneralEnvironment,
    loadInstructions,
    saveInstructions,
    loadLocalRagSelections,
    saveLocalRagSelections,
    clearAllStorage,
    getLastClearAllStorageError,
    getConversationsList,
    getConversation,
    searchConversations,
    saveConversation,
    saveRemoteConversation,
    hydrateRemoteImages,
    deleteConversation,
    deleteConversations,
    CONVERSATION_NOT_DOWNLOADED,
    MAX_BLOB_SIZE,
    MAX_BLOB_IDS_PER_CHECK,
    MAX_CONVERSATION_TITLE_LENGTH,
    BLOB_ID_PATTERN,
    renameConversation,
    saveBlob,
    getBlob
  };
});
