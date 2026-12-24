'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pro7', {
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
  getDefaultLibraryPath: () => ipcRenderer.invoke('get-default-library-path'),
  pickLibraryFolder: (currentPath) => ipcRenderer.invoke('pick-library-folder', currentPath),
  scanLibrary: (folderPath) => ipcRenderer.invoke('scan-library', folderPath),
  loadProFile: (filePath) => ipcRenderer.invoke('load-pro-file', filePath),
  pollPro7Status: (options) => ipcRenderer.invoke('poll-pro7-status', options),
  autoDetectPro7: (options) => ipcRenderer.invoke('auto-detect-pro7', options),
  safeSaveAndRestart: (payload) => ipcRenderer.invoke('safe-save-and-restart', payload),
});
