/**
 * 模拟采集器（本地生成，绝不访问真实设备）
 * ------------------------------------------------------------
 * - 有界随机游走生成 CPU 20-90% / 内存 / 温度，基于上一轮样本(prevState)连续变化，
 *   不整周期随机跳变。
 * - 端口计数器单调递增；速率 = 相邻两次计数器差分 / 时间差；
 *   计数器回绕(32bit)或重启清零导致「本次 < 上次」时速率记 0。
 * - injectScenario 可手动注入 cpuPct/memPct/tempC/offline，注入值优先于随机游走。
 * - ts 一律 metricDAO.localNow()（本地 ISO，无 Z）。
 */
'use strict'

const metricDAO = require('../database/metricDAO')
const { createSample } = require('./sampleContract')

const WRAP32 = 4294967296 // 32 位 SNMP 计数器回绕点

// 有界随机游走：在 [min,max] 内以 step 为最大步长连续变化
function walk(prev, min, max, step) {
  const base = (typeof prev === 'number' && Number.isFinite(prev)) ? prev : (min + max) / 2
  let v = base + (Math.random() * 2 - 1) * step
  if (v < min) v = min + Math.random() * step * 0.5
  if (v > max) v = max - Math.random() * step * 0.5
  return v
}

// 统一口径（与 snmpCollector 一致，避免 mock / snmp 两种模式下数据漂移）：
//   memUsed / memTotal 一律以「字节(byte)」存储；速率字段一律以「比特每秒(bps)」存储。
//   —— 速率由计数器字节差 ×8 / 时间差得出；内存默认 16GB 换算成字节基准。
const GB = 1024 * 1024 * 1024
const DEFAULT_MEM_BYTES = 16 * GB

// 由 deviceId 派生稳定哈希，保证端口数(2-8)与基准速率每设备固定、不随周期跳变
function hashStr(s) {
  let h = 0
  const str = String(s)
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0
  return h
}
function portCountFor(deviceId) { return 2 + (hashStr(deviceId) % 7) }
function baseRateFor(ifIndex) {
  const x = Math.sin((ifIndex + 1) * 12.9898) * 43758.5453
  const frac = x - Math.floor(x)
  return 1e6 + frac * 4e7 // 1Mbps ~ 41Mbps 基准
}

function initPorts(deviceId) {
  const n = portCountFor(deviceId)
  const out = []
  for (let i = 1; i <= n; i++) {
    out.push({
      ifIndex: i,
      ifName: `Gi0/${i}`,
      operStatus: 'up',
      speedBps: 1e9,
      inOctets: Math.floor(Math.random() * 1e7),
      outOctets: Math.floor(Math.random() * 1e7),
      inRateBps: 0,
      outRateBps: 0
    })
  }
  return out
}

