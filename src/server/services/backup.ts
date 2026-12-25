import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AutoBackupEntry, BackupImportResult, StorageSwitchResult } from '../../shared/types.js';
import { getSettings } from '../db.js';
import {
  ensureSecureDir,
  ensureSecureFile,
  validateDataDirPath,
  writeConfiguredDataDir,
} from '../paths.js';
import { copyUploadsDirectory } from './originalFiles.js';
import { stripSettingSecrets } from './secretStore.js';

const MAGIC_HEADER = Buffer.from('SDBK1\0\0\0', 'ascii');
const FLAG_ENCRYPTED = 0x01;
const SALT_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC_HEADER.length + 1 + SALT_LEN + IV_LEN + TAG_LEN;
const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const AUTO_BACKUP_RE = /^auto-(\d{4}-\d{2}-\d{2})\.db$/;
const PRE_UPDATE_BACKUP_RE = /^pre-update-v[0-9A-Za-z._-]+-\d{8}-\d{6}(?:-\d+)?\.db$/;

/** 转义 SQLite 字符串字面量单引号，安全拼接路径型 PRAGMA / VACUUM 参数。 */
function quoteSqlString(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

/** 获取指定日期的 YYYY-MM-DD 本地日历串。 */
function formatLocalDay(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 获取指定日期的 YYYYMMDD-HHmmss 本地紧凑时间戳。 */
function formatCompactTimestamp(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${y}${m}${day}-${hh}${mm}${ss}`;
}

/** 删除指定路径及其伴生 WAL/SHM 文件。 */
function removeDbWithSidecars(dbFilePath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${dbFilePath}${suffix}`;
    try {
      if (fs.existsSync(target)) {
        fs.unlinkSync(target);
      }
    } catch {
      // ignore cleanup failures
    }
  }
}

/** 删除快照文件伴生的 WAL/SHM 临时日志，保留主文件。 */
function cleanupSidecarsOnly(dbFilePath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    const side = `${dbFilePath}${suffix}`;
    if (fs.existsSync(side)) {
      try {
        fs.unlinkSync(side);
      } catch {
        // ignore cleanup failures
      }
    }
  }
}

/** 使用 SQLite VACUUM INTO 生成单文件一致性快照，并默认抹除所有 API 密钥以防泄露。 */
export function createSanitizedSnapshot(
  db: DatabaseSync,
  snapshotPath: string,
  options?: { keepSecrets?: boolean }
): void {
  const resolved = path.resolve(snapshotPath);
  ensureSecureDir(path.dirname(resolved));
  removeDbWithSidecars(resolved);

  db.exec(`VACUUM INTO ${quoteSqlString(resolved)};`);
  ensureSecureFile(resolved);

  if (!options?.keepSecrets) {
    const snapDb = new DatabaseSync(resolved);
    try {
      const row = snapDb
        .prepare('SELECT value_json FROM settings WHERE key = ?')
        .get('app_settings') as { value_json: string } | undefined;
      if (row) {
        try {
          const parsed = JSON.parse(row.value_json);
          const sanitized = stripSettingSecrets(parsed);
          snapDb
            .prepare('UPDATE settings SET value_json = ? WHERE key = ?')
            .run(JSON.stringify(sanitized), 'app_settings');
        } catch {
          // ignore malformed settings JSON
        }
      }
      snapDb.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
    } finally {
      snapDb.close();
    }
    cleanupSidecarsOnly(resolved);
    ensureSecureFile(resolved);
  }
}

