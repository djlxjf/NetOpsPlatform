/**
 * 保留 / 降采样任务
 * ------------------------------------------------------------
 * runRetention(): 遍历所有设备调用 metricDAO.aggregateRollups(deviceId)，
 * 再统一调用一次 metricDAO.retentionCleanup()，返回汇总结果。
 * startTimer/stopTimer: 低频定时（默认 1 小时），定时器句柄可被清理、且 unref 不阻塞退出。
 * 单设备聚合失败不中断整轮。
 */
'use strict'

const defaultDeviceDAO = require('../database/deviceDAO')
const defaultMetricDAO = require('../database/metricDAO')

let _timer = null

function runRetention(deps = {}) {
  const deviceDAO = deps.deviceDAO || defaultDeviceDAO
  const metricDAO = deps.metricDAO || defaultMetricDAO
  const ts = metricDAO.localNow()

  let devices = []
  try {
    devices = deviceDAO.findAll() || []
  } catch (e) {
    return { ts, devices: 0, aggregated: 0, errors: [String(e && e.message || e)], cleanup: null }
  }

  let aggregated = 0
  const errors = []
  for (const d of devices) {
    try {
      metricDAO.aggregateRollups(d.id)
      aggregated += 1
    } catch (e) {
      errors.push(`${d.id}: ${String(e && e.message || e)}`)
    }
  }

  let cleanup = null
  try {
    cleanup = metricDAO.retentionCleanup()
  } catch (e) {
    errors.push(`cleanup: ${String(e && e.message || e)}`)
  }
  return { ts, devices: devices.length, aggregated, errors, cleanup }
}

function startTimer(intervalMs, deps) {
  stopTimer()
  const ms = (Number.isFinite(intervalMs) && intervalMs > 0) ? intervalMs : 3600000
  _timer = setInterval(() => {
    try { runRetention(deps || {}) } catch (e) { /* 定时器内不抛，避免进程崩溃 */ }
  }, ms)
  if (typeof _timer.unref === 'function') _timer.unref()
  return _timer
}

function stopTimer() {
  if (_timer) {
    clearInterval(_timer)
    _timer = null
  }
}

module.exports = { runRetention, startTimer, stopTimer }
