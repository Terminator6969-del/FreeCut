'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('freecut', {
  platform: process.platform,
  importMedia: () => ipcRenderer.invoke('media:import'),
  importImageFiles: () => ipcRenderer.invoke('media:importImages'),
  restoreSvg: (sourcePath) => ipcRenderer.invoke('media:restoreSvg', sourcePath),
  relinkMedia: () => ipcRenderer.invoke('media:relink'),
  checkPaths: (paths) => ipcRenderer.invoke('media:checkPaths', paths),
  probeMedia: (paths) => ipcRenderer.invoke('media:probe', paths),
  waveform: (filePath) => ipcRenderer.invoke('media:waveform', filePath),
  chooseExportPath: (defaultName) => ipcRenderer.invoke('export:choosePath', defaultName),
  runExport: (project, outPath, onProgress, opts) => {
    const handler = (_e, p) => { try { onProgress(p); } catch { /* ignore */ } };
    ipcRenderer.on('export:progress', handler);
    return ipcRenderer.invoke('export:run', project, outPath, opts)
      .finally(() => ipcRenderer.removeListener('export:progress', handler));
  },
  cancelExport: () => ipcRenderer.invoke('export:cancel'),
  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch { return ''; }
  },
  importBrand: () => ipcRenderer.invoke('brand:import'),
  readBrandFile: (p) => ipcRenderer.invoke('brand:read', p),
  saveProject: (text, currentPath) => ipcRenderer.invoke('project:save', text, currentPath),
  openProject: () => ipcRenderer.invoke('project:open'),
  openProjectPath: (p) => ipcRenderer.invoke('project:openPath', p),
  getRecentProjects: () => ipcRenderer.invoke('project:recentGet'),
  writeAutosave: (text) => ipcRenderer.invoke('project:autosaveWrite', text),
  readAutosave: () => ipcRenderer.invoke('project:autosaveRead'),
  clearAutosave: () => ipcRenderer.invoke('project:autosaveClear'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (s) => ipcRenderer.invoke('settings:save', s),
  aiChat: (req) => ipcRenderer.invoke('ai:chat', req),
  ffmpegInfo: () => ipcRenderer.invoke('app:ffmpeg'),
});
