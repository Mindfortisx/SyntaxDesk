import { useState } from 'react';
import {
  BookOpenCheck,
  Database,
  Loader2,
  PlugZap,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import type { AppSettings, DictStats } from '../../shared/types.js';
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
import { useRef } from 'react';

interface OnboardingModalProps {
  open: boolean;
  settings: AppSettings;
  dictStats: DictStats;
  onSaveSettings: (partial: Partial<AppSettings>) => Promise<void>;
  onRefreshDictStats: () => Promise<void>;
  onOpenSampleDocument: () => Promise<void>;
  onClose: () => void;
}

/** 首次启动 3 步零配置上手向导弹窗：支持一键模型预设、本机 Ollama 探测、词库准备与示范精读。 */
export function OnboardingModal({
  open,
  settings,
  dictStats,
  onSaveSettings,
  onRefreshDictStats,
  onOpenSampleDocument,
  onClose,
}: OnboardingModalProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [form, setForm] = useState<AppSettings>(settings);
  const [selectedPreset, setSelectedPreset] = useState<LlmPreset>(LLM_PRESETS[0]);
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [ollamaLoading, setOllamaLoading] = useState(false);
  const [ollamaHint, setOllamaHint] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testFeedback, setTestFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [keyClearedHint, setKeyClearedHint] = useState<string | null>(null);
  const [dictLoading, setDictLoading] = useState(false);
  const [dictFeedback, setDictFeedback] = useState<string | null>(null);
  const [busyFinishing, setBusyFinishing] = useState(false);
  const openaiKeyOriginRef = useRef<string>(extractEndpointOrigin(settings.openaiBaseUrl));

  if (!open) return null;

  /** 选中并填充一个常用大模型预设，若为本机 Ollama 则自动尝试拉取模型列表。 */
  const handleSelectPreset = async (preset: LlmPreset) => {
    const hadKey = Boolean(form.openaiApiKey.trim());
    setSelectedPreset(preset);
    const next = applyLlmPresetToForm(form, preset);
    setForm(next);
    if (next.llmProvider === 'openai_compat') {
      openaiKeyOriginRef.current = extractEndpointOrigin(next.openaiBaseUrl);
    }
    setKeyClearedHint(
      hadKey && !next.openaiApiKey
        ? '已切换模型服务商并自动清空原 API Key，请重新填写后再测试连接。'
        : null
    );
    setTestFeedback(null);
    setOllamaHint(null);
    if (preset.isOllama) {
      await handleDetectOllama(next.openaiBaseUrl, next);
    }
  };

  /** 手动编辑向导中的 Base URL 时检查是否切换服务商并自动隔离旧 API Key。 */
  const handleManualBaseUrlChange = (nextBaseUrl: string) => {
    const res = updateOpenAIBaseUrlInForm(form, nextBaseUrl, openaiKeyOriginRef.current);
    openaiKeyOriginRef.current = res.nextBoundOrigin;
    setForm(res.form);
    setTestFeedback(null);
    if (res.keyCleared) {
      setKeyClearedHint('检测到模型服务地址已更换，已自动清空旧 API Key 防止外发，请重新填写。');
    }
  };

  /** 探测本机运行中的 Ollama 已安装模型名称并默认选中第一项。 */
  const handleDetectOllama = async (baseUrl?: string, currentForm?: AppSettings) => {
    setOllamaLoading(true);
    setOllamaHint(null);
    try {
      const res = await api.getOllamaModels(baseUrl);
      if (res.ok && res.models.length > 0) {
        setOllamaModels(res.models);
        const base = currentForm ?? form;
        setForm({ ...base, openaiModel: res.models[0] });
        setOllamaHint(`已检测到 ${res.models.length} 个本机模型`);
      } else {
        setOllamaModels([]);
        setOllamaHint(res.error || '未检测到运行中的 Ollama 模型');
      }
    } catch {
      setOllamaHint('本机 Ollama 探测失败，也可手动输入模型名');
    } finally {
      setOllamaLoading(false);
    }
  };

  /** 保存向导中填写的大模型设置并测试接口连通性（先拦截跨服务商旧 Key）。 */
  const handleTestAndSaveAi = async () => {
    const { form: safeForm, blocked } = sanitizeOpenAIKeyBeforeRequest(form, openaiKeyOriginRef.current);
    if (blocked) {
      setForm(safeForm);
      openaiKeyOriginRef.current = extractEndpointOrigin(safeForm.openaiBaseUrl);
      setKeyClearedHint('检测到模型服务地址已更换，已自动清空旧 API Key，请填入新密钥。');
      setTestFeedback({
        ok: false,
        text: '请先填写新服务商对应的 API Key 再测试连接。',
      });
      return;
    }
    setTesting(true);
    setTestFeedback(null);
    try {
      const res = await api.testLlm(safeForm);
      await onSaveSettings({
        llmProvider: safeForm.llmProvider,
        openaiBaseUrl: safeForm.openaiBaseUrl,
        openaiModel: safeForm.openaiModel,
        openaiApiKey: safeForm.openaiApiKey,
        geminiModel: safeForm.geminiModel,
        geminiApiKey: safeForm.geminiApiKey,
      });
      openaiKeyOriginRef.current = extractEndpointOrigin(safeForm.openaiBaseUrl);
      setTestFeedback({
        ok: true,
        text: `连接成功并已保存（${res.model ?? safeForm.openaiModel}）`,
      });
    } catch (err) {
      setTestFeedback({
        ok: false,
        text: err instanceof Error ? err.message : '连接失败，可先点下方“先离线体验”跳过',
      });
    } finally {
      setTesting(false);
    }
  };

  /** 一键下载并导入完整 ECDICT 离线考级词库。 */
  const handleDownloadDict = async () => {
    setDictLoading(true);
    setDictFeedback(null);
    try {
      const res = await api.initDict();
      await onRefreshDictStats();
      setDictFeedback(`已完成导入！共收录 ${res.dict.totalCount.toLocaleString()} 条词汇。`);
    } catch (err) {
      setDictFeedback(err instanceof Error ? err.message : '下载词库失败，可稍后在设置页重试');
    } finally {
      setDictLoading(false);
    }
  };

  /** 标记新手向导已完成，可选直接进入内置示范精读文章。 */
  const handleFinish = async (openSample: boolean) => {
    setBusyFinishing(true);
    try {
      await onSaveSettings({ onboardingCompleted: true });
      onClose();
      if (openSample) {
        await onOpenSampleDocument();
      }
    } finally {
      setBusyFinishing(false);
    }
  };

  const localEndpointReady = isLocalLlmConfigured(form);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/55 p-4 backdrop-blur-xs">
      <div className="relative w-full max-w-2xl overflow-hidden rounded-2xl border border-stone-200 bg-[#faf7f2] shadow-2xl">
        {/* Top Bar */}
        <div className="flex items-center justify-between border-b border-stone-200 bg-white px-6 py-4">
          <div className="flex items-center gap-3">
            <img src="/favicon.svg" alt="SyntaxDesk" className="h-8 w-8 rounded-lg ring-1 ring-stone-200" />
            <div>
              <h2 className="text-base font-bold text-stone-900">欢迎使用 SyntaxDesk · 3 步快速上手</h2>
              <p className="text-xs text-stone-500">
                本地优先三栏英文精读工作台 · 无账号注册墙 · 数据全存你自己的电脑
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleFinish(false)}
            title="跳过向导"
            className="rounded-lg p-1.5 text-stone-400 hover:bg-stone-100 hover:text-stone-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Stepper */}
        <div className="grid grid-cols-3 gap-2 border-b border-stone-200 bg-stone-100/70 px-6 py-2.5 text-xs">
          {[
            { num: 1 as const, label: '1. 选择 AI 助手（可跳过）' },
            { num: 2 as const, label: '2. 准备离线词库' },
            { num: 3 as const, label: '3. 零配置示范精读' },
          ].map((item) => (
            <button
              key={item.num}
              type="button"
              onClick={() => setStep(item.num)}
              className={`rounded-lg px-3 py-1.5 text-left font-medium transition ${
                step === item.num
                  ? 'bg-stone-900 text-amber-300 shadow-xs'
                  : 'text-stone-600 hover:bg-white'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="p-6">
          {step === 1 && (
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-stone-900">连接大模型，或者先免配置离线试用</h3>
                  <p className="mt-0.5 text-xs text-stone-500">
                    点选下方常用预设自动填好接口地址；不填 API Key 也可以先本地离线试用，点句仅查本地词典且不向第三方发送任何原文。
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                {LLM_PRESETS.map((preset) => {
                  const active = selectedPreset.id === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => void handleSelectPreset(preset)}
                      className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                        active
                          ? 'border-stone-900 bg-stone-900 text-white'
                          : 'border-stone-200 bg-white text-stone-700 hover:border-amber-400'
                      }`}
                    >
                      <span>{preset.label}</span>
                      <span
                        className={`rounded px-1.5 py-0.2 text-[10px] ${
                          active ? 'bg-amber-400/20 text-amber-300' : 'bg-stone-100 text-stone-500'
                        }`}
                      >
                        {preset.badge}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="rounded-xl border border-stone-200 bg-white p-4 space-y-3">
                <p className="text-[11px] text-stone-500">{selectedPreset.hint}</p>

                {form.llmProvider === 'openai_compat' ? (
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-stone-700">Base URL</label>
                      <input
                        type="text"
                        value={form.openaiBaseUrl}
                        onChange={(e) => handleManualBaseUrlChange(e.target.value)}
                        className="w-full rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                      />
                    </div>
                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <label className="text-[11px] font-medium text-stone-700">Model 名称</label>
                        {selectedPreset.isOllama && (
                          <button
                            type="button"
                            onClick={() => void handleDetectOllama(form.openaiBaseUrl)}
                            disabled={ollamaLoading}
                            className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-700 hover:underline"
                          >
                            <RefreshCw className={`h-2.5 w-2.5 ${ollamaLoading ? 'animate-spin' : ''}`} />
                            探测本机模型
                          </button>
                        )}
                      </div>
                      {ollamaModels.length > 0 && selectedPreset.isOllama ? (
                        <select
                          value={form.openaiModel}
                          onChange={(e) => setForm({ ...form, openaiModel: e.target.value })}
                          className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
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
                          className="w-full rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                        />
                      )}
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-stone-700">
                        API Key {localEndpointReady && <span className="text-emerald-700">（本机免填）</span>}
                      </label>
                      <input
                        type="password"
                        value={form.openaiApiKey}
                        onChange={(e) => {
                          openaiKeyOriginRef.current = extractEndpointOrigin(form.openaiBaseUrl);
                          setKeyClearedHint(null);
                          setForm({ ...form, openaiApiKey: e.target.value });
                        }}
                        placeholder={localEndpointReady ? '本机模型无需填写' : 'sk-...'}
                        className="w-full rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-stone-700">Gemini Model</label>
                      <input
                        type="text"
                        value={form.geminiModel}
                        onChange={(e) => setForm({ ...form, geminiModel: e.target.value })}
                        className="w-full rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-stone-700">Gemini API Key</label>
                      <input
                        type="password"
                        value={form.geminiApiKey}
                        onChange={(e) => setForm({ ...form, geminiApiKey: e.target.value })}
                        placeholder="AIza..."
                        className="w-full rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs outline-none focus:border-amber-500"
                      />
                    </div>
                  </div>
                )}

                {keyClearedHint && <p className="text-[11px] font-medium text-amber-800">{keyClearedHint}</p>}
                {ollamaHint && <p className="text-[11px] text-amber-800">{ollamaHint}</p>}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    disabled={testing}
                    onClick={() => void handleTestAndSaveAi()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-60"
                  >
                    {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PlugZap className="h-3.5 w-3.5" />}
                    测试并保存此模型
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void onSaveSettings({ quickTranslateMode: 'local_only' });
                      setStep(2);
                    }}
                    className="text-xs font-medium text-stone-600 hover:text-stone-900"
                  >
                    暂不配置，先离线体验 →
                  </button>
                </div>

                {testFeedback && (
                  <div
                    className={`rounded-lg px-3 py-2 text-xs ${
                      testFeedback.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-rose-50 text-rose-700'
                    }`}
                  >
                    {testFeedback.text}
                  </div>
                )}
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-4">
              <div className="rounded-xl border border-stone-200 bg-white p-5">
                <div className="flex items-start gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-800">
                    <Database className="h-5 w-5" />
                  </div>
                  <div className="flex-1">
                    <h3 className="text-sm font-semibold text-stone-900">离线英汉考级词典</h3>
                    <p className="mt-1 text-xs leading-relaxed text-stone-600">
                      SyntaxDesk 内置了精选基础种子词库，点击下方按钮可联网一次性导入完整 ECDICT 核心考级词典（约 70 万+ 词条，含音标、动词变化与中高考/四六级标签），导入后断网也能秒速提取生词。
                    </p>
                    <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
                      <span className="rounded-lg bg-stone-100 px-2.5 py-1 font-medium text-stone-700">
                        当前已收录：{dictStats.totalCount.toLocaleString()} 词（{dictStats.source === 'ecdict' ? '完整库已就绪' : '种子词库'}）
                      </span>
                      <button
                        type="button"
                        disabled={dictLoading}
                        onClick={() => void handleDownloadDict()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-stone-900 px-3.5 py-1.5 font-medium text-white hover:bg-stone-800 disabled:opacity-60"
                      >
                        {dictLoading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        {dictLoading ? '正在下载导入...' : dictStats.source === 'ecdict' ? '重新校验词库' : '一键下载完整词库'}
                      </button>
                    </div>
                    {dictFeedback && <p className="mt-2.5 text-xs text-emerald-700">{dictFeedback}</p>}
                  </div>
                </div>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-4">
              <div className="rounded-xl border border-stone-200 bg-white p-5 space-y-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-stone-900">
                  <Sparkles className="h-4 w-4 text-amber-600" />
                  <span>开箱即用的 3 个核心操作</span>
                </div>
                <ul className="space-y-2 text-xs leading-relaxed text-stone-600">
                  <li>
                    <strong className="text-stone-900">1. 点句学语法与词性</strong>：点击正文任意句子，左栏自动列出高频词的音标、动词时态，右栏拆解主谓宾与从句结构（示范文章已预置离线样例，免 Key 即可体验）。
                  </li>
                  <li>
                    <strong className="text-stone-900">2. 专业术语防误读</strong>：遇到学术缩写或生词，在左栏卡片点「AI 查专业义」或手动编辑，永久沉淀进本机术语库。
                  </li>
                  <li>
                    <strong className="text-stone-900">3. 随读笔记与自动记忆</strong>：按 <kbd className="rounded border border-stone-300 bg-stone-50 px-1 font-mono text-[10px]">⌘J / Ctrl+J</kbd> 随时呼出底部 Markdown 笔记抽屉；阅读滚动位置自动记忆，重启软件直接续读。
                  </li>
                </ul>
                <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900">
                  <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                  <span>
                    数据安全提醒：所有文章、笔记与密钥均存储在本地，目前无云端同步。建议定期在「设置 → 数据库存储与安全备份」导出口令加密备份（.sdbackup）。
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-stone-200 bg-white px-6 py-3.5">
          <div className="flex items-center gap-2">
            {step > 1 && (
              <button
                type="button"
                onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
                className="rounded-lg border border-stone-300 px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
              >
                上一步
              </button>
            )}
          </div>
          <div className="flex items-center gap-2.5">
            {step < 3 ? (
              <button
                type="button"
                onClick={() => setStep((s) => (s === 1 ? 2 : 3))}
                className="rounded-xl bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800"
              >
                下一步
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busyFinishing}
                  onClick={() => void handleFinish(false)}
                  className="rounded-xl border border-stone-300 px-3.5 py-2 text-xs font-medium text-stone-700 hover:bg-stone-100"
                >
                  留在书架首页
                </button>
                <button
                  type="button"
                  disabled={busyFinishing}
                  onClick={() => void handleFinish(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-60"
                >
                  {busyFinishing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <BookOpenCheck className="h-3.5 w-3.5" />
                  )}
                  打开示范文章立即体验
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
