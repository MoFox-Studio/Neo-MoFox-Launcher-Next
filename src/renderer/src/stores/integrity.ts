import { defineStore } from 'pinia';
import { ref } from 'vue';
import type {
  InstanceIntegrityIssue,
  StartupCheckResult,
  UpdateInterruptedIssue,
} from '@shared/domain/instance';
import { mofoxApi } from '@/services/mofox-api';
import { useInstancesStore } from './instances';

/**
 * 启动检查弹窗仓库：载入损坏实例与更新中断实例，逐项由用户决定处理方式。
 *
 * - 损坏实例：删除（复用实例仓库移除动作）或保留；
 * - 更新中断实例：恢复原版本、放弃恢复（清理遗留缓存并复查），文件完好时仅确认。
 *
 * 处理完成后刷新实例列表，让健康状态即时同步到界面。
 */
export const useIntegrityStore = defineStore('integrity', () => {
  const open = ref(false);
  const issues = ref<InstanceIntegrityIssue[]>([]);
  const interrupted = ref<UpdateInterruptedIssue[]>([]);
  /** 正在处理中的实例 ID，用于禁用对应操作按钮并展示进度。 */
  const pending = ref<Set<string>>(new Set());
  /** 已处理完成的实例 ID → 展示用结果文案，用于确认特效后再由组件调用 `finishResolve` 移出列表。 */
  const resolved = ref<Map<string, string>>(new Map());

  function openWith(result: StartupCheckResult): void {
    issues.value = [...result.broken];
    interrupted.value = [...result.interrupted];
    pending.value = new Set();
    resolved.value = new Map();
    open.value = issues.value.length > 0 || interrupted.value.length > 0;
  }

  function close(): void {
    open.value = false;
    issues.value = [];
    interrupted.value = [];
    pending.value = new Set();
    resolved.value = new Map();
  }

  async function withPending(instanceId: string, action: () => Promise<void>): Promise<void> {
    if (pending.value.has(instanceId)) return;
    pending.value = new Set(pending.value).add(instanceId);
    try {
      await action();
    } finally {
      const next = new Set(pending.value);
      next.delete(instanceId);
      pending.value = next;
    }
  }

  function markResolved(instanceId: string, label: string): void {
    resolved.value = new Map(resolved.value).set(instanceId, label);
  }

  /**
   * 处理单个损坏实例的决策。
   *
   * 操作完成后先标记为已处理（保留在列表中供确认特效展示），
   * 由渲染端在动画结束后调用 {@link finishResolve} 真正移出。
   *
   * @param instanceId - 待处理实例 ID。
   * @param deleteIt - 为 `true` 时删除该实例，为 `false` 时保留记录。
   */
  async function resolve(instanceId: string, deleteIt: boolean): Promise<void> {
    await withPending(instanceId, async () => {
      if (deleteIt) {
        // 完整性弹窗里的文件本就缺失，删除时连剩余文件一起清理。
        await useInstancesStore().remove(instanceId, 'files');
      }
      markResolved(instanceId, deleteIt ? '已删除' : '已保留');
    });
  }

  /**
   * 恢复被中断更新遗留的原版本，并刷新实例健康状态。
   *
   * @param instanceId - 更新中断的实例 ID。
   */
  async function recoverUpdate(instanceId: string): Promise<void> {
    await withPending(instanceId, async () => {
      const updated = await mofoxApi.recoverInstanceUpdate(instanceId);
      markResolved(instanceId, updated.health === 'broken' ? '已恢复（仍损坏）' : '已恢复原版本');
      await useInstancesStore().refresh();
    });
  }

  /**
   * 放弃恢复被中断的更新：清理遗留缓存并重新核验健康状态。
   *
   * @param instanceId - 更新中断的实例 ID。
   */
  async function dismissUpdate(instanceId: string): Promise<void> {
    await withPending(instanceId, async () => {
      const updated = await mofoxApi.dismissInstanceUpdate(instanceId);
      markResolved(instanceId, updated.health === 'broken' ? '已放弃（实例损坏）' : '已确认');
      await useInstancesStore().refresh();
    });
  }

  /**
   * 确认特效结束后把实例移出列表，全部处理完时关闭弹窗。
   *
   * @param instanceId - 已展示确认效果的实例 ID。
   */
  function finishResolve(instanceId: string): void {
    issues.value = issues.value.filter((issue) => issue.instanceId !== instanceId);
    interrupted.value = interrupted.value.filter((issue) => issue.instanceId !== instanceId);
    const next = new Map(resolved.value);
    next.delete(instanceId);
    resolved.value = next;
    if (issues.value.length === 0 && interrupted.value.length === 0) open.value = false;
  }

  /** 全部保留损坏实例（不改动其健康状态），全部处理完时关闭弹窗。 */
  function keepAllBroken(): void {
    issues.value = [];
    if (interrupted.value.length === 0) close();
  }

  /** 全部放弃恢复更新中断实例：逐个清理缓存并复查。 */
  async function dismissAllInterrupted(): Promise<void> {
    for (const issue of [...interrupted.value]) {
      if (!resolved.value.has(issue.instanceId)) await dismissUpdate(issue.instanceId);
    }
  }

  return {
    open,
    issues,
    interrupted,
    pending,
    resolved,
    openWith,
    close,
    resolve,
    recoverUpdate,
    dismissUpdate,
    finishResolve,
    keepAllBroken,
    dismissAllInterrupted,
  };
});
