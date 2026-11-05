/**
 * 采集引擎编排入口（单例，继承 EventEmitter）
 * ------------------------------------------------------------
 * 对外契约：
 *   start({deviceDAO,metricDAO,alertDAO,snmpCollector,mode,intervalMs,concurrency,broadcast})
 *   stop() status() collectOnce() setMode() injectScenario() clearScenario() getSnapshot()
 *   事件：metrics(samples[]) / alert({action,alert}) / device-status({deviceId,prev,next}) / error
 *
 * 每轮 tick 流程：
 *   findAll -> 仅 enabled 设备 -> 按 mode 选 mock/snmp 采集(snmp 未注入回退 mock)
 *   -> insertMetricSamples + insertPortStats（写库节流：与上次快照完全相同则跳过）
 *   -> evaluator.evaluate -> 执行 alertActions（create/updateStatus/incrementCount，findActive 去重）
 *   -> deviceDAO.updateStatus -> emit 事件 -> broadcast(metrics-updated 800ms 节流 / device-status-changed)
 *
 * 设计取舍：引擎以「整轮全量采集」为语义，内置周期循环 + 并发池 + 在途 drain；
 * scheduler.js 为可按设备分别调度的独立组件，二者可独立使用，未强制耦合。
 * 所有时间戳取 metricDAO.localNow()（本地 ISO，无 Z）。
 */
'use strict'

const EventEmitter = require('events')
const crypto = require('crypto')

const mockCollector = require('./mockCollector')
const evaluator = require('./evaluator')
const retention = require('./retention')
const { createSample, normalizeSample, toDbMetric, toDbPorts } = require('./sampleContract')
// 首采自适应能力探测（P3）：产出每设备 OID mapping；本文件只负责「探测成功→固化写库」的链路。
const capabilityProbe = require('./snmp/capabilityProbe')

// 默认 DAO 单例：未注入时懒加载，便于引擎独立运行
let _def = null
function defaults() {
  if (!_def) {
    _def = {
      deviceDAO: require('../database/deviceDAO'),
      metricDAO: require('../database/metricDAO'),
      alertDAO: require('../database/alertDAO')
    }
  }
  return _def
}

const BROADCAST_THROTTLE_MS = 800

class CollectorEngine extends EventEmitter {
  constructor() {
    super()
    this._deviceDAO = null
    this._metricDAO = null
    this._alertDAO = null
    this._snmpCollector = null
    this._broadcast = null
    this._mode = 'snmp'
    this._intervalMs = 30000
    this._concurrency = 8

    this._running = false
    this._stopping = false
    this._timer = null             // 周期 setTimeout
    this._inFlight = new Set()     // 在途 tick Promise
    this._currentTick = null
    this._failures = new Map()     // deviceId -> 连续失败次数
    this._snapshot = new Map()     // deviceId -> 最新样本
    this._prevSamples = new Map()  // deviceId -> 上一轮样本（collector 的 prevState）
    this._evalState = new Map()    // evaluator 防抖状态（跨轮持久）
    this._prevStatus = new Map()   // deviceId -> 上一轮设备状态
    this._lastDbSig = new Map()    // deviceId -> 上次落库签名（写库节流）
    this._lastMetricsBroadcast = 0
    this._capProbeAt = new Map()   // deviceId -> 上次能力探测尝试时间戳（离线设备节流重试）

    this._meta = {
      running: false, mode: 'snmp', startedAt: null, lastTickAt: null,
      tickCount: 0, deviceCount: 0, errorCount: 0, lastError: null
    }
  }

  // ==================== 对外 API ====================

  start(options = {}) {
    const def = defaults()
    this._deviceDAO = options.deviceDAO || def.deviceDAO
    this._metricDAO = options.metricDAO || def.metricDAO
    this._alertDAO = options.alertDAO || def.alertDAO
    this._snmpCollector = options.snmpCollector || null
    this._broadcast = (typeof options.broadcast === 'function') ? options.broadcast : null
    this._mode = (options.mode === 'mock') ? 'mock' : 'snmp'
    this._intervalMs = (Number.isFinite(options.intervalMs) && options.intervalMs > 0)
      ? options.intervalMs : 30000
    this._concurrency = (Number.isInteger(options.concurrency) && options.concurrency > 0)
      ? options.concurrency : 8

    this._stopping = false
    this._running = true
    this._meta.running = true
    this._meta.mode = this._mode
    this._meta.startedAt = this._metricDAO.localNow()

    // 低频保留任务（默认 1 小时），随引擎启停，定时器可清理
    retention.startTimer(3600000, { deviceDAO: this._deviceDAO, metricDAO: this._metricDAO })
    // start 不立即跑首轮：首轮在 intervalMs 后触发；手动验收用 collectOnce()
    this._schedule()
    return this.status()
  }

