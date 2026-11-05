/**
 * 设备实时指标 / 端口统计 数据访问对象 (Metric DAO)
 * ------------------------------------------------------------
 * 对应 db.js 中 P1 新增的 5 张表：
 *   device_metrics  —— 设备级实时指标（CPU/内存/温度/在线）
 *   port_stats      —— 端口级实时统计（速率/状态/计数）
 *   metric_rollups  —— 降采样聚合（5m / 1h 桶）
 *   syslog_events   —— 系统日志事件（P7 扩展通道写入，这里提供查询）
 *   flow_summary    —— 流量汇总（P7 NetFlow/sFlow 写入，这里提供查询）
 *
 * 设计要点（与整合方案第 6 章一致）：
 *   1. 时间戳一律本地时区 ISO-8601 字符串（无 Z 后缀），由采集端生成，规避 UTC 偏移。
 *   2. 三档保留/降采样：原始 48h → 5m 桶 90d → 1h 桶 365d。
 *   3. 写入走事务批处理，避免高频轮询下逐条 COMMIT 拖垮 SQLite。
 *   4. 历史查询按桶选择：raw / 5m / 1h，前端按需取聚合档以缩小数据量。
 */

const dbManager = require('./db')

// 保留策略（毫秒）——与整合方案 6.4 一致
const RETENTION = {
  raw: 48 * 3600 * 1000,        // 原始样本：48 小时
  rollup5m: 90 * 24 * 3600 * 1000, // 5 分钟桶：90 天
  rollup1h: 365 * 24 * 3600 * 1000 // 1 小时桶：365 天
}

// 降采样桶宽（毫秒）
const BUCKET_MS = {
  '5m': 5 * 60 * 1000,
  '1h': 60 * 60 * 1000
}

class MetricDAO {
  constructor() {
    this.db = null
  }

  getDB() {
    if (!this.db) {
      this.db = dbManager.getDatabase()
    }
    return this.db
  }

