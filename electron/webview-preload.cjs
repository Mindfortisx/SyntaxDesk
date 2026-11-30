const { ipcRenderer } = require('electron');

const NOISE_SELECTOR =
  'script, style, noscript, svg, nav, footer, aside, button, .headerlink, .copybtn, .toctree-wrapper, .wy-nav-side, .sphinxsidebar, [role="navigation"]';
const BLOCK_SELECTOR = 'h1, h2, h3, h4, p, blockquote, li';
const MAX_PARAGRAPHS = 250;

let lastReportedKey = '';
let lastSeenHref = '';
let extractTimer = null;

/** 从当前嵌入网页提取正文段落列表并过滤导航噪声。 */
function extractPagePayload() {
  const root =
    document.querySelector('[role="main"], main, article, .rst-content, .markdown-body') ||
    document.body;
  if (!root) {
    return { url: location.href, title: document.title || '', paragraphs: [] };
  }

  const clone = root.cloneNode(true);
  for (const el of clone.querySelectorAll(NOISE_SELECTOR)) {
    el.remove();
  }

  const paragraphs = [];
  const seen = new Set();

  for (const node of clone.querySelectorAll(BLOCK_SELECTOR)) {
    const tag = node.tagName.toLowerCase();
    // Skip container nodes that wrap inner block elements (except blockquote)
    if (
      tag !== 'blockquote' &&
      node.querySelector('h1, h2, h3, h4, p, blockquote, li')
    ) {
      continue;
    }
    let text = (node.textContent || '').replace(/\s+/g, ' ').trim();
    if (/^h[1-4]$/.test(tag)) {
      text = text.replace(/\s*¶+$/, '').trim();
    }
    if (text.length < 2 || !/[a-zA-Z]/.test(text)) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    paragraphs.push(text);
    if (paragraphs.length >= MAX_PARAGRAPHS) break;
  }

  return {
    url: location.href,
    title: document.title || '',
    paragraphs,
  };
}

/** 将提取的网页正文同步回宿主渲染进程，并做去重避免重复发送。 */
function sendPageContent(force = false) {
  try {
    const payload = extractPagePayload();
    const key = `${payload.url}::${payload.title}::${payload.paragraphs.length}::${payload.paragraphs[0] || ''}`;
    if (!force && key === lastReportedKey) return;
    lastReportedKey = key;
    ipcRenderer.sendToHost('rc:page-content', payload);
  } catch {
    // ignore DOM extraction errors on transient pages
  }
}

/** 防抖调度网页正文重新提取任务。 */
function scheduleExtract(delayMs = 350, force = false) {
  if (extractTimer) clearTimeout(extractTimer);
  extractTimer = setTimeout(() => sendPageContent(force), delayMs);
}

/** 读取用户在网页中的当前划选文本及上下文段落，发送给宿主左右两栏联动。 */
function sendCurrentSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return;
  const text = sel.toString().replace(/\s+/g, ' ').trim();
  if (text.length < 2 || !/[a-zA-Z]/.test(text)) return;

  let contextText = text;
  try {
    const node = sel.anchorNode;
    const el =
      node && node.nodeType === Node.ELEMENT_NODE ? node : node ? node.parentElement : null;
    const block = el?.closest?.('p, li, blockquote, h1, h2, h3, h4, td, div');
    const blockText = (block?.textContent || '').replace(/\s+/g, ' ').trim();
    if (blockText && blockText.length <= 1200) {
      contextText = blockText;
    }
  } catch {
    // fallback to selection text
  }

  ipcRenderer.sendToHost('rc:selection', {
    text,
    contextText,
    url: location.href,
    title: document.title || '',
  });
}

window.addEventListener('DOMContentLoaded', () => {
  lastSeenHref = location.href;
  scheduleExtract(300, true);
});

window.addEventListener('load', () => {
  lastSeenHref = location.href;
  scheduleExtract(350, true);
});

window.addEventListener('popstate', () => scheduleExtract(350, true));
window.addEventListener('hashchange', () => scheduleExtract(250, true));

// Detect SPA client-side pushState navigations
setInterval(() => {
  if (location.href !== lastSeenHref) {
    lastSeenHref = location.href;
    scheduleExtract(450, true);
  }
}, 800);

document.addEventListener('mouseup', () => {
  setTimeout(sendCurrentSelection, 20);
});

document.addEventListener('keyup', (e) => {
  if (e.shiftKey) {
    setTimeout(sendCurrentSelection, 20);
  }
});

ipcRenderer.on('rc:request-content', () => {
  sendPageContent(true);
});

const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
let toggleNotesShortcut = 'Mod+J';

const WV_CODE_KEY_MAP = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Space: 'Space',
  Enter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
};

/** 将 webview 内的键盘事件键码转换为规范主键名。 */
function getWebviewEventKey(e) {
  const code = e.code || '';
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  if (WV_CODE_KEY_MAP[code]) return WV_CODE_KEY_MAP[code];
  return e.key ? String(e.key).toUpperCase() : '';
}

/** 判断 webview 内触发的键盘事件是否匹配宿主同步过来的快捷键。 */
function matchesWebviewShortcut(e, shortcut) {
  if (!shortcut || e.isComposing) return false;
  const parts = String(shortcut)
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1).map((m) => m.toLowerCase()));
  const expectMeta = mods.has('meta') || (IS_MAC && mods.has('mod'));
  const expectCtrl = mods.has('ctrl') || (!IS_MAC && mods.has('mod'));
  const expectAlt = mods.has('alt');
  const expectShift = mods.has('shift');

  if (
    Boolean(e.metaKey) !== expectMeta ||
    Boolean(e.ctrlKey) !== expectCtrl ||
    Boolean(e.altKey) !== expectAlt ||
    Boolean(e.shiftKey) !== expectShift
  ) {
    return false;
  }
  return getWebviewEventKey(e).toUpperCase() === key.toUpperCase();
}

ipcRenderer.on('rc:set-shortcuts', (_event, payload) => {
  if (payload && typeof payload.toggleNotes === 'string') {
    toggleNotesShortcut = payload.toggleNotes;
  }
});

// Forward configured notes-drawer shortcut when focus is inside the embedded webview
window.addEventListener(
  'keydown',
  (e) => {
    if (matchesWebviewShortcut(e, toggleNotesShortcut)) {
      e.preventDefault();
      e.stopPropagation();
      ipcRenderer.sendToHost('rc:toggle-notes');
    }
  },
  true
);
