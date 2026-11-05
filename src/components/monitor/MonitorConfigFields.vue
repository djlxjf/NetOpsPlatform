<template>
  <div class="monitor-config-fields">
    <el-alert
      type="info"
      :closable="false"
      show-icon
      title="监控接入参数怎么填"
      :description="`启用监控后，采集引擎会按轮询周期读取这台设备的 CPU / 内存 / 温度 / 端口。mock 为演示数据，snmp 为真实设备读取；所有凭据类输入框均为密文显示，凭据加密落库，界面不会回显明文。`"
      class="config-alert"
    />

    <el-form :model="form" label-width="150px" size="small" label-position="left">
      <div class="form-section-title">① 基础接入</div>
      <el-row :gutter="14">
        <el-col :span="12">
          <el-form-item label="启用监控">
            <el-switch v-model="form.enabled" />
            <span class="form-hint">关闭后该设备不参与采集与告警</span>
          </el-form-item>
        </el-col>
        <el-col :span="12">
          <el-form-item label="采集模式">
            <el-radio-group v-model="form.mode">
              <el-radio value="mock">模拟 (mock)</el-radio>
              <el-radio value="snmp">真实 (snmp)</el-radio>
            </el-radio-group>
          </el-form-item>
        </el-col>
      </el-row>
      <el-row :gutter="14">
        <el-col :span="12">
          <el-form-item label="SNMP 端口">
            <el-input-number v-model="form.port" :min="1" :max="65535" controls-position="right" />
            <span class="form-hint">默认 161</span>
          </el-form-item>
        </el-col>
        <el-col :span="12">
          <el-form-item label="轮询周期">
            <el-input-number v-model="form.pollIntervalSec" :min="10" :max="300" controls-position="right" />
            <span class="form-hint">秒，范围 10–300</span>
          </el-form-item>
        </el-col>
      </el-row>
      <el-row :gutter="14">
        <el-col :span="12">
          <el-form-item label="离线重试次数">
            <el-input-number v-model="form.offlineRetries" :min="1" :max="10" controls-position="right" />
            <span class="form-hint">连续失败几次才判离线，避免误报</span>
          </el-form-item>
        </el-col>
        <el-col :span="12">
          <el-form-item label="端口采集">
            <el-switch v-model="form.collectPorts" />
            <span class="form-hint">开启后才收集端口速率</span>
          </el-form-item>
        </el-col>
      </el-row>

      <div class="form-section-title">② SNMP 凭据（密文）</div>
      <el-form-item label="SNMP 版本">
        <el-select v-model="form.snmpVersion" style="width: 220px">
          <el-option label="v2c（团体名）" value="v2c" />
          <el-option label="v3（用户认证）" value="v3" />
        </el-select>
      </el-form-item>

      <template v-if="form.snmpVersion === 'v2c'">
        <el-form-item label="团体名 (Community)">
          <el-input v-model="form.community" type="password" show-password placeholder="如 public" clearable />
          <span class="form-hint">密文显示 · 凭据加密落库，不以明文保存或回显</span>
        </el-form-item>
      </template>
      <template v-else>
        <el-row :gutter="14">
          <el-col :span="12">
            <el-form-item label="v3 用户名">
              <el-input v-model="form.v3User" placeholder="SNMPv3 安全用户" clearable />
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="认证协议">
              <el-select v-model="form.v3AuthProtocol" style="width: 100%">
                <el-option label="SHA（推荐）" value="sha" />
                <el-option label="MD5" value="md5" />
                <el-option label="SHA-256" value="sha256" />
              </el-select>
            </el-form-item>
          </el-col>
        </el-row>
        <el-form-item label="认证口令">
          <el-input v-model="form.v3AuthPass" type="password" show-password placeholder="认证密码" clearable />
          <span class="form-hint">密文显示 · 凭据加密落库，不以明文保存或回显</span>
        </el-form-item>
        <el-row :gutter="14">
          <el-col :span="12">
            <el-form-item label="加密协议">
              <el-select v-model="form.v3PrivProtocol" style="width: 100%">
                <el-option label="AES（推荐）" value="aes" />
                <el-option label="DES" value="des" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :span="12">
            <el-form-item label="加密口令">
              <el-input v-model="form.v3PrivPass" type="password" show-password placeholder="加密密码" clearable />
              <span class="form-hint">密文显示 · 凭据加密落库</span>
            </el-form-item>
          </el-col>
        </el-row>
      </template>

      <div class="form-section-title">③ 告警阈值（超过即变色 / 触发告警）</div>
      <el-row :gutter="14">
        <el-col :span="12">
          <el-form-item label="CPU 预警 / 严重">
            <div class="dual-input">
              <el-input-number v-model="form.cpuWarning" :min="0" :max="100" controls-position="right" />
              <span class="dual-sep">/</span>
              <el-input-number v-model="form.cpuCritical" :min="0" :max="100" controls-position="right" />
              <span class="form-hint">%</span>
            </div>
          </el-form-item>
        </el-col>
        <el-col :span="12">
          <el-form-item label="内存 预警 / 严重">
            <div class="dual-input">
              <el-input-number v-model="form.memWarning" :min="0" :max="100" controls-position="right" />
              <span class="dual-sep">/</span>
              <el-input-number v-model="form.memCritical" :min="0" :max="100" controls-position="right" />
              <span class="form-hint">%</span>
            </div>
          </el-form-item>
        </el-col>
      </el-row>
      <el-row :gutter="14">
        <el-col :span="12">
          <el-form-item label="温度 预警 / 严重">
            <div class="dual-input">
              <el-input-number v-model="form.tempWarning" :min="0" :max="120" controls-position="right" />
              <span class="dual-sep">/</span>
              <el-input-number v-model="form.tempCritical" :min="0" :max="120" controls-position="right" />
              <span class="form-hint">℃</span>
            </div>
          </el-form-item>
        </el-col>
      </el-row>

      <div class="form-section-title">④ 机柜绑定（数智机房 3D 联动）</div>
      <el-row :gutter="14">
        <el-col :span="12">
          <el-form-item label="机柜 ID">
            <el-input v-model="form.dc_rack_id" placeholder="如 RACK-A01" clearable />
            <span class="form-hint">绑定后 3D 机房可见该设备</span>
          </el-form-item>
        </el-col>
        <el-col :span="12">
          <el-form-item label="起始 U 位">
            <el-input-number v-model="form.dc_u_start" :min="1" :max="48" controls-position="right" />
            <span class="form-hint">绑定后 3D 机房可见该设备</span>
          </el-form-item>
        </el-col>
      </el-row>
      <el-row :gutter="14">
        <el-col :span="12">
          <el-form-item label="占用 U 数">
            <el-input-number v-model="form.dc_u_size" :min="1" :max="20" controls-position="right" />
            <span class="form-hint">绑定后 3D 机房可见该设备</span>
          </el-form-item>
        </el-col>
      </el-row>
    </el-form>
  </div>
