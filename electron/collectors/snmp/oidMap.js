'use strict'

/**
 * ==================== 双轨 OID 映射表（P3） ====================
 *
 * 轨道一「服务器 / 通用标准轨」：HOST-RESOURCES-MIB、IF-MIB、ENTITY-SENSOR-MIB、
 *   SNMPv2-MIB。这些是 IETF 公开标准（RFC 2790 / 2863 / 3433 / 1213），OID 可直接确认，
 *   标记 verified:true，作为所有设备的兜底候选。
 *
 * 轨道二「网络设备厂商私有轨」：Cisco / 华为 / H3C / Juniper / 锐捷 / 中兴的
 *   CPU、内存 MIB。**重要事实声明**：厂商私有 OID 随固件版本、板卡、产品线差异极大，
 *   本项目源码与随附方案文档均未提供可确证的精确 OID 清单。因此下面每个私有条目：
 *     - 一律 verified:false；
 *     - 一律 note 含「建议实机实测，未核实」；
 *     - 一律放在 candidates 候选数组中，**不作为默认硬编码结论**。
 *   它们是「待验证的尝试序列」，由 capabilityProbe 逐项试读，只有实测读到数据的
 *   那一项才会被固化进该设备的 mapping。请勿把这里的数值当作已核实的事实。
 *   若全部私有候选失败，探测会回退到公开标准轨（hrProcessorLoad / hrStorageTable /
 *   entPhySensorValue）；再失败则把该指标记入 unsupported，并在 UI 用 oid-probe 手动确认。
 *
 * 标准项说明：
 *   - 内存：hrStorageTable 必须按 hrStorageType == hrStorageRam(.1.3.6.1.2.1.25.2.1.2)
 *     过滤出 RAM 行，**严禁假定 index=1**；用量 = hrStorageUsed * hrStorageAllocationUnits。
 *   - 温度：entPhySensorValue 必须结合 entPhySensorScale 按 10^((scale-9)*3) 做动态倍率，
 *     再乘 10^(-entPhySensorPrecision)；**不得写死千分之一摄氏度**。
 *   - 端口：operStatus 取 ifOperStatus(.8)，管理状态取 ifAdminStatus(.7)，严格区分；
 *     计数器优先 64 位 ifHCInOctets/ifHCOutOctets，缺失才回退 32 位 ifInOctets/ifOutOctets。
 *
 * 本文件为纯数据 + 查询函数，不发起任何网络请求、不访问数据库。
 */

