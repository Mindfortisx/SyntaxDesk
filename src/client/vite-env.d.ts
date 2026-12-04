/// <reference types="vite/client" />

export interface SyntaxDeskDesktopBridge {
  isElectron: boolean;
  platform: string;
  selectDirectory?: (defaultPath?: string) => Promise<string | null>;
  saveBackupFile?: (defaultName?: string, encrypted?: boolean) => Promise<string | null>;
  selectBackupFile?: () => Promise<string | null>;
  openInFolder?: (targetPath: string) => Promise<boolean>;
  openInstaller?: (targetPath: string) => Promise<{ ok: boolean; action?: 'open' | 'reveal' }>;
  openExternal?: (url: string) => Promise<boolean>;
  /** 桌面端受控重启。 */
  relaunchApp?: () => Promise<boolean>;
  /** 截取网页选定区域并返回 PNG Base64 数据与像素尺寸。 */
  captureRegion?: (payload: {
    webviewContentsId?: number;
    rect: { x: number; y: number; width: number; height: number };
    hostRect?: { x: number; y: number; width: number; height: number };
  }) => Promise<{ imageBase64: string; width: number; height: number } | null>;
}

export interface ElectronWebviewElement extends HTMLWebViewElement {
  src: string;
  partition: string;
  allowpopups?: boolean;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  stop: () => void;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  getURL: () => string;
  getTitle: () => string;
  loadURL: (url: string) => Promise<void>;
  findInPage: (
    text: string,
    options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean }
  ) => number;
  stopFindInPage: (action: 'clearSelection' | 'keepSelection' | 'activateSelection') => void;
  send: (channel: string, ...args: unknown[]) => void;
  getWebContentsId?: () => number;
}

declare global {
  interface Window {
    syntaxdeskDesktop?: SyntaxDeskDesktopBridge;
  }
}

declare module 'react' {
  interface WebViewHTMLAttributes<T> {
    partition?: string;
  }
}
