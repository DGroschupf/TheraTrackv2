const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('electronApp', {
  platform: process.platform,
  models: {
    list: () => ipcRenderer.invoke('models:list'),
    download: (tag) => ipcRenderer.invoke('models:download', tag),
    delete: (tag) => ipcRenderer.invoke('models:delete', tag),
    setActive: (tag, role) => ipcRenderer.invoke('models:set-active', { tag, role }),
    onProgress: (cb) => ipcRenderer.on('models:progress', (_e, p) => cb(p)),
  },
})