// ====================== 公开标准 OID（可直接确认） ======================
const STANDARD_OIDS = {
  // —— 系统组 SNMPv2-MIB / RFC 1213 ——
  sysDescr: '1.3.6.1.2.1.1.1.0',
  sysObjectID: '1.3.6.1.2.1.1.2.0',
  sysUpTime: '1.3.6.1.2.1.1.3.0', // TimeTicks，百分之一秒；用于判定设备重启计数器清零

  // —— 接口组 IF-MIB / RFC 2863 ——
  ifTable: '1.3.6.1.2.1.2.2',
  ifEntry: '1.3.6.1.2.1.2.2.1',
  ifIndex: '1.3.6.1.2.1.2.2.1.1',
  ifDescr: '1.3.6.1.2.1.2.2.1.2',
  ifType: '1.3.6.1.2.1.2.2.1.3',
  ifSpeed: '1.3.6.1.2.1.2.2.1.5', // 标称速率，单位 bps
  ifAdminStatus: '1.3.6.1.2.1.2.2.1.7', // 管理状态（配置态）
  ifOperStatus: '1.3.6.1.2.1.2.2.1.8', // 运行/链路状态（实际态）：1=up 2=down 3=testing 4=unknown 5=dormant 6=notPresent 7=lowerLayerDown
  ifInOctets: '1.3.6.1.2.1.2.2.1.10', // 32 位计数器（字节）
  ifOutOctets: '1.3.6.1.2.1.2.2.1.16', // 32 位计数器（字节）

  // —— ifXTable 64 位计数器 IF-MIB / RFC 2863 ——
  ifXTable: '1.3.6.1.2.1.31.1.1',
  ifName: '1.3.6.1.2.1.31.1.1.1.1',
  ifHCInOctets: '1.3.6.1.2.1.31.1.1.1.6', // 64 位，优先
  ifHCOutOctets: '1.3.6.1.2.1.31.1.1.1.10', // 64 位，优先
  ifHighSpeed: '1.3.6.1.2.1.31.1.1.1.15', // 单位 Mbps，用于 ifSpeed 溢出(2^32-1)时换算

  // —— HOST-RESOURCES-MIB / RFC 2790（服务器轨） ——
  hrProcessorLoad: '1.3.6.1.2.1.25.3.3.1.2', // 每核 0..100，需 walk 后求平均
  hrStorageTable: '1.3.6.1.2.1.25.2.3.1',
  hrStorageType: '1.3.6.1.2.1.25.2.3.1.2',
  hrStorageDescr: '1.3.6.1.2.1.25.2.3.1.3',
  hrStorageAllocationUnits: '1.3.6.1.2.1.25.2.3.1.4', // 每单元字节数
  hrStorageSize: '1.3.6.1.2.1.25.2.3.1.5', // 总单元数
  hrStorageUsed: '1.3.6.1.2.1.25.2.3.1.6', // 已用单元数
  hrStorageRam: '1.3.6.1.2.1.25.2.1.2', // hrStorageType 等于此 OID 即为内存行（不假定 index=1）

  // —— ENTITY-SENSOR-MIB / RFC 3433 ——
  entPhySensorType: '1.3.6.1.2.1.99.1.1.1.1', // EntitySensorDataType，8=celsius
  entPhySensorScale: '1.3.6.1.2.1.99.1.1.1.2', // EntitySensorDataScale，9=units
  entPhySensorPrecision: '1.3.6.1.2.1.99.1.1.1.3',
  entPhySensorValue: '1.3.6.1.2.1.99.1.1.1.4',
  entPhySensorOperStatus: '1.3.6.1.2.1.99.1.1.1.5' // 1=ok
}

// ====================== 传感器倍率（RFC 3433，动态） ======================
const ENT_SENSOR = {
  celsiusType: 8, // EntitySensorDataType celsius(8)
  operOk: 1, // EntitySensorOperStatus ok(1)
  scaleUnits: 9, // EntitySensorDataScale units(9) => 10^0
  scaleStep: 3 // 相邻档相差 10^3（yocto..yotta 共 17 档）
}

/**
 * 温度动态倍率：value * 10^((scale - 9) * 3) * 10^(-precision)。
 * 例如 scale=8(milli) => 10^-3；scale=9(units) => 1；scale=10(kilo) => 10^3。
 * @param {number} scale entPhySensorScale 枚举值
 * @param {number} [precision] entPhySensorPrecision
 * @returns {number}
 */
function sensorScaleFactor(scale, precision) {
  const s = Number(scale)
  const p = Number(precision)
  const factor = Number.isFinite(s)
    ? Math.pow(10, (s - ENT_SENSOR.scaleUnits) * ENT_SENSOR.scaleStep)
    : 1
  const prec = Number.isFinite(p) ? Math.pow(10, -p) : 1
  return factor * prec
}

