import { contextBridge, ipcRenderer } from 'electron'

const api = {
  db: {
    listConnections: () => ipcRenderer.invoke('db:listConnections'),
    connect: (profile: any, remember?: boolean) =>
      ipcRenderer.invoke('db:connect', profile, remember),
    connectSaved: (connId: string) => ipcRenderer.invoke('db:connectSaved', connId),
    revealPassword: (connId: string) => ipcRenderer.invoke('db:revealPassword', connId),
    testConnection: (profile: any) => ipcRenderer.invoke('db:testConnection', profile),
    disconnect: (connId: string) => ipcRenderer.invoke('db:disconnect', connId),
    deleteConnection: (connId: string) => ipcRenderer.invoke('db:deleteConnection', connId),
    query: (connId: string, sql: string, readonly?: boolean) =>
      ipcRenderer.invoke('db:query', connId, sql, readonly),
    /** 数据库层分页查询（原始 SELECT 由主进程按方言改写，改写语句不回传前端） */
    queryPaged: (connId: string, sql: string, page: number, pageSize: number, sort?: { column: string; dir: 'asc' | 'desc' } | null, filters?: import('../src/types').FilterRule[] | null) =>
      ipcRenderer.invoke('db:queryPaged', connId, sql, page, pageSize, sort, filters),
    /** 停止该连接当前正在执行的 SQL 查询 */
    cancel: (connId: string) => ipcRenderer.invoke('db:cancel', connId),
    listTables: (connId: string) => ipcRenderer.invoke('db:listTables', connId),
    listDatabases: (connId: string) => ipcRenderer.invoke('db:listDatabases', connId),
    describeTable: (connId: string, table: string) =>
      ipcRenderer.invoke('db:describeTable', connId, table),
    /** 读取完整表结构（列/索引/外键/基本信息），供编辑表与转存 SQL */
    getTableSchema: (connId: string, table: string) =>
      ipcRenderer.invoke('db:getTableSchema', connId, table),
    renameTable: (connId: string, table: string, newName: string) =>
      ipcRenderer.invoke('db:renameTable', connId, table, newName),
    applyTableSchema: (connId: string, table: string, before: any, after: any) =>
      ipcRenderer.invoke('db:applyTableSchema', connId, table, before, after),
    exportTableSql: (connId: string, table: string, mode?: string) =>
      ipcRenderer.invoke('db:exportTableSql', connId, table, mode),
    /** 转存 SQL 预览（限量行，快速展示） */
    previewTableExport: (connId: string, table: string, mode?: string) =>
      ipcRenderer.invoke('db:previewTableExport', connId, table, mode),
    /** 保存完整转存 SQL：主进程弹另存为并分批写文件 */
    saveTableSqlFile: (
      connId: string,
      table: string,
      mode?: string,
      defaultFilename?: string
    ) => ipcRenderer.invoke('db:saveTableSqlFile', connId, table, mode, defaultFilename),
    /** 订阅转存 SQL 写盘进度（用于进度条） */
    onExportProgress: (
      cb: (p: { table: string; written: number; total: number }) => void
    ) => {
      const listener = (_e: any, p: any) => cb(p)
      ipcRenderer.on('db:exportProgress', listener)
      return () => ipcRenderer.removeListener('db:exportProgress', listener)
    }
  },
  ai: {
    run: (payload: any) => ipcRenderer.invoke('ai:run', payload),
    approveWrite: (
      connId: string,
      sql: string,
      dbType?: string,
      contextWindow?: number,
      decisions?: Array<{ toolCallId: string; run: boolean; sql: string }>,
      locale?: string
    ) => ipcRenderer.invoke('ai:approveWrite', connId, sql, dbType, contextWindow, decisions, locale),
    explainError: (connId: string, sql: string, error: string, llm: any, dbType?: string, locale?: string) =>
      ipcRenderer.invoke('ai:explainError', connId, sql, error, llm, dbType, locale),
    reset: (connId: string) => ipcRenderer.invoke('ai:reset', connId),
    /** 清空指定连接的模型调用缓存（清空对话时调用） */
    clearCache: (connId: string) => ipcRenderer.invoke('ai:clearCache', connId),
    /** 多表批量操作：按方言生成 SQL（每条一行） */
    generateTableSql: (operation: string, tables: string[], dbType?: string) =>
      ipcRenderer.invoke('ai:generateTableSql', operation, tables, dbType),
    /** 多表批量操作：勾选表后一次执行 */
    approveTableBatch: (
      connId: string,
      operation: string,
      tables: string[],
      dbType?: string,
      contextWindow?: number,
      locale?: string
    ) => ipcRenderer.invoke('ai:approveTableBatch', connId, operation, tables, dbType, contextWindow, locale),
    /** 停止该连接当前正在执行的 AI 任务 / 写操作确认执行 */
    cancel: (connId: string) => ipcRenderer.invoke('ai:cancel', connId),
    loadHistory: (connId: string) => ipcRenderer.invoke('ai:loadHistory', connId),
    saveHistory: (connId: string, transcript: any) =>
      ipcRenderer.invoke('ai:saveHistory', connId, transcript),
    saveModels: (list: any) => ipcRenderer.invoke('ai:saveModels', list),
    refreshFreeModels: () => ipcRenderer.invoke('ai:refreshFreeModels'),
    refreshWorkbuddyAccount: (accountId: string) => ipcRenderer.invoke('ai:refreshWorkbuddyAccount', accountId),
    workbuddyCredits: (accountId: string) => ipcRenderer.invoke('ai:workbuddyCredits', accountId),
    setActiveModel: (modelId: string) => ipcRenderer.invoke('ai:setActiveModel', modelId),
    testModel: (llm: any, locale?: string) => ipcRenderer.invoke('ai:testModel', llm, locale),
    // 注册 AI 流式步骤回调
    onStep: (cb: (step: any) => void) => {
      const listener = (_e: any, step: any) => cb(step)
      ipcRenderer.on('ai:step', listener)
      return () => ipcRenderer.removeListener('ai:step', listener)
    }
  },
  app: {
    aiDefaults: () => ipcRenderer.invoke('app:aiDefaults'),
    autoImportChannels: () => ipcRenderer.invoke('app:autoImportChannels'),
    /** 保存文本到本地文件（弹出系统另存为对话框） */
    saveTextFile: (content: string, defaultFilename?: string) =>
      ipcRenderer.invoke('app:saveTextFile', content, defaultFilename),
    /** 用系统默认应用打开本地文件 */
    openPath: (filePath: string) => ipcRenderer.invoke('app:openPath', filePath),
    /** 导出查询结果为 Excel（弹出系统另存为对话框） */
    exportExcel: (columns: string[], rows: any[], defaultFilename?: string) =>
      ipcRenderer.invoke('app:exportExcel', columns, rows, defaultFilename),
    platform: process.platform,
    /** 同步界面语言到主进程，用于英文 IPC 错误文案 */
    setLocale: (locale: 'zh-CN' | 'en') => ipcRenderer.invoke('app:setLocale', locale)
  },
  // Windows 无边框窗口控制（仅 Windows 生效）
  win: {
    minimize: () => ipcRenderer.invoke('win:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('win:toggleMaximize'),
    close: () => ipcRenderer.invoke('win:close')
  }
}

contextBridge.exposeInMainWorld('api', api)
