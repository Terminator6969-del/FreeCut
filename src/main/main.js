'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const ffmpeg = require('./ffmpeg.js');
const { isSvgPath, probeSvg } = require('./svgMedia.js');
const settings = require('./settings.js');
const { buildExport } = require('./exportBuilder.js');

const SMOKE = process.env.FRECUT_SMOKE === '1';
const SHOT = process.env.FRECUT_SHOT || '';
let win = null;
const smokeErrors = [];
let exportProc = null;
let exportCancelled = false;

// The smoke test must not restore a real autosave or write into the user's
// settings: give it a throwaway userData directory.
if (SMOKE || SHOT) {
  app.setPath('userData', path.join(os.tmpdir(), `freecut-smoke-${process.pid}`));
}

const MAX_BRAND_BYTES = 256 * 1024;
const AI_TIMEOUT_MS = 120000;

function createWindow() {
  Menu.setApplicationMenu(null);
  if (process.platform === 'win32' && app.isPackaged) app.setAppUserModelId('org.freecut.editor');
  const winOpts = {
    width: 1440,
    height: 920,
    minWidth: 1020,
    minHeight: 640,
    backgroundColor: '#08080a',
    title: 'FreeCut',
    icon: path.join(__dirname, '..', 'assets', process.platform === 'win32' && app.isPackaged ? 'icon.ico' : 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  };
  if (process.platform === 'win32' || process.platform === 'darwin') {
    winOpts.titleBarStyle = 'hidden';
    if (process.platform === 'win32') {
      winOpts.titleBarOverlay = {
        color: '#08080a',
        symbolColor: '#9ca3af',
        height: 40,
      };
    }
  }
  win = new BrowserWindow(winOpts);

  win.webContents.on('console-message', (details) => {
    const msg = details && typeof details === 'object' ? details.message : String(details);
    const level = details && typeof details === 'object' ? details.level : 'info';
    const src = details && typeof details === 'object' ? details.sourceId : '?';
    const line = details && typeof details === 'object' ? details.lineNumber : 0;
    console.log(`[renderer] ${msg} (${src || '?'}:${line || 0})`);
    const isError = level === 'error' || level === 3;
    if (SMOKE && isError) smokeErrors.push(String(msg));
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

const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'svg'];
const MEDIA_FILTERS = [
  { name: 'Media & Images', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'gif', ...IMAGE_EXTENSIONS, 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'weba'] },
  { name: 'All files', extensions: ['*'] },
];

async function chooseMediaFiles(filters, multi = false) {
  const r = await dialog.showOpenDialog(win, {
    properties: multi ? ['openFile', 'multiSelections'] : ['openFile'],
    filters,
  });
  return r.canceled ? [] : r.filePaths;
}

async function probeMediaResult(file, { svgOnly = false } = {}) {
  try {
    const facts = (svgOnly || isSvgPath(file)) ? await probeSvg(file) : ffmpeg.probeMedia(file);
    return { ok: true, facts };
  } catch (err) {
    return { ok: false, path: file, error: String((err && err.message) || err) };
  }
}

ipcMain.handle('media:import', () => chooseMediaFiles(MEDIA_FILTERS, true));
ipcMain.handle('media:importImages', () => chooseMediaFiles([{ name: 'Still images', extensions: IMAGE_EXTENSIONS }], true));
ipcMain.handle('media:restoreSvg', (_e, sourcePath) => probeMediaResult(sourcePath, { svgOnly: true }));
ipcMain.handle('media:relink', async () => {
  const [file] = await chooseMediaFiles(MEDIA_FILTERS);
  return file ? probeMediaResult(file) : null;
});

ipcMain.handle('media:checkPaths', (_e, paths) => {
  const out = {};
  for (const p of Array.isArray(paths) ? paths : []) {
    if (typeof p !== 'string' || !p) continue;
    try { out[p] = fs.statSync(p).isFile(); } catch { out[p] = false; }
  }
  return out;
});

ipcMain.handle('media:probe', async (_e, paths) => {
  const results = [];
  // Rasterize multi-selects sequentially so each SVG doesn't need a hidden window at once.
  for (const file of Array.isArray(paths) ? paths : []) results.push(await probeMediaResult(file));
  return results;
});

ipcMain.handle('media:waveform', async (_e, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return [];
  try {
    return await ffmpeg.extractWaveform(filePath, 80);
  } catch {
    return [];
  }
});

ipcMain.handle('export:choosePath', async (_e, defaultName) => {
  const safeName = typeof defaultName === 'string' && defaultName.trim()
    ? defaultName.trim().replace(/[<>:"/\\|?*]+/g, '-')
    : 'freecut-export';
  const base = safeName.toLowerCase().endsWith('.mp4') ? safeName : `${safeName}.mp4`;
  const r = await dialog.showSaveDialog(win, {
    defaultPath: base,
    filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
  });
  if (r.canceled || !r.filePath) return null;
  return r.filePath.toLowerCase().endsWith('.mp4') ? r.filePath : `${r.filePath}.mp4`;
});

ipcMain.handle('export:run', async (_e, project, outPath, opts) => {
  let built;
  try {
    const requested = opts?.hwEncoder;
    const hwEncoder = requested && requested === ffmpeg.detectHwEncoder() ? requested : '';
    built = buildExport(project, outPath, { ...opts, hwEncoder });
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
  exportCancelled = false;
  exportProc = null;
  try {
    const result = await ffmpeg.runExportPasses({
      passes: built.passes,
      totalDuration: built.duration,
      onProgress: (p) => { if (win && !win.isDestroyed()) win.webContents.send('export:progress', p); },
      onSpawn: (child) => { exportProc = child; },
      isCancelled: () => exportCancelled,
    });
    if (result.ok) return { ok: true, outPath };
    if (result.cancelled) {
      try { fs.unlinkSync(outPath); } catch { /* ignore */ }
    }
    return { ok: false, cancelled: Boolean(result.cancelled), error: result.error };
  } finally {
    exportProc = null;
    for (const f of built.tempFiles) {
      try { fs.unlinkSync(f); } catch { /* best effort */ }
    }
  }
});

ipcMain.handle('export:cancel', () => {
  exportCancelled = true;
  if (exportProc && !exportProc.killed) {
    try { exportProc.kill('SIGKILL'); } catch { /* ignore */ }
  }
  return true;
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
    settings.addRecent(target);
    return { path: target };
  } catch (err) {
    return { error: String((err && err.message) || err) };
  }
});

function readProjectFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > MAX_PROJECT_BYTES) return { error: 'Project file is too large.' };
    const text = fs.readFileSync(filePath, 'utf8');
    let parsed;
    try { parsed = JSON.parse(text); } catch { return { error: 'Project file is not valid JSON' }; }
    if (!parsed || !Array.isArray(parsed.tracks)) return { error: 'That file is not a FreeCut project' };
    settings.addRecent(filePath);
    return { path: filePath, text };
  } catch (err) {
    return { error: String((err && err.message) || err) };
  }
}

ipcMain.handle('project:open', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [
      { name: 'FreeCut project', extensions: ['freecut', 'json'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  return readProjectFile(r.filePaths[0]);
});

ipcMain.handle('project:openPath', (_e, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return { error: 'Invalid path.' };
  return readProjectFile(filePath);
});

ipcMain.handle('project:recentGet', () => settings.getRecent());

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
    return {
      ok: true,
      ffmpeg: ffmpeg.resolveFfmpeg(),
      ffprobe: ffmpeg.resolveFfprobe(),
      hwEncoder: ffmpeg.detectHwEncoder(),
    };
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
