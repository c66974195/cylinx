import mysql from 'mysql2/promise'
import { Pool as PgPool } from 'pg'
import { ConnectionPool as MssqlConnectionPool } from 'mssql'
import * as oracledb from 'oracledb'
import { Redis, Command } from 'ioredis'
import { MongoClient, type Db } from 'mongodb'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { app } from 'electron'
import { encrypt, safeDecrypt } from './crypto'
import {
  DB_TYPE_META,
  isReadonlyCommand,
  isSqlType,
  normalizeType,
  quoteIdent,
  systemDatabaseSet,
  READONLY_REDIS_COMMANDS,
  READONLY_MONGO_OPS,
  parseCommandLine,
  type DbType
} from './dialect'
import { splitSqlStatements } from './sqlSplit'
import { isPageableQuery, buildPaginatedSql, buildFilterVariants, type SortState } from './pagination'
import type { FilterRule } from '../src/types'
import {
  alterTableSql,
  exportTableSql as exportTableSqlGen,
  structureSqlLines,
  insertSqlLines,
  type ExportSqlMode,
  type TableSchema,
  type ColumnSchema,
  type IndexSchema,
  type ForeignKeySchema
} from './tableSchema'

export { isReadonlySql } from './dialect'
export type { ExportSqlMode } from './tableSchema'

export interface ConnectionProfile {
  id: string
  name: string
  /** 数据库类型（旧数据缺省时按 mysql 处理） */
  type: DbType
  host: string
  port: number
  user: string
  password?: string
  /** 加密后的密码（持久化到磁盘，仅本机可解密） */
  passwordEnc?: string
  database?: string
}

export interface QueryResult {
  columns: string[]
  rows: any[]
  affectedRows?: number
  /** 是否为 SELECT 类查询（有结果集） */
  hasResult: boolean
  durationMs: number
  message?: string
}

/** 分页查询结果：在普通结果上补充分页元信息 */
export interface PagedQueryResult extends QueryResult {
  /** 总行数（来自 COUNT 查询；统计失败时为 -1） */
  total: number
  page: number
  pageSize: number
  totalPages: number
  /** 是否真正走了数据库层分页（false 表示原 SQL 不适合分页、已降级为全量查询） */
  paged: boolean
  /** 表头筛选是否已在数据库层生效（false/缺省表示未生效） */
  filterApplied?: boolean
}

export interface ColumnInfo {
  name: string
  type: string
  nullable: boolean
  key: string
  defaultValue: any
  comment: string
  extra: string
}

export interface TableInfo {
  table: string
  comment: string
  columns: ColumnInfo[]
  /** 完整表结构（编辑表/转存 SQL 用）；仅在调用 getTableSchema 时填充 */
  schema?: TableSchema
}

/** 连接句柄：按数据库类型区分底层客户端 */
type Handle =
  | { kind: 'mysql'; pool: mysql.Pool }
  | { kind: 'pg'; pool: PgPool }
  | { kind: 'mssql'; pool: MssqlConnectionPool }
  | { kind: 'oracle'; pool: oracledb.Pool }
  | { kind: 'redis'; client: Redis }
  | { kind: 'mongo'; client: MongoClient; db: Db }

interface LiveConnection {
  profile: ConnectionProfile
  handle: Handle
}

const connections = new Map<string, LiveConnection>()

function connFile(): string {
  const dir = app?.getPath?.('userData') ?? path.join(process.cwd(), '.data')
  return path.join(dir, 'connections.json')
}

export async function loadSavedProfiles(): Promise<ConnectionProfile[]> {
  try {
    const raw = await fs.readFile(connFile(), 'utf-8')
    const list = JSON.parse(raw) as ConnectionProfile[]
    return Array.isArray(list) ? list.map(sanitizeProfile) : []
  } catch {
    return []
  }
}

function sanitizeProfile(p: ConnectionProfile): ConnectionProfile {
  // 出于安全，持久化时不保存明文密码，但保留加密后的 passwordEnc
  const { password, ...rest } = p
  void password
  const type = normalizeType((rest as any).type)
  return {
    ...rest,
    type,
    port: rest.port || DB_TYPE_META[type].defaultPort,
    id: rest.id || genId()
  }
}

export async function saveProfiles(profiles: ConnectionProfile[]): Promise<void> {
  const dir = path.dirname(connFile())
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(connFile(), JSON.stringify(profiles.map(sanitizeProfile), null, 2), 'utf-8')
}

function genId(): string {
  return 'c_' + Math.random().toString(36).slice(2, 10)
}

// ---------------------------------------------------------------------------
// 连接建立
// ---------------------------------------------------------------------------

/**
 * 等待 ioredis 完成 TCP + AUTH + SELECT 握手（status === 'ready'）。
 *
 * createHandle 启用了 enableOfflineQueue: false（认证失败时立即失败，避免 ping
 * 在离线队列里永久挂起），但它的副作用是：**任何在连接就绪前发出的命令**都会
 * 立刻抛 "Stream isn't writeable and enableOfflineQueue options is false"。
 * 这个错误与密码是否正确无关，只是握手时序问题，所以第一条命令（probe 的
 * ping / 后续 query）之前必须先等 ready。
 *
 * 认证失败、连接被拒、超时都会在这里 reject，不会挂起。
 */
function waitForRedisReady(client: Redis, timeoutMs: number): Promise<void> {
  if (client.status === 'ready') return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>
    const cleanup = () => {
      clearTimeout(timer)
      client.off('ready', onReady)
      client.off('error', onError)
      client.off('end', onEnd)
    }
    const onReady = () => { cleanup(); resolve() }
    const onError = (err: Error) => { cleanup(); reject(err) }
    const onEnd = () => { cleanup(); reject(new Error('Redis 连接已关闭')) }
    timer = setTimeout(() => {
      cleanup()
      reject(new Error(`Redis 连接超时（${timeoutMs}ms）`))
    }, timeoutMs)
    client.once('ready', onReady)
    client.once('error', onError)
    client.once('end', onEnd)
  })
}

/** 建立并探测连接，返回可用的连接配置（含生成/保留的 id） */
async function establish(profile: ConnectionProfile): Promise<ConnectionProfile> {
  const type = normalizeType(profile.type)
  const handle = await createHandle(type, profile)
  // 探测连通性；失败必须关闭句柄，否则 ioredis 等客户端会持续重连并刷错误日志
  try {
    await probe(handle)
  } catch (e) {
    await closeHandle(handle).catch(() => {})
    throw e
  }
  const id = profile.id || genId()
  const saved: ConnectionProfile = { ...profile, type, id }
  connections.set(id, { profile: saved, handle })
  return saved
}

async function createHandle(type: DbType, profile: ConnectionProfile): Promise<Handle> {
  const host = profile.host
  const port = profile.port || DB_TYPE_META[type].defaultPort
  switch (type) {
    case 'mysql':
      return {
        kind: 'mysql',
        pool: mysql.createPool({
          host,
          port,
          user: profile.user,
          password: profile.password || '',
          database: profile.database || undefined,
          waitForConnections: true,
          connectionLimit: 5,
          maxIdle: 5,
          // TCP 保活：网络断开 / 睡眠唤醒后能尽快发现死连接，配合查询侧的
          // 失效重试，避免拿到已关闭的连接报 "connection is in closed state"
          enableKeepAlive: true,
          keepAliveInitialDelay: 10000,
          charset: 'utf8mb4',
          connectTimeout: 10000
        })
      }
    case 'postgresql':
      return {
        kind: 'pg',
        pool: new PgPool({
          host,
          port,
          user: profile.user,
          password: profile.password || '',
          database: profile.database || undefined,
          max: 5,
          connectionTimeoutMillis: 10000,
          idleTimeoutMillis: 30000
        })
      }
    case 'sqlserver': {
      // mssql 的 ConnectionPool 直接接受普通配置对象（其导出的 config 仅为类型）
      const cfg = {
        server: host,
        port,
        user: profile.user,
        password: profile.password || '',
        database: profile.database || undefined,
        options: { encrypt: true, trustServerCertificate: true },
        requestTimeout: 30000,
        connectionTimeout: 10000,
        pool: { max: 5, min: 0, idleTimeoutMillis: 30000 }
      }
      const pool = new MssqlConnectionPool(cfg)
      await pool.connect()
      return { kind: 'mssql', pool }
    }
    case 'oracle': {
      const connectString = profile.database
        ? `${host}:${port}/${profile.database}`
        : `${host}:${port}`
      await oracledb.createPool({
        user: profile.user,
        password: profile.password || '',
        connectString,
        poolMin: 0,
        poolMax: 4,
        poolTimeout: 30
      })
      const pool = await oracledb.getPool()
      return { kind: 'oracle', pool }
    }
    case 'redis': {
      const client = new Redis({
        host,
        port,
        password: profile.password || undefined,
        db: Number(profile.database) || 0,
        maxRetriesPerRequest: 1,
        connectTimeout: 10000,
        lazyConnect: false,
        // 认证失败时直接失败，避免命令在离线队列里永久挂起
        enableOfflineQueue: false
        // 注意：这里**不要**传 username。requirepass 模式下 ioredis 只需 password，
        // 传入 ACL 用户名会变成 AUTH <user> <pass> 并报 WRONGPASS。
        // 实测：仅 password → PONG；加 username=root → WRONGPASS。
      })
      // ioredis 在认证失败/断线时会自动重连并触发 'error'，若没有监听者会刷屏
      // 「Unhandled error event」。真实错误由 probe / query 抛出，这里只做静默兜底。
      client.on('error', () => {})
      try {
        // 等握手完成后才允许发第一条命令，否则 enableOfflineQueue:false 会抛
        // "Stream isn't writeable..."，与密码是否正确无关
        await waitForRedisReady(client, 10000)
      } catch (e) {
        // createHandle 抛错时句柄还没交给 establish / testConnection，
        // 必须在这里自行关闭，否则 ioredis 会持续重连并刷错误日志
        client.disconnect()
        throw e
      }
      return { kind: 'redis', client }
    }
    case 'mongodb': {
      const auth = profile.user
        ? `${encodeURIComponent(profile.user)}:${encodeURIComponent(profile.password || '')}@`
        : ''
      const url = `mongodb://${auth}${host}:${port}/${profile.database || 'test'}?serverSelectionTimeoutMS=10000`
      const client = new MongoClient(url)
      await client.connect()
      return { kind: 'mongo', client, db: client.db(profile.database || 'test') }
    }
    default:
      throw new Error(`不支持的数据库类型：${type}`)
  }
}

