'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const ffmpeg = require('./ffmpeg.js');
const { buildExport } = require('./exportBuilder.js');

const SMOKE = process.env.FRECUT_SMOKE === '1';
let win = null;
const smokeErrors = [];

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1040,
    minHeight: 640,
    backgroundColor: '#14161a',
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

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  app.quit();
});
