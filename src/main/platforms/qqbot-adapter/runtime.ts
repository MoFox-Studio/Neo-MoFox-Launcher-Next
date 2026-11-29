import { copyFile, mkdir, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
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
  downloadReleaseAsset,
  fetchReleases,
  findReleaseAssets,
  githubRepoFromUrl,
} from '../../utils/git/github';
import { ensureSection, readTomlFile, writeTomlFile } from '../../utils/toml-file';
import { disableOnebotAdapter } from '../onebot-adapter';

// QQ Bot 适配器平台：接入 QQ 官方机器人（小龙虾 Bot）的社区插件 qqbot_adapter。
// 插件以 `.mfp` 包形式随 MoFox 本体加载，不需要 NapCat / OneBot 等协议端，
// 也没有独立子进程，因此本平台只负责下载插件包与写入插件配置。

/** qqbot_adapter 社区插件的发行仓库；`.mfp` 插件包作为发行版资产发布。 */
const OFFICIAL_GITHUB_URL = 'https://github.com/qingfeng66640/qqbot_adapter';

/** `.mfp` 插件包的资产名正则；与默认元数据中的 `assetPattern` 保持一致。 */
const RELEASE_ASSET_PATTERN = '^qqbot_adapter-.+\\.mfp$';

/** 默认接收普通群聊 @ 消息和 C2C 私聊消息的事件掩码；与插件文档保持一致。 */
const DEFAULT_INTENTS = 33554432;

// QQ Bot 适配器平台：下载 qqbot_adapter 插件包并写入凭据配置。
export class QqbotAdapterPlatform extends BaseBotPlatform {
  readonly id = 'qqbot-adapter';
  readonly name = 'QQ Bot 适配器';
  readonly description =
    'QQ 官方机器人接入的社区插件 qqbot_adapter，随 MoFox 本体加载，无需协议端，跨平台。';
  readonly supportedPlatforms = ['win32', 'linux', 'darwin'] as Array<'win32' | 'linux' | 'darwin'>;
  readonly supportedArch = ['x64', 'arm64'] as Array<'x64' | 'arm64'>;
  // 插件型适配器：随 MoFox 本体加载，没有独立子进程，运行服务不会解析启动入口。
  readonly runsOwnProcess = false;
  readonly installParams: PlatformInstallParam[] = [
    {
      kind: 'hint',
      level: 'info',
      text: 'qqbot_adapter 直连 QQ 官方机器人开放平台，需要在 q.qq.com 创建机器人并取得 AppID 与 AppSecret（两者必须属于同一个机器人应用）。安装时会停用 OneBot 适配器，避免两套 QQ 接入产生路由冲突。',
    },
    {
      kind: 'text',
      key: 'app_id',
      label: 'AppID',
      required: true,
      description: 'QQ 开放平台「其他机器人服务 → 查看手动连接参数」中的机器人应用 ID。',
    },
    {
      kind: 'text',
      key: 'app_secret',
      label: 'AppSecret',
      required: true,
      description:
        '与 AppID 同属一个机器人应用的应用密钥；AppSecret 不支持明文保存，请提前妥善备份。',
    },
    {
      kind: 'text',
      key: 'bot_name',
      label: '机器人名称',
      description: '写入插件配置便于在日志中识别；留空时使用向导中的机器人昵称。',
    },
    {
      kind: 'select',
      key: 'env',
      label: '运行环境',
      defaultValue: 'sandbox',
      options: [
        { value: 'sandbox', label: '沙箱环境（首次测试推荐）' },
        { value: 'production', label: '正式环境（需配置服务器 IP 白名单）' },
      ],
    },
    {
      kind: 'number',
      key: 'intents',
      label: '事件掩码（intents）',
      defaultValue: String(DEFAULT_INTENTS),
      min: 0,
      description:
        '默认接收普通群聊 @ 消息和 C2C 私聊消息；额外事件需先在 QQ 开放平台开通权限，不要填写未经授权的掩码。',
    },
    {
      kind: 'hint',
      level: 'warning',
      text: 'AppSecret 是机器人凭据，请勿提交到公开仓库或写进截图、日志；如已泄露应立即在 QQ 开放平台重置并更新配置。',
    },
    {
      kind: 'text',
      key: 'github',
      label: 'GitHub 仓库地址',
      placeholder: OFFICIAL_GITHUB_URL,
      format: 'github-url',
      description: '留空使用内置默认仓库；社区插件更新失效时可填入可用的镜像仓库地址。',
    },
    {
      kind: 'text',
      key: 'assetPattern',
      label: '发行资产名正则',
      placeholder: RELEASE_ASSET_PATTERN,
      format: 'regex',
      description: '按资产文件名匹配 `.mfp` 插件包；留空使用内置正则。',
    },
  ];
  readonly defaultMetadata: Record<string, string> = {
    github: OFFICIAL_GITHUB_URL,
    assetPattern: RELEASE_ASSET_PATTERN,
    platformName: 'QQ Bot 适配器',
  };

