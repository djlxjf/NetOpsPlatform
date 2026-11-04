<template>
  <div class="trend-chart-wrap" :style="{ height: 'var(--metric-chart-height, 220px)' }">
    <div ref="chartEl" class="trend-chart"></div>
    <div v-if="!points.length" class="trend-empty">
      暂无历史曲线数据 · 启动采集引擎并等待轮询后点「刷新」
    </div>
  </div>
</template>

<script setup>
/**
 * 指标趋势图：直接用 echarts（不使用 vue-echarts，规避版本兼容问题）。
 * 兼容 metricsHistory 的两种返回形状：
 *   bucket='raw'      → [{ ts, cpu_pct, mem_pct, temp_c, ... }]（下划线字段）
 *   bucket='5m'|'1h'  → [{ ts, metric, min_val, max_val, avg_val, count }]（长表，按 metric 分组取 avg_val）
 */
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import * as echarts from 'echarts'

const props = defineProps({
  history: { type: Array, default: () => [] },
  bucket: { type: String, default: 'raw' },
  metric: { type: String, default: 'cpu' } // 'cpu' | 'mem' | 'temp'
})

const chartEl = ref(null)
let chart = null

const METRIC_MAP = {
  cpu:  { rawKeys: ['cpu_pct', 'cpuPct', 'cpu'],       aggKeys: ['cpu_pct', 'cpupct', 'cpu'],  label: 'CPU 使用率', unit: '%',  color: '#22d3ee' },
  mem:  { rawKeys: ['mem_pct', 'memPct', 'mem'],       aggKeys: ['mem_pct', 'mempct', 'mem'],  label: '内存使用率', unit: '%',  color: '#60a5fa' },
  temp: { rawKeys: ['temp_c', 'tempC', 'temp'],        aggKeys: ['temp_c', 'tempc', 'temp'],   label: '温度',       unit: '℃', color: '#f59e0b' }
}

const isAgg = computed(() => props.bucket === '5m' || props.bucket === '1h')
const cfg = computed(() => METRIC_MAP[props.metric] || METRIC_MAP.cpu)

// ts 可能是毫秒 / 秒 / ISO 字符串，统一成毫秒
function toTs(v) {
  if (v === null || v === undefined) return null
  if (typeof v === 'number') return Number.isFinite(v) ? (v < 1e12 ? v * 1000 : v) : null
  const t = Date.parse(v)
  return Number.isFinite(t) ? t : null
}
function pickNumber(row, keys) {
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== null && row[k] !== '') {
      const n = Number(row[k])
      if (Number.isFinite(n)) return n
    }
  }
  return null
}
function hexToRgba(hex, alpha) {
  const h = hex.replace('#', '')
  const r = parseInt(h.slice(0, 2), 16)
  const g = parseInt(h.slice(2, 4), 16)
  const b = parseInt(h.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

const points = computed(() => {
  const rows = Array.isArray(props.history) ? props.history : []
  const out = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const ts = toTs(row.ts ?? row.timestamp ?? row.time ?? row.bucket_ts)
    if (ts === null) continue
    let val = null
    if (isAgg.value) {
      const m = String(row.metric ?? row.metric_name ?? '').toLowerCase()
      if (!cfg.value.aggKeys.includes(m)) continue
      val = pickNumber(row, ['avg_val', 'avgVal', 'avg', 'value'])
    } else {
      val = pickNumber(row, cfg.value.rawKeys)
    }
    if (val === null) continue
    out.push([ts, val])
  }
  out.sort((a, b) => a[0] - b[0])
  return out
})

function buildOption() {
  const c = cfg.value
  const isPercent = props.metric !== 'temp'
  return {
    backgroundColor: 'transparent',
    animationDuration: 320,
    tooltip: {
      trigger: 'axis',
      backgroundColor: '#14203c',
      borderColor: 'rgba(34, 211, 238, 0.45)',
      borderWidth: 1,
      textStyle: { color: '#c7d2e1', fontSize: 12 },
      axisPointer: { type: 'line', lineStyle: { color: 'rgba(34, 211, 238, 0.6)' } },
      formatter: (params) => {
        const p = Array.isArray(params) ? params[0] : params
        if (!p || !Array.isArray(p.value)) return ''
        const d = new Date(p.value[0])
        const time = isNaN(d.getTime()) ? String(p.value[0]) : d.toLocaleString('zh-CN', { hour12: false })
        return `${time}<br/>${c.label}：<b>${Number(p.value[1]).toFixed(1)} ${c.unit}</b>`
      }
    },
    grid: { left: 48, right: 16, top: 18, bottom: 28 },
    xAxis: {
      type: 'time',
      axisLine: { lineStyle: { color: 'rgba(148, 163, 184, 0.24)' } },
      axisTick: { show: false },
      axisLabel: { color: '#8a99b5', fontSize: 11, hideOverlap: true },
      splitLine: { show: false }
    },
    yAxis: {
      type: 'value',
      min: 0,
      max: isPercent ? 100 : undefined,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: '#8a99b5', fontSize: 11, formatter: (v) => isPercent ? `${v}%` : `${v}` },
      splitLine: { lineStyle: { color: 'rgba(148, 163, 184, 0.10)', type: 'dashed' } }
    },
    series: [{
      name: c.label,
      type: 'line',
      smooth: true,
      showSymbol: false,
      symbolSize: 5,
      lineStyle: { width: 2, color: c.color },
      itemStyle: { color: c.color },
      areaStyle: {
        color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
          { offset: 0, color: hexToRgba(c.color, 0.32) },
          { offset: 1, color: hexToRgba(c.color, 0.02) }
        ])
      },
      data: points.value
    }]
  }
}

function render() {
  if (!chart) return
  chart.setOption(buildOption(), true)
}
function onResize() {
  if (chart) chart.resize()
}

onMounted(async () => {
  await nextTick()
  if (!chartEl.value) return
  chart = echarts.init(chartEl.value, null, { renderer: 'canvas' })
  render()
  window.addEventListener('resize', onResize)
})

watch(
  [() => props.history, () => props.bucket, () => props.metric],
  () => { render() },
  { deep: true }
)

onBeforeUnmount(() => {
  window.removeEventListener('resize', onResize)
  if (chart) {
    chart.dispose()
    chart = null
  }
})
</script>

<style scoped>
.trend-chart-wrap {
  position: relative;
  width: 100%;
  min-height: 160px;
}
.trend-chart { width: 100%; height: 100%; }
.trend-empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  color: var(--text-muted);
  background: transparent;
  pointer-events: none;
}
</style>
