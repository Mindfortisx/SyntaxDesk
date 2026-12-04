const { ipcRenderer } = require('electron');

const NOISE_SELECTOR =
  'script, style, noscript, svg, nav, footer, aside, button, .headerlink, .copybtn, .toctree-wrapper, .wy-nav-side, .sphinxsidebar, [role="navigation"]';
const BLOCK_SELECTOR = 'h1, h2, h3, h4, p, blockquote, li';
const MAX_PARAGRAPHS = 250;

let lastReportedKey = '';
let lastSeenHref = '';
let extractTimer = null;

const STATIC_ASSET_EXT_RE = /\.(?:pdf|zip|tar|gz|png|jpg|jpeg|svg|gif|webp|xml|json)$/i;

/** 统计单个目录容器内去重后的同源文档页链接集合。 */
function collectTocLinksFromContainer(container) {
  const urls = new Set();
  const anchors = container.querySelectorAll('a[href]');
  for (const a of anchors) {
    if (a.closest('header, footer, .rst-versions, .breadcrumbs, [aria-label*="breadcrumb" i]')) {
      continue;
    }
    const rawHref = a.getAttribute('href');
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) continue;
    try {
      const parsed = new URL(rawHref, location.href);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== location.origin) {
        continue;
      }
      if (STATIC_ASSET_EXT_RE.test(parsed.pathname)) continue;
      parsed.hash = '';
      urls.add(parsed.toString());
    } catch {
      // ignore invalid href
    }
  }
  return urls;
}

/** 自动探测常见文档站（Sphinx/ReadTheDocs/VitePress/Docusaurus/MkDocs 等）侧边栏目录总页数。 */
function detectSiteTotalPages() {
  try {
    const dedicatedTocSelectors = [
      '.wy-menu-vertical',
      '.sphinxsidebar',
      '.bd-docs-nav',
      '.md-nav--primary',
      '.VPSidebar',
      '.theme-doc-sidebar-menu',
      'nav.sidebar',
      '.sidebar-links',
      'nav#sidebar .chapter',
    ];
    let bestDedicated = 0;
    for (const sel of dedicatedTocSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        const count = collectTocLinksFromContainer(el).size;
        if (count > bestDedicated) bestDedicated = count;
      }
    }
    if (bestDedicated >= 3 && bestDedicated <= 2000) {
      return bestDedicated;
    }

    let currentNoHash = '';
    try {
      const cur = new URL(location.href);
      cur.hash = '';
      currentNoHash = cur.toString();
    } catch {
      currentNoHash = location.href;
    }

    const genericTocSelectors = ['aside nav', '[role="navigation"] ul'];
    let bestGeneric = 0;
    for (const sel of genericTocSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        const urls = collectTocLinksFromContainer(el);
        if (currentNoHash && !urls.has(currentNoHash)) continue;
        if (urls.size > bestGeneric) bestGeneric = urls.size;
      }
    }
    if (bestGeneric >= 4 && bestGeneric <= 2000) {
      return bestGeneric;
    }
  } catch {
    // ignore DOM inspection error
  }
  return undefined;
}

/** 从当前嵌入网页提取正文段落列表并过滤导航噪声。 */
function extractPagePayload() {
  const siteTotalPages = detectSiteTotalPages();
  const root =
    document.querySelector('[role="main"], main, article, .rst-content, .markdown-body') ||
    document.body;
  if (!root) {
    return { url: location.href, title: document.title || '', paragraphs: [], siteTotalPages };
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
    siteTotalPages,
  };
}

