/**
 * 设备数据访问对象 (Device DAO)
 * 封装设备相关的数据库操作
 */

const dbManager = require('./db')

// B7：设备凭据落库加密
//  - 主路径：Electron safeStorage 的 OS 级密钥链（密文前缀 'enc:'）。
//  - 降级路径（safeStorage 不可用，如部分 Linux / 无密钥链环境）：
//    不再以明文 JSON 落库，改用应用级派生密钥（PBKDF2 -> AES-256-CBC）加密，
//    密文前缀 'dk:' 并携带 IV 与 encrypted 标记，读取端对称解密。
//  - 历史明文 JSON 与 'enc:' 密文均保持读取兼容（decCred 自动识别）。
//  - 注：与 main.js 的 credentials 处理保持一致，res?.fallback 兼容路径保留，
//    但降级时不再落明文，改为派生密钥加密（encrypted:true）。
const crypto = require('crypto')

let _safeStorage = null
try { _safeStorage = require('electron').safeStorage } catch (e) { _safeStorage = null }

// 应用级派生密钥（降级加密用，不依赖 OS 密钥链）。
// 默认仍保留原静态值以维持历史 dk: 密文可读，但优先采用环境变量注入的密钥，
// 避免所有安装共用同一硬编码密钥（可由 NETOPS_DERIVED_PASSPHRASE/SALT 覆盖）。
const DERIVED_PASSPHRASE = process.env.NETOPS_DERIVED_PASSPHRASE || 'NetOpsPlatform-derived-key-v1'
const DERIVED_SALT = process.env.NETOPS_DERIVED_SALT || 'netops-static-salt-v1'
let _derivedKey = null
// 安全提示：未通过环境变量注入密钥时，所有安装共用同一硬编码派生密钥（c4#2）。
// 注意：不可直接改为随机盐/强制 env —— 既存 dk: 密文正是用该静态盐加密，改默认值将导致历史凭据无法解密（数据丢失）。
// 故此处仅告警，推荐生产环境设置 NETOPS_DERIVED_PASSPHRASE / NETOPS_DERIVED_SALT。
if (!process.env.NETOPS_DERIVED_PASSPHRASE || !process.env.NETOPS_DERIVED_SALT) {
  console.warn(
    '[deviceDAO] 未设置 NETOPS_DERIVED_PASSPHRASE / NETOPS_DERIVED_SALT，' +
    '降级加密使用硬编码默认密钥，所有安装共用同一密钥，存在凭据被离线破解风险。' +
    '请在部署环境注入上述环境变量以提升安全性。'
  )
}
function getDerivedKey() {
  if (_derivedKey) return _derivedKey
  _derivedKey = crypto.pbkdf2Sync(DERIVED_PASSPHRASE, DERIVED_SALT, 100000, 32, 'sha256')
  return _derivedKey
}

function encCred(obj) {
  if (obj == null) return null
  const plain = JSON.stringify(obj)
  // 主路径：safeStorage 可用
  if (_safeStorage && _safeStorage.isEncryptionAvailable()) {
    try {
      return 'enc:' + _safeStorage.encryptString(plain).toString('base64')
    } catch (e) { /* 落到降级加密 */ }
  }
  // 降级路径：派生密钥加密（绝不再存明文 password 等敏感字段）
  try {
    const key = getDerivedKey()
    const iv = crypto.randomBytes(16)
    const cipher = crypto.createCipheriv('aes-256-cbc', key, iv)
    let enc = cipher.update(plain, 'utf8', 'base64')
    enc += cipher.final('base64')
    // 格式：dk:<ivBase64>:<cipherBase64>:1  （末位 1 = encrypted:true）
    return 'dk:' + iv.toString('base64') + ':' + enc + ':1'
  } catch (e) {
    // 极端兜底：加密失败时记录标记位而非明文，避免敏感凭据明文落库
    return 'dk:encfailed:1'
  }
}

