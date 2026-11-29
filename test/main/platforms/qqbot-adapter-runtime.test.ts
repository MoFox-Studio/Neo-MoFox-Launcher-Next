import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import type { InstallContext } from '../../../src/shared/domain/bot-platform';

/**
 * 覆盖 QQ Bot 适配器平台的安装与配置阶段：
 * 安装下载 `.mfp` 插件包并返回来源元数据；配置把插件包移入 MoFox 的
 * plugins 目录、写入凭据配置并停用 OneBot 适配器。
 */
const githubHelpers = vi.hoisted(() => ({
  downloadReleaseAsset: vi.fn(),
  fetchReleases: vi.fn(),
  githubRepoFromUrl: (url: string) => {
    if (!url.startsWith('https://github.com/')) {
      throw new Error('GitHub 仓库地址必须是 https://github.com/owner/repo 形式');
    }
    const segments = url.slice('https://github.com/'.length).split('/').filter(Boolean);
    return `${segments[0]}/${segments[1]}`;
  },
}));

vi.mock('../../../src/main/utils/git/github', () => githubHelpers);

import { QqbotAdapterPlatform } from '../../../src/main/platforms/qqbot-adapter/runtime';
import { NapCatPlatform } from '../../../src/main/platforms/napcat/runtime';
import { SnowLumaPlatform } from '../../../src/main/platforms/snowluma/runtime';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  githubHelpers.downloadReleaseAsset.mockReset();
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('QqbotAdapterPlatform.install', () => {
  it('下载 .mfp 插件包并记录来源元数据', async () => {
    const root = await createTempRoot();
    const workDir = join(root, 'work');
    const targetDir = join(root, 'platform');
    await mkdir(workDir, { recursive: true });
    githubHelpers.downloadReleaseAsset.mockImplementation(async ({ destination }) => {
      await writeFile(destination, 'mfp-bytes');
      return { assetName: 'qqbot_adapter-1.7.1.mfp', version: 'v1.7.1' };
    });

    const result = await new QqbotAdapterPlatform().install(createContext(workDir, targetDir));

    expect(githubHelpers.downloadReleaseAsset).toHaveBeenCalledWith(
      expect.objectContaining({ repository: 'qingfeng66640/qqbot_adapter' }),
    );
    expect(result.version).toBe('v1.7.1');
    expect(result.installPath).toBe(targetDir);
    expect(result.metadata).toMatchObject({
      github: 'https://github.com/qingfeng66640/qqbot_adapter',
      platformName: 'QQ Bot 适配器',
    });
    expect(result.details).toEqual({ assetName: 'qqbot_adapter-1.7.1.mfp' });
    // 插件包保留资产原名暂存在平台目录，等待 configure 阶段移入 plugins 目录。
    expect(await readdir(targetDir)).toEqual(['qqbot_adapter-1.7.1.mfp']);
  });

  it('按安装参数覆盖仓库地址与资产正则', async () => {
    const root = await createTempRoot();
    const workDir = join(root, 'work');
    await mkdir(workDir, { recursive: true });
    githubHelpers.downloadReleaseAsset.mockImplementation(async ({ destination }) => {
      await writeFile(destination, 'mfp-bytes');
      return { assetName: 'qqbot_adapter-1.0.0.mfp', version: 'v1.0.0' };
    });

    await new QqbotAdapterPlatform().install(
      createContext(workDir, join(root, 'platform'), {
        github: 'https://github.com/mirror/qqbot_adapter',
        assetPattern: '^qqbot_adapter-1\\.0\\.0\\.mfp$',
      }),
    );

    expect(githubHelpers.downloadReleaseAsset).toHaveBeenCalledWith(
      expect.objectContaining({ repository: 'mirror/qqbot_adapter' }),
    );
  });
});

