import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Database,
  Keyboard,
  Loader2,
  PlugZap,
  RotateCcw,
  Save,
  Volume2,
  X,
} from 'lucide-react';
import {
  DEFAULT_SHORTCUT_TOGGLE_NOTES,
  eventToShortcut,
  formatShortcutDisplay,
} from '../../shared/shortcuts.js';
import type {
  AnalysisMode,
  AppSettings,
  DictStats,
  EngineMode,
  HybridTtsEngine,
  LLMProvider,
  MasteredWordItem,
  OcrMode,
  VocabFilterLevel,
} from '../../shared/types.js';
import { api } from '../api.js';
import { useSpeech } from '../hooks/useSpeech.js';

interface SettingsViewProps {
  settings: AppSettings;
  dictStats: DictStats;
  platform?: string;
  onSaveSettings: (partial: Partial<AppSettings>) => Promise<void>;
  onRefreshDictStats: () => Promise<void>;
}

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

/** 工作台设置页面：管理分析节奏、TTS/大模型参数、OCR 引擎、快捷键配置与本地词库。 */
export function SettingsView({
  settings,
  dictStats,
  platform,
  onSaveSettings,
  onRefreshDictStats,
}: SettingsViewProps) {
  const activePlatform =
    platform || (typeof window !== 'undefined' ? window.syntaxdeskDesktop?.platform : '') || '';
  const isMacPlatform = !activePlatform || activePlatform === 'darwin';
  const [form, setForm] = useState<AppSettings>(settings);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [dictLoading, setDictLoading] = useState(false);
  const [dictMsg, setDictMsg] = useState<string | null>(null);
  const [mastered, setMastered] = useState<MasteredWordItem[]>([]);
  const [edgeVoices, setEdgeVoices] = useState<Array<{ id: string; label: string }>>([]);
  const [cloudVoices, setCloudVoices] = useState<Array<{ id: string; label: string }>>([]);
  const [recordingKey, setRecordingKey] = useState<'shortcutToggleNotes' | null>(null);
  const [shortcutHint, setShortcutHint] = useState<string | null>(null);
  const [shortcutSaving, setShortcutSaving] = useState(false);
  const [shortcutNotice, setShortcutNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const lastSyncedSettingsRef = useRef<AppSettings>(settings);
  const recordingBoxRef = useRef<HTMLDivElement | null>(null);

  const previewSpeech = useSpeech({ settings: form });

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
    lastSyncedSettingsRef.current = settings;
  }, [settings]);

  const persistShortcut = useCallback(
    async (nextValue: string, feedbackText: string) => {
      const prevValue = form.shortcutToggleNotes;
      setForm((prev) => ({ ...prev, shortcutToggleNotes: nextValue }));
      setShortcutSaving(true);
      setShortcutNotice(null);
      setShortcutHint(null);
      try {
        await onSaveSettings({ shortcutToggleNotes: nextValue });
        setShortcutNotice({ ok: true, text: feedbackText });
      } catch (err) {
        setForm((prev) => ({ ...prev, shortcutToggleNotes: prevValue }));
        setShortcutNotice({
          ok: false,
          text: err instanceof Error ? err.message : '快捷键保存失败，请检查后台服务是否正常运行',
        });
      } finally {
        setShortcutSaving(false);
      }
    },
    [form.shortcutToggleNotes, onSaveSettings]
  );

  useEffect(() => {
    if (!recordingKey) return;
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
        setRecordingKey(null);
        void persistShortcut('', '已禁用底部笔记栏快捷键并自动保存');
        return;
      }

      const { shortcut, reason } = eventToShortcut(e);
      if (shortcut) {
        setRecordingKey(null);
        void persistShortcut(
          shortcut,
          `已自动保存为 ${formatShortcutDisplay(shortcut)}，返回阅读页即可使用`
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

  useEffect(() => {
    loadMastered();
    api
      .getTtsVoices()
      .then((res) => {
        setEdgeVoices(res.edgeVoices);
        setCloudVoices(res.cloudVoices);
      })
      .catch(() => {});
  }, []);

  /** 提交保存完整设置表单到本地 SQLite。 */
  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveNotice(null);
    setSaveError(null);
    try {
      await onSaveSettings(form);
      setSaveNotice('配置已保存到本地 SQLite。');
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '保存设置失败');
    } finally {
      setSaving(false);
    }
  };

  /** 使用当前表单中的模型和 API Key 测试大模型连通性。 */
  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testLlm(form);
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
        </section>

        {/* 2. Engine Mode & TTS */}
        <section className="rounded-2xl border border-stone-200 bg-white p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-stone-900">2. AI 与语音引擎模式</h3>
            <button
              type="button"
              onClick={() =>
                previewSpeech.speakSingleText(
                  'Deep reading reshapes analytical thinking and builds lasting intuition.'
                )
              }
              className="flex items-center gap-1.5 rounded-lg border border-stone-300 px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
            >
              <Volume2 className="h-3.5 w-3.5 text-amber-700" />
              试听当前语音（{previewSpeech.activeEngineLabel}）
            </button>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {[
              {
                id: 'hybrid_saving' as EngineMode,
                title: '混合省钱模式（默认）',
                desc: '音标与基础词义走本地词典（免费秒出），仅在深度语法解析时调大模型且强制缓存；语音优先免费 Edge 神经语音（异常自动降级浏览器离线语音）。',
              },
              {
                id: 'cloud_hq' as EngineMode,
                title: '全云端高质量模式',
                desc: '语境词汇与语法拆解由大模型输出，语音朗读调用云端 TTS API（兼容 /v1/audio/speech，带本地 MP3 缓存防重复计费）。',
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
            <div className="grid gap-3 rounded-xl bg-stone-50 p-4 sm:grid-cols-2">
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
                    {edgeVoices.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          ) : (
            <div className="grid gap-3 rounded-xl bg-stone-50 p-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-stone-700">
                  Cloud TTS Base URL（留空则复用下方 OpenAI Base URL）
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
                  Cloud TTS API Key（留空则复用下方 OpenAI Key）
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
          )}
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
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-stone-700">Base URL</label>
                <input
                  type="text"
                  value={form.openaiBaseUrl}
                  onChange={(e) => setForm({ ...form, openaiBaseUrl: e.target.value })}
                  placeholder="https://api.deepseek.com/v1"
                  className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs outline-none focus:border-amber-500"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-stone-700">Model 名称</label>
                <input
                  type="text"
                  value={form.openaiModel}
                  onChange={(e) => setForm({ ...form, openaiModel: e.target.value })}
                  placeholder="deepseek-chat"
                  className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs outline-none focus:border-amber-500"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-stone-700">API Key</label>
                <input
                  type="password"
                  value={form.openaiApiKey}
                  onChange={(e) => setForm({ ...form, openaiApiKey: e.target.value })}
                  placeholder="sk-..."
                  className="w-full rounded-xl border border-stone-300 px-3 py-2 text-xs outline-none focus:border-amber-500"
                />
              </div>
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

          <div ref={recordingBoxRef} className="rounded-xl border border-stone-200 bg-stone-50/70 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-xs font-semibold text-stone-900">显示 / 隐藏底部笔记栏</div>
                <div className="mt-0.5 text-[11px] text-stone-500">
                  收起时彻底释放阅读区高度，展开时自动聚焦笔记编辑框。
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={shortcutSaving}
                  onClick={() => {
                    setShortcutHint(null);
                    setShortcutNotice(null);
                    setRecordingKey((prev) =>
                      prev === 'shortcutToggleNotes' ? null : 'shortcutToggleNotes'
                    );
                  }}
                  className={`min-w-[148px] rounded-xl border px-3 py-1.5 text-xs font-semibold transition disabled:opacity-60 ${
                    recordingKey === 'shortcutToggleNotes'
                      ? 'border-amber-500 bg-amber-50 text-amber-900 ring-2 ring-amber-200'
                      : 'border-stone-300 bg-white text-stone-800 hover:border-amber-400 hover:bg-amber-50/30'
                  }`}
                >
                  {recordingKey === 'shortcutToggleNotes' ? (
                    '请按下新快捷键… (Esc 取消)'
                  ) : form.shortcutToggleNotes ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span>当前：</span>
                      <kbd className="rounded bg-stone-100 px-1.5 py-0.5 font-sans text-[11px] text-stone-900 ring-1 ring-stone-200">
                        {formatShortcutDisplay(form.shortcutToggleNotes)}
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
                    void persistShortcut('', '已禁用底部笔记栏快捷键并自动保存');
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
                      DEFAULT_SHORTCUT_TOGGLE_NOTES,
                      `已恢复默认快捷键 ${formatShortcutDisplay(DEFAULT_SHORTCUT_TOGGLE_NOTES)} 并保存`
                    );
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs text-stone-700 hover:bg-stone-100 disabled:opacity-60"
                >
                  <RotateCcw className="h-3 w-3" />
                  恢复默认 ({formatShortcutDisplay(DEFAULT_SHORTCUT_TOGGLE_NOTES)})
                </button>
              </div>
            </div>

            {shortcutHint && (
              <p className="mt-2 text-[11px] font-medium text-amber-800">{shortcutHint}</p>
            )}
            {shortcutNotice && (
              <p
                className={`mt-2 flex items-center gap-1 text-[11px] font-medium ${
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

        <div className="flex items-center gap-3">
          <button
            type="submit"
            disabled={saving}
            className="flex items-center gap-2 rounded-xl bg-stone-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-stone-800 disabled:opacity-60"
          >
            <Save className="h-4 w-4" />
            {saving ? '保存中...' : '保存全部设置'}
          </button>
          {saveNotice && (
            <span className="flex items-center gap-1 text-xs font-medium text-emerald-700">
              <CheckCircle2 className="h-4 w-4" />
              {saveNotice}
            </span>
          )}
          {saveError && <span className="text-xs font-medium text-rose-600">{saveError}</span>}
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
