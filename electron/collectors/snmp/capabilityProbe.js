'use strict'

/**
 * ==================== 首采自适应能力探测（P3） ====================
 *
 * 流程：读 sysObjectID → penLibrary.identify → 取厂商档案 OID 候选 → 逐项试读
 *      → 每个指标取首个成功项固化成该设备的 mapping → 全失败指标记入 unsupported。
 *
 * 会话治理红线（工程曾有 UDP 会话泄漏先例）：
 *   本文件所有 SNMP 操作一律经 withSession()，每次 createSession 后都在 finally 里
 *   session.close()；每个候选试读使用独立会话 + 独立超时 + 独立失败标记，
 *   单项失败/超时不阻塞其它项。probeSingleOid 同样遵守。
 *
 * 约束：本模块不写数据库、不扫描网段；仅对调用方给定的单台 device.ip 发起 SNMP 读取。
 */

let snmp = null
try {
  snmp = require('net-snmp')
} catch (e) {
  snmp = null
}

const { identify } = require('../penLibrary')
const {
  STANDARD_OIDS,
  STANDARD_PORTS,
  getVendorProfile
} = require('./oidMap')

// ====================== 连接参数解析（宽容，不依赖固定 schema） ======================
/**
 * 优先级：opts 显式 > monitor_config.snmp > credentials.snmp > credentials 顶层 > 默认值。
 * 说明：现有 devices 表没有专用 SNMP 团体字列（main.js 的 snmp-get-ports 由 IPC 传 community），
 *       故这里做宽容解析；部署时建议把 community/version 写入 device.monitor_config.snmp。
 */
function snmpOptions(device, opts = {}) {
  const d = (device && typeof device === 'object') ? device : {}
  const mc = (d.monitor_config && typeof d.monitor_config === 'object') ? d.monitor_config : {}
  const cred = (d.credentials && typeof d.credentials === 'object') ? d.credentials : {}
  const s1 = (mc.snmp && typeof mc.snmp === 'object') ? mc.snmp : {}
  const s2 = (cred.snmp && typeof cred.snmp === 'object') ? cred.snmp : {}

  const host = opts.host || opts.ip || s1.host || s2.host || mc.managementIp ||
    d.ip || d.ipAddress || d.host || null
  const community = opts.community || s1.community || s2.community ||
    cred.community || cred.snmpCommunity || mc.community || 'public'
  const version = String(opts.version || s1.version || cred.snmpVersion || 'v2c').toLowerCase()

  const toPort = (v, fallback) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 && n <= 65535 ? Math.trunc(n) : fallback
  }
  const toMs = (v, fallback) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback
  }
  const port = toPort(opts.port || s1.port || cred.snmpPort || mc.watchPort, 161)
  const timeout = toMs(opts.timeout || s1.timeout, 3000)
  const retriesRaw = opts.retries != null ? opts.retries : (s1.retries != null ? s1.retries : 1)
  const retries = Number.isFinite(Number(retriesRaw)) ? Math.max(0, Math.trunc(Number(retriesRaw))) : 1

  return {
    host,
    community: String(community),
    version,
    port,
    timeout,
    retries,
    // 单项试读的墙钟超时（略大于 SNMP 自身 timeout*retries，兜底卡住的回调）
    perOidTimeout: toMs(opts.perOidTimeout, timeout * (retries + 1) + 1000)
  }
}

// ====================== 会话基础设施 ======================
function openSession(cfg) {
  if (!snmp) return null
  if (typeof cfg.host !== 'string' || !/^[A-Za-z0-9._:-]{1,253}$/.test(cfg.host)) {
    throw new Error('SNMP 目标地址无效')
  }
  // 与 main.js snmp-get-ports 一致：团体名仅允许可见 ASCII，杜绝注入/异常字符
  if (!/^[\x20-\x7E]{0,64}$/.test(cfg.community)) {
    throw new Error('SNMP 团体名包含非法字符')
  }
  const version = (cfg.version === 'v1' || cfg.version === '1') ? snmp.Version1 : snmp.Version2c
  return snmp.createSession(cfg.host, cfg.community, {
    version,
    port: cfg.port,
    timeout: cfg.timeout,
    retries: cfg.retries
  })
}

