import type { NoteItem } from '../../shared/types.js';

/** 将单篇笔记导出为带 YAML Frontmatter 的 Obsidian/Notion 兼容 Markdown 文本。 */
export function exportSingleNoteAsMarkdown(note: NoteItem): string {
  const lines: string[] = [
    '---',
    `title: ${JSON.stringify(note.title)}`,
    `updated: ${JSON.stringify(note.updatedAt)}`,
  ];
  if (note.documentTitle) {
    lines.push(`document: ${JSON.stringify(note.documentTitle)}`);
  }
  if (note.sourceUrl) {
    lines.push(`source: ${JSON.stringify(note.sourceUrl)}`);
  }
  if (note.tags.length > 0) {
    lines.push(`tags: [${note.tags.map((t) => JSON.stringify(t)).join(', ')}]`);
  }
  lines.push('---', '');

  lines.push(`# ${note.title}`, '');
  if (note.documentTitle || note.sourceUrl) {
    const sourceLabel = note.sourceUrl
      ? `[${note.documentTitle || note.sourceUrl}](${note.sourceUrl})`
      : `《${note.documentTitle}》`;
    lines.push(`> 来源：${sourceLabel}`, '');
  }

  if (note.content.trim()) {
    lines.push(note.content.trimEnd(), '');
  }

  return lines.join('\n');
}

/** 将多篇笔记合并导出为一份结构化 Markdown 文档。 */
export function exportNotesAsMarkdown(notes: NoteItem[]): string {
  const dateStr = new Date().toISOString().slice(0, 10);
  const lines: string[] = [
    '# SyntaxDesk 笔记库导出',
    '',
    `> 导出日期：${dateStr} · 共 ${notes.length} 篇笔记`,
    '',
  ];

  if (notes.length === 0) {
    lines.push('当前筛选条件下暂无笔记记录。', '');
    return lines.join('\n');
  }

  notes.forEach((note, idx) => {
    if (idx > 0) {
      lines.push('---', '');
    }
    lines.push(`## ${note.title}`, '');
    const metaParts: string[] = [];
    if (note.documentTitle || note.sourceUrl) {
      metaParts.push(
        note.sourceUrl
          ? `来源：[${note.documentTitle || note.sourceUrl}](${note.sourceUrl})`
          : `来源：《${note.documentTitle}》`
      );
    } else {
      metaParts.push('类型：自由笔记');
    }
    if (note.tags.length > 0) {
      metaParts.push(`标签：${note.tags.map((t) => `\`${t}\``).join(' ')}`);
    }
    metaParts.push(`更新：${note.updatedAt.slice(0, 16).replace('T', ' ')}`);
    lines.push(`_${metaParts.join(' · ')}_`, '');
    if (note.content.trim()) {
      lines.push(note.content.trimEnd(), '');
    }
  });

  return lines.join('\n');
}

/** 清理笔记标题中的非法路径字符并生成安全 .md 下载文件名。 */
export function sanitizeNoteFilename(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  return cleaned ? `${cleaned}.md` : 'syntaxdesk-note.md';
}

/** 构造兼容 UTF-8 中文文件名的 HTTP Content-Disposition 下载响应头。 */
export function buildContentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '') || 'note.md';
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
