import { create } from 'zustand'
import { api } from './api'
import { hasAiKey, isContinueCommand, buildContinuePrompt } from './util'
import { extractSuggestedSql } from './sqlExtract'
import { shouldSkipAiAnalysis } from './sqlError'
import { normalizeDbType, isSqlConn, looksLikeDirectCommand } from './connType'
import { newRunId, mergeStep, lastRunId, taskDoneText } from './agentSteps'
import { type Locale, loadLocale, applyLocale, setCurrentLocale, translate, t as tr } from './i18n'
import {
  isSingleTableQuery, extractSingleTable, matchColumns, coerceValue,
  buildUpdatePlan, buildInsertSql, buildDeleteSql, errorColumn,
  selectColumnNames, deriveDraftColumns,
  type MatchedColumn
} from '../electron/rowEdit'
import { extractReferencedTables } from '../electron/sqlDiagnose'
import { tableSignature } from '../electron/tableSignature'
import { splitSqlStatements } from '../electron/sqlSplit'
import { validateSqlScript } from '../electron/sqlValidate'
import type {
  ConnectionProfile,
  QueryResult,
  TableInfo,
  AgentStep,
  PendingAction,
  AiConfig,
  ModelConfig,
  ModelGroup,
  ModelList,
  TokenUsage,
  TableSchema,
  Attachment,
  ThemeMode,
  SortSpec,
  FilterRule
} from './types'
import { FREE_MODEL_BASE_URL, FREE_MODEL_GROUP, WORKBUDDY_CN_BASE_URL, WORKBUDDY_GLOBAL_BASE_URL } from './types'

/** 主题持久化键名与应用入口的 data-theme 属性 */
const THEME_KEY = 'cylinx:theme'

