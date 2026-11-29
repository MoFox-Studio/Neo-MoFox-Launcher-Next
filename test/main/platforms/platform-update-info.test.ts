import { beforeEach, describe, expect, it, vi } from 'vitest';

const githubHelpers = vi.hoisted(() => ({
  fetchReleases: vi.fn(),
  // 与真实实现同语义的最简 owner/repo 解析，供平台 getUpdateInfo 复用。
  githubRepoFromUrl: (url: string) => {
    if (!url.startsWith('https://github.com/')) {
      throw new Error('GitHub 仓库地址必须是 https://github.com/owner/repo 形式');
    }
    const segments = url
      .slice('https://github.com/'.length)
      .split('/')
      .filter(Boolean);
    if (segments.length < 2) throw new Error('GitHub 仓库地址必须包含 owner 与 repo 两段路径');
    return `${segments[0]}/${segments[1]}`;
  },
}));

vi.mock('../../../src/main/utils/git/github', () => githubHelpers);

import { NapCatPlatform } from '../../../src/main/platforms/napcat/runtime';
import { QqbotAdapterPlatform } from '../../../src/main/platforms/qqbot-adapter/runtime';
import { SnowLumaPlatform } from '../../../src/main/platforms/snowluma/runtime';

/**
 * 覆盖各平台自行实现的版本信息查询：平台用实例元数据中的 GitHub 地址获取
 * Release，元数据缺失 GitHub 地址时回退到平台默认元数据声明的仓库。
 */
describe('平台版本信息查询（getUpdateInfo）', () => {
  beforeEach(() => {
    githubHelpers.fetchReleases.mockReset();
    githubHelpers.fetchReleases.mockResolvedValue([]);
  });

  it('NapCat 从实例元数据记录的 fork 仓库地址获取 Release', async () => {
    githubHelpers.fetchReleases.mockResolvedValue([{ tag_name: 'v4.3.0' }]);
    const releases = await new NapCatPlatform().getUpdateInfo({
      metadata: { github: 'https://github.com/fork/napcat' },
      mirrors: [],
    });
    expect(githubHelpers.fetchReleases).toHaveBeenCalledWith([], 'fork/napcat');
    expect(releases).toEqual([{ tag_name: 'v4.3.0' }]);
  });

  it('SnowLuma 从实例元数据记录的 fork 仓库地址获取 Release', async () => {
    await new SnowLumaPlatform().getUpdateInfo({
      metadata: { github: 'https://github.com/fork/snowluma' },
      mirrors: [],
    });
    expect(githubHelpers.fetchReleases).toHaveBeenCalledWith([], 'fork/snowluma');
  });

  it('实例元数据缺失 github 键时回退到平台默认元数据声明的仓库', async () => {
    const napcat = new NapCatPlatform();
    const snowluma = new SnowLumaPlatform();

    // 元数据为 null（手动导入等场景）与缺少键都应回退。
    await napcat.getUpdateInfo({ metadata: null, mirrors: [] });
    expect(githubHelpers.fetchReleases).toHaveBeenCalledWith([], 'NapNeko/NapCatQQ');
    await napcat.getUpdateInfo({ metadata: {}, mirrors: [] });
    expect(githubHelpers.fetchReleases).toHaveBeenLastCalledWith([], 'NapNeko/NapCatQQ');

    await snowluma.getUpdateInfo({ metadata: null, mirrors: [] });
    expect(githubHelpers.fetchReleases).toHaveBeenLastCalledWith([], 'SnowLuma/SnowLuma');
  });

  it('把镜像源列表透传给 Release 查询', async () => {
    const mirrors = [
      { id: 'gh-proxy', type: 'github' as const, name: 'Proxy', baseUrl: 'https://gh-proxy.test' },
    ];
    await new SnowLumaPlatform().getUpdateInfo({ metadata: null, mirrors });
    expect(githubHelpers.fetchReleases).toHaveBeenCalledWith(mirrors, 'SnowLuma/SnowLuma');
  });

  it('实例元数据中的地址无效时抛出业务错误且不发请求', async () => {
    await expect(
      new NapCatPlatform().getUpdateInfo({
        metadata: { github: 'https://example.com/a/b' },
        mirrors: [],
      }),
    ).rejects.toThrow(/github\.com/);
    expect(githubHelpers.fetchReleases).not.toHaveBeenCalled();
  });

  it('QQ Bot 适配器从实例元数据记录的仓库地址获取 Release，缺失时回退默认仓库', async () => {
    const qqbot = new QqbotAdapterPlatform();

    githubHelpers.fetchReleases.mockResolvedValue([{ tag_name: 'v1.7.1' }]);
    const releases = await qqbot.getUpdateInfo({
      metadata: { github: 'https://github.com/mirror/qqbot_adapter' },
      mirrors: [],
    });
    expect(githubHelpers.fetchReleases).toHaveBeenCalledWith([], 'mirror/qqbot_adapter');
    expect(releases).toEqual([{ tag_name: 'v1.7.1' }]);

    await qqbot.getUpdateInfo({ metadata: null, mirrors: [] });
    expect(githubHelpers.fetchReleases).toHaveBeenLastCalledWith([], 'qingfeng66640/qqbot_adapter');
    await qqbot.getUpdateInfo({ metadata: {}, mirrors: [] });
    expect(githubHelpers.fetchReleases).toHaveBeenLastCalledWith([], 'qingfeng66640/qqbot_adapter');
  });
});
