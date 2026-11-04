<template>
  <el-dialog
    v-model="visible"
    title="发现与批量纳管"
    width="900px"
    :close-on-click-modal="false"
    class="discovery-dialog"
  >
    <el-alert
      v-if="!store.isElectron"
      type="info"
      :closable="false"
      show-icon
      title="采集引擎仅在桌面端运行"
      description="发现、识别与入库都需要桌面端采集引擎，浏览器环境下按钮不可用。"
      class="desktop-alert"
    />

    <div class="discovery-steps">
      <div
        v-for="(s, i) in stepDefs"
        :key="i"
        class="step-chip"
        :class="{ 'is-active': i === step, 'is-done': i < step }"
      >
        <span class="step-index">{{ i + 1 }}</span>
        <span class="step-text">
          <b>{{ s.title }}</b>
          <small>{{ s.desc }}</small>
        </span>
      </div>
    </div>

    <!-- 步骤 1：扫描 -->
    <div v-if="step === 0" class="step-body">
      <p class="step-hint">
        输入一个网段（CIDR，如 <code>192.168.1.0/24</code>），点「开始扫描」会列出网段内活跃的 IP、MAC 与响应时间。
        扫描只能证明「有主机在线」，不代表已经确认了设备厂商或型号。
      </p>
      <div class="scan-bar">
        <el-input v-model="cidr" placeholder="输入网段，如 192.168.1.0/24" style="width: 280px" clearable />
        <el-button type="primary" :loading="busy" :disabled="!store.isElectron" @click="doScan">
          开始扫描
        </el-button>
        <span class="bar-tip">已发现 {{ store.discoveryResults.length }} 个活跃地址</span>
      </div>
      <el-table
        ref="scanTableRef"
        :data="store.discoveryResults"
        size="small"
        height="260"
        @selection-change="onScanSelection"
        empty-text="尚未扫描，或该网段内没有活跃主机"
        :header-cell-style="headerStyle"
      >
        <el-table-column type="selection" width="42" />
        <el-table-column prop="ip" label="IP 地址" min-width="150" />
        <el-table-column prop="mac" label="MAC 地址" min-width="170">
          <template #default="{ row }">{{ row.mac || '—' }}</template>
        </el-table-column>
        <el-table-column label="响应时间" width="120">
          <template #default="{ row }">{{ fmtRtt(row.rttMs) }}</template>
        </el-table-column>
      </el-table>
      <div class="step-footer">
        <span class="selection-info">已勾选 {{ selectedScanRows.length }} 个 IP</span>
        <el-button
          type="primary"
          :disabled="!selectedScanRows.length || !store.isElectron"
          :loading="busy"
          @click="doIdentify"
        >
          下一步：识别选中设备
        </el-button>
      </div>
    </div>

    <!-- 步骤 2：识别 -->
    <div v-else-if="step === 1" class="step-body">
      <p class="step-hint">
        下表是依据 SNMP sysDescr / 设备指纹<b>推断</b>的结果，并非设备自报的确定身份。
        置信度偏低的条目会标注「未核实，建议人工确认」；请核对后再决定是否入库。
      </p>
      <el-table
        ref="identifyTableRef"
        :data="identifyRows"
        size="small"
        height="280"
        @selection-change="onIdentifySelection"
        empty-text="暂无识别结果"
        :header-cell-style="headerStyle"
      >
        <el-table-column type="selection" width="42" />
        <el-table-column prop="ip" label="IP 地址" min-width="130" />
        <el-table-column label="厂商（推断）" min-width="150">
          <template #default="{ row }">
            <span>{{ row.vendor || '未识别' }}</span>
            <el-tag v-if="row.lowConfidence" type="warning" size="small" class="unverified-tag">未核实，建议人工确认</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="类型 / 型号（推断）" min-width="180">
          <template #default="{ row }">
            {{ row.type || '—' }} <span class="dim">/</span> {{ row.model || '未识别' }}
          </template>
        </el-table-column>
        <el-table-column label="置信度" width="100" align="center">
          <template #default="{ row }">
            <span :class="row.lowConfidence ? 'conf-low' : 'conf-ok'">{{ row.confidenceText }}</span>
          </template>
        </el-table-column>
        <el-table-column prop="sysDescr" label="sysDescr 原文" min-width="200" show-overflow-tooltip>
          <template #default="{ row }">{{ row.sysDescr || '—' }}</template>
        </el-table-column>
      </el-table>
      <div class="step-footer">
        <el-button @click="step = 0">上一步</el-button>
        <span class="selection-info">
          待纳管 {{ confirmRows.length }} 台，其中
          <b class="warn-text">{{ lowConfidenceCount }}</b> 台为低置信度未核实条目
        </span>
        <el-button type="primary" :disabled="!confirmRows.length" @click="step = 2">
          下一步：确认纳管
        </el-button>
      </div>
    </div>

    <!-- 步骤 3：入库 -->
    <div v-else class="step-body">
      <template v-if="!enrollDone">
        <p class="step-hint">
          确认后会批量写入设备档案，并自动同步到数智机房。低置信度条目会带上「待人工核对」标记入库，
          <b>不会</b>把推断结果伪装成已核实的事实。
        </p>
        <el-alert
          v-if="lowConfidenceCount > 0"
          type="warning"
          :closable="false"
          show-icon
          :title="`有 ${lowConfidenceCount} 条识别结果置信度偏低（未核实）`"
          description="入库后建议在设备管理页核对厂商与型号，再据此配置 SNMP 凭据。"
          class="confirm-alert"
        />
        <el-table :data="confirmRows" size="small" height="220" :header-cell-style="headerStyle">
          <el-table-column prop="ip" label="IP 地址" min-width="140" />
          <el-table-column label="厂商" min-width="140">
            <template #default="{ row }">{{ row.vendor || '未识别' }}</template>
          </el-table-column>
          <el-table-column label="型号" min-width="150">
            <template #default="{ row }">{{ row.model || '未识别' }}</template>
          </el-table-column>
          <el-table-column label="核实状态" width="160">
            <template #default="{ row }">
              <el-tag v-if="row.lowConfidence" type="warning" size="small">未核实，建议人工确认</el-tag>
              <el-tag v-else type="success" size="small">高置信度</el-tag>
            </template>
          </el-table-column>
        </el-table>
        <div class="step-footer">
          <el-button @click="step = 1">上一步</el-button>
          <el-button type="primary" :loading="busy" :disabled="!store.isElectron" @click="doEnroll">
            执行批量纳管
          </el-button>
        </div>
      </template>
      <template v-else>
        <el-alert
          type="success"
          :closable="false"
          show-icon
          title="批量纳管已完成"
          :description="`成功 ${enrolledCount} 台，失败 ${failedCount} 台；已触发同步到数智机房。`"
          class="done-alert"
        />
        <div v-if="failedRows.length" class="fail-list">
          <div class="fail-title">失败明细</div>
          <div v-for="(f, i) in failedRows" :key="i" class="fail-row">
            <span>{{ f.ip || f.device || '未知设备' }}</span>
            <span class="fail-reason">{{ f.reason || f.error || '未提供原因' }}</span>
          </div>
        </div>
        <div class="step-footer">
          <el-button @click="resetAll">继续发现其它网段</el-button>
          <el-button type="primary" @click="visible = false">完成</el-button>
        </div>
      </template>
    </div>

    <div v-if="store.error" class="error-line">{{ store.error }}</div>

    <template #footer>
      <el-button @click="visible = false">关闭</el-button>
    </template>
  </el-dialog>
