<template>
  <div class="mc-view">
    <!-- 顶栏：标题 + 采集引擎真实状态（透明展示 snmp / mock） + 入口 -->
    <div class="mc-toolbar">
      <div class="mc-title">
        <strong>设备监控大屏</strong>
        <span class="mc-sub">指标来自采集引擎落库的真实设备读数，非演示数据</span>
      </div>
      <div class="mc-actions">
        <el-tag :type="modeTagType" size="small" effect="dark">{{ modeText }}</el-tag>
        <span class="mc-engine">{{ engineText }}</span>
        <el-button size="small" :disabled="!store.isElectron" :loading="engineBusy" @click="toggleEngine">
          {{ engineStatus?.running ? '停止引擎' : '启动采集引擎' }}
        </el-button>
        <el-button size="small" @click="discoveryVisible = true">发现与纳管</el-button>
      </div>
    </div>

    <!-- 设备列表 + 详情 -->
    <div class="mc-body" v-if="devices.length">
      <aside class="mc-devlist">
        <el-input
          v-model="keyword"
          placeholder="搜索设备名称 / IP"
          size="small"
          clearable
          class="mc-search"
        />
        <div class="mc-list">
          <button
            v-for="d in filteredDevices"
            :key="d.id"
            class="mc-item"
            :class="{ 'is-active': d.id === selectedId }"
            type="button"
            @click="selectDevice(d)"
          >
            <span class="mc-dot" :class="'dot-' + devStatus(d)"></span>
            <span class="mc-item-main">
              <span class="mc-item-name">{{ d.name || '未命名设备' }}</span>
              <span class="mc-item-ip">{{ d.ip || '无 IP' }}</span>
            </span>
            <el-tag v-if="d.monitor_config && d.monitor_config.enabled" size="small" type="success" effect="plain">监控中</el-tag>
            <el-tag v-else size="small" type="info" effect="plain">未监控</el-tag>
          </button>
          <div v-if="!filteredDevices.length" class="mc-empty">没有匹配的设备</div>
        </div>
      </aside>

      <main class="mc-detail">
        <template v-if="selectedDevice">
          <el-tabs v-model="activeTab" class="mc-tabs">
            <el-tab-pane label="实时总览" name="realtime">
              <DeviceRealtimePanel :device-id="selectedId" :device="selectedDevice" />
            </el-tab-pane>
            <el-tab-pane label="OID 诊断" name="oid">
              <OidProbePanel :devices="devices" :device-id="selectedId" />
            </el-tab-pane>
            <el-tab-pane label="扩展通道" name="channels">
              <SyslogFlowPanel :device-id="selectedId" />
            </el-tab-pane>
            <el-tab-pane label="监控配置" name="config">
              <div class="mc-config">
                <MonitorConfigFields v-model="configModel" />
                <div class="mc-config-actions">
                  <el-button
                    type="primary"
                    size="small"
                    :disabled="!store.isElectron || saving"
                    :loading="saving"
                    @click="saveConfig"
                  >保存监控配置</el-button>
                  <span class="mc-config-hint">保存后采集引擎按此配置读取该设备的真实指标</span>
                </div>
              </div>
            </el-tab-pane>
          </el-tabs>
        </template>
        <el-empty v-else description="请从左侧选择一台设备，查看其真实监控数据" />
      </main>
    </div>

    <!-- 无设备：引导去纳管 -->
    <el-empty
      v-else
      description="暂无设备，请先通过「发现与纳管」添加网络设备"
    >
      <el-button type="primary" @click="discoveryVisible = true">发现与纳管</el-button>
    </el-empty>

    <DiscoveryEnrollDialog v-model="discoveryVisible" @enrolled="onEnrolled" />
  </div>
</template>

<script setup>
/**
 * 设备监控中心（真实数据视图）
 * ---------------------------------------------------------------
 * 替换原先的 Math.random() 合成演示屏：本视图只展示后台真实数据。
 *   - 设备列表来自 useDeviceStore（dbDeviceFindAll，按项目隔离）；
 *   - 选中设备后由子组件 DeviceRealtimePanel 经 useMetricsStore 拉取
 *     loadLatest/loadHistory/loadPorts 并 bindRealtime 实时推送；
 *   - OID 诊断 / 扩展通道 / 监控配置 均为真实 IPC 组件；
 *   - 顶栏展示采集引擎真实 mode（snmp 真实 / mock 模拟），透明可查。
 * 任何无真实数据时，子组件显示「暂无采样 / 暂无端口数据」等真实空状态，
 * 绝不回退到随机示例。
 */
import { ref, computed, watch, onMounted } from 'vue'
import { ElMessage } from 'element-plus'
import { useDeviceStore } from '../../stores/index.js'
import { useMetricsStore } from '../../stores/metrics.js'
import DeviceRealtimePanel from '../../components/monitor/DeviceRealtimePanel.vue'
import OidProbePanel from '../../components/monitor/OidProbePanel.vue'
import SyslogFlowPanel from '../../components/monitor/SyslogFlowPanel.vue'
import MonitorConfigFields from '../../components/monitor/MonitorConfigFields.vue'
import DiscoveryEnrollDialog from '../../components/monitor/DiscoveryEnrollDialog.vue'

const deviceStore = useDeviceStore()
const store = useMetricsStore()

const devices = computed(() => deviceStore.devices || [])
const keyword = ref('')
const selectedId = ref('')
const activeTab = ref('realtime')
const discoveryVisible = ref(false)
const engineBusy = ref(false)
const saving = ref(false)

