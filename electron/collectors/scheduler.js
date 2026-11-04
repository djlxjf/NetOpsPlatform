/**
 * 通用采集调度器（独立组件）
 * ------------------------------------------------------------
 * - 按设备 monitor_config.pollInterval（秒，钳制 10-300s，默认 30s）分别调度。
 * - 每轮重新调用 devicesProvider() 读取设备列表，支持设备配置热更新，无需重启。
 * - 并发上限（默认 8）的独立探测池；连续失败指数退避 30→60→120s 封顶，
 *   成功后回到正常周期；连续失败次数累计可查。
 * - 干净停止：清空所有 setTimeout 并 drain() 等待在途任务结束。
 */
'use strict'

const DEFAULT_INTERVAL_MS = 30000
const MIN_POLL_S = 10
const MAX_POLL_S = 300
const BACKOFF_MS = [30000, 60000, 120000]

// pollInterval 单位为秒，钳制到 [10,300]；缺省用 fallbackMs
function pollIntervalMs(device, fallbackMs) {
  const mc = device && device.monitor_config
  if (mc && Number.isFinite(Number(mc.pollInterval)) && Number(mc.pollInterval) > 0) {
    const s = Math.min(MAX_POLL_S, Math.max(MIN_POLL_S, Number(mc.pollInterval)))
    return s * 1000
  }
  return fallbackMs
}

class Scheduler {
  /**
   * @param {Object} opts
   *  - devicesProvider: () => devices[]   每轮重读（热更新）
   *  - collectOne: async (device, prevState) => sample | null
   *  - intervalMs: 默认周期(ms)
   *  - concurrency: 并发上限
   *  - getIntervalFor: (device) => ms     可选周期覆盖
   *  - onError: (err, deviceId) => void
   */
  constructor(opts = {}) {
    this._devicesProvider = opts.devicesProvider || (() => [])
    this._collectOne = opts.collectOne || (async () => null)
    this._intervalMs = (Number.isFinite(opts.intervalMs) && opts.intervalMs > 0)
      ? opts.intervalMs : DEFAULT_INTERVAL_MS
    this._concurrency = (Number.isInteger(opts.concurrency) && opts.concurrency > 0)
      ? opts.concurrency : 8
    this._getIntervalFor = opts.getIntervalFor || null
    this._onError = opts.onError || null

    // 主循环检查间隔：取 1s 与 intervalMs 的较小值，使 10s 级设备周期可被较准命中
    this._checkMs = Math.max(200, Math.min(this._intervalMs, 1000))

    this._running = false
    this._timer = null
    this._inFlight = new Set()
    this._busy = false
    this._failures = new Map()   // deviceId -> 连续失败次数
    this._nextDue = new Map()    // deviceId -> epoch ms
    this._overrides = new Map()  // deviceId -> ms（setIntervalFor）
    this._prevState = new Map()  // deviceId -> 上一轮样本（作为 prevState）
    this._lastSamples = []
  }

  isRunning() { return this._running }

  getFailureCount(deviceId) { return this._failures.get(deviceId) || 0 }

  /** 覆盖某设备调度周期(ms)，对下一轮生效。 */
  setIntervalFor(deviceId, ms) {
    if (!Number.isFinite(ms) || ms <= 0) return
    this._overrides.set(deviceId, ms)
  }

  _effectiveInterval(device) {
    if (this._overrides.has(device.id)) return this._overrides.get(device.id)
    if (this._getIntervalFor) {
      const v = this._getIntervalFor(device)
      if (Number.isFinite(v) && v > 0) return v
    }
    return pollIntervalMs(device, this._intervalMs)
  }

  _backoffMs(failures) {
    const i = Math.min(Math.max(failures - 1, 0), BACKOFF_MS.length - 1)
    return BACKOFF_MS[i]
  }

  start() {
    if (this._running) return
    this._running = true
    this._schedule()
  }

  _schedule() {
    if (!this._running) return
    this._timer = setTimeout(() => {
      this._timer = null
      this._kick()
      this._schedule()
    }, this._checkMs)
    if (typeof this._timer.unref === 'function') this._timer.unref()
  }

  _kick() {
    if (this._busy) return // 上一轮未结束则跳过，避免重叠
    this._track(this._loop(false))
  }

  _track(p) {
    this._inFlight.add(p)
    p.then(() => this._inFlight.delete(p), () => this._inFlight.delete(p))
  }

  /** 手动跑一轮，返回本轮样本数组；force=true(默认) 时忽略 nextDue 采集全部设备。 */
  tick(force = true) {
    const p = this._loop(force === true)
    this._track(p)
    return p
  }

  async _loop(force) {
    if (this._busy) return this._lastSamples
    this._busy = true
    try {
      let devices = []
      try { devices = this._devicesProvider() || [] } catch (e) { devices = [] }
      const now = Date.now()
      const due = devices
        .filter(d => !d.monitor_config || d.monitor_config.enabled !== false)
        .filter(d => force || now >= (this._nextDue.get(d.id) || 0))
      const samples = await this._runPool(due, now)
      this._lastSamples = samples
      return samples
    } finally {
      this._busy = false
    }
  }

  // 固定大小的并发 worker 池：单个设备失败不影响其它设备
  async _runPool(devices, now) {
    const results = []
    let idx = 0
    const worker = async () => {
      while (idx < devices.length) {
        const device = devices[idx++]
        const id = device.id
        try {
          const sample = await this._collectOne(device, this._prevState.get(id) || null)
          if (sample == null) {
            this._onFail(id, new Error('采集器返回空样本'), now)
            continue
          }
          this._failures.set(id, 0) // 成功：清零失败计数，回到正常周期
          this._prevState.set(id, sample)
          this._nextDue.set(id, now + this._effectiveInterval(device))
          results.push(sample)
        } catch (e) {
          this._onFail(id, e, now)
        }
      }
    }
    const n = Math.min(this._concurrency, devices.length)
    const pool = []
    for (let k = 0; k < n; k++) pool.push(worker())
    await Promise.all(pool)
    return results
  }

  _onFail(id, err, now) {
    const f = (this._failures.get(id) || 0) + 1
    this._failures.set(id, f)
    this._nextDue.set(id, now + this._backoffMs(f)) // 指数退避，封顶 120s
    if (this._onError) { try { this._onError(err, id) } catch (e) { /* ignore */ } }
  }

  /** 等待所有在途任务结束。 */
  drain() {
    return Promise.allSettled(Array.from(this._inFlight))
  }

  /** 干净停止：清定时器 + 等待在途任务。 */
  async stop() {
    this._running = false
    if (this._timer) { clearTimeout(this._timer); this._timer = null }
    await this.drain()
  }
}

module.exports = Scheduler
