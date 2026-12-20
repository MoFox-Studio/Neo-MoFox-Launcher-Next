import { dirname } from 'node:path';
import type {
  Instance,
  InstanceHealth,
  InstanceIntegrityIssue,
  InstanceIntegrityProblem,
  StartupCheckResult,
  UpdateInstancePatch,
  UpdateInterruptedIssue,
} from '../../shared/domain/instance';
import type { BotPlatform } from '../../shared/domain/bot-platform';
import { MofoxError } from '../../shared/domain/error';
import { isPlatformInstallDir, isValidMofoxInstallDir } from './common-service';
import {
  canRecoverOrphanedBackup,
  cleanupUpdateCaches,
  findOrphanedBackup,
  pathExists,
  recoverOrphanedBackup,
} from '../utils/update-cache';

/**
 * 实例完整性检查与健康状态服务：在启动器启动时核验实例磁盘文件是否齐全，
 * 并把结果持久化为实例健康状态（`broken` / `healthy`），同时检测更新被中断的实例。
 *
 * 校验范围与实例管理写入前的核验保持一致：主程序目录必须存在且含 `main.py`；
 * 已配置平台的安装目录必须能被该平台的启动入口探测解析。虚拟环境由 uv 自动重建，
 * 因此不作为残缺判定。健康状态为 `updating` 的实例视为上次更新被中断，保持原值
 * 直到用户在启动弹窗中选择恢复原版本或放弃恢复。
 */
export class InstanceIntegrityService {
  constructor(
    private readonly repository: {
      list(): Promise<Instance[]>;
      update(instanceId: string, patch: UpdateInstancePatch): Promise<Instance>;
    },
    private readonly platforms: { get(platformId: string): BotPlatform },
  ) {}

  /**
   * 执行启动检查：更新损坏实例的健康状态并收集更新中断的实例。
   *
   * 损坏实例会被持久化为 `broken`；此前为 `broken` 但本次检查通过的实例恢复为
   * `healthy`。`updating` 实例不做健康改写，交由弹窗流程恢复或放弃。
   *
   * @returns 损坏实例列表与更新中断实例列表。
   */
  async check(): Promise<StartupCheckResult> {
    const instances = await this.repository.list();
    const broken: InstanceIntegrityIssue[] = [];
    const interrupted: UpdateInterruptedIssue[] = [];
    for (const instance of instances) {
      if (instance.health === 'updating') {
        interrupted.push({
          instanceId: instance.id,
          name: instance.name,
          recoverable: await this.canRecoverInterrupted(instance, instances),
        });
        continue;
      }
      const problems = await this.inspect(instance);
      if (problems.length > 0) {
        await this.persistHealth(instance, 'broken');
        broken.push({ instanceId: instance.id, name: instance.name, problems });
      } else if (instance.health === 'broken') {
        await this.persistHealth(instance, 'healthy');
      }
    }
    console.info(
      `[integrity] 检查完成：${instances.length} 个实例中发现 ${broken.length} 个损坏、` +
        `${interrupted.length} 个更新中断`,
    );
    return { broken, interrupted };
  }

  /**
   * 重新核验单个实例的完整性并同步健康状态，供修改路径后即时恢复。
   *
   * 健康状态为 `updating` 的实例保持原值，避免覆盖尚未处理的更新中断标记。
   *
   * @param instanceId - 待核验的实例 ID。
   * @returns 同步健康状态后的最新实例记录。
   * @throws {MofoxError} 实例不存在时抛出 `NOT_FOUND`。
   */
  async refreshHealth(instanceId: string): Promise<Instance> {
    const instance = await this.find(instanceId);
    if (instance.health === 'updating') return instance;
    const problems = await this.inspect(instance);
    const desired: InstanceHealth = problems.length > 0 ? 'broken' : 'healthy';
    return this.persistHealth(instance, desired);
  }

  /**
   * 恢复被中断更新遗留的原版本，并重新核验健康状态。
   *
   * 平台安装目录缺失且存在可恢复的遗留备份时把原版本移回安装目录，并清理该实例独占
   * 缓存目录中的其余残留；随后按完整性检查结果把健康状态置为 `healthy` 或 `broken`。
   *
   * @param instanceId - 更新中断的实例 ID。
   * @returns 处理后的最新实例记录；实例不处于 `updating` 时原样返回。
   * @throws {MofoxError} 实例不存在时抛出 `NOT_FOUND`。
   */
  async recoverInterrupted(instanceId: string): Promise<Instance> {
    const instance = await this.find(instanceId);
    if (instance.health !== 'updating') return instance;
    const instances = await this.repository.list();
    const platformDir = instance.platform.installDir?.trim();
    if (platformDir) {
      const cacheRoot = dirname(platformDir);
      if (canRecoverOrphanedBackup(instances, instance.id, cacheRoot)) {
        if (!(await pathExists(platformDir))) {
          const recovered = await recoverOrphanedBackup(cacheRoot, platformDir);
          if (recovered) {
            console.info(
              `[integrity] 已恢复被中断更新的原平台目录：${instance.name}（${recovered}）`,
            );
          }
        }
        await cleanupUpdateCaches(cacheRoot);
      }
    }
    const problems = await this.inspect(instance);
    const health: InstanceHealth = problems.length > 0 ? 'broken' : 'healthy';
    const updated = await this.persistHealth(instance, health);
    console.info(
      `[integrity] 更新中断处理完成（恢复原版本）：${instance.name} 健康状态=${updated.health}`,
    );
    return updated;
  }