/** 连通性探测 */
async function probe(handle: Handle): Promise<void> {
  switch (handle.kind) {
    case 'mysql': {
      const conn = await handle.pool.getConnection()
      try {
        await conn.query('SELECT 1')
      } finally {
        conn.release()
      }
      return
    }
    case 'pg':
      await handle.pool.query('SELECT 1')
      return
    case 'mssql':
      await handle.pool.request().query('SELECT 1')
      return
    case 'oracle': {
      const conn = await handle.pool.getConnection()
      try {
        await conn.execute('SELECT 1 FROM DUAL')
      } finally {
        await conn.close()
      }
      return
    }
    case 'redis':
      await handle.client.ping()
      return
    case 'mongo':
      await handle.db.command({ ping: 1 })
      return
  }
}

/**
 * 新建 / 重连保存的连接并持久化配置。
 * @param remember 是否把密码加密保存到磁盘（默认 true，实现“记住密码”）
 */
export async function connect(
  profile: ConnectionProfile,
  remember = true
): Promise<ConnectionProfile> {
  const type = normalizeType(profile.type)
  const saved = await establish({ ...profile, type })
  // 持久化配置（不含明文密码；remember 时写入加密密码）
  const all = await loadSavedProfiles()
  const others = all.filter((p) => p.id !== saved.id)
  const toSave: ConnectionProfile = { ...saved }
  delete toSave.password
  if (remember && profile.password) {
    toSave.passwordEnc = encrypt(profile.password)
  } else {
    delete toSave.passwordEnc
  }
  await saveProfiles([...others, toSave])
  return saved
}

/**
 * 使用已保存（加密）的密码重新连接，无需用户再次输入。
 */
export async function connectSaved(connId: string): Promise<ConnectionProfile> {
  const all = await loadSavedProfiles()
  const prof = all.find((p) => p.id === connId)
  if (!prof) throw new Error('未找到保存的连接配置')
  return establish({ ...prof, password: savedPasswordOf(all, connId) })
}

/**
 * 从已保存配置里取出可回填到编辑弹窗的明文密码。
 * 只在本机解密，不写回磁盘、也不会进入连接列表；找不到 / 没记住 / 密文损坏都返回空串。
 * 抽成纯函数便于单测。
 */
export function savedPasswordOf(
  profiles: ConnectionProfile[],
  connId: string
): string {
  if (!connId) return ''
  const prof = profiles.find((p) => p.id === connId)
  return prof?.passwordEnc ? safeDecrypt(prof.passwordEnc) : ''
}

/** 编辑连接弹窗打开时，按 id 按需读取已记住的密码 */
export async function revealSavedPassword(connId: string): Promise<string> {
  return savedPasswordOf(await loadSavedProfiles(), connId)
}

/**
 * 测试连接：仅做一次连通性探测，不建立常驻连接、不保存配置。
 * @returns 连接耗时（毫秒）
 */
export async function testConnection(profile: ConnectionProfile): Promise<number> {
  const type = normalizeType(profile.type)
  const host = profile.host
  const port = profile.port || DB_TYPE_META[type].defaultPort
  const start = Date.now()
  let handle: Handle | undefined
  try {
    // 测试连接不写入常驻表，用临时句柄探测后立即关闭
    handle = await createTestHandle(type, profile)
    await probe(handle)
    return Date.now() - start
  } finally {
    if (handle) await closeHandle(handle).catch(() => {})
  }
}

/** 专供 testConnection 的临时句柄（不复用常驻池，避免污染连接表） */
async function createTestHandle(type: DbType, profile: ConnectionProfile): Promise<Handle> {
  return createHandle(type, profile)
}

async function closeHandle(handle: Handle): Promise<void> {
  switch (handle.kind) {
    case 'mysql':
      await handle.pool.end().catch(() => {})
      return
    case 'pg':
      await handle.pool.end().catch(() => {})
      return
    case 'mssql':
      await handle.pool.close().catch(() => {})
      return
    case 'oracle': {
      const conn = await handle.pool.getConnection().catch(() => undefined)
      if (conn) await conn.close().catch(() => {})
      await handle.pool.close(0).catch(() => {})
      return
    }
    case 'redis':
      handle.client.disconnect()
      return
    case 'mongo':
      await handle.client.close().catch(() => {})
      return
  }
}

export function getLive(connId: string): LiveConnection {
  const live = connections.get(connId)
  if (!live) throw new Error('连接不存在或已断开，请重新连接')
  return live
}

export async function disconnect(connId: string): Promise<void> {
  const live = connections.get(connId)
  if (live) {
    await closeHandle(live.handle)
    connections.delete(connId)
  }
}

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

export async function query(
  connId: string,
  sql: string,
  opts: { readonly?: boolean; signal?: AbortSignal } = {}
): Promise<QueryResult> {
  const live = getLive(connId)
  // 按数据库类型判定（Redis / MongoDB 不能用 SQL 首关键字判断）
  const readonly = opts.readonly ?? isReadonlyCommand(sql, live.profile.type)

  switch (live.handle.kind) {
    case 'mysql':
    case 'pg':
    case 'mssql':
    case 'oracle':
      return querySql(live, sql, opts.signal, readonly)
    case 'redis':
      return queryRedis(live, sql, readonly)
    case 'mongo':
      return queryMongo(live, sql, readonly)
  }
}

/**
 * 从 COUNT(*) 查询结果里稳健地取出总数。
 * 不同驱动返回的列名/大小写不同（如 __cylinx_total / COUNT(*) / count），
 * 这里优先取约定的别名列，再回退到第一列的第一个值。
 */
export function readCountValue(res: QueryResult): number {
  if (!res.hasResult || res.rows.length === 0) return -1
  const first = res.rows[0]
  if (!first || typeof first !== 'object') {
    const n = Number(first)
    return Number.isFinite(n) ? n : -1
  }
  const lower: Record<string, any> = {}
  for (const [k, v] of Object.entries(first)) lower[k.toLowerCase()] = v
  const raw = lower['__cylinx_total'] ?? lower['count'] ?? lower['count(*)'] ?? Object.values(first)[0]
  const n = Number(raw)
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : -1
}

/**
 * 数据库层分页查询：把单条只读 SELECT 改造成 COUNT + LIMIT/OFFSET（按方言），
 * 只把当前页数据拉到渲染进程，避免大结果集把 App 拖垮。
 *
 * - 不可分页的语句（写操作 / 多语句脚本 / Redis / MongoDB）降级为普通 query，
 *   返回 paged:false，前端据此隐藏分页控件。
 * - COUNT 统计失败不阻断数据查询（total=-1，前端显示「共 ? 条」但仍可翻页）。
 * - 改写后的 SQL 只在主进程内部执行，不写入编辑器、不回传前端展示。
 */
