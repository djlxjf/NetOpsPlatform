'use strict'

/**
 * ==================== NetFlow / sFlow 流量收集器（P7） ====================
 *
 * 单例（EventEmitter）：start(port = 9995, opts) / stop() / status() / getTopN(opts)
 *
 * 支持范围（如实声明，不假称完整支持）：
 *   - NetFlow v5：结构固定，**完整解析** header + 全部 flow records（RFC 3954）。
 *   - sFlow v5：仅**头部解析 + 尽力而为的样本计数**。未覆盖：
 *       * flow_sample / expanded_flow_sample 内部的 flow_record 数据
 *         （raw packet header、IPv4/IPv6 数据、extended 网关/路由/交换等记录格式）；
 *       * counter_sample / expanded_counter_sample 的计数器数据；
 *       * sFlow v2/v4 及 enterprise≠0 的私有样本。
 *     因此 sFlow 汇总行的 bytes 诚实置 0、packets 记为样本数，**不代表真实流量字节**。
 *   - NetFlow v9 / IPFIX(v10)：依赖动态模板，本收集器未实现模板管理，明确返回「暂不支持」，
 *     仅计数、保持接收不崩溃。
 *
 * 聚合：秒级明细**不落库**；按 5 分钟桶在内存聚合，桶切换/停止时调用
 *       metricDAO.insertFlowSummary(rows) 批量落库。TopN 走 metricDAO.getFlowTopN(opts)。
 *
 * 安全默认：host 默认 '127.0.0.1'（本地自测默认）。生产需接收真实设备流量时，
 *   由主理人显式传 start(9995, { host: '0.0.0.0' }) 并配合防火墙入站放行；
 *   本模块自身不对任何真实 IP 发包。
 */

const dgram = require('dgram')
const { EventEmitter } = require('events')
const metricDAO = require('../../database/metricDAO')
const deviceDAO = require('../../database/deviceDAO')

const DEFAULT_FALLBACK_PORTS = [19995, 29995, 39995, 49995]
const NF5_HEADER_SIZE = 24
const NF5_RECORD_SIZE = 48 // RFC 3954 固定 48 字节/条

const SFLOW_SAMPLE_TYPES = {
  1: 'flow_sample',
  2: 'counter_sample',
  3: 'expanded_flow_sample',
  4: 'expanded_counter_sample'
}

// 明确列出未覆盖项，供 status() 与报告使用（不假称完整支持）
const UNSUPPORTED_NOTES = [
  'NetFlow v9：动态模板未实现，暂不支持',
  'IPFIX(v10)：动态模板未实现，暂不支持',
  'sFlow flow_sample / expanded_flow_sample 内部 flow_record 数据未解析（raw packet header、IPv4/IPv6 数据、extended 记录等）',
  'sFlow counter_sample / expanded_counter_sample 计数器数据未解析',
  'sFlow v2/v4 及 enterprise≠0 私有样本未支持'
]

// ====================== 二进制辅助 ======================
function ipv4(buf, off) {
  if (off + 4 > buf.length) return null
  return `${buf[off]}.${buf[off + 1]}.${buf[off + 2]}.${buf[off + 3]}`
}

function ipv6(buf, off) {
  if (off + 16 > buf.length) return null
  const parts = []
  for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(off + i).toString(16))
  return parts.join(':')
}

// ====================== NetFlow v5 完整解析（RFC 3954） ======================
/**
 * Header(24B): version(2) count(2) SysUptime(4) UNIX_secs(4) UNIX_nsecs(4)
 *             flow_sequence(4) engine_type(1) engine_id(1) sampling_interval(2)
 * Record(48B): srcaddr(4) dstaddr(4) nexthop(4) input(2) output(2) dPkts(4)
 *             dOctets(4) First(4) Last(4) srcport(2) dstport(2) pad1(1)
 *             tcp_flags(1) prot(1) tos(1) src_as(2) dst_as(2) src_mask(1)
 *             dst_mask(1) pad2(2)
 */
