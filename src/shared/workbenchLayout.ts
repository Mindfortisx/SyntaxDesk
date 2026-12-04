export type WorkbenchPaneId = 'vocab' | 'reader' | 'grammar' | 'notes';
export type SidePaneId = 'vocab' | 'grammar' | 'notes';
export type NotesDock = 'bottom' | 'left' | 'right';
export type ArticleWidthMode = 'comfort' | 'wide' | 'full';

export interface WorkbenchLayoutState {
  rowOrder: WorkbenchPaneId[];
  notesDock: NotesDock;
  ratios: Record<SidePaneId, number>;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  articleWidthMode: ArticleWidthMode;
}

export interface WorkbenchPreset {
  id: string;
  label: string;
  description: string;
  apply: (current: WorkbenchLayoutState) => WorkbenchLayoutState;
}

export const SPLITTER_WIDTH_PX = 4;
export const MAX_SINGLE_PANE_RATIO = 0.45;

export const MIN_PANE_WIDTH: Record<SidePaneId, number> = {
  vocab: 210,
  grammar: 240,
  notes: 250,
};

export const HARD_MIN_SIDE_WIDTH = 170;

export const PANE_LABELS: Record<WorkbenchPaneId, string> = {
  vocab: '词汇栏',
  reader: '阅读栏',
  grammar: '语法栏',
  notes: '笔记栏',
};

export const DEFAULT_WORKBENCH_LAYOUT: WorkbenchLayoutState = {
  rowOrder: ['vocab', 'reader', 'grammar'],
  notesDock: 'bottom',
  ratios: {
    vocab: 0.22,
    grammar: 0.26,
    notes: 0.28,
  },
  leftCollapsed: false,
  rightCollapsed: false,
  articleWidthMode: 'wide',
};

export const WORKBENCH_PRESETS: WorkbenchPreset[] = [
  {
    id: 'classic',
    label: '经典三栏',
    description: '左词汇 · 中阅读 · 右语法，笔记停靠底部',
    apply: (cur) => ({
      ...cur,
      rowOrder: ['vocab', 'reader', 'grammar'],
      notesDock: 'bottom',
      leftCollapsed: false,
      rightCollapsed: false,
    }),
  },
  {
    id: 'reader_left',
    label: '左文右析',
    description: '阅读主栏置左，词汇与语法并列右侧辅助研读',
    apply: (cur) => ({
      ...cur,
      rowOrder: ['reader', 'vocab', 'grammar'],
      notesDock: 'bottom',
      leftCollapsed: false,
      rightCollapsed: false,
    }),
  },
  {
    id: 'wide_four',
    label: '大屏四栏',
    description: '词汇 · 阅读 · 语法 · 笔记四栏一字排开',
    apply: (cur) => ({
      ...cur,
      rowOrder: ['vocab', 'reader', 'grammar', 'notes'],
      notesDock: 'right',
      leftCollapsed: false,
      rightCollapsed: false,
    }),
  },
  {
    id: 'focus_notes',
    label: '读记双栏',
    description: '阅读区与侧边笔记本并排，自动折叠词法栏专注写作',
    apply: (cur) => ({
      ...cur,
      rowOrder: ['vocab', 'grammar', 'reader', 'notes'],
      notesDock: 'right',
      leftCollapsed: true,
      rightCollapsed: false,
    }),
  },
];

/** 判断字符串是否为合法的工作台面板标识。 */
function isValidPaneId(v: unknown): v is WorkbenchPaneId {
  return v === 'vocab' || v === 'reader' || v === 'grammar' || v === 'notes';
}

/** 钳制侧栏宽度比例处于合理区间。 */
function clampRatio(val: unknown, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(0.12, Math.min(MAX_SINGLE_PANE_RATIO, val));
}

