import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AppSettings, RegionOcrMode, RegionOcrRequest, RegionOcrResult } from '../../shared/types.js';
import { ensureMacOcrBinary } from './docParsers.js';
import { isLocalOpenAIEndpoint } from './llm.js';

const execFileAsync = promisify(execFile);

export const REGION_OCR_MAX_BYTES = 8 * 1024 * 1024;

const VALID_REGION_MODES = new Set<RegionOcrMode>([
  'fast-text',
  'ai-table',
  'ai-log',
  'ai-figure',
]);

export interface DecodedRegionImage {
  buffer: Buffer;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  ext: 'png' | 'jpg' | 'webp';
}

export interface RegionOcrDeps {
  platform?: NodeJS.Platform;
  runVisionOcr?: (imageBuf: Buffer, ext: 'png' | 'jpg' | 'webp') => Promise<string>;
  runCloudVlm?: (
    imageBuf: Buffer,
    mimeType: 'image/png' | 'image/jpeg' | 'image/webp',
    mode: RegionOcrMode,
    settings: AppSettings
  ) => Promise<string>;
}

/** 检测原始缓冲区魔数并返回规范 MIME 与扩展名，仅允许 PNG、JPEG 和 WebP。 */
function detectImageFormat(buf: Buffer): Omit<DecodedRegionImage, 'buffer'> | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: 'png' };
  }

  // JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }

  return null;
}

/** 校验并解码框选区域图片的 Base64 数据，拒绝非图片或超过 8MB 的输入。 */
export function decodeAndValidateRegionImage(rawBase64: string): DecodedRegionImage {
  if (typeof rawBase64 !== 'string' || !rawBase64.trim()) {
    throw new Error('缺少待识别的选区图片数据。');
  }

  const trimmed = rawBase64.trim();
  let b64Body = trimmed;
  const dataUrlMatch = trimmed.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,([\s\S]+)$/i);
  if (dataUrlMatch) {
    b64Body = dataUrlMatch[2];
  } else if (/^data:/i.test(trimmed)) {
    throw new Error('选区图片 Data URL 格式无效，仅支持 PNG、JPEG 或 WebP Base64。');
  }

  const normalizedB64 = b64Body.replace(/\s+/g, '');
  if (
    !normalizedB64 ||
    normalizedB64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(normalizedB64)
  ) {
    throw new Error('选区图片 Base64 编码格式无效。');
  }

  const estimatedBytes = Math.floor((normalizedB64.length * 3) / 4);
  if (estimatedBytes > REGION_OCR_MAX_BYTES + 1024) {
    throw new Error('选区图片体积超过 8MB 上限，请缩小框选范围后重试。');
  }

  const buffer = Buffer.from(normalizedB64, 'base64');
  if (buffer.length === 0) {
    throw new Error('选区图片内容为空。');
  }
  if (buffer.length > REGION_OCR_MAX_BYTES) {
    throw new Error('选区图片体积超过 8MB 上限，请缩小框选范围后重试。');
  }

  const format = detectImageFormat(buffer);
  if (!format) {
    throw new Error('选区图片仅支持 PNG、JPEG 或 WebP 格式。');
  }

  return {
    buffer,
    mimeType: format.mimeType,
    ext: format.ext,
  };
}

/** 根据识别模式构造多模态视觉模型专用提示词。 */
export function buildRegionOcrPrompt(mode: RegionOcrMode): string {
  if (mode === 'ai-table') {
    return [
      'You are an expert academic paper and technical document analyst.',
      'Transcribe the table in this image into an accurate GitHub-Flavored Markdown table.',
      'Preserve every column header, row label, metric number, percentage, unit, and bolded best result.',
      'Do not omit rows or invent missing cells; use "-" if a cell is empty.',
      'After the Markdown table, leave one blank line and output "**表格要点：**" followed by 2 to 3 concise Chinese bullet points summarizing key comparisons or findings.',
    ].join('\n');
  }

  if (mode === 'ai-log') {
    return [
      'You are an expert systems engineer.',
      'Transcribe all terminal logs, stack traces, JSON payloads, or code snippets in this image verbatim inside a fenced Markdown code block (use ```log or the exact language tag if obvious).',
      'Pay strict attention to monospace lookalikes (0 vs O, 1 vs l vs I), symbols, indentation, and timestamps.',
      'After the code block, leave one blank line and output "**日志解析：**" followed by concise Chinese bullet points explaining errors, warnings, or key fields.',
    ].join('\n');
  }

  if (mode === 'ai-figure') {
    return [
      'You are an expert technical paper reader.',
      'Extract key English labels, component names, equations, and flow relationships shown in this figure as a structured Markdown bullet list.',
      'Then leave one blank line and output "**图解说明：**" followed by 2 to 3 concise Chinese sentences explaining the architecture or workflow.',
    ].join('\n');
  }

  return 'Transcribe all readable English/Chinese text, headings, labels, and numbers in this cropped image accurately in reading order. Output plain text only, without commentary.';
}

