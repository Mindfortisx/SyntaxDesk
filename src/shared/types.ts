export type VocabFilterLevel =
  | 'all'
  | 'hide_basic'
  | 'hide_zk'
  | 'hide_gk'
  | 'hide_cet4'
  | 'hide_cet6';

export type AnalysisMode =
  | 'light_ondemand'
  | 'scroll_stream'
  | 'full_preanalyze'
  | 'selection_only';

export type EngineMode = 'hybrid_saving' | 'cloud_hq';

export type QuickTranslateMode = 'local_only' | 'online_free';

export type LLMProvider = 'openai_compat' | 'gemini';

export type OcrMode = 'mac_vision' | 'cloud_vlm';

export type HybridTtsEngine = 'edge' | 'browser';

export type CloudTtsProvider = 'openai' | 'gemini';

export type TtsStatusEngine =
  | 'edge'
  | 'cloud_openai'
  | 'cloud_gemini'
  | 'mac_neural'
  | 'browser';

export type TtsErrorCode =
  | 'EMPTY_TEXT'
  | 'EDGE_NETWORK'
  | 'EDGE_TIMEOUT'
  | 'EDGE_BAD_AUDIO'
  | 'CLOUD_NOT_CONFIGURED'
  | 'CLOUD_UNSUPPORTED_ENDPOINT'
  | 'CLOUD_KEY_ORIGIN_MISMATCH'
  | 'CLOUD_INVALID_URL'
  | 'CLOUD_HTTP_ERROR'
  | 'CLOUD_BAD_AUDIO'
  | 'MAC_UNAVAILABLE'
  | 'MAC_SYNTH_FAILED'
  | 'ALL_ENGINES_FAILED';

/** 单个 TTS 语音主播选项。 */
export interface TtsVoiceOption {
  id: string;
  label: string;
  accent: string;
  gender?: 'female' | 'male';
  quality?: 'neural' | 'enhanced' | 'premium';
  provider?: 'edge' | 'cloud_openai' | 'cloud_gemini' | 'mac_neural';
}

/** 脱敏后的系统代理探测摘要信息。 */
export interface TtsProxyInfo {
  enabled: boolean;
  source: 'env' | 'electron' | 'macos_scutil' | 'none';
  protocol: 'http' | 'https' | 'socks5' | null;
  endpoint: string | null;
  maskedUrl: string | null;
}

/** GET /api/tts/voices 响应结构（保留 edgeVoices 与 cloudVoices 兼容既有调用）。 */
export interface TtsVoicesResponse {
  edgeVoices: TtsVoiceOption[];
  cloudVoices: TtsVoiceOption[];
  cloudOpenAiVoices: TtsVoiceOption[];
  cloudGeminiVoices: TtsVoiceOption[];
  macEnhancedVoices: TtsVoiceOption[];
  proxy: TtsProxyInfo;
}

/** 单个引擎的语音体检项结果。 */
export interface TtsDiagnoseCheck {
  engine: Exclude<TtsStatusEngine, 'browser'>;
  label: string;
  status: 'ok' | 'warn' | 'error' | 'unavailable';
  latencyMs?: number;
  message: string;
  hint?: string;
}

/** POST /api/tts/diagnose 响应结构。 */
export interface TtsDiagnoseResult {
  ok: boolean;
  checkedAt: string;
  proxy: TtsProxyInfo;
  checks: TtsDiagnoseCheck[];
  macEnhancedVoices: TtsVoiceOption[];
  cache: {
    fileCount: number;
    totalBytes: number;
  };
  cloudConfigWarning?: string;
}

/** POST /api/tts/speak 失败时的结构化错误载荷。 */
export interface TtsSpeakErrorPayload {
  error: string;
  errorCode: TtsErrorCode;
  fallback: 'browser';
}

export interface DocumentChapter {
  id: string;
  title: string;
  startBlockIndex: number;
  endBlockIndex: number;
}

export interface SentenceItem {
  id: string;
  blockId: string;
  text: string;
}

export type BlockType = 'h1' | 'h2' | 'h3' | 'p' | 'blockquote' | 'code' | 'li';

export interface DocumentBlock {
  id: string;
  type: BlockType;
  text: string;
  sentences: SentenceItem[];
}

export type DocumentSourceType = 'url' | 'text' | 'file' | 'sample';

