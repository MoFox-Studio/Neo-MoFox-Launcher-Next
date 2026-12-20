import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  Instance,
  InstanceProcessSource,
  InstanceStats,
  InstanceStatus,
} from '../../shared/domain/instance';
import type { StartCommand } from '../../shared/domain/bot-platform';
import { MofoxError } from '../../shared/domain/error';
import type { PlatformRegistry } from '../platforms/registry';
import { ProcessHelper, type ProcessIdentity } from '../utils/process-helper';
import { KeyedOperationLock } from '../utils/keyed-operation-lock';
import { venvPythonOf } from '../utils/platform-helper';
import { assertInstanceOperable } from '../utils/instance-health';
import { isPlatformInstallDir, isValidMofoxInstallDir } from './common-service';
import type { UpdateInstancePatch } from '../../shared/domain/instance';

/**
 * 协调实例进程的启动、停止、日志和状态持久化；运行态只保留在内存，状态变化通过 events 同步给渲染进程。
 * 进程启动、停止和统计委托给与实例解耦的 ProcessHelper，本服务只保留平台运行编排与状态收敛。
 */
export interface InstanceRuntimeEvents {
  statusChanged: (instanceId: string, status: InstanceStatus) => void;
  ptyData: (instanceId: string, source: InstanceProcessSource, data: string) => void;
  /** 启动前完整性复核发现缺失时通知渲染端刷新健康状态。 */
  healthChanged?: (instanceId: string, health: 'healthy' | 'updating' | 'broken') => void;
}

export type WriteExport = (fileName: string, content: string) => Promise<string | null>;

const SOURCES: InstanceProcessSource[] = ['mofox', 'platform'];
const LOG_BUFFER_MAX = 200_000;

/**
 * 主程序（Neo-MoFox WebUI）通过以该退出码退出，向启动器请求"外部重启"。
 *
 * WebUI 独立运行时使用 `os.execv` 原地替换自身，PID 不变、启动器可继续跟踪；
 * 但 Windows 上 `os.execv` 走 overlay 模式会更换 PID 并结束旧进程，导致重启后的
 * 主程序成为脱离启动器管理的"野生进程"（即用户反馈的"重启后不被启动器识别"）。
 * 因此启动器给主程序注入 {@link SUPERVISED_BY_LAUNCHER_ENV}，主程序见到该标记后
 * 改为以 `RESTART_REQUESTED_EXIT_CODE` 退出，由启动器负责重新拉起，保持全程可识别。
 */
const RESTART_REQUESTED_EXIT_CODE = 42;

/** 启动器注入给主程序的环境变量名，值为 `"1"` 时表示当前由启动器监督。 */
const SUPERVISED_BY_LAUNCHER_ENV = 'NEO_MOFOX_LAUNCHER_SUPERVISED';

export class InstanceRuntimeService {
  /** 实例到仍在运行进程源的索引，全部退出后与仓库状态一并收敛。 */
  private readonly running = new Map<string, Set<InstanceProcessSource>>();
  /** 正在被优雅停止的进程键，用于区分正常退出与人为停止。 */
  private readonly stoppingKeys = new Set<string>();
  /** 当前进程键对应的单次 spawn 身份，防止旧退出回调收敛新进程。 */
  private readonly processIdentities = new Map<string, ProcessIdentity>();
  private readonly logBuffers = new Map<string, string>();
  /** 同一实例的启停、重启、更新与 venv 写操作共享此串行队列。 */
  private readonly operations = new KeyedOperationLock();

  constructor(
    private readonly repository: {
      list(): Promise<Instance[]>;
      update(instanceId: string, patch: UpdateInstancePatch): Promise<Instance>;
    },
    private readonly registry: PlatformRegistry,
    private readonly events: InstanceRuntimeEvents,
    private readonly helper: ProcessHelper,
    private readonly writeExport: WriteExport = async () => {
      throw new MofoxError('UNAVAILABLE', 'Log export is not available');
    },
  ) {}

  /**
   * 启动指定实例的全部进程源（MoFox 与平台）。
   *
   * 已在运行的来源会被跳过，因此可同时承担"全部启动"与"补齐未运行进程"两种语义；
   * 全部已运行时直接返回保持幂等。启动失败时回收本次新拉起的进程并持久化 error 状态。
   *
   * @param instanceId - 待启动的实例 ID。
   * @throws {MofoxError} 实例不存在、无可用启动入口或进程启动失败时抛出。
   */
  async start(instanceId: string): Promise<void> {
    await this.operations.runExclusive(instanceId, () => this.startUnlocked(instanceId));
  }

