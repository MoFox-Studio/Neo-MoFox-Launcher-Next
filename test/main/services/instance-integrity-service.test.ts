import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Instance, UpdateInstancePatch } from '../../../src/shared/domain/instance';
import type { BotPlatform } from '../../../src/shared/domain/bot-platform';
import { InstanceIntegrityService } from '../../../src/main/services/instance-integrity-service';

/** 覆盖主程序目录缺失、平台入口不可解析、更新中断恢复与健康状态持久化的启动检查。 */
const temporaryDirectories: string[] = [];

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(process.cwd(), '.test-integrity-'));
  temporaryDirectories.push(directory);
  return directory;
}

/** 构造带 main.py 的 MoFox 目录。 */
async function createMofoxDirectory(root: string, name = 'mofox'): Promise<string> {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'main.py'), 'print("hello")');
  return directory;
}

/** 构造可被平台启动入口探测的目录。 */
async function createPlatformDirectory(root: string, name: string): Promise<string> {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'index.mjs'), 'export {}');
  return directory;
}

function createFakePlatform(id: string, name: string): BotPlatform {
  return {
    id,
    name,
    description: `${name} 平台`,
    repository: 'example/test',
    supportedPlatforms: ['linux', 'win32'],
    supportedArch: ['x64'],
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
    async getStartCommand(platformPath: string) {
      const entry = join(platformPath, 'index.mjs');
      try {
        await access(entry);
      } catch {
        throw new Error(`missing ${entry}`);
      }
      return { command: 'node', args: [entry], cwd: platformPath };
    },
  };
}

function createPlatformResolver(platforms: BotPlatform[] = []): {
  get(platformId: string): BotPlatform;
} {
  return {
    get(platformId: string): BotPlatform {
      const platform = platforms.find((candidate) => candidate.id === platformId);
      if (!platform) throw new Error(`unknown platform ${platformId}`);
      return platform;
    },
  };
}

