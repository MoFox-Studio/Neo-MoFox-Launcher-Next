// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TERMINAL_SHORTCUTS,
  emptyTerminalShortcutBindings,
  formatTerminalKeyBinding,
  isModifierKeyCode,
  isSameTerminalBinding,
  isTerminalKeyBinding,
  isTerminalShortcutBindingsShape,
  matchesTerminalBinding,
  normalizeTerminalShortcutBindings,
} from '../../../src/shared/domain/terminal-shortcuts';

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

describe('normalizeTerminalShortcutBindings', () => {
  it('keeps valid entries, refills missing or invalid ones with defaults', () => {
    const normalized = normalizeTerminalShortcutBindings({
      copy: { ctrl: true, shift: true, alt: false, meta: false, code: 'KeyY' },
      paste: { ctrl: 'yes' },
      unknownAction: { ctrl: true, shift: false, alt: false, meta: false, code: 'KeyZ' },
    });
    expect(normalized.copy).toEqual({
      ctrl: true,
      shift: true,
      alt: false,
      meta: false,
      code: 'KeyY',
    });
    // 非法与未知动作被丢弃；缺失的条目回填初始组合。
    expect(normalized.paste).toEqual(DEFAULT_TERMINAL_SHORTCUTS.paste);
    expect(normalized.selectAll).toEqual(DEFAULT_TERMINAL_SHORTCUTS.selectAll);
    expect(normalized.search).toEqual(DEFAULT_TERMINAL_SHORTCUTS.search);
    expect(normalized.clear).toEqual(DEFAULT_TERMINAL_SHORTCUTS.clear);
    expect(normalized.switchTab1).toEqual(DEFAULT_TERMINAL_SHORTCUTS.switchTab1);
    expect(normalized.switchTab2).toEqual(DEFAULT_TERMINAL_SHORTCUTS.switchTab2);
  });

  it('heals stored bindings whose main key is a modifier', () => {
    // 修复前可能存下「Ctrl+ControlLeft」这类组合；加载时回填初始组合。
    const normalized = normalizeTerminalShortcutBindings({
      copy: { ctrl: true, shift: false, alt: false, meta: false, code: 'ControlLeft' },
    });
    expect(normalized.copy).toEqual(DEFAULT_TERMINAL_SHORTCUTS.copy);
  });

  it('keeps explicit null entries as unbound', () => {
    const normalized = normalizeTerminalShortcutBindings({
      copy: null,
      paste: { ctrl: 'yes' },
    });
    // 显式 null 表示用户已清除，不回填默认组合。
    expect(normalized.copy).toBeNull();
    // 非法条目不视为显式清除，回填初始组合。
    expect(normalized.paste).toEqual(DEFAULT_TERMINAL_SHORTCUTS.paste);
  });

  it('returns default-bound record for non-object input with fresh references', () => {
    const normalized = normalizeTerminalShortcutBindings(null);
    expect(normalized.copy).toEqual(DEFAULT_TERMINAL_SHORTCUTS.copy);
    // 与种子值不共用嵌套引用，修改结果不影响种子。
    normalized.copy.code = 'KeyZ';
    expect(DEFAULT_TERMINAL_SHORTCUTS.copy.code).toBe('KeyC');
  });
});

describe('emptyTerminalShortcutBindings', () => {
  it('returns a fresh all-unbound record on every call', () => {
    const empty = emptyTerminalShortcutBindings();
    expect(empty).not.toBe(emptyTerminalShortcutBindings());
    for (const binding of Object.values(empty)) {
      expect(binding).toBeNull();
    }
  });
});

describe('matchesTerminalBinding', () => {
  it('requires modifiers and code to match exactly', () => {
    const copy = DEFAULT_TERMINAL_SHORTCUTS.copy;
    expect(matchesTerminalBinding(copy, keyEvent({ ctrlKey: true, shiftKey: true }))).toBe(true);
    // 缺少任一修饰键或多了修饰键都不命中。
    expect(matchesTerminalBinding(copy, keyEvent({ ctrlKey: true }))).toBe(false);
    expect(
      matchesTerminalBinding(copy, keyEvent({ ctrlKey: true, shiftKey: true, altKey: true })),
    ).toBe(false);
    expect(
      matchesTerminalBinding(copy, keyEvent({ ctrlKey: true, shiftKey: true, code: 'KeyV' })),
    ).toBe(false);
  });

  it('never matches an unbound (null) entry', () => {
    expect(matchesTerminalBinding(null, keyEvent({ ctrlKey: true, shiftKey: true }))).toBe(false);
  });
});

