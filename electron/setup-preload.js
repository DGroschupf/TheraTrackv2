const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('setupApi', {
  list: () => ipcRenderer.invoke('setup:list'),
  start: () => ipcRenderer.invoke('setup:start'),
  skip: () => ipcRenderer.invoke('setup:skip'),
  onProgress: (cb) => ipcRenderer.on('setup:progress', (_e, p) => cb(p)),
  onDone: (cb) => ipcRenderer.on('setup:done', (_e, p) => cb(p)),
  onError: (cb) => ipcRenderer.on('setup:error', (_e, p) => cb(p)),
})