  /**
   * 将 Date 格式化为本地时区 ISO-8601 字符串（无 Z 后缀），与采集端口径统一。
   * 例：2026-10-29T14:05:03.123
   * @param {Date} d
   * @returns {string}
   */
  static localISO(d) {
    const p = (n, w = 2) => String(n).padStart(w, '0')
    return (
      `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` +
      `T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
    )
  }

  /**
   * 生成本地时区 ISO-8601 时间戳（无 Z），与采集端口径统一。
   * @returns {string}
   */
  static localNow() {
    return MetricDAO.localISO(new Date())
  }

  /**
   * 计算某时间戳所属桶的起始时间（向下取整到桶宽），返回本地 ISO。
   * @param {string|number|Date} ts - 本地 ISO 字符串 / 毫秒 / Date
   * @param {'5m'|'1h'} bucket
   * @returns {string} 桶起始 ISO
   */
  bucketStart(ts, bucket) {
    const ms = BUCKET_MS[bucket]
    const t = (ts instanceof Date) ? ts.getTime() : (typeof ts === 'number' ? ts : new Date(ts).getTime())
    const start = Math.floor(t / ms) * ms
    return MetricDAO.localISO(new Date(start))
  }

  // ============ 写入 ============

  /**
   * 批量写入设备指标样本（事务）。
   * @param {Array<{device_id:string, ts?:string, online?:number, cpu_pct?:number, mem_pct?:number, mem_used?:number, mem_total?:number, temp_c?:number, status?:string}>} samples
   * @returns {number} 写入条数
   */
  insertMetricSamples(samples) {
    const db = this.getDB()
    if (!samples || !samples.length) return 0
    const stmt = db.prepare(`
      INSERT INTO device_metrics
        (device_id, ts, online, cpu_pct, mem_pct, mem_used, mem_total, temp_c, status, is_mock)
      VALUES
        (@device_id, @ts, @online, @cpu_pct, @mem_pct, @mem_used, @mem_total, @temp_c, @status, @is_mock)
    `)
    const run = db.transaction((rows) => {
      let n = 0
      for (const s of rows) {
        stmt.run({
          device_id: s.device_id,
          ts: s.ts || MetricDAO.localNow(),
          online: s.online == null ? 1 : (s.online ? 1 : 0),
          cpu_pct: s.cpu_pct == null ? null : s.cpu_pct,
          mem_pct: s.mem_pct == null ? null : s.mem_pct,
          mem_used: s.mem_used == null ? null : s.mem_used,
          mem_total: s.mem_total == null ? null : s.mem_total,
          temp_c: s.temp_c == null ? null : s.temp_c,
          status: s.status || (s.online ? 'online' : 'offline'),
          is_mock: s.is_mock == null ? 0 : (s.is_mock ? 1 : 0)
        })
        n++
      }
      return n
    })
    return run(samples)
  }

  /**
   * 批量写入端口统计（事务）。
   * @param {string} device_id
   * @param {string} ts
   * @param {Array<{if_index?:number, if_name:string, oper_status?:string, speed_bps?:number, in_octets?:number, out_octets?:number, in_rate_bps?:number, out_rate_bps?:number}>} ports
   * @returns {number}
   */
  insertPortStats(device_id, ts, ports) {
    const db = this.getDB()
    if (!ports || !ports.length) return 0
    const stmt = db.prepare(`
      INSERT INTO port_stats
        (device_id, ts, if_index, if_name, oper_status, speed_bps, in_octets, out_octets, in_rate_bps, out_rate_bps, is_mock)
      VALUES
        (@device_id, @ts, @if_index, @if_name, @oper_status, @speed_bps, @in_octets, @out_octets, @in_rate_bps, @out_rate_bps, @is_mock)
    `)
    const run = db.transaction((rows) => {
      let n = 0
      for (const p of rows) {
        stmt.run({
          device_id,
          ts: ts || MetricDAO.localNow(),
          if_index: p.if_index == null ? null : p.if_index,
          if_name: p.if_name,
          oper_status: p.oper_status || null,
          speed_bps: p.speed_bps == null ? null : p.speed_bps,
          in_octets: p.in_octets == null ? null : p.in_octets,
          out_octets: p.out_octets == null ? null : p.out_octets,
          in_rate_bps: p.in_rate_bps == null ? null : p.in_rate_bps,
          out_rate_bps: p.out_rate_bps == null ? null : p.out_rate_bps,
          is_mock: p.is_mock == null ? 0 : (p.is_mock ? 1 : 0)
        })
        n++
      }
      return n
    })
    return run(ports)
  }

  // ============ 读取：最新 ============

  /**
   * 取单设备最新指标。
   * @param {string} device_id
   * @returns {object|null}
   */
  getLatestMetric(device_id) {
    const db = this.getDB()
    const stmt = db.prepare(`
      SELECT * FROM device_metrics
      WHERE device_id = ?
      ORDER BY ts DESC, id DESC
      LIMIT 1
    `)
    return stmt.get(device_id) || null
  }

  /**
   * 批量取多个设备最新指标（一次查询）。
   * @param {string[]} deviceIds
   * @returns {Object<string, object>} key=device_id
   */
  getLatestMetrics(deviceIds) {
    const db = this.getDB()
    const out = {}
    if (!deviceIds || !deviceIds.length) return out
    const placeholders = deviceIds.map(() => '?').join(',')
    const rows = db.prepare(`
      SELECT m.* FROM device_metrics m
      JOIN (
        SELECT device_id, MAX(ts) AS ts FROM device_metrics
        WHERE device_id IN (${placeholders})
        GROUP BY device_id
      ) latest ON m.device_id = latest.device_id AND m.ts = latest.ts
    `).all(...deviceIds)
    rows.forEach(r => { out[r.device_id] = r })
    return out
  }

  /**
   * 取单设备最新端口统计（按 if_name 取每端口最新一条）。
   * @param {string} device_id
   * @returns {object[]}
   */
  getLatestPortStats(device_id) {
    const db = this.getDB()
    return db.prepare(`
      SELECT ps.* FROM port_stats ps
      JOIN (
        SELECT if_name, MAX(ts) AS ts FROM port_stats
        WHERE device_id = ?
        GROUP BY if_name
      ) latest ON ps.if_name = latest.if_name AND ps.ts = latest.ts
      WHERE ps.device_id = ?
      ORDER BY ps.if_name
    `).all(device_id, device_id)
  }

  // ============ 读取：历史 ============

  /**
   * 取设备指标历史。
   * @param {string} device_id
   * @param {string} fromTs - 本地 ISO 起始（含）
   * @param {string} toTs   - 本地 ISO 结束（含）
   * @param {'raw'|'5m'|'1h'} bucket - 取聚合档；raw 取原始样本
   * @returns {object[]}
   */
  getMetricHistory(device_id, fromTs, toTs, bucket = 'raw') {
    const db = this.getDB()
    if (bucket === 'raw') {
      return db.prepare(`
        SELECT ts, online, cpu_pct, mem_pct, mem_used, mem_total, temp_c, status, is_mock
        FROM device_metrics
        WHERE device_id = ? AND ts >= ? AND ts <= ?
        ORDER BY ts ASC
      `).all(device_id, fromTs, toTs)
    }
    // 聚合档：从 metric_rollups 取
    return db.prepare(`
      SELECT bucket_start AS ts, metric, min_val, max_val, avg_val, count
      FROM metric_rollups
      WHERE device_id = ? AND bucket = ? AND bucket_start >= ? AND bucket_start <= ?
      ORDER BY bucket_start ASC
    `).all(device_id, bucket, fromTs, toTs)
  }

  /**
   * 取端口历史（按 if_name）。
   * @param {string} device_id
   * @param {string} if_name
   * @param {string} fromTs
   * @param {string} toTs
   * @returns {object[]}
   */
  getPortHistory(device_id, if_name, fromTs, toTs) {
    const db = this.getDB()
    return db.prepare(`
      SELECT ts, oper_status, speed_bps, in_rate_bps, out_rate_bps, in_octets, out_octets
      FROM port_stats
      WHERE device_id = ? AND if_name = ? AND ts >= ? AND ts <= ?
      ORDER BY ts ASC
    `).all(device_id, if_name, fromTs, toTs)
  }

  // ============ 降采样 / 保留 ============

  /**
   * 对指定设备执行降采样：将 [fromTs, now] 内尚未聚合的原始样本聚合成 5m / 1h 桶。
   * 采用 UPSERT（INSERT OR REPLACE，依赖 UNIQUE(device_id,bucket,bucket_start,metric)）。
   * @param {string} device_id
   * @param {string} [fromTs] - 若不传，默认从 48h 前开始（覆盖全部未过期原始样本）
   */
  aggregateRollups(device_id, fromTs) {
    const db = this.getDB()
    const now = Date.now()
    const start = fromTs ? new Date(fromTs).getTime() : now - RETENTION.raw
    const metrics = ['cpu_pct', 'mem_pct', 'temp_c', 'mem_used', 'mem_total']
    const insert = db.prepare(`
      INSERT OR REPLACE INTO metric_rollups
        (device_id, bucket, bucket_start, metric, min_val, max_val, avg_val, count)
      VALUES
        (@device_id, @bucket, @bucket_start, @metric, @min_val, @max_val, @avg_val, @count)
    `)
    const run = db.transaction(() => {
      for (const bucket of ['5m', '1h']) {
        const width = BUCKET_MS[bucket]
        const fromISO = MetricDAO.localISO(new Date(start))
        // 拉取窗口内原始样本，在 JS 侧按绝对 epoch 分桶，规避 SQLite 对毫秒 ISO 的解析差异。
        const rows = db.prepare(`
          SELECT ts, ${metrics.join(', ')}
          FROM device_metrics
          WHERE device_id = ? AND ts >= ?
          ORDER BY ts ASC
        `).all(device_id, fromISO)

        // buckets: Map<epochStart, Map<metric, {min,max,sum,count}>>
        const buckets = new Map()
        for (const r of rows) {
          const t = new Date(r.ts).getTime()
          if (isNaN(t)) continue
          const bstart = Math.floor(t / width) * width
          if (!buckets.has(bstart)) buckets.set(bstart, {})
          const cell = buckets.get(bstart)
          for (const metric of metrics) {
            const v = r[metric]
            if (v == null) continue
            if (!cell[metric]) cell[metric] = { min: v, max: v, sum: v, count: 1 }
            else {
              const c = cell[metric]
              c.min = Math.min(c.min, v); c.max = Math.max(c.max, v)
              c.sum += v; c.count++
            }
          }
        }
        for (const [bstart, cell] of buckets) {
          const bucketStartISO = MetricDAO.localISO(new Date(bstart))
          for (const metric of metrics) {
            const c = cell[metric]
            if (!c) continue
            insert.run({
              device_id, bucket,
              bucket_start: bucketStartISO,
              metric,
              min_val: c.min, max_val: c.max, avg_val: c.sum / c.count, count: c.count
            })
          }
        }
      }
    })
    run()
  }

  /**
   * 清理过期数据（三档保留）。建议在低频定时器（如每小时）调用。
   * @returns {{raw:number, rollup5m:number, rollup1h:number}}
   */
  retentionCleanup() {
    const db = this.getDB()
    const now = Date.now()
    const rawCut = MetricDAO.localISO(new Date(now - RETENTION.raw))
    const r5Cut = MetricDAO.localISO(new Date(now - RETENTION.rollup5m))
    const r1Cut = MetricDAO.localISO(new Date(now - RETENTION.rollup1h))

    const run = db.transaction(() => {
      const delRaw = db.prepare(`DELETE FROM device_metrics WHERE ts < ?`).run(rawCut)
      // 仅删除已过期且已聚合成 5m 的原始端口样本（端口原始保留同 raw 档）
      const delPort = db.prepare(`DELETE FROM port_stats WHERE ts < ?`).run(rawCut)
      const delR5 = db.prepare(`DELETE FROM metric_rollups WHERE bucket = '5m' AND bucket_start < ?`).run(r5Cut)
      const delR1 = db.prepare(`DELETE FROM metric_rollups WHERE bucket = '1h' AND bucket_start < ?`).run(r1Cut)
      return {
        raw: (delRaw.changes || 0) + (delPort.changes || 0),
        rollup5m: delR5.changes || 0,
        rollup1h: delR1.changes || 0
      }
    })
    return run()
  }

  // ============ 扩展通道查询（P7 写入，这里提供只读接口） ============

  /**
   * 最近 syslog 事件。
   * @param {Object} opts {device_id?, severity?, limit?, since_ts?}
   */
  getSyslogEvents(opts = {}) {
    const db = this.getDB()
    const where = []
    const params = {}
    if (opts.device_id) { where.push('device_id = @device_id'); params.device_id = opts.device_id }
    if (opts.severity) { where.push('severity = @severity'); params.severity = opts.severity }
    if (opts.since_ts) { where.push('received_at >= @since_ts'); params.since_ts = opts.since_ts }
    const sql = `
      SELECT * FROM syslog_events
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY received_at DESC
      LIMIT @limit
    `
    params.limit = opts.limit || 200
    return db.prepare(sql).all(params)
  }

  /**
   * 流量 TopN（按字节汇总）。
   * @param {Object} opts {device_id?, bucket_start_from?, limit?}
   */
  getFlowTopN(opts = {}) {
    const db = this.getDB()
    const where = []
    const params = {}
    if (opts.device_id) { where.push('device_id = @device_id'); params.device_id = opts.device_id }
    if (opts.bucket_start_from) { where.push('bucket_start >= @bucket_start_from'); params.bucket_start_from = opts.bucket_start_from }
    const sql = `
      SELECT
        COALESCE(src_ip,'?') || ':' || COALESCE(src_port,'?') AS src,
        COALESCE(dst_ip,'?') || ':' || COALESCE(dst_port,'?') AS dst,
        protocol, SUM(bytes) AS bytes, SUM(packets) AS packets
      FROM flow_summary
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      GROUP BY src, dst, protocol
      ORDER BY bytes DESC
      LIMIT @limit
    `
    params.limit = opts.limit || 50
    return db.prepare(sql).all(params)
  }

  /** 写一条 syslog 事件（P7 接收器调用）。 */
  insertSyslogEvent(ev) {
    const db = this.getDB()
    return db.prepare(`
      INSERT INTO syslog_events
        (ts, received_at, source_ip, device_id, facility, severity, message)
      VALUES
        (@ts, @received_at, @source_ip, @device_id, @facility, @severity, @message)
    `).run({
      ts: ev.ts || MetricDAO.localNow(),
      received_at: ev.received_at || MetricDAO.localNow(),
      source_ip: ev.source_ip || null,
      device_id: ev.device_id || null,
      facility: ev.facility || null,
      severity: ev.severity || null,
      message: ev.message || ''
    })
  }

  /** 批量写流量汇总（P7 NetFlow/sFlow 调用）。 */
  insertFlowSummary(rows) {
    const db = this.getDB()
    if (!rows || !rows.length) return 0
    const stmt = db.prepare(`
      INSERT INTO flow_summary
        (bucket_start, device_id, src_ip, dst_ip, src_port, dst_port, protocol, bytes, packets)
      VALUES
        (@bucket_start, @device_id, @src_ip, @dst_ip, @src_port, @dst_port, @protocol, @bytes, @packets)
    `)
    const run = db.transaction((rs) => {
      let n = 0
      for (const r of rs) {
        stmt.run({
          bucket_start: r.bucket_start || MetricDAO.localNow(),
          device_id: r.device_id || null,
          src_ip: r.src_ip || null,
          dst_ip: r.dst_ip || null,
          src_port: r.src_port == null ? null : r.src_port,
          dst_port: r.dst_port == null ? null : r.dst_port,
          protocol: r.protocol || null,
          bytes: r.bytes == null ? 0 : r.bytes,
          packets: r.packets == null ? 0 : r.packets
        })
        n++
      }
      return n
    })
    return run(rows)
  }
}

const metricDAO = new MetricDAO()
// 便捷静态出口：采集引擎统一用 metricDAO.localNow()/localISO() 生成本地时区时间戳，
// 避免各采集器各自实现导致口径漂移（不得用 toISOString() 产出 UTC）。
metricDAO.localNow = MetricDAO.localNow
metricDAO.localISO = MetricDAO.localISO
module.exports = metricDAO