function parseNetFlowV5(buf) {
  if (buf.length < NF5_HEADER_SIZE) {
    return { ok: false, error: 'NetFlow v5 报文过短', records: [] }
  }
  const version = buf.readUInt16BE(0)
  if (version !== 5) return { ok: false, error: '非 v5 报文', records: [] }
  const count = buf.readUInt16BE(2)
  const sysUptime = buf.readUInt32BE(4)
  const unixSecs = buf.readUInt32BE(8)
  const flowSequence = buf.readUInt32BE(16)

  const records = []
  for (let i = 0; i < count; i++) {
    const o = NF5_HEADER_SIZE + i * NF5_RECORD_SIZE
    if (o + NF5_RECORD_SIZE > buf.length) break // 报文截断：只取完整记录，不崩溃
    records.push({
      src_ip: ipv4(buf, o),
      dst_ip: ipv4(buf, o + 4),
      nexthop: ipv4(buf, o + 8),
      input: buf.readUInt16BE(o + 12),
      output: buf.readUInt16BE(o + 14),
      packets: buf.readUInt32BE(o + 16),
      bytes: buf.readUInt32BE(o + 20),
      first: buf.readUInt32BE(o + 24),
      last: buf.readUInt32BE(o + 28),
      src_port: buf.readUInt16BE(o + 32),
      dst_port: buf.readUInt16BE(o + 34),
      tcp_flags: buf[o + 37],
      protocol: buf[o + 38],
      tos: buf[o + 39]
    })
  }
  return {
    ok: true, version, count, sysUptime, unixSecs, flowSequence,
    declaredCount: count, parsedCount: records.length, records
  }
}

// ====================== sFlow v5 头部解析 + 尽力而为样本计数 ======================
/**
 * sFlow v5 datagram header:
 *   version(4)=5, agent_address_type(4), agent_address(4|16),
 *   sub_agent_id(4), sequence_number(4), sysuptime(4), num_samples(4),
 *   then samples: [ sample_type/data_format(4), sample_length(4), sample_data<> ]...
 *
 * 注意：sample_type 实为 data_format（enterprise<<12 | format）。此处仅识别
 *       enterprise=0 的 1..4 四种标准样本；enterprise≠0 记为 unknown，不解析其数据。
 */
function parseSFlowV5(buf) {
  const empty = { ok: false, version: 5, agentIp: null, numSamples: 0, parsedSamples: 0, typeCounts: {}, samples: [] }
  if (buf.length < 28) return { ...empty, error: 'sFlow 报文过短' }
  const version = buf.readUInt32BE(0)
  if (version !== 5) {
    return { ...empty, version, error: `暂不支持：sFlow v${version}（本实现仅解析 v5 头部）` }
  }

  const addrType = buf.readUInt32BE(4)
  let off = 8
  let agentIp = null
  if (addrType === 1) {
    agentIp = ipv4(buf, off)
    off += 4
  } else if (addrType === 2) {
    agentIp = ipv6(buf, off)
    off += 16
  } else {
    return { ...empty, error: `sFlow agent 地址类型 ${addrType} 未覆盖（仅 IPv4=1 / IPv6=2）` }
  }
  if (off + 16 > buf.length) return { ...empty, error: 'sFlow 头部不完整' }

  const subAgentId = buf.readUInt32BE(off)
  const sequenceNumber = buf.readUInt32BE(off + 4)
  const sysUpTime = buf.readUInt32BE(off + 8)
  const numSamples = buf.readUInt32BE(off + 12)
  off += 16

  const typeCounts = {}
  const samples = []
  let cursor = off
  for (let i = 0; i < numSamples; i++) {
    if (cursor + 8 > buf.length) break
    const sampleType = buf.readUInt32BE(cursor)
    const sampleLength = buf.readUInt32BE(cursor + 4)
    const typeName = SFLOW_SAMPLE_TYPES[sampleType] || `unknown(${sampleType})`
    typeCounts[typeName] = (typeCounts[typeName] || 0) + 1

    let flowRecords = 0
    // 尽力而为：flow_sample(1) / expanded_flow_sample(3) 头部第 9 个 4 字节字段
    // 为 flow_record_count；仅计数，不解析 record 数据内容。
    if (sampleType === 1 || sampleType === 3) {
      const base = cursor + 8
      const countOff = base + 8 * 4
      if (countOff + 4 <= buf.length) flowRecords = buf.readUInt32BE(countOff)
    }
    samples.push({ sampleType, typeName, sampleLength, flowRecords })

    const next = cursor + 8 + sampleLength
    if (sampleLength > buf.length || next > buf.length) break
    cursor = next
  }

  return {
    ok: true, version, agentIp, subAgentId, sequenceNumber, sysUpTime,
    numSamples, parsedSamples: samples.length, typeCounts, samples,
    note: '仅头部解析 + 样本计数；未解析 flow_record / counter_sample 数据内容，bytes 不代表真实流量'
  }
}

/** 报文分派：v16=5 为 NetFlow v5；u32=5 且 v16=0 为 sFlow v5。 */
function parseDatagram(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) {
    return { kind: 'unknown', supported: false, reason: '报文过短' }
  }
  const v16 = buf.readUInt16BE(0)
  const v32 = buf.readUInt32BE(0)
  if (v16 === 5) return { kind: 'netflow-v5', supported: true, ...parseNetFlowV5(buf) }
  if (v16 === 9) {
    return { kind: 'netflow-v9', supported: false, reason: '暂不支持：NetFlow v9 依赖动态模板，本收集器未实现模板管理' }
  }
  if (v16 === 10) {
    return { kind: 'ipfix', supported: false, reason: '暂不支持：IPFIX(v10) 依赖动态模板，本收集器未实现模板管理' }
  }
  if (v16 === 0 && v32 === 5) return { kind: 'sflow-v5', supported: true, ...parseSFlowV5(buf) }
  return { kind: 'unknown', supported: false, reason: `未知/不支持的报文（前 2 字节 version=${v16}）` }
}

