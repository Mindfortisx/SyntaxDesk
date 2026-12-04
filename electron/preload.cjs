const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('syntaxdeskDesktop', {
  isElectron: true,
  platform: process.platform,
  /** 打开系统文件夹选择器用于配置数据库存储位置。 */
  selectDirectory: (defaultPath) => ipcRenderer.invoke('syntaxdesk:select-directory', defaultPath),
  /** 打开系统保存弹窗选择加密或明文备份文件的保存路径。 */
  saveBackupFile: (defaultName, encrypted) =>
    ipcRenderer.invoke('syntaxdesk:save-backup-file', defaultName, encrypted),
  /** 打开系统文件选择器挑选要恢复的备份文件。 */
  selectBackupFile: () => ipcRenderer.invoke('syntaxdesk:select-backup-file'),
  /** 在系统文件管理器中打开指定文件夹或定位文件。 */
  openInFolder: (targetPath) => ipcRenderer.invoke('syntaxdesk:open-in-folder', targetPath),
  /** 在更新目录白名单内拉起已校验通过的安装包或在文件管理器中定位。 */
  openInstaller: (targetPath) => ipcRenderer.invoke('syntaxdesk:open-installer', targetPath),
  /** 在系统默认浏览器中打开 SyntaxDesk 官方 GitHub 链接。 */
  openExternal: (url) => ipcRenderer.invoke('syntaxdesk:open-external', url),
  /** 安全关闭内嵌库与服务后重启桌面应用。 */
  relaunchApp: () => ipcRenderer.invoke('syntaxdesk:relaunch-app'),
  /** 截取内嵌网页或宿主阅读区的指定矩形区域并返回 PNG Base64。 */
  captureRegion: (payload) => ipcRenderer.invoke('syntaxdesk:capture-region', payload),
});
