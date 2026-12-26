const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('drafts', {
  status: after => ipcRenderer.invoke('drafts:status', after),
  sync: () => ipcRenderer.invoke('drafts:sync'),
  save: (input, replace) => ipcRenderer.invoke('drafts:save', input, replace),
})
