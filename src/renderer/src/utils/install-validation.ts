/**
 * 安装向导各输入字段的校验函数。
 * 每个函数返回空字符串表示合法，否则返回面向用户的错误提示。
 */

import type { PlatformInstallParam } from '@shared/domain/bot-platform';

/** 实例名称：1-32 字符，仅允许字母、数字、中文、空格与常见安全符号。 */
export function validateInstanceName(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '实例名称不能为空';
  if (trimmed.length > 32) return '实例名称不能超过 32 个字符';
  if (!/^[\w\u4e00-\u9fa5 ._-]+$/u.test(trimmed)) return '实例名称包含非法字符';
  return '';
}

/** QQ 号：5-12 位纯数字。 */
export function validateQQNumber(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return 'QQ 号不能为空';
  if (!/^\d{5,12}$/.test(trimmed)) return 'QQ 号应为 5-12 位纯数字';
  return '';
}

/** Bot 昵称：必填字段，最多 32 个字符。 */
export function validateBotNickname(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return 'Bot 昵称不能为空';
  if (trimmed.length > 32) return 'Bot 昵称不能超过 32 个字符';
  return '';
}

/** API 密钥：非空即可，建议以 `sk-` 开头（不做强制）。 */
export function validateApiKey(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return 'API Key 不能为空';
  if (trimmed.length < 8) return 'API Key 长度不足';
  return '';
}

/** WebSocket 端口：1024-65535 的整数。 */
export function validateWsPort(value: number): string {
  if (!Number.isInteger(value)) return '端口必须是整数';
  if (value < 1024 || value > 65535) return '端口必须在 1024-65535 之间';
  return '';
}

/** WebUI HTTP 路由端口：1024-65535 的整数；与 WS 端口等冲突由参数的 `conflictsWith` 声明统一校验。 */
export function validateWebuiHttpPort(value: number): string {
  return validateWsPort(value);
}

/** WebUI 密钥：至少 8 位。 */
export function validateWebuiKey(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return 'WebUI 密钥不能为空';
  if (trimmed.length < 8) return 'WebUI 密钥至少需要 8 位';
  return '';
}

/** 目标目录：非空即可，具体绝对路径校验交由主进程完成。 */
export function validateTargetDir(value: string): string {
  if (!value.trim()) return '安装目录不能为空';
  return '';
}

/**
 * 平台自定义安装参数：按参数声明的种类校验单个取值。
 *
 * 规则与主进程 `validatePlatformInstallParams` 一致：必填项非空、数字可解析且在
 * 声明范围内、下拉取值必须在选项内、布尔值必须是 `'true'`/`'false'`。
 *
 * @param def - 平台声明的参数定义；`hint` 不是输入项，恒返回合法。
 * @param value - 用户填写的参数值（字符串键值对）。
 * @returns 空字符串表示合法，否则返回面向用户的错误提示。
 */
export function validatePlatformParamValue(
  def: PlatformInstallParam,
  value: string | undefined,
): string {
  if (def.kind === 'hint') return '';
  const raw = (value ?? '').trim();
  if (def.kind === 'text') {
    if (def.required && !raw) return `${def.label}不能为空`;
    if (raw && def.format === 'github-url') {
      return /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(\/.*)?$/i.test(raw)
        ? ''
        : `${def.label}必须是 https://github.com/owner/repo 形式`;
    }
    if (raw && def.format === 'qq-number') {
      return /^\d{5,12}$/.test(raw) ? '' : `${def.label}应为 5-12 位纯数字`;
    }
    if (raw && def.format === 'regex') {
      try {
        new RegExp(raw);
        return '';
      } catch {
        return `${def.label}不是有效的正则表达式`;
      }
    }
    return '';
  }
  if (def.kind === 'number') {
    if (!raw) return def.required ? `${def.label}不能为空` : '';
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return `${def.label}必须是数字`;
    if (!Number.isInteger(parsed)) return `${def.label}必须是整数`;
    if (def.min !== undefined && parsed < def.min) return `${def.label}不能小于 ${def.min}`;
    if (def.max !== undefined && parsed > def.max) return `${def.label}不能大于 ${def.max}`;
    return '';
  }
  if (def.kind === 'select') {
    if (!raw) return def.required ? `${def.label}不能为空` : '';
    return def.options.some((option) => option.value === raw) ? '' : `${def.label}的取值无效`;
  }
  return raw && raw !== 'true' && raw !== 'false' ? `${def.label}必须是 true 或 false` : '';
}

/** 评估 WebUI 密钥强度，供密码强度指示器展示。 */
export function evaluateKeyStrength(value: string): {
  score: number;
  level: 'none' | 'weak' | 'medium' | 'strong';
  text: string;
} {
  if (!value) return { score: 0, level: 'none', text: '未输入' };
  let score = 0;
  if (value.length >= 8) score += 10;
  if (value.length >= 12) score += 10;
  if (value.length >= 16) score += 10;
  if (value.length >= 20) score += 10;
  if (/[a-z]/.test(value)) score += 15;
  if (/[A-Z]/.test(value)) score += 15;
  if (/[0-9]/.test(value)) score += 15;
  if (/[^a-zA-Z0-9]/.test(value)) score += 15;
  if (score < 40) return { score, level: 'weak', text: '弱 - 不推荐使用' };
  if (score < 70) return { score, level: 'medium', text: '中等 - 建议使用随机生成' };
  return { score, level: 'strong', text: '强' };
}

/** 生成安全的随机密钥（单密钥）。 */
export function generateSecureKey(length = 32): string {
  const charset = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const array = new Uint8Array(length);
  crypto.getRandomValues(array);
  return Array.from(array, (byte) => charset[byte % charset.length]).join('');
}
