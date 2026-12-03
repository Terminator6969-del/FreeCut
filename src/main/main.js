'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const ffmpeg = require('./ffmpeg.js');
const settings = require('./settings.js');
const { buildExport } = require('./exportBuilder.js');

const SMOKE = process.env.FRECUT_SMOKE === '1';
const SHOT = process.env.FRECUT_SHOT || '';
let win = null;
const smokeErrors = [];

// The smoke test must not restore a real autosave or write into the user's
// settings: give it a throwaway userData directory.
if (SMOKE || SHOT) {
  app.setPath('userData', path.join(os.tmpdir(), `freecut-smoke-${process.pid}`));
}

const MAX_BRAND_BYTES = 256 * 1024;
const AI_TIMEOUT_MS = 120000;

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1040,
    minHeight: 640,
    backgroundColor: '#09090b',
    title: 'FreeCut',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    console.log(`[renderer] ${message} (${sourceId || '?'}:${line || 0})`);
    const isError = level === 'error' || level === 3;
    if (SMOKE && isError) smokeErrors.push(String(message));
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  win.webContents.once('did-finish-load', () => {
    if (SMOKE) {
      setTimeout(() => {
        if (smokeErrors.length) {
          console.error('SMOKE FAIL');
          for (const err of smokeErrors) console.error(err);
          app.exit(1);
        } else {
          console.log('SMOKE OK');
          app.exit(0);
        }
      }, 2500);
    }
    if (SHOT) {
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(SHOT, img.toPNG());
          console.log(`SHOT SAVED ${SHOT}`);
        } catch (err) {
          console.error(`SHOT FAILED ${err}`);
        }
        app.exit(0);
      }, 1800);
    }
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

ipcMain.handle('media:import', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Media', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'gif', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'weba'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('media:probe', (_e, paths) => (Array.isArray(paths) ? paths : []).map((p) => {
  try {
    return { ok: true, facts: ffmpeg.probeMedia(p) };
  } catch (err) {
    return { ok: false, path: p, error: String((err && err.message) || err) };
  }
}));

ipcMain.handle('export:choosePath', async () => {
  const r = await dialog.showSaveDialog(win, {
    defaultPath: 'freecut-export.mp4',
    filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
  });
  if (r.canceled || !r.filePath) return null;
  return r.filePath.toLowerCase().endsWith('.mp4') ? r.filePath : `${r.filePath}.mp4`;
});

ipcMain.handle('export:run', async (_e, project, outPath) => {
  let built;
  try {
    built = buildExport(project, outPath);
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
  try {
    const result = await ffmpeg.runExportPasses({
      passes: built.passes,
      totalDuration: built.duration,
      onProgress: (p) => { if (win && !win.isDestroyed()) win.webContents.send('export:progress', p); },
    });
    if (result.ok) return { ok: true, outPath };
    return { ok: false, error: result.error };
  } finally {
    for (const f of built.tempFiles) {
      try { fs.unlinkSync(f); } catch { /* best effort */ }
    }
  }
});

ipcMain.handle('shell:reveal', (_e, p) => {
  if (typeof p === 'string' && p) shell.showItemInFolder(p);
});

// ---------- brand.md ----------

function readBrandFile(p) {
  if (typeof p !== 'string' || !p) return null;
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > MAX_BRAND_BYTES) return null;
    return { path: p, text: fs.readFileSync(p, 'utf8') };
  } catch {
    return null;
  }
}

