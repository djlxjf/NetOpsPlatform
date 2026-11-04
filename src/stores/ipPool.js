import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { loadFromDB, saveToDB } from './db-sync-utils'

const IP_POOLS_DATA_TYPE = 'ipPools'
const IP_ALLOCATIONS_DATA_TYPE = 'ipAllocations'

function getDefaultIPPools() {
  return [
    {
      id: '1',
      name: '管理网段',
      network: '192.168.1.0',
      mask: '255.255.255.0',
      gateway: '192.168.1.1',
      vlan: 1,
      description: '网络设备管理地址',
      total: 254,
      static: [],
      dynamic: []
    },
    {
      id: '2',
      name: '业务网段',
      network: '192.168.10.0',
      mask: '255.255.255.0',
      gateway: '192.168.10.1',
      vlan: 10,
      description: '业务服务器地址',
      total: 254,
      static: [
        { ip: '192.168.10.10', mac: '00:11:22:33:44:55', hostname: 'Web服务器-01', owner: 'IT部', expireTime: null },
        { ip: '192.168.10.11', mac: '00:11:22:33:44:56', hostname: 'Web服务器-02', owner: 'IT部', expireTime: null },
        { ip: '192.168.10.20', mac: '00:11:22:33:44:57', hostname: '数据库服务器', owner: 'IT部', expireTime: null }
      ],
      dynamic: [
        { ip: '192.168.10.100', mac: 'AA:BB:CC:DD:EE:01', hostname: 'PC-001', owner: '市场部', expireTime: new Date(Date.now() + 86400000).toISOString() },
        { ip: '192.168.10.101', mac: 'AA:BB:CC:DD:EE:02', hostname: 'PC-002', owner: '财务部', expireTime: new Date(Date.now() + 86400000).toISOString() }
      ]
    },
    {
      id: '3',
      name: '办公网段',
      network: '192.168.20.0',
      mask: '255.255.255.0',
      gateway: '192.168.20.1',
      vlan: 20,
      description: '员工办公设备地址',
      total: 254,
      static: [],
      dynamic: []
    }
  ]
}