// ====================== 标准轨候选（兜底，verified:true） ======================
// 说明：read:'walk' 表示 OID 是表列，试读/取值用 subtree；read:'get' 表示标量。
//       kind 供 snmpCollector 决定如何把 varbinds 换算成指标值。
const STANDARD_CANDIDATES = {
  cpu: [
    {
      oid: STANDARD_OIDS.hrProcessorLoad,
      read: 'walk', kind: 'avg', scale: 1,
      source: 'HOST-RESOURCES-MIB hrProcessorLoad (RFC 2790)',
      verified: true,
      note: '公开标准：按列求平均得到整机 CPU 利用率(%)'
    }
  ],
  mem: [
    {
      oid: STANDARD_OIDS.hrStorageTable,
      read: 'walk', kind: 'hrStorageRam', scale: 1,
      source: 'HOST-RESOURCES-MIB hrStorageTable (RFC 2790)',
      verified: true,
      note: '公开标准：按 hrStorageType 过滤 RAM 行，不假定 index=1；用量乘 hrStorageAllocationUnits 得字节'
    }
  ],
  temp: [
    {
      oid: STANDARD_OIDS.entPhySensorValue,
      read: 'walk', kind: 'sensorCelsius', scale: 1,
      source: 'ENTITY-SENSOR-MIB entPhySensorValue (RFC 3433)',
      verified: true,
      note: '公开标准：按 entPhySensorType=8(celsius) 筛选，按 entPhySensorScale 动态倍率换算'
    }
  ]
}

/** 端口表统一走公开标准 IF-MIB（不作为「候选」，无需试读固化）。 */
const STANDARD_PORTS = {
  source: 'IF-MIB / ifXTable (RFC 2863)',
  verified: true,
  note: 'operStatus 取 ifOperStatus(.8)，管理状态取 ifAdminStatus(.7)，两者严格区分；计数器优先 64 位 ifHC*，缺失回退 32 位 if*Octets',
  columns: {
    ifDescr: STANDARD_OIDS.ifDescr,
    ifName: STANDARD_OIDS.ifName,
    ifOperStatus: STANDARD_OIDS.ifOperStatus,
    ifAdminStatus: STANDARD_OIDS.ifAdminStatus,
    ifSpeed: STANDARD_OIDS.ifSpeed,
    ifHighSpeed: STANDARD_OIDS.ifHighSpeed,
    ifHCInOctets: STANDARD_OIDS.ifHCInOctets,
    ifHCOutOctets: STANDARD_OIDS.ifHCOutOctets,
    ifInOctets: STANDARD_OIDS.ifInOctets,
    ifOutOctets: STANDARD_OIDS.ifOutOctets
  }
}

/**
 * 组装厂商档案：私有候选在前（优先试读），公开标准轨兜底在后。
 * @param {object} def 厂商定义
 */
function makeProfile(def) {
  return {
    pen: def.pen,
    vendor: def.vendor,
    rail: def.rail || 'network',
    generic: false,
    sysDescrHints: def.sysDescrHints || [],
    cpu: { candidates: (def.cpu || []).concat(STANDARD_CANDIDATES.cpu) },
    mem: { candidates: (def.mem || []).concat(STANDARD_CANDIDATES.mem) },
    temp: { candidates: (def.temp || []).concat(STANDARD_CANDIDATES.temp) },
    ports: STANDARD_PORTS
  }
}

// ===== 未核实标记常量：所有厂商私有候选统一使用，避免漏标 =====
const UNVERIFIED = '建议实机实测，未核实：厂商私有 OID，随固件/板卡/产品线差异大，本项目源码与方案文档未确证，仅作为试读候选'

