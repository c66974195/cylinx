import { app, dialog } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 启动期崩溃诊断。
 *
 * Windows 实机双击快捷方式若「毫无反应 / 打不开」，绝大多数是主进程在窗口出现前
 * 抛了未捕获异常（例如原生模块加载失败、asar 资源缺失）。macOS 开发机无法直接
 * 运行 exe，因此把异常同时写入日志文件并以原生错误框弹出，便于用户反馈真实原因。
 *
 * 该模块必须在 main.ts 最顶部 import（早于会触发崩溃的 ipc/db 模块），
 * 这样即便后续模块求值阶段抛错，本处理器已注册，能够捕获。
 */

function logPath(): string {
  let dir: string
  try {
    dir = app?.getPath?.('userData') || process.env.LOCALAPPDATA || process.env.APPDATA || process.cwd()
  } catch {
    dir = process.cwd()
  }
  return path.join(dir, 'cylinx-startup.log')
}

function writeLog(msg: string): void {
  try {
    fs.appendFileSync(logPath(), `[${new Date().toISOString()}] ${msg}\n`)
  } catch {
    /* 写日志失败不应再抛异常 */
  }
}

function report(title: string, err: unknown): void {
  const detail = err instanceof Error ? `${err.message}\n\n${err.stack || ''}` : String(err)
  writeLog(`${title}\n${detail}`)
  try {
    // showErrorBox 可在 app ready 之前安全调用（同步原生对话框）
    dialog.showErrorBox(title, detail)
  } catch {
    /* ignore */
  }
}

// 模块加载即注册，确保在任何后续 import 求值之前就位
process.on('uncaughtException', (e) => report('Cylinx 启动崩溃 (uncaughtException)', e))
process.on('unhandledRejection', (e) => report('Cylinx 未处理的 Promise 拒绝 (unhandledRejection)', e))

export function installCrashHandler(): void {
  writeLog('crash handler installed; node=' + process.version + ' platform=' + process.platform)
}

/** 记录启动里程碑到同一日志文件，便于定位“卡在哪一步” */
export function logStartup(msg: string): void {
  writeLog('MILESTONE: ' + msg)
}
