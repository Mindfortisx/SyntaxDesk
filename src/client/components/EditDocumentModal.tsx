import { useMemo, useState } from 'react';
import { Loader2, Save, X } from 'lucide-react';
import { blocksToEditableMarkdown } from '../../shared/format.js';
import type { DocumentDetail } from '../../shared/types.js';
import { api } from '../api.js';

interface EditDocumentModalProps {
  document: DocumentDetail;
  onClose: () => void;
  onSaved: (updated: DocumentDetail) => Promise<void> | void;
}

/** 编辑文档标题、来源引用与正文的模态弹窗组件。 */
export function EditDocumentModal({ document, onClose, onSaved }: EditDocumentModalProps) {
  const initialContent = useMemo(
    () => blocksToEditableMarkdown(document.blocks),
    [document.blocks]
  );

  const [title, setTitle] = useState(document.title);
  const [sourceRef, setSourceRef] = useState(document.sourceRef);
  const [content, setContent] = useState(initialContent);
  const [format, setFormat] = useState<'auto' | 'text' | 'markdown' | 'html'>('auto');
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const contentModified = content !== initialContent;

  /** 提交文档元信息及正文修改到后端保存。 */
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setErrorMsg('文章标题不能为空。');
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      const { document: updated } = await api.updateDocument(document.id, {
        title: title.trim(),
        sourceRef: sourceRef.trim(),
        ...(contentModified ? { content, format } : {}),
      });
      await onSaved(updated);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '保存修改失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/45 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-stone-200 bg-white shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-stone-200 px-6 py-4">
          <div>
            <h3 className="text-base font-semibold text-stone-900">编辑书架文档内容</h3>
            <p className="mt-0.5 text-xs text-stone-500">
              {contentModified
                ? '已修改正文：保存后会重新分段分句并刷新该文档的 AI 解析缓存。'
                : '仅改标题或来源说明时，会完整保留原有阅读进度与 AI 解析缓存。'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-stone-400 hover:bg-stone-100 hover:text-stone-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col overflow-y-auto p-6 space-y-4">
          {errorMsg && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
              {errorMsg}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-stone-700">文章标题</label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full rounded-xl border border-stone-300 bg-stone-50/50 px-3 py-2 text-sm text-stone-900 outline-none focus:border-amber-600 focus:bg-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-stone-700">正文解析格式</label>
              <select
                value={format}
                onChange={(e) =>
                  setFormat(e.target.value as 'auto' | 'text' | 'markdown' | 'html')
                }
                className="w-full rounded-xl border border-stone-300 bg-stone-50/50 px-2.5 py-2 text-sm text-stone-900 outline-none focus:border-amber-600 focus:bg-white"
              >
                <option value="auto">自动识别</option>
                <option value="markdown">Markdown</option>
                <option value="text">纯文本</option>
                <option value="html">HTML 源码</option>
              </select>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-stone-700">
              来源网址 / 备注
            </label>
            <input
              type="text"
              value={sourceRef}
              onChange={(e) => setSourceRef(e.target.value)}
              placeholder="URL 或自定义来源说明"
              className="w-full rounded-xl border border-stone-300 bg-stone-50/50 px-3 py-2 text-xs text-stone-800 outline-none focus:border-amber-600 focus:bg-white"
            />
          </div>

          <div className="flex flex-1 flex-col">
            <div className="mb-1 flex items-center justify-between">
              <label className="text-xs font-medium text-stone-700">
                正文内容（可直接粘贴新内容替换）
              </label>
              {contentModified && (
                <button
                  type="button"
                  onClick={() => setContent(initialContent)}
                  className="text-xs text-amber-700 hover:underline"
                >
                  还原正文改动
                </button>
              )}
            </div>
            <textarea
              rows={13}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              className="min-h-[240px] w-full flex-1 rounded-xl border border-stone-300 bg-stone-50/40 p-3 font-mono text-xs leading-relaxed text-stone-900 outline-none focus:border-amber-600 focus:bg-white"
            />
          </div>

          <div className="flex items-center justify-end gap-2.5 border-t border-stone-100 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-stone-200 px-4 py-2 text-xs font-medium text-stone-700 hover:bg-stone-100"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="flex items-center gap-1.5 rounded-xl bg-stone-900 px-4 py-2 text-xs font-medium text-white hover:bg-stone-800 disabled:opacity-60"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              {saving ? '保存中...' : '保存修改'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