/** 校验并规范化外部读取的工作台布局配置，确保必备面板不缺不重且停靠一致。 */
export function normalizeLayoutState(raw: unknown): WorkbenchLayoutState {
  if (!raw || typeof raw !== 'object') {
    return {
      ...DEFAULT_WORKBENCH_LAYOUT,
      rowOrder: [...DEFAULT_WORKBENCH_LAYOUT.rowOrder],
      ratios: { ...DEFAULT_WORKBENCH_LAYOUT.ratios },
    };
  }
  const obj = raw as Partial<WorkbenchLayoutState>;
  const notesDock: NotesDock =
    obj.notesDock === 'left' || obj.notesDock === 'right' || obj.notesDock === 'bottom'
      ? obj.notesDock
      : 'bottom';

  const baseRequired: WorkbenchPaneId[] =
    notesDock === 'bottom' ? ['vocab', 'reader', 'grammar'] : ['vocab', 'reader', 'grammar', 'notes'];

  const deduped: WorkbenchPaneId[] = [];
  if (Array.isArray(obj.rowOrder)) {
    for (const item of obj.rowOrder) {
      if (isValidPaneId(item) && !deduped.includes(item)) {
        if (item === 'notes' && notesDock === 'bottom') continue;
        deduped.push(item);
      }
    }
  }
  for (const req of baseRequired) {
    if (!deduped.includes(req)) {
      if (req === 'notes' && notesDock === 'left') {
        deduped.unshift('notes');
      } else {
        deduped.push(req);
      }
    }
  }

  const rawRatios = (obj.ratios ?? {}) as Partial<Record<SidePaneId, number>>;
  const articleWidthMode: ArticleWidthMode =
    obj.articleWidthMode === 'comfort' ||
    obj.articleWidthMode === 'wide' ||
    obj.articleWidthMode === 'full'
      ? obj.articleWidthMode
      : 'wide';

  return {
    rowOrder: deduped,
    notesDock,
    ratios: {
      vocab: clampRatio(rawRatios.vocab, DEFAULT_WORKBENCH_LAYOUT.ratios.vocab),
      grammar: clampRatio(rawRatios.grammar, DEFAULT_WORKBENCH_LAYOUT.ratios.grammar),
      notes: clampRatio(rawRatios.notes, DEFAULT_WORKBENCH_LAYOUT.ratios.notes),
    },
    leftCollapsed: Boolean(obj.leftCollapsed),
    rightCollapsed: Boolean(obj.rightCollapsed),
    articleWidthMode,
  };
}

/** 按阅读栏所在位置将主行侧栏划分为左群组与右群组。 */
export function getSidePaneGroups(rowOrder: WorkbenchPaneId[]): {
  leftPanes: SidePaneId[];
  rightPanes: SidePaneId[];
} {
  const readerIdx = rowOrder.indexOf('reader');
  if (readerIdx === -1) {
    return { leftPanes: [], rightPanes: [] };
  }
  const leftPanes = rowOrder.slice(0, readerIdx).filter((id): id is SidePaneId => id !== 'reader');
  const rightPanes = rowOrder.slice(readerIdx + 1).filter((id): id is SidePaneId => id !== 'reader');
  return { leftPanes, rightPanes };
}

/** 在主行序列中将源面板移动到目标面板位置。 */
export function movePaneInOrder(
  rowOrder: WorkbenchPaneId[],
  fromId: WorkbenchPaneId,
  toId: WorkbenchPaneId
): WorkbenchPaneId[] {
  if (fromId === toId) return [...rowOrder];
  const fromIdx = rowOrder.indexOf(fromId);
  const toIdx = rowOrder.indexOf(toId);
  if (fromIdx === -1 || toIdx === -1) return [...rowOrder];
  const next = [...rowOrder];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
}

/** 按步长左移或右移指定面板在主行中的次序。 */
export function stepPaneInOrder(
  rowOrder: WorkbenchPaneId[],
  paneId: WorkbenchPaneId,
  delta: -1 | 1
): WorkbenchPaneId[] {
  const idx = rowOrder.indexOf(paneId);
  if (idx === -1) return [...rowOrder];
  const targetIdx = idx + delta;
  if (targetIdx < 0 || targetIdx >= rowOrder.length) return [...rowOrder];
  const next = [...rowOrder];
  [next[idx], next[targetIdx]] = [next[targetIdx], next[idx]];
  return next;
}

