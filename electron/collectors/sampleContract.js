/**
 * 统一样本契约（唯一真源）
 * ------------------------------------------------------------
 * 采集器（mock / snmp / 未来扩展）产出的样本、evaluator 的判定输入、
 * index.js 的落库映射，全部对齐本文件定义的字段形状。
 * 时间戳一律本地时区 ISO-8601（无 Z），由 metricDAO.localNow() 生成，
 * 禁止使用 toISOString() 产出 UTC（工程已踩过 8 小时偏移缺陷）。
 *
 * 统一量纲（所有采集器必须遵守，避免 mock / snmp 跨模式数据漂移）：
 *   memUsed / memTotal   —— 字节(byte)，不是 GB；前端如需展示再换算。
 *   speedBps / inRateBps / outRateBps —— 比特每秒(bps)，不是字节每秒；
 *        字段名 Bps = bits per second（网络惯例），速率 = 计数器字节差 ×8 / Δt。
 *   cpuPct / memPct      —— 百分比 0-100；tempC —— 摄氏度。
 */
'use strict'

const metricDAO = require('../database/metricDAO')

// 样本字段 -> device_metrics 列名（camelCase -> snake_case，落库唯一真源）
const METRIC_FIELD_MAP = {
  deviceId: 'device_id',
  ts: 'ts',
  online: 'online',
  cpuPct: 'cpu_pct',
  memPct: 'mem_pct',
  memUsed: 'mem_used',
  memTotal: 'mem_total',
  tempC: 'temp_c',
  status: 'status',
  isMock: 'is_mock'
}

// 端口字段 -> port_stats 列名
const PORT_FIELD_MAP = {
  ifIndex: 'if_index',
  ifName: 'if_name',
  operStatus: 'oper_status',
  speedBps: 'speed_bps',
  inOctets: 'in_octets',
  outOctets: 'out_octets',
  inRateBps: 'in_rate_bps',
  outRateBps: 'out_rate_bps',
  isMock: 'is_mock'
}

const VALID_STATUS = ['online', 'offline', 'warning', 'critical']

// 数值钳制：非法值/空值归一为 null，有限数按 [min,max] 裁剪
function clamp(v, min, max) {
  if (v == null) return null
  const n = (typeof v === 'string' && v.trim() !== '') ? Number(v) : v
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  if (n < min) return min
  if (n > max) return max
  return n
}

function normalizePort(p) {
  if (!p || typeof p !== 'object') return null
  return {
    ifIndex: clamp(p.ifIndex, 0, Number.MAX_SAFE_INTEGER),
    ifName: p.ifName == null ? null : String(p.ifName),
    operStatus: p.operStatus == null ? null : String(p.operStatus),
    speedBps: clamp(p.speedBps, 0, Number.MAX_SAFE_INTEGER),
    inOctets: clamp(p.inOctets, 0, Number.MAX_SAFE_INTEGER),
    outOctets: clamp(p.outOctets, 0, Number.MAX_SAFE_INTEGER),
    inRateBps: clamp(p.inRateBps, 0, Number.MAX_SAFE_INTEGER),
    outRateBps: clamp(p.outRateBps, 0, Number.MAX_SAFE_INTEGER),
    isMock: p.isMock ? 1 : 0
  }
}

/**
 * 归一化样本：百分比钳制 0-100、温度钳制合理范围(-40~120)、计数器/速率非负、
 * 空值归一为 null、online 归一为 0|1、status 限定合法枚举。
 * 返回新对象，幂等，可重复调用。
 */
function normalizeSample(s) {
  if (!s || typeof s !== 'object') {
    return createSample('', {})
  }
  const ports = Array.isArray(s.ports)
    ? s.ports.map(normalizePort).filter(Boolean)
    : []
  const online = s.online ? 1 : 0
  const status = VALID_STATUS.indexOf(s.status) >= 0
    ? s.status
    : (online ? 'online' : 'offline')
  return {
    deviceId: s.deviceId == null ? '' : String(s.deviceId),
    ts: (typeof s.ts === 'string' && s.ts) ? s.ts : metricDAO.localNow(),
    online,
    cpuPct: clamp(s.cpuPct, 0, 100),
    memPct: clamp(s.memPct, 0, 100),
    memUsed: clamp(s.memUsed, 0, Number.MAX_SAFE_INTEGER),
    memTotal: clamp(s.memTotal, 0, Number.MAX_SAFE_INTEGER),
    tempC: clamp(s.tempC, -40, 120),
    status,
    isMock: s.isMock ? 1 : 0,
    ports
  }
}

/** 构造符合契约的样本；partial 可覆盖除 deviceId 外的任意字段。 */
function createSample(deviceId, partial) {
  const p = (partial && typeof partial === 'object') ? partial : {}
  return normalizeSample({
    deviceId,
    ts: p.ts,
    online: p.online == null ? 1 : p.online,
    cpuPct: p.cpuPct == null ? null : p.cpuPct,
    memPct: p.memPct == null ? null : p.memPct,
    memUsed: p.memUsed == null ? null : p.memUsed,
    memTotal: p.memTotal == null ? null : p.memTotal,
    tempC: p.tempC == null ? null : p.tempC,
    status: p.status,
    isMock: p.isMock ? 1 : 0,
    ports: p.ports
  })
}

/** 样本 -> insertMetricSamples 的行（snake_case，剔除 ts 之外的空值由 DAO 兜底）。 */
function toDbMetric(s) {
  const row = {}
  for (const k of Object.keys(METRIC_FIELD_MAP)) {
    row[METRIC_FIELD_MAP[k]] = s[k] == null ? null : s[k]
  }
  return row
}

/** 样本端口数组 -> insertPortStats 的行数组。 */
function toDbPorts(s) {
  if (!s.ports) return []
  return s.ports.map(p => {
    const row = {}
    for (const k of Object.keys(PORT_FIELD_MAP)) {
      row[PORT_FIELD_MAP[k]] = p[k] == null ? null : p[k]
    }
    return row
  })
}

module.exports = {
  createSample,
  normalizeSample,
  toDbMetric,
  toDbPorts,
  METRIC_FIELD_MAP,
  PORT_FIELD_MAP,
  VALID_STATUS
}
