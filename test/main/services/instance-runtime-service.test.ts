import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Instance } from '../../../src/shared/domain/instance';
import type { UpdateInstancePatch } from '../../../src/shared/domain/instance';
import { PlatformRegistry } from '../../../src/main/platforms/registry';
import { InstanceRuntimeService } from '../../../src/main/services/instance-runtime-service';
import { ProcessHelper, type ProcessHandle } from '../../../src/main/utils/process-helper';

// 测试 PTY 的 pid 为占位值，进程树终止统一走 tree-kill，这里替换为成功回调避免误杀真实进程。
vi.mock('tree-kill', () => ({
  default: (_pid: number, _signal: string, callback: (error?: Error) => void) => callback(),
}));

/** 覆盖进程生命周期、双进程状态收敛、PTY 状态同步与日志导出。 */
const FAST_TIMINGS = { sigterm: 10, sigkill: 10, batchAnswer: 5 };
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

function createPty() {
  let dataListener: ((data: string) => void) | undefined;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | undefined;
  const pty: ProcessHandle & {
    emitData(data: string): void;
    emitExit(exitCode: number): void;
    write: ReturnType<typeof vi.fn>;
    resize: ReturnType<typeof vi.fn>;
  } = {
    pid: 1234,
    onData: vi.fn((listener: (data: string) => void) => {
      dataListener = listener;
      return { dispose: vi.fn() };
    }),
    onExit: vi.fn((listener: (event: { exitCode: number; signal?: number }) => void) => {
      exitListener = listener;
      return { dispose: vi.fn() };
    }),
    kill: vi.fn(() => {
      exitListener?.({ exitCode: 0 });
    }),
    write: vi.fn(),
    resize: vi.fn(),
    emitData: (data: string) => dataListener?.(data),
    emitExit: (exitCode: number) => exitListener?.({ exitCode }),
  };
  return pty;
}

