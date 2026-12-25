const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  call: (name, payload) => ipcRenderer.invoke('command', name, payload),
  onFullscreen: handler => ipcRenderer.on('fullscreen', (_, full) => handler(full)),
  onClose: handler => ipcRenderer.on('confirm-close', (_, ids) => handler(ids)),
  onFailure: handler => ipcRenderer.on('failure', (_, message) => handler(message))
});
