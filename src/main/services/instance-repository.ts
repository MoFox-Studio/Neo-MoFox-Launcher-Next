import { copyFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  INSTANCES_VERSION,
  type CreateInstanceInput,
  type Instance,
  type InstanceHealth,
  type InstanceRepositoryFile,
  type InstanceStatus,
  type InstalledPlatform,
  type UpdateInstancePatch,
} from '../../shared/domain/instance';
import { MofoxError } from '../../shared/domain/error';
import { writeJsonAtomic } from '../utils/atomic-json';
import { generateInstanceId } from '../utils/id-generator';
import {
  DEFAULT_INSTANCE,
  inferVenvDir,
  normalizePlatformValue,
  normalizeRepositoryFile,
} from '../utils/instance-migrations';

/** 实例仓库负责把磁盘 JSON 规范化为领域记录，并通过串行原子写维持内存与持久化状态一致。 */
type DiagnosticReporter = (message: string, error: Error) => void;

export class InstanceRepository {
  private readonly path: string;
  private instances?: Instance[];
  private loading?: Promise<Instance[]>;
  private writeQueue: Promise<void> = Promise.resolve();
  private writeBlockedReason?: Error;

  constructor(
    dataDirectory: string,
    private readonly report: DiagnosticReporter = (message, error) => console.error(message, error),
  ) {
    this.path = join(dataDirectory, 'instances.json');
  }

  /** 实例仓库源文件（instances.json）的绝对路径，供「打开源文件」等能力使用。 */
  get filePath(): string {
    return this.path;
  }

  /**
   * 列出全部实例，返回内存快照的浅拷贝。
   *
   * 首次调用会从磁盘加载并缓存；后续调用直接返回缓存。
   *
   * @returns 实例对象数组的浅拷贝。
   */
  async list(): Promise<Instance[]> {
    if (!this.instances) this.instances = await (this.loading ??= this.load());
    return this.instances.map(cloneInstance);
  }

  /**
   * 新增实例记录：由仓库在内部用默认值补齐完整结构后追加。
   *
   * 调用方只需提供业务字段；ID、状态、创建时间等由仓库构建。重复 ID 视为冲突并拒绝。
   *
   * @param input - 新增实例的业务字段。
   * @returns 已持久化的实例对象（浅拷贝）。
   * @throws {MofoxError} 名称为空或 ID 已存在时抛出 `INVALID_ARGUMENT`/`CONFLICT`。
   */
  async create(input: CreateInstanceInput): Promise<Instance> {
    const name = requireText(input.name, '实例名称不能为空');
    const mofoxInstallDir = input.mofoxInstallDir?.trim() ?? '';
    const instance = buildInstance({
      id: input.id?.trim() || generateInstanceId(),
      name,
      mofoxInstallDir,
      venvDir: inferVenvDir(input.venvDir ?? '', mofoxInstallDir),
      platform: normalizePlatformValue(input.platform),
      status: 'stopped',
      createdAt: Date.now(),
      autoStart: input.autoStart === true,
    });
    await this.mutate((instances) => {
      if (instances.some((candidate) => candidate.id === instance.id)) {
        throw new MofoxError('CONFLICT', `实例 ID 已存在: ${instance.id}`);
      }
      instances.push(cloneInstance(instance));
    });
    console.info(`[repository] 实例已添加：${instance.name}（${instance.id}）`);
    return cloneInstance(instance);
  }

  /**
   * 更新实例记录：加载现有记录后原地合并补丁，未提供的字段保持原值。
   *
   * 变更通过串行队列与原子写入持久化。
   *
   * @param instanceId - 待更新的实例 ID。
   * @param patch - 需要更新的字段；省略的字段保持不变。
   * @returns 更新后的实例对象（浅拷贝）。
   * @throws {MofoxError} ID 为空抛 `INVALID_ARGUMENT`；实例不存在抛 `NOT_FOUND`。
   */
  async update(instanceId: string, patch: UpdateInstancePatch): Promise<Instance> {
    requireId(instanceId);
    if (patch.name !== undefined && !patch.name.trim()) {
      throw new MofoxError('INVALID_ARGUMENT', '实例名称不能为空');
    }
    let updated: Instance | undefined;
    await this.mutate((instances) => {
      const index = instances.findIndex((candidate) => candidate.id === instanceId);
      if (index < 0) throw new MofoxError('NOT_FOUND', `未知实例: ${instanceId}`);
      const current = instances[index];
      const mofoxInstallDir =
        patch.mofoxInstallDir !== undefined
          ? patch.mofoxInstallDir.trim()
          : current.mofoxInstallDir;
      const venvDir = patch.venvDir !== undefined ? patch.venvDir : current.venvDir;
      updated = buildInstance({
        ...current,
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        mofoxInstallDir,
        ...(patch.platform !== undefined
          ? { platform: normalizePlatformValue(patch.platform) }
          : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.health !== undefined ? { health: patch.health } : {}),
        ...(patch.lastStartedAt !== undefined ? { lastStartedAt: patch.lastStartedAt } : {}),
        ...(patch.autoStart !== undefined ? { autoStart: patch.autoStart } : {}),
        ...(patch.extra !== undefined ? { extra: { ...current.extra, ...patch.extra } } : {}),
        // 虚拟环境路径由前端在切换主程序路径时自动跟随，后端仅做默认值兜底。
        venvDir: inferVenvDir(venvDir, mofoxInstallDir),
      });
      instances[index] = cloneInstance(updated);
    });
    console.info(`[repository] 实例已更新：${instanceId}`);
    return cloneInstance(updated!);
  }

