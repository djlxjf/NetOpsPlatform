/**
 * 设备监控指标 Store（Pinia setup store）
 * ---------------------------------------------------------------
 * 定位：渲染层与「采集引擎 / 发现纳管 / 扩展通道」之间的唯一数据入口。
 *   - 所有数据都经 window.electronAPI 获取，渲染层不直接触网、不写库；
 *   - 每个 action 统一走 invoke()：判空桌面端、try/catch、中文错误文案；
 *   - 实时数据采用「推拉结合」：bindRealtime 订阅推送并做 800ms 节流，
 *     主动 loadLatest/loadHistory/loadPorts 负责首屏与手动刷新。
 *
 * 浏览器环境（无 electronAPI）下不抛异常：设置可读提示后直接返回。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'

const NO_DESKTOP = '采集引擎仅在桌面端运行，当前浏览器环境无法使用此功能'

// 与主进程 metricDAO.localISO 完全一致：本地时区 ISO-8601（无 Z 后缀）。
// metricsHistory 的 fromTs/toTs 在 SQLite 中按文本比较，传毫秒数字会恒为空结果。
function localISO(d) {
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

export const useMetricsStore = defineStore('metrics', () => {
  // ==================== 环境判定 ====================
  const isElectron = ref(typeof window !== 'undefined' && !!window.electronAPI)

  // ==================== state ====================
  const engineStatus = ref(null)      // collectorStatus() 返回值
  const latestByDevice = ref({})      // { [deviceId]: sample | null }
  const history = ref([])             // metricsHistory() 返回的数组（raw 或长表）
  const historyBucket = ref('5m')     // 'raw' | '5m' | '1h'
  const ports = ref([])               // metricsPorts() 返回的端口数组
  const syslogEvents = ref([])        // syslogEvents() 返回的事件数组
  const flowTopN = ref([])            // flowTopN() 返回的 TopN 数组
  const discoveryResults = ref([])    // netScan() 返回的活跃主机数组
  const identifyResults = ref([])     // netIdentify() 返回的识别结果数组
  const enrollResult = ref(null)      // deviceBatchEnroll() 返回的 { enrolled, failed }
  const capability = ref(null)        // capabilityProbe() 返回的 { ok, pen, vendor, mapping, unsupported, results }
  const oidProbeResult = ref(null)    // oidProbe() 返回的 { ok, value, type, error }
  const loading = ref(false)
  const error = ref('')               // 用户可读的中文错误文案

  // 扩展状态（供 SyslogFlowPanel / 配置备份使用）
  const syslogStatus = ref(null)
  const flowStatus = ref(null)
  const configBackups = ref([])
  const configDiff = ref('')

  let pending = 0 // 并发调用计数，避免先完成的请求提前把 loading 置 false

  // ==================== 统一调用封装 ====================
  /**
   * @param method  electronAPI 上的方法名（严格按固定契约，不猜测通道名）
   * @param args    实参数组
   * @param label   中文动作名，用于错误提示
   * @param apply   成功时把 res.data 写入 state
   * @returns 成功返回 res.data（可能为 null）；失败返回 undefined
   */
  async function invoke(method, args, label, apply) {
    if (!isElectron.value) {
      error.value = NO_DESKTOP
      return undefined
    }
    const fn = typeof window !== 'undefined' ? window.electronAPI?.[method] : null
    if (typeof fn !== 'function') {
      error.value = `桌面端未提供「${label}」能力，请检查客户端版本`
      return undefined
    }
    pending++
    loading.value = true
    try {
      const res = await fn(...args)
      if (!res || res.success === false) {
        const detail = res?.error ? `：${res.error}` : '（桌面端未返回有效结果）'
        error.value = `${label}失败${detail}`
        return undefined
      }
      error.value = ''
      if (typeof apply === 'function') apply(res.data)
      return res.data === undefined ? null : res.data
    } catch (e) {
      const msg = e?.message || String(e || '未知异常')
      error.value = `${label}异常：${msg}`
      return undefined
    } finally {
      pending--
      if (pending <= 0) {
        pending = 0
        loading.value = false
      }
    }
  }

  // ==================== 采集引擎 ====================
  async function refreshEngineStatus() {
    return invoke('collectorStatus', [], '获取采集引擎状态', (d) => {
      engineStatus.value = d ?? null
    })
  }

  async function startEngine(opts = {}) {
    const d = await invoke('collectorStart', [opts || {}], '启动采集引擎')
    if (d !== undefined) await refreshEngineStatus()
    return d
  }

  async function stopEngine() {
    const d = await invoke('collectorStop', [], '停止采集引擎')
    if (d !== undefined) await refreshEngineStatus()
    return d
  }

  async function tickOnce() {
    return invoke('collectorOnce', [], '执行一次采集')
  }

  async function setMode(mode) {
    const m = mode === 'snmp' ? 'snmp' : 'mock'
    const d = await invoke('collectorSetMode', [m], '切换采集模式')
    if (d !== undefined) await refreshEngineStatus()
    return d
  }

  // ==================== 指标拉取 ====================
  async function loadLatest(deviceId) {
    if (!deviceId) {
      error.value = '请先选择一台设备'
      return undefined
    }
    return invoke('metricsLatest', [deviceId], '加载最新指标', (d) => {
      latestByDevice.value = { ...latestByDevice.value, [deviceId]: d ?? null }
    })
  }

  /**
   * 批量加载多个设备的最新指标（一次 IPC）。
   * 数智机房 3D 大屏中一个机柜可能绑定多台设备，打开面板时一次性取回全部，
   * 用户切换设备无需再次请求。结果合并进 latestByDevice 缓存并返回 map。
   * @param {string[]} deviceIds
   * @returns {Object<string, object>|undefined} key=device_id
   */
  async function loadLatestBatch(deviceIds) {
    const ids = Array.isArray(deviceIds) ? deviceIds.filter(Boolean) : []
    if (!ids.length) return undefined
    return invoke('metricsLatestBatch', [ids], '批量加载最新指标', (d) => {
      if (d && typeof d === 'object') latestByDevice.value = { ...latestByDevice.value, ...d }
    })
  }

  /**
   * 加载历史曲线，按时间跨度自动选桶：
   *   ≤2h → raw；≤24h → 5m；>24h → 1h
   */
  async function loadHistory(deviceId, hours = 24) {
    if (!deviceId) {
      error.value = '请先选择一台设备'
      return undefined
    }
    const h = Number(hours) > 0 ? Number(hours) : 24
    let bucket = '5m'
    if (h <= 2) bucket = 'raw'
    else if (h > 24) bucket = '1h'
    const toTs = localISO(new Date())
    const fromTs = localISO(new Date(Date.now() - h * 3600 * 1000))
    historyBucket.value = bucket
    return invoke(
      'metricsHistory',
      [{ deviceId, fromTs, toTs, bucket }],
      '加载历史指标',
      (d) => {
        history.value = Array.isArray(d) ? d : []
      }
    )
  }

  async function loadPorts(deviceId) {
    if (!deviceId) {
      error.value = '请先选择一台设备'
      return undefined
    }
    return invoke('metricsPorts', [deviceId], '加载端口数据', (d) => {
      ports.value = Array.isArray(d) ? d : []
    })
  }

  // ==================== P4 发现 → 识别 → 纳管 ====================
  async function runNetScan(cidr) {
    const c = String(cidr ?? '').trim()
    if (!c) {
      error.value = '请输入要扫描的网段（CIDR，如 192.168.1.0/24）'
      return undefined
    }
    return invoke('netScan', [{ cidr: c }], '网段扫描', (d) => {
      discoveryResults.value = Array.isArray(d) ? d : []
      identifyResults.value = []
      enrollResult.value = null
    })
  }

  async function runNetIdentify(ips) {
    const list = (Array.isArray(ips) ? ips : []).filter(Boolean)
    if (!list.length) {
      error.value = '请先勾选要识别的 IP'
      return undefined
    }
    return invoke('netIdentify', [{ ips: list }], '设备识别', (d) => {
      identifyResults.value = Array.isArray(d) ? d : []
    })
  }

  async function enroll(devices) {
    const list = Array.isArray(devices) ? devices : []
    if (!list.length) {
      error.value = '请先勾选要纳入管理的设备'
      return undefined
    }
    return invoke('deviceBatchEnroll', [{ devices: list }], '批量纳管', (d) => {
      enrollResult.value = d ?? null
    })
  }

  async function syncToDc() {
    return invoke('dcSyncDevices', [], '同步设备到数智机房')
  }

  // ==================== P3 诊断 ====================
  async function runCapabilityProbe(deviceId) {
    if (!deviceId) {
      error.value = '请先选择一台设备'
      return undefined
    }
    return invoke('capabilityProbe', [deviceId], '自动能力探测', (d) => {
      capability.value = d ?? null
    })
  }

  async function runOidProbe(deviceId, oid) {
    if (!deviceId) {
      error.value = '请先选择一台设备'
      return undefined
    }
    const o = String(oid ?? '').trim()
    if (!o) {
      error.value = '请输入要试读的 OID'
      return undefined
    }
    return invoke('oidProbe', [{ deviceId, oid: o }], 'OID 试读', (d) => {
      oidProbeResult.value = d ?? null
    })
  }

  // ==================== 模拟场景 ====================
  async function injectScenario(deviceId, patch) {
    if (!deviceId) {
      error.value = '请先选择一台设备'
      return undefined
    }
    return invoke('collectorInjectScenario', [deviceId, patch || {}], '注入模拟场景')
  }

  async function clearScenario(deviceId) {
    if (!deviceId) {
      error.value = '请先选择一台设备'
      return undefined
    }
    return invoke('collectorClearScenario', [deviceId], '清除模拟场景')
  }

  // ==================== P7 syslog / NetFlow ====================
  async function loadSyslogEvents(opts) {
    return invoke('syslogEvents', [opts || {}], '加载 syslog 事件', (d) => {
      if (Array.isArray(d)) syslogEvents.value = d
      else if (Array.isArray(d?.events)) syslogEvents.value = d.events
      else syslogEvents.value = []
    })
  }

  async function loadFlowTopN(opts) {
    return invoke('flowTopN', [opts || {}], '加载 NetFlow TopN', (d) => {
      if (Array.isArray(d)) flowTopN.value = d
      else if (Array.isArray(d?.rows)) flowTopN.value = d.rows
      else flowTopN.value = []
    })
  }

  async function refreshSyslogStatus() {
    return invoke('syslogStatus', [], '查询 syslog 状态', (d) => {
      syslogStatus.value = d ?? null
    })
  }

  async function startSyslog(port) {
    const p = Number(port) > 0 ? Number(port) : 514
    const d = await invoke('syslogStart', [p], '启动 syslog 接收')
    if (d !== undefined) await refreshSyslogStatus()
    return d
  }

  async function stopSyslog() {
    const d = await invoke('syslogStop', [], '停止 syslog 接收')
    if (d !== undefined) await refreshSyslogStatus()
    return d
  }

  async function refreshFlowStatus() {
    return invoke('flowStatus', [], '查询 NetFlow 状态', (d) => {
      flowStatus.value = d ?? null
    })
  }

  async function startFlow(port) {
    const p = Number(port) > 0 ? Number(port) : 2055
    const d = await invoke('flowStart', [p], '启动 NetFlow 接收')
    if (d !== undefined) await refreshFlowStatus()
    return d
  }

  async function stopFlow() {
    const d = await invoke('flowStop', [], '停止 NetFlow 接收')
    if (d !== undefined) await refreshFlowStatus()
    return d
  }

  // ==================== 配置备份 / 差异 ====================
  async function backupConfig(deviceId) {
    if (!deviceId) {
      error.value = '请先选择一台设备'
      return undefined
    }
    const d = await invoke('configBackup', [deviceId], '备份设备配置')
    if (d !== undefined) await loadConfigBackupList(deviceId)
    return d
  }

  async function loadConfigBackupList(deviceId) {
    if (!deviceId) return undefined
    return invoke('configBackupList', [deviceId], '加载备份列表', (d) => {
      // 主进程 configBackup.list() 返回 { ok, items, total }
      if (Array.isArray(d)) configBackups.value = d
      else if (Array.isArray(d?.items)) configBackups.value = d.items
      else if (Array.isArray(d?.list)) configBackups.value = d.list
      else configBackups.value = []
    })
  }

  async function loadConfigDiff(opts) {
    return invoke('configDiff', [opts || {}], '加载配置差异', (d) => {
      if (typeof d === 'string') { configDiff.value = d; return }
      if (d && typeof d === 'object') {
        // 主进程 diffVersions 失败时返回 { ok:false, error }，直接把原因显示给用户
        if (d.ok === false) { configDiff.value = `生成差异失败：${d.error || '未提供原因'}`; return }
        configDiff.value = String(d.diff ?? d.text ?? JSON.stringify(d, null, 2))
        return
      }
      configDiff.value = '暂无配置差异'
    })
  }

  // ==================== 监控配置保存 ====================
  /**
   * 把监控配置写回设备档案库（桌面端）。
   * @param deviceId  目标设备 ID
   * @param config    MonitorConfigFields 经 v-model 吐出的规范化对象
   * @returns boolean 是否保存成功
   */
  async function saveMonitorConfig(deviceId, config) {
    if (!deviceId) {
      error.value = '请先选择一台设备'
      return false
    }
    const api = typeof window !== 'undefined' ? window.electronAPI?.saveMonitorConfig : null
    if (typeof api !== 'function') {
      error.value = '采集引擎仅在桌面端运行，无法保存监控配置'
      return false
    }
    loading.value = true
    try {
      const res = await api(deviceId, config)
      if (res?.success) {
        error.value = ''
        return true
      }
      error.value = res?.error || '保存失败'
      return false
    } catch (e) {
      error.value = `保存监控配置异常：${e?.message || String(e)}`
      return false
    } finally {
      loading.value = false
    }
  }

  // ==================== 实时订阅（推拉结合） ====================
  let unsubscribers = []
  let throttleTimer = null
  let queued = []
  let boundDeviceId = null

  // 800ms 节流后批量合并：只更新 latestByDevice 中对应设备，避免高频重渲染
  function flushRealtime() {
    throttleTimer = null
    const batch = queued
    queued = []
    if (!batch.length) return
    const next = { ...latestByDevice.value }
    for (const item of batch) {
      if (!item || typeof item !== 'object') continue
      const id = item.deviceId ?? item.id
      if (id == null) continue
      // 只更新当前绑定设备的推送，忽略其它设备的噪声
      if (boundDeviceId != null && String(id) !== String(boundDeviceId)) continue
      // 状态变更推送可能只有 online/status，用合并保留已有指标读数
      next[id] = { ...(next[id] || {}), ...item }
    }
    latestByDevice.value = next
  }

  function scheduleFlush() {
    if (throttleTimer) return // 已有定时器，等待统一 flush（trailing 节流）
    throttleTimer = setTimeout(flushRealtime, 800)
  }

  // 引擎 metrics-updated 推的是包装对象 { ts, count, samples }，samples 才是样本数组；
  // 同时兼容「直接推数组」或「推单个样本」的形态。
  function enqueueMetrics(payload) {
    let items = []
    if (Array.isArray(payload)) items = payload
    else if (Array.isArray(payload?.samples)) items = payload.samples
    else if (payload && typeof payload === 'object') items = [payload]
    for (const it of items) {
      if (it && typeof it === 'object') queued.push(it)
    }
    scheduleFlush()
  }

  // 引擎 device-status-changed 推 { deviceId, prev, next }，next 是状态字符串
  // （online/offline/warning/critical）。把它归一化成可直接合并进 latest 的补丁，
  // 否则 latest.status / online 永远不会随状态变更更新。
  function enqueueStatus(payload) {
    const items = Array.isArray(payload) ? payload : (payload ? [payload] : [])
    for (const it of items) {
      if (!it || typeof it !== 'object') continue
      if (it.next === undefined) {
        queued.push(it)
        continue
      }
      const id = it.deviceId ?? it.id
      const n = it.next
      const patch = (n && typeof n === 'object')
        ? { ...n }
        : { status: String(n), online: String(n) === 'offline' ? 0 : 1 }
      queued.push({ deviceId: id, ...patch })
    }
    scheduleFlush()
  }

  function bindRealtime(deviceId) {
    unbindRealtime() // 先注销旧订阅，防止重复绑定造成监听器泄漏
    boundDeviceId = deviceId ?? null
    if (!isElectron.value) {
      error.value = NO_DESKTOP
      return
    }
    const api = window.electronAPI
    const targets = [
      ['onMetricsUpdated', enqueueMetrics],
      ['onDeviceStatusChanged', enqueueStatus]
    ]
    for (const [name, cb] of targets) {
      const fn = api?.[name]
      if (typeof fn !== 'function') continue
      try {
        const off = fn(cb)
        if (typeof off === 'function') unsubscribers.push(off)
      } catch (e) {
        error.value = `订阅「${name}」失败：${e?.message || String(e)}`
      }
    }
  }

  function unbindRealtime() {
    for (const off of unsubscribers) {
      try { off() } catch (e) { /* 注销失败不应影响组件卸载 */ }
    }
    unsubscribers = []
    if (throttleTimer) {
      clearTimeout(throttleTimer)
      throttleTimer = null
    }
    queued = []
    boundDeviceId = null
  }

  return {
    // state
    isElectron,
    engineStatus, latestByDevice, history, historyBucket, ports,
    syslogEvents, flowTopN, discoveryResults, identifyResults,
    enrollResult, capability, oidProbeResult, loading, error,
    syslogStatus, flowStatus, configBackups, configDiff,
    // actions
    refreshEngineStatus, startEngine, stopEngine, tickOnce, setMode,
    loadLatest, loadLatestBatch, loadHistory, loadPorts,
    runNetScan, runNetIdentify, enroll, syncToDc,
    runCapabilityProbe, runOidProbe,
    injectScenario, clearScenario,
    loadSyslogEvents, loadFlowTopN,
    startSyslog, stopSyslog, refreshSyslogStatus,
    startFlow, stopFlow, refreshFlowStatus,
    backupConfig, loadConfigBackupList, loadConfigDiff,
    saveMonitorConfig,
    bindRealtime, unbindRealtime
  }
})
