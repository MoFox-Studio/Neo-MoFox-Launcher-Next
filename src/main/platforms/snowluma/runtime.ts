import { access, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BaseBotPlatform } from '../base-platform';
import type { StartCommand } from '../../../shared/domain/bot-platform';
import type {
  GithubRelease,
  InstallContext,
  InstallResult,
  PlatformConfigureInput,
  PlatformInstallParam,
  PlatformUpdateQuery,
} from '../../../shared/domain/bot-platform';
import { MofoxError } from '../../../shared/domain/error';
import {
  fetchReleases,
  findReleaseAssets,
  githubRepoFromUrl,
  hasFiles,
  installGithubRelease,
} from '../../utils/git/github';
import { writeOnebotAdapterConfig } from '../onebot-adapter';

// SnowLuma 平台适配器：按声明的资产正则选取发行资产，并定义安装根校验与多级启动入口探测。

/**
 * SnowLuma 官方完整发行包的资产名正则；与默认元数据中的 `assetPattern` 保持一致。
 * 负向前瞻排除 `-lite` 包，后缀覆盖 Windows ZIP 与 Linux tar.gz。
 */
const RELEASE_ASSET_PATTERN =
  '^SnowLuma-(?!.*-lite).+-(win-x64|linux-x64|linux-arm64)\\.(zip|tar\\.gz)$';

/** SnowLuma 官方仓库地址；上游已归档，用户可通过安装参数改用 fork。 */
const OFFICIAL_GITHUB_URL = 'https://github.com/SnowLuma/SnowLuma';

// SnowLuma 平台适配器：定义 Release 资产筛选、安装根校验与多级启动入口探测。
export class SnowLumaPlatform extends BaseBotPlatform {
  readonly id = 'snowluma';
  readonly name = 'SnowLuma';
  readonly description = '基于 SnowLuma 的 OneBot 11 接入，跨平台轻量，推荐使用。';
  readonly supportedPlatforms = ['win32', 'linux'] as Array<'win32' | 'linux'>;
  readonly supportedArch = ['x64', 'arm64'] as Array<'x64' | 'arm64'>;
  readonly installParams: PlatformInstallParam[] = [
    {
      kind: 'text',
      key: 'botQQ',
      label: 'Bot QQ 号',
      required: true,
      format: 'qq-number',
      description: '5-12 位纯数字，平台按此 QQ 号存放配置；建议使用小号避免封号风险。',
    },
    {
      kind: 'number',
      key: 'wsPort',
      label: 'WebSocket 端口',
      required: true,
      defaultValue: '8095',
      min: 1024,
      max: 65535,
      // 端口不能与 WebUI HTTP 路由端口相同；冲突规则由安装向导与主进程统一校验。
      conflictsWith: [{ key: 'webuiHttpPort', label: 'WebUI HTTP 端口', when: 'installWebui' }],
      description: '1024-65535，平台 WS 客户端将连接到此端口。',
    },
    {
      kind: 'hint',
      level: 'info',
      text: 'SnowLuma 支持 Windows / Linux 的 x64 与 arm64 架构；官方仓库已归档，可在下方改用可用的 fork 仓库。',
    },
    {
      kind: 'text',
      key: 'github',
      label: 'GitHub 仓库地址',
      placeholder: OFFICIAL_GITHUB_URL,
      format: 'github-url',
      description: '留空使用内置默认仓库；官方仓库已归档时可填入仍可下载的 fork 地址。',
    },
    {
      kind: 'text',
      key: 'assetPattern',
      label: '发行资产名正则',
      placeholder: RELEASE_ASSET_PATTERN,
      format: 'regex',
      description: '按资产文件名匹配下载包；留空使用内置正则。',
    },
  ];
  readonly defaultMetadata: Record<string, string> = {
    github: OFFICIAL_GITHUB_URL,
    assetPattern: RELEASE_ASSET_PATTERN,
    platformName: 'SnowLuma',
  };

  /** 构造 SnowLuma 平台实例并固定版本号。 */
  constructor() {
    super('1.9.2');
  }

  /**
   * 通过 GitHub Release 安装 SnowLuma 完整发行包。
   *
   * 仓库地址与资产正则可由用户安装参数覆盖（官方仓库已归档），缺省时使用默认元数据；
   * 先按正则选取候选资产（排除 lite 包），再按当前系统收敛。安装器显式决定写入
   * 实例数据的元数据，并记录本次实际使用的来源，供后续更新复用。
   *
   * @param context - 安装上下文。
   * @returns 包含版本号、安装路径、实例元数据与安装期数据的安装结果。
   * @throws {MofoxError} 当前系统无对应发行资产时由资产选择器抛出。
   */
  /**
   * 查询 SnowLuma 的版本信息：按实例元数据中记录的仓库地址自行获取 Release 列表。
   *
   * 地址取自实例元数据（安装时写入的 fork/官方地址），缺失时回退平台默认元数据；
   * 两者均未提供有效地址时抛出干净的业务错误而非运行时异常。
   *
   * @param query - 查询输入：实例平台元数据与可用镜像源。
   * @returns SnowLuma 仓库的全部 Release 列表。
   * @throws {MofoxError} 仓库地址无效时抛出 `INVALID_ARGUMENT`。
   */
  override async getUpdateInfo(query: PlatformUpdateQuery): Promise<GithubRelease[]> {
    const githubUrl = query.metadata?.['github']?.trim() || this.defaultMetadata['github'];
    if (!githubUrl) {
      throw new MofoxError('INVALID_ARGUMENT', 'SnowLuma 未配置发行仓库地址');
    }
    const repository = githubRepoFromUrl(githubUrl);
    return fetchReleases(query.mirrors, repository);
  }

