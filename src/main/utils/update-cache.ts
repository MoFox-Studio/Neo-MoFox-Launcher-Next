import { access, cp, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Instance } from '../../shared/domain/instance';

/** 实例目录内平台更新缓存目录的命名前缀；完整目录名形如 `.update-cache-<uuid>`。 */
export const UPDATE_CACHE_PREFIX = '.update-cache-';

/** 更新缓存目录内保存更新前原版本安装目录的固定名称。 */
export const BACKUP_DIR_NAME = 'existing';

/**
 * 把源路径移动到目标路径；跨设备重命名失败时回退为复制后删除。
 *
 * @param source - 源路径。
 * @param target - 目标路径。
 * @throws {Error} 移动与复制均失败时抛出。
 */
export async function movePath(source: string, target: string): Promise<void> {
  try {
    await rename(source, target);
  } catch (error) {
    if (!isCrossDevice(error)) throw error;
    await cp(source, target, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 判断路径是否存在且可访问。
 *
 * @param path - 待检查的路径。
 * @returns 路径存在时返回 `true`。
 */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 判断中断更新遗留的缓存是否可以安全恢复：仅当没有其他实例的平台安装目录
 * 也位于同一父目录时，该目录下的更新缓存才必然属于当前实例。
 *
 * @param instances - 全部实例记录。
 * @param instanceId - 当前实例 ID。
 * @param cacheRoot - 更新缓存所在的父目录。
 * @returns 可以安全恢复时返回 `true`。
 */
export function canRecoverOrphanedBackup(
  instances: readonly Instance[],
  instanceId: string,
  cacheRoot: string,
): boolean {
  return !instances.some(
    (other) =>
      other.id !== instanceId &&
      other.platform?.installDir &&
      dirname(other.platform.installDir) === cacheRoot,
  );
}

/**
 * 查找缓存目录中最近一份可恢复的原版本备份。
 *
 * @param cacheRoot - 更新缓存所在的父目录。
 * @returns 最近备份的缓存目录与备份路径；没有可恢复备份时返回 `null`。
 */
export async function findOrphanedBackup(
  cacheRoot: string,
): Promise<{ cacheDir: string; existing: string } | null> {
  const entries = await readdir(cacheRoot).catch(() => [] as string[]);
  const backups: Array<{ cacheDir: string; existing: string; mtimeMs: number }> = [];
  for (const name of entries) {
    if (!name.startsWith(UPDATE_CACHE_PREFIX)) continue;
    const cacheDir = join(cacheRoot, name);
    const existing = join(cacheDir, BACKUP_DIR_NAME);
    if (!(await pathExists(existing))) continue;
    const mtimeMs = await stat(cacheDir).then(
      (info) => info.mtimeMs,
      () => 0,
    );
    backups.push({ cacheDir, existing, mtimeMs });
  }
  if (backups.length === 0) return null;
  // 多份遗留备份时取最近修改的一份，其余视为更早的失效残留。
  backups.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { cacheDir: backups[0].cacheDir, existing: backups[0].existing };
}

/**
 * 把上次被中断更新遗留在缓存目录中的原版本恢复回安装目录。
 *
 * 更新进程若在「原版本已移入缓存、新版本尚未提交」之间被强制退出，安装目录会
 * 保持缺失而原版本留在 `.update-cache-<uuid>/existing`。这里把最近一份此类备份
 * 移回安装目录并清掉来源缓存，使用户配置不因更新中断而丢失。
 *
 * @param cacheRoot - 更新缓存所在的父目录。
 * @param installDir - 平台安装目录。
 * @returns 成功恢复时返回来源缓存目录路径；无可恢复内容时返回 `null`。
 */
export async function recoverOrphanedBackup(
  cacheRoot: string,
  installDir: string,
): Promise<string | null> {
  const newest = await findOrphanedBackup(cacheRoot);
  if (!newest) return null;
  await movePath(newest.existing, installDir);
  // 原版本已移出，缓存内只剩下载残留，一并清理。
  await rm(newest.cacheDir, { recursive: true, force: true }).catch(() => undefined);
  return newest.cacheDir;
}

/**
 * 清理更新缓存目录下的全部遗留缓存（`.update-cache-*`）。
 *
 * 仅在调用方确认该缓存目录独占于当前实例时调用，避免误删其他实例正在使用或待恢复的缓存。
 *
 * @param cacheRoot - 更新缓存所在的父目录。
 */
export async function cleanupUpdateCaches(cacheRoot: string): Promise<void> {
  const entries = await readdir(cacheRoot).catch(() => [] as string[]);
  for (const name of entries) {
    if (!name.startsWith(UPDATE_CACHE_PREFIX)) continue;
    await rm(join(cacheRoot, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 判断错误是否为跨设备重命名（EXDEV）错误。
 *
 * @param error - 待判断的异常对象。
 * @returns 错误码为 `EXDEV` 时返回 `true`。
 */
function isCrossDevice(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EXDEV';
}
