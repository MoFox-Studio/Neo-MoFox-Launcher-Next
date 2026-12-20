/** 主进程、预加载脚本与渲染进程共用的 IPC 契约唯一来源。 */
import type { SystemEnvInfo } from './domain/system-env';
import type { BotPlatformMetadata } from './domain/bot-platform';
import type { LogEntry } from './domain/logger';
import type { DownloadProgress } from './domain/download';
import type {
  Instance,
  InstanceFolderKind,
  InstanceHealth,
  InstanceProcessSource,
  InstanceStats,
  InstanceRemovalMode,
  InstanceStatus,
  InstanceTerminalDirKind,
  EditableInstancePatch,
  StartupCheckResult,
} from './domain/instance';
import type {
  InstallProgressEvent,
  InstallRequest,
  InstallTaskSnapshot,
  LicenseFetchResult,
} from './domain/install';
import type { MofoxUpdateInfo, PlatformUpdateInfo, UpdateProgressEvent } from './domain/update';
import type {
  ManualImportRequest,
  ManualImportResult,
  PathInspection,
  PlatformPathInspection,
} from './domain/manual-import';
import type { LauncherSettings } from './domain/settings';
import type { LegacyLauncherInfo, MigrationPreview, MigrationResult } from './domain/migration';
import type { OobeCompletionSummary, OobeDependencyStatus, OobeProgress } from './domain/oobe';
import type {
  DirectoryPickerOptions,
  DirectoryPickerResult,
  FilePickerOptions,
  FilePickerResult,
} from './domain/file-picker';
import type { WallpaperAsset } from './domain/wallpaper';
import type { InstallTargetCheck } from './domain/install';
import type { TerminalShellOption } from './domain/terminal-shell';
import type {
  VenvInfo,
  VenvPackageInfo,
  VenvPackageResult,
  VenvPathInspection,
  VenvProgressEvent,
} from './domain/venv';
import type {
  LauncherBuildInfo,
  LauncherReleaseNotes,
  LauncherUpdateInfo,
} from './domain/app-update';
import type { HomeDocContent, HomeDocEntry, Quote, QuoteProviderId } from './domain/home';

/** 事件订阅的释放函数；必须由调用方在不再监听时执行。 */
export type Unsubscribe = () => void;

/** 可从渲染端按符号名请求打开的启动器数据源文件；具体路径始终由主进程解析。 */
export type DataFileKind = 'settings' | 'instances';

/**
 * 仅允许预加载层调用这些请求通道。
 * `satisfies` 将对象键与公开 API 保持同步，同时保留字面量通道类型。
 */
