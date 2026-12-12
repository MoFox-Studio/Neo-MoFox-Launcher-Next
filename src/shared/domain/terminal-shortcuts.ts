/**
 * 终端快捷键的跨进程共享类型、初始组合与归一化逻辑。
 *
 * 按键组合持久化在 `LauncherSettings.terminalShortcuts`，运行时只读设置、不做硬编码回退：
 * `DEFAULT_TERMINAL_SHORTCUTS` 仅作为新设置数据的初始值种子，
 * 归一化时缺失或非法的条目回填初始组合，显式置 `null` 表示用户已清除、保持未绑定。
 * 此处是类型、校验/归一化与按键匹配的唯一来源，供主进程设置服务与渲染层共用。
 */

/** 终端快捷键动作的唯一标识。 */
export type TerminalShortcutId =
  'copy' | 'paste' | 'selectAll' | 'search' | 'clear' | 'switchTab1' | 'switchTab2';

/** 全部快捷键动作标识，按设置界面的展示顺序排列。 */
export const TERMINAL_SHORTCUT_IDS = [
  'copy',
  'paste',
  'selectAll',
  'search',
  'clear',
  'switchTab1',
  'switchTab2',
] as const;

/** 单个快捷键的按键组合；`code` 为 `KeyboardEvent.code` 值（如 `KeyC`、`Digit1`）。 */
export interface TerminalKeyBinding {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  code: string;
}

/** 全部终端快捷键的按键映射；`null` 表示该动作未绑定（不拦截按键）。 */
export type TerminalShortcutBindings = Record<TerminalShortcutId, TerminalKeyBinding | null>;

/**
 * 按键匹配所需的最小事件结构；渲染层的 `KeyboardEvent` 天然兼容此形状。
 * 独立定义而不引用 DOM 全局类型，保证主进程（无 DOM lib）也能通过类型检查。
 */
export interface TerminalKeyEventLike {
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  code: string;
}

/** 新设置的初始快捷键组合；仅作为设置数据的种子，运行时不做硬编码回退。 */
export const DEFAULT_TERMINAL_SHORTCUTS: Readonly<Record<TerminalShortcutId, TerminalKeyBinding>> =
  {
    copy: { ctrl: true, shift: true, alt: false, meta: false, code: 'KeyC' },
    paste: { ctrl: true, shift: true, alt: false, meta: false, code: 'KeyV' },
    selectAll: { ctrl: true, shift: true, alt: false, meta: false, code: 'KeyA' },
    search: { ctrl: true, shift: true, alt: false, meta: false, code: 'KeyF' },
    clear: { ctrl: true, shift: true, alt: false, meta: false, code: 'KeyK' },
    switchTab1: { ctrl: false, shift: false, alt: true, meta: false, code: 'Digit1' },
    switchTab2: { ctrl: false, shift: false, alt: true, meta: false, code: 'Digit2' },
  };

/** `KeyboardEvent.code` 的合法形式；覆盖字母、数字、功能键与常见命名键。 */
const KEY_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9]*$/;

/** 判断值是否为普通对象（非数组、非 null）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 判断字符串是否为合法的快捷键动作标识。 */
function isTerminalShortcutId(value: string): value is TerminalShortcutId {
  return (TERMINAL_SHORTCUT_IDS as readonly string[]).includes(value);
}

/** 左右修饰键的 `KeyboardEvent.code`；修饰键只能作为组合的修饰部分，不能作为主键。 */
const MODIFIER_KEY_CODES: ReadonlySet<string> = new Set([
  'ControlLeft',
  'ControlRight',
  'ShiftLeft',
  'ShiftRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
]);

/**
 * 判断按键码是否为左右修饰键；录制时单独按下修饰键应继续等待主键。
 *
 * @param code - `KeyboardEvent.code` 值。
 * @returns 是修饰键时返回 `true`。
 */
export function isModifierKeyCode(code: string): boolean {
  return MODIFIER_KEY_CODES.has(code);
}

/**
 * 判断值是否为合法的按键组合。
 *
 * 主键为修饰键本身（如 `ControlLeft`）的组合没有意义，视为非法，
 * 归一化时会回填初始组合，避免持久化「Ctrl+ControlLeft」这类无效绑定。
 *
 * @param value - 待判断的值。
 * @returns 形状与取值合法时返回 `true`。
 */
export function isTerminalKeyBinding(value: unknown): value is TerminalKeyBinding {
  if (!isRecord(value)) return false;
  return (
    typeof value.ctrl === 'boolean' &&
    typeof value.shift === 'boolean' &&
    typeof value.alt === 'boolean' &&
    typeof value.meta === 'boolean' &&
    typeof value.code === 'string' &&
    KEY_CODE_PATTERN.test(value.code) &&
    !MODIFIER_KEY_CODES.has(value.code)
  );
}

/**
 * 判断值是否满足快捷键映射的形状（宽松校验）。
 *
 * 仅要求出现的动作标识合法且其绑定合法或为 `null`；缺失的动作在归一化时记为未绑定。
 *
 * @param value - 待判断的值。
 * @returns 形状合法时返回 `true`。
 */
export function isTerminalShortcutBindingsShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return Object.keys(value).every(
    (key) => isTerminalShortcutId(key) && (value[key] === null || isTerminalKeyBinding(value[key])),
  );
}

/**
 * 将任意来源数据归一化为完整的快捷键映射。
 *
 * 非法与未知的动作被丢弃；缺失或非法的条目回填初始组合，
 * 显式置 `null` 表示用户已清除该快捷键，保持未绑定。
 *
 * @param source - 待归一化的原始数据。
 * @returns 字段完整的快捷键映射（全新对象，不与种子值共用引用）。
 */
export function normalizeTerminalShortcutBindings(source: unknown): TerminalShortcutBindings {
  const record = isRecord(source) ? source : {};
  const result = {} as TerminalShortcutBindings;
  for (const id of TERMINAL_SHORTCUT_IDS) {
    const raw = record[id];
    if (isTerminalKeyBinding(raw)) result[id] = { ...raw };
    // 显式 null 表示用户清除；缺失或非法时回填初始组合。
    else if (raw === null) result[id] = null;
    else result[id] = { ...DEFAULT_TERMINAL_SHORTCUTS[id] };
  }
  return result;
}

/**
 * 构造全部动作都未绑定的空映射。
 *
 * 表示「没有任何绑定」的静默状态：空映射下终端不拦截任何快捷键组合。
 *
 * @returns 全部为 `null` 的全新映射。
 */
export function emptyTerminalShortcutBindings(): TerminalShortcutBindings {
  const result = {} as TerminalShortcutBindings;
  for (const id of TERMINAL_SHORTCUT_IDS) result[id] = null;
  return result;
}

/**
 * 判断按键事件是否命中绑定；修饰键与 `code` 必须完全一致。
 *
 * @param binding - 持久化的按键组合；`null` 表示未绑定，恒不命中。
 * @param event - 待匹配的键盘事件。
 * @returns 命中时返回 `true`。
 */
export function matchesTerminalBinding(
  binding: TerminalKeyBinding | null,
  event: TerminalKeyEventLike,
): boolean {
  if (!binding) return false;
  return (
    binding.ctrl === event.ctrlKey &&
    binding.shift === event.shiftKey &&
    binding.alt === event.altKey &&
    binding.meta === event.metaKey &&
    binding.code === event.code
  );
}

/**
 * 判断两条绑定是否为相同的按键组合。
 *
 * @param a - 第一条绑定；`null` 表示未绑定。
 * @param b - 第二条绑定；`null` 表示未绑定。
 * @returns 双方均非空且完全一致时返回 `true`。
 */
export function isSameTerminalBinding(
  a: TerminalKeyBinding | null,
  b: TerminalKeyBinding | null,
): boolean {
  if (!a || !b) return false;
  return (
    a.ctrl === b.ctrl &&
    a.shift === b.shift &&
    a.alt === b.alt &&
    a.meta === b.meta &&
    a.code === b.code
  );
}

/** 特殊按键的展示名；未收录的按键回退到 `KeyboardEvent.code` 原文。 */
const KEY_LABELS: Readonly<Record<string, string>> = {
  ArrowUp: '↑',
  ControlLeft: 'Ctrl',
  ControlRight: 'Ctrl',
  ShiftLeft: 'Shift',
  ShiftRight: 'Shift',
  AltLeft: 'Alt',
  AltRight: 'Alt',
  MetaLeft: 'Meta',
  MetaRight: 'Meta',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Backspace: 'Backspace',
  Enter: 'Enter',
  Escape: 'Esc',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Insert: 'Insert',
  Delete: 'Delete',
  Space: 'Space',
  Tab: 'Tab',
};

/** 将 `KeyboardEvent.code` 转为可读键名（`KeyC` → C、`Digit1` → 1、`Numpad3` → Num3）。 */
function keyLabel(code: string): string {
  if (KEY_LABELS[code]) return KEY_LABELS[code];
  const letter = /^Key([A-Z0-9])$/.exec(code);
  if (letter) return letter[1];
  const digit = /^Digit(\d)$/.exec(code);
  if (digit) return digit[1];
  const numpad = /^Numpad(\w+)$/.exec(code);
  if (numpad) return `Num${numpad[1]}`;
  return code;
}

/**
 * 将按键组合格式化为展示文本，如 `Ctrl+Shift+C`。
 *
 * @param binding - 待格式化的按键组合；`null` 表示未绑定，返回空字符串。
 * @returns 修饰键在前、主键在后的展示文本。
 */
export function formatTerminalKeyBinding(binding: TerminalKeyBinding | null): string {
  if (!binding) return '';
  const parts: string[] = [];
  if (binding.ctrl) parts.push('Ctrl');
  if (binding.alt) parts.push('Alt');
  if (binding.shift) parts.push('Shift');
  if (binding.meta) parts.push('Meta');
  parts.push(keyLabel(binding.code));
  return parts.join('+');
}
