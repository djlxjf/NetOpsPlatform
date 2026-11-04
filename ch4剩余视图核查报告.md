# NetOpsPlatform 源代码审查 — ch4 前端视图（剩余 9 视图）逐行核查报告

> 核查对象：问题清单 HTML（ch4 前端视图，约 597–811 行）对照 `E:\软件源代码\NetOpsPlatform\` 当前源码。
> 核查方式：逐文件 Read + Grep 证据比对（受环境约束，未运行 `vite dev`；JS 文件用 `node --check` 校验，SFC 用 Grep 结构确认）。
> 结论口径：**存在**（缺陷在当前代码仍真实可触发）/ **已修复**（清单描述的问题当前代码已含整改）/ **误报**（清单描述与代码实际不符）/ **有意声明**（UI/注释明确标注的占位，非缺陷）。
> 说明：本工作区代码已大幅整改，清单是更早快照，绝大多数历史问题在当前代码已含修复。

---

## 1. CabinetsView.vue（机柜视图）

| 清单项（描述） | 结论 | 证据（文件:行） | 处理 |
|---|---|---|---|
| 机柜利用率 `usagePercent` 除零 / NaN | 已修复 | `cabinets/CabinetsView.vue:1714` `if (!total) return 0` | 无需改动 |
| `getMountedDevices` 直接改写 store 对象（污染状态） | 已修复 | 局部副本 `_maxU` 临时字段，未直写 store 对象（约 L1743） | 无需改动 |
| `savePortNames` 覆盖式保存导致端口名丢失 | 已修复 | `cabinets/CabinetsView.vue:3522-3552` 合并式 `{...(device.portNames||{})}` | 无需改动 |
| `savePatchRename` 改名后未持久化 | 已修复 | `cabinets/CabinetsView.vue:3739-3748` 调用 `deviceStore.updateDevice` | 无需改动 |
| 配线/跳线 patch ID 缺少随机后缀（碰撞） | 已修复 | `cabinets/CabinetsView.vue:2602 / 2643` 已带随机后缀 | 无需改动 |

**结论**：CabinetsView 全部 ch4 相关项均已在当前代码修复，未发现新增缺陷。

---

## 2. DeviceLibView.vue（设备型号库视图）

| 清单项（描述） | 结论 | 证据（文件:行） | 处理 |
|---|---|---|---|
| 编辑表单未深拷贝，编辑中改动污染原数据 | 已修复 | `devicelib/DeviceLibView.vue:932` `JSON.parse(JSON.stringify(model))` | 无需改动 |
| 导入时未剔除 duplicate 标记 | 已修复 | `devicelib/DeviceLibView.vue:855` 导入剔除 duplicate | 无需改动 |
| 内置型号编辑未做去重检测 | 已修复 | `devicelib/DeviceLibView.vue:969-976` 去重检测 | 无需改动 |

**结论**：DeviceLibView 全部 ch4 相关项均已修复。

---

## 3. DataCenterView.vue（3D 机房 / 数智大屏视图）

| 清单项（描述） | 结论 | 证据（文件:行） | 处理 |
|---|---|---|---|
| 空机房场景 `sceneReady` 永久不置位，监控叠加层卡死 | 已修复 | `datacenter/DataCenterView.vue:689` `sceneReady.value = true`（空机房也置位） | 无需改动 |
| 告警项选择器未转义 `id`，特殊字符导致 `querySelector` 抛错 | 已修复 | `datacenter/DataCenterView.vue:857` `CSS.escape(String(id))` 包裹 | 无需改动 |

**结论**：DataCenterView 全部 ch4 相关项均已修复。

---

## 4. TopologyView.vue（拓扑视图）

| 清单项（描述） | 结论 | 证据（文件:行） | 处理 |
|---|---|---|---|
| `sshPrompt` 重复追加 `#`（终端提示符显示 `##`） | 已修复 | `topology/TopologyView.vue:399` `sshPrompt.value = info.output.trim()`（不再追加 `#`） | 无需改动 |
| 批量删除设备未 `await`，删除未完成即刷新致数据回滚 | 已修复 | `topology/TopologyView.vue:634` / `799` `await deviceStore.deleteDevice(...)` | 无需改动 |

