import { describe, expect, it, vi } from 'vitest';
import { PlatformMetadataService } from '../../../src/main/services/platform-metadata-service';
import type { BotPlatform } from '../../../src/shared/domain/bot-platform';

// 当前宿主平台与架构，用于构造与运行环境匹配的平台元数据。
const CURRENT_PLATFORM = process.platform as 'win32' | 'linux' | 'darwin';
const CURRENT_ARCH = process.arch as 'x64' | 'arm64';

function createFakePlatform(
  id: string,
  supportedPlatforms: Array<'win32' | 'linux' | 'darwin'>,
  supportedArch: Array<'x64' | 'arm64'>,
): BotPlatform {
  return {
    id,
    name: id,
    description: `${id} 平台描述`,
    supportedPlatforms,
    supportedArch,
    installParams: [],
    async isAvailable() {
      return { available: true, requirements: [] };
    },
    async install() {
      throw new Error('unused');
    },
    async configure() {},
    async getLatestVersion() {
      return '1.0.0';
    },
    async update() {
      throw new Error('unused');
    },
    async getStartCommand() {
      throw new Error('unused');
    },
  };
}

describe('PlatformMetadataService', () => {
  it('仅返回与当前系统匹配的平台，并原样保留平台描述', () => {
    const registry = {
      list: vi.fn(() => [
        createFakePlatform('napcat', [CURRENT_PLATFORM], [CURRENT_ARCH]),
        createFakePlatform('snowluma', [CURRENT_PLATFORM], [CURRENT_ARCH]),
      ]),
    };

    const service = new PlatformMetadataService(registry as never);
    const result = service.list();

    expect(result.map((p) => p.id)).toEqual(expect.arrayContaining(['napcat', 'snowluma']));
    expect(result.find((p) => p.id === 'snowluma')?.description).toBe('snowluma 平台描述');
    expect(result.find((p) => p.id === 'napcat')?.description).toBe('napcat 平台描述');
  });

  it('排除了与当前系统不兼容的平台', () => {
    const incompatiblePlatform = CURRENT_PLATFORM === 'win32' ? 'linux' : 'win32';
    const registry = {
      list: vi.fn(() => [
        createFakePlatform('napcat', [CURRENT_PLATFORM], [CURRENT_ARCH]),
        createFakePlatform('snowluma', [incompatiblePlatform], [CURRENT_ARCH]),
      ]),
    };

    const service = new PlatformMetadataService(registry as never);
    const result = service.list();

    expect(result.some((p) => p.id === 'napcat')).toBe(true);
    expect(result.some((p) => p.id === 'snowluma')).toBe(false);
  });

  it('无注册表时回退到静态平台列表，并保留推荐描述', () => {
    const service = new PlatformMetadataService();
    const result = service.list();
    expect(result.length).toBeGreaterThan(0);
    expect(result.some((p) => p.description.includes('推荐'))).toBe(true);
  });

  it('透传平台声明的安装参数且返回值与内部状态隔离', () => {
    const platform = createFakePlatform('snowluma', [CURRENT_PLATFORM], [CURRENT_ARCH]);
    platform.installParams = [
      {
        kind: 'text',
        key: 'github',
        label: 'GitHub 仓库地址',
        placeholder: 'https://github.com/SnowLuma/SnowLuma',
        format: 'github-url',
        description: '留空使用内置默认仓库。',
      },
    ];
    const registry = { list: vi.fn(() => [platform]) };

    const service = new PlatformMetadataService(registry as never);
    const result = service.list();

    expect(result[0].installParams).toEqual(platform.installParams);
    // 返回值是深拷贝：外部修改不应污染平台声明的原始定义。
    result[0].installParams[0].label = '篡改';
    expect(platform.installParams[0].label).toBe('GitHub 仓库地址');
  });
});
