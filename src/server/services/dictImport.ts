import { Readable } from 'node:stream';
import readline from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';

const ECDICT_CSV_URL =
  'https://raw.githubusercontent.com/skywind3000/ECDICT/master/ecdict.csv';

/** ECDICT 词典原始 CSV 行数据结构。 */
interface EcdictRow {
  word: string;
  phonetic: string;
  definition: string;
  translation: string;
  pos: string;
  collins: number;
  oxford: number;
  tag: string;
  bnc: number;
  frq: number;
  exchange: string;
}

/** 按 RFC 4180 规则解析单行 CSV 字段（正确处理引号包裹的逗号与转义引号）。 */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

/** 将一行 ECDICT CSV 文本解析为词条对象，遇到表头或格式异常行返回 null。 */
export function parseEcdictCsvRow(line: string): EcdictRow | null {
  if (!line.trim()) return null;
  const cols = parseCsvLine(line);
  if (cols.length < 11) return null;

  const word = (cols[0] ?? '').trim();
  if (!word || word.toLowerCase() === 'word') return null;

  /** 将 ECDICT 字面量转义换行符还原为实际换行。 */
  const normalizeNewlines = (s: string) => s.replace(/\\n/g, '\n').trim();

  return {
    word,
    phonetic: (cols[1] ?? '').trim(),
    definition: normalizeNewlines(cols[2] ?? ''),
    translation: normalizeNewlines(cols[3] ?? ''),
    pos: (cols[4] ?? '').trim(),
    collins: Number.parseInt(cols[5] ?? '0', 10) || 0,
    oxford: Number.parseInt(cols[6] ?? '0', 10) || 0,
    tag: (cols[7] ?? '').trim(),
    bnc: Number.parseInt(cols[8] ?? '0', 10) || 0,
    frq: Number.parseInt(cols[9] ?? '0', 10) || 0,
    exchange: (cols[10] ?? '').trim(),
  };
}