const mockCollector = {
  _scenarios: new Map(),

  /** 注入验收场景；patch 可含 cpuPct / memPct / tempC / offline */
  injectScenario(deviceId, patch) {
    const cur = this._scenarios.get(deviceId) || {}
    this._scenarios.set(deviceId, Object.assign({}, cur, patch || {}))
    return this.getScenario(deviceId)
  },
  clearScenario(deviceId) {
    this._scenarios.delete(deviceId)
  },
  getScenario(deviceId) {
    return this._scenarios.get(deviceId) || null
  },

  /** @returns {Promise<sample>} */
  async collect(device, prevState) {
    const id = (device && device.id) || (prevState && prevState.deviceId) || 'unknown'
    const nowMs = Date.now()
    const prev = (prevState && typeof prevState === 'object') ? prevState : null
    const hasPrev = !!(prev && Array.isArray(prev.ports) && prev.ports.length)

    // 时间差：上一轮样本 ts（本地 ISO）解析为 epoch，与现在相减；下限钳制避免除零
    const prevTsMs = (prev && prev.ts) ? new Date(prev.ts).getTime() : NaN
    const rawDt = Number.isFinite(prevTsMs) ? Math.max(0, (nowMs - prevTsMs) / 1000) : 0
    const effDt = hasPrev ? Math.max(rawDt, 0.001) : 0

    // 端口基准沿用上一轮（保证计数器连续），首轮按 deviceId 稳定初始化 2-8 个
    const basePorts = hasPrev ? prev.ports : initPorts(id)
    const memTotal = (hasPrev && Number.isFinite(prev.memTotal) && prev.memTotal > 0)
      ? prev.memTotal : DEFAULT_MEM_BYTES

    // 有界随机游走（基于 prevState 连续变化）
    const cpuPct = walk(prev ? prev.cpuPct : null, 20, 90, 6)
    const memPct = walk(prev ? prev.memPct : null, 30, 85, 3)
    const tempC = walk(prev ? prev.tempC : null, 30, 65, 1.5)

    const scen = this._scenarios.get(id) || null
    const offline = !!(scen && scen.offline)

    const ports = basePorts.map((p, idx) => {
      const ifIndex = Number.isFinite(p.ifIndex) ? p.ifIndex : (idx + 1)
      const prevIn = Number(p.inOctets) || 0
      const prevOut = Number(p.outOctets) || 0
      const ifName = p.ifName || `Gi0/${ifIndex}`
      const speedBps = Number(p.speedBps) || 1e9
      const rate = baseRateFor(ifIndex)

      // 离线注入：计数器冻结、速率 0、端口 down
      if (offline) {
        return {
          ifIndex, ifName, operStatus: 'down', speedBps,
          inOctets: prevIn, outOctets: prevOut, inRateBps: 0, outRateBps: 0,
          isMock: 1
        }
      }

      const inc = rate * effDt * (0.6 + Math.random() * 0.8)
      const outInc = rate * 0.7 * effDt * (0.6 + Math.random() * 0.8)
      let nextIn = prevIn + Math.max(0, inc)
      let nextOut = prevOut + Math.max(0, outInc)
      // 模拟 32 位计数器回绕（长期运行到达 WRAP32 时触发）
      if (nextIn >= WRAP32) nextIn = nextIn % WRAP32
      if (nextOut >= WRAP32) nextOut = nextOut % WRAP32

      let inRateBps = 0
      let outRateBps = 0
      // 回绕 / 重启清零（本次 < 上次）或无时间基准：视为重置，速率记 0
      if (nextIn < prevIn || nextOut < prevOut || effDt <= 0) {
        inRateBps = 0
        outRateBps = 0
        nextIn = Math.max(0, nextIn)
        nextOut = Math.max(0, nextOut)
      } else {
        // 速率 = 计数器字节差 ×8（换算为比特）/ 时间差 → 单位 bps（与 snmpCollector 一致）
        inRateBps = (nextIn - prevIn) * 8 / effDt
        outRateBps = (nextOut - prevOut) * 8 / effDt
      }
      return {
        ifIndex, ifName,
        operStatus: p.operStatus || 'up',
        speedBps,
        inOctets: nextIn, outOctets: nextOut,
        inRateBps, outRateBps,
        isMock: 1
      }
    })

    const partial = {
      ts: metricDAO.localNow(),
      online: 1,
      status: 'online',
      cpuPct,
      memPct,
      memUsed: memPct * memTotal / 100,
      memTotal,
      tempC,
      isMock: 1,
      ports
    }

    // 注入值优先于随机游走
    if (scen) {
      if (scen.cpuPct != null) partial.cpuPct = scen.cpuPct
      if (scen.memPct != null) partial.memPct = scen.memPct
      if (scen.tempC != null) partial.tempC = scen.tempC
      if (partial.memPct != null && partial.memTotal != null) {
        partial.memUsed = partial.memPct * partial.memTotal / 100
      }
      if (offline) {
        partial.online = 0
        partial.status = 'offline'
        partial.cpuPct = null
        partial.memPct = null
        partial.memUsed = null
        partial.tempC = null
      }
    }

    return createSample(id, partial)
  }
}

module.exports = mockCollector
