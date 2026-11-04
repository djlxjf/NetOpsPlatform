<template>
  <div class="oid-probe-panel">
    <el-alert
      type="info"
      :closable="false"
      show-icon
      title="OID 试读与能力探测能帮你做什么"
      description="试读：输入一个 OID，看看设备是否返回有效值。自动能力探测：批量试探常用 OID，列出设备支持哪些指标、哪些不支持。厂商识别属于指纹推断，未核实前请勿作为确定结论。"
      class="probe-alert"
    />
    <el-alert
      v-if="!store.isElectron"
      type="warning"
      :closable="false"
      show-icon
      title="采集引擎仅在桌面端运行"
      description="浏览器环境无法向设备发起 SNMP 试读，下面的按钮不可用。"
      class="desktop-alert"
    />

    <!-- 设备与 OID -->
    <div class="probe-bar">
      <div class="bar-item">
        <span class="bar-label">选择设备</span>
        <el-select
          v-if="devices.length"
          v-model="selectedDeviceId"
          placeholder="选择要诊断的设备"
          filterable
          style="width: 240px"
          size="small"
        >
          <el-option
            v-for="d in devices"
            :key="d.id"
            :label="`${d.name || '未命名'} (${d.ip || '无 IP'})`"
            :value="d.id"
          />
        </el-select>
        <el-input
          v-else
          v-model="selectedDeviceId"
          placeholder="设备列表为空，可手动填写设备 ID"
          style="width: 240px"
          size="small"
          clearable
        />
      </div>
      <div class="bar-item grow">
        <span class="bar-label">OID</span>
        <el-input v-model="oid" placeholder="如 1.3.6.1.2.1.1.1.0" size="small" clearable class="oid-input" />
      </div>
      <el-button type="primary" size="small" :loading="probing" :disabled="!store.isElectron" @click="doProbe">
        OID 试读
      </el-button>
      <el-button size="small" :loading="detecting" :disabled="!store.isElectron" @click="doDetect">
        自动能力探测
      </el-button>
    </div>

    <!-- 试读结果 -->
    <div class="result-block">
      <div class="block-title">试读结果</div>
      <template v-if="probe">
        <el-descriptions :column="2" border size="small" class="probe-desc">
          <el-descriptions-item label="是否成功">
            <el-tag :type="probe.ok ? 'success' : 'danger'" size="small">{{ probe.ok ? '成功' : '失败' }}</el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="值类型">{{ probe.type || '—' }}</el-descriptions-item>
          <el-descriptions-item label="返回值" :span="2">
            <span class="mono-text">{{ probe.ok ? (probe.value ?? '（空值）') : '—' }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="原始错误" :span="2">
            <span class="mono-text">{{ probe.error || '—' }}</span>
          </el-descriptions-item>
        </el-descriptions>
        <el-alert
          class="diagnose-alert"
          :type="diagnosis.type"
          :closable="false"
          show-icon
          :title="diagnosis.title"
          :description="diagnosis.detail"
        />
        <p class="accuracy-note">
          以上定位是依据错误文本的<b>推断性提示</b>，仅供排查参考，不代表已确认的故障原因。
        </p>
      </template>
      <el-empty v-else description="尚未试读 · 选择设备并输入 OID 后点「OID 试读」" :image-size="60" />
    </div>

    <!-- 能力探测结果 -->
    <div class="result-block">
      <div class="block-title">自动能力探测</div>
      <template v-if="cap">
        <div class="cap-summary">
          <span>探测状态：<el-tag :type="cap.ok ? 'success' : 'danger'" size="small">{{ cap.ok ? '有响应' : '未成功' }}</el-tag></span>
          <span>企业 PEN：<b class="mono-text">{{ cap.pen ?? '—' }}</b></span>
          <span>
            厂商（指纹推断）：<b>{{ cap.vendor || '未识别' }}</b>
            <el-tag type="warning" size="small" class="unverified-tag">未核实，建议人工确认</el-tag>
          </span>
        </div>

        <div class="sub-title">已支持的 OID 映射（mapping）</div>
        <el-table :data="mappingRows" size="small" max-height="200" empty-text="未返回 mapping" :header-cell-style="headerStyle">
          <el-table-column prop="key" label="指标 / 名称" min-width="180" />
          <el-table-column prop="value" label="OID / 说明" min-width="260" show-overflow-tooltip />
        </el-table>

        <div class="sub-title">不支持 / 未响应的项（unsupported）</div>
        <el-table :data="unsupportedRows" size="small" max-height="180" empty-text="无不支持项" :header-cell-style="headerStyle">
          <el-table-column prop="key" label="指标 / OID" min-width="220" />
          <el-table-column prop="value" label="说明" min-width="240" show-overflow-tooltip />
        </el-table>

        <p class="accuracy-note">
          能力探测结果基于设备对试探 OID 的<b>实际响应</b>；列为「不支持」仅表示本次未得到响应，不等于设备绝对不具备该能力。
        </p>
      </template>
      <el-empty v-else description="尚未探测 · 点「自动能力探测」查看设备支持哪些指标" :image-size="60" />
    </div>

    <div v-if="store.error" class="error-line">{{ store.error }}</div>
  </div>
</template>

<script setup>
/**
 * P3 诊断面板：OID 试读 + 自动能力探测
 * 事实准确性：错误定位为推断性提示；厂商识别标注「未核实」。
 */
import { ref, computed, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { useMetricsStore } from '../../stores/metrics.js'

const props = defineProps({
  devices: { type: Array, default: () => [] },
  deviceId: { type: String, default: '' }
})

const store = useMetricsStore()
const selectedDeviceId = ref(props.deviceId || '')
const oid = ref('1.3.6.1.2.1.1.1.0')
const probing = ref(false)
const detecting = ref(false)

const headerStyle = { background: 'var(--bg-tertiary)', color: 'var(--text-secondary)', fontWeight: '600' }

watch(() => props.deviceId, (v) => {
  if (v) selectedDeviceId.value = v
})

const probe = computed(() => store.oidProbeResult)
const cap = computed(() => store.capability)

// 依据错误文本给出中文定位提示（推断，非结论）
const diagnosis = computed(() => {
  const p = probe.value
  if (!p) return { type: 'info', title: '尚未试读', detail: '' }
  if (p.ok) {
    return { type: 'success', title: '试读成功', detail: '设备对该 OID 返回了有效值，可据此配置监控采集。' }
  }
  const s = String(p.error || '').toLowerCase()
  const has = (...keys) => keys.some((k) => s.includes(k))
  if (has('nosuchobject', 'nosuchinstance', 'no such', 'nosuch', 'not found', '不存在', 'no such name', 'endofmib')) {
    return {
      type: 'warning', title: 'OID 不存在（推测）',
      detail: '该 OID 在设备上没有对应实例，或不被此设备支持。请核对 OID 拼写，或先用「自动能力探测」确认设备实际支持的指标。'
    }
  }
  if (has('community', '团体名', 'authorizationerror', 'authentication', 'authfail', 'bad community', 'snmp认证', '认证失败')) {
    return {
      type: 'warning', title: '团体名 / 认证错误（推测）',
      detail: '设备拒绝了本次 SNMP 请求，常见原因是 v2c 团体名不对，或 v3 用户名 / 认证口令 / 加密参数不匹配。请到「监控配置」页核对凭据。'
    }
  }
  if (has('timeout', 'timed out', '超时', 'etimedout', 'request timeout', 'no response')) {
    return {
      type: 'warning', title: 'SNMP 超时（推测）',
      detail: '请求发出但设备未在超时时间内回应。请确认设备已开启 SNMP 服务、UDP 161 端口可达，且未被 ACL / 防火墙拦截。'
    }
  }
  if (has('unreachable', 'enetunreach', 'ehostunreach', '不可达', 'econnrefused', 'enoroute', 'network is unreachable', 'host unreachable')) {
    return {
      type: 'warning', title: '网络不可达（推测）',
      detail: '采集端到设备管理 IP 的路由或链路不通。请检查管理 IP、网关与路由配置，先确认能 ping 通再试读。'
    }
  }
  return {
    type: 'error', title: '试读失败',
    detail: `桌面端返回的原始错误：${p.error || '未提供错误信息'}。请结合设备型号与 SNMP 配置排查。`
  }
})

const mappingRows = computed(() => {
  const m = cap.value?.mapping
  if (Array.isArray(m)) {
    return m.map((x, i) => {
      if (x && typeof x === 'object') {
        return { key: x.key ?? x.metric ?? x.name ?? `项 ${i + 1}`, value: String(x.value ?? x.oid ?? JSON.stringify(x)) }
      }
      return { key: `项 ${i + 1}`, value: String(x) }
    })
  }
  if (m && typeof m === 'object') {
    return Object.entries(m).map(([k, v]) => ({
      key: k,
      value: typeof v === 'object' ? JSON.stringify(v) : String(v)
    }))
  }
  return []
})
const unsupportedRows = computed(() => {
  const u = cap.value?.unsupported
  if (!Array.isArray(u)) return []
  return u.map((x, i) => {
    if (x && typeof x === 'object') {
      return { key: String(x.metric ?? x.name ?? x.oid ?? `项 ${i + 1}`), value: String(x.reason ?? x.error ?? JSON.stringify(x)) }
    }
    return { key: String(x), value: '设备未响应或不支持' }
  })
})

async function doProbe() {
  if (!selectedDeviceId.value) {
    ElMessage.warning('请先选择或填写设备 ID')
    return
  }
  probing.value = true
  try {
    const r = await store.runOidProbe(selectedDeviceId.value, oid.value)
    if (r === undefined) ElMessage.error(store.error || 'OID 试读失败')
  } finally {
    probing.value = false
  }
}
async function doDetect() {
  if (!selectedDeviceId.value) {
    ElMessage.warning('请先选择或填写设备 ID')
    return
  }
  detecting.value = true
  try {
    const r = await store.runCapabilityProbe(selectedDeviceId.value)
    if (r === undefined) ElMessage.error(store.error || '自动能力探测失败')
  } finally {
    detecting.value = false
  }
}
</script>

<style scoped>
.oid-probe-panel { width: 100%; }
.probe-alert { margin-bottom: 10px; }
.desktop-alert { margin-bottom: 12px; }
.probe-bar {
  display: flex; align-items: flex-end; gap: 10px; flex-wrap: wrap;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 12px;
  margin-bottom: 14px;
}
.bar-item { display: flex; flex-direction: column; gap: 5px; }
.bar-item.grow { flex: 1; min-width: 220px; }
.bar-label { font-size: 11px; color: var(--text-muted); }
.oid-input { font-family: var(--mono, monospace); }

.result-block {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  padding: 12px 14px;
  margin-bottom: 14px;
}
.block-title { font-size: 13px; font-weight: 600; color: var(--text-strong); margin-bottom: 10px; }
.sub-title { font-size: 12px; color: var(--text-secondary); margin: 12px 0 6px; font-weight: 600; }
.probe-desc { margin-bottom: 10px; }
.mono-text { font-family: var(--mono, monospace); font-size: 12px; word-break: break-all; }
.diagnose-alert { margin-bottom: 6px; }
.accuracy-note { font-size: 11px; color: var(--text-muted); line-height: 1.6; margin: 6px 0 0; }
.cap-summary {
  display: flex; gap: 18px; flex-wrap: wrap;
  font-size: 12px; color: var(--text-secondary);
  background: var(--bg-tertiary);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
}
.unverified-tag { margin-left: 6px; }
.error-line { margin-top: 10px; font-size: 12px; color: #f87171; }
</style>
