'use strict'

/**
 * ==================== SNMP 真实采集器（P3） ====================
 *
 * 单例。对外方法：
 *   collect(device, mapping, prevCounters) -> Promise<sample>
 *   readSysInfo(device)                    -> Promise<{ok,sysDescr,sysObjectID,sysUpTime,error}>
 *   dispose()
 *
 * sample 严格遵循统一样本契约（由 sampleContract.js 定义，本文件不创建该文件）：
 *   { deviceId, ts, online, cpuPct, memPct, memUsed, memTotal, tempC, status,
 *     ports:[{ ifIndex, ifName, operStatus, speedBps, inOctets, outOctets, inRateBps, outRateBps }] }
 *   ts 一律用 metricDAO.localNow()（本地时区 ISO-8601，无 Z 后缀），禁止 toISOString()。
 *
 * 单位口径（明确约定，避免与 sampleContract 口径漂移）：
 *   - inOctets / outOctets：字节计数器（优先 64 位 ifHC*，缺失回退 32 位 if*Octets）
 *   - inRateBps / outRateBps / speedBps：bit/s（速率 = Δ字节 × 8 / Δ秒）
 *   - memUsed / memTotal：字节
 *   - tempC：摄氏度
 *
 * 速率：相邻两次计数器差分 / 时间差；用 BigInt 避免 64 位精度损失；处理计数器回绕
 *       与 sysUpTime 重启清零（重启时速率记 0，绝不产生负值）。
 *
 * 额外字段（不破坏契约）：
 *   - sample.counters：本轮计数器快照，供调用方（scheduler）作为下一轮 prevCounters 传入；
 *     形状 { ts:<epoch ms>, sysUpTime:<number|null>, ports:{ [ifIndex]:{inOctets:<十进制字符串>, outOctets:<十进制字符串>, bits:64|32} } }
 *     用十进制字符串而非 BigInt，保证可 JSON 序列化 / 可落库。若调用方不传 prevCounters，
 *     采集器内部按 deviceId 缓存上一轮 counters，效果相同。
 *   - ports[].adminStatus：来自 ifAdminStatus(.7)，与 operStatus(.8) 严格区分。
 *
 * 会话治理：所有 createSession 都经 _withTrackedSession()，finally 关闭并移出活跃集合；
 *           dispose() 兜底关闭所有残留会话。
 */

let snmp = null
try {
  snmp = require('net-snmp')
} catch (e) {
  snmp = null
}

const metricDAO = require('../../database/metricDAO')
const {
  STANDARD_OIDS,
  STANDARD_PORTS,
  ENT_SENSOR,
  sensorScaleFactor
} = require('./oidMap')
const {
  snmpOptions,
  getAsync,
  subtreeAsync,
  withTimeout,
  classifyError,
  toStr,
  toNum
} = require('./capabilityProbe')

