'use strict'

/**
 * ==================== SSH 配置备份与版本 diff（P7） ====================
 *
 * 单例：backup(deviceId, opts?) / list(deviceId) / diffVersions(deviceId, v1, v2)
 *
 * - 凭据取自 deviceDAO.findById(deviceId).credentials（已由 DAO 解密成对象，
 *   可能含 username/password/privateKey 等字段）。**凭据绝不写入日志、绝不返回前端**。
 * - 只执行只读查看命令（show/display 类），不修改设备配置。
 * - 结果经 configBackupDAO.create() / findByDeviceId() / findVersionsForDiff() 存档与读取。
 * - diffVersions 用 diff 包生成统一差异文本（createTwoFilesPatch）。
 * - SSH 连接带总超时与 readyTimeout，所有出口一律 conn.end()（finally 语义）；
 *   无凭据 / 无设备 / 无管理 IP 时返回明确错误，不崩溃。
 *
 * 命令事实来源（用户要求「不编造精确值冒充事实」）：
 *   - 华为 / H3C / 思科 / 锐捷 4 个厂商的命令来自本项目源码
 *     src/data/cliCommandLibrary.js 的 SUGGEST_LIB（huawei/h3c/cisco/ruijie），**已确证**；
 *   - Juniper / 中兴 / 未知厂商的命令**未在项目源码中确证**，一律标注
 *     「建议实机实测，未核实」，仅作为兜底尝试，失败应通过 opts.command 手动指定。
 *   - 部分设备需先关闭分页（如 terminal length 0 / screen-length 0 temporary）才能取到完整
 *     配置；本实现未自动拼接（未核实），默认非交互 exec 通常不分页，必要时用 opts.preCommands。
 *
 * 说明：list() 返回的 content 是「设备配置备份全文」，不是 SSH 登录凭据；配置内容本身可能
 *   含设备侧口令等敏感信息，前端展示请按权限控制。backup() 的返回值只含元数据，不含全文/凭据。
 */

let Client = null
try { Client = require('ssh2').Client } catch (e) { Client = null }

let diffLib = null
try { diffLib = require('diff') } catch (e) { diffLib = null }

const deviceDAO = require('../../database/deviceDAO')
const configBackupDAO = require('../../database/configBackupDAO')

// ====================== 厂商 → 只读配置命令 ======================
const CONFIG_COMMANDS = {
  huawei: {
    command: 'display current-configuration',
    note: '来源：src/data/cliCommandLibrary.js SUGGEST_LIB.huawei（已确证）'
  },
  h3c: {
    command: 'display current-configuration',
    note: '来源：src/data/cliCommandLibrary.js SUGGEST_LIB.h3c（已确证）'
  },
  cisco: {
    command: 'show running-config',
    note: '来源：src/data/cliCommandLibrary.js SUGGEST_LIB.cisco（已确证）'
  },
  ruijie: {
    command: 'show running-config',
    note: '来源：src/data/cliCommandLibrary.js SUGGEST_LIB.ruijie（已确证）'
  },
  juniper: {
    command: 'show configuration | display set',
    note: '建议实机实测，未核实：本项目命令库未收录 Juniper，命令为业界常见写法'
  },
  zte: {
    command: 'show running-config',
    note: '建议实机实测，未核实：本项目命令库未收录中兴，命令为业界常见兜底写法'
  },
  generic: {
    command: 'show running-config',
    note: '建议实机实测，未核实：未知厂商采用通用命令兜底，建议通过 opts.command 指定'
  }
}

/** 厂商归一化（兼容中文名 / 英文名 / 大小写）。 */
function vendorKey(vendor, type) {
  const s = `${vendor || ''} ${type || ''}`.toLowerCase()
  if (/cisco|思科/.test(s)) return 'cisco'
  if (/huawei|华为/.test(s)) return 'huawei'
  if (/h3c|华三/.test(s)) return 'h3c'
  if (/ruijie|锐捷/.test(s)) return 'ruijie'
  if (/juniper|瞻博/.test(s)) return 'juniper'
  if (/zte|中兴/.test(s)) return 'zte'
  return 'generic'
}

// ====================== 凭据解析（宽容，不依赖固定 schema） ======================
function toPort(v, fallback) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 && n <= 65535 ? Math.trunc(n) : fallback
}