/** 将提取的网页正文同步回宿主渲染进程，并做去重避免重复发送。 */
function sendPageContent(force = false) {
  try {
    const payload = extractPagePayload();
    const key = `${payload.url}::${payload.title}::${payload.paragraphs.length}::${payload.paragraphs[0] || ''}::${payload.siteTotalPages ?? 0}`;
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
let toggleSidebarsShortcut = 'Mod+\\';
let toggleLeftSidebarShortcut = 'Mod+[';
let toggleRightSidebarShortcut = 'Mod+]';
let regionOcrShortcut = 'Mod+Shift+X';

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
  if (!payload || typeof payload !== 'object') return;
  if (typeof payload.toggleNotes === 'string') {
    toggleNotesShortcut = payload.toggleNotes;
  }
  if (typeof payload.toggleSidebars === 'string') {
    toggleSidebarsShortcut = payload.toggleSidebars;
  }
  if (typeof payload.toggleLeftSidebar === 'string') {
    toggleLeftSidebarShortcut = payload.toggleLeftSidebar;
  }
  if (typeof payload.toggleRightSidebar === 'string') {
    toggleRightSidebarShortcut = payload.toggleRightSidebar;
  }
  if (typeof payload.regionOcr === 'string') {
    regionOcrShortcut = payload.regionOcr;
  }
});

let scrollSaveTimer = null;
let lastScrolledElement = null;
let restoreGeneration = 0;
let restoreTimers = [];

/** 清理挂起的滚动恢复定时器。 */
function clearRestoreTimers() {
  for (const t of restoreTimers) {
    clearTimeout(t);
  }
  restoreTimers = [];
}

/** 在用户主动滚轮、触摸或按键时取消自动定位，避免抢夺控制权。 */
function cancelPendingRestore() {
  restoreGeneration += 1;
  clearRestoreTimers();
}

window.addEventListener('wheel', cancelPendingRestore, { passive: true, capture: true });
window.addEventListener('touchstart', cancelPendingRestore, { passive: true, capture: true });
window.addEventListener('keydown', cancelPendingRestore, { passive: true, capture: true });

/** 探测当前页面的主滚动容器：支持标准文档根滚动与 ReadTheDocs/Sphinx/VitePress 等内嵌滚动容器。 */
function findPrimaryScrollContainer() {
  if (
    lastScrolledElement &&
    lastScrolledElement.isConnected &&
    lastScrolledElement.scrollHeight - lastScrolledElement.clientHeight > 60
  ) {
    return lastScrolledElement;
  }

  const docEl = document.documentElement;
  const body = document.body;
  const rootOverflow = docEl ? window.getComputedStyle(docEl).overflowY : '';
  const bodyOverflow = body ? window.getComputedStyle(body).overflowY : '';
  const rootScrollable = docEl ? docEl.scrollHeight - window.innerHeight : 0;
  if (rootScrollable > 80 && rootOverflow !== 'hidden' && bodyOverflow !== 'hidden') {
    return null;
  }

  const prioritySelectors = [
    '.wy-nav-content-wrap',
    '[role="main"]',
    'main',
    'article',
    '.document',
    '.markdown-body',
  ];
  for (const sel of prioritySelectors) {
    const el = document.querySelector(sel);
    if (
      el instanceof HTMLElement &&
      el.clientHeight >= 180 &&
      el.scrollHeight - el.clientHeight > 60
    ) {
      return el;
    }
  }

  let bestEl = null;
  let bestScore = 0;
  const candidates = document.querySelectorAll('div, section, main, article');
  const limit = Math.min(candidates.length, 250);
  for (let i = 0; i < limit; i += 1) {
    const el = candidates[i];
    if (!(el instanceof HTMLElement)) continue;
    if (el.clientHeight < 200 || el.clientWidth < 240) continue;
    const scrollable = el.scrollHeight - el.clientHeight;
    if (scrollable <= 80) continue;
    const style = window.getComputedStyle(el);
    if (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay') {
      const score = el.clientWidth * el.clientHeight;
      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }
  }
  return bestEl;
}

