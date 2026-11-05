/**
 * 全网设备统一纳管与数智机房可视化 —— Electron 主进程 IPC 集成层（P2–P7）
 * ---------------------------------------------------------------------------
 * 本文件由 electron/main.js 调用一次 registerMonitoringIpc(ctx) 完成全部通道注册。
 * 设计要点：
 *   1. 采集引擎、SNMP、扩展通道等子模块由独立文件实现，这里只做「装配 + 通道映射」；
 *      所有子模块**惰性加载并容错**——任一模块缺失只让对应通道返回明确错误，
 *      绝不让主进程启动崩溃。
 *   2. 统一返回信封 { success, data?, error? }（与工程既有 db-* 通道一致）。
 *   3. 主进程独占网络与 SQLite 写入；渲染层只经 invoke / 事件订阅取数。
 *   4. 告警与状态变化经 engine 事件 → webContents.send 广播，接通既有 dc-alert 链路。
 */

const crypto = require('crypto')
const dbManager = require('./database/db')
const deviceDAO = require('./database/deviceDAO')
const alertDAO = require('./database/alertDAO')
const metricDAO = require('./database/metricDAO')
const dataCenterDAO = require('./database/dataCenterDAO')

// ============ 惰性加载子模块（缺失时返回 null，不抛异常） ============
const _modCache = {}
let _warnedMissing = new Set()
function mod(name, relPath) {
  if (name in _modCache) return _modCache[name]
  try {
    // 不缓存失败结果：并行落地/热更新后下次调用会重新 require，避免「一次缺失永久失效」
    const loaded = require(relPath)
    _modCache[name] = loaded
    _warnedMissing.delete(name)
    return loaded
  } catch (e) {
    if (!_warnedMissing.has(name)) {
      console.warn(`[monitoring-ipc] 子模块未就绪 ${relPath}: ${e.message}`)
      _warnedMissing.add(name)
    }
    return null
  }
}
const getEngine = () => mod('engine', './collectors/index.js')
const getPen = () => mod('pen', './collectors/penLibrary.js')
const getSnmp = () => mod('snmp', './collectors/snmp/snmpCollector.js')
const getCapProbe = () => mod('capProbe', './collectors/snmp/capabilityProbe.js')
const getSyslog = () => mod('syslog', './collectors/channels/syslogReceiver.js')
const getFlow = () => mod('flow', './collectors/channels/flowCollector.js')
const getConfigBackup = () => mod('configBackup', './collectors/channels/configBackup.js')

// 统一信封
const ok = (data) => ({ success: true, data })
const fail = (error) => ({ success: false, error: String(error && error.message ? error.message : error) })

/** 生成默认监控配置（批量纳管时使用，凭据不在此处写入明文） */
function defaultMonitorConfig(d) {
  return {
    enabled: true,
    mode: 'snmp',
    snmpVersion: 'v2c',
    snmpPort: 161,
    pollInterval: 30,
    offlineRetries: 3,
    cpuWarning: 85,
    cpuCritical: 95,
    memWarning: 90,
    tempWarning: 45,
    tempCritical: 60,
    portCollectEnabled: true,
    dc_rack_id: d.dc_rack_id || null,
    dc_u_start: d.dc_u_start || null,
    dc_u_size: d.dc_u_size || null
  }
}

/**
 * 资产态 → 3D 规划态单向同步（P6）。
 * 只改写「有绑定设备」机柜的 devices 列；无绑定且此前未同步过的机柜一律保持原样，
 * 以免把 3D 场景的默认预设设备清单（seedLayout 生成的柜内设备）整片抹掉。
 * 注入的条目带 _assetSync:true 标记，便于解绑时精确清除而不误伤规划草稿。
 */
