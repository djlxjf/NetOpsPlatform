<template>
  <div class="realtime-panel" :class="{ 'is-compact': compact }">
    <el-alert
      v-if="!store.isElectron"
      type="info"
      :closable="false"
      show-icon
      title="采集引擎仅在桌面端运行"
      description="当前为浏览器环境，下面的面板仅展示布局，不会读到真实指标。请用桌面客户端打开本页。"
      class="desktop-alert"
    />

    <div class="panel-head">
      <div class="panel-title">
        <span class="online-dot" :class="'dot-' + effectiveStatus"></span>
        <strong class="device-name">{{ device?.name || deviceId || '未选择设备' }}</strong>
        <span class="device-ip" v-if="device?.ip">{{ device.ip }}</span>
        <el-tag size="small" :type="statusTagType" effect="dark">{{ statusText }}</el-tag>
      </div>
      <div class="panel-actions">
        <span class="last-ts">更新于 {{ lastTsText }}</span>
        <el-button size="small" :loading="store.loading" @click="refresh">
          <el-icon><Refresh /></el-icon> 刷新
        </el-button>
      </div>
    </div>

    <div class="cards-row">
      <MetricCard
        label="CPU 使用率"
        :value="cpuValue"
        unit="%"
        :thresholds="cpuThresholds"
        :status="effectiveStatus"
      />
      <MetricCard
        label="内存使用率"
        :value="memValue"
        unit="%"
        :thresholds="memThresholds"
        :status="effectiveStatus"
      />
      <MetricCard
        label="设备温度"
        :value="tempValue"
        unit="℃"
        :thresholds="tempThresholds"
        :status="effectiveStatus"
      />
    </div>

    <div class="block trend-block">
      <div class="block-head">
        <span class="block-title">趋势曲线</span>
        <div class="block-controls">
          <el-radio-group v-model="trendMetric" size="small">
            <el-radio-button value="cpu">CPU</el-radio-button>
            <el-radio-button value="mem">内存</el-radio-button>
            <el-radio-button value="temp">温度</el-radio-button>
          </el-radio-group>
          <el-radio-group v-model="rangeHours" size="small" @change="onRangeChange">
            <el-radio-button :value="24">24 小时</el-radio-button>
            <el-radio-button :value="168">7 天</el-radio-button>
          </el-radio-group>
        </div>
      </div>
      <p class="block-hint" v-if="!compact">
        曲线来自采集引擎落库的历史样本：短时间跨度用原始点，较长时间跨度自动改用 5 分钟 / 1 小时聚合值，避免卡顿。
      </p>
      <MetricTrendChart
        :history="store.history"
        :bucket="store.historyBucket"
        :metric="trendMetric"
      />
    </div>

    <div class="block ports-block">
      <div class="block-head">
        <span class="block-title">端口速率</span>
        <span class="block-hint-inline">入向 / 出向速率已按 bps→Kbps/Mbps/Gbps 自动换算</span>
      </div>
      <PortRateTable :ports="ports" />
    </div>
  </div>
</template>

<script setup>
/**
 * 设备实时监控组合面板（核心组件）
 * 可独立工作：只依赖 deviceId 与 useMetricsStore，不引用任何父组件作用域变量。
 * 挂载时订阅实时推送 + 拉取首屏数据；卸载时注销全部订阅，防止监听器泄漏。
 */
import { computed, ref, watch, onMounted, onBeforeUnmount } from 'vue'
import { ElMessage } from 'element-plus'
import { Refresh } from '@element-plus/icons-vue'
import { useMetricsStore } from '../../stores/metrics.js'
import MetricCard from './MetricCard.vue'
import MetricTrendChart from './MetricTrendChart.vue'
import PortRateTable from './PortRateTable.vue'

const props = defineProps({
  deviceId: { type: String, default: '' },
  device: { type: Object, default: null },
  compact: { type: Boolean, default: false }
})

const store = useMetricsStore()
const rangeHours = ref(24)
const trendMetric = ref('cpu')

const latest = computed(() => store.latestByDevice?.[props.deviceId] || null)

// 引擎实时推送用驼峰（cpuPct/memPct/tempC），而 metricsLatest 读库返回下划线
// （cpu_pct/mem_pct/temp_c）。两种都要能显示，避免首屏或刷新后卡片变「—」。
function readSample(sample, ...names) {
  for (const n of names) {
    if (sample && sample[n] !== undefined && sample[n] !== null && sample[n] !== '') return sample[n]
  }
  return null
}
const cpuValue = computed(() => readSample(latest.value, 'cpuPct', 'cpu_pct'))
const memValue = computed(() => readSample(latest.value, 'memPct', 'mem_pct'))
const tempValue = computed(() => readSample(latest.value, 'tempC', 'temp_c'))

const ports = computed(() => {
  const fromSample = latest.value?.ports
  return Array.isArray(fromSample) && fromSample.length ? fromSample : (store.ports || [])
})

