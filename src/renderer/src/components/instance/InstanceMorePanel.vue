<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { BotPlatformMetadata } from '@shared/domain/bot-platform';
import type {
  Instance,
  InstanceFolderKind,
  InstalledPlatform,
  InstanceRemovalMode,
} from '@shared/domain/instance';
import { mofoxApi } from '@/services/mofox-api';
import { useInstancesStore } from '@/stores/instances';
import { useToast } from '@/composables/use-toast';
import BaseDialog from '@/components/ui/BaseDialog.vue';
import ErrorDialog from '@/components/ui/ErrorDialog.vue';

// 更多面板：文件系统操作、自动启动开关与实例信息修改入口。
const props = defineProps<{
  instance: Instance;
  platforms: BotPlatformMetadata[];
}>();

const emit = defineEmits<{
  deleted: [];
  home: [];
}>();

const instancesStore = useInstancesStore();
const { show: showToast } = useToast();

// 弹窗打开时的原平台快照：切走再切回原平台时恢复实例原有元数据，而不是默认值。
const originalPlatform = ref<{ id: string; metadata: Record<string, string> } | null>(null);

const editOpen = ref(false);
const mofoxDir = ref('');
const venvDir = ref('');
const platformId = ref('');
const platformDir = ref('');
const metadataGithub = ref('');
const metadataPattern = ref('');
const autoStart = ref(false);
const saving = ref(false);
const validating = ref(false);
const pendingRemove = ref(false);
const removing = ref(false);
// 「删除文件」的两段式确认：第一次点击只进入待确认态，再次点击才真正删除。
const filesConfirmPending = ref(false);
// 删除失败弹窗：携带可读描述、堆栈日志与所选模式，支持原地重试或返回主页面。
const removeError = ref<{
  description: string;
  stack?: string;
  mode: InstanceRemovalMode;
} | null>(null);

/** 外部 venv 路径：仅在 venv 位于主程序目录之外时于删除弹窗展示（内部 venv 随主程序一起删除）。 */
const externalVenvDir = computed(() => {
  const venv = props.instance.venvDir?.trim() ?? '';
  const mofox = props.instance.mofoxInstallDir?.trim() ?? '';
  if (!venv || !mofox) return '';
  const normalize = (value: string) => value.replace(/[\\/]+$/, '').toLowerCase();
  return normalize(venv).startsWith(normalize(mofox)) ? '' : venv;
});

const mofoxDirError = ref('');
const venvDirError = ref('');
const platformDirError = ref('');
const metadataGithubError = ref('');
const metadataPatternError = ref('');
const checkingMofoxDir = ref(false);
const checkingVenvDir = ref(false);
const checkingPlatformDir = ref(false);

const showMofoxDirError = computed(() => mofoxDirError.value !== '');
const showVenvDirError = computed(() => venvDirError.value !== '');
const showPlatformDirError = computed(() => platformDirError.value !== '');
const showMetadataGithubError = computed(() => metadataGithubError.value !== '');
const showMetadataPatternError = computed(() => metadataPatternError.value !== '');

/** 当前选中的平台元数据声明；用于在提示文字中展示默认元数据值。 */
const selectedPlatformDefaults = computed(() => {
  if (!platformId.value) return null;
  return props.platforms.find((p) => p.id === platformId.value)?.defaultMetadata ?? null;
});

/** 按主程序目录推断默认的虚拟环境路径（uv 虚拟环境固定为 `.venv`）。 */
function defaultVenvDirFor(mofoxDirValue: string): string {
  return mofoxDirValue ? `${mofoxDirValue.replace(/[\\/]+$/, '')}\\.venv` : '';
}

// 主程序路径变化时，若虚拟环境仍跟随旧主程序目录的默认 .venv，则自动切换。
function followVenvDefaultIfNeeded(nextMofox: string): void {
  const current = venvDir.value.trim();
  const previousDefault = defaultVenvDirFor(mofoxDir.value.trim());
  if (!current || current === previousDefault) {
    venvDir.value = defaultVenvDirFor(nextMofox);
  }
}

// 用户在输入框内修改主程序路径时同样触发自动跟随。
watch(mofoxDir, (next, previous) => {
  const nextTrimmed = next.trim();
  const previousTrimmed = previous?.trim() ?? '';
  if (!nextTrimmed || nextTrimmed === previousTrimmed) return;
  const previousDefault = defaultVenvDirFor(previousTrimmed);
  const currentVenv = venvDir.value.trim();
  if (!currentVenv || currentVenv === previousDefault) {
    venvDir.value = defaultVenvDirFor(nextTrimmed);
  }
});