export const IPC_INVOKE_CHANNELS = {
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggle-maximize',
  windowClose: 'window:close',
  windowIsMaximized: 'window:is-maximized',
  listInstances: 'instances:list',
  startInstance: 'instances:start',
  stopInstance: 'instances:stop',
  restartInstance: 'instances:restart',
  startInstanceProcess: 'instances:start-process',
  stopInstanceProcess: 'instances:stop-process',
  restartInstanceProcess: 'instances:restart-process',
  removeInstance: 'instances:remove',
  openInstanceFolder: 'instances:open-folder',
  updateInstance: 'instances:update',
  getInstanceLogBuffer: 'instances:log-buffer',
  clearInstanceLogBuffer: 'instances:log-clear',
  writeInstancePty: 'instances:pty-write',
  resizeInstancePty: 'instances:pty-resize',
  openInstanceTerminal: 'instances:terminal-open',
  listInstanceTerminalShells: 'instances:terminal-shells',
  writeInstanceTerminal: 'instances:terminal-write',
  resizeInstanceTerminal: 'instances:terminal-resize',
  closeInstanceTerminal: 'instances:terminal-close',
  getInstanceStats: 'instances:stats',
  exportInstanceLogs: 'instances:export-logs',
  checkInstancesIntegrity: 'instances:integrity-check',
  recoverInstanceUpdate: 'instances:recover-update',
  dismissInstanceUpdate: 'instances:dismiss-update',
  startInstall: 'install:start',
  listInstallTasks: 'install:list',
  getInstallTask: 'install:get',
  retryInstall: 'install:retry',
  cancelInstall: 'install:cancel',
  fetchLicense: 'install:fetch-license',
  inspectInstallTarget: 'install:inspect-target',
  openExternal: 'shell:open-external',
  manualImportInstance: 'instances:manual-import',
  inspectImportPath: 'instances:inspect-import-path',
  inspectPlatformImportPath: 'instances:inspect-platform-import-path',
  detectSystemEnv: 'environment:detect',
  listBotPlatforms: 'bot-platforms:list',
  getSettings: 'settings:get',
  updateSettings: 'settings:update',
  getSystemAccentColor: 'appearance:system-accent-color',
  openDataFile: 'data:open-file',
  openLauncherLogDirectory: 'logs:open-launcher-directory',
  detectLegacyLauncher: 'migration:detect-legacy',
  previewLegacyMigration: 'migration:preview',
  importLegacyMigration: 'migration:import',
  oobeVerifySudo: 'oobe:verify-sudo',
  oobeInspectDependencies: 'oobe:inspect-dependencies',
  oobeInstallDependencies: 'oobe:install-dependencies',
  oobeCancelInstall: 'oobe:cancel-install',
  oobeComplete: 'oobe:complete',
  pickFile: 'dialog:pick-file',
  pickDirectory: 'dialog:pick-directory',
  selectWallpaper: 'wallpaper:select',
  commitWallpaper: 'wallpaper:commit',
  discardWallpaper: 'wallpaper:discard',
  removeWallpaper: 'wallpaper:remove',
  getMofoxUpdateInfo: 'update:mofox-info',
  switchMofoxBranch: 'update:mofox-branch',
  checkoutMofoxCommit: 'update:mofox-commit',
  updateMofox: 'update:mofox',
  getPlatformUpdateInfo: 'update:platform-info',
  updatePlatform: 'update:platform',
  inspectVenvPath: 'venv:inspect',
  getVenvInfo: 'venv:info',
  installVenvPackage: 'venv:install',
  uninstallVenvPackage: 'venv:uninstall',
  updateVenvPackage: 'venv:update',
  queryVenvPackageVersions: 'venv:versions',
  getVenvPackageInfo: 'venv:package-info',
  getLauncherBuildInfo: 'launcher-update:build-info',
  checkLauncherUpdate: 'launcher-update:check',
  getLauncherReleaseNotes: 'launcher-update:release-notes',
  pickHomeDocs: 'home-docs:pick',
  readHomeDoc: 'home-docs:read',
  fetchHomeRemoteDoc: 'home-docs:fetch-remote',
  fetchQuote: 'home-quotes:fetch',
} as const satisfies Record<Exclude<keyof MofoxApi, 'on'>, string>;

export const IPC_EVENT_CHANNELS = {
  'log-output': 'event:log-output',
  'install-progress': 'event:install-progress',
  'instance-pty-data': 'event:instance-pty-data',
  'instance-terminal-data': 'event:instance-terminal-data',
  'instance-terminal-exited': 'event:instance-terminal-exited',
  'instance-status-changed': 'event:instance-status-changed',
  'instance-health-changed': 'event:instance-health-changed',
  'window-maximize-changed': 'event:window-maximize-changed',
  'download-progress': 'event:download-progress',
  'oobe-progress': 'event:oobe-progress',
  'update-progress': 'event:update-progress',
  'venv-progress': 'event:venv-progress',
  'system-accent-color-changed': 'event:system-accent-color-changed',
} as const satisfies Record<keyof MofoxEventMap, string>;

