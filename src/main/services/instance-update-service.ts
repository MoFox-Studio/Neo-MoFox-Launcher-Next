import { access, cp, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  Instance,
  InstanceProcessSource,
  UpdateInstancePatch,
} from '../../shared/domain/instance';
import type { BotPlatform, InstallContext } from '../../shared/domain/bot-platform';
import type { MirrorSource } from '../../shared/domain/mirror';
import type {
  MofoxUpdateInfo,
  PlatformUpdateInfo,
  UpdateProgressEvent,
} from '../../shared/domain/update';
import { MofoxError } from '../../shared/domain/error';
import {
  checkUpdateStatus,
  checkoutCommit,
  fetchRemoteBranches,
  getCommitList,
  getCurrentBranch,
  getCurrentCommit,
  isGitRepository,
  switchBranch,
  updateToLatest,
} from '../utils/git/git';
import { fetchReleases, githubRepoFromUrl } from '../utils/git/github';

/** 更新操作写入主进程日志文件的回调；`level` 区分信息与错误。 */
export type UpdateLogWriter = (level: 'info' | 'error', message: string) => void;

/** 实例目录内平台更新缓存目录的命名前缀；完整目录名形如 `.update-cache-<uuid>`。 */
const UPDATE_CACHE_PREFIX = '.update-cache-';

/** 更新缓存目录内保存更新前原版本安装目录的固定名称。 */
const BACKUP_DIR_NAME = 'existing';

/**
 * 实例更新服务：管理主程序（Neo-MoFox）分支切换、提交回退与更新，
 * 以及平台适配器的版本切换。
 *
 * 平台更新采用缓存目录先行策略：先把现有安装目录移动到实例内的缓存目录，
 * 再把新版本安装进缓存并保留用户配置，全部成功后一次性拉回安装目录；
 * 任一环节失败则把缓存中的原版本还原到安装目录，保证安装目录始终可用。
 * 若安装目录缺失（例如上次更新被强制退出），会先尝试从遗留缓存恢复原版本，
 * 仍缺失则按首次安装处理，不再让更新直接失败。
 */
export class InstanceUpdateService {
  constructor(
    private readonly repository: {
      list(): Promise<Instance[]>;
      update(instanceId: string, patch: UpdateInstancePatch): Promise<Instance>;
    },
    private readonly registry: { get(platformId: string): BotPlatform },
    private readonly mirrors: { list(): MirrorSource[] },
    private readonly runtime: {
      withStoppedSources<T>(
        instanceId: string,
        sources: readonly InstanceProcessSource[],
        operation: () => Promise<T>,
        restore?: boolean,
      ): Promise<T>;
    },
    private readonly events: { progress(event: UpdateProgressEvent): void },
    private readonly log: UpdateLogWriter = () => undefined,
  ) {}

  /**
   * 获取主程序的版本与更新信息：当前分支、HEAD 提交、远程分支、提交历史与更新状态。
   *
   * @param instanceId - 实例 ID。
   * @returns 包含仓库状态、分支、提交与可更新标记的 MofoxUpdateInfo。
   */
  async getMofoxInfo(instanceId: string): Promise<MofoxUpdateInfo> {
    const instance = await this.find(instanceId);
    const directory = instance.mofoxInstallDir;
    const isRepository = await isGitRepository(directory);
    if (!isRepository) {
      this.log('error', `[${instance.name}] 主程序目录不是 Git 仓库: ${directory}`);
      return {
        isRepository: false,
        branch: null,
        currentCommit: null,
        branches: [],
        commits: [],
        hasUpdate: false,
        behindCount: 0,
        aheadCount: 0,
      };
    }
    // 顺序执行避免两个 git fetch 并发争用引用锁；getCommitList 内部会先加深浅克隆历史。
    const branch = await getCurrentBranch(directory);
    const currentCommit = await getCurrentCommit(directory);
    const commits = await getCommitList(directory);
    const updateStatus = await checkUpdateStatus(directory);
    const branches = await fetchRemoteBranches(this.mirrors.list()).catch(() => [] as string[]);
    if (branch && !branches.includes(branch)) branches.unshift(branch);
    this.log(
      'info',
      `[${instance.name}] 主程序版本信息: 分支=${branch ?? '未知'} 提交=${currentCommit?.hash ?? '未知'} ` +
        `落后=${updateStatus.behindCount} 领先=${updateStatus.aheadCount} 可更新=${updateStatus.hasUpdate} ` +
        `远程分支=${branches.length} 个`,
    );
    return {
      isRepository: true,
      branch,
      currentCommit,
      branches,
      commits,
      ...updateStatus,
    };
  }

