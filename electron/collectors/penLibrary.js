'use strict'

/**
 * ==================== 私有企业号（PEN）识别库（P3） ====================
 *
 * 依据 sysObjectID（1.3.6.1.4.1.<PEN>....）中的私有企业号判定厂商 / 设备族。
 *
 * PEN 编号来源：整合方案明确指定（均为 IANA 公开分配的企业号，可直接采信）：
 *   Cisco 9、华为 2011、H3C 25506、Juniper 2636、锐捷 4881、中兴 3902、
 *   Linux / Net-SNMP UCD 8072 / 2021。
 *
 * 识别纪律（用户明确要求）：
 *   - 命中 PEN 表        => confidence:'high'，vendor 给出表中厂商。
 *   - 未知 PEN           => 一律 vendor:'其他设备'、confidence:'low'，不强行猜测；
 *                           sysDescr 关键词仅作为 hint（参考提示）放在附注里，不覆盖主结论。
 *   - 无法解析 PEN       => 允许用 sysDescr 关键词做低置信度推断 vendor，但必须
 *                           confidence:'low' 且 via/note 明确标注「基于 sysDescr 关键词的低置信度推断」。
 *   - model 一律为从 sysDescr 提取的片段，低置信度；无法提取则为 null，不编造型号。
 *
 * 本文件为纯函数，不发起任何网络请求、不访问数据库。
 */

// ====================== PEN → 厂商 / 设备族 ======================
// 来源：整合方案指定（IANA 公开企业号）。server:true 表示 Linux/服务器类，走标准 HOST-RESOURCES 轨。
const PEN_TABLE = {
  9: { vendor: 'Cisco', type: 'network', family: '交换机/路由器' },
  2011: { vendor: '华为', type: 'network', family: '交换机/路由器' },
  25506: { vendor: 'H3C', type: 'network', family: '交换机/路由器' },
  2636: { vendor: 'Juniper', type: 'network', family: '路由器/交换机/防火墙' },
  4881: { vendor: '锐捷', type: 'network', family: '交换机/路由器' },
  3902: { vendor: '中兴', type: 'network', family: '交换机/路由器' },
  // Linux / Net-SNMP UCD 特征：sysObjectID 常见 1.3.6.1.4.1.8072.3.2.10 或 1.3.6.1.4.1.2021.x
  8072: { vendor: 'Linux/Net-SNMP', type: 'server', family: '服务器/主机' },
  2021: { vendor: 'Linux/UCD-SNMP', type: 'server', family: '服务器/主机' }
}

// ====================== sysDescr 低置信度关键词 ======================
// 仅用于「PEN 无法解析」时的推断，或作为未知 PEN 的参考 hint；命中也一律 confidence:'low'。
const SYS_DESCR_HINTS = [
  { re: /\bcisco\b|\bios\b|ios-xe|nx-os/i, vendor: 'Cisco', type: 'network' },
  { re: /\bhuawei\b|\bvrp\b/i, vendor: '华为', type: 'network' },
  { re: /\bh3c\b|comware/i, vendor: 'H3C', type: 'network' },
  { re: /\bjuniper\b|\bjunos\b/i, vendor: 'Juniper', type: 'network' },
  { re: /\bruijie\b/i, vendor: '锐捷', type: 'network' },
  { re: /\bzte\b/i, vendor: '中兴', type: 'network' },
  { re: /\blinux\b|net-snmp|ucd-snmp/i, vendor: 'Linux/Net-SNMP', type: 'server' },
  { re: /\bwindows\b/i, vendor: 'Windows 主机', type: 'server' }
]

/**
 * 从 sysObjectID 中解析 PEN。
 * 兼容：点分 OID 字符串、带前导点、enterprises.<n> 文本形式、Buffer / 数组。
 * @param {*} value
 * @returns {number|null}
 */
