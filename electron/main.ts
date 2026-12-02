// ⚠️ 必须最先 import：在会触发崩溃的 ipc/db 模块求值之前注册异常处理器，
// 否则 Windows 上「双击快捷方式无窗口」这类启动崩溃将无法捕获与反馈。
import './crashHandler'
import { app, BrowserWindow, screen, dialog } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { registerIpc } from './ipc'
import { installCrashHandler, logStartup } from './crashHandler'
import { initLlmCache } from './llmCacheStore'
import { setSharedLlmCache, sharedLlmCache } from './llmCache'

const isMac = process.platform === 'darwin'

/** 正在退出标志：防止关闭窗口后 activate 事件把窗口又重建出来（表现为"关不掉/只是最小化"） */
let isQuitting = false

// 仅 macOS 需要：未签名 app 在 macOS 14+ 上 GPU 进程会因沙箱权限崩溃
// （FATAL:gpu_data_manager_impl_private.cc）。Windows 保留 GPU 加速与沙箱，
// 否则 CodeMirror / 大结果集渲染会明显变卡，也降低安全性。
if (isMac) {
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('no-sandbox')
  app.commandLine.appendSwitch('disable-gpu')
}

/**
 * 解析图标路径：打包后资源位于 app.asar/dist/icons，开发环境在 build/。
 * 任一候选存在即用；全部缺失则回退到 Electron 默认图标。
 */
function resolveIcon(...candidates: string[]): string {
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p
    } catch {
      /* ignore */
    }
  }
  return ''
}

// __dirname 打包后为 .../app.asar/dist-electron，开发环境为项目根目录
const iconDir = path.join(__dirname, '..', 'dist', 'icons')
const dockIcon = resolveIcon(
  path.join(iconDir, 'icon_dock.png'),
  path.join(__dirname, '..', 'build', 'icon_dock.png')
)
const winIcon = resolveIcon(
  path.join(iconDir, 'icon.png'),
  path.join(__dirname, '..', 'build', 'icon.png')
)

function createWindow() {
  logStartup('createWindow: begin')
  // 默认铺满屏幕可用区域（扣除菜单栏 / Dock），并保留少量边距更贴合观感
  const wa = screen.getPrimaryDisplay().workArea
  const MARGIN = 24
  const width = Math.max(900, wa.width - MARGIN * 2)
  const height = Math.max(600, wa.height - MARGIN * 2)
  const x = Math.round(wa.x + (wa.width - width) / 2)
  const y = Math.round(wa.y + (wa.height - height) / 2)

  const win = new BrowserWindow({
    width,
    height,
    x,
    y,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0f1216',
    // macOS 用系统隐藏式标题栏（红黄绿按钮由系统提供）；
    // Windows 用无边框窗口，右上角控制按钮由渲染层 win-controls 经 IPC 控制。
    ...(isMac ? { titleBarStyle: 'hiddenInset' as const } : { frame: false }),
    ...(winIcon ? { icon: winIcon } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  if (process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL)
  } else {
    logStartup('createWindow: loadFile index.html')
    win.loadFile(path.join(__dirname, '../dist/index.html'))
  }

  // 渲染进程崩溃 / 卡死：记下日志并弹窗，避免「窗口一闪即逝」却无从排查
  win.webContents.on('render-process-gone', (_e, details) => {
    const msg = `渲染进程异常退出（${details.reason}）`
    logStartup('RENDERER GONE: ' + details.reason)
    dialog.showErrorBox('Cylinx 渲染失败', msg + '\n请重新打开应用；若反复出现，请把此提示反馈给开发者。')
  })
  win.webContents.on('did-fail-load', (_e, errorCode, errorDescription) => {
    logStartup(`did-fail-load code=${errorCode} ${errorDescription}`)
    dialog.showErrorBox('Cylinx 页面加载失败', `code=${errorCode} ${errorDescription}`)
  })
  win.webContents.on('did-finish-load', () => {
    logStartup('did-finish-load: index.html 渲染完成')
  })
}

app.whenReady().then(() => {
  installCrashHandler()
  logStartup('app ready; creating main window')
  // 应用名称：Dock、菜单、窗口标题统一为 Cylinx
  app.setName('Cylinx')
  // Dock 栏图标：使用缩小尺寸图；失败不影响主流程
  if (app.dock && dockIcon) {
    try {
      Promise.resolve(app.dock.setIcon(dockIcon)).catch((e) => {
        console.error('[cylinx] set dock icon failed:', e?.message || e)
      })
    } catch (e: any) {
      console.error('[cylinx] set dock icon error:', e?.message || e)
    }
  }
  // 载入大模型调用缓存（含执行历史），并注册自动落盘
  setSharedLlmCache(initLlmCache())
  registerIpc()
  logStartup('ipc registered; calling createWindow')
  try {
    createWindow()
    logStartup('createWindow returned; window should be visible')
  } catch (e) {
    logStartup('createWindow threw: ' + (e instanceof Error ? e.stack || e.message : String(e)))
    throw e
  }

  app.on('activate', () => {
    // 退出过程中不再重建窗口；否则点关闭后窗口消失却留下后台进程
    if (!isQuitting && BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// 退出前把缓存与执行历史落盘，避免丢失
app.on('before-quit', () => {
  sharedLlmCache().flushSave()
})

app.on('window-all-closed', () => {
  // 所有窗口关闭即真正退出（含 macOS）：用户点关闭按钮期望应用退出，
  // 而不是窗口消失后进程仍留在 Dock / 后台。
  isQuitting = true
  app.quit()
})
