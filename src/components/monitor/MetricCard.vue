<template>
  <div class="metric-card" :class="'state-' + level">
    <div class="metric-head">
      <span class="metric-label">{{ label }}</span>
      <span class="metric-state">{{ stateText }}</span>
    </div>

    <div class="metric-body">
      <svg class="metric-ring" viewBox="0 0 120 120" aria-hidden="true">
        <circle class="ring-track" cx="60" cy="60" r="50" />
        <circle
          class="ring-value"
          cx="60" cy="60" r="50"
          transform="rotate(-90 60 60)"
          :stroke-dasharray="dashArray"
        />
      </svg>
      <div class="metric-number">
        <span class="metric-value">{{ displayValue }}</span>
        <span class="metric-unit" v-if="unit">{{ unit }}</span>
      </div>
    </div>

    <!-- 条形进度 + 阈值刻度 -->
    <div class="metric-bar">
      <div class="bar-fill" :style="{ width: pct + '%' }"></div>
      <span v-if="warnPos !== null" class="bar-mark bar-mark-warning" :style="{ left: warnPos + '%' }"></span>
      <span v-if="critPos !== null" class="bar-mark bar-mark-critical" :style="{ left: critPos + '%' }"></span>
    </div>

    <div class="metric-foot">
      <span>预警 {{ fmtThreshold(warning) }}{{ unit }}</span>
      <span>严重 {{ fmtThreshold(critical) }}{{ unit }}</span>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  label: { type: String, default: '指标' },
  value: { type: [Number, String], default: null },
  unit: { type: String, default: '' },
  // { warning: number, critical: number }
  thresholds: { type: Object, default: () => ({}) },
  // 外部整体状态：'online' | 'offline' | 'warning' | 'critical'
  status: { type: String, default: '' }
})

const CIRCUMFERENCE = 2 * Math.PI * 50

const numVal = computed(() => {
  const n = Number(props.value)
  return props.value === null || props.value === '' || !Number.isFinite(n) ? null : n
})
const warning = computed(() => {
  const n = Number(props.thresholds?.warning)
  return Number.isFinite(n) ? n : null
})
const critical = computed(() => {
  const n = Number(props.thresholds?.critical)
  return Number.isFinite(n) ? n : null
})
// 百分比类指标以 100 为满；温度等非百分比指标按严重阈值放大 1.2 倍作为满刻度
const scaleMax = computed(() => {
  const c = critical.value
  return c !== null && c > 100 ? c * 1.2 : 100
})
const pct = computed(() => {
  if (numVal.value === null) return 0
  return Math.max(0, Math.min(100, (numVal.value / scaleMax.value) * 100))
})
const level = computed(() => {
  if (props.status === 'offline') return 'offline'
  if (numVal.value === null) return 'unknown'
  if (critical.value !== null && numVal.value >= critical.value) return 'critical'
  if (warning.value !== null && numVal.value >= warning.value) return 'warning'
  if (props.status === 'critical') return 'critical'
  if (props.status === 'warning') return 'warning'
  return 'normal'
})
const stateText = computed(() => ({
  normal: '正常',
  warning: '预警',
  critical: '严重',
  offline: '离线',
  unknown: '无数据'
}[level.value] || '正常'))
const displayValue = computed(() => {
  if (numVal.value === null) return '—'
  return Number.isInteger(numVal.value) ? String(numVal.value) : numVal.value.toFixed(1)
})
const dashArray = computed(() => `${(pct.value / 100) * CIRCUMFERENCE} ${CIRCUMFERENCE}`)
const warnPos = computed(() => warning.value === null ? null : Math.max(0, Math.min(100, (warning.value / scaleMax.value) * 100)))
const critPos = computed(() => critical.value === null ? null : Math.max(0, Math.min(100, (critical.value / scaleMax.value) * 100)))

function fmtThreshold(v) {
  return v === null || v === undefined ? '—' : v
}
</script>

<style scoped>
.metric-card {
  --metric-color: #22d3ee;
  --metric-soft: rgba(34, 211, 238, 0.14);
  --metric-border: rgba(34, 211, 238, 0.35);
  --metric-glow: rgba(34, 211, 238, 0.45);
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  padding: 12px 14px 10px;
  min-width: 0;
  transition: border-color 0.2s ease;
}
.metric-card:hover { border-color: var(--border-strong); }
.metric-card.state-warning  { --metric-color: #f59e0b; --metric-soft: rgba(245, 158, 11, 0.14); --metric-border: rgba(245, 158, 11, 0.35); --metric-glow: rgba(245, 158, 11, 0.45); }
.metric-card.state-critical { --metric-color: #f87171; --metric-soft: rgba(248, 113, 113, 0.14); --metric-border: rgba(248, 113, 113, 0.35); --metric-glow: rgba(248, 113, 113, 0.45); }
.metric-card.state-offline  { --metric-color: #64748b; --metric-soft: rgba(100, 116, 139, 0.14); --metric-border: rgba(100, 116, 139, 0.35); --metric-glow: rgba(100, 116, 139, 0.35); }
.metric-card.state-unknown  { --metric-color: #5b6b89; --metric-soft: rgba(91, 107, 137, 0.14); --metric-border: rgba(91, 107, 137, 0.35); --metric-glow: rgba(91, 107, 137, 0.35); }

.metric-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.metric-label {
  font-size: 13px;
  color: var(--text-secondary);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.metric-state {
  font-size: 11px;
  color: var(--metric-color);
  background: var(--metric-soft);
  border: 1px solid var(--metric-border);
  border-radius: 10px;
  padding: 1px 8px;
  flex-shrink: 0;
}

.metric-body {
  position: relative;
  height: 96px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.metric-ring { width: 96px; height: 96px; }
.ring-track {
  fill: none;
  stroke: rgba(148, 163, 184, 0.14);
  stroke-width: 9;
}
.ring-value {
  fill: none;
  stroke: var(--metric-color);
  stroke-width: 9;
  stroke-linecap: round;
  transition: stroke-dasharray 0.5s ease, stroke 0.3s ease;
  filter: drop-shadow(0 0 4px var(--metric-glow));
}
.metric-number {
  position: absolute;
  display: flex;
  align-items: baseline;
  gap: 3px;
}
.metric-value {
  font-size: 24px;
  font-weight: 700;
  color: var(--text-strong);
  font-variant-numeric: tabular-nums;
  line-height: 1;
}
.metric-unit { font-size: 12px; color: var(--text-muted); }

.metric-bar {
  position: relative;
  height: 6px;
  border-radius: 3px;
  background: rgba(148, 163, 184, 0.14);
  overflow: visible;
  margin: 8px 0 8px;
}
.bar-fill {
  height: 100%;
  border-radius: 3px;
  background: var(--metric-color);
  transition: width 0.5s ease, background 0.3s ease;
}
.bar-mark {
  position: absolute;
  top: -3px;
  width: 2px;
  height: 12px;
  border-radius: 1px;
}
.bar-mark-warning  { background: #f59e0b; }
.bar-mark-critical { background: #f87171; }

.metric-foot {
  display: flex;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
  color: var(--text-muted);
}
</style>