function penFromSysObjectID(value) {
  if (value == null) return null
  let s
  if (Buffer.isBuffer(value)) s = value.toString('utf8')
  else if (Array.isArray(value)) s = value.join('.')
  else s = String(value)
  s = s.trim()
  if (!s) return null

  // 纯数字：调用方直接传入 PEN（如 UCD 特征、手动诊断）
  if (/^\d+$/.test(s)) return Number(s)

  const t = s.replace(/^\./, '')
  const prefixes = [
    '1.3.6.1.4.1.',
    'iso.3.6.1.4.1.',
    'SNMPv2-SMI::enterprises.',
    'snmpV2-SMI::enterprises.',
    'enterprises.'
  ]
  for (const p of prefixes) {
    if (t.startsWith(p)) {
      const m = t.slice(p.length).match(/^(\d+)/)
      if (m) return Number(m[1])
    }
  }
  // 兜底：任意位置的 .4.1.<PEN>
  const m = t.match(/(?:^|\.)4\.1\.(\d+)/)
  return m ? Number(m[1]) : null
}

/** 从 sysDescr 中提取型号片段（低置信度，仅作参考，不编造）。 */
function extractModel(sysDescr) {
  if (!sysDescr) return null
  const s = String(sysDescr)
  const m = s.match(/\b((?:C\d{3,4}|WS-C\d{3,4}|S\d{4}|CE\d{4}|AR\d{3,4}|NE\d{2}|SRX\d{3}|EX\d{4}|MX\d{3,4}|RG-S\d{4}|QFX\d{4}|PTX\d{4})[A-Z0-9-]*)\b/i)
  return m ? m[1] : null
}

function hintFromSysDescr(sysDescr) {
  if (!sysDescr) return null
  const s = String(sysDescr)
  for (const h of SYS_DESCR_HINTS) {
    if (h.re.test(s)) return h
  }
  return null
}

/**
 * 识别厂商 / 设备族。
 * @param {string|Buffer|Array} sysObjectID sysObjectID 原始值
 * @param {string} [sysDescr] sysDescr 文本（用于低置信度辅助）
 * @returns {{pen:number|null, vendor:string, type:string, model:string|null, confidence:'high'|'low', hint?:string, via?:string, note?:string}}
 */
function identify(sysObjectID, sysDescr) {
  const pen = penFromSysObjectID(sysObjectID)
  const hint = hintFromSysDescr(sysDescr)
  const model = extractModel(sysDescr)

  // ① 命中 PEN 表：高置信度结论
  if (pen != null && Object.prototype.hasOwnProperty.call(PEN_TABLE, String(pen))) {
    const row = PEN_TABLE[String(pen)]
    return {
      pen,
      vendor: row.vendor,
      type: row.type,
      model,
      confidence: 'high',
      via: 'pen',
      note: 'PEN 命中识别库（整合方案指定 / IANA 公开企业号）；model 为 sysDescr 片段，低置信度'
    }
  }

  // ② 解析出了 PEN，但不在表中：严格返回「其他设备 / low」，关键词仅作 hint，不覆盖结论
  if (pen != null) {
    return {
      pen,
      vendor: '其他设备',
      type: hint ? hint.type : 'unknown',
      model,
      confidence: 'low',
      hint: hint ? hint.vendor : null, // 仅参考提示，不是结论
      via: 'unknown-pen',
      note: '未知 PEN：不强行猜测厂商，统一返回「其他设备」；hint 仅为 sysDescr 关键词的低置信度参考提示，建议实机实测'
    }
  }

  // ③ 完全无法解析 PEN：允许用 sysDescr 关键词低置信度推断，但必须标注
  if (hint) {
    return {
      pen: null,
      vendor: hint.vendor,
      type: hint.type,
      model,
      confidence: 'low',
      via: 'sysDescr-keyword',
      note: '基于 sysDescr 关键词的低置信度推断（未核实，建议实机实测）；sysObjectID 缺失或无法解析 PEN'
    }
  }

  return {
    pen: null,
    vendor: '其他设备',
    type: 'unknown',
    model,
    confidence: 'low',
    via: 'none',
    note: '无有效 PEN 且 sysDescr 无匹配关键词：不猜测厂商'
  }
}

module.exports = {
  identify,
  // 辅助导出（供 capabilityProbe / UI 诊断使用）
  PEN_TABLE,
  SYS_DESCR_HINTS,
  penFromSysObjectID,
  extractModel
}
