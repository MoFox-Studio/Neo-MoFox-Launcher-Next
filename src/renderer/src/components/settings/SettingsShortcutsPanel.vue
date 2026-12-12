<script setup lang="ts">
// 快捷键面板：录制并持久化终端快捷键映射；行结构与控件样式复用设置面板共享模式。
import { computed, onBeforeUnmount, ref } from 'vue';
import { MofoxError } from '@shared/domain/error';
import {
  DEFAULT_TERMINAL_SHORTCUTS,
  formatTerminalKeyBinding,
  isModifierKeyCode,
  isSameTerminalBinding,
  normalizeTerminalShortcutBindings,
  type TerminalKeyBinding,
  type TerminalShortcutBindings,
  type TerminalShortcutId,
} from '@shared/domain/terminal-shortcuts';
import { useSettingsStore } from '@/stores/settings';
import { useToast } from '@/composables/use-toast';

const settingsStore = useSettingsStore();
const { show: showToast } = useToast();

/** 各动作在设置界面的展示元数据。 */
const SHORTCUT_ITEMS: ReadonlyArray<{
  id: TerminalShortcutId;
  label: string;
  desc: string;
  icon: string;
}> = [
  { id: 'copy', label: '复制', desc: '复制选中内容或整屏日志', icon: 'content_copy' },
  { id: 'paste', label: '粘贴', desc: '将系统剪贴板内容写入终端', icon: 'content_paste' },
  { id: 'selectAll', label: '全选', desc: '选中当前终端的全部内容', icon: 'select_all' },
  { id: 'search', label: '搜索', desc: '打开或关闭日志搜索（仅日志页生效）', icon: 'search' },
  { id: 'clear', label: '清屏', desc: '清空当前日志或清屏', icon: 'delete_sweep' },
  { id: 'switchTab1', label: '切换到 MoFox 日志', desc: '日志页切换日志来源', icon: 'looks_one' },
  { id: 'switchTab2', label: '切换到平台日志', desc: '日志页切换日志来源', icon: 'looks_two' },
];

const bindings = computed(() => settingsStore.settings.terminalShortcuts);

/** 正在录制新组合键的动作 ID；null 表示未在录制。 */
const recordingId = ref<TerminalShortcutId | null>(null);
const recordingError = ref<string | null>(null);
const saving = ref(false);

function bindingLabel(id: TerminalShortcutId): string {
  const binding = bindings.value[id];
  return binding ? formatTerminalKeyBinding(binding) : '未绑定';
}

function hasBinding(id: TerminalShortcutId): boolean {
  return bindings.value[id] !== null;
}

/** 当前绑定是否等于初始组合；相等时「恢复」置灰。 */
function isDefault(id: TerminalShortcutId): boolean {
  return isSameTerminalBinding(bindings.value[id], DEFAULT_TERMINAL_SHORTCUTS[id]);
}

/** 构造以指定动作为新值的完整映射补丁（记录级替换）。 */
function patchWith(
  id: TerminalShortcutId,
  binding: TerminalKeyBinding | null,
): TerminalShortcutBindings {
  const next = { ...bindings.value };
  next[id] = binding;
  return next;
}

/** 查找与目标组合冲突的其他动作；返回动作名或 null。 */
function findConflict(id: TerminalShortcutId, binding: TerminalKeyBinding): string | null {
  const item = SHORTCUT_ITEMS.find(
    (candidate) =>
      candidate.id !== id && isSameTerminalBinding(bindings.value[candidate.id], binding),
  );
  return item?.label ?? null;
}

function startRecording(id: TerminalShortcutId): void {
  recordingId.value = id;
  recordingError.value = null;
  window.addEventListener('keydown', onRecordingKeydown, true);
}

function stopRecording(): void {
  recordingId.value = null;
  recordingError.value = null;
  window.removeEventListener('keydown', onRecordingKeydown, true);
}

function onRecordingKeydown(event: KeyboardEvent): void {
  if (!recordingId.value) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat) return;
  // Esc 仅取消录制，不改变当前绑定。
  if (event.key === 'Escape') {
    stopRecording();
    return;
  }
  // 单独按下修饰键时继续等待主键，避免把 Ctrl 本身录成「Ctrl+ControlLeft」。
  if (isModifierKeyCode(event.code)) return;
  const binding: TerminalKeyBinding = {
    ctrl: event.ctrlKey,
    shift: event.shiftKey,
    alt: event.altKey,
    meta: event.metaKey,
    code: event.code,
  };
  // 纯字符按键会吞掉终端输入，必须携带 Ctrl / Alt / Meta，或使用功能键。
  if (!binding.ctrl && !binding.alt && !binding.meta && !/^F\d+$/.test(binding.code)) {
    recordingError.value = '组合键需包含 Ctrl、Alt 或 Meta 修饰键（功能键 F1–F12 除外）';
    return;
  }
  const conflict = findConflict(recordingId.value, binding);
  if (conflict) {
    recordingError.value = `与「${conflict}」的按键组合冲突，请换一个组合`;
    return;
  }
  const target = recordingId.value;
  stopRecording();
  // 与当前绑定一致时无需写盘。
  const current = bindings.value[target];
  if (current && isSameTerminalBinding(current, binding)) return;
  void save(target, binding);
}

