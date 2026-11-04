import { defineStore } from 'pinia'
import { ref } from 'vue'

/**
 * 机房规划机架同步 Store（数智机房 3D 规划 ↔ 机柜管理界面 的桥梁）
 *
 * 设计要点：
 * - 单一数据源仍在 3D 模块（datacenter-3d 的 app.racks）。本 store 只持有「快照」，
 *   由 DataCenterView 在规划成果变更 / 场景就绪时把 dcApp.rackManagementList() 推入。
 * - Pinia store 为单例，生命周期独立于组件路由：即使用户从 /datacenter 切到 /cabinets
 *   （DataCenterView 卸载、dcApp 销毁），本 store 仍保留最后一次快照，机柜管理界面照常展示。
 * - source: 'preset' 表示当前展示的是首次打开的预设机房；'user' 表示用户已完成的规划布局。
 */
export const usePlanRackStore = defineStore('planRack', () => {
  // 3D 规划中的机架快照（含 id / name / type / typeLabel / x / z / position / status / temp / power）
  const racks = ref([])
  // 来源标记：'preset' | 'user' | ''
  const source = ref('')
  // 最近一次同步时间戳（用于机柜管理界面判断数据新鲜度）
  const updatedAt = ref(0)

  function setRacks(list, src) {
    racks.value = Array.isArray(list) ? list : []
    if (src === 'preset' || src === 'user') source.value = src
    updatedAt.value = Date.now()
  }

  function clear() {
    racks.value = []
    source.value = ''
    updatedAt.value = 0
  }

  return { racks, source, updatedAt, setRacks, clear }
})
