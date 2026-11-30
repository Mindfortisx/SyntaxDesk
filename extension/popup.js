const DEFAULT_API_BASE = 'http://127.0.0.1:3001';
const DEFAULT_WEB_BASE = 'http://127.0.0.1:5173';

const pageUrlEl = document.getElementById('pageUrl');
const titleInput = document.getElementById('titleInput');
const sendPageBtn = document.getElementById('sendPageBtn');
const sendSelectionBtn = document.getElementById('sendSelectionBtn');
const statusBox = document.getElementById('statusBox');
const apiBaseInput = document.getElementById('apiBaseInput');
const webBaseInput = document.getElementById('webBaseInput');

let activeTabId = null;
let activeTabUrl = '';
let selectedText = '';

/** 规范化用户填写的服务地址并去除尾部斜杠。 */
function normalizeBase(url, fallback) {
  const trimmed = (url || '').trim().replace(/\/+$/, '');
  return trimmed || fallback;
}

/** 在弹窗底部展示状态提示或错误信息。 */
function showStatus(type, message) {
  statusBox.className = `status ${type}`;
  statusBox.textContent = message;
}

/** 清空弹窗状态提示。 */
function clearStatus() {
  statusBox.className = 'status';
  statusBox.textContent = '';
}

/** 从 localStorage 读取保存的后端与前端端口配置（兼容旧版存储键名）。 */
function loadConfig() {
  apiBaseInput.value =
    localStorage.getItem('syntaxdesk_api_base') ||
    localStorage.getItem('docsyntax_api_base') ||
    DEFAULT_API_BASE;
  webBaseInput.value =
    localStorage.getItem('syntaxdesk_web_base') ||
    localStorage.getItem('docsyntax_web_base') ||
    DEFAULT_WEB_BASE;
}

apiBaseInput.addEventListener('change', () => {
  localStorage.setItem(
    'syntaxdesk_api_base',
    normalizeBase(apiBaseInput.value, DEFAULT_API_BASE)
  );
});

webBaseInput.addEventListener('change', () => {
  localStorage.setItem(
    'syntaxdesk_web_base',
    normalizeBase(webBaseInput.value, DEFAULT_WEB_BASE)
  );
});

/** 初始化扩展弹窗，读取当前激活标签页的 URL、标题和鼠标选中文本。 */
async function init() {
  loadConfig();
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) {
      showStatus('error', '未找到当前激活的浏览器标签页。');
      sendPageBtn.disabled = true;
      return;
    }

    activeTabId = tab.id;
    activeTabUrl = tab.url || '';
    pageUrlEl.textContent = activeTabUrl || '未知页面';
    titleInput.value = tab.title || '';

    if (!/^https?:\/\//i.test(activeTabUrl)) {
      showStatus('error', '当前页面不是 http/https 网页，无法注入读取正文。');
      sendPageBtn.disabled = true;
      return;
    }

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: activeTabId },
      func: () => ({
        title: document.title || '',
        url: location.href,
        selection: window.getSelection()?.toString().trim() || '',
      }),
    });

    if (result) {
      if (result.title) titleInput.value = result.title;
      if (result.url) {
        activeTabUrl = result.url;
        pageUrlEl.textContent = result.url;
      }
      if (result.selection && result.selection.length >= 3) {
        selectedText = result.selection;
        sendSelectionBtn.style.display = 'block';
        sendSelectionBtn.textContent = `仅发送选中文本（${selectedText.length} 字符）`;
      }
    }
  } catch (err) {
    showStatus('error', `读取当前标签页失败：${err instanceof Error ? err.message : String(err)}`);
    sendPageBtn.disabled = true;
  }
}

/** 将提取的整页 HTML 或选中片段提交至本地 SyntaxDesk 后端并打开阅读页。 */
async function postToSyntaxDesk(endpoint, payload) {
  const apiBase = normalizeBase(apiBaseInput.value, DEFAULT_API_BASE);
  const webBase = normalizeBase(webBaseInput.value, DEFAULT_WEB_BASE);

  let resp;
  try {
    resp = await fetch(`${apiBase}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error(
      `无法连接到本地 SyntaxDesk（${apiBase}）。请先启动桌面版或在项目目录运行 pnpm dev。`
    );
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.document) {
    throw new Error(data.error || `导入失败（HTTP ${resp.status}）`);
  }

  showStatus('info', '导入成功，正在打开 SyntaxDesk 精读工作台...');
  await chrome.tabs.create({
    url: `${webBase}/?doc=${encodeURIComponent(data.document.id)}`,
  });
  window.close();
}

sendPageBtn.addEventListener('click', async () => {
  if (!activeTabId) return;
  clearStatus();
  sendPageBtn.disabled = true;
  sendSelectionBtn.disabled = true;
  sendPageBtn.textContent = '正在提取并导入...';

  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: activeTabId },
      func: () => ({
        html: document.documentElement.outerHTML,
        url: location.href,
        title: document.title,
      }),
    });

    await postToSyntaxDesk('/api/documents/import-html', {
      html: result?.html || '',
      url: result?.url || activeTabUrl,
      title: titleInput.value.trim() || result?.title || '',
    });
  } catch (err) {
    showStatus('error', err instanceof Error ? err.message : '发送整页失败');
    sendPageBtn.disabled = false;
    sendSelectionBtn.disabled = false;
    sendPageBtn.textContent = '发送当前整页到 SyntaxDesk';
  }
});

sendSelectionBtn.addEventListener('click', async () => {
  if (!selectedText) return;
  clearStatus();
  sendPageBtn.disabled = true;
  sendSelectionBtn.disabled = true;
  sendSelectionBtn.textContent = '正在发送选中内容...';

  try {
    await postToSyntaxDesk('/api/documents/import-text', {
      title: titleInput.value.trim() || '网页选中片段',
      content: selectedText,
      sourceRef: activeTabUrl,
      format: 'text',
    });
  } catch (err) {
    showStatus('error', err instanceof Error ? err.message : '发送选中文本失败');
    sendPageBtn.disabled = false;
    sendSelectionBtn.disabled = false;
    sendSelectionBtn.textContent = `仅发送选中文本（${selectedText.length} 字符）`;
  }
});

init();