</template>

<script setup>
/**
 * monitor_config 编辑表单（v-model）
 * emit 出去的是规范化后的 camelCase 对象；机柜绑定字段按契约保留下划线命名
 * (dc_rack_id / dc_u_start / dc_u_size)。读取时兼容既有 camelCase 与 snake_case 别名。
 */
import { reactive, watch, nextTick } from 'vue'

const props = defineProps({
  modelValue: { type: Object, default: () => ({}) }
})
const emit = defineEmits(['update:modelValue'])

function defaultConfig() {
  return {
    enabled: false,
    mode: 'snmp',
    snmpVersion: 'v2c',
    community: '',
    v3User: '',
    v3AuthProtocol: 'sha',
    v3AuthPass: '',
    v3PrivProtocol: 'aes',
    v3PrivPass: '',
    port: 161,
    pollIntervalSec: 60,
    cpuWarning: 80,
    cpuCritical: 90,
    memWarning: 85,
    memCritical: 95,
    tempWarning: 50,
    tempCritical: 65,
    offlineRetries: 3,
    collectPorts: true,
    dc_rack_id: '',
    dc_u_start: 1,
    dc_u_size: 1
  }
}

// 字段名别名：新规范 camelCase 优先，兼容旧档案的 snake_case
const ALIASES = {
  enabled: ['enabled', 'monitorEnabled', 'monitor_enabled'],
  mode: ['mode', 'pollMethod', 'collect_mode'],
  snmpVersion: ['snmpVersion', 'snmp_version'],
  community: ['community', 'snmpCommunity', 'snmp_community'],
  v3User: ['v3User', 'snmpV3User', 'v3_user'],
  v3AuthProtocol: ['v3AuthProtocol', 'v3_auth_protocol'],
  v3AuthPass: ['v3AuthPass', 'v3_auth_pass'],
  v3PrivProtocol: ['v3PrivProtocol', 'v3_priv_protocol'],
  v3PrivPass: ['v3PrivPass', 'v3_priv_pass'],
  port: ['port', 'snmpPort', 'watchPort'],
  pollIntervalSec: ['pollIntervalSec', 'pollInterval', 'poll_interval_sec', 'intervalSec'],
  cpuWarning: ['cpuWarning', 'cpu_warning'],
  cpuCritical: ['cpuCritical', 'cpu_critical'],
  memWarning: ['memWarning', 'mem_warning'],
  memCritical: ['memCritical', 'mem_critical'],
  tempWarning: ['tempWarning', 'temp_warning'],
  tempCritical: ['tempCritical', 'temp_critical'],
  offlineRetries: ['offlineRetries', 'offline_retries'],
  collectPorts: ['collectPorts', 'collect_ports'],
  dc_rack_id: ['dc_rack_id', 'dcRackId'],
  dc_u_start: ['dc_u_start', 'dcUStart'],
  dc_u_size: ['dc_u_size', 'dcUSize']
}