  /**
   * 切换主程序到指定分支并拉取最新代码。
   *
   * @param instanceId - 实例 ID。
   * @param branch - 目标分支名。
   * @returns 切换完成后的最新版本信息。
   */
  async switchBranch(instanceId: string, branch: string): Promise<MofoxUpdateInfo> {
    return this.runtime.withStoppedSources(instanceId, ['mofox'], () =>
      this.switchBranchUnlocked(instanceId, branch),
    );
  }

  private async switchBranchUnlocked(instanceId: string, branch: string): Promise<MofoxUpdateInfo> {
    const instance = await this.find(instanceId);
    this.log('info', `[${instance.name}] 开始切换分支到 ${branch}`);
    console.info(`[update] 分支切换已开始：${instance.name}（${instanceId}）→ ${branch}`);
    try {
      await switchBranch(instance.mofoxInstallDir, branch, (message) =>
        this.emit(instanceId, 'switch-branch', -1, message),
      );
      this.log('info', `[${instance.name}] 分支切换完成: ${branch}`);
      console.info(`[update] 分支切换已完成：${instance.name}（${instanceId}）→ ${branch}`);
    } catch (error) {
      this.log('error', `[${instance.name}] 分支切换失败: ${describeError(error)}`);
      throw error;
    }
    return this.getMofoxInfo(instanceId);
  }

  /**
   * 回退主程序到指定提交并同步依赖。
   *
   * @param instanceId - 实例 ID。
   * @param commitHash - 目标提交的短哈希或完整哈希。
   * @returns 回退完成后的最新版本信息。
   */
  async checkoutCommit(instanceId: string, commitHash: string): Promise<MofoxUpdateInfo> {
    return this.runtime.withStoppedSources(instanceId, ['mofox'], () =>
      this.checkoutCommitUnlocked(instanceId, commitHash),
    );
  }

  private async checkoutCommitUnlocked(
    instanceId: string,
    commitHash: string,
  ): Promise<MofoxUpdateInfo> {
    const instance = await this.find(instanceId);
    this.log('info', `[${instance.name}] 开始回退到提交 ${commitHash}`);
    console.info(`[update] 版本回退已开始：${instance.name}（${instanceId}）→ ${commitHash}`);
    try {
      await checkoutCommit(instance.mofoxInstallDir, commitHash, (message) =>
        this.emit(instanceId, 'checkout-commit', -1, message),
      );
      this.log('info', `[${instance.name}] 回退到提交完成: ${commitHash}`);
      console.info(`[update] 版本回退已完成：${instance.name}（${instanceId}）→ ${commitHash}`);
    } catch (error) {
      this.log('error', `[${instance.name}] 回退到提交失败: ${describeError(error)}`);
      throw error;
    }
    return this.getMofoxInfo(instanceId);
  }

  /**
   * 更新主程序到当前分支的最新提交并同步依赖。
   *
   * @param instanceId - 实例 ID。
   * @returns 更新完成后的最新版本信息。
   */
  async updateMofox(instanceId: string): Promise<MofoxUpdateInfo> {
    return this.runtime.withStoppedSources(instanceId, ['mofox'], () =>
      this.updateMofoxUnlocked(instanceId),
    );
  }

  private async updateMofoxUnlocked(instanceId: string): Promise<MofoxUpdateInfo> {
    const instance = await this.find(instanceId);
    this.log('info', `[${instance.name}] 开始更新主程序到最新提交`);
    console.info(`[update] 主程序更新已开始：${instance.name}（${instanceId}）`);
    try {
      await updateToLatest(instance.mofoxInstallDir, (message) =>
        this.emit(instanceId, 'update-mofox', -1, message),
      );
      this.log('info', `[${instance.name}] 主程序更新完成`);
      console.info(`[update] 主程序更新已完成：${instance.name}（${instanceId}）`);
    } catch (error) {
      this.log('error', `[${instance.name}] 主程序更新失败: ${describeError(error)}`);
      throw error;
    }
    return this.getMofoxInfo(instanceId);
  }