  _schedule() {
    if (!this._running || this._stopping) return
    this._timer = setTimeout(() => {
      this._timer = null
      this._runTick().catch(() => {})
      this._schedule()
    }, this._intervalMs)
  }

  async stop() {
    this._running = false
    this._stopping = true
    this._meta.running = false
    if (this._timer) { clearTimeout(this._timer); this._timer = null }
    retention.stopTimer()
    await this._drain()
    this._stopping = false
  }

  _drain() {
    return Promise.allSettled(Array.from(this._inFlight))
  }

  status() {
    return Object.assign({}, this._meta)
  }

  /** 手动跑一轮，返回样本数组（供 IPC 'collector-once' 与验收）。 */
  collectOnce() {
    return this._runTick()
  }

  setMode(mode) {
    this._mode = (mode === 'mock') ? 'mock' : 'snmp'
    this._meta.mode = this._mode
  }

  injectScenario(deviceId, patch) { return mockCollector.injectScenario(deviceId, patch) }
  clearScenario(deviceId) { return mockCollector.clearScenario(deviceId) }
  getScenario(deviceId) { return mockCollector.getScenario(deviceId) }

  getSnapshot() {
    const out = {}
    for (const [k, v] of this._snapshot) out[k] = v
    return out
  }

  // ==================== 内部：整轮链路 ====================

  // 串行化：同一时刻只允许一个 tick 在跑，避免并发写库/告警互相干扰
  _runTick() {
    if (this._currentTick) return this._currentTick
    const p = (async () => {
      try { return await this._doTick() }
      catch (e) { this._recordError(e); return [] }
      finally { this._currentTick = null }
    })()
    this._currentTick = p
    this._inFlight.add(p)
    p.then(() => this._inFlight.delete(p), () => this._inFlight.delete(p))
    return p
  }

  async _doTick() {
    const ts = this._metricDAO.localNow()
    let devices = []
    try {
      devices = this._deviceDAO.findAll() || []
    } catch (e) {
      this._recordError(e)
      return []
    }
    const enabled = devices.filter(d => !d.monitor_config || d.monitor_config.enabled !== false)
    this._meta.deviceCount = enabled.length

    // 1) 采集（并发池，单设备失败不中断整轮）
    const samples = await this._collectAll(enabled)

    // 2) 落库（写库节流：与上次快照完全相同则跳过写入）
    this._persist(samples)

    // 3) 落库后 emit metrics；broadcast metrics-updated（800ms 节流）
    this._emit('metrics', samples)
    this._broadcastMetrics(ts, samples)

    // 4) 评估 -> 告警动作 -> 设备状态 -> 事件
    let activeAlerts = []
    try { activeAlerts = this._alertDAO.findActive() || [] } catch (e) { this._recordError(e) }
    const deviceById = new Map(devices.map(d => [d.id, d]))

    for (const s of samples) {
      const device = deviceById.get(s.deviceId) || { id: s.deviceId }
      let evalResult
      try {
        evalResult = evaluator.evaluate(s, device, this._evalState)
      } catch (e) {
        this._recordError(e)
        continue
      }
      s.status = evalResult.status // 最终状态（供 getSnapshot）
      for (const action of evalResult.alertActions) {
        try { this._applyAlertAction(action, s, activeAlerts) } catch (e) { this._recordError(e) }
      }
      this._applyDeviceStatus(s.deviceId, evalResult.status, device)
      this._snapshot.set(s.deviceId, s)
    }

    this._meta.lastTickAt = ts
    this._meta.tickCount += 1
    return samples
  }

  async _collectAll(devices) {
    const out = []
    let idx = 0
    const worker = async () => {
      while (idx < devices.length) {
        const device = devices[idx++]
        out.push(await this._collectOne(device))
      }
    }
    const n = Math.min(this._concurrency, devices.length)
    const pool = []
    for (let i = 0; i < n; i++) pool.push(worker())
    await Promise.all(pool)
    return out
  }