// ====================== 厂商私有 OID 候选序列 ======================
// 全部 verified:false + UNVERIFIED 标注；均为「待验证尝试项」，不是默认结论。
// 私有候选失败的指标会回退到 STANDARD_CANDIDATES（公开标准）。
const VENDOR_PROFILES = {
  // ---- Cisco（PEN 9，方案给定） ----
  '9': makeProfile({
    pen: 9, vendor: 'Cisco', sysDescrHints: ['cisco', 'ios'],
    cpu: [
      { oid: '1.3.6.1.4.1.9.9.109.1.1.1.1.8', read: 'walk', kind: 'avg', scale: 1, source: 'CISCO-PROCESS-MIB cpmCPUTotal5minRev（业界常见候选）', verified: false, note: UNVERIFIED },
      { oid: '1.3.6.1.4.1.9.9.109.1.1.1.1.5', read: 'walk', kind: 'avg', scale: 1, source: 'CISCO-PROCESS-MIB cpmCPUTotal5min（业界常见候选）', verified: false, note: UNVERIFIED },
      { oid: '1.3.6.1.4.1.9.2.1.57.0', read: 'get', kind: 'scalar', scale: 1, source: 'OLD-CISCO-CPU-MIB busyPer（业界常见候选）', verified: false, note: UNVERIFIED }
    ],
    mem: [
      { oid: '1.3.6.1.4.1.9.9.48.1.1.1.5', read: 'walk', kind: 'poolUsedFree', scale: 1, usedOid: '1.3.6.1.4.1.9.9.48.1.1.1.5', freeOid: '1.3.6.1.4.1.9.9.48.1.1.1.6', source: 'CISCO-MEMORY-POOL-MIB ciscoMemoryPoolUsed/Free（业界常见候选）', verified: false, note: UNVERIFIED },
      { oid: '1.3.6.1.4.1.9.9.109.1.1.1.1.12', read: 'walk', kind: 'percent', scale: 1, source: 'CISCO-PROCESS-MIB cpmCPUMemoryUsed（业界常见候选）', verified: false, note: UNVERIFIED }
    ],
    temp: []
  }),

  // ---- 华为（PEN 2011，方案给定） ----
  '2011': makeProfile({
    pen: 2011, vendor: '华为', sysDescrHints: ['huawei', 'vrp'],
    cpu: [
      { oid: '1.3.6.1.4.1.2011.5.25.31.1.1.1.1.5', read: 'walk', kind: 'avg', scale: 1, source: 'HUAWEI-ENTITY-EXTENT-MIB hwEntityCpuUsage（业界常见候选）', verified: false, note: UNVERIFIED },
      { oid: '1.3.6.1.4.1.2011.6.3.4.1.2', read: 'walk', kind: 'avg', scale: 1, source: '华为 CPU MIB（业界流传候选，MIB 名称未确认）', verified: false, note: UNVERIFIED }
    ],
    mem: [
      { oid: '1.3.6.1.4.1.2011.5.25.31.1.1.1.1.7', read: 'walk', kind: 'percent', scale: 1, source: 'HUAWEI-ENTITY-EXTENT-MIB hwEntityMemUsage（业界常见候选）', verified: false, note: UNVERIFIED }
    ],
    temp: []
  }),

  // ---- H3C（PEN 25506，方案给定） ----
  '25506': makeProfile({
    pen: 25506, vendor: 'H3C', sysDescrHints: ['h3c', 'comware'],
    cpu: [
      { oid: '1.3.6.1.4.1.25506.2.6.1.1.1.1.6', read: 'walk', kind: 'avg', scale: 1, source: 'HH3C-ENTITY-EXT-MIB hh3cEntityExtCpuUsage（业界常见候选）', verified: false, note: UNVERIFIED }
    ],
    mem: [
      { oid: '1.3.6.1.4.1.25506.2.6.1.1.1.1.8', read: 'walk', kind: 'percent', scale: 1, source: 'HH3C-ENTITY-EXT-MIB hh3cEntityExtMemUsage（业界常见候选）', verified: false, note: UNVERIFIED }
    ],
    temp: []
  }),

  // ---- Juniper（PEN 2636，方案给定） ----
  '2636': makeProfile({
    pen: 2636, vendor: 'Juniper', sysDescrHints: ['juniper', 'junos'],
    cpu: [
      { oid: '1.3.6.1.4.1.2636.3.1.13.1.8', read: 'walk', kind: 'avg', scale: 1, source: 'JUNIPER-MIB jnxOperatingCPU（业界常见候选）', verified: false, note: UNVERIFIED }
    ],
    mem: [
      { oid: '1.3.6.1.4.1.2636.3.1.13.1.9', read: 'walk', kind: 'percent', scale: 1, source: 'JUNIPER-MIB jnxOperatingBuffer（业界常见候选，语义待确认）', verified: false, note: UNVERIFIED + '；该对象可能是缓冲池利用率而非内存利用率，取值口径需实测确认' }
    ],
    temp: []
  }),

  // ---- 锐捷（PEN 4881，方案给定） ----
  // 本项目未掌握可确证的锐捷私有 MIB 名称与索引，下列仅为业界流传的试读候选，
  // 务必以 oid-probe 实机试读结果为准；失败即回退公开标准轨。
  '4881': makeProfile({
    pen: 4881, vendor: '锐捷', sysDescrHints: ['ruijie'],
    cpu: [
      { oid: '1.3.6.1.4.1.4881.1.1.10.2.35.1.1', read: 'walk', kind: 'avg', scale: 1, source: '锐捷私有 CPU MIB（业界流传候选，MIB 名称/索引未确认）', verified: false, note: UNVERIFIED }
    ],
    mem: [
      { oid: '1.3.6.1.4.1.4881.1.1.10.2.35.1.2', read: 'walk', kind: 'percent', scale: 1, source: '锐捷私有内存 MIB（业界流传候选，MIB 名称/索引未确认）', verified: false, note: UNVERIFIED }
    ],
    temp: []
  }),

  // ---- 中兴（PEN 3902，方案给定） ----
  // 本项目未掌握可确证的中兴私有 CPU/内存 OID，仅保留试读候选占位，务必实机实测。
  '3902': makeProfile({
    pen: 3902, vendor: '中兴', sysDescrHints: ['zte'],
    cpu: [
      { oid: '1.3.6.1.4.1.3902.3.1.1.1.1', read: 'walk', kind: 'avg', scale: 1, source: '中兴私有 CPU MIB（业界流传候选，MIB 名称/索引未确认）', verified: false, note: UNVERIFIED }
    ],
    mem: [
      { oid: '1.3.6.1.4.1.3902.3.1.1.1.2', read: 'walk', kind: 'percent', scale: 1, source: '中兴私有内存 MIB（业界流传候选，MIB 名称/索引未确认）', verified: false, note: UNVERIFIED }
    ],
    temp: []
  })
}