ipcMain.handle('brand:import', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [
      { name: 'Brand guide', extensions: ['md', 'markdown', 'txt'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  return readBrandFile(r.filePaths[0]);
});

ipcMain.handle('brand:read', (_e, p) => readBrandFile(p));

// ---------- project files ----------

function autosavePath() {
  return path.join(app.getPath('userData'), 'autosave.freecut.json');
}

const MAX_PROJECT_BYTES = 64 * 1024 * 1024;

ipcMain.handle('project:save', async (_e, text, currentPath) => {
  if (typeof text !== 'string' || text.length > MAX_PROJECT_BYTES) {
    return { error: 'Project data is too large to save.' };
  }
  let target = typeof currentPath === 'string' && currentPath ? currentPath : '';
  if (!target) {
    const r = await dialog.showSaveDialog(win, {
      defaultPath: 'freecut-project.freecut',
      filters: [
        { name: 'FreeCut project', extensions: ['freecut'] },
        { name: 'JSON', extensions: ['json'] },
      ],
    });
    if (r.canceled || !r.filePath) return null;
    target = /\.(freecut|json)$/i.test(r.filePath) ? r.filePath : `${r.filePath}.freecut`;
  }
  try {
    fs.writeFileSync(target, text, 'utf8');
    return { path: target };
  } catch (err) {
    return { error: String((err && err.message) || err) };
  }
});

ipcMain.handle('project:open', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [
      { name: 'FreeCut project', extensions: ['freecut', 'json'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  try {
    const st = fs.statSync(r.filePaths[0]);
    if (!st.isFile() || st.size > MAX_PROJECT_BYTES) return { error: 'Project file is too large.' };
    return { path: r.filePaths[0], text: fs.readFileSync(r.filePaths[0], 'utf8') };
  } catch (err) {
    return { error: String((err && err.message) || err) };
  }
});

ipcMain.handle('project:autosaveWrite', (_e, text) => {
  if (typeof text !== 'string' || text.length > MAX_PROJECT_BYTES) return false;
  try {
    fs.mkdirSync(path.dirname(autosavePath()), { recursive: true });
    fs.writeFileSync(autosavePath(), text, 'utf8');
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle('project:autosaveRead', () => {
  try {
    const st = fs.statSync(autosavePath());
    if (!st.isFile() || st.size > MAX_PROJECT_BYTES) return null;
    return fs.readFileSync(autosavePath(), 'utf8');
  } catch {
    return null;
  }
});

ipcMain.handle('project:autosaveClear', () => {
  try { fs.unlinkSync(autosavePath()); } catch { /* already gone */ }
  return true;
});

// ---------- settings ----------

ipcMain.handle('settings:get', () => settings.publicSettings());
ipcMain.handle('settings:save', (_e, payload) => settings.save(payload));

ipcMain.handle('app:ffmpeg', () => {
  try {
    return { ok: true, ffmpeg: ffmpeg.resolveFfmpeg(), ffprobe: ffmpeg.resolveFfprobe() };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// ---------- AI proxy (BYO OpenAI-compatible endpoint) ----------
// The request leaves from the main process so the renderer keeps
// connect-src 'none' and the stored key never crosses the IPC boundary.

ipcMain.handle('ai:chat', async (_e, req) => {
  const raw = req && Array.isArray(req.messages) ? req.messages : [];
  const messages = raw
    .filter((m) => m && typeof m.content === 'string' && ['system', 'user', 'assistant'].includes(m.role))
    .slice(-30)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 24000) }));
  if (!messages.length) return { ok: false, error: 'No messages to send.' };

  const s = await settings.publicSettings();
  const key = await settings.getKey();
  if (!key) return { ok: false, error: 'No API key saved. Open Settings and add one.' };
  if (!/^https?:\/\//i.test(s.endpoint)) {
    return { ok: false, error: 'The endpoint must start with http:// or https://' };
  }
  // Accept both a full ".../chat/completions" URL and a base ".../v1" URL.
  const endpoint = /\/v1\/?$/i.test(s.endpoint)
    ? `${s.endpoint.replace(/\/+$/, '')}/chat/completions`
    : s.endpoint;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AI_TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ model: s.model, messages, temperature: 0.3 }),
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 600)}` };
    }
    let j;
    try { j = JSON.parse(text); } catch {
      return { ok: false, error: 'The endpoint did not return JSON. Check that it is OpenAI-compatible.' };
    }
    const content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (typeof content !== 'string') {
      return { ok: false, error: 'Unexpected response shape (expected choices[0].message.content).' };
    }
    return { ok: true, content };
  } catch (err) {
    const msg = ctrl.signal.aborted
      ? `Request timed out after ${Math.round(AI_TIMEOUT_MS / 1000)}s`
      : String((err && err.message) || err);
    return { ok: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
});

app.whenReady().then(() => {
  settings.init(app.getPath('userData'));
  createWindow();
});

app.on('window-all-closed', () => {
  app.quit();
});