/** 切换笔记栏停靠方位并同步更新主行面板序列与停靠语义。 */
export function setNotesDockMode(
  state: WorkbenchLayoutState,
  nextDock: NotesDock
): WorkbenchLayoutState {
  if (state.notesDock === nextDock) return state;
  const withoutNotes = state.rowOrder.filter((id) => id !== 'notes');
  const readerIdx = withoutNotes.indexOf('reader');

  let nextOrder: WorkbenchPaneId[];
  if (nextDock === 'bottom') {
    nextOrder = withoutNotes;
  } else if (nextDock === 'left') {
    nextOrder = [...withoutNotes];
    nextOrder.splice(Math.max(0, readerIdx), 0, 'notes');
  } else {
    nextOrder = [...withoutNotes];
    nextOrder.splice(readerIdx === -1 ? nextOrder.length : readerIdx + 1, 0, 'notes');
  }

  const nextLeftCollapsed = nextDock === 'left' ? false : state.leftCollapsed;
  const nextRightCollapsed = nextDock === 'right' ? false : state.rightCollapsed;

  return {
    ...state,
    notesDock: nextDock,
    rowOrder: nextOrder,
    leftCollapsed: nextLeftCollapsed,
    rightCollapsed: nextRightCollapsed,
  };
}

/** 根据容器总宽度、折叠状态与比例约束计算各侧栏精确像素宽度并执行小屏保底降级。 */
export function computePanePixelWidths(params: {
  containerWidth: number;
  rowOrder: WorkbenchPaneId[];
  ratios: Record<SidePaneId, number>;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  notesOpen: boolean;
  notesDock: NotesDock;
}): {
  widths: Record<SidePaneId, number>;
  visiblePanes: WorkbenchPaneId[];
  autoCollapsedPanes: SidePaneId[];
} {
  const cw = Math.max(640, params.containerWidth || 1440);
  const { leftPanes, rightPanes } = getSidePaneGroups(params.rowOrder);
  const leftSet = new Set(leftPanes);
  const rightSet = new Set(rightPanes);

  const rawWidths: Record<SidePaneId, number> = { vocab: 0, grammar: 0, notes: 0 };
  const activeSides: SidePaneId[] = [];
  const maxSingle = Math.floor(cw * MAX_SINGLE_PANE_RATIO);

  for (const id of params.rowOrder) {
    if (id === 'reader') continue;
    if (id === 'notes' && (params.notesDock === 'bottom' || !params.notesOpen)) continue;
    if (leftSet.has(id) && params.leftCollapsed) continue;
    if (rightSet.has(id) && params.rightCollapsed) continue;

    const minW = Math.min(MIN_PANE_WIDTH[id], maxSingle);
    const targetW = Math.round(cw * params.ratios[id]);
    rawWidths[id] = Math.max(minW, Math.min(maxSingle, targetW));
    activeSides.push(id);
  }

  const minReaderWidth = cw < 1080 ? 320 : 360;
  const totalSplitters = activeSides.length * SPLITTER_WIDTH_PX;
  const budgetForSides = Math.max(0, cw - minReaderWidth - totalSplitters);

  const autoCollapsedPanes: SidePaneId[] = [];
  const sumRaw = activeSides.reduce((acc, id) => acc + rawWidths[id], 0);

  if (sumRaw > budgetForSides && activeSides.length > 0) {
    // 第一步：按比例压缩各活动侧栏，尽量保住所有面板同时不挤占阅读区最小宽度
    const scale = budgetForSides / sumRaw;
    for (const id of activeSides) {
      rawWidths[id] = Math.max(HARD_MIN_SIDE_WIDTH, Math.floor(rawWidths[id] * scale));
    }

    // 第二步：若极端窄屏下即便压至 HARD_MIN_SIDE_WIDTH 仍超出预算，从离阅读栏最远的外侧栏开始临时自动收起
    const readerIdx = params.rowOrder.indexOf('reader');
    const farFirst = [...activeSides].sort(
      (a, b) => Math.abs(params.rowOrder.indexOf(b) - readerIdx) - Math.abs(params.rowOrder.indexOf(a) - readerIdx)
    );
    let currentSum = activeSides.reduce((acc, id) => acc + rawWidths[id], 0);
    for (const candidate of farFirst) {
      const remainingBudget = Math.max(
        0,
        cw - minReaderWidth - (activeSides.length - autoCollapsedPanes.length) * SPLITTER_WIDTH_PX
      );
      if (currentSum <= remainingBudget) break;
      currentSum -= rawWidths[candidate];
      rawWidths[candidate] = 0;
      autoCollapsedPanes.push(candidate);
    }
  }

  const visiblePanes = params.rowOrder.filter((id) => {
    if (id === 'reader') return true;
    return rawWidths[id] > 0;
  });

  return {
    widths: rawWidths,
    visiblePanes,
    autoCollapsedPanes,
  };
}