  /** 构造 QQ Bot 适配器平台实例并固定版本号。 */
  constructor() {
    super('1.7.1');
  }

  /**
   * 查询 qqbot_adapter 的版本信息：按实例元数据中记录的仓库地址获取 Release 列表。
   *
   * 地址取自实例元数据（安装时写入的默认/镜像仓库地址），缺失时回退平台默认元数据；
   * 两者均未提供有效地址时抛出干净的业务错误而非运行时异常。
   *
   * @param query - 查询输入：实例平台元数据与可用镜像源。
   * @returns 仓库的全部 Release 列表。
   * @throws {MofoxError} 仓库地址无效时抛出 `INVALID_ARGUMENT`。
   */
  override async getUpdateInfo(query: PlatformUpdateQuery): Promise<GithubRelease[]> {
    const githubUrl = query.metadata?.['github']?.trim() || this.defaultMetadata['github'];
    if (!githubUrl) {
      throw new MofoxError('INVALID_ARGUMENT', 'QQ Bot 适配器未配置发行仓库地址');
    }
    const repository = githubRepoFromUrl(githubUrl);
    return fetchReleases(query.mirrors, repository);
  }

  /**
   * 通过 GitHub Release 下载 qqbot_adapter 的 `.mfp` 插件包。
   *
   * 插件包不是压缩档案，不做解压，保留资产原名存放在平台安装目录；
   * `configure` 阶段再把它移入 MoFox 的 `plugins/` 目录。
   * 仓库地址与资产正则可由用户安装参数覆盖，缺省时使用默认元数据；
   * 安装器显式决定写入实例数据的元数据，并记录本次实际使用的来源，供后续更新复用。
   *
   * @param context - 安装上下文；`version` 非 `latest` 时按 tag 拉取指定发行版。
   * @returns 包含版本号、安装路径、实例元数据与安装期数据的安装结果。
   */
  override async install(context: InstallContext): Promise<InstallResult> {
    const { githubUrl, repository, assetPattern } = this.resolveInstallSource(
      context,
      OFFICIAL_GITHUB_URL,
      RELEASE_ASSET_PATTERN,
    );
    await mkdir(context.targetDir, { recursive: true });
    const temp = join(context.workDir, '.qqbot-adapter-download.mfp');
    const { assetName, version } = await downloadReleaseAsset({
      mirrors: context.mirrors,
      repository,
      version: context.version === 'latest' ? undefined : context.version,
      selectAsset: (release) => findReleaseAssets(release.assets, assetPattern)[0],
      destination: temp,
      signal: context.signal,
    });
    // 插件包在 configure 阶段按原名复制进 MoFox 的 plugins 目录，先在平台目录暂存。
    await rename(temp, join(context.targetDir, assetName));
    // 安装器显式决定持久化到实例数据的元数据；启动器只原样复制，不代写。
    return {
      version,
      installPath: context.targetDir,
      metadata: { github: githubUrl, assetPattern, platformName: this.name },
      details: { assetName },
    };
  }

