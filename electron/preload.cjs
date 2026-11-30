const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('syntaxdeskDesktop', {
  isElectron: true,
  platform: process.platform,
});
