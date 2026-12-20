import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: {},
}));

import { IPC_EVENT_CHANNELS, IPC_INVOKE_CHANNELS } from '../../src/shared/ipc';
import { createMofoxApi } from '../../src/preload/index';

/** 预加载门面应严格受共享 IPC 白名单约束。 */
describe('createMofoxApi', () => {
  /** 覆盖所有请求方法与通道表的一一映射，防止新增 API 绕过白名单。 */
  it('forwards every invoke method to its allowlisted channel', async () => {
    const ipcRenderer = {
      invoke: vi.fn(async (_channel: string, ..._args: unknown[]) => undefined),
      on: vi.fn(),
      removeListener: vi.fn(),
    };
    const api = createMofoxApi(ipcRenderer);

    await api.windowMinimize();
    await api.windowToggleMaximize();
    await api.windowClose();
    await api.windowIsMaximized();
    await api.listInstances();
    await api.startInstance('instance-1');
    await api.stopInstance('instance-1');
    await api.restartInstance('instance-1');
    await api.startInstanceProcess('instance-1', 'mofox');
    await api.stopInstanceProcess('instance-1', 'platform');
    await api.restartInstanceProcess('instance-1', 'mofox');
    await api.removeInstance('instance-1', 'files');
    await api.openInstanceFolder('instance-1', 'config');
    await api.updateInstance('instance-1', { name: 'Renamed' });
    await api.getInstanceLogBuffer('instance-1', 'mofox');
    await api.clearInstanceLogBuffer('instance-1', 'platform');
    await api.writeInstancePty('instance-1', 'mofox', 'help\r');
    await api.resizeInstancePty('instance-1', 'platform', 120, 30);
    await api.openInstanceTerminal('instance-1', 'mofox', {
      shellId: 'bash',
      size: { cols: 120, rows: 30 },
    });
    await api.listInstanceTerminalShells();
    await api.writeInstanceTerminal('instance-1', 'ls\r');
    await api.resizeInstanceTerminal('instance-1', 100, 24);
    await api.closeInstanceTerminal('instance-1');
    await api.getInstanceStats('instance-1');
    await api.exportInstanceLogs('instance-1', 'mofox');
    await api.checkInstancesIntegrity();
    await api.recoverInstanceUpdate('instance-1');
    await api.dismissInstanceUpdate('instance-1');
    await api.startInstall({
      instanceName: 'Test',
      platformId: 'napcat',
      mofoxBranch: 'main',
      wsPort: 8095,
      botQQ: '12345678901',
      botNickname: '灵语雪',
      ownerQQ: '12345678901',
      apiKey: 'sk-test-1234',
      installWebui: true,
      webuiApiKey: 'abcdefgh',
      webuiHttpPort: 8000,
      platformParams: {},
      targetDir: 'C:\\MoFox',
    });
    await api.listInstallTasks();
    await api.getInstallTask('task-1');
    await api.retryInstall('task-1');
    await api.cancelInstall('task-1');
    await api.fetchLicense();
    await api.inspectInstallTarget('D:\\MoFox\\aurora');
    await api.openExternal('https://example.com');
    await api.manualImportInstance({
      instanceName: 'Existing instance',
      mofoxInstallDir: 'C:\\MoFox\\existing',
    });
    await api.inspectImportPath('C:\\MoFox\\existing');
    await api.inspectPlatformImportPath('napcat', 'C:\\MoFox\\napcat');
    await api.detectSystemEnv();
    await api.listBotPlatforms();
    await api.getSettings();
    await api.updateSettings({ themeMode: 'dark' });
    await api.getSystemAccentColor();
    await api.openDataFile('instances');
    await api.openLauncherLogDirectory();
    await api.detectLegacyLauncher();
    await api.previewLegacyMigration();
    await api.importLegacyMigration();
    await api.oobeVerifySudo('password');
    await api.oobeInspectDependencies();
    await api.oobeInstallDependencies();
    await api.oobeCancelInstall();
    await api.oobeComplete();
    await api.pickFile();
    await api.pickDirectory();
    await api.selectWallpaper();
    await api.commitWallpaper('asset-1');
    await api.discardWallpaper('asset-1');
    await api.removeWallpaper();
    await api.getMofoxUpdateInfo('instance-1');
    await api.switchMofoxBranch('instance-1', 'dev');
    await api.checkoutMofoxCommit('instance-1', 'a1b2c3d');
    await api.updateMofox('instance-1');
    await api.getPlatformUpdateInfo('instance-1');
    await api.updatePlatform('instance-1', 'v2.0.3');
    await api.inspectVenvPath('C:\\MoFox\\existing\\.venv');
    await api.getVenvInfo('instance-1');
    await api.installVenvPackage('instance-1', 'numpy', '2.1.2');
    await api.uninstallVenvPackage('instance-1', 'numpy');
    await api.updateVenvPackage('instance-1', 'numpy');
    await api.queryVenvPackageVersions('instance-1', 'napcat');
    await api.getVenvPackageInfo('instance-1', 'napcat');
    await api.getLauncherBuildInfo();
    await api.checkLauncherUpdate();
    await api.getLauncherReleaseNotes();
    await api.pickHomeDocs();
    await api.readHomeDoc('C:\\Docs\\guide.md');
    await api.fetchHomeRemoteDoc('https://example.com/guide.md');
    await api.fetchQuote('hitokoto', ['a']);

    expect(ipcRenderer.invoke.mock.calls.map(([channel]) => channel)).toEqual(
      Object.values(IPC_INVOKE_CHANNELS),
    );
  });

  /** 验证事件载荷转发，并确保退订时使用注册时的包装监听器。 */
  it('forwards event payloads and removes the exact listener on unsubscribe', () => {
    const ipcRenderer = {
      invoke: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
    };
    const api = createMofoxApi(ipcRenderer);
    const listener = vi.fn();

    const unsubscribe = api.on('window-maximize-changed', listener);
    const wrappedListener = ipcRenderer.on.mock.calls[0]?.[1];
    wrappedListener({}, true);
    unsubscribe();

    expect(ipcRenderer.on).toHaveBeenCalledWith(
      IPC_EVENT_CHANNELS['window-maximize-changed'],
      wrappedListener,
    );
    expect(listener).toHaveBeenCalledWith(true);
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith(
      IPC_EVENT_CHANNELS['window-maximize-changed'],
      wrappedListener,
    );
  });

  /** 边界场景：运行时伪造的事件名不得注册到底层 IPC。 */
  it('rejects event names outside the shared allowlist', () => {
    const ipcRenderer = {
      invoke: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
    };
    const api = createMofoxApi(ipcRenderer);

    expect(() => api.on('unknown' as 'log-output', vi.fn())).toThrowError(
      'Unsupported IPC event: unknown',
    );
    expect(ipcRenderer.on).not.toHaveBeenCalled();
  });
});