  override async install(context: InstallContext): Promise<InstallResult> {
    const { githubUrl, repository, assetPattern } = this.resolveInstallSource(
      context,
      OFFICIAL_GITHUB_URL,
      RELEASE_ASSET_PATTERN,
    );
    const result = await installGithubRelease(
      context,
      context.mirrors,
      repository,
      (release) => {
        const platformPart = resolveAssetPlatformPart();
        return findReleaseAssets(release.assets, assetPattern).find((asset) =>
          asset.name.includes(platformPart),
        );
      },
      async (root) =>
        (await hasFiles(root, ['index.mjs'])) &&
        ((await hasFiles(root, ['launcher.bat'])) ||
          (await hasFiles(root, ['launcher.sh'])) ||
          (await hasFiles(root, ['package.json']))),
    );
    // 安装器显式决定持久化到实例数据的元数据；启动器只原样复制，不代写。
    return {
      ...result,
      metadata: { github: githubUrl, assetPattern, platformName: this.name },
      details: { ...result.details, assetPattern },
    };
  }

  /**
   * 写入 SnowLuma 的 OneBot 账号级配置，并同步 MoFox 的 OneBot 适配器端口。
   *
   * SnowLuma 按 QQ 号存放 `config/onebot_<uin>.json`，其中的 WS 客户端
   * 主动连接 MoFox 的 OneBot 服务，因此端口必须与适配器配置保持一致。
   *
   * @param _instanceId - 当前实例 ID（保留，当前版本未使用）。
   * @param platformPath - SnowLuma 安装根目录。
   * @param options - 端口、QQ 号与 MoFox config 目录等配置数据。
   */
  override async configure(
    _instanceId: string,
    platformPath: string,
    options: PlatformConfigureInput,
  ): Promise<void> {
    const configRoot = join(platformPath, 'config');
    await writeJson(join(configRoot, `onebot_${options.botQQ}.json`), {
      networks: {
        httpServers: [],
        httpClients: [],
        wsServers: [],
        wsClients: [
          {
            name: 'MoFox',
            enabled: true,
            url: `ws://127.0.0.1:${options.wsPort}`,
            role: 'Universal',
            accessToken: '',
            messageFormat: 'array',
            reportSelfMessage: false,
            reconnectIntervalMs: 5000,
          },
        ],
      },
      musicSignUrl: '',
    });
    await writeOnebotAdapterConfig(
      options.mofoxConfigDir,
      options.wsPort,
      options.botQQ,
      options.botNickname,
    );
  }

  /**
   * 在平台安装路径中探测 SnowLuma 启动命令。
   *
   * v2 起 `platformPath` 是平台启动命令的唯一路径来源，不再回退到兄弟目录。
   * 启动顺序：自定义实例脚本 > 官方 launcher 脚本 > 内置 node + index.mjs > 系统 node + index.mjs。
   *
   * @param platformPath - 平台适配器的安装根目录。
   * @param instanceId - 当前实例 ID，用于定位实例专属脚本。
   * @returns 包含命令、参数、工作目录与环境变量的启动命令对象。
   * @throws {MofoxError} 未找到任何可用启动入口时抛出 `NOT_FOUND`。
   */
  async getStartCommand(platformPath: string, instanceId = ''): Promise<StartCommand> {
    const env = { SNOWLUMA_WEBUI_PORT: '5099', SNOWLUMA_HOOK_AUTOLOAD: '1' };
    const root = platformPath;
    // 自定义实例脚本优先于官方启动器和 Node 直接执行，以保留用户级配置。
    const custom = join(
      root,
      process.platform === 'win32'
        ? `start_snowluma_${instanceId}.bat`
        : `start_snowluma_${instanceId}.sh`,
    );
    if (await exists(custom)) return { command: custom, args: [], cwd: root, env };
    const launcher = join(root, process.platform === 'win32' ? 'launcher.bat' : 'launcher.sh');
    if (await exists(launcher)) return { command: launcher, args: [], cwd: root, env };
    const bundledNode = join(root, process.platform === 'win32' ? 'node.exe' : 'node');
    const entry = join(root, 'index.mjs');
    if ((await exists(bundledNode)) && (await exists(entry)))
      return { command: bundledNode, args: [entry], cwd: root, env };
    if (await exists(entry)) return { command: 'node', args: [entry], cwd: root, env };
    throw new MofoxError('NOT_FOUND', `未找到 SnowLuma 实例启动入口: ${platformPath}`);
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
 * 以 JSON 格式写入文件，自动创建父目录。
 *
 * @param path - 目标文件路径。
 * @param data - 待序列化的对象。
 */
async function writeJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(data, null, 2), 'utf8');
}

/**
 * 解析当前系统对应的发行资产命名片段。
 *
 * 资产命名与可运行组合并不完全等同于基础兼容性矩阵，因此在下载前单独收敛。
 *
 * @returns 资产文件名中的平台标识片段（如 `win-x64`、`linux-arm64`）。
 * @throws {MofoxError} 当前系统无对应发行资产时抛出 `UNAVAILABLE`。
 */
function resolveAssetPlatformPart(): string {
  // 资产命名与可运行组合并不完全等同于基础兼容性矩阵，因此在下载前单独收敛。
  if (process.platform === 'win32' && process.arch === 'x64') return 'win-x64';
  if (process.platform === 'linux' && process.arch === 'x64') return 'linux-x64';
  if (process.platform === 'linux' && process.arch === 'arm64') return 'linux-arm64';
  throw new MofoxError(
    'UNAVAILABLE',
    `SnowLuma 不支持当前系统 ${process.platform} ${process.arch}`,
  );
}
