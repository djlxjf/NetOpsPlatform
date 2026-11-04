<template>
  <div class="syslog-flow-panel">
    <el-alert
      type="info"
      :closable="false"
      show-icon
      title="这一页能做什么"
      description="Syslog：接收设备主动发来的日志，按时间 / 源 IP / 级别滚动查看。NetFlow：查看流量 TopN 排行。配置备份：保存设备配置快照，并对比两个版本之间的差异文本。"
      class="channel-alert"
    />
    <el-alert
      v-if="!store.isElectron"
      type="warning"
      :closable="false"
      show-icon
      title="采集引擎仅在桌面端运行"
      description="浏览器环境无法启停接收端口、读取事件或备份配置，按钮不可用。"
      class="desktop-alert"
    />

    <!-- Syslog -->
    <div class="channel-card">
      <div class="channel-head">
        <span class="channel-title">Syslog 事件</span>
        <el-tag :type="syslogRunning ? 'success' : 'info'" size="small" effect="dark">
          {{ syslogRunning ? `接收中 · 端口 ${syslogPortText}` : '未启动' }}
        </el-tag>
      </div>
      <p class="channel-hint">
        点「启动接收」后，桌面端开始监听 UDP 端口；设备把日志发到这个端口，点「刷新事件」即可看到最新记录。
      </p>
      <div class="channel-controls">
        <span class="ctrl-label">监听端口</span>
        <el-input-number v-model="syslogPort" :min="1" :max="65535" size="small" controls-position="right" />
        <el-button type="primary" size="small" :loading="busySyslog" :disabled="!store.isElectron" @click="startSyslog">启动接收</el-button>
        <el-button size="small" :loading="busySyslog" :disabled="!store.isElectron" @click="stopSyslog">停止</el-button>
        <el-button size="small" :disabled="!store.isElectron" @click="refreshSyslog">刷新事件</el-button>
      </div>
      <div class="syslog-list">
        <div v-if="!syslogRows.length" class="empty-line">暂无 syslog 事件 · 启动接收并让设备发送日志后点「刷新事件」</div>
        <div v-for="e in syslogRows" :key="e.key" class="syslog-row">
          <span class="log-time">{{ e.time }}</span>
          <span class="log-source">{{ e.source }}</span>
          <span class="log-level" :class="'lv-' + e.levelClass">{{ e.level }}</span>
          <span class="log-msg">{{ e.message }}</span>
        </div>
      </div>
    </div>

    <!-- NetFlow -->
    <div class="channel-card">
      <div class="channel-head">
        <span class="channel-title">NetFlow 流量 TopN</span>
        <el-tag :type="flowRunning ? 'success' : 'info'" size="small" effect="dark">
          {{ flowRunning ? `接收中 · 端口 ${flowPortText}` : '未启动' }}
        </el-tag>
      </div>
      <p class="channel-hint">
        启动后桌面端在指定 UDP 端口接收流记录，表格按后端返回的 TopN 结果展示；列名按实际返回字段自动映射为中文。
      </p>
      <div class="channel-controls">
        <span class="ctrl-label">监听端口</span>
        <el-input-number v-model="flowPort" :min="1" :max="65535" size="small" controls-position="right" />
        <el-button type="primary" size="small" :loading="busyFlow" :disabled="!store.isElectron" @click="startFlow">启动接收</el-button>
        <el-button size="small" :loading="busyFlow" :disabled="!store.isElectron" @click="stopFlow">停止</el-button>
        <el-button size="small" :disabled="!store.isElectron" @click="refreshFlow">刷新 TopN</el-button>
      </div>
      <el-table
        :data="store.flowTopN"
        size="small"
        max-height="240"
        empty-text="暂无 NetFlow TopN 数据"
        :header-cell-style="headerStyle"
      >
        <el-table-column v-for="col in flowColumns" :key="col.prop" :prop="col.prop" :label="col.label" min-width="130" show-overflow-tooltip>
          <template #default="{ row }">{{ formatFlowValue(row[col.prop]) }}</template>
        </el-table-column>
      </el-table>
    </div>

    <!-- 配置备份 / 差异 -->
    <div class="channel-card">
      <div class="channel-head"><span class="channel-title">配置备份与差异对比</span></div>
      <p class="channel-hint">
        点「立即备份」保存一份当前配置快照；在下拉框里选择旧版本与新版本，再点「查看差异」，下方文本框显示两段配置的差异（只读）。
      </p>
      <div class="channel-controls wrap">
        <span class="ctrl-label">设备 ID</span>
        <el-input v-model="deviceIdInput" placeholder="设备 ID" size="small" style="width: 200px" clearable />
        <el-button type="primary" size="small" :loading="busyBackup" :disabled="!store.isElectron" @click="doBackup">立即备份</el-button>
        <el-button size="small" :disabled="!store.isElectron" @click="refreshBackups">刷新备份列表</el-button>
      </div>
      <div class="channel-controls wrap">
        <span class="ctrl-label">对比基线（旧）</span>
        <el-select v-model="fromId" size="small" clearable placeholder="选择旧版本" style="width: 210px">
          <el-option v-for="o in backupOptions" :key="o.id" :label="o.label" :value="o.id" />
        </el-select>
        <span class="ctrl-label">对比目标（新）</span>
        <el-select v-model="toId" size="small" clearable placeholder="选择新版本" style="width: 210px">
          <el-option v-for="o in backupOptions" :key="o.id" :label="o.label" :value="o.id" />
        </el-select>
        <el-button size="small" :disabled="!store.isElectron" @click="doDiff">查看差异</el-button>
      </div>
      <el-input
        type="textarea"
        :model-value="store.configDiff"
        :rows="8"
        readonly
        placeholder="差异文本会显示在这里（点击「查看差异」后加载）"
        class="diff-textarea"
      />
    </div>

    <div v-if="store.error" class="error-line">{{ store.error }}</div>
  </div>
