'use strict'

/**
 * ==================== Syslog UDP 接收器（P7） ====================
 *
 * 单例（EventEmitter）：
 *   start(port = 514, opts) / stop() / status() / on('event', cb)
 *
 * - 用 Node 内置 dgram 监听 UDP；端口被占用/无权限时自动回退到高位端口
 *   （1514 → 2514 → ...），并通过 status().actualPort 与 'notice' 事件上报「请放行防火墙入站」。
 * - 解析 RFC3164 与 RFC5424，提取 facility / severity / message / ts。
 * - 按源 IP 用 deviceDAO.findByIP() 归一 device_id（找不到记为未知设备）。
 * - 调用 metricDAO.insertSyslogEvent() 落库并 emit 'event'。
 * - 落库/查库失败不阻塞事件上报（数据库未初始化时仍可用于本地自测与诊断）。
 *
 * 安全默认：host 默认 '127.0.0.1'（本地自测默认，不对外暴露端口）。
 *   生产需接收真实设备日志时，由主理人在 IPC 接线处显式传入
 *   start(514, { host: '0.0.0.0' }) 并配合防火墙入站放行；本模块自身不对任何真实 IP 发包。
 *
 * stop() 会 socket.close() 并解绑全部监听器，可干净退出（不留 UDP 句柄）。
 */

const dgram = require('dgram')
const { EventEmitter } = require('events')
const deviceDAO = require('../../database/deviceDAO')
const metricDAO = require('../../database/metricDAO')

const DEFAULT_FALLBACK_PORTS = [1514, 2514, 3514, 4514, 5514, 6514]

const MONTHS = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11
}

// ====================== 报文解析 ======================
/** RFC5424 / ISO8601 时间戳 → 本地时区 ISO-8601 无 Z（用 metricDAO.localISO）。 */
function isoFromTimestamp(s) {
  if (!s || s === '-') return metricDAO.localNow()
  const d = new Date(s)
  if (isNaN(d.getTime())) return metricDAO.localNow()
  return metricDAO.localISO(d)
}

/** RFC3164「Mmm dd hh:mm:ss」缺年份，按本机当前年份补齐为本地 ISO。 */
function isoFrom3164(mon, day, hh, mm, ss) {
  const mi = MONTHS[mon]
  if (mi == null) return metricDAO.localNow()
  const now = new Date()
  const d = new Date(now.getFullYear(), mi, Number(day), Number(hh), Number(mm), Number(ss), 0)
  if (isNaN(d.getTime())) return metricDAO.localNow()
  return metricDAO.localISO(d)
}

/** RFC5424：<PRI>VERSION TIMESTAMP HOSTNAME APP-NAME PROCID MSGID SD MSG */
function parseRFC5424(body) {
  const m = body.match(/^(\d{1,3})\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+([\s\S]*)$/)
  if (!m) return null
  const version = Number(m[1])
  if (!(version >= 1 && version <= 999)) return null

  let rest = m[7] // STRUCTURED-DATA [SP MSG]
  let message = rest
  if (rest.startsWith('[')) {
    // 尽力剥离 SD（可能含空格与多个 SD 元素），只做括号配平
    let depth = 0
    let end = -1
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '[') depth++
      else if (rest[i] === ']') {
        depth--
        if (depth === 0) { end = i; break }
      }
    }
    message = end >= 0 ? rest.slice(end + 1).replace(/^\s+/, '') : ''
  } else if (rest.startsWith('-')) {
    message = rest.slice(1).replace(/^\s+/, '')
  }
  // RFC5424 MSG 可带 UTF-8 BOM
  if (message.startsWith('\uFEFF')) message = message.slice(1)

  return {
    ts: isoFromTimestamp(m[2]),
    hostname: m[3] === '-' ? null : m[3],
    appName: m[4] === '-' ? null : m[4],
    message,
    format: 'RFC5424'
  }
}

/** RFC3164：<PRI>Mmm dd hh:mm:ss HOSTNAME TAG[pid]: MSG（含 ISO 时间戳变体）。 */
function parseRFC3164(body) {
  const m = body.match(/^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+([\s\S]*)$/)
  if (m) {
    const rest = m[6]
    const hm = rest.match(/^(\S+)\s+([\s\S]*)$/)
    return {
      ts: isoFrom3164(m[1], m[2], m[3], m[4], m[5]),
      hostname: hm ? hm[1] : null,
      appName: null,
      message: hm ? hm[2] : rest,
      format: 'RFC3164'
    }
  }
  // 变体：PRI 后直接是 ISO 时间戳
  const iso = body.match(/^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)\s+([\s\S]*)$/)
  if (iso) {
    const hm = iso[2].match(/^(\S+)\s+([\s\S]*)$/)
    return {
      ts: isoFromTimestamp(iso[1]),
      hostname: hm ? hm[1] : null,
      appName: null,
      message: hm ? hm[2] : iso[2],
      format: 'RFC3164-ISO'
    }
  }
  return null
}

/**
 * 解析一条 syslog 报文。
 * @returns {{facility:number|null, severity:number|null, message:string, ts:string,
 *            format:string, hostname:string|null, appName:string|null, raw:string}}
 */
