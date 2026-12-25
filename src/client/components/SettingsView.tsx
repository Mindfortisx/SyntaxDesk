import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Compass,
  Database,
  Download,
  ExternalLink,
  FolderOpen,
  HardDrive,
  History,
  Keyboard,
  Loader2,
  Lock,
  PlugZap,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Upload,
  Volume2,
  X,
} from 'lucide-react';
import {
  DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR,
  DEFAULT_SHORTCUT_TOGGLE_NOTES,
  DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR,
  DEFAULT_SHORTCUT_TOGGLE_SIDEBARS,
  eventToShortcut,
  formatShortcutDisplay,
  normalizeShortcut,
} from '../../shared/shortcuts.js';
import type {
  AnalysisMode,
  AppSettings,
  CloudTtsProvider,
  DictStats,
  EngineMode,
  HybridTtsEngine,
  LLMProvider,
  QuickTranslateMode,
  MasteredWordItem,
  OcrMode,
  StorageInfo,
  TtsDiagnoseResult,
  TtsVoiceOption,
  UpdateCheckResult,
  VocabFilterLevel,
} from '../../shared/types.js';
import { api } from '../api.js';
import {
  applyLlmPresetToForm,
  extractEndpointOrigin,
  isLocalLlmConfigured,
  LLM_PRESETS,
  sanitizeOpenAIKeyBeforeRequest,
  updateOpenAIBaseUrlInForm,
  type LlmPreset,
} from '../constants/llmPresets.js';
import { buildPreviewSettingsOverride, useSpeech } from '../hooks/useSpeech.js';

interface SettingsViewProps {
  settings: AppSettings;
  dictStats: DictStats;
  platform?: string;
  appVersion?: string;
  onSaveSettings: (partial: Partial<AppSettings>) => Promise<void>;
  onRefreshDictStats: () => Promise<void>;
  onOpenOnboarding?: () => void;
  onOpenUpdateModal?: (info: UpdateCheckResult) => void;
  onUpdateCheckCompleted?: (checkedAt: string) => void;
}

type ShortcutFieldKey =
  | 'shortcutToggleNotes'
  | 'shortcutToggleSidebars'
  | 'shortcutToggleLeftSidebar'
  | 'shortcutToggleRightSidebar';

const SHORTCUT_ITEMS: Array<{
  key: ShortcutFieldKey;
  label: string;
  desc: string;
  defaultValue: string;
}> = [
  {
    key: 'shortcutToggleNotes',
    label: '显示 / 隐藏笔记栏',
    desc: '收起时释放阅读区高度或侧栏空间，展开时自动聚焦笔记编辑框。',
    defaultValue: DEFAULT_SHORTCUT_TOGGLE_NOTES,
  },
  {
    key: 'shortcutToggleSidebars',
    label: '一键隐藏 / 显示双侧栏',
    desc: '同时将阅读栏左右两侧全部面板向各自方向收起，再次触发从两侧推入。',
    defaultValue: DEFAULT_SHORTCUT_TOGGLE_SIDEBARS,
  },
  {
    key: 'shortcutToggleLeftSidebar',
    label: '隐藏 / 显示左侧栏区',
    desc: '单独折叠或展开位于阅读栏左侧的辅助面板。',
    defaultValue: DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR,
  },
  {
    key: 'shortcutToggleRightSidebar',
    label: '隐藏 / 显示右侧栏区',
    desc: '单独折叠或展开位于阅读栏右侧的辅助面板。',
    defaultValue: DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR,
  },
];

/** 比较单个设置字段是否发生实际变更（兼容 undefined 与空串或 false 的等价默认值）。 */
function isSettingFieldDirty(nextVal: unknown, savedVal: unknown): boolean {
  if (nextVal === savedVal) return false;
  const isNextEmpty = nextVal === undefined || nextVal === '' || nextVal === false;
  const isSavedEmpty = savedVal === undefined || savedVal === '' || savedVal === false;
  if (isNextEmpty && isSavedEmpty) return false;
  return true;
}

/** 读取设置对象中指定快捷键字段的当前有效值（未配置过时回落默认值）。 */
function resolveShortcutValue(target: AppSettings, item: { key: ShortcutFieldKey; defaultValue: string }): string {
  const raw = target[item.key];
  return raw === undefined ? item.defaultValue : raw;
}

/** 格式化字节数为便于阅读的 B / KB / MB 文本。 */
function formatCacheSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/** 检测云端 OpenAI 兼容 TTS 是否在未单独填写地址的情况下误复用非 TTS 端点或跨服务商。 */
function getCloudTtsEndpointWarning(form: AppSettings): string | null {
  if ((form.cloudTtsProvider ?? 'openai') !== 'openai') return null;
  const customBase = form.cloudTtsBaseUrl.trim();
  if (customBase) {
    const customOrigin = extractEndpointOrigin(customBase);
    const llmOrigin = extractEndpointOrigin(form.openaiBaseUrl);
    if (!form.cloudTtsApiKey.trim() && customOrigin && llmOrigin && customOrigin !== llmOrigin) {
      return '已填写独立 Cloud TTS Base URL，但 API Key 留空；为防止密钥跨服务商泄露，服务端不会复用下方 LLM API Key，请填入对应的 Cloud TTS API Key。';
    }
    return null;
  }

  if (form.llmProvider === 'gemini') {
    return '提示：当前主大模型为 Gemini，未填写独立 Cloud TTS Base URL（不影响保存设置）；如需使用 OpenAI 兼容 TTS 请填入独立地址与 API Key，或切换为「Gemini 原生 TTS」。';
  }

  const base = form.openaiBaseUrl.trim().toLowerCase();
  if (isLocalLlmConfigured(form)) {
    return '检测到下方 LLM 为本机 Ollama / LM Studio，通常不支持 `/audio/speech`；请填写独立的 Cloud TTS 地址与 Key，或切换为「Gemini 原生 TTS」。';
  }
  if (base.includes('deepseek.com')) {
    return '检测到下方 LLM 为 DeepSeek，暂不提供 `/audio/speech` TTS 接口；请单独填写支持 TTS 的 Cloud TTS Base URL 与 API Key，或切换为「Gemini 原生 TTS」。';
  }
  if (base.includes('dashscope.aliyuncs.com')) {
    return '检测到下方 LLM 为通义千问 DashScope，其兼容端点不直接提供 OpenAI `/audio/speech`；请填写独立 Cloud TTS 地址与 Key，或切换为「Gemini 原生 TTS」。';
  }
  if (base.includes('siliconflow.cn')) {
    return '提示：硅基流动需要专用语音模型名（如 FunAudioLLM/...）才能调用音频接口；如遇报错请单独配置 OpenAI TTS 或切换 Gemini 原生 TTS。';
  }
  return null;
}

const DEFAULT_GEMINI_VOICES: TtsVoiceOption[] = [
  { id: 'Kore', label: 'Kore（清晰自然女声）', accent: 'US' },
  { id: 'Puck', label: 'Puck（轻快自然男声）', accent: 'US' },
  { id: 'Aoede', label: 'Aoede（温和叙事女声）', accent: 'US' },
  { id: 'Fenrir', label: 'Fenrir（沉稳低沉男声）', accent: 'US' },
];

const ANALYSIS_MODES: Array<{
  id: AnalysisMode;
  title: string;
  detail: string;
  badge: string;
}> = [
  {
    id: 'light_ondemand',
    title: '轻量默认 + 按需深度',
    detail: '打开文章即由本地词典秒出左栏核心生词（零 Token）；点击句子或划选时按需触发 AI 语法详解。',
    badge: '默认推荐',
  },
  {
    id: 'scroll_stream',
    title: '随滚随析',
    detail: '自动追踪当前屏幕正在阅读的段落，左栏随滚动切换当前屏词汇，右栏队列流式加载语法详解。',
    badge: '流畅伴读',
  },
  {
    id: 'full_preanalyze',
    title: '整页全量预分析',
    detail: '后台按段落逐段预分析全文/当前章并实时缓存（带进度条和暂停），适合集中精读前预加载。',
    badge: '全量缓存',
  },
  {
    id: 'selection_only',
    title: '纯划选 / 点击触发',
    detail: '左右栏默认保持安静，只有在鼠标划选或主动点击句子时才显示词汇与语法联动。',
    badge: '极简专注',
  },
];

