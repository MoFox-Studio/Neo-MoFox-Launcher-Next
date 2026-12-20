import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import {
  IPC_EVENT_CHANNELS,
  IPC_INVOKE_CHANNELS,
  type MofoxApi,
  type MofoxEventMap,
} from '../shared/ipc';
import { deserializeIpcError } from '../shared/domain/error';

/**
 * 预加载层依赖的最小 Electron IPC 接口，便于在不加载 Electron 运行时的环境中测试。
 * 公开 API 会在本层收窄为共享契约定义的通道和参数类型。
 */
interface IpcRendererBridge {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (event: IpcRendererEvent, payload: unknown) => void): unknown;
  removeListener(
    channel: string,
    listener: (event: IpcRendererEvent, payload: unknown) => void,
  ): unknown;
}

/**
 * 创建暴露给渲染进程的最小化 IPC 门面。
 * 所有请求使用共享白名单通道，并将主进程编码的错误还原为业务错误；事件订阅只接受共享事件表中的名称。
 */
export function createMofoxApi(ipc: IpcRendererBridge): MofoxApi {
  const invoke = async <T>(channel: string, ...args: unknown[]): Promise<T> => {
    try {
      return (await ipc.invoke(channel, ...args)) as T;
    } catch (error) {
      throw deserializeIpcError(error);
    }
  };
  return {
    windowMinimize: () => invoke(IPC_INVOKE_CHANNELS.windowMinimize),
    windowToggleMaximize: () => invoke(IPC_INVOKE_CHANNELS.windowToggleMaximize),
    windowClose: () => invoke(IPC_INVOKE_CHANNELS.windowClose),
    windowIsMaximized: () => invoke<boolean>(IPC_INVOKE_CHANNELS.windowIsMaximized),
    listInstances: () => invoke(IPC_INVOKE_CHANNELS.listInstances),
    startInstance: (instanceId) => invoke(IPC_INVOKE_CHANNELS.startInstance, instanceId),
    stopInstance: (instanceId) => invoke(IPC_INVOKE_CHANNELS.stopInstance, instanceId),
    restartInstance: (instanceId) => invoke(IPC_INVOKE_CHANNELS.restartInstance, instanceId),
    startInstanceProcess: (instanceId, source) =>
      invoke(IPC_INVOKE_CHANNELS.startInstanceProcess, instanceId, source),
    stopInstanceProcess: (instanceId, source) =>
      invoke(IPC_INVOKE_CHANNELS.stopInstanceProcess, instanceId, source),
    restartInstanceProcess: (instanceId, source) =>
      invoke(IPC_INVOKE_CHANNELS.restartInstanceProcess, instanceId, source),
    removeInstance: (instanceId, mode) =>
      invoke(IPC_INVOKE_CHANNELS.removeInstance, instanceId, mode),
    openInstanceFolder: (instanceId, kind) =>
      invoke(IPC_INVOKE_CHANNELS.openInstanceFolder, instanceId, kind),
    updateInstance: (instanceId, patch) =>
      invoke(IPC_INVOKE_CHANNELS.updateInstance, instanceId, patch),
    getInstanceLogBuffer: (instanceId, source) =>
      invoke(IPC_INVOKE_CHANNELS.getInstanceLogBuffer, instanceId, source),
    clearInstanceLogBuffer: (instanceId, source) =>
      invoke(IPC_INVOKE_CHANNELS.clearInstanceLogBuffer, instanceId, source),
    writeInstancePty: (instanceId, source, data) =>
      invoke(IPC_INVOKE_CHANNELS.writeInstancePty, instanceId, source, data),
    resizeInstancePty: (instanceId, source, cols, rows) =>
      invoke(IPC_INVOKE_CHANNELS.resizeInstancePty, instanceId, source, cols, rows),
    openInstanceTerminal: (instanceId, kind, options) =>
      invoke(IPC_INVOKE_CHANNELS.openInstanceTerminal, instanceId, kind, options),
    listInstanceTerminalShells: () => invoke(IPC_INVOKE_CHANNELS.listInstanceTerminalShells),
    writeInstanceTerminal: (instanceId, data) =>
      invoke(IPC_INVOKE_CHANNELS.writeInstanceTerminal, instanceId, data),
    resizeInstanceTerminal: (instanceId, cols, rows) =>
      invoke(IPC_INVOKE_CHANNELS.resizeInstanceTerminal, instanceId, cols, rows),
    closeInstanceTerminal: (instanceId) =>
      invoke(IPC_INVOKE_CHANNELS.closeInstanceTerminal, instanceId),
    getInstanceStats: (instanceId) => invoke(IPC_INVOKE_CHANNELS.getInstanceStats, instanceId),
    exportInstanceLogs: (instanceId, source) =>
      invoke(IPC_INVOKE_CHANNELS.exportInstanceLogs, instanceId, source),
    checkInstancesIntegrity: () => invoke(IPC_INVOKE_CHANNELS.checkInstancesIntegrity),
    recoverInstanceUpdate: (instanceId) =>
      invoke(IPC_INVOKE_CHANNELS.recoverInstanceUpdate, instanceId),
    dismissInstanceUpdate: (instanceId) =>
      invoke(IPC_INVOKE_CHANNELS.dismissInstanceUpdate, instanceId),
    startInstall: (request) => invoke(IPC_INVOKE_CHANNELS.startInstall, request),
    listInstallTasks: () => invoke(IPC_INVOKE_CHANNELS.listInstallTasks),
    getInstallTask: (taskId) => invoke(IPC_INVOKE_CHANNELS.getInstallTask, taskId),
    retryInstall: (taskId) => invoke(IPC_INVOKE_CHANNELS.retryInstall, taskId),
    cancelInstall: (taskId) => invoke(IPC_INVOKE_CHANNELS.cancelInstall, taskId),
    fetchLicense: () => invoke(IPC_INVOKE_CHANNELS.fetchLicense),
    inspectInstallTarget: (path) => invoke(IPC_INVOKE_CHANNELS.inspectInstallTarget, path),
    openExternal: (url) => invoke(IPC_INVOKE_CHANNELS.openExternal, url),
    manualImportInstance: (request) => invoke(IPC_INVOKE_CHANNELS.manualImportInstance, request),
    inspectImportPath: (path) => invoke(IPC_INVOKE_CHANNELS.inspectImportPath, path),
    inspectPlatformImportPath: (platformId, path) =>
      invoke(IPC_INVOKE_CHANNELS.inspectPlatformImportPath, platformId, path),
    detectSystemEnv: () => invoke(IPC_INVOKE_CHANNELS.detectSystemEnv),
    listBotPlatforms: () => invoke(IPC_INVOKE_CHANNELS.listBotPlatforms),
    getSettings: () => invoke(IPC_INVOKE_CHANNELS.getSettings),
    updateSettings: (patch) => invoke(IPC_INVOKE_CHANNELS.updateSettings, patch),
    openDataFile: (kind) => invoke(IPC_INVOKE_CHANNELS.openDataFile, kind),
    openLauncherLogDirectory: () => invoke(IPC_INVOKE_CHANNELS.openLauncherLogDirectory),
    getSystemAccentColor: () => invoke(IPC_INVOKE_CHANNELS.getSystemAccentColor),
    detectLegacyLauncher: () => invoke(IPC_INVOKE_CHANNELS.detectLegacyLauncher),
    previewLegacyMigration: () => invoke(IPC_INVOKE_CHANNELS.previewLegacyMigration),
    importLegacyMigration: () => invoke(IPC_INVOKE_CHANNELS.importLegacyMigration),
    oobeVerifySudo: (password) => invoke(IPC_INVOKE_CHANNELS.oobeVerifySudo, password),
    oobeInspectDependencies: () => invoke(IPC_INVOKE_CHANNELS.oobeInspectDependencies),
    oobeInstallDependencies: () => invoke(IPC_INVOKE_CHANNELS.oobeInstallDependencies),
    oobeCancelInstall: () => invoke(IPC_INVOKE_CHANNELS.oobeCancelInstall),
    oobeComplete: () => invoke(IPC_INVOKE_CHANNELS.oobeComplete),
    pickFile: (options) => invoke(IPC_INVOKE_CHANNELS.pickFile, options),
    pickDirectory: (options) => invoke(IPC_INVOKE_CHANNELS.pickDirectory, options),
    selectWallpaper: () => invoke(IPC_INVOKE_CHANNELS.selectWallpaper),
    commitWallpaper: (assetId) => invoke(IPC_INVOKE_CHANNELS.commitWallpaper, assetId),
    discardWallpaper: (assetId) => invoke(IPC_INVOKE_CHANNELS.discardWallpaper, assetId),
    removeWallpaper: () => invoke(IPC_INVOKE_CHANNELS.removeWallpaper),
    getMofoxUpdateInfo: (instanceId) => invoke(IPC_INVOKE_CHANNELS.getMofoxUpdateInfo, instanceId),
    switchMofoxBranch: (instanceId, branch) =>
      invoke(IPC_INVOKE_CHANNELS.switchMofoxBranch, instanceId, branch),
    checkoutMofoxCommit: (instanceId, commitHash) =>
      invoke(IPC_INVOKE_CHANNELS.checkoutMofoxCommit, instanceId, commitHash),
    updateMofox: (instanceId) => invoke(IPC_INVOKE_CHANNELS.updateMofox, instanceId),
    getPlatformUpdateInfo: (instanceId) =>
      invoke(IPC_INVOKE_CHANNELS.getPlatformUpdateInfo, instanceId),
    updatePlatform: (instanceId, version) =>
      invoke(IPC_INVOKE_CHANNELS.updatePlatform, instanceId, version),
    inspectVenvPath: (path) => invoke(IPC_INVOKE_CHANNELS.inspectVenvPath, path),
    getVenvInfo: (instanceId) => invoke(IPC_INVOKE_CHANNELS.getVenvInfo, instanceId),
    installVenvPackage: (instanceId, name, version) =>
      invoke(IPC_INVOKE_CHANNELS.installVenvPackage, instanceId, name, version),
    uninstallVenvPackage: (instanceId, name) =>
      invoke(IPC_INVOKE_CHANNELS.uninstallVenvPackage, instanceId, name),
    updateVenvPackage: (instanceId, name) =>
      invoke(IPC_INVOKE_CHANNELS.updateVenvPackage, instanceId, name),
    queryVenvPackageVersions: (instanceId, name) =>
      invoke(IPC_INVOKE_CHANNELS.queryVenvPackageVersions, instanceId, name),
    getVenvPackageInfo: (instanceId, name) =>
      invoke(IPC_INVOKE_CHANNELS.getVenvPackageInfo, instanceId, name),
    getLauncherBuildInfo: () => invoke(IPC_INVOKE_CHANNELS.getLauncherBuildInfo),
    checkLauncherUpdate: () => invoke(IPC_INVOKE_CHANNELS.checkLauncherUpdate),
    getLauncherReleaseNotes: () => invoke(IPC_INVOKE_CHANNELS.getLauncherReleaseNotes),
    pickHomeDocs: () => invoke(IPC_INVOKE_CHANNELS.pickHomeDocs),
    readHomeDoc: (path) => invoke(IPC_INVOKE_CHANNELS.readHomeDoc, path),
    fetchHomeRemoteDoc: (url) => invoke(IPC_INVOKE_CHANNELS.fetchHomeRemoteDoc, url),
    fetchQuote: (provider, categories) =>
      invoke(IPC_INVOKE_CHANNELS.fetchQuote, provider, categories),
    on: <K extends keyof MofoxEventMap>(
      event: K,
      listener: (payload: MofoxEventMap[K]) => void,
    ) => {
      const channel = IPC_EVENT_CHANNELS[event];
      if (!channel) throw new Error(`Unsupported IPC event: ${String(event)}`);
      // 不向渲染层泄漏 Electron 事件对象，并保留包装函数以便精确退订。
      const wrappedListener = (_event: IpcRendererEvent, payload: unknown) => {
        listener(payload as MofoxEventMap[K]);
      };
      ipc.on(channel, wrappedListener);
      return () => ipc.removeListener(channel, wrappedListener);
    },
  };
}

/** 仅在上下文隔离启用时向页面注入受限 API，避免直接暴露 Electron 能力。 */
if (process.contextIsolated) {
  contextBridge.exposeInMainWorld('mofoxAPI', createMofoxApi(ipcRenderer));
}
