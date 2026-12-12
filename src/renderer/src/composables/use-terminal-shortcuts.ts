/**
 * 终端快捷键：为 xterm 统一构建 `attachCustomKeyEventHandler` 键盘处理器。
 * 按设置中的自定义映射（复制 / 粘贴 / 全选 / 搜索 / 清屏 / 切换日志来源）匹配按键，
 * 命中后交给使用方注入的动作执行；未命中的按键原样交还 xterm 处理。
 *
 * 没有内置默认快捷键：设置里未绑定（`null`）的动作不拦截任何按键，
 * 拿不到设置（映射为空）时整个快捷键体系保持静默，仅 Esc 关闭搜索除外。
 */
import type { TerminalShortcutBindings } from '@shared/domain/terminal-shortcuts';
import { matchesTerminalBinding } from '@shared/domain/terminal-shortcuts';

/** 终端快捷键动作集合；由使用方注入自己终端的实现。 */
export interface TerminalShortcutActions {
  /** 复制终端内容（选区或整屏日志的回退策略由实现决定）。 */
  copy(): void;
  /** 读取系统剪贴板并粘贴到终端。 */
  paste(): void;
  /** 全选当前终端内容。 */
  selectAll(): void;
  /** 清空当前日志或清屏。 */
  clear(): void;
  /** 打开或关闭搜索并聚焦输入框；仅日志页注入，未注入时搜索快捷键不生效。 */
  search?(): void;
  /** Esc 关闭搜索；返回 `true` 表示本次按键已被消费。 */
  escape?(): boolean;
  /** 自定义组合切换日志来源；返回 `true` 表示本次按键已被消费。 */
  switchTab?(index: number): boolean;
}

/** 快捷键映射来源；传 getter 可跟随设置实时更新，无需重建终端处理器。 */
export type TerminalShortcutBindingSource =
  TerminalShortcutBindings | (() => TerminalShortcutBindings);

/**
 * 判定并执行一次终端快捷键；返回 `true` 表示事件已被消费。
 * 供 xterm 处理器与窗口级兜底监听共用，保证焦点在终端外时快捷键依然可用。
 *
 * @param event - 待判定的键盘事件。
 * @param actions - 使用方注入的终端动作。
 * @param bindings - 设置中的快捷键映射；未绑定的动作不拦截按键。
 */
export function handleTerminalShortcut(
  event: KeyboardEvent,
  actions: TerminalShortcutActions,
  bindings: TerminalShortcutBindings,
): boolean {
  // 设置中的日志来源切换组合；未绑定时不拦截。
  if (actions.switchTab) {
    if (matchesTerminalBinding(bindings.switchTab1, event)) return actions.switchTab(0);
    if (matchesTerminalBinding(bindings.switchTab2, event)) return actions.switchTab(1);
  }

  // Esc：搜索打开时优先关闭搜索（非可配置快捷键），其余场景仍交给终端 / shell。
  if (event.key === 'Escape') return actions.escape?.() ?? false;

  // 复制、粘贴、全选、搜索与清屏；动作未注入时放行给终端 / shell。
  if (matchesTerminalBinding(bindings.copy, event)) {
    actions.copy();
    return true;
  }
  if (matchesTerminalBinding(bindings.paste, event)) {
    actions.paste();
    return true;
  }
  if (matchesTerminalBinding(bindings.selectAll, event)) {
    actions.selectAll();
    return true;
  }
  if (actions.search && matchesTerminalBinding(bindings.search, event)) {
    actions.search();
    return true;
  }
  if (matchesTerminalBinding(bindings.clear, event)) {
    actions.clear();
    return true;
  }
  return false;
}

/**
 * 构建 xterm 的自定义按键处理器，直接传给 `terminal.attachCustomKeyEventHandler`。
 * 返回 `false` 表示按键已被消费：xterm 不会再把它写入 PTY。
 *
 * @param actions - 使用方注入的终端动作。
 * @param bindings - 设置中的快捷键映射或其 getter；改键后无需重建终端。
 */
export function createTerminalShortcutHandler(
  actions: TerminalShortcutActions,
  bindings: TerminalShortcutBindingSource,
): (event: KeyboardEvent) => boolean {
  const resolve = typeof bindings === 'function' ? bindings : () => bindings;
  return (event: KeyboardEvent): boolean => {
    // 只在 keydown 阶段处理，避免 keyup / keypress 重复触发动作。
    if (event.type !== 'keydown') return true;
    if (!handleTerminalShortcut(event, actions, resolve())) return true;
    // 阻止浏览器默认行为（如原生粘贴命令），并拦下按键避免写入 PTY。
    event.preventDefault();
    return false;
  };
}