/** 所有 SNMP 操作的唯一入口：保证 createSession 后必然 close。 */
async function withSession(cfg, fn) {
  let session
  try {
    session = openSession(cfg)
  } catch (e) {
    throw new Error('SNMP 会话创建失败：' + (e.message || e))
  }
  if (!session) throw new Error('SNMP 模块未安装（net-snmp）或目标地址为空')
  try {
    return await fn(session)
  } finally {
    // 红线：绝不泄漏 UDP 会话
    try { session.close() } catch (e) { /* 关闭失败不应掩盖主结果 */ }
  }
}

function getAsync(session, oids) {
  return new Promise((resolve, reject) => {
    try {
      session.get(oids, (error, varbinds) => {
        if (error) return reject(error)
        resolve(Array.isArray(varbinds) ? varbinds : [])
      })
    } catch (e) { reject(e) }
  })
}

function subtreeAsync(session, oid, maxRepetitions = 20) {
  return new Promise((resolve, reject) => {
    const out = []
    try {
      session.subtree(oid, maxRepetitions,
        (varbinds) => {
          for (const vb of varbinds) {
            if (!snmp.isVarbindError(vb)) out.push(vb)
          }
        },
        (error) => (error ? reject(error) : resolve(out)))
    } catch (e) { reject(e) }
  })
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`SNMP 超时（${label}，${ms}ms）`)), ms)
    promise.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) }
    )
  })
}

// ====================== 取值 / 错误分类 ======================
function typeName(vb) {
  if (!vb || !snmp) return null
  return snmp.ObjectType[vb.type] || String(vb.type)
}

function toStr(vb) {
  if (!vb || vb.value == null) return null
  const v = vb.value
  if (Buffer.isBuffer(v)) return v.toString('utf8')
  return String(v)
}

function toNum(vb) {
  if (!vb || vb.value == null) return null
  const v = vb.value
  if (typeof v === 'number') return v
  if (typeof v === 'bigint') return Number(v)
  if (Buffer.isBuffer(v)) {
    if (vb.type === snmp.ObjectType.Counter64) {
      try { return Number(v.readBigUInt64BE()) } catch (e) { return null }
    }
    const n = parseFloat(v.toString('utf8'))
    return Number.isFinite(n) ? n : null
  }
  const n = parseFloat(String(v))
  return Number.isFinite(n) ? n : null
}

function toJS(vb) {
  if (!vb || vb.value == null) return null
  const v = vb.value
  if (typeof v === 'bigint') return v.toString()
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') return v
  if (Buffer.isBuffer(v)) {
    // net-snmp v3：Counter64 以 8 字节 Buffer 返回（见 README "Counter64" 章节）
    if (vb.type === snmp.ObjectType.Counter64) {
      try { return v.readBigUInt64BE().toString() } catch (e) { return v.toString('hex') }
    }
    return v.toString('utf8')
  }
  return String(v)
}

/**
 * 错误信息分四类给出中文提示（供 UI 的 oid-probe 诊断面板）。
 * 注意：SNMP v1/v2c 团体名错误通常表现为「设备不响应」即超时，协议层面无法可靠区分，
 *       故 timeout 提示中一并提示核对团体名；仅在错误文本含 auth/community 时才归为团体名类。
 * @returns {{category:'unreachable'|'timeout'|'auth'|'noSuchOid'|'other', message:string}}
 */
function classifyError(e) {
  const msg = String((e && e.message) || e || '')
  const low = (msg + ' ' + ((e && e.name) || '') + ' ' + ((e && e.code) || '')).toLowerCase()
  if (/nosuch|endofmibview|no such|oid 不存在|不存在/.test(low)) {
    return { category: 'noSuchOid', message: 'OID 不存在：设备不支持该对象（noSuchObject / noSuchInstance / endOfMibView）' }
  }
  if (/auth|authorization|community|团体名|认证失败|安全名/.test(low)) {
    return { category: 'auth', message: '团体名错误 / 认证失败：SNMP v1/v2c 团体名不被设备接受（或 v3 认证参数错误），请核对团体名' }
  }
  if (/ehostunreach|enetunreach|econnrefused|eai_again|enotfound|host unreachable|不可达|getaddrinfo|目标地址无效/.test(low)) {
    return { category: 'unreachable', message: '网络不可达：目标 IP 无法到达或域名解析失败，请检查地址与路由' }
  }
  if (/timeout|timed.?out|requesttimedout|超时|etimedout/.test(low)) {
    return { category: 'timeout', message: 'SNMP 超时：目标未在超时时间内响应，请检查设备 SNMP 服务、UDP 161 连通性与团体名（v1/v2c 团体名错误常表现为超时，无法可靠区分，建议用不同团体名对比试读）' }
  }
  return { category: 'other', message: 'SNMP 查询失败：' + msg }
}