  /**
   * 放弃恢复被中断的更新：清理遗留更新缓存并重新核验健康状态。
   *
   * 若安装目录已缺失，重新核验会把实例置为 `broken`，由用户通过修复路径或删除处理。
   *
   * @param instanceId - 更新中断的实例 ID。
   * @returns 处理后的最新实例记录；实例不处于 `updating` 时原样返回。
   * @throws {MofoxError} 实例不存在时抛出 `NOT_FOUND`。
   */
  async dismissInterrupted(instanceId: string): Promise<Instance> {
    const instance = await this.find(instanceId);
    if (instance.health !== 'updating') return instance;
    const instances = await this.repository.list();
    const platformDir = instance.platform.installDir?.trim();
    if (platformDir) {
      const cacheRoot = dirname(platformDir);
      if (canRecoverOrphanedBackup(instances, instance.id, cacheRoot)) {
        await cleanupUpdateCaches(cacheRoot);
      }
    }
    const problems = await this.inspect(instance);
    const health: InstanceHealth = problems.length > 0 ? 'broken' : 'healthy';
    const updated = await this.persistHealth(instance, health);
    console.info(
      `[integrity] 更新中断处理完成（不恢复）：${instance.name} 健康状态=${updated.health}`,
    );
    return updated;
  }

  /**
   * 判断更新中断实例是否存在可恢复的遗留备份：平台安装目录缺失且缓存目录独占、
   * 缓存内存在 `existing` 备份目录。
   *
   * @param instance - 待判断的实例。
   * @param instances - 全部实例记录，用于判定缓存目录是否独占。
   * @returns 可恢复时返回 `true`。
   */
  private async canRecoverInterrupted(
    instance: Instance,
    instances: readonly Instance[],
  ): Promise<boolean> {
    const platformDir = instance.platform.installDir?.trim();
    if (!platformDir) return false;
    if (await pathExists(platformDir)) return false;
    const cacheRoot = dirname(platformDir);
    if (!canRecoverOrphanedBackup(instances, instance.id, cacheRoot)) return false;
    return (await findOrphanedBackup(cacheRoot)) !== null;
  }

  /**
   * 核验单个实例的缺失项。
   *
   * @param instance - 待核验的实例记录。
   * @returns 缺失项数组；完整时为 `[]`。
   */
  private async inspect(instance: Instance): Promise<InstanceIntegrityProblem[]> {
    const problems: InstanceIntegrityProblem[] = [];
    const mofoxDir = instance.mofoxInstallDir?.trim();
    if (mofoxDir && !(await isValidMofoxInstallDir(mofoxDir))) {
      problems.push('mofox');
    }
    const platform = instance.platform;
    if (platform?.id && platform?.installDir) {
      if (!(await isPlatformInstallDir(this.platforms, platform.id, platform.installDir))) {
        problems.push('platform');
      }
    }
    return problems;
  }

  /**
   * 持久化实例健康状态；写仓库失败时记录日志并降级返回原记录，不阻断启动检查。
   *
   * @param instance - 目标实例。
   * @param health - 目标健康状态。
   * @returns 写入成功（或已一致）时返回更新后的记录，失败时返回原记录。
   */
  private async persistHealth(instance: Instance, health: InstanceHealth): Promise<Instance> {
    if (instance.health === health) return instance;
    try {
      await this.repository.update(instance.id, { health });
      return { ...instance, health };
    } catch (error) {
      console.error(
        `[integrity] 无法持久化实例健康状态：${instance.id}：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return instance;
    }
  }

  /**
   * 按 ID 从仓库查找实例，空 ID 或不存在时抛错。
   *
   * @param instanceId - 实例 ID。
   * @returns 匹配的实例记录。
   * @throws {MofoxError} 空 ID 抛 `INVALID_ARGUMENT`；未找到抛 `NOT_FOUND`。
   */
  private async find(instanceId: string): Promise<Instance> {
    if (!instanceId.trim()) throw new MofoxError('INVALID_ARGUMENT', 'Instance ID is required');
    const instance = (await this.repository.list()).find(
      (candidate) => candidate.id === instanceId,
    );
    if (!instance) throw new MofoxError('NOT_FOUND', `未知实例: ${instanceId}`);
    return instance;
  }
}
