import { useEffect, useRef, useState, type HTMLAttributes } from 'react';
import {
  AlertTriangle,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronUp,
  GripVertical,
  Languages,
  Loader2,
  NotebookPen,
  Pause,
  Play,
  RefreshCw,
  Settings,
  Sparkles,
  Square,
  Star,
  Volume2,
} from 'lucide-react';
import type {
  QuickTranslateMode,
  SentenceGrammar,
  SentenceItem,
  TtsStatusEngine,
} from '../../shared/types.js';
import type { QuickTranslationState } from '../hooks/useQuickTranslation.js';

interface GrammarPanelProps {
  grammarItems: SentenceGrammar[];
  loading: boolean;
  errorMsg: string | null;
  targetDescription: string;
  canAnalyze: boolean;
  hasSelectionOrFocus: boolean;
  onAnalyzeCurrent: (forceRefresh?: boolean) => void;
  analyzeButtonLabel?: string;
  onOpenSettings: () => void;
  onBookmarkGrammar: (item: {
    keyText: string;
    title: string;
    content: string;
    sentenceText: string;
    sentenceId: string;
  }) => Promise<void>;
  bookmarkedKeys: Set<string>;
  // Speech props
  speechSupported: boolean;
  engineLabel?: string;
  actualEngine?: TtsStatusEngine;
  isLoadingAudio?: boolean;
  lastFallbackReason?: string | null;
  onRetryNeural?: () => void;
  voices: SpeechSynthesisVoice[];
  selectedVoiceURI: string;
  onSelectVoice: (uri: string) => void;
  voiceOptions?: Array<{ id: string; label: string }>;
  voiceSelectorLabel?: string;
  selectedEngineVoice?: string;
  onSelectEngineVoice?: (voiceId: string) => void;
  rate: number;
  onChangeRate: (rate: number) => void;
  isSpeaking: boolean;
  isPaused: boolean;
  onSpeakAll: () => void;
  onSpeakTarget: () => void;
  onTogglePause: () => void;
  onStopSpeech: () => void;
  onSpeakSentence: (sentence: SentenceItem) => void;
  onClickGrammarSentence: (sentenceId: string) => void;
  quickTranslation?: QuickTranslationState | null;
  quickTranslateMode?: QuickTranslateMode;
  onToggleQuickTranslateMode?: (nextMode: QuickTranslateMode) => Promise<void> | void;
  glossaryHints?: Array<{ term: string; fullName?: string; meaning: string }>;
  onQuoteQuickTranslation?: (sourceText: string, translatedText: string) => void;
  onSaveGrammarToNote?: (grammar: SentenceGrammar) => void;
  dragHandleProps?: HTMLAttributes<HTMLElement>;
}

const RATES = [0.75, 0.9, 1.0, 1.25, 1.5];

