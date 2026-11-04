// 迁移：为 devices 表增加 project_id 列，支撑多项目数据隔离。
// 新建库经 db.js 的 CREATE TABLE（已含该列）或经本迁移补列；旧库仅经本迁移补列。
// 幂等性（与 004 范式一致）：先探测 PRAGMA table_info，已存在则跳过，避免 duplicate column。
module.exports = {
  up(db) {
    const cols = db.prepare('PRAGMA table_info(devices)').all()
    if (cols.some((c) => c.name === 'project_id')) return
    db.exec('ALTER TABLE devices ADD COLUMN project_id TEXT;')
  }
}
