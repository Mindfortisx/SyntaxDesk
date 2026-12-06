import type { AppSettings, SecretStorageStatus } from '../../shared/types.js';

export interface SecretCipher {
  isAvailable(): boolean;
  encrypt(plainText: string): string;
  decrypt(cipherBase64: string): string;
}

export const SECRET_PREFIX = '__enc_safe__:';
export const SECRET_SETTING_FIELDS = ['openaiApiKey', 'geminiApiKey', 'cloudTtsApiKey'] as const;

let activeCipher: SecretCipher | null = null;
let lastKeyDecryptFailed = false;
let lastKeyEncryptFailed = false;

/** 注入系统级密钥加解密器（桌面端由 Electron 主进程接入 safeStorage）。 */
export function registerSecretCipher(cipher: SecretCipher | null): void {
  activeCipher = cipher;
  lastKeyDecryptFailed = false;
  lastKeyEncryptFailed = false;
}

/** 检查密钥字符串是否已经采用安全密文前缀封装。 */
export function isEncryptedSecretValue(val: unknown): val is string {
  return typeof val === 'string' && val.startsWith(SECRET_PREFIX);
}

/** 检查原始配置对象中是否存在非空且未带安全密文前缀的明文密钥。 */
export function hasRawPlaintextSecrets(rawSettings: Partial<AppSettings> | null | undefined): boolean {
  if (!rawSettings || typeof rawSettings !== 'object') return false;
  for (const field of SECRET_SETTING_FIELDS) {
    const val = (rawSettings[field] ?? '').trim();
    if (val && !isEncryptedSecretValue(val)) {
      return true;
    }
  }
  return false;
}

/** 返回当前密钥安全存储状态，以及是否发生过加解密失败或存在未加密明文。 */
export function getSecretStorageStatus(hasPlaintextSecrets = false): SecretStorageStatus {
  const available = Boolean(activeCipher && activeCipher.isAvailable());
  return {
    available,
    backend: available ? 'safe_storage' : 'plain_permission_only',
    keyDecryptFailed: lastKeyDecryptFailed,
    keyEncryptFailed: lastKeyEncryptFailed,
    hasPlaintextSecrets,
  };
}

/** 清除加解密失败状态标记（用户在设置中重新保存密钥成功后重置）。 */
export function clearKeyDecryptFailureFlag(): void {
  lastKeyDecryptFailed = false;
  lastKeyEncryptFailed = false;
}

/** 落盘前将配置中的敏感 API Key 字段按系统钥匙串能力加密存储；钥匙串加密异常时直接报错阻断明文落盘。 */
export function encryptSettingSecrets(settings: AppSettings): AppSettings {
  const copy: AppSettings = { ...settings };
  const canEncrypt = Boolean(activeCipher && activeCipher.isAvailable());
  for (const field of SECRET_SETTING_FIELDS) {
    const raw = (copy[field] ?? '').trim();
    if (!raw) {
      copy[field] = '';
      continue;
    }
    if (isEncryptedSecretValue(raw)) {
      continue;
    }
    if (canEncrypt && activeCipher) {
      try {
        const b64 = activeCipher.encrypt(raw);
        copy[field] = `${SECRET_PREFIX}${b64}`;
      } catch {
        lastKeyEncryptFailed = true;
        throw new Error('系统钥匙串加密 API Key 失败，已中止保存以防明文落盘，请检查钥匙串权限后重试。');
      }
    }
  }
  lastKeyEncryptFailed = false;
  return copy;
}

/** 读取配置时还原已加密的 API Key；跨电脑或钥匙串无法解密时安全置空并打标记。 */
export function decryptSettingSecrets(rawSettings: AppSettings): {
  settings: AppSettings;
  needsReencrypt: boolean;
  decryptFailed: boolean;
} {
  const copy: AppSettings = { ...rawSettings };
  const canUseCipher = Boolean(activeCipher && activeCipher.isAvailable());
  let needsReencrypt = false;
  let decryptFailed = false;

  for (const field of SECRET_SETTING_FIELDS) {
    const val = (copy[field] ?? '').trim();
    if (!val) {
      copy[field] = '';
      continue;
    }
    if (isEncryptedSecretValue(val)) {
      if (!canUseCipher || !activeCipher) {
        copy[field] = '';
        decryptFailed = true;
        continue;
      }
      try {
        const payload = val.slice(SECRET_PREFIX.length);
        copy[field] = activeCipher.decrypt(payload);
      } catch {
        copy[field] = '';
        decryptFailed = true;
      }
    } else if (canUseCipher) {
      // 老库遗留明文密钥且当前钥匙串可用：提醒上层按需补加密落盘
      needsReencrypt = true;
    }
  }

  if (decryptFailed) {
    lastKeyDecryptFailed = true;
  }
  return { settings: copy, needsReencrypt, decryptFailed };
}

/** 剥离配置中的全部敏感 API Key 字段（用于脱敏备份导出与自动快照）。 */
export function stripSettingSecrets(settings: AppSettings): AppSettings {
  const copy: AppSettings = { ...settings };
  for (const field of SECRET_SETTING_FIELDS) {
    copy[field] = '';
  }
  return copy;
}
