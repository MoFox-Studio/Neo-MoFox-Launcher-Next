<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { mofoxApi } from '@/services/mofox-api';
import type { BotPlatformMetadata, PlatformInstallParam } from '@shared/domain/bot-platform';
import type { MofoxBranch } from '@shared/domain/install';
import { useInstallDraftStore } from '@/stores/install-draft';

// 网络配置步骤：选择平台适配器、MoFox 跟踪分支与 OneBot WebSocket 端口，
// 并按所选平台声明的定义渲染自定义安装参数（输入框/下拉/开关/提示框）。
const store = useInstallDraftStore();
const draft = store.draft;

const PLATFORM_LABELS: Record<string, string> = {
  win32: 'Windows',
  linux: 'Linux',
  darwin: 'macOS',
};

const platforms = ref<BotPlatformMetadata[]>([]);
const loading = ref(false);
const platformError = ref('');
// 平台下拉框引用：选项异步渲染后需手动同步值，否则 Material select 不显示选中项。
const platformSelect = ref<{ value: string } | null>(null);

// 后端已按当前系统过滤，返回的平台均可安装；SnowLuma 优先推荐，作为默认选择。
const selectedPlatform = computed<BotPlatformMetadata | null>(
  () => platforms.value.find((p) => p.id === draft.platformId) ?? null,
);

/** 当前所选平台声明的安装参数；未选平台时为空。 */
const installParams = computed<readonly PlatformInstallParam[]>(
  () => selectedPlatform.value?.installParams ?? [],
);

function platformLabel(sys: string): string {
  return PLATFORM_LABELS[sys] ?? sys;
}

/** 读取指定平台声明的安装参数；未找到平台时为空数组。 */
function installParamsOf(platformId: string): readonly PlatformInstallParam[] {
  return platforms.value.find((p) => p.id === platformId)?.installParams ?? [];
}

// 默认选择：用户尚未选择时，优先 SnowLuma，其次第一个可用平台。
function applyRecommendedPlatform(): void {
  if (platforms.value.some((p) => p.id === draft.platformId)) return;
  const target = platforms.value.find((p) => p.id === 'snowluma') ?? platforms.value[0];
  if (target) store.set('platformId', target.id);
}

function onPlatformChange(event: Event): void {
  const platformId = (event.target as HTMLSelectElement).value;
  store.set('platformId', platformId);
  store.touch('platformId');
  store.applyPlatformParams(installParamsOf(platformId));
}

function onBranchChange(event: Event): void {
  store.set('mofoxBranch', (event.target as HTMLSelectElement).value as MofoxBranch);
}

function onPortInput(event: Event): void {
  const value = Number.parseInt((event.target as HTMLInputElement).value, 10);
  store.set('wsPort', Number.isNaN(value) ? 0 : value);
  store.touch('wsPort');
}

/** 写入单个文本/数字参数草稿并标记 touched；数值以字符串形式暂存。 */
function onParamInput(key: string, event: Event): void {
  store.setPlatformParam(key, (event.target as HTMLInputElement).value);
  store.touch(`param:${key}`);
}

/** 写入单个下拉/布尔参数草稿并标记 touched。 */
function onParamChange(key: string, event: Event): void {
  store.setPlatformParam(key, (event.target as HTMLSelectElement).value);
  store.touch(`param:${key}`);
}

/** 布尔参数的当前值；仅 `'true'` 视为真。 */
function booleanParamValue(key: string): boolean {
  return draft.platformParams[key] === 'true';
}

/** 布尔参数下拉的显示值。 */
function booleanParamDisplay(key: string): string {
  return booleanParamValue(key) ? 'true' : 'false';
}

onMounted(async () => {
  loading.value = true;
  try {
    platforms.value = await mofoxApi.listBotPlatforms();
    applyRecommendedPlatform();
    store.applyPlatformParams(installParamsOf(draft.platformId));
    // Material select 的 value setter 会立即查询已渲染的选项；选项是异步渲染的，
    // 需等 DOM 就绪后把当前值同步给它，否则下拉框不显示选中项。
    await nextTick();
    if (platformSelect.value) platformSelect.value.value = draft.platformId;
  } catch (error) {
    platformError.value = error instanceof Error ? error.message : '平台列表加载失败';
  } finally {
    loading.value = false;
  }
});
</script>