  /**
   * 获取平台适配器的版本与更新信息。
   *
   * @param instanceId - 实例 ID。
   * @returns 包含是否安装、当前版本与可用 Release 列表的 PlatformUpdateInfo。
   */
  async getPlatformInfo(instanceId: string): Promise<PlatformUpdateInfo> {
    const instance = await this.find(instanceId);
    if (!instance.platform?.id) {
      this.log('error', `[${instance.name}] 实例未安装平台`);
      return { installed: false, currentVersion: null, releases: [] };
    }
    const platform = this.registry.get(instance.platform.id);
    // 平台元数据中的 GitHub 地址是安装/更新来源的唯一声明点；仓库归档时用户可
    // 通过自定义安装参数写入 fork 地址，更新流程据此取到与安装一致的仓库。
    const repository = githubRepoFromUrl(platform.defaultMetadata['github'] ?? '');
    const releases = await fetchReleases(this.mirrors.list(), repository);
    this.log(
      'info',
      `[${instance.name}] 平台版本信息: 当前=${instance.platform.version ?? '未知'} 可用版本=${releases.length} 个`,
    );
    return {
      installed: true,
      currentVersion: instance.platform.version,
      releases,
    };
  }

  /**
   * 更新平台适配器到指定版本（空字符串表示最新发行版）。
   *
   * 采用缓存目录先行策略：先停止平台进程并把现有安装目录移动到实例内缓存，
   * 再把新版本安装进缓存并保留用户配置目录，全部成功后一次性拉回安装目录；
   * 失败时还原缓存中的原版本，保证安装目录始终可用。
   * 安装目录缺失时先尝试恢复上次被中断更新遗留的原版本，仍缺失则按首次安装处理。
   *
   * @param instanceId - 实例 ID。
   * @param version - 目标版本 tag；空字符串表示最新发行版。
   * @returns 更新完成后的最新平台版本信息。
   * @throws {MofoxError} 实例未安装平台或更新失败时抛出。
   */
  async updatePlatform(instanceId: string, version: string): Promise<PlatformUpdateInfo> {
    return this.runtime.withStoppedSources(instanceId, ['platform'], () =>
      this.updatePlatformUnlocked(instanceId, version),
    );
  }

