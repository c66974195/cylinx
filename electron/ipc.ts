import { ipcMain, dialog, BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import {
  connect,
  connectSaved,
  disconnect,
  query,
  queryPaged,
  listTables,
  listDatabases,
  describeTable,
  getTableSchema,
  renameTable,
  applyTableSchema,
  exportTableSql,
  sampleRows,
  findSimilarTables,
  testConnection,
  loadSavedProfiles,
  saveProfiles,
  revealSavedPassword,
  previewTableExport,
  writeTableSqlToFile,
  type ConnectionProfile,
  type ExportSqlMode,
  type QueryResult
} from './db'
import {
  runAgent,
  continueConversation,
  initHistory,
  systemLanguageChanged,
  createLlmProgress,
  completeWithCache,
  type DbAdapter,
  type AgentStep
} from './aiAgent'
import { chatWithTools } from './llm'
import type { ChatMessage, LLMOptions } from './llm'
import { DB_TYPE_META, normalizeType, quoteHint, isSqlType, type DbType } from './dialect'
import {
  diagnoseSql,
  extractReferencedTables,
  normalizeIdentifier,
  type TableSchema
} from './sqlDiagnose'
import { splitMultiTableTruncate } from './sqlSplit'
import { buildTableBatchSql, type TableBatchOperation } from './tableBatchSql'
import { extractSuggestedSql } from '../src/sqlExtract'
import { buildExcelBuffer, excelFilename } from './excelExport'
import {
  loadConversation,
  saveConversation,
  deleteConversation,
  type PersistedConversation
} from './conversationStore'
import { loadAiConfig, saveAiConfig, DEFAULT_CONTEXT_WINDOW } from './configStore'
import { sharedLlmCache } from './llmCache'
import { fetchFreeModels } from './freeModels'
import { discoverCredentials, fetchWorkbuddyModels, fetchWorkbuddyCredits, isExpired, chatBaseOf } from './workbuddy'
import { mergeChannelModels, rebuildGroupModels, type ChannelEntry } from './modelMerge'
import { FREE_MODEL_BASE_URL, FREE_MODEL_GROUP, workbuddyGroupName } from '../src/types'

/** 界面语言（由渲染层 app:setLocale 同步），用于把面向用户的错误文案切换为英文 */
let ipcLocale: 'zh-CN' | 'en' = 'zh-CN'
function trIpc(zh: string, en: string): string {
  return ipcLocale === 'en' ? en : zh
}

function ok<T>(data: T) {
  return { ok: true, data }
}
function fail(message: string) {
  return { ok: false, error: message }
}

/**
 * 执行一条写操作 SQL，返回汇总结果与【实际执行】的 SQL 列表。
 * 对「一条多表 TRUNCATE」自动拆成多条单表 TRUNCATE（MySQL 不支持一次清多表），
 * 这样模型生成的合并语句也能真正执行。其它语句原样执行。
 */
async function executeWriteSql(
  connId: string,
  sql: string,
  signal: AbortSignal
): Promise<{ result: QueryResult; executedSqls: string[] }> {
  const statements = splitMultiTableTruncate(sql)
  let last: QueryResult | undefined
  for (const stmt of statements) {
    const r: QueryResult = await query(connId, stmt, { readonly: false, signal })
    last = r
  }
  return {
    result: last ?? ({ columns: [], rows: [], hasResult: false, affectedRows: 0, durationMs: 0 } as QueryResult),
    executedSqls: statements
  }
}

/** 当前激活模型的上下文窗口（token），用于发送前裁剪；缺省 128000 */
function activeContextWindow(): number {
  const cfg = loadAiConfig()
  const m = cfg.models.find((x) => x.id === cfg.activeId)
  return m && typeof m.contextWindow === 'number' && m.contextWindow > 0
    ? m.contextWindow
    : DEFAULT_CONTEXT_WINDOW
}

/** 把渲染层传来的 llm 补全为完整的 LLMOptions（含最大输出 token 数） */
function withMaxOutput(llm: LLMOptions): LLMOptions {
  if (llm && typeof llm.maxOutput === 'number' && llm.maxOutput > 0) return llm
  const cfg = loadAiConfig()
  const m = cfg.models.find((x) => x.model === llm?.model)
  return { ...llm, maxOutput: m?.maxOutput }
}

/**
 * 把异步操作挂到 AbortSignal 上：被 abort 时立即抛出可识别的中断错误，
 * 同时监听信号，避免执行结束后才触发回调的泄漏。
 */
async function withAbort<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw new Error('执行已被手动停止')
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('执行已被手动停止'))
    signal.addEventListener('abort', onAbort, { once: true })
    fn().then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      }
    )
  })
}

/** 构造 AI 工具适配器（ai:run 与确认后续写共用） */
function makeDbAdapter(connId: string, signal: AbortSignal): DbAdapter {
  return {
    listTables: () => withAbort(signal, () => listTables(connId)),
    describeTable: (t) => withAbort(signal, () => describeTable(connId, t)),
    sampleRows: (t, l) => withAbort(signal, () => sampleRows(connId, t, l)),
    runReadonlySql: (sql) =>
      withAbort(
        signal,
        () =>
          query(connId, sql, { readonly: true, signal }).then((r) => ({
            columns: r.columns,
            rows: r.rows,
            durationMs: r.durationMs
          }))
      )
  }
}

/** 每个连接的 AI 对话上下文（内存态，不持久化到磁盘，避免泄露历史/凭证） */
interface Conversation {
  history: ChatMessage[]
  pendingToolCallId?: string
  llm: LLMOptions
}
const conversations = new Map<string, Conversation>()

/**
 * 按连接维度的执行取消注册表：
 * 渲染层「停止」时按 connId 找到对应 AbortController 并 abort，
 * 从而真正中断主进程上的 SQL 查询与 AI 推理/工具执行。
 */
const runningControllers = new Map<string, AbortController>()

function beginExecution(connId: string): AbortController {
  // 同一连接若已有执行在进行，先取消旧的，保证注册表始终指向最新一次执行
  runningControllers.get(connId)?.abort()
  const controller = new AbortController()
  runningControllers.set(connId, controller)
  return controller
}

function endExecution(connId: string, controller: AbortController): void {
  if (runningControllers.get(connId) === controller) {
    runningControllers.delete(connId)
  }
}

/** 停止指定连接当前正在执行的 SQL / AI 任务；返回是否确实中断了某项执行 */
function cancelExecution(connId: string): boolean {
  const controller = runningControllers.get(connId)
  if (!controller) return false
  controller.abort()
  return true
}