/** 从主进程推送至渲染进程的事件载荷映射。 */
export interface MofoxEventMap {
  'log-output': LogEntry;
  'install-progress': InstallProgressEvent;
  'instance-pty-data': { instanceId: string; source: InstanceProcessSource; data: string };
  'instance-terminal-data': { instanceId: string; data: string };
  'instance-terminal-exited': { instanceId: string; exitCode: number };
  'instance-status-changed': { instanceId: string; status: InstanceStatus };
  'instance-health-changed': { instanceId: string; health: InstanceHealth };
  'window-maximize-changed': boolean;
  'download-progress': DownloadProgress;
  'oobe-progress': OobeProgress;
  'update-progress': UpdateProgressEvent;
  'venv-progress': VenvProgressEvent;
  'system-accent-color-changed': string | null;
}

export interface MofoxApi {
  /** 窗口控制。 */
  windowMinimize(): Promise<void>;
  windowToggleMaximize(): Promise<void>;
  windowClose(): Promise<void>;
  windowIsMaximized(): Promise<boolean>;

  /** 实例生命周期、终端与日志操作。 */
  listInstances(): Promise<Instance[]>;
  startInstance(instanceId: string): Promise<void>;
  stopInstance(instanceId: string): Promise<void>;
  restartInstance(instanceId: string): Promise<void>;
  /** 仅启动指定实例的单个进程源（MoFox 本体或平台适配器）。 */
  startInstanceProcess(instanceId: string, source: InstanceProcessSource): Promise<void>;
  /** 仅停止指定实例的单个进程源。 */
  stopInstanceProcess(instanceId: string, source: InstanceProcessSource): Promise<void>;
  /** 仅重启指定实例的单个进程源。 */
  restartInstanceProcess(instanceId: string, source: InstanceProcessSource): Promise<void>;
  /** `mode` 为 `record` 时仅移除启动器记录，`files` 时连磁盘文件一起删除。 */
  removeInstance(instanceId: string, mode: InstanceRemovalMode): Promise<void>;
  /** 在系统文件管理器中打开实例的某个文件夹；子目录缺失时由主进程按需创建。 */
  openInstanceFolder(instanceId: string, kind: InstanceFolderKind): Promise<void>;
  /** 更新实例的可编辑配置字段，返回持久化后的最新实例。 */
  updateInstance(instanceId: string, patch: EditableInstancePatch): Promise<Instance>;
  getInstanceLogBuffer(instanceId: string, source: InstanceProcessSource): Promise<string>;
  clearInstanceLogBuffer(instanceId: string, source: InstanceProcessSource): Promise<void>;
  writeInstancePty(instanceId: string, source: InstanceProcessSource, data: string): Promise<void>;
  resizeInstancePty(
    instanceId: string,
    source: InstanceProcessSource,
    cols: number,
    rows: number,
  ): Promise<void>;
  /**
   * 打开（或在切换工作目录/终端程序时重启）实例终端会话；同一实例同时只有一个会话。
   * 终端始终激活实例的虚拟环境；`options.shellId` 缺省时使用系统默认 shell，
   * `options.size` 为终端初始列高。返回主进程校验后的实际工作目录。
   */
  openInstanceTerminal(
    instanceId: string,
    kind: InstanceTerminalDirKind,
    options?: { shellId?: string; size?: { cols: number; rows: number } },
  ): Promise<{ cwd: string }>;
  /** 列出当前系统可用的终端程序，供终端面板下拉框选择。 */
  listInstanceTerminalShells(): Promise<TerminalShellOption[]>;
  writeInstanceTerminal(instanceId: string, data: string): Promise<void>;
  resizeInstanceTerminal(instanceId: string, cols: number, rows: number): Promise<void>;
  /** 关闭并销毁实例终端会话；离开终端面板时由渲染端调用。 */
  closeInstanceTerminal(instanceId: string): Promise<void>;
  getInstanceStats(instanceId: string): Promise<InstanceStats>;
  /** 导出完成后返回生成文件的绝对路径；用户取消保存时返回 null。 */
  exportInstanceLogs(instanceId: string, source: InstanceProcessSource): Promise<string | null>;
  /** 校验全部实例的磁盘文件是否齐全，并检测更新被中断的实例。 */
  checkInstancesIntegrity(): Promise<StartupCheckResult>;
  /** 恢复被中断更新遗留的原版本并重新核验实例健康状态。 */
  recoverInstanceUpdate(instanceId: string): Promise<Instance>;
  /** 放弃恢复被中断的更新：清理遗留缓存并重新核验实例健康状态。 */
  dismissInstanceUpdate(instanceId: string): Promise<Instance>;