<template>
  <section class="step">
    <div class="step-header">
      <h1>网络配置</h1>
      <p>选择平台适配器、MoFox 更新通道以及机器人监听的 WebSocket 端口。</p>
    </div>

    <form class="config-form" @submit.prevent>
      <!-- 平台卡片：安装平台选择与其声明的安装参数收纳在同一背景框内。 -->
      <div class="platform-card">
        <div class="form-group">
          <md-outlined-select
            id="input-platform"
            ref="platformSelect"
            class="platform-select"
            label="安装平台"
            :value="draft.platformId"
            :disabled="loading || Boolean(platformError)"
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
          <template v-if="loading">
            <span class="platform-hint">正在加载可用平台…</span>
          </template>
          <template v-else-if="platformError">
            <span class="platform-hint">{{ platformError }}</span>
          </template>
          <template v-else-if="platforms.length === 0">
            <span class="platform-hint">当前系统没有可用的平台适配器</span>
          </template>
          <template v-else>
            <span class="platform-hint">
              <template v-if="selectedPlatform">
                {{ selectedPlatform.description }}（{{
                  selectedPlatform.supportedPlatforms.map(platformLabel).join(' / ')
                }}）
              </template>
              <template v-else>不安装任何平台适配器，仅安装 Neo-MoFox 核心与已选组件</template>
            </span>
          </template>
        </div>

        <!-- 平台自定义安装参数：按所选平台声明的定义渲染输入框/下拉/布尔开关/提示框； -->
        <!-- 切换平台或选择「不安装平台」时以高度过渡平滑展开/收起。 -->
        <Transition name="param-reveal" mode="out-in">
          <div v-if="installParams.length > 0" :key="draft.platformId" class="param-section">
            <div class="param-section__clip">
              <div class="param-section__body">
                <h2 class="param-group-title">平台安装参数</h2>
                <template
                  v-for="(param, index) in installParams"
                  :key="param.kind === 'hint' ? `hint-${index}` : param.key"
                >
                  <!-- 提示框：非输入项，仅展示说明文字。 -->
                  <div
                    v-if="param.kind === 'hint'"
                    class="param-hint"
                    :class="param.level === 'warning' ? 'param-hint--warning' : 'param-hint--info'"
                    role="note"
                  >
                    <span class="msr param-hint__icon" aria-hidden="true">
                      {{ param.level === 'warning' ? 'warning' : 'info' }}
                    </span>
                    <p class="param-hint__text">{{ param.text }}</p>
                  </div>

                  <!-- 文本输入参数。 -->
                  <div v-else-if="param.kind === 'text'" class="form-group">
                    <label
                      class="field"
                      :class="{ 'field--error': store.isInvalid(`param:${param.key}`) }"
                    >
                      <input
                        :id="`input-param-${param.key}`"
                        class="field__input"
                        type="text"
                        :value="draft.platformParams[param.key] ?? ''"
                        :placeholder="param.placeholder ?? ' '"
                        @input="onParamInput(param.key, $event)"
                      />
                      <span class="field__label">{{ param.label }}{{ param.required ? ' *' : '' }}</span>
                    </label>
                    <p
                      v-if="store.isInvalid(`param:${param.key}`)"
                      class="field__support field__support--error"
                    >
                      {{ store.fieldError(`param:${param.key}`) }}
                    </p>
                    <p v-else-if="param.description" class="field__support">{{ param.description }}</p>
                  </div>

                  <!-- 数字输入参数。 -->
                  <div v-else-if="param.kind === 'number'" class="form-group">
                    <label
                      class="field"
                      :class="{ 'field--error': store.isInvalid(`param:${param.key}`) }"
                    >
                      <input
                        :id="`input-param-${param.key}`"
                        class="field__input"
                        type="number"
                        :value="draft.platformParams[param.key] ?? ''"
                        :min="param.min"
                        :max="param.max"
                        :placeholder="param.placeholder ?? ' '"
                        @input="onParamInput(param.key, $event)"
                      />
                      <span class="field__label">{{ param.label }}{{ param.required ? ' *' : '' }}</span>
                    </label>
                    <p
                      v-if="store.isInvalid(`param:${param.key}`)"
                      class="field__support field__support--error"
                    >
                      {{ store.fieldError(`param:${param.key}`) }}
                    </p>
                    <p v-else-if="param.description" class="field__support">{{ param.description }}</p>
                  </div>

                  <!-- 下拉选择参数。 -->
                  <div v-else-if="param.kind === 'select'" class="form-group">
                    <md-outlined-select
                      :id="`input-param-${param.key}`"
                      class="platform-select"
                      :label="`${param.label}${param.required ? ' *' : ''}`"
                      :value="draft.platformParams[param.key] ?? ''"
                      @change="onParamChange(param.key, $event)"
                    >
                      <!-- eslint-disable vue/no-deprecated-slot-attribute -->
                      <md-select-option
                        v-for="option in param.options"
                        :key="option.value"
                        :value="option.value"
                      >
                        <div slot="headline">{{ option.label }}</div>
                      </md-select-option>
                      <!-- eslint-enable vue/no-deprecated-slot-attribute -->
                    </md-outlined-select>
                    <p
                      v-if="store.isInvalid(`param:${param.key}`)"
                      class="field__support field__support--error"
                    >
                      {{ store.fieldError(`param:${param.key}`) }}
                    </p>
                    <p v-else-if="param.description" class="field__support">{{ param.description }}</p>
                  </div>

                  <!-- 布尔开关参数：统一用「是/否」下拉表达，避免引入未注册的开关组件。 -->
                  <div v-else-if="param.kind === 'boolean'" class="form-group">
                    <md-outlined-select
                      :id="`input-param-${param.key}`"
                      class="platform-select"
                      :label="param.label"
                      :value="booleanParamDisplay(param.key)"
                      @change="onParamChange(param.key, $event)"
                    >
                      <!-- eslint-disable vue/no-deprecated-slot-attribute -->
                      <md-select-option value="true">
                        <div slot="headline">是</div>
                      </md-select-option>
                      <md-select-option value="false">
                        <div slot="headline">否</div>
                      </md-select-option>
                      <!-- eslint-enable vue/no-deprecated-slot-attribute -->
                    </md-outlined-select>
                    <p v-if="param.description" class="field__support">{{ param.description }}</p>
                  </div>
                </template>
              </div>
            </div>
          </div>
        </Transition>
      </div>

      <div class="form-row two-cols">
        <div class="form-group">
          <md-outlined-select
            id="input-branch"
            class="platform-select"
            label="更新通道"
            :value="draft.mofoxBranch"
            @change="onBranchChange"
          >
            <!-- eslint-disable vue/no-deprecated-slot-attribute -->
            <md-select-option :value="'main' as MofoxBranch">
              <div slot="headline">稳定版 (main)</div>
            </md-select-option>
            <md-select-option :value="'dev' as MofoxBranch">
              <div slot="headline">开发版 (dev)</div>
            </md-select-option>
            <!-- eslint-enable vue/no-deprecated-slot-attribute -->
          </md-outlined-select>
          <p class="field__support">选择跟踪的 GitHub 分支</p>
        </div>

        <div class="form-group">
          <label class="field" :class="{ 'field--error': store.isInvalid('wsPort') }">
            <input
              id="input-ws-port"
              class="field__input"
              type="number"
              :value="draft.wsPort"
              min="1024"
              max="65535"
              placeholder=" "
              @input="onPortInput"
            />
            <span class="field__label">WebSocket 端口 *</span>
          </label>
          <p v-if="store.isInvalid('wsPort')" class="field__support field__support--error">
            {{ store.fieldErrors.wsPort }}
          </p>
          <p v-else class="field__support">1024-65535，平台 WS 客户端将连接到此端口</p>
        </div>
      </div>
    </form>
  </section>