describe('isTerminalKeyBinding', () => {
  it('accepts valid bindings and rejects malformed ones', () => {
    expect(
      isTerminalKeyBinding({ ctrl: true, shift: false, alt: false, meta: false, code: 'KeyC' }),
    ).toBe(true);
    expect(
      isTerminalKeyBinding({ ctrl: true, shift: false, alt: false, meta: false, code: 'F3' }),
    ).toBe(true);
    expect(
      isTerminalKeyBinding({ ctrl: 'yes', shift: false, alt: false, meta: false, code: 'KeyC' }),
    ).toBe(false);
    expect(
      isTerminalKeyBinding({ ctrl: true, shift: false, alt: false, meta: false, code: '' }),
    ).toBe(false);
    expect(isTerminalKeyBinding('Ctrl+Shift+C')).toBe(false);
    expect(isTerminalKeyBinding(null)).toBe(false);
  });

  it('rejects bare modifier keys as the main key', () => {
    // 修饰键只能作为修饰部分；主键为修饰键的组合在归一化时回填初始值。
    expect(
      isTerminalKeyBinding({
        ctrl: true,
        shift: false,
        alt: false,
        meta: false,
        code: 'ControlLeft',
      }),
    ).toBe(false);
    expect(
      isTerminalKeyBinding({ ctrl: false, shift: false, alt: true, meta: false, code: 'AltRight' }),
    ).toBe(false);
    expect(isModifierKeyCode('ControlLeft')).toBe(true);
    expect(isModifierKeyCode('MetaRight')).toBe(true);
    expect(isModifierKeyCode('KeyC')).toBe(false);
  });
});

describe('isTerminalShortcutBindingsShape', () => {
  it('accepts partial maps with known ids and unbound (null) values', () => {
    expect(
      isTerminalShortcutBindingsShape({
        copy: { ctrl: true, shift: true, alt: false, meta: false, code: 'KeyC' },
        paste: null,
      }),
    ).toBe(true);
    expect(
      isTerminalShortcutBindingsShape({
        nope: { ctrl: true, shift: false, alt: false, meta: false, code: 'KeyC' },
      }),
    ).toBe(false);
    expect(isTerminalShortcutBindingsShape({ copy: { ctrl: 'yes' } })).toBe(false);
    expect(isTerminalShortcutBindingsShape('defaults')).toBe(false);
  });
});

describe('isSameTerminalBinding', () => {
  it('compares modifiers and code', () => {
    const binding = { ctrl: true, shift: true, alt: false, meta: false, code: 'KeyC' };
    expect(isSameTerminalBinding(binding, { ...binding })).toBe(true);
    expect(isSameTerminalBinding(binding, { ...binding, code: 'KeyV' })).toBe(false);
    expect(isSameTerminalBinding(binding, { ...binding, meta: true })).toBe(false);
  });
});

describe('formatTerminalKeyBinding', () => {
  it('renders modifiers in a stable order with readable key names', () => {
    expect(
      formatTerminalKeyBinding({ ctrl: true, shift: true, alt: false, meta: false, code: 'KeyC' }),
    ).toBe('Ctrl+Shift+C');
    expect(
      formatTerminalKeyBinding({
        ctrl: false,
        shift: false,
        alt: true,
        meta: false,
        code: 'Digit1',
      }),
    ).toBe('Alt+1');
    expect(
      formatTerminalKeyBinding({ ctrl: true, shift: true, alt: true, meta: true, code: 'F5' }),
    ).toBe('Ctrl+Alt+Shift+Meta+F5');
    expect(
      formatTerminalKeyBinding({
        ctrl: false,
        shift: false,
        alt: false,
        meta: false,
        code: 'ArrowUp',
      }),
    ).toBe('↑');
    expect(
      formatTerminalKeyBinding({
        ctrl: false,
        shift: false,
        alt: false,
        meta: false,
        code: 'Numpad3',
      }),
    ).toBe('Num3');
    expect(
      formatTerminalKeyBinding({
        ctrl: false,
        shift: false,
        alt: false,
        meta: false,
        code: 'Minus',
      }),
    ).toBe('Minus');
  });
});