  async _collectOne(device) {
    const id = device.id
    const prev = this._prevSamples.get(id) || null
    // 按 mode 选采集器：声明 snmp 但 snmp 模块未注入时，严禁静默回退到 mock，
    // 而是抛出错误进入 catch，构造离线样本——避免「以为在采真实却跑着模拟」。
    const useSnmp = this._mode === 'snmp' && this._snmpCollector &&
      typeof this._snmpCollector.collect === 'function'
    let sample
    try {
      let raw
      if (useSnmp) {
        // 首采自适应能力探测：设备若无 snmpMapping，则探测并固化到 monitor_config，
        // 使未手动配置映射的网络设备也能采到 CPU/内存/温度（P3 补齐首采固化缺口）。
        await this._ensureSnmpMapping(device)
        // snmpCollector 签名为 collect(device, mapping, prevCounters)；引擎不持有 mapping，
        // 这里不额外传参，走其缺省路径（读取 device.monitor_config.snmpMapping 或内部缓存）。
        raw = await this._snmpCollector.collect(device)
      } else if (this._mode === 'snmp') {
        // 真实模式已声明，但 net-snmp 采集器未就绪：不得用 mock 顶替，报错走离线判定。
        throw new Error('SNMP 采集器未就绪（net-snmp 模块缺失），无法以真实模式采集设备 ' + id)
      } else {
        raw = await mockCollector.collect(device, prev)
      }
      sample = normalizeSample(raw)
      this._failures.set(id, 0) // 成功：失败计数清零
    } catch (e) {
      this._failures.set(id, (this._failures.get(id) || 0) + 1)
      this._recordError(e, id)
      // 单设备失败：构造离线样本，交给 evaluator 走离线判定（断连自动离线）
      sample = createSample(id, {
        ts: this._metricDAO.localNow(), online: 0, status: 'offline'
      })
    }
    sample.deviceId = id
    sample.ts = sample.ts || this._metricDAO.localNow()
    this._prevSamples.set(id, sample)
    return sample
  }

  /**
   * 首采自适应能力探测的「探测 + 固化」链路（P3 补齐）。
   * 仅当设备 monitor_config 尚无 snmpMapping 时触发 capabilityProbe；探测成功后把
   * mapping 合并写回 monitor_config.snmpMapping（经 deviceDAO 加密落库），并同步到
   * 本次内存对象，使同轮 collect 即可受益。探测失败（设备离线等）不写库、按节流重试。
   * @param {object} device
   */
  async _ensureSnmpMapping(device) {
    const id = device && device.id
    if (!id || !this._snmpCollector) return
    const mc = (device.monitor_config && typeof device.monitor_config === 'object') ? device.monitor_config : {}
    if (mc.snmpMapping) return // 已有映射（手动配置或已探测固化），不重复探测
    // 节流：探测失败的设备 5 分钟内不重复探测，避免对离线/无 SNMP 设备每轮狂打请求
    const last = this._capProbeAt.get(id) || 0
    if (Date.now() - last < 5 * 60 * 1000) return
    this._capProbeAt.set(id, Date.now())
    try {
      const result = await capabilityProbe.probe(device, {})
      if (!result || !result.ok) return // 探测失败（设备离线/无响应），下轮重试
      const mapping = result.mapping
      if (!mapping) return
      // 合并写入，避免覆盖阈值/凭据等其它 monitor_config 字段
      const merged = Object.assign({}, mc, { snmpMapping: mapping })
      if (this._deviceDAO && typeof this._deviceDAO.update === 'function') {
        this._deviceDAO.update(id, { monitor_config: merged })
      }
      // 同步本次内存对象，使本轮 collect 即生效（无需等下一轮重新 findAll）
      if (!device.monitor_config) device.monitor_config = {}
      device.monitor_config.snmpMapping = mapping
    } catch (e) {
      this._recordError(e, id)
    }
  }

  _persist(samples) {
    const metricRows = []
    const portGroups = []
    for (const s of samples) {
      const sig = this._sig(s)
      if (sig === this._lastDbSig.get(s.deviceId)) continue // 完全相同：跳过写入
      this._lastDbSig.set(s.deviceId, sig)
      metricRows.push(toDbMetric(s))
      const ports = toDbPorts(s)
      if (ports.length) portGroups.push({ deviceId: s.deviceId, ts: s.ts, ports })
    }
    try {
      if (metricRows.length) this._metricDAO.insertMetricSamples(metricRows)
      for (const g of portGroups) this._metricDAO.insertPortStats(g.deviceId, g.ts, g.ports)
    } catch (e) {
      this._recordError(e)
    }
  }