/**
 * 通用 / 服务器轨档案：用于未知 PEN、Linux / Net-SNMP UCD（PEN 8072 / 2021）
 * 以及所有需要「只用公开标准 MIB」的场景。纯标准轨，无未核实候选。
 */
const GENERIC_PROFILE = {
  pen: null,
  vendor: '其他设备',
  rail: 'server',
  generic: true,
  sysDescrHints: [],
  note: '未知 PEN 或 Linux/Net-SNMP 设备：仅使用公开标准 MIB（HOST-RESOURCES / IF-MIB / ENTITY-SENSOR），不猜测厂商私有 OID',
  cpu: { candidates: STANDARD_CANDIDATES.cpu.slice() },
  mem: { candidates: STANDARD_CANDIDATES.mem.slice() },
  temp: { candidates: STANDARD_CANDIDATES.temp.slice() },
  ports: STANDARD_PORTS
}

/**
 * 按私有企业号 PEN 取厂商档案。
 * 未知 PEN / 服务器类 PEN(8072、2021) 一律返回通用标准轨档案（不强行猜测）。
 * @param {number|string} pen
 * @returns {object} 厂商档案
 */
function getVendorProfile(pen) {
  const key = String(Number(pen))
  if (Number.isFinite(Number(pen)) && Object.prototype.hasOwnProperty.call(VENDOR_PROFILES, key)) {
    return VENDOR_PROFILES[key]
  }
  return GENERIC_PROFILE
}

/** 列出全部厂商档案（含通用档案），供 UI 展示 / 诊断。 */
function listVendorProfiles() {
  return Object.keys(VENDOR_PROFILES)
    .map((k) => VENDOR_PROFILES[k])
    .concat([GENERIC_PROFILE])
}

module.exports = {
  STANDARD_OIDS,
  getVendorProfile,
  listVendorProfiles,
  // 以下为供 capabilityProbe / snmpCollector 复用的辅助导出（不改变上述三项主契约）
  ENT_SENSOR,
  sensorScaleFactor,
  STANDARD_CANDIDATES,
  STANDARD_PORTS,
  VENDOR_PROFILES,
  GENERIC_PROFILE
}
