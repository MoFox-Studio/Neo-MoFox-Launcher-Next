// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  createTerminalShortcutHandler,
  handleTerminalShortcut,
  type TerminalShortcutActions,
} from '../../../../src/renderer/src/composables/use-terminal-shortcuts';
import {
  emptyTerminalShortcutBindings,
  type TerminalKeyBinding,
  type TerminalShortcutBindings,
} from '../../../../src/shared/domain/terminal-shortcuts';

/** 构造最小可用的 KeyboardEvent；修饰键与 code 可按用例覆盖。 */
function keyEvent(options: Partial<KeyboardEvent> = {}): KeyboardEvent {
  const { type = 'keydown', ...init } = options;
  return new KeyboardEvent(type, {
    key: 'c',
    code: 'KeyC',
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...init,
  });
}

/** 记录调用情况的空动作集合。 */
function createActions(): TerminalShortcutActions {
  return {
    copy: vi.fn(),
    paste: vi.fn(),
    selectAll: vi.fn(),
    clear: vi.fn(),
    search: vi.fn(),
    escape: vi.fn(() => false),
    switchTab: vi.fn(() => true),
  };
}

const COPY: TerminalKeyBinding = {
  ctrl: true,
  shift: true,
  alt: false,
  meta: false,
  code: 'KeyC',
};
const PASTE: TerminalKeyBinding = {
  ctrl: true,
  shift: true,
  alt: false,
  meta: false,
  code: 'KeyV',
};
const CLEAR: TerminalKeyBinding = {
  ctrl: true,
  shift: true,
  alt: false,
  meta: false,
  code: 'KeyK',
};

describe('handleTerminalShortcut', () => {
  it('matches configured combos', () => {
    const actions = createActions();
    const bindings: TerminalShortcutBindings = {
      ...emptyTerminalShortcutBindings(),
      copy: COPY,
      paste: PASTE,
      clear: CLEAR,
    };
    expect(
      handleTerminalShortcut(keyEvent({ ctrlKey: true, shiftKey: true }), actions, bindings),
    ).toBe(true);
    expect(actions.copy).toHaveBeenCalledOnce();
    expect(
      handleTerminalShortcut(
        keyEvent({ ctrlKey: true, shiftKey: true, code: 'KeyV' }),
        actions,
        bindings,
      ),
    ).toBe(true);
    expect(actions.paste).toHaveBeenCalledOnce();
    expect(
      handleTerminalShortcut(
        keyEvent({ ctrlKey: true, shiftKey: true, code: 'KeyK' }),
        actions,
        bindings,
      ),
    ).toBe(true);
    expect(actions.clear).toHaveBeenCalledOnce();
  });

  it('does not intercept anything when bindings are unbound (no defaults)', () => {
    const actions = createActions();
    const bindings = emptyTerminalShortcutBindings();
    expect(
      handleTerminalShortcut(keyEvent({ ctrlKey: true, shiftKey: true }), actions, bindings),
    ).toBe(false);
    expect(actions.copy).not.toHaveBeenCalled();
    // 旧默认的 Alt+1 切换也不再自动生效。
    expect(
      handleTerminalShortcut(
        keyEvent({ code: 'Digit1', altKey: true, key: '1' }),
        actions,
        bindings,
      ),
    ).toBe(false);
    expect(actions.switchTab).not.toHaveBeenCalled();
  });

  it('skips the search action when it is not injected', () => {
    const actions = createActions();
    delete actions.search;
    const bindings = { ...emptyTerminalShortcutBindings(), search: { ...COPY, code: 'KeyF' } };
    expect(
      handleTerminalShortcut(
        keyEvent({ ctrlKey: true, shiftKey: true, code: 'KeyF' }),
        actions,
        bindings,
      ),
    ).toBe(false);
  });

  it('still closes the search with Escape even when everything is unbound', () => {
    const actions = createActions();
    actions.escape = vi.fn(() => true);
    expect(
      handleTerminalShortcut(
        keyEvent({ key: 'Escape', code: 'Escape' }),
        actions,
        emptyTerminalShortcutBindings(),
      ),
    ).toBe(true);
    expect(actions.escape).toHaveBeenCalledOnce();
  });

  it('honors custom tab bindings', () => {
    const actions = createActions();
    const bindings: TerminalShortcutBindings = {
      ...emptyTerminalShortcutBindings(),
      switchTab1: { ctrl: false, shift: false, alt: true, meta: false, code: 'Digit9' },
    };
    expect(
      handleTerminalShortcut(
        keyEvent({ code: 'Digit9', altKey: true, key: '9' }),
        actions,
        bindings,
      ),
    ).toBe(true);
    expect(actions.switchTab).toHaveBeenCalledWith(0);
  });

  it('honors custom bindings passed by the caller', () => {
    const actions = createActions();
    const bindings: TerminalShortcutBindings = {
      ...emptyTerminalShortcutBindings(),
      copy: { ctrl: true, shift: true, alt: true, meta: false, code: 'KeyY' },
    };
    // 未绑定的旧组合不再命中。
    expect(
      handleTerminalShortcut(keyEvent({ ctrlKey: true, shiftKey: true }), actions, bindings),
    ).toBe(false);
    // 新组合命中复制。
    expect(
      handleTerminalShortcut(
        keyEvent({ ctrlKey: true, shiftKey: true, altKey: true, code: 'KeyY' }),
        actions,
        bindings,
      ),
    ).toBe(true);
    expect(actions.copy).toHaveBeenCalledOnce();
  });
});

describe('createTerminalShortcutHandler', () => {
  it('consumes matched keys and prevents the default behavior', () => {
    const actions = createActions();
    const handler = createTerminalShortcutHandler(actions, () => ({
      ...emptyTerminalShortcutBindings(),
      copy: COPY,
    }));
    const event = keyEvent({ ctrlKey: true, shiftKey: true });
    const preventDefault = vi.spyOn(event, 'preventDefault');
    expect(handler(event)).toBe(false);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(actions.copy).toHaveBeenCalledOnce();
  });

  it('passes unmatched and non-keydown events through to xterm', () => {
    const actions = createActions();
    const handler = createTerminalShortcutHandler(actions, () => emptyTerminalShortcutBindings());
    expect(handler(keyEvent({ ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(handler(keyEvent({ type: 'keyup' } as Partial<KeyboardEvent>))).toBe(true);
    expect(actions.copy).not.toHaveBeenCalled();
  });

  it('resolves bindings lazily so configuration applies without recreating terminals', () => {
    const actions = createActions();
    let bindings: TerminalShortcutBindings = emptyTerminalShortcutBindings();
    const handler = createTerminalShortcutHandler(actions, () => bindings);
    // 未配置时完全静默：模拟拿不到设置 / 尚未绑定的状态。
    expect(handler(keyEvent({ ctrlKey: true, shiftKey: true }))).toBe(true);
    // 模拟用户在设置中绑定：同一处理器立即生效。
    bindings = { ...bindings, copy: COPY };
    expect(handler(keyEvent({ ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(actions.copy).toHaveBeenCalledOnce();
  });
});