  /**
   * 安装 qqbot_adapter 插件包并写入凭据与连接配置。
   *
   * 插件随 MoFox 本体加载：`.mfp` 包从平台安装目录移入 MoFox 根目录的
   * `plugins/`，凭据与运行环境写入 `config/plugins/qqbot_adapter/config.toml`
   * （增量写入，保留插件自动生成的其他字段）。插件直连 QQ 官方平台，不经过
   * OneBot 适配器；为避免两套 QQ 接入的路由冲突，同时停用 onebot_adapter。
   *
   * @param _instanceId - 当前实例 ID（保留，当前版本未使用）。
   * @param platformPath - 平台安装根目录，内存放安装阶段下载的 `.mfp` 包。
   * @param options - MoFox config 目录、向导账号信息与用户填写的安装参数。
   * @throws {MofoxError} 缺少 AppID/AppSecret 或插件包缺失时抛出。
   */
  override async configure(
    _instanceId: string,
    platformPath: string,
    options: PlatformConfigureInput,
  ): Promise<void> {
    const params = options.params ?? {};
    const appId = params['app_id']?.trim();
    const appSecret = params['app_secret']?.trim();
    if (!appId || !appSecret) {
      throw new MofoxError(
        'INVALID_ARGUMENT',
        '缺少 AppID 或 AppSecret，无法写入 qqbot_adapter 配置',
      );
    }
    const botName = params['bot_name']?.trim() || options.botNickname.trim() || appId;
    const env = params['env'] === 'production' ? 'production' : 'sandbox';
    const intents = Number.parseInt(params['intents'] ?? '', 10);

    // `.mfp` 插件包必须位于 Bot 根目录的 plugins/（不是 config/plugins/）。
    const packages = (await readdir(platformPath)).filter((name) =>
      name.toLowerCase().endsWith('.mfp'),
    );
    if (packages.length === 0) {
      throw new MofoxError('NOT_FOUND', `平台目录中没有 qqbot_adapter 插件包: ${platformPath}`);
    }
    const pluginsDir = join(options.mofoxConfigDir, '..', 'plugins');
    await mkdir(pluginsDir, { recursive: true });
    await copyFile(join(platformPath, packages[0]), join(pluginsDir, packages[0]));

    const path = join(options.mofoxConfigDir, 'plugins', 'qqbot_adapter', 'config.toml');
    const data = await readTomlFile(path);
    const plugin = ensureSection(data, 'plugin');
    plugin.enabled = true;
    const bot = ensureSection(data, 'bot');
    bot.app_id = appId;
    bot.app_secret = appSecret;
    bot.bot_name = botName;
    const connection = ensureSection(data, 'connection');
    connection.env = env;
    connection.intents = Number.isFinite(intents) && intents > 0 ? intents : DEFAULT_INTENTS;
    connection.shard_count = 1;
    const features = ensureSection(data, 'features');
    features.enable_group_message = true;
    features.enable_c2c_message = true;
    features.markdown_support = false;
    features.media_upload_mode = 'chunked';
    features.streaming = false;
    const http = ensureSection(data, 'http');
    http.http2 = true;
    await writeTomlFile(path, data);

    // 插件直连 QQ 官方平台；停用 OneBot 适配器避免同一条消息被两套接入重复路由。
    await disableOnebotAdapter(options.mofoxConfigDir);
  }

  /**
   * qqbot_adapter 没有独立子进程：平台以 `runsOwnProcess = false` 声明插件型
   * 适配器，运行服务不会调用本方法。契约仍要求实现，这里保留防御性抛错，
   * 避免未来误把本平台当协议端拉起。
   *
   * @param _platformPath - 平台安装根目录（未使用）。
   * @param _instanceId - 当前实例 ID（未使用）。
   * @throws {MofoxError} 始终抛出 `NOT_FOUND` 并说明原因。
   */
  async getStartCommand(_platformPath: string, _instanceId = ''): Promise<StartCommand> {
    throw new MofoxError(
      'NOT_FOUND',
      'qqbot_adapter 是插件型适配器，随 MoFox 本体加载，无需单独启动进程',
    );
  }
}