function decCred(raw) {
  if (!raw) return null
  if (typeof raw === 'string' && raw.startsWith('enc:')) {
    try {
      if (_safeStorage && _safeStorage.isEncryptionAvailable()) {
        return JSON.parse(_safeStorage.decryptString(Buffer.from(raw.slice(4), 'base64')))
      }
    } catch (e) { /* safeStorage 不可用或解密失败 */ }
    // safeStorage 不可用：旧 enc: 密文无法解密（与历史行为一致，返回 null）
    return null
  }
  if (typeof raw === 'string' && raw.startsWith('dk:')) {
    try {
      const parts = raw.split(':')
      // 容错：极短/损坏的 dk 标记
      if (parts.length < 3 || parts[1] === 'encfailed') return null
      const iv = Buffer.from(parts[1], 'base64')
      const enc = parts[2]
      const key = getDerivedKey()
      const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv)
      let dec = decipher.update(enc, 'base64', 'utf8')
      dec += decipher.final('utf8')
      return JSON.parse(dec)
    } catch (e) { return null }
  }
  // 兼容历史明文 JSON（旧数据仍可读，建议后续在写入时统一重写为加密格式）
  try { return JSON.parse(raw) } catch (e) { return null }
}

// monitor_config 写入时经过 JSON.stringify，读取端需还原为对象，避免前端拿到字符串
function parseMonitorConfig(raw) {
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch (e) { return raw }
  }
  return raw
}

// monitor_config 内的敏感字段（SNMP 团体名 / v3 认证口令 / v3 加密口令）按 credentials
// 同等强度加密落库，避免明文保存设备接入凭据。其余配置项（阈值、轮询周期等）不加密。
const SENSITIVE_MONITOR_KEYS = ['community', 'v3AuthPass', 'v3PrivPass']

// 加密 monitor_config：仅对敏感字段且为「非空字符串」时加密；空值保持原样（不写 enc 占位）
function encryptMonitorConfig(obj) {
  if (!obj || typeof obj !== 'object') return obj
  const out = Array.isArray(obj) ? obj.slice() : Object.assign({}, obj)
  for (const k of SENSITIVE_MONITOR_KEYS) {
    const v = out[k]
    if (typeof v === 'string' && v.trim() !== '') out[k] = encCred(v)
  }
  return out
}

// 解密 monitor_config：把 enc:/dk: 密文还原为明文（与 credentials 解密保持一致），
// 前端以 type=password 呈现，不回显明文。
function decryptMonitorConfig(obj) {
  if (!obj || typeof obj !== 'object') return obj
  const out = Array.isArray(obj) ? obj.slice() : Object.assign({}, obj)
  for (const k of SENSITIVE_MONITOR_KEYS) {
    const v = out[k]
    if (typeof v === 'string' && (v.startsWith('enc:') || v.startsWith('dk:'))) {
      out[k] = decCred(v)
    }
  }
  return out
}

// 读取端统一入口：解析 + 敏感字段解密
function restoreMonitorConfig(raw) {
  const parsed = parseMonitorConfig(raw)
  return decryptMonitorConfig(parsed)
}

// devices 表可写列白名单（UPDATE 时仅接受白名单内的键，防止列标识符注入）
const DEVICE_COLUMNS = [
  'name', 'type', 'vendor', 'model', 'ip', 'mac', 'sn', 'status',
  'location', 'rack_id', 'rack_position', 'description', 'project_id', 'credentials', 'monitor_config',
  // P1：机柜 3D 位置绑定桥接列（资产态 → 数智机房可视化态）
  'dc_rack_id', 'dc_u_start', 'dc_u_size'
]

class DeviceDAO {
  constructor() {
    this.db = null
  }

  /**
   * 获取数据库实例
   */
  getDB() {
    if (!this.db) {
      this.db = dbManager.getDatabase()
    }
    return this.db
  }

