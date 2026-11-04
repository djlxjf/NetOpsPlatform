// 迁移 007：设备实时指标 / 端口统计 / 降采样 / 日志 / 流量 数据层（P1）
//   devices:  dc_rack_id / dc_u_start / dc_u_size（机柜 3D 位置绑定）
//   新表：    device_metrics / port_stats / metric_rollups / syslog_events / flow_summary
//
// 与 db.js 的 CREATE TABLE 必须成对改动：db.js 的 initTables() 已用 CREATE TABLE IF NOT EXISTS
// 建好这些表与列（新库/旧库每次启动都会补建缺失的表），本迁移仅负责给「已存在的旧 devices 表」
// 补三列——因为 ALTER 无法被 IF NOT EXISTS 取代，旧库若缺列必须先探测再补，否则启动即崩。
//
// 幂等性（必修，同 001/004/005 范式）：先 PRAGMA table_info(devices) 探测列是否已存在，已存在即跳过；
// 新表一律 CREATE TABLE IF NOT EXISTS（重复执行无害）。
module.exports = {
  up(db) {
    // —— devices 桥接列（仅旧库缺列时补） ——
    const devCols = db.prepare('PRAGMA table_info(devices)').all()
    const has = (n) => devCols.some((c) => c.name === n)
    if (!has('dc_rack_id')) db.exec('ALTER TABLE devices ADD COLUMN dc_rack_id TEXT;')
    if (!has('dc_u_start')) db.exec('ALTER TABLE devices ADD COLUMN dc_u_start INTEGER;')
    if (!has('dc_u_size')) db.exec('ALTER TABLE devices ADD COLUMN dc_u_size INTEGER;')

    // —— 新表（幂等） ——
    db.exec(`
      CREATE TABLE IF NOT EXISTS device_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        online INTEGER DEFAULT 1,
        cpu_pct REAL,
        mem_pct REAL,
        mem_used REAL,
        mem_total REAL,
        temp_c REAL,
        status TEXT DEFAULT 'online',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS port_stats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        if_index INTEGER,
        if_name TEXT,
        oper_status TEXT,
        speed_bps REAL,
        in_octets REAL,
        out_octets REAL,
        in_rate_bps REAL,
        out_rate_bps REAL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS metric_rollups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        bucket TEXT NOT NULL,
        bucket_start TEXT NOT NULL,
        metric TEXT NOT NULL,
        min_val REAL,
        max_val REAL,
        avg_val REAL,
        count INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(device_id, bucket, bucket_start, metric)
      );

      CREATE TABLE IF NOT EXISTS syslog_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        received_at TEXT NOT NULL,
        source_ip TEXT,
        device_id TEXT,
        facility TEXT,
        severity TEXT,
        message TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS flow_summary (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bucket_start TEXT NOT NULL,
        device_id TEXT,
        src_ip TEXT,
        dst_ip TEXT,
        src_port INTEGER,
        dst_port INTEGER,
        protocol TEXT,
        bytes REAL,
        packets REAL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_device_metrics_device_ts ON device_metrics(device_id, ts);
      CREATE INDEX IF NOT EXISTS idx_port_stats_device_ts ON port_stats(device_id, if_name, ts);
      CREATE INDEX IF NOT EXISTS idx_metric_rollups_device_bucket ON metric_rollups(device_id, bucket, bucket_start);
      CREATE INDEX IF NOT EXISTS idx_syslog_events_device_ts ON syslog_events(device_id, ts);
      CREATE INDEX IF NOT EXISTS idx_syslog_events_received ON syslog_events(received_at);
      CREATE INDEX IF NOT EXISTS idx_flow_summary_bucket ON flow_summary(bucket_start);
    `)
  }
}
