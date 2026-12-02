import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import electron from 'vite-plugin-electron/simple'
import fs from 'node:fs'
import path from 'node:path'

/** 构建结束后把图标复制进 dist/icons（供打包后的主进程读取） */
function copyIcons() {
  return {
    name: 'copy-icons',
    closeBundle() {
      const src = path.resolve(__dirname, 'build')
      const dest = path.resolve(__dirname, 'dist', 'icons')
      fs.mkdirSync(dest, { recursive: true })
      for (const f of ['icon.png', 'icon_dock.png']) {
        const s = path.join(src, f)
        if (fs.existsSync(s)) fs.copyFileSync(s, path.join(dest, f))
      }
      // 右上角品牌图标由页面以相对路径 ./app-icon.png 引用。public/ 资源若被清理，
      // 这里用 dock 图标兜底生成，保证打包后的 asar 里一定存在该文件，右上角不破图。
      const brandDest = path.resolve(__dirname, 'dist', 'app-icon.png')
      if (!fs.existsSync(brandDest)) {
        const brandSrc = path.join(src, 'icon_dock.png')
        if (fs.existsSync(brandSrc)) fs.copyFileSync(brandSrc, brandDest)
      }
    },
  }
}

export default defineConfig({
  plugins: [
    react(),
    electron({
      main: {
        entry: 'electron/main.ts',
        vite: {
          build: {
            outDir: 'dist-electron',
            rollupOptions: {
              // electron、内置 Node 模块与数据库驱动由运行时从 node_modules 提供，
              // 必须保持外部依赖：否则打包进 bundle 会因 CJS/ESM 互操作与压缩命名冲突
              // 导致运行时报错（例如 pg 被压缩成局部变量名，触发 TDZ 错误）
              // mssql 的传递依赖含 ESM 包（@typespec/ts-http-runtime 等），
              // 在 Electron 的 Node 20 下直接 require 会报 ERR_REQUIRE_ESM，
              // 因此 mssql 及其依赖一并打包（由 esbuild 处理 ESM/CJS 互操作）。
              external: ['electron', 'mysql2', 'pg', 'oracledb', 'ioredis', 'mongodb', /^node:/]
            }
          }
        }
      },
      preload: {
        input: 'electron/preload.ts'
      },
      renderer: process.env.NODE_ENV === 'test' ? undefined : {}
    }),
    copyIcons()
  ],
  server: {
    port: 5173,
    strictPort: false
  }
})