/** 工作台设置页面：管理分析节奏、TTS/大模型参数、OCR 引擎、快捷键配置、软件更新与本地词库。 */
export function SettingsView({
  settings,
  dictStats,
  platform,
  appVersion = '0.1.10',
  onSaveSettings,
  onRefreshDictStats,
  onOpenOnboarding,
  onOpenUpdateModal,
  onUpdateCheckCompleted,
}: SettingsViewProps) {
  const activePlatform =
    platform || (typeof window !== 'undefined' ? window.syntaxdeskDesktop?.platform : '') || '';
  const isMacPlatform = !activePlatform || activePlatform === 'darwin';
  const isDesktop = typeof window !== 'undefined' && Boolean(window.syntaxdeskDesktop?.isElectron);
  const [form, setForm] = useState<AppSettings>(settings);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [ollamaLoading, setOllamaLoading] = useState(false);
  const [ollamaNotice, setOllamaNotice] = useState<string | null>(null);
  const [presetKeyClearedNotice, setPresetKeyClearedNotice] = useState<string | null>(null);
  const [dictLoading, setDictLoading] = useState(false);
  const [dictMsg, setDictMsg] = useState<string | null>(null);
  const [mastered, setMastered] = useState<MasteredWordItem[]>([]);
  const [edgeVoices, setEdgeVoices] = useState<TtsVoiceOption[]>([]);
  const [cloudVoices, setCloudVoices] = useState<TtsVoiceOption[]>([]);
  const [geminiVoices, setGeminiVoices] = useState<TtsVoiceOption[]>(DEFAULT_GEMINI_VOICES);
  const [macEnhancedVoices, setMacEnhancedVoices] = useState<TtsVoiceOption[]>([]);
  const [diagnosingTts, setDiagnosingTts] = useState(false);
  const [diagnoseResult, setDiagnoseResult] = useState<TtsDiagnoseResult | null>(null);
  const [diagnoseError, setDiagnoseError] = useState<string | null>(null);
  const [recordingKey, setRecordingKey] = useState<ShortcutFieldKey | null>(null);
  const [shortcutHint, setShortcutHint] = useState<string | null>(null);
  const [shortcutSaving, setShortcutSaving] = useState(false);
  const [shortcutNotice, setShortcutNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [storageInfo, setStorageInfo] = useState<StorageInfo | null>(null);
  const [targetDirInput, setTargetDirInput] = useState('');
  const [switchMode, setSwitchMode] = useState<'migrate' | 'attach'>('migrate');
  const [switchBusy, setSwitchBusy] = useState(false);
  const [exportEncrypted, setExportEncrypted] = useState(true);
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exportPassConfirm, setExportPassConfirm] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [importPassphrase, setImportPassphrase] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [storageFeedback, setStorageFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const importFileInputRef = useRef<HTMLInputElement | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateFeedback, setUpdateFeedback] = useState<{
    ok: boolean;
    text: string;
    releaseUrl?: string;
  } | null>(null);

  const lastSyncedSettingsRef = useRef<AppSettings>(settings);
  const openaiKeyOriginRef = useRef<string>(extractEndpointOrigin(settings.openaiBaseUrl));
  const recordingBoxRef = useRef<HTMLDivElement | null>(null);

  const previewSpeech = useSpeech({ settings: form, overrideForPreview: true });

  // Merge only externally changed fields so instant-saving shortcuts won't clobber other unsaved inputs
  useEffect(() => {
    const prevSynced = lastSyncedSettingsRef.current;
    setForm((prevForm) => {
      const nextForm = { ...prevForm };
      (Object.keys(settings) as Array<keyof AppSettings>).forEach((key) => {
        if (settings[key] !== prevSynced[key]) {
          (nextForm as Record<string, unknown>)[key] = settings[key];
        }
      });
      return nextForm;
    });
    if (
      settings.openaiApiKey !== prevSynced.openaiApiKey ||
      settings.openaiBaseUrl !== prevSynced.openaiBaseUrl
    ) {
      openaiKeyOriginRef.current = extractEndpointOrigin(settings.openaiBaseUrl);
    }
    lastSyncedSettingsRef.current = settings;
  }, [settings]);

  const persistShortcut = useCallback(
    async (key: ShortcutFieldKey, nextValue: string, feedbackText: string) => {
      const normalized = nextValue ? normalizeShortcut(nextValue) : '';
      if (normalized) {
        const conflictItem = SHORTCUT_ITEMS.find((item) => {
          if (item.key === key) return false;
          const existing = normalizeShortcut(resolveShortcutValue(form, item));
          return Boolean(existing) && existing === normalized;
        });
        if (conflictItem) {
          setShortcutHint(
            `快捷键 ${formatShortcutDisplay(normalized)} 已被「${conflictItem.label}」占用，请换一组按键`
          );
          return;
        }
      }

      const prevValue = form[key];
      setForm((prev) => ({ ...prev, [key]: nextValue }));
      setShortcutSaving(true);
      setShortcutNotice(null);
      setShortcutHint(null);
      try {
        await onSaveSettings({ [key]: nextValue });
        setShortcutNotice({ ok: true, text: feedbackText });
      } catch (err) {
        setForm((prev) => ({ ...prev, [key]: prevValue }));
        setShortcutNotice({
          ok: false,
          text: err instanceof Error ? err.message : '快捷键保存失败，请检查后台服务是否正常运行',
        });
      } finally {
        setShortcutSaving(false);
      }
    },
    [form, onSaveSettings]
  );

  useEffect(() => {
    if (!recordingKey) return;
    const activeItem = SHORTCUT_ITEMS.find((item) => item.key === recordingKey);
    /** 捕获并校验录制过程中的组合快捷键输入。 */
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === 'Escape') {
        setRecordingKey(null);
        setShortcutHint(null);
        return;
      }

      if ((e.key === 'Backspace' || e.key === 'Delete') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const targetKey = recordingKey;
        setRecordingKey(null);
        void persistShortcut(
          targetKey,
          '',
          `已禁用「${activeItem?.label ?? '快捷键'}」并自动保存`
        );
        return;
      }

      const { shortcut, reason } = eventToShortcut(e);
      if (shortcut) {
        const targetKey = recordingKey;
        setRecordingKey(null);
        void persistShortcut(
          targetKey,
          shortcut,
          `已将「${activeItem?.label ?? '快捷键'}」保存为 ${formatShortcutDisplay(shortcut)}，返回阅读页即可使用`
        );
      } else if (reason) {
        setShortcutHint(reason);
      }
    };

    /** 点击录制区域外部时自动取消快捷键录制态。 */
    const onPointerDown = (e: MouseEvent) => {
      if (recordingBoxRef.current && !recordingBoxRef.current.contains(e.target as Node)) {
        setRecordingKey(null);
        setShortcutHint(null);
      }
    };

    /** 窗口失焦时退出快捷键录制状态防止卡死。 */
    const onBlur = () => {
      setRecordingKey(null);
      setShortcutHint(null);
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [recordingKey, persistShortcut]);

  /** 刷新设置页下方展示的已掌握词表列表。 */
  const loadMastered = () => {
    api.listMastered().then((res) => setMastered(res.words)).catch(() => {});
  };

  /** 拉取当前数据库存放路径、加密状态与每日自动快照清单。 */
  const loadStorageInfo = useCallback(() => {
    api
      .getStorageInfo()
      .then((info) => {
        setStorageInfo(info);
        setTargetDirInput((prev) => prev || info.dataDir);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadMastered();
    loadStorageInfo();
    api
      .getTtsVoices()
      .then((res) => {
        setEdgeVoices(res.edgeVoices);
        setCloudVoices(
          res.cloudOpenAiVoices && res.cloudOpenAiVoices.length > 0
            ? res.cloudOpenAiVoices
            : res.cloudVoices
        );
        if (res.cloudGeminiVoices && res.cloudGeminiVoices.length > 0) {
          setGeminiVoices(res.cloudGeminiVoices);
        }
        setMacEnhancedVoices(res.macEnhancedVoices ?? []);
      })
      .catch(() => {});
  }, [loadStorageInfo]);

  /** 提交保存完整设置表单到本地 SQLite。 */
  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const { form: safeForm, blocked } = sanitizeOpenAIKeyBeforeRequest(form, openaiKeyOriginRef.current);
    if (blocked) {
      setForm(safeForm);
      setPresetKeyClearedNotice('检测到模型服务地址已更换，已自动清空旧服务商 API Key，请填入新密钥后再保存。');
      setSaveError('请填写与当前模型服务地址匹配的新 API Key。');
      return;
    }
    setSaving(true);
    setSaveNotice(null);
    setSaveError(null);
    try {
      await onSaveSettings(safeForm);
      openaiKeyOriginRef.current = extractEndpointOrigin(safeForm.openaiBaseUrl);
      setSaveNotice('配置已保存到本地 SQLite。');
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '保存设置失败');
    } finally {
      setSaving(false);
      loadStorageInfo();
    }
  };

  /** 使用当前表单中的模型和 API Key 测试大模型连通性（先校验密钥与服务地址归属一致）。 */
  const handleTest = async () => {
    const { form: safeForm, blocked } = sanitizeOpenAIKeyBeforeRequest(form, openaiKeyOriginRef.current);
    if (blocked) {
      setForm(safeForm);
      openaiKeyOriginRef.current = extractEndpointOrigin(safeForm.openaiBaseUrl);
      setPresetKeyClearedNotice('检测到模型服务地址已更换，为防止旧 API Key 外发已自动清空，请重新填写后再测试。');
      setTestResult({
        ok: false,
        text: '请先填写新服务商对应的 API Key 再测试连接。',
      });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testLlm(safeForm);
      setTestResult({
        ok: true,
        text: `连接成功（${res.provider} / ${res.model}）：${res.reply ?? 'OK'}`,
      });
    } catch (err) {
      setTestResult({
        ok: false,
        text: err instanceof Error ? err.message : '连接失败',
      });
    } finally {
      setTesting(false);
    }
  };

  /** 一键诊断代理探测、Edge 含特殊字符实测、Cloud TTS 配置、macOS 离线声线与缓存占用。 */
  const handleDiagnoseTts = async () => {
    setDiagnosingTts(true);
    setDiagnoseError(null);
    try {
      const res = await api.diagnoseTts(buildPreviewSettingsOverride(form));
      setDiagnoseResult(res);
      if (res.macEnhancedVoices) {
        setMacEnhancedVoices(res.macEnhancedVoices);
      }
    } catch (err) {
      setDiagnoseError(err instanceof Error ? err.message : '语音诊断失败');
    } finally {
      setDiagnosingTts(false);
    }
  };

  /** 触发后台下载并导入完整 ECDICT 考级词库。 */
  const handleInitDict = async () => {
    setDictLoading(true);
    setDictMsg(null);
    try {
      const res = await api.initDict();
      setDictMsg(
        `导入完成！本次扫描 ${res.scanned.toLocaleString()} 行，写入 ${res.inserted.toLocaleString()} 条词汇。`
      );
      await onRefreshDictStats();
    } catch (err) {
      setDictMsg(err instanceof Error ? err.message : '词典下载导入失败');
    } finally {
      setDictLoading(false);
    }
  };

  /** 撤销单词的已掌握标记，恢复其在阅读左栏的提示显示。 */
  const handleUndoMastered = async (lemma: string) => {
    await api.removeMastered(lemma);
    loadMastered();
  };

  /** 一键应用常用大模型预设，跨服务商切换时清空原密钥，并针对 Ollama 自动探测本机模型。 */
  const handleApplyPreset = async (preset: LlmPreset) => {
    const hadKey = Boolean(form.openaiApiKey.trim());
    const next = applyLlmPresetToForm(form, preset);
    setForm(next);
    if (next.llmProvider === 'openai_compat') {
      openaiKeyOriginRef.current = extractEndpointOrigin(next.openaiBaseUrl);
    }
    setTestResult(null);
    setOllamaNotice(null);
    if (hadKey && !next.openaiApiKey) {
      setPresetKeyClearedNotice(
        preset.isOllama
          ? '已切换至本机 Ollama，并自动清空原云端 API Key。'
          : `已切换至「${preset.label}」，为防旧密钥外发到新地址已自动清空 API Key，请重新填写。`
      );
    } else {
      setPresetKeyClearedNotice(null);
    }
    if (preset.isOllama) {
      await handleDetectOllama(next.openaiBaseUrl, next);
    }
  };

  /** 手动修改模型 Base URL 时检测是否切换服务商并即时隔离旧 API Key。 */
  const handleManualBaseUrlChange = (nextBaseUrl: string) => {
    const res = updateOpenAIBaseUrlInForm(form, nextBaseUrl, openaiKeyOriginRef.current);
    openaiKeyOriginRef.current = res.nextBoundOrigin;
    setForm(res.form);
    setTestResult(null);
    if (res.keyCleared) {
      setPresetKeyClearedNotice(
        '检测到模型服务地址已更换，为防止旧 API Key 发往新服务商已自动清空，请重新填写密钥。'
      );
    }
  };

  /** 探测本机运行中的 Ollama 已安装模型列表。 */
  const handleDetectOllama = async (baseUrl?: string, baseForm?: AppSettings) => {
    setOllamaLoading(true);
    setOllamaNotice(null);
    try {
      const res = await api.getOllamaModels(baseUrl ?? form.openaiBaseUrl);
      if (res.ok && res.models.length > 0) {
        setOllamaModels(res.models);
        const target = baseForm ?? form;
        setForm({ ...target, openaiModel: res.models[0] });
        setOllamaNotice(`已发现 ${res.models.length} 个本机 Ollama 模型`);
      } else {
        setOllamaModels([]);
        setOllamaNotice(res.error || '未检测到运行中的 Ollama 模型');
      }
    } catch {
      setOllamaNotice('探测 Ollama 失败，也可直接手动填写模型名');
    } finally {
      setOllamaLoading(false);
    }
  };

  /** 桌面端打开系统文件夹选择对话框填入数据库新存放路径。 */
  const handlePickDirectory = async () => {
    const picked = await window.syntaxdeskDesktop?.selectDirectory?.(storageInfo?.dataDir);
    if (picked) setTargetDirInput(picked);
  };

  /** 执行数据库目录切换并在成功后触发重启生效。 */
  const handleSwitchDirectory = async () => {
    if (!targetDirInput.trim()) {
      setStorageFeedback({ ok: false, text: '请先选择或填写目标存储目录。' });
      return;
    }
    setSwitchBusy(true);
    setStorageFeedback(null);
    try {
      const res = await api.switchStorageDir(targetDirInput.trim(), switchMode);
      setStorageFeedback({ ok: true, text: res.message });
      if (isDesktop && window.syntaxdeskDesktop?.relaunchApp) {
        window.setTimeout(() => {
          void window.syntaxdeskDesktop?.relaunchApp?.();
        }, 900);
      }
    } catch (err) {
      setStorageFeedback({
        ok: false,
        text: err instanceof Error ? err.message : '切换数据库目录失败',
      });
    } finally {
      setSwitchBusy(false);
    }
  };

  /** 导出脱敏加密 (.sdbackup) 或显式二次确认后的明文 (.db) 备份文件。 */
  const handleExportBackup = async () => {
    setStorageFeedback(null);
    if (exportEncrypted) {
      if (exportPassphrase.trim().length < 6) {
        setStorageFeedback({ ok: false, text: '加密口令不能少于 6 位，请妥善保管口令以便跨电脑导入恢复。' });
        return;
      }
      if (exportPassphrase !== exportPassConfirm) {
        setStorageFeedback({ ok: false, text: '两次输入的加密口令不一致。' });
        return;
      }
    } else {
      const confirmed = window.confirm(
        '确认导出未加密的明文 .db 备份吗？（明文备份虽已剔除 API Key，但任何拿到该文件的人都能查看文章与笔记内容，建议优先使用口令加密）'
      );
      if (!confirmed) return;
    }

    setExportBusy(true);
    try {
      if (isDesktop && window.syntaxdeskDesktop?.saveBackupFile) {
        const day = new Date().toISOString().slice(0, 10);
        const defaultName = exportEncrypted
          ? `SyntaxDesk-Backup-${day}.sdbackup`
          : `SyntaxDesk-Backup-${day}.db`;
        const savePath = await window.syntaxdeskDesktop.saveBackupFile(defaultName, exportEncrypted);
        if (!savePath) {
          setExportBusy(false);
          return;
        }
        const res = await api.exportBackupToPath({
          encrypted: exportEncrypted,
          passphrase: exportEncrypted ? exportPassphrase : undefined,
          targetPath: savePath,
        });
        setStorageFeedback({
          ok: true,
          text: `备份已保存至 ${res.filePath}（已自动剔除 API 密钥）`,
        });
      } else {
        await api.downloadBackup({
          encrypted: exportEncrypted,
          passphrase: exportEncrypted ? exportPassphrase : undefined,
        });
        setStorageFeedback({ ok: true, text: '已生成脱敏备份并触发下载。' });
      }
      setExportPassphrase('');
      setExportPassConfirm('');
    } catch (err) {
      setStorageFeedback({ ok: false, text: err instanceof Error ? err.message : '导出备份失败' });
    } finally {
      setExportBusy(false);
    }
  };

  /** 导入 .sdbackup 或 .db 备份文件恢复，导入前自动保留本地回滚快照并触发重启/刷新。 */
  const handleImportBackupDesktop = async () => {
    const filePath = await window.syntaxdeskDesktop?.selectBackupFile?.();
    if (!filePath) return;
    if (filePath.toLowerCase().endsWith('.sdbackup') && !importPassphrase.trim()) {
      setStorageFeedback({ ok: false, text: '请在下方先输入该 .sdbackup 备份的解密口令，再点击选择导入。' });
      return;
    }
    setImportBusy(true);
    setStorageFeedback(null);
    try {
      const res = await api.importBackupFromPath(filePath, importPassphrase || undefined);
      setStorageFeedback({ ok: true, text: res.message });
      setImportPassphrase('');
      if (window.syntaxdeskDesktop?.relaunchApp) {
        window.setTimeout(() => {
          void window.syntaxdeskDesktop?.relaunchApp?.();
        }, 1100);
      }
    } catch (err) {
      setStorageFeedback({ ok: false, text: err instanceof Error ? err.message : '导入备份失败' });
    } finally {
      setImportBusy(false);
    }
  };

  /** Web 端上传 .sdbackup / .db 备份文件并恢复。 */
  const handleImportBackupUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.name.toLowerCase().endsWith('.sdbackup') && !importPassphrase.trim()) {
      setStorageFeedback({ ok: false, text: '请先输入解密口令，再选择 .sdbackup 文件上传恢复。' });
      return;
    }
    setImportBusy(true);
    setStorageFeedback(null);
    try {
      const res = await api.importBackupUpload(file, importPassphrase || undefined);
      setStorageFeedback({ ok: true, text: `${res.message}（即将刷新页面加载新库）` });
      setImportPassphrase('');
      window.setTimeout(() => window.location.reload(), 1100);
    } catch (err) {
      setStorageFeedback({ ok: false, text: err instanceof Error ? err.message : '导入备份失败' });
    } finally {
      setImportBusy(false);
    }
  };

  /** 从指定的每日自动快照一键回滚数据库。 */
  const handleRestoreAuto = async (fileName: string) => {
    const ok = window.confirm(`确认将数据库回滚到自动快照 ${fileName} 吗？回滚前会自动保留当前状态备份。`);
    if (!ok) return;
    setImportBusy(true);
    setStorageFeedback(null);
    try {
      const res = await api.restoreAutoBackup(fileName);
      setStorageFeedback({ ok: true, text: res.message });
      if (isDesktop && window.syntaxdeskDesktop?.relaunchApp) {
        window.setTimeout(() => {
          void window.syntaxdeskDesktop?.relaunchApp?.();
        }, 1100);
      } else {
        window.setTimeout(() => window.location.reload(), 1100);
      }
    } catch (err) {
      setStorageFeedback({ ok: false, text: err instanceof Error ? err.message : '快照回滚失败' });
    } finally {
      setImportBusy(false);
    }
  };

  const isLocalModel = isLocalLlmConfigured(form);
  const cloudTtsWarning = getCloudTtsEndpointWarning(form);
  const activeCloudProvider: CloudTtsProvider = form.cloudTtsProvider ?? 'openai';
  const hasUnsavedChanges = (Object.keys(form) as Array<keyof AppSettings>).some((key) =>
    isSettingFieldDirty(form[key], settings[key])
  );

  /** 放弃未保存的表单修改并还原为当前已落盘的设置快照。 */
  const handleDiscardUnsaved = () => {
    setForm(settings);
    openaiKeyOriginRef.current = extractEndpointOrigin(settings.openaiBaseUrl);
    setSaveError(null);
    setSaveNotice(null);
    setPresetKeyClearedNotice(null);
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6 px-6 py-8">
      <div>
        <h2 className="text-xl font-bold text-stone-900">工作台设置</h2>
        <p className="mt-1 text-xs text-stone-500">
          所有 API Key、阅读模式、OCR 与语音偏好均保存在本机数据目录（`syntaxdesk.db`）中。
        </p>
      </div>

      <form onSubmit={handleSave} className="space-y-6">
        {/* 1. Analysis Mode */}
        <section className="rounded-2xl border border-stone-200 bg-white p-6">
          <h3 className="mb-3 text-sm font-semibold text-stone-900">1. 分析节奏模式</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            {ANALYSIS_MODES.map((m) => (
              <label
                key={m.id}
                className={`flex cursor-pointer flex-col justify-between rounded-xl border p-3.5 transition ${
                  form.analysisMode === m.id
                    ? 'border-amber-500 bg-amber-50/50'
                    : 'border-stone-200 hover:border-stone-300'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="analysisMode"
                      checked={form.analysisMode === m.id}
                      onChange={() => setForm({ ...form, analysisMode: m.id })}
                    />
                    <span className="text-sm font-semibold text-stone-900">{m.title}</span>
                  </div>
                  <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-medium text-stone-600">
                    {m.badge}
                  </span>
                </div>
                <p className="mt-2 text-xs leading-relaxed text-stone-600">{m.detail}</p>
              </label>
            ))}
          </div>

          <div className="mt-5 border-t border-stone-100 pt-4">
            <h4 className="mb-1 text-xs font-semibold text-stone-800">
              选中即时翻译网络策略（隐私控制）
            </h4>
            <p className="mb-2.5 text-[11px] text-stone-500">
              控制点击或划选正文时右侧快捷卡片的行为；若阅读公司内部或保密文档，建议保持「仅本地阅读」。
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              {(
                [
                  {
                    id: 'local_only' as QuickTranslateMode,
                    title: '仅本地阅读（默认）',
                    badge: '零原文外发',
                    detail:
                      '点句或划词仅查询本机词典和已保存缓存，绝不把原文发送给第三方免费翻译服务。',
                  },
                  {
                    id: 'online_free' as QuickTranslateMode,
                    title: '允许联网免费翻译',
                    badge: '公共接口',
                    detail:
                      '未命中本地缓存时，将选中英文发送给 MyMemory / Google 免费翻译接口获取整句中文。',
                  },
                ] as const
              ).map((opt) => {
                const selected = (form.quickTranslateMode ?? 'local_only') === opt.id;
                return (
                  <label
                    key={opt.id}
                    className={`flex cursor-pointer flex-col justify-between rounded-xl border p-3.5 transition ${
                      selected
                        ? 'border-amber-500 bg-amber-50/50'
                        : 'border-stone-200 hover:border-stone-300'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <input
                          type="radio"
                          name="quickTranslateMode"
                          checked={selected}
                          onChange={() => setForm({ ...form, quickTranslateMode: opt.id })}
                        />
                        <span className="text-xs font-semibold text-stone-900">{opt.title}</span>
                      </div>
                      <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-medium text-stone-600">
                        {opt.badge}
                      </span>
                    </div>
                    <p className="mt-2 text-[11px] leading-relaxed text-stone-600">{opt.detail}</p>
                  </label>
                );
              })}
            </div>
          </div>
        </section>

        {/* 2. Engine Mode & TTS */}
        <section className="rounded-2xl border border-stone-200 bg-white p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-stone-900">2. AI 与语音引擎模式</h3>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  previewSpeech.speakSingleText(
                    'Deep reading reshapes analytical thinking and builds lasting intuition.'
                  )
                }
                className="flex items-center gap-1.5 rounded-lg border border-stone-300 px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
              >
                {previewSpeech.isLoadingAudio ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-700" />
                ) : (
                  <Volume2 className="h-3.5 w-3.5 text-amber-700" />
                )}
                试听当前语音（{previewSpeech.activeEngineLabel}）
              </button>
              <button
                type="button"
                disabled={diagnosingTts}
                onClick={() => void handleDiagnoseTts()}
                className="flex items-center gap-1.5 rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800 disabled:opacity-60"
              >
                {diagnosingTts ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Activity className="h-3.5 w-3.5" />
                )}
                {diagnosingTts ? '诊断中...' : '一键诊断语音引擎'}
              </button>
            </div>
          </div>

          <p className="text-[11px] text-stone-500">
            {form.engineMode === 'cloud_hq'
              ? '已选择「全云端高质量模式」'
              : '已选择「混合省钱模式」'}
            {hasUnsavedChanges
              ? '（尚未保存，请点击下方「立即保存设置」或吸底悬浮保存条）'
              : '（当前已与本地配置同步）'}
          </p>

          {hasUnsavedChanges && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/90 px-3 py-2 text-xs text-amber-950">
              <span>检测到语音或引擎模式有未保存修改，保存后立即在阅读页生效。</span>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-700 px-3 py-1 text-[11px] font-medium text-white hover:bg-amber-800 disabled:opacity-60"
              >
                <Save className="h-3 w-3" />
                {saving ? '保存中...' : '立即保存设置'}
              </button>
            </div>
          )}

          {previewSpeech.lastFallbackReason && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950">
              <span className="flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-700" />
                {previewSpeech.lastFallbackReason}
              </span>
              <button
                type="button"
                onClick={previewSpeech.retryNeural}
                className="rounded-md bg-amber-700 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-amber-800"
              >
                重试高清语音
              </button>
            </div>
          )}

          {diagnoseError && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {diagnoseError}
            </div>
          )}

          {diagnoseResult && (
            <div className="space-y-2.5 rounded-xl border border-stone-200 bg-stone-50/80 p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-stone-900">
                  语音链路诊断报告（{new Date(diagnoseResult.checkedAt).toLocaleTimeString('zh-CN')}）
                </span>
                <span className="text-[11px] text-stone-500">
                  本地缓存：{diagnoseResult.cache.fileCount} 个文件（{formatCacheSize(diagnoseResult.cache.totalBytes)}）
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2 rounded-lg bg-white px-2.5 py-1.5 text-[11px] text-stone-700 ring-1 ring-stone-200/80">
                <span className="font-medium text-stone-900">系统代理：</span>
                {diagnoseResult.proxy.enabled ? (
                  <span className="text-emerald-700">
                    已探测到 {diagnoseResult.proxy.source} · {diagnoseResult.proxy.maskedUrl || diagnoseResult.proxy.endpoint}
                  </span>
                ) : (
                  <span className="text-stone-500">未检测到系统代理（直连模式）</span>
                )}
              </div>

              {diagnoseResult.cloudConfigWarning && (
                <div className="flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                  <span>{diagnoseResult.cloudConfigWarning}</span>
                </div>
              )}

              <div className="grid gap-2 sm:grid-cols-2">
                {diagnoseResult.checks.map((chk) => (
                  <div
                    key={chk.engine}
                    className="rounded-lg bg-white p-2.5 ring-1 ring-stone-200/80"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-stone-900">{chk.label}</span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          chk.status === 'ok'
                            ? 'bg-emerald-50 text-emerald-700'
                            : chk.status === 'warn'
                              ? 'bg-amber-50 text-amber-800'
                              : chk.status === 'error'
                                ? 'bg-rose-50 text-rose-700'
                                : 'bg-stone-100 text-stone-500'
                        }`}
                      >
                        {chk.status === 'ok'
                          ? `正常${chk.latencyMs ? ` · ${chk.latencyMs}ms` : ''}`
                          : chk.status === 'warn'
                            ? '警告'
                            : chk.status === 'error'
                              ? '异常'
                              : '不可用'}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-stone-600">{chk.message}</p>
                    {chk.hint && (
                      <p className="mt-0.5 text-[10px] leading-relaxed text-stone-500">{chk.hint}</p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            {[
              {
                id: 'hybrid_saving' as EngineMode,
                title: '混合省钱模式（默认）',
                desc: '音标与基础词义走本地词典（免费秒出），仅在深度语法解析时调大模型且强制缓存；语音优先免费 Edge 神经语音，异常自动回落 macOS 高清离线或浏览器优选声线。',
              },
              {
                id: 'cloud_hq' as EngineMode,
                title: '全云端高质量模式',
                desc: '语境词汇与语法拆解由大模型输出，语音朗读支持 OpenAI 兼容 TTS 或 Gemini 原生 TTS（带本地音频缓存防重复计费）。',
              },
            ].map((eng) => (
              <label
                key={eng.id}
                className={`cursor-pointer rounded-xl border p-3.5 transition ${
                  form.engineMode === eng.id
                    ? 'border-amber-500 bg-amber-50/50'
                    : 'border-stone-200 hover:border-stone-300'
                }`}
              >
                <div className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="engineMode"
                    checked={form.engineMode === eng.id}
                    onChange={() => setForm({ ...form, engineMode: eng.id })}
                  />
                  <span className="text-sm font-semibold text-stone-900">{eng.title}</span>
                </div>
                <p className="mt-2 text-xs leading-relaxed text-stone-600">{eng.desc}</p>
              </label>
            ))}
          </div>

          {form.engineMode === 'hybrid_saving' ? (
            <div className="space-y-3 rounded-xl bg-stone-50 p-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-stone-700">
                    混合模式语音引擎
                  </label>
                  <select
                    value={form.hybridTtsEngine}
                    onChange={(e) =>
                      setForm({ ...form, hybridTtsEngine: e.target.value as HybridTtsEngine })
                    }
                    className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-xs outline-none focus:border-amber-500"
                  >
                    <option value="edge">Edge 神经语音（免费自然 · 带本地缓存）</option>
                    <option value="browser">浏览器离线语音（完全离线 · 零网络依赖）</option>
                  </select>
                </div>
                {form.hybridTtsEngine === 'edge' && (
                  <div>
                    <label className="mb-1 block text-xs font-medium text-stone-700">
                      Edge 英文主播音色
                    </label>
                    <select
                      value={form.edgeTtsVoice}
                      onChange={(e) => setForm({ ...form, edgeTtsVoice: e.target.value })}
                      className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-xs outline-none focus:border-amber-500"
                    >
                      {(edgeVoices.length > 0
                        ? edgeVoices
                        : [{ id: form.edgeTtsVoice || 'en-US-AriaNeural', label: form.edgeTtsVoice || 'en-US-AriaNeural' }]
                      ).map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              {form.hybridTtsEngine === 'edge' && (
                <div className="space-y-2.5">
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs text-stone-700">
                    <input
                      type="checkbox"
                      checked={Boolean(form.ttsFallbackToCloud)}
                      onChange={(e) =>
                        setForm({ ...form, ttsFallbackToCloud: e.target.checked })
                      }
                      className="mt-0.5"
                    />
                    <span>
                      Edge 语音异常时允许回落已配置的云端高清 TTS（可能产生少量 API 费用，默认关闭）
                    </span>
                  </label>

                  {Boolean(form.ttsFallbackToCloud) && (
                    <div className="space-y-2 rounded-lg border border-stone-200 bg-white px-3 py-2.5">
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-[11px] font-medium text-stone-700">
                            回落云端通道
                          </label>
                          <select
                            aria-label="回落云端通道"
                            value={activeCloudProvider}
                            onChange={(e) =>
                              setForm({
                                ...form,
                                cloudTtsProvider: e.target.value as CloudTtsProvider,
                              })
                            }
                            className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                          >
                            <option value="gemini">
                              Gemini 原生 TTS（gemini-3.8-flash-lite-tts）
                            </option>
                            <option value="openai">OpenAI 兼容 TTS</option>
                          </select>
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] font-medium text-stone-700">
                            {activeCloudProvider === 'gemini'
                              ? '回落 Gemini 音色'
                              : '回落 OpenAI 音色'}
                          </label>
                          {activeCloudProvider === 'gemini' ? (
                            <select
                              aria-label="回落 Gemini 音色"
                              value={form.geminiTtsVoice || 'Kore'}
                              onChange={(e) =>
                                setForm({ ...form, geminiTtsVoice: e.target.value })
                              }
                              className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                            >
                              {geminiVoices.map((v) => (
                                <option key={v.id} value={v.id}>
                                  {v.label}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <select
                              aria-label="回落 OpenAI 音色"
                              value={form.cloudTtsVoice}
                              onChange={(e) =>
                                setForm({ ...form, cloudTtsVoice: e.target.value })
                              }
                              className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                            >
                              {(cloudVoices.length > 0
                                ? cloudVoices
                                : [
                                    {
                                      id: form.cloudTtsVoice || 'alloy',
                                      label: form.cloudTtsVoice || 'alloy',
                                    },
                                  ]
                              ).map((v) => (
                                <option key={v.id} value={v.id}>
                                  {v.label}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>
                      </div>
                      {activeCloudProvider === 'gemini' && !form.geminiApiKey.trim() && (
                        <p className="text-[11px] text-amber-800">
                          尚未填写 Gemini API Key，可在下方「3. 大模型接口配置 → Google Gemini」配置（未配置时将自动跳过或尝试另一可用云端通道）。
                        </p>
                      )}
                      {activeCloudProvider === 'openai' && cloudTtsWarning && (
                        <p className="text-[11px] leading-relaxed text-amber-800">
                          {cloudTtsWarning}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3 rounded-xl bg-stone-50 p-4">
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    { id: 'openai' as CloudTtsProvider, label: 'OpenAI 兼容 TTS' },
                    { id: 'gemini' as CloudTtsProvider, label: 'Gemini 原生 TTS（复用 Gemini Key）' },
                  ] as const
                ).map((ch) => (
                  <button
                    key={ch.id}
                    type="button"
                    onClick={() => setForm({ ...form, cloudTtsProvider: ch.id })}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                      activeCloudProvider === ch.id
                        ? 'border-stone-900 bg-stone-900 text-white'
                        : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-100'
                    }`}
                  >
                    {ch.label}
                  </button>
                ))}
              </div>

              {activeCloudProvider === 'openai' ? (
                <div className="space-y-3">
                  {cloudTtsWarning && (
                    <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-950">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                      <span>{cloudTtsWarning}</span>
                    </div>
                  )}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-xs font-medium text-stone-700">
                        Cloud TTS Base URL（留空仅在下方同源时复用）
                      </label>
                      <input
                        type="text"
                        value={form.cloudTtsBaseUrl}
                        onChange={(e) => setForm({ ...form, cloudTtsBaseUrl: e.target.value })}
                        placeholder="https://api.openai.com/v1"
                        className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-xs outline-none focus:border-amber-500"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-stone-700">
                        Cloud TTS API Key（独立地址须填对应 Key）
                      </label>
                      <input
                        type="password"
                        value={form.cloudTtsApiKey}
                        onChange={(e) => setForm({ ...form, cloudTtsApiKey: e.target.value })}
                        placeholder="sk-..."
                        className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-xs outline-none focus:border-amber-500"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-stone-700">TTS 模型</label>
                      <input
                        type="text"
                        value={form.cloudTtsModel}
                        onChange={(e) => setForm({ ...form, cloudTtsModel: e.target.value })}
                        placeholder="tts-1"
                        className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-xs outline-none focus:border-amber-500"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-stone-700">TTS 音色</label>
                      <select
                        value={form.cloudTtsVoice}
                        onChange={(e) => setForm({ ...form, cloudTtsVoice: e.target.value })}
                        className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-xs outline-none focus:border-amber-500"
                      >
                        {cloudVoices.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5">
                  <div
                    className={`rounded-lg px-3 py-2 text-[11px] ${
                      form.geminiApiKey.trim()
                        ? 'bg-emerald-50 text-emerald-800'
                        : 'bg-amber-50 text-amber-900'
                    }`}
                  >
                    {form.geminiApiKey.trim()
                      ? '已检测到下方 Gemini API Key，将直接复用 gemini-3.8-flash-lite-tts 进行原生 TTS 合成并本地 WAV 缓存。'
                      : '尚未配置 Gemini API Key，请在下方「3. 大模型接口配置 → Google Gemini 原生接口」填写后再试听或使用（模型：gemini-3.8-flash-lite-tts）。'}
                  </div>
                  <div className="sm:max-w-xs">
                    <label className="mb-1 block text-xs font-medium text-stone-700">
                      Gemini 英文人声
                    </label>
                    <select
                      value={form.geminiTtsVoice || 'Kore'}
                      onChange={(e) => setForm({ ...form, geminiTtsVoice: e.target.value })}
                      className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-xs outline-none focus:border-amber-500"
                    >
                      {geminiVoices.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* L3 macOS 高清离线人声状态与挑选 */}
          <div className="rounded-xl border border-stone-200 bg-stone-50/60 p-3.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-stone-800">
                本机 L3 离线高清人声（macOS Enhanced / Premium）
              </span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  macEnhancedVoices.length > 0
                    ? 'bg-emerald-50 text-emerald-700'
                    : 'bg-stone-200/70 text-stone-600'
                }`}
              >
                {macEnhancedVoices.length > 0
                  ? `已检测到 ${macEnhancedVoices.length} 个高清离线声线`
                  : isMacPlatform
                    ? '未检测到增强离线声线'
                    : '仅 macOS 可用'}
              </span>
            </div>
            {macEnhancedVoices.length > 0 ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <label className="text-[11px] text-stone-600">离线兜底优选：</label>
                <select
                  value={form.macTtsVoice || ''}
                  onChange={(e) => setForm({ ...form, macTtsVoice: e.target.value })}
                  className="rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-[11px] outline-none focus:border-amber-500"
                >
                  <option value="">自动优选最高清晰度声线</option>
                  {macEnhancedVoices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </div>
            ) : isMacPlatform ? (
              <p className="mt-1.5 text-[11px] leading-relaxed text-stone-500">
                可在「系统设置 → 辅助功能 → 朗读内容 → 系统声音 → 管理声音 → 英语（美国/英国）」下载
                Enhanced / Premium 高清人声，断网或 Edge 波动时自动接管。
              </p>
            ) : (
              <p className="mt-1.5 text-[11px] text-stone-500">
                当前平台将跳过 macOS 离线引擎，在网络语音异常时直接回落至浏览器优选声线。
              </p>
            )}
          </div>
        </section>

        {/* 3. LLM Config */}
        <section className="rounded-2xl border border-stone-200 bg-white p-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-stone-900">3. 大模型接口配置</h3>
              <p className="text-xs text-stone-500">
                支持 OpenAI 兼容接口（DeepSeek / OpenAI / 通义 / 硅基流动等）与 Google Gemini
              </p>
            </div>
            <button
              type="button"
              disabled={testing}
              onClick={handleTest}
              className="flex items-center gap-1.5 rounded-lg border border-stone-300 px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-60"
            >
              {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PlugZap className="h-3.5 w-3.5" />}
              测试连通性
            </button>
          </div>

          <div className="mb-3 flex flex-wrap gap-1.5">
            {LLM_PRESETS.map((preset) => {
              const matched =
                preset.provider === form.llmProvider &&
                (preset.provider === 'gemini' || form.openaiBaseUrl.trim() === preset.baseUrl);
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => void handleApplyPreset(preset)}
                  title={preset.hint}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                    matched
                      ? 'border-amber-500 bg-amber-50 text-amber-900'
                      : 'border-stone-200 bg-stone-50 text-stone-700 hover:border-stone-400'
                  }`}
                >
                  <span>{preset.label}</span>
                  <span className="text-[10px] opacity-70">· {preset.badge}</span>
                </button>
              );
            })}
          </div>

          <div className="mb-4 flex gap-2">
            {[
              { id: 'openai_compat' as LLMProvider, label: 'OpenAI 兼容接口' },
              { id: 'gemini' as LLMProvider, label: 'Google Gemini 原生接口' },
            ].map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setForm({ ...form, llmProvider: p.id })}
                className={`rounded-xl border px-3.5 py-2 text-xs font-medium transition ${
                  form.llmProvider === p.id
                    ? 'border-stone-900 bg-stone-900 text-white'
                    : 'border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          {form.llmProvider === 'openai_compat' ? (
            <div className="space-y-2">
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs font-medium text-stone-700">Base URL</label>
                  <input
                    type="text"
                    value={form.openaiBaseUrl}
                    onChange={(e) => handleManualBaseUrlChange(e.target.value)}
                    placeholder="https://api.deepseek.com/v1"
                    className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs outline-none focus:border-amber-500"
                  />
                </div>
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label className="text-xs font-medium text-stone-700">Model 名称</label>
                    <button
                      type="button"
                      onClick={() => void handleDetectOllama()}
                      disabled={ollamaLoading}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 hover:underline"
                    >
                      <RefreshCw className={`h-3 w-3 ${ollamaLoading ? 'animate-spin' : ''}`} />
                      探测本机 Ollama
                    </button>
                  </div>
                  {ollamaModels.length > 0 && isLocalModel ? (
                    <select
                      value={form.openaiModel}
                      onChange={(e) => setForm({ ...form, openaiModel: e.target.value })}
                      className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-xs outline-none focus:border-amber-500"
                    >
                      {ollamaModels.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={form.openaiModel}
                      onChange={(e) => setForm({ ...form, openaiModel: e.target.value })}
                      placeholder={isLocalModel ? 'qwen2.5:7b' : 'deepseek-chat'}
                      className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs outline-none focus:border-amber-500"
                    />
                  )}
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-stone-700">
                    API Key {isLocalModel && <span className="text-emerald-700">（本机模型免填）</span>}
                  </label>
                  <input
                    type="password"
                    value={form.openaiApiKey}
                    onChange={(e) => {
                      openaiKeyOriginRef.current = extractEndpointOrigin(form.openaiBaseUrl);
                      setPresetKeyClearedNotice(null);
                      setForm({ ...form, openaiApiKey: e.target.value });
                    }}
                    placeholder={isLocalModel ? '本机大模型可留空' : 'sk-...'}
                    className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs outline-none focus:border-amber-500"
                  />
                </div>
              </div>
              {presetKeyClearedNotice && (
                <p className="text-[11px] font-medium text-amber-800">{presetKeyClearedNotice}</p>
              )}
              {ollamaNotice && <p className="text-[11px] text-amber-800">{ollamaNotice}</p>}
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-stone-700">Gemini Model</label>
                <input
                  type="text"
                  value={form.geminiModel}
                  onChange={(e) => setForm({ ...form, geminiModel: e.target.value })}
                  placeholder="gemini-2.5-flash"
                  className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs outline-none focus:border-amber-500"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-stone-700">
                  Gemini API Key
                </label>
                <input
                  type="password"
                  value={form.geminiApiKey}
                  onChange={(e) => setForm({ ...form, geminiApiKey: e.target.value })}
                  placeholder="AIza..."
                  className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs outline-none focus:border-amber-500"
                />
              </div>
            </div>
          )}

          {testResult && (
            <div
              className={`mt-3 rounded-xl px-3 py-2 text-xs ${
                testResult.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-rose-50 text-rose-700'
              }`}
            >
              {testResult.text}
            </div>
          )}
        </section>

        {/* 4. Default Vocab Filter & Scanned PDF OCR */}
        <section className="grid gap-4 rounded-2xl border border-stone-200 bg-white p-6 sm:grid-cols-2">
          <div>
            <h3 className="mb-2 text-sm font-semibold text-stone-900">4. 默认词汇过滤门槛</h3>
            <select
              value={form.defaultVocabFilter}
              onChange={(e) =>
                setForm({ ...form, defaultVocabFilter: e.target.value as VocabFilterLevel })
              }
              className="w-full rounded-xl border border-stone-300 px-3 py-2 text-sm outline-none focus:border-amber-500"
            >
              <option value="all">显示全部单词</option>
              <option value="hide_basic">隐藏超基础功能词（默认）</option>
              <option value="hide_zk">隐藏初中以下词汇</option>
              <option value="hide_gk">隐藏高中以下词汇</option>
              <option value="hide_cet4">隐藏四级以下词汇</option>
              <option value="hide_cet6">仅保留考研/雅思/高难词</option>
            </select>
          </div>

          <div>
            <h3 className="mb-2 text-sm font-semibold text-stone-900">5. 扫描版 PDF OCR 引擎</h3>
            <select
              value={form.ocrMode}
              onChange={(e) => setForm({ ...form, ocrMode: e.target.value as OcrMode })}
              className="w-full rounded-xl border border-stone-300 px-3 py-2 text-sm outline-none focus:border-amber-500"
            >
              <option value="mac_vision" disabled={!isMacPlatform}>
                {isMacPlatform
                  ? 'macOS 原生 Vision 离线 OCR（免费 · 高精度 · 推荐）'
                  : 'macOS 原生 Vision 离线 OCR（仅 macOS 可用）'}
              </option>
              <option value="cloud_vlm">云端多模态模型 OCR（适合复杂双栏/公式论文，消耗 Token）</option>
            </select>
            {!isMacPlatform && (
              <p className="mt-1.5 text-xs text-stone-500">
                Windows / Linux 扫描版 PDF 请选择「云端多模态模型 OCR」，并确保系统已安装 Poppler（
                <code>pdftoppm</code>）；文本型 PDF、DOCX、EPUB 与原网页伴读免安装直接使用。
              </p>
            )}
          </div>
        </section>

        {/* 6. Keyboard Shortcuts */}
        <section className="rounded-2xl border border-stone-200 bg-white p-6 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-stone-900">
                <Keyboard className="h-4 w-4 text-amber-700" />
                6. 快捷键配置
              </h3>
              <p className="mt-1 text-xs text-stone-500">
                点击录制按钮后直接按下目标组合键即可修改（支持 ⌘ / Ctrl / Alt / Shift 组合或 F1-F12）；录制、清除或恢复默认后立即自动保存并在纯净阅读与桌面原网页伴读中生效。
              </p>
            </div>
          </div>

          <div ref={recordingBoxRef} className="space-y-2.5">
            {SHORTCUT_ITEMS.map((item) => {
              const currentValue = resolveShortcutValue(form, item);
              const isRecording = recordingKey === item.key;
              return (
                <div
                  key={item.key}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-stone-200 bg-stone-50/70 p-3.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold text-stone-900">{item.label}</div>
                    <div className="mt-0.5 text-[11px] text-stone-500">{item.desc}</div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={shortcutSaving}
                      onClick={() => {
                        setShortcutHint(null);
                        setShortcutNotice(null);
                        setRecordingKey((prev) => (prev === item.key ? null : item.key));
                      }}
                      className={`min-w-[148px] rounded-xl border px-3 py-1.5 text-xs font-semibold transition disabled:opacity-60 ${
                        isRecording
                          ? 'border-amber-500 bg-amber-50 text-amber-900 ring-2 ring-amber-200'
                          : 'border-stone-300 bg-white text-stone-800 hover:border-amber-400 hover:bg-amber-50/30'
                      }`}
                    >
                      {isRecording ? (
                        '请按下新快捷键… (Esc 取消)'
                      ) : currentValue ? (
                        <span className="inline-flex items-center gap-1.5">
                          <span>当前：</span>
                          <kbd className="rounded bg-stone-100 px-1.5 py-0.5 font-sans text-[11px] text-stone-900 ring-1 ring-stone-200">
                            {formatShortcutDisplay(currentValue)}
                          </kbd>
                        </span>
                      ) : (
                        <span className="text-stone-400">已禁用（点击录制）</span>
                      )}
                    </button>

                    <button
                      type="button"
                      disabled={shortcutSaving}
                      onClick={() => {
                        setRecordingKey(null);
                        void persistShortcut(item.key, '', `已禁用「${item.label}」并自动保存`);
                      }}
                      title="清空并禁用此快捷键"
                      className="inline-flex items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs text-stone-600 hover:bg-stone-100 disabled:opacity-60"
                    >
                      <X className="h-3.5 w-3.5" />
                      清除
                    </button>

                    <button
                      type="button"
                      disabled={shortcutSaving}
                      onClick={() => {
                        setRecordingKey(null);
                        void persistShortcut(
                          item.key,
                          item.defaultValue,
                          `已恢复「${item.label}」为默认快捷键 ${formatShortcutDisplay(item.defaultValue)} 并保存`
                        );
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs text-stone-700 hover:bg-stone-100 disabled:opacity-60"
                    >
                      <RotateCcw className="h-3 w-3" />
                      恢复默认 ({formatShortcutDisplay(item.defaultValue)})
                    </button>
                  </div>
                </div>
              );
            })}

            {shortcutHint && (
              <p className="mt-1 text-[11px] font-medium text-amber-800">{shortcutHint}</p>
            )}
            {shortcutNotice && (
              <p
                className={`mt-1 flex items-center gap-1 text-[11px] font-medium ${
                  shortcutNotice.ok ? 'text-emerald-700' : 'text-rose-600'
                }`}
              >
                {shortcutNotice.ok && <CheckCircle2 className="h-3.5 w-3.5" />}
                {shortcutNotice.text}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-stone-500">
            <span>其他内置快捷键：</span>
            <span>
              复习中心闪卡 <kbd className="rounded bg-stone-100 px-1.5 py-0.5 ring-1 ring-stone-200">Space</kbd> 翻面，
              <kbd className="ml-1 rounded bg-stone-100 px-1.5 py-0.5 ring-1 ring-stone-200">1</kbd>–
              <kbd className="rounded bg-stone-100 px-1.5 py-0.5 ring-1 ring-stone-200">4</kbd> 评分
            </span>
          </div>
        </section>

        <div className="sticky bottom-4 z-20 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-stone-200/90 bg-white/95 px-4 py-3 shadow-lg backdrop-blur-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5 text-xs">
            <button
              type="submit"
              disabled={saving}
              className={`flex items-center gap-2 rounded-xl px-5 py-2 text-sm font-medium text-white disabled:opacity-60 ${
                hasUnsavedChanges
                  ? 'bg-amber-700 hover:bg-amber-800'
                  : 'bg-stone-900 hover:bg-stone-800'
              }`}
            >
              <Save className="h-4 w-4" />
              {saving ? '保存中...' : '保存全部设置'}
            </button>
            {hasUnsavedChanges && (
              <>
                <span className="font-medium text-amber-800">有未保存的更改</span>
                <button
                  type="button"
                  onClick={handleDiscardUnsaved}
                  className="rounded-lg border border-stone-200 px-2.5 py-1 text-[11px] text-stone-600 hover:bg-stone-100"
                >
                  放弃更改
                </button>
              </>
            )}
            {saveNotice && !hasUnsavedChanges && (
              <span className="flex items-center gap-1 font-medium text-emerald-700">
                <CheckCircle2 className="h-4 w-4" />
                {saveNotice}
              </span>
            )}
            {saveError && (
              <span role="alert" className="font-medium text-rose-600">
                {saveError}
              </span>
            )}
          </div>
        </div>
      </form>

      {/* Local Dictionary Status */}
      <section className="rounded-2xl border border-stone-200 bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-100 text-amber-800">
              <Database className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-stone-900">本地离线英汉考级词典</h3>
              <p className="text-xs text-stone-500">
                当前词库：{dictStats.totalCount.toLocaleString()} 条词条（含考级标签{' '}
                {dictStats.taggedCount.toLocaleString()} 条 · 来源{' '}
                {dictStats.source === 'ecdict' ? 'ECDICT 完整核心库' : '内置种子词库'}）
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={dictLoading}
            onClick={handleInitDict}
            className="flex items-center gap-1.5 rounded-xl border border-stone-300 px-3.5 py-2 text-xs font-medium text-stone-800 hover:bg-stone-100 disabled:opacity-60"
          >
            {dictLoading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {dictLoading ? '正在下载导入（约 15-30 秒）...' : '联网更新/导入 ECDICT 词库'}
          </button>
        </div>
        {dictMsg && <p className="mt-3 text-xs text-emerald-700">{dictMsg}</p>}
      </section>

      {/* 7. Database Storage Location & Encrypted Backup / Recovery */}
      <section className="space-y-5 rounded-2xl border border-stone-200 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-stone-900 text-amber-400">
              <HardDrive className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-stone-900">7. 数据库存储地址与安全备份</h3>
              <p className="text-xs text-stone-500">
                全量数据存本机 SQLite（暂未接入云同步）；支持更换路径、口令加密导出导入与每日自动快照回滚
              </p>
            </div>
          </div>

          {storageInfo && (() => {
            const secretBroken =
              storageInfo.secretStorage.keyEncryptFailed ||
              (storageInfo.secretStorage.available &&
                storageInfo.secretStorage.hasPlaintextSecrets);
            return (
              <span
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium ${
                  secretBroken
                    ? 'bg-rose-50 text-rose-800'
                    : storageInfo.secretStorage.available
                      ? 'bg-emerald-50 text-emerald-800'
                      : 'bg-amber-50 text-amber-800'
                }`}
              >
                {secretBroken ? (
                  <>
                    <ShieldAlert className="h-3.5 w-3.5" />
                    密钥加密异常（存在未加密明文）
                  </>
                ) : storageInfo.secretStorage.available ? (
                  <>
                    <ShieldCheck className="h-3.5 w-3.5" />
                    密钥已受系统钥匙串加密保护
                  </>
                ) : (
                  <>
                    <Lock className="h-3.5 w-3.5" />
                    本机权限收敛保护（0700/0600）
                  </>
                )}
              </span>
            );
          })()}
        </div>

        {(storageInfo?.secretStorage.keyEncryptFailed ||
          (storageInfo?.secretStorage.available &&
            storageInfo?.secretStorage.hasPlaintextSecrets)) && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              检测到当前系统钥匙串加密失败或钥匙串可用但数据库内仍存在未加密明文密钥。系统已禁止将明文新密钥静默落盘；请检查系统钥匙串访问授权后点击「保存全部设置」完成重新加密。
            </span>
          </div>
        )}

        {storageInfo &&
          !storageInfo.secretStorage.available &&
          !storageInfo.secretStorage.keyEncryptFailed &&
          storageInfo.secretStorage.hasPlaintextSecrets && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
              <span>
                当前运行于独立 Node / Web 开发模式，系统钥匙串暂不可用；设置可正常保存，API Key 已通过本机文件权限（0700/0600）收敛保护。打包桌面端启动时将自动启用系统钥匙串加密。
              </span>
            </div>
          )}

        {storageInfo?.secretStorage.keyDecryptFailed && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              检测到当前数据库内含另一台电脑系统钥匙串加密的 API Key，为防止泄露已自动安全置空，请重新填入您的 API Key 并保存。
            </span>
          </div>
        )}

        {/* 存储目录展示与更改 */}
        <div className="rounded-xl border border-stone-200 bg-stone-50/70 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="min-w-0 flex-1">
              <div className="font-medium text-stone-700">当前数据库路径</div>
              <div className="mt-0.5 truncate font-mono text-[11px] text-stone-600">
                {storageInfo?.dbPath || '读取中...'}（
                {storageInfo ? `${(storageInfo.dbSizeBytes / 1024 / 1024).toFixed(2)} MB` : '--'}）
              </div>
            </div>
            {isDesktop && storageInfo?.dataDir && (
              <button
                type="button"
                onClick={() => void window.syntaxdeskDesktop?.openInFolder?.(storageInfo.dataDir)}
                className="inline-flex items-center gap-1 rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                打开所在目录
              </button>
            )}
          </div>

          {storageInfo?.canSwitchDir ? (
            <div className="space-y-2.5 border-t border-stone-200 pt-3">
              <div className="flex flex-wrap gap-2">
                <input
                  type="text"
                  value={targetDirInput}
                  onChange={(e) => setTargetDirInput(e.target.value)}
                  placeholder="输入或选择新的绝对目录路径"
                  className="min-w-[240px] flex-1 rounded-lg border border-stone-300 bg-white px-3 py-1.5 font-mono text-xs outline-none focus:border-amber-500"
                />
                {isDesktop && (
                  <button
                    type="button"
                    onClick={() => void handlePickDirectory()}
                    className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
                  >
                    选择文件夹
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-4 text-xs text-stone-700">
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      name="switchMode"
                      checked={switchMode === 'migrate'}
                      onChange={() => setSwitchMode('migrate')}
                    />
                    迁移当前库到新目录（保留原文件）
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      name="switchMode"
                      checked={switchMode === 'attach'}
                      onChange={() => setSwitchMode('attach')}
                    />
                    直接挂载新目录已有库
                  </label>
                </div>
                <button
                  type="button"
                  disabled={switchBusy}
                  onClick={() => void handleSwitchDirectory()}
                  className="rounded-lg bg-stone-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-stone-800 disabled:opacity-60"
                >
                  {switchBusy ? '处理中...' : '应用目录切换并重启'}
                </button>
              </div>
            </div>
          ) : (
            <p className="text-[11px] text-stone-500">
              当前处于命令行/Web 开发模式（目录由启动环境决定，打包桌面端可直接通过界面切换数据库目录并自动重启生效）。
            </p>
          )}
        </div>

        {/* 手动导出与跨机导入 */}
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="rounded-xl border border-stone-200 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-stone-900">导出防盗加密备份</span>
              <label className="inline-flex items-center gap-1.5 text-[11px] text-stone-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={exportEncrypted}
                  onChange={(e) => setExportEncrypted(e.target.checked)}
                />
                AES-256 口令加密（推荐）
              </label>
            </div>
            <p className="text-[11px] leading-relaxed text-stone-500">
              {exportEncrypted
                ? '导出 .sdbackup 加密文件并自动剔除 API Key，换电脑输入同一口令即可解密恢复。'
                : '警告：脱敏 .db 虽不含 API Key，但无口令保护，请勿上传公网网盘。'}
            </p>
            {exportEncrypted && (
              <div className="grid gap-2">
                <input
                  type="password"
                  value={exportPassphrase}
                  onChange={(e) => setExportPassphrase(e.target.value)}
                  placeholder="设置备份口令（至少 6 位，请牢记）"
                  className="rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                />
                <input
                  type="password"
                  value={exportPassConfirm}
                  onChange={(e) => setExportPassConfirm(e.target.value)}
                  placeholder="再次确认备份口令"
                  className="rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                />
              </div>
            )}
            <button
              type="button"
              disabled={exportBusy}
              onClick={() => void handleExportBackup()}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-amber-600 px-3 py-2 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-60"
            >
              {exportBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
              {exportEncrypted ? '导出加密备份 (.sdbackup)' : '导出脱敏数据库 (.db)'}
            </button>
          </div>

          <div className="rounded-xl border border-stone-200 p-4 space-y-3">
            <div className="text-xs font-semibold text-stone-900">导入备份恢复数据</div>
            <p className="text-[11px] leading-relaxed text-stone-500">
              支持在其他电脑导出的 .sdbackup（需输入导出时设置的口令）或 .db 文件；覆盖前会自动备份当前库以防误操作。
            </p>
            <input
              type="password"
              value={importPassphrase}
              onChange={(e) => setImportPassphrase(e.target.value)}
              placeholder="如导入 .sdbackup 请先输入解密口令"
              className="w-full rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
            />
            <input
              ref={importFileInputRef}
              type="file"
              accept=".sdbackup,.db"
              onChange={(e) => void handleImportBackupUpload(e)}
              className="hidden"
            />
            <button
              type="button"
              disabled={importBusy}
              onClick={() => {
                if (isDesktop && window.syntaxdeskDesktop?.selectBackupFile) {
                  void handleImportBackupDesktop();
                } else {
                  importFileInputRef.current?.click();
                }
              }}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs font-medium text-stone-800 hover:bg-stone-100 disabled:opacity-60"
            >
              {importBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
              选择备份文件并恢复
            </button>
          </div>
        </div>

        {/* 每日自动静默快照 */}
        <div className="rounded-xl border border-stone-200 p-4 space-y-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-stone-900">
              <History className="h-3.5 w-3.5 text-amber-600" />
              每日自动静默快照（本地滚动保留最近 7 份，已自动剔除 API 密钥）
            </span>
          </div>
          {!storageInfo || storageInfo.autoBackups.length === 0 ? (
            <p className="text-[11px] text-stone-400">暂无自动快照（系统将在后台自动生成当日快照）。</p>
          ) : (
            <div className="divide-y divide-stone-100">
              {storageInfo.autoBackups.map((item) => (
                <div key={item.fileName} className="flex items-center justify-between py-1.5 text-xs">
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-stone-800">{item.fileName}</span>
                    <span className="text-[11px] text-stone-500">
                      {(item.sizeBytes / 1024).toFixed(1)} KB
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={importBusy}
                    onClick={() => void handleRestoreAuto(item.fileName)}
                    className="rounded-md border border-stone-200 px-2 py-0.5 text-[11px] font-medium text-stone-700 hover:border-amber-400 hover:bg-amber-50 hover:text-amber-900"
                  >
                    回滚到此快照
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {storageFeedback && (
          <div
            className={`rounded-xl px-3.5 py-2 text-xs ${
              storageFeedback.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-rose-50 text-rose-700'
            }`}
          >
            {storageFeedback.text}
          </div>
        )}
      </section>

      {/* 版本与软件更新 */}
      <section className="rounded-2xl border border-stone-200 bg-white p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-stone-900">版本与软件更新</h3>
              <span className="rounded-md bg-stone-100 px-2 py-0.5 font-mono text-[11px] font-medium text-stone-700">
                v{appVersion}
              </span>
            </div>
            <p className="mt-1 text-xs text-stone-500">
              自动每 24 小时后台静默检测一次，下载更新前会自动备份当前数据库快照。
              {settings.lastUpdateCheckAt &&
              !Number.isNaN(Date.parse(settings.lastUpdateCheckAt)) ? (
                <span className="ml-1 text-stone-400">
                  上次检查：{new Date(settings.lastUpdateCheckAt).toLocaleString('zh-CN')}
                </span>
              ) : (
                <span className="ml-1 text-stone-400">尚未检查</span>
              )}
            </p>
          </div>
          <button
            type="button"
            disabled={checkingUpdate}
            onClick={async () => {
              setCheckingUpdate(true);
              setUpdateFeedback(null);
              try {
                const res = await api.checkUpdate(true);
                onUpdateCheckCompleted?.(res.checkedAt);
                if (res.hasUpdate) {
                  setUpdateFeedback({
                    ok: true,
                    text: `发现新版本 v${res.latestVersion}，已为你打开更新窗口。`,
                  });
                  onOpenUpdateModal?.(res);
                } else {
                  setUpdateFeedback({
                    ok: true,
                    text: `当前已是最新版本（v${res.currentVersion}）。`,
                  });
                }
              } catch (err) {
                setUpdateFeedback({
                  ok: false,
                  text:
                    err instanceof Error
                      ? `${err.message}，可前往 GitHub Releases 页面手动查看。`
                      : '检查更新失败，请检查网络连接或前往 GitHub Releases 页面手动查看。',
                  releaseUrl: 'https://github.com/Mindfortisx/SyntaxDesk/releases/latest',
                });
              } finally {
                setCheckingUpdate(false);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-xl border border-stone-300 bg-white px-3.5 py-2 text-xs font-medium text-stone-800 hover:bg-stone-100 disabled:opacity-60"
          >
            {checkingUpdate ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-600" />
            ) : (
              <Sparkles className="h-3.5 w-3.5 text-amber-600" />
            )}
            {checkingUpdate ? '正在检查…' : '立即检查更新'}
          </button>
        </div>

        {updateFeedback && (
          <div
            className={`flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2 text-xs ${
              updateFeedback.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-rose-50 text-rose-700'
            }`}
          >
            <span>{updateFeedback.text}</span>
            {updateFeedback.releaseUrl && (
              <button
                type="button"
                onClick={async () => {
                  const targetUrl = updateFeedback.releaseUrl!;
                  if (isDesktop && window.syntaxdeskDesktop?.openExternal) {
                    const ok = await window.syntaxdeskDesktop.openExternal(targetUrl);
                    if (ok) return;
                  }
                  window.open(targetUrl, '_blank', 'noopener,noreferrer');
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-white px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-50"
              >
                <ExternalLink className="h-3 w-3" />
                打开 Releases 页面
              </button>
            )}
          </div>
        )}
      </section>

      {onOpenOnboarding && (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white p-5">
          <div>
            <h3 className="text-sm font-semibold text-stone-900">新手快速上手向导</h3>
            <p className="text-xs text-stone-500">
              随时重新打开 3 步指引：一键预设大模型、准备离线词库或体验示范文章。
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenOnboarding}
            className="inline-flex items-center gap-1.5 rounded-xl border border-stone-300 px-3.5 py-2 text-xs font-medium text-stone-800 hover:bg-stone-100"
          >
            <Compass className="h-4 w-4 text-amber-600" />
            打开新手指南
          </button>
        </section>
      )}

      {/* Mastered Words Management */}
      <section className="rounded-2xl border border-stone-200 bg-white p-6">
        <h3 className="text-sm font-semibold text-stone-900">
          已掌握词表（{mastered.length} 词）
        </h3>
        <p className="mt-1 text-xs text-stone-500">
          标为已掌握的单词在所有文章左侧都会自动隐藏，点击可撤销恢复提示。
        </p>
        {mastered.length === 0 ? (
          <p className="mt-3 text-xs text-stone-400">暂无已掌握词汇。</p>
        ) : (
          <div className="mt-3 flex flex-wrap gap-2">
            {mastered.map((m) => (
              <button
                key={m.lemma}
                type="button"
                onClick={() => handleUndoMastered(m.lemma)}
                title="点击撤销已掌握状态"
                className="inline-flex items-center gap-1 rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1 text-xs text-stone-700 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700"
              >
                <span>{m.lemma}</span>
                <RotateCcw className="h-3 w-3 opacity-60" />
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
