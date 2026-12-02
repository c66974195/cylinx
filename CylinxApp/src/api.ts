import type {
  ConnectionProfile,
  QueryResult,
  TableInfo,
  AgentResult,
  AiConfig,
  ModelList,
  ModelConfig,
  ModelGroup,
  AgentStep,
  PendingAction,
  Attachment,
  DbType,
  TableSchema,
  PagedQueryResult,
  QuerySnapshot,
  SortSpec
} from './types'

export interface Api {
  db: {
    listConnections: () => Promise<{ ok: boolean; data?: ConnectionProfile[]; error?: string }>
    connect: (
      profile: ConnectionProfile,
      remember?: boolean
    ) => Promise<{ ok: boolean; data?: ConnectionProfile; error?: string }>
    connectSaved: (connId: string) => Promise<{ ok: boolean; data?: ConnectionProfile; error?: string }>
    /** 编辑连接时按需读取本机已记住的密码（明文，只用于回填密码框） */
    revealPassword: (connId: string) => Promise<{ ok: boolean; data?: string; error?: string }>
    testConnection: (
      profile: ConnectionProfile
    ) => Promise<{ ok: boolean; data?: { ok: boolean; message: string; ms?: number }; error?: string }>
    disconnect: (connId: string) => Promise<{ ok: boolean; error?: string }>
    deleteConnection: (connId: string) => Promise<{ ok: boolean; error?: string }>
    query: (connId: string, sql: string, readonly?: boolean) => Promise<{ ok: boolean; data?: QueryResult; error?: string }>
    /** 数据库层分页查询（改写语句只在主进程执行，不回传前端） */
    queryPaged: (
      connId: string,
      sql: string,
      page: number,
      pageSize: number,
      sort?: SortSpec | null
    ) => Promise<{ ok: boolean; data?: PagedQueryResult; error?: string }>
    /** 停止该连接当前正在执行的 SQL 查询 */
    cancel: (connId: string) => Promise<{ ok: boolean; data?: boolean; error?: string }>
    listTables: (connId: string) => Promise<{ ok: boolean; data?: string[]; error?: string }>
    listDatabases: (connId: string) => Promise<{ ok: boolean; data?: string[]; error?: string }>
    describeTable: (connId: string, table: string) => Promise<{ ok: boolean; data?: TableInfo; error?: string }>
    /** 读取完整表结构（列/索引/外键/基本信息），供编辑表与转存 SQL */
    getTableSchema: (
      connId: string,
      table: string
    ) => Promise<{ ok: boolean; data?: TableSchema; error?: string }>
    renameTable: (
      connId: string,
      table: string,
      newName: string
    ) => Promise<{ ok: boolean; data?: QueryResult; error?: string }>
    applyTableSchema: (
      connId: string,
      table: string,
      before: TableSchema,
      after: TableSchema
    ) => Promise<{ ok: boolean; data?: QueryResult; error?: string }>
    exportTableSql: (
      connId: string,
      table: string,
      /** structure=仅结构；structure-data=结构+数据；data=仅数据 */
      mode?: 'structure' | 'structure-data' | 'data'
    ) => Promise<{ ok: boolean; data?: { sql: string; rowCount: number }; error?: string }>
    /** 转存 SQL 预览：只取前 N 行，大表也能快速展示 */
    previewTableExport: (
      connId: string,
      table: string,
      mode?: 'structure' | 'structure-data' | 'data'
    ) => Promise<{
      ok: boolean
      data?: {
        sql: string
        rowCount: number
        totalRows: number
        hasMore: boolean
      }
      error?: string
    }>
    /** 保存完整转存 SQL：主进程弹「另存为」并分批写文件 */
    saveTableSqlFile: (
      connId: string,
      table: string,
      mode?: 'structure' | 'structure-data' | 'data',
      defaultFilename?: string
    ) => Promise<{ ok: boolean; data?: { saved: boolean; path?: string; rowCount?: number }; error?: string }>
    /** 订阅转存 SQL 写盘进度（table 匹配时更新进度条） */
    onExportProgress: (
      cb: (p: { table: string; written: number; total: number }) => void
    ) => () => void
  }
  ai: {
    run: (payload: {
      connId: string
      request: string
      llm: AiConfig
      /** 数据库类型，用于切换 AI 提示词与 SQL 方言 */
      dbType?: DbType
      /** 提示词附件：图片走多模态、文本注入提示词 */
      attachments?: Attachment[]
      /** 展示流任务标识：同一次任务内的步骤共享，用于按任务分组 */
      runId?: string
      /** 模型上下文窗口（token），用于发送前裁剪超长上下文 */
      contextWindow?: number
      /** 上一个任务执行的 SQL（用于"删除刚插入的数据"等场景精确定位） */
      lastSql?: string | null
      /** 最近一组执行的 SQL（多次 INSERT 累积） */
      recentSqls?: string[]
    }) => Promise<{ ok: boolean; data?: AgentResult; error?: string }>
    approveWrite: (
      connId: string,
      sql: string,
      /** 数据库类型，用于写操作后的总结沿用同一方言 */
      dbType?: DbType,
      /** 模型上下文窗口（token），用于发送前裁剪超长上下文 */
      contextWindow?: number,
      /** 多条方案逐条确认：每条是否执行 */
      decisions?: Array<{ toolCallId: string; run: boolean; sql: string }>
    ) => Promise<{
      ok: boolean
      data?: {
        result: QueryResult
        /** 用户确认后实际执行的 SQL（结果汇总里展示） */
        executedSqls?: string[]
        answer: string
        /** 续写阶段模型又提议的写操作，需再次由用户确认 */
        pendingAction?: PendingAction
        data?: { columns: string[]; rows: any[] }
        usage?: { prompt: number; completion: number; total: number } | null
        finishedAt?: number
        cacheHits?: number
        totalCalls?: number
      }
      error?: string
    }>
    explainError: (
      connId: string,
      sql: string,
      error: string,
      llm: AiConfig,
      dbType?: DbType
    ) => Promise<{ ok: boolean; data?: string; error?: string }>
    reset: (connId: string) => Promise<{ ok: boolean; error?: string }>
    /** 清空指定连接的模型调用缓存（清空对话时调用，避免命中清理前的响应） */
    clearCache: (connId: string) => Promise<{ ok: boolean; error?: string }>
    /** 多表批量操作：按方言生成 SQL（每条一行） */
    generateTableSql: (
      operation: 'truncate' | 'delete' | 'drop',
      tables: string[],
      dbType?: DbType
    ) => Promise<{ ok: boolean; data?: { sqls: string[]; sql: string }; error?: string }>
    /** 多表批量操作：勾选表后一次执行 */
    approveTableBatch: (
      connId: string,
      operation: 'truncate' | 'delete' | 'drop',
      tables: string[],
      dbType?: DbType,
      contextWindow?: number
    ) => Promise<{
      ok: boolean
      data?: {
        result: QueryResult
        executedSqls?: string[]
        answer: string
        pendingAction?: PendingAction
        data?: { columns: string[]; rows: any[] }
        usage?: { prompt: number; completion: number; total: number } | null
        finishedAt?: number
        cacheHits?: number
        totalCalls?: number
      }
      error?: string
    }>
    /** 停止该连接当前正在执行的 AI 任务 / 写操作确认执行 */
    cancel: (connId: string) => Promise<{ ok: boolean; data?: boolean; error?: string }>
    loadHistory: (
      connId: string
    ) => Promise<{
      ok: boolean
      data?: {
        steps: AgentStep[]
        answer: string
        lastSql: string | null
        data: any
        usage?: { prompt: number; completion: number; total: number } | null
        finishedAt?: number | null
        request?: string | null
        cacheHits?: number
        totalCalls?: number
        success?: boolean
        query?: QuerySnapshot | null
      } | null
      error?: string
    }>
    saveHistory: (
      connId: string,
      transcript: {
        steps: AgentStep[]
        answer: string
        lastSql: string | null
        data: any
        usage?: { prompt: number; completion: number; total: number } | null
        finishedAt?: number | null
        request?: string | null
        cacheHits?: number
        totalCalls?: number
        success?: boolean
        query?: QuerySnapshot | null
      }
    ) => Promise<{ ok: boolean; error?: string }>
    saveModels: (list: ModelList) => Promise<{ ok: boolean; error?: string }>
    /** 刷新「Our Free Model」目录（只重建该目录，主进程直连上游） */
    refreshFreeModels: () => Promise<{
      ok: boolean
      data?: { added: number; name: string; count: number }
      error?: string
    }>
    /** 刷新单个 WorkBuddy 账号目录（只重建该账号的组） */
    refreshWorkbuddyAccount: (accountId: string) => Promise<{
      ok: boolean
      data?: {
        added: number
        name: string
        accountId: string
        nickname: string
        domain: string
        count: number
      }
      error?: string
    }>
    /** 读取某 WorkBuddy 账号的积分余量 */
    workbuddyCredits: (accountId: string) => Promise<{
      ok: boolean
      data?: {
        accountId: string
        nickname: string
        domain: string
        total: number
        expiringSoon: number
        packages: Array<{ packageName: string; remain: number; size?: number; monthly: boolean; expiresAtMs?: number; refreshAtMs?: number }>
      }
      error?: string
    }>
    setActiveModel: (modelId: string) => Promise<{ ok: boolean; error?: string }>
    testModel: (llm: AiConfig) => Promise<{ ok: boolean; data?: { ok: boolean; message: string }; error?: string }>
    onStep: (cb: (step: AgentStep) => void) => () => void
  }
  app: {
    aiDefaults: () => Promise<{
      ok: boolean
      data?: {
        models: ModelConfig[]
        activeId: string
        groups?: ModelGroup[]
        apiKey: string
        baseURL: string
        model: string
      }
    }>
    /** 启动时自动导入：免费模型 + 全部 WorkBuddy 账号，并返回目录清单（含空目录） */
    autoImportChannels: () => Promise<{
      ok: boolean
      data?: {
        free: { name: string; count: number }
        workbuddy: Array<{ accountId: string; nickname: string; domain: string; name: string; count: number }>
      }
      error?: string
    }>
    /** 保存文本到本地文件（弹出系统「另存为」对话框） */
    saveTextFile: (
      content: string,
      defaultFilename?: string
    ) => Promise<{ ok: boolean; data?: { saved: boolean; path?: string }; error?: string }>
    /** 用系统默认应用打开本地文件 */
    openPath: (filePath: string) => Promise<{ ok: boolean; data?: { opened: boolean; path?: string }; error?: string }>
    /** 导出查询结果为 Excel（弹出系统另存为对话框，生成 .xlsx） */
    exportExcel: (
      columns: string[],
      rows: any[],
      defaultFilename?: string
    ) => Promise<{ ok: boolean; data?: { saved: boolean; path?: string }; error?: string }>
    platform: string
  }
  win: {
    minimize: () => Promise<void>
    toggleMaximize: () => Promise<boolean>
    close: () => Promise<void>
  }
}

declare global {
  interface Window {
    api: Api
  }
}

export const api = window.api
