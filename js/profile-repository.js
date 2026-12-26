/**
 * Versioned repository for editable profiles.
 * Runtime consumers must use ChatConfig instead of reading this repository.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./storage.js'), require('./utils.js'), require('./defaults.js'), require('node:crypto').webcrypto);
  } else {
    root.ChatProfileRepository = factory(root.ChatStorage, root.ChatUtils, root.ChatDefaults, root.crypto);
  }
}(typeof self !== 'undefined' ? self : this, function (Storage, Utils, Defaults, cryptoApi) {
  'use strict';

  // Ofuscación local de API keys en el navegador (AES-GCM con clave integrada, como el XOR del backend, M75-D3).
  const SECRET_FORMAT = 'zerochat-profile-secret';
  const SECRET_VERSION = 2;
  const DEFAULT_SECRET_KEY = 'ZeroChat local API key';

  function cryptoOrThrow() {
    if (!cryptoApi?.subtle || typeof cryptoApi.getRandomValues !== 'function') {
      throw new Error('This browser cannot encrypt API keys.');
    }
    return cryptoApi;
  }

  function encodeBase64(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    let binary = '';
    bytes.forEach(byte => { binary += String.fromCharCode(byte); });
    return btoa(binary);
  }

  function decodeBase64(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
      throw new Error('The encrypted API key is not valid.');
    }
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(value, 'base64'));
    const binary = atob(value);
    return Uint8Array.from(binary, char => char.charCodeAt(0));
  }

  async function getSecretKey() {
    const c = cryptoOrThrow();
    const digest = new Uint8Array(await c.subtle.digest('SHA-256', new TextEncoder().encode(DEFAULT_SECRET_KEY)));
    return c.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  async function encryptApiKey(value) {
    const c = cryptoOrThrow();
    const iv = c.getRandomValues(new Uint8Array(12));
    const ciphertext = await c.subtle.encrypt({ name: 'AES-GCM', iv }, await getSecretKey(), new TextEncoder().encode(String(value || '')));
    return { format: SECRET_FORMAT, version: SECRET_VERSION, algorithm: 'AES-GCM', iv: encodeBase64(iv), ciphertext: encodeBase64(new Uint8Array(ciphertext)) };
  }

  function validateApiKeySecret(secret) {
    if (!secret || typeof secret !== 'object' || Array.isArray(secret) ||
        secret.format !== SECRET_FORMAT || secret.version !== SECRET_VERSION || secret.algorithm !== 'AES-GCM') {
      throw new Error('The encrypted API key is not valid.');
    }
    const iv = decodeBase64(secret.iv);
    const ciphertext = decodeBase64(secret.ciphertext);
    if (iv.length !== 12 || ciphertext.length < 16) throw new Error('The encrypted API key is not valid.');
    return { iv, ciphertext };
  }

  /** API key descifrada; una que no se puede abrir (dañada o de otro cifrado) lanza API_KEY_UNREADABLE. */
  async function decryptApiKey(secret) {
    const { iv, ciphertext } = validateApiKeySecret(secret);
    const subtle = cryptoOrThrow().subtle;
    const key = await getSecretKey();
    try {
      const plaintext = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
      return new TextDecoder().decode(plaintext);
    } catch (_) {
      throw Object.assign(new Error('The stored API key cannot be opened.'), { code: 'API_KEY_UNREADABLE' });
    }
  }

  const Secrets = { encryptApiKey, decryptApiKey, validateApiKeySecret };

  const STORAGE_KEY = 'profiles_v1';
  const SCHEMA_VERSION = 1;
  const PROFILE_FIELDS = Object.freeze([
    'apiUrl', 'apiType', 'model', 'contextWindow', 'temperature',
    'reasoningEffort', 'modelReasoningConfig',
    'enableRawLogs', 'enableContextCache', 'webllmConfig', 'apiKeyLocked'
  ]);
  const STORAGE_PROFILE_FIELDS = Object.freeze([...PROFILE_FIELDS, 'apiKey']);

  const { clone } = Utils;

  function createId(name) {
    return `profile:${encodeURIComponent(String(name || '').trim())}`;
  }

  // Id del perfil por defecto del servidor (DEFAULT_RUN_PROFILE en py/run_mode/run_profiles.py): el de una ejecución en el
  // servidor sin perfil activo utilizable. Las conversaciones guardan siempre el id del perfil, nunca su nombre.
  const DEFAULT_SERVER_PROFILE_ID = createId('local');

  const NEW_PROFILE_SETTINGS = Object.freeze({
    apiUrl: 'http://localhost:1234/v1', apiType: 'openai', model: '', contextWindow: null,
    temperature: '0.7', reasoningEffort: 'medium', modelReasoningConfig: null,
    enableRawLogs: false, enableContextCache: true, apiKeyLocked: false,
    webllmConfig: {
      context_window_size: String(Defaults.WEBLLM_DEFAULT_CONTEXT_WINDOW_SIZE),
      prefill_chunk_size: 'default'
    }
  });

  function validTimestamp(value, fallback = Date.now()) {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? num : fallback;
  }

  function normalizeSettings(source = {}, isGeneral = false) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('The profile data is not valid.');
    const settings = {};
    STORAGE_PROFILE_FIELDS.forEach(key => {
      if (key === 'apiKey') {
        if (source[key] === '' || source[key] === null || source[key] === undefined) {
          settings.apiKey = null;
          return;
        }
        if (isGeneral && typeof source[key] === 'string') {
          settings.apiKey = source[key];
          return;
        }
        Secrets.validateApiKeySecret(source[key]);
      }
      if (key === 'contextWindow') {
        if (source[key] === '' || source[key] === null || source[key] === undefined) {
          settings.contextWindow = null;
          return;
        }
        const num = Number(source[key]);
        settings.contextWindow = Number.isFinite(num) && num > 0 ? Math.floor(num) : null;
        return;
      }
      if (source[key] !== undefined) settings[key] = clone(source[key]);
    });
    return settings;
  }

  function normalizeRecord(record = {}, isGeneral = false) {
    const name = String(record.name || '').trim();
    if (!name) throw new Error('The profile name cannot be empty.');
    const general = Boolean(isGeneral);
    const settings = normalizeSettings(record.settings, general);
    const hasLocalSecret = Boolean(settings.apiKey && (typeof settings.apiKey === 'object' || typeof settings.apiKey === 'string'));
    return {
      id: String(record.id || createId(name)),
      name,
      description: String(record.description || '').trim(),
      general,
      synced: general ? false : Boolean(record.synced),
      hasApiKey: record.hasApiKey !== undefined ? Boolean(record.hasApiKey) : hasLocalSecret,
      schemaVersion: SCHEMA_VERSION,
      updatedAt: validTimestamp(record.updatedAt),
      settings
    };
  }

  function readDocument() {
    const raw = Storage.getStorageItem(STORAGE_KEY);
    if (!raw) return null;
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch (_) {
      throw new Error('The profile storage is not valid JSON.');
    }
    if (!doc || doc.schemaVersion !== SCHEMA_VERSION || !Array.isArray(doc.profiles)) {
      throw new Error('The profile storage has an invalid format.');
    }
    const serverId = typeof doc.serverId === 'string' && doc.serverId.trim() ? doc.serverId.trim() : null;
    return {
      schemaVersion: SCHEMA_VERSION,
      serverId,
      profiles: doc.profiles.map(rec => normalizeRecord(rec))
    };
  }

  function writeDocument(document) {
    Storage.setStorageItem(STORAGE_KEY, JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      serverId: document.serverId || null,
      profiles: document.profiles
    }));
  }

  function initialize() {
    const existing = readDocument();
    if (existing) return clone(existing);

    const document = { schemaVersion: SCHEMA_VERSION, serverId: null, profiles: [] };
    writeDocument(document);
    return clone(document);
  }

  // Perfiles del servidor que una ejecución en el servidor usa solo en memoria: el suyo y los que
  // switch_model puede activar. No se guardan ni aparecen en list().
  const sessionProfiles = new Map();
  // Los que llegan sin su API key (`{ keyless: true }`): load() la pide a sessionKeyLoader la primera vez que
  // se usan, para que del servidor solo salga la clave del perfil que se activa.
  const keylessSessionProfiles = new Set();
  let sessionKeyLoader = null;

  function registerSessionProfile(profile, { keyless = false } = {}) {
    if (!profile || typeof profile !== 'object') {
      clearSessionProfile();
      return null;
    }
    const name = String(profile.name || '').trim();
    if (!name) throw new Error('The profile name cannot be empty.');
    const rawApiKey = typeof profile.settings?.apiKey === 'string' ? profile.settings.apiKey : '';
    const settings = { ...profile.settings, apiKey: rawApiKey };
    const record = normalizeRecord({ ...profile, settings }, true);
    sessionProfiles.set(record.id, record);
    if (keyless) keylessSessionProfiles.add(record.id);
    else keylessSessionProfiles.delete(record.id);
    return clone(record);
  }

  /** `loader(id)` devuelve el perfil completo, con su API key, de un perfil de sesión registrado sin ella. */
  function setSessionKeyLoader(loader) {
    sessionKeyLoader = typeof loader === 'function' ? loader : null;
  }

  function listSessionProfiles() {
    return [...sessionProfiles.values()].map(clone);
  }

  function clearSessionProfile() {
    sessionProfiles.clear();
    keylessSessionProfiles.clear();
  }

  function list() {
    return initialize().profiles;
  }

  function get(id) {
    const cleanId = String(id || '');
    const session = sessionProfiles.get(cleanId) || [...sessionProfiles.values()].find(profile => profile.name === cleanId);
    if (session) return clone(session);
    return list().find(profile => profile.id === cleanId) || null;
  }

  /** Clave guardada en claro, o '' si no se puede abrir: el perfil sigue y la clave vuelve del servidor o se reescribe. */
  async function readableApiKey(secret) {
    try {
      return await Secrets.decryptApiKey(secret);
    } catch (error) {
      if (error?.code === 'API_KEY_UNREADABLE') return '';
      throw error;
    }
  }

  /** Perfil con su API key descifrada (la de un perfil de sesión sin clave se pide al servidor). Los fallos se propagan. */
  async function load(id) {
    if (!id) return null;
    const profile = get(id);
    if (!profile) return null;
    if (keylessSessionProfiles.has(profile.id) && sessionKeyLoader) {
      const full = await sessionKeyLoader(profile.id);
      if (full?.id !== profile.id) throw new Error(`The local server did not return the profile ${profile.name}.`);
      registerSessionProfile(full);
      return load(profile.id);
    }
    const cloned = clone(profile);
    if (cloned.general) {
      cloned.settings = cloned.settings || {};
      if (typeof cloned.settings.apiKey !== 'string') {
        cloned.settings.apiKey = '';
      }
      return cloned;
    }
    const secret = cloned.settings.apiKey;
    cloned.settings.apiKey = secret ? await readableApiKey(secret) : '';
    return cloned;
  }

  function findByName(name) {
    const cleanName = String(name || '').trim();
    if (!cleanName) return null;
    const session = [...sessionProfiles.values()].find(profile => profile.name === cleanName);
    if (session) return clone(session);
    return list().find(profile => profile.name === cleanName) || null;
  }

  function save(record, { synced = false, preserveUpdatedAt = false } = {}) {
    const current = initialize();
    const normalized = normalizeRecord(record, false);
    const index = current.profiles.findIndex(profile => profile.id === normalized.id);
    if (index >= 0 && !preserveUpdatedAt && current.profiles[index].settings.apiKeyLocked === true) {
      throw new Error('Changes to this profile are locked.');
    }
    normalized.updatedAt = preserveUpdatedAt ? validTimestamp(record.updatedAt) : Date.now();
    normalized.synced = Boolean(synced);
    if (index >= 0) current.profiles[index] = normalized;
    else current.profiles.push(normalized);
    writeDocument(current);
    return clone(normalized);
  }

  async function saveEditable(record, options = {}) {
    if (typeof record?.settings?.apiKey !== 'string') throw new Error('The profile API key is not valid.');
    const rawKey = record.settings.apiKey;
    const apiKey = rawKey ? await Secrets.encryptApiKey(rawKey) : null;
    return save({ ...record, hasApiKey: Boolean(rawKey), settings: { ...record.settings, apiKey } }, options);
  }

  function remove(id) {
    const cleanId = String(id || '');
    const current = initialize();
    const index = current.profiles.findIndex(profile => profile.id === cleanId);
    if (index < 0) return false;
    current.profiles.splice(index, 1);
    writeDocument(current);
    return true;
  }

  async function resolveRemoteApiKey(remote, existing, revealRemote) {
    if (!remote.hasApiKey) return null;
    const isNewer = !existing || (validTimestamp(remote.updatedAt, 0) > validTimestamp(existing.updatedAt, 0));
    // Se conserva la local si se puede abrir; si no, se vuelve a pedir al servidor.
    if (!isNewer && existing.settings?.apiKey && await readableApiKey(existing.settings.apiKey)) {
      return existing.settings.apiKey;
    }
    if (typeof revealRemote !== 'function') return null;
    const revealed = await revealRemote(remote.id);
    if (revealed?.id !== remote.id) {
      throw new Error(`The local server did not return the profile ${remote.name}.`);
    }
    const rawKey = typeof revealed.settings?.apiKey === 'string' ? revealed.settings.apiKey : '';
    return rawKey ? Secrets.encryptApiKey(rawKey) : null;
  }

  async function remoteToLocalRecord(remote, { existing = null, revealRemote = null } = {}) {
    const apiKey = await resolveRemoteApiKey(remote, existing, revealRemote);
    return normalizeRecord({
      id: remote.id,
      name: remote.name,
      description: remote.description || '',
      synced: true,
      hasApiKey: Boolean(apiKey || (!revealRemote && remote.hasApiKey)),
      updatedAt: validTimestamp(remote.updatedAt),
      settings: {
        ...(remote.settings || {}),
        apiKey
      }
    }, false);
  }

  async function buildRemoteUploadPayload(local) {
    const settings = { ...local.settings };
    const apiKey = local.settings.apiKey ? await readableApiKey(local.settings.apiKey) : '';
    const unreadable = Boolean(local.settings.apiKey) && !apiKey;
    if (apiKey) {
      settings.apiKey = apiKey;
    } else if (local.hasApiKey) {
      // Sin clave legible aquí, el servidor conserva la suya.
      delete settings.apiKey;
    } else {
      settings.apiKey = '';
    }
    return {
      payload: {
        id: local.id,
        name: local.name,
        description: local.description,
        updatedAt: local.updatedAt,
        settings
      },
      unreadable
    };
  }

  /**
   * Sincroniza la lista única del navegador con un servidor identificado por `serverId`.
   * Conserva el `updatedAt` de origen y, si el servidor cambia respecto al guardado, consulta `onServerChange`.
   */
  async function syncWithBackend({ serverId, listRemote, saveRemote, revealRemote = null, onServerChange = null }) {
    const cleanServerId = typeof serverId === 'string' ? serverId.trim() : '';
    if (!cleanServerId) throw new Error('The backend server identifier is required.');

    const doc = initialize();
    let editableLocal = doc.profiles;
    const remoteList = (await listRemote()).filter(profile => profile?.id);

    const serverChanged = Boolean(doc.serverId && doc.serverId !== cleanServerId);
    const firstServerConflict = Boolean(!doc.serverId && editableLocal.length > 0 && remoteList.length > 0);
    if ((serverChanged && editableLocal.length > 0) || firstServerConflict) {
      const choice = typeof onServerChange === 'function'
        ? await onServerChange({
          previousServerId: doc.serverId,
          nextServerId: cleanServerId,
          localCount: editableLocal.length,
          remoteCount: remoteList.length
        })
        : 'merge';
      if (choice !== 'merge') return { cancelled: true, serverId: doc.serverId };
      editableLocal = editableLocal.map(profile => ({ ...profile, synced: false }));
    }

    const remoteMap = new Map(remoteList.map(profile => [profile.id, profile]));
    const nextProfiles = [];
    let uploaded = 0;
    let downloaded = 0;
    let deletedLocal = 0;

    const pushLocal = async local => {
      const { payload, unreadable } = await buildRemoteUploadPayload(local);
      const saved = await saveRemote(payload);
      // Una clave guardada que no se abre es un fallo del almacenamiento del navegador: se olvida (sin subirla vacía, el
      // servidor conserva la suya) y manda lo que dice el servidor. Si tiene clave, la siguiente sincronización la trae.
      const kept = unreadable
        ? { ...local, hasApiKey: Boolean(saved?.hasApiKey), settings: { ...local.settings, apiKey: null } }
        : local;
      nextProfiles.push(normalizeRecord({
        ...kept,
        updatedAt: validTimestamp(saved?.updatedAt, local.updatedAt),
        synced: true
      }, false));
      uploaded += 1;
    };

    const pullRemote = async (remote, { existing = null, countDownload = false } = {}) => {
      nextProfiles.push(await remoteToLocalRecord(remote, { existing, revealRemote }));
      if (countDownload) downloaded += 1;
    };

    for (const local of editableLocal) {
      const remote = remoteMap.get(local.id);
      if (!remote) {
        if (local.synced) {
          deletedLocal += 1;
          continue;
        }
        await pushLocal(local);
        continue;
      }

      remoteMap.delete(local.id);
      const localTime = validTimestamp(local.updatedAt, 0);
      const remoteTime = validTimestamp(remote.updatedAt, 0);
      if (localTime > remoteTime) {
        await pushLocal(local);
      } else {
        await pullRemote(remote, { existing: local, countDownload: remoteTime > localTime });
      }
    }

    for (const remote of remoteMap.values()) {
      await pullRemote(remote, { countDownload: true });
    }

    writeDocument({
      schemaVersion: SCHEMA_VERSION,
      serverId: cleanServerId,
      profiles: nextProfiles
    });

    return {
      cancelled: false,
      serverId: cleanServerId,
      uploaded,
      downloaded,
      deletedLocal
    };
  }

  return {
    STORAGE_KEY, PROFILE_FIELDS, DEFAULT_SERVER_PROFILE_ID, NEW_PROFILE_SETTINGS: clone(NEW_PROFILE_SETTINGS),
    createId, initialize, list, get, load, findByName, save, saveEditable, remove, syncWithBackend,
    registerSessionProfile, setSessionKeyLoader, listSessionProfiles, clearSessionProfile,
    encryptApiKey, decryptApiKey, validateApiKeySecret
  };
}));
