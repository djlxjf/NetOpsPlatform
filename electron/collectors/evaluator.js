/**
 * 阈值评估器（纯判定，不写库、不发通知）
 * ------------------------------------------------------------
 * - 阈值取自 device.monitor_config（可能为空），带默认值。
 * - 连续 2 个周期超阈值才触发、连续 2 个周期回落才恢复（防抖）。
 * - 告警去重键 = device_id + metric_type；ruleId 统一 'metric:<metricType>'。
 * - 只输出 { status, alertActions }，由 index.js 统一执行落库/通知。
 * - 判定优先级：offline > critical > warning > online。
 */
'use strict'

const METRIC_TYPES = ['cpu', 'mem', 'temp', 'port', 'offline']

// 默认阈值（monitor_config 未提供时使用）
const DEFAULTS = {
  cpuWarning: 85,
  cpuCritical: 95,
  memWarning: 90,
  tempWarning: 70,
  tempCritical: 85,
  offlineRetries: 3,
  debounce: 2 // 连续 N 周期超阈值触发 / 回落恢复
}

function cfg(device) {
  const mc = (device && device.monitor_config) || {}
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0) ? Number(v) : d
  return {
    cpuWarning: num(mc.cpuWarning, DEFAULTS.cpuWarning),
    cpuCritical: num(mc.cpuCritical, DEFAULTS.cpuCritical),
    memWarning: num(mc.memWarning, DEFAULTS.memWarning),
    tempWarning: num(mc.tempWarning, DEFAULTS.tempWarning),
    tempCritical: num(mc.tempCritical, DEFAULTS.tempCritical),
    offlineRetries: num(mc.offlineRetries, DEFAULTS.offlineRetries),
    debounce: DEFAULTS.debounce
  }
}

function initDeviceState() {
  const s = {}
  for (const m of METRIC_TYPES) {
    s[m] = { over: 0, under: 0, activeLevel: null }
  }
  s.status = 'online'
  return s
}

function titleFor(metricType) {
  const map = {
    cpu: 'CPU 使用率过高',
    mem: '内存使用率过高',
    temp: '设备温度过高',
    port: '端口异常',
    offline: '设备离线'
  }
  return map[metricType] || '指标越限'
}

/**
 * 通用防抖：连续 debounce 周期超阈值触发 / 回落恢复。
 * 返回 action（create / escalate / resolve）或 null，并就地更新 ds[metricType]。
 */
function debounceMetric(ds, metricType, detectedLevel, valueText, c, device, id) {
  const st = ds[metricType]
  const ruleId = `metric:${metricType}`
  const name = (device && device.name) || id
  let action = null
  if (detectedLevel) {
    st.over += 1
    st.under = 0
    if (st.over >= c.debounce) {
      if (st.activeLevel == null) {
        action = {
          type: 'create', metricType, level: detectedLevel,
          title: titleFor(metricType),
          message: `${name} ${valueText}（连续 ${st.over} 周期超阈值）`,
          ruleId
        }
        st.activeLevel = detectedLevel
      } else if (st.activeLevel === 'warning' && detectedLevel === 'critical') {
        action = {
          type: 'escalate', metricType, level: 'critical',
          title: titleFor(metricType),
          message: `${name} ${valueText}（warning → critical 升级）`,
          ruleId
        }
        st.activeLevel = 'critical'
      }
      // 同级持续越限：不重复产生动作，由 index.js 对既有活跃告警 incrementCount
    }
  } else {
    st.under += 1
    st.over = 0
    if (st.under >= c.debounce && st.activeLevel != null) {
      action = {
        type: 'resolve', metricType, level: st.activeLevel,
        title: titleFor(metricType),
        message: `${name} 指标已恢复正常（连续 ${st.under} 周期）`,
        ruleId
      }
      st.activeLevel = null
    }
  }
  return action
}

const evaluator = {
  /**
   * @param {sample} sample
   * @param {object} device
   * @param {Map} state 跨轮防抖状态（由 index.js 持久持有）
   * @returns {{status:string, alertActions:Array}}
   */
  evaluate(sample, device, state) {
    const s = sample || {}
    const id = s.deviceId || (device && device.id) || 'unknown'
    const ds = state.get(id) || initDeviceState()
    const c = cfg(device)
    const name = (device && device.name) || id
    const alertActions = []

    // ---- offline：优先级最高，用 offlineRetries 防抖，在线恢复需连续 debounce 周期 ----
    const isOffline = s.online === 0
    const off = ds.offline
    if (isOffline) {
      off.over += 1
      off.under = 0
      if (off.over >= c.offlineRetries && off.activeLevel == null) {
        alertActions.push({
          type: 'create', metricType: 'offline', level: 'critical',
          title: titleFor('offline'),
          message: `${name} 连续 ${off.over} 周期探测失败，判定离线`,
          ruleId: 'metric:offline'
        })
        off.activeLevel = 'critical'
      }
    } else {
      off.under += 1
      off.over = 0
      if (off.under >= c.debounce && off.activeLevel != null) {
        alertActions.push({
          type: 'resolve', metricType: 'offline', level: 'critical',
          title: titleFor('offline'),
          message: `${name} 已恢复在线`,
          ruleId: 'metric:offline'
        })
        off.activeLevel = null
      }
    }

    // ---- 资源指标：cpu / mem / temp（离线时视为回落，不误报） ----
    const cpuLevel = (isOffline || s.cpuPct == null) ? null
      : (s.cpuPct >= c.cpuCritical ? 'critical' : (s.cpuPct >= c.cpuWarning ? 'warning' : null))
    const memLevel = (isOffline || s.memPct == null) ? null
      : (s.memPct >= c.memWarning ? 'warning' : null)
    const tempLevel = (isOffline || s.tempC == null) ? null
      : (s.tempC >= c.tempCritical ? 'critical' : (s.tempC >= c.tempWarning ? 'warning' : null))

    const cpuAct = debounceMetric(ds, 'cpu', cpuLevel, `CPU ${s.cpuPct}%`, c, device, id)
    const memAct = debounceMetric(ds, 'mem', memLevel, `内存 ${s.memPct}%`, c, device, id)
    const tempAct = debounceMetric(ds, 'temp', tempLevel, `温度 ${s.tempC}℃`, c, device, id)
    if (cpuAct) alertActions.push(cpuAct)
    if (memAct) alertActions.push(memAct)
    if (tempAct) alertActions.push(tempAct)

    // ---- port：阈值未单独配置，采用「全部端口 down」保守判定（warning） ----
    let portIssue = false
    if (!isOffline && Array.isArray(s.ports) && s.ports.length > 0) {
      portIssue = s.ports.every(p => p && p.operStatus && String(p.operStatus).toLowerCase() !== 'up')
    }
    const portAct = debounceMetric(ds, 'port', portIssue ? 'warning' : null, '全部端口处于 down 状态', c, device, id)
    if (portAct) alertActions.push(portAct)

    // ---- 最终 status：offline > critical > warning > online ----
    let status
    if (isOffline) {
      status = 'offline'
    } else {
      const levels = ['cpu', 'mem', 'temp', 'port'].map(m => ds[m].activeLevel)
      if (levels.indexOf('critical') >= 0) status = 'critical'
      else if (levels.indexOf('warning') >= 0) status = 'warning'
      else status = 'online'
    }
    ds.status = status
    state.set(id, ds)
    return { status, alertActions }
  }
}

module.exports = evaluator
