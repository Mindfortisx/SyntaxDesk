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

/** 注入系统级密钥加解密器（桌面端由 Electron 主进程接入 safeStorage）。 */
export function registerSecretCipher(cipher: SecretCipher | null): void {
  activeCipher = cipher;
  lastKeyDecryptFailed = false;
}

/** 检查密钥字符串是否已经采用安全密文前缀封装。 */
export function isEncryptedSecretValue(val: unknown): val is string {
  return typeof val === 'string' && val.startsWith(SECRET_PREFIX);
}

/** 返回当前密钥安全存储状态，以及是否发生过跨机解密失败。 */
export function getSecretStorageStatus(): SecretStorageStatus {
  const available = Boolean(activeCipher && activeCipher.isAvailable());
  return {
    available,
    backend: available ? 'safe_storage' : 'plain_permission_only',
    keyDecryptFailed: lastKeyDecryptFailed,
  };
}

/** 清除跨机密钥解密失败状态标记（用户在设置中保存新密钥后重置）。 */
export function clearKeyDecryptFailureFlag(): void {
  lastKeyDecryptFailed = false;
}

/** 落盘前将配置中的敏感 API Key 字段按系统钥匙串能力加密存储。 */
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
        copy[field] = raw;
      }
    }
  }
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