  /**
   * 创建设备
   */
  create(device) {
    const db = this.getDB()
    const stmt = db.prepare(`
      INSERT INTO devices (
        id, name, type, vendor, model, ip, mac, sn,
        status, location, rack_id, rack_position, description, project_id, credentials,
        monitor_config
      ) VALUES (
        @id, @name, @type, @vendor, @model, @ip, @mac, @sn,
        @status, @location, @rack_id, @rack_position, @description, @project_id, @credentials,
        @monitor_config
      )
    `)

    const result = stmt.run({
      id: device.id,
      name: device.name,
      type: device.type,
      vendor: device.vendor || null,
      model: device.model || null,
      ip: device.ip || null,
      mac: device.mac || null,
      sn: device.sn || null,
      status: device.status || 'online',
      location: device.location || null,
      rack_id: device.rack_id || null,
      rack_position: device.rack_position || null,
      description: device.description || null,
      project_id: device.project_id || null,
      credentials: encCred(device.credentials),
      monitor_config: device.monitor_config ? (typeof device.monitor_config === 'string' ? device.monitor_config : JSON.stringify(encryptMonitorConfig(device.monitor_config))) : null
    })
    
    return this.findById(device.id)
  }

  /**
   * 更新设备
   */
  update(id, updates) {
    const db = this.getDB()
    
    const fields = []
    const params = {}
    
    Object.keys(updates).forEach(key => {
      if (!DEVICE_COLUMNS.includes(key)) return // 跳过非白名单列，防止列标识符注入
      if (key === 'credentials' && typeof updates[key] === 'object') {
        fields.push(`${key} = @${key}`)
        params[key] = encCred(updates[key])
      } else if (key === 'monitor_config') {
        fields.push(`${key} = @${key}`)
        const mc = updates[key]
        params[key] = (mc && typeof mc === 'object') ? JSON.stringify(encryptMonitorConfig(mc)) : mc
      } else {
        fields.push(`${key} = @${key}`)
        params[key] = updates[key]
      }
    })

    if (fields.length === 0) {
      // 无可写合法字段：仍回写 updated_at，保持与原行为一致，避免生成非法 SQL
      fields.push('updated_at = CURRENT_TIMESTAMP')
      params.id = id
      const stmt = db.prepare(`UPDATE devices SET ${fields.join(', ')} WHERE id = @id`)
      stmt.run(params)
      return this.findById(id)
    }

    fields.push('updated_at = CURRENT_TIMESTAMP')
    params.id = id

    const sql = `UPDATE devices SET ${fields.join(', ')} WHERE id = @id`
    const stmt = db.prepare(sql)

    stmt.run(params)
    return this.findById(id)
  }

  /**
   * 删除设备
   */
  delete(id) {
    const db = this.getDB()
    // 先获取设备信息
    const device = this.findById(id)
    // 再删除
    const stmt = db.prepare('DELETE FROM devices WHERE id = ?')
    stmt.run(id)
    // 返回被删除的设备
    return device
  }

  /**
   * 删除指定项目下的全部设备（多项目隔离级联清理：删除项目时调用）。
   * 仅删除带该项目 project_id 的设备；历史遗留 NULL 设备不在此范围内，避免误删共享数据。
   * @param {string} projectId - 项目 id（与 authStore.currentUser.username 一致）
   * @returns {number} 实际删除条数
   */
  deleteByProject(projectId) {
    const db = this.getDB()
    // 先删除该项目设备的指标/派生数据（均经 device_id 关联）：
    // device_metrics / port_stats / syslog_events / alerts / config_backups 等借 FK ON DELETE CASCADE 自动清理；
    // metric_rollups 与 flow_summary 仅有 device_id、无外键级联，须显式清理避免孤儿行。
    db.prepare('DELETE FROM device_metrics WHERE device_id IN (SELECT id FROM devices WHERE project_id = ?)').run(projectId)
    db.prepare('DELETE FROM metric_rollups WHERE device_id IN (SELECT id FROM devices WHERE project_id = ?)').run(projectId)
    db.prepare('DELETE FROM flow_summary WHERE device_id IN (SELECT id FROM devices WHERE project_id = ?)').run(projectId)
    // 最后删除设备本体
    const info = db.prepare('DELETE FROM devices WHERE project_id = ?').run(projectId)
    return info.changes || 0
  }

