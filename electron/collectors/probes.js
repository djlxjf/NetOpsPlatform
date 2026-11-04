/**
 * ICMP / TCP 探测能力
 * ------------------------------------------------------------
 * 仅实现探测能力，引擎不对任何真实设备地址发起调用。
 * ICMP 走系统 ping（child_process.execFile，参数以数组传递，绝不拼 shell），
 * 并对 IP 做严格 IPv4 正则校验以防命令注入；失败一律降级返回 {ok:false} 而非抛异常。
 * TCP 用 Node 内置 net.Socket，务必 destroy() 并解绑监听，避免句柄泄漏。
 */
'use strict'

const net = require('net')
const { execFile } = require('child_process')

// 严格 IPv4：每段 0-255，无前导多余位，杜绝主机名/注入字符
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/

function isIPv4(ip) {
  return typeof ip === 'string' && IPV4_RE.test(ip)
}

function ok(rttMs) {
  return { ok: true, rttMs, error: null }
}
function fail(err) {
  return { ok: false, rttMs: null, error: err ? String(err.message || err) : null }
}

/**
 * ICMP 探测（系统 ping）。返回 Promise<{ok,rttMs,error}>。
 * 非法 IP / 命令不存在 / 超时 / 目标不可达 均降级为 {ok:false}，不抛异常。
 */
function icmpProbe(ip, timeoutMs) {
  const t = (Number.isFinite(timeoutMs) && timeoutMs > 0) ? timeoutMs : 1000
  return new Promise((resolve) => {
    if (!isIPv4(ip)) { resolve(fail('非法 IPv4 地址')); return }
    // 按平台选参数；IP 作为独立参数数组元素传入，execFile 不经 shell，无注入面
    const args = process.platform === 'win32'
      ? ['-n', '1', '-w', String(Math.round(t))]
      : ['-c', '1', '-W', String(Math.max(1, Math.ceil(t / 1000)))]
    args.push(ip)
    const start = Date.now()
    execFile('ping', args, { timeout: t + 1500, windowsHide: true }, (err, stdout) => {
      if (err) { resolve(fail(err)); return }
      // 部分平台目标不可达时退出码仍为 0，结合回显文本兜底判定
      const out = String(stdout || '')
      if (/unreachable|timed out|100% packet loss|请求超时|无法访问目标|100% 丢失/i.test(out)) {
        resolve(fail('目标不可达'))
        return
      }
      resolve(ok(Date.now() - start))
    })
  })
}

/**
 * TCP 端口探测（net.Socket）。返回 Promise<{ok,rttMs,error}>。
 * settled 标志保证只 resolve 一次；完成时移除所有监听并 destroy 句柄。
 */
function tcpProbe(ip, port, timeoutMs) {
  const t = (Number.isFinite(timeoutMs) && timeoutMs > 0) ? timeoutMs : 1000
  return new Promise((resolve) => {
    if (!isIPv4(ip)) { resolve(fail('非法 IPv4 地址')); return }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      resolve(fail('非法端口')); return
    }
    const start = Date.now()
    let settled = false
    const socket = new net.Socket()
    const done = (result) => {
      if (settled) return
      settled = true
      try { socket.removeAllListeners() } catch (e) { /* ignore */ }
      try { socket.destroy() } catch (e) { /* ignore */ }
      resolve(result)
    }
    socket.setTimeout(t)
    socket.once('connect', () => done(ok(Date.now() - start)))
    socket.once('timeout', () => done(fail('连接超时')))
    socket.once('error', (e) => done(fail(e)))
    try {
      socket.connect(port, ip)
    } catch (e) {
      done(fail(e))
    }
  })
}

module.exports = { icmpProbe, tcpProbe, isIPv4 }