</template>

<script setup>
/**
 * P7 扩展通道：syslog 事件 / NetFlow TopN / 配置备份与 diff
 */
import { ref, computed, watch, onMounted } from 'vue'
import { ElMessage } from 'element-plus'
import { useMetricsStore } from '../../stores/metrics.js'

const props = defineProps({
  deviceId: { type: String, default: '' }
})

const store = useMetricsStore()
const syslogPort = ref(514)
const flowPort = ref(2055)
const deviceIdInput = ref(props.deviceId || '')
const fromId = ref('')
const toId = ref('')
const busySyslog = ref(false)
const busyFlow = ref(false)
const busyBackup = ref(false)

const headerStyle = { background: 'var(--bg-tertiary)', color: 'var(--text-secondary)', fontWeight: '600' }

watch(() => props.deviceId, (v) => {
  if (v) deviceIdInput.value = v
})

function isRunning(v) {
  if (!v) return false
  if (typeof v === 'string') return v === 'running' || v === 'started' || v === 'listening'
  return !!(v.running ?? v.started ?? v.listening ?? (v.status === 'running'))
}
function portOf(v, fallback) {
  const p = Number(v?.port ?? v?.listenPort)
  return Number.isFinite(p) && p > 0 ? p : fallback
}
const syslogRunning = computed(() => isRunning(store.syslogStatus))
const flowRunning = computed(() => isRunning(store.flowStatus))
const syslogPortText = computed(() => portOf(store.syslogStatus, syslogPort.value))
const flowPortText = computed(() => portOf(store.flowStatus, flowPort.value))

function fmtTime(v) {
  if (v === null || v === undefined || v === '') return '—'
  const raw = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : v
  const d = new Date(raw)
  return isNaN(d.getTime()) ? String(v) : d.toLocaleString('zh-CN', { hour12: false })
}
function levelClass(v) {
  const s = String(v || '').toLowerCase()
  if (/err|fatal|crit|alert|emerg|严重|错误/.test(s)) return 'danger'
  if (/warn|警告|注意/.test(s)) return 'warning'
  return 'info'
}
const syslogRows = computed(() => {
  const list = Array.isArray(store.syslogEvents) ? store.syslogEvents : []
  return list.map((e, i) => ({
    key: e?.id ?? e?.ts ?? i,
    time: fmtTime(e?.ts ?? e?.timestamp ?? e?.time ?? e?.receivedAt ?? e?.received_at),
    source: e?.source ?? e?.srcIp ?? e?.sourceIp ?? e?.source_ip ?? e?.src_ip ?? e?.host ?? '—',
    level: String(e?.level ?? e?.severity ?? e?.priority ?? 'info'),
    levelClass: levelClass(e?.level ?? e?.severity ?? e?.priority),
    message: e?.message ?? e?.msg ?? e?.content ?? (e && typeof e === 'object' ? JSON.stringify(e) : String(e))
  }))
})