// ====================== 候选试读 ======================
function readCandidate(session, cand) {
  if (cand.read === 'walk') return subtreeAsync(session, cand.oid, 20)
  return getAsync(session, [cand.oid]).then((vbs) => vbs.filter((vb) => !snmp.isVarbindError(vb)))
}

/** 每个候选独立会话 / 独立超时 / 独立失败标记，绝不阻塞其它项。 */
async function tryCandidate(cfg, cand, timeout) {
  try {
    return await withSession(cfg, async (session) => {
      const vbs = await withTimeout(readCandidate(session, cand), timeout, cand.oid)
      if (!vbs.length) throw new Error('OID 不存在或无数据')
      return { ok: true, count: vbs.length, sample: toJS(vbs[0]) }
    })
  } catch (e) {
    const c = classifyError(e)
    return { ok: false, category: c.category, error: c.message }
  }
}

// ====================== 对外 API ======================
/**
 * 首采自适应能力探测。
 * @param {object} device 设备对象（至少含 ip；可含 credentials / monitor_config）
 * @param {object} [opts] { host, ip, community, version, port, timeout, retries, perOidTimeout }
 * @returns {Promise<{ok:boolean, pen:number|null, vendor:string, type:string, confidence:string,
 *   sysInfoOk:boolean, sysDescr:string|null, sysObjectID:string|null, sysUpTime:number|null,
 *   mapping:object, unsupported:string[], results:object[], identifyNote:string}>}
 *   mapping 形状：{ cpu:{oid,scale,source,...}, mem:{...}, temp:{...}, ports:{...} }
 */
async function probe(device, opts = {}) {
  const out = {
    ok: false,
    pen: null,
    vendor: '其他设备',
    type: 'unknown',
    confidence: 'low',
    sysInfoOk: false,
    sysDescr: null,
    sysObjectID: null,
    sysUpTime: null,
    mapping: { cpu: null, mem: null, temp: null, ports: null },
    unsupported: [],
    results: [],
    identifyNote: ''
  }

  if (!snmp) {
    out.results.push({ phase: 'init', ok: false, category: 'other', error: 'SNMP 模块未安装（net-snmp）' })
    return out
  }

  let cfg
  try {
    cfg = snmpOptions(device, opts)
  } catch (e) {
    out.results.push({ phase: 'init', ok: false, category: 'other', error: '连接参数解析失败：' + (e.message || e) })
    return out
  }

  // ① 读 sysDescr / sysObjectID / sysUpTime（一次会话）
  let sysInfo = null
  try {
    sysInfo = await withSession(cfg, async (session) => {
      const vbs = await withTimeout(
        getAsync(session, [STANDARD_OIDS.sysDescr, STANDARD_OIDS.sysObjectID, STANDARD_OIDS.sysUpTime]),
        cfg.perOidTimeout, 'sys-info'
      )
      const pick = (i) => (vbs[i] && !snmp.isVarbindError(vbs[i])) ? vbs[i] : null
      return {
        sysDescr: toStr(pick(0)),
        sysObjectID: toStr(pick(1)),
        sysUpTime: toNum(pick(2))
      }
    })
    out.sysInfoOk = true
    out.sysDescr = sysInfo.sysDescr
    out.sysObjectID = sysInfo.sysObjectID
    out.sysUpTime = sysInfo.sysUpTime
    out.results.push({ phase: 'sys-info', ok: true, ...sysInfo })
  } catch (e) {
    const c = classifyError(e)
    out.results.push({ phase: 'sys-info', ok: false, category: c.category, error: c.message })
  }

  // ② PEN 识别 → 厂商档案
  const ident = identify(sysInfo ? sysInfo.sysObjectID : null, sysInfo ? sysInfo.sysDescr : null)
  out.pen = ident.pen
  out.vendor = ident.vendor
  out.type = ident.type
  out.confidence = ident.confidence
  out.identifyNote = ident.note || ''
  const profile = getVendorProfile(ident.pen)

  // ③ 所有候选并发试读（每项独立会话 / 独立超时 / 独立失败标记）
  const jobs = []
  for (const metric of ['cpu', 'mem', 'temp']) {
    const cands = (profile[metric] && profile[metric].candidates) || []
    cands.forEach((cand, order) => jobs.push({ metric, order, cand }))
  }
  const reads = await Promise.all(jobs.map(async (job) => ({
    ...job,
    ...(await tryCandidate(cfg, job.cand, cfg.perOidTimeout))
  })))

  for (const metric of ['cpu', 'mem', 'temp']) {
    const list = reads.filter((r) => r.metric === metric).sort((a, b) => a.order - b.order)
    for (const r of list) {
      out.results.push({
        phase: 'probe', metric, oid: r.cand.oid, source: r.cand.source,
        verified: r.cand.verified, ok: r.ok,
        category: r.category || null, error: r.error || null,
        value: r.ok ? r.sample : null
      })
    }
    // 每个指标只取「首个成功项」固化；优先私有候选，失败自动回退公开标准轨
    const hit = list.find((r) => r.ok)
    if (hit) {
      out.mapping[metric] = {
        oid: hit.cand.oid,
        scale: hit.cand.scale == null ? 1 : hit.cand.scale,
        source: hit.cand.source,
        // 以下为供 snmpCollector 使用的额外字段
        kind: hit.cand.kind,
        read: hit.cand.read,
        usedOid: hit.cand.usedOid || null,
        freeOid: hit.cand.freeOid || null,
        verified: hit.cand.verified,
        note: hit.cand.note || null
      }
    } else {
      out.unsupported.push(metric)
    }
  }

  // 端口表统一走公开标准 IF-MIB（公开标准，无需试读固化）
  out.mapping.ports = {
    oid: STANDARD_OIDS.ifTable,
    scale: 1,
    source: STANDARD_PORTS.source,
    verified: true,
    note: STANDARD_PORTS.note,
    columns: STANDARD_PORTS.columns
  }

  // ok：至少有一次 SNMP 读取成功（sys-info 或任一指标固化）
  out.ok = out.sysInfoOk || ['cpu', 'mem', 'temp'].some((m) => out.mapping[m] != null)
  return out
}