/** 阅读页右侧语音朗读控制、免 AI 即时翻译与 AI 语法详解面板。 */
export function GrammarPanel({
  grammarItems,
  loading,
  errorMsg,
  targetDescription,
  canAnalyze,
  hasSelectionOrFocus,
  onAnalyzeCurrent,
  analyzeButtonLabel,
  onOpenSettings,
  onBookmarkGrammar,
  bookmarkedKeys,
  speechSupported,
  engineLabel,
  actualEngine,
  isLoadingAudio,
  lastFallbackReason,
  onRetryNeural,
  voices,
  selectedVoiceURI,
  onSelectVoice,
  voiceOptions,
  voiceSelectorLabel,
  selectedEngineVoice,
  onSelectEngineVoice,
  rate,
  onChangeRate,
  isSpeaking,
  isPaused,
  onSpeakAll,
  onSpeakTarget,
  onTogglePause,
  onStopSpeech,
  onSpeakSentence,
  onClickGrammarSentence,
  quickTranslation,
  quickTranslateMode = 'local_only',
  onToggleQuickTranslateMode,
  glossaryHints,
  onQuoteQuickTranslation,
  onSaveGrammarToNote,
  dragHandleProps,
}: GrammarPanelProps) {
  const [savedQuickQuote, setSavedQuickQuote] = useState(false);
  const [savedGrammarIds, setSavedGrammarIds] = useState<Set<string>>(new Set());
  const [showVoices, setShowVoices] = useState(false);
  const [quickExpanded, setQuickExpanded] = useState(false);
  const [quickCollapsedOverride, setQuickCollapsedOverride] = useState<boolean | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setQuickExpanded(false);
    setQuickCollapsedOverride(null);
  }, [quickTranslation?.sourceText]);

  const isQuickCollapsed =
    quickCollapsedOverride !== null ? quickCollapsedOverride : grammarItems.length > 0;

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  /** 短暂标记指定句子的语法解析已转存到笔记，提供按钮状态反馈。 */
  const markSavedGrammar = (sentenceId: string) => {
    setSavedGrammarIds((prev) => new Set(prev).add(sentenceId));
    window.setTimeout(() => {
      setSavedGrammarIds((prev) => {
        const next = new Set(prev);
        next.delete(sentenceId);
        return next;
      });
    }, 1800);
  };

  return (
    <aside className="flex h-full flex-col bg-white/85">
      {/* Speech Reader Card */}
      <div className="border-b border-stone-200/80 bg-stone-50/70 p-3.5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-stone-800">
            {dragHandleProps && (
              <span
                {...dragHandleProps}
                title="拖拽调整语法栏在主行中的位置"
                className="cursor-grab rounded p-0.5 text-stone-400 hover:bg-stone-200/70 hover:text-stone-700 active:cursor-grabbing"
              >
                <GripVertical className="h-3.5 w-3.5" />
              </span>
            )}
            <Volume2 className="h-4 w-4 shrink-0 text-amber-700" />
            <span className="truncate">语音同步朗读</span>
            {engineLabel && (
              <span
                className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  actualEngine === 'browser' && lastFallbackReason
                    ? 'bg-rose-100/90 text-rose-800'
                    : 'bg-amber-100/80 text-amber-900'
                }`}
              >
                {engineLabel}
              </span>
            )}
            {isLoadingAudio && (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-normal text-stone-500">
                <Loader2 className="h-3 w-3 animate-spin text-amber-700" />
                合成中
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {RATES.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => onChangeRate(r)}
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium transition ${
                  rate === r
                    ? 'bg-stone-900 text-white'
                    : 'bg-white text-stone-600 hover:bg-stone-200/70'
                }`}
              >
                {r}x
              </button>
            ))}
          </div>
        </div>

        {!speechSupported ? (
          <p className="text-xs text-stone-500">当前浏览器暂不支持 Web Speech 语音合成。</p>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={onSpeakAll}
                className="flex items-center gap-1 rounded-lg bg-stone-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-stone-800"
              >
                <Play className="h-3 w-3" />
                整篇连读
              </button>
              {hasSelectionOrFocus && (
                <button
                  type="button"
                  onClick={onSpeakTarget}
                  className="flex items-center gap-1 rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-800 hover:bg-stone-100"
                >
                  <Volume2 className="h-3 w-3 text-amber-700" />
                  读当前/选中
                </button>
              )}
              {isSpeaking && (
                <>
                  <button
                    type="button"
                    onClick={onTogglePause}
                    className="flex items-center gap-1 rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-xs text-stone-700 hover:bg-stone-100"
                  >
                    {isPaused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
                    {isPaused ? '继续' : '暂停'}
                  </button>
                  <button
                    type="button"
                    onClick={onStopSpeech}
                    className="flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 py-1.5 text-xs text-rose-700 hover:bg-rose-100"
                  >
                    <Square className="h-3 w-3" />
                    停止
                  </button>
                </>
              )}
            </div>

            {((voiceOptions && voiceOptions.length > 0 && onSelectEngineVoice) ||
              voices.length > 0) && (
              <div className="pt-0.5">
                <button
                  type="button"
                  aria-expanded={showVoices}
                  onClick={() => setShowVoices((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-stone-500 hover:text-stone-800"
                >
                  <span>{voiceSelectorLabel || '音色选择'}</span>
                  {showVoices ? (
                    <ChevronUp className="h-3 w-3" />
                  ) : (
                    <ChevronDown className="h-3 w-3" />
                  )}
                </button>
                {showVoices &&
                  (voiceOptions && voiceOptions.length > 0 && onSelectEngineVoice ? (
                    <select
                      aria-label={voiceSelectorLabel || '音色选择'}
                      value={selectedEngineVoice || voiceOptions[0].id}
                      onChange={(e) => onSelectEngineVoice(e.target.value)}
                      className="mt-1.5 w-full rounded-lg border border-stone-200 bg-white px-2 py-1 text-[11px] text-stone-600 outline-none focus:border-amber-500"
                    >
                      {voiceOptions.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <select
                      aria-label={voiceSelectorLabel || '浏览器音色选择'}
                      value={selectedVoiceURI}
                      onChange={(e) => onSelectVoice(e.target.value)}
                      className="mt-1.5 w-full rounded-lg border border-stone-200 bg-white px-2 py-1 text-[11px] text-stone-600 outline-none focus:border-amber-500"
                    >
                      {voices.map((v) => (
                        <option key={v.voiceURI} value={v.voiceURI}>
                          {v.name} ({v.lang})
                        </option>
                      ))}
                    </select>
                  ))}
              </div>
            )}

            {isLoadingAudio && (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center gap-1.5 rounded-lg border border-stone-200 bg-white/90 px-2.5 py-1.5 text-[11px] text-stone-600"
              >
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-amber-700" />
                <span>正在合成高清人声…（首次或网络波动时可能自动切至离线高清）</span>
              </div>
            )}

            {(lastFallbackReason ||
              (actualEngine === 'browser' && engineLabel?.includes('降级'))) && (
              <div
                role="status"
                className="rounded-lg border border-amber-200 bg-amber-50/90 px-2.5 py-2 text-[11px] leading-relaxed text-amber-950"
              >
                <div className="flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                  <span className="min-w-0 flex-1 break-words">
                    {lastFallbackReason || '高清语音暂时不可用，已切换至浏览器离线语音'}
                  </span>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {onRetryNeural && (
                    <button
                      type="button"
                      onClick={onRetryNeural}
                      className="rounded-md bg-amber-700 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-amber-800"
                    >
                      重试高清语音
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="rounded-md border border-amber-300 bg-white px-2 py-0.5 text-[10px] font-medium text-amber-900 hover:bg-amber-100"
                  >
                    去设置诊断
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Instant Non-AI Translation Card (Height-Capped & Auto-Yields to AI Breakdown) */}
      {quickTranslation && (
        <div className="shrink-0 border-b border-sky-200/80 bg-sky-50/55 px-4 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setQuickCollapsedOverride(!isQuickCollapsed)}
              className="flex min-w-0 items-center gap-1.5 text-left text-xs font-semibold text-sky-950 hover:text-sky-700"
            >
              <Languages className="h-3.5 w-3.5 shrink-0 text-sky-700" />
              <span className="truncate">
                {quickTranslateMode === 'online_free'
                  ? '选中即时翻译（联网公共接口）'
                  : '选中词义速览（仅本地）'}
              </span>
              {isQuickCollapsed ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-sky-600" />
              ) : (
                <ChevronUp className="h-3.5 w-3.5 shrink-0 text-sky-600" />
              )}
            </button>

            <div className="flex shrink-0 items-center gap-1">
              {onToggleQuickTranslateMode && (
                <button
                  type="button"
                  onClick={() =>
                    void onToggleQuickTranslateMode(
                      quickTranslateMode === 'online_free' ? 'local_only' : 'online_free'
                    )
                  }
                  title={
                    quickTranslateMode === 'online_free'
                      ? '关闭第三方联网翻译，切回纯本地离线词典（不上传原文）'
                      : '开启后将向 MyMemory/Google 公共免费接口发送选中片段获取整句译文'
                  }
                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium transition ${
                    quickTranslateMode === 'online_free'
                      ? 'bg-sky-200/80 text-sky-950 hover:bg-sky-200'
                      : 'bg-white/90 text-stone-700 ring-1 ring-stone-200 hover:bg-stone-100'
                  }`}
                >
                  {quickTranslateMode === 'online_free' ? '切回仅本地' : '开启联网翻译'}
                </button>
              )}
              {quickTranslation.engine && (
                <span className="rounded bg-white/90 px-1.5 py-0.5 text-[10px] font-medium text-sky-800">
                  {quickTranslation.engine === 'local_dict' ? '仅本地词典' : quickTranslation.engine}
                </span>
              )}
              {quickTranslation.cached && !isQuickCollapsed && (
                <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] text-emerald-800">
                  已缓存
                </span>
              )}
              <button
                type="button"
                onClick={() =>
                  onSpeakSentence({
                    id: 'quick-sel',
                    blockId: '',
                    text: quickTranslation.sourceText,
                  })
                }
                title="朗读当前选中英文"
                className="rounded p-1 text-sky-700 hover:bg-sky-100"
              >
                <Volume2 className="h-3.5 w-3.5" />
              </button>
              {onQuoteQuickTranslation && (
                <button
                  type="button"
                  disabled={quickTranslation.loading}
                  onClick={() => {
                    onQuoteQuickTranslation(
                      quickTranslation.sourceText,
                      quickTranslation.translatedText
                    );
                    setSavedQuickQuote(true);
                    if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
                    feedbackTimerRef.current = window.setTimeout(() => {
                      setSavedQuickQuote(false);
                    }, 1800);
                  }}
                  title="将选中英文与译文摘录到笔记"
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium text-sky-800 hover:bg-sky-100 disabled:opacity-45"
                >
                  {savedQuickQuote ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-600" />
                      已摘录
                    </>
                  ) : (
                    <>
                      <NotebookPen className="h-3 w-3" />
                      摘录笔记
                    </>
                  )}
                </button>
              )}
            </div>
          </div>

          {!isQuickCollapsed ? (
            <div className="mt-1.5">
              <p className="mb-1 line-clamp-1 text-[11px] text-stone-500">
                {quickTranslation.sourceText}
              </p>

              {quickTranslation.loading ? (
                <div className="flex items-center gap-1.5 py-1 text-xs text-sky-800">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  正在免费翻译...
                </div>
              ) : quickTranslation.error ? (
                <p className="text-xs text-rose-700">{quickTranslation.error}</p>
              ) : (
                <div>
                  <div
                    className={`thin-scroll overflow-y-auto pr-1 text-xs leading-relaxed font-medium text-stone-900 ${
                      quickExpanded ? 'max-h-56' : 'max-h-24'
                    }`}
                  >
                    {quickTranslation.translatedText}
                  </div>
                  {quickTranslation.translatedText.length > 72 && (
                    <button
                      type="button"
                      onClick={() => setQuickExpanded((v) => !v)}
                      className="mt-1 text-[10px] font-medium text-sky-700 hover:text-sky-900"
                    >
                      {quickExpanded ? '收起译文' : '展开全部译文'}
                    </button>
                  )}
                </div>
              )}

              {glossaryHints && glossaryHints.length > 0 && (
                <div className="mt-1.5 rounded-lg border border-amber-200/80 bg-amber-50/85 px-2 py-1 text-[10px] leading-relaxed text-amber-950">
                  <span className="font-semibold text-amber-800">专业术语纠偏：</span>
                  {glossaryHints.map((h, i) => (
                    <span key={h.term}>
                      {i > 0 ? '；' : ''}
                      <span className="font-semibold">{h.term}</span>
                      {h.fullName ? ` (${h.fullName})` : ''} = {h.meaning}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ) : (
            !quickTranslation.loading &&
            !quickTranslation.error && (
              <p
                onClick={() => setQuickCollapsedOverride(false)}
                className="mt-1 cursor-pointer truncate text-[11px] text-sky-900/80 hover:text-sky-950"
              >
                {quickTranslation.translatedText}
              </p>
            )
          )}
        </div>
      )}

      {/* Grammar Analysis Header */}
      <div className="shrink-0 border-b border-stone-200/80 px-4 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-stone-900">语法详解与句式拆解</h2>
            <p className="truncate text-[11px] text-stone-500">{targetDescription}</p>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={loading || !canAnalyze}
              onClick={() => onAnalyzeCurrent(false)}
              className="flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-amber-700 disabled:opacity-50"
            >
              {loading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              {loading ? '解析中' : (analyzeButtonLabel || 'AI 语法精析')}
            </button>
            {grammarItems.length > 0 && (
              <button
                type="button"
                disabled={loading}
                onClick={() => onAnalyzeCurrent(true)}
                title="忽略缓存重新解析"
                className="rounded-lg border border-stone-200 p-1.5 text-stone-500 hover:bg-stone-100"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Grammar Cards */}
      <div className="thin-scroll min-h-36 flex-1 space-y-3 overflow-y-auto p-3">
        {errorMsg && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs leading-relaxed text-amber-950">
            <p className="font-medium">{errorMsg}</p>
            {errorMsg.includes('API Key') && (
              <button
                type="button"
                onClick={onOpenSettings}
                className="mt-2 inline-flex items-center gap-1 rounded-lg bg-stone-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-stone-800"
              >
                <Settings className="h-3 w-3" />
                去设置填写 API Key
              </button>
            )}
          </div>
        )}

        {grammarItems.length === 0 ? (
          <div className="rounded-xl border border-dashed border-stone-200 p-6 text-center text-xs leading-relaxed text-stone-500">
            <p className="font-medium text-stone-700">等待语法精析</p>
            <p className="mt-1.5">
              点击中间文章的任意句子，或用鼠标划选感兴趣的一段，再点击上方「AI 语法精析」，即可在此获得主干从句拆解、地道译文、语法点与固定搭配。
            </p>
          </div>
        ) : (
          grammarItems.map((sg) => (
            <div
              key={sg.sentenceId}
              className="rounded-xl border border-stone-200/90 bg-white p-3.5 shadow-2xs"
            >
              {/* Sentence Header */}
              <div className="flex items-start justify-between gap-2">
                <p
                  onClick={() => onClickGrammarSentence(sg.sentenceId)}
                  className="cursor-pointer text-xs leading-relaxed font-medium text-stone-800 hover:text-amber-800"
                >
                  {sg.sentenceText}
                </p>
                <div className="flex shrink-0 items-center gap-1">
                  {sg.cached && (
                    <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] text-emerald-700">
                      已缓存
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      onSpeakSentence({
                        id: sg.sentenceId,
                        blockId: '',
                        text: sg.sentenceText,
                      })
                    }
                    title="朗读此句"
                    className="rounded p-1 text-stone-500 hover:bg-stone-100 hover:text-stone-900"
                  >
                    <Volume2 className="h-3.5 w-3.5" />
                  </button>
                  {onSaveGrammarToNote && (
                    <button
                      type="button"
                      onClick={() => {
                        onSaveGrammarToNote(sg);
                        markSavedGrammar(sg.sentenceId);
                      }}
                      title="将原句、译文与语法拆解转存到本文笔记"
                      className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium text-amber-800 hover:bg-amber-50"
                    >
                      {savedGrammarIds.has(sg.sentenceId) ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-600" />
                          已转存
                        </>
                      ) : (
                        <>
                          <NotebookPen className="h-3 w-3" />
                          转存笔记
                        </>
                      )}
                    </button>
                  )}
                </div>
              </div>

              {/* Translation */}
              <div className="mt-2 rounded-lg bg-stone-50 px-2.5 py-2 text-xs leading-relaxed text-stone-800">
                <span className="mr-1.5 font-semibold text-stone-500">译文</span>
                {sg.translation}
              </div>

              {/* Structure */}
              {(sg.structureSummary || sg.structureParts.length > 0) && (
                <div className="mt-2.5">
                  <div className="mb-1 flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-stone-700">句子主干与结构</span>
                    {sg.structureSummary && (
                      <button
                        type="button"
                        onClick={() =>
                          onBookmarkGrammar({
                            keyText: `structure:${sg.sentenceId}`,
                            title: sg.structureSummary,
                            content:
                              sg.structureParts
                                .map((p) => `[${p.role}] ${p.text}${p.note ? `（${p.note}）` : ''}`)
                                .join('\n') || sg.translation,
                            sentenceText: sg.sentenceText,
                            sentenceId: sg.sentenceId,
                          })
                        }
                        className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-amber-700 hover:bg-amber-50"
                      >
                        <BookmarkPlus className="h-3 w-3" />
                        收藏结构
                      </button>
                    )}
                  </div>
                  {sg.structureSummary && (
                    <p className="mb-1.5 text-xs text-sky-900">{sg.structureSummary}</p>
                  )}
                  <div className="space-y-1">
                    {sg.structureParts.map((part, idx) => (
                      <div
                        key={idx}
                        className="rounded-lg border border-stone-100 bg-stone-50/60 px-2 py-1.5 text-[11px]"
                      >
                        <span className="mr-1.5 inline-block rounded bg-sky-100 px-1.5 py-0.5 font-medium text-sky-800">
                          {part.role}
                        </span>
                        <span className="font-medium text-stone-800">{part.text}</span>
                        {part.note && <span className="ml-1.5 text-stone-500">· {part.note}</span>}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Grammar Points */}
              {sg.grammarPoints.length > 0 && (
                <div className="mt-3 space-y-1.5">
                  <div className="text-[11px] font-semibold text-stone-700">核心语法点</div>
                  {sg.grammarPoints.map((gp, idx) => {
                    const bKey = `grammar:${sg.sentenceId}:${gp.title}`;
                    const saved = bookmarkedKeys.has(bKey);
                    return (
                      <div
                        key={idx}
                        className="rounded-lg border border-amber-100 bg-amber-50/45 px-2.5 py-2 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="font-semibold text-amber-950">{gp.title}</span>
                          <button
                            type="button"
                            onClick={() =>
                              onBookmarkGrammar({
                                keyText: bKey,
                                title: gp.title,
                                content: gp.explanation,
                                sentenceText: sg.sentenceText,
                                sentenceId: sg.sentenceId,
                              })
                            }
                            title="收藏此语法点"
                            className={`shrink-0 rounded p-0.5 ${
                              saved ? 'text-amber-500' : 'text-stone-400 hover:text-amber-600'
                            }`}
                          >
                            {saved ? (
                              <Check className="h-3.5 w-3.5 text-emerald-600" />
                            ) : (
                              <Star className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                        <p className="mt-1 leading-relaxed text-stone-700">{gp.explanation}</p>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Phrases */}
              {sg.phrases.length > 0 && (
                <div className="mt-3 space-y-1">
                  <div className="text-[11px] font-semibold text-stone-700">固定短语与搭配</div>
                  <div className="flex flex-wrap gap-1.5">
                    {sg.phrases.map((ph, idx) => {
                      const bKey = `phrase:${ph.phrase.toLowerCase()}`;
                      const saved = bookmarkedKeys.has(bKey);
                      return (
                        <button
                          key={idx}
                          type="button"
                          onClick={() =>
                            onBookmarkGrammar({
                              keyText: bKey,
                              title: `短语：${ph.phrase}`,
                              content: ph.meaning,
                              sentenceText: sg.sentenceText,
                              sentenceId: sg.sentenceId,
                            })
                          }
                          title="点击收藏短语"
                          className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-left text-[11px] transition ${
                            saved
                              ? 'border-amber-300 bg-amber-50 text-amber-900'
                              : 'border-stone-200 bg-white text-stone-700 hover:border-amber-300'
                          }`}
                        >
                          <span className="font-medium">{ph.phrase}</span>
                          <span className="text-stone-400">·</span>
                          <span className="text-stone-600">{ph.meaning}</span>
                          <Star
                            className={`ml-0.5 h-3 w-3 ${
                              saved ? 'fill-amber-400 text-amber-500' : 'text-stone-400'
                            }`}
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </aside>
  );
}