describe('InstanceRuntimeService', () => {
  it('serializes concurrent starts and permits restart after a natural exit', async () => {
    const repository = createRepository(createPlatformOnlyInstance());
    const handles: ReturnType<typeof createPty>[] = [];
    const factory = vi.fn(() => {
      const pty = createPty();
      handles.push(pty);
      return pty;
    });
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([
        {
          id: 'test',
          runsOwnProcess: true,
          getStartCommand: async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' }),
        } as never,
      ]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      new ProcessHelper(factory, FAST_TIMINGS),
    );
    await Promise.all([service.start('one'), service.start('one')]);
    expect(factory).toHaveBeenCalledTimes(1);
    handles[0].emitExit(0);
    expect(service.getStats('one').platform.running).toBe(false);
    await vi.waitFor(() => expect(repository.current.status).toBe('stopped'));
    await service.start('one');
    expect(factory).toHaveBeenCalledTimes(2);
    await expect(
      service.withStoppedSources('one', ['platform'], async () => {
        expect(service.getStats('one').platform.running).toBe(false);
        throw new Error('update failed');
      }),
    ).rejects.toThrow('update failed');
    expect(service.getStats('one').platform.running).toBe(true);
    await service.stop('one');
  });
  it('starts the platform process, forwards output and stops idempotently', async () => {
    const instance = createPlatformOnlyInstance();
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const registry = new PlatformRegistry([platform as never]);
    const pty = createPty();
    const factory = vi.fn(() => pty);
    const helper = new ProcessHelper(factory, FAST_TIMINGS);
    const events = { statusChanged: vi.fn(), ptyData: vi.fn() };
    const service = new InstanceRuntimeService(repository, registry, events, helper);

    await service.start(instance.id);
    await service.start(instance.id);
    pty.emitData('hello');
    await service.stop(instance.id);
    await service.stop(instance.id);

    // 幂等性体现为重复启动不会重复拉起进程，而不是避免重复解析命令。
    expect(factory).toHaveBeenCalledTimes(1);
    expect(events.ptyData).toHaveBeenCalledWith(instance.id, 'platform', 'hello');
    expect(repository.current.status).toBe('stopped');
  });

  it('starts both MoFox and the platform when main.py exists', async () => {
    const mofoxDir = await createMofoxDir();
    const instance = createInstance(mofoxDir);
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const spawned: string[] = [];
    const factory = vi.fn((command: string) => {
      spawned.push(command);
      return createPty();
    });
    const helper = new ProcessHelper(factory, FAST_TIMINGS);
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
    );

    await service.start(instance.id);

    expect(factory).toHaveBeenCalledTimes(2);
    expect(spawned.some((command) => command === 'uv' || command.includes('python'))).toBe(true);
    expect(spawned).toContain('bot');
    expect(repository.current.status).toBe('running');
    const stats = service.getStats(instance.id);
    expect(stats.mofox.running).toBe(true);
    expect(stats.platform.running).toBe(true);
    await service.stop(instance.id);
    expect(repository.current.status).toBe('stopped');
  });

  it('starts only the missing source when the instance is partially running', async () => {
    const mofoxDir = await createMofoxDir();
    const instance = createInstance(mofoxDir);
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const spawned: string[] = [];
    const factory = vi.fn((command: string) => {
      spawned.push(command);
      return createPty();
    });
    const helper = new ProcessHelper(factory, FAST_TIMINGS);
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
    );

    await service.startSource(instance.id, 'platform');
    await service.start(instance.id);

    expect(spawned.filter((command) => command === 'bot')).toHaveLength(1);
    expect(spawned.some((command) => command === 'uv' || command.includes('python'))).toBe(true);
    expect(service.getStats(instance.id).mofox.running).toBe(true);
    expect(service.getStats(instance.id).platform.running).toBe(true);
    expect(repository.current.status).toBe('running');
    await service.stop(instance.id);
  });

  it('marks the instance broken and rejects start when the platform entry is missing', async () => {
    const mofoxDir = await createMofoxDir();
    const instance = createInstance(mofoxDir);
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => {
        throw new Error('no platform');
      }),
    };
    const helper = new ProcessHelper(
      vi.fn(() => createPty()),
      FAST_TIMINGS,
    );
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
    );

    await expect(service.start(instance.id)).rejects.toThrow('文件不完整');
    expect(repository.current.health).toBe('broken');
    expect(service.getStats(instance.id).mofox.running).toBe(false);
    expect(service.getStats(instance.id).platform.running).toBe(false);
  });

  it('rejects starting a broken or updating instance', async () => {
    for (const health of ['broken', 'updating'] as const) {
      const mofoxDir = await createMofoxDir();
      const instance = { ...createInstance(mofoxDir), health };
      const repository = createRepository(instance);
      const helper = new ProcessHelper(
        vi.fn(() => createPty()),
        FAST_TIMINGS,
      );
      const service = new InstanceRuntimeService(
        repository,
        new PlatformRegistry([
          {
            id: 'test',
            runsOwnProcess: true,
            getStartCommand: async () => ({ command: 'bot', args: [], cwd: mofoxDir }),
          } as never,
        ]),
        { statusChanged: vi.fn(), ptyData: vi.fn() },
        helper,
      );

      await expect(service.start(instance.id)).rejects.toThrow('实例');
      expect(helper.has(`one:mofox`)).toBe(false);
    }
  });

  it('passes the launcher supervision marker to the MoFox process', async () => {
    const mofoxDir = await createMofoxDir();
    const instance = {
      ...createInstance(mofoxDir),
      platform: { id: null, installDir: null, version: null },
    };
    const repository = createRepository(instance);
    const spawned: Array<Parameters<NonNullable<typeof ptyFactory>>> = [];
    const ptyFactory = vi.fn(
      (command: string, args: string[], options: Record<string, unknown>) => {
        spawned.push([command, args, options]);
        return createPty();
      },
    );
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry(),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      new ProcessHelper(ptyFactory, FAST_TIMINGS),
    );

    await service.startSource(instance.id, 'mofox');

    expect(spawned).toHaveLength(1);
    const env = spawned[0][2].env as Record<string, string>;
    expect(env.NEO_MOFOX_LAUNCHER_SUPERVISED).toBe('1');
    await service.stop(instance.id);
  });

  it('keeps per-source log buffers and clears them independently', async () => {
    const instance = createPlatformOnlyInstance();
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const pty = createPty();
    const helper = new ProcessHelper(
      vi.fn(() => pty),
      FAST_TIMINGS,
    );
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
    );

    await service.start(instance.id);
    pty.emitData('platform line\r\n');

    expect(service.getLogBuffer(instance.id, 'platform')).toContain('platform line');
    expect(service.getLogBuffer(instance.id, 'mofox')).not.toContain('platform line');
    service.clearLogBuffer(instance.id, 'platform');
    expect(service.getLogBuffer(instance.id, 'platform')).toBe('');
  });

  it('writes stdin and resizes the targeted PTY', async () => {
    const instance = createPlatformOnlyInstance();
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const pty = createPty();
    const factory = vi.fn(() => pty);
    const helper = new ProcessHelper(factory, FAST_TIMINGS);
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
    );

    service.resizePty(instance.id, 'platform', 100, 40);
    await service.start(instance.id);
    service.writePty(instance.id, 'platform', 'help\r');
    service.resizePty(instance.id, 'platform', 90, 30);

    expect(factory).toHaveBeenCalledWith(
      'bot',
      [],
      expect.objectContaining({ cols: 100, rows: 40 }),
    );
    expect(pty.write).toHaveBeenCalledWith('help\r');
    expect(pty.resize).toHaveBeenCalledWith(90, 30);
  });

  it('restart stops then starts again', async () => {
    const instance = createPlatformOnlyInstance();
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const helper = new ProcessHelper(
      vi.fn(() => createPty()),
      FAST_TIMINGS,
    );
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
    );

    await service.start(instance.id);
    await service.restart(instance.id);

    // 两次启动前完整性探测 + 两次实际启动命令解析。
    expect(platform.getStartCommand).toHaveBeenCalledTimes(4);
    expect(repository.current.status).toBe('running');
  });

  it('starts a single process source independently', async () => {
    const mofoxDir = await createMofoxDir();
    const instance = createInstance(mofoxDir);
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const spawned: string[] = [];
    const factory = vi.fn((command: string) => {
      spawned.push(command);
      return createPty();
    });
    const helper = new ProcessHelper(factory, FAST_TIMINGS);
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
    );

    await service.startSource(instance.id, 'mofox');

    expect(factory).toHaveBeenCalledTimes(1);
    expect(spawned.some((command) => command === 'uv' || command.includes('python'))).toBe(true);
    expect(repository.current.status).toBe('running');
    expect(service.getStats(instance.id).mofox.running).toBe(true);
    expect(service.getStats(instance.id).platform.running).toBe(false);
    await service.stop(instance.id);
  });

  it('stops a single source while the other keeps the instance running', async () => {
    const mofoxDir = await createMofoxDir();
    const instance = createInstance(mofoxDir);
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const helper = new ProcessHelper(
      vi.fn(() => createPty()),
      FAST_TIMINGS,
    );
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
    );

    await service.start(instance.id);
    await service.stopSource(instance.id, 'platform');

    expect(service.getStats(instance.id).mofox.running).toBe(true);
    expect(service.getStats(instance.id).platform.running).toBe(false);
    expect(repository.current.status).toBe('running');

    await service.stopSource(instance.id, 'mofox');
    expect(repository.current.status).toBe('stopped');
  });

  it('restarts a single process source', async () => {
    const instance = createPlatformOnlyInstance();
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const helper = new ProcessHelper(
      vi.fn(() => createPty()),
      FAST_TIMINGS,
    );
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
    );

    await service.startSource(instance.id, 'platform');
    await service.restartSource(instance.id, 'platform');

    // 两次启动前完整性探测 + 两次实际启动命令解析。
    expect(platform.getStartCommand).toHaveBeenCalledTimes(4);
    expect(service.getStats(instance.id).platform.running).toBe(true);
    await service.stop(instance.id);
  });

  it('rejects starting a source without an install entry', async () => {
    const instance = createPlatformOnlyInstance();
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const helper = new ProcessHelper(
      vi.fn(() => createPty()),
      FAST_TIMINGS,
    );
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
    );

    await expect(service.startSource(instance.id, 'mofox')).rejects.toThrow(
      '实例未配置 MoFox 本体目录',
    );
    expect(repository.current.status).toBe('stopped');
    expect(service.getStats(instance.id).mofox.running).toBe(false);
  });

  it('exports ANSI-stripped logs through the injected writer', async () => {
    const instance = createPlatformOnlyInstance();
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const pty = createPty();
    const helper = new ProcessHelper(
      vi.fn(() => pty),
      FAST_TIMINGS,
    );
    const writeExport = vi.fn(
      async (fileName: string, _content: string) => `D:\\exports\\${fileName}`,
    );
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
      writeExport,
    );

    await service.start(instance.id);
    pty.emitData('\x1b[32mcolored\x1b[0m output\r\n');
    const path = await service.exportLogs(instance.id, 'platform');

    expect(path).toMatch(/^D:\\exports\\/);
    const content = writeExport.mock.calls[0]?.[1] as string;
    expect(content).toContain('colored output');
    expect(content).not.toContain('\x1b');
  });

  it('treats a user-initiated stop that exits with a non-zero code as stopped, not error', async () => {
    const instance = createPlatformOnlyInstance();
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const pty = createPty();
    // 树杀阶段不自动退出，进程退出时机由 emitExit 控制，以模拟 Ctrl+C 后以非零退出码结束。
    pty.kill = vi.fn();
    const helper = new ProcessHelper(
      vi.fn(() => pty),
      FAST_TIMINGS,
    );
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
    );

    await service.start(instance.id);
    const stopPromise = service.stop(instance.id);
    // 等待 stop 进入 stopping 阶段（此时停止标记已登记），再模拟进程以非零退出码结束。
    await vi.waitFor(() => expect(repository.current.status).toBe('stopping'));
    pty.emitExit(2);
    await stopPromise;

    await vi.waitFor(() => expect(repository.current.status).toBe('stopped'));
    expect(service.getLogBuffer(instance.id, 'platform')).not.toContain('退出码');
  });

  it('marks the instance as error when the process exits abnormally', async () => {
    const instance = createPlatformOnlyInstance();
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const pty = createPty();
    const helper = new ProcessHelper(
      vi.fn(() => pty),
      FAST_TIMINGS,
    );
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      helper,
    );

    await service.start(instance.id);
    pty.emitExit(1);
    await vi.waitFor(() => expect(repository.current.status).toBe('error'));
  });

  it('respawns MoFox when the WebUI requests a restart while the platform keeps running', async () => {
    const mofoxDir = await createMofoxDir();
    const instance = createInstance(mofoxDir);
    const repository = createRepository(instance);
    const platform = {
      id: 'test',
      runsOwnProcess: true,
      getStartCommand: vi.fn(async () => ({ command: 'bot', args: [], cwd: 'D:\\Bot' })),
    };
    const handles: ReturnType<typeof createPty>[] = [];
    const factory = vi.fn(() => {
      const pty = createPty();
      handles.push(pty);
      return pty;
    });
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry([platform as never]),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      new ProcessHelper(factory, FAST_TIMINGS),
    );

    await service.start(instance.id);
    expect(handles).toHaveLength(2);
    handles[0].emitExit(42); // WebUI 在启动器监督下以约定退出码请求重启

    await vi.waitFor(() => expect(handles).toHaveLength(3));
    await vi.waitFor(() => expect(service.getStats(instance.id).mofox.running).toBe(true));
    expect(service.getStats(instance.id).platform.running).toBe(true);
    expect(repository.current.status).toBe('running');
    expect(service.getLogBuffer(instance.id, 'mofox')).toContain('收到主程序重启请求');
    await service.stop(instance.id);
  });

  it('respawns MoFox as the only source when it requests a WebUI restart', async () => {
    const mofoxDir = await createMofoxDir();
    const instance = {
      ...createInstance(mofoxDir),
      platform: { id: null, installDir: null, version: null },
    };
    const repository = createRepository(instance);
    const handles: ReturnType<typeof createPty>[] = [];
    const factory = vi.fn(() => {
      const pty = createPty();
      handles.push(pty);
      return pty;
    });
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry(),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      new ProcessHelper(factory, FAST_TIMINGS),
    );

    await service.startSource(instance.id, 'mofox');
    expect(handles).toHaveLength(1);

    handles[0].emitExit(42);

    await vi.waitFor(() => expect(handles).toHaveLength(2));
    await vi.waitFor(() => expect(service.getStats(instance.id).mofox.running).toBe(true));
    expect(repository.current.status).toBe('running');
    await service.stop(instance.id);
  });

  it('does not respawn on the restart exit code when the stop was user-initiated', async () => {
    const mofoxDir = await createMofoxDir();
    const instance = {
      ...createInstance(mofoxDir),
      platform: { id: null, installDir: null, version: null },
    };
    const repository = createRepository(instance);
    const pty = createPty();
    // 树杀阶段不自动退出，进程退出时机由 emitExit 控制，以模拟停止期间进程以约定码结束。
    pty.kill = vi.fn();
    const factory = vi.fn(() => pty);
    const service = new InstanceRuntimeService(
      repository,
      new PlatformRegistry(),
      { statusChanged: vi.fn(), ptyData: vi.fn() },
      new ProcessHelper(factory, FAST_TIMINGS),
    );

    await service.startSource(instance.id, 'mofox');
    const stopPromise = service.stop(instance.id);
    await vi.waitFor(() => expect(repository.current.status).toBe('stopping'));
    pty.emitExit(42);
    await stopPromise;

    expect(factory).toHaveBeenCalledTimes(1);
    expect(service.getStats(instance.id).mofox.running).toBe(false);
    expect(repository.current.status).toBe('stopped');
  });
});