  /**
   * 按 ID 移除实例记录；ID 不存在时静默返回。
   *
   * @param instanceId - 待移除的实例 ID。
   * @throws {MofoxError} instanceId 为空时抛出 `INVALID_ARGUMENT`。
   */
  async remove(instanceId: string): Promise<void> {
    if (!instanceId.trim()) throw new MofoxError('INVALID_ARGUMENT', 'Instance ID is required');
    let removed = false;
    await this.mutate((instances) => {
      const index = instances.findIndex((instance) => instance.id === instanceId);
      if (index >= 0) {
        instances.splice(index, 1);
        removed = true;
      }
    });
    if (removed) console.info(`[repository] 实例已移除：${instanceId}`);
  }

  /**
   * 批量合并外部迁移记录：同 ID 或同 mofoxInstallDir 视为冲突并跳过。
   * 调用方据此决定是否覆盖；返回实际写入的实例与被跳过的实例。
   */
  async mergeExternal(
    incoming: Instance[],
  ): Promise<{ imported: Instance[]; skipped: Instance[] }> {
    const imported: Instance[] = [];
    const skipped: Instance[] = [];
    await this.mutate((instances) => {
      const byId = new Set(instances.map((instance) => instance.id));
      const byPath = new Set(
        instances.map((instance) => instance.mofoxInstallDir).filter((value) => value.trim()),
      );
      for (const candidate of incoming) {
        try {
          validateInstance(candidate);
        } catch {
          skipped.push(candidate);
          continue;
        }
        if (byId.has(candidate.id) || byPath.has(candidate.mofoxInstallDir)) {
          skipped.push(candidate);
          continue;
        }
        byId.add(candidate.id);
        byPath.add(candidate.mofoxInstallDir);
        instances.push(cloneInstance(candidate));
        imported.push(cloneInstance(candidate));
      }
    });
    console.info(
      `[repository] 外部实例已合并：导入 ${imported.length} 个，跳过 ${skipped.length} 个`,
    );
    return { imported, skipped };
  }

  private async mutate(change: (instances: Instance[]) => void): Promise<void> {
    // 所有变更复用同一队列，避免安装、运行时状态更新等并发写丢失记录。
    const operation = this.writeQueue.then(async () => {
      const instances = await this.list();
      if (this.writeBlockedReason) {
        throw new MofoxError(
          'UNAVAILABLE',
          `实例仓库处于只读保护状态：${this.writeBlockedReason.message}`,
        );
      }
      change(instances);
      await writeJsonAtomic(this.path, { version: INSTANCES_VERSION, instances });
      this.instances = instances;
    });
    this.writeQueue = operation.catch(() => undefined);
    await operation;
  }

