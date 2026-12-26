const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('drafts', {
  status: after => ipcRenderer.invoke('drafts:status', after),
  sync: () => ipcRenderer.invoke('drafts:sync'),
  removePending: id => ipcRenderer.invoke('drafts:removePending', id),
  save: (input, replace) => ipcRenderer.invoke('drafts:save', input, replace),
})