/** 严格校验候选数据库文件头、SQLite 完整性与核心业务表结构。 */
export function validateSqliteIntegrity(filePath: string): void {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error('备份或数据库文件不存在。');
  }
  const stat = fs.statSync(filePath);
  if (stat.size < 100) {
    throw new Error('文件体积过小，不是有效的 SQLite 数据库。');
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    if (!head.equals(SQLITE_HEADER)) {
      throw new Error('文件格式无效：既不是加密备份 (.sdbackup)，也不是标准 SQLite 数据库。');
    }
  } finally {
    fs.closeSync(fd);
  }

  const checkDb = new DatabaseSync(filePath, { readOnly: true });
  try {
    const res = checkDb.prepare('PRAGMA integrity_check').get() as
      | Record<string, unknown>
      | undefined;
    const status = res ? String(Object.values(res)[0] ?? '') : '';
    if (status.toLowerCase() !== 'ok') {
      throw new Error(`数据库完整性校验失败：${status || '未知错误'}`);
    }

    const tables = checkDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const names = new Set(tables.map((t) => t.name));
    for (const reqTable of ['documents', 'settings', 'bookmarks', 'notes']) {
      if (!names.has(reqTable)) {
        throw new Error(`数据库缺少核心业务表「${reqTable}」，无法作为 SyntaxDesk 库导入。`);
      }
    }
  } finally {
    checkDb.close();
  }
}

/** 使用口令通过 scrypt + AES-256-GCM 加密原始 SQLite 字节流为 .sdbackup 载荷。 */
export function encryptBackupBuffer(rawSqlite: Buffer, passphrase: string): Buffer {
  const cleanPass = passphrase.trim();
  if (cleanPass.length < 6) {
    throw new Error('备份口令长度不能少于 6 个字符。');
  }
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = crypto.scryptSync(cleanPass, salt, 32, SCRYPT_PARAMS);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(rawSqlite), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC_HEADER, Buffer.from([FLAG_ENCRYPTED]), salt, iv, tag, ciphertext]);
}

/** 判断字节流是否带有 SyntaxDesk 加密备份魔数头。 */
export function isEncryptedBackupBuffer(buf: Buffer): boolean {
  return buf.length >= MAGIC_HEADER.length && buf.subarray(0, MAGIC_HEADER.length).equals(MAGIC_HEADER);
}

/** 使用口令解密并校验完整性标签（AuthTag），口令错误或密文遭篡改立即抛错。 */
export function decryptBackupBuffer(encryptedBuf: Buffer, passphrase: string): Buffer {
  if (!isEncryptedBackupBuffer(encryptedBuf)) {
    throw new Error('不是有效的 .sdbackup 加密备份文件。');
  }
  if (encryptedBuf.length <= HEADER_LEN) {
    throw new Error('加密备份文件已损坏或内容不完整。');
  }
  const cleanPass = passphrase.trim();
  if (!cleanPass) {
    throw new Error('请输入导出备份时设置的解密口令。');
  }

  let offset = MAGIC_HEADER.length;
  const flags = encryptedBuf[offset];
  offset += 1;
  if (flags !== FLAG_ENCRYPTED) {
    throw new Error('不支持的备份加密版本标记。');
  }
  const salt = encryptedBuf.subarray(offset, offset + SALT_LEN);
  offset += SALT_LEN;
  const iv = encryptedBuf.subarray(offset, offset + IV_LEN);
  offset += IV_LEN;
  const tag = encryptedBuf.subarray(offset, offset + TAG_LEN);
  offset += TAG_LEN;
  const ciphertext = encryptedBuf.subarray(offset);

  const key = crypto.scryptSync(cleanPass, salt, 32, SCRYPT_PARAMS);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('备份口令错误，或备份文件已被篡改/损坏，拒绝导入。');
  }
}

/** 导出脱敏备份（默认口令加密为 .sdbackup，可选显式导出脱敏明文 .db）。 */
export function exportBackup(
  db: DatabaseSync,
  options: {
    encrypted: boolean;
    passphrase?: string;
    targetPath?: string;
  }
): { buffer: Buffer; fileName: string; filePath?: string } {
  const day = formatLocalDay();
  const defaultName = options.encrypted
    ? `SyntaxDesk-Backup-${day}.sdbackup`
    : `SyntaxDesk-Backup-${day}.db`;

  const tmpSnap = path.join(os.tmpdir(), `syntaxdesk-export-${crypto.randomUUID()}.db`);
  try {
    createSanitizedSnapshot(db, tmpSnap, { keepSecrets: false });
    const rawBuf = fs.readFileSync(tmpSnap);
    const outBuf = options.encrypted
      ? encryptBackupBuffer(rawBuf, options.passphrase ?? '')
      : rawBuf;

    if (options.targetPath?.trim()) {
      const resolvedTarget = path.resolve(options.targetPath.trim());
      if (resolvedTarget.includes('\0')) {
        throw new Error('导出路径包含非法字符。');
      }
      ensureSecureDir(path.dirname(resolvedTarget));
      fs.writeFileSync(resolvedTarget, outBuf, { mode: 0o600 });
      ensureSecureFile(resolvedTarget);
      return {
        buffer: outBuf,
        fileName: path.basename(resolvedTarget),
        filePath: resolvedTarget,
      };
    }

    return {
      buffer: outBuf,
      fileName: defaultName,
    };
  } finally {
    removeDbWithSidecars(tmpSnap);
  }
}