function syncDevicesToDc(projectId) {
  const db = dbManager.getDatabase()
  const devices = deviceDAO.findAll({}) || []
  const bound = devices.filter(
    (d) => d && d.dc_rack_id && (projectId ? (d.project_id === projectId || d.project_id == null) : true)
  )

  // 按机柜分组
  const byRack = new Map()
  for (const d of bound) {
    if (!byRack.has(d.dc_rack_id)) byRack.set(d.dc_rack_id, [])
    byRack.get(d.dc_rack_id).push(d)
  }

  const rackRows = db.prepare('SELECT id, devices FROM dc_racks').all()
  const upd = db.prepare('UPDATE dc_racks SET devices = ? WHERE id = ?')
  let syncedDevices = 0
  let touchedRacks = 0
  const cleared = []

  for (const row of rackRows) {
    let current = null
    try { current = row.devices ? JSON.parse(row.devices) : null } catch (e) { current = null }
    const hasInjected = Array.isArray(current) && current.some((x) => x && x._assetSync)
    const list = byRack.get(row.id)

    if (list && list.length) {
      // 保留规划草稿（非资产同步条目），再追加当前资产绑定条目
      const draft = Array.isArray(current) ? current.filter((x) => !(x && x._assetSync)) : []
      const injected = list.map((d) => ({
        _assetSync: true,
        id: d.id,                 // resolveRackByDevice 依赖 id / deviceId 反查
        deviceId: d.id,
        n: d.name || d.id,
        u: Number(d.dc_u_start) || 3,
        h: Number(d.dc_u_size) || 1,
        st: d.status === 'offline' ? 'offline' : (d.status === 'warning' ? 'warning' : 'online'),
        vendor: d.vendor || '',
        model: d.model || '',
        type: d.type || 'server'
      }))
      upd.run(JSON.stringify([...draft, ...injected]), row.id)
      syncedDevices += injected.length
      touchedRacks++
    } else if (hasInjected) {
      // 该机柜此前同步过、如今已全部解绑 → 精确剔除资产条目
      const rest = current.filter((x) => !(x && x._assetSync))
      upd.run(rest.length ? JSON.stringify(rest) : null, row.id)
      cleared.push(row.id)
      touchedRacks++
    }
  }
  return { syncedDevices, touchedRacks, racks: touchedRacks, cleared }
}

/** 把引擎/告警状态映射成 3D 可识别的级别 */
function toRackLevel(status) {
  if (status === 'critical' || status === 'offline') return 'critical'
  if (status === 'warning') return 'warning'
  return 'normal'
}

/** 严格校验 CIDR（当前仅支持 /24，与既有 pingSweep 的 254 主机扫描一致） */
function parseCidr(cidr) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(String(cidr || '').trim())
  if (!m) return null
  const oct = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
  if (oct.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  if (Number(m[5]) !== 24) return null
  return { baseIP: `${oct[0]}.${oct[1]}.${oct[2]}`, lastOctet: oct[3] }
}

/**
 * 注册全部 IPC 通道。
 * @param {object} ctx
 *   - safeHandle(channel, fn)   : main.js 的防重复注册卫士
 *   - getMainWindow()           : 返回 BrowserWindow（可能为 null）
 *   - debugLog(msg)             : 日志函数
 *   - deviceScanner             : 既有扫描模块（pingSweep 等）
 */
