import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { listInstances, removeInstance, recoverInstanceUpdate, dismissInstanceUpdate, listeners } =
  vi.hoisted(() => ({
    listInstances: vi.fn(),
    removeInstance: vi.fn(),
    recoverInstanceUpdate: vi.fn(),
    dismissInstanceUpdate: vi.fn(),
    listeners: new Map<string, (payload: unknown) => void>(),
  }));
vi.mock('@/services/mofox-api', () => ({
  mofoxApi: {
    listInstances,
    removeInstance,
    recoverInstanceUpdate,
    dismissInstanceUpdate,
    on: vi.fn((event: string, listener: (payload: unknown) => void) => {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    }),
  },
}));

import { useIntegrityStore } from '../../../../src/renderer/src/stores/integrity';
import type {
  InstanceIntegrityIssue,
  StartupCheckResult,
  UpdateInterruptedIssue,
} from '../../../../src/shared/domain/instance';

function result(
  broken: InstanceIntegrityIssue[] = [],
  interrupted: UpdateInterruptedIssue[] = [],
): StartupCheckResult {
  return { broken, interrupted };
}

describe('integrity store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    listeners.clear();
    listInstances.mockReset().mockResolvedValue([]);
    removeInstance.mockReset().mockResolvedValue(undefined);
    recoverInstanceUpdate.mockReset().mockResolvedValue({ health: 'healthy' });
    dismissInstanceUpdate.mockReset().mockResolvedValue({ health: 'healthy' });
  });

  it('opens with the reported issues and closes on keep-all-broken', () => {
    const store = useIntegrityStore();
    const issues: InstanceIntegrityIssue[] = [
      { instanceId: 'one', name: 'One', problems: ['mofox'] },
    ];

    store.openWith(result(issues));

    expect(store.open).toBe(true);
    expect(store.issues).toEqual(issues);

    store.keepAllBroken();

    expect(store.open).toBe(false);
    expect(store.issues).toEqual([]);
  });

  it('does not open when there are no issues', () => {
    const store = useIntegrityStore();

    store.openWith(result());

    expect(store.open).toBe(false);
    expect(store.issues).toEqual([]);
    expect(store.interrupted).toEqual([]);
  });

  it('marks the instance as resolved and closes once every issue is finished', async () => {
    const store = useIntegrityStore();
    store.openWith(
      result([
        { instanceId: 'one', name: 'One', problems: ['mofox'] },
        { instanceId: 'two', name: 'Two', problems: ['platform'] },
      ]),
    );

    await store.resolve('one', true);

    // 删除走实例仓库的移除动作（文件模式），最终落到被 mock 的 removeInstance。
    expect(removeInstance).toHaveBeenCalledWith('one', 'files');
    // 处理后先保留在列表中供确认特效展示，由 finishResolve 移出。
    expect(store.resolved.get('one')).toBe('已删除');
    expect(store.issues).toHaveLength(2);
    expect(store.open).toBe(true);
    expect(store.pending.has('one')).toBe(false);

    store.finishResolve('one');
    expect(store.issues).toEqual([{ instanceId: 'two', name: 'Two', problems: ['platform'] }]);

    await store.resolve('two', false);
    expect(store.resolved.get('two')).toBe('已保留');
    expect(removeInstance).toHaveBeenCalledTimes(1);
    store.finishResolve('two');

    expect(store.issues).toEqual([]);
    expect(store.open).toBe(false);
  });

  it('marks the instance as pending while resolving and prevents re-entry', async () => {
    const store = useIntegrityStore();
    store.openWith(
      result([
        { instanceId: 'one', name: 'One', problems: ['mofox'] },
        { instanceId: 'two', name: 'Two', problems: ['platform'] },
      ]),
    );
    let release: () => void = () => undefined;
    removeInstance.mockImplementation(() => new Promise<void>((resolve) => (release = resolve)));

    const first = store.resolve('one', true);
    const second = store.resolve('one', true);

    expect(store.pending.has('one')).toBe(true);
    expect(removeInstance).toHaveBeenCalledTimes(1);

    release();
    await first;
    await second;

    expect(store.pending.has('one')).toBe(false);
    expect(store.resolved.get('one')).toBe('已删除');
    expect(store.issues).toHaveLength(2);

    store.finishResolve('one');
    expect(store.issues).toEqual([{ instanceId: 'two', name: 'Two', problems: ['platform'] }]);
  });

  it('keeps the instance without deleting it', async () => {
    const store = useIntegrityStore();
    store.openWith(result([{ instanceId: 'one', name: 'One', problems: ['mofox'] }]));

    await store.resolve('one', false);

    expect(removeInstance).not.toHaveBeenCalled();
    expect(store.resolved.get('one')).toBe('已保留');
    expect(store.open).toBe(true);
  });

  it('opens with interrupted updates and recovers the previous version', async () => {
    const store = useIntegrityStore();
    store.openWith(result([], [{ instanceId: 'one', name: 'One', recoverable: true }]));

    expect(store.open).toBe(true);
    expect(store.interrupted).toEqual([{ instanceId: 'one', name: 'One', recoverable: true }]);

    await store.recoverUpdate('one');

    expect(recoverInstanceUpdate).toHaveBeenCalledWith('one');
    expect(store.resolved.get('one')).toBe('已恢复原版本');
    expect(listInstances).toHaveBeenCalled();

    store.finishResolve('one');
    expect(store.interrupted).toEqual([]);
    expect(store.open).toBe(false);
  });

  it('dismisses all interrupted updates and closes the dialog', async () => {
    const store = useIntegrityStore();
    store.openWith(
      result(
        [],
        [
          { instanceId: 'one', name: 'One', recoverable: true },
          { instanceId: 'two', name: 'Two', recoverable: false },
        ],
      ),
    );

    await store.dismissAllInterrupted();
    expect(dismissInstanceUpdate).toHaveBeenCalledTimes(2);
    expect(store.resolved.get('one')).toBe('已确认');
    expect(store.resolved.get('two')).toBe('已确认');

    store.finishResolve('one');
    store.finishResolve('two');
    expect(store.interrupted).toEqual([]);
    expect(store.open).toBe(false);
  });
});
