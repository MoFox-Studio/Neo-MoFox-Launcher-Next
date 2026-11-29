import type { PlatformInstallParam, PlatformParamConflict } from './domain/bot-platform';

/** 一次参数冲突命中：声明方参数与冲突目标取值相同。 */
export interface PlatformParamConflictHit {
  /** 声明冲突的参数键。 */
  key: string;
  /** 声明冲突的参数名称，用于生成提示文字。 */
  label: string;
  /** 冲突目标（另一个参数或安装请求字段）。 */
  target: PlatformParamConflict;
}

/**
 * 按参数定义中的 `conflictsWith` 声明，找出取值相同、彼此冲突的参数。
 *
 * 冲突目标既可以指向另一个安装参数，也可以指向安装请求的字段（如
 * `webuiHttpPort`）；声明方参数由 `params` 取值，目标优先取参数值，
 * 参数未声明该键时回退到请求字段。两者都为空时不视为冲突。
 *
 * @param defs - 平台声明的安装参数。
 * @param params - 用户填写的参数键值对。
 * @param requestFields - 安装请求字段，用于解析非参数的冲突目标。
 * @returns 冲突命中列表；无冲突时为空数组。
 */
export function findPlatformParamConflicts(
  defs: readonly PlatformInstallParam[],
  params: Readonly<Record<string, string>>,
  requestFields: Readonly<Record<string, unknown>>,
): PlatformParamConflictHit[] {
  const hits: PlatformParamConflictHit[] = [];
  for (const def of defs) {
    if (def.kind === 'hint') continue;
    const targets = def.conflictsWith;
    if (!targets?.length) continue;
    const value = (params[def.key] ?? '').trim();
    if (!value) continue;
    for (const target of targets) {
      if (target.when && requestFields[target.when] !== true) continue;
      const other = params[target.key] ?? requestFields[target.key];
      if (other === undefined || other === null) continue;
      if (valuesEqual(value, other)) hits.push({ key: def.key, label: def.label, target });
    }
  }
  return hits;
}

/**
 * 比较两个参数取值是否相等。
 *
 * 双方都能解析为有限数字时按数值比较（`'8095'` 与 `8095` 相等），
 * 否则按去空白后的字符串比较。
 *
 * @param value - 声明方参数值（已去空白）。
 * @param other - 目标参数值或请求字段值。
 * @returns 两者相等时返回 `true`。
 */
function valuesEqual(value: string, other: string | number): boolean {
  const text = typeof other === 'number' ? String(other) : other.trim();
  if (!text) return false;
  const left = Number(value);
  const right = Number(text);
  if (Number.isFinite(left) && Number.isFinite(right)) return left === right;
  return value === text;
}
