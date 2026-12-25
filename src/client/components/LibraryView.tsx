import { useMemo, useState } from 'react';
import {
  BookOpen,
  Clock,
  FileText,
  Globe,
  Loader2,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { DocWebPoint, DocumentDetail, DocumentSummary } from '../../shared/types.js';
import { api } from '../api.js';
import { EditDocumentModal } from './EditDocumentModal.js';

interface LibraryViewProps {
  documents: DocumentSummary[];
  docWebMap?: Record<string, DocWebPoint>;
  onOpenDocument: (id: string) => void;
  onRefreshDocuments: () => Promise<void>;
  onDocumentUpdated: (doc: DocumentDetail) => Promise<void> | void;
  onDocumentDeleted?: (id: string, sourceRef?: string) => void;
}

type ImportTab = 'url' | 'text' | 'file';

type SourceFilter = 'all' | 'url' | 'file' | 'text';

/** 书架首页组件：负责宽幅多列文档列表管理以及网页、文本与多格式文件导入。 */
export function LibraryView({
  documents,
  docWebMap,
  onOpenDocument,
  onRefreshDocuments,
  onDocumentUpdated,
  onDocumentDeleted,
}: LibraryViewProps) {
  const [tab, setTab] = useState<ImportTab>('url');
  const [urlInput, setUrlInput] = useState('');
  const [urlTitle, setUrlTitle] = useState('');
  const [textTitle, setTextTitle] = useState('');
  const [textContent, setTextContent] = useState('');
  const [textFormat, setTextFormat] = useState<'auto' | 'text' | 'markdown' | 'html'>('auto');
  const [searchQuery, setSearchQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [editingDoc, setEditingDoc] = useState<DocumentDetail | null>(null);
  const [loadingEditId, setLoadingEditId] = useState<string | null>(null);

  const isDesktop = typeof window !== 'undefined' && Boolean(window.syntaxdeskDesktop?.isElectron);

  /** 导入网页 URL 并在成功后直接打开阅读视图。 */
  const handleImportUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const { document } = await api.importUrl(urlInput, urlTitle || undefined, isDesktop);
      setUrlInput('');
      setUrlTitle('');
      await onRefreshDocuments();
      onOpenDocument(document.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '抓取失败');
    } finally {
      setSubmitting(false);
    }
  };

  /** 导入粘贴的文本/Markdown/HTML 正文内容。 */
  const handleImportText = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const { document } = await api.importText(
        textContent,
        textFormat,
        textTitle || undefined
      );
      setTextTitle('');
      setTextContent('');
      await onRefreshDocuments();
      onOpenDocument(document.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '导入失败');
    } finally {
      setSubmitting(false);
    }
  };

  /** 上传本地文档文件并导入书架。 */
  const handleFileUpload = async (file: File | undefined) => {
    if (!file) return;
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const { document, notice } = await api.importFile(file);
      if (notice) {
        window.sessionStorage.setItem(`rc_notice_${document.id}`, notice);
      }
      await onRefreshDocuments();
      onOpenDocument(document.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '文件导入失败');
    } finally {
      setSubmitting(false);
    }
  };

  /** 确认并从书架删除指定文档，并通知外层重置关联阅读或网页伴读态。 */
  const handleDelete = async (id: string, title: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!window.confirm(`确定从书架移除《${title}》吗？`)) return;
    const targetDoc = documents.find((d) => d.id === id);
    await api.deleteDocument(id);
    onDocumentDeleted?.(id, targetDoc?.sourceRef);
    await onRefreshDocuments();
  };

  /** 加载文档完整内容并打开正文编辑弹窗。 */
  const handleOpenEdit = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setLoadingEditId(id);
    setErrorMsg(null);
    try {
      const { document } = await api.getDocument(id);
      setEditingDoc(document);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载文档失败');
    } finally {
      setLoadingEditId(null);
    }
  };

  /** 按文档来源类型与文件格式返回展示徽章文案与配色类名。 */
  const sourceBadge = (doc: DocumentSummary) => {
    switch (doc.sourceType) {
      case 'url':
        return { label: '网页', cls: 'bg-sky-100 text-sky-800' };
      case 'file': {
        const ext = (doc.originalFileExt || doc.sourceRef.match(/\.[a-z0-9]+$/i)?.[0] || '').toLowerCase();
        if (ext === '.pdf') return { label: 'PDF', cls: 'bg-rose-100 text-rose-800' };
        if (ext === '.docx') return { label: 'DOCX', cls: 'bg-blue-100 text-blue-800' };
        if (ext === '.epub') return { label: 'EPUB', cls: 'bg-purple-100 text-purple-800' };
        if (ext === '.md' || ext === '.markdown') return { label: 'MD', cls: 'bg-emerald-100 text-emerald-800' };
        if (ext === '.html' || ext === '.htm') return { label: 'HTML', cls: 'bg-teal-100 text-teal-800' };
        return { label: '文件', cls: 'bg-emerald-100 text-emerald-800' };
      }
      case 'sample':
        return { label: '示范', cls: 'bg-amber-100 text-amber-800' };
      default:
        return { label: '文本', cls: 'bg-stone-200 text-stone-700' };
    }
  };

  const filteredDocuments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return documents.filter((doc) => {
      if (sourceFilter === 'url' && doc.sourceType !== 'url') return false;
      if (sourceFilter === 'file' && doc.sourceType !== 'file') return false;
      if (sourceFilter === 'text' && doc.sourceType !== 'text' && doc.sourceType !== 'sample') {
        return false;
      }
      if (!q) return true;
      return (
        doc.title.toLowerCase().includes(q) || doc.sourceRef.toLowerCase().includes(q)
      );
    });
  }, [documents, searchQuery, sourceFilter]);

  return (
    <div className="mx-auto w-full max-w-[1800px] px-6 py-7 xl:px-10">
      <div className="flex flex-col gap-7 lg:flex-row lg:items-start">
        {/* Import Card（大屏锁定合理宽度并吸顶，不随视口过度拉宽变形） */}
        <section className="w-full shrink-0 lg:sticky lg:top-[76px] lg:w-[370px] xl:w-[400px]">
          <div className="rounded-2xl border border-stone-200/90 bg-white p-6 shadow-sm">
            <div className="mb-4 flex items-center gap-2">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-amber-100 text-amber-800">
                <Plus className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-base font-semibold text-stone-900">导入英文网页或文档</h2>
                <p className="text-xs text-stone-500">统一提取为纯净文章流，随时精读联动</p>
              </div>
            </div>

            <div className="mb-4 grid grid-cols-3 gap-1 rounded-xl bg-stone-100 p-1 text-xs font-medium">
              <button
                type="button"
                onClick={() => {
                  setTab('url');
                  setErrorMsg(null);
                }}
                className={`flex items-center justify-center gap-1.5 rounded-lg py-2 transition ${
                  tab === 'url' ? 'bg-white text-stone-900 shadow-xs' : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                <Globe className="h-3.5 w-3.5" />
                公开网址
              </button>
              <button
                type="button"
                onClick={() => {
                  setTab('text');
                  setErrorMsg(null);
                }}
                className={`flex items-center justify-center gap-1.5 rounded-lg py-2 transition ${
                  tab === 'text' ? 'bg-white text-stone-900 shadow-xs' : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                <FileText className="h-3.5 w-3.5" />
                粘贴正文
              </button>
              <button
                type="button"
                onClick={() => {
                  setTab('file');
                  setErrorMsg(null);
                }}
                className={`flex items-center justify-center gap-1.5 rounded-lg py-2 transition ${
                  tab === 'file' ? 'bg-white text-stone-900 shadow-xs' : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                <Upload className="h-3.5 w-3.5" />
                上传文件
              </button>
            </div>

            {errorMsg && (
              <div className="mb-4 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs leading-relaxed text-rose-700">
                {errorMsg}
              </div>
            )}

            {tab === 'url' && (
              <form onSubmit={handleImportUrl} className="space-y-3">
                <div>
                  <label className="mb-1 block text-xs font-medium text-stone-700">
                    英文网页 URL
                  </label>
                  <input
                    type="url"
                    required
                    value={urlInput}
                    onChange={(e) => setUrlInput(e.target.value)}
                    placeholder="https://developer.mozilla.org/en-US/..."
                    className="w-full rounded-xl border border-stone-300 bg-stone-50/50 px-3 py-2 text-sm text-stone-900 outline-none focus:border-amber-600 focus:bg-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-stone-700">
                    自定义标题（可选，留空自动抓取页面标题）
                  </label>
                  <input
                    type="text"
                    value={urlTitle}
                    onChange={(e) => setUrlTitle(e.target.value)}
                    placeholder="例如：MDN Event Loop 精读"
                    className="w-full rounded-xl border border-stone-300 bg-stone-50/50 px-3 py-2 text-sm text-stone-900 outline-none focus:border-amber-600 focus:bg-white"
                  />
                </div>
                <p className="rounded-lg bg-stone-50 px-3 py-2 text-[11px] leading-relaxed text-stone-500">
                  {isDesktop
                    ? '当前运行在桌面版：添加网址后将直接以原网页浏览器模式打开，100% 保留原样式，支持直接点击 Next 翻页与页面内人机验证。'
                    : '提示：如需 100% 原网页排版与直接点击 Next 翻页，请运行 pnpm desktop 使用桌面版；在网页版遇到人机验证或登录页可使用 extension/ 伴侣扩展导入。'}
                </p>
                <button
                  type="submit"
                  disabled={submitting}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-stone-900 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-stone-800 disabled:opacity-60"
                >
                  {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Globe className="h-4 w-4" />}
                  {submitting ? '正在抓取并清洗正文...' : '抓取并开始精读'}
                </button>
              </form>
            )}

            {tab === 'text' && (
              <form onSubmit={handleImportText} className="space-y-3">
                <div className="grid grid-cols-3 gap-2">
                  <div className="col-span-2">
                    <label className="mb-1 block text-xs font-medium text-stone-700">
                      文章标题（可选）
                    </label>
                    <input
                      type="text"
                      value={textTitle}
                      onChange={(e) => setTextTitle(e.target.value)}
                      placeholder="留空则自动取首句/一级标题"
                      className="w-full rounded-xl border border-stone-300 bg-stone-50/50 px-3 py-2 text-sm text-stone-900 outline-none focus:border-amber-600 focus:bg-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-stone-700">格式</label>
                    <select
                      value={textFormat}
                      onChange={(e) =>
                        setTextFormat(e.target.value as 'auto' | 'text' | 'markdown' | 'html')
                      }
                      className="w-full rounded-xl border border-stone-300 bg-stone-50/50 px-2.5 py-2 text-sm text-stone-900 outline-none focus:border-amber-600 focus:bg-white"
                    >
                      <option value="auto">自动识别</option>
                      <option value="text">纯文本</option>
                      <option value="markdown">Markdown</option>
                      <option value="html">HTML源码</option>
                    </select>
                  </div>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-stone-700">
                    英文内容（支持直接粘贴网页段落、Markdown 或 HTML）
                  </label>
                  <textarea
                    required
                    rows={7}
                    value={textContent}
                    onChange={(e) => setTextContent(e.target.value)}
                    placeholder="Paste English article, IELTS reading passage, or Markdown here..."
                    className="w-full rounded-xl border border-stone-300 bg-stone-50/50 px-3 py-2 text-sm leading-relaxed text-stone-900 outline-none focus:border-amber-600 focus:bg-white"
                  />
                </div>
                <button
                  type="submit"
                  disabled={submitting}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-stone-900 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-stone-800 disabled:opacity-60"
                >
                  {submitting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Sparkles className="h-4 w-4" />
                  )}
                  {submitting ? '正在分段与分句...' : '导入并开始精读'}
                </button>
              </form>
            )}

            {tab === 'file' && (
              <div className="space-y-3">
                <label
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    handleFileUpload(e.dataTransfer.files[0]);
                  }}
                  className={`flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed px-4 py-10 text-center transition ${
                    dragOver
                      ? 'border-amber-500 bg-amber-50/60'
                      : 'border-stone-300 bg-stone-50/70 hover:border-stone-400'
                  }`}
                >
                  <Upload className="mb-2 h-7 w-7 text-stone-500" />
                  <p className="text-sm font-medium text-stone-800">
                    点击选择或拖入本地文件
                  </p>
                  <p className="mt-1 text-xs text-stone-500">
                    支持 <span className="font-mono">.pdf</span>（原版高清 + 框选识图 OCR）/ <span className="font-mono">.docx</span> /{' '}
                    <span className="font-mono">.epub</span> / <span className="font-mono">.md</span> /{' '}
                    <span className="font-mono">.txt</span> / <span className="font-mono">.html</span>
                  </p>
                  <p className="mt-1 text-[11px] text-amber-700/90">
                    上传后默认保留原文档版面阅读，可随时一键切换「纯净精读」
                  </p>
                  <input
                    type="file"
                    accept=".md,.markdown,.txt,.html,.htm,.pdf,.docx,.epub"
                    className="hidden"
                    onChange={(e) => handleFileUpload(e.target.files?.[0])}
                  />
                </label>
                {submitting && (
                  <div className="flex items-center justify-center gap-2 text-xs text-stone-600">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    正在解析文件内容（扫描版 PDF 将自动触发 OCR）...
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

        {/* Reading History / Bookshelf（吃满大屏剩余宽度，自适应 1→2→3 列卡片网格） */}
        <section className="min-w-0 flex-1">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-stone-900">我的精读书架</h2>
              <p className="text-xs text-stone-500">
                共 {documents.length} 篇文档
                {filteredDocuments.length !== documents.length
                  ? `（当前筛选 ${filteredDocuments.length} 篇）`
                  : ''}
                ，自动记住上次阅读位置
              </p>
            </div>

            {documents.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-stone-400" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜索标题或来源..."
                    className="w-44 rounded-xl border border-stone-200 bg-white py-1.5 pr-7 pl-7 text-xs text-stone-800 outline-none focus:border-amber-600 sm:w-56"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      title="清空搜索"
                      className="absolute top-2 right-2 text-stone-400 hover:text-stone-700"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                <div className="flex items-center rounded-xl border border-stone-200 bg-white p-0.5 text-[11px]">
                  {[
                    { id: 'all' as const, label: '全部' },
                    { id: 'url' as const, label: '网页' },
                    { id: 'file' as const, label: '文件' },
                    { id: 'text' as const, label: '文本' },
                  ].map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setSourceFilter(item.id)}
                      className={`rounded-lg px-2.5 py-1 font-medium transition ${
                        sourceFilter === item.id
                          ? 'bg-stone-900 text-white'
                          : 'text-stone-600 hover:bg-stone-100'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {documents.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-stone-300 bg-white/70 p-12 text-center text-sm text-stone-500">
              书架空空如也，从左侧导入一篇文章开始精读吧。
            </div>
          ) : filteredDocuments.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-stone-300 bg-white/70 p-10 text-center text-xs text-stone-500">
              当前搜索或来源筛选下暂无匹配文档，可清空筛选条件查看全部。
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2 2xl:grid-cols-3">
              {filteredDocuments.map((doc) => {
                const badge = sourceBadge(doc);
                const isWebDoc = doc.sourceType === 'url';
                const webPoint = isWebDoc ? docWebMap?.[doc.id] : undefined;
                const visitedCount = webPoint?.visitedUrls?.length ?? (webPoint?.url ? 1 : 0);
                const detectedTotal = webPoint?.totalPages ?? 0;
                const hasSiteEstimate = isWebDoc && detectedTotal >= 2 && visitedCount > 0;
                const effectiveTotal = hasSiteEstimate ? Math.max(detectedTotal, visitedCount) : 0;
                const pagePct = Math.round(
                  ((webPoint ? webPoint.scrollRatio : doc.progressRatio) || 0) * 100
                );
                const barPct = hasSiteEstimate
                  ? Math.min(100, Math.round((visitedCount / effectiveTotal) * 100))
                  : pagePct;
                const progressText = isWebDoc
                  ? hasSiteEstimate
                    ? `已读 ${visitedCount} / ${effectiveTotal} 页 · ${barPct}%`
                    : visitedCount > 1
                      ? `已读 ${visitedCount} 页 · 本页 ${pagePct}%`
                      : `进度 ${pagePct}%`
                  : `进度 ${barPct}%`;
                const barTitle = isWebDoc
                  ? hasSiteEstimate
                    ? '基于文档站目录估算的整站阅读进度'
                    : visitedCount > 1
                      ? '当前停留子页滚动进度'
                      : '当前网页滚动进度'
                  : '文章总体阅读进度';
                const lastSubpageLabel =
                  isWebDoc &&
                  webPoint &&
                  ((webPoint.pageTitle && webPoint.pageTitle !== doc.title) ||
                    (webPoint.url && webPoint.url !== doc.sourceRef))
                    ? webPoint.pageTitle || webPoint.url
                    : '';
                return (
                  <div
                    key={doc.id}
                    onClick={() => onOpenDocument(doc.id)}
                    className="group flex h-full cursor-pointer flex-col justify-between rounded-2xl border border-stone-200/90 bg-white p-4 shadow-xs transition hover:border-amber-400 hover:shadow-md"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="mb-1.5 flex items-center gap-2">
                          <span
                            className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${badge.cls}`}
                          >
                            {badge.label}
                          </span>
                          <span className="truncate text-xs text-stone-400">{doc.sourceRef}</span>
                        </div>
                        <h3 className="truncate text-base font-semibold text-stone-900 group-hover:text-amber-800">
                          {doc.title}
                        </h3>
                        <div className="mt-2 flex flex-wrap items-center gap-4 text-xs text-stone-500">
                          <span className="flex items-center gap-1">
                            <BookOpen className="h-3.5 w-3.5" />
                            {doc.wordCount} 词 · {doc.sentenceCount} 句
                          </span>
                          <span className="flex items-center gap-1">
                            <Clock className="h-3.5 w-3.5" />
                            {progressText}
                          </span>
                        </div>
                        {lastSubpageLabel && (
                          <div className="mt-1.5 truncate text-xs text-amber-700/90">
                            上次停在：{lastSubpageLabel}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={(e) => handleOpenEdit(doc.id, e)}
                          title="编辑标题与内容"
                          className="rounded-lg p-1.5 text-stone-500 transition hover:bg-amber-50 hover:text-amber-700"
                        >
                          {loadingEditId === doc.id ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <Pencil className="h-4 w-4" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => handleDelete(doc.id, doc.title, e)}
                          title="删除文档"
                          className="rounded-lg p-1.5 text-stone-400 transition hover:bg-rose-50 hover:text-rose-600"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>

                    <div
                      title={barTitle}
                      className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-stone-100"
                    >
                      <div
                        className="h-full rounded-full bg-amber-500 transition-all"
                        style={{ width: `${Math.max(barPct, 2)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {editingDoc && (
        <EditDocumentModal
          document={editingDoc}
          onClose={() => setEditingDoc(null)}
          onSaved={onDocumentUpdated}
        />
      )}
    </div>
  );
}