</template>

<script setup>
/**
 * P4 三段式：网段发现 → 设备识别 → 批量纳管
 * 事实准确性：识别结果属推断，低置信度显式标注「未核实，建议人工确认」。
 */
import { ref, computed, watch, nextTick } from 'vue'
import { ElMessage } from 'element-plus'
import { useMetricsStore } from '../../stores/metrics.js'

const props = defineProps({
  modelValue: { type: Boolean, default: false }
})
const emit = defineEmits(['update:modelValue', 'enrolled'])

const store = useMetricsStore()
const visible = computed({
  get: () => props.modelValue,
  set: (v) => emit('update:modelValue', v)
})

const stepDefs = [
  { title: '① 网段发现', desc: '输入 CIDR，列出活跃 IP' },
  { title: '② 设备识别', desc: '推断厂商 / 型号 / 置信度' },
  { title: '③ 批量纳管', desc: '确认后写入设备档案' }
]
const step = ref(0)
const cidr = ref('192.168.1.0/24')
const busy = ref(false)
const enrollDone = ref(false)
const scanTableRef = ref(null)
const identifyTableRef = ref(null)
const selectedScanRows = ref([])
const selectedIdentifyRows = ref([])

const headerStyle = { background: 'var(--bg-tertiary)', color: 'var(--text-secondary)', fontWeight: '600' }