const filteredDevices = computed(() => {
  const k = keyword.value.trim().toLowerCase()
  if (!k) return devices.value
  return devices.value.filter(d =>
    (d.name || '').toLowerCase().includes(k) || (d.ip || '').toLowerCase().includes(k)
  )
})

const selectedDevice = computed(() => devices.value.find(d => d.id === selectedId.value) || null)

// 监控配置表单：选中设备时载入其 monitor_config，未配置则用表单默认值
const configModel = ref({})
watch(selectedDevice, (d) => {
  configModel.value = d && d.monitor_config ? { ...d.monitor_config } : {}
}, { immediate: true })

function selectDevice(d) {
  selectedId.value = d.id
  activeTab.value = 'realtime'
}

function devStatus(d) {
  const s = String(d?.status || '')
  if (['online', 'offline', 'warning', 'critical'].includes(s)) return s
  return (d.monitor_config && d.monitor_config.enabled) ? 'unknown' : 'offline'
}

// ==================== 采集引擎真实状态 ====================
const engineStatus = computed(() => store.engineStatus)
const engineText = computed(() => {
  const e = engineStatus.value
  if (!e) return '引擎状态未知'
  return e.running
    ? `引擎运行中 · ${e.mode === 'mock' ? '模拟模式' : '真实采集'}`
    : '引擎未运行'
})
const modeTagType = computed(() => {
  const m = engineStatus.value && engineStatus.value.mode
  if (m === 'mock') return 'warning'
  if (m === 'snmp') return 'success'
  return 'info'
})
const modeText = computed(() => {
  const m = engineStatus.value && engineStatus.value.mode
  if (m === 'mock') return '模拟数据模式'
  if (m === 'snmp') return '真实采集模式'
  return '模式未知'
})

async function toggleEngine() {
  engineBusy.value = true
  try {
    if (engineStatus.value && engineStatus.value.running) {
      await store.stopEngine()
      ElMessage.success('已停止采集引擎')
    } else {
      // startEngine({}) 不传 mode：采集引擎默认走 snmp 真实采集（collectors/index.js 已改为默认 snmp）
      await store.startEngine({})
      ElMessage.success('已启动采集引擎（真实 SNMP 采集）')
    }
    await store.refreshEngineStatus()
  } finally {
    engineBusy.value = false
  }
}

async function saveConfig() {
  if (!selectedId.value) return
  saving.value = true
  try {
    const ok = await store.saveMonitorConfig(selectedId.value, configModel.value)
    if (ok) ElMessage.success('监控配置已保存')
    else ElMessage.error(store.error || '保存失败')
  } finally {
    saving.value = false
  }
}

function onEnrolled() {
  // 纳管完成后刷新设备列表，使新设备立即可见
  deviceStore.loadDevices()
  discoveryVisible.value = false
}

onMounted(() => {
  deviceStore.loadDevices()
  store.refreshEngineStatus()
})
</script>

<style scoped>
.mc-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  width: 100%;
  color: var(--text-primary);
  background: var(--bg-base, #0c1420);
}

.mc-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-secondary);
}
.mc-title { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.mc-title strong { font-size: 15px; color: var(--text-strong); font-weight: 600; }
.mc-sub { font-size: 11px; color: var(--text-muted); }
.mc-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.mc-engine { font-size: 12px; color: var(--text-muted); }

.mc-body {
  display: flex;
  flex: 1;
  min-height: 0;
  gap: 0;
}

.mc-devlist {
  width: 280px;
  flex-shrink: 0;
  border-right: 1px solid var(--border-color);
  background: var(--bg-secondary);
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.mc-search { padding: 10px; }
.mc-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mc-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  text-align: left;
  background: transparent;
  border: 1px solid transparent;
  border-radius: var(--radius-md, 8px);
  padding: 8px 10px;
  cursor: pointer;
  color: var(--text-secondary);
  font: inherit;
}
.mc-item:hover { background: var(--bg-tertiary); }
.mc-item.is-active {
  background: var(--bg-active, rgba(34, 211, 238, 0.12));
  border-color: var(--border-focus, #22d3ee);
}
.mc-dot {
  width: 9px; height: 9px; border-radius: 50%;
  background: #94a3b8; flex-shrink: 0;
}
.dot-online { background: #34d399; box-shadow: 0 0 8px rgba(52, 211, 153, 0.7); }
.dot-offline { background: #64748b; }
.dot-warning { background: #f59e0b; box-shadow: 0 0 8px rgba(245, 158, 11, 0.7); }
.dot-critical { background: #f87171; box-shadow: 0 0 8px rgba(248, 113, 113, 0.7); }
.dot-unknown { background: #5b6b89; }
.mc-item-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.mc-item-name { font-size: 13px; color: var(--text-strong); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mc-item-ip { font-size: 11px; color: var(--text-muted); font-family: var(--mono, monospace); }
.mc-empty { font-size: 12px; color: var(--text-muted); padding: 16px 8px; text-align: center; }

.mc-detail {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: auto;
  padding: 12px 14px;
}
.mc-tabs { height: 100%; }

.mc-config-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 14px;
}
.mc-config-hint { font-size: 11px; color: var(--text-muted); }

@media (max-width: 860px) {
  .mc-body { flex-direction: column; }
  .mc-devlist { width: 100%; max-height: 220px; border-right: none; border-bottom: 1px solid var(--border-color); }
}
</style>
