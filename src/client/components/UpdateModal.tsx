import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
  Rocket,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import type { UpdateCheckResult, UpdateDownloadStatus } from '../../shared/types.js';
import { api } from '../api.js';

interface UpdateModalProps {
  open: boolean;
  updateInfo: UpdateCheckResult | null;
  isDesktop: boolean;
  platform?: string;
  onSkipVersion: (version: string) => Promise<void>;
  onClose: () => void;
}

/** 将字节数格式化为易读的 MB 文本。 */
function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 将 ISO 发布时间格式化为简洁的本地日期字符串。 */
function formatPublishDate(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

/** 根据当前操作系统生成安装完成后的 1 行友好指引文案。 */
function getInstallGuideHint(platform?: string): string {
  if (platform === 'darwin') {
    return '打开 DMG 后将 SyntaxDesk 拖入 Applications 覆盖原应用重开即可（本地书架、词库与笔记自动保留；若首次打开提示拦截，请在「系统设置 → 隐私与安全性」点「仍要打开」）。';
  }
  if (platform === 'win32') {
    return '安装向导启动后按提示覆盖安装即可，本地书架、词库与笔记数据会自动完整保留。';
  }
  return '已在文件管理器中定位新安装包，直接运行 AppImage 或使用 dpkg 安装即可，本地数据会自动保留。';
}

/** 应用内软件更新弹窗：展示新版变更说明、安全快照备份状态、流式下载进度与一键拉起安装向导。 */
export function UpdateModal({
  open,
  updateInfo,
  isDesktop,
  platform,
  onSkipVersion,
  onClose,
}: UpdateModalProps) {
  const [useMirror, setUseMirror] = useState(false);
  const [status, setStatus] = useState<UpdateDownloadStatus | null>(null);
  const [starting, setStarting] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [skipping, setSkipping] = useState(false);
  const [uiNotice, setUiNotice] = useState<string | null>(null);

  const isBusy =
    starting ||
    status?.state === 'backing_up' ||
    status?.state === 'downloading' ||
    status?.state === 'verifying';

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api
      .getUpdateDownloadStatus()
      .then((res) => {
        if (cancelled) return;
        if (res.version && updateInfo && res.version === updateInfo.latestVersion) {
          setStatus(res);
          setUseMirror(res.usedMirror);
        } else if (res.state === 'backing_up' || res.state === 'downloading' || res.state === 'verifying') {
          setStatus(res);
          setUseMirror(res.usedMirror);
        } else {
          setStatus(null);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, updateInfo]);

  useEffect(() => {
    if (!open) return;
    const shouldPoll =
      status?.state === 'backing_up' ||
      status?.state === 'downloading' ||
      status?.state === 'verifying';
    if (!shouldPoll) return;

    const timer = window.setInterval(() => {
      api
        .getUpdateDownloadStatus()
        .then((res) => {
          setStatus(res);
        })
        .catch(() => {});
    }, 600);
    return () => window.clearInterval(timer);
  }, [open, status?.state]);

  if (!open || !updateInfo) return null;

  const activePlatform =
    platform || (typeof window !== 'undefined' ? window.syntaxdeskDesktop?.platform : '') || '';
  const matchedAsset = updateInfo.matchedAsset;
  const publishDate = formatPublishDate(updateInfo.publishedAt);
  const isCompletedForLatest =
    status?.state === 'completed' &&
    Boolean(status.filePath) &&
    status.version === updateInfo.latestVersion;

  /** 触发服务端备份当前数据库并开始流式下载安装包。 */
  const handleStartDownload = async () => {
    if (!matchedAsset || isBusy) return;
    setStarting(true);
    setUiNotice(null);
    try {
      const next = await api.startUpdateDownload({
        assetName: matchedAsset.name,
        useMirror,
      });
      setStatus(next);
    } catch (err) {
      setUiNotice(err instanceof Error ? err.message : '启动更新下载失败，请稍后重试。');
    } finally {
      setStarting(false);
    }
  };

  /** 取消正在进行的更新安装包下载任务。 */
  const handleCancelDownload = async () => {
    try {
      const next = await api.cancelUpdateDownload();
      setStatus(next);
    } catch {
      // 忽略取消瞬时异常
    }
  };

  /** 通过 Electron 安全白名单拉起已下载校验完成的安装包。 */
  const handleOpenInstaller = async () => {
    if (!status?.filePath || launching) return;
    setLaunching(true);
    setUiNotice(null);
    try {
      if (isDesktop && window.syntaxdeskDesktop?.openInstaller) {
        const res = await window.syntaxdeskDesktop.openInstaller(status.filePath);
        if (!res.ok) {
          setUiNotice('拉起安装包失败，请点击右侧「在文件夹中显示」手动打开。');
        } else if (res.action === 'reveal') {
          setUiNotice('已在系统文件管理器中定位安装包，双击即可完成更新。');
        }
      } else {
        setUiNotice(`安装包已保存至本地：${status.filePath}`);
      }
    } finally {
      setLaunching(false);
    }
  };

  /** 在系统文件管理器中定位已下载的安装包文件。 */
  const handleRevealInFolder = async () => {
    if (!status?.filePath) return;
    if (isDesktop && window.syntaxdeskDesktop?.openInFolder) {
      await window.syntaxdeskDesktop.openInFolder(status.filePath);
    }
  };

  /** 打开官方 GitHub Releases 发布页作为浏览器兜底方案。 */
  const handleOpenReleasePage = async () => {
    const url = updateInfo.htmlUrl;
    if (isDesktop && window.syntaxdeskDesktop?.openExternal) {
      const ok = await window.syntaxdeskDesktop.openExternal(url);
      if (ok) return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  /** 复制当前平台匹配安装包的官方直链到剪贴板。 */
  const handleCopyDownloadUrl = async () => {
    const targetUrl = matchedAsset?.downloadUrl || updateInfo.htmlUrl;
    try {
      await navigator.clipboard.writeText(targetUrl);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      setUiNotice('复制失败，请直接点击「浏览器打开下载页」。');
    }
  };

  /** 将当前最新版本记入忽略列表并关闭更新提示弹窗。 */
  const handleSkip = async () => {
    if (skipping) return;
    setSkipping(true);
    try {
      await onSkipVersion(updateInfo.latestVersion);
      onClose();
    } finally {
      setSkipping(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-stone-900/50 p-4 backdrop-blur-xs">
      <div className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-stone-200 bg-white shadow-2xl">
        {/* 头部版本概览 */}
        <div className="flex items-start justify-between gap-3 border-b border-stone-200 bg-stone-50/80 px-6 py-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-amber-500 text-white">
                <Sparkles className="h-4 w-4" />
              </span>
              <h2 className="text-base font-bold text-stone-900">
                发现新版本 v{updateInfo.latestVersion}
              </h2>
            </div>
            <p className="text-xs text-stone-500">
              当前版本 <span className="font-mono text-stone-700">v{updateInfo.currentVersion}</span>
              {' → '}
              <span className="font-mono font-semibold text-amber-700">
                v{updateInfo.latestVersion}
              </span>
              {publishDate && <span className="ml-2 text-stone-400">发布于 {publishDate}</span>}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭更新弹窗"
            className="rounded-lg p-1.5 text-stone-400 transition hover:bg-stone-200/70 hover:text-stone-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 主体内容区 */}
        <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
          {/* 更新日志 */}
          <div className="space-y-1.5">
            <div className="text-xs font-semibold text-stone-700">本版更新内容</div>
            <div className="max-h-44 overflow-y-auto rounded-xl border border-stone-200 bg-stone-50/70 p-3.5 text-xs leading-relaxed whitespace-pre-wrap text-stone-700">
              {updateInfo.releaseNotes || '包含功能体验优化与稳定性修复，建议及时更新。'}
            </div>
          </div>

          {/* 匹配安装包与下载区 */}
          {matchedAsset ? (
            <div className="space-y-3 rounded-xl border border-stone-200 bg-white p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate font-mono text-xs font-semibold text-stone-900">
                    {matchedAsset.name}
                  </div>
                  <div className="mt-0.5 text-[11px] text-stone-500">
                    约 {formatMegabytes(matchedAsset.size)}
                    {matchedAsset.sha256 ? ' · 支持 SHA-256 完整性校验' : ''}
                  </div>
                </div>
                {!isCompletedForLatest && (
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-stone-600 select-none">
                    <input
                      type="checkbox"
                      checked={useMirror}
                      disabled={isBusy}
                      onChange={(e) => setUseMirror(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-stone-300 accent-amber-500"
                    />
                    使用镜像加速下载
                  </label>
                )}
              </div>

              {/* 自动备份成功安心提示 */}
              {status?.backupFileName && (
                <div className="flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                  <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-600" />
                  <span>
                    已自动备份当前数据库快照（
                    <span className="font-mono">{status.backupFileName}</span>
                    ），更新覆盖不影响本地数据。
                  </span>
                </div>
              )}

              {/* 下载进度条 */}
              {(status?.state === 'backing_up' ||
                status?.state === 'downloading' ||
                status?.state === 'verifying') && (
                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between text-xs text-stone-600">
                    <span className="inline-flex items-center gap-1.5 font-medium text-stone-800">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-600" />
                      {status.state === 'backing_up' && '正在创建升级前安全备份快照…'}
                      {status.state === 'downloading' &&
                        `正在下载安装包（${status.usedMirror ? '镜像加速' : 'GitHub 官方直连'}）…`}
                      {status.state === 'verifying' && '正在校验安装包体积与 SHA-256 完整性…'}
                    </span>
                    <span className="font-mono text-[11px] text-stone-500">
                      {status.state === 'downloading' || status.state === 'verifying'
                        ? `${formatMegabytes(status.downloadedBytes)} / ${formatMegabytes(
                            status.totalBytes || matchedAsset.size
                          )} (${status.percent}%)`
                        : ''}
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-stone-100">
                    <div
                      className="h-full rounded-full bg-amber-500 transition-all duration-300"
                      style={{
                        width: `${Math.max(
                          status.state === 'backing_up' ? 6 : 2,
                          Math.min(100, status.percent)
                        )}%`,
                      }}
                    />
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => void handleCancelDownload()}
                      className="rounded-lg border border-stone-200 px-2.5 py-1 text-xs text-stone-600 hover:bg-stone-100"
                    >
                      取消下载
                    </button>
                  </div>
                </div>
              )}

              {/* 下载完成区 */}
              {isCompletedForLatest && (
                <div className="space-y-2.5 pt-1">
                  <div className="flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                    <span>新版本安装包已下载并通过完整性校验，随时可以安装。</span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-stone-500">
                    {getInstallGuideHint(activePlatform)}
                  </p>
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    {isDesktop ? (
                      <>
                        <button
                          type="button"
                          disabled={launching}
                          onClick={() => void handleOpenInstaller()}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-stone-900 px-4 py-2 text-xs font-semibold text-white transition hover:bg-stone-800 disabled:opacity-60"
                        >
                          {launching ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Rocket className="h-3.5 w-3.5 text-amber-400" />
                          )}
                          打开安装向导
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRevealInFolder()}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-stone-300 bg-white px-3 py-2 text-xs font-medium text-stone-700 hover:bg-stone-100"
                        >
                          <FolderOpen className="h-3.5 w-3.5" />
                          在文件夹中显示
                        </button>
                      </>
                    ) : (
                      <div className="w-full rounded-lg bg-stone-50 px-3 py-2 font-mono text-[11px] break-all text-stone-700">
                        保存路径：{status.filePath}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* 错误或已取消提示 */}
              {status?.state === 'error' && status.error && (
                <div className="flex items-start gap-2 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{status.error}</span>
                </div>
              )}
              {status?.state === 'cancelled' && (
                <div className="rounded-lg bg-stone-100 px-3 py-2 text-xs text-stone-600">
                  已取消下载，你可以随时重新开始或改用浏览器下载。
                </div>
              )}
              {uiNotice && (
                <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  {uiNotice}
                </div>
              )}

              {/* 启动下载按钮 */}
              {!isBusy && !isCompletedForLatest && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleStartDownload()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-stone-900 px-4 py-2 text-xs font-semibold text-white transition hover:bg-stone-800"
                  >
                    <Download className="h-3.5 w-3.5 text-amber-400" />
                    {status?.state === 'error' ? '重新下载更新' : '立即下载更新'}
                  </button>
                  <span className="text-[11px] text-stone-400">
                    下载前将自动备份一份本地数据库快照
                  </span>
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-4 text-xs text-amber-900">
              未检测到与当前系统直接匹配的自动安装包，请点击下方「浏览器打开下载页」自行选择对应版本安装。
            </div>
          )}
        </div>

        {/* 底部兜底操作栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-200 bg-stone-50/70 px-6 py-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleOpenReleasePage()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              浏览器打开下载页
            </button>
            <button
              type="button"
              onClick={() => void handleCopyDownloadUrl()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-stone-200 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
            >
              {copiedUrl ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copiedUrl ? '已复制链接' : '复制下载直链'}
            </button>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={skipping}
              onClick={() => void handleSkip()}
              className="rounded-lg px-2.5 py-1.5 text-xs text-stone-500 hover:bg-stone-200/70 hover:text-stone-800 disabled:opacity-50"
            >
              忽略此版本
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
            >
              稍后再说
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