</template>

<style scoped>
/* 平台卡片：安装平台选择与其声明的安装参数收纳在同一背景框内。 */
.platform-card {
  padding: 16px;
  border-radius: 20px;
  background: var(--app-glass-row);
}

/* 平台参数分组标题：小号强调文本，与步骤内其他表单分组区分。 */
.param-group-title {
  margin: 0;
  font: var(--md-sys-typescale-title-small);
  color: var(--md-sys-color-on-surface-variant);
}

/* 参数区高度过渡：grid 行高 1fr↔0fr 驱动平滑展开/收起，配合透明度渐变。 */
.param-section {
  display: grid;
  grid-template-rows: 1fr;
}

/* 过渡容器的唯一 grid 子项：收缩时裁剪溢出内容。 */
.param-section__clip {
  overflow: hidden;
  min-height: 0;
}

.param-section__body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 0 2px;
  border-top: 1px solid color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent);
}

.param-reveal-enter-active {
  transition:
    grid-template-rows 0.3s cubic-bezier(0.05, 0.7, 0.1, 1),
    opacity 0.3s ease;
}

.param-reveal-leave-active {
  transition:
    grid-template-rows 0.2s cubic-bezier(0.3, 0, 0.8, 0.15),
    opacity 0.2s ease;
}

.param-reveal-enter-from,
.param-reveal-leave-to {
  grid-template-rows: 0fr;
  opacity: 0;
}

/* 平台参数提示框：tonal 提示样式；info 用主色，warning 用错误色。 */
.param-hint {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 12px;
}

.param-hint--info {
  background: color-mix(in srgb, var(--md-sys-color-primary) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--md-sys-color-primary) 25%, transparent);
}

.param-hint--warning {
  background: color-mix(in srgb, var(--md-sys-color-error) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--md-sys-color-error) 30%, transparent);
}

.param-hint__icon {
  flex: none;
  font-size: 18px;
  /* 行高对齐 body-small 的 1rem，使图标与提示文字首行垂直居中。 */
  line-height: 1rem;
}

.param-hint--info .param-hint__icon {
  color: var(--md-sys-color-primary);
}

.param-hint--warning .param-hint__icon {
  color: var(--md-sys-color-error);
}

.param-hint__text {
  margin: 0;
  color: var(--md-sys-color-on-surface);
  font: var(--md-sys-typescale-body-small);
}
</style>