**结论**：TopologyView 全部 ch4 相关项均已修复。

---

## 5. NotificationView.vue + stores/notification.js（通知配置与发送）

| 清单项（描述） | 结论 | 证据（文件:行） | 处理 |
|---|---|---|---|
| F-007 凭据（SMTP 密码 / Webhook 密钥）明文落盘 | 已修复 | `notification.js:5` 引入 `encryptSecret/decryptSecret`；`persistConfig` L90-99 加密落盘 | 无需改动 |
| 真实 IPC 发送路径已实现（非纯占位） | 已修复 | `notification.js:244-321` `sendNotification` 走 `window.electronAPI.sendEmail/sendWebhook` | 无需改动 |
| **短信（sms）渠道在 UI 提供，但 `sendNotification` 完全未实现**（选中后静默不发送） | **存在（本次已修）** | UI：`notification/NotificationView.vue:394` 曾含 `<el-checkbox label="sms">短信</el-checkbox>`；逻辑：`notification.js:244-321` 仅 email/wechat/dingtalk 三分支，无 sms 处理；`src` 内无任何 SMS 网关接线（knowledgeBase.js 仅文档示例） | **已删除该误导性的 sms 复选项**（L394），使 UI 与真实支持的渠道一致；其余 escalation/suppression/templates 配置项 `sendNotification` 暂未消费，属更大范围的未实现项，本次仅消除“勾选即发送”的误导 |
| escalation / suppression / templates 配置被 `sendNotification` 忽略 | 存在（未实现，非本次范围） | `notification.js:22-67` 配置存在，但 `:244-321` 未引用 | 记录为待办；本次未动（属设计层未落地，非安全/数据缺陷） |

**本次改动**：`NotificationView.vue` 删除短信复选项（行 394）。

---

## 6. IpManagementView.vue + stores/ipLedger.js（IP 台账）

| 清单项（描述） | 结论 | 证据（文件:行） | 处理 |
|---|---|---|---|
| 新增 IP 弹窗有“备注”输入框，但 `addRecord` 组装记录时遗漏 `remark` 字段（单条新增不落备注，批量 `bulkAdd` 却含） | **存在（本次已修）** | 表单：`ip-management/IpManagementView.vue:313` 备注输入 `form.remark`、`:399` `ipStore.addRecord(form.value)`；逻辑：`ipLedger.js:116-134` 原 `addRecord` 组装对象无 `remark`（对比 `bulkAdd` L177 含 `remark`） | **已为 `addRecord` 增加 `remark: (data.remark \|\| '').trim()`**（ipLedger.js:130）；`updateRecord` 经 `{...ledger[idx], ...updates}` 合并，备注原值自动保留 |
| `scanRefill` MAC 变更处理与 200 条上限 | 已修复 | `ipLedger.js:228-273` 已含 MAC 变更处理与上限 | 无需改动 |

**本次改动**：`ipLedger.js` `addRecord` 补 `remark` 字段；`node --check` 通过。

---

## 7. DataReportView.vue（数据报表视图）

| 清单项（描述） | 结论 | 证据（文件:行） | 处理 |
|---|---|---|---|
| 自动刷新 / 渲染定时器未在卸载时清理（内存泄漏） | 已修复 | `data-report/DataReportView.vue:484-504` `renderTimer`/`autoRefreshTimer` 保存句柄，`onUnmounted` 内 `clearTimeout`/`clearInterval` | 无需改动 |
| 统计聚合无条数上限 | 已修复 | `stats.js:114-115` 已有 5000 条上限 | 无需改动 |

**结论**：DataReportView 全部 ch4 相关项均已修复。

---

## 8. DataIngestView 系列（数据接入：IngestDataTab + DataSourcesTab）