/**
 * 从已解密的 credentials / monitor_config 提取 SSH 连接信息。
 * 注意：本函数返回值只在主进程内使用，绝不外传；日志与返回值中都不含任何凭据字段。
 */
function resolveCredentials(device) {
  const c = (device.credentials && typeof device.credentials === 'object') ? device.credentials : {}
  const mc = (device.monitor_config && typeof device.monitor_config === 'object') ? device.monitor_config : {}
  const ssh = (c.ssh && typeof c.ssh === 'object') ? c.ssh : {}

  const username = c.username || c.user || c.sshUser || c.ssh_username || ssh.username || null
  const password = c.password || c.pass || c.sshPass || c.ssh_password || ssh.password || null
  const privateKey = c.privateKey || c.sshKey || c.key || c.private_key || ssh.privateKey || null
  const passphrase = c.passphrase || c.keyPassphrase || ssh.passphrase || null

  const host = mc.managementIp || device.ip || device.ipAddress || device.host || null
  const port = toPort(c.sshPort || c.port || ssh.port || device.sshPort || mc.watchPort, 22)

  return {
    host,
    port,
    username,
    password,
    privateKey,
    passphrase,
    hasAuth: !!(username && (password || privateKey))
  }
}

function genId() {
  try {
    return 'bak-' + require('crypto').randomUUID()
  } catch (e) {
    return 'bak-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10)
  }
}

// ====================== diff ======================
/** 生成统一差异文本（额外导出，供自测 / UI 复用，不依赖数据库）。 */
function buildDiff(oldText, newText, labelA = '旧版本', labelB = '新版本') {
  if (!diffLib) throw new Error('diff 模块未安装')
  const a = String(labelA)
  const b = String(labelB)
  return diffLib.createTwoFilesPatch(
    a, b,
    String(oldText == null ? '' : oldText),
    String(newText == null ? '' : newText),
    a, b,
    { context: 3 }
  )
}

// ====================== SSH 执行（超时 + finally 关闭） ======================
/**
 * 建立 ssh2 连接并执行单条只读命令，返回命令输出文本。
 * 所有出口（成功/失败/超时）都在 finish() 里 conn.end()，不留连接句柄。
 */
function execOverSsh(cfg, command, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!Client) return reject(new Error('ssh2 模块未安装'))
    const conn = new Client()
    let settled = false
    let timer = null
    let output = ''

    const finish = (err, text) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      // finally 语义：无论成功/失败/超时都关闭连接
      try { conn.end() } catch (e) { /* ignore */ }
      if (err) reject(err)
      else resolve(text)
    }

    timer = setTimeout(
      () => finish(new Error(`SSH 连接/命令执行超时（${timeoutMs}ms）`)),
      timeoutMs
    )
    if (timer.unref) timer.unref()

    conn.on('ready', () => {
      conn.exec(command, (err, stream) => {
        if (err) return finish(err)
        stream.on('close', (code) => {
          if (code !== 0) {
            return finish(new Error(`命令退出码 ${code}（设备可能不支持该命令，建议实机实测）`))
          }
          finish(null, output)
        })
        stream.on('data', (data) => { output += data.toString('utf8') })
        stream.stderr.on('data', (data) => { output += data.toString('utf8') })
      })
    })
    conn.on('error', (e) => finish(e))
    conn.on('timeout', () => finish(new Error('SSH 连接超时')))

    try {
      conn.connect({
        host: cfg.host,
        port: cfg.port,
        username: cfg.username,
        password: cfg.password || undefined,
        privateKey: cfg.privateKey || undefined,
        passphrase: cfg.passphrase || undefined,
        readyTimeout: Math.min(timeoutMs, 10000)
        // 注意：此处绝不打印/记录 connect 配置对象（含凭据）
      })
    } catch (e) {
      finish(e)
    }
  })
}