// TopN 字段名不固定：按实际返回键生成列，并把常见键映射成中文表头
const FLOW_LABELS = {
  rank: '排名', ip: 'IP', name: '名称',
  srcIp: '源 IP', src_ip: '源 IP', srcAddr: '源 IP', source: '源地址', src: '源',
  dstIp: '目的 IP', dst_ip: '目的 IP', dstAddr: '目的 IP', destination: '目的地址', dst: '目的',
  srcPort: '源端口', dstPort: '目的端口',
  protocol: '协议', proto: '协议', protocolName: '协议',
  bytes: '字节数', octets: '字节数', inBytes: '字节数',
  packets: '包数', pkts: '包数', flows: '流数', count: '流数', app: '应用'
}
const flowColumns = computed(() => {
  const rows = Array.isArray(store.flowTopN) ? store.flowTopN : []
  const keys = []
  const seen = new Set()
  for (const r of rows.slice(0, 20)) {
    if (!r || typeof r !== 'object') continue
    for (const k of Object.keys(r)) {
      if (!seen.has(k)) { seen.add(k); keys.push(k) }
    }
  }
  return keys.slice(0, 8).map((k) => ({ prop: k, label: FLOW_LABELS[k] || k }))
})
function formatFlowValue(v) {
  if (v === null || v === undefined || v === '') return '—'
  if (typeof v === 'number' && Number.isFinite(v)) return v.toLocaleString('zh-CN')
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

// 主进程 config-diff 需要「数字版本号」(version)，不是备份记录 id。
// 备份列表按 version 倒序返回，因此 [0] 为最新版本、[1] 为上一版本。
const backupOptions = computed(() => {
  const list = Array.isArray(store.configBackups) ? store.configBackups : []
  return list.map((b, i) => {
    const version = b && typeof b === 'object' ? (b.version ?? b.v ?? b.id ?? i + 1) : (i + 1)
    const time = b && typeof b === 'object' ? (b.created_at ?? b.createdAt ?? b.ts ?? b.time ?? '') : ''
    return { id: String(version), label: `v${version}${time ? ' · ' + time : ''}` }
  })
})

async function startSyslog() {
  busySyslog.value = true
  try {
    const r = await store.startSyslog(syslogPort.value)
    if (r === undefined) ElMessage.error(store.error || '启动 syslog 失败')
    else ElMessage.success(`syslog 接收已启动（端口 ${syslogPort.value}）`)
  } finally { busySyslog.value = false }
}
async function stopSyslog() {
  busySyslog.value = true
  try {
    const r = await store.stopSyslog()
    if (r === undefined) ElMessage.error(store.error || '停止 syslog 失败')
    else ElMessage.success('syslog 接收已停止')
  } finally { busySyslog.value = false }
}
async function refreshSyslog() {
  const r = await store.loadSyslogEvents({})
  if (r === undefined) ElMessage.error(store.error || '刷新 syslog 事件失败')
}
async function startFlow() {
  busyFlow.value = true
  try {
    const r = await store.startFlow(flowPort.value)
    if (r === undefined) ElMessage.error(store.error || '启动 NetFlow 失败')
    else ElMessage.success(`NetFlow 接收已启动（端口 ${flowPort.value}）`)
  } finally { busyFlow.value = false }
}
async function stopFlow() {
  busyFlow.value = true
  try {
    const r = await store.stopFlow()
    if (r === undefined) ElMessage.error(store.error || '停止 NetFlow 失败')
    else ElMessage.success('NetFlow 接收已停止')
  } finally { busyFlow.value = false }
}
async function refreshFlow() {
  const r = await store.loadFlowTopN({})
  if (r === undefined) ElMessage.error(store.error || '刷新 NetFlow TopN 失败')
}
async function doBackup() {
  if (!deviceIdInput.value) { ElMessage.warning('请先填写设备 ID'); return }
  busyBackup.value = true
  try {
    const r = await store.backupConfig(deviceIdInput.value)
    if (r === undefined) { ElMessage.error(store.error || '配置备份失败'); return }
    // 外层信封 success 之外，备份模块自身还会返回 { ok:false, error }
    if (r && r.ok === false) { ElMessage.error(`配置备份失败：${r.error || '未提供原因'}`); return }
    ElMessage.success('配置已备份，备份列表已刷新')
  } finally { busyBackup.value = false }
}
function refreshBackups() {
  if (!deviceIdInput.value) { ElMessage.warning('请先填写设备 ID'); return }
  store.loadConfigBackupList(deviceIdInput.value)
}
async function doDiff() {
  if (!deviceIdInput.value) { ElMessage.warning('请先填写设备 ID'); return }
  // 未手动选择时，默认对比最近两个版本（列表按版本号倒序）
  if ((!fromId.value || !toId.value) && backupOptions.value.length >= 2) {
    fromId.value = backupOptions.value[1].id
    toId.value = backupOptions.value[0].id
  }
  // 主进程 config-diff 读取 v1/v2，且要求是数字版本号
  const opts = { deviceId: deviceIdInput.value }
  const v1 = Number(fromId.value)
  const v2 = Number(toId.value)
  if (Number.isFinite(v1)) opts.v1 = v1
  if (Number.isFinite(v2)) opts.v2 = v2
  if (opts.v1 === undefined || opts.v2 === undefined) {
    ElMessage.warning('请先在备份列表中点「刷新备份列表」，并至少保留两个版本后再对比')
    return
  }
  const r = await store.loadConfigDiff(opts)
  if (r === undefined) ElMessage.error(store.error || '加载配置差异失败')
}

async function refreshAll() {
  await Promise.all([
    store.refreshSyslogStatus(),
    store.refreshFlowStatus(),
    store.loadSyslogEvents({}),
    store.loadFlowTopN({})
  ])
  if (deviceIdInput.value) await store.loadConfigBackupList(deviceIdInput.value)
}
onMounted(() => { refreshAll() })
</script>

<style scoped>
.channel-alert { margin-bottom: 10px; }
.desktop-alert { margin-bottom: 12px; }
.channel-card {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  padding: 12px 14px;
  margin-bottom: 14px;
}
.channel-head { display: flex; align-items: center; gap: 12px; margin-bottom: 6px; }
.channel-title { font-size: 13px; font-weight: 600; color: var(--text-strong); }
.channel-hint { font-size: 11px; color: var(--text-muted); line-height: 1.6; margin: 0 0 10px; }
.channel-controls { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.channel-controls.wrap { flex-wrap: wrap; }
.ctrl-label { font-size: 12px; color: var(--text-secondary); }
.syslog-list {
  max-height: 220px;
  overflow-y: auto;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm);
  padding: 4px 0;
}
.empty-line { font-size: 12px; color: var(--text-muted); padding: 16px; text-align: center; }
.syslog-row {
  display: grid;
  grid-template-columns: 150px 130px 76px minmax(0, 1fr);
  gap: 8px;
  align-items: baseline;
  padding: 5px 10px;
  border-bottom: 1px solid var(--border-faint);
  font-size: 12px;
}
.syslog-row:last-child { border-bottom: none; }
.log-time { color: var(--text-muted); font-family: var(--mono, monospace); font-size: 11px; }
.log-source { color: #38bdf8; font-family: var(--mono, monospace); font-size: 11px; }
.log-level { font-size: 11px; font-weight: 600; }
.lv-danger { color: #f87171; }
.lv-warning { color: #f59e0b; }
.lv-info { color: #8a99b5; }
.log-msg { color: var(--text-secondary); word-break: break-all; }
.diff-textarea { margin-top: 4px; }
:deep(.diff-textarea .el-textarea__inner) {
  font-family: var(--mono, monospace);
  font-size: 12px;
  line-height: 1.6;
}
.error-line { margin-top: 8px; font-size: 12px; color: #f87171; }
@media (max-width: 720px) {
  .syslog-row { grid-template-columns: 1fr; gap: 2px; }
}
</style>