function loadTheme(): ThemeMode {
  try {
    return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

function applyTheme(t: ThemeMode) {
  try {
    document.documentElement.setAttribute('data-theme', t)
  } catch {
    /* 非浏览器环境（测试）忽略 */
  }
}

/** 工作区标签：一个标签内同时承载 AI 对话与结果展示，侧栏与数据库连接共用 */
export interface WorkspaceTab {
  id: string
  title: string
}

/**
 * 数据展示区的查询结果标签：每次执行查询产生一个，可独立关闭。
 * 每个标签保存自己的一套结果状态（结果集 / SQL / 分页 / 排序 / 行编辑），
 * 互不影响；全局 result* 字段始终是当前活动标签的「投影」。
 */
export interface ResultTab {
  id: string
  /** 标签标题：SQL 摘要 */
  title: string
  sql: string | null
  result: QueryResult | null
  resultError: string | null
  resultSql: string | null
  page: number
  total: number
  totalPages: number
  paged: boolean
  sort: SortSpec | null
  filters: FilterRule[]
  editable: EditableState | null
  /** 该标签是否正在执行查询（用于显示「数据查询中…」，并发时各标签独立） */
  running: boolean
  /** 冻结在左侧的列（含当前列及其前面所有列）；与 frozenRight 互斥 */
  frozenLeft: string[]
  /** 冻结在右侧的列（含当前列及其后面所有列） */
  frozenRight: string[]
}

/** 结果标签的初始值（新查询标签：空结果） */
function emptyResultTab(id: string, title: string, sql: string | null): ResultTab {
  return {
    id,
    title,
    sql,
    result: null,
    resultError: null,
    resultSql: null,
    page: 1,
    total: 0,
    totalPages: 1,
    paged: false,
    sort: null,
    filters: [],
    editable: null,
    running: false,
    frozenLeft: [],
    frozenRight: []
  }
}

/** 生成结果标签 id（时间戳 + 随机后缀，够用且无额外依赖） */
function newResultTabId(): string {
  return `rt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** 单个标签的完整工作区快照；切换标签时整体换入/换出，各标签互不干扰 */
export interface WorkspaceSnapshot {
  editorValue: string
  result: QueryResult | null
  resultError: string | null
  resultSql: string | null
  page: number
  pageSize: number
  total: number
  totalPages: number
  paged: boolean
  /** 表头排序状态（对全部数据排序）；null 为默认顺序 */
  sort: SortSpec | null
  /** 表头筛选条件（由主进程注入 WHERE） */
  filters: FilterRule[]
  /** 结果表手动调整过的列宽（按列名保存，单位 px）；未设置的列保持自动宽度 */
  columnWidths: Record<string, number>
  editable: EditableState | null
  /** 数据展示区的查询结果标签（随工作区一起保存/恢复） */
  resultTabs: ResultTab[]
  activeResultTabId: string | null
  aiSteps: AgentStep[]
  aiAnswer: string
  /** 用户确认执行过的 SQL（结果汇总展示） */
  aiConfirmedSqls: string[]
  aiSuccess: boolean
  aiPending: PendingAction | null
  aiLastSql: string | null
  aiData: { columns: string[]; rows: any[] } | null
  aiError: string | null
  aiUsage: TokenUsage | null
  aiFinishedAt: number | null
  aiRequest: string | null
  /** 本次任务命中缓存的模型调用轮数（命中即未调用大模型） */
  aiCacheHits: number
  /** 本次任务的模型调用总轮数（命中 + 真实调用） */
  aiTotalCalls: number
  aiErrorAnalysis: AiErrorAnalysis | null
  historyVersion: number
}

interface PersistedWorkspace {
  tabs: WorkspaceTab[]
  activeId: string
  snapshots: Record<string, WorkspaceSnapshot>
}

type StoreSet = (partial: Partial<State> | ((s: State) => Partial<State>)) => void

const workspaceKey = (connId: string) => `cylinx:workspace:${connId}`

function emptyWorkspaceSnapshot(): WorkspaceSnapshot {
  return {
    editorValue: 'SELECT 1;',
    result: null,
    resultError: null,
    resultSql: null,
    page: 1,
    pageSize: 100,
    total: 0,
    totalPages: 1,
    paged: false,
    sort: null,
    filters: [],
    columnWidths: {},
    editable: null,
    resultTabs: [],
    activeResultTabId: null,
    aiSteps: [],
    aiAnswer: '',
    aiConfirmedSqls: [],
    aiSuccess: false,
    aiPending: null,
    aiLastSql: null,
    aiData: null,
    aiError: null,
    aiUsage: null,
    aiFinishedAt: null,
    aiRequest: null,
    aiCacheHits: 0,
    aiTotalCalls: 0,
    aiErrorAnalysis: null,
    historyVersion: 0
  }
}

function snapshotWorkspace(s: State): WorkspaceSnapshot {
  return {
    editorValue: s.editorValue,
    result: s.result,
    resultError: s.resultError,
    resultSql: s.resultSql,
    page: s.page,
    pageSize: s.pageSize,
    total: s.total,
    totalPages: s.totalPages,
    paged: s.paged,
    sort: s.sort,
    filters: s.filters,
    columnWidths: s.columnWidths,
    editable: s.editable,
    resultTabs: s.resultTabs,
    activeResultTabId: s.activeResultTabId,
    aiSteps: s.aiSteps,
    aiAnswer: s.aiAnswer,
    aiConfirmedSqls: s.aiConfirmedSqls,
    aiSuccess: s.aiSuccess,
    aiPending: s.aiPending,
    aiLastSql: s.aiLastSql,
    aiData: s.aiData,
    aiError: s.aiError,
    aiUsage: s.aiUsage,
    aiFinishedAt: s.aiFinishedAt,
    aiRequest: s.aiRequest,
    aiCacheHits: s.aiCacheHits,
    aiTotalCalls: s.aiTotalCalls,
    aiErrorAnalysis: s.aiErrorAnalysis,
    historyVersion: s.historyVersion
  }
}

/** 把快照灌回全局状态：运行态属于应用整体，切回时一律复位 */
function applyWorkspaceSnapshot(snap: WorkspaceSnapshot): Partial<State> {
  const e = snap.editable
  return {
    ...snap,
    filters: snap.filters ?? [],
      chatScrollLocked: false,
  aiRunning: false,
    runningSql: false,
    editable: e ? { ...e, saving: false, activeRow: null, focus: null } : null,
    historyVersion: (snap.historyVersion || 0) + 1
  }
}

function loadPersistedWorkspace(connId: string): PersistedWorkspace | null {
  try {
    const raw = localStorage.getItem(workspaceKey(connId))
    if (!raw) return null
    const p = JSON.parse(raw)
    if (!Array.isArray(p.tabs) || !p.tabs.length) return null
    if (!p.tabs.every((t: any) => t && typeof t.id === 'string' && typeof t.title === 'string')) return null
    const snapshots = p.snapshots && typeof p.snapshots === 'object' ? p.snapshots : {}
    return {
      tabs: p.tabs,
      activeId: typeof p.activeId === 'string' ? p.activeId : p.tabs[0].id,
      snapshots
    }
  } catch {
    return null
  }
}

function savePersistedWorkspace(
  connId: string,
  tabs: WorkspaceTab[],
  activeId: string,
  snapshots: Record<string, WorkspaceSnapshot>
) {
  try {
    // 与会话快照一致：结果集最多留存 200 行，避免 localStorage 被大表撑爆
    const slim: Record<string, WorkspaceSnapshot> = {}
    for (const [id, snap] of Object.entries(snapshots)) {
      const copy = { ...snap }
      if (copy.result?.rows && copy.result.rows.length > 200) {
        copy.result = { ...copy.result, rows: copy.result.rows.slice(0, 200) }
      }
      if (copy.aiData?.rows && copy.aiData.rows.length > 200) {
        copy.aiData = { ...copy.aiData, rows: copy.aiData.rows.slice(0, 200) }
      }
      slim[id] = copy
    }
    localStorage.setItem(workspaceKey(connId), JSON.stringify({ tabs, activeId, snapshots: slim }))
  } catch {
    /* 存储不可用忽略，本次会话仍可用 */
  }
}

/** 把当前全局状态存入活动标签的快照（不落盘，落盘由 persistWorkspace 统一做） */
function captureActiveTab(set: StoreSet, get: () => State) {
  const s = get()
  const id = s.activeWorkspaceTabId
  if (!id) return
  set({ workspaceSnapshots: { ...s.workspaceSnapshots, [id]: snapshotWorkspace(s) } })
}

function persistWorkspace(get: () => State) {
  const s = get()
  if (!s.activeConn) return
  savePersistedWorkspace(s.activeConn.id, s.workspaceTabs, s.activeWorkspaceTabId, s.workspaceSnapshots)
}

/**
 * 连接/重连后初始化标签：优先恢复该连接持久化的标签与快照。
 * 当前全局状态来自会话历史（即上次离开时的活动标签），用它覆盖活动标签快照，
 * 避免本地存储里的旧副本盖掉最新对话。
 */
function initWorkspace(set: StoreSet, get: () => State) {
  const s = get()
  const conn = s.activeConn
  if (!conn) return
  const loaded = loadPersistedWorkspace(conn.id)
  if (loaded && loaded.tabs.length) {
    const activeId = loaded.tabs.some((t) => t.id === loaded.activeId)
      ? loaded.activeId
      : loaded.tabs[0].id
    // 活动内容以会话历史为准，但列宽只存在工作区快照里：先从本地快照取回，
    // 再用它覆盖当前快照，避免 initWorkspace 用空列宽把持久化结果冲掉。
    const savedWidths = loaded.snapshots[activeId]?.columnWidths
    const current = savedWidths ? { ...s, columnWidths: savedWidths } : s
    set({
      columnWidths: current.columnWidths,
      workspaceTabs: loaded.tabs,
      activeWorkspaceTabId: activeId,
      workspaceSnapshots: { ...loaded.snapshots, [activeId]: snapshotWorkspace(current) }
    })
  } else {
    const id = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    set({
      workspaceTabs: [{ id, title: tr('会话 {n}', { n: 1 }) }],
      activeWorkspaceTabId: id,
      workspaceSnapshots: { [id]: snapshotWorkspace(s) }
    })
  }
  persistWorkspace(get)
}

/** AI 错误分析结果（含可选的建议 SQL，可一键执行） */
export interface AiErrorAnalysis {
  sql: string
  analysis: string
}

/** 单表查询结果的可编辑行（rid 为渲染层临时标识，不是数据库主键） */
export interface EditableRow {
  rid: string
  isNew: boolean
  /** 当前显示值（含未保存的编辑） */
  values: Record<string, any>
  /** 从数据库读取时的原始值（新增行为 null） */
  original: Record<string, any> | null
  /** 已修改但尚未保存成功的列 */
  dirty: Record<string, any>
}

/** 结果集行编辑的整页状态 */
export interface EditableState {
  table: string
  schema: TableSchema | null
  matched: MatchedColumn[]
  rows: EditableRow[]
  selected: string[]
  /** 需要定位的单元格：edit=进入编辑态（新增行），error=仅高亮出错格（不再自动编辑） */
  focus: { rid: string; column: string; kind: 'edit' | 'error' } | null
  /** 当前正在编辑/聚焦的数据行；焦点离开整行时才提交这一行 */
  activeRow: string | null
  /** 每个失败行的错误信息与出错列 */
  errors: Record<string, { column: string; message: string }>
  saving: boolean
  /** 非空时表示当前结果不可编辑，界面显示原因并隐藏编辑按钮 */
  unsupported: string | null
}

/** 任务执行期间新提交、等待自动执行的任务（DSH inbox 风格：可取消/编辑/插入对话） */
export interface QueuedAiTask {
  id: string
  text: string
  attachments: Attachment[]
}

interface State {
  // 连接
  connections: ConnectionProfile[]
  activeConn: ConnectionProfile | null
  connecting: boolean
  /** 当前正在编辑/重连的连接（用于连接弹窗预填） */
  editingConn: ConnectionProfile | null
  /** 连接弹窗的错误提示（如缓存密码失效时的回退提示） */
  connErr: string
  // schema
  tables: string[]
  /** 连接未指定默认库时，可打开的数据库列表 */
  databases: string[]
  /** 是否需要先选择数据库（未指定默认库时为 true） */
  dbPickerOpen: boolean
  schemaDetail: { table: string; columns: { name: string; comment: string }[] }[]
  selectedTable: string | null
  tableInfo: TableInfo | null
  // 编辑器与结果
  editorValue: string
  result: QueryResult | null
  resultError: string | null
  /** 结果区顶部错误摘要（执行/AI 失败时显示；旧结果保留并标记失效） */
  resultBannerError: string | null
  /** 当前结果是否为「失败时保留的上一结果」（已失效） */
  resultStale: boolean
  runningSql: boolean
  // 结果集分页（数据库层分页，仅当前页数据到达渲染进程）
  /** 产生当前结果的原始 SQL（翻页时复用；分页改写只在主进程内部进行） */
  resultSql: string | null
  /** 当前页码（1 基） */
  page: number
  /** 每页条数（默认 100） */
  pageSize: number
  /** 总行数（来自 COUNT；-1 表示统计失败/未知） */
  total: number
  /** 总页数（-1 表示总行数未知） */
  totalPages: number
  /** 当前结果是否走了数据库层分页 */
  paged: boolean
  /** 表头排序状态（对全部数据排序，由主进程注入 ORDER BY）；null 为默认顺序 */
  sort: SortSpec | null
  /** 表头筛选条件（由主进程注入 WHERE）；空数组表示未筛选 */
  filters: FilterRule[]
  /** 结果表手动调整过的列宽（按列名保存，单位 px）；未设置的列保持自动宽度 */
  columnWidths: Record<string, number>
  /** 单表查询结果的行编辑状态；null 表示当前结果不可编辑 */
  editable: EditableState | null
  /** 数据展示区的查询结果标签（每次执行查询产生一个，可独立关闭） */
  resultTabs: ResultTab[]
  activeResultTabId: string | null
  /** 结果标签序号：标签统一命名为「查询 1、查询 2…」，随新建递增 */
  resultTabSeq: number
  /** 恢复工作区快照期间抑制「结果字段 → 当前结果标签」的自动同步 */
  restoringResult: boolean
  // AI
  models: ModelConfig[]
  /** 自定义模型组（下拉菜单可增删改名/排序/改色，模型可拖入切换） */
  modelGroups: ModelGroup[]
  activeModelId: string
  /** 新建模型时预选的所属组（由下拉组标题的 ＋ 设置，ModelModal 消费后清空） */
  pendingModelGroupId: string | null
  /** 当前选中模型对应的 AiConfig（供执行调用） */
  aiConfig: AiConfig
  /** 滚动锁：查询执行期间为 true，AI 对话区不自动滚动（保持用户当前查看位置） */
  chatScrollLocked: boolean
  aiRunning: boolean
  /** 最近一次任务是否成功结束（待确认写操作、失败、停止、进行中均为 false） */
  aiSuccess: boolean
  aiSteps: AgentStep[]
  aiAnswer: string
  /** 用户确认执行过的 SQL（结果汇总展示） */
  aiConfirmedSqls: string[]
  aiPending: PendingAction | null
  /** 最近一组任务实际执行的 SQL（多次 INSERT 累积，供「删除刚刚插入的数据」精确定位） */
  recentSqls: string[]
  aiLastSql: string | null
  aiData: { columns: string[]; rows: any[] } | null
  aiError: string | null
  /** 本次任务的 token 用量（模型不返回时为 null） */
  aiUsage: TokenUsage | null
  /** 本次任务完成时间戳（毫秒） */
  aiFinishedAt: number | null
  /** 触发当前结果的用户请求（供「重新执行」复用） */
  aiRequest: string | null
  /** 本次任务命中缓存的模型调用轮数（命中即未调用大模型） */
  aiCacheHits: number
  /** 本次任务的模型调用总轮数（命中 + 真实调用） */
  aiTotalCalls: number
  /** 历史恢复版本号：每次 loadAiHistory 成功后 +1，供对话面板强制滚动到最新 */
  historyVersion: number
  /** AI 错误分析（含建议 SQL，可“立即执行”） */
  aiErrorAnalysis: AiErrorAnalysis | null
  /**
   * 当前 AI 任务是「数据展示区标签改 SQL 后重跑失败」触发的纠错任务时，
   * 记录被纠错的结果标签 id；用户确认修正 SQL 后把结果【就地】写回该标签。
   * 非纠错任务为 null。不持久化（仅本轮运行态）。
   */
  aiRerunTabId: string | null
  /** AI 正在分析 SQL 错误：执行按钮据此显示「执行中」 */
  aiAnalyzingError: boolean
  /** 任务执行期间新提交的待执行任务（当前任务结束后自动依次执行） */
  aiTaskQueue: QueuedAiTask[]
  // UI
  showConnModal: boolean
  showModelModal: boolean
  editingModelId: string | null
  /** 已知目录（含暂时没有模型的目录），用于下拉展示空目录与按目录刷新 */
  knownGroups: Array<{ name: string; kind: 'free' | 'workbuddy'; accountId?: string }>
  /** 各 WorkBuddy 账号的积分余量（按需拉取并缓存） */
  credits: Record<string, { total: number; expiringSoon: number; nickname?: string; loading?: boolean; error?: string }>
  /** 界面主题：dark/light，切换即时生效并持久化 */
  theme: ThemeMode
  /** 界面语言：zh-CN/en，切换即时生效并持久化 */
  locale: Locale
  // 工作区标签（右侧 AI + 结果面板）
  workspaceTabs: WorkspaceTab[]
  activeWorkspaceTabId: string
  workspaceSnapshots: Record<string, WorkspaceSnapshot>

  // actions
  loadConnections: () => Promise<void>
  connect: (profile: ConnectionProfile, remember?: boolean) => Promise<void>
  connectSaved: (profile: ConnectionProfile) => Promise<void>
  openConnectModal: (target?: ConnectionProfile | null, err?: string) => void
  disconnect: () => Promise<void>
  deleteConnection: (id: string) => Promise<void>
  refreshTables: () => Promise<void>
  /** 加载连接下可打开的数据库列表 */
  loadDatabases: () => Promise<void>
  /** 选择要打开的数据库，随后加载该库的表 */
  selectDatabase: (database: string) => Promise<void>
  selectTable: (table: string | null) => Promise<void>
  /** 双击表名：自动查询该表全部数据（SELECT *，不带 LIMIT） */
  queryTableAll: (table: string) => Promise<void>
  /** 读取表的完整结构（编辑表/转存 SQL） */
  getTableSchema: (table: string) => Promise<TableSchema | null>
  /** 重命名表，成功后刷新表列表 */
  renameTable: (table: string, newName: string) => Promise<{ ok: boolean; error?: string }>
  /** 应用表结构变更（执行前后的结构差异），成功后刷新 */
  applyTableSchema: (
    table: string,
    before: TableSchema,
    after: TableSchema
  ) => Promise<{ ok: boolean; error?: string }>
  /** 转存 SQL：structure=仅结构；structure-data=结构+数据；data=仅数据 */
  exportTableSql: (
    table: string,
    mode?: 'structure' | 'structure-data' | 'data'
  ) => Promise<{ ok: boolean; sql?: string; rowCount?: number; error?: string }>
  /** 转存 SQL 预览（限量行，快速展示） */
  previewTableExport: (
    table: string,
    mode?: 'structure' | 'structure-data' | 'data'
  ) => Promise<{
    ok: boolean
    sql?: string
    rowCount?: number
    totalRows?: number
    hasMore?: boolean
    error?: string
  }>
  /** 保存完整转存 SQL：主进程弹另存为并分批写文件 */
  saveTableSqlFile: (
    table: string,
    mode?: 'structure' | 'structure-data' | 'data',
    defaultFilename?: string
  ) => Promise<{ ok: boolean; saved?: boolean; path?: string; rowCount?: number; error?: string }>
  setEditorValue: (v: string) => void
  submitCommand: (text: string, attachments?: Attachment[]) => Promise<void>
  /** 在途任务结束后依次自动执行队列任务（内部方法，由各任务 finally 调用） */
  drainAiTaskQueue: () => Promise<void>
  /** 执行中提交的新任务入队；取消=移除、编辑=原地替换、插入=写入对话流供手动执行 */
  enqueueAiTask: (text: string, attachments?: Attachment[]) => void
  cancelQueuedAiTask: (id: string) => void
  editQueuedAiTask: (id: string, text: string) => void
  insertQueuedAiTask: (id: string) => void
  executeSql: (sql: string, runId?: string, opts?: { tabId?: string }) => Promise<string | null>
  /** 执行 AI 错误分析给出的建议 SQL（“立即执行”按钮） */
  executeAnalyzedSql: () => Promise<void>
  /**
   * 数据展示区标签里改 SQL 后执行报错：开一个新的 AI 纠错任务。
   * 返回 false = 未启动（有任务/待确认操作在途、未配置模型、目标标签已关闭）。
   */
  startRerunFix: (tabId: string, badSql: string, errMsg: string) => Promise<boolean>
  /**
   * 把纠错重跑的结果【就地】写回触发纠错的结果标签，并切换到该标签。
   * 不新建标签、不动其它标签。
   */
  writeBackRerunResult: (tabId: string, sql: string, d: QueryResult | null) => Promise<void>
  /** 跳到结果集指定页（复用产生当前结果的原始 SQL，走数据库层分页） */
  goToPage: (page: number) => Promise<void>
  /**
   * 数据展示区：新建一个查询结果标签（每次执行查询产生），返回新标签 id。
   * initial 传入首帧结果；调用方应在拿到结果后才创建，失败不留空标签。
   */
  openResultTab: (sql?: string | null, initial?: Partial<ResultTab> | null) => string
  /** 数据展示区：局部更新某个结果标签的字段（并发查询各写各的标签） */
  patchResultTab: (id: string, patch: Partial<ResultTab>) => void
  /** 重命名结果标签（空名称保持原名称） */
  renameResultTab: (id: string, title: string) => void
  /** 数据展示区：切换到指定结果标签 */
  selectResultTab: (id: string) => void
  /** 数据展示区：关闭指定结果标签 */
  closeResultTab: (id: string) => void
  closeResultTabs: (ids: string[]) => void
  /** 重新执行当前查询 SQL 刷新结果（删除数据后保持表格与数据库一致） */
  refreshResult: (force?: boolean) => Promise<void>
  /** 修改每页条数并回到第一页 */
  setPageSize: (size: number) => Promise<void>
  /** 表头排序：对全部数据按列升/降序重新取第 1 页；传 null 移除排序恢复默认 */
  setSort: (sort: SortSpec | null) => Promise<void>
  /** 表头筛选：应用条件列表（空数组清除），重新取第 1 页 */
  applyFilters: (next: FilterRule[]) => Promise<void>
  /** 清除当前结果的全部筛选条件 */
  clearFilters: () => Promise<void>
  /** 手动调整结果表列宽；width 传 null 表示恢复自动宽度 */
  setColumnWidth: (column: string, width: number | null) => void
  /** 重新识别当前结果是否单表查询并加载表结构（执行/翻页后自动调用） */
  syncEditable: () => Promise<void>
  /** 标记当前聚焦的数据行 */
  setEditableActiveRow: (rid: string) => void
  /** 输入过程中实时更新草稿（dirty），使「放弃更改」立即可用；不触发保存 */
  updateCellDraft: (rid: string, column: string, value: string) => void
  /** 取消单元格编辑：把值还原为数据库原值（Escape） */
  cancelCellEdit: (rid: string, column: string) => void
  /** 焦点离开整行时提交：一次性保存该行所有修改，失败时保留错误与草稿 */
  commitRow: (rid: string) => Promise<void>
  /** 在末尾新增一行并聚焦首个可编辑单元格 */
  addEditableRow: () => void
  toggleRowSelected: (rid: string) => void
  toggleAllSelected: () => void
  /** 批量删除勾选行，逐行执行后刷新当前页 */
  deleteSelectedRows: () => Promise<void>
  /** 放弃所有新增/删除/修改，重新查询当前页 */
  discardEdits: () => Promise<void>
  runAgentTask: (request: string, runId?: string, attachments?: Attachment[]) => Promise<void>
  loadModels: () => Promise<void>
  setActiveModel: (id: string) => Promise<void>
  saveModels: (list: ModelList) => Promise<void>
  /** 模型组管理 */
  addModelGroup: (name: string) => void
  renameModelGroup: (id: string, name: string) => void
  deleteModelGroup: (id: string) => void
  setModelGroupColor: (id: string, color?: string) => void
  /** 模型组拖动排序：把 sourceId 组放到 targetId 组之前（targetId 为空则放到末尾） */
  reorderModelGroup: (sourceId: string, targetId: string | null) => void
  /** 把模型移入指定组（null = 未分组）；内置渠道模型禁止移动 */
  moveModelToGroup: (modelId: string, groupId: string | null) => void
  /** 组内模型重排：把 sourceId 放到 targetId 之前（targetId 为空则放到末尾） */
  reorderModelsInGroup: (sourceId: string, targetId: string | null, groupId: string | null) => void
  approveAi: () => Promise<void>
  /** 多条写操作逐条确认：runToolCallIds 为要执行的 toolCallId 集合 */
  approveAiSelected: (runToolCallIds: string[]) => Promise<void>
  /** 多表批量操作：勾选表后一次生成 SQL 并执行 */
  approveTableBatch: (operation: 'truncate' | 'delete' | 'drop', tables: string[]) => Promise<void>
  cancelAi: () => void
  /** 手动停止当前正在执行的 SQL 查询 / AI 任务 / 写操作确认执行 */
  stopExecution: () => Promise<void>
  resetAi: () => Promise<void>
  clearAi: () => void
  /** 把当前连接的 AI 对话流持久化到磁盘（渲染层持有展示流，主进程持有 agent 历史） */
  persistAi: () => Promise<void>
  /** 重连时恢复该连接的 AI 对话流 */
  loadAiHistory: (connId: string) => Promise<void>
  setShowConnModal: (v: boolean) => void
  setShowModelModal: (v: boolean) => void
  /** 打开新增模型弹窗并预选所属组 */
  openModelModalForGroup: (groupId: string) => void
  setPendingModelGroupId: (id: string | null) => void
  openModelModalForEdit: (id: string) => void
  /** 启动时自动导入免费模型 + 全部 WorkBuddy 账号，返回目录清单 */
  autoImportChannels: () => Promise<{
    free: { name: string; count: number }
    workbuddy: Array<{ accountId: string; nickname: string; domain: string; name: string; count: number }>
  }>
  /** 刷新「Our Free Model」目录（只影响该目录） */
  refreshFreeModels: () => Promise<{ added: number; name: string; count: number }>
  /** 刷新单个 WorkBuddy 账号目录（只影响该账号的目录） */
  refreshWorkbuddyAccount: (accountId: string) => Promise<{
    added: number
    name: string
    accountId: string
    nickname: string
    domain: string
    count: number
  }>
  /** 按需读取某 WorkBuddy 账号的积分余量（有缓存不重复请求） */
  loadCredits: (accountId: string) => Promise<void>
  /** 切换界面主题：即时写入 data-theme 并持久化 */
  setTheme: (t: ThemeMode) => void
  /** 切换界面语言：即时写入 document.lang 并持久化；当前任务结束后生效 */
  setLocale: (l: Locale) => void
  /** 翻译当前界面语言的文案 */
  t: (zh: string, vars?: Record<string, string | number | boolean | null | undefined>) => string
  /** 新增工作区标签（新标签拥有独立的空白 AI 对话与结果区） */
  addWorkspaceTab: () => Promise<void>
  /** 删除工作区标签；删掉最后一个时改为清空该标签，右侧始终保留一个工作区 */
  removeWorkspaceTab: (id: string) => Promise<void>
  /** 批量关闭标签（右键菜单：关闭其它/左侧/右侧/全部） */
  closeWorkspaceTabs: (ids: string[]) => Promise<void>
  /** 切换标签：先把当前状态存入快照，再把目标标签快照灌回 */
  selectWorkspaceTab: (id: string) => Promise<void>
  /** 重命名标签（双击标签标题） */
  renameWorkspaceTab: (id: string, title: string) => void
}

/** 更新已知目录列表：同名同账号的目录原位替换，新目录追加到末尾（避免刷新后顺序跳动） */
function upsertGroup(
  list: Array<{ name: string; kind: 'free' | 'workbuddy'; accountId?: string }>,
  next: { name: string; kind: 'free' | 'workbuddy'; accountId?: string }
): Array<{ name: string; kind: 'free' | 'workbuddy'; accountId?: string }> {
  const idx = list.findIndex(
    (g) => g.name === next.name && g.kind === next.kind && g.accountId === next.accountId
  )
  if (idx >= 0) {
    const copy = list.slice()
    copy[idx] = next
    return copy
  }
  return [...list, next]
}

/** 从选中的模型构造 AiConfig */
function llmFromModel(m: ModelConfig | undefined): AiConfig {
  return {
    apiKey: m?.apiKey || '',
    baseURL: m?.baseURL || '',
    model: m?.model || '',
    maxOutput: m?.maxOutput
  }
}

/** 当前选中模型的上下文窗口（token）；缺省 undefined，由主进程回退到默认值 */
function contextWindowOf(s: State): number | undefined {
  const m = s.models.find((x) => x.id === s.activeModelId)
  return m && typeof m.contextWindow === 'number' && m.contextWindow > 0
    ? m.contextWindow
    : undefined
}

/** 已被手动停止的执行是否已向界面播报，避免重复提示（以 SQL/请求文本为键） */
const stoppedNotified = new Set<string>()

/**
 * 非查询（写）操作执行后，决定是否更新右侧数据展示区：
 * - 写操作涉及的表 与 当前结果集涉及的表【无交集】→ 保留原结果（不清空）
 * - 有交集 → 用写操作结果替换（让用户看到受影响的最新状态）
 * currentSqls 是「当前结果集可能对应的 SQL」候选（直接执行的 SQL、AI 任务最后执行的 SQL），
 * 任一能解析出表即可用于判断交集。
 */
function shouldReplaceResultOnWrite(
  currentResult: QueryResult | null,
  currentSqls: Array<string | null | undefined>,
  writeSqls: string[]
): boolean {
  if (!currentResult?.hasResult) return true // 当前没有可保留的结果集
  const resultTables = new Set<string>()
  for (const sql of currentSqls) {
    if (!sql) continue
    for (const t of extractReferencedTables(sql)) resultTables.add(t.toLowerCase())
  }
  if (resultTables.size === 0) return true // 解析不出表：无法判断，保守替换
  for (const sql of writeSqls) {
    for (const t of extractReferencedTables(sql)) {
      if (resultTables.has(t.toLowerCase())) return true
    }
  }
  return false
}

/** 当前是否有执行被手动停止（执行入口在 await 返回后检查该标记） */
let executionStopped = false

/** 复位停止标记（每次新执行开始前调用） */
function clearStopped(): void {
  executionStopped = false
}

/** 由 stopExecution 置位，通知所有在途执行其已被手动停止 */
function markStopped(): void {
  executionStopped = true
}

/**
 * 手动停止当前执行：
 * - 向主进程发送取消信号，真正中断 SQL 查询 / AI 推理 / 写操作执行；
 * - 置位停止标记，在途的 executeSql / runAgentTask / approveAi 会在 await 返回后感知并结束；
 * - 运行态由各执行入口的 finally 复位（或在无在途执行时立即复位）。
 */
async function stopExecutionInternal(
  set: (fn: Partial<State> | ((s: State) => Partial<State>)) => void,
  get: () => State
): Promise<void> {
  const conn = get().activeConn
  // AI 任务运行或错误分析阶段都可停止：错误分析期间也要置位停止标记，
  // 让 explainError 返回后能被 executionStopped 拦截。
  if (!conn || (!get().aiRunning && !get().aiAnalyzingError)) return
  markStopped()
  try {
    await api.db.cancel(conn.id)
    await api.ai.cancel(conn.id)
  } catch {
    // 取消通道失败不阻塞运行态复位
  }
}


/** 由查询结果构造带临时行号的编辑副本 */
function makeEditableRows(rows: any[], seq: number): { rows: EditableRow[]; seq: number } {
  let n = seq
  const out = rows.map((r) => {
    const copy = { ...r }
    n++
    return {
      rid: `row-${n}`,
      isNew: false,
      values: copy,
      original: { ...copy },
      dirty: {}
    }
  })
  return { rows: out, seq: n }
}

/** 主表是否为 SQL 类连接（Redis/Mongo 不支持行编辑） */
function editableDbType(conn: ConnectionProfile | null): boolean {
  return isSqlConn(conn)
}


/** 按数据库类型给表名加引用符（SQL Server 用 []，MySQL 用反引号，其余用双引号） */
function quoteTableName(dbType: string, table: string): string {
  if (dbType === 'sqlserver') return `[${table}]`
  if (dbType === 'mysql') return `\`${table}\``
  return `"${table}"`
}

/** 把一条 SQL 加入最近执行列表：按内容去重，保留最新 20 条 */
function upsertRecentSql(list: string[], sql: string): string[] {
  const s = String(sql || '').trim()
  if (!s) return list
  return [...list.filter((x) => x !== s), s].slice(-20)
}

export const useStore = create<State>((set, get) => ({
  connections: [],
  activeConn: null,
  connecting: false,
  editingConn: null,
  connErr: '',
  tables: [],
  databases: [],
  dbPickerOpen: false,
  schemaDetail: [],
  selectedTable: null,
  tableInfo: null,
  editorValue: 'SELECT 1;',
  result: null,
  resultError: null,
  resultBannerError: null,
  resultStale: false,
  runningSql: false,
  resultSql: null,
  page: 1,
  pageSize: 100,
  total: 0,
  totalPages: 1,
  paged: false,
  sort: null,
  filters: [],
  columnWidths: {},
  editable: null,
  resultTabs: [],
  activeResultTabId: null,
  resultTabSeq: 0,
  restoringResult: false,
  models: [],
  modelGroups: [],
  pendingModelGroupId: null,
  activeModelId: '',
  aiConfig: { apiKey: '', baseURL: '', model: '' },
  chatScrollLocked: false,
  aiRunning: false,
  aiSuccess: false,
  aiSteps: [],
  aiAnswer: '',
  aiConfirmedSqls: [],
  aiPending: null,
  recentSqls: [],
  aiLastSql: null,
  aiData: null,
  aiError: null,
  aiUsage: null,
  aiFinishedAt: null,
  aiRequest: null,
  aiCacheHits: 0,
  aiTotalCalls: 0,
  historyVersion: 0,
  aiErrorAnalysis: null,
  aiRerunTabId: null,
  aiAnalyzingError: false,
  aiTaskQueue: [],
  showConnModal: false,
  showModelModal: false,
  knownGroups: [],
  credits: {},
  editingModelId: null,
  theme: loadTheme(),
  locale: (() => { const l = loadLocale(); setCurrentLocale(l); return l })(),
  workspaceTabs: [],
  activeWorkspaceTabId: '',
  workspaceSnapshots: {},

  async loadConnections() {
    const res = await api.db.listConnections()
    if (res.ok && res.data) set({ connections: res.data })
  },

  async connect(profile, remember = true) {
    set({ connecting: true })
    try {
      const res = await api.db.connect(profile, remember)
      if (!res.ok) throw new Error(res.error)
      const saved = res.data!
      set({
        activeConn: saved,
        result: null,
        resultError: null,
        resultSql: null,
        page: 1,
        total: 0,
        totalPages: 1,
        paged: false,
        sort: null,
        filters: [],
        columnWidths: {},
        editable: null,
        resultTabs: [],
        activeResultTabId: null,
        restoringResult: true,
        selectedTable: null,
        tableInfo: null,
        tables: [],
        databases: [],
        schemaDetail: [],
        showConnModal: false,
        editingConn: null,
        connErr: ''
      })
      set({ restoringResult: false })
      // 刷新连接列表，确保新增/重连的连接能显示在侧栏
      await get().loadConnections()
      await get().loadAiHistory(saved.id)
      // 未指定默认数据库时，先展示可打开的数据库列表，由用户选择后再加载表
      if (!saved.database) {
        await get().loadDatabases()
        set({ dbPickerOpen: true })
      } else {
        await get().refreshTables()
        set({ dbPickerOpen: false })
      }
    } finally {
      set({ connecting: false })
    }
  },

  async connectSaved(profile) {
    set({ connecting: true })
    try {
      const res = await api.db.connectSaved(profile.id)
      if (!res.ok) throw new Error(res.error)
      const saved = res.data!
      set({
        activeConn: saved,
        result: null,
        resultError: null,
        resultSql: null,
        page: 1,
        total: 0,
        totalPages: 1,
        paged: false,
        sort: null,
        columnWidths: {},
        editable: null,
        resultTabs: [],
        activeResultTabId: null,
        restoringResult: true,
        selectedTable: null,
        tableInfo: null,
        tables: [],
        databases: [],
        schemaDetail: [],
        showConnModal: false,
        editingConn: null,
        connErr: ''
      })
      set({ restoringResult: false })
      await get().loadAiHistory(saved.id)
      // 未指定默认数据库时，先展示可打开的数据库列表，由用户选择后再加载表
      if (!saved.database) {
        await get().loadDatabases()
        set({ dbPickerOpen: true })
      } else {
        await get().refreshTables()
        set({ dbPickerOpen: false })
      }
    } catch (e: any) {
      get().openConnectModal(profile, e?.message ?? String(e))
    } finally {
      set({ connecting: false })
    }
  },

  openConnectModal(target, err) {
    set({ editingConn: target ?? null, connErr: err ?? '', showConnModal: true })
  },

  async disconnect() {
    const conn = get().activeConn
    if (conn) {
      await get().persistAi()
      await api.db.disconnect(conn.id)
    }
    // 快照已由 persistAi 落盘，这里清空内存中的查询结果，断连后不再残留表格；
    // 下次重连由 loadAiHistory 恢复上次执行的结果。
    set({
      activeConn: null,
      tables: [],
      schemaDetail: [],
      selectedTable: null,
      tableInfo: null,
      result: null,
      resultError: null,
      resultSql: null,
      page: 1,
      total: 0,
      totalPages: 1,
      paged: false,
      sort: null,
      columnWidths: {},
      editable: null,
      resultTabs: [],
      activeResultTabId: null,
      restoringResult: true
    })
    set({ restoringResult: false })
    get().clearAi()
  },

  async deleteConnection(id) {
    await api.db.deleteConnection(id)
    await get().loadConnections()
  },

  async refreshTables() {
    const conn = get().activeConn
    if (!conn) return
    const res = await api.db.listTables(conn.id)
    if (res.ok && res.data) {
      set({ tables: res.data })
      // 预取各表字段（含注释），用于 SQL 自动补全与结果表头注释展示
      const detail = await Promise.all(
        res.data.map(async (t) => {
          const d = await api.db.describeTable(conn.id, t)
          return d.ok && d.data
            ? {
                table: t,
                columns: d.data.columns.map((c) => ({ name: c.name, comment: c.comment }))
              }
            : { table: t, columns: [] }
        })
      )
      set({ schemaDetail: detail })
    }
  },

  /** 加载连接下可打开的数据库列表 */
  async loadDatabases() {
    const conn = get().activeConn
    if (!conn) return
    const res = await api.db.listDatabases(conn.id)
    if (res.ok && res.data) set({ databases: res.data })
  },

  /** 选择要打开的数据库，随后加载该库的表 */
  async selectDatabase(database) {
    const conn = get().activeConn
    if (!conn) return
    set({
      dbPickerOpen: false,
      databases: [],
      tables: [],
      schemaDetail: [],
      selectedTable: null,
      tableInfo: null
    })
    // 更新当前连接的默认数据库（用于状态栏与后续重连）
    set({ activeConn: { ...conn, database } })
    await get().refreshTables()
  },

  async selectTable(table) {
    const conn = get().activeConn
    // 保留上一张表的字段展示区，直到新表结构返回后整体替换：
    // 中间不要置 null 卸载区域，否则表列表高度跳动会让双击表名失效。
    set({ selectedTable: table })
    if (conn && table) {
      const res = await api.db.describeTable(conn.id, table)
      if (res.ok && res.data) set({ tableInfo: res.data })
      // SQL 类数据库给出示例查询；Redis / MongoDB 给出对应的命令 / JSON 查询
      if (isSqlConn(conn)) {
        const quoted = quoteTableName(normalizeDbType(conn.type), table)
        set({ editorValue: `SELECT * FROM ${quoted} LIMIT 100;` })
      } else if (normalizeDbType(conn.type) === 'redis') {
        set({ editorValue: `TYPE ${table}` })
      } else {
        set({
          editorValue: JSON.stringify(
            { collection: table, operation: 'find', filter: {}, limit: 20 },
            null,
            2
          )
        })
      }
    }
  },

  /** 双击表名：查询全部数据（SQL：SELECT *；Redis：TYPE/KEYS；Mongo：find 全部） */
  async queryTableAll(table) {
    const conn = get().activeConn
    if (!conn || !table) return
    // 不再被 aiRunning / runningSql 阻塞：查询并发执行，互不影响
    const dbType = normalizeDbType(conn.type)
    if (isSqlConn(conn)) {
      const sql = `SELECT * FROM ${quoteTableName(dbType, table)}`
      set({ selectedTable: table, editorValue: sql })
      // 拉取表结构（与单击一致）
      const res = await api.db.describeTable(conn.id, table)
      if (res.ok && res.data) set({ tableInfo: res.data })
      await get().executeSql(sql)
    } else if (dbType === 'redis') {
      set({ selectedTable: table, editorValue: `TYPE ${table}` })
      await get().executeSql(`TYPE ${table}`)
    } else {
      const cmd = JSON.stringify({ collection: table, operation: 'find', filter: {}, limit: 0 }, null, 2)
      set({ selectedTable: table, editorValue: cmd })
      await get().executeSql(cmd)
    }
  },

  setEditorValue(v) {
    set({ editorValue: v })
  },

  /** 读取完整表结构（编辑表/转存 SQL） */
  async getTableSchema(table) {
    const conn = get().activeConn
    if (!conn) return null
    const res = await api.db.getTableSchema(conn.id, table)
    return res.ok ? (res.data ?? null) : null
  },

  /** 重命名表 */
  async renameTable(table, newName) {
    const conn = get().activeConn
    if (!conn) return { ok: false, error: tr('未连接数据库') }
    if (!newName.trim()) return { ok: false, error: tr('表名不能为空') }
    if (newName.trim() === table) return { ok: false, error: tr('新表名与当前相同，无需修改') }
    const res = await api.db.renameTable(conn.id, table, newName.trim())
    if (!res.ok) return { ok: false, error: res.error }
    // 若重命名的正是当前选中的表，同步刷新选中态与结构
    if (get().selectedTable === table) set({ selectedTable: newName.trim(), tableInfo: null })
    await get().refreshTables()
    return { ok: true }
  },

  /** 应用表结构变更 */
  async applyTableSchema(table, before, after) {
    const conn = get().activeConn
    if (!conn) return { ok: false, error: tr('未连接数据库') }
    const res = await api.db.applyTableSchema(conn.id, table, before, after)
    if (!res.ok) return { ok: false, error: res.error }
    await get().refreshTables()
    return { ok: true }
  },

  /** 转存 SQL：structure=仅结构；structure-data=结构+数据；data=仅数据 */
  async exportTableSql(table, mode = 'structure') {
    const conn = get().activeConn
    if (!conn) return { ok: false, error: tr('未连接数据库') }
    const res = await api.db.exportTableSql(conn.id, table, mode)
    if (!res.ok) return { ok: false, error: res.error }
    return { ok: true, sql: res.data?.sql ?? '', rowCount: res.data?.rowCount ?? 0 }
  },

  /** 转存 SQL 预览：只取前 N 行，避免大表一次性生成卡住界面 */
  async previewTableExport(table, mode = 'structure') {
    const conn = get().activeConn
    if (!conn) return { ok: false, error: tr('未连接数据库') }
    const res = await api.db.previewTableExport(conn.id, table, mode)
    if (!res.ok) return { ok: false, error: res.error }
    return {
      ok: true,
      sql: res.data?.sql ?? '',
      rowCount: res.data?.rowCount ?? 0,
      totalRows: res.data?.totalRows ?? -1,
      hasMore: res.data?.hasMore ?? false
    }
  },

  /** 保存完整转存 SQL：主进程弹「另存为」后分批查询并流式写文件 */
  async saveTableSqlFile(table, mode = 'structure', defaultFilename) {
    const conn = get().activeConn
    if (!conn) return { ok: false, error: tr('未连接数据库') }
    const res = await api.db.saveTableSqlFile(conn.id, table, mode, defaultFilename)
    if (!res.ok) return { ok: false, error: res.error }
    return {
      ok: true,
      saved: res.data?.saved ?? false,
      path: res.data?.path,
      rowCount: res.data?.rowCount
    }
  },

  /**
   * 统一命令入口：
   * - SQL → 直接执行，不经过大模型（过程与结果都不分析）；
   * - 自然语言 → 交由 AI Agent 处理（使用当前选中的模型）。
   */
  async submitCommand(text, attachments = []) {
    const conn = get().activeConn
    if (!conn) {
      set({ aiError: tr('请先连接数据库') })
      return
    }
    const t = text.trim()
    // 有附件时即使正文为空也允许提交（如图文提问）；完全空且无附件才拦截
    if (!t && attachments.length === 0) return
    // 当前任务/错误分析尚未结束时提交的新输入 → 进入待执行队列，不打断当前任务
    if (get().aiRunning || get().aiAnalyzingError) {
      get().enqueueAiTask(t, attachments)
      return
    }
    // 带附件一律交给 AI Agent（图片/文件需要多模态模型处理，不能当 SQL 直接执行）
    // 无附件时：Redis / MongoDB 等命令型数据库仅纯 JSON 的 Mongo 只读查询可直接执行
    const sqlLike = attachments.length === 0 && looksLikeDirectCommand(conn, t)
    // —— 续接中断任务：「继续执行任务」这种指令本身没有任务内容，
    //    模型会误以为要去数据库查「任务表」。这里把上次中断的真实请求还原出来。
    const prevRequest = get().aiRequest
    const isContinue = !sqlLike && isContinueCommand(t) &&
      !!prevRequest && !isContinueCommand(prevRequest)
    // 实际发给模型的请求：续接时用还原后的真实任务；否则用原文
    const effectiveRequest = isContinue ? buildContinuePrompt(t, prevRequest!, get().locale) : t
    // 每个任务生成唯一标识：user 气泡与该任务后续所有状态步骤共享，
    // 避免主进程按轮次生成的同名 id（llm-0 等）在跨任务时被就地更新覆盖。
    const runId = newRunId()
    // 用户气泡展示附件数量（正文可能为空，仅有附件）
    const bubbleText = attachments.length > 0
      ? (t ? `${t}\n${tr('📎 {n} 个附件', { n: attachments.length })}` : tr('📎 {n} 个附件', { n: attachments.length }))
      : t
    set((s) => ({
      aiSteps: [...s.aiSteps, { type: 'user', text: bubbleText, runId }],
      aiAnswer: '',
      aiConfirmedSqls: [],
      aiSuccess: false,
      aiPending: null,
      aiData: null,
      aiError: null,
      aiErrorAnalysis: null,
      // 用户新发起的任务不再属于「标签改 SQL 报错」的纠错上下文，清掉目标标签指针
      aiRerunTabId: null,
      // 保留上一个任务的 SQL：下一任务若说"删除刚刚插入的数据"需要用它定位
      aiUsage: null,
      aiFinishedAt: null,
      aiCacheHits: 0,
      aiTotalCalls: 0,
      // 续接时保留真实任务请求，便于「重新执行」与再次续接仍指向原任务
      aiRequest: isContinue ? prevRequest : t
    }))
    if (sqlLike) {
      // 对话框允许一次输入多条 SQL：拆分后逐条执行，每条各自创建结果标签
      const hashComments = conn.type === 'mysql'
      const parts = splitSqlStatements(t, { hashComments })
      if (parts.length <= 1) {
        await get().executeSql(t, runId)
      } else {
        // 多条 SQL 并发执行：各标签独立写入结果，不必等全部完成才显示
        await Promise.all(parts.map((part) => get().executeSql(part, runId)))
      }
    } else {
      if (!hasAiKey(get().aiConfig, get().models)) {
        set({ aiError: tr('请先在「配置模型」中添加并选择一个可用的大模型') })
        set({ showModelModal: true })
        return
      }
      await get().runAgentTask(effectiveRequest, runId, attachments)
    }
    await get().drainAiTaskQueue()
  },

  /**
   * 待执行队列：
   * - 入队：当前任务/错误分析期间的新输入，当前任务结束后自动依次执行；
   * - 取消：从队列移除，不再执行；
   * - 编辑：原地替换文本，id 不变（等价 DSH inbox.replace，保留身份）；
   * - 插入：从队列取出并作为用户气泡插入对话流，供用户编辑后手动执行（等价 DSH next-step 插入）。
   */
  enqueueAiTask(text, attachments = []) {
    const task: QueuedAiTask = {
      id: newRunId(),
      text,
      attachments: [...attachments]
    }
    set((s) => ({ aiTaskQueue: [...s.aiTaskQueue, task] }))
  },
  cancelQueuedAiTask(id) {
    set((s) => ({ aiTaskQueue: s.aiTaskQueue.filter((t) => t.id !== id) }))
  },
  editQueuedAiTask(id, text) {
    set((s) => ({
      aiTaskQueue: s.aiTaskQueue.map((t) => (t.id === id ? { ...t, text } : t))
    }))
  },
  insertQueuedAiTask(id) {
    const task = get().aiTaskQueue.find((t) => t.id === id)
    if (!task) return
    const bubbleText = task.attachments.length > 0
      ? (task.text ? `${task.text}\n${tr('📎 {n} 个附件', { n: task.attachments.length })}` : tr('📎 {n} 个附件', { n: task.attachments.length }))
      : task.text
    set((s) => ({
      aiSteps: [...s.aiSteps, { type: 'user', text: bubbleText, runId: task.id }],
      aiTaskQueue: s.aiTaskQueue.filter((t) => t.id !== id)
    }))
    void get().persistAi()
  },
  /** 在途任务结束后自动执行下一条队列任务；被执行的任务结束时其 finally 会再次调用本方法形成链式推进 */
  async drainAiTaskQueue() {
    if (get().aiRunning || get().aiAnalyzingError || get().aiPending) return
    const next = get().aiTaskQueue[0]
    if (!next) return
    set((s) => ({ aiTaskQueue: s.aiTaskQueue.filter((t) => t.id !== next.id) }))
    await get().submitCommand(next.text, next.attachments)
  },

  /**
   * 直接执行 SQL（不经过大模型）。
   * 出错时，若已配置模型则调用 AI 分析，把建议 SQL 附在“sql-analysis”步骤里，
   * 由界面提供「立即执行」按钮；过程与结果本身不经过大模型。
   */
  async executeSql(sql, runId = newRunId(), opts: { tabId?: string } = {}) {
    const conn = get().activeConn
    if (!conn) {
      set({ aiError: tr('请先连接数据库') })
      return null
    }
    const t = sql.trim()
    if (!t) return null
    clearStopped()
    const push = (step: AgentStep) =>
      set((s) => ({ aiSteps: mergeStep(s.aiSteps, { ...step, runId }) }))

    // 1) 执行前校验：SQL 类连接先做静态检查，不通过则不创建标签、不发起查询。
    //    Redis / MongoDB 命令不走 SQL 语法校验。
    if (isSqlConn(conn)) {
      const hashComments = conn.type === 'mysql'
      const v = validateSqlScript(t, { hashComments })
      if (!v.ok) {
        // 校验失败同样不碰右侧：不新建标签、不写 resultError / 错误横幅
        set({ aiError: v.error, aiSuccess: false, aiFinishedAt: Date.now() })
        push({ type: 'warn', text: tr('SQL 校验未通过：') + v.error })
        return null
      }
    }

    // 2) 发起查询。结果标签【延迟到成功时】才创建：
    //    失败不留空标签、不写 resultError，右侧已有数据一个字节都不动。
    //    opts.tabId：就地重跑指定标签（数据展示区修改 SQL 后重新执行）
    //    标签复用：本次 SQL 涉及的表与当前活动标签完全一致时，结果写进那个标签，
    //    不再新建（同一批表反复查询始终只占一个标签）。活动标签正在执行时不复用，
    //    避免并发语句互相覆盖。
    const activeTab = get().resultTabs.find((x) => x.id === get().activeResultTabId)
    const sig = tableSignature(t)
    const reuseTabId =
      opts.tabId ??
      (activeTab && !activeTab.running && !!sig && sig === tableSignature(activeTab.resultSql ?? activeTab.sql)
        ? activeTab.id
        : null)
    let tabId: string | null = reuseTabId
    // 复用标签：先标记执行中，让表格显示「数据查询中…」（失败时在 finally 清除）
    if (reuseTabId) get().patchResultTab(reuseTabId, { running: true })
    set({ aiError: null, aiSuccess: false, chatScrollLocked: true })
    const isActive = () => !!tabId && get().activeResultTabId === tabId
    try {
      const res = await api.db.queryPaged(conn.id, t, 1, get().pageSize, null, null)
      if (executionStopped) return tabId
      if (!res.ok) throw new Error(res.error)
      const d = res.data!
      // 非查询类语句（CREATE/ALTER/DROP/INSERT/UPDATE/DELETE 等）成功但没有结果集。
      // 这类语句不应创建/覆盖数据展示区的标签：旧实现无论有无结果集都会
      // openResultTab(t, patch)，于是每执行一条 DDL 就堆一个显示「等待执行命令」的空标签。
      // 无结果集时只在对话流给出「影响行数」反馈，右侧数据原样保留。
      // 注意：tabId 保持 reuseTabId（若有），让 finally 能解除开头置位的 running。
      if (!d.hasResult) {
        set({
          aiLastSql: t,
          recentSqls: upsertRecentSql(get().recentSqls, t),
          aiSuccess: true,
          aiErrorAnalysis: null
        })
        push({
          type: 'result',
          text: tr('执行成功，影响行数：{n} · {ms}ms', { n: d.affectedRows ?? 0, ms: d.durationMs })
        })
      } else {
        const page_ = d.page ?? 1
        const total_ = d.total ?? d.rows.length
        const totalPages_ = d.totalPages ?? 1
        const paged_ = d.paged ?? false
        const patch: Partial<ResultTab> = {
          running: false,
          result: d,
          resultError: null,
          resultSql: t,
          page: page_,
          total: total_,
          totalPages: totalPages_,
          paged: paged_,
          sort: null,
          filters: []
        }
        // 成功且产生结果集才落标签：复用当前活动标签（表相同）或就地重跑只更新原标签，其余新建
        if (reuseTabId) get().patchResultTab(reuseTabId, { ...patch, sql: t })
        else tabId = get().openResultTab(t, patch)
        // 只有当前活动标签才同步到全局镜像，避免并发时互相覆盖
        if (isActive()) {
          set({
            result: d,
            aiLastSql: t,
            recentSqls: upsertRecentSql(get().recentSqls, t),
            aiErrorAnalysis: null,
            aiSuccess: true,
            resultError: null,
            resultBannerError: null,
            resultStale: false,
            resultSql: t,
            page: page_,
            total: total_,
            totalPages: totalPages_,
            paged: paged_,
            sort: null,
            filters: []
          })
          set({ aiData: { columns: d.columns, rows: d.rows } })
          await get().syncEditable()
        }
        const scope = d.paged
          ? d.total >= 0
            ? tr('，共 {total} 条 / {pages} 页（本页 {rows} 条）', { total: d.total, pages: Math.max(1, d.totalPages), rows: d.rows.length })
            : tr('（本页 {rows} 条）', { rows: d.rows.length })
          : ''
        push({ type: 'result', text: tr('执行成功，返回 {rows} 行{scope} · {ms}ms', { rows: d.rows.length, scope, ms: d.durationMs }) })
      }
    } catch (e: any) {
      if (executionStopped) return null
      const errMsg = e?.message ?? String(e)
      // 失败不碰右侧：不新建/不改标签、不写 resultError 与错误横幅，旧数据原样保留
      // 失败也记录完成时间，供结果工具条展示
      set({ aiError: errMsg, aiFinishedAt: Date.now(), aiSuccess: false })
      push({ type: 'warn', text: tr('SQL 执行失败：') + errMsg })
      // 出错时的后续动作分两种场景：
      //  a) 数据展示区标签里改 SQL 后重跑失败 → 开一个新的 AI 纠错任务，在对话流里诊断并给出修正 SQL，
      //     用户确认后由 approveAi / approveAiSelected 把结果【就地】写回触发纠错的那个标签；
      //  b) 其它直接执行的 SQL 失败 → 只做一次错误分析，附「立即执行」按钮。
      // 表/列/索引已存在、CREATE INDEX 时表不存在这类错误不调用 AI：AI 无法在不改变意图的
      // 前提下修正（删掉已存在对象是破坏性操作、换表建索引等于改变目标），直接看原始报错即可。
      const skipAi = shouldSkipAiAnalysis(t, errMsg)
      if (!skipAi && opts.tabId) {
        const started = await get().startRerunFix(opts.tabId, t, errMsg)
        if (!started) {
          push({ type: 'warn', text: tr('AI 纠错任务未能启动：已有任务进行中或未配置大模型') })
        }
      } else if (!skipAi && hasAiKey(get().aiConfig, get().models)) {
        // AI 错误分析期间置位：执行按钮显示「执行中」，避免用户重复发起任务
        set({ aiAnalyzingError: true })
        push({ type: 'info', text: tr('正在调用 AI 分析错误原因…') })
        try {
          const a = await api.ai.explainError(
            conn.id,
            t,
            errMsg,
            get().aiConfig,
            normalizeDbType(conn.type),
            get().locale
          )
          if (executionStopped) return null
          if (a.ok && a.data) {
            const extracted = extractSuggestedSql(a.data, t)
            set({
              aiErrorAnalysis: { sql: extracted, analysis: a.data }
            })
            push({
              type: 'sql-analysis',
              text: a.data,
              data: { sql: extracted }
            })
          }
        } catch (e2: any) {
          if (executionStopped) return null
          push({ type: 'warn', text: tr('AI 分析失败：') + (e2?.message ?? String(e2)) })
        } finally {
          set({ aiAnalyzingError: false })
        }
      } else if (!skipAi) {
        push({ type: 'info', text: tr('（未配置大模型，无法自动分析；可在「配置模型」中添加）') })
      }
    } finally {
      set({ aiAnalyzingError: false })
      if (tabId) get().patchResultTab(tabId, { running: false })
      if (executionStopped && !stoppedNotified.has(t)) {
        stoppedNotified.add(t)
        push({ type: 'warn', text: tr('查询已被手动停止') })
      }
      set({ chatScrollLocked: false })
      await get().persistAi()
      await get().drainAiTaskQueue()
    }
    return tabId
  },

  /** 执行 AI 错误分析给出的建议 SQL（“立即执行”按钮） */
  async executeAnalyzedSql() {
    const analysis = get().aiErrorAnalysis
    if (!analysis || !analysis.sql.trim() || get().aiRunning) return
    set({ aiErrorAnalysis: null })
    // 沿用触发本次分析的任务标识，避免后续步骤被当成新任务
    await get().executeSql(analysis.sql, lastRunId(get().aiSteps))
  },

  /**
   * 数据展示区标签里修改 SQL 后执行报错：开一个新的 AI 纠错任务。
   * Agent 在对话流中核对表结构、定位原因并给出修正 SQL（用 propose_write 提交），
   * 用户确认后由 writeBackRerunResult 把结果就地写回触发纠错的那个标签。
   * @returns false = 未启动（已有任务/待确认操作在途、未配置模型、目标标签已不存在）
   */
  async startRerunFix(tabId: string, badSql: string, errMsg: string): Promise<boolean> {
    const conn = get().activeConn
    if (!conn) return false
    // 不打断在途任务，也不覆盖已挂起的待确认写操作
    if (get().aiRunning || get().aiPending) return false
    if (!hasAiKey(get().aiConfig, get().models)) {
      set({
        aiError: tr('请先在「配置模型」中添加并选择一个可用的大模型'),
        showModelModal: true
      })
      return false
    }
    if (!get().resultTabs.some((x) => x.id === tabId)) return false

    const runId = newRunId()
    const prompt =
      `${tr('用户在「数据展示区」的某个结果标签中修改了 SQL 并重新执行，执行失败。请诊断原因，并给出一条能达成同一查询意图的修正 SQL。')}\n\n` +
      `${tr('原 SQL：')}\n${badSql.trim()}\n\n` +
      `${tr('错误信息：')}\n${errMsg}\n\n` +
      `${tr('要求：1) 先用 list_tables / describe_table / sample_rows / execute_readonly_sql 核对相关表结构与字段，不要凭猜测下结论；2) 只保留一条语句，且保持用户的查询意图不变；3) 最后必须调用 propose_write 提交这条修正 SQL，并在 explanation 里说明修正点，等待用户确认；4) 用户确认后系统会把它写回当前结果标签，在此之前不要假设已经执行成功。')}`

    set((s) => ({
      aiSteps: [...s.aiSteps, { type: 'user', text: tr('修正当前结果标签的 SQL（原语句执行失败）'), runId }]
    }))
    set({
      aiAnswer: '',
      aiConfirmedSqls: [],
      aiSuccess: false,
      aiPending: null,
      aiData: null,
      aiError: null,
      aiErrorAnalysis: null,
      aiUsage: null,
      aiFinishedAt: null,
      aiCacheHits: 0,
      aiTotalCalls: 0,
      aiRerunTabId: tabId
    })
    await get().runAgentTask(prompt, runId)
    return true
  },

  /**
   * 纠错重跑的落地：把用户确认后实际执行的修正 SQL 结果【就地】写回触发纠错的结果标签，
   * 并切换到该标签、同步全局镜像。不新建标签、不动其它标签。
   */
  async writeBackRerunResult(tabId: string, sql: string, d: QueryResult | null) {
    if (!tabId || !get().resultTabs.some((x) => x.id === tabId)) return
    const n = Array.isArray(d?.rows) ? d.rows.length : 0
    get().patchResultTab(tabId, {
      running: false,
      // sql 必须一起更新：数据展示区的可编辑 SQL 文本域以标签的 sql 为准，
      // 只改 resultSql 会让编辑框继续显示用户那条错误的旧语句。
      sql,
      result: d,
      resultError: null,
      resultSql: sql,
      page: 1,
      total: n,
      totalPages: 1,
      paged: false,
      sort: null,
      filters: []
    })
    set({
      activeResultTabId: tabId,
      result: d,
      resultSql: sql,
      resultError: null,
      resultBannerError: null,
      resultStale: false,
      page: 1,
      total: n,
      totalPages: 1,
      paged: false,
      sort: null,
      filters: [],
      aiLastSql: sql,
      recentSqls: upsertRecentSql(get().recentSqls, sql),
      aiSuccess: true
    })
    if (d?.hasResult) set({ aiData: { columns: d.columns, rows: d.rows } })
    await get().syncEditable()
  },

  /**
   * 数据展示区：新建一个查询结果标签（每次执行查询产生），并清空其结果等待写入。
   * initial：首帧结果（可选）。调用方必须【拿到结果之后】才创建标签——
   * 执行失败时不留空标签、不写 resultError，右侧已有数据原样保留。
   */
  openResultTab(sql = null, initial: Partial<ResultTab> | null = null) {
    const id = newResultTabId()
    set((s) => {
      // 标签统一命名为「查询 1、查询 2…」，序号单调递增
      // 若恢复的历史标签已占用该序号则顺延，保证不重名
      const used = new Set(s.resultTabs.map((t) => t.title))
      let n = s.resultTabSeq + 1
      let title = tr('查询 {n}', { n })
      while (used.has(title)) {
        n += 1
        title = tr('查询 {n}', { n })
      }
      const tab: ResultTab = { ...emptyResultTab(id, title, sql), ...(initial ?? {}) }
      return {
        resultTabs: [...s.resultTabs, tab],
        resultTabSeq: n,
        activeResultTabId: id,
        result: tab.result ?? null,
        resultError: tab.resultError ?? null,
        resultSql: tab.resultSql ?? null,
        page: tab.page ?? 1,
        total: tab.total ?? 0,
        totalPages: tab.totalPages ?? 1,
        paged: tab.paged ?? false,
        sort: null,
        editable: null
      }
    })
    return id
  },

  /** 数据展示区：局部更新某个结果标签（并发查询时各标签独立写入，互不覆盖） */
  patchResultTab(id, patch) {
    set((s) => ({
      resultTabs: s.resultTabs.map((t) => (t.id === id ? { ...t, ...patch } : t))
    }))
  },

  /** 数据展示区：重命名结果标签（空白名称保持原名称） */
  renameResultTab(id, title) {
    const next = title.trim()
    if (!next) return
    set((s) => ({
      resultTabs: s.resultTabs.map((t) => (t.id === id ? { ...t, title: next } : t))
    }))
  },

  /** 数据展示区：切换到指定结果标签（先由订阅把当前结果写回旧标签，再恢复目标标签） */
  selectResultTab(id) {
    const s = get()
    if (id === s.activeResultTabId) return
    const tab = s.resultTabs.find((t) => t.id === id)
    if (!tab) return
    set({
      activeResultTabId: id,
      result: tab.result,
      resultError: tab.resultError,
      resultSql: tab.resultSql,
      page: tab.page,
      total: tab.total,
      totalPages: tab.totalPages,
      paged: tab.paged,
      sort: tab.sort,
      filters: tab.filters ? [...tab.filters] : [],
      editable: tab.editable ? { ...tab.editable, saving: false, activeRow: null, focus: null } : null
    })
  },

  /** 数据展示区：关闭指定结果标签；关闭活动标签时激活相邻标签并恢复其结果 */
  closeResultTab(id) {
    const s = get()
    const idx = s.resultTabs.findIndex((t) => t.id === id)
    if (idx < 0) return
    const tabs = s.resultTabs.filter((t) => t.id !== id)
    if (s.activeResultTabId !== id) {
      set({ resultTabs: tabs })
      return
    }
    const next = tabs[Math.min(idx, tabs.length - 1)]
    if (!next) {
      set({
        resultTabs: [],
        activeResultTabId: null,
        result: null,
        resultError: null,
        resultSql: null,
        page: 1,
        total: 0,
        totalPages: 1,
        paged: false,
        sort: null,
        editable: null
      })
      return
    }
    set({
      resultTabs: tabs,
      activeResultTabId: next.id,
      result: next.result,
      resultError: next.resultError,
      resultSql: next.resultSql,
      page: next.page,
      total: next.total,
      totalPages: next.totalPages,
      paged: next.paged,
      sort: next.sort,
      editable: next.editable ? { ...next.editable, saving: false, activeRow: null, focus: null } : null
    })
  },

  /** 批量关闭结果标签（右键菜单：关闭其它 / 左侧 / 右侧 / 全部） */
  closeResultTabs(ids) {
    const s = get()
    const drop = new Set(ids)
    const remain = s.resultTabs.filter((t) => !drop.has(t.id))
    if (remain.length === s.resultTabs.length) return
    // 活动标签未被关闭：只更新标签数组，全局镜像保持不变
    if (!drop.has(s.activeResultTabId ?? '')) {
      set({ resultTabs: remain })
      return
    }
    // 活动标签被关闭：优先激活右侧第一个保留标签，否则取左侧最后一个
    const idx = s.resultTabs.findIndex((t) => t.id === s.activeResultTabId)
    const next =
      s.resultTabs.slice(idx + 1).find((t) => !drop.has(t.id)) ??
      [...s.resultTabs.slice(0, idx)].reverse().find((t) => !drop.has(t.id))
    if (!next) {
      set({
        resultTabs: [],
        activeResultTabId: null,
        result: null,
        resultError: null,
        resultSql: null,
        page: 1,
        total: 0,
        totalPages: 1,
        paged: false,
        sort: null,
        editable: null
      })
      return
    }
    set({
      resultTabs: remain,
      activeResultTabId: next.id,
      result: next.result,
      resultError: next.resultError,
      resultSql: next.resultSql,
      page: next.page,
      total: next.total,
      totalPages: next.totalPages,
      paged: next.paged,
      sort: next.sort,
      editable: next.editable ? { ...next.editable, saving: false, activeRow: null, focus: null } : null
    })
  },

  /**
   * 跳到结果集指定页。复用产生当前结果的原始 SQL，由主进程按方言改写后只取当前页。
   * 翻页不触发 AI 错误分析（SQL 未变），只更新结果与分页状态。
   */
  async goToPage(page: number) {
    const s = get()
    const conn = s.activeConn
    if (!conn || !s.resultSql || s.runningSql || s.aiRunning) return
    const target = Math.max(1, Math.floor(page) || 1)
    if (s.totalPages >= 0 && target > s.totalPages) return
    set({ runningSql: true, resultError: null })
    try {
      const res = await api.db.queryPaged(conn.id, s.resultSql, target, s.pageSize, s.sort, s.filters)
      if (!res.ok) throw new Error(res.error)
      const d = res.data!
      set({
        result: d,
        page: d.page ?? target,
        total: d.total >= 0 ? d.total : s.total,
        totalPages: d.totalPages >= 0 ? d.totalPages : s.totalPages,
        paged: d.paged ?? s.paged
      })
      if (d.hasResult) set({ aiData: { columns: d.columns, rows: d.rows } })
      await get().syncEditable()
    } catch (e: any) {
      set({ resultError: e?.message ?? String(e) })
    } finally {
      set({ runningSql: false })
    }
  },

  /** 重新执行当前查询 SQL 刷新结果（当前页），保留分页与排序 */
  async refreshResult(force = false) {
    const s = get()
    const conn = s.activeConn
    if (!conn || !s.resultSql || s.runningSql) return
    if (s.aiRunning && !force) return
    set({ runningSql: true, resultError: null })
    try {
      const res = await api.db.queryPaged(conn.id, s.resultSql, s.page, s.pageSize, s.sort, s.filters)
      if (!res.ok) throw new Error(res.error)
      const d = res.data!
      set({
        result: d,
        page: d.page ?? s.page,
        total: d.total >= 0 ? d.total : s.total,
        totalPages: d.totalPages >= 0 ? d.totalPages : s.totalPages,
        paged: d.paged ?? s.paged
      })
      if (d.hasResult) set({ aiData: { columns: d.columns, rows: d.rows } })
      await get().syncEditable()
    } catch (e: any) {
      set({ resultError: e?.message ?? String(e) })
    } finally {
      set({ runningSql: false })
    }
  },

  /** 修改每页条数并回到第一页重新取数 */
  async setPageSize(size: number) {
    const n = Math.max(1, Math.min(Math.floor(size) || 100, 1000))
    set({ pageSize: n })
    await get().goToPage(1)
  },

  /**
   * 手动调整结果表列宽：只记录被拖动过的列，其它列继续按内容自动布局。
   * 列宽随工作区标签快照一起按连接持久化，切标签/重连后仍保留。
   */
  setColumnWidth(column, width) {
    const s = get()
    const next = { ...s.columnWidths }
    if (width == null || !Number.isFinite(width)) {
      if (!(column in next)) return
      delete next[column]
    } else {
      const n = Math.max(72, Math.min(1200, Math.round(width)))
      if (next[column] === n) return
      next[column] = n
    }
    set({ columnWidths: next })
    captureActiveTab(set, get)
    persistWorkspace(get)
  },

  /** 表头排序：对全部数据按列升/降序重新取第 1 页；null 移除排序恢复默认 */
  async setSort(sort: SortSpec | null) {
    const s = get()
    const conn = s.activeConn
    if (!conn || !s.resultSql || s.runningSql || s.aiRunning) return
    // 再次点击同一列同方向 → 视为移除排序（表头箭头消失）
    const effective = sort && s.sort && s.sort.column === sort.column && s.sort.dir === sort.dir
      ? null
      : sort
    set({ sort: effective, page: 1, runningSql: true, resultError: null })
    try {
      const res = await api.db.queryPaged(conn.id, s.resultSql, 1, s.pageSize, effective, s.filters)
      if (!res.ok) throw new Error(res.error)
      const d = res.data!
      set({
        result: d,
        page: d.page ?? 1,
        total: d.total >= 0 ? d.total : s.total,
        totalPages: d.totalPages >= 0 ? d.totalPages : s.totalPages,
        paged: d.paged ?? s.paged
      })
      if (d.hasResult) set({ aiData: { columns: d.columns, rows: d.rows } })
      await get().syncEditable()
    } catch (e: any) {
      set({ resultError: e?.message ?? String(e) })
    } finally {
      set({ runningSql: false })
      await get().persistAi()
    }
  },

  /**
   * 表头筛选：应用筛选条件列表（空数组表示清除）。条件由主进程注入 WHERE，
   * 对全部数据生效（与排序、分页一致），重新取第 1 页。
   */
  async applyFilters(next: FilterRule[]) {
    const s = get()
    const conn = s.activeConn
    const rules = (next ?? []).filter((f) => f && f.column && f.op)
    if (!conn || !s.resultSql || s.runningSql || s.aiRunning) return
    set({ filters: rules, page: 1, runningSql: true, resultError: null })
    try {
      const res = await api.db.queryPaged(conn.id, s.resultSql, 1, s.pageSize, s.sort, rules)
      if (!res.ok) throw new Error(res.error)
      const d = res.data!
      set({
        result: d,
        page: d.page ?? 1,
        total: d.total >= 0 ? d.total : s.total,
        totalPages: d.totalPages >= 0 ? d.totalPages : s.totalPages,
        paged: d.paged ?? s.paged
      })
      if (d.hasResult) set({ aiData: { columns: d.columns, rows: d.rows } })
      await get().syncEditable()
    } catch (e: any) {
      // 筛选改写失败（如列名歧义）：回退到第 1 页之前的状态，保留原结果与筛选条件，仅提示错误
      set({ resultError: e?.message ?? String(e), filters: s.filters, page: s.page, total: s.total, totalPages: s.totalPages, paged: s.paged })
    } finally {
      set({ runningSql: false })
      await get().persistAi()
    }
  },

  /** 清除当前结果的全部筛选条件 */
  async clearFilters() {
    await get().applyFilters([])
  },

  async syncEditable() {
    const s = get()
    const sql = s.resultSql
    const result = s.result
    const conn = s.activeConn
    if (!conn || !editableDbType(conn) || !sql || !result?.hasResult) {
      set({ editable: null })
      return
    }
    if (!isSingleTableQuery(sql)) {
      const { rows, seq } = makeEditableRows(result.rows, 0)
      void seq
      set({
        editable: {
          table: '', schema: null, matched: matchColumns(result.columns, null),
          rows, selected: [], focus: null, activeRow: null, errors: {}, saving: false,
          unsupported: tr('当前查询不是单表查询（含 JOIN / 子查询 / 聚合 / 多语句），不支持行编辑')
        }
      })
      return
    }
    const table = extractSingleTable(sql)
    if (!table) {
      set({ editable: null })
      return
    }
    let schema = s.editable?.table === table ? s.editable.schema : null
    if (!schema) {
      try {
        const r = await api.db.getTableSchema(conn.id, table)
        if (r.ok && r.data) schema = r.data
      } catch {
        schema = null
      }
    }
    if (get().resultSql !== sql) return // 期间用户又执行了别的 SQL
    const { rows, seq } = makeEditableRows(result.rows, 0)
    void seq
    set({
      editable: {
        table,
        schema,
        matched: matchColumns(result.columns, schema),
        rows,
        selected: [],
        focus: null,
        activeRow: null,
        errors: {},
        saving: false,
        unsupported: schema
          ? null
          : tr('无法读取表结构（可能是视图或权限不足），行编辑暂不可用')
      }
    })
  },

  setEditableActiveRow(rid) {
    const e = get().editable
    if (!e || e.activeRow === rid) return
    set({ editable: { ...e, activeRow: rid } })
  },

  updateCellDraft(rid, column, value) {
    const e = get().editable
    if (!e) return
    const errors = { ...e.errors }
    delete errors[rid]
    set({
      editable: {
        ...e,
        activeRow: rid,
        rows: e.rows.map((r) => r.rid === rid
          ? { ...r, values: { ...r.values, [column]: value }, dirty: { ...r.dirty, [column]: value } }
          : r),
        errors
      }
    })
  },

  cancelCellEdit(rid, column) {
    const e = get().editable
    if (!e) return
    set({
      editable: {
        ...e,
        rows: e.rows.map((r) => {
          if (r.rid !== rid) return r
          const values = { ...r.values }
          const dirty = { ...r.dirty }
          if (r.original && column in r.original) values[column] = r.original[column]
          else values[column] = null
          delete dirty[column]
          return { ...r, values, dirty }
        }),
        focus: null
      }
    })
    const cur = get().editable
    const target = cur?.rows.find((r) => r.rid === rid)
    if (cur && target?.isNew && Object.values(target.values).every((v) => v === null || v === '')) {
      set({ editable: { ...cur, rows: cur.rows.filter((r) => r.rid !== rid) } })
    }
  },

  async commitRow(rid) {
    const s = get()
    const e = s.editable
    const conn = s.activeConn
    if (!e || !conn || e.saving) return
    const row = e.rows.find((r) => r.rid === rid)
    if (!row || !Object.keys(row.dirty).length) return
    const dirtyNames = Object.keys(row.dirty)
    const dbType = normalizeDbType(conn.type)
    const typedValue = (value: any, name: string) => {
      const col = e.schema?.columns.find((c) => c.name.toLowerCase() === name.toLowerCase()) ?? null
      return coerceValue(value == null ? null : String(value), col)
    }
    const fail = (message: string, badColumn?: string) => {
      const cur = get().editable
      if (!cur) return
      set({
        editable: {
          ...cur,
          errors: { ...cur.errors, [rid]: { column: badColumn ?? dirtyNames[0], message } },
          // 失败只高亮出错格，不再自动进入编辑态；避免 blur 再次触发保存导致「错误消失+列表重载」
          focus: { rid, column: badColumn ?? dirtyNames[0], kind: 'error' },
          saving: false
        }
      })
    }
    set({ editable: { ...e, saving: true } })
    try {
      if (row.isNew) {
        const cols = deriveDraftColumns(
          s.result?.columns ?? [], selectColumnNames(s.resultSql ?? ''), e.schema
        )
        const matched = matchColumns(cols, e.schema)
        const values: Record<string, any> = {}
        for (const m of matched) {
          if (!m.editable || !m.dbName) continue
          const v = typedValue(row.values[m.name], m.dbName)
          if (v !== null && v !== '') values[m.name] = v
        }
        const hasAnyValue = Object.values(values).some((v) => v !== null && v !== '')
        if (!hasAnyValue) {
          const cur = get().editable
          if (cur) set({ editable: { ...cur, saving: false, rows: cur.rows.filter((x) => x.rid !== rid), focus: null, activeRow: null } })
          return
        }
        const { sql: insertSql, missing } = buildInsertSql(dbType, e.table, e.schema, matched, values)
        if (!insertSql) {
          fail(missing.length ? tr('缺少必填字段：{fields}', { fields: missing.join('、') }) : tr('没有可保存的数据'))
          return
        }
        const res = await api.db.query(conn.id, insertSql, false)
        if (!res.ok) throw new Error(res.error)
      } else {
        const changed: Record<string, any> = {}
        for (const name of dirtyNames) changed[name] = typedValue(row.dirty[name], name)
        const sql = buildUpdatePlan(
          dbType, e.table, e.schema, e.matched, row.original ?? {}, changed
        )
        if (!sql) {
          const cur = get().editable
          if (cur) set({ editable: { ...cur, saving: false } })
          return
        }
        const res = await api.db.query(conn.id, sql, false)
        if (!res.ok) throw new Error(res.error)
        // 普通 UPDATE 成功只更新本行草稿状态，不整页重查，避免表格闪一下重载
        const cur = get().editable
        if (cur) {
          const errors = { ...cur.errors }
          delete errors[rid]
          const applied: Record<string, any> = {}
          for (const [name, value] of Object.entries(changed)) applied[name] = value
          set({
            editable: {
              ...cur,
              rows: cur.rows.map((x) => x.rid === rid
                ? { ...x, values: { ...x.values, ...applied }, original: { ...(x.original ?? {}), ...applied }, dirty: {} }
                : x),
              errors,
              focus: null,
              activeRow: null,
              saving: false
            }
          })
        }
        return
      }
      // 新增行保存成功后重查当前页，拿到自增主键/默认值等数据库真值
      await get().discardEdits()
    } catch (err: any) {
      const msg = err?.message ?? String(err)
      const cols = row.isNew
        ? deriveDraftColumns(s.result?.columns ?? [], selectColumnNames(s.resultSql ?? ''), e.schema)
        : e.matched.map((m) => m.name)
      fail(msg, errorColumn(msg, cols) ?? dirtyNames[0])
    }
  },

  addEditableRow() {
    const s = get()
    const e = s.editable
    if (!e || !s.result || e.saving) return
    const cols = deriveDraftColumns(s.result.columns, selectColumnNames(s.resultSql ?? ''), e.schema)
    const matched = matchColumns(cols, e.schema)
    const values: Record<string, any> = {}
    for (const c of cols) values[c] = null
    const firstEditable = matched.find((m) => m.editable && !e.schema?.columns.find((c) => c.name === m.dbName)?.primaryKey)
      ?? matched.find((m) => m.editable)
    const rid = `new-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const next: EditableRow = { rid, isNew: true, values, original: null, dirty: {} }
    set({
      editable: {
        ...e,
        rows: [...e.rows, next],
        selected: [],
        focus: firstEditable ? { rid, column: firstEditable.name, kind: 'edit' } : null,
        activeRow: rid
      }
    })
  },

  toggleRowSelected(rid) {
    const e = get().editable
    if (!e) return
    const selected = e.selected.includes(rid)
      ? e.selected.filter((x) => x !== rid)
      : [...e.selected, rid]
    set({ editable: { ...e, selected } })
  },

  toggleAllSelected() {
    const e = get().editable
    if (!e) return
    const all = e.rows.length > 0 && e.selected.length === e.rows.length
    set({ editable: { ...e, selected: all ? [] : e.rows.map((r) => r.rid) } })
  },

  async deleteSelectedRows() {
    const s = get()
    const e = s.editable
    const conn = s.activeConn
    if (!e || !conn || e.saving || !e.selected.length || e.unsupported) return
    const dbType = normalizeDbType(conn.type)
    const targets = e.rows.filter((r) => e.selected.includes(r.rid))
    set({ editable: { ...e, saving: true } })
    let failed: { rid: string; message: string } | null = null
    for (const row of targets) {
      if (row.isNew) continue // 未保存的新行直接丢弃
      const sql = buildDeleteSql(dbType, e.table, e.schema, e.matched, row.original ?? row.values)
      if (!sql) { failed = { rid: row.rid, message: tr('缺少可用于定位该行的主键/唯一键，无法安全删除') }; break }
      try {
        const res = await api.db.query(conn.id, sql, false)
        if (!res.ok) throw new Error(res.error)
      } catch (err: any) {
        failed = { rid: row.rid, message: err?.message ?? String(err) }
        break
      }
    }
    if (failed) {
      const cur = get().editable
      if (cur) {
        set({
          editable: {
            ...cur, saving: false,
            errors: { ...cur.errors, [failed.rid]: { column: cur.matched[0]?.name ?? '', message: failed.message } },
            focus: { rid: failed.rid, column: cur.matched[0]?.name ?? '', kind: 'error' }
          }
        })
      }
      return
    }
    // 行已从数据库删除：丢弃本地编辑态后必须重查，否则表格仍保留删除前数据
    await get().discardEdits()
    await get().refreshResult()
  },

  async discardEdits() {
    const s = get()
    const cur = s.editable
    if (!cur) return
    // 仅勾选了行、没有任何实际数据改动：直接重置选择/错误/焦点，不必重查数据库
    const hasDataChanges = cur.rows.some((r) => r.isNew || Object.keys(r.dirty).length > 0)
    if (!hasDataChanges) {
      set({ editable: { ...cur, selected: [], focus: null, activeRow: null, errors: {}, saving: false } })
      return
    }
    const conn = s.activeConn
    if (!conn || !s.resultSql) return
    if (cur) set({ editable: { ...cur, saving: true } })
    try {
      const res = await api.db.queryPaged(conn.id, s.resultSql, s.page, s.pageSize, s.sort, s.filters)
      if (!res.ok) throw new Error(res.error)
      const d = res.data!
      set({
        result: d,
        page: d.page ?? s.page,
        total: d.total >= 0 ? d.total : s.total,
        totalPages: d.totalPages >= 0 ? d.totalPages : s.totalPages,
        paged: d.paged ?? s.paged,
        editable: null
      })
      if (d.hasResult) set({ aiData: { columns: d.columns, rows: d.rows } })
      await get().syncEditable()
    } catch (err: any) {
      set({ resultError: err?.message ?? String(err) })
      const e = get().editable
      if (e) set({ editable: { ...e, saving: false } })
    }
  },

  /** AI Agent 任务执行核心（不含用户气泡、不含 SQL 路径） */
  async runAgentTask(request, runId = newRunId(), attachments = []) {
    const conn = get().activeConn!
    clearStopped()
    // 结果标签【延迟到成功且拿到结果时】才创建：
    // 任务失败不产生空标签、不写 resultError，右侧数据展示区原样保留。
    set({ aiRunning: true, aiSuccess: false })
    const unsub = api.ai.onStep((step) => {
      // 主进程为每条步骤打上 runId；旧版本未带时以本次任务补齐。
      // mergeStep 按 (runId, id) 就地更新，杜绝跨任务同名 id 互相覆盖。
      const tagged = step.runId ? step : { ...step, runId }
      set((s) => ({ aiSteps: mergeStep(s.aiSteps, tagged) }))
      if (step.type === 'sql') set({ aiLastSql: step.text, recentSqls: upsertRecentSql(get().recentSqls, step.text) })
      if (step.data && step.data.columns) set({ aiData: step.data })
    })
    try {
      const res = await api.ai.run({
        connId: conn.id,
        request,
        llm: get().aiConfig,
        dbType: normalizeDbType(conn.type),
        locale: get().locale,
        attachments: attachments.length ? attachments : undefined,
        runId,
        contextWindow: contextWindowOf(get()),
        lastSql: get().aiLastSql,
        recentSqls: get().recentSqls
      })
      if (executionStopped) return
      if (!res.ok) throw new Error(res.error)
      const data = res.data!
      set({
        aiAnswer: data.answer,
        aiPending: data.pendingAction ?? null,
        // 有待确认的写操作时任务尚未结束，不显示「任务完成」
        aiSuccess: !data.pendingAction,
        aiData: data.data ?? get().aiData,
        aiUsage: data.usage ?? null,
        aiFinishedAt: data.finishedAt ?? Date.now(),
        aiCacheHits: data.cacheHits ?? 0,
        aiTotalCalls: data.totalCalls ?? 0
      })
      // 纠错重跑任务：结果不落到新标签，等用户确认后由 writeBackRerunResult 写回原标签
      if (!get().aiRerunTabId && !data.pendingAction && data.data) {
        // 成功且有结果：新建结果标签并写入首帧（顺带修掉旧版「标签建了但数据没进标签」的问题）
        const d = data.data
        get().openResultTab(get().aiLastSql, {
          result: { columns: d.columns, rows: d.rows, hasResult: true, durationMs: 0 },
          resultSql: get().aiLastSql,
          resultError: null
        })
      }
    } catch (e: any) {
      if (executionStopped) return
      // 失败也记录完成时间，供结果工具条展示
      const errMsg = e?.message ?? String(e)
      // 主进程抛出的固定中文错误在此翻译，避免英文界面下漏出中文
      const shownErr = errMsg === 'AI 任务已被手动停止' ? tr('AI 任务已被手动停止') : errMsg
      // 失败不碰右侧：不新建/不改标签、不写 resultError 与错误横幅
      set({ aiError: shownErr, aiFinishedAt: Date.now(), aiSuccess: false })
    } finally {
      unsub()
      if (executionStopped && !stoppedNotified.has(request)) {
        stoppedNotified.add(request)
        set((s) => ({
          aiSteps: mergeStep(s.aiSteps, { type: 'warn', text: tr('AI 任务已被手动停止'), runId })
        }))
      }
      set({ aiRunning: false })
      // 纠错任务结束但没有产生待确认方案（失败或没给修正 SQL）→ 目标标签指针失效，
      // 清掉，避免误伤下一次普通写操作的落地判断
      if (!get().aiPending) set({ aiRerunTabId: null })
      await get().persistAi()
      await get().drainAiTaskQueue()
    }
  },

  async loadModels() {
    const res = await api.app.aiDefaults()
    if (res.ok && res.data) {
      const d = res.data
      const models = d.models || []
      const activeId = d.activeId || models[0]?.id || ''
      const active = models.find((m) => m.id === activeId)
      set({
        models,
        modelGroups: d.groups || [],
        activeModelId: activeId,
        aiConfig: llmFromModel(active)
      })
    }
  },

  async setActiveModel(id) {
    await api.ai.setActiveModel(id)
    const m = get().models.find((x) => x.id === id)
    set({ activeModelId: id, aiConfig: llmFromModel(m) })
  },

  async saveModels(list) {
    // 未显式传 groups 时保留当前内存中的分组，避免编辑模型时误清空分组
    await api.ai.saveModels({ ...list, groups: list.groups ?? get().modelGroups })
    await get().loadModels()
  },

  addModelGroup(name) {
    const trimmed = name.trim()
    if (!trimmed) return
    const groups = get().modelGroups
    if (groups.some((g) => g.name === trimmed)) return // 同名组不重复创建
    void get().saveModels({
      models: get().models,
      activeId: get().activeModelId,
      groups: [...groups, { id: 'g_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: trimmed, order: groups.length }]
    })
  },
  renameModelGroup(id, name) {
    const trimmed = name.trim()
    if (!trimmed) return
    void get().saveModels({
      models: get().models,
      activeId: get().activeModelId,
      groups: get().modelGroups.map((g) => (g.id === id ? { ...g, name: trimmed } : g))
    })
  },
  deleteModelGroup(id) {
    const groups = get().modelGroups
    // 删组后组内模型移到「未分组」：清 groupId 与旧 group 字符串
    const models = get().models.map((m) => (m.groupId === id ? { ...m, groupId: undefined, group: undefined } : m))
    void get().saveModels({
      models,
      activeId: get().activeModelId,
      groups: groups.filter((g) => g.id !== id)
    })
  },
  setModelGroupColor(id, color) {
    void get().saveModels({
      models: get().models,
      activeId: get().activeModelId,
      groups: get().modelGroups.map((g) => (g.id === id ? { ...g, color } : g))
    })
  },
  reorderModelGroup(sourceId, targetId) {
    const sorted = [...get().modelGroups].sort((a, b) => a.order - b.order)
    const from = sorted.findIndex((g) => g.id === sourceId)
    if (from < 0 || sourceId === targetId) return
    const [moved] = sorted.splice(from, 1)
    const at = targetId ? sorted.findIndex((g) => g.id === targetId) : sorted.length
    sorted.splice(at < 0 ? sorted.length : at, 0, moved)
    const groups = sorted.map((g, i) => ({ ...g, order: i }))
    void get().saveModels({ models: get().models, activeId: get().activeModelId, groups })
  },
  moveModelToGroup(modelId, groupId) {
    const m = get().models.find((x) => x.id === modelId)
    // 内置渠道模型（channelKey=free 或 wb:*）不能移动
    if (!m || (m.channelKey && (m.channelKey === 'free' || m.channelKey.startsWith('wb:')))) return
    const models = get().models.map((x) =>
      x.id === modelId ? { ...x, groupId: groupId || undefined, group: undefined } : x
    )
    void get().saveModels({ models, activeId: get().activeModelId, groups: get().modelGroups })
  },
  /** 组内模型重排：把 sourceId 放到 targetId 之前（targetId 为空则放到末尾） */
  reorderModelsInGroup(sourceId, targetId, groupId) {
    const all = get().models
    const source = all.find((x) => x.id === sourceId)
    if (!source || sourceId === targetId) return
    if (source.channelKey && (source.channelKey === 'free' || source.channelKey.startsWith('wb:'))) return
    const gidOf = (m: any) => m.groupId || null
    if (gidOf(source) !== groupId) return // 只重排当前组内的模型
    // 目标必须同一组（防止把模型拖到别的组却没走 moveModelToGroup）
    if (targetId) {
      const target = all.find((x) => x.id === targetId)
      if (!target || gidOf(target) !== groupId) return
    }
    const groupModels = all.filter((m) => gidOf(m) === groupId)
    const reordered = groupModels.filter((m) => m.id !== sourceId)
    const at = targetId ? reordered.findIndex((m) => m.id === targetId) : reordered.length
    reordered.splice(at < 0 ? reordered.length : at, 0, source)
    // 用重排后的顺序替换原数组中属于该组的模型，其它模型保持原位
    const idSet = new Set(reordered.map((m) => m.id))
    let ri = 0
    const models = all.map((m) => (gidOf(m) === groupId && idSet.has(m.id) ? reordered[ri++] : m))
    void get().saveModels({ models, activeId: get().activeModelId, groups: get().modelGroups })
  },

  /** 多表批量操作：勾选表后一次生成 SQL 并执行，回填工具结果并续写 */
  async approveTableBatch(operation, tables) {
    const conn = get().activeConn
    const pending = get().aiPending
    if (!conn || !pending || tables.length === 0) return
    clearStopped()
    set({ aiPending: null, aiRunning: true, aiError: null, aiSuccess: false })
    const runId = newRunId()
    const unsub = api.ai.onStep((step) => {
      const tagged = step.runId ? step : { ...step, runId }
      set((s) => ({ aiSteps: mergeStep(s.aiSteps, tagged) }))
    })
    let canRefresh = false
    try {
      const res = await api.ai.approveTableBatch(
        conn.id,
        operation,
        tables,
        normalizeDbType(conn.type),
        contextWindowOf(get()),
        get().locale
      )
      if (executionStopped) return
      if (!res.ok) throw new Error(res.error)
      const data = res.data!
      // 右侧结果集涉及的表与批量操作【无交集】→ 原样保留；
      // 有交集且存在查询 SQL → 重新查询刷新到最新数据；否则用写操作结果替换
      const replace = shouldReplaceResultOnWrite(
        get().result,
        [get().resultSql, get().aiLastSql],
        data.executedSqls ?? []
      )
      canRefresh = replace && !!get().resultSql && !!get().result?.hasResult
      set({
        ...(canRefresh ? {} : replace ? { result: data.result } : {}),
        aiAnswer: data.answer,
        aiConfirmedSqls: data.executedSqls ?? [],
        aiPending: data.pendingAction ?? null,
        aiSuccess: !data.pendingAction,
        aiData: data.data ?? get().aiData,
        aiUsage: data.usage ?? null,
        aiFinishedAt: data.finishedAt ?? Date.now(),
        aiCacheHits: data.cacheHits ?? 0,
        aiTotalCalls: data.totalCalls ?? 0
      })
    } catch (e: any) {
      if (!executionStopped) set({ aiError: e?.message ?? String(e), aiSuccess: false, aiFinishedAt: Date.now() })
    } finally {
      unsub()
      set({ aiRunning: false })
      if (canRefresh) await get().refreshResult()
      await get().persistAi()
      await get().drainAiTaskQueue()
    }
  },

  /** 多条写操作方案：按用户逐条勾选的结果执行（其余跳过） */
  async approveAiSelected(runToolCallIds: string[]) {
    const conn = get().activeConn
    const pending = get().aiPending
    if (!conn || !pending) return
    const items = pending.actions && pending.actions.length
      ? pending.actions
      : [{ sql: pending.sql, explanation: pending.explanation, toolCallId: pending.toolCallId }]
    const decisions = items.map((a) => ({ toolCallId: a.toolCallId, run: runToolCallIds.includes(a.toolCallId), sql: a.sql }))
    // sql 参数仅作兜底（主进程收到 decisions 时按 decisions 执行）；取首条勾选的语句
    const firstRunSql = decisions.find((d) => d.run)?.sql ?? pending.sql
    clearStopped()
    set({ aiPending: null, aiRunning: true, aiError: null, aiSuccess: false })
    const runId = newRunId()
    const unsub = api.ai.onStep((step) => {
      const tagged = step.runId ? step : { ...step, runId }
      set((s) => ({ aiSteps: mergeStep(s.aiSteps, tagged) }))
    })
    let canRefresh = false
    try {
      const res = await api.ai.approveWrite(
        conn.id,
        firstRunSql,
        normalizeDbType(conn.type),
        contextWindowOf(get()),
        decisions,
        get().locale
      )
      if (executionStopped) return
      if (!res.ok) throw new Error(res.error)
      const data = res.data!
      const rerunTabId = get().aiRerunTabId
      if (rerunTabId && !data.pendingAction) {
        // 纠错重跑：把修正 SQL 的结果【就地】写回触发纠错的那个结果标签
        // （不新建标签、不动其它标签），并切换到该标签
        const sql = (data.executedSqls ?? []).find(Boolean) || firstRunSql
        await get().writeBackRerunResult(rerunTabId, sql, data.result)
      } else {
        // 右侧结果集涉及的表与写操作【无交集】→ 原样保留；
        // 有交集且存在查询 SQL → 重新查询刷新到最新数据；否则用写操作结果替换
        const writeSqls = data.executedSqls ?? []
        const replace = shouldReplaceResultOnWrite(
          get().result,
          [get().resultSql, get().aiLastSql],
          writeSqls
        )
        canRefresh = replace && !!get().resultSql && !!get().result?.hasResult
        set({
        ...(canRefresh ? {} : replace ? { result: data.result } : {}),
        aiAnswer: data.answer,
        aiConfirmedSqls: data.executedSqls ?? [],
        // 续写阶段又提议写操作：挂起等待用户再次确认（如继续清理其它表）
        aiPending: data.pendingAction ?? null,
        aiSuccess: !data.pendingAction,
        aiData: data.data ?? get().aiData,
        aiUsage: data.usage ?? null,
        aiFinishedAt: data.finishedAt ?? Date.now(),
        aiCacheHits: data.cacheHits ?? 0,
        aiTotalCalls: data.totalCalls ?? 0
      })
      }
    } catch (e: any) {
      if (!executionStopped) set({ aiError: e?.message ?? String(e), aiSuccess: false, aiFinishedAt: Date.now() })
    } finally {
      unsub()
      set({ aiRunning: false })
      // 待确认操作已清（或本轮没有产生新的待确认项）→ 纠错目标标签指针失效，清掉
      if (!get().aiPending) set({ aiRerunTabId: null })
      if (canRefresh) await get().refreshResult()
      await get().persistAi()
      await get().drainAiTaskQueue()
    }
  },

  async approveAi() {
    const conn = get().activeConn
    const pending = get().aiPending
    if (!conn || !pending) return
    clearStopped()
    set({ aiPending: null, aiRunning: true, aiError: null, aiSuccess: false, aiCacheHits: 0, aiTotalCalls: 0 })
    // 续写过程由主进程分配独立 runId；旧版本未带时用本次确认的标识兜底
    const runId = newRunId()
    const unsub = api.ai.onStep((step) => {
      const tagged = step.runId ? step : { ...step, runId }
      set((s) => ({ aiSteps: mergeStep(s.aiSteps, tagged) }))
    })
    let canRefresh = false
    try {
      const res = await api.ai.approveWrite(
        conn.id,
        pending.sql,
        normalizeDbType(conn.type),
        contextWindowOf(get()),
        undefined,
        get().locale
      )
      if (executionStopped) return
      if (!res.ok) throw new Error(res.error)
      // 右侧结果集涉及的表与写操作【无交集】→ 原样保留；
      // 有交集且存在查询 SQL → 重新查询刷新到最新数据；否则用写操作结果替换
      const data = res.data!
      const rerunTabId = get().aiRerunTabId
      if (rerunTabId && !data.pendingAction) {
        // 纠错重跑：把修正 SQL 的结果【就地】写回触发纠错的那个结果标签
        // （不新建标签、不动其它标签），并切换到该标签
        const sql = (data.executedSqls ?? []).find(Boolean) || pending.sql
        await get().writeBackRerunResult(rerunTabId, sql, data.result)
      } else {
        // 右侧结果集涉及的表与写操作【无交集】→ 原样保留；
        // 有交集且存在查询 SQL → 重新查询刷新到最新数据；否则用写操作结果替换
        const writeSqls = data.executedSqls ?? []
        const replace = shouldReplaceResultOnWrite(
          get().result,
          [get().resultSql, get().aiLastSql],
          writeSqls
        )
        canRefresh = replace && !!get().resultSql && !!get().result?.hasResult
        set({
          ...(canRefresh ? {} : replace ? { result: data.result } : {}),
          aiAnswer: data.answer,
          aiConfirmedSqls: data.executedSqls ?? [],
          // 续写阶段又提议写操作：挂起等待用户再次确认（如继续清理其它表）
          aiPending: data.pendingAction ?? null,
          aiSuccess: !data.pendingAction,
          aiData: data.data ?? get().aiData,
          aiUsage: data.usage ?? null,
          aiFinishedAt: data.finishedAt ?? Date.now(),
          aiCacheHits: data.cacheHits ?? 0,
          aiTotalCalls: data.totalCalls ?? 0
        })
      }
    } catch (e: any) {
      if (executionStopped) return
      set({ aiError: e?.message ?? String(e), aiFinishedAt: Date.now(), aiSuccess: false })
    } finally {
      unsub()
      if (executionStopped && !stoppedNotified.has(pending.sql)) {
        stoppedNotified.add(pending.sql)
        set((s) => ({
          aiSteps: mergeStep(s.aiSteps, { type: 'warn', text: tr('写操作执行已被手动停止'), runId })
        }))
      }
      set({ aiRunning: false })
      // 待确认操作已清（或本轮没有产生新的待确认项）→ 纠错目标标签指针失效，清掉
      if (!get().aiPending) set({ aiRerunTabId: null })
      if (canRefresh) await get().refreshResult()
      await get().persistAi()
      await get().drainAiTaskQueue()
    }
  },

  async stopExecution() {
    await stopExecutionInternal(set, get)
    // 若无在途执行（如停止信号未命中任何任务），立即复位运行态
    if (!get().aiRunning) set({ aiRunning: false })
  },

  cancelAi() {
    set({ aiPending: null, aiRerunTabId: null })
  },

  async resetAi() {
    const conn = get().activeConn
    if (conn) {
      await api.ai.reset(conn.id)
      // 会话已清空：同时清掉该连接的模型调用缓存，避免再次执行同一任务时回放清理前的响应
      await api.ai.clearCache(conn.id)
    }
    get().clearAi()
  },

  clearAi() {
    set({
          chatScrollLocked: false,
  aiRunning: false,
      aiSuccess: false,
      aiSteps: [],
      aiAnswer: '',
      aiPending: null,
      aiLastSql: null,
      aiData: null,
      aiError: null,
      aiErrorAnalysis: null,
      aiRerunTabId: null,
      aiUsage: null,
      aiFinishedAt: null,
      aiRequest: null,
      aiCacheHits: 0,
      aiTotalCalls: 0
    })
  },

  async persistAi() {
    const s = get()
    const conn = s.activeConn
    if (!conn) return
    await api.ai.saveHistory(conn.id, {
      steps: s.aiSteps,
      answer: s.aiAnswer,
      lastSql: s.aiLastSql,
      data: s.aiData,
      usage: s.aiUsage,
      finishedAt: s.aiFinishedAt,
      request: s.aiRequest,
      cacheHits: s.aiCacheHits,
      totalCalls: s.aiTotalCalls,
      success: s.aiSuccess,
      query: s.result
        ? {
            result: s.result,
            resultSql: s.resultSql,
            page: s.page,
            pageSize: s.pageSize,
            total: s.total,
            totalPages: s.totalPages,
            paged: s.paged,
            sort: s.sort
          }
        : null
    })
  },

  async loadAiHistory(connId) {
    const res = await api.ai.loadHistory(connId)
    if (res.ok && res.data) {
      const d = res.data
      // 兼容旧持久化数据：把曾经的「（未返回内容）」占位换成「任务完成」哨兵，
      // 避免重连后历史记录里再次出现这句无意义文案。
      const legacyEmpty = d.answer === '（未返回内容）'
      set({
        aiSteps: d.steps || [],
        aiAnswer: legacyEmpty ? taskDoneText(get().locale) : d.answer || '',
        aiSuccess: d.success ?? legacyEmpty,
        aiLastSql: d.lastSql ?? null,
        aiData: d.data ?? null,
        aiPending: null,
        aiError: null,
        aiUsage: d.usage ?? null,
        aiFinishedAt: d.finishedAt ?? null,
        aiRequest: d.request ?? null,
        aiCacheHits: d.cacheHits ?? 0,
        aiTotalCalls: d.totalCalls ?? 0
      })
      // 恢复查询结果表格快照：与 AI 对话一起在原样呈现，不重查数据库
      const q = d.query
      if (q && q.result) {
        set({
          result: q.result,
          resultError: null,
          resultSql: q.resultSql ?? null,
          page: q.page ?? 1,
          pageSize: q.pageSize ?? 100,
          total: q.total ?? q.result.rows.length,
          totalPages: q.totalPages ?? 1,
          paged: q.paged ?? false,
          sort: q.sort ?? null
        })
        await get().syncEditable()
      }
      // 通知对话面板滚动到最新一条（重连时历史一次性灌入，自动跟随守卫不会触发）
      set((s) => ({ historyVersion: s.historyVersion + 1 }))
    } else {
      get().clearAi()
    }
    // 恢复该连接的工作区标签（含每个标签独立的 AI/结果快照）
    initWorkspace(set, get)
  },

  setShowConnModal(v) {
    set({ showConnModal: v })
  },
  setShowModelModal(v) {
    set({ showModelModal: v, editingModelId: v ? get().editingModelId : null, pendingModelGroupId: v ? get().pendingModelGroupId : null })
  },
  openModelModalForGroup(groupId) {
    set({ showModelModal: true, editingModelId: null, pendingModelGroupId: groupId })
  },
  setPendingModelGroupId(id) {
    set({ pendingModelGroupId: id })
  },
  /** 打开「配置模型」弹窗并预填指定模型，用于编辑已有模型 */
  openModelModalForEdit(id) {
    set({ showModelModal: true, editingModelId: id, pendingModelGroupId: null })
  },

  /** 启动时自动导入：免费模型（Kilo）+ 全部 WorkBuddy 账号；同步目录清单 */
  async autoImportChannels() {
    const res = await api.app.autoImportChannels()
    if (!res.ok || !res.data) {
      set({ knownGroups: [] })
      return { free: { name: FREE_MODEL_GROUP, count: 0 }, workbuddy: [] }
    }
    const d = res.data
    set({
      knownGroups: [
        { name: d.free.name, kind: 'free' },
        ...d.workbuddy.map((w) => ({ name: w.name, kind: 'workbuddy' as const, accountId: w.accountId }))
      ]
    })
    await get().loadModels()
    return d
  },
  /** 刷新「Our Free Model」目录（只重建该目录，不动其它目录） */
  async refreshFreeModels() {
    const res = await api.ai.refreshFreeModels()
    if (!res.ok) throw new Error(res.error || tr('刷新失败'))
    const d = res.data!
    await get().loadModels()
    set({ knownGroups: upsertGroup(get().knownGroups, { name: d.name, kind: 'free' }) })
    return d
  },
  /** 刷新单个 WorkBuddy 账号目录（只重建该账号的组） */
  async refreshWorkbuddyAccount(accountId: string) {
    const res = await api.ai.refreshWorkbuddyAccount(accountId)
    if (!res.ok) throw new Error(res.error || tr('刷新失败'))
    const d = res.data!
    await get().loadModels()
    set({ knownGroups: upsertGroup(get().knownGroups, { name: d.name, kind: 'workbuddy', accountId }) })
    return d
  },
  /** 按需读取积分余量：目录悬停时调用；失败只记录错误，不影响列表 */
  async loadCredits(accountId: string) {
    if (!accountId) return
    const hit = get().credits[accountId]
    if (hit && !hit.error && hit.total !== undefined) return
    set({ credits: { ...get().credits, [accountId]: { ...hit, loading: true } } })
    try {
      const res = await api.ai.workbuddyCredits(accountId)
      if (!res.ok) throw new Error(res.error || tr('积分查询失败'))
      const d = res.data!
      set({
        credits: {
          ...get().credits,
          [accountId]: { total: d.total, expiringSoon: d.expiringSoon, nickname: d.nickname }
        }
      })
    } catch (e: any) {
      set({
        credits: {
          ...get().credits,
          [accountId]: { ...get().credits[accountId], loading: false, error: e?.message ?? String(e) }
        }
      })
    }
  },
  setTheme(t) {
    applyTheme(t)
    try {
      localStorage.setItem(THEME_KEY, t)
    } catch {
      /* 存储不可用时忽略，仅本次会话生效 */
    }
    set({ theme: t })
  },

  setLocale(l) {
    applyLocale(l)
    setCurrentLocale(l)
    try {
      localStorage.setItem('cylinx:locale', l)
    } catch {
      /* 存储不可用时忽略，仅本次会话生效 */
    }
    // 切换界面语言后，AI 聊天里上一次的回答可能是旧语言的（如中文），
    // 主进程会在下次 ai:run 时按语言漂移重置对话历史；这里同步清掉前端展示的
    // 旧语言回答/步骤，避免用户切换后仍看到上一种语言的输出。查询结果数据保留不动。
    set({
      locale: l,
      aiSteps: [],
      aiAnswer: '',
      aiError: null,
      aiErrorAnalysis: null,
      aiRerunTabId: null,
      aiPending: null,
      aiSuccess: false
    })
    // 同步到主进程：IPC 错误文案、AI 提示词语言跟随界面
    try {
      void api.app.setLocale(l)
    } catch {
      /* preload 未就绪时忽略 */
    }
  },

  t(zh, vars) {
    return translate(get().locale, zh, vars)
  },

  async addWorkspaceTab() {
    await get().persistAi()
    captureActiveTab(set, get)
    const s = get()
    const id = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const empty = emptyWorkspaceSnapshot()
    const n = s.workspaceTabs.length + 1
    set({
      workspaceTabs: [...s.workspaceTabs, { id, title: tr('会话 {n}', { n }) }],
      activeWorkspaceTabId: id,
      workspaceSnapshots: { ...s.workspaceSnapshots, [id]: empty },
      restoringResult: true,
      ...applyWorkspaceSnapshot(empty)
    })
    // 恢复快照期间抑制「结果字段 → 结果标签」自动同步
    set({ restoringResult: false })
    persistWorkspace(get)
  },

  async closeWorkspaceTabs(ids) {
    for (const id of ids) {
      await get().removeWorkspaceTab(id)
    }
  },

  async removeWorkspaceTab(id) {
    const s = get()
    const idx = s.workspaceTabs.findIndex((t) => t.id === id)
    if (idx < 0) return
    // 只有一个标签时不让右侧变空：清空为新的空白工作区（接口语义仍是“删除当前内容”）
    if (s.workspaceTabs.length === 1) {
      await get().persistAi()
      const empty = emptyWorkspaceSnapshot()
      set({
        workspaceTabs: [{ id, title: tr('会话 {n}', { n: 1 }) }],
        activeWorkspaceTabId: id,
        workspaceSnapshots: { [id]: empty },
        restoringResult: true,
        ...applyWorkspaceSnapshot(empty)
      })
      set({ restoringResult: false })
      persistWorkspace(get)
      return
    }
    if (s.activeWorkspaceTabId === id) {
      await get().persistAi()
      captureActiveTab(set, get)
    }
    const cur = get()
    const tabs = cur.workspaceTabs.filter((t) => t.id !== id)
    const snapshots = { ...cur.workspaceSnapshots }
    delete snapshots[id]
    const activeId = cur.activeWorkspaceTabId === id
      ? tabs[Math.min(idx, tabs.length - 1)].id
      : cur.activeWorkspaceTabId
    const patch: Partial<State> = {
      workspaceTabs: tabs,
      activeWorkspaceTabId: activeId,
      workspaceSnapshots: snapshots
    }
    if (activeId !== cur.activeWorkspaceTabId) {
      Object.assign(patch, { restoringResult: true }, applyWorkspaceSnapshot(snapshots[activeId] ?? emptyWorkspaceSnapshot()))
    }
    set(patch)
    if (patch.restoringResult) set({ restoringResult: false })
    persistWorkspace(get)
  },

  async selectWorkspaceTab(id) {
    const s = get()
    if (id === s.activeWorkspaceTabId || !s.workspaceTabs.some((t) => t.id === id)) return
    // 执行中的步骤流只能归属当前标签；运行期禁止切换，避免串台
    if (s.aiRunning || s.runningSql) return
    await get().persistAi()
    captureActiveTab(set, get)
    const cur = get()
    const snap = cur.workspaceSnapshots[id] ?? emptyWorkspaceSnapshot()
    set({ activeWorkspaceTabId: id, restoringResult: true, ...applyWorkspaceSnapshot(snap) })
    set({ restoringResult: false })
    persistWorkspace(get)
  },

  renameWorkspaceTab(id, title) {
    const s = get()
    const t = title.trim().slice(0, 40)
    if (!t) return
    set({ workspaceTabs: s.workspaceTabs.map((x) => x.id === id ? { ...x, title: t } : x) })
    persistWorkspace(get)
  }
}))

/**
 * 自动把「全局结果字段」的变化写回当前活动结果标签。
 * 这样所有既有 action（执行 SQL / 翻页 / 排序 / 行编辑…）无需逐个改造，
 * 每个结果标签都能保存自己的一套结果状态；切换标签时再整体恢复。
 * restoringResult 期间（恢复工作区快照）跳过，避免把快照数据写进错误标签。
 */
let resultSyncing = false
useStore.subscribe((s, prev) => {
  if (resultSyncing || s.restoringResult || s.activeResultTabId == null) return
  const changed =
    s.result !== prev.result ||
    s.resultError !== prev.resultError ||
    s.resultSql !== prev.resultSql ||
    s.page !== prev.page ||
    s.total !== prev.total ||
    s.totalPages !== prev.totalPages ||
    s.paged !== prev.paged ||
    s.sort !== prev.sort ||
    s.filters !== prev.filters ||
    s.editable !== prev.editable
  if (!changed) return
  const id = s.activeResultTabId
  resultSyncing = true
  useStore.setState((st) => ({
    resultTabs: st.resultTabs.map((t) =>
      t.id === id
        ? {
            ...t,
            result: st.result,
            resultError: st.resultError,
            resultSql: st.resultSql,
            page: st.page,
            total: st.total,
            totalPages: st.totalPages,
            paged: st.paged,
            sort: st.sort,
            filters: st.filters,
            editable: st.editable
          }
        : t
    )
  }))
  resultSyncing = false
})