// 平台选项与选中值必须在同一次渲染同时就绪，否则 Material 下拉框不会展示已选值。
const platformSelectKey = computed(() => 'ready');

const platformLabel = computed(() => {
  const id = platformId.value;
  if (!id) return '未安装';
  return props.platforms.find((p) => p.id === id)?.name ?? id;
});

function syncForm(): void {
  mofoxDir.value = props.instance.mofoxInstallDir;
  venvDir.value = props.instance.venvDir || defaultVenvDirFor(props.instance.mofoxInstallDir);
  platformId.value = props.instance.platform?.id ?? '';
  platformDir.value = props.instance.platform?.installDir ?? '';
  // 元数据字段只展示编辑器关心的两个键；其余键在保存时原样保留。
  metadataGithub.value = props.instance.platform?.metadata?.['github'] ?? '';
  metadataPattern.value = props.instance.platform?.metadata?.['assetPattern'] ?? '';
  autoStart.value = props.instance.autoStart;
}

function openEditDialog(): void {
  syncForm();
  mofoxDirError.value = '';
  venvDirError.value = '';
  platformDirError.value = '';
  metadataGithubError.value = '';
  metadataPatternError.value = '';
  // 记录打开弹窗时的平台与元数据副本，供「切回原平台」时恢复原值。
  originalPlatform.value = props.instance.platform?.id
    ? { id: props.instance.platform.id, metadata: { ...(props.instance.platform.metadata ?? {}) } }
    : null;
  editOpen.value = true;
}

function closeEditDialog(): void {
  editOpen.value = false;
}

function onPlatformChange(event: Event): void {
  platformId.value = (event.target as HTMLSelectElement).value;
  // 平台种类切换后旧平台路径不再有效，必须清空等待用户重新指定。
  platformDir.value = '';
  platformDirError.value = '';
  // 切回弹窗打开时的原平台：恢复实例原有元数据（保护自定义 fork 地址不被默认值
  // 覆盖）；切到其他平台：预填该平台的默认元数据，与全新安装写入的内容一致。
  const source =
    originalPlatform.value?.id === platformId.value
      ? originalPlatform.value.metadata
      : props.platforms.find((p) => p.id === platformId.value)?.defaultMetadata;
  metadataGithub.value = source?.['github'] ?? '';
  metadataPattern.value = source?.['assetPattern'] ?? '';
  metadataGithubError.value = '';
  metadataPatternError.value = '';
}

function onMofoxDirFocus(): void {
  mofoxDirError.value = '';
}

function onVenvDirFocus(): void {
  venvDirError.value = '';
}

function onPlatformDirFocus(): void {
  platformDirError.value = '';
}

async function validateVenvDir(): Promise<boolean> {
  const value = venvDir.value.trim();
  if (!value) {
    venvDirError.value = '虚拟环境路径不能为空';
    return false;
  }
  venvDirError.value = '';
  checkingVenvDir.value = true;
  try {
    const check = await mofoxApi.inspectVenvPath(value);
    if (!check.absolute) venvDirError.value = '请输入绝对路径';
    else if (check.exists && !check.isDirectory) venvDirError.value = '必须是目录';
  } catch (error) {
    venvDirError.value = error instanceof Error ? error.message : '目录校验失败，请稍后重试';
  } finally {
    checkingVenvDir.value = false;
  }
  return venvDirError.value === '';
}

async function validateMofoxDir(): Promise<boolean> {
  const value = mofoxDir.value.trim();
  if (!value) {
    mofoxDirError.value = '主程序路径不能为空';
    return false;
  }
  mofoxDirError.value = '';
  checkingMofoxDir.value = true;
  try {
    const check = await mofoxApi.inspectImportPath(value);
    if (!check.absolute) mofoxDirError.value = '请输入绝对路径';
    else if (!check.exists) mofoxDirError.value = '目录不存在';
    else if (!check.isDirectory) mofoxDirError.value = '必须是目录';
    else if (!check.mainPyExists)
      mofoxDirError.value = '不是有效的 Neo-MoFox 安装目录（缺少 main.py）';
  } catch {
    mofoxDirError.value = '目录校验失败，请稍后重试';
  } finally {
    checkingMofoxDir.value = false;
  }
  return mofoxDirError.value === '';
}

async function validatePlatformDir(): Promise<boolean> {
  if (!platformId.value) return true;
  const value = platformDir.value.trim();
  if (!value) {
    platformDirError.value = '平台安装目录不能为空';
    return false;
  }
  platformDirError.value = '';
  checkingPlatformDir.value = true;
  try {
    const check = await mofoxApi.inspectPlatformImportPath(platformId.value, value);
    if (!check.absolute) platformDirError.value = '请输入绝对路径';
    else if (!check.exists) platformDirError.value = '目录不存在';
    else if (!check.isDirectory) platformDirError.value = '必须是目录';
    else if (!check.valid) platformDirError.value = '不是有效的平台安装目录';
  } catch {
    platformDirError.value = '目录校验失败，请稍后重试';
  } finally {
    checkingPlatformDir.value = false;
  }
  return platformDirError.value === '';
}