  private async load(): Promise<Instance[]> {
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as unknown;
      this.assertSupportedFile(parsed);
      let skippedInvalidRecord = false;
      const file = normalizeRepositoryFile(parsed, (message, error) => {
        skippedInvalidRecord = true;
        this.report(message, error);
      });
      if (skippedInvalidRecord) {
        await this.preserveCorruptFile();
        this.writeBlockedReason = new Error('存在无法解析的实例记录，请先从备份恢复或修复文件');
        return file.instances;
      }
      // 版本升级或结构偏离默认 schema 时立即回写，既补齐新增字段也移除已废弃字段。
      if (!isCanonicalRepositoryFile(parsed, file)) {
        await writeJsonAtomic(this.path, file).catch((error) => {
          this.report('无法持久化规范化后的实例仓库', toError(error));
        });
      }
      return file.instances;
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return [];
      const parsedError = toError(error);
      this.report(`无法读取实例仓库 ${this.path}`, parsedError);
      if (error instanceof MofoxError && /更新版本/.test(error.message)) throw error;
      await this.preserveCorruptFile();
      const recovered = await this.recoverBackup();
      if (recovered) return recovered;
      this.writeBlockedReason = parsedError;
      return [];
    }
  }

  private assertSupportedFile(value: unknown): void {
    if (!Array.isArray(value) && (!isRecord(value) || !Array.isArray(value.instances))) {
      throw new MofoxError('INVALID_ARGUMENT', '实例仓库顶层结构无效');
    }
    if (isRecord(value) && typeof value.version === 'number' && value.version > INSTANCES_VERSION) {
      throw new MofoxError(
        'UNAVAILABLE',
        `实例仓库来自更新版本（${value.version} > ${INSTANCES_VERSION}），当前程序拒绝降级写入`,
      );
    }
  }

  private async preserveCorruptFile(): Promise<void> {
    await copyFile(this.path, `${this.path}.corrupt.${Date.now()}`).catch(() => undefined);
  }

  private async recoverBackup(): Promise<Instance[] | undefined> {
    const backupPath = `${this.path}.bak`;
    try {
      const parsed = JSON.parse(await readFile(backupPath, 'utf8')) as unknown;
      this.assertSupportedFile(parsed);
      let invalid = false;
      const file = normalizeRepositoryFile(parsed, (message, error) => {
        invalid = true;
        this.report(message, error);
      });
      if (invalid) return undefined;
      await copyFile(backupPath, this.path);
      this.report('已从备份恢复实例仓库', new Error(backupPath));
      return file.instances;
    } catch {
      return undefined;
    }
  }
}

/**
 * 在内部构建完整的实例记录：以默认结构为基底，用调用方提供的字段覆盖。
 *
 * 调用方无需拼装完整 JSON，缺失字段一律落到 {@link DEFAULT_INSTANCE} 的默认值。
 *
 * @param seed - 部分字段；ID 必填，其余可选。
 * @returns 覆盖了全部字段的 {@link Instance}。
 */
function buildInstance(seed: {
  id: string;
  name?: string;
  mofoxInstallDir?: string;
  platform?: InstalledPlatform;
  venvDir?: string;
  status?: InstanceStatus;
  health?: InstanceHealth;
  createdAt?: number;
  lastStartedAt?: number | null;
  autoStart?: boolean;
}): Instance {
  return { ...DEFAULT_INSTANCE, ...seed };
}

/** 判断磁盘原始值是否已完全符合当前仓库与实例结构，避免无变化时重复写入。 */
function isCanonicalRepositoryFile(value: unknown, file: InstanceRepositoryFile): boolean {
  if (!isRecord(value) || value.version !== INSTANCES_VERSION || !Array.isArray(value.instances)) {
    return false;
  }
  return (
    value.instances.length === file.instances.length &&
    value.instances.every((instance, index) =>
      isCanonicalInstance(instance, file.instances[index]),
    ) &&
    Object.keys(value).length === 2
  );
}

/** 仅接受键和值均与规范化实例一致的记录，额外或缺失字段都会触发回写。 */
function isCanonicalInstance(value: unknown, instance: Instance | undefined): boolean {
  return Boolean(instance && isRecord(value) && JSON.stringify(value) === JSON.stringify(instance));
}

/** 复制平台与附加信息对象，避免调用方修改返回值后污染仓库缓存。 */
function cloneInstance(instance: Instance): Instance {
  return { ...instance, platform: { ...instance.platform }, extra: { ...instance.extra } };
}

/**
 * 校验实例记录的关键字段是否非空。
 *
 * @param instance - 待校验的实例对象。
 * @throws {MofoxError} ID 或名称为空时抛出 `INVALID_ARGUMENT`。
 */
function validateInstance(instance: Instance): void {
  if (!instance.id.trim() || !instance.name.trim()) {
    throw new MofoxError('INVALID_ARGUMENT', 'Instance ID and name are required');
  }
}

/** 校验实例 ID 字符串并返回，空值抛出 `INVALID_ARGUMENT`。 */
function requireId(value: string): string {
  if (!value.trim()) throw new MofoxError('INVALID_ARGUMENT', 'Instance ID is required');
  return value;
}

/** 校验必填文本在进入持久化层前已经去除首尾空白。 */
function requireText(value: string, message: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new MofoxError('INVALID_ARGUMENT', message);
  return trimmed;
}

/**
 * 判断值是否为普通对象（非数组、非 null）。
 *
 * @param value - 待判断的值。
 * @returns 值为 Record 时返回 `true`。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 将任意值转换为 Error 实例，便于诊断报告统一处理。
 *
 * @param value - 待转换的值。
 * @returns Error 实例。
 */
function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
