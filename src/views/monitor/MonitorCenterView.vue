<template>
  <PageLayout title="设备监控中心" subtitle="全网设备统一纳管与实时监控">
    <template #actions>
      <el-button size="small" @click="loadDevices">
        <el-icon><Refresh /></el-icon> 刷新设备列表
      </el-button>
    </template>

    <!-- ===== 顶部：采集引擎控制条 ===== -->
    <section class="mc-card engine-bar">
      <div class="engine-left">
        <span class="engine-state" :class="engineRunning ? 'is-running' : 'is-stopped'">
          <span class="state-dot"></span>{{ engineStateText }}
        </span>
        <span class="engine-meta">当前模式：{{ engineMode === 'snmp' ? '真实采集 (snmp)' : '模拟演示 (mock)' }}</span>
      </div>
      <div class="engine-actions">
        <el-button type="primary" size="small" :loading="store.loading" :disabled="!store.isElectron" @click="onEngineStart">启动引擎</el-button>
        <el-button size="small" :loading="store.loading" :disabled="!store.isElectron" @click="onEngineStop">停止引擎</el-button>
        <el-button size="small" :disabled="!store.isElectron" @click="onTickOnce">单次采集</el-button>
        <el-radio-group v-model="engineMode" size="small" @change="onModeChange">
          <el-radio-button value="mock">mock</el-radio-button>
          <el-radio-button value="snmp">snmp</el-radio-button>
        </el-radio-group>
      </div>
    </section>

    <!-- 模拟注入区（演示告警用） -->
    <section class="mc-card inject-bar">
      <div class="inject-title">
        <el-icon><InfoFilled /></el-icon>
        <span>演示工具：模拟越限 / 离线</span>
      </div>
      <div class="inject-actions">
        <el-button size="small" type="warning" plain :disabled="!store.isElectron || !selectedDeviceId" @click="injectOverload">注入越限指标</el-button>
        <el-button size="small" type="danger" plain :disabled="!store.isElectron || !selectedDeviceId" @click="injectOffline">模拟设备离线</el-button>
        <el-button size="small" :disabled="!store.isElectron || !selectedDeviceId" @click="clearInject">清除模拟</el-button>
        <span class="inject-target">作用设备：{{ selectedDevice?.name || '未选择' }}</span>
      </div>
      <p class="inject-hint">
        模拟注入只改变采集引擎为这台设备产生的演示数据，用于查看越限变色与告警效果，<b>不会</b>改动真实设备。
        mock 模式为演示数据，snmp 模式才会读取真实设备；切换模式后需重新启动引擎生效。
      </p>
    </section>

    <el-alert
      v-if="!store.isElectron"
      type="info"
      :closable="false"
      show-icon
      title="采集引擎仅在桌面端运行"
      description="当前为浏览器环境，指标、发现、诊断、Syslog 等能力不可用；页面仅展示布局与说明。"
      class="desktop-alert"
    />

    <div v-if="store.error" class="global-error">{{ store.error }}</div>

    <!-- ===== 主体：左设备列表 + 右实时面板 ===== -->
    <div class="main-grid">
      <aside class="mc-card device-list">
        <div class="list-head">
          <span class="list-title">设备列表</span>
          <el-tag size="small" effect="plain">共 {{ devices.length }} 台</el-tag>
        </div>
        <el-input v-model="searchText" size="small" placeholder="搜索设备名称 / IP" clearable class="list-search">
          <template #prefix><el-icon><Search /></el-icon></template>
        </el-input>
        <p v-if="deviceListHint" class="list-hint">{{ deviceListHint }}</p>
        <div class="device-items">
          <div
            v-for="d in filteredDevices"
            :key="d.id"
            class="device-item"
            :class="{ 'is-active': String(d.id) === String(selectedDeviceId) }"
            @click="selectDevice(d)"
          >
            <span class="item-dot" :class="d.status === 'offline' ? 'dot-offline' : 'dot-online'"></span>
            <div class="item-text">
              <div class="item-name">{{ d.name || '未命名设备' }}</div>
              <div class="item-ip">{{ d.ip || '无 IP' }}</div>
            </div>
            <span class="item-tag">{{ d.vendor || '—' }}</span>
          </div>
          <div v-if="!filteredDevices.length" class="list-empty">
            {{ devices.length ? '没有匹配的设备' : '暂无设备 · 可到「设备管理」添加，或用下方「发现与批量纳管」自动入库' }}
          </div>
        </div>
        <p class="list-foot">点击某台设备，右侧会显示它的实时指标、趋势曲线和端口速率。</p>
      </aside>

      <section class="mc-card realtime-wrap">
        <DeviceRealtimePanel
          :device-id="selectedDeviceId"
          :device="selectedDevice"
        />
      </section>
    </div>

    <!-- ===== 下方功能 Tab ===== -->
    <section class="mc-card tab-card">
      <el-tabs v-model="activeTab">
        <el-tab-pane label="7 天趋势" name="trend">
          <p class="tab-hint">
            这里按<b>小时聚合</b>展示最近 7 天的走势，适合看长期规律；右侧实时面板里的 24 小时曲线适合看短时波动。
            点「刷新 7 天曲线」重新读取。
          </p>
          <div class="tab-toolbar">
            <el-radio-group v-model="trend7dMetric" size="small">
              <el-radio-button value="cpu">CPU</el-radio-button>
              <el-radio-button value="mem">内存</el-radio-button>
              <el-radio-button value="temp">温度</el-radio-button>
            </el-radio-group>
            <el-button size="small" :disabled="!selectedDeviceId" @click="load7dTrend">刷新 7 天曲线</el-button>
            <span v-if="trend7dHint" class="tab-inline-hint">{{ trend7dHint }}</span>
          </div>
          <MetricTrendChart :history="trend7dHistory" bucket="1h" :metric="trend7dMetric" />
        </el-tab-pane>

        <el-tab-pane label="端口速率摘要" name="ports">
          <p class="tab-hint">
            列出当前设备各端口的 UP / DOWN 状态与入向、出向速率。速率已按 bps→Kbps/Mbps/Gbps 自动换算；
            若为空，请到「监控配置」打开端口采集并启动引擎。
          </p>
          <PortRateTable :ports="portsSummary" />
        </el-tab-pane>

        <el-tab-pane label="发现与批量纳管" name="discovery">
          <p class="tab-hint">
            还不知道网段里有哪些设备？点下面的按钮，按「输入网段 → 查看活跃 IP → 识别厂商型号 → 勾选入库」三步操作，
            就能把设备批量写进档案并同步到数智机房。识别结果属于推断，低置信度会明确标注「未核实，建议人工确认」。
          </p>
          <el-button type="primary" size="small" @click="discoveryVisible = true">打开发现与批量纳管</el-button>
        </el-tab-pane>

        <el-tab-pane label="OID 诊断" name="oid">
          <p class="tab-hint">
            监控读不到数据时用这里排查：输入 OID 试读，或做一次自动能力探测，看看设备到底支持哪些指标。
            错误提示会按「网络不可达 / SNMP 超时 / 团体名错误 / OID 不存在」给出中文定位建议（均为推断，需人工确认）。
          </p>
          <OidProbePanel :devices="devices" :device-id="selectedDeviceId" />
        </el-tab-pane>

        <el-tab-pane label="扩展通道" name="extra">
          <p class="tab-hint">
            接收设备 Syslog 日志、查看 NetFlow 流量 TopN，以及备份配置并对比两次备份的差异文本。
            各通道需要分别点「启动接收」才会工作。
          </p>
          <SyslogFlowPanel :device-id="selectedDeviceId" />
        </el-tab-pane>

        <el-tab-pane label="监控配置" name="config">
          <p class="tab-hint">
            编辑当前设备的监控参数：是否启用、采集模式、SNMP 凭据、端口与轮询周期、告警阈值、机柜绑定。
            所有凭据类输入框均为密文显示。
          </p>
          <el-alert
            type="success"
            :closable="false"
            show-icon
            title="保存即写入设备库"
            description="点「保存监控配置」按钮，会把当前参数写入设备档案库，立即影响采集与告警；SNMP 凭据（团体名 / v3 口令）加密落库，不以明文保存或回显。切换采集模式或凭据后，重启采集引擎即可生效。"
            class="save-notice"
          />
          <MonitorConfigFields v-model="configDraft" />
          <div class="config-footer">
            <el-button
              type="primary"
              size="small"
              :loading="store.loading"
              :disabled="!selectedDeviceId || !store.isElectron"
              @click="saveConfig"
            >保存监控配置</el-button>
            <span class="config-foot-hint">将写入设备档案库，作用于所选设备：{{ selectedDevice?.name || '未选择' }}</span>
          </div>
        </el-tab-pane>
      </el-tabs>
    </section>

    <DiscoveryEnrollDialog v-model="discoveryVisible" @enrolled="reloadDevices" />
  </PageLayout>