function normalize(v) {
  const src = v && typeof v === 'object' ? v : {}
  const out = {}
  for (const [key, names] of Object.entries(ALIASES)) {
    for (const n of names) {
      if (src[n] !== undefined && src[n] !== null) {
        out[key] = src[n]
        break
      }
    }
  }
  // 旧档案的 pollMethod 可能是 icmp/tcp/snmp，收敛到契约的 mock|snmp
  if (out.mode !== undefined) {
    const m = String(out.mode).toLowerCase()
    out.mode = (m === 'snmp' || m === 'v2c' || m === 'v3') ? 'snmp' : 'mock'
  }
  if (out.snmpVersion !== undefined) {
    const s = String(out.snmpVersion).toLowerCase()
    out.snmpVersion = s === '3' ? 'v3' : (s === '2c' ? 'v2c' : (s === 'v3' ? 'v3' : 'v2c'))
  }
  for (const k of ['port', 'pollIntervalSec', 'cpuWarning', 'cpuCritical', 'memWarning', 'memCritical', 'tempWarning', 'tempCritical', 'offlineRetries', 'dc_u_start', 'dc_u_size']) {
    if (out[k] !== undefined) {
      const n = Number(out[k])
      if (Number.isFinite(n)) out[k] = n
      else delete out[k]
    }
  }
  for (const k of ['enabled', 'collectPorts']) {
    if (out[k] !== undefined) out[k] = !!out[k]
  }
  return out
}

const form = reactive({ ...defaultConfig(), ...normalize(props.modelValue) })

let syncing = false
watch(
  () => props.modelValue,
  (v) => {
    syncing = true
    Object.assign(form, defaultConfig(), normalize(v))
    nextTick(() => { syncing = false })
  },
  { deep: true, immediate: true }
)
watch(
  form,
  () => {
    if (syncing) return
    emit('update:modelValue', { ...form })
  },
  { deep: true }
)
</script>

<style scoped>
.monitor-config-fields { width: 100%; }
.config-alert { margin-bottom: 14px; }
.form-section-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--accent, #22d3ee);
  border-left: 3px solid var(--accent, #22d3ee);
  padding-left: 8px;
  margin: 16px 0 12px;
}
.form-section-title:first-of-type { margin-top: 4px; }
.form-hint { font-size: 11px; color: var(--text-muted); margin-left: 8px; line-height: 1.5; }
.dual-input { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dual-input :deep(.el-input-number) { width: 108px; }
.dual-sep { color: var(--text-muted); }
:deep(.el-form-item) { margin-bottom: 14px; }
:deep(.el-form-item__label) { color: var(--text-secondary); font-size: 12px; }
</style>
