<template>
  <div class="port-rate-table">
    <el-table
      :data="rows"
      size="small"
      height="240"
      empty-text="暂无端口数据（需在监控配置中开启端口采集）"
      :header-cell-style="headerStyle"
    >
      <el-table-column prop="ifName" label="端口" min-width="130" show-overflow-tooltip />
      <el-table-column label="状态" width="90" align="center">
        <template #default="{ row }">
          <span class="port-status" :class="row.operStatus === 'up' ? 'is-up' : 'is-down'">
            <span class="status-dot"></span>{{ row.operStatus === 'up' ? 'UP' : 'DOWN' }}
          </span>
        </template>
      </el-table-column>
      <el-table-column label="端口速率" width="120" align="right">
        <template #default="{ row }">{{ formatRate(row.speedBps) }}</template>
      </el-table-column>
      <el-table-column label="入向速率" min-width="120" align="right">
        <template #default="{ row }"><span class="rate-in">{{ formatRate(row.inRateBps) }}</span></template>
      </el-table-column>
      <el-table-column label="出向速率" min-width="120" align="right">
        <template #default="{ row }"><span class="rate-out">{{ formatRate(row.outRateBps) }}</span></template>
      </el-table-column>
    </el-table>
  </div>
</template>

<script setup>
import { computed } from 'vue'

const props = defineProps({
  ports: { type: Array, default: () => [] }
})

// 契约样本为驼峰（ifName/operStatus/inRateBps...），metricsPorts 读库返回下划线
// （if_name/oper_status/in_rate_bps...）。两种字段名都要兼容。
function pick(p, ...names) {
  for (const n of names) {
    if (p && p[n] !== undefined && p[n] !== null && p[n] !== '') return p[n]
  }
  return null
}

const rows = computed(() => {
  const list = Array.isArray(props.ports) ? props.ports : []
  return list.map((p, i) => ({
    ifName: pick(p, 'ifName', 'if_name', 'name', 'portName') ?? `端口 ${pick(p, 'ifIndex', 'if_index') ?? i + 1}`,
    operStatus: String(pick(p, 'operStatus', 'oper_status') ?? '').toLowerCase() === 'up' ? 'up' : 'down',
    speedBps: pick(p, 'speedBps', 'speed_bps', 'speed'),
    inRateBps: pick(p, 'inRateBps', 'in_rate_bps', 'inOctets', 'in_octets'),
    outRateBps: pick(p, 'outRateBps', 'out_rate_bps', 'outOctets', 'out_octets')
  }))
})

// bps → Kbps / Mbps / Gbps 自适应格式化
function formatRate(v) {
  const n = Number(v)
  if (v === null || v === undefined || v === '' || !Number.isFinite(n) || n < 0) return '-'
  if (n >= 1e9) return (n / 1e9).toFixed(2) + ' Gbps'
  if (n >= 1e6) return (n / 1e6).toFixed(2) + ' Mbps'
  if (n >= 1e3) return (n / 1e3).toFixed(2) + ' Kbps'
  return n.toFixed(0) + ' bps'
}

const headerStyle = {
  background: 'var(--bg-tertiary)',
  color: 'var(--text-secondary)',
  fontWeight: '600'
}
</script>

<style scoped>
.port-rate-table { width: 100%; }
.port-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 600;
}
.status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
}
.port-status.is-up { color: #34d399; }
.port-status.is-up .status-dot { background: #34d399; box-shadow: 0 0 6px rgba(52, 211, 153, 0.6); }
.port-status.is-down { color: #94a3b8; }
.port-status.is-down .status-dot { background: #94a3b8; }
.rate-in { color: #22d3ee; font-variant-numeric: tabular-nums; }
.rate-out { color: #60a5fa; font-variant-numeric: tabular-nums; }
</style>
