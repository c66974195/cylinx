/**
 * electron 层纯逻辑模块单元测试（无需真实 MySQL / LLM / Electron）。
 * 运行：npx tsx electron/logicTest.ts
 */
import { encrypt, safeDecrypt } from './crypto'
import { loadAiConfig, saveAiConfig, migrateLegacyGroups } from './configStore'
import {
  isReadonlySql,
  findSimilarTables,
  testConnection,
  executeStatements,
  formatRedisResult,
  pairZsetRows,
  savedPasswordOf
} from './db'
import { splitSqlStatements, splitMultiTableTruncate } from './sqlSplit'
import { validateSqlScript } from './sqlValidate'
import { buildTableBatchSql, TABLE_BATCH_LABEL } from './tableBatchSql'
import {
  buildPaginatedSql, isPageableQuery, stripPagination, stripOrderBy, maskLiterals, maskTopLevel, applySort, stripTrailingLineComment, buildFallbackCountSql
} from './pagination'
import { readCountValue } from './db'
import {
  quoteIdent, systemPromptFor, normalizeType, DB_TYPE_META,
  isReadonlyCommand, parseCommandLine
} from './dialect'
import {
  loadConversation,
  saveConversation,
  deleteConversation,
} from './conversationStore'
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { createHash, createCipheriv, randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { extractSuggestedSql } from '../src/sqlExtract'
import { shouldSkipAiAnalysis } from '../src/sqlError'
import { formatDateTimeValue, isContinueCommand, buildContinuePrompt, looksLikeSql } from '../src/util'
import {
  diagnoseSql,
  collectSqlRefs,
  extractReferencedTables,
  detectKeywordTypos,
  tokenizeSql,
  similarNames
} from './sqlDiagnose'
import { extractPrimaryTable } from './aiAgent'
import { normalizeDbType, isSqlConn, looksLikeDirectCommand } from '../src/connType'
import { COMPLETION_KEYWORDS, wordPatternFor, validForPatternFor } from '../src/completionKeywords'
import type { ConnectionProfile, AgentStep } from '../src/types'
import { FREE_MODEL_BASE_URL, FREE_MODEL_GROUP, WORKBUDDY_CN_BASE_URL, workbuddyGroupName } from '../src/types'
import {
  newRunId,
  mergeStep,
  groupSteps,
  shortLabel,
  lastRunId,
  TASK_DONE_TEXT,
  taskDoneText,
  normalizeFinalAnswer,
  isDoneOnly,
  cacheHitPct
} from '../src/agentSteps'
import {
  createTableSql,
  alterTableSql,
  exportTableSql,
  columnTypeSql,
  type TableSchema
} from './tableSchema'
import {
  normalizeCell, projectRow, sheetName, excelFilename, buildExcelBuffer
} from './excelExport'
import {
  stableStringify, computeCacheKey, completionSize, isCacheableCompletion,
  createCacheEntry, trimHistory, LlmCache, setSharedLlmCache,
  CACHE_PROMPT_VERSION, CACHE_MAX_ENTRIES, CACHE_MAX_HISTORY
} from './llmCache'
import { completeWithCache } from './aiAgent'
import type { ChatMessage } from './llm'
import {
  estimateTokens, trimMessages, contextBudget, DEFAULT_CONTEXT_WINDOW
} from './contextBudget'
import { inferModelDefaults, isReasoningModel, vendorOf } from './modelDefaults'
import { parseFreeModelListing, KILO_HEADERS } from './freeModels'
import {
  parseWorkbuddyCatalog, chatBaseOf, isExpired, discoverCredentials, originOf, collectBadges,
  isEncryptedFieldWrapper, deriveAtRestKey, deriveAtRestKeyId, openEncryptedField, fieldAad
} from './workbuddy'

const existsSyncSafe = (p: string) => {
  try { return existsSync(p) } catch { return false }
}

let pass = 0
let fail = 0
const ok = (name: string, cond: boolean) => {
  if (cond) { pass++; console.log('✅ ' + name) }
  else { fail++; console.log('❌ ' + name) }
}

void (async () => {

console.log('— 1. AES 加解密往返 —')
const secret = 'p@ssw0rd-测试123'
const enc = encrypt(secret)
ok('加密结果非明文', !enc.includes(secret) && enc.length > 0)
ok('解密可还原原文', safeDecrypt(enc) === secret)
ok('篡改密文解密返回空串', safeDecrypt(enc.slice(0, -4) + 'AAAA') === '')
ok('空密文安全返回空串', safeDecrypt('') === '')

console.log('— 2. 多模型配置存储 —')
const cfg = {
  models: [
    { id: 'm1', name: 'GPT', apiKey: 'sk-1', baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    { id: 'm2', name: 'DeepSeek', apiKey: 'sk-2', baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  ],
  activeId: 'm2',
}
await saveAiConfig(cfg)
// saveAiConfig 为异步落盘（fire-and-forget），等待文件写入完成后再读取
const cfgFile = path.join(process.cwd(), '.data', 'aiConfig.json')
let waitMs = 0
while (waitMs < 500 && !existsSyncSafe(cfgFile)) {
  await new Promise((r) => setTimeout(r, 20))
  waitMs += 20
}
const loaded = loadAiConfig()
ok('磁盘文件已落盘', existsSyncSafe(cfgFile))
ok('落盘内容为 2 个模型', JSON.parse(readFileSync(cfgFile, 'utf-8')).models.length === 2)
ok('保存后能读回 2 个模型', loaded.models.length === 2)
ok('activeId 正确', loaded.activeId === 'm2')
ok('模型字段完整', loaded.models[0].model === 'gpt-4o-mini' && loaded.models[1].baseURL.includes('deepseek'))

console.log('— 2b. 自定义模型组 —')
const groupCfg = {
  models: [
    { id: 'm1', name: 'GPT', apiKey: 'sk-1', baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini', groupId: 'g1' },
    { id: 'm2', name: 'DS', apiKey: 'sk-2', baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  ],
  activeId: 'm1',
  groups: [
    { id: 'g1', name: '生产', order: 0, color: '#3b82f6' },
    { id: 'g2', name: '测试', order: 1 },
  ],
}
await saveAiConfig(groupCfg)
const groupLoaded = loadAiConfig()
ok('组列表落盘并读回', groupLoaded.groups?.length === 2 && groupLoaded.groups[0].name === '生产')
ok('组颜色保留', groupLoaded.groups?.[0].color === '#3b82f6')
ok('模型 groupId 保留', groupLoaded.models[0].groupId === 'g1')
ok('未分组模型无 groupId', !groupLoaded.models[1].groupId)
const legacy = migrateLegacyGroups(
  [
    { id: 'a', name: 'A', apiKey: '', baseURL: '', model: 'a', group: '旧目录' },
    { id: 'b', name: 'B', apiKey: '', baseURL: 'https://ai-gateway.kilo.ai/api/v1', model: 'b', group: 'Our Free Model' },
  ] as any,
  []
)
ok('旧自定义 group 升级为 ModelGroup', legacy.groups.length === 1 && legacy.groups[0].name === '旧目录' && legacy.models[0].groupId === legacy.groups[0].id)
ok('内置渠道组不迁移', !legacy.models[1].groupId && legacy.groups.length === 1)

console.log('— 3. SQL 只读守卫 —')
ok('SELECT 判定只读', isReadonlySql('SELECT * FROM users') === true)
ok('SHOW 判定只读', isReadonlySql('SHOW TABLES') === true)
ok('DESCRIBE 判定只读', isReadonlySql('DESCRIBE users') === true)
ok('EXPLAIN 判定只读', isReadonlySql('EXPLAIN SELECT 1') === true)
ok('DELETE 判定非只读', isReadonlySql('DELETE FROM users') === false)
ok('DROP 判定非只读', isReadonlySql('DROP TABLE users') === false)
ok('UPDATE 判定非只读', isReadonlySql('UPDATE users SET a=1') === false)
ok('TRUNCATE 判定非只读', isReadonlySql('TRUNCATE TABLE users') === false)
ok('注释混淆后仍识别 DROP', isReadonlySql('/* x */ DROP TABLE users') === false)
ok('注释混淆后仍识别 SELECT', isReadonlySql('-- x\nSELECT 1') === true)

console.log('— 4. 会话持久化 —')
const conv = {
  connId: 'test-conn',
  history: [{ role: 'user', content: '查重复数据' } as const],
  steps: [],
  answer: '',
  lastSql: 'SELECT 1',
  data: { columns: ['a'], rows: [{ a: 1 }] },
  query: {
    result: { columns: ['a'], rows: [{ a: 1 }, { a: 2 }], hasResult: true, durationMs: 12 },
    resultSql: 'SELECT a FROM t',
    page: 2, pageSize: 100, total: 250, totalPages: 3, paged: true
  }
}
saveConversation('test-conn', conv)
// saveConversation 同为异步落盘，等待文件写入完成
const convFile = path.join(process.cwd(), '.data', 'conversations', 'test-conn.json')
let w2 = 0
while (w2 < 500 && !existsSyncSafe(convFile)) {
  await new Promise((r) => setTimeout(r, 20))
  w2 += 20
}
const back = loadConversation('test-conn')
ok('保存后能读回会话', back !== null)
ok('历史消息还原', back !== null && back.history[0].content === '查重复数据')
ok('SQL 记录还原', back !== null && back.lastSql === 'SELECT 1')
ok('查询结果快照还原（result/分页元信息）',
  back !== null && !!back.query && back.query.result !== null &&
  back.query.result.rows.length === 2 && back.query.resultSql === 'SELECT a FROM t' &&
  back.query.page === 2 && back.query.pageSize === 100 &&
  back.query.total === 250 && back.query.totalPages === 3 && back.query.paged === true)
// 验证查询快照行数截断（复用 test-conn，随后统一清理）
saveConversation('test-conn', { ...conv, query: { ...conv.query!, result: { ...conv.query!.result!, rows: Array.from({length: 300}, (_, i) => ({a:i})) } } })
let wq = 0
const truncFile = path.join(process.cwd(), '.data', 'conversations', 'test-conn.json')
while (wq < 500) {
  await new Promise((r) => setTimeout(r, 20))
  wq += 20
  const t = loadConversation('test-conn')
  if (t && t.query && t.query.result && t.query.result.rows.length === 200) break
}
const truncated = loadConversation('test-conn')
ok('查询快照行数超限时被截断为 200，分页元信息保留',
  truncated !== null && !!truncated.query && truncated.query.result !== null &&
  truncated.query.result.rows.length === 200 && truncated.query.total === 250)
deleteConversation('test-conn')
// deleteConversation 同为异步落盘，等待文件删除完成后再读取
let w3 = 0
while (w3 < 500 && existsSyncSafe(convFile)) {
  await new Promise((r) => setTimeout(r, 20))
  w3 += 20
}
ok('删除后读回为空', loadConversation('test-conn') === null)

console.log('— 5. 表名相似度匹配（表不存在时推荐相似表）—')
const realTables = ['sys_user', 'user_info', 'user_log', 'orders', 'sys_role', 'product', 'customer']
ok('users 推荐到 sys_user', findSimilarTables('users', realTables).includes('sys_user'))
ok('users 推荐到 user_info', findSimilarTables('users', realTables).includes('user_info'))
ok('order 匹配到 orders（单复数）', findSimilarTables('order', realTables)[0] === 'orders')
ok('prodict（拼写错误）匹配到 product', findSimilarTables('prodict', realTables).includes('product'))
ok('不存在自身同名表', !findSimilarTables('sys_user', realTables).includes('sys_user'))
ok('usr 推荐到 sys_user', findSimilarTables('usr', realTables).includes('sys_user'))
ok('空目标返回空数组', findSimilarTables('', realTables).length === 0)
ok('无相似表返回空数组', findSimilarTables('zzz_unrelated', realTables).length === 0)
ok('最多返回 max 个', findSimilarTables('user', realTables, 2).length <= 2)

console.log('— 6. 从 AI 分析文本提取「立即执行」的 SQL —')
const userScenario = `🤖 分析
1）错误原因
表 \`user_opera\` 不存在；您可能想查询的是 \`user_operation_log\`。
2）修改建议
将表名改为真实存在的 \`user_operation_log\`。如需指定字段，可先执行：
\`\`\`sql
SHOW COLUMNS FROM \`user_operation_log\`;
\`\`\`
3）修正后的 SQL 示例
\`\`\`sql
SELECT *
FROM \`user_operation_log\`;
\`\`\``
ok('用户场景：取修正后的 SELECT，而非 SHOW COLUMNS',
  extractSuggestedSql(userScenario, 'SELECT * FROM user_opera').replace(/\s+/g, ' ').includes('SELECT * FROM `user_operation_log`'))
ok('用户场景：结果不含 SHOW COLUMNS',
  !/show\s+columns/i.test(extractSuggestedSql(userScenario, 'SELECT * FROM user_opera')))
ok('无标题时按语义匹配选 SELECT（原 SQL 为 SELECT）',
  /select/i.test(extractSuggestedSql('```sql\nSHOW COLUMNS FROM t;\n```\n```sql\nSELECT * FROM t;\n```', 'SELECT * FROM user_opera')))
ok('原 SQL 为 SELECT 时不会选 SHOW 语句',
  !/show\s+columns/i.test(extractSuggestedSql('```sql\nSHOW COLUMNS FROM t;\n```\n```sql\nSELECT * FROM t;\n```', 'SELECT * FROM t')))
ok('仅有辅助语句时兜底返回最后代码块',
  /show\s+columns/i.test(extractSuggestedSql('```sql\nSHOW COLUMNS FROM t;\n```', 'SELECT * FROM t')))
ok('无代码块返回空串', extractSuggestedSql('没有 SQL', 'SELECT 1') === '')
ok('多块无标题时倾向信息更完整的 SELECT',
  extractSuggestedSql('```sql\nDESC t;\n```\n```sql\nSELECT id, name FROM t WHERE id > 0;\n```', 'SELECT * FROM t').includes('id, name'))
ok('空文本返回空串', extractSuggestedSql('', '') === '')

console.log('— 7. 多数据库方言 —')
ok('MySQL 反引号引用', quoteIdent('mysql', 'users') === '`users`')
ok('PostgreSQL 双引号引用', quoteIdent('postgresql', 'users') === '"users"')
ok('SQL Server 方括号引用', quoteIdent('sqlserver', 'users') === '[users]')
ok('Oracle 双引号引用', quoteIdent('oracle', 'users') === '"users"')
ok('引用会剥离原有引号', quoteIdent('mysql', '`users`') === '`users`')
ok('PostgreSQL SELECT 只读', isReadonlySql('SELECT 1', 'postgresql') === true)
ok('PostgreSQL SHOW 只读', isReadonlySql('SHOW TABLES', 'postgresql') === true)
ok('PostgreSQL DELETE 非只读', isReadonlySql('DELETE FROM t', 'postgresql') === false)
ok('SQL Server SELECT 只读', isReadonlySql('SELECT 1', 'sqlserver') === true)
ok('SQL Server DELETE 非只读', isReadonlySql('DELETE FROM t', 'sqlserver') === false)
ok('Oracle SELECT 只读', isReadonlySql('SELECT 1 FROM DUAL', 'oracle') === true)
ok('Oracle DROP 非只读', isReadonlySql('DROP TABLE t', 'oracle') === false)
ok('未知类型按 MySQL 归一', normalizeType('xxx') === 'mysql')
ok('缺省类型按 MySQL 归一', normalizeType(undefined) === 'mysql')
ok(
  '各类型默认端口正确',
  DB_TYPE_META.mysql.defaultPort === 3306 &&
    DB_TYPE_META.postgresql.defaultPort === 5432 &&
    DB_TYPE_META.sqlserver.defaultPort === 1433 &&
    DB_TYPE_META.oracle.defaultPort === 1521 &&
    DB_TYPE_META.redis.defaultPort === 6379 &&
    DB_TYPE_META.mongodb.defaultPort === 27017
)
ok('SQL 类类型标记', DB_TYPE_META.mysql.sql && DB_TYPE_META.oracle.sql && !DB_TYPE_META.redis.sql && !DB_TYPE_META.mongodb.sql)
ok(
  'systemPromptFor 返回对应方言提示',
  systemPromptFor('postgresql').includes('PostgreSQL') &&
    systemPromptFor('sqlserver').includes('SQL Server') &&
    systemPromptFor('oracle').includes('Oracle') &&
    systemPromptFor('redis').includes('Redis') &&
    systemPromptFor('mongodb').includes('MongoDB')
)
ok('systemPromptFor 默认 MySQL', systemPromptFor('mysql').includes('MySQL'))

console.log('— 8. SQL 直执 / AI Agent 分流（按数据库类型）—')
const connOf = (type: string): ConnectionProfile => ({
  id: 'c',
  name: 'c',
  type: type as ConnectionProfile['type'],
  host: '127.0.0.1',
  port: 0,
  user: 'u',
  database: ''
})
const mysql = connOf('mysql')
const redis = connOf('redis')
const mongo = connOf('mongodb')

ok('类型归一：未知 → mysql', normalizeDbType('xxx') === 'mysql')
ok('类型归一：缺省 → mysql', normalizeDbType(undefined) === 'mysql')
ok('类型归一：保留合法类型', normalizeDbType('redis') === 'redis')
ok('MySQL 视为 SQL 类', isSqlConn(mysql) === true)
ok('Redis 视为非 SQL 类', isSqlConn(redis) === false)
ok('MongoDB 视为非 SQL 类', isSqlConn(mongo) === false)
ok('无连接时按 SQL 类处理', isSqlConn(null) === true)

// SQL 类：沿用 SQL 关键字判断
ok('MySQL：SELECT 直接执行', looksLikeDirectCommand(mysql, 'SELECT * FROM users') === true)
ok('MySQL：自然语言交给 AI', looksLikeDirectCommand(mysql, '统计每个用户的订单数') === false)
ok('MySQL：SQL + 自然语言混合输入交给 AI（不直接执行）',
  looksLikeDirectCommand(mysql, "INSERT INTO t (a) VALUES (1); 清理通过这个sql插入的数据") === false &&
  looksLikeDirectCommand(mysql, "INSERT INTO t (a) VALUES ('中文内容')") === true &&
  looksLikeDirectCommand(mysql, 'SELECT * FROM t; 然后删除旧数据') === false)

// Redis：命令不能当 SQL 直执
ok('Redis：GET 命令交给 AI（不被当 SQL）', looksLikeDirectCommand(redis, 'GET user:1001') === false)
ok('Redis：SET 命令交给 AI', looksLikeDirectCommand(redis, 'SET foo bar') === false)
ok('Redis：KEYS 命令交给 AI', looksLikeDirectCommand(redis, 'KEYS user:*') === false)
ok('Redis：SELECT 字样仍交给 AI', looksLikeDirectCommand(redis, 'SELECT * FROM t') === false)
ok('Redis：自然语言交给 AI', looksLikeDirectCommand(redis, '查一下登录次数最多的用户') === false)

// MongoDB：仅纯 JSON 的只读查询直执
ok('Mongo：JSON find 只读查询直接执行',
  looksLikeDirectCommand(mongo, '{"collection":"users","operation":"find","filter":{},"limit":20}') === true)
ok('Mongo：省略 operation 默认 find 直接执行',
  looksLikeDirectCommand(mongo, '{"collection":"users","filter":{"age":{"$gt":18}}}') === true)
ok('Mongo：JSON 写操作交给 AI',
  looksLikeDirectCommand(mongo, '{"collection":"users","operation":"insertOne","document":{"a":1}}') === false)
ok('Mongo：JSON deleteMany 交给 AI',
  looksLikeDirectCommand(mongo, '{"collection":"users","operation":"deleteMany","filter":{}}') === false)
ok('Mongo：未在白名单的 replaceOne 交给 AI',
  looksLikeDirectCommand(mongo, '{"collection":"users","operation":"replaceOne","filter":{},"replacement":{}}') === false)
ok('Mongo：自然语言交给 AI', looksLikeDirectCommand(mongo, '统计每个城市的用户数') === false)
ok('Mongo：非法 JSON 交给 AI', looksLikeDirectCommand(mongo, '{collection: users') === false)
ok('Mongo：非集合 JSON 交给 AI', looksLikeDirectCommand(mongo, '{"a":1}') === false)

/**
 * 最小 RESP 假 Redis，用于 Redis 连接时序回归。
 * ioredis 握手实测序列：HELLO 3 AUTH default <pw> / CLIENT SETINFO ×2 / INFO / PING。
 * delayMs 故意延迟响应，让「握手未完成时发命令」这一 bug 必定暴露。
 */
async function startFakeRedis(opts: { delayMs?: number; authError?: string } = {}) {
  let connCount = 0
  const helloArgs: string[][] = []
  const srv = net.createServer((sock) => {
    connCount++
    let buf = ''
    sock.on('data', (chunk) => {
      buf += chunk.toString()
      const reply = (s: string) => {
        if (sock.destroyed) return
        if (opts.delayMs) setTimeout(() => !sock.destroyed && sock.write(s), opts.delayMs)
        else sock.write(s)
      }
      // 逐个解析完整的 RESP 数组命令（处理粘包 / 半包）
      for (;;) {
        const head = /^\*(\d+)\r\n/.exec(buf)
        if (!head) break
        const n = Number(head[1])
        let pos = head[0].length
        const args: string[] = []
        let complete = true
        for (let i = 0; i < n; i++) {
          const am = /^\$(\d+)\r\n/.exec(buf.slice(pos))
          if (!am) { complete = false; break }
          const start = pos + am[0].length
          const len = Number(am[1])
          if (buf.length < start + len + 2) { complete = false; break }
          args.push(buf.slice(start, start + len))
          pos = start + len + 2
        }
        if (!complete) break
        buf = buf.slice(pos)
        const cmd = (args[0] || '').toUpperCase()
        if (cmd === 'HELLO') helloArgs.push(args)
        if (opts.authError && (cmd === 'HELLO' || cmd === 'AUTH')) {
          reply(`-${opts.authError}\r\n`)
        } else if (cmd === 'PING') {
          reply('+PONG\r\n')
        } else if (cmd === 'INFO') {
          const body = '# Server\r\nredis_version:7.0.0\r\nloading:0\r\n\r\n'
          reply(`$${Buffer.byteLength(body)}\r\n${body}\r\n`)
        } else if (cmd === 'HELLO') {
          reply('%1\r\n$6\r\nserver\r\n$5\r\nredis\r\n')
        } else {
          reply('+OK\r\n')
        }
      }
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  return {
    port: (srv.address() as net.AddressInfo).port,
    close: () => srv.close(),
    count: () => connCount,
    helloArgs
  }
}

const redisProfile = (port: number, password: string): ConnectionProfile => ({
  id: 't_redis', name: 't', type: 'redis', host: '127.0.0.1', port,
  user: 'root', password, database: '0'
})

console.log('— 9. Redis 连接失败时不泄漏句柄（不无限重连）—')
{
  // 假 Redis：HELLO 握手回 NOAUTH，模拟「需要认证 / 密码错误」
  const fake = await startFakeRedis({
    authError: 'NOAUTH HELLO must be called with the client already authenticated'
  })
  let errMsg = ''
  const race = Promise.race([
    testConnection(redisProfile(fake.port, 'wrong-pass')),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 12000))
  ])
  try {
    await race
  } catch (e: any) {
    errMsg = e?.message ?? String(e)
  }
  // 给潜在的重连留出时间：若句柄未被关闭，ioredis 会持续重连导致连接数上涨
  await new Promise((r) => setTimeout(r, 800))
  ok('Redis 认证失败时 testConnection 失败而非挂起', errMsg !== '' && errMsg !== 'timeout')
  ok('失败原因是服务端 NOAUTH 而非握手时序', /NOAUTH/i.test(errMsg) && !/Stream isn't writeable/i.test(errMsg))
  ok('Redis 失败后不再持续重连（句柄已关闭）', fake.count() <= 3)
  fake.close()
}

console.log('— 10. 补全关键字按数据库类型切换 —')
const kw = (t: string) => COMPLETION_KEYWORDS[t as keyof typeof COMPLETION_KEYWORDS]
const has = (t: string, ...words: string[]) => {
  const list = kw(t).map((w) => w.toLowerCase())
  return words.every((w) => list.includes(w.toLowerCase()))
}
ok('六种类型都有关键字表',
  ['mysql', 'postgresql', 'sqlserver', 'oracle', 'redis', 'mongodb'].every((t) => kw(t).length >= 20))
ok('Redis 补全含常用命令', has('redis', 'GET', 'SET', 'HGETALL', 'EXPIRE', 'LPUSH', 'ZRANGE'))
ok('Redis 补全不含 MySQL 专属关键字', !has('redis', 'AUTO_INCREMENT', 'ENGINE', 'CHARSET', 'GROUP_CONCAT'))
ok('MySQL 补全保留 MySQL 专属关键字', has('mysql', 'AUTO_INCREMENT', 'ENGINE', 'CHARSET'))
ok('PostgreSQL 补全含 PG 专属关键字', has('postgresql', 'RETURNING', 'SERIAL', 'ILIKE', 'RECURSIVE'))
ok('PostgreSQL 补全不含 MySQL 专属关键字', !has('postgresql', 'AUTO_INCREMENT', 'ENGINE', 'CHARSET'))
ok('SQL Server 补全含 T-SQL 关键字', has('sqlserver', 'IDENTITY', 'TOP', 'NOLOCK', 'ROW_NUMBER'))
ok('Oracle 补全含 PLSQL 关键字', has('oracle', 'DUAL', 'ROWNUM', 'NVL', 'SYSDATE'))
ok('MongoDB 补全含操作名与 JSON 字段',
  has('mongodb', 'find', 'insertOne', 'aggregate', 'collection', 'operation', 'filter'))

// 当前词切分：SQL 按标识符，Redis/Mongo 按整段非空白（键名常含冒号）
const wordOf = (t: string, text: string) => wordPatternFor(t as never).exec(text)?.[0] ?? ''
ok('SQL 类按标识符切词', wordOf('mysql', 'user:1001') === 'user')
ok('Redis 按整段切词（保留冒号）', wordOf('redis', 'user:1001') === 'user:1001')
ok('MongoDB 按整段切词', wordOf('mongodb', '{"collection"') === '{"collection"')
ok('SQL 类 validFor 允许反引号', validForPatternFor('mysql' as never).test('`user`'))
ok('Redis validFor 允许冒号', validForPatternFor('redis' as never).test('user:1001'))

console.log('— 11. Redis 握手完成前不发命令（密码正确可连接）—')
{
  // 故意延迟每个 RESP 响应。若 createHandle 不等 ready 就发 ping，
  // enableOfflineQueue:false 会立刻抛 "Stream isn't writeable..."，
  // 与密码是否正确无关（这正是用户报的 bug）。
  const fake = await startFakeRedis({ delayMs: 80 })
  let errMsg = ''
  let elapsed = -1
  try {
    elapsed = await Promise.race([
      testConnection(redisProfile(fake.port, 'correct-pass')),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 12000))
    ])
  } catch (e: any) {
    errMsg = e?.message ?? String(e)
  }
  ok('密码正确时 Redis testConnection 成功', errMsg === '' && elapsed >= 0)
  ok('不再出现「Stream isn\'t writeable」', !/Stream isn't writeable/i.test(errMsg))
  // requirepass 模式只需 password；传 ACL username 会变成 AUTH <user> <pw> 并报 WRONGPASS
  const hello = fake.helloArgs[0] ?? []
  ok('握手使用 default 用户（未误传 ACL username）',
    hello.includes('default') && !hello.includes('root'))
  fake.close()
}

console.log('— 12. 只读判定按数据库类型分流（Redis 不该被当 SQL 拒绝）—')
{
  const ro = (text: string, t: string) =>
    isReadonlyCommand(text, t as Parameters<typeof isReadonlyCommand>[1])
  // 回归核心：Redis 命令此前走 isReadonlySql，正则为 /^\s*$/，永远判 false → 「SQL 被拒绝」
  ok('Redis：GET 判只读', ro('GET user:1001', 'redis') === true)
  ok('Redis：HGETALL / SCAN / ZRANGE 判只读',
    ro('HGETALL user:1', 'redis') && ro('SCAN 0 MATCH user:* COUNT 100', 'redis') &&
    ro('ZRANGE rank 0 -1 WITHSCORES', 'redis'))
  ok('Redis：带引号参数也能取到命令名', ro('GET "my key"', 'redis') === true)
  ok('Redis：SET / DEL / FLUSHDB 判非只读',
    !ro('SET k v', 'redis') && !ro('DEL k', 'redis') && !ro('FLUSHDB', 'redis'))
  ok('Redis：空输入判非只读', ro('', 'redis') === false)
  ok('旧 isReadonlySql 对 Redis 恒为 false（锁定 bug 成因）',
    isReadonlySql('GET user:1001', 'redis') === false)
  ok('MongoDB：find / aggregate 判只读',
    ro('{"collection":"users","operation":"find","filter":{}}', 'mongodb') &&
    ro('{"collection":"users","operation":"aggregate","pipeline":[]}', 'mongodb'))
  ok('MongoDB：缺省 operation 按 find 判只读', ro('{"collection":"users"}', 'mongodb') === true)
  ok('MongoDB：deleteMany / insertOne 判非只读',
    !ro('{"collection":"users","operation":"deleteMany"}', 'mongodb') &&
    !ro('{"collection":"users","operation":"insertOne"}', 'mongodb'))
  ok('MongoDB：非法 JSON 判非只读', ro('{collection: users', 'mongodb') === false)
  ok('SQL 类仍按首关键字判定', ro('SELECT * FROM t', 'mysql') && !ro('DROP TABLE t', 'mysql'))
  ok('PostgreSQL 仍按各自方言', ro('WITH x AS (SELECT 1) SELECT * FROM x', 'postgresql') && !ro('DELETE FROM t', 'postgresql'))
  ok('parseCommandLine 保留引号内空格',
    JSON.stringify(parseCommandLine('SET k "hello world"')) === JSON.stringify(['SET', 'k', 'hello world']))
}

console.log('— 13. 多任务执行过程互不串台（runId 隔离 + 分组）—')
{
  // 回归场景：主进程每轮推理都生成 llm-0 / tool-0-0，跨任务会重复。
  // 旧实现按纯 id 就地更新，第二个任务的步骤会覆盖回第一个任务，
  // 界面上表现为「所有任务的执行过程都堆在第一个任务的详情里」。
  const r1 = 'task-a'
  const r2 = 'task-b'
  let flow: AgentStep[] = []
  const add = (s: AgentStep) => { flow = mergeStep(flow, s) }

  add({ type: 'user', text: '第一个任务', runId: r1 })
  add({ id: 'llm-0', type: 'status', phase: 'waiting', text: '等待模型响应', status: 'running', runId: r1 })
  add({ id: 'llm-0', type: 'status', phase: 'done', text: '模型响应完成', status: 'done', runId: r1 })
  add({ type: 'sql', text: 'SELECT 1', runId: r1 })
  add({ id: 'tool-0-0', type: 'status', phase: 'tool', text: 'SQL 执行中', status: 'running', runId: r1 })
  add({ id: 'tool-0-0', type: 'status', phase: 'tool', text: 'SQL 执行完成', status: 'done', runId: r1 })
  add({ type: 'user', text: '第二个任务', runId: r2 })
  add({ id: 'llm-0', type: 'status', phase: 'waiting', text: '等待模型响应', status: 'running', runId: r2 })
  add({ id: 'llm-0', type: 'status', phase: 'done', text: '模型响应完成', status: 'done', runId: r2 })

  ok('同任务同 id 就地更新而非追加', flow.length === 6)
  ok('跨任务同名 id 各保留一份（不覆盖）', flow.filter((s) => s.id === 'llm-0').length === 2)
  ok('第一个任务的最终状态未被第二个任务改写',
    flow.find((s) => s.id === 'llm-0' && s.runId === r1)?.text === '模型响应完成')

  const groups = groupSteps(flow)
  const proc = groups.filter((g) => g.kind === 'group') as Array<{
    kind: 'group'; steps: AgentStep[]; key: string; label?: string
  }>
  ok('两个任务各自拥有一组执行过程', proc.length === 2)
  ok('第一组只含任务 A 的状态步骤', proc[0].steps.length === 2 && proc[0].steps.every((s) => s.runId === r1))
  ok('第二组只含任务 B 的状态步骤', proc[1].steps.length === 1 && proc[1].steps.every((s) => s.runId === r2))
  ok('SQL 步骤跳过但不打断连续状态分组', proc[0].steps.length === 2)
  ok('每组标题带各自任务摘要', proc[0].label === '第一个任务' && proc[1].label === '第二个任务')
  ok('分组 key 取自原始下标，稳定且不重复',
    new Set(groups.map((g) => g.key)).size === groups.length)

  // 旧持久化数据没有 runId：不能与新任务互相命中，且仍按 user 气泡分组
  let legacy: AgentStep[] = [
    { type: 'user', text: '老任务 A' },
    { id: 'llm-0', type: 'status', text: '老任务完成' },
    { type: 'user', text: '老任务 B' },
    { id: 'llm-1', type: 'status', text: '老任务 B 完成' }
  ]
  legacy = mergeStep(legacy, { id: 'llm-0', type: 'status', text: '新任务运行', runId: 'task-new' })
  ok('旧历史（无 runId）不被新任务同名 id 覆盖',
    legacy.length === 5 && legacy[1].text === '老任务完成')
  ok('旧历史仍按 user 边界分成两组',
    groupSteps(legacy.slice(0, 4)).filter((g) => g.kind === 'group').length === 2)
  ok('lastRunId 取最近任务标识', lastRunId(legacy) === 'task-new')

  // approveWrite 续写没有新的 user 气泡，靠 runId 变化断开分组
  const continued = groupSteps([
    { type: 'user', text: '任务 A', runId: 'a' },
    { id: 'x', type: 'status', text: 'A 执行中', runId: 'a' },
    { id: 'continue-llm', type: 'status', text: '写操作总结中', runId: 'b' }
  ])
  ok('无新 user 气泡时 runId 变化也断开分组',
    continued.filter((g) => g.kind === 'group').length === 2)

  ok('newRunId 每次唯一', newRunId() !== newRunId())
  ok('shortLabel 压缩空白', shortLabel('  第一行\n第二行  ') === '第一行 第二行')
  ok('shortLabel 超长截断并加省略号', shortLabel('x'.repeat(40)).endsWith('…'))
}

console.log('— 14. MySQL 多语句脚本：拆分 / 只读校验 / 逐条执行 —')
{
  const s = (text: string, opts?: { hashComments?: boolean }) => splitSqlStatements(text, opts)

  // 用户实际报错的脚本形态：一批 DROP TABLE 被整段发给 mysql2
  const script = [
    'DROP TABLE IF EXISTS `origin_text_bak_desensitize_20261111`;',
    'DROP TABLE IF EXISTS `origin_text_bak_desensitize_20261112`;',
    'DROP TABLE IF EXISTS `origin_text_bak_desensitize_20261113`'
  ].join('\n')
  const parts = s(script)
  ok('批量 DROP 脚本拆成 3 条', parts.length === 3)
  ok('每条都是完整的 DROP 语句', parts.every((p) => /^DROP TABLE IF EXISTS/.test(p)))
  ok('末尾分号不产生空语句', s('SELECT 1; SELECT 2;').length === 2)

  // 多表 TRUNCATE：MySQL 不支持 TRUNCATE TABLE t1, t2，执行前须拆成单表
  const multiTruncate = 'TRUNCATE TABLE v2_event_location, v2_target_alias, `v2_target_analysis`;'
  const truncated = splitMultiTableTruncate(multiTruncate)
  ok('多表 TRUNCATE 拆成 3 条单表语句', truncated.length === 3)
  ok('拆分后每条都是可执行 TRUNCATE 且保留引号',
    truncated.every((x) => /^TRUNCATE TABLE .+;$/.test(x)) &&
      truncated[2].includes('`v2_target_analysis`'))
  ok('单表 TRUNCATE / 非 TRUNCATE 原样返回',
    splitMultiTableTruncate('TRUNCATE TABLE t1;').length === 1 &&
      splitMultiTableTruncate('DELETE FROM t1').length === 1 &&
      splitMultiTableTruncate('').length === 1)
  const ipcSrcTrunc = readFileSync(path.join(process.cwd(), 'electron/ipc.ts'), 'utf-8')
  ok('写操作执行前自动拆分多表 TRUNCATE',
    /splitMultiTableTruncate/.test(ipcSrcTrunc) &&
      /executeWriteSql/.test(ipcSrcTrunc) &&
      /executedSqls\.push\(\.\.\.actual\)/.test(ipcSrcTrunc))

  ok('单引号字符串内的分号不切分', s("SELECT 'a;b' AS x").length === 1)
  ok('反引号标识符内的分号不切分', s('SELECT `a;b` FROM t').length === 1)
  ok('双引号内的分号不切分', s('SELECT "a;b"').length === 1)
  ok("反斜杠转义引号不误判结束", s("SELECT 'it\\'s; ok'").length === 1)
  ok("双写引号转义不误判结束", s("SELECT 'it''s; ok'").length === 1)
  ok('-- 行注释内的分号不切分', s('SELECT 1 -- keep; this\n; SELECT 2').length === 2)
  ok('# 行注释内的分号不切分（MySQL）', s('SELECT 1 # keep; this\n; SELECT 2').length === 2)
  ok('块注释内的分号不切分', s('SELECT 1 /* keep; this */; SELECT 2').length === 2)
  ok('纯注释段被丢弃', s('-- only comment;\nSELECT 1;').length === 1)
  ok('空输入返回空数组', s('  ;  -- x\n').length === 0)
  ok('/*! 版本注释保留为代码（mysqldump 常见）',
    s('/*!40101 SET NAMES utf8 */; SELECT 1').length === 2 &&
    /SET NAMES/.test(s('/*!40101 SET NAMES utf8 */; SELECT 1')[0]))
  ok('hashComments:false 时 # 不再当注释',
    s('SELECT 1 # keep; this\n; SELECT 2', { hashComments: false }).length === 3)
  ok('MySQL 的 1--2 是减法不是注释', s('SELECT 1--2; SELECT 3').length === 2)

  // 只读守卫：整段只看首关键字会被 SELECT 蒙混，逐条校验必须拦下写语句
  const mixed = 'SELECT 1; DROP TABLE t'
  ok('旧判定把混合脚本误判为只读（锁定漏洞）', isReadonlyCommand(mixed, 'mysql') === true)
  ok('逐条校验能拦住混入的写语句', s(mixed).some((x) => !isReadonlyCommand(x, 'mysql')))
  ok('全只读脚本逐条校验放行',
    s('SELECT 1; SHOW TABLES').every((x) => isReadonlyCommand(x, 'mysql')))

  // 逐条执行与结果聚合（注入 mock，无需真实 MySQL）
  const seen: string[] = []
  const res = await executeStatements(
    s('DROP TABLE a; DROP TABLE b; SELECT 1 AS ok'),
    async (stmt) => {
      seen.push(stmt)
      if (/^SELECT/.test(stmt)) {
        return { columns: ['ok'], rows: [{ ok: 1 }], hasResult: true, durationMs: 0 }
      }
      return { columns: [], rows: [], affectedRows: 2, hasResult: false, durationMs: 0 }
    }
  )
  ok('按拆分顺序逐条执行',
    seen.length === 3 && /DROP TABLE a/.test(seen[0]) && /DROP TABLE b/.test(seen[1]))
  ok('结果集取最后一条 SELECT', res.hasResult === true && res.rows[0]?.ok === 1)
  ok('影响行数累计', res.affectedRows === 4)

  let errMsg = ''
  try {
    await executeStatements(s('DROP TABLE a; DROP TABLE b; DROP TABLE c'), async (stmt) => {
      if (/DROP TABLE b/.test(stmt)) throw new Error('Table b is locked')
      return { columns: [], rows: [], affectedRows: 0, hasResult: false, durationMs: 0 }
    })
  } catch (e: any) {
    errMsg = e?.message ?? String(e)
  }
  ok('失败能定位到具体第几条语句',
    /第 2\/3 条语句执行失败/.test(errMsg) && /Table b is locked/.test(errMsg))
}

console.log('— 14b. 带备注的 SQL：注释头 + 中文 COMMENT 直走 SQL 而非大模型 —')
{
  // 用户实测脚本形态：多行 -- 中文注释头 + 中文 COMMENT + 尾部注释掉的 INSERT
  const commentedCreate = [
    '-- ============================================================',
    '-- 事件预警规则表：e_warning_rule',
    '-- 对应事件预警页「数据验证」按钮后新增的「预警规则」页面：',
    '--   规则列表（序号、规则名称、规则内容、操作[修改/删除]）的增删改查。',
    '-- 说明：本项目未启用 Flyway/Liquibase，本文件为手工参考脚本，',
    '--       需在目标库（uygur_project）手工执行。',
    '-- ============================================================',
    '',
    'CREATE TABLE IF NOT EXISTS `e_warning_rule` (',
    "  `rule_id` INT NOT NULL AUTO_INCREMENT COMMENT '规则编号，主键自增',",
    "  `rule_name` VARCHAR(128) NOT NULL COMMENT '规则名称',",
    "  `is_enable` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否启用：1-启用 / 0-停用',",
    '  PRIMARY KEY (`rule_id`) USING BTREE',
    ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='事件预警规则表';",
    '',
    '-- 可选：初始规则示例（按需执行）',
    "-- INSERT INTO `e_warning_rule` (`rule_name`) VALUES ('巡逻频次异常');"
  ].join('\n')
  const v = validateSqlScript(commentedCreate, { hashComments: true })
  ok('带中文注释头的建表脚本判为 SQL（不交给大模型）', looksLikeSql(commentedCreate) === true)
  ok('带中文注释头的建表脚本通过静态校验', v.ok === true && v.statements.length === 1)
  ok('纯注释脚本仍被静态校验拒绝',
    validateSqlScript('-- 只有注释\n/* 再注释 */', { hashComments: true }).ok === false)
  ok('块注释头 + 中文与 SQL 混排仍判为 SQL',
    looksLikeSql('/* 中文说明 */ SELECT 1') === true &&
    validateSqlScript('/* 中文说明 */ SELECT 1', { hashComments: true }).ok === true)
  ok('字符串字面量中的 -- / # / /* 不被误当注释',
    looksLikeSql("SELECT 'a--b # c /* d' AS x FROM t") === true &&
    validateSqlScript("SELECT 'a--b # c /* d' AS x", { hashComments: true }).ok === true)
  ok('注释头后仍跟中文指令时交给大模型（不破坏分流边界）',
    looksLikeSql('-- 说明\nSELECT 1; 清理这些数据') === false)
  ok('带注释头的 SELECT 仍走数据库层分页',
    isPageableQuery('-- 查询用户\nSELECT * FROM users', 'mysql') === true &&
    /LIMIT 10 OFFSET 0/.test(buildPaginatedSql('-- 查询用户\nSELECT * FROM users', 'mysql', 0, 10).dataSql))
  ok('带注释头的 CREATE 不会被当分页查询', isPageableQuery(commentedCreate, 'mysql') === false)
}

console.log('— 15. 空回复文案：不再显示「（未返回内容）」—')
{
  ok('完成文案是「任务完成」', TASK_DONE_TEXT === '任务完成')
  ok('空字符串归一为任务完成', normalizeFinalAnswer('') === TASK_DONE_TEXT)
  ok('纯空白归一为任务完成', normalizeFinalAnswer('  \n\t ') === TASK_DONE_TEXT)
  ok('null / undefined 归一为任务完成',
    normalizeFinalAnswer(null) === TASK_DONE_TEXT && normalizeFinalAnswer(undefined) === TASK_DONE_TEXT)
  const md = '## 结论\n共 3 行'
  ok('有内容时原样保留 Markdown', normalizeFinalAnswer(md) === md)
  ok('不再产生「（未返回内容）」占位', !/未返回内容/.test(normalizeFinalAnswer('')))
  ok('isDoneOnly 识别完成哨兵', isDoneOnly(TASK_DONE_TEXT) && isDoneOnly(' 任务完成 '))
  ok('isDoneOnly 不误判真实回答',
    !isDoneOnly('任务完成，共 3 行') && !isDoneOnly('') && !isDoneOnly(null))
  ok('完成哨兵跟随界面语言：英文界面不显示中文「任务完成」',
    taskDoneText('en') === 'Task complete' &&
      normalizeFinalAnswer('', 'en') === 'Task complete' &&
      isDoneOnly('Task complete', 'en') &&
      !isDoneOnly('Task complete', 'zh-CN') &&
      /normalizeFinalAnswer\(completion\.content, locale\)/.test(
        readFileSync(path.join(process.cwd(), 'electron/aiAgent.ts'), 'utf-8')) &&
      /isDoneOnly\(answer, locale\)/.test(
        readFileSync(path.join(process.cwd(), 'src/components/AiPanel.tsx'), 'utf-8')))
  ok('缓存命中率：命中轮数 / 总调用轮数',
    cacheHitPct(1, 2) === 50 && cacheHitPct(2, 3) === 67 && cacheHitPct(3, 3) === 100)
  ok('缓存命中率：无调用或未命中为 0，且不超过 100',
    cacheHitPct(0, 3) === 0 && cacheHitPct(0, 0) === 0 && cacheHitPct(5, 3) === 100)
}

console.log('— 16. Redis 命令结果按语义配对（HGETALL / ZRANGE WITHSCORES）—')
{
  const h = formatRedisResult('HGETALL', ['k'], ['f1', 'a', 'f2', 'b'], 1)
  ok('HGETALL 输出 field/value 两列', h.columns.join(',') === 'field,value')
  ok('HGETALL 字段与值正确配对',
    h.rows.length === 2 && h.rows[0].field === 'f1' && h.rows[0].value === 'a' &&
    h.rows[1].field === 'f2' && h.rows[1].value === 'b')
  const empty = formatRedisResult('HGETALL', ['k'], [], 1)
  ok('HGETALL 空哈希不报错', empty.rows.length === 0)
  const z = formatRedisResult('ZRANGE', ['k', '0', '-1', 'WITHSCORES'], ['a', '10', 'b', '20'], 1)
  ok('ZRANGE WITHSCORES 输出 member/score 两列', z.columns.join(',') === 'member,score')
  ok('ZRANGE WITHSCORES 成员与分值正确配对',
    z.rows.length === 2 && z.rows[1].member === 'b' && z.rows[1].score === 20)
  const zr = formatRedisResult('ZREVRANGE', ['k', '0', '-1', 'withscores'], ['b', '20'], 1)
  ok('ZREVRANGE 大小写不敏感', zr.rows.length === 1 && zr.rows[0].score === 20)
  // 真实 ioredis sendCommand 返回嵌套 Buffer 数组：[[a,10],[b,20]]
  const nested = formatRedisResult(
    'ZRANGE', ['k', '0', '-1', 'WITHSCORES'],
    [[Buffer.from('a'), Buffer.from('10')], [Buffer.from('b'), Buffer.from('20')]], 1
  )
  ok('WITHSCORES 嵌套 Buffer 数组也能配对',
    nested.rows.length === 2 && nested.rows[0].member === 'a' && nested.rows[0].score === 10 &&
    nested.rows[1].member === 'b' && nested.rows[1].score === 20)
  const hBuf = formatRedisResult('HGETALL', ['k'],
    [Buffer.from('f1'), Buffer.from('a'), Buffer.from('f2'), Buffer.from('b')], 1)
  ok('HGETALL 的 Buffer 键名与值能正确显示',
    hBuf.rows.length === 2 && hBuf.rows[0].field === 'f1' && hBuf.rows[1].value === 'b')
  ok('pairZsetRows 对非数组返回空', pairZsetRows('oops').length === 0)
  const plain = formatRedisResult('LRANGE', ['k', '0', '-1'], ['a', 'b'], 1)
  ok('普通数组仍是单列 value（不受配对影响）', plain.columns.join(',') === 'value' && plain.rows.length === 2)
  const scalar = formatRedisResult('GET', ['k'], 'v', 1)
  ok('标量结果保持不变', scalar.rows[0].value === 'v')
  const zNoScores = formatRedisResult('ZRANGE', ['k', '0', '-1'], ['a', 'b'], 1)
  ok('ZRANGE 不带 WITHSCORES 仍为单列', zNoScores.rows.length === 2 && zNoScores.rows[0].value === 'a')
}

console.log('— 17. 编辑连接时回填已记住的密码 —')
{
  const secret = 'edit-pwd-测试456'
  const profiles: ConnectionProfile[] = [
    {
      id: 'c_saved', name: '已记住', type: 'mysql', host: '127.0.0.1', port: 3306,
      user: 'root', passwordEnc: encrypt(secret)
    },
    {
      id: 'c_plain', name: '未记住', type: 'redis', host: '127.0.0.1', port: 6379,
      user: '', password: '', passwordEnc: ''
    }
  ]
  ok('按 id 解密出可回填的明文密码', savedPasswordOf(profiles, 'c_saved') === secret)
  ok('已保存配置本身不带明文密码', !('password' in profiles[0]))
  ok('未记住密码的连接返回空串', savedPasswordOf(profiles, 'c_plain') === '')
  ok('id 不存在时返回空串', savedPasswordOf(profiles, 'c_missing') === '')
  ok('空 id 返回空串', savedPasswordOf(profiles, '') === '')
  ok('空列表返回空串', savedPasswordOf([], 'c_saved') === '')
  ok('密文损坏时安全返回空串',
    savedPasswordOf([{ ...profiles[0], passwordEnc: 'not-a-valid-cipher' }], 'c_saved') === '')
  ok('解密结果与 connectSaved 使用的入口一致',
    safeDecrypt(profiles[0].passwordEnc!) === savedPasswordOf(profiles, 'c_saved'))
}

console.log('— 18. SQL 静态诊断（关键字 / 表名 / 字段名一次性核对）—')
{
  const realTables = ['e_early_warning', 'sys_user', 'user_operation_log']
  const schemas = [
    {
      table: 'e_early_warning',
      columns: [
        { name: 'warning_id', type: 'bigint', comment: '预警ID' },
        { name: 'warning_title', type: 'varchar(200)', comment: '标题' },
        { name: 'level', type: 'int' },
        { name: 'created_at', type: 'datetime' }
      ]
    }
  ]

  // 用户真实场景：FROM 拼成 feom，且表里没有 id 字段
  const badSql = 'SELECT id feom `e_early_warning`'
  const badErr =
    "You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near '`e_early_warning`' at line 1"

  const refs = collectSqlRefs(badSql, new Set(realTables))
  ok('诊断：识别 feom 为 FROM 拼写错误',
    refs.typos.some((t) => t.wrong === 'feom' && t.correct === 'FROM'))
  ok('诊断：关键字拼错时仍能提取主表 e_early_warning',
    refs.tables.includes('e_early_warning'))
  ok('诊断：提取出列引用 id', refs.columns.includes('id'))
  ok('诊断：归一化后 SQL 变为标准 FROM', /SELECT id FROM/i.test(refs.normalizedSql))
  ok('自愈路径 extractPrimaryTable 共用容错提取',
    extractPrimaryTable(badSql) === 'e_early_warning')

  const d = diagnoseSql({ sql: badSql, error: badErr, realTables, schemas })
  ok('诊断：检出确定性问题', d.hasIssues)
  ok('诊断：已拿到真实表结构', d.hasStructure)
  ok('诊断：表名判为存在',
    d.tables.some((t) => t.name === 'e_early_warning' && t.exists))
  ok('诊断：id 字段判为不存在',
    d.columns.some((c) => c.name === 'id' && !c.exists))
  ok('诊断：给 id 推荐了相似真实字段 warning_id',
    d.columns.find((c) => c.name === 'id')?.similar.includes('warning_id') === true)
  ok('诊断：事实清单同时包含关键字、表、字段结论',
    d.facts.includes('feom') && d.facts.includes('e_early_warning') &&
    d.facts.includes('不存在') && d.facts.includes('warning_id'))
  ok('诊断：事实清单列出真实字段供模型使用',
    d.facts.includes('warning_title') && d.facts.includes('created_at'))
  ok('诊断：事实清单要求一次性修好全部问题',
    /一次性全部修好/.test(d.facts))

  // 表名拼错场景
  const wrongTable = diagnoseSql({
    sql: 'SELECT * FROM `user_opera`',
    error: "Table 'db.user_opera' doesn't exist",
    realTables,
    schemas
  })
  ok('诊断：表名拼错被判为不存在',
    wrongTable.tables.some((t) => t.name === 'user_opera' && !t.exists))
  ok('诊断：推荐相似真实表 user_operation_log',
    wrongTable.tables.find((t) => t.name === 'user_opera')?.similar.includes('user_operation_log') === true)

  // 完全正确的 SQL 不应误报
  const good = diagnoseSql({
    sql: 'SELECT `warning_id`, `level` FROM `e_early_warning` WHERE `level` > 1 ORDER BY `created_at` DESC LIMIT 10',
    error: '',
    realTables,
    schemas
  })
  ok('诊断：正确 SQL 无关键字拼写错误', good.keywordTypos.length === 0)
  ok('诊断：正确 SQL 表名判为存在', good.tables.every((t) => t.exists))
  ok('诊断：正确 SQL 字段全部判为存在', good.columns.every((c) => c.exists))
  ok('诊断：正确 SQL 不报 hasIssues', !good.hasIssues)

  // 没有表结构时不能凭空断言「字段不存在」
  const noSchema = diagnoseSql({ sql: 'SELECT id FROM `e_early_warning`', error: '', realTables, schemas: [] })
  ok('诊断：无表结构时不断言字段不存在', !noSchema.hasStructure && noSchema.columns.every((c) => c.exists))

  // 关键字 / 标识符解析边界
  ok('tokenizer：字符串字面量内的词不会泄漏成列',
    !collectSqlRefs("SELECT * FROM t WHERE name = 'from status'").columns.includes('status'))
  ok('tokenizer：SQL 注释内的词不会泄漏成列',
    !collectSqlRefs('SELECT * FROM t -- status feom\n WHERE level = 1').columns.includes('status'))
  ok('tokenizer：函数调用名不当作列',
    !collectSqlRefs('SELECT COUNT(*) AS total FROM t').columns.includes('count'))
  ok('tokenizer：AS 别名不当作列',
    !collectSqlRefs('SELECT level AS lv FROM t').columns.includes('lv'))
  ok('tokenizer：表别名前缀不当作列',
    !collectSqlRefs('SELECT t.level FROM t').columns.includes('t'))
  ok('tokenizer：数字不当作标识符',
    tokenizeSql('SELECT 123 FROM t').length === 3 &&
    !tokenizeSql('SELECT 123 FROM t').some((t) => t.clean === '123'))
  ok('关键字纠错：form 也能识别为 FROM',
    detectKeywordTypos('SELECT id form t').some((t) => t.correct === 'FROM'))
  ok('关键字纠错：真实表名不会被误判为错别字',
    detectKeywordTypos('SELECT * FROM form', new Set(['form'])).length === 0)
  ok('相似名：id 能匹配到 warning_id',
    similarNames('id', ['warning_id', 'warning_title', 'level']).includes('warning_id'))
  ok('容错表提取：schema.table 只取表名',
    extractReferencedTables('SELECT * FROM mydb.sys_user').includes('sys_user'))
  ok('容错表提取：JOIN 多表都能提取',
    extractReferencedTables('SELECT * FROM a JOIN b ON a.id = b.id').join(',') === 'a,b')

  // ---- 19. 品牌图标资源路径防回归 ----
  // 打包后页面是 file://...app.asar/dist/index.html，图标若写成 "/app-icon.png"
  // 会解析到磁盘根目录、显示为破图；而开发模式走 http 恰好正常，极易漏测。
  {
    const appTsx = readFileSync(path.join(process.cwd(), 'src', 'App.tsx'), 'utf-8')
    ok('品牌图标：不使用根绝对路径（file:// 下会破图）', !/src="\//.test(appTsx))
    ok('品牌图标：主路径为相对路径 ./app-icon.png',
      /BRAND_ICON\s*=\s*['"]\.\/app-icon\.png['"]/.test(appTsx))
    ok('品牌图标：配置 onError 回退到 ./icons/icon.png',
      /onError=/.test(appTsx) && /BRAND_ICON_FALLBACK\s*=\s*['"]\.\/icons\/icon\.png['"]/.test(appTsx))
    ok('品牌图标：源文件 public/app-icon.png 存在',
      existsSync(path.join(process.cwd(), 'public', 'app-icon.png')))
  }

  // ---- 27. 表右键菜单 / 编辑表 / 转存 SQL / 重命名（前端链路防回归） ----
  {
    const root = process.cwd()
    const read = (p: string) => readFileSync(path.join(root, p), 'utf-8')
    const sidebar = read('src/components/Sidebar.tsx')
    const store = read('src/store.ts')
    const apiTs = read('src/api.ts')
    const types = read('src/types.ts')
    const ipc = read('electron/ipc.ts')
    const preload = read('electron/preload.ts')

    ok('IPC：注册 db:getTableSchema / renameTable / applyTableSchema / exportTableSql',
      ['db:getTableSchema', 'db:renameTable', 'db:applyTableSchema', 'db:exportTableSql']
        .every((c) => ipc.includes(`'${c}'`)))
    ok('preload：暴露四个表操作通道',
      ['getTableSchema', 'renameTable', 'applyTableSchema', 'exportTableSql']
        .every((m) => preload.includes(m)))
    ok('api：声明四个表操作方法与 TableSchema 类型',
      ['getTableSchema', 'renameTable', 'applyTableSchema', 'exportTableSql']
        .every((m) => apiTs.includes(m)) && apiTs.includes('TableSchema'))
    ok('types：导出 TableSchema / ColumnSchema / IndexSchema / ForeignKeySchema',
      ['TableSchema', 'ColumnSchema', 'IndexSchema', 'ForeignKeySchema']
        .every((t) => types.includes(`export interface ${t}`)))
    ok('store：新增 getTableSchema / renameTable / applyTableSchema / exportTableSql action',
      ['getTableSchema', 'renameTable', 'applyTableSchema', 'exportTableSql']
        .every((a) => store.includes(a)))
    ok('AI 对话：查询前记录滚动快照，查询后精确恢复（贴底保持贴底）',
      /chatScrollLocked/.test(store) &&
        /savedScrollRef/.test(readFileSync(path.join(process.cwd(), 'src/components/AiPanel.tsx'), 'utf-8')))
    ok('AI 对话：查询/任务开始时不强制移动对话区滚动位置（保留用户当前焦点）',
      !/chatFollowToken/.test(store) &&
        !/chatFollowToken/.test(readFileSync(path.join(process.cwd(), 'src/components/AiPanel.tsx'), 'utf-8')))
    ok('表：双击表名自动查询全部数据（SELECT *，无 LIMIT）',
      /queryTableAll/.test(store) && /onDoubleClick/.test(sidebar) &&
        /SELECT \* FROM \$\{quoteTableName/.test(store) && /quoteTableName/.test(store))
    ok('Sidebar：表行绑定 onContextMenu 打开菜单',
      /onContextMenu=\{isSqlDb/.test(sidebar))
    ok('Sidebar：表菜单含「复制表名」，字段右键菜单含「复制字段名」',
      /复制表名/.test(read('src/components/TableContextMenu.tsx')) &&
        /复制字段名/.test(read('src/components/FieldContextMenu.tsx')) &&
        /FieldContextMenu/.test(sidebar) &&
        /copyToClipboard/.test(read('src/util.ts')))
    ok('Sidebar：表菜单含三种转存模式（仅结构 / 结构和数据 / 仅数据）',
      /onExport\(t, 'structure'\)/.test(read('src/components/TableContextMenu.tsx')) &&
        /onExport\(t, 'structure-data'\)/.test(read('src/components/TableContextMenu.tsx')) &&
        /onExport\(t, 'data'\)/.test(read('src/components/TableContextMenu.tsx')) &&
        /转存 SQL（仅数据）/.test(read('src/components/TableContextMenu.tsx')))
    ok('Sidebar：右键目标行保持高亮（遮罩吞掉 hover 时的显式 class）',
      /ctxTable\?\.table === t \? ' context-active'/.test(sidebar) &&
        /ctxField\?\.field === c\.name \? ' context-active'/.test(sidebar) &&
        /\.table-item\.context-active/.test(read('src/styles.css')) &&
        /\.col-row\.context-active/.test(read('src/styles.css')))
    ok('Sidebar：仅 SQL 类数据库启用表菜单（Redis/Mongo 无表结构概念）',
      /DB_TYPE_INFO\[.*\]\?\.sql === true/.test(sidebar))
    ok('Sidebar：挂载 TableEditorModal / RenameModal / SqlPreviewModal',
      ['<TableEditorModal', '<RenameModal', '<SqlPreviewModal'].every((s) => sidebar.includes(s)))
    ok('Sidebar：重命名成功后刷新表列表',
      /await get\(\)\.refreshTables\(\)/.test(store))
    ok('Sidebar：关闭编辑器后刷新侧栏表结构',
      /useStore\.getState\(\)\.refreshTables\(\)/.test(sidebar))

    // 编辑表排版：左上角工具栏 + 标签页 + 字段多选
    const editorTsx = readFileSync(
      path.join(root, 'src', 'components', 'TableEditorModal.tsx'), 'utf-8')
    ok('编辑表：工具栏含 保存 / 添加字段 / 插入字段 / 删除字段',
      /editor-toolbar/.test(editorTsx) &&
        ['保存', '添加字段', '插入字段', '删除字段'].every((s) => editorTsx.includes(s)))
    ok('编辑表：标签页包含 字段 / 索引 / 外键 / 选项 / 注释 / SQL 预览',
      ["'columns', t('字段", "'indexes', t('索引", "'foreignKeys', t('外键", "['options', t('选项')]", "['comment', t('注释')]", "['sql-preview', `${t('SQL 预览"]
        .every((s) => editorTsx.includes(s)))
    ok('编辑表：SQL 预览复用 alterTableSql 实时展示变更语句',
      /import \{ alterTableSql \}/.test(editorTsx) &&
        /alterTableSql\(dbType, beforeRef\.current, draft\)/.test(editorTsx) &&
        /previewSql\.map/.test(editorTsx) &&
        /editor-sql-preview-code/.test(editorTsx) &&
        /editor-sql-preview-code/.test(read('src/styles.css')))
    ok('编辑表：添加字段追加末尾、插入字段置于选中项之前',
      editorTsx.includes('columns: [...d.columns, emptyColumn()]') &&
        /splice\(at, 0, emptyColumn\(\)\)/.test(editorTsx))
    ok('编辑表：删除字段按选中集合批量过滤',
      editorTsx.includes('const removing = new Set(selectedCols)') &&
        editorTsx.includes('d.columns.filter((_, idx) => !removing.has(idx))'))
    ok('编辑表：选中字段高亮 + Shift 连续多选 + Ctrl/⌘ 多选',
      editorTsx.includes("selectedCols.includes(i) ? ' selected' : ''") &&
        editorTsx.includes('e.shiftKey') && editorTsx.includes('e.metaKey || e.ctrlKey'))
    ok('编辑表：保存成功后不关闭弹窗（无 onClose 定时器）',
      !/setTimeout\(\(\)\s*=>\s*onClose\(\)/.test(editorTsx))
    ok('编辑表：保存成功后以本次 draft 更新比对基准',
      /beforeRef\.current = saved/.test(editorTsx) && /const saved = JSON\.parse\(JSON\.stringify\(draft\)\)/.test(editorTsx))
    ok('Sidebar：保存成功后主动刷新侧栏表结构（弹窗保持打开）',
      /应用变更失败'\)[\s\S]{0,120}refreshTables\(\)/.test(sidebar))

    // 转存 SQL：先预览（限量行），保存时才由主进程分批生成并写文件
    const sqlPreviewTsx = readFileSync(
      path.join(root, 'src', 'components', 'SqlPreviewModal.tsx'), 'utf-8')
    const dbSrc = readFileSync(path.join(root, 'electron', 'db.ts'), 'utf-8')
    const apiSrc = readFileSync(path.join(root, 'src', 'api.ts'), 'utf-8')
    ok('转存 SQL：提供「保存 SQL 文件」按钮并走 store.saveTableSqlFile',
      sqlPreviewTsx.includes('保存 SQL 文件') && /saveTableSqlFile/.test(sqlPreviewTsx))
    ok('转存 SQL：打开时只取预览（主进程限量行）',
      /previewTableExport/.test(apiSrc) && /previewTableExport/.test(readFileSync(path.join(root, 'src', 'store.ts'), 'utf-8')) &&
        /previewTableExport/.test(dbSrc) && /EXPORT_PREVIEW_ROWS\s*=\s*200/.test(dbSrc))
    ok('转存 SQL：保存时先弹另存为，再分批查询并流式写文件',
      /db:saveTableSqlFile/.test(ipc) && /showSaveDialog/.test(ipc) &&
        /writeTableSqlToFile/.test(dbSrc) && /EXPORT_BATCH_ROWS\s*=\s*1000/.test(dbSrc) &&
        /setImmediate/.test(dbSrc) && /await handle\.write/.test(dbSrc))
    ok('转存 SQL：写盘进度回报 + 进度条展示「已完成 / 总量」',
      /db:exportProgress/.test(ipc) && /onExportProgress/.test(readFileSync(path.join(root, 'electron', 'preload.ts'), 'utf-8')) &&
        /sql-progress-text/.test(sqlPreviewTsx) && /已完成/.test(sqlPreviewTsx))
    ok('转存 SQL：按机器资源并发分批导出（COUNT 总数 + 并发查询 + 顺序写盘）',
      /computeExportConcurrency/.test(dbSrc) && /os\.cpus\(\)/.test(dbSrc) &&
        /SELECT COUNT\(\*\)/.test(dbSrc) && /Array\.from\(\{ length: concurrency \}/.test(dbSrc) &&
        /pages\.set\(pageNum/.test(dbSrc))
    ok('转存 SQL：预览提示「仅部分数据」，完整脚本需保存导出',
      /hasMore/.test(sqlPreviewTsx) && /仅生成前/.test(sqlPreviewTsx))
    ok('转存 SQL：保存成功后显示「打开」按钮（用系统默认应用打开）',
      /sql-open-btn/.test(sqlPreviewTsx) && /openSaved/.test(sqlPreviewTsx) && /api\.app\.openPath/.test(sqlPreviewTsx))
    ok('IPC：注册 app:saveTextFile（保存文本到本地文件）',
      ipc.includes("'app:saveTextFile'"))
    ok('IPC：注册 app:openPath（用系统默认应用打开文件）',
      ipc.includes("'app:openPath'") && /shell\.openPath/.test(ipc))
    ok('preload：暴露 app.saveTextFile / app.openPath',
      preload.includes('saveTextFile') && preload.includes('openPath'))
    ok('api：声明 app.saveTextFile / app.openPath',
      apiTs.includes('saveTextFile') && apiTs.includes('openPath'))

    // 提示词输入框附件上传（按钮/拖拽/粘贴 + 多模态）
    const editorTsx2 = read('src/components/SqlEditor.tsx')
    const aiPanelTsx2 = read('src/components/AiPanel.tsx')
    const agentTs = read('electron/aiAgent.ts')
    const llmTs = read('electron/llm.ts')
    ok('多模态：ChatMessage.content 支持 ContentPart 数组（image_url）',
      /content:\s*string\s*\|\s*ContentPart\[\]/.test(llmTs) && /image_url/.test(llmTs))
    ok('多模态：buildUserContent 把图片转成 image_url 片段',
      /export function buildUserContent/.test(agentTs) && /type: 'image_url'/.test(agentTs))
    ok('IPC：ai:run payload 带 attachments 并传给 runAgent',
      /attachments\?: Array</.test(ipc) && /attachments: payload\.attachments/.test(ipc))
    ok('api：ai.run 声明 attachments 参数', /attachments\?: Attachment\[\]/.test(apiTs))
    ok('store：submitCommand / runAgentTask 传递附件',
      /submitCommand: \(text: string, attachments\?: Attachment\[\]\)/.test(store) &&
        /runAgentTask\((?:t|effectiveRequest), runId, attachments\)/.test(store) &&
        /attachments: attachments\.length \? attachments : undefined/.test(store))
    ok('输入框：📎 按钮 + 隐藏 file input + multiple',
      /prompt-attach-btn/.test(editorTsx2) && /type="file"/.test(editorTsx2) && /multiple/.test(editorTsx2))
    ok('输入框：三种入口——文件选择 / 拖拽文件 / 粘贴文件',
      /onFileInputChange/.test(editorTsx2) &&
        /e\.dataTransfer\.files/.test(editorTsx2) &&
        /e\.clipboardData\?\.files/.test(editorTsx2))
    ok('输入框：附件读取区分图片(base64 data URL)与文本(UTF-8)',
      /readAsDataURL/.test(editorTsx2) && /\.text\(\)/.test(editorTsx2) && /kind: 'image'/.test(editorTsx2))
    ok('输入框：附件 chip 展示并可删除',
      /prompt-attach-chip/.test(editorTsx2) && /onRemoveAttachment\(i\)/.test(editorTsx2))
    ok('AiPanel：附件 state 提交时传给 submitCommand 并清空',
      /useState<Attachment\[\]>/.test(aiPanelTsx2) &&
        /submitCommand\(t, attachments\)/.test(aiPanelTsx2) && /setAttachments\(\[\]\)/.test(aiPanelTsx2))
    // 📎 按钮布局（左对齐 + 不被裁切）+ 任务完成后焦点回归输入框
    const stylesCss = read('src/styles.css')
    ok('输入框：📎 工具行左对齐（按钮在左侧）',
      /\.prompt-input-tools\s*\{[^}]*justify-content:\s*flex-start/.test(stylesCss))
    ok('输入框：cm-editor 不再设 height:100%（避免挤出工具行被裁切）',
      !/\.prompt-input \.cm-editor\s*\{[^}]*height:\s*100%/.test(stylesCss))
    ok('输入框：多行文本域——cm-theme wrapper flex 撑满 + cm-content min-height 填满（编辑区不再只占一行）',
      /\.prompt-input\s*>\s*\[class\*='cm-theme'\]\s*\{[^}]*flex:\s*1/.test(stylesCss) &&
      /\.prompt-input \.cm-editor \.cm-content\s*\{[^}]*min-height:\s*100%/.test(stylesCss) &&
      /\.prompt-input \.cm-editor \.cm-scroller\s*\{[^}]*height:\s*100%/.test(stylesCss))
    ok('输入框：任务完成后焦点回到编辑器（aiRunning 下降沿 + onCreateEditor + focus）',
      /onCreateEditor/.test(editorTsx2) &&
        /useStore\(\(s\) => s\.aiRunning\)/.test(editorTsx2) &&
        /editorViewRef\.current\?\.focus\(\)/.test(editorTsx2))
    ok('输入区：底部工具栏是 aipanel-input 直属子元素（不被 aipanel-cmd 挤压裁切）',
      /<\/div>\s*<div className="aipanel-input-foot">/.test(aiPanelTsx2) &&
        /const MIN_INPUT_H = 140/.test(aiPanelTsx2))

    // 暗色/亮色主题切换（双段分段控件）
    const themeSwitchTsx = read('src/components/ThemeSwitch.tsx')
    const typesTs = read('src/types.ts')
    const themeAppTsx = read('src/App.tsx')
    ok('主题：store 持久化 theme 并写入 data-theme',
      /type ThemeMode = 'dark' \| 'light'/.test(typesTs) &&
        /setAttribute\('data-theme', t\)/.test(store) &&
        /localStorage\.setItem\(THEME_KEY, t\)/.test(store) &&
        /setTheme: \(t: ThemeMode\) => void/.test(store))
    ok('主题：双段分段控件（亮色/暗色两段 + 选中高亮 + setTheme）',
      /className="theme-switch"/.test(themeSwitchTsx) &&
        (themeSwitchTsx.match(/'theme-seg'/g) || []).length === 2 &&
        /pick\('light'\)/.test(themeSwitchTsx) &&
        /pick\('dark'\)/.test(themeSwitchTsx) && /setTheme\(t\)/.test(themeSwitchTsx) &&
        /aria-pressed/.test(themeSwitchTsx))
    ok('主题：App 首次挂载应用 data-theme 并挂载切换控件',
      /setAttribute\('data-theme', theme\)/.test(themeAppTsx) &&
        /<ThemeSwitch \/>/.test(themeAppTsx))
    ok('主题：亮色变量覆盖含侧栏与代码/顶栏背景',
      /html\[data-theme='light'\]/.test(stylesCss) &&
        /html\[data-theme='light'\] \.sidebar/.test(stylesCss) &&
        /--code-bg:/.test(stylesCss) && /--header-bg:/.test(stylesCss) &&
        /\.theme-switch/.test(stylesCss))
    ok('主题：CodeMirror 编辑器主题跟随 store.theme',
      /theme=\{theme === 'light' \? 'light' : 'dark'\}/.test(editorTsx2) &&
        /useStore\(\(s\) => s\.theme\)/.test(editorTsx2))

    // 亮色可读性：暗色主题的浅色文字/高亮在浅底会「糊」住，必须显式覆盖
    ok('亮色对比度：选中态（表项/连接）改用深色文字 + 更饱和底色',
      /html\[data-theme='light'\] \.conn-item\.active,\s*\n\s*html\[data-theme='light'\] \.table-item\.active/.test(stylesCss) &&
        /--selected-bg:/.test(stylesCss) &&
        /html\[data-theme='light'\] \.table-item\.active \.table-icon/.test(stylesCss))
    ok('亮色对比度：侧栏 hover/标题/图标不再使用暗色浅色（#93c5fd/#7ab4ff/#9fb0c4）',
      !/html\[data-theme='light'\][^{]*\{[^}]*#93c5fd/.test(stylesCss) &&
        /html\[data-theme='light'\] \.icon-btn:hover/.test(stylesCss) &&
        /html\[data-theme='light'\] \.sidebar-head \.conn-label svg/.test(stylesCss) &&
        /html\[data-theme='light'\] \.col-type/.test(stylesCss))
    ok('亮色对比度：AI 回答区/模式标签/用户标签用深色前景',
      /html\[data-theme='light'\] \.ai-answer/.test(stylesCss) &&
        /html\[data-theme='light'\] \.mode-tag\.sql/.test(stylesCss) &&
        /html\[data-theme='light'\] \.mode-tag\.ai/.test(stylesCss) &&
        /--accent2-border:/.test(stylesCss))
    ok('亮色对比度：会话标签选中态与滚动条显式覆盖',
      /html\[data-theme='light'\] \.workspace-tab\.active/.test(stylesCss) &&
        /html\[data-theme='light'\] ::-webkit-scrollbar-thumb/.test(stylesCss) &&
        /--scrollbar:/.test(stylesCss))
    ok('亮色对比度：muted/text-dim 达到可读对比（非暗色 #6b778a/#3c4859）',
      /--muted: #4f5b6e;/.test(stylesCss) && /--text-dim: #2b3442;/.test(stylesCss))

    // 关闭窗口即真正退出（不再只是最小化/留后台）
    const mainTs = read('electron/main.ts')
    ok('会话标签：右键菜单批量关闭（其它/右侧/左侧/全部）',
      (() => {
        const tabs = readFileSync(path.join(process.cwd(), 'src/components/WorkspaceTabs.tsx'), 'utf-8')
        return /closeWorkspaceTabs/.test(store) && /closeWorkspaceTabs/.test(tabs) &&
          /关闭其它/.test(tabs) && /关闭右侧所有/.test(tabs) &&
          /关闭左侧所有/.test(tabs) && /关闭所有/.test(tabs) &&
          /onContextMenu/.test(tabs)
      })())

    ok('退出：window-all-closed 无条件 app.quit()（含 macOS）',
      /app\.on\('window-all-closed'[\s\S]{0,160}?app\.quit\(\)/.test(mainTs) &&
        !/window-all-closed[\s\S]{0,120}?process\.platform !== 'darwin'/.test(mainTs))
    ok('退出：isQuitting 守卫 activate 防止退出时重建窗口',
      /let isQuitting = false/.test(mainTs) &&
        /isQuitting = true/.test(mainTs) &&
        /!isQuitting && BrowserWindow\.getAllWindows\(\)\.length === 0/.test(mainTs))

    // 上下文使用环状图（模型下拉框旁，参考 WorkBuddy 环形占用图）
    const ctxRingTsx = read('src/components/ContextUsageRing.tsx')
    const configStoreTs = read('electron/configStore.ts')
    ok('上下文：ModelConfig 与 configStore 均含 contextWindow（缺省 128000）',
      /contextWindow\?: number/.test(typesTs) &&
        /contextWindow\?: number/.test(configStoreTs) &&
        /DEFAULT_CONTEXT_WINDOW = 128000/.test(typesTs) &&
        /DEFAULT_CONTEXT_WINDOW = 128000/.test(configStoreTs))
    ok('配置：模型列表原子写入并保留备份（防并发写坏导致列表全空）',
      /writeFile\(tmp/.test(configStoreTs) &&
        /rename\(tmp, file\)/.test(configStoreTs) &&
        /\.bak/.test(configStoreTs))
    ok('上下文：configStore 读取旧配置为模型补默认窗口',
      /contextWindow:\s*\n?\s*typeof m\.contextWindow === 'number'/.test(configStoreTs) &&
        /m\.contextWindow\s*>\s*0/.test(configStoreTs))
    ok('上下文：环状图组件按 token 用量/窗口算占比并渲染 SVG 圆环',
      /export function ContextUsageRing/.test(ctxRingTsx) &&
        /useStore\(\(s\) => s\.aiUsage\)/.test(ctxRingTsx) &&
        /strokeDasharray=\{CIRC\}/.test(ctxRingTsx) &&
        /strokeDashoffset=\{dashOffset\}/.test(ctxRingTsx) &&
        /Math\.round\(ratio \* 100\)/.test(ctxRingTsx))
    ok('上下文：占用率分段着色（<50% 主色 / 50-80% 琥珀 / >80% 红）',
      /ratio >= 0\.8[\s\S]{0,80}?#ef4444/.test(ctxRingTsx) &&
        /ratio >= 0\.5[\s\S]{0,80}?#f59e0b/.test(ctxRingTsx) &&
        /var\(--accent2\)/.test(ctxRingTsx))
    ok('上下文：AiPanel 底部栏接入环状图（模型选择旁）',
      /<ContextUsageRing \/>/.test(aiPanelTsx2) &&
        /className="aipanel-foot-left"/.test(aiPanelTsx2))
    ok('上下文：ModelModal 可配置上下文窗口且校验为正整数',
      /上下文窗口（token）/.test(read('src/components/ModelModal.tsx')) &&
        /Number\.isFinite\(windowNum\)/.test(read('src/components/ModelModal.tsx')) &&
        /contextWindow: Math\.floor\(windowNum\)/.test(read('src/components/ModelModal.tsx')))
    ok('上下文：样式含 ctx-ring 圆环轨道/进度（中央不显示百分比数字）',
      /\.ctx-ring-track/.test(stylesCss) &&
        /\.ctx-ring-value/.test(stylesCss) &&
        !/\.ctx-ring-label/.test(stylesCss) &&
        !/<span className="ctx-ring-label"/.test(ctxRingTsx) &&
        /\.aipanel-foot-left/.test(stylesCss))
    ok('上下文：环状图点击展开详情浮层（用量/窗口/占比/模型，外部点击关闭）',
      /const \[open, setOpen\] = useState\(false\)/.test(ctxRingTsx) &&
        /ctx-ring-pop/.test(ctxRingTsx) &&
        /addEventListener\('mousedown'/.test(ctxRingTsx) &&
        /Escape/.test(ctxRingTsx) &&
        /\.ctx-ring-pop/.test(stylesCss))
    ok('上下文：详情浮层展示缓存命中率（命中轮数 / 总调用轮数）',
      /useStore\(\(s\) => s\.aiCacheHits\)/.test(ctxRingTsx) &&
        /useStore\(\(s\) => s\.aiTotalCalls\)/.test(ctxRingTsx) &&
        /缓存命中率/.test(ctxRingTsx) &&
        /cacheHitPct/.test(ctxRingTsx) &&
        /未命中/.test(ctxRingTsx))
  }

  // ===== 上下文预算治理（工具结果压缩 + 发送前裁剪） =====
  console.log('— 上下文预算治理（工具结果限长 + 发送前裁剪） —')
  {
    const sys: ChatMessage = { role: 'system', content: 'sys' }
    const user: ChatMessage = { role: 'user', content: 'hi' }
    const asst: ChatMessage = {
      role: 'assistant', content: '',
      tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }]
    }
    const tool: ChatMessage = { role: 'tool', content: 'x'.repeat(20000), tool_call_id: 't1', name: 'f' }
    const big: ChatMessage[] = [sys, user, asst, tool]

    ok('上下文预算：token 估算随内容增长且计入多模态',
      estimateTokens([sys, { role: 'user', content: 'a'.repeat(300) }]) >
        estimateTokens([sys, { role: 'user', content: 'a'.repeat(30) }]) &&
        estimateTokens([{ role: 'user', content: [{ type: 'text', text: 'a'.repeat(300) }] }]) > 0)

    ok('上下文预算：预算内原样返回（同一引用）',
      trimMessages(big, 100000) === big)

    ok('上下文预算：默认窗口按 80% 计算且极小窗口有最小预算',
      contextBudget() === Math.floor(DEFAULT_CONTEXT_WINDOW * 0.8) &&
        contextBudget(1000) === 4096)

    const trimmed = trimMessages(big, 1000)
    ok('上下文预算：超限先压缩旧工具结果但保留 tool_call_id/name 与 system',
      trimmed.length === big.length &&
        trimmed[0] === sys &&
        trimmed[3].role === 'tool' &&
        trimmed[3].tool_call_id === 't1' &&
        trimmed[3].name === 'f' &&
        String(trimmed[3].content).includes('已省略') &&
        String(trimmed[3].content).length < 200)

    // 多轮长历史：每组 user + assistant(tool_calls) + tool
    const long: ChatMessage[] = [sys]
    for (let k = 0; k < 12; k++) {
      long.push({ role: 'user', content: `任务${k} ` + 'u'.repeat(500) })
      long.push({
        role: 'assistant', content: '',
        tool_calls: [{ id: `t${k}`, type: 'function', function: { name: 'f', arguments: '{}' } }]
      })
      long.push({ role: 'tool', content: 'r'.repeat(2000), tool_call_id: `t${k}`, name: 'f' })
    }
    long.push({ role: 'user', content: '最新任务' })
    const cut = trimMessages(long, 500)
    ok('上下文预算：极端超限时保留 system 与最后 user',
      cut[0] === sys &&
        cut[cut.length - 1].role === 'user' &&
        cut[cut.length - 1].content === '最新任务' &&
        estimateTokens(cut) <= contextBudget(500))

    let paired = true
    for (let i = 0; i < cut.length; i++) {
      if (cut[i].role !== 'tool') continue
      const prev = cut[i - 1]
      if (!prev || prev.role !== 'assistant' || !prev.tool_calls?.some((t) => t.id === cut[i].tool_call_id)) {
        paired = false
      }
    }
    ok('上下文预算：裁剪后工具调用与结果仍然配对', paired)

    const agentTs = readFileSync(path.join(process.cwd(), 'electron/aiAgent.ts'), 'utf-8')
    ok('上下文预算：工具结果写入历史前统一限长',
      /MAX_ATTACHMENT_TEXT_CHARS/.test(agentTs) &&
        /MAX_LIST_ITEMS_IN_CONTEXT/.test(agentTs) &&
        /MAX_DESCRIBE_COLUMNS/.test(agentTs) &&
        /MAX_RESULT_CHARS/.test(agentTs) &&
        /capTextBlock/.test(agentTs))
    ok('上下文预算：runAgent / 续写把 contextWindow 透传到 completeWithCache',
      /contextWindow/.test(agentTs) &&
        /contextWindow,/.test(agentTs) &&
        /trimMessages\(params\.messages, params\.contextWindow\)/.test(agentTs))
  }

  // ===== 查询结果数据库层分页 =====
  console.log('— 查询结果分页（方言改写 + 前后端接入） —')
  {
    const read = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf-8')
    // MySQL：LIMIT/OFFSET，COUNT 去掉 ORDER BY
    const my = buildPaginatedSql('SELECT id, name FROM users WHERE age>18 ORDER BY id DESC', 'mysql', 200, 100)
    ok('分页 MySQL 数据语句 LIMIT/OFFSET',
      /LIMIT 100 OFFSET 200$/.test(my.dataSql) && /ORDER BY id DESC LIMIT/.test(my.dataSql))
    ok('分页 COUNT 用子查询且剥离 ORDER BY',
      /^SELECT COUNT\(\*\) AS __cylinx_total FROM \(/i.test(my.countSql) &&
        !/ORDER BY/i.test(my.countSql) && /FROM \(SELECT id, name FROM users WHERE age>18\)/.test(my.countSql))

    // PostgreSQL：LIMIT/OFFSET
    const pg = buildPaginatedSql('SELECT * FROM "Order" WHERE x=1', 'postgresql', 50, 50)
    ok('分页 PostgreSQL LIMIT/OFFSET', /LIMIT 50 OFFSET 50$/.test(pg.dataSql))

    // SQL Server：去 TOP、补 ORDER BY 占位、OFFSET/FETCH
    const ms = buildPaginatedSql('SELECT TOP 10 * FROM dbo.users WHERE a=1', 'sqlserver', 40, 20)
    ok('分页 SQL Server 去 TOP 并补 ORDER BY 占位',
      !/\bTOP\b/i.test(ms.dataSql) &&
        /ORDER BY \(SELECT 0\) OFFSET 40 ROWS FETCH NEXT 20 ROWS ONLY$/.test(ms.dataSql))
    const msOrdered = buildPaginatedSql('SELECT * FROM t ORDER BY name', 'sqlserver', 0, 20)
    ok('分页 SQL Server 保留已有 ORDER BY',
      /ORDER BY name OFFSET 0 ROWS FETCH NEXT 20 ROWS ONLY$/.test(msOrdered.dataSql))
    const msDistinct = buildPaginatedSql('SELECT DISTINCT name FROM t', 'sqlserver', 0, 20)
    ok('分页 SQL Server DISTINCT 用 ORDER BY 1 占位',
      /SELECT DISTINCT name FROM t ORDER BY 1 OFFSET 0 ROWS FETCH NEXT 20 ROWS ONLY$/.test(msDistinct.dataSql))

    // Oracle：OFFSET/FETCH
    const ora = buildPaginatedSql('SELECT * FROM users ORDER BY id', 'oracle', 400, 100)
    ok('分页 Oracle OFFSET/FETCH NEXT',
      /ORDER BY id OFFSET 400 ROWS FETCH NEXT 100 ROWS ONLY$/.test(ora.dataSql))

    // 已存在的分页子句先剥离，避免叠加
    ok('分页剥离已有 LIMIT/OFFSET',
      stripPagination('SELECT * FROM t LIMIT 10 OFFSET 5', 'mysql') === 'SELECT * FROM t' &&
        /LIMIT 100 OFFSET 100$/.test(buildPaginatedSql('SELECT * FROM t LIMIT 10 OFFSET 5', 'mysql', 100, 100).dataSql))

    // 字符串里的关键字不能被当成子句
    ok('分页 maskLiterals 保护字符串内关键字',
      !/order by/.test(maskLiterals("SELECT * FROM t WHERE note='order by limit'")) &&
        stripOrderBy("SELECT * FROM t WHERE note='order by' ORDER BY id", 'mysql') === "SELECT * FROM t WHERE note='order by'")

    // 表头排序：对全部数据排序（覆盖原 ORDER BY，按方言加引号）
    const sortAsc = applySort('SELECT * FROM t WHERE a=1 ORDER BY old DESC', { column: 'name', dir: 'asc' }, 'mysql')
    const sortDesc = applySort('SELECT * FROM t', { column: 'select', dir: 'desc' }, 'sqlserver')
    const sortNone = applySort('SELECT * FROM t ORDER BY id', null, 'mysql')
    ok('表头排序：升序/降序注入并覆盖原 ORDER BY',
      /ORDER BY `name` ASC$/.test(sortAsc!) && !/old/.test(sortAsc!) &&
      /ORDER BY \[select\] DESC$/.test(sortDesc!) &&
      sortNone === 'SELECT * FROM t ORDER BY id')

    const sortedPage = buildPaginatedSql('SELECT * FROM t', 'mysql', 100, 100, { column: 'age', dir: 'desc' })
    ok('表头排序：分页 dataSql 带排序、COUNT 不带排序',
      /ORDER BY `age` DESC LIMIT 100 OFFSET 100$/.test(sortedPage.dataSql) &&
      !/order by/i.test(sortedPage.countSql))

    // 可分页判定
    ok('分页判定：单条 SELECT/WITH 可分页',
      isPageableQuery('SELECT 1', 'mysql') &&
        isPageableQuery('WITH x AS (SELECT 1) SELECT * FROM x', 'postgresql'))
    ok('分页判定：多语句/写操作/Redis 不可分页',
      !isPageableQuery('SELECT 1; SELECT 2', 'mysql') &&
        !isPageableQuery('INSERT INTO t VALUES (1)', 'mysql') &&
        !isPageableQuery('GET key', 'redis'))

    // 窗口函数 / 子查询里的 ORDER BY 不能被误当最外层截掉（否则 COUNT 语法错误 → total=-1 → 显示「共 ? 条」）
    const win = buildPaginatedSql('SELECT id, ROW_NUMBER() OVER (ORDER BY created_at DESC) rn FROM orders WHERE status=1', 'mysql', 0, 100)
    ok('分页 COUNT 不截断窗口函数 OVER (ORDER BY)',
      /^SELECT COUNT\(\*\) AS __cylinx_total FROM \(SELECT id, ROW_NUMBER\(\) OVER \(ORDER BY created_at DESC\) rn FROM orders WHERE status=1\) __cylinx_src$/.test(win.countSql) &&
        /OVER \(ORDER BY created_at DESC\) rn FROM orders/.test(win.dataSql))
    const sub = buildPaginatedSql('SELECT * FROM (SELECT * FROM t ORDER BY x) s WHERE y=1', 'mysql', 0, 100)
    ok('分页 COUNT 不截断子查询 ORDER BY',
      /^SELECT COUNT\(\*\) AS __cylinx_total FROM \(SELECT \* FROM \(SELECT \* FROM t ORDER BY x\) s WHERE y=1\) __cylinx_src$/.test(sub.countSql))
    const inList = buildPaginatedSql('SELECT * FROM t WHERE id IN (1,2,3) ORDER BY id', 'mysql', 0, 100)
    ok('分页 COUNT 剥离顶层 ORDER BY 但保留 IN (...)',
      /^SELECT COUNT\(\*\) AS __cylinx_total FROM \(SELECT \* FROM t WHERE id IN \(1,2,3\)\) __cylinx_src$/.test(inList.countSql))

    // 真实库高频失败场景：多表 SELECT * 派生表重复列名 → COUNT 走备选（去掉 SELECT 投影）
    const multi = buildPaginatedSql('SELECT * FROM t1, t2', 'mysql', 0, 100)
    ok('分页 COUNT 多表 SELECT * 提供去投影备选',
      /^SELECT COUNT\(\*\) AS __cylinx_total FROM \(SELECT \* FROM t1, t2\) __cylinx_src$/.test(multi.countSql) &&
        multi.countSqlFallback === 'SELECT COUNT(*) AS __cylinx_total FROM t1, t2')
    // 尾部行注释会吞掉拼接的 LIMIT / `)` → 改写前剥离（字符串里的 -- 不受影响）
    ok('分页剥离尾部行注释（-- 与 #）',
      /^SELECT \* FROM t$/.test(stripTrailingLineComment('SELECT * FROM t -- 全部', 'mysql')) &&
        /^SELECT \* FROM t$/.test(stripTrailingLineComment('SELECT * FROM t # 全部', 'mysql')) &&
        /--/.test(stripTrailingLineComment("SELECT '--' AS x FROM t", 'mysql')))
    const commented = buildPaginatedSql('SELECT * FROM t -- 全部', 'mysql', 0, 100)
    ok('分页带尾注释 SQL 的 COUNT/DATA 均正确拼接',
      /^SELECT COUNT\(\*\) AS __cylinx_total FROM \(SELECT \* FROM t\) __cylinx_src$/.test(commented.countSql) &&
        /^SELECT \* FROM t LIMIT 100 OFFSET 0$/.test(commented.dataSql))

    // COUNT 结果读取兼容各驱动列名
    ok('分页 COUNT 值读取兼容列名/大小写',
      readCountValue({ columns: ['__cylinx_total'], rows: [{ __cylinx_total: 123 }], hasResult: true, durationMs: 0 }) === 123 &&
        readCountValue({ columns: ['COUNT(*)'], rows: [{ 'COUNT(*)': 7 }], hasResult: true, durationMs: 0 }) === 7 &&
        readCountValue({ columns: [], rows: [], hasResult: true, durationMs: 0 }) === -1)
    ok('翻页 COUNT 失败时不覆盖上次有效的 total/totalPages',
      (read('src/store.ts').match(/total: d\.total >= 0 \? d\.total : s\.total/g) || []).length === 5 &&
        (read('src/store.ts').match(/totalPages: d\.totalPages >= 0 \? d\.totalPages : s\.totalPages/g) || []).length === 5)

    // 前后端接入（改写后的 SQL 不回传前端展示）
    const pagerIpc = read('electron/ipc.ts')
    const pagerPreload = read('electron/preload.ts')
    const pagerApi = read('src/api.ts')
    const pagerStore = read('src/store.ts')
    const pagerGrid = read('src/components/ResultGrid.tsx')
    ok('分页 IPC：db:queryPaged 存在且只返回结果对象',
      /ipcMain\.handle\(\s*'db:queryPaged'/.test(pagerIpc) &&
        /queryPaged\(connId, sql, page, pageSize/.test(pagerIpc))
    ok('分页 COUNT 多策略兜底：db.queryPaged 依次尝试候选SQL',
      /const \{ dataSql, countSql, countSqlFallback \} = buildPaginatedSql/.test(read('electron/db.ts')) &&
        /const candidates = \[countSql\]/.test(read('electron/db.ts')) &&
        /candidates\.push\(countSqlFallback\)/.test(read('electron/db.ts')) &&
        /for \(const candidate of candidates\)/.test(read('electron/db.ts')))
    ok('分页 preload/api 暴露 queryPaged',
      /queryPaged:\s*\(connId/.test(pagerPreload) &&
        /ipcRenderer\.invoke\('db:queryPaged'/.test(pagerPreload) &&
        /queryPaged:\s*\(/.test(pagerApi))
    ok('分页 store：默认每页 100 且提供翻页/改页大小',
      /pageSize: 100/.test(pagerStore) &&
        /goToPage:\s*\(page: number\)/.test(pagerStore) &&
        /setPageSize:\s*\(size: number\)/.test(pagerStore) &&
        /api\.db\.queryPaged\(/.test(pagerStore))
    ok('分页 ResultGrid：分页控件与全局行号，无前端整表截断',
      /title=\{t\('上一页'\)/.test(pagerGrid) && /title=\{t\('下一页'\)/.test(pagerGrid) &&
        /goToPage\(/.test(pagerGrid) &&
        /rowBase/.test(pagerGrid) && !/rows\.slice\(0, MAX\)/.test(pagerGrid))
    ok('转存 SQL：按列类型格式化日期/时间（不再输出 GMT 字符串）',
      (() => {
        const m = read('src/components/ExportInsertModal.tsx')
        return /formatDateValue/.test(m) && /Date\.parse/.test(m) &&
          /getTableSchema/.test(m) && /'YYYY-MM-DD HH:mm:ss'/.test(m) &&
          /colTypes/.test(m)
      })())
    ok('结果区：刷新按钮位于数据统计左侧',
      (() => {
        const g = read('src/components/ResultGrid.tsx')
        const m = g.indexOf('className="result-meta"')
        const r = g.indexOf('↻ 刷新', m)
        const stat = g.indexOf('rows.length', m)
        return m >= 0 && r >= 0 && stat >= 0 && r < stat
      })())
    ok('侧栏：表列表与字段展示区对比度分层',
      (() => {
        const css = read('src/styles.css')
        return /\.table-list\s*\{[^}]*background/.test(css) &&
          /\.table-detail\s*\{[^}]*border-top:\s*2px solid/.test(css) &&
          /html\[data-theme='light'\] \.table-list/.test(css)
      })())
    ok('结果区：刷新按钮 + 删除后强制重查（表格与数据库保持一致）',
      /refreshResult/.test(pagerStore) && /refreshResult/.test(pagerGrid) &&
        /刷新/.test(pagerGrid) && /await get\(\)\.refreshResult\(\)/.test(pagerStore))
    ok('表头注释：括号前内容 + 按列宽动态长度（基础 8，列宽大则更长）',
      (() => {
        const g = read('src/components/ResultGrid.tsx')
        return /formatColumnComment/.test(g) && /commentLimitForWidth/.test(g) &&
          /slice\(0, limit\)/.test(g) && /title=\{comment\}/.test(g)
      })())
    ok('提示词：禁止只回答"我先了解一下"而不实际调用工具',
      /必须真正动手/.test(read('electron/dialect.ts')) && /绝不能作为回答输出后就停止/.test(read('electron/dialect.ts')))
    ok('结果汇总：列出用户确认执行的 SQL',
      /executedSqls/.test(read('electron/ipc.ts')) &&
        /aiConfirmedSqls/.test(read('src/store.ts')) &&
        /ai-confirmed-sqls/.test(read('src/components/AiPanel.tsx')))
    ok('写操作：用户确认后实际执行的 SQL 出现在过程记录里',
      /写操作已确认执行/.test(read('electron/ipc.ts')) &&
        /confirmed: true/.test(read('electron/ipc.ts')) &&
        /data\.sql/.test(read('src/components/AiPanel.tsx')) && /confirmed === true/.test(read('src/components/AiPanel.tsx')))
    ok('写操作：多条方案逐条单独确认（PendingAction.actions + approveAiSelected + 逐项 UI）',
      /actions\?: Array/.test(read('src/types.ts')) &&
        /approveAiSelected/.test(read('src/store.ts')) &&
        /ai-pending-item/.test(read('src/components/AiPanel.tsx')) && /\.reverse\(\)/.test(read('src/components/AiPanel.tsx')) &&
        /decisions\?: Array/.test(read('src/api.ts')) &&
        /逐条确认/.test(read('electron/ipc.ts')) && /reverse\(\)/.test(read('electron/ipc.ts')) && /explicit/.test(read('electron/ipc.ts')) && /只按用户明确指定的目标处理/.test(read('electron/ipc.ts')) && /并行提交/.test(read('electron/ipc.ts')) && /requestedCount/.test(read('electron/ipc.ts')) && /slice\(-requestedCount\)/.test(read('electron/ipc.ts')) && /是否删除/.test(read('electron/ipc.ts')) && /验证类请求/.test(read('electron/ipc.ts')))
    ok('写操作：preload 透传 decisions，主进程按逐条决定执行多条 SQL',
      /ipcRenderer\.invoke\('ai:approveWrite', connId, sql, dbType, contextWindow, decisions, locale\)/.test(read('electron/preload.ts')) &&
        /decisions\?: Array/.test(read('electron/preload.ts')) &&
        /for \(const d of decisions\)/.test(read('electron/ipc.ts')) &&
        /executedSqls\.push\(\.\.\.actual\)/.test(read('electron/ipc.ts')))
    ok('写操作：部分勾选即可执行（未选的自动跳过），执行结果回填多条 SQL',
      /!running && runIds\.length > 0 \? \(/.test(read('src/components/AiPanel.tsx')) &&
        /未做选择的视为跳过/.test(read('src/components/AiPanel.tsx')) &&
        /firstRunSql/.test(read('src/store.ts')) &&
        /result: data\.result/.test(read('src/store.ts')))
    ok('续接任务：多次 INSERT 全部保留并注入（recentSqls 累积）',
      /recentSqls\?: string\[\]/.test(read('src/api.ts')) &&
        /upsertRecentSql/.test(read('src/store.ts')) &&
        /recentSqls/.test(read('electron/ipc.ts')))
    ok('续接任务：提交新任务时不清空上一步 SQL（否则注入永远拿不到）',
      (() => {
        const st = read('src/store.ts')
        const i = st.indexOf('async submitCommand(')
        const j = st.indexOf('await get().runAgentTask', i)
        return i >= 0 && j > i && !/aiLastSql: null/.test(st.slice(i, j))
      })())
    ok('续接任务：把上个任务 SQL 注入提示词（"删除刚插入的数据"精确按 SQL 定位）',
      /lastSql\?: string \| null/.test(read('src/api.ts')) &&
        /lastSql: get\(\)\.aiLastSql/.test(read('src/store.ts')) &&
        /硬性要求/.test(read('electron/ipc.ts')) && /\$\{sqls.length\} 条 DELETE/.test(read('electron/ipc.ts')) && /逐条确认/.test(read('electron/ipc.ts')) && /reverse\(\)/.test(read('electron/ipc.ts')) && /explicit/.test(read('electron/ipc.ts')) && /只按用户明确指定的目标处理/.test(read('electron/ipc.ts')) && /并行提交/.test(read('electron/ipc.ts')) && /requestedCount/.test(read('electron/ipc.ts')) && /slice\(-requestedCount\)/.test(read('electron/ipc.ts')) && /是否删除/.test(read('electron/ipc.ts')) && /验证类请求/.test(read('electron/ipc.ts')) && /一次只能提交一条写操作/.test(read('electron/aiAgent.ts')))
    ok('表头注释与字段名间距收窄（去掉侧栏用的大 padding/margin）',
      /table\.grid thead th \.col-comment\s*\{[^}]*padding-left:\s*0/.test(read('src/styles.css')))
    ok('左侧表列表：表名间距缩小（gap 0 + 行内上下 padding 3px）',
      (() => {
        const css = read('src/styles.css')
        const a = css.indexOf('.table-list {')
        const b = css.indexOf('}', a)
        const c = css.indexOf('.table-item {')
        const d = css.indexOf('}', c)
        return /gap: 0px/.test(css.slice(a, b)) && /padding: 3px 9px 3px 10px/.test(css.slice(c, d))
      })())
    ok('左侧切表：字段展示区不卸载（保留结构直到新表返回，位置稳定可双击）',
      (() => {
        const st = read('src/store.ts')
        const i = st.indexOf('async selectTable(table)')
        const chunk = st.slice(i, i + 220)
        return /set\(\{ selectedTable: table \}\)/.test(chunk) &&
          !/tableInfo: null/.test(chunk) &&
          /\.table-detail\s*\{[^}]*min-height:\s*200px/.test(read('src/styles.css'))
      })())
    ok('分页/删除文案精简：翻页仅图标、"跳至"→"第"、去"每页"、"删除选中"→"删除"',
      (() => {
        const g = read('src/components/ResultGrid.tsx')
        return /gotopage\(page - 1\)\}>‹</i.test(g) &&
          /gotopage\(page \+ 1\)\}>›</i.test(g) &&
          !/跳至/.test(g) && !/每页/.test(g) && /✕ 删除/.test(g)
      })())
    ok('选中行转存 SQL（INSERT）：按字段勾选、默认全选、可复制/保存 .sql',
      /ExportInsertModal/.test(pagerGrid) && /转存 SQL/.test(pagerGrid) &&
        (() => {
          const modal = read('src/components/ExportInsertModal.tsx')
          return /useState<string\[\]>\(columns\)/.test(modal) &&
            /INSERT INTO/.test(modal) && /saveTextFile/.test(modal) &&
            /guessTableFromSql/.test(modal) && /allPicked/.test(modal)
        })())
  }

  // ===== 表结构 DDL 生成（编辑表 / 转存 SQL 核心） =====
  console.log('— 26. 表结构 DDL 生成（方言） —')
  {
    const base: TableSchema = {
      table: 'users',
      meta: { comment: '用户表', engine: 'InnoDB', tablespace: '', charset: 'utf8mb4', collation: 'utf8mb4_general_ci' },
      columns: [
        { name: 'id', type: 'bigint', length: '', nullable: false, defaultValue: null, comment: '主键', primaryKey: true },
        { name: 'name', type: 'varchar', length: '64', nullable: false, defaultValue: '', comment: '姓名', primaryKey: false },
        { name: 'age', type: 'int', length: '', nullable: true, defaultValue: '0', comment: '', primaryKey: false }
      ],
      indexes: [{ name: 'idx_name', unique: false, columns: ['name'] }],
      foreignKeys: []
    }

    // MySQL：反引号 + ENGINE/CHARSET/COMMENT
    const my = createTableSql('mysql', base)
    ok('MySQL：CREATE TABLE 含反引号', my.includes('CREATE TABLE `users`'))
    ok('MySQL：主键在列之后', my.includes('PRIMARY KEY (`id`)'))
    ok('MySQL：varchar 带长度', my.includes('`name` varchar(64)'))
    ok('MySQL：NOT NULL 生效', my.includes('NOT NULL'))
    ok('MySQL：默认值 0 无引号', my.includes('DEFAULT 0'))
    ok('MySQL：引擎子句', my.includes('ENGINE=InnoDB'))
    ok('MySQL：字符集子句', my.includes('DEFAULT CHARSET=utf8mb4'))
    ok('MySQL：表注释', my.includes("COMMENT='用户表'"))

    // PostgreSQL：双引号 + 表注释走 COMMENT ON
    const pg = createTableSql('postgresql', base)
    ok('PG：CREATE TABLE 含双引号', pg.includes('CREATE TABLE "users"'))
    ok('PG：表注释用 COMMENT ON', pg.includes('COMMENT ON TABLE "users"'))
    ok('PG：数值 decimal 不带 MySQL 引擎子句', !pg.includes('ENGINE='))

    // SQL Server：方括号 + 表注释用 sp_addextendedproperty
    const ms = createTableSql('sqlserver', base)
    ok('MSSQL：CREATE TABLE 含方括号', ms.includes('CREATE TABLE [users]'))
    ok('MSSQL：表注释用扩展属性', ms.includes('sp_addextendedproperty'))
    ok('MSSQL：bigint 类型', ms.includes('BIGINT'))

    // Oracle：VARCHAR2 / NUMBER + COMMENT ON
    const ora = createTableSql('oracle', base)
    ok('Oracle：varchar 转 VARCHAR2', ora.includes('VARCHAR2(64)'))
    ok('Oracle：表注释用 COMMENT ON', ora.includes('COMMENT ON TABLE "users"'))
    ok('Oracle：数值用 NUMBER', ora.includes('NUMBER'))

    // ALTER：改列注释 + 新增列 + 改主键
    const before: TableSchema = { ...base, columns: base.columns.map((c) => ({ ...c })) }
    const after: TableSchema = {
      ...base,
      columns: [
        { ...base.columns[0], comment: '主键ID' },
        { ...base.columns[1] },
        { name: 'email', type: 'varchar', length: '128', nullable: true, defaultValue: null, comment: '邮箱', primaryKey: false }
      ]
    }
    const alters = alterTableSql('mysql', before, after)
    ok('ALTER：新增列 ADD', alters.some((s) => s.includes('ADD `email` varchar(128)')))
    ok('ALTER：改列注释 MODIFY', alters.some((s) => s.includes('MODIFY') && s.includes('主键ID')))

    // 主键变更
    const beforePk: TableSchema = { ...base, columns: base.columns.map((c) => ({ ...c })) }
    const afterPk: TableSchema = {
      ...base,
      columns: base.columns.map((c) => ({ ...c, primaryKey: c.name === 'name' }))
    }
    const pkAlters = alterTableSql('mysql', beforePk, afterPk)
    ok('ALTER：主键变更先删后建', pkAlters.some((s) => s.includes('DROP PRIMARY KEY')) && pkAlters.some((s) => s.includes('ADD PRIMARY KEY')))

    // 转存 SQL：含数据
    const rows = [{ id: 1, name: '张三', age: 20 }, { id: 2, name: "O'Brien", age: null }]
    const dump = exportTableSql('mysql', base, 'structure-data', rows)
    ok('转存：生成 INSERT', dump.includes('INSERT INTO `users`'))
    ok('转存：字符串加引号', dump.includes("'张三'"))
    ok('转存：单引号转义', dump.includes("'O''Brien'"))
    ok('转存：NULL 原样', dump.includes('NULL'))
    ok('转存：含索引建表', dump.includes('CREATE INDEX'))
    ok('转存：仅结构不含数据', !exportTableSql('mysql', base, 'structure').includes('INSERT'))

    // 仅数据模式：只输出 INSERT，不输出 CREATE TABLE / 索引
    const dataOnly = exportTableSql('mysql', base, 'data', rows)
    ok('转存：仅数据模式只有 INSERT',
      dataOnly.split('\n').filter((s) => s.trim()).every((s) => s.startsWith('INSERT INTO')) &&
        dataOnly.includes('INSERT INTO `users`') &&
        !dataOnly.includes('CREATE TABLE') && !dataOnly.includes('CREATE INDEX'))
    ok('转存：空表仅数据模式返回空脚本', exportTableSql('mysql', base, 'data', []).trim() === '')

    // Date 值必须写成 SQL 标准字面量，不能是 Date.toString()（MySQL 报 Incorrect datetime value）
    const dtSchema: TableSchema = {
      ...base,
      columns: [
        { name: 'id', type: 'int', length: '', nullable: false, defaultValue: null, comment: '', primaryKey: true },
        { name: 'rel_time', type: 'datetime', length: '', nullable: true, defaultValue: null, comment: '', primaryKey: false },
        { name: 'born', type: 'date', length: '', nullable: true, defaultValue: null, comment: '', primaryKey: false }
      ]
    }
    const dateDump = exportTableSql('mysql', dtSchema, 'structure-data', [
      { id: 1, rel_time: new Date(2026, 10, 16, 18, 27, 0), born: new Date(2000, 0, 2, 0, 0, 0) },
      { id: 2, rel_time: 'Mon Nov 16 2026 00:00:00 GMT+0800 (中国标准时间)', born: null }
    ])
    ok('转存：Date 输出 YYYY-MM-DD HH:mm:ss', dateDump.includes("'2026-11-16 18:27:00'"))
    ok('转存：Date.toString() 形态字符串也还原为标准字面量', dateDump.includes("'2026-11-16 00:00:00'"))
    ok('转存：不含 GMT / 中国标准时间等非法文本',
      !/GMT|中国标准时间|Mon Nov/.test(dateDump))
    ok('转存：NULL 日期字段原样', /`born`\)[^;]*,\s*NULL\)/.test(dateDump))
  }

  // ---- 26b. 改名配对 / 多方言 ALTER 防回归 ----
  {
    const mk = (cols: TableSchema['columns']): TableSchema => ({
      table: 'users',
      meta: { comment: '', engine: 'InnoDB', tablespace: '', charset: 'utf8mb4', collation: '' },
      columns: cols,
      indexes: [],
      foreignKeys: []
    })
    const col = (
      name: string,
      type: string,
      length = '',
      extra: Partial<TableSchema['columns'][number]> = {}
    ): TableSchema['columns'][number] => ({
      name, type, length, nullable: true, defaultValue: null, comment: '', primaryKey: false, ...extra
    })

    // 改名：旧名消失 + 新名出现，同类型同长度 → 只能有 CHANGE，不能有 DROP/ADD
    const bRename = mk([col('name', 'varchar', '64'), col('age', 'int')])
    const aRename = mk([col('full_name', 'varchar', '64'), col('age', 'int')])
    const renameSql = alterTableSql('mysql', bRename, aRename)
    ok('改名：MySQL 生成 CHANGE', renameSql.some((s) => s.includes('CHANGE `name` `full_name`')))
    ok('改名：不生成 DROP COLUMN', !renameSql.some((s) => /DROP COLUMN/.test(s)))
    ok('改名：不生成 ADD 列', !renameSql.some((s) => /\bADD\b/.test(s)))

    // PG 改名用 RENAME COLUMN；SQL Server 用 sp_rename
    ok('改名：PG 用 RENAME COLUMN',
      alterTableSql('postgresql', bRename, aRename).some((s) => s.includes('RENAME COLUMN "name" TO "full_name"')))
    ok('改名：MSSQL 用 sp_rename',
      alterTableSql('sqlserver', bRename, aRename).some((s) => s.includes('sp_rename')))

    // 真删除 + 真新增（类型不同）→ 不应误判为改名
    const bAddDel = mk([col('name', 'varchar', '64'), col('age', 'int')])
    const aAddDel = mk([col('score', 'decimal', '10,2'), col('age', 'int')])
    const addDelSql = alterTableSql('mysql', bAddDel, aAddDel)
    ok('删+增：生成 DROP COLUMN', addDelSql.some((s) => s.includes('DROP COLUMN `name`')))
    ok('删+增：生成 ADD 列', addDelSql.some((s) => s.includes('ADD `score`')))

    // 插入字段：MySQL 新增列必须按 after 顺序用 FIRST / AFTER 定位，不能追加末尾
    const bPos = mk([col('id', 'int'), col('name', 'varchar', '64'), col('age', 'int')])
    const aPos = mk([col('id', 'int'), col('email', 'varchar', '64'), col('name', 'varchar', '64'), col('age', 'int')])
    const posSql = alterTableSql('mysql', bPos, aPos)
    ok('插入字段：新列 AFTER 前驱列（落到指定位置）',
      posSql.some((s) => /ADD `email` varchar\(64\) AFTER `id`/.test(s)))
    const aFirst = mk([col('email', 'varchar', '64'), col('id', 'int'), col('name', 'varchar', '64'), col('age', 'int')])
    const firstSql = alterTableSql('mysql', bPos, aFirst)
    ok('插入字段：首位新列用 FIRST',
      firstSql.some((s) => /ADD `email` varchar\(64\) FIRST/.test(s)))

    // 调整字段顺序：仅列序变化也必须产出位置语句，否则前端提示成功但库里没变
    const bOrd = mk([col('id', 'int', '', { primaryKey: true }), col('name', 'varchar', '64'), col('age', 'int')])
    const aOrd = mk([col('id', 'int', '', { primaryKey: true }), col('age', 'int'), col('name', 'varchar', '64')])
    const ordSql = alterTableSql('mysql', bOrd, aOrd)
    ok('调序：仅顺序变化生成 MODIFY ... AFTER',
      ordSql.some((s) => /MODIFY `age` int AFTER `id`/.test(s)))
    ok('调序：位置正确的主键列不被 MODIFY（保住自增属性）',
      !ordSql.some((s) => /MODIFY `id`/.test(s)))
    ok('调序：已就位的列不生成多余 MODIFY',
      !ordSql.some((s) => /MODIFY `name`/.test(s)))
    const aSameOrder = mk([col('id', 'int', '', { primaryKey: true }), col('name', 'varchar', '64', { comment: 'x' }), col('age', 'int')])
    const sameOrderSql = alterTableSql('mysql', bOrd, aSameOrder)
    ok('调序：属性变化但顺序不变时不重排',
      sameOrderSql.length === 1 && !/FIRST|AFTER/.test(sameOrderSql[0]))
    ok('调序：PG 不支持列定位，保持空语句',
      alterTableSql('postgresql', mk([col('id', 'int'), col('name', 'varchar')]), mk([col('name', 'varchar'), col('id', 'int')])).length === 0)

    // 多方言 ALTER：注释/可空/默认值不产生跨方言非法语法
    const bAttr = mk([col('id', 'bigint', '', { nullable: false, comment: '旧', defaultValue: null })])
    const aAttr = mk([col('id', 'bigint', '', { nullable: true, comment: '新', defaultValue: '0' })])
    const pgAttr = alterTableSql('postgresql', bAttr, aAttr)
    ok('PG ALTER：改类型用 ALTER COLUMN TYPE', pgAttr.some((s) => s.includes('ALTER COLUMN "id" TYPE bigint')))
    ok('PG ALTER：不出现 MySQL MODIFY', !pgAttr.some((s) => /MODIFY/.test(s)))
    ok('PG ALTER：可空用 DROP NOT NULL', pgAttr.some((s) => s.includes('DROP NOT NULL')))
    ok('PG ALTER：注释用 COMMENT ON COLUMN', pgAttr.some((s) => s.includes('COMMENT ON COLUMN')))

    const oraAttr = alterTableSql('oracle', bAttr, aAttr)
    ok('Oracle ALTER：用 MODIFY (...)', oraAttr.some((s) => /MODIFY\s*\(/.test(s)))

    const msAttr = alterTableSql('sqlserver', bAttr, aAttr)
    ok('MSSQL ALTER：默认值走 ADD CONSTRAINT', msAttr.some((s) => s.includes('ADD CONSTRAINT') && s.includes('DEFAULT')))
    ok('MSSQL ALTER：注释走扩展属性', msAttr.some((s) => s.includes('sp_updateextendedproperty')))

    // enum/set：取值列表存在 length 里，改列时必须拼回类型定义（否则 MySQL 报语法错）
    const enumCol = (extra: Partial<TableSchema['columns'][number]> = {}): TableSchema['columns'][number] =>
      col('status', 'enum', "'active','inactive'", extra)
    const bEnum = mk([enumCol()])
    const enumAlters = [
      ...alterTableSql('mysql', bEnum, mk([enumCol({ name: 'state' })])),
      ...alterTableSql('mysql', bEnum, mk([enumCol({ nullable: false })])),
      ...alterTableSql('mysql', bEnum, mk([enumCol({ comment: 'aaaa' })]))
    ]
    ok('enum 改列：CHANGE/MODIFY 都带枚举值列表',
      enumAlters.filter((s) => /CHANGE|MODIFY/.test(s)).length === 3 &&
        enumAlters.filter((s) => /CHANGE|MODIFY/.test(s))
          .every((s) => s.includes("enum('active','inactive')") &&
            !/\benum\b(?!\()/.test(s.replace(/COMMENT.*/, ''))))
    ok('set：取值列表拼回类型定义',
      columnTypeSql('mysql', col('c', 'set', "'a','b'")) === "set('a','b')")

    // decimal/numeric 精度标度：各方言都用逗号，不能替换成空格
    ok('decimal：MySQL 精度用逗号 DECIMAL(10,2)',
      columnTypeSql('mysql', col('p', 'decimal', '10,2')) === 'DECIMAL(10,2)')
    ok('decimal：Oracle 精度用逗号 NUMBER(10,2)',
      columnTypeSql('oracle', col('p', 'decimal', '10,2')) === 'NUMBER(10,2)')

    // varchar/char 缺长度：MySQL 必须补默认值，否则裸 `varchar NOT NULL` 报 near 'NOT NULL' 语法错
    ok('varchar 缺长度补 255（MySQL 不允许裸 varchar）',
      columnTypeSql('mysql', col('text_id', 'varchar', '')) === 'varchar(255)')
    ok('char 缺长度补 255',
      columnTypeSql('mysql', col('c', 'char', '')) === 'char(255)')
    ok('varchar 有长度时保持原值',
      columnTypeSql('mysql', col('n', 'varchar', '64')) === 'varchar(64)')
    ok('PG 无长度 varchar 保持原样（PG 允许）',
      columnTypeSql('postgresql', col('n', 'varchar', '')) === 'varchar')
    const dumpVarchar = createTableSql('mysql', mk([
      col('rel_id', 'int', '', { primaryKey: true }),
      col('text_id', 'varchar', '', { nullable: false, comment: '关联 报文表.origin_text.id' })
    ]))
    ok('转存 SQL：缺长度 varchar 生成可执行 DDL（varchar(255) NOT NULL）',
      dumpVarchar.includes('`text_id` varchar(255) NOT NULL COMMENT') &&
        !/`text_id` varchar\s+NOT NULL/.test(dumpVarchar))

    // 转存含索引/外键时，每条语句都必须以分号结尾（否则多条连在一起无法执行）
    const dumpWithIdx = exportTableSql('mysql', {
      ...bRename,
      indexes: [
        { name: 'idx_a', unique: false, columns: ['id'] },
        { name: 'idx_b', unique: true, columns: ['name'] }
      ],
      foreignKeys: [
        { name: 'fk_a', columns: ['id'], refTable: 'parent', refColumns: ['id'] }
      ]
    }, 'structure')
    const stmts = dumpWithIdx.split('\n').map((s) => s.trim()).filter((s) =>
      s.startsWith('CREATE INDEX') || s.startsWith('CREATE UNIQUE INDEX') || s.startsWith('ALTER TABLE'))
    ok('转存 SQL：索引 / 外键每条语句都带分号',
      stmts.length === 3 && stmts.every((s) => s.endsWith(';')) &&
        /^CREATE INDEX `idx_a`.*;$/.test(stmts[0]) &&
        /^CREATE UNIQUE INDEX `idx_b`.*;$/.test(stmts[1]) &&
        /^ALTER TABLE .*ADD CONSTRAINT `fk_a`.*;$/.test(stmts[2]))

    // 多语句建表：非 MySQL 表注释 + 列注释拆成独立语句
    const multi = createTableSql('postgresql', {
      ...bRename,
      meta: { comment: '用户表', engine: '', tablespace: '', charset: '', collation: '' }
    })
    ok('PG：CREATE 与 COMMENT ON 为两条语句', multi.split(';').length >= 2)
    ok('MySQL：注释内联在 CREATE TABLE 内',
      alterTableSql('mysql', mk([col('id', 'int', '', { comment: 'c1' })]), mk([col('id', 'int', '', { comment: 'c2' })]))
        .every((s) => !s.includes('COMMENT ON')))
  }
}

  // ---- 27. 单表查询结果行编辑（新增/删除/修改/放弃） ----
  {
    const rowEdit = await import('./rowEdit')
    ok('行编辑：单表 SELECT 可编辑，JOIN / 子查询 / 聚合 / 多语句不可编辑',
      rowEdit.isSingleTableQuery('SELECT id, name FROM users WHERE id>1') &&
      !rowEdit.isSingleTableQuery('SELECT u.id FROM users u JOIN orders o ON u.id=o.uid') &&
      !rowEdit.isSingleTableQuery('SELECT * FROM (SELECT * FROM t) x') &&
      !rowEdit.isSingleTableQuery('SELECT COUNT(*) FROM t') &&
      !rowEdit.isSingleTableQuery('SELECT 1; SELECT 2'))
    ok('行编辑：字符串里的 JOIN 不影响单表判定',
      rowEdit.isSingleTableQuery("SELECT * FROM t WHERE name='JOIN users'") &&
      rowEdit.extractSingleTable("SELECT * FROM t WHERE name='JOIN users'") === 't')
    ok('行编辑：反引号与 schema.table 表名提取',
      rowEdit.extractSingleTable('SELECT `id` FROM `mydb`.`users` LIMIT 10') === 'users' &&
      rowEdit.extractSingleTable('SELECT * FROM [dbo].[Users]') === 'Users')
    ok('行编辑：掩码等长且保留结构',
      rowEdit.maskSql("SELECT 'from' FROM t").length === "SELECT 'from' FROM t".length &&
      /FROM t$/.test(rowEdit.maskSql("SELECT 'from' FROM t")))

    const sch: TableSchema = {
      table: 'users',
      meta: { comment: '', engine: '', tablespace: '', charset: '', collation: '' },
      columns: [
        { name: 'id', type: 'int', length: '', nullable: false, defaultValue: null, comment: '', primaryKey: true },
        { name: 'name', type: 'varchar', length: '64', nullable: false, defaultValue: null, comment: '', primaryKey: false },
        { name: 'age', type: 'int', length: '', nullable: true, defaultValue: null, comment: '', primaryKey: false }
      ],
      indexes: [], foreignKeys: []
    }
    const matched = rowEdit.matchColumns(['id', 'name', 'age', 'alias'], sch)
    ok('行编辑：查询结果列与表结构匹配，别名不可写',
      matched.length === 4 && matched[0].editable && !matched[3].editable && matched[3].dbName === null)
    ok('行编辑：主键优先，其次唯一键',
      rowEdit.identityColumns(matched, sch).join(',') === 'id' &&
      rowEdit.identityColumns(
        rowEdit.matchColumns(['name', 'age'], { ...sch, indexes: [{ name: 'uq', unique: true, columns: ['name'] }] }),
        { ...sch, indexes: [{ name: 'uq', unique: true, columns: ['name'] }] }
      ).join(',') === 'name')
    ok('行编辑：UPDATE 以主键定位且单引号转义',
      rowEdit.buildUpdatePlan('mysql', 'users', sch, matched,
        { id: 1, name: 'old', age: 20 }, { name: "O'Brien" }) ===
      "UPDATE `users` SET `name` = 'O''Brien' WHERE `id` = 1")
    ok('行编辑：UPDATE 无主键时用全列原值匹配且 NULL 用 IS NULL',
      /WHERE `name` = 'x' AND `age` IS NULL/.test(
        rowEdit.buildUpdatePlan('mysql', 'users', { ...sch, columns: sch.columns.map((c) => ({ ...c, primaryKey: false })) },
          rowEdit.matchColumns(['name', 'age'], sch), { name: 'x', age: null }, { name: 'y' }) ?? ''))
    ok('行编辑：快照列别名跳过，不生成不可执行的 UPDATE',
      rowEdit.buildUpdatePlan('mysql', 'users', sch, matched, { id: 1 }, { alias: 'x' }) === null)
    ok('行编辑：INSERT 只写可写列，自增主键不强制填值',
      rowEdit.buildInsertSql('mysql', 'users', sch, matched, { id: null, name: '小明', age: 18 }).sql ===
      "INSERT INTO `users` (`name`, `age`) VALUES ('小明', 18)")
    ok('行编辑：INSERT 缺必填列给出字段名',
      rowEdit.buildInsertSql('mysql', 'users', sch, matched, { age: 18 }).missing.includes('name'))
    ok('行编辑：DELETE 以主键定位',
      rowEdit.buildDeleteSql('mysql', 'users', sch, matched, { id: 7, name: 'a', age: 3 }) ===
      'DELETE FROM `users` WHERE `id` = 7')
    ok('行编辑：SQL Server / Oracle 标识符正确引用',
      (rowEdit.buildDeleteSql('sqlserver', 'Users', sch, matched, { id: 7 }) ?? '').includes('DELETE FROM [Users] WHERE [id] = 7') &&
      (rowEdit.buildDeleteSql('oracle', 'users', sch, matched, { id: 7 }) ?? '').includes('DELETE FROM "users" WHERE "id" = 7'))
    ok('行编辑：按类型把编辑字符串转成数字/日期/NULL',
      rowEdit.coerceValue('18', sch.columns[2]) === 18 &&
      rowEdit.coerceValue('', sch.columns[2]) === null &&
      /^\d{4}-\d{2}-\d{2}/.test(String(rowEdit.coerceValue('2026-11-18', { ...sch.columns[0], type: 'datetime' }))))
    ok('行编辑：错误信息定位到明确点名的结果列（大小写不敏感）',
      rowEdit.errorColumn("Unknown column 'ALIAS' in 'field list'", ['id', 'name', 'alias']) === 'alias' &&
      rowEdit.errorColumn('Invalid column name [age]', ['id', 'name', 'age']) === 'age' &&
      rowEdit.errorColumn('ORA-00904: "NAME": invalid identifier', ['id', 'name']) === 'name')
    ok('行编辑：SELECT 投影列提取与新增行补列',
      rowEdit.selectColumnNames('SELECT id, name AS n FROM users') .join(',') === 'id,n' &&
      rowEdit.deriveDraftColumns(['id', 'name'], ['id', 'name'], sch).includes('age'))
    const read = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf-8')
    const rg = read('src/components/ResultGrid.tsx')
    const st = read('src/store.ts')
    ok('行编辑 UI：新增/删除/放弃按钮 + 单元格编辑 + 勾选框 + 错误行高亮',
      /新增行/.test(rg) && /删除选中/.test(rg) && /放弃更改/.test(rg) &&
      /EditableCell/.test(rg) && /type="checkbox"/.test(rg) && /cell-error/.test(rg))
    ok('行编辑：行级失焦保存（切同行单元格不保存，离开整行才提交）',
      /updateCellDraft/.test(st) && /commitRow/.test(st) && /activeRow/.test(st) &&
      /onBlurCapture/.test(rg) && /currentTarget\.contains\(next\)/.test(rg) &&
      !/onBlur=\{commit\}/.test(rg))
    ok('行编辑：保存失败只高亮错误格，不自动进入编辑态、不刷新列表',
      /kind: 'error'/.test(st) && /errors: \{ \.\.\.cur\.errors/.test(st) &&
      /kind === 'edit'/.test(rg) && /scrollIntoView/.test(rg) &&
      /delete errors\[rid\]/.test(st))
    ok('行编辑：输入即写 dirty，放弃更改按钮立即可点',
      /updateCellDraft\(rid, column, value\)/.test(st) &&
      /dirty: \{ \.\.\.r\.dirty, \[column\]: value \}/.test(st) &&
      /!editable\?\.saving && hasRowChanges/.test(rg) && /onMouseDown=\{keepFocus\}/.test(rg))
    ok('行编辑样式：编辑态/错误态/新增行/勾选列均用主题变量',
      /\.grid-cell\.cell-error/.test(read('src/styles.css')) &&
      /tr\.new-row/.test(read('src/styles.css')) &&
      /td\.row-check/.test(read('src/styles.css')))

    // ---- 28. 重连恢复查询结果快照 ----
    const ipc = read('electron/ipc.ts')
    ok('查询快照接线：persistAi 写入 query、loadAiHistory 恢复表格并重建行编辑',
      /query: s\.result/.test(st) && /resultSql: s\.resultSql/.test(st) &&
      /const q = d\.query/.test(st) && /result: q\.result/.test(st) &&
      /await get\(\)\.syncEditable\(\)/.test(st))
    ok('查询快照接线：IPC 保存与读取均透传 query',
      /query: transcript\.query \?\? null/.test(ipc) &&
      /query: persisted\.query \?\? null/.test(ipc))
    ok('断连清空查询结果表格（快照已先落盘，重连再恢复）',
      /result: null,/.test(st) && /resultSql: null,/.test(st) &&
      /editable: null/.test(st) &&
      /await get\(\)\.persistAi\(\)/.test(st))
    ok('重连恢复历史后通知对话面板滚动到最新',
      /historyVersion/.test(st) && /historyVersion: s\.historyVersion \+ 1/.test(st) &&
      /historyVersion/.test(read('src/components/AiPanel.tsx')) &&
      /scrollTo\(\{ top: el\.scrollHeight \}\)/.test(read('src/components/AiPanel.tsx')))
    ok('放弃更改仅在数据有改动时显示，勾选待删除不算',
      /hasRowChanges = !!editable && editable\.rows\.some/.test(rg) &&
      !/selected\.length > 0 \|\| editable\.rows\.some/.test(rg) &&
      /hasDataChanges/.test(st) && /selected: \[\], focus: null/.test(st))

    // ---- 29. 可拖拽面板布局（AI / 数据区可重排） ----
    const dock = read('src/components/PaneDock.tsx')
    const appNow = read('src/App.tsx')
    ok('面板布局：四种停靠方向 + 对角线归属 + 取反映射',
      /DockPos = 'left' \| 'right' \| 'top' \| 'bottom'/.test(dock) &&
      /Math\.abs\(rx\) >= Math\.abs\(ry\)/.test(dock) &&
      /case 'left': return 'right'/.test(dock) && /case 'top': return 'bottom'/.test(dock))
    ok('面板布局：拖拽超过阈值才进入、松手应用新位置、尺寸与布局持久化',
      /st\.panel === 'ai' \? zoneRef\.current : oppositeDock/.test(dock) &&
      /Math\.hypot\(/.test(dock) && /localStorage\.setItem\(STORAGE_KEY/.test(dock) &&
      /axis=\{horizontal \? 'x' : 'y'\}/.test(dock))
    ok('面板布局：两端 App 用 PaneDock 承载 AI 与数据区（侧栏仍独立）',
      /<PaneDock/.test(appNow) && /ai=\{<AiPanel/.test(appNow) &&
      /main=\{<ResultTabs/.test(appNow) && /pane-sidebar/.test(appNow))
    ok('数据展示区多标签：每次查询产生标签、可切换/关闭（store + 组件 + 样式）',
      /openResultTab: \(sql/.test(st) &&
      /selectResultTab: \(id/.test(st) &&
      /closeResultTab: \(id/.test(st) &&
      /resultTabs: \[\]/.test(st) &&
      /activeResultTabId/.test(st) &&
      /useStore\.subscribe/.test(st) &&
      /restoringResult/.test(st) &&
      /result-tabstrip/.test(read('src/components/ResultTabs.tsx')) &&
      /result-tab-close/.test(read('src/styles.css')) &&
      /resultTabSeq/.test(st) &&
      /get\(\)\.openResultTab\(/.test(st) &&
      /tr\('查询 \{n\}'/.test(st) &&
      /result-sqlview/.test(read('src/components/ResultTabs.tsx')) &&
      /result-sqltoggle/.test(read('src/components/ResultTabs.tsx')) &&
      /\.result-sqlview\.expanded/.test(read('src/styles.css')) &&
      /\.result-sqltoggle/.test(read('src/styles.css')) &&
      /\.result-tablist \{[\s\S]{0,200}?overflow-x: auto/.test(read('src/styles.css')))
    ok('执行前 SQL 校验：静态校验脚本（引号/括号/首关键字/SELECT 缺列，不查库）',
      /export function validateSqlScript/.test(read('electron/sqlValidate.ts')) &&
      /export function validateStatement/.test(read('electron/sqlValidate.ts')) &&
      /LEAD_KEYWORDS/.test(read('electron/sqlValidate.ts')) &&
      /parenDelta/.test(read('electron/sqlValidate.ts')) &&
      /unclosedQuote/.test(read('electron/sqlValidate.ts')))
    ok('执行前 SQL 校验：executeSql 先校验，失败不建标签、不发起查询',
      /import \{ validateSqlScript \} from '\.\.\/electron\/sqlValidate'/.test(st) &&
      /const v = validateSqlScript\(t, \{ hashComments \}\)/.test(st) &&
      /if \(!v\.ok\)[\s\S]{0,700}?return null/.test(st) &&
      /let tabId: string \| null = reuseTabId/.test(st))
    ok('并发查询：结果写入标签自身、各标签独立，仅活动标签同步全局镜像',
      /patchResultTab: \(id: string, patch: Partial<ResultTab>\) => void/.test(st) &&
      /if \(tabId\) get\(\)\.patchResultTab\(tabId, \{ running: false \}\)/.test(st) &&
      /const isActive = \(\) => !!tabId && get\(\)\.activeResultTabId === tabId/.test(st) &&
      /running: boolean/.test(st) &&
      /<ResultGrid loading=\{\!\!activeTab\?\.running\}/.test(read('src/components/ResultTabs.tsx')) &&
      /数据查询中…/.test(read('src/components/ResultGrid.tsx')) &&
      !/disabled=\{running\}/.test(read('src/components/ResultTabs.tsx')))
    ok('并发查询：queryTableAll 不再被 aiRunning/runningSql 阻塞',
      !/async queryTableAll\(table\)[\s\S]{0,200}?aiRunning \|\| get\(\)\.runningSql/.test(st) &&
      /不再被 aiRunning \/ runningSql 阻塞/.test(st))
    ok('对话框多 SQL：拆分后并发执行，每条各自创建结果标签',
      /const parts = splitSqlStatements\(t, \{ hashComments \}\)/.test(st) &&
      /Promise\.all\(parts\.map\(\(part\) => get\(\)\.executeSql\(part, runId\)\)\)/.test(st))
    ok('标签栏一行不换行：最新标签滚入可视范围；SQL 展开按钮仅多于两行时出现',
      /canExpand = sqlLines > 2/.test(read('src/components/ResultTabs.tsx')) &&
      /\{canExpand && \(/.test(read('src/components/ResultTabs.tsx')) &&
      /scrollIntoView\(\{ block: 'nearest', inline: 'end' \}\)/.test(read('src/components/ResultTabs.tsx')) &&
      /\.result-sqlview\.expanded \{[\s\S]{0,80}?height: 40vh;[\s\S]{0,40}?max-height: 40vh/.test(read('src/styles.css')))
    ok('数据展示区 SQL 支持补全：复用与输入框一致的关键字/表名/别名.字段补全源',
      /sqlAutocompletionExtensions/.test(read('src/components/ResultTabs.tsx')) &&
        /ReactCodeMirror/.test(read('src/components/ResultTabs.tsx')) &&
        /createQualifiedSource/.test(read('src/sqlCompletions.ts')) &&
        /createCustomSource/.test(read('src/sqlCompletions.ts')) &&
        /collectTableAliases/.test(read('src/sqlCompletions.ts')) &&
        /editable=\{!activeTab\?\.running\}/.test(read('src/components/ResultTabs.tsx')))
    ok('Shift+Enter：插入换行后光标移动到下一行',
      /selection: \{ anchor: head \+ 1 \}/.test(read('src/components/SqlEditor.tsx')))
    ok('结果区顶部：取消排序/取消冻结同槽位（靠右），同时出现则并列',
      /\{frozenLeft\.length \|\| frozenRight\.length \? \(/.test(read('src/components/ResultGrid.tsx')) &&
        /onClick=\{doUnfreeze\}/.test(read('src/components/ResultGrid.tsx')) &&
        /sort-clear-btn/.test(read('src/components/ResultGrid.tsx')) &&
        /grid-edit-bar/.test(read('src/components/ResultGrid.tsx')) &&
        /margin-left: auto/.test(read('src/styles.css')) &&
        !/grid-unfreeze/.test(read('src/components/ResultGrid.tsx')))
    ok('结果统计：只保留「共 xx 条」，不再显示分页/列数/耗时',
      /\{totalText\}/.test(read('src/components/ResultGrid.tsx')) &&
        !/第 \$\{page\} \/ \$\{totalPages/.test(read('src/components/ResultGrid.tsx')) &&
        !/columns\.length\} 列 · \$\{result\.durationMs\}ms/.test(read('src/components/ResultGrid.tsx')))
    ok('编辑工具栏：删除/放弃更改仅可点击时显示，整组靠右；放弃更改只看数据改动',
      /\{gridEditable && !editable\?\.saving && selected\.length > 0 \? \(/.test(read('src/components/ResultGrid.tsx')) &&
        /\{gridEditable && !editable\?\.saving && hasRowChanges \? \(/.test(read('src/components/ResultGrid.tsx')) &&
        /hasRowChanges = !!editable && editable\.rows\.some/.test(read('src/components/ResultGrid.tsx')) &&
        !/selected\.length > 0 \|\| editable\.rows\.some/.test(read('src/components/ResultGrid.tsx')) &&
        /\.grid-edit-bar \{[\s\S]{0,120}?margin-left: auto/.test(read('src/styles.css')))
    ok('表头冻结列：表头菜单可冻结左/右并取消，sticky 定位且固定宽度',
      /frozenLeft/.test(read('src/components/ResultGrid.tsx')) &&
        /frozenRight/.test(read('src/components/ResultGrid.tsx')) &&
        /doFreezeLeft/.test(read('src/components/ResultGrid.tsx')) &&
        /doFreezeRight/.test(read('src/components/ResultGrid.tsx')) &&
        /doUnfreeze/.test(read('src/components/ResultGrid.tsx')) &&
        /position: 'sticky'/.test(read('src/components/ResultGrid.tsx')) &&
        /frozenLeft: \[\]/.test(read('src/store.ts')) &&
        /frozenRight: \[\]/.test(read('src/store.ts')) &&
        /th\.frozen-col/.test(read('src/styles.css')))
    ok('冻结列高亮：高对比实色背景 + accent 实线边框 + 方向性阴影',
      /frozen-left/.test(read('src/components/ResultGrid.tsx')) &&
        /frozen-right/.test(read('src/components/ResultGrid.tsx')) &&
        /background: 'var\(--frozen-bg\)'/.test(read('src/components/ResultGrid.tsx')) &&
        /--frozen-bg/.test(read('src/styles.css')) &&
        /--frozen-border/.test(read('src/styles.css')) &&
        /th\.frozen-left,\s*\n\s*table\.grid td\.frozen-left/.test(read('src/styles.css')) &&
        /border-right: 2px solid var\(--frozen-border\)/.test(read('src/styles.css')) &&
        /box-shadow: -2px 0 8px/.test(read('src/styles.css')))
    ok('多选框/行号永久冻结，冻结列用不透明背景遮挡滚动数据',
      /pinnedStyle\(0, true\)/.test(read('src/components/ResultGrid.tsx')) &&
        /pinnedStyle\(gridEditable \? CHECKBOX_W : 0/.test(read('src/components/ResultGrid.tsx')) &&
        /FIXED_LEFT_W/.test(read('src/components/ResultGrid.tsx')) &&
        /--row-alt/.test(read('src/styles.css')) &&
        /background: var\(--row-alt\)/.test(read('src/styles.css')))
    ok('SQL 格式化：主进程 tokenizer + 关键字大小写 + 函数括号不空格',
      /formatSql\(/.test(read('src/components/SqlEditor.tsx')) &&
        /function tokenize\(/.test(read('electron/sqlFormat.ts')) &&
        /function formatStatement\(/.test(read('electron/sqlFormat.ts')) &&
        /FUNCTIONS\.has\(prevWord\)/.test(read('electron/sqlFormat.ts')) &&
        /NEWLINE_TOP/.test(read('electron/sqlFormat.ts')) &&
        /hashComments/.test(read('src/components/SqlEditor.tsx')))
    ok('SQL 片段库：localStorage 持久化，可保存/插入/删除',
      /cylinx:sql-snippets/.test(read('src/sqlSnippets.ts')) &&
        /loadSqlSnippets/.test(read('src/sqlSnippets.ts')) &&
        /snippets/.test(read('src/components/SqlEditor.tsx')) &&
        /insertSnippet/.test(read('src/components/SqlEditor.tsx')) &&
        /saveCurrentSnippet/.test(read('src/components/SqlEditor.tsx')) &&
        /removeSnippet/.test(read('src/components/SqlEditor.tsx')) &&
        /snippet-panel/.test(read('src/styles.css')))
    ok('数据展示区 SQL 可编辑重跑：修改后按 Enter 就地更新当前标签（不新建，无按钮）',
      /opts: \{ tabId\?: string \} = \{\}/.test(read('src/store.ts')) &&
        /let tabId: string \| null = reuseTabId/.test(read('src/store.ts')) &&
        /value=\{editSql\}/.test(read('src/components/ResultTabs.tsx')) &&
        /editable=\{!activeTab\?\.running\}/.test(read('src/components/ResultTabs.tsx')) &&
        /void executeSql\(r\.editSql, undefined, \{ tabId: r\.activeId \}\)/.test(read('src/components/ResultTabs.tsx')) &&
        !/result-sqlrun/.test(read('src/components/ResultTabs.tsx')) &&
        !/result-sqlrun/.test(read('src/styles.css')))
    ok('结果标签重命名：双击/右键菜单内联编辑，空白保持原名',
      /renameResultTab: \(id: string, title: string\) => void/.test(read('src/store.ts')) &&
        /renameTab\(editId, editValue\)/.test(read('src/components/ResultTabs.tsx')) &&
        /onDoubleClick=\{\(\) => startRename\(tab\.id\)\}/.test(read('src/components/ResultTabs.tsx')) &&
        /重命名/.test(read('src/components/ResultTabs.tsx')) &&
        /result-tab-input/.test(read('src/styles.css')))
    ok('结果标签右键菜单：关闭其它/右侧/左侧/所有，批量关闭激活右侧优先',
      /onContextMenu=\{\(e\) => openTabMenu\(e, tab\.id\)\}/.test(read('src/components/ResultTabs.tsx')) &&
      /关闭其它/.test(read('src/components/ResultTabs.tsx')) &&
      /关闭右侧所有/.test(read('src/components/ResultTabs.tsx')) &&
      /关闭左侧所有/.test(read('src/components/ResultTabs.tsx')) &&
      /关闭所有/.test(read('src/components/ResultTabs.tsx')) &&
      /closeResultTabs: \(ids: string\[\]\) => void/.test(read('src/store.ts')) &&
      /slice\(idx \+ 1\)\.find\(\(t\) => !drop\.has\(t\.id\)\)/.test(read('src/store.ts')))
    ok('面板布局：拖拽条/四区提示样式齐全（含主题变量）',
      /\.dock-dragbar/.test(read('src/styles.css')) &&
      /\.dock-zone-left/.test(read('src/styles.css')) &&
      /\.dock-zone\.active/.test(read('src/styles.css')) &&
      /var\(--accent-soft\)/.test(read('src/styles.css')))

    // ---- 30. 工作区标签化（连接后右侧标签，每个标签含 AI + 结果面板） ----
    const wt = read('src/components/WorkspaceTabs.tsx')
    const storeNow = read('src/store.ts')
    const cssNow = read('src/styles.css')
    ok('工作区标签：App 用 WorkspaceTabs 包裹 PaneDock，侧栏仍独立',
      /<WorkspaceTabs>[\s\S]*?<PaneDock[\s\S]*?\/>\s*<\/WorkspaceTabs>/.test(appNow) &&
      /<WorkspaceTabs/.test(appNow) && /pane-sidebar/.test(appNow))
    ok('工作区标签：仅在已连接时显示，图标 + 标题 + 关闭 × + 新增 +',
      /if \(!activeConn\) return <>{children}<\/>/.test(wt) &&
      /workspace-tab-title/.test(wt) && /workspace-tab-close/.test(wt) &&
      /workspace-tab-add/.test(wt) && /aria-label=\{t\('新增标签'\)/.test(wt) &&
      /双击重命名/.test(wt))
    ok('工作区标签：新增/删除/切换/重命名动作齐全且运行期锁切换',
      /addWorkspaceTab\(\)/.test(storeNow) && /removeWorkspaceTab\(id\)/.test(storeNow) &&
      /selectWorkspaceTab\(id\)/.test(storeNow) && /renameWorkspaceTab\(id, title\)/.test(storeNow) &&
      /s\.aiRunning \|\| s\.runningSql/.test(storeNow) &&
      /aiRunning \|\| s\.runningSql/.test(wt))
    ok('工作区标签：每标签独立快照（AI 步骤/回答/结果/分页/行编辑），按连接持久化',
      /interface WorkspaceSnapshot/.test(storeNow) &&
      /aiSteps: s\.aiSteps/.test(storeNow) && /result: s\.result/.test(storeNow) &&
      /editable: s\.editable/.test(storeNow) && /snapshotWorkspace\(s\)/.test(storeNow) &&
      /applyWorkspaceSnapshot\(snap\)/.test(storeNow) &&
      /cylinx:workspace:\$\{connId\}/.test(storeNow) &&
      /initWorkspace\(set, get\)/.test(storeNow))
    ok('工作区标签：切换时按标签保留输入草稿，标签栏样式含圆角标签与新增按钮',
      /key=\{activeId\}/.test(wt) &&
      /promptDrafts/.test(read('src/components/AiPanel.tsx')) &&
      /\.workspace-tabstrip/.test(cssNow) && /\.workspace-tab\.active/.test(cssNow) &&
      /\.workspace-tab-close/.test(cssNow) && /\.workspace-tab-add/.test(cssNow) &&
      /\.workspace-tabs-body/.test(cssNow))
    ok('结果表头注释：只取连接级 schemaDetail，不随左侧选中表 tableInfo 变化',
      !/useStore\(\(s\) => s\.tableInfo\)/.test(read('src/components/ResultGrid.tsx')) &&
      /for \(const t of schemaDetail\)/.test(read('src/components/ResultGrid.tsx')) &&
      /commentMap\.get\(c\)/.test(read('src/components/ResultGrid.tsx')))
  }

  // ---- 31. 查询结果导出 Excel ----
  {
    ok('导出 Excel：值规范化（null→空/Date→ISO/BigInt→字符串/对象→JSON/Buffer→base64）',
      normalizeCell(null) === '' && normalizeCell(undefined) === '' &&
      normalizeCell(42) === 42 && normalizeCell(true) === true && normalizeCell('x') === 'x' &&
      normalizeCell(new Date('2024-01-02T03:04:05.000Z')) === '2024-01-02T03:04:05.000Z' &&
      normalizeCell(BigInt('9007199254740993')) === '9007199254740993' &&
      normalizeCell({ a: 1 }) === '{"a":1}' &&
      normalizeCell(Buffer.from('hi')) === Buffer.from('hi').toString('base64'))
    ok('导出 Excel：按列顺序投影，缺失列留空',
      JSON.stringify(projectRow({ b: 2, a: 1 }, ['a', 'b', 'c'])) === '[1,2,""]' &&
      JSON.stringify(projectRow({}, ['x'])) === '[""]')
    ok('导出 Excel：工作表名去非法字符并限长 31',
      sheetName('a/b:c') === 'a_b_c' && sheetName('') === '查询结果' &&
      sheetName('x'.repeat(50)).length === 31)
    ok('导出 Excel：默认文件名形如 查询结果_YYYYMMDD_HHmmss.xlsx',
      /^查询结果_\d{8}_\d{6}\.xlsx$/.test(excelFilename(new Date(2024, 0, 2, 3, 4, 5))))
    // 真实生成一个含中文/数值/日期的最小工作簿，验证是合法 xlsx（PK zip 头）
    const buf = buildExcelBuffer(['名称', '数量'], [{ 名称: '苹果', 数量: 3 }], '结果')
    ok('导出 Excel：生成合法 xlsx 工作簿（含表头与数据，非零字节）',
      Buffer.isBuffer(buf) && buf.length > 100 &&
      buf[0] === 0x50 && buf[1] === 0x4b)
    const read = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf-8')
    const ipcNow = read('electron/ipc.ts')
    const preloadNow = read('electron/preload.ts')
    const apiNow = read('src/api.ts')
    const rgNow = read('src/components/ResultGrid.tsx')
    ok('导出 Excel：主进程 IPC 注册 app:exportExcel 并写文件',
      /'app:exportExcel'/.test(ipcNow) && /buildExcelBuffer\(columns, rows\)/.test(ipcNow) &&
      /showSaveDialog/.test(ipcNow) && /fs\.writeFile\(result\.filePath, buffer\)/.test(ipcNow))
    ok('导出 Excel：preload/api 暴露 exportExcel，结果区分页栏有导出按钮',
      /exportExcel:/.test(preloadNow) && /ipcRenderer\.invoke\('app:exportExcel'/.test(preloadNow) &&
      /exportExcel:/.test(apiNow) && /pager-export-btn/.test(rgNow) &&
      /api\.app\.exportExcel\(columns, data\)/.test(rgNow))

    // 分隔条拖动：回调放 ref + 不列入 effect 依赖，避免父组件重渲染重建监听、lastSize 重置导致松手弹回
    const splitterNow = read('src/components/Splitter.tsx')
    ok('分隔条：拖动回调走 ref 且不在 effect 依赖，lastSize 用 ref 保存（松手不弹回）',
      /onResizeRef\.current\s*=\s*onResize/.test(splitterNow) &&
      /onCommitRef\.current\s*=\s*onCommit/.test(splitterNow) &&
      /onResizeRef\.current\(lastSize\.current\)/.test(splitterNow) &&
      /onCommitRef\.current\?\.\(lastSize\.current\)/.test(splitterNow) &&
      !/\}, \[dragging, axis, getPos, min, max, onResize, onCommit, growOn\]/.test(splitterNow))
    ok('分隔条：App commit 接收松手最终尺寸写入 localStorage（不读旧闭包）',
      /const commit = \(sidebar\?: number\)/.test(read('src/App.tsx')) &&
      /typeof sidebar === 'number'/.test(read('src/App.tsx')))

    // 表头排序接线：全链路透传 sort，store 有 setSort，表头有菜单四项
    const storeNow = read('src/store.ts')
    const apiNow2 = read('src/api.ts')
    const preloadNow2 = read('electron/preload.ts')
    const ipcNow2 = read('electron/ipc.ts')
    const dbNow = read('electron/db.ts')
    const rgNow2 = read('src/components/ResultGrid.tsx')
    const cssNow2 = read('src/styles.css')
    ok('表头排序：store 有 setSort 且 executeSql 重置 sort、goToPage 透传 sort',
      /async setSort\(sort: SortSpec \| null\)/.test(storeNow) &&
      /setSort: \(sort: SortSpec \| null\)/.test(storeNow) &&
      /queryPaged\(conn\.id, s\.resultSql, target, s\.pageSize, s\.sort, s\.filters\)/.test(storeNow) &&
      /sort: null[\s\S]{0,80}executeSql|executeSql[\s\S]{0,2600}sort: null/.test(storeNow))
    ok('表头排序：db/ipc/preload/api 全链路透传 sort 到 buildPaginatedSql',
      /buildPaginatedSql\(variant, type, offset, size, opts\.sort\)/.test(dbNow) &&
      /queryPaged\(connId, sql, page, pageSize, \{ signal: controller\.signal, sort, filters \}\)/.test(ipcNow2) &&
      /ipcRenderer\.invoke\('db:queryPaged', connId, sql, page, pageSize, sort, filters\)/.test(preloadNow2) &&
      /sort\?: SortSpec \| null/.test(apiNow2))
    ok('表头排序：⋯ 菜单含升序/降序与冻结左/右（不再有移除排序/取消冻结）',
      /col-sort-btn/.test(rgNow2) && /升序排序/.test(rgNow2) && /降序排序/.test(rgNow2) &&
      /冻结当前列（含前面所有列）/.test(rgNow2) &&
      /冻结当前列（含后面所有列）/.test(rgNow2) &&
      !/移除所有排序/.test(rgNow2) && !/col-sort-item" onClick={doUnfreeze}/.test(rgNow2) &&
      /\.col-sort-menu/.test(cssNow2) && /\.grid-toast/.test(cssNow2))
    // MySQL 死连接重试：识别 "connection is in closed state"，销毁死连接后换新连接重试
    ok('MySQL 连接失效重试：销毁死连接并仅单语句重试',
      /function isDeadConnError\(/.test(dbNow) &&
      /Can't add new command when connection is in closed state/.test(dbNow) &&
      /PROTOCOL_CONNECTION_LOST/.test(dbNow) &&
      /async function withMySqlConnection</.test(dbNow) &&
      /retries: number/.test(dbNow) &&
      /retryOnError: \(e: unknown\) => boolean/.test(dbNow) &&
      /function isClosedBeforeSendError\(/.test(dbNow) &&
      /error && isDeadConnError\(error\)/.test(dbNow) &&
      /conn\.destroy\(\)/.test(dbNow) &&
      /withMySqlConnection\(handle\.pool, signal, 3, retryOnError/.test(dbNow) &&
      /const retryOnError = readonly \? isDeadConnError : isClosedBeforeSendError/.test(dbNow) &&
      /enableKeepAlive: true/.test(dbNow) && /keepAliveInitialDelay: 10000/.test(dbNow))
    // 表头筛选（Navicat 风格）：⋯ 菜单入口 + 条件条 UI + 主进程注入 WHERE + 全链路透传
    const pagNow = read('electron/pagination.ts')
    const dbF = read('electron/db.ts')
    const apiF = read('src/api.ts')
    const preF = read('electron/preload.ts')
    const ipcF = read('electron/ipc.ts')
    const stF = read('src/store.ts')
    const rgF = read('src/components/ResultGrid.tsx')
    const i18nF = read('src/i18n.ts')
    const cssF = read('src/styles.css')
    ok('表头筛选：⋯ 菜单入口 + 条件条 UI（草稿/已生效两态）',
      /sort-ico filter/.test(rgF) && />\{t\('筛选'\)\}</.test(rgF) &&
      /FILTER_OPS: FilterOp\[\]/.test(rgF) && /openFilter = \(col\?: string\)/.test(rgF) &&
      /const \[filterOpen, setFilterOpen\]/.test(rgF) && /const \[draft, setDraft\]/.test(rgF) &&
      /className="filter-bar"/.test(rgF) && /t\('应用筛选'\)/.test(rgF) &&
      /t\('清除筛选'\)/.test(rgF) && /t\('编辑筛选'\)/.test(rgF) &&
      /\.filter-bar \{/.test(cssF) && /\.filter-row/.test(cssF))
    ok('表头筛选：主进程 buildFilterWhere/buildFilterVariants 生成 WHERE 并包装查询',
      /export function buildFilterWhere\(/.test(pagNow) &&
      /export function buildFilterVariants\(/.test(pagNow) &&
      /export function applyFilters\(/.test(pagNow) &&
      /quoteIdent\(type, rule\.column\)/.test(pagNow) &&
      /likeEscape\(/.test(pagNow) &&
      /__cylinx_flt/.test(pagNow))
    ok('表头筛选：queryPaged 依次尝试注入/包装候选并回传 filterApplied',
      /buildFilterVariants\(statements\[0\], opts\.filters, type\)/.test(dbF) &&
      /filterApplied: filterVariants\.length > 0/.test(dbF) &&
      /for \(const candidate of filterVariantsSql\)/.test(dbF) &&
      /opts\.filters/.test(dbF))
    ok('表头筛选：api/preload/ipc 透传 filters',
      /filters\?: FilterRule\[\] \| null/.test(apiF) &&
      /invoke\('db:queryPaged', connId, sql, page, pageSize, sort, filters\)/.test(preF) &&
      /filters\?: import\('\.\.\/src\/types'\)\.FilterRule\[\] \| null/.test(ipcF) &&
      /filters\?: (import\('\.\.\/src\/types'\)\.)?FilterRule\[\] \| null/.test(ipcF))
    ok('表头筛选：store 有 applyFilters/clearFilters，executeSql 重置，查询携带 filters',
      /async applyFilters\(next: FilterRule\[\]\)/.test(stF) &&
      /async clearFilters\(\)/.test(stF) &&
      /applyFilters: \(next: FilterRule\[\]\) => Promise<void>/.test(stF) &&
      /api\.db\.queryPaged\(conn\.id, t, 1, get\(\)\.pageSize, null, null\)/.test(stF) &&
      /api\.db\.queryPaged\(conn\.id, s\.resultSql, 1, s\.pageSize, effective, s\.filters\)/.test(stF) &&
      /api\.db\.queryPaged\(conn\.id, s\.resultSql, s\.page, s\.pageSize, s\.sort, s\.filters\)/.test(stF) &&
      /filters: \[\]/.test(stF) &&
      /filters: snap\.filters \?\? \[\]/.test(stF))
    ok('表头筛选：文案与样式齐全（含操作符/组合词/警告）',
      /'筛选': 'Filter'/.test(i18nF) && /'包含': 'contains'/.test(i18nF) &&
      /'是 null': 'is null'/.test(i18nF) && /'不在列表': 'not in list'/.test(i18nF) &&
      /'并且': 'and'/.test(i18nF) && /'或者': 'or'/.test(i18nF) &&
      /'应用筛选': 'Apply filter'/.test(i18nF) &&
      /\.filter-bar-head/.test(cssF) && /\.filter-icon-btn/.test(cssF) &&
      /\.pager-btn\.primary/.test(cssF))

    ok('使用列排序时：新增行旁高亮显示「取消排序」',
      /\{sort \? \(/.test(read('src/components/ResultGrid.tsx')) &&
        /sort-clear-btn/.test(read('src/components/ResultGrid.tsx')) &&
        /onClick=\{\(\) => void setSort\(null\)\}/.test(read('src/components/ResultGrid.tsx')) &&
        /\.sort-clear-btn/.test(read('src/styles.css')))
    ok('执行失败不污染右侧：不新建标签、不显示错误、不变动数据展示区',
      /openResultTab: \(sql\?: string \| null, initial\?: Partial<ResultTab> \| null\) => string/.test(read('src/store.ts')) &&
        /结果标签【延迟到成功时】才创建/.test(read('src/store.ts')) &&
        /任务失败不产生空标签/.test(read('src/store.ts')) &&
        /let tabId: string \| null = reuseTabId/.test(read('src/store.ts')) &&
        /get\(\)\.openResultTab\(get\(\)\.aiLastSql, \{/.test(read('src/store.ts')) &&
        !/prevTab/.test(read('src/store.ts')) &&
        !/resultBannerError: errMsg/.test(read('src/store.ts')) &&
        !/resultStale: true/.test(read('src/store.ts')) &&
        /result-error-banner/.test(read('src/components/ResultGrid.tsx')))
    ok('结果标签按表签名复用：同一批表反复查询只占一个标签',
      /import \{ tableSignature \} from '\.\.\/electron\/tableSignature'/.test(read('src/store.ts')) &&
        /const sig = tableSignature\(t\)/.test(read('src/store.ts')) &&
        /sig === tableSignature\(activeTab\.resultSql \?\? activeTab\.sql\)/.test(read('src/store.ts')) &&
        /!activeTab\.running/.test(read('src/store.ts')) &&
        /if \(reuseTabId\) get\(\)\.patchResultTab\(reuseTabId, \{ running: true \}\)/.test(read('src/store.ts')) &&
        /else tabId = get\(\)\.openResultTab\(t, patch\)/.test(read('src/store.ts')) &&
        /sameTables/.test(read('electron/tableSignature.ts')))
    ok('非查询类语句（无结果集）不创建结果标签、只在对话流报影响行数',
      /if \(!d\.hasResult\) \{/.test(read('src/store.ts')) &&
        /非查询类语句（CREATE\/ALTER\/DROP\/INSERT\/UPDATE\/DELETE 等）成功但没有结果集/.test(read('src/store.ts')) &&
        /这类语句不应创建\/覆盖数据展示区的标签/.test(read('src/store.ts')) &&
        // 无结果集分支里绝不出现建标签 / 写 result 镜像
        !/if \(!d\.hasResult\) \{[\s\S]{0,700}?openResultTab/.test(read('src/store.ts')) &&
        // 影响行数摘要仍保留
        /tr\('执行成功，影响行数：\{n\} · \{ms\}ms'/.test(read('src/store.ts')) &&
        // 建标签只发生在有结果集分支（else 内）
        /\} else \{\s*const page_ = d\.page \?\? 1[\s\S]{0,900}?else tabId = get\(\)\.openResultTab\(t, patch\)/.test(read('src/store.ts')))
    ok('标签改 SQL 报错 → 产生新 AI 纠错任务 → 用户确认后写回当前结果标签',
      // 触发点在 executeSql 的失败分支：只有「就地重跑标签」（带 tabId）才走纠错任务
      /const skipAi = shouldSkipAiAnalysis\(t, errMsg\)/.test(read('src/store.ts')) &&
      /if \(!skipAi && opts\.tabId\) \{\s*const started = await get\(\)\.startRerunFix\(opts\.tabId, t, errMsg\)/.test(read('src/store.ts')) &&
        // 记录被纠错的标签；普通任务发起时清空，避免误伤后续写操作
        /aiRerunTabId: string \| null/.test(read('src/store.ts')) &&
        /aiRerunTabId: tabId/.test(read('src/store.ts')) &&
        /用户新发起的任务不再属于「标签改 SQL 报错」的纠错上下文/.test(read('src/store.ts')) &&
        // 纠错任务成功时不新建结果标签
        /if \(!get\(\)\.aiRerunTabId && !data\.pendingAction && data\.data\)/.test(read('src/store.ts')) &&
        // 确认后把结果就地写回原标签，并切换过去（不新建、不动其它标签）
        /await get\(\)\.writeBackRerunResult\(rerunTabId, sql, data\.result\)/.test(read('src/store.ts')) &&
        // 回写必须同时更新标签的 sql：数据展示区编辑框以 sql 为准，只改 resultSql 会让旧语句留在框里
        /sql,\s*\n?\s*result: d,\s*resultError: null,\s*resultSql: sql,/.test(read('src/store.ts')) &&
        /setEditSql\(activeTab\?\.sql \?\? ''\)/.test(read('src/components/ResultTabs.tsx')) &&
        // Agent 必须用 propose_write 提交单条修正 SQL 作为确认门禁
        /最后必须调用 propose_write 提交这条修正 SQL/.test(read('src/store.ts')) &&
        // 界面文案与英文词条
        /AI 已给出修正 SQL，确认后写回当前结果标签/.test(read('src/components/AiPanel.tsx')) &&
        /'AI 已给出修正 SQL，确认后写回当前结果标签':/.test(read('src/i18n.ts')) &&
        // 纠错提示与要求也要有英译，避免英文界面漏中文
        /propose_write to submit this corrected SQL/.test(read('src/i18n.ts')))
    ok('结果集一键复制：复制当前结果（含表头 TSV）到剪贴板',
      /const copyResult = async \(\)/.test(read('src/components/ResultGrid.tsx')) &&
        /navigator\.clipboard\.writeText\(text\)/.test(read('src/components/ResultGrid.tsx')) &&
        /columns\.join\('\\t'\)/.test(read('src/components/ResultGrid.tsx')) &&
        /⧉ 复制/.test(read('src/components/ResultGrid.tsx')) &&
        /t\('⧉ 复制当前页'\) : t\('⧉ 复制'\)/.test(read('src/components/ResultGrid.tsx')))
    ok('全 app 按钮不可点击时一律不显示（格式化/片段/发送/运行/批量/弹窗/刷新）',
      /!disabled && value\.trim\(\) \? \(/.test(read('src/components/SqlEditor.tsx')) &&
        /!running && runIds\.length > 0 \? \(/.test(read('src/components/AiPanel.tsx')) &&
        /refreshing !== bucket\.refresh\s*\+\s*':'\s*\+\s*\(bucket\.accountId\s*\|\|\s*'-'\)\s*&&\s*\(/.test(read('src/components/AiPanel.tsx')) &&
        /\{!busy \? \(/.test(read('src/components/ModelModal.tsx')) &&
        /\{!saveBusy \? \(/.test(read('src/components/SqlPreviewModal.tsx')) &&
        /\{sql && !saving \? \(/.test(read('src/components/ExportInsertModal.tsx')))
    ok('按钮不可点击时一律不显示（刷新/新增行/上下页/转存/导出/列菜单）',
      /resultSql \? \(/.test(read('src/components/ResultGrid.tsx')) &&
        /gridEditable && !editable\?\.saving \? \(/.test(read('src/components/ResultGrid.tsx')) &&
        /canPrev \? \(/.test(read('src/components/ResultGrid.tsx')) &&
        /canNext \? \(/.test(read('src/components/ResultGrid.tsx')) &&
        /result\?\.hasResult && selected\.length > 0 \? \(/.test(read('src/components/ResultGrid.tsx')) &&
        /!exporting && rows\.length \? \(/.test(read('src/components/ResultGrid.tsx')) &&
        !/disabled=\{!canPrev\}/.test(read('src/components/ResultGrid.tsx')) &&
        !/disabled=\{exporting/.test(read('src/components/ResultGrid.tsx')))
    ok('结果表列宽：store 按标签持久化，表头/单元格应用宽度并支持拖拽与双击复位',
      /columnWidths: Record<string, number>/.test(storeNow) &&
      /setColumnWidth: \(column: string, width: number \| null\)/.test(storeNow) &&
      /columnWidths: s\.columnWidths/.test(storeNow) &&
      /savedWidths = loaded\.snapshots\[activeId\]\?\.columnWidths/.test(storeNow) &&
      /setColumnWidth\(column, width\)/.test(storeNow) &&
      /col-resizer/.test(rgNow2) && /startResize\(e, c\)/.test(rgNow2) &&
      /colStyle\(c\), \.\.\.frozenStyle\(c, true\)/.test(rgNow2) &&
      /colStyle\(c\), \.\.\.frozenStyle\(c, false/.test(rgNow2) &&
      /\.col-resizer/.test(cssNow2) && /resizing-column/.test(cssNow2))
  }

  // ===== 大模型调用缓存（命中不再调用模型） =====
  console.log('— 27. 大模型调用缓存 —')
  {
    const llm = { apiKey: 'k', baseURL: 'http://x', model: 'm' }
    const msgs: ChatMessage[] = [{ role: 'user', content: '你好' }]
    const tools: any[] = []
    const base = { namespace: 'c1', dbType: 'mysql', llm, messages: msgs, tools }
    const key1 = computeCacheKey(base)
    ok('缓存键：相同输入稳定一致且为 sha256', key1 === computeCacheKey(base) && /^[0-9a-f]{64}$/.test(key1))
    ok('缓存键：对象 key 顺序不影响结果（稳定序列化）',
      computeCacheKey({ ...base, llm: { model: 'm', baseURL: 'http://x' } }) === key1 &&
      stableStringify({ a: 1, b: { d: 2, c: 3 } }) === stableStringify({ b: { c: 3, d: 2 }, a: 1 }))
    ok('缓存键：模型 / 命名空间 / 消息变化都会改变键',
      computeCacheKey({ ...base, llm: { apiKey: 'k', baseURL: 'http://x', model: 'm2' } as any }) !== key1 &&
      computeCacheKey({ ...base, namespace: 'c2' }) !== key1 &&
      computeCacheKey({ ...base, messages: [{ role: 'user', content: '你好吗' }] }) !== key1)
    ok('缓存键：仅 apiKey 不同不改变缓存键（密钥不进哈希）',
      computeCacheKey({ ...base, llm: { apiKey: 'other', baseURL: 'http://x', model: 'm' } as any }) === key1)

    const completion = { content: '答案', tool_calls: [], reasoning: null, usage: null }
    ok('缓存条目：空响应不缓存', !isCacheableCompletion({ content: '  ', tool_calls: [] }))
    ok('缓存条目：纯工具调用也可缓存',
      isCacheableCompletion({ content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'list_tables', arguments: '{}' } }] }))
    const entry = createCacheEntry(key1, base, completion, Date.now())
    ok('缓存条目：正常响应生成条目并记录大小与消息数',
      !!entry && entry.bytes === completionSize(completion) && entry.messageCount === 1)
    ok('缓存条目：超大响应不缓存', createCacheEntry(key1, base, { content: 'x'.repeat(200 * 1024), tool_calls: [] }, 1000) === null)

    const cache = new LlmCache()
    cache.putEntry(entry!)
    const hit = cache.getEntry(key1, 2000)
    ok('缓存读取：命中返回响应并累计 hits', hit?.completion.content === '答案' && hit.hits === 1 && cache.hits === 1)
    cache.recordHistory({ key: key1, namespace: 'c1', model: 'm', dbType: 'mysql', messageCount: 1, hit: true, at: 2000 })
    ok('执行历史：记录命中/未命中', cache.history.length === 1 && cache.history[0].hit === true)
    ok('执行历史：超过上限只保留最近 N 条',
      trimHistory(Array.from({ length: CACHE_MAX_HISTORY + 10 }, (_, i) => ({ at: i } as any)), CACHE_MAX_HISTORY).length === CACHE_MAX_HISTORY)

    const restored = LlmCache.deserialize(cache.serialize())
    ok('缓存持久化：serialize/deserialize 往返保留条目与历史',
      restored?.getEntry(key1, 3000)?.completion.content === '答案' && restored!.history.length === 1)
    ok('缓存持久化：版本不一致时整体丢弃',
      LlmCache.deserialize(JSON.stringify({ version: CACHE_PROMPT_VERSION + 1, entries: [], history: [] })) === null)

    const small = new LlmCache()
    small.putEntry({ ...entry!, key: 'old', createdAt: 0, lastHitAt: 0 })
    small.putEntry({ ...entry!, key: 'new', createdAt: Date.now(), lastHitAt: Date.now() })
    ok('缓存淘汰：过期条目被清理', small.getEntry('old', Date.now()) === undefined && small.getEntry('new', Date.now()) !== undefined)
    const many = new LlmCache()
    for (let i = 0; i < CACHE_MAX_ENTRIES + 5; i++) {
      many.putEntry({ ...entry!, key: `k${i}`, createdAt: Date.now(), lastHitAt: i })
    }
    ok('缓存淘汰：超过条目上限按 LRU 淘汰', many.size === CACHE_MAX_ENTRIES && many.getEntry('k0', Date.now()) === undefined)

    setSharedLlmCache(new LlmCache())
    let calls = 0
    const mockClient = async () => {
      calls += 1
      return completion
    }
    const r1 = await completeWithCache({ namespace: 'c1', dbType: 'mysql', llm, messages: msgs, tools, llmClient: mockClient })
    const r2 = await completeWithCache({ namespace: 'c1', dbType: 'mysql', llm, messages: msgs, tools, llmClient: mockClient })
    ok('缓存接入：首次未命中、二次命中且不再调用模型',
      r1.fromCache === false && r2.fromCache === true && calls === 1 && r2.completion.content === '答案')
    ok('缓存接入：命中不重复计入 token 用量', r2.completion.usage === null)

    const beforeClear = cache.getEntry(key1, 4000)
    cache.clearNamespace('c1')
    ok('缓存清空：按命名空间清空条目与执行历史',
      beforeClear !== undefined &&
        cache.getEntry(key1, 5000) === undefined &&
        cache.history.length === 0 &&
        cache.size === 0)

    const rd = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf-8')
    const aiAgentSrc = rd('electron/aiAgent.ts')
    const ipcSrc = rd('electron/ipc.ts')
    const mainSrc = rd('electron/main.ts')
    const storeSrc = rd('src/store.ts')
    const aiPanelSrc = rd('src/components/AiPanel.tsx')
    const tabsSrc = rd('src/components/WorkspaceTabs.tsx')
    const preloadSrc = rd('electron/preload.ts')
    const apiSrc = rd('src/api.ts')
    ok('缓存接线：发给模型完整历史 + 缓存键用最近窗口（区分上下文）',
      /messages: history,/.test(aiAgentSrc) &&
      /cacheMessages: history\.slice\(Math\.max\(taskStartIndex - CACHE_CONTEXT_MESSAGES, 0\)\)/.test(aiAgentSrc) &&
      /CACHE_CONTEXT_MESSAGES = 8/.test(aiAgentSrc) &&
      /cacheSource = params\.cacheMessages \?\? params\.messages/.test(aiAgentSrc) &&
      /缓存命中，跳过模型调用/.test(aiAgentSrc))
    ok('缓存接线：ipc 以连接 id 作为缓存命名空间（run + 续写各一处）',
      (ipcSrc.match(/cacheNamespace: connId/g) || []).length >= 2)
    ok('非查询写操作：与结果集表无交集则保留，有交集则重查刷新到最新数据',
      /shouldReplaceResultOnWrite/.test(storeSrc) &&
        /extractReferencedTables/.test(storeSrc) &&
        /canRefresh = replace && !!get\(\)\.resultSql/.test(storeSrc) &&
        /if \(canRefresh\) await get\(\)\.refreshResult\(\)/.test(storeSrc))
    ok('续写工具循环：确认后模型又提议写操作时挂起等待再次确认',
      /db\?: DbAdapter/.test(aiAgentSrc) &&
        /for \(let round = 0; round < MAX_STEPS; round\+\+\)/.test(aiAgentSrc) &&
        /result\.pending/.test(aiAgentSrc) &&
        /pendingAction: followUp\.pendingAction/.test(ipcSrc) &&
        /aiPending: data\.pendingAction \?\? null/.test(storeSrc))
    ok('缓存接线：main 启动时加载缓存并在退出前落盘',
      /initLlmCache\(\)/.test(mainSrc) && /flushSave\(\)/.test(mainSrc))
    ok('缓存清空：清空对话时清掉该连接的模型缓存（store/ipc/preload/api）',
      /api\.ai\.clearCache\(conn\.id\)/.test(storeSrc) &&
        /ai:clearCache/.test(ipcSrc) &&
        /clearCache/.test(preloadSrc) &&
        /clearCache/.test(apiSrc))
    ok('缓存接线：结果包含 cacheHits / totalCalls 且前端展示命中率',
      /cacheHits/.test(rd('src/types.ts')) &&
        /totalCalls/.test(rd('src/types.ts')) &&
        /aiCacheHits/.test(storeSrc) &&
        /aiTotalCalls/.test(storeSrc) &&
        /t\('缓存命中 \{n\}%', \{ n: cacheHitPct\(cacheHits, totalCalls\) \}\)/.test(aiPanelSrc))
  }

  // ===== 模型默认参数知识库（按模型类型/版本推断窗口与最大输出） =====
  console.log('— 模型默认参数：按类型/版本自动填默认值 —')
  {
    // 各厂商/版本的默认值
    ok('模型默认值：OpenAI 各代区分（gpt-4o 128K / gpt-5 400K / gpt-6 1.05M / o3 200K）',
      inferModelDefaults('gpt-4o-mini').contextWindow === 128000 &&
        inferModelDefaults('gpt-5').contextWindow === 400000 &&
        inferModelDefaults('gpt-6-astra').contextWindow === 1050000 &&
        inferModelDefaults('o3-mini').contextWindow === 200000)
    ok('模型默认值：DeepSeek 现役 1M/384K、旧别名 128K',
      inferModelDefaults('deepseek-flash').contextWindow === 1000000 &&
        inferModelDefaults('deepseek-flash').maxOutput === 384000 &&
        inferModelDefaults('deepseek-chat').contextWindow === 128000)
    ok('模型默认值：Claude 4.5/4.6 分界（分隔符 . 与 - 通用）',
      inferModelDefaults('claude-sonnet-4-5').contextWindow === 200000 &&
        inferModelDefaults('claude-sonnet-4-6').contextWindow === 1000000 &&
        inferModelDefaults('claude-sonnet-4.6').contextWindow === 1000000)
    ok('模型默认值：Gemini 1M、Qwen3.x 1M、Kimi K2 256K、GLM-5.2 1M',
      inferModelDefaults('gemini-2.5-pro').contextWindow === 1048576 &&
        inferModelDefaults('qwen-plus').contextWindow === 1000000 &&
        inferModelDefaults('kimi-k2.6').contextWindow === 262144 &&
        inferModelDefaults('glm-5.2').contextWindow === 1000000)
    ok('模型默认值：未知模型按 Base URL 厂商兜底，再退回全局默认',
      inferModelDefaults('unknown', 'https://api.deepseek.com').contextWindow === 1000000 &&
        inferModelDefaults('unknown', 'https://example.com').contextWindow === 128000)
    ok('模型默认值：推理模型识别（o 系列 / GPT-5+ / R1 / QwQ）',
      isReasoningModel('o3-mini') && isReasoningModel('gpt-5') &&
        isReasoningModel('deepseek-reasoner') && isReasoningModel('qwq-plus') &&
        !isReasoningModel('gpt-4o-mini') && !isReasoningModel('deepseek-chat'))
    ok('模型默认值：vendorOf 能识别主流厂商',
      vendorOf('https://api.openai.com/v1') === 'openai' &&
        vendorOf('https://api.deepseek.com') === 'deepseek' &&
        vendorOf('https://generativelanguage.googleapis.com') === 'google')

    // 前后端接线（静态断言）
    const rd = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf-8')
    const modalSrc = rd('src/components/ModelModal.tsx')
    const llmSrc = rd('electron/llm.ts')
    const cfgSrc = rd('electron/configStore.ts')
    const storeSrc2 = rd('src/store.ts')
    const typesSrc2 = rd('src/types.ts')
    ok('模型默认值：ModelConfig/AiConfig 含 maxOutput，ModelModal 有「最大输出 token 数」字段',
      /maxOutput\?: number/.test(typesSrc2) &&
        /最大输出 token 数/.test(modalSrc) &&
        /maxOutput: Math\.floor\(outputNum\)/.test(modalSrc))
    ok('模型默认值：ModelModal 改模型名/Base URL 自动填默认值',
      /inferModelDefaults/.test(modalSrc) && /autoFillDefaults/.test(modalSrc))
    ok('模型默认值：configStore 读旧配置按模型补齐 maxOutput',
      /inferModelDefaults/.test(cfgSrc) &&
        /maxOutput:\s*\n?\s*typeof m\.maxOutput/.test(cfgSrc))
    ok('模型默认值：llm.ts 按推理模型选择 max_tokens / max_completion_tokens',
      /max_completion_tokens/.test(llmSrc) &&
        /max_tokens/.test(llmSrc) &&
        /isReasoningModel\(opts\.model\)/.test(llmSrc))
    ok('模型默认值：store 把 maxOutput 透传进 AiConfig',
      /maxOutput: m\?\.maxOutput/.test(storeSrc2))
  }

  // ===== 免费模型在线清单（Kilo 免密公共网关） =====
  console.log('— 免费模型：在线清单拉取与导入 —')
  {
    const sample = {
      data: [
        { id: 'a/b:free', name: 'Model B', isFree: true, context_length: 1048576, top_provider: { max_completion_tokens: 262144 }, architecture: { input_modalities: ['text', 'image'] } },
        { id: 'c/d', name: 'Paid', isFree: false, context_length: 128000 },
        { id: 'e/f:free', isFree: true, contextWindow: 256000 },
        { id: 'a/b:free', name: 'Dup', isFree: true, context_length: 999 },
        { id: '', isFree: true }
      ]
    }
    const rows = parseFreeModelListing(sample)
    ok('免费模型：仅保留 isFree 且去重、容错异常结构',
      rows.length === 2 && rows[0].id === 'a/b:free' && rows[1].id === 'e/f:free')
    ok('免费模型：窗口/输出从清单字段解析并钳制',
      rows[0].contextWindow === 1048576 && rows[0].maxOutput === 262144 &&
        rows[1].contextWindow === 256000 && rows[1].maxOutput < rows[1].contextWindow)
    ok('免费模型：名称与视觉标记解析',
      rows[0].name === 'Model B' && rows[0].vision === true &&
        rows[1].name === 'f' && rows[1].vision === false)
    ok('免费模型：网关归属请求头已标注来源（不伪装其它编辑器）',
      KILO_HEADERS['x-title'] === 'Cylinx' && /kilo\.ai/.test(KILO_HEADERS['http-referer']))
    ok('免费模型：空清单/异常响应返回空数组',
      parseFreeModelListing(null).length === 0 && parseFreeModelListing({ data: 'x' }).length === 0)

    const rd = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf-8')
    const ipcSrc2 = rd('electron/ipc.ts')
    const preSrc2 = rd('electron/preload.ts')
    const apiSrc2 = rd('src/api.ts')
    const storeSrc3 = rd('src/store.ts')
    const aiPanelSrc2 = rd('src/components/AiPanel.tsx')
    ok('渠道模型：自动导入与目录刷新接线',
      /app:autoImportChannels/.test(ipcSrc2) && /autoImportChannels/.test(preSrc2) &&
        /autoImportChannels/.test(apiSrc2) && /autoImportChannels/.test(storeSrc3) &&
        /ai:refreshFreeModels/.test(ipcSrc2) && /ai:refreshWorkbuddyAccount/.test(ipcSrc2))
    ok('渠道模型：下拉按目录分组、带图标刷新按钮与展开/收起，且已移除独立面板入口',
      /dd-group-title/.test(aiPanelSrc2) && /dd-refresh/.test(aiPanelSrc2) &&
        /refreshChannel/.test(aiPanelSrc2) && /toggleGroup/.test(aiPanelSrc2) &&
        /dd-caret/.test(aiPanelSrc2) && /expandedGroups/.test(aiPanelSrc2) &&
        /knownGroups/.test(aiPanelSrc2) && /dd-empty-group/.test(aiPanelSrc2) &&
        /model-badge/.test(aiPanelSrc2) &&
        !/获取免费模型/.test(aiPanelSrc2) && !/setShowFreeModelsModal/.test(aiPanelSrc2) &&
        !/WorkBuddy 模型<\//.test(aiPanelSrc2))
  }

  // ===== 渠道模型合并纯逻辑（新增/去重/整组重建） =====
  console.log('— 渠道模型合并逻辑 —')
  {
    const { mergeChannelModels, rebuildGroupModels } = require('./modelMerge')
    const base = [
      { id: 'a1', name: '旧自定义', apiKey: 'k', baseURL: 'https://api.x.com/v1', model: 'm0' },
      { id: 'a2', name: '旧免费', apiKey: '', baseURL: FREE_MODEL_BASE_URL, model: 'old-free' }
    ]
    const entries = [
      { id: 'f1', name: 'F1', contextWindow: 256000, maxOutput: 32000 },
      { id: 'old-free', name: 'OldFree', contextWindow: 128000, maxOutput: 16384 }
    ]
    const merged = mergeChannelModels(base as any, entries as any, {
      group: FREE_MODEL_GROUP, baseURL: FREE_MODEL_BASE_URL, apiKey: ''
    })
    ok('合并：新增缺失项、跳过已存在 model、给旧同 baseURL 条目补 group',
      merged.added === 1 && merged.grouped === 1 &&
        merged.models.find((m: any) => m.model === 'old-free')?.group === FREE_MODEL_GROUP &&
        merged.models.some((m: any) => m.model === 'f1'))
    ok('合并：不改动已存在条目的名称与窗口',
      merged.models.find((m: any) => m.model === 'old-free')?.name === '旧免费')
    // 旧配置里 WorkBuddy 组名停留在早期命名（无 channelKey），应被归位成当前账号目录，而不是新旧并存
    const legacy = [
      { id: 'w1', name: 'A', apiKey: 't', baseURL: WORKBUDDY_CN_BASE_URL, model: 'a', group: 'WorkBuddy' },
      { id: 'f1', name: 'F', apiKey: '', baseURL: FREE_MODEL_BASE_URL, model: 'f', group: 'Our Free Model' }
    ]
    const fixed = mergeChannelModels(legacy as any,
      [{ id: 'a2', name: 'A2', contextWindow: 1, maxOutput: 1 }] as any,
      { group: 'WorkBuddy（账号：X）', baseURL: WORKBUDDY_CN_BASE_URL, apiKey: 't', channelKey: 'wb:k1' })
    ok('合并：旧命名目录归位到当前账号目录（不留旧目录）',
      fixed.grouped === 1 &&
        !fixed.models.some((m: any) => m.group === 'WorkBuddy') &&
        fixed.models.some((m: any) => m.group === 'WorkBuddy（账号：X）' && m.channelKey === 'wb:k1'))
    const legacyRebuild = rebuildGroupModels(legacy as any,
      [{ id: 'a2', name: 'A2', contextWindow: 1, maxOutput: 1 }] as any,
      { group: 'WorkBuddy（账号：X）', baseURL: WORKBUDDY_CN_BASE_URL, apiKey: 't', channelKey: 'wb:k1', activeModelId: 'w1' })
    ok('重建：旧命名目录同样被替换（不残留 WorkBuddy）',
      legacyRebuild.added === 1 && !legacyRebuild.models.some((m: any) => m.group === 'WorkBuddy') &&
        legacyRebuild.models.some((m: any) => m.group === 'WorkBuddy（账号：X）'))

    const rebuilt = rebuildGroupModels(
      merged.models as any,
      [{ id: 'f1', name: 'F1-new', contextWindow: 1, maxOutput: 1 }, { id: 'f2', name: 'F2', contextWindow: 2, maxOutput: 2 }] as any,
      { group: FREE_MODEL_GROUP, baseURL: FREE_MODEL_BASE_URL, apiKey: '', activeModelId: 'a1' }
    )
    ok('重建：整组替换为该目录最新清单，其它目录不受影响',
      rebuilt.added === 2 &&
        !rebuilt.models.some((m: any) => m.group === FREE_MODEL_GROUP && m.model === 'old-free') &&
        rebuilt.models.some((m: any) => m.model === 'f2') &&
        rebuilt.models.some((m: any) => m.id === 'a1'),
      )
    const rebuiltActive = rebuildGroupModels(
      [{ id: 'w1', name: 'W', apiKey: 't', baseURL: WORKBUDDY_CN_BASE_URL, model: 'glm', group: 'WorkBuddy' }] as any,
      [{ id: 'glm', name: 'GLM', contextWindow: 1, maxOutput: 1 }] as any,
      { group: 'WorkBuddy', baseURL: WORKBUDDY_CN_BASE_URL, apiKey: 't', activeModelId: 'w1' }
    )
    ok('重建：激活项被替换后按同名 model 恢复 activeId',
      rebuiltActive.activeId !== '' && rebuiltActive.models.some((m: any) => m.id === rebuiltActive.activeId && m.model === 'glm'))
    const withWb = [
      { id: 'w1', name: 'A', apiKey: 't', baseURL: WORKBUDDY_CN_BASE_URL, model: 'a', group: 'WorkBuddy（账号：X）', channelKey: 'wb:k1' },
      { id: 'w2', name: 'B', apiKey: 't', baseURL: WORKBUDDY_CN_BASE_URL, model: 'b', group: 'WorkBuddy（账号：X）', channelKey: 'wb:k1' },
      { id: 'f1', name: 'F', apiKey: '', baseURL: FREE_MODEL_BASE_URL, model: 'f', group: 'Our Free Model', channelKey: 'free' }
    ]
    const emptyRebuild = rebuildGroupModels(withWb as any, [] as any,
      { group: 'WorkBuddy（账号：X）', baseURL: WORKBUDDY_CN_BASE_URL, apiKey: 't', channelKey: 'wb:k1', activeModelId: 'w1' })
    ok('重建：远程清单为空时保留原有模型，不清空（防上游抖动误删）',
      emptyRebuild.added === 0 && emptyRebuild.models.length === withWb.length &&
        emptyRebuild.models.some((m: any) => m.model === 'b'))
    const keyed = rebuildGroupModels(withWb as any, [{ id: 'a2', name: 'A2', contextWindow: 1, maxOutput: 1 }] as any,
      { group: 'WorkBuddy（账号：Y）', baseURL: WORKBUDDY_CN_BASE_URL, apiKey: 't', channelKey: 'wb:k1', activeModelId: 'w1' })
    ok('重建：按 channelKey 归组（组名漂移也能准确替换旧条目）',
      keyed.added === 1 && !keyed.models.some((m: any) => m.channelKey === 'wb:k1' && m.model === 'b') &&
        keyed.models.some((m: any) => m.group === 'WorkBuddy（账号：Y）') &&
        keyed.models.some((m: any) => m.channelKey === 'free'))
    ok('分组名：单账号 WorkBuddy，多账号带昵称后缀',
      workbuddyGroupName('151****7131', false) === 'WorkBuddy' &&
        workbuddyGroupName('151****7131', true) === 'WorkBuddy（151***7131）' &&
        workbuddyGroupName('13800138000', true) === 'WorkBuddy（138***8000）' &&
        workbuddyGroupName('', true) === 'WorkBuddy（未知）')
  }

  // ===== WorkBuddy 在线模型（自动发现凭据 + /v3/config） =====
  console.log('— WorkBuddy：凭据发现与模型清单 —')
  {
    const sample = {
      code: 0,
      data: {
        models: [
          { id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1000000, maxOutputTokens: 64000, credits: 'x0.69', supportsToolCall: true, supportsImages: false },
          { id: 'hy4flash-free', name: 'Hy4 flash', maxInputTokens: 960000, maxOutputTokens: 64000, credits: 'x0.00' },
          { id: 'bad', maxInputTokens: 0, maxOutputTokens: 0 },
          { id: 'disabled-one', disabled: true, maxInputTokens: 100, maxOutputTokens: 100 }
        ],
        agents: [{ id: 'cli', models: ['glm-5.3', 'hy4flash-free'] }]
      }
    }
    const rows = parseWorkbuddyCatalog(sample)
    ok('WorkBuddy：按 cli 名单优先排序并丢弃非法条目',
      rows.length === 2 && rows[0].id === 'glm-5.3' && rows[1].id === 'hy4flash-free')
    ok('WorkBuddy：窗口/输出/积分解析正确',
      rows[0].contextWindow === 1000000 && rows[0].maxOutput === 64000 && rows[0].credits === 'x0.69')
    ok('WorkBuddy：缺失 cli 名单时仍返回全部可用模型',
      parseWorkbuddyCatalog({ code: 0, data: { models: sample.data.models } }).length === 2)
    ok('WorkBuddy：只导入官方 cli 名单（与客户端显示一致，不夹带名单外旧模型）',
      (() => {
        const env = { code: 0, data: {
          models: [
            { id: 'a', name: 'A', maxInputTokens: 1, maxOutputTokens: 1 },
            { id: 'b', name: 'B', maxInputTokens: 1, maxOutputTokens: 1 },
            { id: 'c-old', name: 'C老模型', maxInputTokens: 1, maxOutputTokens: 1 }
          ],
          agents: [{ id: 'cli', models: ['a', 'b'] }]
        } }
        const ids = parseWorkbuddyCatalog(env).map((m) => m.id)
        return ids.length === 2 && ids.includes('a') && ids.includes('b') && !ids.includes('c-old')
      })())
    ok('WorkBuddy：域名到上游 base 映射',
      chatBaseOf('www.workbuddy.cn') === 'https://www.workbuddy.cn/v2' &&
        chatBaseOf('copilot.tencent.com') === 'https://www.workbuddy.cn/v2' &&
        chatBaseOf('www.workbuddy.ai') === 'https://www.workbuddy.ai/v2')
    ok('WorkBuddy：配置/刷新接口用不带 /v2 的 origin（否则 /v3/config 变 /v2/v3/config 报 404）',
      originOf('www.workbuddy.cn') === 'https://www.workbuddy.cn' &&
        originOf('copilot.tencent.com') === 'https://www.workbuddy.cn' &&
        originOf('codebuddy.ai') === 'https://www.codebuddy.ai' &&
        !originOf('www.workbuddy.cn').endsWith('/v2'))
    // 状态标签：限时免费 / 夜间折扣 / 订阅优先，按当前时间与优先级过滤
    const badgeSample = {
      models: [
        { id: 'm-free', name: 'F', maxInputTokens: 1000, maxOutputTokens: 100 },
        { id: 'm-night', name: 'N', maxInputTokens: 1000, maxOutputTokens: 100 },
        { id: 'm-tier', name: 'T', maxInputTokens: 1000, maxOutputTokens: 100 }
      ],
      modelPromotions: [
        { enabled: true, priority: 200, badge: { label: '限时免费' }, hover: { textZh: '活动期内免费' },
          modelIds: ['m-free'], schedule: { validFrom: '2026-11-16T00:00:00+08:00', validUntil: '2026-12-01T00:00:00+08:00' } },
        { enabled: true, priority: 100, badge: { label: '夜间折扣' }, modelIds: ['m-night'],
          schedule: { daily: [{ start: '23:00', end: '7:50' }], timezone: 'Asia/Shanghai' } },
        { enabled: false, badge: { label: '已停用' }, modelIds: ['m-night'] }
      ],
      modelTiers: [
        { enabled: true, priority: 20, badge: { label: '订阅优先' }, modelIds: ['m-tier'] }
      ]
    }
    const atActive = parseWorkbuddyCatalog({ data: badgeSample }, Date.parse('2026-11-19T12:00:00+08:00'))
    ok('WorkBuddy：模型带状态标签（限时免费/订阅优先）',
      atActive.find((m) => m.id === 'm-free')?.badges[0]?.label === '限时免费' &&
        atActive.find((m) => m.id === 'm-tier')?.badges[0]?.label === '订阅优先')
    ok('WorkBuddy：状态标签按时间过滤（非活动时段不显示）',
      (parseWorkbuddyCatalog({ data: badgeSample }, Date.parse('2026-11-19T12:00:00+08:00')).find((m) => m.id === 'm-night')?.badges.length || 0) === 0 &&
        (parseWorkbuddyCatalog({ data: badgeSample }, Date.parse('2026-11-19T23:30:00+08:00')).find((m) => m.id === 'm-night')?.badges[0]?.label === '夜间折扣'))
    ok('WorkBuddy：过期活动与停用活动都不显示',
      (parseWorkbuddyCatalog({
        data: {
          ...badgeSample,
          modelPromotions: [
            { enabled: true, badge: { label: '已结束' }, modelIds: ['m-free'], schedule: { validFrom: '2026-10-01T00:00:00+08:00', validUntil: '2026-10-08T00:00:00+08:00' } }
          ]
        }
      }, Date.parse('2026-11-19T12:00:00+08:00')).find((m) => m.id === 'm-free')?.badges.length || 0) === 0)
    ok('WorkBuddy：标签有悬停说明文案',
      collectBadges({ modelPromotions: [{ enabled: true, priority: 1, badge: { label: 'X' }, hover: { textZh: '说明' }, modelIds: ['a'] }] }, Date.parse('2026-11-19T12:00:00+08:00')).get('a')?.[0]?.hint === '说明')

    ok('WorkBuddy：凭据发现返回数组且能识别过期',
      Array.isArray(await discoverCredentials()) &&
        (await discoverCredentials()).every((c) => typeof c.accessToken === 'string') &&
        isExpired({ expiresAt: 1 } as any) === true)

    // 回归：DSH vault 里多账号必须全部被发现。
    // vault 文件名是 accountId（不含 workbuddy-desktop 前缀），旧白名单会把它整目录漏掉，
    // 表现为「本机登录多个 WorkBuddy 账号，Cylinx 只显示一个」。
    {
      const prevHome = process.env.DSH_HOME
      const tmp = mkdtempSync(path.join(os.tmpdir(), 'cylinx-vault-'))
      const regionDir = path.join(tmp, 'workbuddy-vault', 'cn')
      mkdirSync(regionDir, { recursive: true })
      const mkDoc = (accountId: string, uin: string) => JSON.stringify({
        version: 1,
        accountId,
        auth: { accessToken: `tok-${accountId}`, refreshToken: '', expiresAt: 0, domain: 'www.workbuddy.cn' },
        account: { uid: `uid-${accountId}`, nickname: `n-${uin}`, uin }
      })
      writeFileSync(path.join(regionDir, 'aaa.json'), mkDoc('aaa', '900000000001'))
      writeFileSync(path.join(regionDir, 'bbb.json'), mkDoc('bbb', '900000000002'))
      process.env.DSH_HOME = tmp
      try {
        const creds = await discoverCredentials()
        const fromVault = creds.filter((c) => c.source.includes(`${path.sep}workbuddy-vault${path.sep}`))
        const ids = new Set(creds.map((c) => c.accountId))
        ok('WorkBuddy：vault 多账号全部发现（不被文件名白名单漏掉）',
          fromVault.length === 2 && creds.length >= 2 && ids.size === creds.length)
      } finally {
        if (prevHome === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = prevHome
        rmSync(tmp, { recursive: true, force: true })
      }
    }

    // 回归：同一账号存在多份副本时，必须取「还有效」的那份。
    // 本机真实场景：vault 里的有效副本没有 lastRefreshTime，被 9 月的过期备份顶掉，
    // 结果该账号在 Cylinx 里整个消失（表现为多账号只显示一个）。
    {
      const prevAuth = process.env.WORKBUDDY_AUTH_FILE
      const dir = mkdtempSync(path.join(os.tmpdir(), 'cylinx-auth-'))
      const nowSec = Math.floor(Date.now() / 1000)
      writeFileSync(path.join(dir, 'workbuddy-desktop.old.info'), JSON.stringify({
        auth: { accessToken: 'tok-expired', refreshToken: '', expiresAt: nowSec - 3600, lastRefreshTime: nowSec - 100, domain: 'www.workbuddy.cn' },
        account: { uid: 'uid-dup', nickname: 'dup', uin: '999' }
      }))
      writeFileSync(path.join(dir, 'backup.json'), JSON.stringify({
        auth: { accessToken: 'tok-valid', refreshToken: '', expiresAt: nowSec + 3600, domain: 'www.codebuddy.cn' },
        account: { uid: 'uid-dup', nickname: 'dup', uin: '999' }
      }))
      process.env.WORKBUDDY_AUTH_FILE = dir
      try {
        const cred = (await discoverCredentials()).find((c) => c.uid === 'uid-dup')
        ok('WorkBuddy：同账号多副本取有效凭据（过期备份不顶掉有效副本）',
          cred?.accessToken === 'tok-valid')
      } finally {
        if (prevAuth === undefined) delete process.env.WORKBUDDY_AUTH_FILE
        else process.env.WORKBUDDY_AUTH_FILE = prevAuth
        rmSync(dir, { recursive: true, force: true })
      }
    }

    ok('WorkBuddy：加密字段信封识别与密钥推导',
      isEncryptedFieldWrapper({ $wbEncrypted: 1, envelope: 'x' }) &&
        !isEncryptedFieldWrapper({ $wbEncrypted: 1 }) &&
        deriveAtRestKeyId(deriveAtRestKey('{"atRestSecretKey":"abc"}')).length === 16)

    // 用同一 AAD 转录构造 AES-256-GCM 信封，验证 openEncryptedField 能解出
    const atRestKey = deriveAtRestKey('{"atRestSecretKey":"cylinx-test-secret"}')
    const atRestKeyId = deriveAtRestKeyId(atRestKey)
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', atRestKey, nonce, { authTagLength: 16 })
    cipher.setAAD(fieldAad(atRestKeyId, 1))
    const plaintext = 'access-token-plaintext'
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const wrapper = {
      $wbEncrypted: 1,
      envelope: Buffer.from(
        JSON.stringify({
          suite: 1,
          keyId: atRestKeyId,
          nonce: nonce.toString('base64'),
          authTag: cipher.getAuthTag().toString('base64'),
          ciphertext: encrypted.toString('base64')
        })
      ).toString('base64')
    }
    let opened = ''
    try {
      opened = openEncryptedField(wrapper, atRestKey)
    } catch {
      opened = ''
    }
    ok('WorkBuddy：加密凭据字段可解密（AAD 转录与 GCM 标签一致）', opened === plaintext)

    const rd = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf-8')
    const ipcSrc3 = rd('electron/ipc.ts')
    const storeSrc4 = rd('src/store.ts')
    const aiPanelSrc = rd('src/components/AiPanel.tsx')
    const wbSrc = rd('electron/workbuddy.ts')
    const mergeSrc = rd('electron/modelMerge.ts')
    const preloadSrc = rd('electron/preload.ts')
    const typesSrc = rd('src/types.ts')
    const styleSrc = rd('src/styles.css')
    ok('WorkBuddy：积分余量接口与解析（billingBaseOf 指向 CN/Global 账单域名）',
      /fetchWorkbuddyCredits/.test(wbSrc) &&
        /billingBaseOf/.test(wbSrc) &&
        /get-user-resource/.test(wbSrc) &&
        /codebuddy\.cn/.test(wbSrc))
    ok('WorkBuddy：模型描述随模型一起导入（点击状态标签时展示）',
      /description/.test(mergeSrc) && /description/.test(ipcSrc3) && /description/.test(typesSrc))
    ok('WorkBuddy：积分按需查询接线（handler/预加载/store/界面）',
      /ai:workbuddyCredits/.test(ipcSrc3) &&
        /workbuddyCredits/.test(preloadSrc) &&
        /loadCredits/.test(storeSrc4) &&
        /dd-credits/.test(aiPanelSrc) &&
        /余量/.test(aiPanelSrc) &&
        !/badge-popover/.test(aiPanelSrc))
    ok('WorkBuddy：按账号刷新（只影响该目录）与多账号分组名，且无独立面板入口',
      /ai:refreshWorkbuddyAccount/.test(ipcSrc3) && /refreshWorkbuddyAccount/.test(storeSrc4) &&
        /workbuddyGroupName/.test(ipcSrc3) && !/refreshWorkbuddyModels/.test(storeSrc4) &&
        !/setShowWorkbuddyModal/.test(aiPanelSrc))
    ok('模型图标：优先 LobeHub 官方（SVG→PNG 逐级回退），再退默认',
      /LOBE_SVG_BASE/.test(typesSrc) && /LOBE_PNG_BASE/.test(typesSrc) &&
        /resolveModelIconCandidates/.test(typesSrc) && /resolveModelIconCandidates/.test(aiPanelSrc) &&
        /deepseek\.svg/.test(typesSrc) && /deepseek-color\.png/.test(typesSrc))
    ok('模型图标：官方图标透传 + 无图标走统一默认（界面 img.dd-icon）',
      /iconUrl/.test(wbSrc) && /iconUrl/.test(mergeSrc) && /iconUrl/.test(ipcSrc3) &&
        /iconUrl/.test(typesSrc) &&
        /dd-icon/.test(aiPanelSrc) && /DEFAULT_MODEL_ICON/.test(aiPanelSrc) &&
        /\.dd-item\s*\{[^}]*padding:[^;]*24px/.test(styleSrc))
    ok('目录样式：下拉加宽 + 单行不换行（目录名/模型名过长用省略号）',
      /\.model-dropdown\s*\{[^}]*min-width:\s*400px/.test(styleSrc) &&
        /\.dd-item\s*\{[^}]*white-space:\s*nowrap/.test(styleSrc) &&
        /\.dd-label\s*\{[^}]*min-width:\s*0/.test(styleSrc) &&
        /\.model-badge\[data-tip\]:hover::after/.test(styleSrc))
    ok('目录样式：目录名字体与刷新按钮已放大（不再过小）',
      /\.dd-group-title\s*\{[^}]*font-size:\s*13px/.test(styleSrc) &&
        /\.dd-refresh\s*\{[^}]*font-size:\s*18px/.test(styleSrc))
    ok('WorkBuddy：过期凭据不登记目录（列表里不出现）',
      !/过期账号无法拉取/.test(ipcSrc3) && /isExpired\(cred\)[\s\S]{0,120}?continue/.test(ipcSrc3))
    ok('WorkBuddy：多账号命名口径一致——自动导入与刷新都统计全部凭据（否则首次打开与刷新后目录名不同）',
      /const allCreds = \(await discoverCredentials\(\)\)\.filter\(\(c\) => c\.accessToken\)/.test(ipcSrc3) &&
        /const multi = allCreds\.length > 1/.test(ipcSrc3) &&
        /workbuddyGroupName\(cred\.nickname, multi\)/.test(ipcSrc3) &&
        /workbuddyGroupName\(cred\.nickname, creds\.length > 1\)/.test(ipcSrc3))
    ok('WorkBuddy：Windows 凭据目录 / 桌面端可执行文件 / 加密字段解密接线',
      /['"]CodeBuddyExtension['"],\s*['"]Data['"],\s*['"]Public['"],\s*['"]auth['"]/.test(wbSrc) &&
        /WorkBuddy(?:AI)?\.exe/.test(wbSrc) &&
        /WORKBUDDY_APP_EXECUTABLE/.test(wbSrc) &&
        /openEncryptedField/.test(wbSrc) &&
        /readAtRestKey/.test(wbSrc))
    ok('WorkBuddy：测试连接强制流式（兼容只支持流式的上游）',
      /onDelta: \(\) => \{\}/.test(ipcSrc3))
  }

  // ===== 时间值展示（本地时区） =====
  console.log('— 时间值展示（本地时区 YYYY-MM-DD HH:mm:ss） —')
  {
    ok('时间显示：Date 按本地时区格式化',
      formatDateTimeValue(new Date(2026, 10, 20, 12, 51, 6)) === '2026-11-20 12:51:06')
    ok('时间显示：带 Z 的 ISO 字符串转换为本地时区',
      formatDateTimeValue('2026-11-20T04:51:06.000Z') ===
        formatDateTimeValue(new Date('2026-11-20T04:51:06.000Z')))
    ok('时间显示：本地日期时间字符串去掉毫秒',
      formatDateTimeValue('2026-11-20 12:51:06.789') === '2026-11-20 12:51:06' &&
        formatDateTimeValue('2026-11-20T12:51:06') === '2026-11-20 12:51:06')
    ok('时间显示：非时间值返回 null', formatDateTimeValue('hello') === null && formatDateTimeValue(null) === null)
    ok('时间显示：数字（tinyint/int 等）不被误判为时间戳',
      formatDateTimeValue(1) === null && formatDateTimeValue(12) === null &&
        formatDateTimeValue(0) === null && formatDateTimeValue(20261120) === null)
    const gridSrc = readFileSync(path.join(process.cwd(), 'src/components/ResultGrid.tsx'), 'utf-8')
    ok('时间显示：结果表单元格与编辑框使用统一时间格式化',
      /formatDateTimeValue/.test(gridSrc) && /const dt = formatDateTimeValue\(v\)/.test(gridSrc))
  }

  // ===== 提示词输入历史 =====
  console.log('— 提示词输入历史（↑ 上一个 / ↓ 下一个） —')
  {
    const aiPanelSrc = readFileSync(path.join(process.cwd(), 'src/components/AiPanel.tsx'), 'utf-8')
    const editorSrc = readFileSync(path.join(process.cwd(), 'src/components/SqlEditor.tsx'), 'utf-8')
    ok('输入历史：按连接保存提交记录并支持 ↑↓ 导航',
      /promptHistory/.test(aiPanelSrc) &&
        /pushPromptHistory/.test(aiPanelSrc) &&
        /showPromptHistory\(1\)/.test(aiPanelSrc) &&
        /showPromptHistory\(-1\)/.test(aiPanelSrc) &&
        /onHistoryPrev/.test(editorSrc) &&
        /onHistoryNext/.test(editorSrc) &&
        /historyEpoch/.test(editorSrc) &&
        /historyEpoch/.test(aiPanelSrc) &&
        /key: 'ArrowUp'/.test(editorSrc) &&
        /key: 'ArrowDown'/.test(editorSrc))
  }

  // ===== 续接中断任务 =====
  console.log('— 续接中断任务（「继续执行任务」还原真实请求） —')
  {
    ok('续接：识别「继续执行任务 / 继续 / 接着做」等指令',
      isContinueCommand('继续执行任务') &&
        isContinueCommand('继续') &&
        isContinueCommand('请继续') &&
        isContinueCommand('继续上次任务') &&
        isContinueCommand('接着做') &&
        !isContinueCommand('继续执行删除任务') &&
        !isContinueCommand('查询用户表') &&
        !isContinueCommand(''))
    const prompt = buildContinuePrompt('继续执行任务', '帮我查下 users 表里重复的数据')
    ok('续接：还原上次真实请求并提示不要查任务表',
      prompt.includes('帮我查下 users 表里重复的数据') &&
        prompt.includes('续接') &&
        /不要去查询.*任务表/.test(prompt) &&
        buildContinuePrompt('继续', '') === '继续')
    const promptEn = buildContinuePrompt('continue', '帮我查下 users 表里重复的数据', 'en')
    ok('续接英文化：英文界面下发给大模型的续接指令为英文（与英文 system prompt 一致）',
      promptEn.includes('[Continuation]') &&
        /Do NOT query.*task table/.test(promptEn) &&
        !promptEn.includes('续接说明'))
    const storeSrc = readFileSync(path.join(process.cwd(), 'src/store.ts'), 'utf-8')
    ok('续接：submitCommand 识别续接并把还原请求（含 locale）交给 Agent',
      storeSrc.includes('isContinueCommand(t)') &&
        storeSrc.includes('buildContinuePrompt(t, prevRequest!, get().locale)') &&
        storeSrc.includes('runAgentTask(effectiveRequest'))
    ok('队列：无文本仅附件的插入气泡也走 t() 翻译（无裸中文 fallback）',
      !storeSrc.includes('`📎 ${task.attachments.length} 个附件`') &&
        storeSrc.includes("tr('📎 {n} 个附件', { n: task.attachments.length })"))
  }

  // ===== 多表批量操作（勾选表 → 生成 SQL → 一次执行） =====
  console.log('— 多表批量操作（主进程确定性生成 SQL） —')
  {
    const tables = ['v2_event', '`v2_target_alias`', 'bad; DROP TABLE x']
    const tr = buildTableBatchSql('truncate', 'mysql', tables)
    ok('多表 TRUNCATE：每条一行、跳过非法表名',
      tr.length === 2 && tr[0] === 'TRUNCATE TABLE `v2_event`' && tr[1] === 'TRUNCATE TABLE `v2_target_alias`')
    const del = buildTableBatchSql('delete', 'mysql', ['users'])
    const drop = buildTableBatchSql('drop', 'sqlserver', ['dbo.users'])
    ok('DELETE / DROP 按方言生成且表名加引号',
      del[0] === 'DELETE FROM `users`' && /DROP TABLE \[dbo\]\.\[users\]/.test(drop[0]))
    ok('操作类型中文标签齐全',
      TABLE_BATCH_LABEL.truncate.includes('清空') && TABLE_BATCH_LABEL.delete.includes('删除全部') && TABLE_BATCH_LABEL.drop.includes('表结构'))
    const ipcSrc = readFileSync(path.join(process.cwd(), 'electron/ipc.ts'), 'utf-8')
    const apiSrc = readFileSync(path.join(process.cwd(), 'src/api.ts'), 'utf-8')
    const storeSrc = readFileSync(path.join(process.cwd(), 'src/store.ts'), 'utf-8')
    const panelSrc = readFileSync(path.join(process.cwd(), 'src/components/AiPanel.tsx'), 'utf-8')
    const agentSrc = readFileSync(path.join(process.cwd(), 'electron/aiAgent.ts'), 'utf-8')
    ok('多表批量：新工具 + 生成/执行 handler + 前端勾选 UI 全链路接线',
      /name: 'propose_table_action'/.test(agentSrc) &&
        /tableAction\?: TableAction/.test(readFileSync(path.join(process.cwd(), 'src/types.ts'), 'utf-8')) &&
        /ai:generateTableSql/.test(ipcSrc) && /ai:approveTableBatch/.test(ipcSrc) &&
        /generateTableSql/.test(apiSrc) && /approveTableBatch/.test(apiSrc) &&
        /approveTableBatch/.test(storeSrc) &&
        /ai-batch-tables/.test(panelSrc) && /TABLE_BATCH_LABEL/.test(panelSrc) &&
        /ai-batch-select-actions/.test(panelSrc) && /t\('全选'\)/.test(panelSrc) && /t\('全不选'\)/.test(panelSrc) &&
        /ai-batch-select-actions/.test(readFileSync(path.join(process.cwd(), 'src/styles.css'), 'utf-8')))
    const sqlEditorSrc = readFileSync(path.join(process.cwd(), 'src/components/SqlEditor.tsx'), 'utf-8')
    const sqlCompSrc = readFileSync(path.join(process.cwd(), 'src/sqlCompletions.ts'), 'utf-8')
    ok('SQL 补全：表名/别名 . 后列出该表字段，并按 . 后字符串前缀筛选',
      /QUALIFIED_PATTERN/.test(sqlCompSrc) &&
        /function collectTableAliases/.test(sqlCompSrc) &&
        /FROM\|JOIN\|UPDATE\|INTO\|TABLE/.test(sqlCompSrc) &&
        /override: \[qualifiedSource, customSource\]/.test(sqlCompSrc) &&
        /if \(context\.matchBefore\(QUALIFIED_PATTERN\)\) return null/.test(sqlCompSrc) &&
        /aliases\.get\(qual\.toLowerCase\(\)\) \?\? qual/.test(sqlCompSrc) &&
        /c\.name\.toLowerCase\(\)\.startsWith\(lower\)/.test(sqlCompSrc) &&
        /validFor:/.test(sqlCompSrc) &&
        /createQualifiedSource/.test(sqlEditorSrc) && /sqlLangExtensions/.test(sqlEditorSrc))
    const dbSrc = readFileSync(path.join(process.cwd(), 'electron/db.ts'), 'utf-8')
    ok('表清单包含视图，别名补全能覆盖视图字段',
      /SHOW FULL TABLES/.test(dbSrc) && /pg_views/.test(dbSrc) && /'BASE TABLE','VIEW'/.test(dbSrc) && /ALL_VIEWS/.test(dbSrc))
    ok('别名解析支持逗号分隔的多表（FROM a t1, b t2）',
      /split\(','\)/.test(sqlCompSrc) && /clauseRe/.test(sqlCompSrc))
  }

  // ===== 组内模型拖动排序 =====
  console.log('— 组内模型拖动排序 —')
  {
    const storeSrc = readFileSync(path.join(process.cwd(), 'src/store.ts'), 'utf-8')
    const panelSrc = readFileSync(path.join(process.cwd(), 'src/components/AiPanel.tsx'), 'utf-8')
    const cssSrc = readFileSync(path.join(process.cwd(), 'src/styles.css'), 'utf-8')
    ok('组内排序：store reorderModelsInGroup + 同组校验 + 末尾插入',
      /reorderModelsInGroup: \(sourceId: string, targetId: string \| null, groupId: string \| null\) => void/.test(storeSrc) &&
        /reorderModelsInGroup\(sourceId, targetId, groupId\)/.test(storeSrc) &&
        /gidOf\(source\) !== groupId/.test(storeSrc) &&
        /reordered\.splice\(at/.test(storeSrc))
    ok('组内排序：模型行拖放落点 + 插入线 + 末尾 dropzone',
      /reorderable: true/.test(panelSrc) && /sourceGroupOf\(id\) === groupId\) reorderModelsInGroup/.test(panelSrc) &&
        /dropTarget\?\.modelId === '__end__'/.test(panelSrc) &&
        /\.dd-item\.drop-before/.test(cssSrc) && /\.dd-drop-end/.test(cssSrc))
    ok('新建组与配置模型同行且样式一致',
      /dd-foot-actions/.test(panelSrc) && /dd-item dd-config[\s\S]{0,200}新建组/.test(panelSrc) &&
        /\.dd-foot-actions \{[\s\S]*?display: flex/.test(cssSrc) && /\.dd-config \{[\s\S]*?flex: 1/.test(cssSrc))
    ok('新建组与配置模型样式完全一致（无独立覆盖样式）',
      !/dd-newgroup-btn/.test(panelSrc) && !/\.dd-config\.dd-newgroup-btn/.test(cssSrc) &&
        /dd-item dd-config[\s\S]{0,120}新建组/.test(panelSrc))
    ok('分组标题（含未分组/WorkBuddy/免费模型）统一底色',
      /\.dd-group-title \{[\s\S]*?background: var\(--bg3\)/.test(cssSrc) &&
        /\.dd-group-title:hover \{ background: var\(--bg4\)/.test(cssSrc))
    ok('模型组拖动排序：无上下箭头，组标题可拖 + 插入线',
      /reorderModelGroup: \(sourceId: string, targetId: string \| null\) => void/.test(storeSrc) &&
        /reorderModelGroup\(sourceId, targetId\)/.test(storeSrc) &&
        !/title="上移"/.test(panelSrc) && !/title="下移"/.test(panelSrc) &&
        /draggable=\{!renameGroupId \|\| renameGroupId !== g\.id\}/.test(panelSrc) &&
        /groupDropTarget/.test(panelSrc) &&
        /\.group-drop-before/.test(cssSrc))
  }

  // ===== 待执行任务队列（执行中入队 / 取消 / 编辑 / 插入） =====
  console.log('— 待执行任务队列 —')
  {
    const storeSrc = readFileSync(path.join(process.cwd(), 'src/store.ts'), 'utf-8')
    const panelSrc = readFileSync(path.join(process.cwd(), 'src/components/AiPanel.tsx'), 'utf-8')
    const cssSrc = readFileSync(path.join(process.cwd(), 'src/styles.css'), 'utf-8')
    const i18nSource = readFileSync(path.join(process.cwd(), 'src/i18n.ts'), 'utf-8')
    const queueSrc = readFileSync(path.join(process.cwd(), 'src/components/TaskQueue.tsx'), 'utf-8')
    ok('队列：State 四项 action（入队/取消/编辑/插入）+ 运行态入队判断',
      /aiTaskQueue: QueuedAiTask\[\]/.test(storeSrc) &&
        /enqueueAiTask: \(text: string, attachments\?: Attachment\[\]\) => void/.test(storeSrc) &&
        /cancelQueuedAiTask: \(id: string\) => void/.test(storeSrc) &&
        /editQueuedAiTask: \(id: string, text: string\) => void/.test(storeSrc) &&
        /insertQueuedAiTask: \(id: string\) => void/.test(storeSrc) &&
        /if \(get\(\)\.aiRunning \|\| get\(\)\.aiAnalyzingError\) \{\s*get\(\)\.enqueueAiTask\(t, attachments\)/.test(storeSrc))
    ok('队列：编辑原地替换保留 id、插入写入用户气泡、任务结束自动链式推进',
      /t\.id === id \? \{ \.\.\.t, text \} : t/.test(storeSrc) &&
        /type: 'user', text: bubbleText, runId: task\.id/.test(storeSrc) &&
        /async drainAiTaskQueue\(\)/.test(storeSrc) &&
        /await get\(\)\.drainAiTaskQueue\(\)/.test(storeSrc))
    ok('队列：Enter 入队 + 队列项取消/编辑/插入按钮（执行按钮已让位给「停止」）',
      /if \(running \|\| analyzingError\) \{\s*enqueueAiTask\(t, attachments\)/.test(panelSrc) &&
        /<TaskQueue[\s\S]{0,200}onCancel=\{cancelQueuedAiTask\}/.test(panelSrc) &&
        /title=\{t\('取消任务'\)\}/.test(queueSrc) && /title=\{t\('编辑任务/.test(queueSrc) && /title=\{t\('插入对话/.test(queueSrc))
    ok('队列：列表样式仍在（入队不再走按钮点击）',
      /\.ai-task-queue \{/.test(cssSrc) && /\.ai-task-queue-item \{/.test(cssSrc))
    ok('执行按钮：任务执行中显示「执行中」，悬停变红「停止」，点击停止',
      /className=\{'btn primary' \+ \(busy \? ' is-stoppable' : ''\)\}/.test(panelSrc) &&
        /onClick=\{busy \? \(\) => \{ void stopExecution\(\) \} : submit\}/.test(panelSrc) &&
        /disabled=\{!active \|\| \(!busy && \(!text\.trim\(\) && attachments\.length === 0\)\)\}/.test(panelSrc) &&
        /<span className="btn-label-running">\{busy \? t\('执行中'\) : t\('执行'\)\}<\/span>/.test(panelSrc) &&
        /\{busy && <span className="btn-label-stop">\{t\('停止'\)\}<\/span>\}/.test(panelSrc) &&
        !/btn is-running|btn danger[\s\S]{0,60}stopExecution/.test(panelSrc))
    ok('停止按钮样式：默认灰、悬停红、文案切换',
      /\.btn\.primary\.is-stoppable \{[\s\S]{0,120}background: #64748b/.test(cssSrc) &&
        /\.btn\.primary\.is-stoppable:hover \{[\s\S]{0,160}#f85149/.test(cssSrc) &&
        /\.btn\.primary\.is-stoppable \.btn-label-stop \{[\s\S]{0,40}display: none/.test(cssSrc) &&
        /\.btn\.primary\.is-stoppable:hover \.btn-label-stop \{[\s\S]{0,40}display: inline/.test(cssSrc) &&
        /'停止': 'Stop'/.test(i18nSource))
  }

  // ===== 中英文切换 =====
  console.log('— 中英文切换（界面 + AI 提示词 + IPC 错误） —')
  {
    const i18n = readFileSync(path.join(process.cwd(), 'src/i18n.ts'), 'utf-8')
    const app = readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf-8')
    const main = readFileSync(path.join(process.cwd(), 'src/main.tsx'), 'utf-8')
    const localeSwitch = readFileSync(path.join(process.cwd(), 'src/components/LanguageSwitch.tsx'), 'utf-8')
    const dialect = readFileSync(path.join(process.cwd(), 'electron/dialect.ts'), 'utf-8')
    const agent = readFileSync(path.join(process.cwd(), 'electron/aiAgent.ts'), 'utf-8')
    const ipc = readFileSync(path.join(process.cwd(), 'electron/ipc.ts'), 'utf-8')
    const st = readFileSync(path.join(process.cwd(), 'src/store.ts'), 'utf-8')
    ok('i18n：Locale 双语言 + 字典 + 占位符 translate',
      /export type Locale = 'zh-CN' \| 'en'/.test(i18n) &&
        /export const EN_DICT: Record<string, string>/.test(i18n) &&
        /export function translate\(locale: Locale, zh: string, vars\?: Vars\)/.test(i18n) &&
        /export function t\(zh: string, vars\?: Vars\)/.test(i18n))
    ok('语言切换按钮 + App 双分支挂载 + 切换语言重挂载渲染树',
      /export function LanguageSwitch\(\)/.test(localeSwitch) &&
        /<LanguageSwitch \/>/.test(app) && app.split('<LanguageSwitch />').length >= 3 &&
        /key=\{locale\}/.test(main))
    ok('AI 提示词英文化：systemPromptFor(locale) + 英文方言提示词 + initHistory 透传',
      /systemPromptFor\(type: DbType, locale: 'zh-CN' \| 'en' = 'zh-CN'\)/.test(dialect) &&
        /if \(locale === 'en'\) return systemPromptEn\(type\)/.test(dialect) &&
        /function systemPromptEn\(type: DbType\): string/.test(dialect) &&
        /initHistory\(dbType: DbType = 'mysql', locale: 'zh-CN' \| 'en' = 'zh-CN'\)/.test(agent) &&
        /locale: get\(\)\.locale/.test(st))
    ok('IPC 错误英文化：主进程 locale 同步 + trIpc + 提示词随语言重建',
      /ipcMain\.handle\('app:setLocale'/.test(ipc) &&
        /function trIpc\(zh: string, en: string\): string/.test(ipc) &&
        /initHistory\(dbType, locale\)/.test(ipc) &&
        /api\.app\.setLocale\(l\)/.test(st) &&
        /api\.app\.setLocale\(locale\)/.test(app))
    ok('界面语言以请求 locale 为唯一权威源：重置判断与提示词同源，消除异步同步时序漏洞',
      (() => {
        const ipcSrc = readFileSync(path.join(process.cwd(), 'electron/ipc.ts'), 'utf-8')
        return /const locale: 'zh-CN' \| 'en' = payload\.locale/.test(ipcSrc) &&
          /if \(payload\.locale\) ipcLocale = locale/.test(ipcSrc) &&
          /systemLanguageChanged\(conv\.history, dbType, locale\)/.test(ipcSrc) &&
          // 所有 AI 续写调用都传本次解析出的 locale，不再依赖全局 ipcLocale；
          // uiLocale 出现在 ai:approveWrite / ai:approveTableBatch / ai:explainError / ai:testModel 四处
          (ipcSrc.match(/locale: ipcLocale/g) || []).length === 0 &&
          (ipcSrc.match(/uiLocale\?: string/g) || []).length === 4
      })())
    ok('示例提示词即时翻译：模块级常量存中文原文，渲染时 t(raw) 而非加载时固化',
      (() => {
        const panel = readFileSync(path.join(process.cwd(), 'src/components/AiPanel.tsx'), 'utf-8')
        const examples = panel.match(/const EXAMPLES_(?:SQL|REDIS|MONGO) = \[[\s\S]*?\]/g) || []
        return examples.length === 3 &&
          examples.every((block) => !/\bt\(/.test(block)) &&
          /const label = t\(raw\)/.test(panel) &&
          /onClick=\{\(\) => setText\(label\)\}/.test(panel)
      })())
    ok('发给大模型的工具定义随界面语言切换：英文版 explanation 要求用英文说明',
      (() => {
        const agent = readFileSync(path.join(process.cwd(), 'electron/aiAgent.ts'), 'utf-8')
        return /const TOOLS_EN: ToolSpec\[\]/.test(agent) &&
          /Explain the purpose and impact of this write operation in English/.test(agent) &&
          /function toolsForLocale\(locale/.test(agent) &&
          /toolsForLocale\(locale\)/.test(agent) &&
          /const locale: Locale = params\.locale \?\? 'zh-CN'/.test(agent)
      })())
    ok('语言漂移检测可测：systemLanguageChanged 导出 + agentTest 覆盖',
      (() => {
        const agent = readFileSync(path.join(process.cwd(), 'electron/aiAgent.ts'), 'utf-8')
        const agentTest = readFileSync(path.join(process.cwd(), 'electron/agentTest.ts'), 'utf-8')
        return /export function systemLanguageChanged\(/.test(agent) &&
          /current\.role !== 'system' \|\| current\.content !== expected\.content/.test(agent) &&
          /testLanguageDriftReset/.test(agentTest) &&
          /systemLanguageChanged\(\[\]/.test(agentTest)
      })())
    ok('错误分析跟随界面语言：explainError 接收 locale 并输出双语提示词',
      (() => {
        const ipc = readFileSync(path.join(process.cwd(), 'electron/ipc.ts'), 'utf-8')
        const pre = readFileSync(path.join(process.cwd(), 'electron/preload.ts'), 'utf-8')
        const st = readFileSync(path.join(process.cwd(), 'src/store.ts'), 'utf-8')
        return /uiLocale\?: string/.test(ipc) &&
          /const loc: 'zh-CN' \| 'en' = uiLocale === 'en' \? 'en' : 'zh-CN'/.test(ipc) &&
          /Answer in English using this structure/.test(ipc) &&
          /请按以下结构用中文回答/.test(ipc) &&
          /explainError: \(connId: string, sql: string, error: string, llm: any, dbType\?: string, locale\?: string\)/.test(pre) &&
          /api\.ai\.explainError\([\s\S]{0,220}?get\(\)\.locale/.test(st)
      })())
    ok('写操作/批量确认也传界面语言：执行结果回填与续写总结不漏中文',
      (() => {
        const ipc = readFileSync(path.join(process.cwd(), 'electron/ipc.ts'), 'utf-8')
        const pre = readFileSync(path.join(process.cwd(), 'electron/preload.ts'), 'utf-8')
        const api = readFileSync(path.join(process.cwd(), 'src/api.ts'), 'utf-8')
        const st = readFileSync(path.join(process.cwd(), 'src/store.ts'), 'utf-8')
        return /'ai:approveWrite', connId, sql, dbType, contextWindow, decisions, locale/.test(pre) &&
          /'ai:approveTableBatch', connId, operation, tables, dbType, contextWindow, locale/.test(pre) &&
          /approveTableBatch: \([\s\S]{0,220}?locale\?: string/.test(api) &&
          /Write executed\. Affected rows/.test(ipc) &&
          /Batch operation executed: /.test(ipc) &&
          /The user cancelled this write operation\./.test(ipc) &&
          (st.match(/get\(\)\.locale/g) || []).length >= 5
      })())
    ok('模型可见文案全部跟随界面语言：工具结果/阶段/错误自愈不漏中文',
      (() => {
        const agent = readFileSync(path.join(process.cwd(), 'electron/aiAgent.ts'), 'utf-8')
        const diag = readFileSync(path.join(process.cwd(), 'electron/sqlDiagnose.ts'), 'utf-8')
        const ipc = readFileSync(path.join(process.cwd(), 'electron/ipc.ts'), 'utf-8')
        return /function commandNoun\(type: DbType, locale: Locale = 'zh-CN'\)/.test(agent) &&
          /function phaseLabel\(phase: StepPhase, locale: Locale = 'zh-CN'\)/.test(agent) &&
          /export const LLM_PHASE_LABEL_EN/.test(agent) &&
          /function toolRunningInfo\(\s*call: ToolCall,\s*dbType: DbType = 'mysql',\s*locale: Locale = 'zh-CN'\s*\)/.test(agent) &&
          /function formatRows\(columns: string\[\], rows: any\[\], locale: Locale = 'zh-CN'\)/.test(agent) &&
          /function formatNameList\(items: string\[\], locale: Locale = 'zh-CN'\)/.test(agent) &&
          /function capTextBlock\(text: string, max = MAX_RESULT_CHARS, locale: Locale = 'zh-CN'\)/.test(agent) &&
          /function buildUserContent\(\s*request: string,\s*attachments: Attachment\[\] = \[\],\s*locale: Locale = 'zh-CN'\s*\)/.test(agent) &&
          /dispatchTool\(call, db, emit, toolStepId, dbType, locale\)/.test(agent) &&
          /diagnoseSql\(\{ sql, error: msg, realTables, schemas, locale \}\)/.test(agent) &&
          /locale\?: 'zh-CN' \| 'en'/.test(diag) &&
          /lines\.push\(i\.en \? '【Verified against the real database schema/.test(diag) &&
          /diagnoseSql\(\{ sql, error, realTables, schemas, locale: loc \}\)/.test(ipc)
      })())
    ok('切换界面语言时重置 AI 对话上下文：语言漂移检测 + 清历史 + 清缓存 + 前端清展示态',
      (() => {
        const ipc = readFileSync(path.join(process.cwd(), 'electron/ipc.ts'), 'utf-8')
        const st = readFileSync(path.join(process.cwd(), 'src/store.ts'), 'utf-8')
        return /systemLanguageChanged/.test(ipc) &&
          /conv = \{ history: initHistory\(dbType, locale\)/.test(ipc) &&
          /sharedLlmCache\(\)\.clearNamespace\(connId\)/.test(ipc) &&
          /deleteConversation\(connId\)/.test(ipc) &&
          /aiAnswer: ''/.test(st) && /aiSteps: \[\]/.test(st)
      })())
    ok('AI 面板可见文案全部走 t()：执行过程/清空对话/批量 SQL/模型组无裸中文',
      (() => {
        const panel = readFileSync(path.join(process.cwd(), 'src/components/AiPanel.tsx'), 'utf-8')
        const i18n = readFileSync(path.join(process.cwd(), 'src/i18n.ts'), 'utf-8')
        const wrapped = [
          "t('执行过程')",
          "t('（{n} 步{extra}）'",
          "t('清空对话')",
          "t('立即执行')",
          "t('删除？')",
          "t('配置模型')",
          "t('新建组')",
          "t('停止')",
          "t('生成 SQL（{n}）'",
          "t('确认执行全部 {n} 条'",
          "t('执行已确认的 {n} 条'",
          "t('用户确认执行的 SQL（{n}）'"
        ]
        const dictKeys = [
          "'执行过程': 'Execution'",
          "'（{n} 步{extra}）': '({n} step(s){extra})'",
          "'清空对话': 'Clear conversation'",
          "'立即执行': 'Run now'",
          "'删除？': 'Delete?'"
        ]
        // 旧实现里的裸中文渲染必须已消失
        const rawGone = !/>执行过程/.test(panel) && !/>清空对话/.test(panel) &&
          !/>立即执行/.test(panel) && !/>配置模型/.test(panel) &&
          !/>新建组/.test(panel) && !/>停止/.test(panel)
        return rawGone &&
          wrapped.every((s) => panel.includes(s)) &&
          dictKeys.every((s) => i18n.includes(s))
      })())
  }

console.log('— SQL 错误跳过 AI 分析（已存在 / CREATE INDEX 表不存在）—')
{
  const skip = shouldSkipAiAnalysis
  ok('表已存在（MySQL 1050）跳过 AI',
    skip('CREATE TABLE t (id INT)', "Table 'db.t' already exists"))
  ok('列已存在（MySQL 1060 Duplicate column）跳过 AI',
    skip('ALTER TABLE t ADD COLUMN c INT', 'Duplicate column name \'c\''))
  ok('索引已存在（MySQL 1061 Duplicate key）跳过 AI',
    skip('CREATE INDEX idx ON t (c)', 'Duplicate key name \'idx\''))
  ok('SQL Server 对象已存在跳过 AI',
    skip('CREATE TABLE t (id INT)', "There is already an object named 't' in the database"))
  ok('中文「表已存在」跳过 AI',
    skip('CREATE TABLE t (id INT)', '表 t 已存在'))
  ok('CREATE INDEX 时表不存在跳过 AI',
    skip('CREATE INDEX idx ON t (c)', "Table 'db.t' doesn't exist"))
  ok('CREATE UNIQUE INDEX 时表不存在跳过 AI',
    skip('CREATE UNIQUE INDEX idx ON t (c)', 'relation "t" does not exist'))
  ok('普通 SELECT 表不存在仍走 AI（可推荐相似表）',
    !skip('SELECT * FROM t', "Table 'db.t' doesn't exist"))
  ok('普通语法错误仍走 AI',
    !skip('SELECT id feom t', "You have an error in your SQL syntax near 'feom t'"))
  ok('普通 ALTER 失败仍走 AI',
    !skip('ALTER TABLE t ADD COLUMN c INT', "Table 'db.t' doesn't exist"))
  const st = readFileSync(path.join(process.cwd(), 'src/store.ts'), 'utf-8')
  ok('store 两条失败分支都由 shouldSkipAiAnalysis 守门，且跳过时不提示未配置模型',
    /import \{ shouldSkipAiAnalysis \} from '\.\/sqlError'/.test(st) &&
      /const skipAi = shouldSkipAiAnalysis\(t, errMsg\)/.test(st) &&
      /!skipAi && opts\.tabId/.test(st) &&
      /!skipAi && hasAiKey\(/.test(st) &&
      /\} else if \(!skipAi\) \{/.test(st))
}

console.log('')
console.log(`🎉 逻辑测试完成：通过 ${pass}，失败 ${fail}`)
process.exit(fail > 0 ? 1 : 0)})()
