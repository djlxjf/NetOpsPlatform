<template>
  <!--
    数智机房（单一一级菜单入口）：
      本容器在「3D 可视化大屏」与「设备监控大屏」两个能力视图之间切换：
        - 3D 可视化大屏 → DataCenterView initial-mode="monitor"，只读监控大屏
          （顶栏 / 统计 / 告警 / 动环 / 传感器）；与 /datacenter 机房规划（plan 可编辑态）互不影响。
        - 设备监控大屏 → MonitorCenterView，真实数据监控中心：顶栏透明展示采集引擎真实模式
          （snmp 真实采集 / mock 模拟）并含启动/停止入口；左侧设备列表来自 useDeviceStore
          （按项目隔离）；右侧 el-tabs 含实时总览（DeviceRealtimePanel 经 useMetricsStore
          拉取真实指标/历史/端口并实时推送）、OID 诊断、扩展通道、监控配置。
          所有读数来自采集引擎落库的真实设备数据，无合成 / 占位 / 演示数据。

      视图真源是 URL query：/dashboard?view=screen（默认）与 /dashboard?view=monitor。
      ?view= 支持直接深链与浏览器前进/后退；旧路径 /monitor-center 由 router 以
      redirect 到 /dashboard?view=monitor 兼容，避免旧书签 / 外部链接 404。

      两个子视图用 v-if 懒挂载二选一：避免 3D 引擎与监控引擎同时初始化，
      也避免 KeepAlive / v-show 带来的 dispose 与重建生命周期回归。
  -->
  <div class="dc-view dc-shell">
    <div class="dc-subtabs" role="tablist" aria-label="数智机房视图切换">
      <button
        type="button"
        class="dc-subtab"
        :class="{ 'is-active': view === 'screen' }"
        role="tab"
        :aria-selected="view === 'screen'"
        @click="switchView('screen')"
      >3D 可视化大屏</button>
      <button
        type="button"
        class="dc-subtab"
        :class="{ 'is-active': view === 'monitor' }"
        role="tab"
        :aria-selected="view === 'monitor'"
        @click="switchView('monitor')"
      >设备监控大屏</button>
    </div>

    <div class="dc-pane">
      <DataCenterView v-if="view === 'screen'" initial-mode="monitor" />
      <MonitorCenterView v-else-if="view === 'monitor'" />
    </div>
  </div>
</template>

<script setup>
import { ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import DataCenterView from '../datacenter/DataCenterView.vue'
import MonitorCenterView from '../monitor/MonitorCenterView.vue'

const route = useRoute()
const router = useRouter()

const VALID_VIEWS = ['screen', 'monitor']

/** 归一化视图名：只接受 screen / monitor，非法值（含数组、缺省）一律回落 screen。 */
function normalizeView(raw) {
  return VALID_VIEWS.includes(raw) ? raw : 'screen'
}

// 初值取自当前 URL，保证 /dashboard?view=monitor 深链直接命中监控中心
const view = ref(normalizeView(route.query.view))

// URL 变化（浏览器前进/后退、旧路径重定向、外部深链）时同步本地视图
watch(() => route.query.view, (value) => {
  view.value = normalizeView(value)
})

/**
 * 切换视图：必须保持 path 为 /dashboard，仅改 query，
 * 这样 AppLayout 的 <component :key="$route.path" /> 不会重建整个容器。
 * 用 replace 而非 push，避免连点切换把视图历史刷成一长串。
 */
function switchView(next) {
  const target = normalizeView(next)
  if (target === view.value) return
  view.value = target
  router.replace({ path: '/dashboard', query: { view: target } }).catch(() => {
    // 导航被守卫中断时已同步本地视图，此处无需额外处理
  })
}
</script>

<style lang="scss" scoped>
/* 布局契约：铺满 AppLayout 的 .main-content，且不挤压 3D 引擎的可用高度 */
.dc-shell {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  height: 100%;
  width: 100%;
  overflow: hidden;
}

/* 紧凑二级切换条：独立 flex 行，绝不覆盖 3D 大屏自身顶栏 */
.dc-subtabs {
  flex: 0 0 auto;
  height: 40px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 16px;
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border-color);
}

.dc-subtab {
  height: 28px;
  padding: 0 14px;
  box-sizing: border-box;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: 13px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: color 0.15s ease, background 0.15s ease, border-color 0.15s ease;

  &:hover {
    color: var(--text-heading);
    border-color: var(--accent);
  }

  &.is-active {
    color: var(--accent);
    background: var(--accent-subtle);
    border-color: var(--accent);
    font-weight: 600;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
}

.dc-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* 子视图（DataCenterView 的 .dc-view / MonitorCenterView 的 .page-layout）
   均为子组件根元素，需 :deep 才能把「铺满」约束作用到它们身上；
   监控页自身 .page-layout 带 overflow-y:auto，故内容仍可正常滚动。 */
:deep(.dc-pane > *) {
  flex: 1;
  min-height: 0;
}
</style>