export const useIPPoolStore = defineStore('ipPool', () => {
  const ipPools = ref([])
  const ipAllocations = ref([])
  const ipConflicts = ref([])
  
  // 初始化时从数据库加载
  ;(async () => {
    await loadFromDB(IP_POOLS_DATA_TYPE, ipPools)
    await loadFromDB(IP_ALLOCATIONS_DATA_TYPE, ipAllocations)
    // 如果数据库中没有数据，则加载默认数据
    if (!ipPools.value || ipPools.value.length === 0) {
      ipPools.value = getDefaultIPPools()
      await saveToDB(IP_POOLS_DATA_TYPE, ipPools.value)
    }
  })()

  // 保存IP地址池到数据库
  async function saveIPPools() {
    await saveToDB(IP_POOLS_DATA_TYPE, ipPools.value)
  }

  // 保存IP分配记录到数据库
  async function saveAllocations() {
    await saveToDB(IP_ALLOCATIONS_DATA_TYPE, ipAllocations.value)
  }

  // IP地址池管理
  function addIPPool(pool) {
    const newPool = {
      id: Date.now().toString(),
      total: calculateTotal(pool.mask),
      static: [],
      dynamic: [],
      ...pool
    }
    ipPools.value.push(newPool)
    saveIPPools()
    return newPool
  }

  function updateIPPool(poolId, updates) {
    const index = ipPools.value.findIndex(p => p.id === poolId)
    if (index !== -1) {
      ipPools.value[index] = {
        ...ipPools.value[index],
        ...updates
      }
      if (updates.mask) {
        ipPools.value[index].total = calculateTotal(updates.mask)
      }
      saveIPPools()
    }
  }

  function deleteIPPool(poolId) {
    const index = ipPools.value.findIndex(p => p.id === poolId)
    if (index !== -1) {
      ipPools.value.splice(index, 1)
      saveIPPools()
    }
  }

  // IP分配
  function allocateIP(poolId, allocation) {
    const pool = ipPools.value.find(p => p.id === poolId)
    if (!pool) return null

    // 校验 IP 合法性（本文件已提供 isValidIP，此前未使用 —— c5.2 L119-150）
    const ip = allocation?.ip
    if (!ip || !isValidIP(ip)) {
      logger.error('[ipPool] 分配失败：非法 IP 地址', ip)
      return null
    }
    // 查重：网关 / 已分配静态 / 已分配动态 均视为占用
    const usedIps = new Set([
      pool.gateway,
      ...pool.static.map(a => a.ip),
      ...pool.dynamic.map(a => a.ip)
    ])
    if (usedIps.has(ip)) {
      logger.error('[ipPool] 分配失败：IP 已被占用', ip)
      return null
    }

    const newAllocation = {
      id: Date.now().toString(),
      poolId,
      ...allocation,
      allocatedAt: new Date().toISOString()
    }

    if (allocation.type === 'static') {
      pool.static.push({
        ip: allocation.ip,
        mac: allocation.mac,
        hostname: allocation.hostname,
        owner: allocation.owner,
        expireTime: null
      })
    } else {
      pool.dynamic.push({
        ip: allocation.ip,
        mac: allocation.mac,
        hostname: allocation.hostname,
        owner: allocation.owner,
        expireTime: allocation.expireTime
      })
    }

    saveIPPools()
    return newAllocation
  }

  function releaseIP(poolId, ip) {
    const pool = ipPools.value.find(p => p.id === poolId)
    if (!pool) return

    let index = pool.static.findIndex(a => a.ip === ip)
    if (index !== -1) {
      pool.static.splice(index, 1)
      saveIPPools()
      return
    }

    index = pool.dynamic.findIndex(a => a.ip === ip)
    if (index !== -1) {
      pool.dynamic.splice(index, 1)
      saveIPPools()
    }
  }

  // IP冲突检测
  function detectConflict(poolId, ip) {
    const pool = ipPools.value.find(p => p.id === poolId)
    if (!pool) return false

    const existsInStatic = pool.static.some(a => a.ip === ip)
    const existsInDynamic = pool.dynamic.some(a => a.ip === ip)

    return existsInStatic || existsInDynamic
  }

  function scanConflicts() {
    ipConflicts.value = []
    
    ipPools.value.forEach(pool => {
      const allAllocations = [...pool.static, ...pool.dynamic]
      const ipMap = new Map()

      allAllocations.forEach(alloc => {
        if (ipMap.has(alloc.ip)) {
          ipConflicts.value.push({
            ip: alloc.ip,
            poolId: pool.id,
            poolName: pool.name,
            allocations: [ipMap.get(alloc.ip), alloc]
          })
        } else {
          ipMap.set(alloc.ip, alloc)
        }
      })
    })

    return ipConflicts.value
  }

  // 获取可用IP
  function getAvailableIPs(poolId) {
    const pool = ipPools.value.find(p => p.id === poolId)
    if (!pool) return []

    const usedIPs = new Set([pool.gateway, ...pool.static.map(a => a.ip), ...pool.dynamic.map(a => a.ip)])
    const available = []

    for (let i = 2; i <= pool.total - 1; i++) {
      const ip = generateIP(pool.network, i)
      if (!usedIPs.has(ip)) {
        available.push(ip)
      }
    }

    return available
  }

  // 统计信息
  const poolStats = computed(() => {
    return ipPools.value.map(pool => {
      const used = pool.static.length + pool.dynamic.length
      const available = pool.total - used - 1 // 减去网关
      return {
        id: pool.id,
        name: pool.name,
        total: pool.total - 1,
        used,
        available,
        usageRate: ((used / (pool.total - 1)) * 100).toFixed(1)
      }
    })
  })

  // 辅助函数
  // 将子网掩码转为可用主机数：统计掩码中置位的位数得到前缀长度 prefix，
  // 可用主机数 = 2^(32 - prefix) - 2（减去网络地址和广播地址）。
  // 原实现把四段当作 256 进制整数累加，导致 /24 返回约 42 亿、getAvailableIPs 进入数十亿次循环使浏览器假死。
  function calculateTotal(mask) {
    if (!mask || typeof mask !== 'string') return 0
    const parts = mask.split('.')
    if (parts.length !== 4) return 0
    let prefix = 0
    for (const part of parts) {
      const n = parseInt(part, 10)
      if (isNaN(n) || n < 0 || n > 255) return 0
      let v = n
      while (v > 0) {
        prefix += v & 1
        v >>= 1
      }
    }
    // 至少留 2 位给主机（/30 最小），过大/过小均视为非法
    if (prefix < 2 || prefix > 30) return 0
    return Math.pow(2, 32 - prefix) - 2
  }

  // 按索引生成 IP，正确处理第四/三段进位，避免产生 192.168.10.300 类非法地址
  function generateIP(network, index) {
    const parts = network.split('.')
    if (parts.length !== 4) return null
    let first = parseInt(parts[0], 10)
    let second = parseInt(parts[1], 10)
    let third = parseInt(parts[2], 10)
    let fourth = parseInt(parts[3], 10) + index
    while (fourth > 255) {
      fourth -= 256
      third += 1
    }
    while (third > 255) {
      third -= 256
      second += 1
    }
    while (second > 255) {
      second -= 256
      first += 1
    }
    if (first > 255 || fourth < 0) return null
    return `${first}.${second}.${third}.${fourth}`
  }

  function isValidIP(ip) {
    const pattern = /^(\d{1,3}\.){3}\d{1,3}$/
    if (!pattern.test(ip)) return false
    
    const parts = ip.split('.')
    return parts.every(part => {
      const num = parseInt(part)
      return num >= 0 && num <= 255
    })
  }

  function isValidMAC(mac) {
    const pattern = /^([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2})$/
    return pattern.test(mac)
  }

  return {
    ipPools,
    ipAllocations,
    ipConflicts,
    poolStats,
    addIPPool,
    updateIPPool,
    deleteIPPool,
    allocateIP,
    releaseIP,
    detectConflict,
    scanConflicts,
    getAvailableIPs,
    isValidIP,
    isValidMAC
  }
})