  private async startUnlocked(instanceId: string): Promise<void> {
    const instance = await this.find(instanceId);
    assertInstanceOperable(instance, '启动实例');
    await this.ensureIntegrity(instance);
    const started: InstanceProcessSource[] = [];
    await this.saveStatus(instance, 'starting');
    try {
      const commands = await this.resolveCommands(instance);
      if (commands.size === 0) {
        throw new MofoxError(
          'NOT_FOUND',
          `实例未配置 MoFox 本体目录或平台路径: mofoxInstallDir=${instance.mofoxInstallDir}`,
        );
      }
      for (const [source, command] of commands) {
        if (this.helper.has(this.key(instanceId, source))) continue;
        this.emitLauncherMessage(
          instanceId,
          source,
          'info',
          `正在启动 ${source === 'mofox' ? 'MoFox' : '平台'} 进程...`,
        );
        this.spawn(instanceId, source, command);
        started.push(source);
      }
      await this.saveStatus(await this.find(instanceId), 'running');
    } catch (error) {
      console.error(
        `[runtime] 实例启动失败：${instanceId}：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      // 部分启动失败时仅回收本次新拉起的进程，保留原先已在运行的来源。
      for (const source of started) {
        this.helper.killAll(this.key(instanceId, source));
        this.processIdentities.delete(this.key(instanceId, source));
        this.running.get(instanceId)?.delete(source);
      }
      this.emitLauncherMessage(
        instanceId,
        'mofox',
        'error',
        `启动失败: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.saveStatus(await this.find(instanceId), 'error');
      throw error;
    }
  }

  /**
   * 仅启动指定实例的单个进程源。
   *
   * 已在该源下运行的进程直接返回；启动失败时回收该进程并持久化当前聚合状态。
   *
   * @param instanceId - 实例 ID。
   * @param source - 待启动的进程源（`mofox` 或 `platform`）。
   * @throws {MofoxError} 实例不存在、无该源可用启动入口或进程启动失败时抛出。
   */
  async startSource(instanceId: string, source: InstanceProcessSource): Promise<void> {
    await this.operations.runExclusive(instanceId, () =>
      this.startSourceUnlocked(instanceId, source),
    );
  }

  private async startSourceUnlocked(
    instanceId: string,
    source: InstanceProcessSource,
  ): Promise<void> {
    const instance = await this.find(instanceId);
    if (this.helper.has(this.key(instanceId, source))) return;
    assertInstanceOperable(instance, source === 'mofox' ? '启动主程序进程' : '启动平台进程');
    await this.ensureIntegrity(instance);
    const command = await this.resolveCommand(instance, source);
    if (!command) {
      throw new MofoxError(
        'NOT_FOUND',
        source === 'mofox'
          ? `实例未配置 MoFox 本体目录: mofoxInstallDir=${instance.mofoxInstallDir}`
          : '实例未配置平台路径',
      );
    }
    if (instance.status !== 'running' && instance.status !== 'starting') {
      await this.saveStatus(instance, 'starting');
    }
    try {
      this.emitLauncherMessage(
        instanceId,
        source,
        'info',
        `正在启动 ${source === 'mofox' ? 'MoFox' : '平台'} 进程...`,
      );
      this.spawn(instanceId, source, command);
    } catch (error) {
      console.error(
        `[runtime] 进程启动失败：${instanceId} ${source}：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.helper.killAll(this.key(instanceId, source));
      this.processIdentities.delete(this.key(instanceId, source));
      this.running.get(instanceId)?.delete(source);
      this.stoppingKeys.delete(this.key(instanceId, source));
      this.emitLauncherMessage(
        instanceId,
        source,
        'error',
        `启动失败: ${error instanceof Error ? error.message : String(error)}`,
      );
      await this.saveStatus(
        await this.find(instanceId),
        this.hasActive(instanceId) ? 'running' : 'stopped',
      );
      throw error;
    }
    await this.saveStatus(await this.find(instanceId), 'running');
  }

  /**
   * 停止指定实例的全部进程源。
   *
   * 通过 ProcessHelper 的 Ctrl+C → SIGTERM → SIGKILL 三级升级策略关闭进程；
   * 无活动进程时仅同步持久化状态为 stopped。
   *
   * @param instanceId - 待停止的实例 ID。
   */
  async stop(instanceId: string): Promise<void> {
    await this.operations.runExclusive(instanceId, () => this.stopUnlocked(instanceId));
  }

  private async stopUnlocked(instanceId: string): Promise<void> {
    const instance = await this.find(instanceId);
    const sources = this.running.get(instanceId);
    if (!sources || sources.size === 0) {
      if (instance.status !== 'stopped') await this.saveStatus(instance, 'stopped');
      return;
    }
    await this.saveStatus(instance, 'stopping');
    for (const source of [...sources]) {
      const key = this.key(instanceId, source);
      this.stoppingKeys.add(key);
      this.emitLauncherMessage(instanceId, source, 'info', '正在停止进程...');
      await this.helper.stop(key);
      sources.delete(source);
      this.stoppingKeys.delete(key);
      this.processIdentities.delete(key);
      this.emitLauncherMessage(instanceId, source, 'success', '进程已停止');
    }
    if (!this.hasActive(instanceId)) {
      this.running.delete(instanceId);
      await this.saveStatus(await this.find(instanceId), 'stopped');
      console.info(`[runtime] 实例已停止：${instanceId}`);
    }
  }

  /**
   * 仅停止指定实例的单个进程源。
   *
   * 该源无活动进程时仅同步状态；其余进程源保持运行则实例仍为 running。
   *
   * @param instanceId - 实例 ID。
   * @param source - 待停止的进程源。
   */
  async stopSource(instanceId: string, source: InstanceProcessSource): Promise<void> {
    await this.operations.runExclusive(instanceId, () =>
      this.stopSourceUnlocked(instanceId, source),
    );
  }

  private async stopSourceUnlocked(
    instanceId: string,
    source: InstanceProcessSource,
  ): Promise<void> {
    const instance = await this.find(instanceId);
    const key = this.key(instanceId, source);
    if (!this.helper.has(key)) {
      if (!this.hasActive(instanceId) && instance.status !== 'stopped')
        await this.saveStatus(instance, 'stopped');
      return;
    }
    await this.saveStatus(instance, 'stopping');
    this.stoppingKeys.add(key);
    this.emitLauncherMessage(instanceId, source, 'info', '正在停止进程...');
    await this.helper.stop(key);
    console.info(`[runtime] 进程已停止：${instanceId} ${source}`);
    this.running.get(instanceId)?.delete(source);
    this.stoppingKeys.delete(key);
    this.processIdentities.delete(key);
    this.emitLauncherMessage(instanceId, source, 'success', '进程已停止');
    const current = await this.find(instanceId);
    await this.saveStatus(current, this.hasActive(instanceId) ? 'running' : 'stopped');
  }

  /**
   * 重启实例：先停止再启动。
   *
   * @param instanceId - 待重启的实例 ID。
   */
  async restart(instanceId: string): Promise<void> {
    await this.operations.runExclusive(instanceId, async () => {
      const instance = await this.find(instanceId);
      assertInstanceOperable(instance, '重启实例');
      await this.stopUnlocked(instanceId);
      await this.startUnlocked(instanceId);
    });
  }

  /**
   * 仅重启指定实例的单个进程源。
   *
   * @param instanceId - 实例 ID。
   * @param source - 待重启的进程源。
   */
  async restartSource(instanceId: string, source: InstanceProcessSource): Promise<void> {
    await this.operations.runExclusive(instanceId, async () => {
      const instance = await this.find(instanceId);
      assertInstanceOperable(instance, source === 'mofox' ? '重启主程序进程' : '重启平台进程');
      await this.stopSourceUnlocked(instanceId, source);
      await this.startSourceUnlocked(instanceId, source);
    });
  }

  /**
   * 在同一实例操作锁内暂时停止指定进程源，执行文件/环境变更后恢复原先运行的来源。
   *
   * 更新服务、venv 服务和删除服务通过这里与普通启停共享状态机，避免“刚停下又被另一个
   * IPC 启动”或两个写操作同时修改同一工作树。`restore` 为 false 时用于删除实例。
   */
  async withStoppedSources<T>(
    instanceId: string,
    sources: readonly InstanceProcessSource[],
    operation: () => Promise<T>,
    restore = true,
  ): Promise<T> {
    return this.operations.runExclusive(instanceId, async () => {
      await this.find(instanceId);
      const previouslyRunning = sources.filter((source) =>
        this.helper.has(this.key(instanceId, source)),
      );
      for (const source of previouslyRunning) await this.stopSourceUnlocked(instanceId, source);

      let result: T | undefined;
      let operationError: unknown;
      try {
        result = await operation();
      } catch (error) {
        operationError = error;
      }

      let restoreError: unknown;
      if (restore) {
        for (const source of previouslyRunning) {
          try {
            await this.startSourceUnlocked(instanceId, source);
          } catch (error) {
            restoreError ??= error;
          }
        }
      }
      if (operationError !== undefined) throw operationError;
      if (restoreError !== undefined) throw restoreError;
      return result as T;
    });
  }

  /**
   * 获取指定进程源的内存日志缓冲。
   *
   * @param instanceId - 实例 ID。
   * @param source - 进程源（`mofox` 或 `platform`）。
   * @returns 当前缓冲的日志字符串；不存在时为空串。
   */
  getLogBuffer(instanceId: string, source: InstanceProcessSource): string {
    return this.logBuffers.get(this.key(instanceId, source)) ?? '';
  }

  /**
   * 清空指定进程源的内存日志缓冲。
   *
   * @param instanceId - 实例 ID。
   * @param source - 进程源。
   */
  clearLogBuffer(instanceId: string, source: InstanceProcessSource): void {
    this.logBuffers.delete(this.key(instanceId, source));
  }

  /**
   * 清空实例全部进程源的内存日志缓冲，供管理服务在删除实例后回收。
   *
   * @param instanceId - 实例 ID。
   */
  clearLogs(instanceId: string): void {
    for (const source of SOURCES) this.logBuffers.delete(this.key(instanceId, source));
  }

  /**
   * 向指定进程源的 PTY 写入数据。
   *
   * 非活动或非 PTY 进程的写入将被静默丢弃。
   *
   * @param instanceId - 实例 ID。
   * @param source - 进程源。
   * @param data - 待写入 PTY 的字符串数据。
   */
  writePty(instanceId: string, source: InstanceProcessSource, data: string): void {
    this.helper.write(this.key(instanceId, source), data);
  }

  /**
   * 调整指定进程源 PTY 的列高。
   *
   * 非正整数参数或非活动 PTY 时的调用将被静默忽略。
   *
   * @param instanceId - 实例 ID。
   * @param source - 进程源。
   * @param cols - 新的列数。
   * @param rows - 新的行数。
   */
  resizePty(instanceId: string, source: InstanceProcessSource, cols: number, rows: number): void {
    this.helper.resize(this.key(instanceId, source), cols, rows);
  }

  /**
   * 获取实例所有进程源的运行统计信息。
   *
   * @param instanceId - 实例 ID。
   * @returns 各进程源的 ProcessStats 组合对象。
   */
  getStats(instanceId: string): InstanceStats {
    const stats = {} as InstanceStats;
    for (const source of SOURCES)
      stats[source] = this.helper.getStats(this.key(instanceId, source));
    return stats;
  }

  /**
   * 导出指定进程源的日志到文件。
   *
   * 导出时会移除 ANSI 转义序列并以 `<name>_<source>_<timestamp>.log` 命名。
   *
   * @param instanceId - 实例 ID。
   * @param source - 进程源。
   * @returns 导出文件的绝对路径；写入器返回 `null` 时表示用户取消保存。
   * @throws {MofoxError} 日志为空时抛出 `NOT_FOUND`。
   */
  async exportLogs(instanceId: string, source: InstanceProcessSource): Promise<string | null> {
    const instance = await this.find(instanceId);
    const content = stripAnsi(this.getLogBuffer(instanceId, source));
    if (!content.trim()) throw new MofoxError('NOT_FOUND', '当前没有可导出的日志');
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeName = instance.name.replace(/[^\p{L}\p{N}._-]+/gu, '_') || instance.id;
    return this.writeExport(`${safeName}_${source}_${timestamp}.log`, content);
  }

  // ── Command resolution ────────────────────────────────────────────

  /**
   * 启动前复核实例磁盘文件完整性；发现缺失时持久化为 `broken` 并拒绝启动。
   *
   * 与启动完整性检查保持同一判定语义：主程序目录存在且含 `main.py`，
   * 已配置平台的启动入口可解析。虚拟环境不作为残缺判定。
   *
   * @param instance - 待启动实例。
   * @throws {MofoxError} 存在缺失项时抛出 `INVALID_STATE`。
   */
  private async ensureIntegrity(instance: Instance): Promise<void> {
    const missing: string[] = [];
    const mofoxDir = instance.mofoxInstallDir?.trim();
    if (mofoxDir && !(await isValidMofoxInstallDir(mofoxDir))) missing.push('主程序');
    const platform = instance.platform;
    if (
      platform?.id &&
      platform?.installDir &&
      !(await isPlatformInstallDir(this.registry, platform.id, platform.installDir))
    ) {
      missing.push('平台');
    }
    if (missing.length === 0) return;
    await this.repository
      .update(instance.id, { health: 'broken' })
      .then(() => this.events.healthChanged?.(instance.id, 'broken'))
      .catch((error) =>
        console.error(
          `[runtime] 无法标记实例损坏：${instance.id}：${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      );
    throw new MofoxError(
      'INVALID_STATE',
      `实例「${instance.name}」${missing.join('、')}文件不完整，请先修复实例路径`,
    );
  }

  /**
   * 解析实例的启动命令集合。
   *
   * MoFox 本体进程：当 `mofoxInstallDir/main.py` 存在时使用 venv 目录下的解释器启动；
   * 路径为空或解释器缺失时直接抛出可读错误，不再回退。
   * 平台进程：遍历 `platforms` 字典，逐个用平台安装目录调用对应平台的 `getStartCommand`。
   * v4 起平台路径和版本均来自 `platforms` 描述对象，不再回退到兄弟目录。
   *
   * @param instance - 待启动的实例。
   * @returns 进程源到启动命令的映射；无可用入口时为空集合。
   */
  private async resolveCommands(
    instance: Instance,
  ): Promise<Map<InstanceProcessSource, StartCommand>> {
    const commands = new Map<InstanceProcessSource, StartCommand>();

    const mofoxCommand = await this.resolveCommand(instance, 'mofox');
    if (mofoxCommand) commands.set('mofox', mofoxCommand);

    try {
      const platformCommand = await this.resolveCommand(instance, 'platform');
      if (platformCommand) commands.set('platform', platformCommand);
    } catch (error) {
      // 平台缺失不是致命错误：当 MoFox 本体能独立启动时允许仅启动 MoFox。
      if (commands.size === 0) throw error;
      this.emitLauncherMessage(
        instance.id,
        'platform',
        'warn',
        `未找到平台启动入口，仅启动 MoFox: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return commands;
  }

  /**
   * 解析单个进程源的启动命令。
   *
   * MoFox 本体进程：当 `mofoxInstallDir/main.py` 存在时返回命令（使用 venv 目录下的解释器；
   * 未配置 venv 路径或解释器缺失时抛错）。
   * 平台进程：遍历平台对象用安装目录调用对应平台的 `getStartCommand`；平台入口缺失时抛错。
   *
   * @param instance - 待解析的实例。
   * @param source - 进程源（`mofox` 或 `platform`）。
   * @returns 该源的启动命令；该源未配置安装目录时返回 `undefined`。
   * @throws {MofoxError} 平台已配置但启动入口解析失败时抛出。
   */
  private async resolveCommand(
    instance: Instance,
    source: InstanceProcessSource,
  ): Promise<StartCommand | undefined> {
    if (source === 'mofox') {
      const mofoxDir = instance.mofoxInstallDir;
      if (!mofoxDir || !(await exists(join(mofoxDir, 'main.py')))) return undefined;
      const venvDir = instance.venvDir?.trim();
      if (!venvDir) {
        throw new MofoxError('INVALID_ARGUMENT', '实例未配置虚拟环境目录');
      }
      const venvPython = await venvPythonOf(venvDir);
      if (!venvPython) {
        throw new MofoxError(
          'UNAVAILABLE',
          '虚拟环境尚未创建：未找到 Python 解释器。请先启动主程序或运行 uv sync 同步依赖。',
        );
      }
      const env = {
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        FORCE_COLOR: '1',
        PYTHONUNBUFFERED: '1',
        PYTHONIOENCODING: 'utf-8',
        // 告知主程序由启动器监督：WebUI 发起重启时改用约定退出码并由启动器重新拉起。
        [SUPERVISED_BY_LAUNCHER_ENV]: '1',
      };
      return { command: venvPython, args: ['main.py'], cwd: mofoxDir, env };
    }

    // 平台路径的唯一来源是平铺的 platform 对象；未安装平台时仅启动 MoFox。
    // 插件型适配器（runsOwnProcess = false）随 MoFox 本体加载，同样只启动 MoFox。
    const platform = instance.platform;
    if (!platform.id || !platform.installDir) return undefined;
    const implementation = this.registry.get(platform.id);
    if (!implementation.runsOwnProcess) return undefined;
    return implementation.getStartCommand(platform.installDir, instance.id);
  }

  // ── Process lifecycle ─────────────────────────────────────────────

  /**
   * 通过 ProcessHelper 启动实例进程源，并把输出、退出与启动失败回收到本服务的日志与状态收敛。
   *
   * @param instanceId - 所属实例 ID。
   * @param source - 进程来源，用于维护独立的运行状态与日志。
   * @param command - 已解析的启动命令。
   */
  private spawn(instanceId: string, source: InstanceProcessSource, command: StartCommand): void {
    const key = this.key(instanceId, source);
    console.info(
      `[runtime] 进程已启动：${instanceId} ${source} ${command.command} ${command.args.join(' ')}`,
    );
    const identity = this.helper.spawn(key, {
      command: command.command,
      args: command.args,
      cwd: command.cwd,
      env: command.env ?? {},
      onData: (data) => this.appendLog(instanceId, source, data),
      onExit: ({ exitCode }, exitedIdentity) => {
        void this.operations
          .runExclusive(instanceId, () =>
            this.onSourceExit(instanceId, source, exitCode, exitedIdentity),
          )
          .catch((error) =>
            this.emitLauncherMessage(
              instanceId,
              source,
              'error',
              `退出状态保存失败: ${String(error)}`,
            ),
          );
      },
      onError: (error, failedIdentity) => {
        console.error(`[runtime] 进程启动出错：${instanceId} ${source}：${error.message}`);
        this.emitLauncherMessage(instanceId, source, 'error', `进程启动失败: ${error.message}`);
        void this.operations
          .runExclusive(instanceId, () => this.onSourceExit(instanceId, source, 1, failedIdentity))
          .catch((error) =>
            this.emitLauncherMessage(
              instanceId,
              source,
              'error',
              `退出状态保存失败: ${String(error)}`,
            ),
          );
      },
    });
    this.processIdentities.set(key, identity);
    let set = this.running.get(instanceId);
    if (!set) {
      set = new Set();
      this.running.set(instanceId, set);
    }
    set.add(source);
  }

  /**
   * 进程源退出后的状态收敛：仅当实例全部进程源退出才同步最终状态，避免双进程场景提前显示已停止。
   *
   * @param instanceId - 所属实例 ID。
   * @param source - 已退出的进程源。
   * @param exitCode - 进程退出码。
   */
  private async onSourceExit(
    instanceId: string,
    source: InstanceProcessSource,
    exitCode: number,
    identity: ProcessIdentity,
  ): Promise<void> {
    const key = this.key(instanceId, source);
    if (this.processIdentities.get(key) !== identity) return;
    this.processIdentities.delete(key);
    const set = this.running.get(instanceId);
    if (!set || !set.delete(source)) return;
    const stopping = this.stoppingKeys.delete(key);
    if (exitCode === 0)
      console.info(`[runtime] 实例进程已退出：${instanceId} ${source} 退出码 ${exitCode}`);
    else console.warn(`[runtime] 实例进程已退出：${instanceId} ${source} 退出码 ${exitCode}`);
    // WebUI 发起的主程序重启：Windows 上 os.execv 无法保留 PID，主程序在启动器监督下
    // 会改为以约定退出码退出并交由启动器重新拉起，避免重启后的主程序不被启动器识别。
    if (!stopping && source === 'mofox' && exitCode === RESTART_REQUESTED_EXIT_CODE) {
      await this.respawnMofoxOnRestartRequest(instanceId);
      return;
    }
    if (!stopping) {
      if (exitCode === 0) this.emitLauncherMessage(instanceId, source, 'info', '进程已退出');
      else
        this.emitLauncherMessage(instanceId, source, 'error', `进程异常退出，退出码 ${exitCode}`);
    }
    if (set.size === 0) {
      this.running.delete(instanceId);
      const instance = await this.find(instanceId);
      if (instance.status === 'stopping' || instance.status === 'stopped') {
        if (instance.status !== 'stopped') await this.saveStatus(instance, 'stopped');
      } else {
        await this.saveStatus(instance, stopping || exitCode === 0 ? 'stopped' : 'error');
      }
    }
  }

  /**
   * 主程序以 `RESTART_REQUESTED_EXIT_CODE` 退出（WebUI 请求重启时的监督约定）后的处理：
   * 立即按同一实例解析出的启动命令重新拉起 mofox 来源，保持实例全程可识别、可控。
   *
   * 重启失败时不抛出，而是记录错误消息并仅在无任何活动进程时收敛为 error 状态；
   * 平台进程仍运行时会保持 running，与普通"单来源异常退出"的语义一致。
   *
   * @param instanceId - 所属实例 ID。
   */
  private async respawnMofoxOnRestartRequest(instanceId: string): Promise<void> {
    this.emitLauncherMessage(instanceId, 'mofox', 'info', '收到主程序重启请求，正在重新拉起...');
    try {
      await this.startSourceUnlocked(instanceId, 'mofox');
    } catch (error) {
      console.error(
        `[runtime] 主程序请求重启失败：${instanceId}：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.emitLauncherMessage(
        instanceId,
        'mofox',
        'error',
        `重启失败: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!this.hasActive(instanceId)) {
        const instance = await this.find(instanceId);
        await this.saveStatus(instance, 'error');
      }
    }
  }

  private hasActive(instanceId: string): boolean {
    return SOURCES.some((source) => this.helper.has(this.key(instanceId, source)));
  }

  private appendLog(instanceId: string, source: InstanceProcessSource, data: string): void {
    // 内存日志有上限，实时片段仍通过事件通道发送，供终端视图增量渲染。
    const key = this.key(instanceId, source);
    const output = `${this.logBuffers.get(key) ?? ''}${data}`;
    this.logBuffers.set(
      key,
      output.length > LOG_BUFFER_MAX ? output.slice(-LOG_BUFFER_MAX) : output,
    );
    this.events.ptyData(instanceId, source, data);
  }

  /**
   * 在实例日志流中插入带时间前缀、颜色转义序列的启动器消息。
   *
   * @param instanceId - 实例 ID。
   * @param source - 进程源。
   * @param level - 消息级别（info/success/warn/error）。
   * @param message - 消息文本。
   */
  private emitLauncherMessage(
    instanceId: string,
    source: InstanceProcessSource,
    level: 'info' | 'success' | 'warn' | 'error',
    message: string,
  ): void {
    const colors = {
      info: '\x1b[36m',
      success: '\x1b[32m',
      warn: '\x1b[33m',
      error: '\x1b[31m',
    } as const;
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    this.appendLog(
      instanceId,
      source,
      `\x1b[90m${time}\x1b[0m ${colors[level]}[Launcher]\x1b[0m ${message}\r\n`,
    );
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
   * 先持久化实例状态再广播事件，确保渲染端收到通知后读取到的状态一致。
   * 启动时会同步更新最后启动时间。
   *
   * @param instance - 当前实例记录。
   * @param status - 目标生命周期状态。
   */
  private async saveStatus(instance: Instance, status: InstanceStatus): Promise<void> {
    // 先落库再发事件，确保渲染进程收到状态后重新读取也能得到一致结果。
    await this.repository.update(instance.id, {
      status,
      ...(status === 'running' ? { lastStartedAt: Date.now() } : {}),
    });
    this.events.statusChanged(instance.id, status);
  }

  /**
   * 构造进程键，区分不同实例的不同进程源。
   *
   * @param instanceId - 实例 ID。
   * @param source - 进程源。
   * @returns `${instanceId}:${source}` 形式的字符串键。
   */
  private key(instanceId: string, source: InstanceProcessSource): string {
    return `${instanceId}:${source}`;
  }
}

/**
 * 检查路径是否可访问。
 *
 * @param path - 待检查的路径。
 * @returns 路径存在返回 `true`，否则返回 `false`。
 */
async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 移除字符串中的 ANSI 转义序列（CSI 与单字符转义）。
 *
 * @param value - 可能包含 ANSI 转义的字符串。
 * @returns 已剥离转义序列的纯文本。
 */
function stripAnsi(value: string): string {
  const escape = String.fromCharCode(27);
  // CSI sequence first so the single-char alternative cannot eat the leading '['.
  return value.replace(new RegExp(`${escape}(?:\\[[0-?]*[ -/]*[@-~]|[@-_])`, 'g'), '');
}