  // 写库节流签名：只比指标/端口内容，不含 ts（ts 每轮必变）
  _sig(s) {
    return JSON.stringify({
      online: s.online, status: s.status,
      cpuPct: s.cpuPct, memPct: s.memPct, memUsed: s.memUsed, memTotal: s.memTotal, tempC: s.tempC,
      ports: (s.ports || []).map(p => [
        p.ifIndex, p.ifName, p.operStatus, p.speedBps,
        p.inOctets, p.outOctets, p.inRateBps, p.outRateBps
      ])
    })
  }

  _applyAlertAction(action, sample, activeAlerts) {
    const ruleId = action.ruleId
    const deviceId = sample.deviceId
    // 去重键 = device_id + metric_type（rule_id 用 'metric:<metricType>'）
    const findActive = () => activeAlerts.find(a =>
      a && a.status === 'active' && a.device_id === deviceId && a.rule_id === ruleId)
    const newAlert = () => this._alertDAO.create({
      id: `alert-${crypto.randomUUID()}`,
      device_id: deviceId,
      rule_id: ruleId,
      level: action.level,
      title: action.title,
      message: action.message,
      status: 'active'
    })

    if (action.type === 'create') {
      const existing = findActive()
      if (existing) {
        // 已有活跃告警：只累加计数，不重复创建
        try { this._alertDAO.incrementCount(existing.id) } catch (e) { this._recordError(e) }
        this._emit('alert', { action, alert: existing })
        return
      }
      const created = newAlert()
      activeAlerts.push(created)
      this._emit('alert', { action, alert: created })
      return
    }

    if (action.type === 'escalate') {
      const existing = findActive()
      // DAO 无 updateLevel：以「解除旧 + 新建更高级」实现真实升级
      if (existing) {
        try { this._alertDAO.updateStatus(existing.id, 'resolved', 'collector', action.message) } catch (e) { this._recordError(e) }
        const i = activeAlerts.indexOf(existing)
        if (i >= 0) activeAlerts.splice(i, 1)
      }
      const created = newAlert()
      activeAlerts.push(created)
      this._emit('alert', { action, alert: created })
      return
    }

    if (action.type === 'resolve') {
      const existing = findActive()
      if (existing) {
        const updated = this._alertDAO.updateStatus(existing.id, 'resolved', 'collector', action.message)
        const i = activeAlerts.indexOf(existing)
        if (i >= 0) activeAlerts.splice(i, 1)
        this._emit('alert', { action, alert: updated })
      }
    }
  }

  _applyDeviceStatus(deviceId, status, device) {
    let prev = this._prevStatus.get(deviceId)
    if (prev == null) prev = (device && device.status) ? device.status : 'online'
    try {
      this._deviceDAO.updateStatus(deviceId, status)
    } catch (e) {
      this._recordError(e)
    }
    if (prev !== status) {
      const payload = { deviceId, prev, next: status }
      this._emit('device-status', payload)
      this._push('device-status-changed', payload)
    }
    this._prevStatus.set(deviceId, status)
  }

  _broadcastMetrics(ts, samples) {
    if (!this._broadcast) return
    const now = Date.now()
    if (now - this._lastMetricsBroadcast < BROADCAST_THROTTLE_MS) return
    this._lastMetricsBroadcast = now
    this._push('metrics-updated', { ts, count: samples.length, samples })
  }

  // 统一广播出口。方法名 _push 刻意区别于回调字段 this._broadcast，
  // 否则实例属性会遮蔽原型方法，未注入 broadcast 时 this._broadcast(...) 变成 null(...) 崩溃。
  _push(channel, payload) {
    if (!this._broadcast) return
    try { this._broadcast(channel, payload) } catch (e) { this._recordError(e) }
  }

  _emit(event, payload) {
    // EventEmitter 的 'error' 事件无监听时会抛异常，必须单独防御
    if (event === 'error' && this.listenerCount('error') === 0) {
      console.error('[CollectorEngine] error:', (payload && payload.message) ? payload.message : payload)
      return
    }
    try { this.emit(event, payload) } catch (e) { /* 监听器异常不中断引擎 */ }
  }

  _recordError(e, deviceId) {
    this._meta.errorCount += 1
    this._meta.lastError = String((e && e.message) || e) + (deviceId ? ` @${deviceId}` : '')
    this._emit('error', (e instanceof Error) ? e : new Error(String(e)))
  }
}

module.exports = new CollectorEngine()
