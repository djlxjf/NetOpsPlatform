/**
 * 机柜数据访问对象 (Cabinet DAO)
 */

const dbManager = require('./db')

// 允许通过 update() 动态更新的列白名单，杜绝渲染进程通过键名注入 SQL 列标识符
const CABINET_COLUMNS = new Set([
  'name', 'location', 'total_u', 'specs_width', 'specs_depth',
  'specs_height', 'status', 'description', 'project_id' // 多项目隔离：机柜归属的项目 id
])

class CabinetDAO {
  constructor() {
    this.db = null
  }

  getDB() {
    if (!this.db) {
      this.db = dbManager.getDatabase()
    }
    return this.db
  }

  create(cabinet) {
    const db = this.getDB()
    const stmt = db.prepare(`
      INSERT INTO cabinets (
        id, name, location, total_u, specs_width, specs_depth, specs_height,
        status, description, project_id
      ) VALUES (
        @id, @name, @location, @total_u, @specs_width, @specs_depth, @specs_height,
        @status, @description, @project_id
      )
    `)
    
    stmt.run({
      id: cabinet.id,
      name: cabinet.name,
      location: cabinet.location || null,
      total_u: cabinet.total_u || 42,
      specs_width: cabinet.specs_width || 600,
      specs_depth: cabinet.specs_depth || 1000,
      specs_height: cabinet.specs_height || 2045,
      status: cabinet.status || 'active',
      description: cabinet.description || null,
      project_id: cabinet.project_id || null
    })
    
    return this.findById(cabinet.id)
  }

  update(id, updates) {
    const db = this.getDB()

    const fields = []
    const params = {}

    Object.keys(updates).forEach(key => {
      if (!CABINET_COLUMNS.has(key)) return // 仅允许白名单内的列名
      fields.push(`${key} = @${key}`)
      params[key] = updates[key]
    })

    if (fields.length === 0) return this.findById(id) // 无合法字段时不发起 UPDATE

    fields.push('updated_at = CURRENT_TIMESTAMP')
    params.id = id

    const sql = `UPDATE cabinets SET ${fields.join(', ')} WHERE id = @id`
    const stmt = db.prepare(sql)

    stmt.run(params)
    return this.findById(id)
  }

  delete(id) {
    const db = this.getDB()
    // 先获取机柜信息
    const cabinet = this.findById(id)
    // 再删除
    const stmt = db.prepare('DELETE FROM cabinets WHERE id = ?')
    stmt.run(id)
    // 返回被删除的机柜
    return cabinet
  }

  findById(id) {
    const db = this.getDB()
    const stmt = db.prepare('SELECT * FROM cabinets WHERE id = ?')
    return stmt.get(id)
  }

  /**
   * 删除指定项目下的全部机柜（多项目隔离级联清理：删除项目时调用）。
   * 仅删除带该项目 project_id 的机柜；历史遗留 NULL 机柜不在此范围内，避免误删共享数据。
   * @param {string} projectId - 项目 id（与 authStore.currentUser.username 一致）
   * @returns {number} 实际删除条数
   */
  deleteByProject(projectId) {
    const db = this.getDB()
    const info = db.prepare('DELETE FROM cabinets WHERE project_id = ?').run(projectId)
    return info.changes || 0
  }

  findAll(filters = {}) {
    const db = this.getDB()
    let sql = 'SELECT * FROM cabinets WHERE 1=1'
    const params = {}
    // 多项目隔离：按项目过滤；历史遗留 NULL 机柜视为全项目共享，仍显示（方案 B，避免升级后既有数据“消失”）。
    if (filters && filters.project_id) {
      sql += ' AND (project_id = @project_id OR project_id IS NULL)'
      params.project_id = filters.project_id
    }
    sql += ' ORDER BY created_at DESC'
    return db.prepare(sql).all(params)
  }

  getDevices(cabinetId) {
    const db = this.getDB()
    const stmt = db.prepare(`
      SELECT * FROM devices 
      WHERE rack_id = ? 
      ORDER BY rack_position ASC
    `)
    return stmt.all(cabinetId)
  }

  getStats() {
    const db = this.getDB()
    
    const total = db.prepare('SELECT COUNT(*) as count FROM cabinets').get().count
    const active = db.prepare("SELECT COUNT(*) as count FROM cabinets WHERE status = 'active'").get().count
    
    return { total, active }
  }
}

module.exports = new CabinetDAO()