</template>

<script setup>
/**
 * 监控中心组装页（自带完整布局与中文说明）
 * 所有能力经 window.electronAPI（判空降级），不直接触网 / 写库。
 * 「7 天趋势」单独读取，避免与 DeviceRealtimePanel 共享 store.history 造成互相覆盖。
 */
import { ref, computed, watch, onMounted } from 'vue'
import { ElMessage } from 'element-plus'
import { Refresh, Search, InfoFilled } from '@element-plus/icons-vue'
import PageLayout from '../../components/PageLayout.vue'
import { useMetricsStore } from '../../stores/metrics.js'
import DeviceRealtimePanel from '../../components/monitor/DeviceRealtimePanel.vue'
import MetricTrendChart from '../../components/monitor/MetricTrendChart.vue'
import PortRateTable from '../../components/monitor/PortRateTable.vue'
import DiscoveryEnrollDialog from '../../components/monitor/DiscoveryEnrollDialog.vue'
import OidProbePanel from '../../components/monitor/OidProbePanel.vue'
import SyslogFlowPanel from '../../components/monitor/SyslogFlowPanel.vue'
import MonitorConfigFields from '../../components/monitor/MonitorConfigFields.vue'

const store = useMetricsStore()

// 与主进程 metricDAO.localISO 一致：本地时区 ISO（无 Z），SQLite 按文本比较时间
function localISO(d) {
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

const devices = ref([])
const deviceListHint = ref('')
const searchText = ref('')
const selectedDeviceId = ref('')
const discoveryVisible = ref(false)
const activeTab = ref('trend')
const configDraft = ref({})
const engineMode = ref('mock')
const trend7dHistory = ref([])
const trend7dHint = ref('')
const trend7dMetric = ref('cpu')

const filteredDevices = computed(() => {
  const s = searchText.value.trim().toLowerCase()
  if (!s) return devices.value
  return devices.value.filter((d) =>
    String(d.name || '').toLowerCase().includes(s) ||
    String(d.ip || '').toLowerCase().includes(s) ||
    String(d.vendor || '').toLowerCase().includes(s)
  )
})
const selectedDevice = computed(() =>
  devices.value.find((d) => String(d.id) === String(selectedDeviceId.value)) || null
)
const portsSummary = computed(() => {
  const sample = store.latestByDevice?.[selectedDeviceId.value]
  if (Array.isArray(sample?.ports) && sample.ports.length) return sample.ports
  return store.ports || []
})

const engineRunning = computed(() => {
  const s = store.engineStatus
  if (!s) return false
  if (typeof s === 'string') return s === 'running' || s === 'started'
  return !!(s.running ?? s.started ?? (s.status === 'running') ?? (s.state === 'running'))
})
const engineStateText = computed(() => {
  if (!store.isElectron) return '桌面端未就绪'
  if (!store.engineStatus) return '状态未获取（点「启动引擎」或「单次采集」）'
  return engineRunning.value ? '采集中' : '已停止'
})

watch(() => store.engineStatus, (s) => {
  if (s && typeof s === 'object' && (s.mode === 'mock' || s.mode === 'snmp')) engineMode.value = s.mode
})

// 设备列表：契约通道不存在时降级为空列表并给出提示
async function loadDevices() {
  devices.value = []
  deviceListHint.value = ''
  try {
    const fn = typeof window !== 'undefined' ? window.electronAPI?.dbDeviceFindAll : null
    if (typeof fn !== 'function') {
      deviceListHint.value = '当前环境未提供设备档案读取能力（dbDeviceFindAll），设备列表为空。请用桌面客户端打开本页。'
      return
    }
    const res = await fn({})
    let list = []
    if (Array.isArray(res)) list = res
    else if (Array.isArray(res?.data)) list = res.data
    else if (Array.isArray(res?.data?.rows)) list = res.data.rows
    else if (res?.success === false) {
      deviceListHint.value = `读取设备档案失败：${res.error || '未知错误'}`
      return
    }
    devices.value = list.map((d, i) => ({
      id: d?.id ?? d?.device_id ?? `row-${i}`,
      name: d?.name ?? d?.device_name ?? '',
      ip: d?.ip ?? d?.ip_address ?? d?.managementIp ?? '',
      vendor: d?.vendor ?? '',
      status: d?.status ?? 'unknown',
      monitor_config: parseMonitorConfig(d?.monitor_config ?? d?.monitorConfig),
      monitorConfig: parseMonitorConfig(d?.monitor_config ?? d?.monitorConfig)
    }))
    if (!deviceListHint.value && !devices.value.length) {
      deviceListHint.value = '设备档案为空，可在「设备管理」添加设备，或用「发现与批量纳管」自动入库。'
    }
    if (!selectedDeviceId.value && devices.value.length) {
      selectedDeviceId.value = String(devices.value[0].id)
    }
    if (selectedDeviceId.value && !devices.value.some((d) => String(d.id) === String(selectedDeviceId.value))) {
      selectedDeviceId.value = devices.value.length ? String(devices.value[0].id) : ''
    }
  } catch (e) {
    devices.value = []
    deviceListHint.value = `读取设备档案异常：${e?.message || String(e)}`
  }
}

function parseMonitorConfig(v) {
  if (!v) return {}
  if (typeof v === 'object') return v
  if (typeof v === 'string') {
    try { return JSON.parse(v) } catch { return {} }
  }
  return {}
}

function selectDevice(d) {
  selectedDeviceId.value = String(d.id)
}

// 切换设备时载入该设备已保存的监控配置（从设备档案读取，不再使用本机草稿）
watch(selectedDevice, (d) => {
  if (!d) { configDraft.value = {}; return }
  const base = { ...(d.monitor_config || {}) }
  configDraft.value = { ...base }
})

function reloadDevices() { loadDevices() }

// ===== 引擎控制 =====
async function onEngineStart() {
  const r = await store.startEngine()
  if (r === undefined) ElMessage.error(store.error || '启动采集引擎失败')
  else ElMessage.success('采集引擎已启动')
}
async function onEngineStop() {
  const r = await store.stopEngine()
  if (r === undefined) ElMessage.error(store.error || '停止采集引擎失败')
  else ElMessage.success('采集引擎已停止')
}
async function onTickOnce() {
  const r = await store.tickOnce()
  if (r === undefined) ElMessage.error(store.error || '单次采集失败')
  else ElMessage.success('已完成一次采集，可点右侧「刷新」查看')
}
async function onModeChange(m) {
  const r = await store.setMode(m)
  if (r === undefined) ElMessage.error(store.error || '切换采集模式失败')
  else ElMessage.success(`采集模式已切换为 ${m === 'snmp' ? 'snmp（真实设备）' : 'mock（模拟演示）'}`)
}
async function injectOverload() {
  if (!selectedDeviceId.value) return
  const r = await store.injectScenario(selectedDeviceId.value, { cpuPct: 96, memPct: 93, tempC: 78, offline: false })
  if (r === undefined) ElMessage.error(store.error || '注入越限指标失败')
  else ElMessage.success('已注入越限指标，稍候刷新即可看到变色')
}
async function injectOffline() {
  if (!selectedDeviceId.value) return
  const r = await store.injectScenario(selectedDeviceId.value, { offline: true })
  if (r === undefined) ElMessage.error(store.error || '模拟离线失败')
  else ElMessage.success('已模拟设备离线')
}
async function clearInject() {
  if (!selectedDeviceId.value) return
  const r = await store.clearScenario(selectedDeviceId.value)
  if (r === undefined) ElMessage.error(store.error || '清除模拟场景失败')
  else ElMessage.success('已清除模拟场景')
}

// ===== 7 天曲线（独立读取，避免覆盖 store.history） =====
async function load7dTrend() {
  trend7dHistory.value = []
  const id = selectedDeviceId.value
  if (!id) { trend7dHint.value = '请先在左侧选择一台设备'; return }
  const fn = typeof window !== 'undefined' ? window.electronAPI?.metricsHistory : null
  if (typeof fn !== 'function') {
    trend7dHint.value = '采集引擎仅在桌面端运行，无法加载 7 天曲线'
    return
  }
  const toTs = localISO(new Date())
  const fromTs = localISO(new Date(Date.now() - 168 * 3600 * 1000))
  try {
    const res = await fn({ deviceId: id, fromTs, toTs, bucket: '1h' })
    if (!res || res.success === false) {
      trend7dHint.value = `加载 7 天曲线失败：${res?.error || '桌面端未返回有效结果'}`
      return
    }
    trend7dHistory.value = Array.isArray(res.data) ? res.data : []
    trend7dHint.value = trend7dHistory.value.length ? '' : '暂无 7 天历史数据，启动引擎并等待聚合后重试'
  } catch (e) {
    trend7dHint.value = `加载 7 天曲线异常：${e?.message || String(e)}`
  }
}

// 把当前编辑的监控配置写入设备档案库
async function saveConfig() {
  if (!selectedDeviceId.value) { ElMessage.warning('请先选择一台设备'); return }
  const ok = await store.saveMonitorConfig(selectedDeviceId.value, configDraft.value)
  if (ok) ElMessage.success('监控配置已保存到设备库')
  else ElMessage.warning(store.error || '保存失败')
}

watch(activeTab, (t) => { if (t === 'trend') load7dTrend() })
watch(selectedDeviceId, () => { if (activeTab.value === 'trend') load7dTrend() })

onMounted(async () => {
  await loadDevices()
  store.refreshEngineStatus()
  load7dTrend()
})
</script>

<style scoped>
.mc-card {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  padding: 14px 16px;
}
.engine-bar {
  display: flex; align-items: center; justify-content: space-between;
  gap: 14px; flex-wrap: wrap;
}
.engine-left { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.engine-state { display: inline-flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 600; }
.engine-state .state-dot { width: 9px; height: 9px; border-radius: 50%; background: #64748b; }
.engine-state.is-running { color: #34d399; }
.engine-state.is-running .state-dot { background: #34d399; box-shadow: 0 0 8px rgba(52, 211, 153, 0.7); }
.engine-state.is-stopped { color: var(--text-secondary); }
.engine-meta { font-size: 12px; color: var(--text-muted); }
.engine-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.inject-bar { display: flex; flex-direction: column; gap: 8px; }
.inject-title { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: var(--text-strong); }
.inject-title .el-icon { color: #22d3ee; }
.inject-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.inject-target { font-size: 12px; color: var(--text-muted); }
.inject-hint { font-size: 11px; color: var(--text-muted); line-height: 1.6; margin: 0; }

.desktop-alert { margin: 2px 0; }
.global-error {
  font-size: 12px; color: #f87171;
  background: rgba(248, 113, 113, 0.08);
  border: 1px solid rgba(248, 113, 113, 0.25);
  border-radius: var(--radius-sm);
  padding: 8px 12px;
}

.main-grid {
  display: grid;
  grid-template-columns: 270px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}
@media (max-width: 920px) {
  .main-grid { grid-template-columns: 1fr; }
}

.device-list { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.list-head { display: flex; align-items: center; justify-content: space-between; }
.list-title { font-size: 13px; font-weight: 600; color: var(--text-strong); }
.list-hint { font-size: 11px; color: #f59e0b; line-height: 1.6; margin: 0; }
.device-items {
  max-height: 460px; overflow-y: auto;
  display: flex; flex-direction: column; gap: 4px;
}
.device-item {
  display: flex; align-items: center; gap: 9px;
  padding: 9px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  cursor: pointer;
  transition: var(--transition);
}
.device-item:hover { background: var(--bg-hover); }
.device-item.is-active {
  background: var(--bg-active);
  border-color: var(--border-focus);
}
.item-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.dot-online { background: #34d399; box-shadow: 0 0 6px rgba(52, 211, 153, 0.6); }
.dot-offline { background: #64748b; }
.item-text { flex: 1; min-width: 0; }
.item-name { font-size: 12px; color: var(--text-strong); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.item-ip { font-size: 11px; color: var(--text-muted); font-family: var(--mono, monospace); }
.item-tag { font-size: 10px; color: var(--text-muted); max-width: 70px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.list-empty { font-size: 12px; color: var(--text-muted); padding: 18px 8px; text-align: center; line-height: 1.7; }
.list-foot { font-size: 11px; color: var(--text-muted); line-height: 1.6; margin: 0; }

.realtime-wrap { min-width: 0; }
.tab-card { min-width: 0; }
.tab-hint {
  font-size: 12px; color: var(--text-secondary); line-height: 1.7;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  margin: 0 0 12px;
}
.tab-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 10px; }
.tab-inline-hint { font-size: 11px; color: var(--text-muted); }
.save-notice { margin-bottom: 14px; }
.config-footer { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 14px; }
.config-foot-hint { font-size: 11px; color: var(--text-muted); }
:deep(.el-tabs__item) { color: var(--text-secondary); }
</style>
