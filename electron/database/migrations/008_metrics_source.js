// 迁移 008：为 device_metrics / port_stats 增加 is_mock 来源标记列（P9 数据真实性审计）
//   背景：采集引擎此前默认 mock 模式，且 mock 与 snmp 样本落库后结构完全一致，
//   历史数据无法区分「真实采集」与「模拟数据」。本迁移补 is_mock 列（0=真实 / 1=模拟），
//   新样本由 sampleContract + mockCollector/snmpCollector 写入，旧库已有行默认 0（真实）。
//
// 与 db.js 的 CREATE TABLE 必须成对改动：db.js 的 initTables() 已用 CREATE TABLE IF NOT EXISTS
// 为新库建好 is_mock 列；本迁移仅负责给「已存在的旧库」补列——ALTER 无法被 IF NOT EXISTS 取代，
// 必须先 PRAGMA table_info 探测列是否已存在，已存在即跳过，否则重复执行即崩。
//
// 幂等性（同 001/004/005/007 范式）：先 PRAGMA table_info 探测列是否已存在，已存在即跳过。
module.exports = {
  up(db) {
    const addColIfMissing = (table, col, def) => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
      if (!cols.includes(col)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def};`)
      }
    }
    addColIfMissing('device_metrics', 'is_mock', 'INTEGER NOT NULL DEFAULT 0')
    addColIfMissing('port_stats', 'is_mock', 'INTEGER NOT NULL DEFAULT 0')
  }
}