export interface DocumentSummary {
  id: string;
  title: string;
  sourceType: DocumentSourceType;
  sourceRef: string;
  wordCount: number;
  sentenceCount: number;
  progressRatio: number;
  lastSentenceId: string | null;
  lastScrollY?: number;
  originalFileName?: string;
  originalFileExt?: string;
  originalFileMime?: string;
  hasOriginalFile?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 保真原文档渲染的单个章节（主要用于 EPUB）。 */
export interface RenderedOriginalChapter {
  id: string;
  title: string;
  html: string;
}

/** 保真原文档渲染接口响应结构（覆盖 DOCX / EPUB / HTML / Markdown / TXT）。 */
export interface RenderedOriginalResponse {
  format: 'docx' | 'epub' | 'html' | 'markdown' | 'text';
  title: string;
  html?: string;
  chapters?: RenderedOriginalChapter[];
  warnings?: string[];
}

export interface DocumentDetail extends DocumentSummary {
  blocks: DocumentBlock[];
  chapters: DocumentChapter[];
}

export interface VocabItem {
  word: string;
  lemma: string;
  phonetic: string;
  pos: string;
  fullName?: string;
  domain?: string;
  translation: string;
  contextMeaning?: string;
  isVerb: boolean;
  verbTense?: string;
  verbForms?: string;
  tags: string[];
  difficultyLabel: string;
  count: number;
  sentenceIds: string[];
  exampleSentence: string;
  exampleSentenceId: string;
  isMastered: boolean;
  isBookmarked: boolean;
  source: 'dict' | 'ai' | 'merged' | 'glossary';
}

export interface TermGlossaryItem {
  termKey: string;
  displayTerm: string;
  lemma: string;
  fullName: string;
  pos: string;
  meaning: string;
  domain: string;
  source: 'ai' | 'user' | 'seed';
  updatedAt: string;
}

export interface SentenceStructurePart {
  role: string;
  text: string;
  note?: string;
}

export interface GrammarPoint {
  title: string;
  explanation: string;
}

export interface PhraseItem {
  phrase: string;
  meaning: string;
}

export interface SentenceGrammar {
  sentenceId: string;
  sentenceText: string;
  translation: string;
  structureSummary: string;
  structureParts: SentenceStructurePart[];
  grammarPoints: GrammarPoint[];
  phrases: PhraseItem[];
  cached?: boolean;
  source: 'ai';
}

export interface DeepAnalysisResponse {
  words: VocabItem[];
  sentences: SentenceGrammar[];
  cached: boolean;
  provider: LLMProvider;
  model: string;
}

export type ReviewRating = 'again' | 'hard' | 'good' | 'easy';

export interface BookmarkItem {
  id: string;
  kind: 'word' | 'grammar';
  keyText: string;
  lemma: string | null;
  phonetic: string | null;
  verbInfo: string | null;
  title: string;
  content: string;
  sentenceText: string;
  documentId: string;
  documentTitle: string;
  sentenceId: string;
  note: string;
  createdAt: string;
  srsInterval: number;
  srsRepetitions: number;
  srsEase: number;
  srsNextReviewAt: string;
  srsLastReviewedAt: string | null;
  srsLapses: number;
}

export interface BookmarkCreateInput {
  kind: 'word' | 'grammar';
  keyText: string;
  lemma?: string | null;
  phonetic?: string | null;
  verbInfo?: string | null;
  title: string;
  content: string;
  sentenceText: string;
  documentId: string;
  documentTitle: string;
  sentenceId: string;
  note?: string;
}

export interface DailyReviewStat {
  date: string;
  count: number;
  passCount: number;
  againCount: number;
}

export interface ReviewStats {
  totalBookmarks: number;
  wordBookmarks: number;
  grammarBookmarks: number;
  dueTodayCount: number;
  reviewedTodayCount: number;
  masteredBookmarksCount: number;
  masteredVocabCount: number;
  streakDays: number;
  dailyHistory: DailyReviewStat[];
}

export type IntervalPreview = Record<ReviewRating, string>;

export interface MasteredWordItem {
  lemma: string;
  wordSample: string;
  createdAt: string;
}

export interface AppSettings {
  analysisMode: AnalysisMode;
  engineMode: EngineMode;
  llmProvider: LLMProvider;
  openaiBaseUrl: string;
  openaiApiKey: string;
  openaiModel: string;
  geminiApiKey: string;
  geminiModel: string;
  defaultVocabFilter: VocabFilterLevel;
  quickTranslateMode?: QuickTranslateMode;
  speechRate: number;
  speechVoice: string;
  ocrMode: OcrMode;
  hybridTtsEngine: HybridTtsEngine;
  edgeTtsVoice: string;
  cloudTtsProvider?: CloudTtsProvider;
  cloudTtsBaseUrl: string;
  cloudTtsApiKey: string;
  cloudTtsModel: string;
  cloudTtsVoice: string;
  geminiTtsVoice?: string;
  ttsFallbackToCloud?: boolean;
  macTtsVoice?: string;
  shortcutToggleNotes: string;
  shortcutToggleSidebars?: string;
  shortcutToggleLeftSidebar?: string;
  shortcutToggleRightSidebar?: string;
  onboardingCompleted?: boolean;
  readerTipsDismissed?: boolean;
  lastUpdateCheckAt?: string;
  skippedUpdateVersion?: string;
}

export type AppNavTab = 'library' | 'reader' | 'web' | 'notes' | 'bookmarks' | 'settings';

export interface WebScrollPoint {
  scrollY: number;
  scrollRatio: number;
  updatedAt: string;
}

export interface DocWebPoint {
  url: string;
  scrollY: number;
  scrollRatio: number;
  pageTitle?: string;
  visitedUrls?: string[];
  totalPages?: number;
  updatedAt: string;
}

export interface ReadingSession {
  tab: AppNavTab;
  documentId: string | null;
  webUrl: string;
  webScrollMap: Record<string, WebScrollPoint>;
  docWebMap: Record<string, DocWebPoint>;
  updatedAt: string;
}

export interface AutoBackupEntry {
  fileName: string;
  sizeBytes: number;
  createdAt: string;
}

export interface SecretStorageStatus {
  available: boolean;
  backend: 'safe_storage' | 'plain_permission_only';
  keyDecryptFailed: boolean;
  keyEncryptFailed: boolean;
  hasPlaintextSecrets: boolean;
}

export interface StorageInfo {
  dataDir: string;
  defaultDataDir: string;
  dbPath: string;
  dbSizeBytes: number;
  isCustomDir: boolean;
  canSwitchDir: boolean;
  autoBackupDir: string;
  autoBackups: AutoBackupEntry[];
  secretStorage: SecretStorageStatus;
}

export interface StorageSwitchResult {
  ok: boolean;
  dataDir: string;
  mode: 'migrate' | 'attach';
  requiresRestart: boolean;
  message: string;
}

export interface BackupExportResult {
  ok: boolean;
  filePath?: string;
  fileName: string;
  encrypted: boolean;
  sanitized: boolean;
  sizeBytes: number;
}

export interface BackupImportResult {
  ok: boolean;
  rollbackFileName: string;
  requiresRestart: boolean;
  message: string;
}

export interface DictStats {
  totalCount: number;
  taggedCount: number;
  source: 'ecdict' | 'seed' | 'empty';
}

export interface NoteItem {
  id: string;
  title: string;
  content: string;
  documentId: string | null;
  documentTitle: string;
  sourceUrl: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface NoteCreateInput {
  title?: string;
  content?: string;
  documentId?: string | null;
  documentTitle?: string;
  sourceUrl?: string;
  tags?: string[];
}

export interface NoteUpdateInput {
  title?: string;
  content?: string;
  documentTitle?: string;
  sourceUrl?: string;
  tags?: string[];
}

export interface UpdateAssetInfo {
  name: string;
  size: number;
  downloadUrl: string;
  sha256: string | null;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseNotes: string;
  publishedAt: string;
  htmlUrl: string;
  matchedAsset: UpdateAssetInfo | null;
  fallbackAssets: UpdateAssetInfo[];
  checkedAt: string;
}

export type UpdateDownloadState =
  | 'idle'
  | 'backing_up'
  | 'downloading'
  | 'verifying'
  | 'completed'
  | 'error'
  | 'cancelled';

export interface UpdateDownloadStatus {
  state: UpdateDownloadState;
  version: string | null;
  fileName: string | null;
  filePath: string | null;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  backupFileName: string | null;
  usedMirror: boolean;
  error: string | null;
}

export type RegionOcrMode = 'fast-text' | 'ai-table' | 'ai-log' | 'ai-figure';

export interface RegionOcrRequest {
  imageBase64: string;
  mode: RegionOcrMode;
}

export interface RegionOcrResult {
  mode: RegionOcrMode;
  engine: 'mac-vision' | 'cloud-vlm';
  engineLabel: string;
  text: string;
  markdown: string;
  note?: string;
}