  /** 安装任务控制。 */
  startInstall(request: InstallRequest): Promise<string>;
  listInstallTasks(): Promise<InstallTaskSnapshot[]>;
  getInstallTask(taskId: string): Promise<InstallTaskSnapshot>;
  retryInstall(taskId: string): Promise<void>;
  cancelInstall(taskId: string): Promise<void>;
  /** 经主进程镜像轮询拉取 Neo-MoFox 许可协议文本。 */
  fetchLicense(): Promise<LicenseFetchResult>;
  /** 在系统默认浏览器中打开外部链接（如获取 API Key 的注册页）。 */
  openExternal(url: string): Promise<void>;
  /** 注册本机已有的 Neo-MoFox 目录，不下载或移动其中的文件。 */
  manualImportInstance(request: ManualImportRequest): Promise<ManualImportResult>;
  /** 探测输入路径的存在性、目录类型与 main.py 标志，供 Neo-MoFox 目录输入时校验。 */
  inspectImportPath(path: string): Promise<PathInspection>;
  /** 按平台自身启动入口探测平台安装目录，供导入前校验；不替代导入时的再次检查。 */
  inspectPlatformImportPath(platformId: string, path: string): Promise<PlatformPathInspection>;
  /** 探测安装目标目录所在盘符的剩余空间与写入权限，供安装向导进入下一步前校验。 */
  inspectInstallTarget(path: string): Promise<InstallTargetCheck>;

  /** 系统探测与平台元数据查询。 */
  detectSystemEnv(): Promise<SystemEnvInfo>;
  listBotPlatforms(): Promise<BotPlatformMetadata[]>;

  /** 启动器设置读取与局部更新。 */
  getSettings(): Promise<LauncherSettings>;
  updateSettings(patch: Partial<LauncherSettings>): Promise<LauncherSettings>;
  /** 用系统默认程序打开启动器数据源文件；`settings` 为设置 JSON，`instances` 为实例仓库 JSON。 */
  openDataFile(kind: DataFileKind): Promise<void>;
  /** 在系统文件管理器中打开启动器运行日志目录。 */
  openLauncherLogDirectory(): Promise<void>;
  /** 当前操作系统强调色；平台不支持或读取失败时返回 null。 */
  getSystemAccentColor(): Promise<string | null>;

  /** 从旧启动器数据目录探测、预览并导入实例。 */
  detectLegacyLauncher(): Promise<LegacyLauncherInfo | null>;
  previewLegacyMigration(): Promise<MigrationPreview>;
  importLegacyMigration(): Promise<MigrationResult>;

  /** OOBE 首次引导：检测依赖、按用户确认安装、验证 Linux sudo 密码并标记完成。 */
  oobeVerifySudo(password: string): Promise<boolean>;
  oobeInspectDependencies(): Promise<OobeDependencyStatus[]>;
  oobeInstallDependencies(): Promise<OobeDependencyStatus[]>;
  oobeCancelInstall(): Promise<void>;
  oobeComplete(): Promise<OobeCompletionSummary>;

  /**
   * 通用对话框：选择文件或文件夹。
   * 用户取消时返回 null；多选文件时返回全部选中路径。
   */
  pickFile(options?: FilePickerOptions): Promise<FilePickerResult>;
  pickDirectory(options?: DirectoryPickerOptions): Promise<DirectoryPickerResult>;

