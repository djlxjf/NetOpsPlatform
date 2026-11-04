import { defineConfig } from 'vitest/config'
import { resolve } from 'path'

// 注意：不在此处引入 @vitejs/plugin-vue。该插件为 ESM-only（v6），
// vitest 将 .js 配置按 CJS 打包后用 require() 加载会报
// “ESM file cannot be loaded by require”。当前 tests/ 下没有任何用例直接
// import .vue 文件，无需 SFC 编译插件；若未来补充 .vue 组件测试，
// 请将本文件改为 vitest.config.mjs（或根 package.json 设 type:module）以恢复。
export default defineConfig({
  test: {
    globals: true,
    environment: 'jsdom',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      reportsDirectory: './coverage',
      statements: 70,
      branches: 70,
      functions: 70,
      lines: 70
    },
    include: ['tests/unit/**/*.test.js', 'tests/unit/**/*.spec.js'],
    exclude: ['node_modules', 'dist', 'release', 'coverage'],
    setupFiles: ['tests/setup.js']
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src')
    },
    // 与 vite.config.js 对齐：强制 three 单实例，避免 dc-logic 等用例中出现
    // “Multiple instances of Three.js” 导致 toBeInstanceOf(THREE.Color) 误判失败。
    dedupe: ['three']
  }
})