export function registerIpc() {
  ipcMain.handle('app:setLocale', async (_e, locale: 'zh-CN' | 'en') => {
    ipcLocale = locale === 'en' ? 'en' : 'zh-CN'
    return ok(true)
  })
  // ---- 连接管理 ----
  ipcMain.handle('db:listConnections', async () => {
    try {
      return ok(await loadSavedProfiles())
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 编辑连接时回填已记住的密码：仅按 id 返回本机解密结果，不落盘、不进连接列表
  ipcMain.handle('db:revealPassword', async (_e, connId: string) => {
    try {
      return ok(await revealSavedPassword(connId))
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  ipcMain.handle('db:connect', async (_e, profile: ConnectionProfile, remember = true) => {
    try {
      const saved = await connect(profile, remember)
      return ok(saved)
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 使用已保存的加密密码重新连接（无需用户再次输入密码）
  ipcMain.handle('db:connectSaved', async (_e, connId: string) => {
    try {
      const saved = await connectSaved(connId)
      return ok(saved)
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  ipcMain.handle('db:disconnect', async (_e, connId: string) => {
    try {
      await disconnect(connId)
      // 注意：断开连接不清空 AI 对话历史（历史已持久化，重连时恢复）
      return ok(true)
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  ipcMain.handle('db:deleteConnection', async (_e, connId: string) => {
    try {
      const all = await loadSavedProfiles()
      await saveProfiles(all.filter((p) => p.id !== connId))
      conversations.delete(connId)
      deleteConversation(connId)
      return ok(true)
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 测试连接：仅探测连通性，不建立常驻连接、不保存
  ipcMain.handle('db:testConnection', async (_e, profile: ConnectionProfile) => {
    try {
      const ms = await testConnection(profile)
      return ok({ ok: true, message: trIpc('连接成功', 'Connected') + ` (${ms}ms)`, ms })
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // ---- 查询与结构 ----
  ipcMain.handle('db:query', async (_e, connId: string, sql: string, readonly = false) => {
    try {
      // 登记取消句柄：渲染层可随时「停止」当前查询
      const controller = beginExecution(connId)
      try {
        const res: QueryResult = await query(connId, sql, { readonly, signal: controller.signal })
        return ok(res)
      } finally {
        endExecution(connId, controller)
      }
    } catch (e: any) {
      if (e?.name === 'AbortError' || /已被手动停止/.test(e?.message ?? '')) {
        return fail(trIpc('查询已被手动停止', 'Query stopped manually'))
      }
      return fail(e?.message ?? String(e))
    }
  })

  // 数据库层分页查询：原始 SELECT 由主进程按方言改写为 COUNT + LIMIT/OFFSET，
  // 改写后的 SQL 不回传前端；返回当前页数据与总行数。
  ipcMain.handle(
    'db:queryPaged',
    async (_e, connId: string, sql: string, page: number, pageSize: number, sort?: { column: string; dir: 'asc' | 'desc' } | null, filters?: import('../src/types').FilterRule[] | null) => {
      try {
        const controller = beginExecution(connId)
        try {
          const res = await queryPaged(connId, sql, page, pageSize, { signal: controller.signal, sort, filters })
          return ok(res)
        } finally {
          endExecution(connId, controller)
        }
      } catch (e: any) {
        if (e?.name === 'AbortError' || /已被手动停止/.test(e?.message ?? '')) {
          return fail(trIpc('查询已被手动停止', 'Query stopped manually'))
        }
        return fail(e?.message ?? String(e))
      }
    }
  )

  // 停止指定连接正在执行的 SQL / AI 任务
  ipcMain.handle('db:cancel', async (_e, connId: string) => {
    return ok(cancelExecution(connId))
  })

  ipcMain.handle('db:listTables', async (_e, connId: string) => {
    try {
      return ok(await listTables(connId))
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 列出该连接下可打开的数据库（未指定默认库时，连接后先展示此列表）
  ipcMain.handle('db:listDatabases', async (_e, connId: string) => {
    try {
      return ok(await listDatabases(connId))
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  ipcMain.handle('db:describeTable', async (_e, connId: string, table: string) => {
    try {
      return ok(await describeTable(connId, table))
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // ---- 编辑表 / 转存 SQL ----
  // 读取完整表结构（列/索引/外键/基本信息）
  ipcMain.handle('db:getTableSchema', async (_e, connId: string, table: string) => {
    try {
      return ok(await getTableSchema(connId, table))
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 重命名表
  ipcMain.handle('db:renameTable', async (_e, connId: string, table: string, newName: string) => {
    try {
      return ok(await renameTable(connId, table, newName))
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 应用表结构变更（由前后两个 TableSchema 生成 ALTER 并逐条执行）
  ipcMain.handle(
    'db:applyTableSchema',
    async (_e, connId: string, table: string, before: unknown, after: unknown) => {
      try {
        return ok(
          await applyTableSchema(
            connId,
            table,
            before as Parameters<typeof applyTableSchema>[2],
            after as Parameters<typeof applyTableSchema>[3]
          )
        )
      } catch (e: any) {
        return fail(e?.message ?? String(e))
      }
    }
  )

  // 转存 SQL：structure=仅结构；structure-data=结构+数据；data=仅数据
  ipcMain.handle(
    'db:exportTableSql',
    async (_e, connId: string, table: string, mode: ExportSqlMode) => {
      try {
        return ok(await exportTableSql(connId, table, mode ?? 'structure'))
      } catch (e: any) {
        return fail(e?.message ?? String(e))
      }
    }
  )

  // 转存 SQL 预览：只取前 N 行，大表也能立刻展示（完整脚本在保存时才分批写盘）
  ipcMain.handle(
    'db:previewTableExport',
    async (_e, connId: string, table: string, mode: ExportSqlMode) => {
      try {
        return ok(await previewTableExport(connId, table, mode ?? 'structure'))
      } catch (e: any) {
        return fail(e?.message ?? String(e))
      }
    }
  )

  // 保存完整转存 SQL：先弹系统「另存为」选择路径，再分批查询并流式写入文件
  ipcMain.handle(
    'db:saveTableSqlFile',
    async (event, connId: string, table: string, mode: ExportSqlMode, defaultFilename?: string) => {
      try {
        const win = BrowserWindow.fromWebContents(event.sender)
        const res = await dialog.showSaveDialog(win!, {
          title: trIpc('保存 SQL 文件', 'Save SQL file'),
          defaultPath: defaultFilename || `${table}.sql`,
          filters: [
            { name: trIpc('SQL 文件', 'SQL file'), extensions: ['sql'] },
            { name: trIpc('所有文件', 'All files'), extensions: ['*'] }
          ]
        })
        if (res.canceled || !res.filePath) return ok({ saved: false })
        const written = await writeTableSqlToFile(
          connId,
          table,
          mode ?? 'structure',
          res.filePath,
          (done, total) => {
            // 把写盘进度推给界面，用于「已完成数据量 / 数据总量」进度条
            event.sender.send('db:exportProgress', { table, written: done, total })
          }
        )
        return ok({ saved: true, path: res.filePath, rowCount: written.rowCount })
      } catch (e: any) {
        return fail(e?.message ?? String(e))
      }
    }
  )

  // ---- AI Agent ----
  ipcMain.handle(
    'ai:run',
    async (
      event: IpcMainInvokeEvent,
      payload: {
        connId: string
        request: string
        llm: LLMOptions
        dbType?: DbType
        /** 界面语言，决定 AI 提示词与回复语言 */
        locale?: 'zh-CN' | 'en'
        /** 提示词附件：图片走多模态、文本注入提示词 */
        attachments?: Array<{
          name: string
          mime: string
          size: number
          kind: 'image' | 'text'
          content: string
        }>
        /** 展示流任务标识：由渲染层生成，隔离跨任务的同名步骤 id */
        runId?: string
        /** 模型上下文窗口（token），发送前按预算裁剪消息 */
        contextWindow?: number
        /** 上一个任务实际执行的 SQL（用于在"删除刚插入的数据"等场景精确定位） */
        lastSql?: string | null
        /** 最近一组执行的 SQL（多次 INSERT 全部纳入定位） */
        recentSqls?: string[]
      }
    ) => {
      let aborted = false
      let controller: AbortController | undefined
      let connId = ''
      try {
        const { connId: cid, request } = payload
        const llm = withMaxOutput(payload.llm)
        const dbType = normalizeType(payload.dbType)
        const contextWindow = payload.contextWindow ?? activeContextWindow()
        connId = cid
        // 登记取消句柄：渲染层「停止」时中断 AI 推理与工具执行
        controller = beginExecution(connId)
        const signal = controller.signal
        const throwIfAborted = () => {
          if (signal.aborted) {
            aborted = true
            throw new Error('AI 任务已被手动停止')
          }
        }
        const dbAdapter = makeDbAdapter(connId, signal)
        let conv = conversations.get(connId)
        // 界面语言以本次请求携带的 locale 为唯一权威源：既用于判断 system 是否漂移，
        // 也用于本次提示词与工具定义的语言。此前重置判断读 payload.locale、而提示词读全局
        // ipcLocale，两者只能靠 app:setLocale 的异步同步对齐——一旦时序错位，就会出现
        // 「英文 system + 中文工具定义」的混合上下文，模型转而用中文回答。
        const locale: 'zh-CN' | 'en' = payload.locale
          ? payload.locale === 'en' ? 'en' : 'zh-CN'
          : ipcLocale
        if (payload.locale) ipcLocale = locale
        if (!conv) {
          // 内存无上下文时，尝试从磁盘恢复该连接的历史（支持重连后继续多轮）
          const persisted = loadConversation(connId)
          if (persisted) {
            conv = { history: persisted.history, pendingToolCallId: undefined, llm }
          } else {
            conv = { history: initHistory(dbType, locale), pendingToolCallId: undefined, llm }
          }
          conversations.set(connId, conv)
        } else {
          conv.llm = llm
        }
        // 界面语言变化时同步更新 system 提示词，使 AI 回复语言跟随界面。
        // 关键：切换语言只改 system 一条是不够的——历史里此前累积的 user / assistant /
        // tool 回灌多为旧语言（如中文），模型会跟随上下文继续用旧语言回答；同时缓存键
        // 窗口不含 system，旧语言的响应可能被回放。故一旦检测到 system 提示的语言漂移，
        // 就重置该连接的对话历史并清空其缓存，让新语言下从干净的上下文开始。
        if (payload.locale && systemLanguageChanged(conv.history, dbType, locale)) {
          conv = { history: initHistory(dbType, locale), pendingToolCallId: undefined, llm }
          conversations.set(connId, conv)
          sharedLlmCache().clearNamespace(connId)
          deleteConversation(connId)
        }
        // 若上一次有未确认的写操作，先以“已取消”闭合该 function call，
        // 避免历史中残留未配对的工具调用导致后续模型调用非法。
        if (conv.pendingToolCallId) {
          conv.history.push({
            role: 'tool',
            tool_call_id: conv.pendingToolCallId,
            name: 'propose_write',
            content:
              locale === 'en'
                ? 'The user started a new task. The previous write proposal was never confirmed and has been cancelled automatically.'
                : '用户开始了新的任务，上一次的写操作方案未确认，已自动取消。'
          })
          conv.pendingToolCallId = undefined
        }
        const onStep = (step: AgentStep) => event.sender.send('ai:step', step)
        // 「删除/修改刚刚插入的数据」这类请求若只说"刚刚"，模型容易去翻日志表/用户表。
        // 把上一个任务实际执行的 SQL 明确注入本次请求，让模型直接按该 SQL 定位数据。
        let effectiveRequest = request
        // 多次 INSERT 都保留：优先用 recentSqls（最近一组），回退单条 lastSql
        const recent = Array.isArray(payload.recentSqls) ? payload.recentSqls.filter((x) => typeof x === 'string' && x.trim()) : []
        const lastSql = typeof payload.lastSql === 'string' ? payload.lastSql.trim() : ''
        let sqls = recent.length ? recent : (lastSql ? [lastSql] : [])
        if (sqls.length && /刚(才|刚)?|上一个?任务|上面(的)?(sql|SQL)|这条|刚刚插入|刚才插入|上面(添加|插入|执行)|是否删除|删除成功|删除结果|检查.*删除|验证.*删除|确认.*删除|查.*是否.*删/.test(request)) {
          // 解析用户指定数量（如「清理刚刚添加的2条数据」）：只取最近 N 条注入
          const cnNum: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
          let requestedCount = 0
          const arabic = /(\d+)\s*(条|个|笔|行)/.exec(request)
          if (arabic) requestedCount = Number(arabic[1])
          else {
            const cn = /([一二两三四五六七八九十])\s*(条|个|笔|行)/.exec(request)
            if (cn) requestedCount = cnNum[cn[1]] || 0
          }
          if (requestedCount > 0 && requestedCount < sqls.length) {
            sqls = sqls.slice(-requestedCount)
          }
          // 倒序：最新执行的 SQL 排在最前（sql1 = 最新）
          const block = [...sqls].reverse().map((s, i) => `${i + 1}. ${s}`).join('\n')
          // 用户点名了具体内容（如「删除 TargetAnalysisV2-2」）时，只处理该目标，
          // 不能套用「全部生成」规则，否则会删错对象。
          const explicit = /['"]([^'"]{2,60})['"]/.test(request) ||
            /[A-Za-z_][\w-]*[-_]?\d+/.test(request.replace(/sql|SQL|delete|删除|insert|添加/gi, ''))
          const rules = explicit
            ? locale === 'en'
              ? `- The user explicitly named a target in the request (e.g. a specific value/ID). Handle only the target the user named (delete that target, or verify only whether that target no longer exists); do not iterate other tables or INSERTs.\n- First find the INSERT in the SQL list below that contains that target value, and locate it precisely with its table name and all field values. If no exact match is found in the list, locate it precisely in the relevant table by the value the user named; do not guess other records.`
              : `- 用户在请求里明确点名了目标（如某个具体值/编号），只按用户明确指定的目标处理（删除时删除该目标，验证时只检查该目标是否已不存在），不要遍历其它表或 INSERT。\n- 先在下面的 SQL 列表中找到包含该目标值的那条 INSERT，用它的表名与全部字段值精确定位。若列表里找不到完全匹配，就按用户点名的值在相关表里精确定位，不要猜其它记录。`
            : locale === 'en'
              ? `- These are all the sources of "the data just added". The SQL above contains ${sqls.length} INSERTs, so you must generate exactly ${sqls.length} DELETEs — same count, one-to-one, no more and no less.\n- Each DELETE must locate the row precisely using the table name and field values from the corresponding INSERT (e.g. by its primary/unique key value or all field values). Do not merge them into one statement and do not omit any.\n- If an INSERT lacks fields that safely identify a row, still keep the corresponding DELETE entry in the plan and explain it; never reduce the count.`
              : `- 这些就是「刚刚添加的数据」的全部来源。上面的 SQL 里有 ${sqls.length} 条 INSERT，你就必须生成 ${sqls.length} 条 DELETE，数量严格相同，逐条对应，不多不少。\n- 每条 DELETE 用对应 INSERT 里的表名与字段值精确定位（例如按 INSERT 的主键/唯一键值或全部字段值），不要合并成一条，也不要遗漏。\n- 如果某条 INSERT 缺少可安全定位的字段，也要在方案里保留对应的 DELETE 条目并说明，不能减少数量。`
          effectiveRequest =
            locale === 'en'
              ? `${request}\n\n[SQL actually executed by the task above (${sqls.length} total, in reverse execution order: 1 = newest)]\n${block}\n\n[Hard requirements]\n${rules}\n- [One confirmation per statement] Each DELETE must be submitted in its own propose_write tool call (put only that single DELETE in the sql parameter); never put multiple statements in one tool call. Submit all DELETEs at once in the same turn (one propose_write per DELETE) — the UI lists each SQL separately for individual confirm/cancel.\n- Do not run list_tables to hunt for "newly added data" in other tables, and do not guess by timestamp; locate only from the SQL listed above and the target the user named.\n- [Verification requests] If the user asks "was the deletion successful / check the deletion result", use execute_readonly_sql to check whether the rows touched by the SQL above still exist (e.g. SELECT COUNT(*) ... WHERE the same condition). Do not just answer "let me first look at which tables exist".`
              : `${request}\n\n【上面这些任务实际执行的 SQL（共 ${sqls.length} 条，按执行历史倒序：1 为最新）】\n${block}\n\n【硬性要求】\n${rules}\n- 【逐条确认】每一条 DELETE 必须单独调用一次 propose_write 工具（sql 参数里只放这一条 DELETE），不要在一次工具调用里放多条语句。请在**同一轮里把全部 DELETE 一次性并行提交**（每个 propose_write 一条），界面会把每条 SQL 单独列出、各自确认/取消。\n- 不要去 list_tables 遍历其它表找「新增数据」，不要凭时间猜测；只按上面列出的 SQL 与用户点名的目标定位。\n- 【验证类请求】若用户问「是否删除成功 / 检查删除结果」，直接用 execute_readonly_sql 查询上面 SQL 涉及的表与目标值是否还存在（如 SELECT COUNT(*) ... WHERE 同一条件），不要只回答「我先看看有哪些表」。`
        }
        // 每轮推理前检查是否已被停止
        const result = await runAgent({
          db: dbAdapter,
          llm,
          request: effectiveRequest,
          attachments: payload.attachments,
          history: conv.history,
          onStep,
          shouldAbort: throwIfAborted,
          signal,
          dbType,
          runId: payload.runId,
          cacheNamespace: connId,
          contextWindow,
          locale
        })
        conv.pendingToolCallId = result.pendingToolCallId
        return ok(result)
      } catch (e: any) {
        if (aborted || e?.name === 'AbortError' || /已被手动停止/.test(e?.message ?? '')) {
          return fail(trIpc('AI 任务已被手动停止', 'AI task stopped manually'))
        }
        return fail(e?.message ?? String(e))
      } finally {
        if (controller) endExecution(connId, controller)
      }
    }
  )

  // 用户确认后执行写操作，并把结果回填到对话中继续多轮上下文
  ipcMain.handle(
    'ai:approveWrite',
    async (
      event: IpcMainInvokeEvent,
      connId: string,
      sql: string,
      dbType?: DbType,
      contextWindow?: number,
      /** 多条方案逐条确认时传入：每条的 toolCallId 与是否执行；不传则按旧行为执行 sql */
      decisions?: Array<{ toolCallId: string; run: boolean; sql: string }>,
      /** 界面语言，决定执行结果回填与续写总结的语言 */
      uiLocale?: string
    ) => {
    try {
      const conv = conversations.get(connId)
      if (!conv || !conv.pendingToolCallId) {
        return fail(trIpc('没有待确认的写操作，或对话已切换/重置。', 'No pending write operation, or the conversation changed/reset.'))
      }
      // 与 ai:run 同一口径：请求携带的 locale 为唯一权威源
      const locale: 'zh-CN' | 'en' = uiLocale === 'en' ? 'en' : 'zh-CN'
      if (uiLocale) ipcLocale = locale
      // 登记取消句柄：写操作执行与后续总结都可被「停止」
      const controller = beginExecution(connId)
      let aborted = false
      const signal = controller.signal
      const throwIfAborted = () => {
        if (signal.aborted) {
          aborted = true
          throw new Error('写操作执行已被手动停止')
        }
      }
      try {
        let execRes: QueryResult | undefined
        const executedSqls: string[] = []
        if (Array.isArray(decisions) && decisions.length) {
          // 多条：逐条按用户决定执行/跳过，逐条回填 tool 结果，保持工具调用协议合法
          for (const d of decisions) {
            let content: string
            if (!d.run) {
              content = trIpc('用户取消了这条写操作。', 'The user cancelled this write operation.')
            } else {
              // 过程详情里列出用户确认后实际执行的 SQL（此前只回填模型，界面看不到）
              event.sender.send('ai:step', { type: 'status', phase: 'tool', text: trIpc('写操作已确认执行', 'Write confirmed'), status: 'done', data: { tool: 'propose_write', sql: d.sql, confirmed: true, result: trIpc('SQL 见详情', 'See details for SQL') }, time: Date.now() } as AgentStep)
              const { result: r, executedSqls: actual } = await executeWriteSql(connId, d.sql, signal)
              executedSqls.push(...actual)
              if (!execRes) execRes = r
              content = trIpc(`写操作已执行，影响行数：${r.affectedRows ?? 0}。`, `Write executed. Affected rows: ${r.affectedRows ?? 0}.`)
            }
            conv.history.push({
              role: 'tool',
              tool_call_id: d.toolCallId,
              name: 'propose_write',
              content
            })
          }
          execRes = execRes ?? ({ columns: [], rows: [], hasResult: false, affectedRows: 0, durationMs: 0 } as QueryResult)
        } else {
          event.sender.send('ai:step', { type: 'status', phase: 'tool', text: trIpc('写操作已确认执行', 'Write confirmed'), status: 'done', data: { tool: 'propose_write', sql: sql, confirmed: true, result: trIpc('SQL 见详情', 'See details for SQL') }, time: Date.now() } as AgentStep)
          const executed = await executeWriteSql(connId, sql, signal)
          execRes = executed.result
          executedSqls.push(...executed.executedSqls)
          // 闭合此前保持打开的 function call
          const toolCallId = conv.pendingToolCallId
          conv.history.push({
            role: 'tool',
            tool_call_id: toolCallId,
            name: 'propose_write',
            content: trIpc(`写操作已执行，影响行数：${execRes.affectedRows ?? 0}。`, `Write executed. Affected rows: ${execRes.affectedRows ?? 0}.`)
          })
        }
        conv.pendingToolCallId = undefined
        // 让模型基于执行结果给出最终总结，保持多轮连贯
        const followUp = await continueConversation({
          llm: conv.llm,
          history: conv.history,
          db: makeDbAdapter(connId, signal),
          onStep: (step: AgentStep) => event.sender.send('ai:step', step),
          shouldAbort: throwIfAborted,
          signal,
          dbType: normalizeType(dbType),
          cacheNamespace: connId,
          contextWindow: contextWindow ?? activeContextWindow(),
          locale
        })
        // 续写阶段若又产生写操作方案，把挂起状态同步给界面，等待用户再次确认
        if (followUp.pendingAction) {
          conv.pendingToolCallId = followUp.pendingToolCallId
        }
        return ok({
          result: execRes,
          executedSqls,
          answer: followUp.answer,
          pendingAction: followUp.pendingAction,
          data: followUp.data,
          usage: followUp.usage,
          finishedAt: followUp.finishedAt,
          cacheHits: followUp.cacheHits,
          totalCalls: followUp.totalCalls
        })
      } catch (e: any) {
        if (aborted || e?.name === 'AbortError' || /已被手动停止/.test(e?.message ?? '')) {
          return fail(trIpc('写操作执行已被手动停止', 'Write execution stopped manually'))
        }
        throw e
      } finally {
        endExecution(connId, controller)
      }
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 多表批量操作：按方言确定性生成 SQL（每条一行），供界面展示并让用户再次确认
  ipcMain.handle(
    'ai:generateTableSql',
    async (_e, operation: TableBatchOperation, tables: string[], dbType?: DbType) => {
      try {
        if (!['truncate', 'delete', 'drop'].includes(operation)) return fail(trIpc('无效的操作类型', 'Invalid operation type'))
        const statements = buildTableBatchSql(operation, normalizeType(dbType), tables)
        if (statements.length === 0) return fail(trIpc('没有可操作的表', 'No tables to operate on'))
        return ok({ sqls: statements, sql: statements.join('\n') })
      } catch (e: any) {
        return fail(e?.message ?? String(e))
      }
    }
  )

  // 多表批量操作：用户勾选表后生成 SQL、一次执行、回填工具结果并续写
  ipcMain.handle(
    'ai:approveTableBatch',
    async (
      event: IpcMainInvokeEvent,
      connId: string,
      operation: TableBatchOperation,
      tables: string[],
      dbType?: DbType,
      contextWindow?: number,
      /** 界面语言，决定执行结果回填与续写总结的语言 */
      uiLocale?: string
    ) => {
      try {
        const conv = conversations.get(connId)
        if (!conv || !conv.pendingToolCallId) {
          return fail(trIpc('没有待确认的批量操作，或对话已切换/重置。', 'No pending batch operation, or the conversation changed/reset.'))
        }
        const locale: 'zh-CN' | 'en' = uiLocale === 'en' ? 'en' : 'zh-CN'
        if (uiLocale) ipcLocale = locale
        const statements = buildTableBatchSql(operation, normalizeType(dbType), tables)
        if (statements.length === 0) return fail(trIpc('没有可操作的表', 'No tables to operate on'))

        const controller = beginExecution(connId)
        let aborted = false
        const signal = controller.signal
        const throwIfAborted = () => {
          if (signal.aborted) {
            aborted = true
            throw new Error('批量操作已被手动停止')
          }
        }
        try {
          const executedSqls: string[] = []
          let execRes: QueryResult | undefined
          for (const stmt of statements) {
            event.sender.send('ai:step', {
              type: 'status', phase: 'tool', text: trIpc('批量操作已确认执行', 'Batch operation confirmed'), status: 'done',
              data: { tool: 'propose_table_action', sql: stmt, confirmed: true, result: trIpc('SQL 见详情', 'See details for SQL') }, time: Date.now()
            } as AgentStep)
            const { result: r, executedSqls: actual } = await executeWriteSql(connId, stmt, signal)
            executedSqls.push(...actual)
            if (!execRes) execRes = r
          }
          execRes = execRes ?? ({ columns: [], rows: [], hasResult: false, affectedRows: 0, durationMs: 0 } as QueryResult)
          conv.history.push({
            role: 'tool',
            tool_call_id: conv.pendingToolCallId,
            name: 'propose_table_action',
            content: trIpc(`批量操作已执行，共 ${executedSqls.length} 条语句。`, `Batch operation executed: ${executedSqls.length} statement(s).`)
          })
          conv.pendingToolCallId = undefined
          const followUp = await continueConversation({
            llm: conv.llm,
            history: conv.history,
            db: makeDbAdapter(connId, signal),
            onStep: (step: AgentStep) => event.sender.send('ai:step', step),
            shouldAbort: throwIfAborted,
            signal,
            dbType: normalizeType(dbType),
            cacheNamespace: connId,
            contextWindow: contextWindow ?? activeContextWindow(),
            locale
          })
          if (followUp.pendingAction) conv.pendingToolCallId = followUp.pendingToolCallId
          return ok({
            result: execRes,
            executedSqls,
            answer: followUp.answer,
            pendingAction: followUp.pendingAction,
            data: followUp.data,
            usage: followUp.usage,
            finishedAt: followUp.finishedAt,
            cacheHits: followUp.cacheHits,
            totalCalls: followUp.totalCalls
          })
        } catch (e: any) {
          if (aborted || e?.name === 'AbortError' || /已被手动停止/.test(e?.message ?? '')) {
            return fail(trIpc('批量操作已被手动停止', 'Batch operation stopped manually'))
          }
          throw e
        } finally {
          endExecution(connId, controller)
        }
      } catch (e: any) {
        return fail(e?.message ?? String(e))
      }
    }
  )

  // 停止指定连接正在执行的 SQL / AI 任务
  ipcMain.handle('ai:cancel', async (_e, connId: string) => {
    return ok(cancelExecution(connId))
  })

  // 清空指定连接的 AI 对话上下文（同时删除磁盘持久化）
  ipcMain.handle('ai:reset', async (_e, connId: string) => {
    conversations.delete(connId)
    deleteConversation(connId)
    return ok(true)
  })

  // 清空指定连接的模型调用缓存：清空对话后，同一请求应重新调用大模型
  ipcMain.handle('ai:clearCache', async (_e, connId: string) => {
    try {
      if (!connId) return fail(trIpc('缺少连接标识', 'Missing connection id'))
      sharedLlmCache().clearNamespace(connId)
      return ok(true)
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 把当前连接的展示对话流 + agent 历史持久化到磁盘（由渲染层在每次交互后调用）
  ipcMain.handle(
    'ai:saveHistory',
    async (
      _e,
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
        query?: any
      }
    ) => {
      try {
        const conv = conversations.get(connId)
        if (!conv) return ok(true) // 该连接尚未发生过 AI 交互，无需保存
        const persisted: PersistedConversation = {
          history: conv.history,
          steps: transcript.steps || [],
          answer: transcript.answer || '',
          lastSql: transcript.lastSql ?? null,
          data: transcript.data ?? null,
          usage: transcript.usage ?? null,
          finishedAt: transcript.finishedAt ?? null,
          request: transcript.request ?? null,
          cacheHits: transcript.cacheHits ?? 0,
          totalCalls: transcript.totalCalls ?? 0,
          success: transcript.success ?? false,
          query: transcript.query ?? null
        }
        saveConversation(connId, persisted)
        return ok(true)
      } catch (e: any) {
        return fail(e?.message ?? String(e))
      }
    }
  )

  // 重连时恢复该连接的 AI 对话（展示流 + 将 agent 历史载入内存以便继续多轮）
  ipcMain.handle('ai:loadHistory', async (_e, connId: string) => {
    try {
      const persisted = loadConversation(connId)
      if (!persisted) return ok(null)
      // 确保 agent 历史在内存中可用（即便应用重启也能续写）
      if (!conversations.has(connId)) {
        conversations.set(connId, {
          history: persisted.history,
          pendingToolCallId: undefined,
          llm: { apiKey: '', baseURL: '', model: '' }
        })
      }
      return ok({
        steps: persisted.steps || [],
        answer: persisted.answer || '',
        lastSql: persisted.lastSql ?? null,
        data: persisted.data ?? null,
        usage: persisted.usage ?? null,
        finishedAt: persisted.finishedAt ?? null,
        request: persisted.request ?? null,
        cacheHits: persisted.cacheHits ?? 0,
        totalCalls: persisted.totalCalls ?? 0,
        success: persisted.success ?? false,
        query: persisted.query ?? null
      })
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // SQL 执行报错时，调用大模型分析错误原因并给出修改建议
  ipcMain.handle(
    'ai:explainError',
    async (
      event: IpcMainInvokeEvent,
      connId: string,
      sql: string,
      error: string,
      llm: LLMOptions,
      dbType?: DbType,
      uiLocale?: string
    ) => {
      try {
        const effectiveLlm = withMaxOutput(llm)
        const type = normalizeType(dbType)
        const label = DB_TYPE_META[type]?.label || 'MySQL'
        // 错误分析属于 AI 输出，必须跟随界面语言：此前这里完全没有 locale，
        // 英文界面下分析结果仍是中文，与「AI 回复语言跟随界面」的契约不一致。
        const loc: 'zh-CN' | 'en' = uiLocale === 'en' ? 'en' : 'zh-CN'
        if (uiLocale) ipcLocale = loc
        const kindLabel =
          DB_TYPE_META[type]?.sql === false
            ? type === 'redis'
              ? (loc === 'en' ? 'Redis command' : 'Redis 命令')
              : (loc === 'en' ? 'MongoDB query' : 'MongoDB 查询')
            : 'SQL'
        const sqlType = isSqlType(type)

        // 1) 真实表清单（无条件查询；不再依赖错误信息类型）
        let realTables: string[] = []
        try {
          realTables = await listTables(connId)
        } catch {
          realTables = []
        }
        const knownNames = new Set(realTables.map((t) => normalizeIdentifier(t).toLowerCase()))

        // 2) 容错定位 SQL 引用的所有表：FROM 拼成 feom 也能识别，
        //    这是旧实现失效的根因（extractPrimaryTable 认死 /\bfrom\s+/）。
        const referencedTables = sqlType ? extractReferencedTables(sql, knownNames) : []

        // 错误信息里明确点名的对象（表不存在），用于相似表推荐
        const missingTableMatch =
          /Table\s+['"`]?([A-Za-z0-9_]+)['"`]?\.['"`]?([A-Za-z0-9_]+)['"`]?\s+doesn't\s+exist/i.exec(
            error
          ) ||
          /relation\s+"([A-Za-z0-9_]+)"\s+does\s+not\s+exist/i.exec(error) || // PostgreSQL
          /Invalid\s+object\s+name\s+'([A-Za-z0-9_]+)'/i.exec(error) || // SQL Server
          /ORA-00942/i.exec(error) // Oracle（错误信息不含表名）
        const targetTable = missingTableMatch
          ? missingTableMatch[2] || missingTableMatch[1] || ''
          : ''
        const similarTables = targetTable ? findSimilarTables(targetTable, realTables, 3) : []

        // 3) 无条件查真实结构：引用表 + 拼错表的相似表 + 错误信息点名的相似表。
        //    语法错误 / 字段错误 / 关键字拼错时同样要拿到字段，才能一次性修全。
        const describeTargets = new Set<string>()
        for (const t of referencedTables) {
          describeTargets.add(t)
          // 表名拼错时，把最相似的真实表结构也拉进来供模型给出可执行 SQL
          if (!knownNames.has(normalizeIdentifier(t).toLowerCase())) {
            for (const s of findSimilarTables(t, realTables, 2)) describeTargets.add(s)
          }
        }
        for (const t of similarTables.slice(0, 2)) describeTargets.add(t)
        const schemas: TableSchema[] = []
        for (const t of describeTargets) {
          try {
            const info = await describeTable(connId, t)
            if (info?.columns?.length) {
              schemas.push({
                table: info.table,
                columns: info.columns.map((c) => ({
                  name: c.name,
                  type: c.type,
                  comment: c.comment
                }))
              })
            }
          } catch {
            // 表不存在或描述失败：跳过，由静态诊断给出「表不存在」结论
          }
        }

        // 4) 确定性静态诊断：关键字拼写 / 表名 / 字段名一次性全部核对，
        //    生成「事实清单」作为硬约束，而不是把原始结构丢给模型自行判断。
        const diagnosis = sqlType ? diagnoseSql({ sql, error, realTables, schemas, locale: loc }) : null

        const tableHint = realTables.length
          ? loc === 'en'
            ? `\nTables that actually exist in the database (${realTables.length} total, for verifying table names):\n${realTables.join(', ')}`
            : `\n数据库中真实存在的表（共 ${realTables.length} 个，供核对表名）：\n${realTables.join(', ')}`
          : ''
        const similarHint = similarTables.length
          ? loc === 'en'
            ? `\nThe object "${targetTable}" does not exist. The closest matches in the database are: ${similarTables.join(', ')}. ` +
              'In your answer, explicitly state "You may want to query <similar name>" and give a corrected example based on that object.'
            : `\n检测到对象 "${targetTable}" 不存在，数据库中与之最相似的为：${similarTables.join('、')}。` +
              '请在回答中明确提示“您可能想查询的是 <相似名称>”，并基于该相似对象给出修正后的示例。'
          : ''
        const factsHint = diagnosis ? '\n\n' + diagnosis.facts : ''

        const prompt =
          loc === 'en'
            ? `You are a ${label} database expert. The ${kindLabel} below failed in ${label}. Answer in English using this structure:\n` +
              '1) Verification: list item by item whether keywords, table names, and column names are correct (do not skip any);\n' +
              '2) Root cause and fixes: explain every problem at once, not just the first one; for "table/object does not exist" errors, point out the closest real name;\n' +
              `3) Corrected SQL: give exactly one complete statement wrapped in a code block (${quoteHint(type)}), fixing all issues above and runnable directly.\n` +
              'Be direct and actionable. Never invent tables, columns, or keywords; if the intended column is unclear, use SELECT * or the closest real column.' +
              tableHint +
              similarHint +
              factsHint +
              `\n\n${kindLabel}:\n${sql}\n\nError message:\n${error}`
            : `你是一个 ${label} 数据库专家。下面一条${kindLabel}在 ${label} 中执行时报错，请按以下结构用中文回答：\n` +
              '1）核对结果：逐项列出关键字拼写、表名、字段名是否正确（一项都不能漏）；\n' +
              '2）错误原因与修改建议：把所有问题一次性讲清，不要只修第一处；若为“表/对象不存在”类错误，请指出真实存在的相似名称；\n' +
              `3）修正后的 SQL：只给一个用代码块包裹的完整语句（${quoteHint(type)}），必须同时修好上面全部问题且能直接执行。\n` +
              '回答要直接、可操作。严禁臆造不存在的表、字段或关键字；若无法确定用户想查哪个字段，改用 SELECT * 或最贴近的真实字段。' +
              tableHint +
              similarHint +
              factsHint +
              `\n\n${kindLabel}：\n${sql}\n\n错误信息：\n${error}`
        // 登记取消句柄：报错分析期间同样支持「停止」
        const controller = beginExecution(connId)
        // 与 Agent 一致的阶段展示：等待模型响应 → 深度思考/思考 → 模型响应
        const progress = createLlmProgress('explain-error-llm', (step) =>
          event.sender.send('ai:step', step)
        , loc)
        progress.pushPhase('waiting')
        try {
          const systemMsg: ChatMessage = {
            role: 'system',
            content:
              loc === 'en'
                ? `You are a senior ${label} expert who diagnoses and fixes every error in the ${kindLabel} in one pass. ` +
                  'Answer concisely and actionably; never invent table names, column names, or keywords; ' +
                  'the corrected SQL must resolve all listed issues and run successfully.'
                : `你是资深 ${label} 专家，擅长一次性诊断并修好${kindLabel}里的全部错误。` +
                  '回答简洁、可直接操作；严禁臆造表名、字段名或关键字；' +
                  '修正 SQL 必须同时解决所有已列出的问题，且能直接执行成功。'
          }
          const messages: ChatMessage[] = [systemMsg, { role: 'user', content: prompt }]
          const first = await withAbort(controller.signal, () =>
            completeWithCache({
              namespace: connId,
              dbType: type,
              llm: effectiveLlm,
              messages,
              contextWindow: activeContextWindow(),
              tools: [],
              signal: controller.signal,
              onDelta: (delta) => progress.pushDelta(delta)
            })
          )
          if (first.fromCache) {
            event.sender.send('ai:step', {
              type: 'info',
              text: trIpc('缓存命中，跳过模型调用', 'Cache hit, skipped model call'),
              time: Date.now()
            } as AgentStep)
          }
          const completion = first.completion
          let answer = completion.content || trIpc('（模型未返回分析内容）', '(the model returned no analysis)')

          // 二次复核：模型给出的「修正后 SQL」再跑一次确定性诊断。
          // 若仍引用了不存在的表/字段或还有关键字拼错，自动回灌让模型重写一次，
          // 避免用户点「立即执行」又撞上下一个错误（只重试一轮，防止死循环）。
          if (diagnosis && schemas.length > 0) {
            const suggested = extractSuggestedSql(answer, sql)
            if (suggested) {
              const recheck = diagnoseSql({
                sql: suggested,
                error: '',
                realTables,
                schemas,
                locale: loc
              })
              if (recheck.hasIssues) {
                const fixPrompt =
                  loc === 'en'
                    ? `Your previous "Corrected SQL" still has the following problems after programmatic review. Rewrite it:\n\n` +
                      recheck.facts +
                      '\n\nOutput the full structure again: 1) Verification 2) Root cause and fixes 3) Corrected SQL, ' +
                      'where item 3 is still exactly one code block, and make sure the SQL runs successfully.'
                    : `你上一条回答里「修正后的 SQL」经程序复核仍存在以下问题，请重写一版：\n\n` +
                      recheck.facts +
                      '\n\n请按 1）核对结果 2）错误原因与修改建议 3）修正后的 SQL 的完整结构重新输出，' +
                      '第 3 项仍只给一个代码块，并确保这条 SQL 能直接执行成功。'
                const retryMessages: ChatMessage[] = [
                  ...messages,
                  { role: 'assistant', content: answer },
                  { role: 'user', content: fixPrompt }
                ]
                const retry = await withAbort(controller.signal, () =>
                  completeWithCache({
                    namespace: connId,
                    dbType: type,
                    llm: effectiveLlm,
                    messages: retryMessages,
                    contextWindow: activeContextWindow(),
                    tools: [],
                    signal: controller.signal
                  })
                )
                if (retry.fromCache) {
                  event.sender.send('ai:step', {
                    type: 'info',
                    text: trIpc('缓存命中，跳过模型调用', 'Cache hit, skipped model call'),
                    time: Date.now()
                  } as AgentStep)
                }
                if (retry.completion.content) answer = retry.completion.content
              }
            }
          }
          progress.finish()
          return ok(answer)
        } finally {
          endExecution(connId, controller)
        }
      } catch (e: any) {
        if (e?.name === 'AbortError' || /已被手动停止/.test(e?.message ?? '')) {
          return fail(trIpc('错误分析已被手动停止', 'Error analysis stopped manually'))
        }
        return fail(e?.message ?? String(e))
      }
    }
  )

  // 暴露 AI 模型列表与当前选中模型（含 apiKey，供执行窗口下拉使用）
  ipcMain.handle('app:aiDefaults', async () => {
    const persisted = loadAiConfig()
    const active = persisted.models.find((m) => m.id === persisted.activeId)
    return ok({
      models: persisted.models,
      activeId: persisted.activeId,
      groups: persisted.groups || [],
      apiKey: active?.apiKey || '',
      baseURL: active?.baseURL || '',
      model: active?.model || ''
    })
  })

  // 启动自动导入：免费模型（Kilo）+ 全部 WorkBuddy 账号；只新增缺失项，失败静默。
  // 同时返回「目录清单」（含账号与模型数），让界面在目录下暂时没有模型时也能把目录显示出来。
  ipcMain.handle('app:autoImportChannels', async () => {
    let freeCount = 0
    try {
      const rows = await fetchFreeModels()
      const cfg = loadAiConfig()
      const r = mergeChannelModels(
        cfg.models,
        rows.map((x) => ({ id: x.id, name: x.name, contextWindow: x.contextWindow, maxOutput: x.maxOutput })),
        { group: FREE_MODEL_GROUP, baseURL: FREE_MODEL_BASE_URL, apiKey: '', channelKey: 'free' }
      )
      if (r.added > 0 || r.grouped > 0) saveAiConfig({ models: r.models, activeId: cfg.activeId, groups: cfg.groups })
      freeCount = r.models.filter((m) => m.channelKey === 'free').length
    } catch {
      freeCount = 0
    }

    const workbuddy: Array<{ accountId: string; nickname: string; domain: string; name: string; count: number }> = []
    try {
      // 「多账号」口径必须与刷新一致：统计全部凭据记录（含已过期），
      // 否则同一台机器启动时按未过期数命名成「WorkBuddy」、刷新后又变成
      // 「WorkBuddy（账号：xxx）」，导致新旧目录并存。
      const allCreds = (await discoverCredentials()).filter((c) => c.accessToken)
      const multi = allCreds.length > 1
      for (const cred of allCreds) {
        if (isExpired(cred)) {
          // 凭据已过期：不登记目录、不显示在列表里（重新登录后自然会回来）
          continue
        }
        const name = workbuddyGroupName(cred.nickname, multi)
        let count = 0
        try {
          const models = await fetchWorkbuddyModels(cred)
          const cfg = loadAiConfig()
          const r = mergeChannelModels(
            cfg.models,
            models.map((m) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow, maxOutput: m.maxOutput, badges: m.badges, description: m.description, iconUrl: m.iconUrl })),
            { group: name, baseURL: chatBaseOf(cred.domain), apiKey: cred.accessToken, channelKey: 'wb:' + cred.accountId }
          )
          if (r.added > 0 || r.grouped > 0) saveAiConfig({ models: r.models, activeId: cfg.activeId, groups: cfg.groups })
          count = r.models.filter((m) => m.channelKey === 'wb:' + cred.accountId).length
        } catch {
          count = 0
        }
        workbuddy.push({ accountId: cred.accountId, nickname: cred.nickname, domain: cred.domain, name, count })
      }
    } catch {
      // 无凭据等情况：保持空数组
    }

    return ok({
      free: { name: FREE_MODEL_GROUP, count: freeCount },
      workbuddy
    })
  })

  // 保存文本到本地文件（转存 SQL 等）：弹出系统「另存为」对话框并写入
  ipcMain.handle(
    'app:saveTextFile',
    async (
      event: IpcMainInvokeEvent,
      content: string,
      defaultFilename: string
    ) => {
      try {
        if (typeof content !== 'string') return fail(trIpc('没有可保存的内容', 'Nothing to save'))
        const win = BrowserWindow.fromWebContents(event.sender)
        const result = await dialog.showSaveDialog(win!, {
          title: trIpc('保存 SQL 文件', 'Save SQL file'),
          defaultPath: defaultFilename || 'export.sql',
          filters: [
            { name: trIpc('SQL 文件', 'SQL file'), extensions: ['sql'] },
            { name: trIpc('文本文件', 'Text file'), extensions: ['txt'] },
            { name: trIpc('所有文件', 'All files'), extensions: ['*'] }
          ]
        })
        if (result.canceled || !result.filePath) return ok({ saved: false })
        await fs.writeFile(result.filePath, content, 'utf-8')
        return ok({ saved: true, path: result.filePath })
      } catch (e: any) {
        return fail(e?.message ?? String(e))
      }
    }
  )

  // 导出查询结果为 Excel（.xlsx）：弹出系统另存为对话框，生成并写入工作簿
  ipcMain.handle(
    'app:exportExcel',
    async (
      event: IpcMainInvokeEvent,
      columns: string[],
      rows: any[],
      defaultFilename?: string
    ) => {
      try {
        if (!Array.isArray(rows) || !rows.length) return fail(trIpc('没有可导出的数据', 'No data to export'))
        if (!Array.isArray(columns)) columns = []
        const win = BrowserWindow.fromWebContents(event.sender)
        const result = await dialog.showSaveDialog(win!, {
          title: trIpc('导出 Excel', 'Export Excel'),
          defaultPath: defaultFilename || excelFilename(),
          filters: [
            { name: trIpc('Excel 工作簿', 'Excel workbook'), extensions: ['xlsx'] },
            { name: trIpc('所有文件', 'All files'), extensions: ['*'] }
          ]
        })
        if (result.canceled || !result.filePath) return ok({ saved: false })
        const buffer = buildExcelBuffer(columns, rows)
        await fs.writeFile(result.filePath, buffer)
        return ok({ saved: true, path: result.filePath })
      } catch (e: any) {
        return fail(e?.message ?? String(e))
      }
    }
  )

  // 用系统默认应用打开本地文件（转存 SQL 保存后的「打开」）
  ipcMain.handle('app:openPath', async (_e, filePath: string) => {
    try {
      if (typeof filePath !== 'string' || !filePath) return fail(trIpc('文件路径无效', 'Invalid file path'))
      if (!fsSync.existsSync(filePath)) return fail(trIpc('文件不存在或已被移动', 'File not found or has been moved'))
      const { shell } = await import('electron')
      await shell.openPath(filePath)
      return ok({ opened: true, path: filePath })
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 持久化模型列表（多模型管理，记住设置）
  ipcMain.handle('ai:saveModels', async (_e, list: { models: any[]; activeId: string; groups?: any[] }) => {
    try {
      const models = Array.isArray(list?.models) ? list.models : []
      const activeId = models.some((m) => m.id === list?.activeId)
        ? list.activeId
        : models[0]?.id || ''
      const groups = Array.isArray(list?.groups)
        ? list.groups.filter((g: any) => g && typeof g.id === 'string' && typeof g.name === 'string')
        : []
      // 等待落盘完成后再返回，避免渲染层紧接着读盘读到旧数据
      await saveAiConfig({ models, activeId, groups })
      return ok(true)
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  /** 以远程清单整组重建某渠道目录；返回新增数。activeId 失效时按同名 model 恢复 */
  const rebuildChannel = (
    group: string,
    baseURL: string,
    apiKey: string,
    entries: ChannelEntry[],
    channelKey?: string
  ): number => {
    const cfg = loadAiConfig()
    const r = rebuildGroupModels(cfg.models, entries, {
      group,
      baseURL,
      apiKey,
      channelKey,
      activeModelId: cfg.activeId
    })
    saveAiConfig({ models: r.models, activeId: r.activeId, groups: cfg.groups })
    return r.added
  }

  // 刷新免费模型目录（Kilo 免密公共网关，整组重建）
  ipcMain.handle('ai:refreshFreeModels', async () => {
    try {
      const rows = await fetchFreeModels()
      const entries: ChannelEntry[] = rows.map((r) => ({
        id: r.id,
        name: r.name,
        contextWindow: r.contextWindow,
        maxOutput: r.maxOutput
      }))
      const cfg = loadAiConfig()
      const added = rebuildChannel(FREE_MODEL_GROUP, FREE_MODEL_BASE_URL, '', entries, 'free')
      const after = loadAiConfig()
      return ok({
        added,
        name: FREE_MODEL_GROUP,
        count: after.models.filter((m) => m.channelKey === 'free').length
      })
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 刷新单个 WorkBuddy 账号目录：只重建该账号的组，不影响其它目录与账号
  ipcMain.handle('ai:refreshWorkbuddyAccount', async (_e, accountId: string) => {
    try {
      if (!accountId) return fail(trIpc('缺少账号标识', 'Missing account id'))
      const creds = (await discoverCredentials()).filter((c) => c.accessToken)
      const cred = creds.find((c) => c.accountId === accountId)
      if (!cred) return fail(trIpc('未找到该 WorkBuddy 账号的凭据，请先在 DSH 的 WorkBuddy 插件里登录', 'No credentials found for this WorkBuddy account; please sign in via the DSH WorkBuddy plugin first'))
      if (isExpired(cred)) return fail(trIpc('该 WorkBuddy 凭据已过期，请在 WorkBuddy 重新登录后再刷新', 'WorkBuddy credentials expired; please sign in again before refreshing'))
      const models = await fetchWorkbuddyModels(cred)
      const name = workbuddyGroupName(cred.nickname, creds.length > 1)
      const baseURL = chatBaseOf(cred.domain)
      const added = rebuildChannel(
        name,
        baseURL,
        cred.accessToken,
        models.map((m) => ({ id: m.id, name: m.name, contextWindow: m.contextWindow, maxOutput: m.maxOutput, badges: m.badges, description: m.description, iconUrl: m.iconUrl })),
        'wb:' + cred.accountId
      )
      const after = loadAiConfig()
      return ok({
        added,
        name,
        accountId: cred.accountId,
        nickname: cred.nickname,
        domain: cred.domain,
        count: after.models.filter((m) => m.channelKey === 'wb:' + cred.accountId).length
      })
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 读取某账号的积分余量（目录悬停时按需拉取）
  ipcMain.handle('ai:workbuddyCredits', async (_e, accountId: string) => {
    try {
      if (!accountId) return fail(trIpc('缺少账号标识', 'Missing account id'))
      const creds = (await discoverCredentials()).filter((c) => c.accessToken)
      const cred = creds.find((c) => c.accountId === accountId)
      if (!cred) return fail(trIpc('未找到该 WorkBuddy 账号的凭据，请先在 DSH 的 WorkBuddy 插件里登录', 'No credentials found for this WorkBuddy account; please sign in via the DSH WorkBuddy plugin first'))
      if (isExpired(cred)) return fail(trIpc('该 WorkBuddy 凭据已过期，请在 WorkBuddy 重新登录后再查询积分', 'WorkBuddy credentials expired; please sign in again before querying credits'))
      const credits = await fetchWorkbuddyCredits(cred)
      return ok({
        accountId: cred.accountId,
        nickname: cred.nickname,
        domain: cred.domain,
        total: credits.total,
        expiringSoon: credits.expiringSoon,
        packages: credits.packages
      })
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 切换当前执行任务使用的模型
  ipcMain.handle('ai:setActiveModel', async (_e, modelId: string) => {
    try {
      const cfg = loadAiConfig()
      if (!cfg.models.some((m) => m.id === modelId)) return fail(trIpc('模型不存在', 'Model not found'))
      cfg.activeId = modelId
      saveAiConfig(cfg)
      return ok(true)
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // 测试某个大模型配置是否可用（发起一次最小对话）
  ipcMain.handle('ai:testModel', async (_e, llm: LLMOptions, uiLocale?: string) => {
    try {
      const loc = uiLocale === 'en' ? 'en' : 'zh-CN'
      // 强制走流式：WorkBuddy 等部分上游拒绝非流式请求（返回 code 11101）。
      // 提示词随界面语言走：英文界面下回显也必须英文，否则模型可能用中文应答。
      const completion = await chatWithTools(
        withMaxOutput(llm),
        [
          {
            role: 'user',
            content:
              loc === 'en'
                ? 'Reply with exactly this text and nothing else: Connection OK'
                : '请只回复这四个字，不要输出其它内容：连接正常'
          }
        ],
        [],
        { onDelta: () => {} }
      )
      const text = (completion.content || '').trim()
      return ok({ ok: true, message: text ? trIpc('连接成功：', 'Connected: ') + text.slice(0, 40) : trIpc('连接成功', 'Connected') })
    } catch (e: any) {
      return fail(e?.message ?? String(e))
    }
  })

  // Windows 无边框窗口控制（仅 Windows 生效）
  ipcMain.handle('win:minimize', async (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.minimize()
    return ok(true)
  })
  ipcMain.handle('win:toggleMaximize', async (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return ok(false)
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return ok(!win.isMaximized())
  })
  ipcMain.handle('win:close', async (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.close()
    return ok(true)
  })
}
