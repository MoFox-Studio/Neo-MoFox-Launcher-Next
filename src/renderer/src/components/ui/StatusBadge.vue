<script setup lang="ts">
import { computed } from 'vue';
import type { InstanceHealth, InstanceStatus } from '@shared/domain/instance';

// 实例状态与健康状态的统一文字与视觉标识；非健康状态优先展示。
interface Props {
  status: InstanceStatus;
  health?: InstanceHealth;
}

const props = defineProps<Props>();

const STATUS_LABEL: Record<InstanceStatus, string> = {
  running: '运行中',
  stopped: '已停止',
  starting: '启动中',
  stopping: '停止中',
  error: '异常',
};

const HEALTH_LABEL: Record<Exclude<InstanceHealth, 'healthy'>, string> = {
  updating: '更新中',
  broken: '已损坏',
};

// 健康状态非正常时覆盖运行状态标签，便于用户第一时间发现损坏或更新中断。
const displayState = computed<InstanceStatus | Exclude<InstanceHealth, 'healthy'>>(() => {
  const health = props.health ?? 'healthy';
  return health === 'healthy' ? props.status : health;
});
const label = computed(() =>
  displayState.value === 'updating' || displayState.value === 'broken'
    ? HEALTH_LABEL[displayState.value]
    : STATUS_LABEL[displayState.value],
);
// 状态变化时同步更新标签，并为启停中/更新中状态启用提示动画。
const isTransitioning = computed(
  () =>
    props.status === 'starting' || props.status === 'stopping' || displayState.value === 'updating',
);
</script>

<template>
  <span
    class="status-badge"
    :class="[`status-badge--${displayState}`, { 'status-badge--pulsing': isTransitioning }]"
  >
    <!-- 状态色圆点与可读标签 -->
    <span class="status-badge__dot"></span>
    <span class="status-badge__label">{{ label }}</span>
  </span>
</template>

<style scoped>
/* 徽标基础结构与状态色 */
.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 10px;
  border-radius: var(--md-sys-shape-corner-full);
  font: var(--md-sys-typescale-label-medium);
  white-space: nowrap;
}

.status-badge__dot {
  width: 8px;
  height: 8px;
  border-radius: var(--md-sys-shape-corner-full);
  background: currentColor;
  flex-shrink: 0;
}

.status-badge--pulsing .status-badge__dot {
  animation: status-badge-pulse 1.4s var(--md-sys-motion-easing-standard) infinite;
}

.status-badge--running {
  background: color-mix(in srgb, var(--md-sys-color-primary) 12%, transparent);
  color: var(--md-sys-color-primary);
}

.status-badge--stopped {
  background: var(--md-sys-color-surface-variant);
  color: var(--md-sys-color-on-surface-variant);
}

.status-badge--starting,
.status-badge--stopping,
.status-badge--updating {
  background: color-mix(in srgb, var(--md-sys-color-tertiary) 12%, transparent);
  color: var(--md-sys-color-tertiary);
}

.status-badge--error,
.status-badge--broken {
  background: color-mix(in srgb, var(--md-sys-color-error) 12%, transparent);
  color: var(--md-sys-color-error);
}

/* 过渡状态的呼吸提示 */
@keyframes status-badge-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.3;
  }
}

@media (prefers-reduced-motion: reduce) {
  .status-badge--pulsing .status-badge__dot {
    animation: none;
  }
}
</style>