const OPER_STATUS = {
  1: 'up',
  2: 'down',
  3: 'testing',
  4: 'unknown',
  5: 'dormant',
  6: 'notPresent',
  7: 'lowerLayerDown'
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length

/**
 * 是否是「上一轮 sample」（统一样本契约形状）。
 * 用于兼容部分接线层把 prevSample 作为第 2 参传入的情形：此时第 2 参不是
 * OID mapping，绝不能当映射用（否则 CPU/内存/温度会漏采）。
 * 当前 electron/collectors/index.js 的 snmp 分支已改为单参数 collect(device)，
 * 但保留此识别以兼容历史调用 / 第三方接线。
 */
function looksLikeSample(x) {
  return !!(x && typeof x === 'object' &&
    ('deviceId' in x || Array.isArray(x.ports) || typeof x.ts === 'string'))
}

/** 是否是 capabilityProbe.probe() 产出的 mapping 形状。 */
function looksLikeMapping(x) {
  return !!(x && typeof x === 'object' && !looksLikeSample(x) &&
    ('cpu' in x || 'mem' in x || 'temp' in x ||
      ('ports' in x && x.ports && typeof x.ports === 'object' && !Array.isArray(x.ports))))
}

/**
 * varbind 值 -> BigInt（计数器）。net-snmp v3 的 Counter64 以 8 字节 Buffer 返回。
 */
function toBigInt(vb) {
  if (!vb || vb.value == null) return null
  const v = vb.value
  try {
    if (Buffer.isBuffer(v)) {
      if (v.length === 8) return v.readBigUInt64BE()
      const s = v.toString('utf8')
      return /^\d+$/.test(s) ? BigInt(s) : null
    }
    if (typeof v === 'bigint') return v
    if (typeof v === 'number') return BigInt(Math.max(0, Math.trunc(v)))
    const s = String(v)
    return /^\d+$/.test(s) ? BigInt(s) : null
  } catch (e) {
    return null
  }
}

/** 把 subtree 结果按「列 OID 后的首个索引段」归并成 Map。 */
function indexMap(vbs, baseOid) {
  const m = new Map()
  for (const vb of vbs) {
    if (!vb || !vb.oid || !vb.oid.startsWith(baseOid + '.')) continue
    const idx = vb.oid.slice(baseOid.length + 1).split('.')[0]
    if (idx !== '') m.set(idx, vb)
  }
  return m
}

/**
 * 计数器差分求速率（bit/s）。
 * @param {bigint} cur 本轮值
 * @param {string|number} prevStr 上轮值（十进制字符串）
 * @param {number} bits 32 / 64
 * @param {number} dtSec 时间差（秒）
 */
function diffRate(cur, prevStr, bits, dtSec) {
  if (cur == null || prevStr == null || !(dtSec > 0)) return 0
  let prev
  try { prev = BigInt(prevStr) } catch (e) { return 0 }
  const MOD = 1n << BigInt(bits)
  let delta = cur - prev
  if (delta < 0n) delta += MOD // 计数器回绕（wrap）
  // 经回绕修正后仍超过半个计数空间：多为设备重启后清零被误判，保守置 0，不产生假速率/负值
  if (delta > MOD / 2n) delta = 0n
  const bps = (Number(delta) * 8) / dtSec
  return Math.max(0, Math.round(bps))
}

class SnmpCollector {
  constructor() {
    this._sessions = new Set() // 活跃会话（dispose 兜底）
    this._prev = new Map() // deviceId -> 上轮 counters（调用方未传 prevCounters 时使用）
    this._mappings = new Map() // deviceId -> OID mapping（供单参数/缺省调用取用）
  }

  /** 创建并跟踪会话；finally 关闭，保证不泄漏 UDP 句柄。 */
  async _withTrackedSession(cfg, fn) {
    if (!snmp) throw new Error('SNMP 模块未安装（net-snmp）')
    if (typeof cfg.host !== 'string' || !/^[A-Za-z0-9._:-]{1,253}$/.test(cfg.host)) {
      throw new Error('SNMP 目标地址无效')
    }
    if (!/^[\x20-\x7E]{0,64}$/.test(cfg.community)) {
      throw new Error('SNMP 团体名包含非法字符')
    }
    const version = (cfg.version === 'v1' || cfg.version === '1') ? snmp.Version1 : snmp.Version2c
    let session
    try {
      session = snmp.createSession(cfg.host, cfg.community, {
        version,
        port: cfg.port,
        timeout: cfg.timeout,
        retries: cfg.retries
      })
    } catch (e) {
      throw new Error('SNMP 会话创建失败：' + (e.message || e))
    }
    this._sessions.add(session)
    try {
      return await fn(session)
    } finally {
      try { session.close() } catch (e) { /* ignore */ }
      this._sessions.delete(session)
    }
  }

  /** 按候选条目读取一组数值（walk 表列 / get 标量）。 */
  async _readValues(session, m, timeout) {
    let vbs
    if (m.read === 'walk') {
      vbs = await withTimeout(subtreeAsync(session, m.oid, 30), timeout, m.oid)
    } else {
      const all = await withTimeout(getAsync(session, [m.oid]), timeout, m.oid)
      vbs = all.filter((vb) => !snmp.isVarbindError(vb))
    }
    return vbs.map((vb) => toNum(vb)).filter((v) => v != null && Number.isFinite(v))
  }

  // ---------------- CPU ----------------
  async _readCpu(session, m, timeout) {
    const vals = await this._readValues(session, m, timeout)
    if (!vals.length) return null
    return clamp(avg(vals) * (m.scale || 1), 0, 100)
  }

  // ---------------- 内存 ----------------
  async _readMem(session, m, timeout) {
    const empty = { memPct: null, memUsed: null, memTotal: null }
    if (m.kind === 'hrStorageRam') return this._readHrStorageRam(session, timeout)
    if (m.kind === 'poolUsedFree' && m.usedOid && m.freeOid) {
      return this._readPool(session, m, timeout)
    }
    // percent / avg / scalar：读数当作利用率百分比，字节量未知（诚实置 null）
    const vals = await this._readValues(session, m, timeout)
    if (!vals.length) return empty
    return { memPct: clamp(avg(vals) * (m.scale || 1), 0, 100), memUsed: null, memTotal: null }
  }

  /** HOST-RESOURCES-MIB：按 hrStorageType 过滤 RAM 行（严禁假定 index=1）。 */
  async _readHrStorageRam(session, timeout) {
    const empty = { memPct: null, memUsed: null, memTotal: null }
    const O = STANDARD_OIDS
    const walk = (oid) => withTimeout(subtreeAsync(session, oid, 40), timeout, oid).catch(() => [])
    const [types, sizes, useds, units, descrs] = await Promise.all([
      walk(O.hrStorageType), walk(O.hrStorageSize), walk(O.hrStorageUsed),
      walk(O.hrStorageAllocationUnits), walk(O.hrStorageDescr)
    ])
    const typeMap = indexMap(types, O.hrStorageType)
    const sizeMap = indexMap(sizes, O.hrStorageSize)
    const usedMap = indexMap(useds, O.hrStorageUsed)
    const unitMap = indexMap(units, O.hrStorageAllocationUnits)
    const descrMap = indexMap(descrs, O.hrStorageDescr)

    const norm = (s) => String(s == null ? '' : s).replace(/^\./, '')
    const ramOid = norm(O.hrStorageRam)
    const ramIndices = []
    for (const [i, vb] of typeMap) {
      if (norm(toStr(vb)) === ramOid) ramIndices.push(i)
    }
    // 兜底：部分 agent 未正确上报 hrStorageType，按描述关键词找内存行（低置信度，不假定 index）
    if (!ramIndices.length) {
      for (const [i, vb] of descrMap) {
        if (/\b(RAM|Physical memory|Real Memory|Memory|内存)\b/i.test(toStr(vb) || '')) ramIndices.push(i)
      }
    }
    if (!ramIndices.length) return empty

    let used = 0
    let total = 0
    let found = false
    for (const i of ramIndices) {
      const size = toNum(sizeMap.get(i))
      if (size == null) continue
      const unit = toNum(unitMap.get(i)) || 1
      const usedUnits = toNum(usedMap.get(i)) || 0
      total += size * unit
      used += usedUnits * unit
      found = true
    }
    if (!found || total <= 0) return empty
    return { memUsed: used, memTotal: total, memPct: clamp((used / total) * 100, 0, 100) }
  }

  /** ciscoMemoryPool 等 used/free 配对：字节量 = used，总量 = used + free。 */
  async _readPool(session, m, timeout) {
    const empty = { memPct: null, memUsed: null, memTotal: null }
    const walk = (oid) => withTimeout(subtreeAsync(session, oid, 30), timeout, oid).catch(() => [])
    const [usedVbs, freeVbs] = await Promise.all([walk(m.usedOid), walk(m.freeOid)])
    const usedMap = indexMap(usedVbs, m.usedOid)
    const freeMap = indexMap(freeVbs, m.freeOid)
    let used = 0
    let total = 0
    for (const [i, vb] of usedMap) {
      const u = toNum(vb)
      if (u == null) continue
      const f = toNum(freeMap.get(i)) || 0
      used += u
      total += u + f
    }
    if (total <= 0) return empty
    return { memUsed: used, memTotal: total, memPct: clamp((used / total) * 100, 0, 100) }
  }

  // ---------------- 温度 ----------------
  async _readTemp(session, m, timeout) {
    if (m.kind === 'sensorCelsius') return this._readSensorCelsius(session, timeout)
    const vals = await this._readValues(session, m, timeout)
    if (!vals.length) return null
    return avg(vals) * (m.scale || 1)
  }

  /** ENTITY-SENSOR-MIB：仅取 celsius(8) 行，按 entPhySensorScale 动态倍率换算。 */
  async _readSensorCelsius(session, timeout) {
    const O = STANDARD_OIDS
    const walk = (oid) => withTimeout(subtreeAsync(session, oid, 40), timeout, oid).catch(() => [])
    const [types, scales, precs, vals, ops] = await Promise.all([
      walk(O.entPhySensorType), walk(O.entPhySensorScale), walk(O.entPhySensorPrecision),
      walk(O.entPhySensorValue), walk(O.entPhySensorOperStatus)
    ])
    const typeMap = indexMap(types, O.entPhySensorType)
    const scaleMap = indexMap(scales, O.entPhySensorScale)
    const precMap = indexMap(precs, O.entPhySensorPrecision)
    const valueMap = indexMap(vals, O.entPhySensorValue)
    const operMap = indexMap(ops, O.entPhySensorOperStatus)

    let keys = [...valueMap.keys()].filter((i) => {
      const t = toNum(typeMap.get(i))
      const op = toNum(operMap.get(i))
      return t === ENT_SENSOR.celsiusType && (op == null || op === ENT_SENSOR.operOk)
    })
    if (!keys.length) {
      keys = [...valueMap.keys()].filter((i) => toNum(typeMap.get(i)) === ENT_SENSOR.celsiusType)
    }
    // 无 celsius 类型传感器时返回 null，不拿电压/转速等其它传感器冒充温度
    if (!keys.length) return null

    const temps = keys.map((i) => {
      const v = toNum(valueMap.get(i))
      if (v == null) return null
      const s = toNum(scaleMap.get(i))
      const p = toNum(precMap.get(i))
      return v * sensorScaleFactor(s == null ? ENT_SENSOR.scaleUnits : s, p == null ? 0 : p)
    }).filter((v) => v != null && Number.isFinite(v))
    return temps.length ? avg(temps) : null
  }

  // ---------------- 端口表 ----------------
  /**
   * walk IF-MIB / ifXTable；operStatus 取 .8，adminStatus 取 .7；64 位计数器优先。
   * @returns {Promise<{ports:object[], counters:object}>}
   */
  async _readPorts(session, timeout) {
    const C = STANDARD_PORTS.columns
    const walk = (oid) => withTimeout(subtreeAsync(session, oid, 40), timeout, oid).catch(() => [])
    const [descr, name, oper, admin, speed, highSpeed, hcIn, hcOut, in32, out32] = await Promise.all([
      walk(C.ifDescr), walk(C.ifName), walk(C.ifOperStatus), walk(C.ifAdminStatus),
      walk(C.ifSpeed), walk(C.ifHighSpeed), walk(C.ifHCInOctets), walk(C.ifHCOutOctets),
      walk(C.ifInOctets), walk(C.ifOutOctets)
    ])
    const mDescr = indexMap(descr, C.ifDescr)
    const mName = indexMap(name, C.ifName)
    const mOper = indexMap(oper, C.ifOperStatus)
    const mAdmin = indexMap(admin, C.ifAdminStatus)
    const mSpeed = indexMap(speed, C.ifSpeed)
    const mHigh = indexMap(highSpeed, C.ifHighSpeed)
    const mHcIn = indexMap(hcIn, C.ifHCInOctets)
    const mHcOut = indexMap(hcOut, C.ifHCOutOctets)
    const mIn32 = indexMap(in32, C.ifInOctets)
    const mOut32 = indexMap(out32, C.ifOutOctets)

    // 只要存在任一 64 位计数器列，就按 64 位口径计算速率（避免 32/64 混用）
    const useHC = mHcIn.size > 0 || mHcOut.size > 0
    const bits = useHC ? 64 : 32

    const indices = new Set([
      ...mDescr.keys(), ...mName.keys(), ...mOper.keys(),
      ...mHcIn.keys(), ...mHcOut.keys(), ...mIn32.keys(), ...mOut32.keys()
    ])

    const ports = []
    const counterPorts = {}
    for (const i of indices) {
      const ifIndex = /^\d+$/.test(i) ? Number(i) : i
      const inVb = useHC ? mHcIn.get(i) : mIn32.get(i)
      const outVb = useHC ? mHcOut.get(i) : mOut32.get(i)
      const inBig = toBigInt(inVb)
      const outBig = toBigInt(outVb)

      let speedBps = toNum(mSpeed.get(i))
      const hi = toNum(mHigh.get(i))
      // ifSpeed 为 2^32-1 或 0 时，改用 ifHighSpeed(Mbps) 换算
      if ((speedBps == null || speedBps === 4294967295 || speedBps === 0) && hi != null && hi > 0) {
        speedBps = hi * 1e6
      }

      ports.push({
        ifIndex,
        ifName: toStr(mName.get(i)) || toStr(mDescr.get(i)) || String(i),
        operStatus: OPER_STATUS[toNum(mOper.get(i))] || 'unknown',
        adminStatus: OPER_STATUS[toNum(mAdmin.get(i))] || 'unknown',
        speedBps: speedBps == null ? 0 : speedBps,
        inOctets: inBig == null ? null : Number(inBig),
        outOctets: outBig == null ? null : Number(outBig),
        inRateBps: 0,
        outRateBps: 0
      })
      counterPorts[String(ifIndex)] = { inBig, outBig, bits }
    }
    ports.sort((a, b) => (Number(a.ifIndex) || 0) - (Number(b.ifIndex) || 0))
    return { ports, counterPorts }
  }

  // ---------------- 对外：collect ----------------
  /**
   * @param {object} device 设备对象（至少含 id / ip；可含 credentials / monitor_config）
   * @param {object} [mapping] capabilityProbe.probe() 固化的 mapping；缺省则取
   *   device.monitor_config.snmpMapping / setMapping() 缓存，再缺省则仅采端口表
   * @param {object} [prevCounters] 上一轮 sample.counters；不传则用内部缓存
   * @returns {Promise<object>} sample（含额外 sample.counters）
   * @note 接线层调用方式不固定，本方法均兼容：
   *   - 单参数 collect(device)：当前 index.js snmp 分支（引擎不持有 mapping）；
   *   - 2 参数 collect(device, prevSample)：历史/第三方接线，绝不把 sample 当 mapping；
   *   - 3 参数 collect(device, mapping, prevCounters)：完整契约调用。
   *   任何缺省/非法 mapping 一律回退到 setMapping() 缓存或
   *   device.monitor_config.snmpMapping，避免 CPU/内存/温度漏采。
   */
  async collect(device, mapping, prevCounters) {
    const d = (device && typeof device === 'object') ? device : {}
    const deviceId = d.id || d.deviceId || null
    const sample = {
      deviceId,
      ts: metricDAO.localNow(), // 本地时区 ISO-8601 无 Z 后缀
      online: false,
      cpuPct: null,
      memPct: null,
      memUsed: null,
      memTotal: null,
      tempC: null,
      status: 'offline',
      ports: []
    }

    // ---- 参数兼容（接线层调用方式不固定） ----
    // 契约签名：collect(device, mapping, prevCounters)
    // 实际接线：当前 index.js snmp 分支走单参数 collect(device)（引擎不持有 mapping）；
    // 历史/第三方接线也可能把上一轮 sample 作为第 2 参传入。此处统一宽容识别：
    //   - 第 2 参若是 sample 形状，视为 prevState，绝不误当 OID 映射；
    //   - 任何缺省/非法 mapping 一律回退到缓存（setMapping / monitor_config.snmpMapping）。
    // 这样无论哪种调用，CPU/内存/温度都不会因参数错位而漏采。
    let effMapping = mapping
    let effPrev = prevCounters
    if (looksLikeSample(mapping)) {
      const prevSample = mapping
      effMapping = (d.monitor_config && d.monitor_config.snmpMapping) ||
        this._mappings.get(deviceId) || null
      if (!effPrev && prevSample.counters) effPrev = prevSample.counters
    }
    if (looksLikeSample(effPrev)) effPrev = effPrev.counters || null
    if (looksLikeMapping(effMapping)) {
      this._mappings.set(deviceId, effMapping) // 缓存合法 mapping，供后续单参数/缺省调用取用
    } else {
      effMapping = this._mappings.get(deviceId) || null // 非法/缺省则回退缓存或仅采端口表
    }

    if (!snmp) {
      sample.error = 'SNMP 模块未安装（net-snmp）'
      return sample
    }
    let cfg
    try {
      cfg = snmpOptions(d, {})
    } catch (e) {
      sample.error = '连接参数解析失败：' + (e.message || e)
      return sample
    }
    if (!cfg.host) {
      sample.error = '设备缺少管理 IP，无法采集'
      return sample
    }

    const m = effMapping || {}
    let sysUpTime = null
    let portResult = { ports: [], counterPorts: {} }

    try {
      await this._withTrackedSession(cfg, async (session) => {
        // sysUpTime：用于判定设备重启导致的计数器清零
        try {
          const vbs = await withTimeout(getAsync(session, [STANDARD_OIDS.sysUpTime]), cfg.perOidTimeout, 'sysUpTime')
          sysUpTime = toNum(vbs[0])
        } catch (e) { /* 单项失败不阻塞其它项 */ }

        if (m.cpu) {
          try { sample.cpuPct = await this._readCpu(session, m.cpu, cfg.perOidTimeout) } catch (e) { /* 同上 */ }
        }
        if (m.mem) {
          try {
            const r = await this._readMem(session, m.mem, cfg.perOidTimeout)
            sample.memPct = r.memPct
            sample.memUsed = r.memUsed
            sample.memTotal = r.memTotal
          } catch (e) { /* 同上 */ }
        }
        if (m.temp) {
          try { sample.tempC = await this._readTemp(session, m.temp, cfg.perOidTimeout) } catch (e) { /* 同上 */ }
        }
        portResult = await this._readPorts(session, cfg.perOidTimeout)
        sample.ports = portResult.ports
      })
    } catch (e) {
      sample.error = classifyError(e).message
    }

    // ---- 速率：相邻两次计数器差分 / 时间差 ----
    const prev = effPrev || this._prev.get(deviceId) || null
    const nowMs = Date.now()
    const dtSec = prev ? (nowMs - Number(prev.ts || 0)) / 1000 : null
    const reboot = !!(prev && prev.sysUpTime != null && sysUpTime != null && sysUpTime < prev.sysUpTime)

    const nextPorts = {}
    for (const p of portResult.ports) {
      const key = String(p.ifIndex)
      const c = portResult.counterPorts[key]
      const prevP = (prev && prev.ports) ? prev.ports[key] : null
      if (prevP && dtSec > 0 && !reboot && c) {
        p.inRateBps = diffRate(c.inBig, prevP.inOctets, c.bits, dtSec)
        p.outRateBps = diffRate(c.outBig, prevP.outOctets, c.bits, dtSec)
      }
      // 重启时速率保持 0，不产生负值
      if (c) {
        nextPorts[key] = {
          inOctets: c.inBig == null ? null : c.inBig.toString(),
          outOctets: c.outBig == null ? null : c.outBig.toString(),
          bits: c.bits
        }
      }
    }

    const counters = { ts: nowMs, sysUpTime, ports: nextPorts, reboot }
    this._prev.set(deviceId, counters)
    sample.counters = counters // 供 scheduler 作为下一轮 prevCounters 传入

    // ---- online / status ----
    const anyData = sample.cpuPct != null || sample.memPct != null ||
      sample.tempC != null || sample.ports.length > 0
    sample.online = anyData
    if (!anyData) {
      sample.status = 'offline'
    } else {
      const mc = (d.monitor_config && typeof d.monitor_config === 'object') ? d.monitor_config : {}
      const tempWarn = Number(mc.tempWarning) || 30
      const warn = (sample.tempC != null && sample.tempC > tempWarn) ||
        (sample.cpuPct != null && sample.cpuPct > 90) ||
        (sample.memPct != null && sample.memPct > 90)
      sample.status = warn ? 'warning' : 'online'
    }
    return sample
  }

  // ---------------- 对外：readSysInfo（供 P4 net-identify） ----------------
  async readSysInfo(device) {
    const fail = { ok: false, sysDescr: null, sysObjectID: null, sysUpTime: null, error: null }
    if (!snmp) { fail.error = 'SNMP 模块未安装（net-snmp）'; return fail }
    let cfg
    try {
      cfg = snmpOptions(device, {})
    } catch (e) {
      fail.error = '连接参数解析失败：' + (e.message || e)
      return fail
    }
    if (!cfg.host) { fail.error = '设备缺少管理 IP'; return fail }
    try {
      return await this._withTrackedSession(cfg, async (session) => {
        const vbs = await withTimeout(
          getAsync(session, [STANDARD_OIDS.sysDescr, STANDARD_OIDS.sysObjectID, STANDARD_OIDS.sysUpTime]),
          cfg.perOidTimeout, 'sys-info'
        )
        const pick = (i) => (vbs[i] && !snmp.isVarbindError(vbs[i])) ? vbs[i] : null
        return {
          ok: true,
          sysDescr: toStr(pick(0)),
          sysObjectID: toStr(pick(1)),
          sysUpTime: toNum(pick(2)),
          error: null
        }
      })
    } catch (e) {
      fail.error = classifyError(e).message
      return fail
    }
  }

  /**
   * 固化某设备的 OID mapping（建议在 capabilityProbe.probe() 成功后调用）。
   * 便于 index.js 引擎单参数 collect(device) 调用，或 collect 未显式传 mapping 时复用。
   * @returns {boolean} 是否成功固化
   */
  setMapping(deviceId, mapping) {
    if (deviceId && looksLikeMapping(mapping)) {
      this._mappings.set(deviceId, mapping)
      return true
    }
    return false
  }

  // ---------------- 对外：dispose ----------------
  /** 关闭所有残留会话并清空内部计数器 / mapping 缓存。 */
  dispose() {
    for (const s of this._sessions) {
      try { s.close() } catch (e) { /* ignore */ }
    }
    this._sessions.clear()
    this._prev.clear()
    this._mappings.clear()
  }
}

module.exports = new SnmpCollector()