function createInstance(installPath = 'D:\\Bot'): Instance {
  return {
    id: 'one',
    name: 'One',
    mofoxInstallDir: installPath,
    venvDir: join(installPath, '.venv'),
    platform: { id: 'test', runsOwnProcess: true, installDir: installPath, version: '1' },
    status: 'stopped',
    health: 'healthy',
    createdAt: 1,
    lastStartedAt: null,
    autoStart: false,
    extra: { isLike: false },
  };
}

/** 仅配置平台（不配置主程序目录）的实例，用于覆盖平台进程生命周期。 */
function createPlatformOnlyInstance(): Instance {
  return { ...createInstance(), mofoxInstallDir: '' };
}

async function createMofoxDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mofox-runtime-'));
  temporaryDirectories.push(root);
  await mkdir(join(root, 'neo-mofox'), { recursive: true });
  const mofoxDir = join(root, 'neo-mofox');
  await writeFile(join(mofoxDir, 'main.py'), 'print("hi")');
  const binDir = join(mofoxDir, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  await mkdir(binDir, { recursive: true });
  await writeFile(join(binDir, process.platform === 'win32' ? 'python.exe' : 'python3'), 'python');
  return mofoxDir;
}

function createRepository(instance: Instance) {
  return {
    current: { ...instance },
    list: vi.fn(async function (this: { current: Instance }) {
      return [this.current];
    }),
    update: vi.fn(async function (
      this: { current: Instance },
      _id: string,
      patch: UpdateInstancePatch,
    ) {
      this.current = { ...this.current, ...patch };
      return this.current;
    }),
  };
}