  private async updatePlatformUnlocked(
    instanceId: string,
    version: string,
  ): Promise<PlatformUpdateInfo> {
    const instance = await this.find(instanceId);
    if (!instance.platform?.id || !instance.platform.installDir) {
      throw new MofoxError('NOT_FOUND', '实例未安装平台');
    }
    const platform = this.registry.get(instance.platform.id);
    const installDir = instance.platform.installDir;
    const cacheRoot = dirname(installDir);
    const cacheDir = join(cacheRoot, `${UPDATE_CACHE_PREFIX}${randomUUID()}`);
    const backup = join(cacheDir, BACKUP_DIR_NAME);
    const target = version.trim() || 'latest';

    this.log('info', `[${instance.name}] 开始更新平台 ${platform.name} 到 ${target}`);
    console.info(
      `[update] 平台更新已开始：${instance.name}（${instanceId}）${platform.name} → ${target}`,
    );

    // 安装目录缺失时先恢复上次被中断更新遗留的原版本；仍缺失则按首次安装处理。
    let hasExisting = await pathExists(installDir);
    if (!hasExisting && (await canRecoverOrphanedBackup(this.repository, instanceId, cacheRoot))) {
      this.emit(instanceId, 'update-platform', 0.05, '正在检查上次未完成的更新...');
      const recovered = await recoverOrphanedBackup(cacheRoot, installDir);
      if (recovered) {
        hasExisting = true;
        this.log('info', `[${instance.name}] 检测到上次更新被中断，已恢复原平台目录: ${recovered}`);
      }
    }

    this.emit(
      instanceId,
      'update-platform',
      0.08,
      hasExisting ? '正在把现有平台移动到缓存目录...' : '未发现现有平台，将直接安装新版本...',
    );
    await rm(cacheDir, { recursive: true, force: true });
    await mkdir(cacheDir, { recursive: true });
    if (hasExisting) await movePath(installDir, backup);

    let committed = false;
    let rollbackFailed = false;
    try {
      this.emit(
        instanceId,
        'update-platform',
        0.12,
        target === 'latest'
          ? `正在下载 ${platform.name} 最新版本...`
          : `正在下载 ${platform.name} ${target}...`,
      );
      const installContext: InstallContext = {
        instanceId,
        version: target,
        workDir: join(cacheDir, 'work'),
        targetDir: join(cacheDir, 'target'),
        mirrors: this.mirrors.list(),
      };
      const result = await platform.update(installContext);

      // 保留用户数据目录（如 NapCat/SnowLuma 的 config），避免更新后丢失 WS 配置。
      this.emit(instanceId, 'update-platform', 0.82, '正在保留用户配置...');
      await restoreUserData(backup, result.installPath, 'config');

      this.emit(instanceId, 'update-platform', 0.9, '正在把新版本安装回实例目录...');
      await rm(installDir, { recursive: true, force: true }).catch(() => undefined);
      await movePath(result.installPath, installDir);

      await this.repository.update(instanceId, {
        platform: { ...instance.platform, version: result.version },
      });
      committed = true;
      this.emit(instanceId, 'update-platform', 1, '平台更新完成');
      this.log('info', `[${instance.name}] 平台更新完成: ${result.version}`);
      console.info(
        `[update] 平台更新已完成：${instance.name}（${instanceId}）版本=${result.version}`,
      );
      return this.getPlatformInfo(instanceId);
    } catch (error) {
      if (committed) throw error;
      const message = describeError(error);
      this.log('error', `[${instance.name}] 平台更新失败: ${message}`);
      this.emit(instanceId, 'update-platform', -1, '更新失败，正在恢复原版本...', message);
      await rm(installDir, { recursive: true, force: true }).catch(() => undefined);
      if (await pathExists(backup)) {
        try {
          await movePath(backup, installDir);
        } catch (rollbackError) {
          rollbackFailed = true;
          throw new MofoxError(
            'IO_ERROR',
            `更新失败且自动恢复失败，原文件保留于 ${backup}: ${describeError(rollbackError)}`,
          );
        }
      }
      throw error;
    } finally {
      if (!rollbackFailed)
        await rm(cacheDir, { recursive: true, force: true }).catch(() => undefined);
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

  /**
   * 发布更新进度事件。
   *
   * @param instanceId - 实例 ID。
   * @param phase - 操作阶段标识。
   * @param percent - 当前阶段内 0..1 进度；-1 表示不可测量。
   * @param message - 人类可读进度文本。
   * @param error - 可选的失败原因。
   */
  private emit(
    instanceId: string,
    phase: string,
    percent: number,
    message: string,
    error?: string,
  ): void {
    this.log(error ? 'error' : 'info', `${phase}: ${message}${error ? ` - ${error}` : ''}`);
    this.events.progress({ instanceId, phase, percent, message, error });
  }
}

/**
 * 把源路径移动到目标路径；跨设备重命名失败时回退为复制后删除。
 *
 * @param source - 源路径。
 * @param target - 目标路径。
 * @throws {Error} 移动与复制均失败时抛出。
 */
async function movePath(source: string, target: string): Promise<void> {
  try {
    await rename(source, target);
  } catch (error) {
    if (!isCrossDevice(error)) throw error;
    await cp(source, target, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 把任意异常转成可写日志的单行文本。
 *
 * @param error - 待描述的异常值。
 * @returns 异常对象的消息或字符串化结果。
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 把备份目录中的用户数据目录恢复到新安装根目录，失败不中断流程。
 *
 * @param backup - 原版本备份目录。
 * @param newRoot - 新版本安装根目录。
 * @param relative - 需要保留的相对目录（如 `config`）。
 */
async function restoreUserData(backup: string, newRoot: string, relative: string): Promise<void> {
  const source = join(backup, relative);
  const target = join(newRoot, relative);
  if (!(await pathExists(source))) return;
  await rm(target, { recursive: true, force: true }).catch(() => undefined);
  await cp(source, target, { recursive: true });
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

/**
 * 判断路径是否存在且可访问。
 *
 * @param path - 待检查的路径。
 * @returns 路径存在时返回 `true`。
 */
async function pathExists(path: string): Promise<boolean> {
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
 * @param repository - 实例仓库。
 * @param instanceId - 当前实例 ID。
 * @param cacheRoot - 更新缓存所在的父目录。
 * @returns 可以安全恢复时返回 `true`。
 */
async function canRecoverOrphanedBackup(
  repository: { list(): Promise<Instance[]> },
  instanceId: string,
  cacheRoot: string,
): Promise<boolean> {
  const instances = await repository.list();
  return !instances.some(
    (other) =>
      other.id !== instanceId &&
      other.platform?.installDir &&
      dirname(other.platform.installDir) === cacheRoot,
  );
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
async function recoverOrphanedBackup(
  cacheRoot: string,
  installDir: string,
): Promise<string | null> {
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
  const newest = backups[0];
  await movePath(newest.existing, installDir);
  // 原版本已移出，缓存内只剩下载残留，一并清理。
  await rm(newest.cacheDir, { recursive: true, force: true }).catch(() => undefined);
  return newest.cacheDir;
}