  /** 通过主进程受控对话框选择并暂存媒体，供渲染端取色成功后提交。 */
  selectWallpaper(): Promise<WallpaperAsset | null>;
  commitWallpaper(assetId: string): Promise<LauncherSettings>;
  discardWallpaper(assetId: string): Promise<void>;
  removeWallpaper(): Promise<LauncherSettings>;

  /** 实例更新：主程序分支切换、提交回退与平台版本更新。 */
  getMofoxUpdateInfo(instanceId: string): Promise<MofoxUpdateInfo>;
  switchMofoxBranch(instanceId: string, branch: string): Promise<MofoxUpdateInfo>;
  checkoutMofoxCommit(instanceId: string, commitHash: string): Promise<MofoxUpdateInfo>;
  updateMofox(instanceId: string): Promise<MofoxUpdateInfo>;
  getPlatformUpdateInfo(instanceId: string): Promise<PlatformUpdateInfo>;
  /** 把平台更新到指定版本；空字符串表示最新发行版。 */
  updatePlatform(instanceId: string, version: string): Promise<PlatformUpdateInfo>;

  /** 虚拟环境管理：路径探测、包列表、安装、卸载与更新。 */
  /** 探测虚拟环境路径的有效性，供输入时即时校验。 */
  inspectVenvPath(path: string): Promise<VenvPathInspection>;
  /** 汇总虚拟环境的包列表与可升级依赖。 */
  getVenvInfo(instanceId: string): Promise<VenvInfo>;
  /** 安装指定包；`version` 省略时安装最新版。 */
  installVenvPackage(
    instanceId: string,
    name: string,
    version?: string,
  ): Promise<VenvPackageResult>;
  /** 卸载指定包。 */
  uninstallVenvPackage(instanceId: string, name: string): Promise<VenvPackageResult>;
  /** 升级指定包到最新版；`name` 省略时升级全部可升级依赖。 */
  updateVenvPackage(instanceId: string, name?: string): Promise<VenvPackageResult>;
  /** 查询包在 pip 镜像上可用的版本列表。 */
  queryVenvPackageVersions(instanceId: string, name: string): Promise<string[]>;
  /** 从 pip 镜像获取指定包的介绍、作者与 PyPI 跳转地址等信息。 */
  getVenvPackageInfo(instanceId: string, name: string): Promise<VenvPackageInfo>;

  /** 启动器自身更新：本地构建信息与远端发行版检查。 */
  /** 读取打包阶段写入的本地构建版本信息；开发环境回退为源码构建描述。 */
  getLauncherBuildInfo(): Promise<LauncherBuildInfo>;
  /** 查询 GitHub 最新发行版并与本地构建比较，返回是否可用更新及发行说明。 */
  checkLauncherUpdate(): Promise<LauncherUpdateInfo>;
  /** 读取当前构建对应发行版的更新日志；开发构建（无标签）返回 `found: false`。 */
  getLauncherReleaseNotes(): Promise<LauncherReleaseNotes>;

  /** 主页文档部件：选择本地 Markdown/文本文档，返回可持久化的条目元数据。 */
  pickHomeDocs(): Promise<HomeDocEntry[]>;
  /** 读取主页本地文档的正文；仅接受文档扩展名且不超过大小上限的文件。 */
  readHomeDoc(path: string): Promise<HomeDocContent>;
  /** 经主进程拉取远程文档正文；仅接受无凭据的 HTTPS 链接。 */
  fetchHomeRemoteDoc(url: string): Promise<HomeDocContent>;
  /** 从在线一言服务获取一条名言；分类过滤仅对一言来源生效。 */
  fetchQuote(provider: QuoteProviderId, categories?: readonly string[]): Promise<Quote>;

  /**
   * 按事件名关联载荷类型的订阅入口。
   * 返回的释放函数必须移除预加载层包装后的同一监听器，而非原始回调。
   */
  on<K extends keyof MofoxEventMap>(
    event: K,
    listener: (payload: MofoxEventMap[K]) => void,
  ): Unsubscribe;
}