/** 读取主滚动容器或窗口的当前纵向滚动坐标与最大可滚动距离。 */
function readCurrentScrollMetrics() {
  const container = findPrimaryScrollContainer();
  if (container) {
    const scrollY = Math.max(0, container.scrollTop || 0);
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    return { container, scrollY, maxScroll };
  }
  const docEl = document.documentElement || document.body;
  const scrollY = Math.max(0, window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
  const maxScroll = docEl ? Math.max(0, docEl.scrollHeight - window.innerHeight) : 0;
  return { container: null, scrollY, maxScroll };
}

/** 读取并上报当前嵌入网页的纵向滚动坐标与阅读比例。 */
function reportWebviewScrollPos() {
  try {
    const { scrollY, maxScroll } = readCurrentScrollMetrics();
    const scrollRatio = maxScroll <= 0 ? 0 : Math.min(1, Math.max(0, scrollY / maxScroll));
    ipcRenderer.sendToHost('rc:scroll-pos', {
      url: location.href,
      scrollY,
      scrollRatio,
    });
  } catch {
    // ignore transient DOM measurement errors
  }
}

document.addEventListener(
  'scroll',
  (event) => {
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target !== document.documentElement &&
      target !== document.body &&
      target.clientHeight >= 180 &&
      target.clientWidth >= 240 &&
      target.scrollHeight - target.clientHeight > 60
    ) {
      lastScrolledElement = target;
    } else if (
      target === document ||
      target === document.documentElement ||
      target === document.body
    ) {
      lastScrolledElement = null;
    }
    if (scrollSaveTimer) clearTimeout(scrollSaveTimer);
    scrollSaveTimer = setTimeout(reportWebviewScrollPos, 350);
  },
  { passive: true, capture: true }
);

window.addEventListener('beforeunload', () => {
  reportWebviewScrollPos();
});

window.addEventListener('pagehide', () => {
  reportWebviewScrollPos();
});

/** 将目标滚动位置应用到窗口或主滚动容器。 */
function applyRestoreScroll(payload, expectedGen) {
  if (expectedGen !== restoreGeneration) return;
  try {
    const { container, maxScroll } = readCurrentScrollMetrics();
    const targetY =
      typeof payload.scrollY === 'number' && payload.scrollY > 0
        ? Math.min(maxScroll > 0 ? maxScroll : payload.scrollY, payload.scrollY)
        : typeof payload.scrollRatio === 'number' && payload.scrollRatio > 0 && maxScroll > 0
          ? maxScroll * payload.scrollRatio
          : 0;
    if (targetY > 10) {
      if (container) {
        container.scrollTop = targetY;
      } else {
        window.scrollTo({ top: targetY, behavior: 'auto' });
      }
    }
  } catch {
    // ignore scroll restore errors
  }
}

ipcRenderer.on('rc:restore-scroll', (_event, payload) => {
  if (!payload || typeof payload !== 'object') return;
  restoreGeneration += 1;
  const gen = restoreGeneration;
  clearRestoreTimers();
  applyRestoreScroll(payload, gen);
  restoreTimers.push(setTimeout(() => applyRestoreScroll(payload, gen), 250));
  restoreTimers.push(setTimeout(() => applyRestoreScroll(payload, gen), 700));
  restoreTimers.push(setTimeout(() => applyRestoreScroll(payload, gen), 1400));
});

// Forward configured workbench shortcuts when focus is inside the embedded webview
window.addEventListener(
  'keydown',
  (e) => {
    if (matchesWebviewShortcut(e, toggleNotesShortcut)) {
      e.preventDefault();
      e.stopPropagation();
      ipcRenderer.sendToHost('rc:toggle-notes');
      return;
    }
    if (matchesWebviewShortcut(e, toggleSidebarsShortcut)) {
      e.preventDefault();
      e.stopPropagation();
      ipcRenderer.sendToHost('rc:toggle-sidebars');
      return;
    }
    if (matchesWebviewShortcut(e, toggleLeftSidebarShortcut)) {
      e.preventDefault();
      e.stopPropagation();
      ipcRenderer.sendToHost('rc:toggle-left-sidebar');
      return;
    }
    if (matchesWebviewShortcut(e, toggleRightSidebarShortcut)) {
      e.preventDefault();
      e.stopPropagation();
      ipcRenderer.sendToHost('rc:toggle-right-sidebar');
      return;
    }
    if (matchesWebviewShortcut(e, regionOcrShortcut)) {
      e.preventDefault();
      e.stopPropagation();
      ipcRenderer.sendToHost('rc:start-region-ocr');
    }
  },
  true
);