// ====================== 单例 ======================
class ConfigBackup {
  /**
   * 对单台设备执行一次 SSH 配置备份并存档。
   * @param {string} deviceId
   * @param {object} [opts] { command?, preCommands?:string[], timeout?, backupBy? }
   * @returns {Promise<{ok:boolean, ...}>} 不含凭据、不含配置全文
   */
  async backup(deviceId, opts = {}) {
    if (!deviceId) return { ok: false, error: '缺少 deviceId' }
    if (!Client) return { ok: false, error: 'ssh2 模块未安装，无法执行 SSH 配置备份' }

    let device
    try {
      device = deviceDAO.findById(deviceId)
    } catch (e) {
      return { ok: false, error: '读取设备失败：' + e.message }
    }
    if (!device) return { ok: false, error: '设备不存在：' + deviceId }

    const cfg = resolveCredentials(device)
    if (!cfg.host) return { ok: false, error: '设备缺少管理 IP，无法建立 SSH 连接' }
    if (!cfg.hasAuth) {
      return {
        ok: false,
        error: '设备未配置 SSH 登录凭据（需 username + password 或 privateKey），无法执行配置备份'
      }
    }

    const vk = vendorKey(device.vendor, device.type)
    const spec = CONFIG_COMMANDS[vk] || CONFIG_COMMANDS.generic
    let command = opts.command || spec.command
    if (Array.isArray(opts.preCommands) && opts.preCommands.length) {
      command = opts.preCommands.join('\n') + '\n' + command
    }
    const timeoutMs = Number(opts.timeout) > 0 ? Number(opts.timeout) : 15000

    let content
    try {
      content = await execOverSsh(cfg, command, timeoutMs)
    } catch (e) {
      // 错误消息不含凭据；仅含 host/命令等诊断信息
      return {
        ok: false,
        error: 'SSH 配置备份失败：' + e.message,
        vendor: vk,
        command: command,
        commandNote: spec.note
      }
    }
    if (!content || !content.trim()) {
      return {
        ok: false,
        error: '命令返回空内容（设备可能不支持该命令或需先关闭分页），建议实机实测后用 opts.command 指定',
        vendor: vk,
        command: command,
        commandNote: spec.note
      }
    }

    // 与上一版本生成 diff（可选，失败不影响存档）
    let diffText = null
    try {
      const latest = configBackupDAO.findLatest(deviceId)
      if (latest) {
        diffText = buildDiff(latest.content || '', content, `v${latest.version}`, 'new')
      }
    } catch (e) { /* diff 生成失败不阻塞存档 */ }

    let row
    try {
      row = configBackupDAO.create({
        id: genId(),
        device_id: deviceId,
        content,
        backup_by: opts.backupBy || 'ssh-auto',
        change_note: `SSH 自动备份 · ${vk} · ${command}`,
        diff: diffText
      })
    } catch (e) {
      return { ok: false, error: '配置存档失败：' + e.message }
    }

    return {
      ok: true,
      id: row.id,
      version: row.version,
      device_id: deviceId,
      vendor: vk,
      command: command,
      commandNote: spec.note,
      contentLength: content.length,
      diffGenerated: !!diffText
    }
  }

  /**
   * 列出设备的全部备份版本（含配置全文 content；由 DAO 按 version DESC 返回）。
   * 注意：content 是设备配置备份文本，不是 SSH 登录凭据。
   */
  list(deviceId) {
    try {
      const items = configBackupDAO.findByDeviceId(deviceId) || []
      return { ok: true, items, total: items.length }
    } catch (e) {
      return { ok: false, error: '读取备份列表失败：' + e.message, items: [], total: 0 }
    }
  }

  /** 用 diff 包生成两个版本之间的统一差异文本。 */
  diffVersions(deviceId, v1, v2) {
    const a = Number(v1)
    const b = Number(v2)
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      return { ok: false, error: '版本号无效：需传入两个数字版本号' }
    }
    let pair
    try {
      pair = configBackupDAO.findVersionsForDiff(deviceId, a, b)
    } catch (e) {
      return { ok: false, error: '读取版本失败：' + e.message }
    }
    if (!pair) {
      return {
        ok: false,
        error: `未找到设备 ${deviceId} 的版本 v${a} / v${b}（需两个不同且均存在的版本）`
      }
    }
    try {
      return {
        ok: true,
        device_id: deviceId,
        oldVersion: pair.oldVersion.version,
        newVersion: pair.newVersion.version,
        diff: buildDiff(
          pair.oldVersion.content,
          pair.newVersion.content,
          `v${pair.oldVersion.version}`,
          `v${pair.newVersion.version}`
        )
      }
    } catch (e) {
      return { ok: false, error: '生成差异失败：' + e.message }
    }
  }
}

module.exports = new ConfigBackup()
// 额外导出（供自测 / 诊断复用）
module.exports.buildDiff = buildDiff
module.exports.CONFIG_COMMANDS = CONFIG_COMMANDS
module.exports.vendorKey = vendorKey