const effectiveStatus = computed(() => {
  const s = String(latest.value?.status || '')
  if (s) return s
  if (!latest.value) return 'unknown'
  return latest.value.online === 0 || latest.value.online === false ? 'offline' : 'online'
})
const statusText = computed(() => ({
  online: '在线', offline: '离线', warning: '预警', critical: '严重', unknown: '未知'
}[effectiveStatus.value] || '未知'))
const statusTagType = computed(() => ({
  online: 'success', offline: 'info', warning: 'warning', critical: 'danger', unknown: 'info'
}[effectiveStatus.value] || 'info'))
const lastTsText = computed(() => {
  const t = latest.value?.ts
  if (t === null || t === undefined) return '暂无采样'
  const raw = typeof t === 'number' ? (t < 1e12 ? t * 1000 : t) : t
  const d = new Date(raw)
  return isNaN(d.getTime()) ? String(t) : d.toLocaleTimeString('zh-CN', { hour12: false })
})

// 阈值来自设备档案的 monitor_config；兼容 snake_case 别名，缺省用安全默认值
function readCfg(...names) {
  const c = props.device?.monitor_config ?? props.device?.monitorConfig
  if (!c || typeof c !== 'object') return undefined
  for (const n of names) {
    if (c[n] !== undefined && c[n] !== null && c[n] !== '') return c[n]
  }
  return undefined
}
function numOr(v, def) {
  const n = Number(v)
  return Number.isFinite(n) ? n : def
}
const cpuThresholds = computed(() => ({
  warning: numOr(readCfg('cpuWarning', 'cpu_warning'), 80),
  critical: numOr(readCfg('cpuCritical', 'cpu_critical'), 90)
}))
const memThresholds = computed(() => ({
  warning: numOr(readCfg('memWarning', 'mem_warning'), 85),
  critical: numOr(readCfg('memCritical', 'mem_critical'), 95)
}))
const tempThresholds = computed(() => ({
  warning: numOr(readCfg('tempWarning', 'temp_warning'), 50),
  critical: numOr(readCfg('tempCritical', 'temp_critical'), 65)
}))

async function loadAll() {
  if (!props.deviceId) return
  await Promise.all([
    store.loadLatest(props.deviceId),
    store.loadHistory(props.deviceId, rangeHours.value),
    store.loadPorts(props.deviceId)
  ])
}
async function refresh() {
  await loadAll()
  if (store.error) ElMessage.warning(store.error)
  else ElMessage.success('已刷新当前设备的实时数据')
}
function onRangeChange(h) {
  if (props.deviceId) store.loadHistory(props.deviceId, Number(h) || 24)
}

onMounted(() => {
  if (!props.deviceId) return
  store.bindRealtime(props.deviceId)
  loadAll()
})
onBeforeUnmount(() => {
  store.unbindRealtime()
})
watch(() => props.deviceId, (id, old) => {
  if (id === old) return
  if (!id) {
    store.unbindRealtime()
    return
  }
  store.bindRealtime(id)
  loadAll()
})
</script>

<style scoped>
.realtime-panel {
  --metric-chart-height: 220px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: 100%;
  min-width: 0;
  color: var(--text-primary);
}
.desktop-alert { margin-bottom: 2px; }

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.panel-title { display: flex; align-items: center; gap: 10px; min-width: 0; }
.online-dot {
  width: 9px; height: 9px; border-radius: 50%;
  background: #94a3b8; flex-shrink: 0;
}
.dot-online   { background: #34d399; box-shadow: 0 0 8px rgba(52, 211, 153, 0.7); }
.dot-offline  { background: #64748b; }
.dot-warning  { background: #f59e0b; box-shadow: 0 0 8px rgba(245, 158, 11, 0.7); }
.dot-critical { background: #f87171; box-shadow: 0 0 8px rgba(248, 113, 113, 0.7); }
.dot-unknown  { background: #5b6b89; }
.device-name { font-size: 15px; color: var(--text-strong); font-weight: 600; }
.device-ip { font-size: 12px; color: var(--text-muted); font-family: var(--mono, monospace); }
.panel-actions { display: flex; align-items: center; gap: 10px; }
.last-ts { font-size: 11px; color: var(--text-muted); }

.cards-row {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 720px) {
  .cards-row { grid-template-columns: 1fr; }
}

.block {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  padding: 12px 14px 10px;
}
.block-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.block-title { font-size: 13px; font-weight: 600; color: var(--text-strong); }
.block-controls { display: flex; gap: 8px; flex-wrap: wrap; }
.block-hint { margin: 0 0 8px; font-size: 11px; color: var(--text-muted); line-height: 1.6; }
.block-hint-inline { font-size: 11px; color: var(--text-muted); }

/* 紧凑模式：供 3D 机房宿主层复用 */
.is-compact { --metric-chart-height: 150px; gap: 10px; }
.is-compact .cards-row { gap: 8px; }
.is-compact .block { padding: 8px 10px 6px; }
.is-compact .device-name { font-size: 13px; }
.is-compact :deep(.metric-value) { font-size: 19px; }
.is-compact :deep(.metric-body) { height: 74px; }
.is-compact :deep(.metric-ring) { width: 74px; height: 74px; }
</style>