export async function queryPaged(
  connId: string,
  sql: string,
  page: number,
  pageSize: number,
  opts: { signal?: AbortSignal; sort?: SortState | null; filters?: FilterRule[] | null } = {}
): Promise<PagedQueryResult> {
  const live = getLive(connId)
  const type = live.profile.type
  const statements = splitSqlStatements(sql, { hashComments: type === 'mysql' })

  // 不适合分页：按原样执行，包装成「单页」结果
  if (!isPageableQuery(sql, type, statements)) {
    const res = await query(connId, sql, { signal: opts.signal })
    const total = res.hasResult ? res.rows.length : 0
    return { ...res, total, page: 1, pageSize: Math.max(1, pageSize), totalPages: 1, paged: false }
  }

  const size = Math.max(1, Math.min(Math.floor(pageSize) || 100, 1000))
  const pg = Math.max(1, Math.floor(page) || 1)
  const offset = (pg - 1) * size
  // 筛选改写候选（顶层注入 → 派生表包装），依次尝试；无候选即原 SQL。
  const filterVariants = buildFilterVariants(statements[0], opts.filters, type)
  const filterVariantsSql = filterVariants.length ? filterVariants : [statements[0]]

  /** 对一条（可能已注入筛选的）SQL 执行 COUNT + 分页取数 */
  const runVariant = async (variant: string): Promise<PagedQueryResult> => {
    const { dataSql, countSql, countSqlFallback } = buildPaginatedSql(variant, type, offset, size, opts.sort)

    // COUNT 多策略兜底：派生表 COUNT 对重复列名/别名作用域/尾注释等查询会失败，
    // 依次尝试各候选，取第一个成功的结果。全部失败才降级为 -1（不阻断取数）。
    let total = -1
    const candidates = [countSql]
    if (countSqlFallback && countSqlFallback !== countSql) candidates.push(countSqlFallback)
    for (const candidate of candidates) {
      try {
        const countRes = await query(connId, candidate, { readonly: true, signal: opts.signal })
        const v = readCountValue(countRes)
        if (v >= 0) { total = v; break }
      } catch {
        // 试下一个候选
      }
    }

    const dataRes = await query(connId, dataSql, { readonly: true, signal: opts.signal })
    const totalPages = total >= 0 ? Math.max(1, Math.ceil(total / size)) : -1
    return {
      ...dataRes,
      total,
      page: pg,
      pageSize: size,
      totalPages,
      paged: true,
      filterApplied: filterVariants.length > 0
    }
  }

  let lastErr: unknown = null
  for (const candidate of filterVariantsSql) {
    try {
      return await runVariant(candidate)
    } catch (e: any) {
      // 当前筛选改写失败（如重复列名/别名作用域）：换下一种改写再试
      lastErr = e
      if (e?.name === 'AbortError' || /已被手动停止/.test(e?.message ?? '')) throw e
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

/** 多语句脚本里把失败定位到具体第几条；中断类错误保持原样，便于上层识别「已停止」 */
function wrapSqlError(e: any, index: number, total: number): Error {
  const msg = e?.message ?? String(e)
  if (total <= 1 || e?.name === 'AbortError' || /已被手动停止/.test(msg)) {
    return e instanceof Error ? e : new Error(msg)
  }
  return new Error(`第 ${index + 1}/${total} 条语句执行失败：${msg}`)
}

/**
 * 聚合多条语句的结果：结果集取最后一条有行的语句（批量脚本常以 SELECT 收尾查看结果），
 * 影响行数累计。单条语句原样返回，仅补上整体耗时。
 */
function mergeQueryResults(results: QueryResult[], start: number): QueryResult {
  const durationMs = Date.now() - start
  if (results.length === 1) return { ...results[0], durationMs }
  const lastWithRows = [...results].reverse().find((r) => r.hasResult)
  const affectedRows = results.reduce((n, r) => n + (r.affectedRows ?? 0), 0)
  return {
    columns: lastWithRows?.columns ?? [],
    rows: lastWithRows?.rows ?? [],
    hasResult: Boolean(lastWithRows),
    affectedRows,
    durationMs,
    message: lastWithRows
      ? undefined
      : `执行成功，共 ${results.length} 条语句，累计影响行数：${affectedRows}`
  }
}

/**
 * 顺序执行已拆分的多条语句。抽出可注入的 runOne 便于单元测试覆盖顺序、
 * 失败定位与结果聚合，而不必起真实数据库。
 */
export async function executeStatements(
  statements: string[],
  runOne: (stmt: string, index: number) => Promise<QueryResult>
): Promise<QueryResult> {
  const start = Date.now()
  const results: QueryResult[] = []
  for (let k = 0; k < statements.length; k++) {
    try {
      results.push(await runOne(statements[k], k))
    } catch (e: any) {
      throw wrapSqlError(e, k, statements.length)
    }
  }
  return mergeQueryResults(results, start)
}

/**
 * 判断是否为 mysql2 的「连接已失效」错误：服务端 wait_timeout、服务器重启、
 * 系统睡眠后网络断开，都会让池中的旧连接在下次查询时报错。
 * 这类错误下连接已不可用，必须销毁（出池），否则可能被再次取用。
 */
function isDeadConnError(e: any): boolean {
  const msg = String(e?.message ?? e ?? '')
  return (
    /Can't add new command when connection is in closed state/i.test(msg) ||
    /Connection is closed/i.test(msg) ||
    /PROTOCOL_CONNECTION_LOST/i.test(msg) ||
    /ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|Connection lost/i.test(msg)
  )
}

/**
 * 连接在「命令入队之前」就已关闭：语句肯定没有发给服务端，重试不会造成重复执行。
 * 反之若是查询执行途中连接断开（PROTOCOL_CONNECTION_LOST 等），写操作重试可能重复生效，
 * 所以写语句只用这个更严格的判定来决定是否重试。
 */
function isClosedBeforeSendError(e: any): boolean {
  return /Can't add new command when connection is in closed state/i.test(
    String(e?.message ?? e ?? '')
  )
}

/**
 * 在 MySQL 连接池上执行一次查询。
 *
 * mysql2 的池在连接出故障时（服务端 wait_timeout / 断网 / 服务器重启）不保证把它移出池：
 * 错误可能被命令回调吞掉、或关闭发生在 getConnection 之后，于是已关闭的连接被再次交给查询，
 * 报 "Can't add new command when connection is in closed state"。这里遇到此类错误时直接销毁
 * 连接（出池），再换一条新连接重试；是否重试由 retryOnError 决定（写语句只重试未发出的情况）。
 */
async function withMySqlConnection<T>(
  pool: mysql.Pool,
  signal: AbortSignal | undefined,
  retries: number,
  retryOnError: (e: unknown) => boolean,
  fn: (conn: mysql.PoolConnection) => Promise<T>
): Promise<T> {
  let lastErr: unknown
  for (let attempt = 0; attempt < Math.max(1, retries); attempt++) {
    const conn = await pool.getConnection()
    const onAbort = () => conn.destroy()
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    let error: unknown = null
    try {
      return await fn(conn)
    } catch (e) {
      error = e
      lastErr = e
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort)
      if (error && isDeadConnError(error)) {
        // 销毁而不是 release：避免死连接回到空闲队列被反复取用
        try {
          conn.destroy()
        } catch {
          /* 连接已失效 */
        }
      } else {
        try {
          conn.release()
        } catch {
          try {
            conn.destroy()
          } catch {
            /* 忽略 */
          }
        }
      }
    }
    if (!retryOnError(lastErr) || signal?.aborted) break
    await new Promise((r) => setTimeout(r, 150 * (attempt + 1)))
  }
  throw lastErr
}

async function querySql(
  live: LiveConnection,
  sql: string,
  signal: AbortSignal | undefined,
  readonly: boolean
): Promise<QueryResult> {
  const { handle, profile } = live
  const statements = splitSqlStatements(sql, { hashComments: profile.type === 'mysql' })
  if (statements.length === 0) throw new Error('没有可执行的 SQL 语句')
  // 只读模式必须逐条校验：整段脚本只看首关键字会让 `SELECT 1; DROP TABLE x` 绕过守卫
  if (readonly && statements.some((s) => !isReadonlyCommand(s, profile.type))) {
    throw new Error('该语句不是只读查询，拒绝在只读模式下执行')
  }
  const start = Date.now()

  if (handle.kind === 'mysql') {
    // mysql2 未开启 multipleStatements（避免扩大注入面），多语句必须逐条执行。
    // pg / mssql 原生支持批处理，oracle 用 execute 单语句协议；这里只对 MySQL 拆分，
    // 保证其它驱动的执行行为不变（T-SQL 的 CREATE PROCEDURE 等含分号体不能被客户端拆开）。
    const script = statements.length > 1 ? statements : [sql]
    // 取出的连接可能已被服务端关闭（wait_timeout / 服务器重启 / 系统睡眠断网），
    // 此时 mysql2 会抛 "Can't add new command when connection is in closed state"。
    // 只读查询换一条新连接重试；写语句只重试「命令未发出」的情况，避免执行途中断开导致重复写入。
    const retryOnError = readonly ? isDeadConnError : isClosedBeforeSendError
    return withMySqlConnection(handle.pool, signal, 3, retryOnError, (conn) =>
      executeStatements(script, async (stmt) => {
        const [res, fields] = await conn.query(stmt)
        if (Array.isArray(res)) {
          const rows = res as any[]
          // 列名优先取行对象的键；若为空（如重复列名被合并/异常返回），
          // 用 mysql2 的字段元数据兜底，避免右侧表格出现「有行无列」
          let cols = rows.length > 0 ? Object.keys(rows[0]) : []
          if (cols.length === 0 && Array.isArray(fields) && fields.length > 0) {
            cols = (fields as any[]).map((f) => f.name).filter((n) => typeof n === 'string')
          }
          return {
            columns: cols,
            rows,
            hasResult: true,
            durationMs: 0
          }
        }
        const header = res as mysql.ResultSetHeader
        return {
          columns: [],
          rows: [],
          affectedRows: header.affectedRows,
          hasResult: false,
          durationMs: 0,
          message: `执行成功，影响行数：${header.affectedRows}`
        }
      })
    )
  }

  if (handle.kind === 'pg') {
    const res = await handle.pool.query(sql)
    // pg 用 command 区分结果集语句与写语句（空结果集的 SELECT 也算有结果）
    const cmd = String((res as any).command || '').toUpperCase()
    const hasResult = ['SELECT', 'SHOW', 'EXPLAIN', 'VALUES', 'TABLE', 'WITH'].includes(cmd)
    return {
      columns: (res.fields || []).map((f: any) => f.name),
      rows: res.rows || [],
      affectedRows: res.rowCount ?? undefined,
      hasResult,
      durationMs: Date.now() - start,
      message: hasResult ? undefined : `执行成功，影响行数：${res.rowCount ?? 0}`
    }
  }

  if (handle.kind === 'mssql') {
    const res: any = await handle.pool.request().query(sql)
    const recordset = res.recordset || (res.recordsets?.length ? res.recordsets[0] : undefined)
    if (recordset) {
      return {
        columns: Object.keys(recordset[0] || {}),
        rows: recordset,
        hasResult: true,
        durationMs: Date.now() - start
      }
    }
    const affected = (res.rowsAffected as any)?.[0] ?? 0
    return {
      columns: [],
      rows: [],
      affectedRows: affected,
      hasResult: false,
      durationMs: Date.now() - start,
      message: `执行成功，影响行数：${affected}`
    }
  }

  // 走到这里只能是 oracle（redis / mongo 在 query() 中已分流）
  if (handle.kind !== 'oracle') {
    throw new Error(`不支持的数据库类型：${handle.kind}`)
  }
  const conn = await handle.pool.getConnection()
  try {
    const res = await conn.execute(sql, [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
    const rows = (res.rows as any[]) || []
    const columns = (res.metaData || []).map((m: any) => m.name)
    return { columns, rows, hasResult: true, durationMs: Date.now() - start }
  } finally {
    await conn.close().catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// Redis
// ---------------------------------------------------------------------------

function fmtRedisValue(v: any): any {
  if (Buffer.isBuffer(v)) return v.toString('utf-8')
  if (Array.isArray(v)) return v.map(fmtRedisValue)
  return v
}

function redisResult(v: any, durationMs: number): QueryResult {
  const value = fmtRedisValue(v)
  if (Array.isArray(value)) {
    // 二维数组（如 XRANGE / ZRANGE WITHSCORES）：每项作为一行
    if (value.length > 0 && Array.isArray(value[0])) {
      return {
        columns: ['entry'],
        rows: value.map((item) => ({ entry: item.map(fmtRedisValue) })),
        hasResult: true,
        durationMs
      }
    }
    return {
      columns: ['value'],
      rows: value.map((item) => ({ value: fmtRedisValue(item) })),
      hasResult: true,
      durationMs
    }
  }
  if (value && typeof value === 'object') {
    const rows = Object.entries(value).map(([k, val]) => ({ field: k, value: fmtRedisValue(val) }))
    return { columns: ['field', 'value'], rows, hasResult: true, durationMs }
  }
  return { columns: ['value'], rows: [{ value: value ?? null }], hasResult: true, durationMs }
}

/**
 * ZRANGE/ZREVRANGE ... WITHSCORES 的原始返回可能是扁平 ['a','10','b','20']，
 * 也可能是嵌套 [['a','10'],['b','20']]（RESP3 / sendCommand 的 Buffer 形态）。
 * 统一展开一层后两两配对，编辑器与侧栏预览共用，避免两处表现不一致。
 */
export function pairZsetRows(result: any): Array<{ member: any; score: number }> {
  if (!Array.isArray(result)) return []
  const flat = result.length > 0 && Array.isArray(result[0]) ? result.flat(1) : result
  const rows: Array<{ member: any; score: number }> = []
  for (let i = 0; i + 1 < flat.length; i += 2) {
    rows.push({ member: fmtRedisValue(flat[i]), score: Number(fmtRedisValue(flat[i + 1])) })
  }
  return rows
}

/**
 * 把 Redis 命令的原始 RESP 结果整理成易读表格。
 *
 * `client.sendCommand` 返回的是协议原始值（不像 `client.hgetall()` 那样自动转成对象）：
 * HGETALL 得到扁平 ['f1','a','f2','b']，ZRANGE ... WITHSCORES 得到 ['a','10','b','20']。
 * 直接交给 redisResult 会变成一列 value，用户无法把字段名/成员与值对应起来。
 * 这里按命令语义配对（与 sampleRedis 的展示保持一致）。
 */
export function formatRedisResult(
  cmd: string,
  args: string[],
  result: any,
  durationMs: number
): QueryResult {
  const c = cmd.toUpperCase()
  if (c === 'HGETALL' && Array.isArray(result)) {
    const obj: Record<string, any> = {}
    for (let i = 0; i + 1 < result.length; i += 2) {
      obj[String(fmtRedisValue(result[i]))] = result[i + 1]
    }
    return redisResult(obj, durationMs)
  }
  if (
    (c === 'ZRANGE' || c === 'ZREVRANGE' || c === 'ZRANDMEMBER') &&
    args.some((a) => String(a).toUpperCase() === 'WITHSCORES') &&
    Array.isArray(result)
  ) {
    return { columns: ['member', 'score'], rows: pairZsetRows(result), hasResult: true, durationMs }
  }
  return redisResult(result, durationMs)
}

async function queryRedis(live: LiveConnection, sql: string, readonly: boolean): Promise<QueryResult> {
  const args = parseCommandLine(sql)
  if (args.length === 0) throw new Error('请输入 Redis 命令')
  const cmd = args[0].toUpperCase()
  if (readonly && !READONLY_REDIS_COMMANDS.has(cmd)) {
    throw new Error(`该命令（${cmd}）不是只读命令，拒绝在只读模式下执行`)
  }
  if (live.handle.kind !== 'redis') throw new Error(`不支持的数据库类型：${live.handle.kind}`)
  const start = Date.now()
  const result = await live.handle.client.sendCommand(new Command(args[0], args.slice(1)))
  return formatRedisResult(cmd, args.slice(1), result, Date.now() - start)
}

// ---------------------------------------------------------------------------
// MongoDB
// ---------------------------------------------------------------------------

/** MongoDB 查询：解析 JSON 指令并执行 */
async function queryMongo(live: LiveConnection, sql: string, readonly: boolean): Promise<QueryResult> {
  const text = sql.trim()
  let spec: any
  try {
    spec = JSON.parse(text)
  } catch {
    throw new Error('MongoDB 查询需用 JSON 描述，例如 {"collection":"users","operation":"find","filter":{},"limit":20}')
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('MongoDB 查询需为 JSON 对象，例如 {"collection":"users","operation":"find"}')
  }
  const collection = String(spec.collection || '')
  const operation = String(spec.operation || 'find').toLowerCase()
  if (!collection) throw new Error('缺少 collection 字段')
  if (readonly && !READONLY_MONGO_OPS.has(operation)) {
    throw new Error(`该操作（${operation}）不是只读操作，拒绝在只读模式下执行`)
  }

  if (live.handle.kind !== 'mongo') throw new Error(`不支持的数据库类型：${live.handle.kind}`)
  const start = Date.now()
  const col = live.handle.db.collection(collection)

  switch (operation) {
    case 'find':
    case 'findone': {
      const limit = Math.min(Number(spec.limit) || 20, 500)
      let cursor = col.find(spec.filter || {})
      if (spec.projection) cursor = cursor.project(spec.projection)
      if (spec.sort) cursor = cursor.sort(spec.sort)
      if (spec.skip) cursor = cursor.skip(Number(spec.skip))
      cursor = cursor.limit(limit)
      const rows = await cursor.toArray()
      return mongoResult(rows, Date.now() - start)
    }
    case 'aggregate': {
      const pipeline = Array.isArray(spec.pipeline) ? spec.pipeline : []
      const rows = await col.aggregate(pipeline).toArray()
      return mongoResult(rows, Date.now() - start)
    }
    case 'count': {
      const n = await col.countDocuments(spec.filter || {})
      return { columns: ['count'], rows: [{ count: n }], hasResult: true, durationMs: Date.now() - start }
    }
    case 'distinct': {
      const field = String(spec.field || '')
      if (!field) throw new Error('distinct 需要 field 字段')
      const values = await col.distinct(field, spec.filter || {})
      return {
        columns: [field],
        rows: values.map((v: any) => ({ [field]: v })),
        hasResult: true,
        durationMs: Date.now() - start
      }
    }
    default:
      throw new Error(`不支持的 MongoDB 操作：${operation}`)
  }
}

function mongoResult(rows: any[], durationMs: number): QueryResult {
  // 列取所有文档键的并集（保持首次出现顺序）
  const cols: string[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    if (r && typeof r === 'object') {
      for (const k of Object.keys(r)) {
        if (!seen.has(k)) {
          seen.add(k)
          cols.push(k)
        }
      }
    }
  }
  const normalized = rows.map((r) => {
    if (r && typeof r === 'object') {
      const out: any = {}
      for (const k of cols) out[k] = normalizeMongoValue(r[k])
      return out
    }
    return { value: normalizeMongoValue(r) }
  })
  return { columns: cols.length ? cols : ['value'], rows: normalized, hasResult: true, durationMs }
}

function normalizeMongoValue(v: any): any {
  if (v === null || v === undefined) return v
  if (typeof v === 'object') {
    if (typeof v.toHexString === 'function') return v.toHexString()
    if (v instanceof Date) return v.toISOString()
    if (Array.isArray(v)) return v.map(normalizeMongoValue)
    const out: any = {}
    for (const k of Object.keys(v)) out[k] = normalizeMongoValue(v[k])
    return out
  }
  return v
}

// ---------------------------------------------------------------------------
// 库 / 表 / 表结构
// ---------------------------------------------------------------------------

/** 列出该连接下所有可打开的数据库 */
export async function listDatabases(connId: string): Promise<string[]> {
  const live = getLive(connId)
  const sys = systemDatabaseSet(live.profile.type)

  switch (live.handle.kind) {
    case 'mysql': {
      const conn = await live.handle.pool.getConnection()
      try {
        const [rows] = await conn.query('SHOW DATABASES')
        return ((rows as any[]) || [])
          .map((r) => Object.values(r)[0] as string)
          .filter((d) => d && !sys.has(d.toLowerCase()))
      } finally {
        conn.release()
      }
    }
    case 'pg': {
      const res = await live.handle.pool.query(
        'SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname'
      )
      return (res.rows as any[]).map((r) => r.datname).filter((d) => d && !sys.has(d.toLowerCase()))
    }
    case 'mssql': {
      const res = await live.handle.pool.request().query('SELECT name FROM sys.databases ORDER BY name')
      return (res.recordset || []).map((r: any) => r.name).filter((d: string) => d && !sys.has(d.toLowerCase()))
    }
    case 'oracle': {
      const conn = await live.handle.pool.getConnection()
      try {
        const res = await conn.execute(
          'SELECT USERNAME FROM ALL_USERS ORDER BY USERNAME',
          [],
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        )
        return ((res.rows as any[]) || [])
          .map((r) => r.USERNAME)
          .filter((d: string) => d && !sys.has(d.toLowerCase()))
      } finally {
        await conn.close().catch(() => {})
      }
    }
    case 'redis': {
      // Redis 有 16 个逻辑库（0-15）
      return Array.from({ length: 16 }, (_, i) => String(i))
    }
    case 'mongo': {
      const res = await live.handle.client.db().admin().listDatabases()
      return (res.databases || []).map((d: any) => d.name).filter((d: string) => d && !sys.has(d.toLowerCase()))
    }
  }
}

export async function listTables(connId: string): Promise<string[]> {
  const live = getLive(connId)

  switch (live.handle.kind) {
    case 'mysql': {
      const conn = await live.handle.pool.getConnection()
      try {
        const [rows] = await conn.query('SHOW FULL TABLES')
        const arr = (rows as any[]) || []
        if (arr.length === 0) return []
        const key = Object.keys(arr[0])[0]
        return arr.map((r) => r[key] as string)
      } finally {
        conn.release()
      }
    }
    case 'pg': {
      const res = await live.handle.pool.query(
        `SELECT tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')
         UNION SELECT viewname FROM pg_views WHERE schemaname NOT IN ('pg_catalog','information_schema')
         ORDER BY 1`
      )
      return (res.rows as any[]).map((r) => r.tablename)
    }
    case 'mssql': {
      const res = await live.handle.pool
        .request()
        .query(
          `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_TYPE IN ('BASE TABLE','VIEW') ORDER BY TABLE_NAME`
        )
      return (res.recordset || []).map((r: any) => r.TABLE_NAME)
    }
    case 'oracle': {
      const conn = await live.handle.pool.getConnection()
      try {
        const schema = await oracleCurrentSchema(conn)
        const res = await conn.execute(
          `SELECT TABLE_NAME FROM ALL_TABLES WHERE OWNER = :owner
           UNION SELECT VIEW_NAME FROM ALL_VIEWS WHERE OWNER = :owner
           ORDER BY 1`,
          [schema],
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        )
        return ((res.rows as any[]) || []).map((r) => r.TABLE_NAME)
      } finally {
        await conn.close().catch(() => {})
      }
    }
    case 'redis': {
      const keys: string[] = []
      let cursor = '0'
      do {
        const [next, batch] = await live.handle.client.scan(cursor, 'MATCH', '*', 'COUNT', 100)
        cursor = next
        keys.push(...(batch || []))
      } while (cursor !== '0' && keys.length < 2000)
      return keys.sort()
    }
    case 'mongo': {
      const cols = await live.handle.db.listCollections().toArray()
      return cols.map((c: any) => c.name).sort()
    }
  }
}

async function oracleCurrentSchema(conn: oracledb.Connection): Promise<string> {
  const res = await conn.execute('SELECT SYS_CONTEXT(:1, :2) AS S FROM DUAL', ['USERENV', 'CURRENT_SCHEMA'], {
    outFormat: oracledb.OUT_FORMAT_OBJECT
  })
  return (res.rows as any[])[0]?.S || ''
}

/** 仅对 SQL 类标识符做字符白名单清洗；Redis 键 / Mongo 集合名可能含冒号、点、连字符，原样保留 */
function sanitizeName(type: DbType, name: string): string {
  if (!DB_TYPE_META[type]?.sql) return name
  return name.replace(/[^A-Za-z0-9_]/g, '')
}

export async function describeTable(connId: string, table: string): Promise<TableInfo> {
  const live = getLive(connId)
  const safeTable = sanitizeName(live.profile.type, table)

  switch (live.handle.kind) {
    case 'mysql':
      return describeMysql(live, safeTable)
    case 'pg':
      return describePg(live, safeTable)
    case 'mssql':
      return describeMssql(live, safeTable)
    case 'oracle':
      return describeOracle(live, safeTable)
    case 'redis':
      return describeRedis(live, safeTable)
    case 'mongo':
      return describeMongo(live, safeTable)
  }
}

/**
 * 读取表的完整结构（列/索引/外键/基本信息），供编辑表与转存 SQL 使用。
 * 仅 SQL 类数据库支持；Redis / MongoDB 抛错。
 */
export async function getTableSchema(connId: string, table: string): Promise<TableSchema> {
  const live = getLive(connId)
  if (!isSqlType(live.profile.type)) {
    throw new Error(`${DB_TYPE_META[live.profile.type].label} 不支持表结构编辑/转存，仅支持 SQL 类数据库`)
  }
  const info = await describeTable(connId, table)
  if (!info.schema) throw new Error('无法读取该表的完整结构信息')
  return info.schema
}

/** 生成表重命名的 SQL（各库方言） */
export function renameTableSql(type: DbType, table: string, newName: string): string {
  const q = (n: string) => quoteIdent(type, n)
  if (type === 'oracle') return `ALTER TABLE ${q(table)} RENAME TO ${q(newName)}`
  return `RENAME TABLE ${q(table)} TO ${q(newName)}`
}

/** 执行表重命名 */
export async function renameTable(connId: string, table: string, newName: string): Promise<QueryResult> {
  const live = getLive(connId)
  const sql = renameTableSql(live.profile.type, table, newName)
  return query(connId, sql)
}

/**
 * 应用表结构变更：由 before/after 两个 TableSchema 生成 ALTER 语句并逐条执行。
 * 返回聚合执行结果（最后一条有结果集的语句作为结果集）。
 */
export async function applyTableSchema(
  connId: string,
  table: string,
  before: TableSchema,
  after: TableSchema
): Promise<QueryResult> {
  const live = getLive(connId)
  if (!isSqlType(live.profile.type)) {
    throw new Error(`${DB_TYPE_META[live.profile.type].label} 不支持表结构编辑`)
  }
  const statements = alterTableSql(live.profile.type, before, after)
  if (statements.length === 0) {
    return { columns: [], rows: [], hasResult: false, durationMs: 0, message: '没有检测到任何结构变更' }
  }
  return executeStatements(statements, (stmt) => query(connId, stmt))
}

/**
 * 转存 SQL：生成脚本。
 * - structure：CREATE TABLE（仅结构）
 * - structure-data：CREATE + INSERT（结构和数据）
 * - data：仅 INSERT（仅数据）
 */
export async function exportTableSql(
  connId: string,
  table: string,
  mode: ExportSqlMode = 'structure'
): Promise<{ sql: string; rowCount: number }> {
  const live = getLive(connId)
  if (!isSqlType(live.profile.type)) {
    throw new Error(`${DB_TYPE_META[live.profile.type].label} 不支持转存 SQL`)
  }
  const schema = await getTableSchema(connId, table)
  if (mode === 'structure') {
    return { sql: exportTableSqlDDL(live.profile.type, schema, mode), rowCount: 0 }
  }
  // 含数据：取全表行
  const cols = schema.columns.map((c) => quoteIdent(live.profile.type, c.name)).join(', ')
  const dataRes = await query(
    connId,
    `SELECT ${cols} FROM ${quoteIdent(live.profile.type, schema.table)}`,
    { readonly: true }
  )
  if (!dataRes.hasResult) {
    return { sql: exportTableSqlDDL(live.profile.type, schema, mode), rowCount: 0 }
  }
  // 把查询结果行转成以列名为键的对象，交给 DDL 生成器
  const colNames = dataRes.columns
  const rows = dataRes.rows.map((r: any) => {
    const o: Record<string, any> = {}
    colNames.forEach((cn: string, i: number) => { o[cn] = r[i] ?? r[cn] })
    return o
  })
  return {
    sql: exportTableSqlDDL(live.profile.type, schema, mode, rows),
    rowCount: rows.length
  }
}

/** 导出函数名冲突规避：内部调用 tableSchema 的生成器 */
function exportTableSqlDDL(
  type: DbType,
  schema: TableSchema,
  mode: ExportSqlMode,
  dataRows: Record<string, any>[] = []
): string {
  return exportTableSqlGen(type, schema, mode, dataRows)
}

// ---- 转存 SQL 的「先预览、后全量」支持（避免大数据量一次性生成卡死）----

/** 预览最多生成的 INSERT 条数 */
export const EXPORT_PREVIEW_ROWS = 200
/** 分批导出时每批行数 */
export const EXPORT_BATCH_ROWS = 1000

export interface ExportPreviewResult {
  /** 结构部分 + 前 N 条 INSERT 的脚本 */
  sql: string
  /** 已生成的 INSERT 条数 */
  rowCount: number
  /** 表总行数；-1 表示未知（查询未返回统计） */
  totalRows: number
  /** 是否还有未展示的数据 */
  hasMore: boolean
}

/** 构造只取定义列的查询，保证列顺序与 TableSchema 一致 */
function buildExportSelect(type: DbType, schema: TableSchema): string {
  const cols = schema.columns.map((c) => quoteIdent(type, c.name)).join(', ')
  return `SELECT ${cols} FROM ${quoteIdent(type, schema.table)}`
}

/** 查询结果行（数组或对象）统一成以列名为键的对象 */
function rowsToObjects(columns: string[], rows: any[]): Record<string, any>[] {
  return rows.map((r: any) => {
    const o: Record<string, any> = {}
    columns.forEach((cn, i) => { o[cn] = Array.isArray(r) ? r[i] : r[cn] })
    return o
  })
}

/**
 * 生成转存 SQL 的【预览】：结构部分 + 前 EXPORT_PREVIEW_ROWS 条 INSERT。
 * 只查前几行，大表也能立刻出结果；完整脚本在用户点「保存 SQL 文件」时才分批写盘。
 */
export async function previewTableExport(
  connId: string,
  table: string,
  mode: ExportSqlMode = 'structure'
): Promise<ExportPreviewResult> {
  const live = getLive(connId)
  if (!isSqlType(live.profile.type)) {
    throw new Error(`${DB_TYPE_META[live.profile.type].label} 不支持转存 SQL`)
  }
  const schema = await getTableSchema(connId, table)
  const lines: string[] = []
  if (mode !== 'data') lines.push(...structureSqlLines(live.profile.type, schema))

  let rowCount = 0
  let totalRows = -1
  let hasMore = false
  if (mode !== 'structure') {
    const first = await queryPaged(
      connId,
      buildExportSelect(live.profile.type, schema),
      1,
      Math.min(EXPORT_PREVIEW_ROWS, EXPORT_BATCH_ROWS)
    )
    const rows = rowsToObjects(first.columns, first.rows)
    rowCount = rows.length
    if (first.total >= 0) totalRows = first.total
    else if (!first.paged) totalRows = rows.length
    if (first.paged && totalRows >= 0) hasMore = rowCount < totalRows
    else hasMore = !first.paged && rowCount >= EXPORT_PREVIEW_ROWS
    if (rows.length > 0) {
      lines.push(...insertSqlLines(live.profile.type, schema, rows))
      lines.push('')
    }
  }
  return { sql: lines.join('\n'), rowCount, totalRows, hasMore }
}

/** 按机器可用资源计算导出并发度：CPU 核数 × 2，并受空闲内存约束，范围 [2, 16] */
export function computeExportConcurrency(): number {
  const cpus = Array.isArray(os.cpus()) && os.cpus().length > 0 ? os.cpus().length : 4
  const freeMem = os.freemem()
  // 每个并发批次约占数十 MB 行数据，保守按 64MB/并发估算上限
  const memLimit = Math.max(2, Math.floor(freeMem / (64 * 1024 * 1024)))
  return Math.max(2, Math.min(16, Math.min(cpus * 2, memLimit)))
}

/**
 * 把完整转存脚本【分批】写入文件（不拼大字符串，避免内存与主进程阻塞）。
 * 含数据模式：按 EXPORT_BATCH_ROWS 切页，多个分页查询【并发执行】，
 * 同时由写盘循环按页顺序消费结果，兼顾速度与内存占用。
 */
export async function writeTableSqlToFile(
  connId: string,
  table: string,
  mode: ExportSqlMode,
  filePath: string,
  onProgress?: (written: number, total: number) => void
): Promise<{ rowCount: number }> {
  const live = getLive(connId)
  if (!isSqlType(live.profile.type)) {
    throw new Error(`${DB_TYPE_META[live.profile.type].label} 不支持转存 SQL`)
  }
  const schema = await getTableSchema(connId, table)
  const handle = await fs.open(filePath, 'w')
  try {
    if (mode !== 'data') {
      await handle.write(structureSqlLines(live.profile.type, schema).join('\n') + '\n')
    }
    if (mode === 'structure') return { rowCount: 0 }

    const type = live.profile.type
    const q = (n: string) => quoteIdent(type, n)

    // 先取总行数：用于计算分页数与进度分母；失败则退化为串行翻页
    let total = -1
    try {
      const cntRes = await query(
        connId,
        `SELECT COUNT(*) AS c FROM ${q(schema.table)}`,
        { readonly: true }
      )
      if (cntRes.hasResult && cntRes.rows.length > 0) {
        const rowVal = cntRes.rows[0]
        // mysql2/pg 返回对象（键可能是 c / COUNT(*) / 大写 C），其余驱动返回数组
        const first = Array.isArray(rowVal) ? rowVal[0] : Object.values(rowVal as any)[0]
        const n = Number(first)
        total = Number.isFinite(n) && n >= 0 ? n : -1
      }
    } catch {
      total = -1
    }

    const selectSql = buildExportSelect(type, schema)
    const totalPages = total >= 0 ? Math.ceil(total / EXPORT_BATCH_ROWS) : 0

    // 串行兜底（无法统计总数时）：逐页查询直到取空
    if (total < 0) {
      let page = 1
      let written = 0
      for (;;) {
        const res = await queryPaged(connId, selectSql, page, EXPORT_BATCH_ROWS)
        const rows = rowsToObjects(res.columns, res.rows)
        if (rows.length === 0) break
        await handle.write(insertSqlLines(type, schema, rows).join('\n') + '\n')
        written += rows.length
        onProgress?.(written, -1)
        if (rows.length < EXPORT_BATCH_ROWS) break
        page += 1
        await new Promise((resolve) => setImmediate(resolve))
      }
      return { rowCount: written }
    }

    if (total === 0) return { rowCount: 0 }

    // 并发执行分页查询，结果放入 map；写盘循环按页顺序消费，控制内存占用
    const concurrency = computeExportConcurrency()
    const pages = new Map<number, { text: string; count: number }>()
    let nextPage = 1
    let failed: unknown = null
    const workers = Array.from({ length: concurrency }, async () => {
      for (;;) {
        if (failed) return
        const pageNum = nextPage++
        if (pageNum > totalPages) return
        try {
          const res = await queryPaged(connId, selectSql, pageNum, EXPORT_BATCH_ROWS)
          const rows = rowsToObjects(res.columns, res.rows)
          pages.set(pageNum, {
            text: rows.length ? insertSqlLines(type, schema, rows).join('\n') : '',
            count: rows.length
          })
        } catch (e) {
          failed = e
          return
        }
      }
    })

    let written = 0
    let pageNum = 1
    while (pageNum <= totalPages) {
      const cached = pages.get(pageNum)
      if (cached === undefined) {
        // 该页查询失败：立即中止，避免写盘循环空等
        if (failed) break
        // 该页尚未完成：让出事件循环等并发 worker 推进
        await new Promise((resolve) => setImmediate(resolve))
        continue
      }
      pages.delete(pageNum)
      if (cached.text) {
        await handle.write(cached.text + '\n')
        written += cached.count
      }
      onProgress?.(written, total)
      pageNum += 1
    }
    await Promise.all(workers).catch(() => {})
    if (failed) throw failed
    return { rowCount: written }
  } finally {
    await handle.close()
  }
}

async function describeMysql(live: LiveConnection, table: string): Promise<TableInfo> {
  const handle = live.handle as { kind: 'mysql'; pool: mysql.Pool }
  const conn = await handle.pool.getConnection()
  try {
    const dbName = live.profile.database || (await currentMysqlSchema(conn))
    const [cols] = await conn.query(
      `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, COLUMN_COMMENT, EXTRA
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY ORDINAL_POSITION`,
      [dbName, table]
    )
    const [tabs] = await conn.query(
      `SELECT TABLE_COMMENT, ENGINE, TABLE_COLLATION, TABLE_COLLATION, CREATE_OPTIONS FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
      [dbName, table]
    )
    const [idxRows] = await conn.query(
      `SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SEQ_IN_INDEX
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      [dbName, table]
    )
    const [fkRows] = await conn.query(
      `SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
         ON rc.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND rc.CONSTRAINT_NAME = k.CONSTRAINT_NAME
       WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL`,
      [dbName, table]
    )
    const colRows = (cols as any[]) || []
    const collation = (tabs as any[])[0]?.TABLE_COLLATION || ''
    const charset = collation ? collation.split('_')[0] : ''
    // 主键列（COLUMN_KEY=PRI）
    const pkCols = new Set(colRows.filter((c) => c.COLUMN_KEY === 'PRI').map((c) => c.COLUMN_NAME))
    return {
      table,
      comment: (tabs as any[])[0]?.TABLE_COMMENT || '',
      columns: colRows.map((c) => ({
        name: c.COLUMN_NAME,
        type: c.DATA_TYPE,
        nullable: c.IS_NULLABLE === 'YES',
        key: c.COLUMN_KEY || '',
        defaultValue: c.COLUMN_DEFAULT,
        comment: c.COLUMN_COMMENT || '',
        extra: c.EXTRA || ''
      })),
      // 扩展的完整结构（供编辑表/转存 SQL 使用）
      schema: {
        table,
        meta: {
          comment: (tabs as any[])[0]?.TABLE_COMMENT || '',
          engine: (tabs as any[])[0]?.ENGINE || '',
          tablespace: '',
          charset,
          collation
        },
        columns: colRows.map((c): ColumnSchema => ({
          name: c.COLUMN_NAME,
          type: c.DATA_TYPE,
          length: lengthOfMysql(c.DATA_TYPE, c.COLUMN_TYPE),
          nullable: c.IS_NULLABLE === 'YES',
          defaultValue: c.COLUMN_DEFAULT ?? null,
          comment: c.COLUMN_COMMENT || '',
          primaryKey: c.COLUMN_KEY === 'PRI'
        })),
        indexes: buildMysqlIndexes(idxRows as any[]),
        foreignKeys: buildMysqlForeignKeys(fkRows as any[])
      } as TableSchema
    }
  } finally {
    conn.release()
  }
}

/** 从 MySQL COLUMN_TYPE 提取长度，如 varchar(191)→191，decimal(10,2)→10,2 */
function lengthOfMysql(dataType: string, columnType: string): string {
  const m = /\(([^)]*)\)/.exec(columnType || '')
  return m ? m[1] : ''
}

/** MySQL 索引：按 (名称, 列序) 聚合为多列索引 */
function buildMysqlIndexes(rows: any[]): IndexSchema[] {
  const map = new Map<string, IndexSchema>()
  for (const r of rows) {
    const name = r.INDEX_NAME
    if (name === 'PRIMARY') continue // 主键单独在列上体现
    if (!map.has(name)) {
      map.set(name, { name, unique: r.NON_UNIQUE === 0, columns: [] })
    }
    map.get(name)!.columns.push(r.COLUMN_NAME)
  }
  return [...map.values()]
}

/** MySQL 外键：按约束名聚合列与引用 */
function buildMysqlForeignKeys(rows: any[]): ForeignKeySchema[] {
  const map = new Map<string, ForeignKeySchema>()
  for (const r of rows) {
    if (!map.has(r.CONSTRAINT_NAME)) {
      map.set(r.CONSTRAINT_NAME, {
        name: r.CONSTRAINT_NAME,
        columns: [],
        refTable: r.REFERENCED_TABLE_NAME,
        refColumns: []
      })
    }
    const fk = map.get(r.CONSTRAINT_NAME)!
    fk.columns.push(r.COLUMN_NAME)
    if (r.REFERENCED_COLUMN_NAME) fk.refColumns.push(r.REFERENCED_COLUMN_NAME)
  }
  return [...map.values()]
}

async function currentMysqlSchema(conn: mysql.PoolConnection): Promise<string> {
  const [rows] = await conn.query('SELECT DATABASE() AS db')
  return (rows as any[])[0]?.db || ''
}

async function describePg(live: LiveConnection, table: string): Promise<TableInfo> {
  const handle = live.handle as { kind: 'pg'; pool: PgPool }
  // 用 pg_attribute + to_regclass 关联注释，避免字符串拼 regclass 在含大写/特殊字符时失效
  const colRes = await handle.pool.query(
    `SELECT a.attname AS column_name,
            format_type(a.atttypid, a.atttypmod) AS data_type,
            a.attnotnull AS not_null,
            pg_get_expr(ad.adbin, ad.adrelid) AS column_default,
            col_description(a.attrelid, a.attnum) AS comment
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
     WHERE n.nspname = current_schema()
       AND c.relname = $1
       AND a.attnum > 0
       AND NOT a.attisdropped
     ORDER BY a.attnum`,
    [table]
  )
  const commentRes = await handle.pool.query(
    `SELECT obj_description(to_regclass($1), 'pg_class') AS comment`,
    [`${table}`]
  )
  // 主键列
  const pkRes = await handle.pool.query(
    `SELECT a.attname AS column_name
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
     JOIN pg_constraint con ON con.conindid = i.indexrelid
     WHERE n.nspname = current_schema() AND c.relname = $1 AND con.contype = 'p'
     ORDER BY array_position(i.indkey, a.attnum)`,
    [table]
  )
  // 索引
  const idxRes = await handle.pool.query(
    `SELECT i.relname AS index_name, ix.indisunique AS is_unique,
            array_agg(a.attname ORDER BY array_position(ix.indkey, a.attnum)) AS cols
     FROM pg_index ix
     JOIN pg_class c ON c.oid = ix.indrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_class i ON i.oid = ix.indexrelid
     LEFT JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = ANY(ix.indkey)
     WHERE n.nspname = current_schema() AND c.relname = $1
     GROUP BY i.relname, ix.indisunique`,
    [table]
  )
  // 外键
  const fkRes = await handle.pool.query(
    `SELECT con.conname AS name,
            array_agg(a.attname ORDER BY array_position(con.conkey, a.attnum)) AS cols,
            fc.relname AS ref_table,
            array_agg(fa.attname ORDER BY array_position(con.confkey, fa.attnum)) AS ref_cols
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_class fc ON fc.oid = con.confrelid
     LEFT JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
     LEFT JOIN pg_attribute fa ON fa.attrelid = con.confrelid AND fa.attnum = ANY(con.confkey)
     WHERE n.nspname = current_schema() AND c.relname = $1 AND con.contype = 'f'
     GROUP BY con.conname, fc.relname`,
    [table]
  )
  const colRows = (colRes.rows as any[]) || []
  const pkSet = new Set((pkRes.rows as any[]).map((r) => r.column_name))
  const colSchemas: ColumnSchema[] = colRows.map((c) => {
    const fullType = String(c.data_type || '')
    const m = /^(\w+)(?:\((.*)\))?/.exec(fullType)
    return {
      name: c.column_name,
      type: m ? m[1] : fullType,
      length: m && m[2] ? m[2] : '',
      nullable: !c.not_null,
      defaultValue: c.column_default ?? null,
      comment: c.comment || '',
      primaryKey: pkSet.has(c.column_name)
    }
  })
  return {
    table,
    comment: (commentRes.rows[0] as any)?.comment || '',
    columns: colRows.map((c) => ({
      name: c.column_name,
      type: c.data_type,
      nullable: !c.not_null,
      key: '',
      defaultValue: c.column_default,
      comment: c.comment || '',
      extra: ''
    })),
    schema: {
      table,
      meta: { comment: (commentRes.rows[0] as any)?.comment || '', engine: '', tablespace: '', charset: '', collation: '' },
      columns: colSchemas,
      indexes: (idxRes.rows as any[]).map((r) => ({ name: r.index_name, unique: r.is_unique, columns: r.cols || [] })),
      foreignKeys: (fkRes.rows as any[]).map((r) => ({
        name: r.name, columns: r.cols || [], refTable: r.ref_table, refColumns: r.ref_cols || []
      }))
    } as TableSchema
  }
}

async function describeMssql(live: LiveConnection, table: string): Promise<TableInfo> {
  const handle = live.handle as { kind: 'mssql'; pool: MssqlConnectionPool }
  const colRes = await handle.pool
    .request()
    .input('table', table)
    .query(
      `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_NAME = @table
       ORDER BY ORDINAL_POSITION`
    )
  // 主键列
  const pkRes = await handle.pool
    .request()
    .input('table', table)
    .query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
       WHERE TABLE_NAME = @table AND OBJECTPROPERTY(OBJECT_ID(CONSTRAINT_SCHEMA + '.' + CONSTRAINT_NAME), 'IsPrimaryKey') = 1
       ORDER BY ORDINAL_POSITION`
    )
  // 索引
  const idxRes = await handle.pool
    .request()
    .input('table', table)
    .query(
      `SELECT i.name AS index_name, i.is_unique AS is_unique,
              c.name AS col_name, ic.key_ordinal
       FROM sys.indexes i
       JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
       JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
       JOIN sys.tables t ON t.object_id = i.object_id
       WHERE t.name = @table AND i.is_primary_key = 0
       ORDER BY i.name, ic.key_ordinal`
    )
  // 外键
  const fkRes = await handle.pool
    .request()
    .input('table', table)
    .query(
      `SELECT fk.name AS name, fc.name AS col_name,
              rt.name AS ref_table, rc.name AS ref_col
       FROM sys.foreign_keys fk
       JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
       JOIN sys.columns fc ON fc.object_id = fkc.parent_object_id AND fc.column_id = fkc.parent_column_id
       JOIN sys.tables rt ON rt.object_id = fkc.referenced_object_id
       JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
       JOIN sys.tables t ON t.object_id = fkc.parent_object_id
       WHERE t.name = @table
       ORDER BY fk.name, fkc.constraint_column_id`
    )
  const colRows = (colRes.recordset || []) as any[]
  const pkSet = new Set((pkRes.recordset || []).map((r: any) => r.COLUMN_NAME))
  // 索引按名称聚合多列
  const idxMap = new Map<string, IndexSchema>()
  for (const r of (idxRes.recordset || []) as any[]) {
    if (!idxMap.has(r.index_name)) idxMap.set(r.index_name, { name: r.index_name, unique: !!r.is_unique, columns: [] })
    idxMap.get(r.index_name)!.columns.push(r.col_name)
  }
  // 外键按名称聚合
  const fkMap = new Map<string, ForeignKeySchema>()
  for (const r of (fkRes.recordset || []) as any[]) {
    if (!fkMap.has(r.name)) fkMap.set(r.name, { name: r.name, columns: [], refTable: r.ref_table, refColumns: [] })
    const fk = fkMap.get(r.name)!
    fk.columns.push(r.col_name)
    if (r.ref_col) fk.refColumns.push(r.ref_col)
  }
  return {
    table,
    comment: '',
    columns: colRows.map((c: any) => ({
      name: c.COLUMN_NAME,
      type: c.DATA_TYPE,
      nullable: c.IS_NULLABLE === 'YES',
      key: '',
      defaultValue: c.COLUMN_DEFAULT,
      comment: '',
      extra: ''
    })),
    schema: {
      table,
      meta: { comment: '', engine: '', tablespace: '', charset: '', collation: '' },
      columns: colRows.map((c: any): ColumnSchema => ({
        name: c.COLUMN_NAME,
        type: c.DATA_TYPE,
        length: '',
        nullable: c.IS_NULLABLE === 'YES',
        defaultValue: c.COLUMN_DEFAULT ?? null,
        comment: '',
        primaryKey: pkSet.has(c.COLUMN_NAME)
      })),
      indexes: [...idxMap.values()],
      foreignKeys: [...fkMap.values()]
    } as TableSchema
  }
}

async function describeOracle(live: LiveConnection, table: string): Promise<TableInfo> {
  const handle = live.handle as { kind: 'oracle'; pool: oracledb.Pool }
  const conn = await handle.pool.getConnection()
  try {
    const schema = await oracleCurrentSchema(conn)
    const colRes = await conn.execute(
      `SELECT COLUMN_NAME, DATA_TYPE, NULLABLE, DATA_DEFAULT, COMMENTS
       FROM ALL_TAB_COLUMNS tc
       LEFT JOIN ALL_COL_COMMENTS acc ON acc.OWNER = tc.OWNER AND acc.TABLE_NAME = tc.TABLE_NAME AND acc.COLUMN_NAME = tc.COLUMN_NAME
       WHERE tc.OWNER = :owner AND tc.TABLE_NAME = :table
       ORDER BY tc.COLUMN_ID`,
      [schema, table],
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    )
    const tabRes = await conn.execute(
      `SELECT COMMENTS FROM ALL_TAB_COMMENTS WHERE OWNER = :owner AND TABLE_NAME = :table`,
      [schema, table],
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    )
    // 主键列（约束类型 P）
    const pkRes = await conn.execute(
      `SELECT cc.COLUMN_NAME FROM ALL_CONSTRAINTS c
       JOIN ALL_CONS_COLUMNS cc ON cc.OWNER = c.OWNER AND cc.CONSTRAINT_NAME = c.CONSTRAINT_NAME
       WHERE c.OWNER = :owner AND c.TABLE_NAME = :table AND c.CONSTRAINT_TYPE = 'P'
       ORDER BY cc.POSITION`,
      [schema, table],
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    )
    // 索引（排除主键约束产生的索引）
    const idxRes = await conn.execute(
      `SELECT i.INDEX_NAME, i.UNIQUENESS, ic.COLUMN_NAME, ic.COLUMN_POSITION
       FROM ALL_INDEXES i
       JOIN ALL_IND_COLUMNS ic ON ic.INDEX_OWNER = i.INDEX_OWNER AND ic.INDEX_NAME = i.INDEX_NAME
       LEFT JOIN ALL_CONSTRAINTS c ON c.INDEX_OWNER = i.INDEX_OWNER AND c.INDEX_NAME = i.INDEX_NAME
       WHERE i.TABLE_OWNER = :owner AND i.TABLE_NAME = :table AND c.CONSTRAINT_NAME IS NULL
       ORDER BY i.INDEX_NAME, ic.COLUMN_POSITION`,
      [schema, table],
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    )
    // 外键（约束类型 R）
    const fkRes = await conn.execute(
      `SELECT cc.CONSTRAINT_NAME, cc.COLUMN_NAME, rc.TABLE_NAME AS REF_TABLE, rcc.COLUMN_NAME AS REF_COLUMN
       FROM ALL_CONSTRAINTS c
       JOIN ALL_CONS_COLUMNS cc ON cc.OWNER = c.OWNER AND cc.CONSTRAINT_NAME = c.CONSTRAINT_NAME
       JOIN ALL_CONSTRAINTS rc ON rc.OWNER = c.R_OWNER AND rc.CONSTRAINT_NAME = c.R_CONSTRAINT_NAME
       LEFT JOIN ALL_CONS_COLUMNS rcc ON rcc.OWNER = rc.OWNER AND rcc.CONSTRAINT_NAME = rc.CONSTRAINT_NAME AND rcc.POSITION = cc.POSITION
       WHERE c.OWNER = :owner AND c.TABLE_NAME = :table AND c.CONSTRAINT_TYPE = 'R'
       ORDER BY cc.CONSTRAINT_NAME, cc.POSITION`,
      [schema, table],
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    )
    const pkSet = new Set(((pkRes.rows as any[]) || []).map((r) => r.COLUMN_NAME))
    // 索引按名聚合
    const idxMap = new Map<string, IndexSchema>()
    for (const r of (idxRes.rows as any[]) || []) {
      if (!idxMap.has(r.INDEX_NAME)) idxMap.set(r.INDEX_NAME, { name: r.INDEX_NAME, unique: r.UNIQUENESS === 'UNIQUE', columns: [] })
      idxMap.get(r.INDEX_NAME)!.columns.push(r.COLUMN_NAME)
    }
    // 外键按名聚合
    const fkMap = new Map<string, ForeignKeySchema>()
    for (const r of (fkRes.rows as any[]) || []) {
      if (!fkMap.has(r.CONSTRAINT_NAME)) fkMap.set(r.CONSTRAINT_NAME, { name: r.CONSTRAINT_NAME, columns: [], refTable: r.REF_TABLE, refColumns: [] })
      const fk = fkMap.get(r.CONSTRAINT_NAME)!
      fk.columns.push(r.COLUMN_NAME)
      if (r.REF_COLUMN) fk.refColumns.push(r.REF_COLUMN)
    }
    return {
      table,
      comment: (tabRes.rows as any[])[0]?.COMMENTS || '',
      columns: ((colRes.rows as any[]) || []).map((c) => ({
        name: c.COLUMN_NAME,
        type: c.DATA_TYPE,
        nullable: c.NULLABLE === 'Y',
        key: '',
        defaultValue: c.DATA_DEFAULT ?? null,
        comment: c.COMMENTS || '',
        extra: ''
      })),
      schema: {
        table,
        meta: { comment: (tabRes.rows as any[])[0]?.COMMENTS || '', engine: '', tablespace: '', charset: '', collation: '' },
        columns: ((colRes.rows as any[]) || []).map((c): ColumnSchema => ({
          name: c.COLUMN_NAME,
          type: c.DATA_TYPE,
          length: '',
          nullable: c.NULLABLE === 'Y',
          defaultValue: c.DATA_DEFAULT ?? null,
          comment: c.COMMENTS || '',
          primaryKey: pkSet.has(c.COLUMN_NAME)
        })),
        indexes: [...idxMap.values()],
        foreignKeys: [...fkMap.values()]
      } as TableSchema
    }
  } finally {
    await conn.close().catch(() => {})
  }
}

async function describeRedis(live: LiveConnection, key: string): Promise<TableInfo> {
  const handle = live.handle as { kind: 'redis'; client: Redis }
  const type = (await handle.client.type(key)) as string
  const redisType = type === 'none' ? 'none' : type
  return {
    table: key,
    comment: `Redis ${redisType}`,
    columns: [
      {
        name: 'value',
        type: redisType,
        nullable: false,
        key: '',
        defaultValue: null,
        comment: `类型：${redisType}`,
        extra: ''
      }
    ]
  }
}

async function describeMongo(live: LiveConnection, collection: string): Promise<TableInfo> {
  const handle = live.handle as { kind: 'mongo'; client: MongoClient; db: Db }
  const doc = await handle.db.collection(collection).findOne({})
  const columns: ColumnInfo[] = []
  if (doc) {
    for (const [k, v] of Object.entries(doc)) {
      columns.push({
        name: k,
        type: mongoTypeOf(v),
        nullable: true,
        key: k === '_id' ? 'PK' : '',
        defaultValue: null,
        comment: '',
        extra: ''
      })
    }
  }
  return { table: collection, comment: `集合：${collection}`, columns }
}

function mongoTypeOf(v: any): string {
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'object') {
    if (typeof v.toHexString === 'function') return 'objectId'
    if (v instanceof Date) return 'date'
    return 'object'
  }
  return typeof v
}

export async function sampleRows(connId: string, table: string, limit = 20): Promise<QueryResult> {
  const live = getLive(connId)
  const safeTable = sanitizeName(live.profile.type, table)

  switch (live.handle.kind) {
    case 'mysql':
    case 'pg':
    case 'mssql':
    case 'oracle': {
      const quoted = quoteIdent(live.profile.type, safeTable)
      const n = Math.min(Number(limit) || 20, 200)
      let sql: string
      if (live.profile.type === 'sqlserver') {
        sql = `SELECT TOP ${n} * FROM ${quoted}`
      } else if (live.profile.type === 'oracle') {
        sql = `SELECT * FROM ${quoted} FETCH FIRST ${n} ROWS ONLY`
      } else if (live.profile.type === 'postgresql') {
        sql = `SELECT * FROM ${quoted} LIMIT ${n}`
      } else {
        sql = `SELECT * FROM ${quoted} LIMIT ${n}`
      }
      return query(connId, sql, { readonly: true })
    }
    case 'redis':
      return sampleRedis(live, safeTable)
    case 'mongo': {
      const rows = await live.handle.db
        .collection(safeTable)
        .find({})
        .limit(Math.min(Number(limit) || 20, 200))
        .toArray()
      return mongoResult(rows, 0)
    }
    default:
      throw new Error('不支持的数据库类型')
  }
}

async function sampleRedis(live: LiveConnection, key: string): Promise<QueryResult> {
  const handle = live.handle as { kind: 'redis'; client: Redis }
  const type = (await handle.client.type(key)) as string
  const start = Date.now()
  switch (type) {
    case 'string':
      return redisResult(await handle.client.get(key), Date.now() - start)
    case 'hash':
      return redisResult(await handle.client.hgetall(key), Date.now() - start)
    case 'list':
      return redisResult(await handle.client.lrange(key, 0, -1), Date.now() - start)
    case 'set':
      return redisResult(await handle.client.smembers(key), Date.now() - start)
    case 'zset': {
      const rows = await handle.client.zrange(key, '0', '-1', 'WITHSCORES')
      return {
        columns: ['member', 'score'],
        rows: pairZsetRows(rows),
        hasResult: true,
        durationMs: Date.now() - start
      }
    }
    case 'stream':
      return redisResult(await handle.client.xrange(key, '-', '+'), Date.now() - start)
    case 'none':
      return { columns: [], rows: [], hasResult: false, durationMs: 0, message: '键不存在' }
    default:
      return redisResult(await handle.client.get(key), Date.now() - start)
  }
}

// ---------------------------------------------------------------------------
// 表名相似度（供 AI 报错分析推荐相似表）
// ---------------------------------------------------------------------------

/**
 * 在真实表名列表中，找出与目标表名“相似”的候选表。
 * 相似度综合：包含关系、前缀匹配、词根（词干级）匹配、编辑距离。
 * @returns 按相似度从高到低排序的候选表名（最多 max 个，不含完全同名的表）
 */
export function findSimilarTables(target: string, allTables: string[], max = 3): string[] {
  const t = target.toLowerCase().replace(/[`"'\s]/g, '')
  if (!t) return []

  const scored = allTables
    .filter((tab) => tab.toLowerCase() !== t)
    .map((tab) => {
      const s = tab.toLowerCase()
      let score = 0
      if (s.includes(t) || t.includes(s)) score += 60
      if (s.startsWith(t) || t.startsWith(s)) score += 20
      score += rootMatchScore(t, s.split('_'))
      const ed = levenshtein(t, s)
      const nearLen = ed <= Math.max(2, Math.floor(Math.max(t.length, s.length) * 0.4))
      if (nearLen) score += Math.max(0, 8 - Math.floor(ed / 2))
      return { tab, score }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)

  return scored.slice(0, max).map((x) => x.tab)
}

/** 计算两个字符串的编辑距离（Levenshtein） */
function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0))
  for (let i = 0; i <= m; i++) dp[i][0] = i
  for (let j = 0; j <= n; j++) dp[0][j] = j
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
    }
  }
  return dp[m][n]
}