/** 拖动相邻分隔条时计算更新后的侧栏宽度比例，保持同侧联动或单侧伸缩无抖动。 */
export function resizeAdjacentPanes(params: {
  leftId: WorkbenchPaneId;
  rightId: WorkbenchPaneId;
  deltaX: number;
  containerWidth: number;
  ratios: Record<SidePaneId, number>;
  startWidths: Record<SidePaneId, number>;
  visiblePanes: WorkbenchPaneId[];
}): Record<SidePaneId, number> {
  const cw = Math.max(640, params.containerWidth || 1440);
  const maxSingle = Math.floor(cw * MAX_SINGLE_PANE_RATIO);
  const minReaderWidth = cw < 1080 ? 320 : 360;
  const nextRatios = { ...params.ratios };

  const visibleSides = params.visiblePanes.filter((id): id is SidePaneId => id !== 'reader');
  const otherSidesTotal = visibleSides
    .filter((id) => id !== params.leftId && id !== params.rightId)
    .reduce((acc, id) => acc + params.startWidths[id], 0);
  const splitterTotal = Math.max(0, params.visiblePanes.length - 1) * SPLITTER_WIDTH_PX;

  if (params.rightId === 'reader' && params.leftId !== 'reader') {
    const sideId = params.leftId;
    const minW = Math.min(MIN_PANE_WIDTH[sideId], maxSingle);
    const maxForReader = Math.max(minW, cw - minReaderWidth - otherSidesTotal - splitterTotal);
    const upper = Math.min(maxSingle, maxForReader);
    const nextW = Math.max(minW, Math.min(upper, params.startWidths[sideId] + params.deltaX));
    nextRatios[sideId] = clampRatio(nextW / cw, nextRatios[sideId]);
    return nextRatios;
  }

  if (params.leftId === 'reader' && params.rightId !== 'reader') {
    const sideId = params.rightId;
    const minW = Math.min(MIN_PANE_WIDTH[sideId], maxSingle);
    const maxForReader = Math.max(minW, cw - minReaderWidth - otherSidesTotal - splitterTotal);
    const upper = Math.min(maxSingle, maxForReader);
    const nextW = Math.max(minW, Math.min(upper, params.startWidths[sideId] - params.deltaX));
    nextRatios[sideId] = clampRatio(nextW / cw, nextRatios[sideId]);
    return nextRatios;
  }

  if (params.leftId !== 'reader' && params.rightId !== 'reader') {
    const lId = params.leftId;
    const rId = params.rightId;
    const lStart = params.startWidths[lId];
    const rStart = params.startWidths[rId];
    const minL = Math.min(MIN_PANE_WIDTH[lId], maxSingle);
    const minR = Math.min(MIN_PANE_WIDTH[rId], maxSingle);
    const minDelta = Math.max(minL - lStart, rStart - maxSingle);
    const maxDelta = Math.min(maxSingle - lStart, rStart - minR);
    const clampedDelta =
      minDelta <= maxDelta ? Math.max(minDelta, Math.min(maxDelta, params.deltaX)) : 0;
    nextRatios[lId] = clampRatio((lStart + clampedDelta) / cw, nextRatios[lId]);
    nextRatios[rId] = clampRatio((rStart - clampedDelta) / cw, nextRatios[rId]);
  }

  return nextRatios;
}