/** 导入加密 (.sdbackup) 或明文 (.db) 备份，校验后先留本地回滚快照再安全替换生效库。 */
export function importBackup(options: {
  currentDb: DatabaseSync | null;
  dbPath: string;
  dataDir: string;
  inputBuffer?: Buffer;
  inputFilePath?: string;
  passphrase?: string;
  onBeforeReplace?: () => void;
  moveFile?: (src: string, dest: string) => void;
  replaceFile?: (src: string, dest: string) => void;
}): BackupImportResult {
  let payload: Buffer;
  if (options.inputBuffer) {
    payload = options.inputBuffer;
  } else if (options.inputFilePath?.trim()) {
    const resolvedSrc = path.resolve(options.inputFilePath.trim());
    if (resolvedSrc.includes('\0') || !fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isFile()) {
      throw new Error('待导入的备份文件不存在。');
    }
    payload = fs.readFileSync(resolvedSrc);
  } else {
    throw new Error('未提供要导入的备份文件内容。');
  }

  const rawDbBuf = isEncryptedBackupBuffer(payload)
    ? decryptBackupBuffer(payload, options.passphrase ?? '')
    : payload;

  const tmpCandidate = path.join(os.tmpdir(), `syntaxdesk-import-${crypto.randomUUID()}.db`);
  const targetDir = path.dirname(options.dbPath);
  const stagedPath = path.join(targetDir, `.syntaxdesk-import-${crypto.randomUUID()}.db`);
  const liveBackupPath = path.join(targetDir, `.syntaxdesk-live-bak-${crypto.randomUUID()}.db`);

  try {
    fs.writeFileSync(tmpCandidate, rawDbBuf, { mode: 0o600 });
    validateSqliteIntegrity(tmpCandidate);

    const preImportDir = path.join(options.dataDir, 'backups', 'pre-import');
    ensureSecureDir(preImportDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rollbackFileName = `pre-import-${stamp}.db`;
    const rollbackPath = path.join(preImportDir, rollbackFileName);

    if (options.currentDb) {
      createSanitizedSnapshot(options.currentDb, rollbackPath, { keepSecrets: false });
    } else if (fs.existsSync(options.dbPath)) {
      fs.copyFileSync(options.dbPath, rollbackPath);
      ensureSecureFile(rollbackPath);
    }

    // 先在关闭现库前把新库写入同目录暂存文件，确保目标磁盘可写且避免跨盘重命名失败
    ensureSecureDir(targetDir);
    fs.copyFileSync(tmpCandidate, stagedPath);
    ensureSecureFile(stagedPath);

    options.onBeforeReplace?.();

    // 将原库及 WAL/SHM 迁出与新库替换纳入同一事务级回滚保护，任一步骤失败都按逆序无损迁回原文件
    const doMove = options.moveFile ?? ((src: string, dest: string) => fs.renameSync(src, dest));
    const doReplace = options.replaceFile ?? ((src: string, dest: string) => fs.renameSync(src, dest));
    const movedSuffixes: string[] = [];
    const hadOriginMain = fs.existsSync(options.dbPath);
    let enteredReplace = false;

    try {
      for (const suffix of ['', '-wal', '-shm']) {
        const originFile = `${options.dbPath}${suffix}`;
        if (fs.existsSync(originFile)) {
          doMove(originFile, `${liveBackupPath}${suffix}`);
          movedSuffixes.push(suffix);
        }
      }

      enteredReplace = true;
      doReplace(stagedPath, options.dbPath);
      ensureSecureFile(options.dbPath);
      cleanupSidecarsOnly(options.dbPath);
    } catch (swapErr) {
      // 若新库之前并不存在原库而 replace 阶段留下了半成品，仅清理该半成品；绝不删除未迁出的原库 WAL/SHM
      if (enteredReplace && !hadOriginMain && fs.existsSync(options.dbPath)) {
        fs.rmSync(options.dbPath, { force: true });
      }
      for (const suffix of [...movedSuffixes].reverse()) {
        const targetFile = `${options.dbPath}${suffix}`;
        const bakFile = `${liveBackupPath}${suffix}`;
        if (fs.existsSync(bakFile)) {
          if (fs.existsSync(targetFile)) {
            fs.rmSync(targetFile, { force: true });
          }
          fs.renameSync(bakFile, targetFile);
        }
      }
      throw swapErr;
    }

    removeDbWithSidecars(liveBackupPath);

    return {
      ok: true,
      rollbackFileName,
      requiresRestart: true,
      message: `备份已校验并成功导入！原数据库已留存回滚快照 ${rollbackFileName}，若原库存在加密 API Key 需在新环境重新填入。`,
    };
  } finally {
    removeDbWithSidecars(tmpCandidate);
    removeDbWithSidecars(stagedPath);
  }
}

/** 在数据目录下生成每日自动脱敏快照，并滚动仅保留最近 N 份（默认 7 份）。 */
export function ensureDailyAutoBackup(
  db: DatabaseSync,
  dataDir: string,
  keepCount = 7,
  dateOverride?: Date
): AutoBackupEntry | null {
  const autoDir = path.join(dataDir, 'backups', 'auto');
  ensureSecureDir(autoDir);

  const day = formatLocalDay(dateOverride);
  const fileName = `auto-${day}.db`;
  const targetPath = path.join(autoDir, fileName);

  if (!fs.existsSync(targetPath)) {
    createSanitizedSnapshot(db, targetPath, { keepSecrets: false });
  }

  const allEntries = listAutoBackups(dataDir);
  if (allEntries.length > keepCount) {
    for (const stale of allEntries.slice(keepCount)) {
      const stalePath = path.join(autoDir, stale.fileName);
      removeDbWithSidecars(stalePath);
    }
  }

  const stat = fs.statSync(targetPath);
  return {
    fileName,
    sizeBytes: stat.size,
    createdAt: stat.mtime.toISOString(),
  };
}

/** 列出自动备份目录中所有合法的每日快照（按日期降序排列）。 */
export function listAutoBackups(dataDir: string): AutoBackupEntry[] {
  const autoDir = path.join(dataDir, 'backups', 'auto');
  if (!fs.existsSync(autoDir)) return [];

  const entries: AutoBackupEntry[] = [];
  for (const name of fs.readdirSync(autoDir)) {
    if (!AUTO_BACKUP_RE.test(name)) continue;
    const full = path.join(autoDir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      entries.push({
        fileName: name,
        sizeBytes: st.size,
        createdAt: st.mtime.toISOString(),
      });
    } catch {
      // ignore transient stat error
    }
  }
  entries.sort((a, b) => b.fileName.localeCompare(a.fileName));
  return entries;
}

/** 从升级前快照文件名中提取 YYYYMMDD-HHmmss 时间戳键用于稳定降序排列。 */
function extractPreUpdateSortKey(fileName: string): string {
  const m = fileName.match(/-(\d{8}-\d{6}(?:-\d+)?)\.db$/);
  return m ? m[1] : fileName;
}

/** 列出升级前安全快照目录中的所有合法脱敏快照（按快照时间戳降序）。 */
export function listPreUpdateBackups(dataDir: string): AutoBackupEntry[] {
  const preUpdateDir = path.join(dataDir, 'backups', 'pre-update');
  if (!fs.existsSync(preUpdateDir)) return [];

  const rows: Array<AutoBackupEntry & { mtimeMs: number; sortKey: string }> = [];
  for (const name of fs.readdirSync(preUpdateDir)) {
    if (!PRE_UPDATE_BACKUP_RE.test(name)) continue;
    const full = path.join(preUpdateDir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      rows.push({
        fileName: name,
        sizeBytes: st.size,
        createdAt: st.mtime.toISOString(),
        mtimeMs: st.mtimeMs,
        sortKey: extractPreUpdateSortKey(name),
      });
    } catch {
      // ignore transient stat error
    }
  }
  rows.sort(
    (a, b) =>
      b.sortKey.localeCompare(a.sortKey) ||
      b.mtimeMs - a.mtimeMs ||
      b.fileName.localeCompare(a.fileName)
  );
  return rows.map(({ fileName, sizeBytes, createdAt }) => ({ fileName, sizeBytes, createdAt }));
}

/** 在开始更新前自动生成一份脱敏数据库快照，并滚动仅保留最近 N 份（默认 3 份）。 */
export function ensurePreUpdateBackup(
  db: DatabaseSync,
  dataDir: string,
  currentVersion: string,
  keepCount = 3,
  dateOverride?: Date
): AutoBackupEntry {
  const preUpdateDir = path.join(dataDir, 'backups', 'pre-update');
  ensureSecureDir(preUpdateDir);

  const safeVer =
    (currentVersion || '0.0.0').replace(/^v/i, '').replace(/[^0-9A-Za-z._-]/g, '') || '0.0.0';
  const stamp = formatCompactTimestamp(dateOverride);
  let fileName = `pre-update-v${safeVer}-${stamp}.db`;
  let targetPath = path.join(preUpdateDir, fileName);
  let seq = 1;
  while (fs.existsSync(targetPath)) {
    fileName = `pre-update-v${safeVer}-${stamp}-${seq}.db`;
    targetPath = path.join(preUpdateDir, fileName);
    seq += 1;
  }

  createSanitizedSnapshot(db, targetPath, { keepSecrets: false });

  const allEntries = listPreUpdateBackups(dataDir);
  if (allEntries.length > keepCount) {
    for (const stale of allEntries.slice(keepCount)) {
      if (stale.fileName === fileName) continue;
      removeDbWithSidecars(path.join(preUpdateDir, stale.fileName));
    }
  }

  const stat = fs.statSync(targetPath);
  return {
    fileName,
    sizeBytes: stat.size,
    createdAt: stat.mtime.toISOString(),
  };
}

/** 从指定日期的自动快照回滚恢复数据库（严格阻断文件名路径穿越）。 */
export function restoreFromAutoBackup(options: {
  currentDb: DatabaseSync | null;
  dbPath: string;
  dataDir: string;
  fileName: string;
  onBeforeReplace?: () => void;
}): BackupImportResult {
  const cleanName = options.fileName?.trim() ?? '';
  if (!AUTO_BACKUP_RE.test(cleanName)) {
    throw new Error('非法的自动备份文件名。');
  }
  const autoDir = path.resolve(options.dataDir, 'backups', 'auto');
  const candidate = path.resolve(autoDir, cleanName);
  const rel = path.relative(autoDir, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(candidate)) {
    throw new Error('指定的自动备份快照不存在。');
  }
  return importBackup({
    currentDb: options.currentDb,
    dbPath: options.dbPath,
    dataDir: options.dataDir,
    inputFilePath: candidate,
    onBeforeReplace: options.onBeforeReplace,
  });
}

/** 切换数据库存储目录（支持迁移当前库或挂接新目录已有库），完成后持久化配置。 */
export function switchStorageDirectory(
  db: DatabaseSync,
  options: {
    currentDataDir: string;
    targetDir: string;
    mode: 'migrate' | 'attach';
    storageConfigPath: string | null;
  }
): StorageSwitchResult {
  const checked = validateDataDirPath(options.targetDir);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  const resolvedTarget = checked.resolved;
  const resolvedCurrent = path.resolve(options.currentDataDir);
  if (resolvedTarget === resolvedCurrent) {
    throw new Error('目标目录与当前存储目录相同，无需切换。');
  }

  ensureSecureDir(resolvedTarget);
  const targetDbPath = path.join(resolvedTarget, 'syntaxdesk.db');

  if (options.mode === 'migrate') {
    if (fs.existsSync(targetDbPath)) {
      throw new Error('目标目录中已存在 syntaxdesk.db，为防覆盖请改选「挂接已有库」或选择空目录。');
    }
    createSanitizedSnapshot(db, targetDbPath, { keepSecrets: true });
    copyUploadsDirectory(resolvedCurrent, resolvedTarget);
  } else {
    if (!fs.existsSync(targetDbPath)) {
      throw new Error('目标目录中未找到 syntaxdesk.db，无法挂接已有库。');
    }
    validateSqliteIntegrity(targetDbPath);
  }

  writeConfiguredDataDir(resolvedTarget, options.storageConfigPath);
  void getSettings;

  return {
    ok: true,
    dataDir: resolvedTarget,
    mode: options.mode,
    requiresRestart: true,
    message:
      options.mode === 'migrate'
        ? `已将当前数据库完整迁移至「${resolvedTarget}」（原目录文件已保留），重启应用后生效。`
        : `已将数据库目录指向「${resolvedTarget}」，重启应用后生效。`,
  };
}

export interface DailyAutoBackupScheduler {
  start: () => void;
  stop: () => void;
  checkNow: (nowOverride?: Date) => boolean;
  scheduleCheckOnActivity: () => void;
}

/** 创建幂等跨天自动快照调度器：适配 Mac 合盖跨夜场景，通过定期轮询与请求唤醒确保次日及时补齐快照。 */
export function createDailyAutoBackupScheduler(options: {
  runBackup: (now: Date) => void;
  getNow?: () => Date;
  intervalMs?: number;
  initialDelayMs?: number;
}): DailyAutoBackupScheduler {
  const getNow = options.getNow ?? (() => new Date());
  const intervalMs = options.intervalMs ?? 30 * 60 * 1000;
  const initialDelayMs = options.initialDelayMs ?? 1200;

  let lastBackedUpDay = '';
  let inFlight = false;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let activityTimer: ReturnType<typeof setTimeout> | null = null;

  /** 立即核对当天日期并在未备份时同步执行一次快照，同日多次调用直接跳过。 */
  const checkNow = (nowOverride?: Date): boolean => {
    const now = nowOverride ?? getNow();
    const today = formatLocalDay(now);
    if (inFlight || lastBackedUpDay === today) {
      return false;
    }
    inFlight = true;
    try {
      options.runBackup(now);
      lastBackedUpDay = today;
      return true;
    } catch {
      return false;
    } finally {
      inFlight = false;
    }
  };

  /** 在收到业务请求且日期已跨越至新一天时，异步触发当天首次快照检查。 */
  const scheduleCheckOnActivity = () => {
    const today = formatLocalDay(getNow());
    if (inFlight || lastBackedUpDay === today || activityTimer) {
      return;
    }
    activityTimer = setTimeout(() => {
      activityTimer = null;
      checkNow();
    }, 0);
    activityTimer.unref?.();
  };

  /** 启动延迟首检与后台低频定时检查（均 unref 避免阻塞进程正常退出）。 */
  const start = () => {
    if (!initialTimer) {
      initialTimer = setTimeout(() => {
        initialTimer = null;
        checkNow();
      }, initialDelayMs);
      initialTimer.unref?.();
    }
    if (!intervalTimer) {
      intervalTimer = setInterval(() => {
        checkNow();
      }, intervalMs);
      intervalTimer.unref?.();
    }
  };

  /** 停止全部待决定时器，释放后台调度句柄。 */
  const stop = () => {
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    if (activityTimer) {
      clearTimeout(activityTimer);
      activityTimer = null;
    }
  };

  return {
    start,
    stop,
    checkNow,
    scheduleCheckOnActivity,
  };
}