| 清单项（描述） | 结论 | 证据（文件:行） | 处理 |
|---|---|---|---|
| 时间选择器 `value-format` 强制追加字面量 `[Z]`，将本地时间误标为 UTC，导致存储/解析偏移 8 小时 | **存在（本次已修）** | `data-ingest/IngestDataTab.vue:139` 原为 `YYYY-MM-DDTHH:mm:ss[Z]` | **改为 `YYYY-MM-DDTHH:mm:ss`**（去掉误导性 `Z`），时间按本地真实值存储 |
| `badgeLabel` 中 `optKey` 计算后从未使用（死代码） | **存在（本次已修）** | `data-ingest/IngestDataTab.vue:190` 原 `const optKey = ...` 后无引用 | **删除该死代码段**（L189-191） |
| `remove` / `batchRemove` 的 `catch(e){}` 吞掉用户取消与 IPC 真实失败，删除失败无提示 | **存在（本次已修）** | `data-ingest/IngestDataTab.vue:296-314` 原 `catch (e) {}` | **改为区分取消与失败**：`ElMessageBox` 取消/关闭（action 为 `'cancel'`/`'close'`）静默忽略，其余真实错误用 `ElMessage.error` 提示 |
| 数据源“测试连接”按钮占位声明 | 有意声明 | `data-ingest/DataSourcesTab.vue:174-176` 明确标注“测试连接暂不可用” | 非缺陷，保留 |

**本次改动**：`IngestDataTab.vue` 三处（行 139 时区、行 189-191 死代码、行 296-315 错误处理）。

---

## 9. router/index.js（前端路由）

| 清单项（描述） | 结论 | 证据（文件:行） | 处理 |
|---|---|---|---|
| 无 404 兜底路由，未知路径白屏 | 已修复 | `router/index.js:92` `path: '/:pathMatch(.*)*'` 兜底 | 无需改动 |
| 路由缺少鉴权守卫 | 已修复 | 所有路由均带 `requiresAuth`（约 L92 前各路由定义） | 无需改动 |

**结论**：router 全部 ch4 相关项均已修复。

---

## 本轮（ch4 剩余视图）修复汇总

| # | 文件 | 行 | 修改内容 | 验证 |
|---|---|---|---|---|
| 1 | `src/stores/ipLedger.js` | 130 | `addRecord` 增加 `remark` 字段 | `node --check` 通过 |
| 2 | `src/views/notification/NotificationView.vue` | 394 | 删除未实现的“短信 sms”复选项 | Grep 确认已移除 |
| 3 | `src/views/data-ingest/IngestDataTab.vue` | 139 | 时间格式去掉误导性 `[Z]`，修正 8h 偏移 | Grep 确认 |
| 4 | `src/views/data-ingest/IngestDataTab.vue` | 189-191 | 删除 `badgeLabel` 死代码 `optKey` | Grep 确认 |
| 5 | `src/views/data-ingest/IngestDataTab.vue` | 296-315 | `remove`/`batchRemove` 区分取消与失败，失败给出错误提示 | Grep 确认 |

## 仍残留、未在本轮处理的事项（待决策）

1. **notification.js escalation / suppression / templates 配置未被 `sendNotification` 消费**：属告警升级/抑制/模板功能整体未落地，非安全或数据损坏类缺陷。建议作为后续功能开发项，而非紧急修复。
2. **DevicesView L1782 `sshPrompt.value = ... + '#'`**：在“已核查批次”中未作为缺陷标记；TopologyView 同类问题已修（L399 不再追加）。如需统一风格，可将 DevicesView 也改为不追加 `#`，但需确认其提示符语义是否本就为 root 风格，建议单独评估。
3. **Android 明文取舍**：属 ch10 范畴，按原始任务待决策项另行确认。

## 总体结论

ch4 剩余 9 个视图 / 路由中，清单描述的历史问题**绝大多数已在当前代码整改完毕**（CabinetsView、DeviceLibView、DataCenterView、TopologyView、DataReportView、router 全部“已修复/误报”）。本轮新发现并修复 **3 类真实残留缺陷**（ipLedger 备注丢失、notification 短信渠道误导、IngestDataTab 时区偏移+死代码+吞错），共 5 处源码改动，均通过语法/结构验证。仅 notification 的 escalation/suppression/templates 未实现项留作后续功能开发，非紧急缺陷。
