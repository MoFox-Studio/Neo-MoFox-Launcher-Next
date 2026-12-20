/**
 * 实例仓库文件格式版本；每次字段或语义变更必须递增版本号，
 * 并在 `src/main/utils/instance-migrations.ts` 中提供从旧版本到新版本的一步迁移分支。
 */
export const INSTANCES_VERSION = 11;

/** 实例仓库磁盘布局：版本号 + 规范化实例数组。 */
export interface InstanceRepositoryFile {
  version: number;
  instances: Instance[];
}

/** 实例生命周期状态；过渡状态用于阻止重复的启停操作。 */
export type InstanceStatus = 'running' | 'stopped' | 'starting' | 'stopping' | 'error';

/**
 * 实例健康状态；与运行状态 {@link InstanceStatus} 正交，用于功能门禁与更新中断恢复。
 * - `healthy`：正常
 * - `updating`：更新任务进行中；进程崩溃后保留此值，供下次启动检测并恢复
 * - `broken`：完整性检查未通过，仅允许修改路径、打开文件夹与删除
 */
export type InstanceHealth = 'healthy' | 'updating' | 'broken';

/**
 * 单个平台适配器的已安装信息；字段缺省时统一为 `null`，保证对象结构完整覆盖全部字段。
 * 未安装平台时四者均为 `null`。
 */
export interface InstalledPlatform {
  /** 平台适配器 ID（如 `napcat`、`snowluma`）；未安装平台时为 `null`。 */
  id: string | null;
  /** 平台适配器的安装目录绝对路径；未安装平台时为 `null`。 */
  installDir: string | null;
  /** 实际安装的平台适配器发布版本；手动导入且未知时为 `null`。 */
  version: string | null;
  /**
   * 平台安装器在安装时明确写入的自定义元数据（如 GitHub 地址、Release 资产正则等，
   * 供后续更新流程使用）；键值均为字符串。安装器未提供或旧实例未回填时为 `null`。
   */
  metadata: Record<string, string> | null;
}

/** 实例附加信息字典；沿用旧启动器的 `extra` 结构，字段缺省时统一为 `false`。 */
export interface InstanceExtra {
  /** 是否已收藏；收藏实例会在实例卡片特别展示并出现在主界面。 */
  isLike: boolean;
}

/** 持久化的机器人实例及其运行状态摘要。 */
export interface Instance {
  id: string;
  name: string;
  /** MoFox 本体的安装目录绝对路径；运行时据此启动 `main.py`。 */
  mofoxInstallDir: string;
  /** 已安装的平台适配器信息；未安装平台时所有字段为 `null`。 */
  platform: InstalledPlatform;
  /** 虚拟环境（uv）目录绝对路径；默认推断为 `<mofoxInstallDir>/.venv`。 */
  venvDir: string;
  status: InstanceStatus;
  /** 健康状态；由完整性检查与更新服务在内部写入，不属于普通配置字段。 */
  health: InstanceHealth;
  createdAt: number;
  /** 最后一次成功启动的时间戳（毫秒）；从未启动过时为 `null`。 */
  lastStartedAt: number | null;
  autoStart: boolean;
  /** 附加信息字典；手动添加的实例默认 `isLike: false`。 */
  extra: InstanceExtra;
}

/** 新增实例的入参；仅暴露业务可配置字段，ID、状态、时间戳等由仓库在内部以默认值构建。 */
export interface CreateInstanceInput {
  /** 可选预生成 ID；缺省时由仓库生成全局唯一 ID。 */
  id?: string;
  name: string;
  /** MoFox 本体安装目录；安装向导只装平台适配器时可留空，由后续流程回填。 */
  mofoxInstallDir?: string;
  platform?: InstalledPlatform | null;
  /** 虚拟环境目录；缺省时推断为 `<mofoxInstallDir>/.venv`。 */
  venvDir?: string;
  autoStart?: boolean;
}

/** 渲染进程可修改的实例配置；运行状态和时间戳不属于普通配置 API。 */
export interface EditableInstancePatch {
  name?: string;
  mofoxInstallDir?: string;
  platform?: InstalledPlatform | null;
  /** 虚拟环境目录；未提供时保持原值。 */
  venvDir?: string;
  autoStart?: boolean;
  /** 附加信息字典；未提供时保持原值。 */
  extra?: InstanceExtra;
}

/** 仓库内部更新补丁；状态、健康与最后启动时间仅供可信主进程服务写入。 */
export interface UpdateInstancePatch extends EditableInstancePatch {
  status?: InstanceStatus;
  health?: InstanceHealth;
  lastStartedAt?: number | null;
}

/** 一个实例最多运行两个进程：MoFox 本体与平台适配器。 */
export type InstanceProcessSource = 'mofox' | 'platform';

/**
 * 实例删除模式：`record` 仅从启动器移除记录（保留全部磁盘文件），
 * `files` 连磁盘文件一起删除（含外部 venv 与清空的安装文件夹）。
 */
export type InstanceRemovalMode = 'record' | 'files';

/**
 * 实例快捷打开的文件夹种类：`install` 为 Neo-MoFox 本体安装目录，
 * `config`/`plugins`/`data` 为安装目录下的同名子目录，`platform` 为平台适配器
 * 的安装目录；具体路径始终由主进程解析。
 */
export type InstanceFolderKind = 'install' | 'config' | 'plugins' | 'data' | 'platform';

/**
 * 实例终端面板可切换的工作目录种类：`mofox` 为 Neo-MoFox 主程序目录（实例目录），
 * `venv` 为虚拟环境目录，`platform` 为平台适配器安装目录。
 * 具体路径始终由主进程解析，且同一实例同时只允许存在一个终端会话。
 */
export type InstanceTerminalDirKind = 'mofox' | 'venv' | 'platform';

/** 单个实例子进程的运行统计。 */
export interface ProcessStats {
  running: boolean;
  /** 自进程启动起累计的毫秒数；未运行时为 `null`。 */
  uptimeMs: number | null;
  pid: number | null;
}

/** 两类进程均有固定统计项，即使其中一类未启动也不得省略。 */
export type InstanceStats = Record<InstanceProcessSource, ProcessStats>;

/** 启动完整性检查的单个缺失项；`mofox` 为主程序目录，`platform` 为平台适配器。 */
export type InstanceIntegrityProblem = 'mofox' | 'platform';

/** 单个实例的启动完整性检查结果；仅当存在缺失项时才返回该记录。 */
export interface InstanceIntegrityIssue {
  instanceId: string;
  name: string;
  /** 缺失项集合；`mofox` = 主程序目录缺失或缺少 main.py，`platform` = 已配置平台但启动入口不可解析。 */
  problems: InstanceIntegrityProblem[];
}

/** 启动时检测到更新被中断的实例；存在可恢复的遗留备份时 `recoverable` 为 `true`。 */
export interface UpdateInterruptedIssue {
  instanceId: string;
  name: string;
  /** 平台安装目录缺失且存在可恢复的遗留备份时为 `true`。 */
  recoverable: boolean;
}

/** 启动检查组合结果：损坏实例列表与更新中断实例列表。 */
export interface StartupCheckResult {
  broken: InstanceIntegrityIssue[];
  interrupted: UpdateInterruptedIssue[];
}