// 置信度可能是数字（0–1 / 0–100）或等级字符串（high/medium/low，主进程 PEN 库即返回后者）。
// 统一归一到 0–1；缺失 / 未知等级视为未核实。
const CONF_LEVELS = {
  high: 0.9, medium: 0.6, low: 0.2, none: 0,
  '高': 0.9, '中': 0.6, '低': 0.2
}
function confOf(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  if (!Number.isFinite(n)) {
    const key = String(v).trim().toLowerCase()
    return Object.prototype.hasOwnProperty.call(CONF_LEVELS, key) ? CONF_LEVELS[key] : null
  }
  return n > 1 ? n / 100 : n
}
function isLowConfidence(v) {
  const n = confOf(v)
  return n === null || n < 0.7
}
function confidenceText(v) {
  const n = confOf(v)
  return n === null ? '未提供' : (n * 100).toFixed(0) + '%'
}
function fmtRtt(v) {
  const n = Number(v)
  return Number.isFinite(n) ? `${n.toFixed(1)} ms` : '—'
}

const identifyRows = computed(() => {
  const list = Array.isArray(store.identifyResults) ? store.identifyResults : []
  return list.map((r) => ({
    ...r,
    lowConfidence: isLowConfidence(r?.confidence),
    confidenceText: confidenceText(r?.confidence)
  }))
})
const confirmRows = computed(() => {
  const picked = selectedIdentifyRows.value.length ? selectedIdentifyRows.value : identifyRows.value
  return Array.isArray(picked) ? picked : []
})
const lowConfidenceCount = computed(() => confirmRows.value.filter((r) => r.lowConfidence).length)

const enrolledCount = computed(() => {
  const e = store.enrollResult?.enrolled
  if (Array.isArray(e)) return e.length
  const n = Number(e)
  return Number.isFinite(n) ? n : 0
})
const failedCount = computed(() => {
  const f = store.enrollResult?.failed
  if (Array.isArray(f)) return f.length
  const n = Number(f)
  return Number.isFinite(n) ? n : 0
})
const failedRows = computed(() => {
  const f = store.enrollResult?.failed
  return Array.isArray(f) ? f : []
})

function onScanSelection(rows) { selectedScanRows.value = rows || [] }
function onIdentifySelection(rows) { selectedIdentifyRows.value = rows || [] }

async function doScan() {
  busy.value = true
  try {
    const r = await store.runNetScan(cidr.value)
    if (r === undefined) {
      ElMessage.error(store.error || '网段扫描失败')
      return
    }
    selectedScanRows.value = []
    scanTableRef.value?.clearSelection()
    ElMessage.success(`扫描完成，发现 ${store.discoveryResults.length} 个活跃地址`)
  } finally {
    busy.value = false
  }
}

async function doIdentify() {
  const ips = selectedScanRows.value.map((r) => r.ip).filter(Boolean)
  if (!ips.length) {
    ElMessage.warning('请先勾选要识别的 IP')
    return
  }
  busy.value = true
  try {
    const r = await store.runNetIdentify(ips)
    if (r === undefined) {
      ElMessage.error(store.error || '设备识别失败')
      return
    }
    step.value = 1
    selectedIdentifyRows.value = []
    await nextTick()
    // 默认全选，用户可在结果表里取消不想入库的条目
    identifyTableRef.value?.toggleAllSelection()
  } finally {
    busy.value = false
  }
}