// ====================== 收集器 ======================
class FlowCollector extends EventEmitter {
  constructor() {
    super()
    this._socket = null
    this._host = '127.0.0.1'
    this._requestedPort = null
    this._actualPort = null
    this._lastActualPort = null
    this._fallback = false
    this._lastError = null
    this._flushTimer = null
    this._buckets = new Map() // bucketStartISO -> Map<key, row>
    this._stats = {
      datagrams: 0, netflowV5: 0, sflow: 0, v9: 0, ipfix: 0,
      unknown: 0, records: 0, samples: 0, flushedRows: 0
    }
  }

  _bindOnce(port, host) {
    return new Promise((resolve) => {
      let sock
      try {
        sock = dgram.createSocket({ type: 'udp4', reuseAddr: false })
      } catch (e) {
        return resolve({ ok: false, error: e })
      }
      let settled = false
      const onError = (e) => {
        if (settled) return
        settled = true
        sock.removeAllListeners('error')
        sock.removeAllListeners('listening')
        try { sock.close() } catch (x) { /* 已关闭 */ }
        resolve({ ok: false, error: e })
      }
      const onListening = () => {
        if (settled) return
        settled = true
        sock.removeAllListeners('error')
        sock.removeAllListeners('listening')
        resolve({ ok: true, socket: sock })
      }
      sock.once('error', onError)
      sock.once('listening', onListening)
      try { sock.bind(port, host) } catch (e) { onError(e) }
    })
  }

  async start(port = 9995, opts = {}) {
    if (this._socket) await this.stop()
    const host = opts.host || '127.0.0.1'
    const requested = Number(port) > 0 ? Math.trunc(Number(port)) : 9995
    this._host = host
    this._requestedPort = requested
    const fallbacks = Array.isArray(opts.fallbackPorts) ? opts.fallbackPorts : DEFAULT_FALLBACK_PORTS
    const candidates = [requested].concat(fallbacks.filter((p) => p !== requested))

    let lastErr = null
    for (const p of candidates) {
      const r = await this._bindOnce(p, host)
      if (r.ok) {
        const sock = r.socket
        this._socket = sock
        this._actualPort = p
        this._lastActualPort = p
        this._fallback = p !== requested
        this._lastError = null

        sock.on('error', (e) => {
          this._lastError = e.message
          this.emit('notice', { type: 'error', message: 'flow socket 错误：' + e.message })
        })
        sock.on('message', (buf, rinfo) => this._onMessage(buf, rinfo))

        this._startFlushTimer()
        this.emit('listening', { requestedPort: requested, actualPort: p, host, fallback: this._fallback })
        this.emit('notice', {
          type: 'firewall',
          message: `请放行防火墙入站 UDP ${p}（NetFlow/sFlow 接收端口${this._fallback ? '，已自动回退高位端口' : ''}）`
        })
        return { ok: true, requestedPort: requested, actualPort: p, host, fallback: this._fallback }
      }
      lastErr = r.error
    }
    this._lastError = lastErr ? lastErr.message : '所有候选端口均不可用'
    return { ok: false, error: 'flow 监听失败：' + this._lastError }
  }

  _startFlushTimer() {
    if (this._flushTimer) return
    this._flushTimer = setInterval(() => {
      const nowBucket = metricDAO.bucketStart(metricDAO.localNow(), '5m')
      this._flushExpired(nowBucket)
    }, 30000)
    this._flushTimer.unref() // 不阻塞进程退出
  }

  _addRow(bucketStart, row) {
    let bucket = this._buckets.get(bucketStart)
    if (!bucket) {
      bucket = new Map()
      this._buckets.set(bucketStart, bucket)
    }
    const key = [
      row.device_id, row.src_ip, row.dst_ip,
      row.src_port, row.dst_port, row.protocol
    ].join('|')
    const cur = bucket.get(key)
    if (cur) {
      cur.bytes += row.bytes
      cur.packets += row.packets
    } else {
      bucket.set(key, { ...row })
    }
  }

