import { describe, expect, it, vi } from 'vitest';
import { IPC_INVOKE_CHANNELS } from '../../../src/shared/ipc';
import { registerIntegrityIpc } from '../../../src/main/ipc/integrity';

/** 验证完整性检查与更新中断处理通道的注册与错误序列化。 */
function createActions() {
  return {
    check: vi.fn(),
    recover: vi.fn(),
    dismiss: vi.fn(),
  };
}

function createIpcMain() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcMain = {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(channel, handler),
  };
  return { handlers, ipcMain };
}

describe('registerIntegrityIpc', () => {
  it('registers the integrity channels and forwards results', async () => {
    const { handlers, ipcMain } = createIpcMain();
    const actions = createActions();
    actions.check.mockResolvedValue({
      broken: [{ instanceId: 'one', name: 'One', problems: ['mofox'] }],
      interrupted: [{ instanceId: 'two', name: 'Two', recoverable: true }],
    });
    actions.recover.mockResolvedValue({ id: 'two', health: 'healthy' });
    actions.dismiss.mockResolvedValue({ id: 'two', health: 'broken' });
    registerIntegrityIpc(ipcMain, actions);

    const check = (await handlers.get(IPC_INVOKE_CHANNELS.checkInstancesIntegrity)?.({})) as {
      broken: { instanceId: string }[];
      interrupted: { instanceId: string }[];
    };
    const recovered = (await handlers.get(IPC_INVOKE_CHANNELS.recoverInstanceUpdate)?.(
      {},
      'two',
    )) as { health: string };
    const dismissed = (await handlers.get(IPC_INVOKE_CHANNELS.dismissInstanceUpdate)?.(
      {},
      'two',
    )) as { health: string };

    expect([...handlers.keys()]).toEqual([
      IPC_INVOKE_CHANNELS.checkInstancesIntegrity,
      IPC_INVOKE_CHANNELS.recoverInstanceUpdate,
      IPC_INVOKE_CHANNELS.dismissInstanceUpdate,
    ]);
    expect(actions.check).toHaveBeenCalledOnce();
    expect(actions.recover).toHaveBeenCalledWith('two');
    expect(actions.dismiss).toHaveBeenCalledWith('two');
    expect(check.broken[0]?.instanceId).toBe('one');
    expect(check.interrupted[0]?.instanceId).toBe('two');
    expect(recovered.health).toBe('healthy');
    expect(dismissed.health).toBe('broken');
  });

  it('rejects missing instance IDs on update channels', async () => {
    const { handlers, ipcMain } = createIpcMain();
    registerIntegrityIpc(ipcMain, createActions());

    const invocation = handlers.get(IPC_INVOKE_CHANNELS.recoverInstanceUpdate)?.({}, '  ');
    await expect(invocation).rejects.toThrow('MOFOX_ERROR:');
  });

  it('serializes service errors into the cross-process error protocol', async () => {
    const { handlers, ipcMain } = createIpcMain();
    const actions = createActions();
    actions.check.mockRejectedValue(new Error('disk failure'));
    registerIntegrityIpc(ipcMain, actions);

    const invocation = handlers.get(IPC_INVOKE_CHANNELS.checkInstancesIntegrity)?.({});
    await expect(invocation).rejects.toThrow('MOFOX_ERROR:');
  });
});