  /**
   * 根据 ID 查找设备
   */
  findById(id) {
    const db = this.getDB()
    const stmt = db.prepare('SELECT * FROM devices WHERE id = ?')
    const device = stmt.get(id)
    
    if (device) {
      device.credentials = decCred(device.credentials)
      device.monitor_config = restoreMonitorConfig(device.monitor_config)
    }
    
    return device
  }

  /**
   * 查找所有设备
   * @param {Object} filters - 过滤条件 { type, status, rack_id }
   * @param {number|null} limit  - 可选分页上限；缺省（null）保持原行为（无 LIMIT）
   * @param {number|null} offset - 可选分页偏移；仅当 limit 有效时可生效
   */
  findAll(filters = {}, limit = null, offset = null) {
    const db = this.getDB()
    
    let sql = 'SELECT * FROM devices WHERE 1=1'
    const params = {}
    
    if (filters.type) {
      sql += ' AND type = @type'
      params.type = filters.type
    }
    
    if (filters.status) {
      sql += ' AND status = @status'
      params.status = filters.status
    }
    
    if (filters.rack_id) {
      sql += ' AND rack_id = @rack_id'
      params.rack_id = filters.rack_id
    }

    // 多项目隔离：按项目过滤。历史遗留无 project_id（NULL）的设备视为全项目共享，
    // 仍保留显示，避免升级后既有设备“消失”；新增设备均带 project_id 被正确隔离。
    if (filters.project_id) {
      sql += ' AND (project_id = @project_id OR project_id IS NULL)'
      params.project_id = filters.project_id
    }

    sql += ' ORDER BY created_at DESC'
    
    // 可选分页：仅当显式传入正整数 limit 时附加 LIMIT/OFFSET（缺省行为不变）
    if (Number.isInteger(limit) && limit > 0) {
      sql += ' LIMIT @_limit'
      params._limit = limit
      if (Number.isInteger(offset) && offset >= 0) {
        sql += ' OFFSET @_offset'
        params._offset = offset
      }
    }
    
    const stmt = db.prepare(sql)
    const devices = stmt.all(params)
    
    // 解析 credentials（解密；旧明文自动兼容）与 monitor_config（还原对象）
    devices.forEach(device => {
      device.credentials = decCred(device.credentials)
      device.monitor_config = restoreMonitorConfig(device.monitor_config)
    })
    
    return devices
  }

  /**
   * 根据 IP 查找设备
   */
  findByIP(ip) {
    const db = this.getDB()
    const stmt = db.prepare('SELECT * FROM devices WHERE ip = ?')
    const device = stmt.get(ip)
    
    if (device) {
      device.credentials = decCred(device.credentials)
      device.monitor_config = restoreMonitorConfig(device.monitor_config)
    }
    
    return device
  }

  /**
   * 更新设备状态
   */
  updateStatus(id, status) {
    const db = this.getDB()
    const stmt = db.prepare(`
      UPDATE devices 
      SET status = @status, 
          last_seen = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = @id
    `)
    
    stmt.run({ id, status })
    return this.findById(id)
  }

  /**
   * 获取设备统计（单条聚合 SQL，减少多次 COUNT 往返）
   */
  getStats() {
    const db = this.getDB()
    const row = db.prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN status = 'online'  THEN 1 ELSE 0 END) as online,
        SUM(CASE WHEN status = 'offline' THEN 1 ELSE 0 END) as offline,
        SUM(CASE WHEN status = 'warning' THEN 1 ELSE 0 END) as warning
      FROM devices
    `).get()
    return {
      total: row.total || 0,
      online: row.online || 0,
      offline: row.offline || 0,
      warning: row.warning || 0
    }
  }

  /**
   * 批量更新设备状态
   */
  batchUpdateStatus(deviceIds, status) {
    const db = this.getDB()
    
    const transaction = db.transaction((ids) => {
      const stmt = db.prepare(`
        UPDATE devices 
        SET status = @status, 
            last_seen = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = @id
      `)
      
      for (const id of ids) {
        stmt.run({ id, status })
      }
    })
    
    transaction(deviceIds)
  }
}

module.exports = new DeviceDAO()