/** 筛选保留核心考级词汇、高频及学术实词与形态变化关联词条。 */
function shouldKeepEcdictRow(row: EcdictRow): boolean {
  if (!/^[a-zA-Z][a-zA-Z'-]{0,44}$/.test(row.word)) return false;
  if (!row.translation && !row.definition) return false;
  if (row.tag) return true;
  if (row.oxford === 1 || row.collins >= 1) return true;
  if ((row.bnc > 0 && row.bnc <= 80000) || (row.frq > 0 && row.frq <= 80000)) return true;
  if (row.exchange.includes('0:')) return true;
  // 补充保留带中文释义的常规纯小写英文学术词汇（如 synergize、interpretability）
  if (/^[a-z]{3,28}$/.test(row.word) && row.translation.trim().length >= 2) return true;
  return false;
}

const SEED_WORDS: EcdictRow[] = [
  { word: 'era', phonetic: "'ɪərə", definition: 'a long period of history', translation: 'n. 时代, 年代', pos: 'n:100', collins: 4, oxford: 1, tag: 'gk cet4 ky', bnc: 1950, frq: 2100, exchange: 's:eras' },
  { word: 'dominate', phonetic: "'dɒmɪneɪt", definition: 'to control or have power over', translation: 'vt. 支配, 占优势\nvi. 处于支配地位', pos: 'v:100', collins: 4, oxford: 1, tag: 'gk cet4 cet6 ky toefl ielts', bnc: 2200, frq: 1850, exchange: 'd:dominated/p:dominated/i:dominating/3:dominates' },
  { word: 'dominated', phonetic: "'dɒmɪneɪtɪd", definition: '', translation: 'v. 支配, 控制（dominate的过去式和过去分词）', pos: 'v:100', collins: 0, oxford: 0, tag: '', bnc: 0, frq: 0, exchange: '0:dominate/1:dp' },
  { word: 'rapid', phonetic: "'ræpɪd", definition: 'happening quickly', translation: 'a. 迅速的, 飞快的', pos: 'a:100', collins: 4, oxford: 1, tag: 'zk gk cet4 ky', bnc: 1900, frq: 2000, exchange: '' },
  { word: 'increasingly', phonetic: "ɪn'kriːsɪŋlɪ", definition: 'more and more all the time', translation: 'adv. 越来越多地, 渐增地', pos: 'r:100', collins: 4, oxford: 1, tag: 'cet4 cet6 ky ielts', bnc: 1400, frq: 1500, exchange: '' },
  { word: 'deliberate', phonetic: "dɪ'lɪbərət", definition: 'done on purpose', translation: 'a. 故意的, 深思熟虑的\nv. 仔细考虑', pos: 'a:85/v:15', collins: 3, oxford: 1, tag: 'cet4 cet6 ky toefl ielts gre', bnc: 3600, frq: 3800, exchange: 'd:deliberated/p:deliberated/i:deliberating/3:deliberates' },
  { word: 'discipline', phonetic: "'dɪsɪplɪn", definition: 'training to improve strength or self-control', translation: 'n. 纪律, 学科, 训练\nvt. 训练, 惩罚', pos: 'n:85/v:15', collins: 4, oxford: 1, tag: 'gk cet4 cet6 ky toefl ielts', bnc: 2100, frq: 1900, exchange: 's:disciplines/p:disciplined/d:disciplined' },
  { word: 'investigate', phonetic: "ɪn'vestɪɡeɪt", definition: 'to examine carefully', translation: 'v. 调查, 研究', pos: 'v:100', collins: 4, oxford: 1, tag: 'cet4 ky toefl ielts', bnc: 1800, frq: 1700, exchange: 'd:investigated/p:investigated/i:investigating/3:investigates' },
  { word: 'investigated', phonetic: "ɪn'vestɪɡeɪtɪd", definition: '', translation: 'v. 调查, 研究（investigate的过去式和过去分词）', pos: 'v:100', collins: 0, oxford: 0, tag: '', bnc: 0, frq: 0, exchange: '0:investigate/1:dp' },
  { word: 'cognitive', phonetic: "'kɒɡnətɪv", definition: 'connected with mental processes of understanding', translation: 'a. 认知的, 认识的', pos: 'a:100', collins: 2, oxford: 0, tag: 'cet6 ky toefl ielts gre', bnc: 5100, frq: 3900, exchange: '' },
  { word: 'sustain', phonetic: "sə'steɪn", definition: 'to keep something going over time', translation: 'vt. 维持, 支撑, 承受', pos: 'v:100', collins: 3, oxford: 1, tag: 'cet4 cet6 ky toefl ielts', bnc: 3500, frq: 3300, exchange: 'd:sustained/p:sustained/i:sustaining/3:sustains' },
  { word: 'sustained', phonetic: "sə'steɪnd", definition: 'continuing for an extended period', translation: 'a. 持续的, 持久的\nv. 维持（sustain的过去分词）', pos: 'a:50/v:50', collins: 2, oxford: 0, tag: 'ielts', bnc: 6500, frq: 6000, exchange: '0:sustain/1:dp' },
  { word: 'evaluate', phonetic: "ɪ'væljueɪt", definition: 'to judge the quality or value of', translation: 'vt. 评价, 评估', pos: 'v:100', collins: 3, oxford: 1, tag: 'cet4 cet6 ky toefl ielts', bnc: 3200, frq: 2600, exchange: 'd:evaluated/p:evaluated/i:evaluating/3:evaluates' },
  { word: 'merely', phonetic: "'mɪəlɪ", definition: 'only, just', translation: 'adv. 仅仅, 只不过', pos: 'r:100', collins: 4, oxford: 1, tag: 'gk cet4 ky ielts', bnc: 1100, frq: 1400, exchange: '' },
  { word: 'absorb', phonetic: "əb'zɔːb", definition: 'to take in liquid, gas, or information', translation: 'vt. 吸收, 吸引, 理解', pos: 'v:100', collins: 3, oxford: 1, tag: 'gk cet4 cet6 ky toefl ielts', bnc: 3100, frq: 2900, exchange: 'i:absorbing/p:absorbed/d:absorbed/3:absorbs' },
  { word: 'absorbing', phonetic: "əb'zɔːbɪŋ", definition: '', translation: 'a. 引人入胜的\nv. 吸收（absorb的现在分词）', pos: 'v:80/a:20', collins: 1, oxford: 0, tag: '', bnc: 9000, frq: 9500, exchange: '0:absorb/1:i' },
  { word: 'isolate', phonetic: "'aɪsəleɪt", definition: 'to separate from others', translation: 'vt. 使隔离, 使孤立', pos: 'v:100', collins: 3, oxford: 1, tag: 'cet4 cet6 ky toefl ielts', bnc: 4100, frq: 4300, exchange: 'd:isolated/p:isolated/i:isolating/3:isolates' },
  { word: 'isolated', phonetic: "'aɪsəleɪtɪd", definition: 'far away from others', translation: 'a. 孤立的, 单独的\nv. 隔离（isolate的过去分词）', pos: 'a:60/v:40', collins: 2, oxford: 1, tag: 'ielts', bnc: 4500, frq: 4600, exchange: '0:isolate/1:dp' },
  { word: 'encounter', phonetic: "ɪn'kaʊntə", definition: 'to experience or meet unexpectedly', translation: 'vt. 遭遇, 遇到\nn. 遭遇, 相遇', pos: 'v:65/n:35', collins: 3, oxford: 1, tag: 'gk cet4 cet6 ky toefl ielts', bnc: 2500, frq: 2400, exchange: 'p:encountered/d:encountered/i:encountering/3:encounters/s:encounters' },
  { word: 'prose', phonetic: "prəʊz", definition: 'written language in its ordinary form', translation: 'n. 散文, 平凡的语言', pos: 'n:100', collins: 2, oxford: 0, tag: 'cet6 ky toefl ielts gre', bnc: 5800, frq: 6200, exchange: 's:proses' },
  { word: 'obscure', phonetic: "əb'skjʊə", definition: 'not well known or difficult to understand', translation: 'a. 晦涩的, 不著名的\nvt. 使模糊, 掩盖', pos: 'a:75/v:25', collins: 2, oxford: 0, tag: 'cet6 ky toefl ielts gre', bnc: 6100, frq: 6400, exchange: 'r:obscurer/t:obscurest/p:obscured/d:obscured' },
  { word: 'subordinate', phonetic: "sə'bɔːdɪnət", definition: 'lower in rank or importance', translation: 'a. 从属的, 次要的\nn. 下属\nvt. 使服从', pos: 'a:55/n:30/v:15', collins: 2, oxford: 0, tag: 'cet6 ky toefl ielts gre', bnc: 6700, frq: 7200, exchange: 's:subordinates/p:subordinated/d:subordinated' },
  { word: 'clause', phonetic: "klɔːz", definition: 'a group of words containing a subject and verb', translation: 'n. 从句, 条款', pos: 'n:100', collins: 3, oxford: 1, tag: 'cet4 cet6 ky ielts', bnc: 2700, frq: 4100, exchange: 's:clauses' },
  { word: 'clauses', phonetic: "klɔːzɪz", definition: '', translation: 'n. 从句, 条款（clause的复数）', pos: 'n:100', collins: 0, oxford: 0, tag: '', bnc: 0, frq: 0, exchange: '0:clause/1:s' },
  { word: 'suspend', phonetic: "sə'spend", definition: 'to stop temporarily or hang', translation: 'vt. 暂停, 延缓, 悬挂', pos: 'v:100', collins: 3, oxford: 1, tag: 'cet4 cet6 ky toefl ielts', bnc: 3400, frq: 3100, exchange: 'p:suspended/d:suspended/i:suspending/3:suspends' },
  { word: 'dense', phonetic: "dens", definition: 'closely packed together or difficult to read', translation: 'a. 浓密的, 晦涩难懂的', pos: 'a:100', collins: 3, oxford: 1, tag: 'gk cet4 ky toefl ielts', bnc: 4200, frq: 4000, exchange: 'r:denser/t:densest' },
  { word: 'intuition', phonetic: ",ɪntjuː'ɪʃən", definition: 'the ability to understand immediately without reasoning', translation: 'n. 直觉, 直觉力', pos: 'n:100', collins: 2, oxford: 0, tag: 'cet6 ky toefl ielts gre', bnc: 5600, frq: 5400, exchange: 's:intuitions' },
  { word: 'comprehension', phonetic: ",kɒmprɪ'henʃən", definition: 'the ability to understand', translation: 'n. 理解, 理解力', pos: 'n:100', collins: 2, oxford: 1, tag: 'cet4 cet6 ky ielts', bnc: 5900, frq: 5800, exchange: '' },
  { word: 'redesign', phonetic: ",riːdɪ'zaɪn", definition: 'to design again in a different way', translation: 'vt. 重新设计\nn. 重新设计', pos: 'v:80/n:20', collins: 2, oxford: 0, tag: 'ielts', bnc: 9800, frq: 8400, exchange: 'p:redesigned/d:redesigned/i:redesigning/3:redesigned' },
  { word: 'redesigned', phonetic: ",riːdɪ'zaɪnd", definition: '', translation: 'v. 重新设计（redesign的过去式和过去分词）', pos: 'v:100', collins: 0, oxford: 0, tag: '', bnc: 0, frq: 0, exchange: '0:redesign/1:dp' },
  { word: 'coastal', phonetic: "'kəʊstl", definition: 'near a coast', translation: 'a. 海岸的, 沿海的', pos: 'a:100', collins: 3, oxford: 1, tag: 'cet4 ky ielts', bnc: 4300, frq: 4700, exchange: '' },
  { word: 'straightforward', phonetic: ",streɪt'fɔːwəd", definition: 'easy to do or understand', translation: 'a. 简单的, 直接的, 坦率的', pos: 'a:100', collins: 3, oxford: 1, tag: 'cet4 cet6 ky toefl ielts', bnc: 3700, frq: 3500, exchange: '' },
  { word: 'restore', phonetic: "rɪ'stɔː", definition: 'to bring back to an earlier good condition', translation: 'vt. 恢复, 修复, 归还', pos: 'v:100', collins: 4, oxford: 1, tag: 'cet4 cet6 ky toefl ielts', bnc: 2100, frq: 2300, exchange: 'p:restored/d:restored/i:restoring/3:restores' },
  { word: 'restored', phonetic: "rɪ'stɔːd", definition: '', translation: 'a. 恢复的\nv. 恢复, 修复（restore的过去分词）', pos: 'v:80/a:20', collins: 0, oxford: 0, tag: '', bnc: 0, frq: 0, exchange: '0:restore/1:dp' },
  { word: 'wetland', phonetic: "'wetlənd", definition: 'land that is mostly wet or marshy', translation: 'n. 湿地, 沼泽地', pos: 'n:100', collins: 2, oxford: 0, tag: 'ielts toefl', bnc: 8900, frq: 6900, exchange: 's:wetlands' },
  { word: 'wetlands', phonetic: "'wetləndz", definition: '', translation: 'n. 湿地（wetland的复数）', pos: 'n:100', collins: 0, oxford: 0, tag: '', bnc: 0, frq: 0, exchange: '0:wetland/1:s' },
  { word: 'surge', phonetic: "sɜːdʒ", definition: 'a sudden powerful forward or upward movement', translation: 'n. 巨浪, 激增\nvi. 汹涌, 激增', pos: 'n:55/v:45', collins: 3, oxford: 0, tag: 'cet6 ky toefl ielts gre', bnc: 4800, frq: 3200, exchange: 's:surges/p:surged/d:surged/i:surging' },
  { word: 'simultaneously', phonetic: ",sɪməl'teɪnɪəslɪ", definition: 'at the same time', translation: 'adv. 同时地', pos: 'r:100', collins: 3, oxford: 1, tag: 'cet4 cet6 ky toefl ielts', bnc: 3900, frq: 3700, exchange: '' },
  { word: 'revive', phonetic: "rɪ'vaɪv", definition: 'to bring back to life or strength', translation: 'v. 复兴, 恢复, 苏醒', pos: 'v:100', collins: 3, oxford: 1, tag: 'cet4 cet6 ky toefl ielts', bnc: 4400, frq: 4200, exchange: 'i:reviving/p:revived/d:revived/3:revives' },
  { word: 'reviving', phonetic: "rɪ'vaɪvɪŋ", definition: '', translation: 'v. 复兴, 恢复（revive的现在分词）', pos: 'v:100', collins: 0, oxford: 0, tag: '', bnc: 0, frq: 0, exchange: '0:revive/1:i' },
  { word: 'ecosystem', phonetic: "'iːkəʊ,sɪstəm", definition: 'all living things in an area and their environment', translation: 'n. 生态系统', pos: 'n:100', collins: 3, oxford: 0, tag: 'cet6 toefl ielts', bnc: 7100, frq: 5200, exchange: 's:ecosystems' },
  { word: 'ecosystems', phonetic: "'iːkəʊ,sɪstəmz", definition: '', translation: 'n. 生态系统（ecosystem的复数）', pos: 'n:100', collins: 0, oxford: 0, tag: '', bnc: 0, frq: 0, exchange: '0:ecosystem/1:s' },
  { word: 'synergy', phonetic: "'sɪnədʒi", definition: 'the extra energy or effectiveness achieved by combining things', translation: 'n. 协同作用, 增效', pos: 'n:100', collins: 2, oxford: 0, tag: 'toefl ielts gre', bnc: 12000, frq: 9500, exchange: 's:synergies' },
  { word: 'synergize', phonetic: "'sɪnədʒaɪz", definition: 'to work together to produce a combined effect', translation: 'v. 协同工作, 增效配合', pos: 'v:100', collins: 0, oxford: 0, tag: 'gre', bnc: 25000, frq: 21000, exchange: 'p:synergized/d:synergized/i:synergizing/3:synergizes' },
  { word: 'interpret', phonetic: "ɪn'tɜːprɪt", definition: 'to explain the meaning of something', translation: 'vt. 解释, 说明, 理解', pos: 'v:100', collins: 4, oxford: 1, tag: 'gk cet4 cet6 ky toefl ielts', bnc: 2600, frq: 2500, exchange: 'p:interpreted/d:interpreted/i:interpreting/3:interprets' },
];

/** 在单个事务中批量写入或更新词典词条。 */
function insertDictionaryBatch(db: DatabaseSync, rows: EcdictRow[]) {
  if (rows.length === 0) return;
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO dictionary (
      word, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of rows) {
      stmt.run(
        r.word.toLowerCase(),
        r.phonetic,
        r.definition,
        r.translation,
        r.pos,
        r.collins,
        r.oxford,
        r.tag,
        r.bnc,
        r.frq,
        r.exchange
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** 当词典表为空时写入内置示例高频词，保证首次开箱即用。 */
export function seedCoreWordsIfEmpty(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM dictionary').get() as { cnt: number };
  if (row.cnt > 0) return 0;
  insertDictionaryBatch(db, SEED_WORDS);
  return SEED_WORDS.length;
}

/** 流式下载并解析远端 ECDICT 完整 CSV 词库，批量写入本地 SQLite。 */
export async function importEcdictFromRemote(
  db: DatabaseSync,
  options?: {
    url?: string;
    onProgress?: (scanned: number, inserted: number) => void;
  }
): Promise<{ scanned: number; inserted: number }> {
  const url = options?.url ?? ECDICT_CSV_URL;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(120000),
    headers: { 'User-Agent': 'SyntaxDesk-Dict-Importer/1.0' },
  });

  if (!response.ok || !response.body) {
    throw new Error(`下载 ECDICT 词库失败（HTTP ${response.status}）`);
  }

  const nodeStream = Readable.fromWeb(
    response.body as unknown as import('node:stream/web').ReadableStream
  );
  const rl = readline.createInterface({
    input: nodeStream,
    crlfDelay: Infinity,
  });

  let scanned = 0;
  let inserted = 0;
  let batch: EcdictRow[] = [];
  const BATCH_SIZE = 5000;

  for await (const line of rl) {
    scanned += 1;
    const row = parseEcdictCsvRow(line);
    if (!row || !shouldKeepEcdictRow(row)) continue;

    batch.push(row);
    if (batch.length >= BATCH_SIZE) {
      insertDictionaryBatch(db, batch);
      inserted += batch.length;
      batch = [];
      options?.onProgress?.(scanned, inserted);
    }
  }

  if (batch.length > 0) {
    insertDictionaryBatch(db, batch);
    inserted += batch.length;
    options?.onProgress?.(scanned, inserted);
  }

  return { scanned, inserted };
}
