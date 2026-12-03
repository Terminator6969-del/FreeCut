'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('freecut', {
  importMedia: () => ipcRenderer.invoke('media:import'),
  probeMedia: (paths) => ipcRenderer.invoke('media:probe', paths),
  chooseExportPath: () => ipcRenderer.invoke('export:choosePath'),
  runExport: (project, outPath, onProgress) => {
    const handler = (_e, p) => { try { onProgress(p); } catch { /* ignore */ } };
    ipcRenderer.on('export:progress', handler);
    return ipcRenderer.invoke('export:run', project, outPath)
      .finally(() => ipcRenderer.removeListener('export:progress', handler));
  },
  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch { return ''; }
  },
});