function registerMonitoringIpc(ctx) {
  const { safeHandle, getMainWindow, debugLog, deviceScanner } = ctx
  const log = (m) => { try { debugLog && debugLog('[monitoring-ipc] ' + m) } catch (e) { /* noop */ } }
  const broadcast = (channel, payload) => {
    try {
      const win = getMainWindow && getMainWindow()
      if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
    } catch (e) { log('broadcast error: ' + e.message) }
  }

  // ============ 事件桥：采集引擎 → 渲染层（接通既有 dc-alert / 3D 脉冲链路） ============
  // 惰性 + 幂等：子模块由其它文件实现，可能在 main.js 加载时还未落盘；
  // 故在注册时尝试一次，并在每次 collector-start 时再次尝试（用 WeakSet 防重复订阅）。
  const _bridgedEngines = new WeakSet()
  function ensureEngineBridge() {
    const eng = getEngine()
    if (!eng || typeof eng.on !== 'function' || _bridgedEngines.has(eng)) return
    _bridgedEngines.add(eng)
    eng.on('metrics', (samples) => broadcast('metrics-updated', samples))
    eng.on('device-status', (change) => broadcast('device-status-changed', change))
    eng.on('alert', (ev) => {
      const a = (ev && ev.alert) || ev || {}
      const resolved = ev && (ev.action === 'resolve' || a.status === 'resolved')
      broadcast('dc-alert', {
        action: resolved ? 'update' : 'create',
        device_id: a.device_id || null,
        level: a.level === 'critical' ? 'critical' : 'warning',
        title: a.title || '',
        message: a.message || '',
        status: resolved ? 'resolved' : 'active',
        rule_id: a.rule_id || null,
        id: a.id || null
      })
    })
    eng.on('error', (e) => log('engine error: ' + (e && e.message ? e.message : e)))
    log('engine 事件桥已挂接')
  }
  ensureEngineBridge()

  // ============ P2：采集引擎启停与状态 ============
  safeHandle('collector-start', async (event, opts) => {
    try {
      const eng = getEngine()
      if (!eng) return fail('采集引擎模块未就绪')
      ensureEngineBridge() // 模块可能是在 main.js 加载后才落盘的，此处补挂事件桥
      const res = await eng.start({
        deviceDAO, metricDAO, alertDAO,
        snmpCollector: getSnmp(),
        mode: (opts && opts.mode) || 'snmp',
        intervalMs: (opts && opts.intervalMs) || 30000,
        concurrency: (opts && opts.concurrency) || 8,
        broadcast
      })
      log('collector-start ' + JSON.stringify(res))
      return ok(res)
    } catch (e) { return fail(e) }
  })

  safeHandle('collector-stop', async () => {
    try {
      const eng = getEngine()
      if (!eng) return fail('采集引擎模块未就绪')
      return ok(await eng.stop())
    } catch (e) { return fail(e) }
  })

  safeHandle('collector-status', async () => {
    try {
      const eng = getEngine()
      if (!eng) return ok({ running: false, available: false, reason: '采集引擎模块未就绪' })
      return ok(await eng.status())
    } catch (e) { return fail(e) }
  })

  safeHandle('collector-once', async () => {
    try {
      const eng = getEngine()
      if (!eng) return fail('采集引擎模块未就绪')
      return ok(await eng.collectOnce())
    } catch (e) { return fail(e) }
  })

  safeHandle('collector-set-mode', async (event, payload) => {
    try {
      const eng = getEngine()
      if (!eng) return fail('采集引擎模块未就绪')
      return ok(await eng.setMode(payload && payload.mode))
    } catch (e) { return fail(e) }
  })

  safeHandle('collector-inject-scenario', async (event, payload) => {
    try {
      const eng = getEngine()
      if (!eng) return fail('采集引擎模块未就绪')
      const p = payload || {}
      return ok(await eng.injectScenario(p.deviceId, p.patch || {}))
    } catch (e) { return fail(e) }
  })

  safeHandle('collector-clear-scenario', async (event, payload) => {
    try {
      const eng = getEngine()
      if (!eng) return fail('采集引擎模块未就绪')
      return ok(await eng.clearScenario(payload && payload.deviceId))
    } catch (e) { return fail(e) }
  })

  safeHandle('collector-snapshot', async () => {
    try {
      const eng = getEngine()
      if (!eng) return ok({})
      return ok(await eng.getSnapshot())
    } catch (e) { return fail(e) }
  })

  // ============ P5：指标查询（实时 / 曲线 / 端口） ============
  safeHandle('metrics-latest', async (event, payload) => {
    try {
      const deviceId = payload && payload.deviceId
      if (!deviceId) return fail('缺少 deviceId')
      const row = metricDAO.getLatestMetric(deviceId)
      if (row) return ok(row)
      // 落库前先看引擎内存快照，保证面板打开即有值
      const eng = getEngine()
      const snap = eng ? await eng.getSnapshot() : null
      return ok(snap && snap[deviceId] ? snap[deviceId] : null)
    } catch (e) { return fail(e) }
  })

  // 批量取多个设备最新指标（一次查询，覆盖一个机柜绑定的多台设备）
  safeHandle('metrics-latest-batch', async (event, payload) => {
    try {
      const deviceIds = (payload && payload.deviceIds) || []
      if (!Array.isArray(deviceIds) || !deviceIds.length) return ok({})
      const rows = metricDAO.getLatestMetrics(deviceIds)
      return ok(rows || {})
    } catch (e) { return fail(e) }
  })

  safeHandle('metrics-history', async (event, p) => {
    try {
      const opts = p || {}
      if (!opts.deviceId) return fail('缺少 deviceId')
      const bucket = opts.bucket || '5m'
      const toTs = opts.toTs || metricDAO.localNow()
      const fromTs = opts.fromTs || metricDAO.localISO(new Date(Date.now() - 24 * 3600 * 1000))
      // 聚合档读取前先补算降采样桶，否则 5m/1h 曲线常为空
      if (bucket !== 'raw') {
        try { metricDAO.aggregateRollups(opts.deviceId, fromTs) } catch (e) { log('aggregateRollups: ' + e.message) }
      }
      return ok(metricDAO.getMetricHistory(opts.deviceId, fromTs, toTs, bucket))
    } catch (e) { return fail(e) }
  })

  safeHandle('metrics-ports', async (event, payload) => {
    try {
      const deviceId = payload && payload.deviceId
      if (!deviceId) return fail('缺少 deviceId')
      return ok(metricDAO.getLatestPortStats(deviceId))
    } catch (e) { return fail(e) }
  })

  // ============ P3：OID 试读诊断 / 能力探测 ============
  safeHandle('oid-probe', async (event, p) => {
    try {
      const opts = p || {}
      const cap = getCapProbe()
      if (!cap) return fail('SNMP 能力探测模块未就绪')
      const dev = opts.deviceId ? deviceDAO.findById(opts.deviceId) : { ip: opts.ip }
      if (!dev || !dev.ip) return fail('设备不存在或未配置 IP')
      return ok(await cap.probeSingleOid(dev, opts.oid, opts))
    } catch (e) { return fail(e) }
  })

  safeHandle('capability-probe', async (event, payload) => {
    try {
      const cap = getCapProbe()
      if (!cap) return fail('SNMP 能力探测模块未就绪')
      const dev = deviceDAO.findById(payload && payload.deviceId)
      if (!dev) return fail('设备不存在')
      return ok(await cap.probe(dev, {}))
    } catch (e) { return fail(e) }
  })

  // ============ P4：网段发现 → 识别 → 批量纳管 ============
  safeHandle('net-scan', async (event, p) => {
    try {
      const parsed = parseCidr(p && p.cidr)
      if (!parsed) return fail('网段格式无效；当前仅支持 /24，例如 192.168.1.0/24')
      if (!deviceScanner || typeof deviceScanner.pingSweep !== 'function') {
        return fail('网络扫描模块未就绪')
      }
      // 复用既有 pingSweep（真实扫描由用户在界面主动触发；本集成层不自行发起）
      const ips = await deviceScanner.pingSweep(parsed.baseIP, 60, 100)
      return ok((ips || []).map((ip) => ({ ip, mac: null, rttMs: null })))
    } catch (e) { return fail(e) }
  })

  safeHandle('net-identify', async (event, p) => {
    try {
      const ips = (p && p.ips) || []
      if (!Array.isArray(ips) || ips.length === 0) return ok([])
      const snmp = getSnmp()
      const pen = getPen()
      if (!snmp || !pen) return fail('SNMP 识别模块未就绪')
      const results = []
      for (const ip of ips.slice(0, 254)) {
        try {
          const info = await snmp.readSysInfo({
            ip,
            credentials: { community: (p && p.community) || 'public' },
            monitor_config: { snmpPort: (p && p.port) || 161, snmpVersion: 'v2c' }
          })
          const guess = pen.identify(info && info.sysObjectID, info && info.sysDescr)
          results.push({
            ip,
            sysDescr: (info && info.sysDescr) || '',
            sysObjectID: (info && info.sysObjectID) || '',
            pen: guess && guess.pen,
            vendor: (guess && guess.vendor) || '其他设备',
            type: (guess && guess.type) || 'other',
            model: (guess && guess.model) || '',
            confidence: (guess && guess.confidence) || 'low',
            snmpOk: !!(info && info.ok),
            error: info && info.ok === false ? info.error : null
          })
        } catch (e) {
          results.push({ ip, vendor: '其他设备', confidence: 'low', snmpOk: false, error: e.message })
        }
      }
      return ok(results)
    } catch (e) { return fail(e) }
  })

  safeHandle('device-batch-enroll', async (event, p) => {
    try {
      const list = (p && p.devices) || []
      if (!Array.isArray(list) || !list.length) return ok({ enrolled: 0, failed: [] })
      const projectId = p.projectId || null
      let enrolled = 0
      const failed = []
      for (const raw of list) {
        try {
          if (!raw || !raw.ip) { failed.push({ ip: raw && raw.ip, reason: '缺少 IP' }); continue }
          if (deviceDAO.findByIP(raw.ip)) { failed.push({ ip: raw.ip, reason: '该 IP 已纳管' }); continue }
          deviceDAO.create({
            id: raw.id || `dev_${crypto.randomUUID()}`,
            name: raw.name || raw.ip,
            type: raw.type || 'other',
            vendor: raw.vendor || null,
            model: raw.model || null,
            ip: raw.ip,
            mac: raw.mac || null,
            status: 'online',
            project_id: raw.project_id || projectId || null,
            credentials: raw.credentials || null, // deviceDAO.create 内部加密
            monitor_config: raw.monitor_config || defaultMonitorConfig(raw)
          })
          enrolled++
        } catch (e) { failed.push({ ip: raw && raw.ip, reason: e.message }) }
      }
      log(`device-batch-enroll: ${enrolled} enrolled, ${failed.length} failed`)
      return ok({ enrolled, failed })
    } catch (e) { return fail(e) }
  })

  // ============ P5/P6 桥接：保存设备监控配置（含机柜绑定 + SNMP 凭据加密落库） ============
  // 归一化 UI 字段名 → 引擎/后端规范名：pollIntervalSec→pollInterval、port→snmpPort，
  // 其余阈值/凭据/机柜字段原样透传；SNMP 敏感字段(community/v3AuthPass/v3PrivPass)
  // 由 deviceDAO 在写入时加密、读取时解密，界面与落库均不以明文处置。
  function normalizeMonitorConfigSave(cfg) {
    const c = cfg && typeof cfg === 'object' ? cfg : {}
    const out = Object.assign({}, c)
    if (c.pollIntervalSec != null) {
      out.pollInterval = Number(c.pollIntervalSec) || 30
      delete out.pollIntervalSec
    }
    if (c.port != null) {
      out.snmpPort = Number(c.port) || 161
      delete out.port
    }
    return out
  }

  safeHandle('device-save-monitor-config', async (event, p) => {
    try {
      const id = p && p.deviceId
      if (!id) return fail('缺少 deviceId')
      const cfg = normalizeMonitorConfigSave(p.config || {})
      deviceDAO.update(id, { monitor_config: cfg })
      return ok({ deviceId: id })
    } catch (e) { return fail(e) }
  })

  // ============ P6：资产态 → 3D 单向同步 ============
  safeHandle('dc-sync-devices', async (event, p) => {
    try {
      const res = syncDevicesToDc(p && p.projectId)
      broadcast('dc-devices-synced', res)
      log('dc-sync-devices ' + JSON.stringify(res))
      return ok(res)
    } catch (e) { return fail(e) }
  })

  // ============ P7：syslog / NetFlow / 配置备份 ============
  safeHandle('syslog-start', async (event, p) => {
    try {
      const s = getSyslog()
      if (!s) return fail('syslog 接收模块未就绪')
      const res = await s.start((p && p.port) || 514)
      if (s.on) s.on('event', (ev) => broadcast('syslog-event', ev))
      return ok(res)
    } catch (e) { return fail(e) }
  })
  safeHandle('syslog-stop', async () => {
    try { const s = getSyslog(); return ok(s ? await s.stop() : { running: false }) } catch (e) { return fail(e) }
  })
  safeHandle('syslog-status', async () => {
    try { const s = getSyslog(); return ok(s ? await s.status() : { running: false, available: false }) } catch (e) { return fail(e) }
  })
  safeHandle('syslog-events', async (event, p) => {
    try { return ok(metricDAO.getSyslogEvents(p || {})) } catch (e) { return fail(e) }
  })

  safeHandle('flow-start', async (event, p) => {
    try {
      const f = getFlow()
      if (!f) return fail('流量收集模块未就绪')
      return ok(await f.start((p && p.port) || 9995))
    } catch (e) { return fail(e) }
  })
  safeHandle('flow-stop', async () => {
    try { const f = getFlow(); return ok(f ? await f.stop() : { running: false }) } catch (e) { return fail(e) }
  })
  safeHandle('flow-status', async () => {
    try { const f = getFlow(); return ok(f ? await f.status() : { running: false, available: false }) } catch (e) { return fail(e) }
  })
  safeHandle('flow-topn', async (event, p) => {
    try {
      const f = getFlow()
      if (f && typeof f.getTopN === 'function') return ok(await f.getTopN(p || {}))
      return ok(metricDAO.getFlowTopN(p || {}))
    } catch (e) { return fail(e) }
  })

  safeHandle('config-backup', async (event, p) => {
    try {
      const c = getConfigBackup()
      if (!c) return fail('配置备份模块未就绪')
      return ok(await c.backup(p && p.deviceId))
    } catch (e) { return fail(e) }
  })
  safeHandle('config-backup-list', async (event, p) => {
    try {
      const c = getConfigBackup()
      if (!c) return fail('配置备份模块未就绪')
      return ok(await c.list(p && p.deviceId))
    } catch (e) { return fail(e) }
  })
  safeHandle('config-diff', async (event, p) => {
    try {
      const c = getConfigBackup()
      if (!c) return fail('配置备份模块未就绪')
      return ok(await c.diffVersions((p && p.deviceId), (p && p.v1), (p && p.v2)))
    } catch (e) { return fail(e) }
  })

  log('全部 P2–P7 通道注册完成')
}

module.exports = { registerMonitoringIpc, syncDevicesToDc, toRackLevel, parseCidr }