function parseSyslog(buf) {
  const raw = buf.toString('utf8').replace(/\0/g, '').replace(/\r?\n+$/, '')
  let facility = null
  let severity = null
  let body = raw

  // PRI = facility * 8 + severity
  const pri = body.match(/^<(\d{1,3})>([\s\S]*)$/)
  if (pri) {
    const p = parseInt(pri[1], 10)
    if (Number.isFinite(p)) {
      facility = Math.floor(p / 8)
      severity = p % 8
    }
    body = pri[2]
  }

  let parsed = null
  if (/^\d{1,3}\s/.test(body)) parsed = parseRFC5424(body)
  if (!parsed) parsed = parseRFC3164(body)

  if (parsed) {
    return {
      facility, severity,
      message: parsed.message,
      ts: parsed.ts,
      format: parsed.format,
      hostname: parsed.hostname,
      appName: parsed.appName,
      raw
    }
  }
  // 无标准时间戳的裸报文：整条作为 message
  return {
    facility, severity,
    message: body || raw,
    ts: metricDAO.localNow(),
    format: 'raw',
    hostname: null,
    appName: null,
    raw
  }
}

// ====================== 接收器 ======================
class SyslogReceiver extends EventEmitter {
  constructor() {
    super()
    this._socket = null
    this._host = '127.0.0.1'
    this._requestedPort = null
    this._actualPort = null
    this._lastActualPort = null
    this._fallback = false
    this._received = 0
    this._lastError = null
  }

  /** 尝试绑定单个端口；成功返回 socket，失败关闭并返回错误（不留句柄）。 */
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
      try {
        sock.bind(port, host)
      } catch (e) {
        onError(e)
      }
    })
  }

  /**
   * 启动监听。端口被占用（EADDRINUSE）或无权限（EACCES，514 为特权端口）时自动回退高位端口。
   * @param {number} [port=514]
   * @param {object} [opts] { host='127.0.0.1', fallbackPorts?:number[] }
   */
  async start(port = 514, opts = {}) {
    if (this._socket) await this.stop()
    const host = opts.host || '127.0.0.1'
    const requested = Number(port) > 0 ? Math.trunc(Number(port)) : 514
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

        // 运行期错误监听（防止未处理 error 事件导致进程崩溃）
        sock.on('error', (e) => {
          this._lastError = e.message
          this.emit('notice', { type: 'error', message: 'syslog socket 错误：' + e.message })
        })
        sock.on('message', (buf, rinfo) => this._onMessage(buf, rinfo))

        this.emit('listening', {
          requestedPort: requested, actualPort: p, host, fallback: this._fallback
        })
        this.emit('notice', {
          type: 'firewall',
          message: `请放行防火墙入站 UDP ${p}（syslog 接收端口${this._fallback ? '，已自动回退到高位端口' : ''}）`
        })
        return { ok: true, requestedPort: requested, actualPort: p, host, fallback: this._fallback }
      }
      lastErr = r.error
    }

    this._lastError = lastErr ? lastErr.message : '所有候选端口均不可用'
    return { ok: false, error: 'syslog 监听失败：' + this._lastError }
  }

  _onMessage(buf, rinfo) {
    this._received++
    let parsed
    try {
      parsed = parseSyslog(buf)
    } catch (e) {
      return
    }
    const sourceIp = (rinfo && rinfo.address) || null

    // 按源 IP 归一 device_id；数据库未就绪时容错，记为未知设备
    let deviceId = null
    let deviceName = null
    let dbError = null
    try {
      const dev = sourceIp ? deviceDAO.findByIP(sourceIp) : null
      if (dev) {
        deviceId = dev.id
        deviceName = dev.name
      }
    } catch (e) {
      dbError = 'deviceDAO.findByIP 失败：' + e.message
    }

    const ev = {
      ts: parsed.ts,
      received_at: metricDAO.localNow(),
      source_ip: sourceIp,
      device_id: deviceId,
      facility: parsed.facility,
      severity: parsed.severity,
      message: parsed.message
    }
    try {
      metricDAO.insertSyslogEvent(ev)
    } catch (e) {
      dbError = (dbError ? dbError + '; ' : '') + 'metricDAO.insertSyslogEvent 失败：' + e.message
    }

    // 无论落库是否成功都 emit（DB 未初始化时仍可用于本地诊断 / 自测）
    this.emit('event', {
      ...ev,
      device_name: deviceName,
      unknown_device: !deviceId,
      hostname: parsed.hostname,
      app_name: parsed.appName,
      format: parsed.format,
      raw: parsed.raw,
      db_error: dbError || null
    })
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
      received: this._received,
      lastError: this._lastError
    }
  }

  /** 干净停止：socket.close + 解绑全部监听器，不留 UDP 句柄。 */
  stop() {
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
        // 兜底：close 回调未触发时不挂起；unref 保证不阻塞进程退出
        setTimeout(finish, 1000).unref()
      } catch (e) {
        finish()
      }
    })
  }
}

module.exports = new SyslogReceiver()
// 额外导出纯解析函数，便于单测 / 诊断面板复用
module.exports.parseSyslog = parseSyslog
