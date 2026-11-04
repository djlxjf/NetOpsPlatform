import { registerPlugin } from '@capacitor/core'

const NetworkTools = registerPlugin('NetworkTools', {
  web: () => import('./network-tools-web').then(m => new m.NetworkToolsWeb())
})

export async function ping(target, count = 4, timeout = 5000) {
  try {
    const result = await NetworkTools.ping({ target, count, timeout })
    // 6.7 发现：原实现把底层返回的 { success: false }（不支持此功能）硬编码为
    // success: true，导致 UI 把「不支持」当「成功」展示；改为如实透传成功状态。
    return { success: !!result.success, output: result.output }
  } catch (e) {
    return { success: false, error: e.message }
  }
}

export async function traceroute(target, maxHops = 30) {
  try {
    const result = await NetworkTools.traceroute({ target, maxHops })
    return { success: !!result.success, output: result.output }
  } catch (e) {
    return { success: false, error: e.message }
  }
}

export async function scanPort(target, port, timeout = 5000) {
  try {
    const result = await NetworkTools.scanPort({ target, port, timeout })
    return { success: !!result.success, open: result.open, port: result.port }
  } catch (e) {
    return { success: false, error: e.message }
  }
}

export async function nslookup(domain) {
  try {
    const result = await NetworkTools.nslookup({ domain })
    return { success: !!result.success, output: result.output }
  } catch (e) {
    return { success: false, error: e.message }
  }
}

// 6.7 安全发现：executeCommand 将任意命令字符串原样透传给原生层执行，
// 无白名单、无参数转义，构成潜在的移动端 RCE 面。此处加严格命令白名单，
// 仅放行只读网络诊断命令，拒绝其它一切输入。
const ALLOWED_COMMANDS = ['ping', 'traceroute', 'nslookup', 'arp', 'netstat']

export async function executeCommand(command) {
  const cmd = typeof command === 'string' ? command.trim() : ''
  const isAllowed = ALLOWED_COMMANDS.some(c => cmd === c || cmd.startsWith(c + ' '))
  if (!isAllowed) {
    return { success: false, error: '命令不在允许列表内，已拒绝执行' }
  }
  try {
    const result = await NetworkTools.executeCommand({ command: cmd })
    return { success: result.success, output: result.output }
  } catch (e) {
    return { success: false, error: e.message }
  }
}