function createService(
  instances: Instance[],
  platforms: BotPlatform[] = [],
): InstanceIntegrityService & { instances: Instance[] } {
  const list = async () => instances.map((instance) => ({ ...instance }));
  const update = vi.fn(async (instanceId: string, patch: UpdateInstancePatch) => {
    const target = instances.find((instance) => instance.id === instanceId);
    if (!target) throw new Error(`unknown instance ${instanceId}`);
    Object.assign(target, patch);
    return { ...target };
  });
  const service = new InstanceIntegrityService({ list, update }, createPlatformResolver(platforms));
  return Object.assign(service, { instances });
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('InstanceIntegrityService', () => {
  it('returns no issues when every instance is complete', async () => {
    const root = await createTemporaryDirectory();
    const mofox = await createMofoxDirectory(root);
    const platform = await createPlatformDirectory(root, 'platform');
    const instance: Instance = createInstance({
      mofoxInstallDir: mofox,
      platform: { id: 'test', installDir: platform, version: '1' },
    });

    await expect(
      createService([instance], [createFakePlatform('test', 'Test')]).check(),
    ).resolves.toEqual({ broken: [], interrupted: [] });
  });

  it('flags a missing main.py in the MoFox directory and persists broken', async () => {
    const root = await createTemporaryDirectory();
    const mofox = await createMofoxDirectory(root);
    const instance: Instance = createInstance({ mofoxInstallDir: mofox });
    await rm(join(mofox, 'main.py'));

    const service = createService([instance]);
    await expect(service.check()).resolves.toEqual({
      broken: [{ instanceId: 'one', name: 'One', problems: ['mofox'] }],
      interrupted: [],
    });
    expect(instance.health).toBe('broken');
  });

  it('flags a missing MoFox directory', async () => {
    const root = await createTemporaryDirectory();
    const instance: Instance = createInstance({ mofoxInstallDir: join(root, 'missing') });

    await expect(createService([instance]).check()).resolves.toEqual({
      broken: [{ instanceId: 'one', name: 'One', problems: ['mofox'] }],
      interrupted: [],
    });
  });

  it('flags a configured platform whose entry cannot be resolved', async () => {
    const root = await createTemporaryDirectory();
    const mofox = await createMofoxDirectory(root);
    const emptyPlatform = join(root, 'empty-platform');
    await mkdir(emptyPlatform);
    const instance: Instance = createInstance({
      mofoxInstallDir: mofox,
      platform: { id: 'test', installDir: emptyPlatform, version: '1' },
    });

    await expect(
      createService([instance], [createFakePlatform('test', 'Test')]).check(),
    ).resolves.toEqual({
      broken: [{ instanceId: 'one', name: 'One', problems: ['platform'] }],
      interrupted: [],
    });
  });

  it('does not flag an instance without a configured platform', async () => {
    const root = await createTemporaryDirectory();
    const mofox = await createMofoxDirectory(root);
    const instance: Instance = createInstance({ mofoxInstallDir: mofox });

    await expect(createService([instance]).check()).resolves.toEqual({
      broken: [],
      interrupted: [],
    });
  });

  it('does not flag an instance without a MoFox directory configured', async () => {
    // 安装向导只装平台适配器时主程序目录可留空，由后续流程回填。
    const root = await createTemporaryDirectory();
    const platform = await createPlatformDirectory(root, 'platform');
    const instance: Instance = createInstance({
      mofoxInstallDir: '',
      platform: { id: 'test', installDir: platform, version: '1' },
    });

    await expect(
      createService([instance], [createFakePlatform('test', 'Test')]).check(),
    ).resolves.toEqual({ broken: [], interrupted: [] });
  });

  it('collects issues across multiple instances', async () => {
    const root = await createTemporaryDirectory();
    const complete = createInstance({
      id: 'complete',
      name: 'Complete',
      mofoxInstallDir: await createMofoxDirectory(root, 'complete-mofox'),
    });
    const broken = createInstance({
      id: 'broken',
      name: 'Broken',
      mofoxInstallDir: join(root, 'broken-missing'),
    });

    await expect(createService([complete, broken]).check()).resolves.toEqual({
      broken: [{ instanceId: 'broken', name: 'Broken', problems: ['mofox'] }],
      interrupted: [],
    });
  });

  it('restores a previously broken instance back to healthy when files are intact', async () => {
    const root = await createTemporaryDirectory();
    const mofox = await createMofoxDirectory(root);
    const instance: Instance = createInstance({ mofoxInstallDir: mofox, health: 'broken' });

    const service = createService([instance]);
    await expect(service.check()).resolves.toEqual({ broken: [], interrupted: [] });
    expect(instance.health).toBe('healthy');
  });

  it('reports an updating instance as interrupted with a recoverable backup', async () => {
    const root = await createTemporaryDirectory();
    const mofox = await createMofoxDirectory(root);
    const platformDir = join(root, 'platform');
    const backup = join(root, '.update-cache-stale', 'existing', 'config');
    await mkdir(backup, { recursive: true });
    await writeFile(join(backup, 'onebot.json'), '{"recovered":true}');
    const instance: Instance = createInstance({
      mofoxInstallDir: mofox,
      platform: { id: 'test', installDir: platformDir, version: '1' },
      health: 'updating',
    });

    const service = createService([instance], [createFakePlatform('test', 'Test')]);
    await expect(service.check()).resolves.toEqual({
      broken: [],
      interrupted: [{ instanceId: 'one', name: 'One', recoverable: true }],
    });
    // 更新中断标记保持到用户处理。
    expect(instance.health).toBe('updating');
  });

  it('reports an updating instance without backup as non-recoverable', async () => {
    const root = await createTemporaryDirectory();
    const mofox = await createMofoxDirectory(root);
    const platformDir = await createPlatformDirectory(root, 'platform');
    const instance: Instance = createInstance({
      mofoxInstallDir: mofox,
      platform: { id: 'test', installDir: platformDir, version: '1' },
      health: 'updating',
    });

    await expect(
      createService([instance], [createFakePlatform('test', 'Test')]).check(),
    ).resolves.toEqual({
      broken: [],
      interrupted: [{ instanceId: 'one', name: 'One', recoverable: false }],
    });
  });

  it('recoverInterrupted restores the backup and marks the instance healthy', async () => {
    const root = await createTemporaryDirectory();
    const mofox = await createMofoxDirectory(root);
    const platformDir = join(root, 'platform');
    const backup = join(root, '.update-cache-stale', 'existing');
    await mkdir(join(backup, 'config'), { recursive: true });
    await writeFile(join(backup, 'config', 'onebot.json'), '{"recovered":true}');
    await writeFile(join(backup, 'index.mjs'), 'export {}');
    const instance: Instance = createInstance({
      mofoxInstallDir: mofox,
      platform: { id: 'test', installDir: platformDir, version: '1' },
      health: 'updating',
    });

    const service = createService([instance], [createFakePlatform('test', 'Test')]);
    const updated = await service.recoverInterrupted('one');

    expect(updated.health).toBe('healthy');
    expect(await readFile(join(platformDir, 'config', 'onebot.json'), 'utf8')).toBe(
      '{"recovered":true}',
    );
    const leftovers = (await readdir(root)).filter((name) => name.startsWith('.update-cache-'));
    expect(leftovers).toEqual([]);
  });

  it('dismissInterrupted cleans cache and marks a missing platform as broken', async () => {
    const root = await createTemporaryDirectory();
    const mofox = await createMofoxDirectory(root);
    const platformDir = join(root, 'platform');
    const cache = join(root, '.update-cache-stale');
    await mkdir(join(cache, 'existing'), { recursive: true });
    const instance: Instance = createInstance({
      mofoxInstallDir: mofox,
      platform: { id: 'test', installDir: platformDir, version: '1' },
      health: 'updating',
    });

    const service = createService([instance], [createFakePlatform('test', 'Test')]);
    const updated = await service.dismissInterrupted('one');

    expect(updated.health).toBe('broken');
    const leftovers = (await readdir(root)).filter((name) => name.startsWith('.update-cache-'));
    expect(leftovers).toEqual([]);
  });

  it('refreshHealth restores healthy after the path is repaired', async () => {
    const root = await createTemporaryDirectory();
    const mofox = await createMofoxDirectory(root);
    const instance: Instance = createInstance({ mofoxInstallDir: mofox, health: 'broken' });

    const service = createService([instance]);
    const updated = await service.refreshHealth('one');

    expect(updated.health).toBe('healthy');
    expect(instance.health).toBe('healthy');
  });
});

function createInstance(overrides: Partial<Instance> = {}): Instance {
  return {
    id: 'one',
    name: 'One',
    mofoxInstallDir: 'D:\\Bot',
    venvDir: 'D:\\Bot/.venv',
    platform: { id: null, installDir: null, version: null },
    status: 'stopped',
    health: 'healthy',
    createdAt: 1,
    lastStartedAt: null,
    autoStart: false,
    extra: { isLike: false },
    ...overrides,
  };
}