async function save(id: TerminalShortcutId, binding: TerminalKeyBinding | null): Promise<void> {
  if (saving.value) return;
  saving.value = true;
  try {
    await settingsStore.update({ terminalShortcuts: patchWith(id, binding) });
    showToast(binding ? '快捷键已更新' : '快捷键已清除');
  } catch (error) {
    showToast(`无法保存快捷键：${describeError(error)}`);
  } finally {
    saving.value = false;
  }
}

function clearOne(id: TerminalShortcutId): void {
  void save(id, null);
}

function resetOne(id: TerminalShortcutId): void {
  void save(id, { ...DEFAULT_TERMINAL_SHORTCUTS[id] });
}

async function resetAll(): Promise<void> {
  if (saving.value) return;
  saving.value = true;
  try {
    await settingsStore.update({
      terminalShortcuts: normalizeTerminalShortcutBindings(DEFAULT_TERMINAL_SHORTCUTS),
    });
    showToast('已恢复默认快捷键');
  } catch (error) {
    showToast(`无法恢复默认快捷键：${describeError(error)}`);
  } finally {
    saving.value = false;
  }
}

function describeError(error: unknown): string {
  if (error instanceof MofoxError) return error.message;
  if (error instanceof Error) return error.message;
  return '未知错误';
}

onBeforeUnmount(stopRecording);
</script>

<template>
  <div class="settings-group">
    <section class="settings-group__card">
      <div class="settings-group__heading">
        <span class="msr">keyboard</span>
        <div>
          <h2>终端快捷键</h2>
          <p>自定义实例日志与终端的按键组合，保存后即时生效</p>
        </div>
      </div>
      <div class="settings-group__body">
        <div v-for="item in SHORTCUT_ITEMS" :key="item.id" class="settings-item">
          <span class="msr settings-item__icon">{{ item.icon }}</span>
          <div class="settings-item__body">
            <span class="settings-item__label">{{ item.label }}</span>
            <span class="settings-item__desc">{{ item.desc }}</span>
          </div>
          <button
            class="shortcut-key state-layer"
            :class="{
              'shortcut-key--recording': recordingId === item.id,
              'shortcut-key--empty': !hasBinding(item.id),
            }"
            type="button"
            :aria-label="`设置「${item.label}」快捷键`"
            @click="recordingId === item.id ? stopRecording() : startRecording(item.id)"
          >
            {{ recordingId === item.id ? '按下新组合键…' : bindingLabel(item.id) }}
          </button>
          <button
            class="text-button state-layer"
            type="button"
            :disabled="saving || !hasBinding(item.id)"
            @click="clearOne(item.id)"
          >
            清除
          </button>
          <button
            class="text-button state-layer"
            type="button"
            :disabled="saving || isDefault(item.id)"
            @click="resetOne(item.id)"
          >
            恢复
          </button>
        </div>

        <!-- 录制失败提示 -->
        <div v-if="recordingError" class="settings-note settings-note--error">
          <span class="msr settings-note__icon">error</span>
          <span>{{ recordingError }}</span>
        </div>
      </div>
    </section>

    <!-- 恢复默认 -->
    <section class="settings-group__card">
      <div class="settings-group__heading">
        <span class="msr">restart_alt</span>
        <div>
          <h2>恢复默认</h2>
          <p>重新绑定全部初始按键组合</p>
        </div>
      </div>
      <div class="settings-group__body">
        <div class="settings-item">
          <span class="msr settings-item__icon">restart_alt</span>
          <div class="settings-item__body">
            <span class="settings-item__label">恢复默认快捷键</span>
            <span class="settings-item__desc">
              重置全部按键组合为初始值（Ctrl+Shift 系列 / Alt+1、2）
            </span>
          </div>
          <button
            type="button"
            class="text-button state-layer"
            :disabled="saving"
            @click="resetAll"
          >
            {{ saving ? '恢复中…' : '恢复' }}
          </button>
        </div>

        <div class="settings-note">
          <span class="msr settings-note__icon">info</span>
          <span>点击键帽后按下新的组合键即可录制，Esc 取消录制；清除后该快捷键停用</span>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped src="./settings-panel.css"></style>
<style scoped src="./SettingsShortcutsPanel.css"></style>
