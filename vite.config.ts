/// <reference types="vitest/config" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  plugins: [react()],
  base: './',
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src')
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // 第三方库单独成块：它们几乎不随业务代码变化，换版本时能命中缓存
    rolldownOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) return 'vendor-react'
          if (id.includes('node_modules/zustand')) return 'vendor-state'
          return undefined
        }
      }
    }
  },
  server: {
    port: 5173
  },
  test: {
    // Vitest 5.1.0 在 Windows 非 ASCII 路径下会把 worker 注册的全局 API 与测试文件里
    // `import ... from 'vitest'` 加载成两个模块实例，后者 runner 未初始化，
    // describe 处抛 "Cannot read properties of undefined (reading 'config')"、0 用例收集。
    // globals + 仅测试作用域的裸导入别名，让所有 import 复用 worker 已注册的同一套 API。
    globals: true,
    alias: [
      { find: /^vitest$/, replacement: path.resolve(__dirname, './scripts/vitest-globals-shim.ts') },
    ],
    // 既有工具层测试仍在 node 环境；组件测试文件用 @vitest-environment jsdom 单独声明
    environment: 'node',
    pool: 'forks',
    /**
     * 关掉「模块级磁盘缓存」（Vitest 5 的 `fsModuleCache`，默认开）。
     *
     * 为什么关：它每轮会在 `node_modules/.vitest-cache.tmp-<ts>-<rand>` 建一份新缓存，
     * 结束时把旧目录**整目录删除**（实测 482~590 个文件）。本机与 CI 的安全策略对
     * 「一次性删除 >50 个文件」要求二次确认 → vitest 抛
     * `SAFE_DELETE_BULK_CONFIRM_REQUIRED` 并中止，整轮测试被判失败（用例本身全绿）。
     * 2026-12-09 / 12-10 两次发版都卡在这里，不是概率问题。
     * 代价：冷启动少一点 transform 复用（全量 ~2 分钟量级的跑法里感知不到）。
     */
    fsModuleCache: false,
    // 45 个测试文件默认会同时拉起几十个 fork，在开发机/CI 负载高时个别 worker
    // 起不来，报 "Timeout waiting for worker to respond"，整轮被判失败（测试其实全绿）。
    // Vitest 4+ 用顶层 maxWorkers 限制并发度，换确定性：整套测试只跑一两秒，慢点无所谓。
    minWorkers: 1,
    maxWorkers: 4,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/__tests__/**', 'src/**/*.d.ts', 'src/main.tsx', 'src/vite-env.d.ts'],
    },
  },
})