function toDevicePayload(r) {
  const ip = r?.ip || ''
  return {
    name: r?.name || `设备-${ip}`,
    ip,
    vendor: r?.vendor || '未识别',
    type: r?.type || 'other',
    model: r?.model || '',
    status: 'unknown',
    monitor_config: { enabled: true, mode: 'mock' },
    // 保留推断依据与核实状态，避免把未核实结论写成确定事实
    identifyConfidence: r?.confidence ?? null,
    identifyUnverified: r?.lowConfidence === true,
    sysDescr: r?.sysDescr || ''
  }
}

async function doEnroll() {
  const list = confirmRows.value.map(toDevicePayload)
  if (!list.length) {
    ElMessage.warning('没有可入库的设备')
    return
  }
  busy.value = true
  try {
    const r = await store.enroll(list)
    if (r === undefined) {
      ElMessage.error(store.error || '批量纳管失败')
      return
    }
    const synced = await store.syncToDc()
    enrollDone.value = true
    ElMessage.success(synced === undefined ? '批量纳管完成（同步到数智机房未成功，请稍后重试）' : '批量纳管完成，已同步到数智机房')
    emit('enrolled')
  } finally {
    busy.value = false
  }
}

function resetAll() {
  step.value = 0
  enrollDone.value = false
  selectedScanRows.value = []
  selectedIdentifyRows.value = []
  store.discoveryResults = []
  store.identifyResults = []
  store.enrollResult = null
}

// 每次打开都回到干净的起点
watch(() => props.modelValue, (v) => {
  if (v) resetAll()
})
</script>

<style scoped>
.desktop-alert { margin-bottom: 12px; }
.discovery-steps {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin: 6px 0 18px;
}
.step-chip {
  display: flex; align-items: center; gap: 10px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 10px 12px;
}
.step-chip.is-active {
  border-color: var(--border-focus);
  background: var(--bg-active);
}
.step-chip.is-done { border-color: rgba(52, 211, 153, 0.35); }
.step-index {
  width: 26px; height: 26px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  border-radius: 50%;
  background: rgba(148, 163, 184, 0.16);
  color: var(--text-secondary);
  font-size: 12px; font-weight: 700;
}
.step-chip.is-active .step-index { background: #22d3ee; color: #04141a; }
.step-chip.is-done .step-index { background: rgba(52, 211, 153, 0.2); color: #34d399; }
.step-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.step-text b { font-size: 12px; color: var(--text-strong); }
.step-text small { font-size: 11px; color: var(--text-muted); }
.done-alert { margin-bottom: 12px; }
@media (max-width: 640px) {
  .discovery-steps { grid-template-columns: 1fr; }
}
.step-body { min-height: 320px; }
.step-hint {
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.7;
  margin: 0 0 12px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
}
.step-hint code {
  font-family: var(--mono, monospace);
  color: #22d3ee;
  background: rgba(34, 211, 238, 0.1);
  padding: 1px 5px;
  border-radius: 3px;
}
.scan-bar { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; flex-wrap: wrap; }
.bar-tip { font-size: 12px; color: var(--text-muted); }
.step-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
  margin-top: 12px;
  flex-wrap: wrap;
}
.selection-info { font-size: 12px; color: var(--text-muted); margin-right: auto; }
.warn-text { color: #f59e0b; }
.dim { color: var(--text-muted); }
.unverified-tag { margin-left: 6px; }
.conf-low { color: #f59e0b; font-weight: 600; }
.conf-ok { color: #34d399; }
.confirm-alert { margin-bottom: 12px; }
.error-line { margin-top: 10px; font-size: 12px; color: #f87171; }
.fail-list { max-height: 160px; overflow-y: auto; margin-top: 8px; }
.fail-title { font-size: 12px; font-weight: 600; color: var(--text-secondary); margin-bottom: 6px; }
.fail-row {
  display: flex; justify-content: space-between; gap: 10px;
  font-size: 12px; padding: 5px 8px;
  border-bottom: 1px solid var(--border-light);
  color: var(--text-secondary);
}
.fail-reason { color: #f87171; }
</style>