/** 调用 macOS 原生 Swift Vision CLI 对单张选区图片执行离线 OCR。 */
async function runMacVisionSingleImageOcr(
  imageBuf: Buffer,
  ext: 'png' | 'jpg' | 'webp'
): Promise<string> {
  const binPath = await ensureMacOcrBinary();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'syntaxdesk-region-ocr-'));
  const imgPath = path.join(tmpDir, `region.${ext}`);

  try {
    await fs.writeFile(imgPath, imageBuf);
    const { stdout } = await execFileAsync(binPath, ['ocr-image', imgPath], {
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as { text?: string };
    return (parsed.text ?? '').trim();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 调用已配置的 Gemini 或 OpenAI 兼容（含本机 Ollama）多模态视觉模型识别选区图片。 */
async function runCloudRegionVlm(
  imageBuf: Buffer,
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp',
  mode: RegionOcrMode,
  settings: AppSettings
): Promise<string> {
  const base64 = imageBuf.toString('base64');
  const prompt = buildRegionOcrPrompt(mode);

  if (settings.llmProvider === 'gemini') {
    const apiKey = settings.geminiApiKey.trim();
    if (!apiKey) {
      throw new Error('请先在设置中填写 Gemini API Key，以启用 AI 表格/日志/图解识别。');
    }
    const model = settings.geminiModel.trim() || 'gemini-2.5-flash';
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(60000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [{ text: prompt }, { inlineData: { mimeType, data: base64 } }],
            },
          ],
          generationConfig: { temperature: 0.1 },
        }),
      }
    );
    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      throw new Error(`Gemini 区域识图失败（HTTP ${resp.status}）：${body.slice(0, 180)}`);
    }
    const data = (await resp.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? '';
  }

  const baseUrl = (settings.openaiBaseUrl.trim() || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const isLocal = isLocalOpenAIEndpoint(baseUrl);
  const rawKey = settings.openaiApiKey.trim();
  if (!rawKey && !isLocal) {
    throw new Error('请先在设置中填写支持视觉的 API Key（或配置本机 Ollama 视觉模型），以启用 AI 识别。');
  }
  const apiKey = rawKey || 'local-llm';
  const model = settings.openaiModel.trim() || (isLocal ? 'qwen2.5vl:7b' : 'gpt-4o-mini');
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;

  const resp = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(60000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64}` } },
          ],
        },
      ],
    }),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`视觉模型区域识图失败（HTTP ${resp.status}）：${body.slice(0, 180)}`);
  }
  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content?.trim() ?? '';
}

/** 从 AI 输出的 Markdown 中提取干净纯文本，便于直接送入左右伴读进行提词、翻译与语法精析。 */
export function extractPlainTextForWorkbench(markdown: string): string {
  if (!markdown.trim()) return '';
  const cleanedLines: string[] = [];

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] !== '') {
        cleanedLines.push('');
      }
      continue;
    }
    // 跳过代码围栏与 Markdown 表格对齐分隔行
    if (/^```/.test(line)) continue;
    if (/^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(line)) continue;

    let plain = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1');

    if (plain.includes('|')) {
      plain = plain
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(' · ');
    }

    if (plain.trim()) {
      cleanedLines.push(plain.trim());
    }
  }

  return cleanedLines.join('\n').trim();
}

/** 对网页选区截图执行离线极速提字或 AI 表格/日志/图解识别。 */
export async function recognizeRegionImage(
  settings: AppSettings,
  req: RegionOcrRequest,
  deps?: RegionOcrDeps
): Promise<RegionOcrResult> {
  const mode = req.mode;
  if (!VALID_REGION_MODES.has(mode)) {
    throw new Error(`不支持的识图模式：${String(mode)}`);
  }

  const decoded = decodeAndValidateRegionImage(req.imageBase64);
  const platform = deps?.platform ?? process.platform;
  const runVision = deps?.runVisionOcr ?? runMacVisionSingleImageOcr;
  const runVlm = deps?.runCloudVlm ?? runCloudRegionVlm;

  if (mode === 'fast-text') {
    if (platform === 'darwin') {
      const text = await runVision(decoded.buffer, decoded.ext);
      return {
        mode,
        engine: 'mac-vision',
        engineLabel: 'macOS Vision 离线识别',
        text,
        markdown: text,
        note: text
          ? undefined
          : '未在选区中识别到清晰文字，可尝试放大框选范围或切换为 AI 识图。',
      };
    }

    const fallbackText = await runVlm(decoded.buffer, decoded.mimeType, 'fast-text', settings);
    return {
      mode,
      engine: 'cloud-vlm',
      engineLabel: '视觉模型极速提字',
      text: fallbackText,
      markdown: fallbackText,
      note: '当前系统不支持 macOS 原生离线 OCR，已自动使用视觉模型识别。',
    };
  }

  const markdown = await runVlm(decoded.buffer, decoded.mimeType, mode, settings);
  const text = extractPlainTextForWorkbench(markdown) || markdown;
  const engineLabel =
    settings.llmProvider === 'gemini'
      ? `Gemini 视觉 (${settings.geminiModel.trim() || 'gemini-2.5-flash'})`
      : `AI 视觉 (${settings.openaiModel.trim() || 'VLM'})`;

  return {
    mode,
    engine: 'cloud-vlm',
    engineLabel,
    text,
    markdown,
    note: text ? undefined : '模型未返回有效文本内容，可尝试重新框选更清晰区域。',
  };
}
