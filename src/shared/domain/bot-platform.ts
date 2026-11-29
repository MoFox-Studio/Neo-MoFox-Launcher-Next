import type { MirrorSource } from './mirror';
import type { GithubRelease } from './github';

/** 平台版本信息涉及的 Release 结构；由本模块对外复导出。 */
export type { GithubRelease };

/** 平台运行前置条件的检查结果，供界面展示不可用原因。 */
export interface SystemRequirement {
  label: string;
  satisfied: boolean;
  detail?: string;
}

/** `select` 类安装参数的单个可选项。 */
export interface PlatformInstallParamOption {
  value: string;
  label: string;
}

/** 参数与另一个参数（或安装请求字段）的冲突关系；两者取值相等即视为冲突。 */
export interface PlatformParamConflict {
  /** 冲突目标的键：可以是另一个安装参数的键，也可以是安装请求的字段名（如 `webuiHttpPort`）。 */
  key: string;
  /** 面向用户展示的目标名称，用于生成「A 不能与 B 相同」的提示。 */
  label: string;
  /**
   * 可选的前置条件：只在安装请求中该布尔字段为 `true` 时才检查冲突。
   * 例如 WebUI HTTP 端口只在安装 WebUI 时才有意义，避免禁用功能后误报冲突。
   */
  when?: string;
}

/**
 * 输入类安装参数共用的冲突声明。
 *
 * 参数把「不能与谁取相同值」声明在类型定义里，安装向导与主进程用同一套通用
 * 规则校验，业务代码无需再硬编码具体字段（如 WS 端口与 WebUI HTTP 端口）。
 */
export interface PlatformParamConflictRule {
  /** 值相等即视为冲突的其他参数或请求字段；缺省表示无冲突关系。 */
  conflictsWith?: readonly PlatformParamConflict[];
}

/**
 * 平台声明的单个自定义安装参数；`kind` 决定安装向导渲染的控件形态。
 *
 * 所有参数值都以字符串键值对（`Record<string, string>`）在安装请求中传递；
 * `boolean` 的值序列化为 `'true'`/`'false'`。`hint` 不是输入项，仅展示说明文字，
 * 不产生参数值。
 */
export type PlatformInstallParam =
  | ({
      kind: 'text';
      key: string;
      label: string;
      description?: string;
      placeholder?: string;
      defaultValue?: string;
      required?: boolean;
      /** 可选的取值格式约束：`github-url` 校验 GitHub 仓库地址，`regex` 校验正则可编译，
       * `qq-number` 校验 5-12 位纯数字 QQ 号。 */
      format?: 'github-url' | 'regex' | 'qq-number';
    } & PlatformParamConflictRule)
  | ({
      kind: 'number';
      key: string;
      label: string;
      description?: string;
      placeholder?: string;
      defaultValue?: string;
      required?: boolean;
      min?: number;
      max?: number;
    } & PlatformParamConflictRule)
  | ({
      kind: 'select';
      key: string;
      label: string;
      description?: string;
      defaultValue?: string;
      required?: boolean;
      options: PlatformInstallParamOption[];
    } & PlatformParamConflictRule)
  | ({
      kind: 'boolean';
      key: string;
      label: string;
      description?: string;
      defaultValue?: boolean;
    } & PlatformParamConflictRule)
  | {
      kind: 'hint';
      text: string;
      level?: 'info' | 'warning';
    };

/** 可被渲染层安全消费的平台静态元数据，不包含安装实现。 */
export interface BotPlatformMetadata {
  id: string;
  name: string;
  description: string;
  supportedPlatforms: Array<'win32' | 'linux' | 'darwin'>;
  supportedArch: Array<'x64' | 'arm64'>;
  latestVersion?: string;
  /** 平台声明的自定义安装参数与提示；安装向导在选择该平台后按定义渲染。 */
  installParams: readonly PlatformInstallParam[];
  /**
   * 平台默认实例元数据（`github`、`assetPattern`、`platformName` 等键）。渲染端在
   * 「修改实例信息」等场景用其预填编辑字段并提供回退值；主进程侧由
   * `BotPlatform.defaultMetadata` 提供强约束。
   */
  defaultMetadata?: Record<string, string>;
}

/** 平台可用性及所有前置条件的完整检查结果。 */
export interface PlatformAvailability {
  available: boolean;
  reason?: string;
  requirements: SystemRequirement[];
}

/** 启动子进程所需参数；`env` 是额外环境变量而非完整环境快照。 */
export interface StartCommand {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}

/**
 * 安装和更新流程共用的执行上下文。
 * `workDir` 用于临时产物，`targetDir` 是最终安装根目录；`mirrors` 供安装器顺序轮询，调用方可通过 `signal` 取消流程。
 * `params` 是用户在安装向导中为该平台填写的自定义安装参数（键值均为字符串，
 * 布尔值序列化为 `'true'`/`'false'`）；是否消费以及如何消费由平台安装器自行决定。
 */
