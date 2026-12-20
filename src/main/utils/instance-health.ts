import type { Instance } from '../../shared/domain/instance';
import { MofoxError } from '../../shared/domain/error';

/**
 * 断言实例处于可操作状态（`healthy`），否则抛出 `INVALID_STATE`。
 *
 * 损坏实例仅允许修改配置路径、打开文件夹、删除与查看日志；更新中的实例需先由
 * 启动恢复流程处理。缺失 `health` 的历史记录按正常处理，兼容未迁移的测试替身。
 *
 * @param instance - 待操作实例。
 * @param action - 被拒绝的操作名称，用于错误提示（如「启动实例」）。
 * @throws {MofoxError} 实例健康状态非 `healthy` 时抛出 `INVALID_STATE`。
 */
export function assertInstanceOperable(instance: Instance, action: string): void {
  const health = instance.health ?? 'healthy';
  if (health === 'healthy') return;
  if (health === 'broken') {
    throw new MofoxError(
      'INVALID_STATE',
      `实例「${instance.name}」已损坏，请先修复实例路径后再${action}`,
    );
  }
  throw new MofoxError(
    'INVALID_STATE',
    `实例「${instance.name}」上次更新被中断，请先重启启动器处理更新后再${action}`,
  );
}