/** 校验元数据字段：GitHub 地址需可被主进程解析，资产名正则需能编译。留空表示回退默认值。 */
function validateMetadata(): boolean {
  metadataGithubError.value = '';
  metadataPatternError.value = '';
  const github = metadataGithub.value.trim();
  if (github && !github.startsWith('https://github.com/')) {
    metadataGithubError.value = 'GitHub 仓库地址必须以 https://github.com/ 开头';
  }
  const pattern = metadataPattern.value.trim();
  if (pattern) {
    try {
      new RegExp(pattern);
    } catch {
      metadataPatternError.value = '不是有效的正则表达式';
    }
  }
  return metadataGithubError.value === '' && metadataPatternError.value === '';
}

async function browseDirectory(target: 'mofox' | 'venv' | 'platform'): Promise<void> {
  const defaultPath =
    target === 'mofox'
      ? mofoxDir.value || undefined
      : target === 'venv'
        ? venvDir.value || defaultVenvDirFor(mofoxDir.value.trim()) || undefined
        : platformDir.value || undefined;
  const picked = await mofoxApi.pickDirectory({
    title:
      target === 'mofox'
        ? '选择 MoFox 安装目录'
        : target === 'venv'
          ? '选择虚拟环境目录'
          : '选择平台安装目录',
    defaultPath,
  });
  if (!picked) return;
  if (target === 'mofox') {
    followVenvDefaultIfNeeded(picked);
    mofoxDir.value = picked;
  } else if (target === 'venv') {
    venvDir.value = picked;
    venvDirError.value = '';
  } else {
    platformDir.value = picked;
  }
}

/** 快捷打开的实例文件夹条目形状；`disabled` 为 true 时按钮置灰。 */
interface FolderEntry {
  kind: InstanceFolderKind;
  icon: string;
  label: string;
  desc: string;
  disabled: boolean;
}

/** 固定的实例文件夹入口；具体路径由主进程按安装目录解析，仅做存在性校验。 */
const FOLDERS: FolderEntry[] = [
  {
    kind: 'config',
    icon: 'settings',
    label: '打开配置文件夹',
    desc: '查看 Neo-MoFox 的 config 配置目录（core.toml 等）',
    disabled: false,
  },
  {
    kind: 'plugins',
    icon: 'extension',
    label: '打开插件文件夹',
    desc: '查看 plugins 插件目录，可放入 .mfp 插件包',
    disabled: false,
  },
  {
    kind: 'data',
    icon: 'database',
    label: '打开数据文件夹',
    desc: '查看 data 数据目录（运行数据与数据库）',
    disabled: false,
  },
  {
    kind: 'install',
    icon: 'folder_open',
    label: '打开实例文件夹',
    desc: '查看 Neo-MoFox 本体安装目录（main.py 所在位置）',
    disabled: false,
  },
];

/** 渲染用的完整入口清单；平台目录入口始终展示，未安装平台适配器时置灰。 */
const folders = computed<FolderEntry[]>(() => {
  const platform = props.instance.platform;
  const platformDir = platform?.installDir?.trim() ?? '';
  const name = platform?.id
    ? (props.platforms.find((candidate) => candidate.id === platform.id)?.name ?? platform.id)
    : '';
  return [
    ...FOLDERS,
    {
      kind: 'platform',
      icon: 'smart_toy',
      label: '打开平台文件夹',
      desc: platformDir
        ? `查看平台适配器 ${name} 的安装目录`
        : '未安装平台适配器，可在「修改实例信息」中配置',
      disabled: !platformDir,
    },
  ];
});