export interface InstallContext {
  instanceId: string;
  version: string;
  workDir: string;
  targetDir: string;
  mirrors: readonly MirrorSource[];
  signal?: AbortSignal;
  /** 用户填写的平台自定义安装参数；未填写任何参数时为空对象。 */
  params?: Record<string, string>;
}

/** 安装或更新成功后的可持久化结果。 */
export interface InstallResult {
  version: string;
  installPath: string;
  /**
   * 安装器明确要求持久化到实例数据的元数据；启动器原样复制到
   * `InstalledPlatform.metadata`，不做任何增删改或注入。
   */
  metadata?: Record<string, string>;
  /** 仅安装期使用的数据（如命中的资产名、校验方式等）；安装步骤结束即丢弃，不落盘。 */
  details?: Record<string, string>;
}

/** 平台安装阶段的能力契约。 */
export interface PlatformInstaller {
  install(context: InstallContext): Promise<InstallResult>;
}

/** 平台安装后配置所需的业务数据；由安装配置任务在调用平台 `configure` 时注入。 */
export interface PlatformConfigureInput {
  /** MoFox OneBot 服务监听端口；平台 WS 客户端与适配器配置都要与此一致。 */
  wsPort: number;
  /** 机器人账号 QQ 号；平台 WS 端点按此 QQ 号写入平台配置。 */
  botQQ: string;
  /** 机器人账号昵称；平台写入 OneBot 适配器的 `[bot]` 节。 */
  botNickname: string;
  /** MoFox 的 config 目录绝对路径，供平台写入 OneBot 适配器配置。 */
  mofoxConfigDir: string;
  /**
   * 用户在安装向导中为该平台填写的自定义安装参数（键值均为字符串）；
   * 插件型平台凭据等仅在安装阶段采集的数据经此传给 `configure`。
   * 是否消费以及如何消费由平台配置器自行决定；缺省为空对象。
   */
  params?: Record<string, string>;
}

/** 安装完成后写入实例专属配置的能力契约。 */
export interface PlatformConfig {
  configure(
    instanceId: string,
    platformPath: string,
    options: PlatformConfigureInput,
  ): Promise<void>;
}

/** 查询版本与执行更新的能力契约。 */
export interface PlatformUpdater {
  getLatestVersion(): Promise<string>;
  update(context: InstallContext): Promise<InstallResult>;
  /**
   * 查询平台的版本与更新信息（全部 Release 列表）。
   * 由平台自行获取：发行地址取自查询输入中的实例元数据（`github` 键），
   * 缺失时回退到平台默认元数据；更新服务不代为解析或请求来源。
   */
  getUpdateInfo(query: PlatformUpdateQuery): Promise<GithubRelease[]>;
}

/**
 * 平台版本与更新信息的查询输入。
 * 来源地址以实例持久化元数据中的值为准：安装时写入的 fork/官方地址决定后续查询目标。
 */
export interface PlatformUpdateQuery {
  /** 实例平台记录中持久化的元数据；手动导入且未解析平台时可能为 `null`。 */
  readonly metadata: Record<string, string> | null;
  /** 可用镜像源列表，供平台按顺序轮询发行地址。 */
  readonly mirrors: readonly MirrorSource[];
}

/** 根据平台安装路径生成实际子进程启动命令的能力契约。 */
export interface PlatformRuntime {
  getStartCommand(platformPath: string, instanceId?: string): Promise<StartCommand>;
}

/** 一个完整平台实现必须同时提供元数据、可用性、安装、配置、更新和运行能力。 */
export interface BotPlatform
  extends BotPlatformMetadata, PlatformInstaller, PlatformConfig, PlatformUpdater, PlatformRuntime {
  /**
   * 平台是否以独立子进程运行。
   *
   * `true`（NapCat/SnowLuma 等协议端）表示实例启动时需要用 `getStartCommand`
   * 额外拉起平台进程；`false` 表示插件型适配器（如 qqbot_adapter），随 MoFox
   * 本体加载，运行服务不再尝试解析平台启动入口，也不会产生"未找到平台启动入口"
   * 的警告。
   */
  readonly runsOwnProcess: boolean;
  /**
   * 平台的默认实例元数据（`github`、`assetPattern`、`platformName` 等键）：既是缺少
   * 元数据的旧实例在迁移回填时的默认值，也是安装器未收到自定义参数时的默认安装来源，
   * 以及版本信息查询在实例元数据缺失 GitHub 地址时的回退来源。
   * 由各平台自行声明，启动器只在迁移回填时读取；安装流程中的元数据始终由安装器显式返回。
   */
  readonly defaultMetadata: Record<string, string>;
  isAvailable(): Promise<PlatformAvailability>;
}
