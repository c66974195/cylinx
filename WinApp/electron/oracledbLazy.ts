import type * as OracleType from 'oracledb'

let cached: typeof OracleType | null = null

/**
 * 懒加载 oracledb 原生模块。
 *
 * 背景：oracledb 是本项目唯一带原生 .node 二进制的数据库驱动。原先在 db.ts
 * 顶层 `import * as oracledb` 会在【应用启动期】就加载该原生模块；一旦 Windows
 * 上原生模块加载失败（ABI / 缺运行库 / asar 解包异常），主进程会在窗口出现前
 * 直接崩溃，表现为「双击快捷方式毫无反应、打不开」。
 *
 * 改为仅在实际连接 Oracle 时才动态加载，彻底隔离启动期风险：其它数据库
 * （MySQL / PostgreSQL / SQLServer / Redis / MongoDB）完全不受影响，Oracle
 * 连接失败也只报“连接失败”而不会拖垮整个应用。
 */
export async function loadOracledb(): Promise<typeof OracleType> {
  if (!cached) {
    cached = await import('oracledb')
  }
  return cached
}

export type { OracleType }
