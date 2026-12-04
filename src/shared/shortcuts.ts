export const DEFAULT_SHORTCUT_TOGGLE_NOTES = 'Mod+J';
export const DEFAULT_SHORTCUT_TOGGLE_SIDEBARS = 'Mod+\\';
export const DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR = 'Mod+[';
export const DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR = 'Mod+]';
export const DEFAULT_SHORTCUT_REGION_OCR = 'Mod+Shift+X';

/** 解析后的快捷键修饰键与主键结构。 */
interface ParsedShortcut {
  mod: boolean;
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

/** 快捷键录制与匹配所需的最小键盘事件接口。 */
interface ShortcutKeyLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
}

const MODIFIER_KEYS = new Set(['Meta', 'Control', 'Alt', 'Shift', 'OS']);

const CODE_KEY_MAP: Record<string, string> = {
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

/** 判断当前运行环境是否为 Apple 平台（macOS / iOS）。 */
function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
}

/** 将键盘物理键码 e.code 映射为规范主键名，避免 Option 组合键产生 Dead key 干扰。 */
function codeToShortcutKey(code?: string): string | null {
  if (!code) return null;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  return CODE_KEY_MAP[code] ?? null;
}

/** 将输入的主键文本规范化为统一格式（如字母大写、命名键统一首字母大写）。 */
function canonicalMainKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z0-9]$/.test(trimmed)) return trimmed.toUpperCase();
  if (/^f([1-9]|1[0-2])$/i.test(trimmed)) return trimmed.toUpperCase();
  const named = new Map<string, string>([
    ['space', 'Space'],
    [' ', 'Space'],
    ['enter', 'Enter'],
    ['tab', 'Tab'],
    ['backspace', 'Backspace'],
    ['delete', 'Delete'],
    ['arrowup', 'ArrowUp'],
    ['arrowdown', 'ArrowDown'],
    ['arrowleft', 'ArrowLeft'],
    ['arrowright', 'ArrowRight'],
  ]);
  const hit = named.get(trimmed.toLowerCase());
  if (hit) return hit;
  if (Object.values(CODE_KEY_MAP).includes(trimmed)) return trimmed;
  return null;
}

/** 判断规范化主键名是否属于 F1-F12 功能键。 */
function isFunctionKey(key: string): boolean {
  return /^F([1-9]|1[0-2])$/.test(key);
}

/** 将快捷键字符串校验并标准化为存储格式（非法或单字母无修饰键返回空串）。 */
export function normalizeShortcut(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parts = trimmed
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return '';

  let mod = false;
  let ctrl = false;
  let meta = false;
  let alt = false;
  let shift = false;
  let mainKey: string | null = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'mod' || lower === 'cmdorctrl') mod = true;
    else if (lower === 'ctrl' || lower === 'control') ctrl = true;
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command') meta = true;
    else if (lower === 'alt' || lower === 'option') alt = true;
    else if (lower === 'shift') shift = true;
    else {
      const k = canonicalMainKey(part);
      if (!k) return '';
      mainKey = k;
    }
  }

  if (!mainKey) return '';
  const hasPrimaryModifier = mod || ctrl || meta || alt;
  if (!hasPrimaryModifier && !isFunctionKey(mainKey)) {
    return '';
  }

  const out: string[] = [];
  if (mod) out.push('Mod');
  if (ctrl) out.push('Ctrl');
  if (meta) out.push('Meta');
  if (alt) out.push('Alt');
  if (shift) out.push('Shift');
  out.push(mainKey);
  return out.join('+');
}

/** 将规范快捷键字符串解析为修饰键布尔标记与主键结构。 */
function parseShortcut(raw: string): ParsedShortcut | null {
  const normalized = normalizeShortcut(raw);
  if (!normalized) return null;
  const parts = normalized.split('+');
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  return {
    mod: mods.has('Mod'),
    ctrl: mods.has('Ctrl'),
    meta: mods.has('Meta'),
    alt: mods.has('Alt'),
    shift: mods.has('Shift'),
    key,
  };
}

/** 将用户录制时按下的键盘事件转换为标准快捷键字符串，并返回校验提示。 */
export function eventToShortcut(
  e: ShortcutKeyLike,
  isMac = isMacPlatform()
): { shortcut: string | null; reason?: string } {
  if (e.isComposing) return { shortcut: null };
  if (MODIFIER_KEYS.has(e.key)) return { shortcut: null };

  const key = codeToShortcutKey(e.code) ?? canonicalMainKey(e.key);
  if (!key) {
    return { shortcut: null, reason: '暂不支持该按键，请尝试字母、数字、标点或 F1-F12' };
  }

  const hasPrimaryModifier = e.metaKey || e.ctrlKey || e.altKey;
  if (!hasPrimaryModifier && !isFunctionKey(key)) {
    return {
      shortcut: null,
      reason: '请搭配 ⌘ / Ctrl / Alt 修饰键，或直接使用 F1-F12 功能键',
    };
  }

  const parts: string[] = [];
  if (isMac) {
    if (e.metaKey) parts.push('Mod');
    if (e.ctrlKey) parts.push('Ctrl');
  } else {
    if (e.ctrlKey) parts.push('Mod');
    if (e.metaKey) parts.push('Meta');
  }
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  parts.push(key);

  return { shortcut: parts.join('+') };
}

/** 判断键盘事件是否精确匹配已配置的快捷键。 */
export function matchesShortcut(
  e: ShortcutKeyLike,
  shortcut: string,
  isMac = isMacPlatform()
): boolean {
  if (e.isComposing || !shortcut.trim()) return false;
  const parsed = parseShortcut(shortcut);
  if (!parsed) return false;

  const expectMeta = parsed.meta || (isMac && parsed.mod);
  const expectCtrl = parsed.ctrl || (!isMac && parsed.mod);

  if (
    Boolean(e.metaKey) !== expectMeta ||
    Boolean(e.ctrlKey) !== expectCtrl ||
    Boolean(e.altKey) !== parsed.alt ||
    Boolean(e.shiftKey) !== parsed.shift
  ) {
    return false;
  }

  const eventKey = codeToShortcutKey(e.code) ?? canonicalMainKey(e.key);
  return eventKey !== null && eventKey.toLowerCase() === parsed.key.toLowerCase();
}

/** 按当前平台习惯将快捷键格式化为可读徽章文案（如 macOS 下展示 ⌘J）。 */
export function formatShortcutDisplay(shortcut: string, isMac = isMacPlatform()): string {
  const parsed = parseShortcut(shortcut);
  if (!parsed) return '';

  const keyLabel =
    parsed.key === 'ArrowUp'
      ? '↑'
      : parsed.key === 'ArrowDown'
        ? '↓'
        : parsed.key === 'ArrowLeft'
          ? '←'
          : parsed.key === 'ArrowRight'
            ? '→'
            : parsed.key;

  if (isMac) {
    const symbols: string[] = [];
    if (parsed.ctrl) symbols.push('⌃');
    if (parsed.alt) symbols.push('⌥');
    if (parsed.shift) symbols.push('⇧');
    if (parsed.mod || parsed.meta) symbols.push('⌘');
    symbols.push(keyLabel);
    return symbols.join('');
  }

  const labels: string[] = [];
  if (parsed.mod || parsed.ctrl) labels.push('Ctrl');
  if (parsed.meta) labels.push('Win');
  if (parsed.alt) labels.push('Alt');
  if (parsed.shift) labels.push('Shift');
  labels.push(keyLabel);
  return labels.join('+');
}
