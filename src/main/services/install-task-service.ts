import { constants } from 'node:fs';
import { access, cp, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { CreateInstanceInput } from '../../shared/domain/instance';
import type { Instance } from '../../shared/domain/instance';
import type { PlatformInstallParam } from '../../shared/domain/bot-platform';
import type {
  InstallProgressEvent,
  InstallRequest,
  InstallTaskSnapshot,
  InstallStepId,
  InstallTargetCheck,
  LicenseFetchResult,
} from '../../shared/domain/install';
import type { MirrorSource } from '../../shared/domain/mirror';
import { MofoxError } from '../../shared/domain/error';
import { findPlatformParamConflicts } from '../../shared/install-param-conflicts';
import { githubRepoFromUrl } from '../utils/git/github';
import type { PlatformRegistry } from '../platforms/registry';
import { generateInstanceId } from '../utils/id-generator';
import { fetchRepositoryFile } from '../utils/git/github';
import { inspectInstallTarget } from '../utils/path-inspection';
import {
  configureInstance,
  installMoFox,
  installPlatform,
  installWebUi,
  type InstallTaskContext,
} from '../utils/install-tasks';

/**
 * 安装任务编排服务：把安装拆为「安装 MoFox → 安装平台 → 安装 WebUI → 配置」四个任务
 * 加一个收尾步骤，所有产物在实例目录（目标目录 / 实例 ID）下的 `.cache` 缓存内完成。
 *
 * 每一步完成后会把当前目录整体复制给下一步使用（设计文档要求），成功时收尾步骤把
 * mofox/platform 产物从缓存拉取到实例目录根下并删除缓存；失败时保留工作区，供重试
 * 撤销本步骤残留并从上一步完成品重新复制后续跑；取消时回收整个实例目录。
 * 主服务只负责调度与状态发布，具体逻辑全部委托给 `utils/install-tasks` 下的执行器。
 */

interface TaskSpec {
  step: InstallStepId;
  label: string;
}

interface TaskRecord {
  id: string;
  request: InstallRequest;
  /** 临时工作区根目录；内部分为 `stage-0..n` 快照目录。 */
  workspace: string;
  controller: AbortController;
  status: InstallProgressEvent['status'];
  currentStep: InstallStepId;
  currentIndex: number;
  /** 当前步骤内最近一次报告的 0..1 进度，日志行复用该值避免进度条闪烁。 */
  lastFraction: number;
  failedStep?: InstallStepId;
  /** 失败后续跑的起始步骤索引；由失败时刻的最近完成步骤推导，重试按此断点恢复。 */
  resumeIndex?: number;
  /** 平台发行版本号；安装平台任务成功后记录，供注册实例回填。 */
  platformVersion?: string;
  /** 安装器显式指定的实例元数据；安装平台任务成功后记录，注册实例时原样写入。 */
  platformMetadata: Record<string, string> | null;
  /** 实例仓库已经接受记录后即进入提交态；此后取消不得删除安装目录。 */
  committed: boolean;
  /** 收尾交换开始前记录的原有目录名；用于区分用户旧目录与本任务半成品。 */
  finalizeBackups: string[];
  finalizePrepared: boolean;
  running: Promise<void>;
}

export interface InstallTaskEvents {
  progress(event: InstallProgressEvent): void;
}

export interface InstallTaskDependencies {
  repository: {
    create(input: CreateInstanceInput): Promise<unknown>;
    list?(): Promise<Instance[]>;
  };
  mirrors: { list(): MirrorSource[] };
  /** 可选执行器覆盖，供测试注入伪实现；缺省时使用 `utils/install-tasks` 中的真实执行器。 */
  executors?: Partial<Record<InstallStepId, (ctx: InstallTaskContext) => Promise<unknown>>>;
}

export class InstallTaskService {
  private shuttingDown = false;
  listInstallTasks(): InstallTaskSnapshot[] {
    return [...this.tasks.keys()].map((id) => this.getInstallTask(id));
  }
  getInstallTask(id: string): InstallTaskSnapshot {
    const task = this.requireTask(id);
    const { apiKey: _apiKey, webuiApiKey: _webuiApiKey, ...request } = task.request;
    void _apiKey;
    void _webuiApiKey;
    return {
      request,
      progress: {
        taskId: id,
        instanceName: request.instanceName,
        step: task.currentStep,
        stepIndex: task.currentIndex,
        stepCount: this.buildSteps(task.request).length,
        status: task.status,
        progress: task.lastFraction,
        message: '安装任务状态已同步',
      },
    };
  }
  private readonly tasks = new Map<string, TaskRecord>();

  /**
   * @param registry - 平台注册表，用于按平台 ID 解析平台安装器。
   * @param dependencies - 仓库、镜像与执行器覆盖等外部依赖的注入点。
   * @param events - 安装进度事件分发回调。
   */
  constructor(
    private readonly registry: PlatformRegistry,
    private readonly dependencies: InstallTaskDependencies,
    private readonly events: InstallTaskEvents,
  ) {}

  /**
   * 启动新的安装任务并立即返回任务 ID。
   *
   * 任务在后台异步执行，进度通过 `InstallTaskEvents.progress` 事件同步给渲染端。
   *
   * @param request - 安装请求载荷（实例名、平台、分支、端口、密钥与目标目录等）。
   * @returns 新建任务的唯一 ID。
   */
  async start(request: InstallRequest): Promise<string> {
    if (this.shuttingDown) throw new MofoxError('CONFLICT', '应用正在关闭');
    const platformDefs = request.platformId
      ? this.registry.get(request.platformId).installParams
      : [];
    validateRequest(request);
    if (request.platformId) {
      validatePlatformInstallParams(request.platformParams, platformDefs, request);
    }
    const task = this.createTask(request);
    this.tasks.set(task.id, task);
    console.info(`[install] 安装任务已开始：${request.instanceName}（${task.id}）`);
    task.running = this.execute(task);
    return task.id;
  }

  /**
   * 重新执行失败任务，从失败步骤的断点续跑而非重头再来。
   *
   * 失败时工作区被保留，重试会撤销失败步骤残留的临时目录，并重新从上一步的
   * 完成品（快照）复制出干净工作区，再继续执行该步骤；已完成的步骤不会重复执行。
   *
   * @param taskId - 待重试的任务 ID。
   * @throws {MofoxError} 任务不存在或非失败状态时抛出 `CONFLICT`/`NOT_FOUND`。
   */
  async retry(taskId: string): Promise<void> {
    if (this.shuttingDown) throw new MofoxError('CONFLICT', '应用正在关闭');
    const task = this.requireTask(taskId);
    if (task.status !== 'failed') throw new MofoxError('CONFLICT', '只有失败任务可以重试');
    task.controller = new AbortController();
    task.status = 'running';
    task.failedStep = undefined;
    console.info(`[install] 安装任务重试已开始：${task.request.instanceName}（${task.id}）`);
    task.running = this.execute(task);
    await task.running;
  }

  /**
   * 取消指定任务并清理临时工作区。
   *
   * 已完成或已取消的任务直接返回；其余任务通过 AbortSignal 中止，并发布取消状态事件。
   *
   * @param taskId - 待取消的任务 ID。
   */
  async cancel(taskId: string): Promise<void> {
    const task = this.requireTask(taskId);
    if (task.status === 'done' || task.status === 'cancelled' || task.committed) return;
    if (task.status === 'cancelling') {
      await task.running.catch(() => undefined);
      return;
    }
    task.status = 'cancelling';
    task.controller.abort();
    await task.running.catch(() => undefined);
    if (task.committed) return;
    task.status = 'cancelled';
    // 回收整个实例目录（缓存 `.cache` 与其父目录一并删除），不留空文件夹。
    await rm(dirname(task.workspace), { recursive: true, force: true }).catch(() => undefined);
  }

  /**
   * 取消所有未完成任务，常用于窗口关闭前的资源回收。
   *
   * @returns 所有任务取消完成后的 Promise。
   */
  async cancelAll(): Promise<void> {
    this.shuttingDown = true;
    await Promise.all([...this.tasks.keys()].map((taskId) => this.cancel(taskId)));
  }

  /**
   * 立即向所有未完成任务发出中止信号，不等待流水线收尾。
   *
   * 用于窗口关闭场景：先快速触发中止以便后台尽快清理，再由调用方立即关闭窗口，
   * 避免关闭被单个长步骤（如下载/子进程）拖住。
   */
  abortAll(): void {
    for (const task of this.tasks.values()) {
      if (task.status === 'pending' || task.status === 'running' || task.status === 'cancelling') {
        task.controller.abort();
      }
    }
  }

  /**
   * 判断是否存在仍可取消或正在执行的任务。
   *
   * @returns 存在 pending/running 状态任务时返回 `true`。
   */
  hasActiveTasks(): boolean {
    return [...this.tasks.values()].some(
      (task) =>
        task.status === 'pending' || task.status === 'running' || task.status === 'cancelling',
    );
  }

  /**
   * 等待指定任务运行态完成（done/failed/cancelled 均会 resolve）。
   *
   * @param taskId - 待等待的任务 ID。
   */
  async wait(taskId: string): Promise<void> {
    await this.requireTask(taskId).running;
  }

  /**
   * 经镜像轮询拉取 MoFox 的两份协议文本，供安装向导展示。
   *
   * 最终用户许可协议与隐私政策均来自主程序仓库根目录。
   *
   * @returns 两份协议各自命中的镜像源名称与内容。
   */
  async fetchLicense(): Promise<LicenseFetchResult> {
    const mirrors = this.dependencies.mirrors.list();
    const [eula, privacy] = await Promise.all([
      fetchRepositoryFile({
        mirrors,
        repository: 'MoFox-Studio/Neo-MoFox',
        path: 'eula.md',
      }),
      fetchRepositoryFile({
        mirrors,
        repository: 'MoFox-Studio/Neo-MoFox',
        path: 'PRIVACY.md',
      }),
    ]);
    return { eula, privacy };
  }

  /**
   * 探测安装目标目录的可用性，供安装向导在进入下一步前校验。
   *
   * 只做只读探测（存在性、可写性、盘符剩余空间），不触发任何安装动作。
   *
   * @param targetDir - 用户填写的安装目标路径。
   * @returns 目标目录所在盘符的剩余空间与写入权限等探测结果。
   */
  async inspectTarget(targetDir: string): Promise<InstallTargetCheck> {
    return inspectInstallTarget(targetDir);
  }

  /**
   * 构造任务记录：生成唯一 ID、临时工作区与取消信号，不触发任何执行。
   *
   * @param request - 安装请求载荷。
   * @returns 处于 pending 状态的 `TaskRecord`。
   */
  private createTask(request: InstallRequest): TaskRecord {
    const id = generateInstanceId();
    return {
      id,
      request,
      // 缓存/工作区再套一层 `.cache`，位于实例目录 `目标目录/<实例ID>` 之下。
      workspace: join(resolve(request.targetDir), id, '.cache'),
      controller: new AbortController(),
      status: 'pending',
      currentStep: 'install-mofox',
      currentIndex: 0,
      lastFraction: 0,
      platformMetadata: null,
      committed: false,
      finalizeBackups: [],
      finalizePrepared: false,
      running: Promise.resolve(),
    };
  }

  /**
   * 按请求构造实际执行的步骤列表；未选择平台或 WebUI 时对应步骤被省略。
   *
   * @param request - 安装请求载荷。
   * @returns 顺序执行的任务规格列表。
   */
  private buildSteps(request: InstallRequest): TaskSpec[] {
    const steps: TaskSpec[] = [{ step: 'install-mofox', label: '安装 MoFox' }];
    if (request.platformId) steps.push({ step: 'install-platform', label: '安装平台' });
    if (request.installWebui) steps.push({ step: 'install-webui', label: '安装 WebUI' });
    steps.push({ step: 'configure', label: '配置' });
    steps.push({ step: 'finalize', label: '完成' });
    return steps;
  }

  /**
   * 按步骤列表执行安装流水线；任一步骤抛错或取消时标记任务终态。
   *
   * 每个非最终步骤完成后把当前 stage 目录整体复制给下一步，保证每步从干净快照开始；
   * 最终步骤把产物从最后一份快照拉取到实例目录根下，并删除缓存 stage 目录。
   *
   * 失败时记录断点并保留工作区：重试从断点步骤的起始状态恢复——撤销该步骤已落地的
   * 残留目录，再从上一步完成品复制出干净快照——然后继续执行；取消时回收整个工作区。
   *
   * @param task - 待执行的任务记录（原地更新其状态）。
   */
  private async execute(task: TaskRecord): Promise<void> {
    const workspace = task.workspace;
    const steps = this.buildSteps(task.request);
    const startIndex = task.resumeIndex ?? 0;
    task.resumeIndex = undefined;
    task.status = 'running';
    // 最近一次成功执行完成（其产物已写入当前 stage）的步骤索引；-1 表示尚无任何完成品。
    let lastCompletedStep = startIndex - 1;
    try {
      let stageDir = await this.restoreStage(workspace, startIndex);
      for (let index = startIndex; index < steps.length; index += 1) {
        this.throwIfCancelled(task);
        const { step, label } = steps[index];
        task.currentStep = step;
        task.currentIndex = index;
        task.lastFraction = 0;
        this.emit(task, step, index, steps.length, 0, 'running', `开始${label}`);
        await this.runStep(task, stageDir, steps, index);
        if (!task.committed) this.throwIfCancelled(task);
        lastCompletedStep = index;
        this.emit(task, step, index, steps.length, 1, 'running', `${label}完成`);
        if (index < steps.length - 1) {
          const nextStage = join(workspace, `stage-${index + 1}`);
          this.emit(task, step, index, steps.length, 1, 'running', '正在复制目录供下一步使用...');
          await cp(stageDir, nextStage, { recursive: true, force: true });
          stageDir = nextStage;
        }
      }
      task.status = 'done';
      console.info(`[install] 安装任务已完成：${task.request.instanceName}（${task.id}）`);
      this.emit(task, 'finalize', steps.length - 1, steps.length, 1, 'done', '安装完成');
    } catch (error) {
      if (task.committed) {
        task.status = 'done';
        console.info(`[install] 安装任务已完成：${task.request.instanceName}（${task.id}）`);
        this.emit(task, 'finalize', steps.length - 1, steps.length, 1, 'done', '安装完成');
        return;
      }
      // 取消不是失败：执行器通过 AbortSignal 尽快停止，任务对外发布取消状态而非错误。
      if (task.controller.signal.aborted) {
        task.status = 'cancelled';
        console.warn(`[install] 安装任务已取消：${task.request.instanceName}（${task.id}）`);
        this.emit(
          task,
          task.currentStep,
          task.currentIndex,
          steps.length,
          -1,
          'cancelled',
          '安装已取消',
        );
      } else {
        task.status = 'failed';
        task.failedStep = task.currentStep;
        console.error(
          `[install] 安装任务失败：${task.request.instanceName}（${task.id}）步骤 ${task.currentStep}：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        // 断点取「最近成功步骤的后一步」：执行器失败时回退到该步骤开头续跑，
        // 复制到下一步失败时直接从下一步继续，两者都只重做失败的动作。
        task.resumeIndex = lastCompletedStep + 1;
        this.emit(
          task,
          task.currentStep,
          task.currentIndex,
          steps.length,
          -1,
          'failed',
          error instanceof Error ? error.message : String(error),
        );
      }
    } finally {
      // 失败保留工作区供重试续跑；取消时回收整个实例目录（此时尚未落地产物）。
      // 成功后 finalize 已把 mofox/platform 从缓存 `.cache` 拉出到实例目录，故不再删除。
      if (task.status === 'cancelled') {
        await rm(dirname(workspace), { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  /**
   * 准备重试起始用的工作目录快照：撤销上次失败残留，重新从上一步完成品复制。
   *
   * 先删除起始 stage 的残留目录；从第 0 步开始时再直接新建 `stage-0`，从断点续跑时
   * 则把上一步完成品整体复制过来，保证该步骤从干净起始状态执行。
   *
   * @param workspace - 临时工作区根目录。
   * @param startIndex - 本次执行要开始的步骤索引。
   * @returns 起始步骤的工作目录快照。
   */
  private async restoreStage(workspace: string, startIndex: number): Promise<string> {
    const stageDir = join(workspace, `stage-${startIndex}`);
    // 先撤销失败步骤已落地的残留目录，无论断点是哪一步都恢复到干净起始状态。
    await rm(stageDir, { recursive: true, force: true });
    if (startIndex === 0) {
      await mkdir(stageDir, { recursive: true });
      return stageDir;
    }
    const previous = join(workspace, `stage-${startIndex - 1}`);
    await cp(previous, stageDir, { recursive: true, force: true });
    return stageDir;
  }

  /**
   * 委托 `utils/install-tasks` 中的执行器完成单个任务，并装配共享上下文。
   *
   * @param task - 正在执行的任务记录。
   * @param stageDir - 当前步骤的工作目录快照。
   * @param steps - 完整步骤列表，用于计算步骤总数。
   * @param index - 当前步骤索引。
   */
  private async runStep(
    task: TaskRecord,
    stageDir: string,
    steps: TaskSpec[],
    index: number,
  ): Promise<void> {
    const { step, label } = steps[index];
    const stepCount = steps.length;
    const ctx: InstallTaskContext = {
      request: task.request,
      stageDir,
      mirrors: this.dependencies.mirrors.list(),
      signal: task.controller.signal,
      platform: task.request.platformId ? this.registry.get(task.request.platformId) : undefined,
      log: (message) =>
        this.emit(
          task,
          step,
          index,
          stepCount,
          task.lastFraction,
          'running',
          `[${label}] ${message}`,
        ),
      progress: (message, fraction) => {
        task.lastFraction = fraction;
        this.emit(task, step, index, stepCount, fraction, 'running', message);
      },
    };

    if (step === 'finalize') {
      await this.finalize(task, stageDir);
      return;
    }
    const executor = this.resolveExecutor(step);
    const result = await executor(ctx);
    if (
      step === 'install-platform' &&
      result &&
      typeof result === 'object' &&
      'version' in result
    ) {
      task.platformVersion = String((result as { version: string }).version);
      // 安装器显式指定的元数据原样记录；仅安装期数据进日志，不进入实例数据。
      const platformResult = result as { metadata?: Record<string, string>; details?: Record<string, string> };
      task.platformMetadata = platformResult.metadata ? { ...platformResult.metadata } : null;
      if (platformResult.details) {
        console.info(
          `[install] [${task.request.instanceName}] 平台安装期数据: ${JSON.stringify(platformResult.details)}`,
        );
      }
    }
  }

  /**
   * 解析指定步骤的执行器；测试可经 `dependencies.executors` 覆盖，缺省返回真实执行器。
   *
   * `finalize` 属于编排服务自身逻辑，不支持覆盖。
   *
   * @param step - 当前步骤 ID。
   * @returns 接收安装任务上下文并返回结果的执行函数。
   */
  private resolveExecutor(step: InstallStepId): (ctx: InstallTaskContext) => Promise<unknown> {
    const override = this.dependencies.executors?.[step];
    if (override) return override;
    switch (step) {
      case 'install-mofox':
        return installMoFox;
      case 'install-platform':
        return installPlatform;
      case 'install-webui':
        return installWebUi;
      case 'configure':
        return configureInstance;
      case 'finalize':
        throw new MofoxError('INVALID_ARGUMENT', 'finalize 步骤由服务内部执行');
    }
  }

  /**
   * 收尾：把最后一份 stage 快照中的产物（mofox/platform）拉取到实例目录，再删除缓存。
   *
   * 安装全程的缓存/工作区位于实例目录 `目标目录/<实例ID>/.cache` 之下，便于与用户文件
   * 同盘并集中管理。收尾时先把 `mofox`、`platform` 两个产物从缓存 stage 移动
   * 到实例目录根下，再删除整个缓存 `.cache` 目录，最后在仓库中持久化新实例记录。
   *
   * @param task - 正在执行收尾步骤的任务记录。
   * @param stageDir - 已配置完成的最终 stage 快照目录。
   * @throws {MofoxError} 目标不可访问时抛出对应错误。
   */
  private async finalize(task: TaskRecord, stageDir: string): Promise<void> {
    const target = dirname(task.workspace);
    await mkdir(target, { recursive: true });
    const incomingRoot = join(target, `.installing-${task.id}`);
    const backupRoot = join(task.workspace, 'finalize-backup');
    await rm(incomingRoot, { recursive: true, force: true });
    await mkdir(incomingRoot, { recursive: true });

    const names: string[] = [];
    for (const name of ['mofox', 'platform']) {
      const source = join(stageDir, name);
      if (!(await pathExists(source))) continue;
      await cp(source, join(incomingRoot, name), { recursive: true, force: true });
      names.push(name);
    }
    await access(join(incomingRoot, 'mofox'), constants.F_OK);
    this.throwIfCancelled(task);

    if (!task.finalizePrepared) {
      task.finalizeBackups = [];
      for (const name of names) {
        if (await pathExists(join(target, name))) task.finalizeBackups.push(name);
      }
      await rm(backupRoot, { recursive: true, force: true });
      task.finalizePrepared = true;
    }

    const touched: string[] = [];
    try {
      await mkdir(backupRoot, { recursive: true });
      for (const name of names) {
        const destination = join(target, name);
        const backup = join(backupRoot, name);
        const hadOriginal = task.finalizeBackups.includes(name);
        if (hadOriginal && !(await pathExists(backup)) && (await pathExists(destination))) {
          await movePath(destination, backup);
        } else {
          await rm(destination, { recursive: true, force: true });
        }
        touched.push(name);
        await movePath(join(incomingRoot, name), destination);
      }
      await access(join(target, 'mofox'), constants.F_OK);
      this.throwIfCancelled(task);

      if (!(await this.repositoryContains(task.id))) {
        const platformId = task.request.platformId;
        await this.dependencies.repository.create({
          id: task.id,
          name: task.request.instanceName,
          mofoxInstallDir: join(target, 'mofox'),
          platform: platformId
            ? {
                id: platformId,
                installDir: join(target, 'platform'),
                version: task.platformVersion ?? null,
                metadata: task.platformMetadata ? { ...task.platformMetadata } : null,
              }
            : { id: null, installDir: null, version: null, metadata: null },
        });
      }
      // 仓库写入是不可逆提交点。先记 committed，再做任何缓存清理。
      task.committed = true;
    } catch (error) {
      let rollbackFailed = false;
      for (const name of [...touched].reverse()) {
        const destination = join(target, name);
        try {
          await rm(destination, { recursive: true, force: true });
          if (task.finalizeBackups.includes(name))
            await movePath(join(backupRoot, name), destination);
        } catch {
          rollbackFailed = true;
        }
      }
      await rm(incomingRoot, { recursive: true, force: true }).catch(() => undefined);
      if (!rollbackFailed) {
        task.finalizeBackups = [];
        task.finalizePrepared = false;
      }
      throw error;
    }

    // 只有文件和仓库记录都提交成功后才删除快照、备份和恢复清单。
    await rm(incomingRoot, { recursive: true, force: true }).catch(() => undefined);
    await rm(task.workspace, { recursive: true, force: true }).catch(() => undefined);
  }

  private async repositoryContains(instanceId: string): Promise<boolean> {
    return this.dependencies.repository.list
      ? (await this.dependencies.repository.list()).some((instance) => instance.id === instanceId)
      : false;
  }

  /**
   * 将当前任务进度作为完整事件载荷分发给渲染端。
   *
   * @param task - 来源任务记录。
   * @param step - 当前步骤 ID。
   * @param stepIndex - 当前步骤索引。
   * @param stepCount - 步骤总数。
   * @param progress - 当前步骤内 0..1 的进度；-1 表示不可测量。
   * @param status - 任务整体状态（running/failed/cancelled/done 等）。
   * @param message - 人类可读的进度文本。
   */
  private emit(
    task: TaskRecord,
    step: InstallStepId,
    stepIndex: number,
    stepCount: number,
    progress: number,
    status: InstallProgressEvent['status'],
    message: string,
  ): void {
    const cleanMessage = stripVTControlCharacters(message);
    // console 会由主进程日志器镜像到 launcher.log，详细安装输出与界面保持同步。
    if (status === 'running') {
      console.info(
        `[install] [${task.request.instanceName} / ${task.id}] [${step}] ${cleanMessage}`,
      );
    }
    this.events.progress({
      taskId: task.id,
      instanceName: task.request.instanceName,
      step,
      stepIndex,
      stepCount,
      status,
      progress,
      // 安装子进程常用 ANSI SGR/VT 序列设置颜色与明暗；普通文本视图不会解释它们，
      // 因此在 IPC 边界统一去除，避免界面显示成方框及 `[2m`、`[0m` 等乱码。
      message: cleanMessage,
    });
  }

  /**
   * 检查任务取消信号，已取消时抛错以终止当前步骤。
   *
   * @param task - 待检查的任务记录。
   * @throws {MofoxError} 任务已被取消时抛出 `CONFLICT`。
   */
  private throwIfCancelled(task: TaskRecord): void {
    if (task.controller.signal.aborted) throw new MofoxError('CONFLICT', '安装已取消');
  }

  /**
   * 按 ID 查找任务，空 ID 或不存在时抛错。
   *
   * @param taskId - 待查找的任务 ID。
   * @returns 匹配的任务记录。
   * @throws {MofoxError} 空 ID 抛 `INVALID_ARGUMENT`；未找到抛 `NOT_FOUND`。
   */
  private requireTask(taskId: string): TaskRecord {
    if (!taskId.trim()) throw new MofoxError('INVALID_ARGUMENT', 'Task ID is required');
    const task = this.tasks.get(taskId);
    if (!task) throw new MofoxError('NOT_FOUND', `未知安装任务: ${taskId}`);
    return task;
  }
}

/**
 * 校验安装请求的字段合法性与目标路径安全性。
 *
 * 这里只保留与具体适配器无关的检查：实例名、昵称、主人 QQ、API Key、
 * WebUI HTTP 端口、分支与目标路径。Bot QQ 号、WS 端口等平台相关字段由各平台
 * 声明为安装参数，格式/范围/冲突全部交给 {@link validatePlatformInstallParams}。
 *
 * @param request - 待校验的安装请求。
 * @throws {MofoxError} 任一字段非法或目标路径非绝对路径时抛出 `INVALID_ARGUMENT`。
 */
function validateRequest(request: InstallRequest): void {
  if (!isInstallRequest(request)) {
    throw new MofoxError('INVALID_ARGUMENT', '安装请求字段格式无效');
  }
  const name = request.instanceName.trim();
  if (!name) throw new MofoxError('INVALID_ARGUMENT', '实例名称不能为空');
  if (name.length > 32) throw new MofoxError('INVALID_ARGUMENT', '实例名称不能超过 32 个字符');
  if (!request.botNickname.trim()) {
    throw new MofoxError('INVALID_ARGUMENT', 'Bot 昵称不能为空');
  }
  if (request.botNickname.trim().length > 32) {
    throw new MofoxError('INVALID_ARGUMENT', 'Bot 昵称不能超过 32 个字符');
  }
  if (!/^\d{5,12}$/.test(request.ownerQQ.trim())) {
    throw new MofoxError('INVALID_ARGUMENT', '主人 QQ 号格式错误');
  }
  if (!request.apiKey.trim()) throw new MofoxError('INVALID_ARGUMENT', 'API Key 不能为空');
  if (request.webuiHttpPort < 1024 || request.webuiHttpPort > 65535) {
    throw new MofoxError('INVALID_ARGUMENT', 'WebUI HTTP 端口必须在 1024-65535 之间');
  }
  if (request.mofoxBranch !== 'main' && request.mofoxBranch !== 'dev') {
    throw new MofoxError('INVALID_ARGUMENT', 'MoFox 分支无效');
  }
  if (request.installWebui && request.webuiApiKey.length < 8) {
    throw new MofoxError('INVALID_ARGUMENT', 'WebUI 密钥至少需要 8 位');
  }
  if (!isAbsolute(request.targetDir)) {
    throw new MofoxError('INVALID_ARGUMENT', '安装目标路径必须是绝对路径');
  }
  if (resolve(request.targetDir) === resolve(request.targetDir, '..')) {
    throw new MofoxError('INVALID_ARGUMENT', '安装目标路径不能是文件系统根目录');
  }
}

function isInstallRequest(value: unknown): value is InstallRequest {
  if (!isRecord(value)) return false;
  return (
    typeof value.instanceName === 'string' &&
    typeof value.platformId === 'string' &&
    typeof value.mofoxBranch === 'string' &&
    typeof value.wsPort === 'number' &&
    Number.isFinite(value.wsPort) &&
    typeof value.botQQ === 'string' &&
    typeof value.botNickname === 'string' &&
    typeof value.ownerQQ === 'string' &&
    typeof value.apiKey === 'string' &&
    typeof value.installWebui === 'boolean' &&
    typeof value.webuiApiKey === 'string' &&
    typeof value.webuiHttpPort === 'number' &&
    Number.isFinite(value.webuiHttpPort) &&
    typeof value.targetDir === 'string' &&
    isStringRecord(value.platformParams)
  );
}

/** 判断值是否为键值均为字符串的普通对象。 */
function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
  return Object.values(value).every((entry) => typeof entry === 'string');
}

/**
 * 校验用户填写的平台自定义安装参数是否符合平台声明。
 *
 * 只检查输入项（`hint` 不是输入项）：必填项非空、数字可解析且在范围内、
 * 下拉取值必须在选项内、布尔值必须是 `'true'`/`'false'`；最后按参数定义中的
 * `conflictsWith` 统一检查与其他参数或请求字段的取值冲突（如 WS 端口与
 * WebUI HTTP 端口相同）。
 *
 * @param params - 用户填写的参数键值对。
 * @param defs - 平台声明的参数定义。
 * @param request - 安装请求，用于解析非参数的冲突目标。
 * @throws {MofoxError} 任一参数不符合声明或存在冲突时抛出 `INVALID_ARGUMENT`。
 */
function validatePlatformInstallParams(
  params: Record<string, string>,
  defs: readonly PlatformInstallParam[],
  request: InstallRequest,
): void {
  for (const def of defs) {
    if (def.kind === 'hint') continue;
    const value = (params[def.key] ?? '').trim();
    if (def.kind === 'text') {
      if (def.required && !value) {
        throw new MofoxError('INVALID_ARGUMENT', `安装参数「${def.label}」不能为空`);
      }
      if (value && def.format === 'github-url') {
        // 直接复用仓库地址解析器的校验规则，保持与安装期行为一致。
        githubRepoFromUrl(value);
      }
      if (value && def.format === 'qq-number' && !/^\d{5,12}$/.test(value)) {
        throw new MofoxError(
          'INVALID_ARGUMENT',
          `安装参数「${def.label}」应为 5-12 位纯数字`,
        );
      }
      if (value && def.format === 'regex') {
        try {
          new RegExp(value);
        } catch {
          throw new MofoxError(
            'INVALID_ARGUMENT',
            `安装参数「${def.label}」不是有效的正则表达式`,
          );
        }
      }
      continue;
    }
    if (def.kind === 'number') {
      if (!value) {
        if (def.required) {
          throw new MofoxError('INVALID_ARGUMENT', `安装参数「${def.label}」不能为空`);
        }
        continue;
      }
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) {
        throw new MofoxError('INVALID_ARGUMENT', `安装参数「${def.label}」必须是数字`);
      }
      if (!Number.isInteger(parsed)) {
        throw new MofoxError('INVALID_ARGUMENT', `安装参数「${def.label}」必须是整数`);
      }
      if (def.min !== undefined && parsed < def.min) {
        throw new MofoxError('INVALID_ARGUMENT', `安装参数「${def.label}」不能小于 ${def.min}`);
      }
      if (def.max !== undefined && parsed > def.max) {
        throw new MofoxError('INVALID_ARGUMENT', `安装参数「${def.label}」不能大于 ${def.max}`);
      }
      continue;
    }
    if (def.kind === 'select') {
      if (!value) {
        if (def.required) {
          throw new MofoxError('INVALID_ARGUMENT', `安装参数「${def.label}」不能为空`);
        }
        continue;
      }
      if (!def.options.some((option) => option.value === value)) {
        throw new MofoxError('INVALID_ARGUMENT', `安装参数「${def.label}」的取值无效`);
      }
      continue;
    }
    // boolean：允许留空（视为 false），有值时必须是标准布尔字符串。
    if (value && value !== 'true' && value !== 'false') {
      throw new MofoxError('INVALID_ARGUMENT', `安装参数「${def.label}」必须是 true 或 false`);
    }
  }
  for (const hit of findPlatformParamConflicts(
    defs,
    params,
    request as unknown as Record<string, unknown>,
  )) {
    throw new MofoxError(
      'INVALID_ARGUMENT',
      `安装参数「${hit.label}」不能与「${hit.target.label}」相同`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 同盘优先原子重命名，跨盘时退化为复制后删除。 */
async function movePath(source: string, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  try {
    await rename(source, target);
  } catch (error) {
    if (!isCrossDevice(error)) throw error;
    await cp(source, target, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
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

/** 判断路径是否存在且可访问。 */
async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