/**
 * 词干归一化：去除常见英文复数/后缀，用于“词根级”比对。
 * users → user，categories → categor，orders → order
 */
function stem(word: string): string {
  let w = word.toLowerCase()
  if (/ies$/.test(w) && w.length > 3) return w.slice(0, -3) + 'y'
  if (/(ches|shes|xes|ses|zes)$/.test(w) && w.length > 3) return w.slice(0, -2)
  if (/s$/.test(w) && w.length > 2) return w.slice(0, -1)
  if (/(er|or)$/.test(w) && w.length > 4) return w.slice(0, -2)
  return w
}

/**
 * 词根匹配得分：目标词与真实表各词根做“词干级”比对。
 * 覆盖 sys_user ↔ users、user_info ↔ user 这类语义关联。
 */
function rootMatchScore(target: string, roots: string[]): number {
  const tStem = stem(target)
  const tRoots = target.split('_').map(stem)
  let best = 0
  for (const raw of roots) {
    const rStem = stem(raw)
    if (!rStem || !tStem) continue
    if (rStem === tStem) {
      best = Math.max(best, 30)
      continue
    }
    if (rStem.includes(tStem) || tStem.includes(rStem)) {
      best = Math.max(best, 24)
      continue
    }
    const ed = levenshtein(tStem, rStem)
    if (ed <= 1) best = Math.max(best, 20 - ed * 5)
  }
  const tAll = tRoots.join('')
  for (const raw of roots) {
    const rStem = stem(raw)
    if (rStem && (rStem.includes(tAll) || tAll.includes(rStem)) && tAll) {
      best = Math.max(best, 22)
    }
  }
  return best
}