  _onMessage(buf, rinfo) {
    this._stats.datagrams++
    const srcIp = (rinfo && rinfo.address) || null

    // 按源 IP 归一 device_id（容错：DB 未就绪记为 null）
    let deviceId = null
    try {
      const dev = srcIp ? deviceDAO.findByIP(srcIp) : null
      if (dev) deviceId = dev.id
    } catch (e) { /* 容错 */ }

    const parsed = parseDatagram(buf)
    const bucketStart = metricDAO.bucketStart(metricDAO.localNow(), '5m')

    switch (parsed.kind) {
      case 'netflow-v5': {
        this._stats.netflowV5++
        for (const r of parsed.records || []) {
          this._addRow(bucketStart, {
            bucket_start: bucketStart,
            device_id: deviceId,
            src_ip: r.src_ip,
            dst_ip: r.dst_ip,
            src_port: r.src_port,
            dst_port: r.dst_port,
            protocol: String(r.protocol),
            bytes: r.bytes,
            packets: r.packets
          })
          this._stats.records++
        }
        break
      }
      case 'sflow-v5': {
        this._stats.sflow++
        // 尽力而为：按 agent 记一条「样本计数」汇总行；bytes=0 因未解析 record 数据
        const packets = parsed.parsedSamples || 0
        this._addRow(bucketStart, {
          bucket_start: bucketStart,
          device_id: deviceId,
          src_ip: parsed.agentIp || srcIp || '?',
          dst_ip: null,
          src_port: null,
          dst_port: null,
          protocol: 'sFlow',
          bytes: 0,
          packets
        })
        this._stats.samples += packets
        break
      }
      case 'netflow-v9':
        this._stats.v9++
        break // 明确「暂不支持」，仅计数，不崩溃
      case 'ipfix':
        this._stats.ipfix++
        break
      default:
        this._stats.unknown++
        break
    }
    this._flushExpired(bucketStart)
  }

  _flushExpired(currentBucket) {
    for (const [b, rows] of Array.from(this._buckets)) {
      if (b !== currentBucket) this._flushBucket(b, rows)
    }
  }

  _flushBucket(bucketStart, rows) {
    const arr = Array.from(rows.values())
    this._buckets.delete(bucketStart)
    if (!arr.length) return
    try {
      const n = metricDAO.insertFlowSummary(arr)
      this._stats.flushedRows += n
    } catch (e) {
      this._lastError = 'metricDAO.insertFlowSummary 失败：' + e.message
      // 秒级明细本就不落库；写入失败时丢弃该桶并告警，避免内存无限堆积
      this.emit('notice', { type: 'error', message: this._lastError })
    }
  }

  /** 流量 TopN（按字节汇总），直接委托 metricDAO.getFlowTopN。 */
  getTopN(opts = {}) {
    try {
      return metricDAO.getFlowTopN(opts)
    } catch (e) {
      this._lastError = 'metricDAO.getFlowTopN 失败：' + e.message
      return []
    }
  }

  status() {
    return {
      running: !!this._socket,
      host: this._host,
      requestedPort: this._requestedPort,
      actualPort: this._socket ? this._actualPort : null,
      lastActualPort: this._lastActualPort,
      fallback: this._fallback,
      firewallHint: this._socket && this._actualPort
        ? `请放行防火墙入站 UDP ${this._actualPort}` : null,
      bufferedBuckets: this._buckets.size,
      stats: { ...this._stats },
      support: {
        'NetFlow v5': '完整解析（header + 全部 flow records）',
        sFlow: '仅头部解析 + 样本计数（bytes 不代表真实流量）',
        'NetFlow v9': '暂不支持（动态模板）',
        IPFIX: '暂不支持（动态模板）'
      },
      unsupported: UNSUPPORTED_NOTES.slice(),
      lastError: this._lastError
    }
  }

  /** 干净停止：flush 剩余桶 + clearInterval + socket.close + 解绑。 */
  stop() {
    if (this._flushTimer) {
      clearInterval(this._flushTimer)
      this._flushTimer = null
    }
    // 停止前把仍在内存中的桶全部落库
    for (const [b, rows] of Array.from(this._buckets)) this._flushBucket(b, rows)

    const sock = this._socket
    this._socket = null
    if (this._actualPort != null) this._lastActualPort = this._actualPort
    this._actualPort = null
    if (!sock) return Promise.resolve({ ok: true, wasRunning: false })

    sock.removeAllListeners('message')
    sock.removeAllListeners('error')
    sock.removeAllListeners('listening')
    return new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        this.emit('stopped', { lastActualPort: this._lastActualPort })
        resolve({ ok: true, wasRunning: true })
      }
      try {
        sock.close(finish)
        setTimeout(finish, 1000).unref()
      } catch (e) {
        finish()
      }
    })
  }
}

module.exports = new FlowCollector()
// 额外导出纯解析函数，便于单测 / 诊断复用
module.exports.parseDatagram = parseDatagram
module.exports.parseNetFlowV5 = parseNetFlowV5
module.exports.parseSFlowV5 = parseSFlowV5
module.exports.UNSUPPORTED_NOTES = UNSUPPORTED_NOTES
