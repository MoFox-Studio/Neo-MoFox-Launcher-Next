import { access, mkdir, readdir, writeFile } from 'node:fs/promises';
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

// NapCat 平台适配器：按声明的资产正则选取 Windows Release 资产，并解析当前及旧版目录中的启动入口。

/** NapCat 官方 Windows Shell 包的资产名正则；与默认元数据中的 `assetPattern` 保持一致。 */
const RELEASE_ASSET_PATTERN = '^NapCat\\.Shell\\.Windows\\.Node\\.zip$';

/** NapCat 官方仓库地址；上游已归档，用户可通过安装参数改用 fork。 */
const OFFICIAL_GITHUB_URL = 'https://github.com/NapNeko/NapCatQQ';

// NapCat 平台适配器：固定 Windows Release 资产，并解析当前及旧版目录中的启动入口。
export class NapCatPlatform extends BaseBotPlatform {
  readonly id = 'napcat';
  readonly name = 'NapCat';
  readonly description = '基于 NapCatQQ 的 OneBot 11 接入，仅支持 Windows，不推荐使用。';
  readonly supportedPlatforms = ['win32'] as Array<'win32'>;
  readonly supportedArch = ['x64'] as Array<'x64'>;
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
      level: 'warning',
      text: 'NapCat 仅支持 Windows x64，且官方仓库已归档。可在下方填入可用的 fork 仓库地址与资产名正则。',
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
    platformName: 'NapCat',
  };

  /** 构造 NapCat 平台实例并固定版本号。 */
  constructor() {
    super('4.2.19');
  }

  /**
   * 通过 GitHub Release 安装 NapCat Windows Shell 包。
   *
   * 仓库地址与资产正则可由用户安装参数覆盖（官方仓库已归档），缺省时使用默认元数据；
   * 安装器显式决定写入实例数据的元数据，并记录本次实际使用的来源，供后续更新复用。
   *
   * @param context - 安装上下文。
   * @returns 包含版本号、安装路径、实例元数据与安装期数据的安装结果。
   */
  /**
   * 查询 NapCat 的版本信息：按实例元数据中记录的仓库地址自行获取 Release 列表。
   *
   * 地址取自实例元数据（安装时写入的 fork/官方地址），缺失时回退平台默认元数据；
   * 两者均未提供有效地址时抛出干净的业务错误而非运行时异常。
   *
   * @param query - 查询输入：实例平台元数据与可用镜像源。
   * @returns NapCat 仓库的全部 Release 列表。
   * @throws {MofoxError} 仓库地址无效时抛出 `INVALID_ARGUMENT`。
   */
  override async getUpdateInfo(query: PlatformUpdateQuery): Promise<GithubRelease[]> {
    const githubUrl = query.metadata?.['github']?.trim() || this.defaultMetadata['github'];
    if (!githubUrl) {
      throw new MofoxError('INVALID_ARGUMENT', 'NapCat 未配置发行仓库地址');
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
      (release) => findReleaseAssets(release.assets, assetPattern)[0],
      (root) => hasFiles(root, ['node.exe', 'index.js', 'napcat.bat', 'napcat']),
    );
    // 安装器显式决定持久化到实例数据的元数据；启动器只原样复制，不代写。
    return {
      ...result,
      metadata: { github: githubUrl, assetPattern, platformName: this.name },
      details: { ...result.details, assetPattern },
    };
  }

  /**
   * 写入 NapCat 的 OneBot 网络配置，并同步 MoFox 的 OneBot 适配器端口。
   *
   * NapCat 按 QQ 号存放 `config/onebot11_<qq>.json`，其中的 WebSocket 客户端
   * 主动连接 MoFox 的 OneBot 服务，因此端口必须与适配器配置保持一致。
   *
   * @param _instanceId - 当前实例 ID（保留，当前版本未使用）。
   * @param platformPath - NapCat 安装根目录。
   * @param options - 端口、QQ 号与 MoFox config 目录等配置数据。
   */
  override async configure(
    _instanceId: string,
    platformPath: string,
    options: PlatformConfigureInput,
  ): Promise<void> {
    const configRoot = join(platformPath, 'config');
    await writeJson(join(configRoot, `onebot11_${options.botQQ}.json`), {
      network: {
        httpServers: [],
        httpClients: [],
        websocketServers: [],
        websocketClients: [
          {
            name: 'MoFox',
            enable: true,
            url: `ws://127.0.0.1:${options.wsPort}`,
            messagePostFormat: 'array',
            reportSelfMessage: false,
            reconnectInterval: 5000,
            token: '',
            debug: false,
            heartInterval: 30000,
          },
        ],
      },
      musicSignUrl: '',
      enableLocalFile2Url: false,
      parseMultMsg: false,
    });
    await writeOnebotAdapterConfig(
      options.mofoxConfigDir,
      options.wsPort,
      options.botQQ,
      options.botNickname,
    );
  }

  /**
   * 在平台安装路径中探测 NapCat 启动命令。
   *
   * v2 起 `platformPath` 是平台启动命令的唯一路径来源，不再回退到兄弟目录。
   * 同时探测根目录与可能存在的 `NapCat*Shell*` 子目录，以兼容不同 Release 的解压结构。
   * 启动顺序：实例专属批处理 > 内置 node.exe + index.js 直启。
   *
   * @param platformPath - 平台适配器的安装根目录。
   * @param instanceId - 当前实例 ID，用于定位实例专属批处理。
   * @returns 包含命令、参数与工作目录的启动命令对象。
   * @throws {MofoxError} 未找到任何可用启动入口时抛出 `NOT_FOUND`。
   */
  async getStartCommand(platformPath: string, instanceId = ''): Promise<StartCommand> {
    // 同时探测根目录和 Release 可能生成的 Shell 子目录，兼容不同版本的解压结构。
    const roots = [
      platformPath,
      ...(await childDirectories(platformPath))
        .filter((name) => name.startsWith('NapCat') && name.includes('Shell'))
        .map((name) => join(platformPath, name)),
    ];
    for (const root of roots) {
      // 实例专用批处理优先；缺失时退回内置 Node 和入口文件直接启动。
      const batch = join(root, `start_napcat_${instanceId}.bat`);
      if (await exists(batch)) return { command: batch, args: [], cwd: root };
      const node = join(root, 'node.exe');
      const entry = join(root, 'index.js');
      if ((await exists(node)) && (await exists(entry)))
        return { command: node, args: [entry, '-q', instanceId], cwd: root };
    }
    throw new MofoxError('NOT_FOUND', `未找到 NapCat 实例启动入口: ${platformPath}`);
  }
}

/**
 * 列出目录下的子项名称；目录不存在或不可读时返回空数组。
 *
 * @param path - 待枚举的目录路径。
 * @returns 子项名称数组。
 */
async function childDirectories(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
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
