import { MofoxError, serializeIpcError } from '../../shared/domain/error';
import type { Instance, StartupCheckResult } from '../../shared/domain/instance';
import { IPC_INVOKE_CHANNELS } from '../../shared/ipc';

/**
 * 实例完整性检查 IPC 边界：暴露启动检查、更新中断恢复与放弃三个动作，
 * 删除与保留由实例管理通道负责。
 */
interface IntegrityActions {
  check(): Promise<StartupCheckResult>;
  recover(instanceId: string): Promise<Instance>;
  dismiss(instanceId: string): Promise<Instance>;
}

interface IpcMainRegistrar {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): unknown;
}

/**
 * 注册实例完整性检查与更新中断处理 IPC 通道。
 *
 * 渲染进程在启动完成后调用检查通道，主进程据此核验全部实例的磁盘文件并返回
 * 损坏与更新中断列表；用户在弹窗中选择恢复或放弃时再调用对应处理通道。
 *
 * @param ipcMain - Electron ipcMain 句柄或其测试替身。
 * @param actions - 暴露给渲染端的完整性检查动作集合。
 */
export function registerIntegrityIpc(ipcMain: IpcMainRegistrar, actions: IntegrityActions): void {
  register(ipcMain, IPC_INVOKE_CHANNELS.checkInstancesIntegrity, () => actions.check());
  register(ipcMain, IPC_INVOKE_CHANNELS.recoverInstanceUpdate, (instanceId) =>
    actions.recover(requireId(instanceId)),
  );
  register(ipcMain, IPC_INVOKE_CHANNELS.dismissInstanceUpdate, (instanceId) =>
    actions.dismiss(requireId(instanceId)),
  );
}

/**
 * 注册单个通道并把服务错误统一序列化为跨进程错误协议。
 *
 * @param ipcMain - Electron ipcMain 句柄或其测试替身。
 * @param channel - 共享白名单通道名。
 * @param action - 通道对应的业务动作。
 */
function register(
  ipcMain: IpcMainRegistrar,
  channel: string,
  action: (...args: unknown[]) => unknown,
): void {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return await action(...args);
    } catch (error) {
      // 将文件系统与平台入口探测错误统一为跨进程可识别的错误格式。
      throw serializeIpcError(error);
    }
  });
}

/**
 * 校验实例 ID 字符串，避免空值进入服务层。
 *
 * @param value - 未经类型约束的 IPC 参数。
 * @returns 去除首尾空白后的实例 ID。
 */
function requireId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new MofoxError('INVALID_ARGUMENT', 'Instance ID is required');
  }
  return value.trim();
}
