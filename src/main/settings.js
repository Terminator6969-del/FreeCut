'use strict';
// FreeCut settings: endpoint, model, and an API key encrypted at rest with
// Electron safeStorage (DPAPI on Windows, Keychain on macOS, libsecret on
// Linux). The renderer never receives the key back, only `hasKey`.
//
// Electron 45 deprecates the sync safeStorage calls; use the async API and
// its key-rotation signal. When the OS wants the value re-encrypted we rewrite
// settings.json with the fresh ciphertext.
const { safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  endpoint: 'https://api.openai.com/v1/chat/completions',
  model: 'gpt-4o-mini',
};

let settingsFile = '';

function init(dir) {
  settingsFile = path.join(dir, 'settings.json');
}

function readFile() {
  try {
    const j = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

function writeFile(obj) {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify(obj, null, 2), 'utf8');
}

function usable(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : '';
}

async function encryptionAvailable() {
  try {
    return await safeStorage.isAsyncEncryptionAvailable();
  } catch {
    return false;
  }
}

// Returns { key, reEncrypted } so callers can persist a rotated ciphertext.
async function decryptKey(stored) {
  if (!usable(stored)) return { key: '', reEncrypted: '' };
  try {
    if (stored.startsWith('enc:')) {
      if (!(await encryptionAvailable())) return { key: '', reEncrypted: '' };
      const out = await safeStorage.decryptStringAsync(Buffer.from(stored.slice(4), 'base64'));
      if (!out || typeof out.result !== 'string') return { key: '', reEncrypted: '' };
      if (out.shouldReEncrypt) {
        const fresh = await safeStorage.encryptStringAsync(out.result);
        return { key: out.result, reEncrypted: `enc:${fresh.toString('base64')}` };
      }
      return { key: out.result, reEncrypted: '' };
    }
    if (stored.startsWith('plain:')) {
      return { key: Buffer.from(stored.slice(6), 'base64').toString('utf8'), reEncrypted: '' };
    }
  } catch { /* corrupt entry: treat as no key */ }
  return { key: '', reEncrypted: '' };
}

async function encryptKey(key) {
  if (await encryptionAvailable()) {
    const buf = await safeStorage.encryptStringAsync(key);
    return `enc:${buf.toString('base64')}`;
  }
  // Very old Linux setups without a secret service. The UI warns via `encrypted`.
  return `plain:${Buffer.from(key, 'utf8').toString('base64')}`;
}

async function publicSettings() {
  const s = readFile();
  const { key, reEncrypted } = await decryptKey(s.key);
  if (reEncrypted) {
    try {
      const latest = readFile();
      if (latest.key === s.key) writeFile({ ...latest, key: reEncrypted });
    } catch { /* keep going */ }
  }
  return {
    endpoint: usable(s.endpoint) || DEFAULTS.endpoint,
    model: usable(s.model) || DEFAULTS.model,
    hasKey: Boolean(key),
    encrypted: await encryptionAvailable(),
  };
}

async function getKey() {
  const stored = readFile().key;
  const { key, reEncrypted } = await decryptKey(stored);
  if (reEncrypted) {
    try {
      const s = readFile();
      if (s.key === stored) writeFile({ ...s, key: reEncrypted });
    } catch { /* keep going */ }
  }
  return key;
}

async function save(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const newKey = typeof p.key === 'string' && p.key.trim() ? await encryptKey(p.key.trim()) : '';
  const current = readFile();
  const next = {
    endpoint: usable(p.endpoint) || DEFAULTS.endpoint,
    model: usable(p.model) || DEFAULTS.model,
  };
  // An empty key field means "keep the saved key"; only a non-empty value replaces it.
  if (newKey) next.key = newKey;
  else if (typeof current.key === 'string' && current.key) next.key = current.key;
  if (Array.isArray(current.recentProjects)) next.recentProjects = current.recentProjects;

  writeFile(next);
  return publicSettings();
}

function getRecent() {
  const s = readFile();
  const list = Array.isArray(s.recentProjects) ? s.recentProjects : [];
  return list.filter((p) => typeof p === 'string' && p).slice(0, 5);
}

function addRecent(filePath) {
  if (typeof filePath !== 'string' || !filePath) return getRecent();
  const s = readFile();
  const prev = Array.isArray(s.recentProjects) ? s.recentProjects : [];
  const normalize = (p) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  const current = normalize(filePath);
  const next = [filePath, ...prev.filter((p) => typeof p === 'string' && p && normalize(p) !== current)].slice(0, 5);
  try { writeFile({ ...s, recentProjects: next }); } catch { /* ignore */ }
  return next;
}

module.exports = { init, publicSettings, getKey, save, getRecent, addRecent, DEFAULTS };