/**
 * UI「oid-probe」手动试读诊断：读单个 OID，错误信息区分四类并给中文提示。
 * @param {object} device
 * @param {string} oid 点分数字 OID
 * @param {object} [opts]
 * @returns {Promise<{ok:boolean, value:*, type:string|null, error:string|null, category:string}>}
 */
async function probeSingleOid(device, oid, opts = {}) {
  const base = { ok: false, value: null, type: null, error: null, category: 'other' }
  if (!snmp) return { ...base, error: 'SNMP 模块未安装（net-snmp）' }
  if (typeof oid !== 'string' || !/^\.?\d+(\.\d+)+$/.test(oid.trim())) {
    return { ...base, error: 'OID 格式无效：应为点分数字串，如 1.3.6.1.2.1.1.1.0' }
  }

  let cfg
  try {
    cfg = snmpOptions(device, opts)
  } catch (e) {
    return { ...base, error: '连接参数解析失败：' + (e.message || e) }
  }
  const timeout = Number(opts.perOidTimeout || opts.timeout || cfg.perOidTimeout)

  try {
    return await withSession(cfg, async (session) => {
      const vbs = await withTimeout(getAsync(session, [oid.trim()]), timeout, oid)
      const vb = vbs[0]
      if (!vb) throw new Error('OID 不存在或无数据')
      if (snmp.isVarbindError(vb)) {
        return {
          ok: false, value: null, type: typeName(vb), category: 'noSuchOid',
          error: 'OID 不存在：设备不支持该对象（noSuchObject / noSuchInstance / endOfMibView）'
        }
      }
      return { ok: true, value: toJS(vb), type: typeName(vb), error: null, category: 'ok' }
    })
  } catch (e) {
    const c = classifyError(e)
    return { ...base, error: c.message, category: c.category }
  }
}

module.exports = {
  probe,
  probeSingleOid,
  // 辅助导出（供同目录 snmpCollector 复用会话基础设施，避免重复实现）
  snmpOptions,
  withSession,
  getAsync,
  subtreeAsync,
  withTimeout,
  classifyError,
  toStr,
  toNum,
  toJS,
  typeName
}
