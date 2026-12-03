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
  relaunchApp?: () => Promise<boolean>;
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
