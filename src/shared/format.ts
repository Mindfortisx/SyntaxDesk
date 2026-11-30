import type { DocumentBlock } from './types.js';

/** 将结构化文档块数组还原为可供编辑的 Markdown 文本。 */
export function blocksToEditableMarkdown(blocks: DocumentBlock[]): string {
  return blocks
    .map((block) => {
      switch (block.type) {
        case 'h1':
          return `# ${block.text}`;
        case 'h2':
          return `## ${block.text}`;
        case 'h3':
          return `### ${block.text}`;
        case 'blockquote':
          return block.text
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n');
        case 'li':
          return `- ${block.text}`;
        case 'code':
          return `\`\`\`\n${block.text}\n\`\`\``;
        default:
          return block.text;
      }
    })
    .join('\n\n');
}