describe('QqbotAdapterPlatform.configure', () => {
  it('把插件包移入 plugins 目录，写入凭据配置并停用 OneBot 适配器', async () => {
    const root = await createTempRoot();
    const platformDir = join(root, 'platform');
    const mofoxConfigDir = join(root, 'mofox', 'config');
    await mkdir(join(platformDir), { recursive: true });
    await writeFile(join(platformDir, 'qqbot_adapter-1.7.1.mfp'), 'mfp-bytes');
    await mkdir(join(mofoxConfigDir, 'plugins', 'onebot_adapter'), { recursive: true });
    await writeFile(
      join(mofoxConfigDir, 'plugins', 'onebot_adapter', 'config.toml'),
      '[plugin]\nenabled = true\n\n[onebot_server]\nport = 8095\n',
    );

    await new QqbotAdapterPlatform().configure('inst-1', platformDir, {
      wsPort: 8095,
      botQQ: '12345678901',
      botNickname: '小龙虾',
      mofoxConfigDir,
      params: {
        app_id: ' 111222333 ',
        app_secret: 'secret-value',
        env: 'production',
        intents: '33554432',
      },
    });

    // 插件包进入 Bot 根目录的 plugins/，保持资产原名。
    expect(await readdir(join(root, 'mofox', 'plugins'))).toEqual(['qqbot_adapter-1.7.1.mfp']);

    const config = parseToml(
      await readFile(join(mofoxConfigDir, 'plugins', 'qqbot_adapter', 'config.toml'), 'utf8'),
    ) as any;
    expect(config.plugin.enabled).toBe(true);
    expect(config.bot).toEqual({
      app_id: '111222333',
      app_secret: 'secret-value',
      bot_name: '小龙虾',
    });
    expect(config.connection).toEqual({
      env: 'production',
      intents: 33554432,
      shard_count: 1,
    });
    expect(config.features).toEqual({
      enable_group_message: true,
      enable_c2c_message: true,
      markdown_support: false,
      media_upload_mode: 'chunked',
      streaming: false,
    });
    expect(config.http).toEqual({ http2: true });

    // 插件直连 QQ 官方平台，OneBot 适配器被停用且其他字段保留。
    const onebot = parseToml(
      await readFile(join(mofoxConfigDir, 'plugins', 'onebot_adapter', 'config.toml'), 'utf8'),
    ) as any;
    expect(onebot.plugin.enabled).toBe(false);
    expect(onebot.onebot_server.port).toBe(8095);
  });

  it('bot_name 缺省时回退向导昵称，intents 非法时回退默认掩码，env 缺省为沙箱', async () => {
    const root = await createTempRoot();
    const platformDir = join(root, 'platform');
    const mofoxConfigDir = join(root, 'mofox', 'config');
    await mkdir(platformDir, { recursive: true });
    await writeFile(join(platformDir, 'qqbot_adapter-1.7.1.mfp'), 'mfp-bytes');

    await new QqbotAdapterPlatform().configure('inst-1', platformDir, {
      wsPort: 8095,
      botQQ: '12345678901',
      botNickname: '小龙虾',
      mofoxConfigDir,
      params: { app_id: '111222333', app_secret: 'secret-value', intents: 'not-a-number' },
    });

    const config = parseToml(
      await readFile(join(mofoxConfigDir, 'plugins', 'qqbot_adapter', 'config.toml'), 'utf8'),
    ) as any;
    expect(config.bot.bot_name).toBe('小龙虾');
    expect(config.connection).toMatchObject({ env: 'sandbox', intents: 33554432 });
  });

  it('缺少 AppID 或 AppSecret 时抛出业务错误且不写任何文件', async () => {
    const root = await createTempRoot();
    const platformDir = join(root, 'platform');
    const mofoxConfigDir = join(root, 'mofox', 'config');
    await mkdir(platformDir, { recursive: true });
    await writeFile(join(platformDir, 'qqbot_adapter-1.7.1.mfp'), 'mfp-bytes');

    await expect(
      new QqbotAdapterPlatform().configure('inst-1', platformDir, {
        wsPort: 8095,
        botQQ: '12345678901',
        botNickname: '小龙虾',
        mofoxConfigDir,
        params: { app_id: '111222333' },
      }),
    ).rejects.toThrow(/AppSecret/);
    await expect(readdir(join(mofoxConfigDir, 'plugins'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('平台目录中没有插件包时抛出 NOT_FOUND', async () => {
    const root = await createTempRoot();
    const platformDir = join(root, 'platform');
    const mofoxConfigDir = join(root, 'mofox', 'config');
    await mkdir(platformDir, { recursive: true });

    await expect(
      new QqbotAdapterPlatform().configure('inst-1', platformDir, {
        wsPort: 8095,
        botQQ: '12345678901',
        botNickname: '小龙虾',
        mofoxConfigDir,
        params: { app_id: '111222333', app_secret: 'secret-value' },
      }),
    ).rejects.toThrow(/插件包/);
  });

  it('启动命令入口始终抛出说明性 NOT_FOUND（插件随 MoFox 本体加载）', async () => {
    await expect(new QqbotAdapterPlatform().getStartCommand('/any/path')).rejects.toThrow(
      /无需单独启动进程/,
    );
  });

  it('以 runsOwnProcess = false 声明插件型适配器，协议端平台保持默认 true', () => {
    expect(new QqbotAdapterPlatform().runsOwnProcess).toBe(false);
    expect(new NapCatPlatform().runsOwnProcess).toBe(true);
    expect(new SnowLumaPlatform().runsOwnProcess).toBe(true);
  });
});

async function createTempRoot(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'mofox-qqbot-adapter-'));
  temporaryDirectories.push(path);
  return path;
}

function createContext(
  workDir: string,
  targetDir: string,
  params: Record<string, string> = {},
): InstallContext {
  return {
    instanceId: 'inst-1',
    version: 'latest',
    workDir,
    targetDir,
    mirrors: [],
    params,
  };
}