async function openFolder(kind: InstanceFolderKind): Promise<void> {
  try {
    await mofoxApi.openInstanceFolder(props.instance.id, kind);
  } catch (error) {
    showToast(`打开文件夹失败: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function toggleAutoStart(): Promise<void> {
  const next = !autoStart.value;
  autoStart.value = next;
  try {
    await instancesStore.update(props.instance.id, { autoStart: next });
    showToast(next ? '已开启自动运行' : '已关闭自动运行');
  } catch (error) {
    autoStart.value = !next;
    showToast(`保存失败: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function toggleFavorite(): Promise<void> {
  const next = !(props.instance.extra?.isLike === true);
  try {
    await instancesStore.update(props.instance.id, { extra: { isLike: next } });
    showToast(next ? '已加入收藏' : '已取消收藏');
  } catch (error) {
    showToast(`保存失败: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function requestRemove(): void {
  pendingRemove.value = true;
}

function cancelRemove(): void {
  pendingRemove.value = false;
}

// 弹窗打开时把焦点放在“仅移除记录”上：回车盲按只会移除记录，文件仍在磁盘可再处理。
const keepRecordButton = ref<HTMLButtonElement | null>(null);

watch(pendingRemove, (open) => {
  if (!open) {
    // 弹窗关闭时撤销「删除文件」的待确认态，避免下次打开残留。
    filesConfirmPending.value = false;
    return;
  }
  void nextTick(() => keepRecordButton.value?.focus());
});

// 「删除文件」按钮的两段式确认：第一次点击仅进入待确认态，再次点击才执行删除。
function confirmRemoveFiles(): void {
  if (removing.value) return;
  if (!filesConfirmPending.value) {
    filesConfirmPending.value = true;
    return;
  }
  void confirmRemove('files');
}

async function confirmRemove(mode: InstanceRemovalMode): Promise<void> {
  if (removing.value) return;
  removing.value = true;
  try {
    await instancesStore.remove(props.instance.id, mode);
  } catch (error) {
    // 失败时关闭确认弹窗，改用带日志的错误弹窗；记录所选模式供「重试」复用。
    pendingRemove.value = false;
    removeError.value = {
      description: error instanceof Error ? error.message : String(error),
      ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
      mode,
    };
    return;
  } finally {
    removing.value = false;
  }
  pendingRemove.value = false;
  // 全局轻提示在路由切回主页面后依然可见，正好在回到主页面时展示。
  showToast(mode === 'files' ? '实例及文件已删除' : '已移除实例记录');
  emit('deleted');
}

// 重新打开确认弹窗并以忙碌态重试上一次失败的模式。
function retryRemove(): void {
  const mode = removeError.value?.mode;
  if (!mode || removing.value) return;
  removeError.value = null;
  pendingRemove.value = true;
  void confirmRemove(mode);
}

// 放弃重试，送回主页面。
function goHomeAfterError(): void {
  removeError.value = null;
  emit('home');
}

async function save(): Promise<void> {
  if (saving.value || validating.value) return;
  validating.value = true;
  try {
    const mofoxValid = await validateMofoxDir();
    const venvValid = await validateVenvDir();
    const platformValid = await validatePlatformDir();
    const metadataValid = validateMetadata();
    if (!mofoxValid || !venvValid || !platformValid || !metadataValid) return;
  } finally {
    validating.value = false;
  }
  saving.value = true;
  try {
    const currentPlatform = props.instance.platform;
    const platformChanged = platformId.value !== (currentPlatform?.id ?? '');
    // 平台种类变化时旧版本号不再可信，置空；仅改路径时保留原版本。
    const platform: InstalledPlatform | null = platformId.value
      ? {
          id: platformId.value,
          installDir: platformDir.value,
          version: platformChanged ? null : (currentPlatform?.version ?? null),
          // 平台种类变化时按编辑框当前值写入全新元数据；仅改路径时在原元数据上
          // 覆盖编辑过的键、保留其余键，清空的键直接删除（运行时回退平台默认值）。
          metadata: buildPlatformMetadata(
            platformChanged ? null : (currentPlatform?.metadata ?? null),
          ),
        }
      : null;
    await instancesStore.update(props.instance.id, {
      mofoxInstallDir: mofoxDir.value,
      venvDir: venvDir.value,
      platform,
    });
    editOpen.value = false;
    syncForm();
    showToast('实例配置已保存');
  } catch (error) {
    showToast(`保存失败: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    saving.value = false;
  }
}

/**
 * 以原元数据（或全新空表）为基础套用编辑框的值：GitHub 地址与资产名正则填入对应键，
 * 清空则移除键，让运行时回退到平台默认元数据；其余键原样保留。
 */
function buildPlatformMetadata(base: Record<string, string> | null): Record<string, string> {
  const metadata: Record<string, string> = { ...(base ?? {}) };
  const github = metadataGithub.value.trim();
  const pattern = metadataPattern.value.trim();
  if (github) metadata['github'] = github;
  else delete metadata['github'];
  if (pattern) metadata['assetPattern'] = pattern;
  else delete metadata['assetPattern'];
  return metadata;
}

// 弹窗打开时保留用户的编辑内容，实例变化只在弹窗关闭时回填。
watch(
  () => props.instance,
  () => {
    if (editOpen.value) return;
    syncForm();
  },
);
</script>

<template>
  <section class="manage-group">
    <div class="manage-group__card">
      <div class="manage-group__heading">
        <span class="msr">more_horiz</span>
        <div>
          <h2>更多</h2>
          <p>实例配置与文件操作</p>
        </div>
      </div>
      <div class="manage-group__body">
        <div class="settings-item">
          <span class="msr settings-item__icon" aria-hidden="true">tune</span>
          <div class="settings-item__body">
            <span class="settings-item__label">修改实例信息</span>
            <span class="settings-item__desc">修改平台种类、安装路径与平台元数据</span>
          </div>
          <button class="btn btn--tonal state-layer" type="button" @click="openEditDialog">
            修改
          </button>
        </div>

        <div class="settings-item">
          <span class="msr settings-item__icon" aria-hidden="true">favorite</span>
          <div class="settings-item__body">
            <span class="settings-item__label">收藏实例</span>
            <span class="settings-item__desc">收藏的实例会展示在主界面并特别标注</span>
          </div>
          <div
            class="md-switch"
            role="switch"
            :aria-checked="instance.extra?.isLike === true"
            :class="{ 'md-switch--checked': instance.extra?.isLike === true }"
            @click="toggleFavorite"
          >
            <div class="md-switch__thumb"></div>
          </div>
        </div>

        <div v-for="folder in folders" :key="folder.kind" class="settings-item">
          <span class="msr settings-item__icon" aria-hidden="true">{{ folder.icon }}</span>
          <div class="settings-item__body">
            <span class="settings-item__label">{{ folder.label }}</span>
            <span class="settings-item__desc">{{ folder.desc }}</span>
          </div>
          <button
            class="btn btn--tonal state-layer"
            type="button"
            :disabled="folder.disabled"
            @click="openFolder(folder.kind)"
          >
            打开
          </button>
        </div>

        <div class="settings-item">
          <span class="msr settings-item__icon settings-item__icon--danger" aria-hidden="true"
            >delete</span
          >
          <div class="settings-item__body">
            <span class="settings-item__label">删除实例</span>
            <span class="settings-item__desc">停止进程并移除实例，可选择是否连文件一起删除</span>
          </div>
          <button class="btn btn--danger state-layer" type="button" @click="requestRemove">
            删除
          </button>
        </div>

        <div v-if="false" class="settings-item">
          <span class="msr settings-item__icon" aria-hidden="true">power</span>
          <div class="settings-item__body">
            <span class="settings-item__label">启动器启动时自动运行</span>
            <span class="settings-item__desc">应用启动后自动启动此实例</span>
          </div>
          <div
            class="md-switch"
            role="switch"
            :aria-checked="autoStart"
            :class="{ 'md-switch--checked': autoStart }"
            @click="toggleAutoStart"
          >
            <div class="md-switch__thumb"></div>
          </div>
        </div>
      </div>
    </div>
  </section>

  <!-- 修改实例信息弹窗：可修改平台种类与安装路径；实例名称改在信息查看面板内联编辑 -->
  <BaseDialog
    :open="editOpen"
    title="修改实例信息"
    :width="480"
    :dismissible="!saving && !validating"
    @close="closeEditDialog"
  >
    <form class="edit-form" @submit.prevent="save">
      <div class="form-group">
        <md-outlined-select
          :key="platformSelectKey"
          class="platform-select"
          label="平台种类"
          :value="platformId"
          @change="onPlatformChange"
        >
          <!-- Material Web Components 使用原生具名插槽，而不是 Vue 模板插槽。 -->
          <!-- eslint-disable vue/no-deprecated-slot-attribute -->
          <md-select-option value="">
            <div slot="headline">不安装平台</div>
          </md-select-option>
          <md-select-option v-for="p in platforms" :key="p.id" :value="p.id">
            <div slot="headline">{{ p.name }}</div>
          </md-select-option>
          <!-- eslint-enable vue/no-deprecated-slot-attribute -->
        </md-outlined-select>
        <p class="field__support">
          当前平台：{{ platformLabel }}。切换平台种类后必须重新指定平台安装目录。
        </p>
      </div>

      <div class="form-group">
        <div class="form-row">
          <label class="field field--grow" :class="{ 'field--error': showMofoxDirError }">
            <input
              v-model="mofoxDir"
              class="field__input"
              type="text"
              placeholder=" "
              @focus="onMofoxDirFocus"
            />
            <span class="field__label">主程序路径</span>
          </label>
          <button
            class="icon-btn icon-btn--browse state-layer"
            type="button"
            title="浏览目录"
            aria-label="浏览 MoFox 安装目录"
            @click="browseDirectory('mofox')"
          >
            <span class="msr" aria-hidden="true">folder_open</span>
          </button>
        </div>
        <Transition name="field-error" mode="out-in">
          <p v-if="showMofoxDirError" key="error" class="field__support field__support--error">
            {{ mofoxDirError }}
          </p>
          <p v-else key="hint" class="field__support">
            <template v-if="checkingMofoxDir">正在校验目录…</template>
            <template v-else>Neo-MoFox 本体所在目录，运行时据此启动 main.py。</template>
          </p>
        </Transition>
      </div>

      <div class="form-group">
        <div class="form-row">
          <label class="field field--grow" :class="{ 'field--error': showVenvDirError }">
            <input
              v-model="venvDir"
              class="field__input"
              type="text"
              placeholder=" "
              @focus="onVenvDirFocus"
            />
            <span class="field__label">虚拟环境路径</span>
          </label>
          <button
            class="icon-btn icon-btn--browse state-layer"
            type="button"
            title="浏览目录"
            aria-label="浏览虚拟环境目录"
            @click="browseDirectory('venv')"
          >
            <span class="msr" aria-hidden="true">folder_open</span>
          </button>
        </div>
        <Transition name="field-error" mode="out-in">
          <p v-if="showVenvDirError" key="error" class="field__support field__support--error">
            {{ venvDirError }}
          </p>
          <p v-else key="hint" class="field__support">
            <template v-if="checkingVenvDir">正在校验目录…</template>
            <template v-else>
              默认使用主程序目录下的 <code>.venv</code>，切换主程序路径时自动跟随。
            </template>
          </p>
        </Transition>
      </div>

      <div class="form-group">
        <div class="form-row">
          <label class="field field--grow" :class="{ 'field--error': showPlatformDirError }">
            <input
              v-model="platformDir"
              class="field__input"
              type="text"
              placeholder=" "
              :disabled="!platformId"
              @focus="onPlatformDirFocus"
            />
            <span class="field__label">平台路径</span>
          </label>
          <button
            class="icon-btn icon-btn--browse state-layer"
            type="button"
            title="浏览目录"
            aria-label="浏览平台安装目录"
            :disabled="!platformId"
            @click="browseDirectory('platform')"
          >
            <span class="msr" aria-hidden="true">folder_open</span>
          </button>
        </div>
        <Transition name="field-error" mode="out-in">
          <p v-if="showPlatformDirError" key="error" class="field__support field__support--error">
            {{ platformDirError }}
          </p>
          <p v-else key="hint" class="field__support">
            <template v-if="checkingPlatformDir">正在校验目录…</template>
            <template v-else>平台适配器的安装目录；未选择平台时无需填写。</template>
          </p>
        </Transition>
      </div>

      <!-- 平台元数据（高级选项）：仅已选择平台时展示；留空的键回退到平台默认元数据 -->
      <div v-if="platformId" class="form-group">
        <p class="form-section-label">平台元数据（高级）</p>
        <label class="field" :class="{ 'field--error': showMetadataGithubError }">
          <input
            v-model="metadataGithub"
            class="field__input"
            type="text"
            placeholder=" "
            @focus="metadataGithubError = ''"
          />
          <span class="field__label">GitHub 仓库地址</span>
        </label>
        <Transition name="field-error" mode="out-in">
          <p
            v-if="showMetadataGithubError"
            key="error"
            class="field__support field__support--error"
          >
            {{ metadataGithubError }}
          </p>
          <p v-else key="hint" class="field__support">
            <template v-if="selectedPlatformDefaults?.github">
              留空使用默认仓库
              <code>{{ selectedPlatformDefaults.github }}</code
              >；版本与更新信息按此地址获取。
            </template>
            <template v-else>用于获取平台版本与更新信息的仓库地址；留空由平台自行决定。</template>
          </p>
        </Transition>
        <label class="field" :class="{ 'field--error': showMetadataPatternError }">
          <input
            v-model="metadataPattern"
            class="field__input"
            type="text"
            placeholder=" "
            @focus="metadataPatternError = ''"
          />
          <span class="field__label">发行资产名正则</span>
        </label>
        <Transition name="field-error" mode="out-in">
          <p
            v-if="showMetadataPatternError"
            key="error"
            class="field__support field__support--error"
          >
            {{ metadataPatternError }}
          </p>
          <p v-else key="hint" class="field__support">
            <template v-if="selectedPlatformDefaults?.assetPattern">
              留空使用默认正则
              <code>{{ selectedPlatformDefaults.assetPattern }}</code
              >；按正则从 Release 资产中挑选安装包。
            </template>
            <template v-else>
              从 Release 资产中挑选安装包的正则表达式；留空由平台自行决定。
            </template>
          </p>
        </Transition>
      </div>
    </form>

    <template #actions>
      <button
        class="btn btn--text state-layer"
        type="button"
        :disabled="saving || validating"
        @click="closeEditDialog"
      >
        取消
      </button>
      <button
        class="btn btn--filled state-layer"
        type="button"
        :disabled="saving || validating"
        @click="save"
      >
        <span v-if="!saving && !validating" class="msr btn__icon" aria-hidden="true">save</span>
        {{ validating ? '正在校验…' : saving ? '保存中…' : '保存' }}
      </button>
    </template>
  </BaseDialog>

  <!-- 删除必须二次确认；提供“仅移除记录”与“连文件一起删除”两种模式，后者需再次点击进入确认态 -->
  <BaseDialog
    :open="pendingRemove"
    title="删除实例"
    :width="420"
    :dismissible="!removing"
    @close="cancelRemove"
  >
    <div class="remove-dialog__body">
      <p>确定要删除实例「{{ instance.name }}」吗？将先停止其进程，此操作无法撤销。</p>
      <p v-if="instance.mofoxInstallDir">主程序：{{ instance.mofoxInstallDir }}</p>
      <p v-if="instance.platform.installDir">平台：{{ instance.platform.installDir }}</p>
      <p v-if="externalVenvDir">虚拟环境：{{ externalVenvDir }}</p>
      <p class="remove-dialog__hint">
        连文件一起删除时，仅包含本实例文件的安装文件夹会被一并清理；
        与其他实例共用或重叠的目录始终保留。
      </p>
    </div>
    <template #actions>
      <button
        class="btn btn--text state-layer"
        type="button"
        :disabled="removing"
        @click="cancelRemove"
      >
        取消
      </button>
      <button
        ref="keepRecordButton"
        class="btn btn--tonal state-layer"
        type="button"
        :disabled="removing"
        @click="confirmRemove('record')"
      >
        {{ removing ? '删除中…' : '仅移除记录' }}
      </button>
      <button
        class="btn btn--error state-layer"
        type="button"
        :disabled="removing"
        :aria-label="filesConfirmPending ? '再次点击确认删除文件' : undefined"
        @click="confirmRemoveFiles"
      >
        <span v-if="filesConfirmPending" class="msr btn__icon" aria-hidden="true"
          >delete_forever</span
        >
        {{ removing ? '删除中…' : filesConfirmPending ? '确认删除' : '删除文件' }}
      </button>
    </template>
  </BaseDialog>

  <!-- 删除失败：带堆栈日志的错误弹窗，支持原地重试或回到主菜单 -->
  <ErrorDialog
    :open="removeError !== null"
    title="删除实例失败"
    :description="removeError?.description"
    :stack="removeError?.stack"
    @close="removeError = null"
  >
    <template #actions>
      <button class="btn btn--text state-layer" type="button" @click="goHomeAfterError">
        回到主菜单
      </button>
      <button
        class="btn btn--filled state-layer"
        type="button"
        :disabled="removing"
        @click="retryRemove"
      >
        <span class="msr btn__icon" aria-hidden="true">refresh</span>
        重试
      </button>
    </template>
  </ErrorDialog>
</template>

<style scoped>
.manage-group {
  width: 100%;
  max-width: 824px;
  box-sizing: border-box;
  margin: 0 auto;
}

/* 卡片结构与设置页 settings-group 同构：卡片承载标题与选项行。 */
.manage-group__card {
  overflow: hidden;
  border: 1px solid var(--app-glass-border);
  border-radius: var(--md-sys-shape-corner-extra-large);
  background: var(--app-glass-card);
  box-shadow: var(--app-glass-card-shadow);
  backdrop-filter: var(--app-glass-card-filter);
  -webkit-backdrop-filter: var(--app-glass-card-filter);
}

.manage-group__heading {
  display: flex;
  align-items: flex-start;
  gap: 14px;
  padding: 20px 22px 14px;
}

.manage-group__heading > .msr {
  flex: 0 0 auto;
  color: var(--md-sys-color-primary);
  font-size: 26px;
}

.manage-group__heading h2 {
  margin: 0;
  font: var(--md-sys-typescale-title-large);
  color: var(--md-sys-color-on-surface);
}

.manage-group__heading p {
  margin: 4px 0 0;
  color: var(--md-sys-color-on-surface-variant);
  font: var(--md-sys-typescale-body-medium);
}

.manage-group__body {
  display: grid;
  gap: 3px;
  padding: 0 10px 10px;
}

.settings-item {
  display: flex;
  align-items: center;
  gap: 16px;
  min-width: 0;
  min-height: var(--app-density-row-min-height);
  padding: var(--app-density-row-padding-block) 18px;
  border-radius: 7px;
  background: var(--app-glass-row);
  transition: background-color var(--md-sys-motion-duration-short4)
    var(--md-sys-motion-easing-standard);
}

.manage-group__body > :first-child {
  border-radius: 18px 18px 7px 7px;
}

.manage-group__body > :last-child {
  border-radius: 7px 7px 18px 18px;
}

.manage-group__body > :only-child {
  border-radius: 18px;
}

.settings-item__icon {
  flex: none;
  color: var(--md-sys-color-on-surface-variant);
  font-size: 24px;
}

.settings-item__icon--danger {
  color: var(--md-sys-color-error);
}

.settings-item__body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.settings-item__label {
  color: var(--md-sys-color-on-surface);
  font: var(--md-sys-typescale-body-large);
}

.settings-item__desc {
  color: var(--md-sys-color-on-surface-variant);
  font: var(--md-sys-typescale-body-small);
}

.md-switch {
  position: relative;
  width: 52px;
  height: 32px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-surface-container-highest);
  border: 2px solid var(--md-sys-color-outline);
  cursor: pointer;
  transition:
    background-color var(--md-sys-motion-duration-short4) var(--md-sys-motion-easing-standard),
    border-color var(--md-sys-motion-duration-short4) var(--md-sys-motion-easing-standard);
  flex-shrink: 0;
}

.md-switch__thumb {
  position: absolute;
  top: 50%;
  left: 4px;
  width: 20px;
  height: 20px;
  border-radius: var(--md-sys-shape-corner-full);
  background: var(--md-sys-color-outline);
  transform: translateY(-50%);
  transition:
    left var(--md-sys-motion-duration-short4) var(--md-sys-motion-easing-standard),
    background-color var(--md-sys-motion-duration-short4) var(--md-sys-motion-easing-standard);
}

.md-switch--checked {
  background: var(--md-sys-color-primary);
  border-color: var(--md-sys-color-primary);
}

.md-switch--checked .md-switch__thumb {
  left: 24px;
  background: var(--md-sys-color-on-primary);
}

.edit-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.edit-form .field__support {
  margin: 4px 0 0;
}

.form-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 元数据区块的小节标题：与字段提示文字同级，弱化视觉重量。 */
.form-section-label {
  margin: 0;
  color: var(--md-sys-color-on-surface-variant);
  font: var(--md-sys-typescale-label-large);
  letter-spacing: 0.02em;
}

.form-section-label + .field {
  margin-top: 2px;
}

.form-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.platform-select {
  width: 100%;
}

.icon-btn--browse {
  flex: none;
  margin-top: 8px;
  width: 40px;
  height: 40px;
}

.remove-dialog__body p {
  margin: 0 0 6px;
  overflow-wrap: anywhere;
}

.remove-dialog__body p:last-child {
  margin-bottom: 0;
}

.remove-dialog__hint {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
  color: var(--md-sys-color-on-surface-variant);
}

.field-error-enter-active,
.field-error-leave-active {
  transition: opacity var(--md-sys-motion-duration-short4) var(--md-sys-motion-easing-emphasized);
}

.field-error-enter-from,
.field-error-leave-to {
  opacity: 0;
}

.field-error-enter-active.field__support--error {
  animation: field-error-shake var(--md-sys-motion-duration-medium2)
    var(--md-sys-motion-easing-emphasized);
}

@keyframes field-error-shake {
  0%,
  100% {
    transform: translateX(0);
  }
  25% {
    transform: translateX(-4px);
  }
  50% {
    transform: translateX(4px);
  }
  75% {
    transform: translateX(-2px);
  }
}

.btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 40px;
  padding: 0 20px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  font: var(--md-sys-typescale-label-large);
  cursor: pointer;
}

.btn:disabled {
  cursor: not-allowed;
  opacity: 0.38;
}

.btn__icon {
  font-size: 18px;
}

.btn--filled {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.btn--tonal {
  background: var(--md-sys-color-secondary-container);
  color: var(--md-sys-color-on-secondary-container);
}

.btn--danger {
  background: color-mix(in srgb, var(--md-sys-color-error) 12%, transparent);
  color: var(--md-sys-color-error);
}

.btn--text {
  padding: 0 12px;
  background: transparent;
  color: var(--md-sys-color-primary);
}

.btn--error {
  background: var(--md-sys-color-error);
  color: var(--md-sys-color-on-error);
}

.icon-btn {
  width: 40px;
  height: 40px;
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  background: transparent;
  color: var(--md-sys-color-on-surface-variant);
  display: grid;
  place-items: center;
  cursor: pointer;
}
</style>
