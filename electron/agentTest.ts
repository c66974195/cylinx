/**
 * AI Agent 工具循环单元测试（无需真实 MySQL / LLM）。
 * 运行：npm run test:agent
 */
import {
  runAgent,
  continueConversation,
  initHistory,
  systemLanguageChanged,
  buildUserContent,
  type DbAdapter,
  type LLMClient,
  type AgentStep,
  type Attachment
} from './aiAgent'
import type { ChatCompletionResult, ChatMessage, ToolCall, StreamDelta } from './llm'
import { mergeStep, TASK_DONE_TEXT } from '../src/agentSteps'
import { resetSharedLlmCache } from './llmCache'
import { tableSignature, sameTables } from './tableSignature'

function tc(id: string, name: string, args: Record<string, any>): ToolCall {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

// 脚本化 mock LLM：按调用顺序返回预设的回复
function scriptedLLM(sequence: ChatCompletionResult[]): LLMClient {
  let i = 0
  return async () => {
    const r = sequence[i++] ?? { content: '（无更多回复）', tool_calls: [] }
    return r
  }
}

// 可记录每轮实际发送给模型的 messages（用于验证多轮上下文）
function capturingLLM(sequence: ChatCompletionResult[], onCall?: (m: ChatMessage[]) => void): LLMClient {
  let i = 0
  return async (_opts, messages) => {
    onCall?.(messages)
    const r = sequence[i++] ?? { content: '（无更多回复）', tool_calls: [] }
    return r
  }
}

// 流式 mock：按轮次回放增量（reasoning / content / tool），模拟真实 SSE
function streamingLLM(rounds: { deltas: StreamDelta[]; tools?: ToolCall[] }[]): LLMClient {
  let i = 0
  return async (_opts, _messages, _tools, callOpts) => {
    const round = rounds[i++] ?? { deltas: [] }
    let content = ''
    let reasoning = ''
    for (const d of round.deltas) {
      callOpts?.onDelta?.(d)
      if (d.content) content += d.content
      if (d.reasoning) reasoning += d.reasoning
    }
    return {
      content: content || null,
      tool_calls: round.tools ?? [],
      reasoning: reasoning || null
    }
  }
}

const mockDb: DbAdapter = {
  async listTables() {
    return ['users', 'logs']
  },
  async describeTable(table) {
    if (table === 'users') {
      return {
        table: 'users',
        comment: '用户表',
        columns: [
          { name: 'id', type: 'int', nullable: false, key: 'PRI', defaultValue: null, comment: '主键', extra: 'auto_increment' },
          { name: 'name', type: 'varchar', nullable: false, key: '', defaultValue: null, comment: '', extra: '' },
          { name: 'email', type: 'varchar', nullable: false, key: 'UNI', defaultValue: null, comment: '邮箱', extra: '' }
        ]
      }
    }
    return {
      table: 'logs',
      comment: '',
      columns: [
        { name: 'id', type: 'int', nullable: false, key: 'PRI', defaultValue: null, comment: '', extra: 'auto_increment' },
        { name: 'created_at', type: 'datetime', nullable: false, key: '', defaultValue: null, comment: '', extra: '' }
      ]
    }
  },
  async sampleRows() {
    return { columns: ['id', 'name'], rows: [{ id: 1, name: 'a' }] }
  },
  async runReadonlySql(sql) {
    if (/delete|update|insert|alter|drop|truncate/i.test(sql)) {
      throw new Error('mock: 不应在只读通道执行写操作')
    }
    return {
      columns: ['email', 'cnt'],
      rows: [
        { email: 'dup@example.com', cnt: 3 },
        { email: 'dup2@example.com', cnt: 2 }
      ],
      durationMs: 5
    }
  }
}

const llmOpts = { apiKey: 'test', baseURL: 'http://mock', model: 'mock' }

function assert(cond: boolean, msg: string) {
  if (!cond) {
    console.error('❌ 断言失败：', msg)
    process.exit(1)
  }
  console.log('✅', msg)
}

function testAttachments() {
  const textAtt: Attachment = { name: 'schema.sql', mime: 'text/plain', size: 12, kind: 'text', content: 'CREATE TABLE t(id int);' }
  const imgAtt: Attachment = { name: 'shot.png', mime: 'image/png', size: 100, kind: 'image', content: 'data:image/png;base64,AAAA' }

  // 无附件：保持纯文本（向后兼容、节省 token）
  const plain = buildUserContent('帮我建表')
  assert(plain === '帮我建表' && typeof plain === 'string', '附件：无附件时保持纯文本字符串')

  // 纯文本附件：注入到提示词，仍返回字符串
  const onlyText = buildUserContent('分析这个文件', [textAtt])
  assert(typeof onlyText === 'string' && onlyText.includes('【附件：schema.sql】') && onlyText.includes('CREATE TABLE t(id int);'),
    '附件：文本文件按【附件：文件名】注入提示词')

  // 图片附件：返回多模态片段数组，文本在前、image_url 在后
  const withImg = buildUserContent('看图', [imgAtt])
  assert(Array.isArray(withImg) && withImg.length === 2 &&
    withImg[0].type === 'text' && (withImg[0] as any).text.includes('看图') &&
    withImg[1].type === 'image_url' && (withImg[1] as any).image_url.url === 'data:image/png;base64,AAAA',
    '附件：图片走多模态 image_url 片段')

  // 混合：文本附件并入文本片段，图片独立成片段
  const mixed = buildUserContent('结合文件看图', [textAtt, imgAtt])
  assert(Array.isArray(mixed) && mixed.length === 2 &&
    (mixed[0] as any).text.includes('【附件：schema.sql】') &&
    (mixed[0] as any).text.includes('结合文件看图') &&
    mixed[1].type === 'image_url',
    '附件：图文混合时文本合并、图片独立')

  // 超长文本附件：注入前截断，避免 10MB 文本直接撑爆模型上下文
  const longText = 'x'.repeat(60000)
  const longAtt: Attachment = { name: 'big.txt', mime: 'text/plain', size: longText.length, kind: 'text', content: longText }
  const longContent = buildUserContent('分析这个文件', [longAtt])
  assert(
    typeof longContent === 'string' &&
      longContent.includes('已截断') &&
      longContent.length < 60000,
    '附件：超长文本注入提示词前被截断'
  )
}

async function testReadFlow() {
  const llm = scriptedLLM([
    { content: null, tool_calls: [tc('1', 'describe_table', { table: 'users' })] },
    {
      content: null,
      tool_calls: [
        tc('2', 'execute_readonly_sql', {
          sql: "SELECT email, COUNT(*) AS cnt FROM `users` GROUP BY email HAVING COUNT(*) > 1"
        })
      ]
    },
    { content: '在 users 表中发现 2 组重复邮箱数据。', tool_calls: [] }
  ])
  const res = await runAgent({ db: mockDb, llm: llmOpts, request: '帮我查下 users 表里重复的数据', history: initHistory(), llmClient: llm })
  assert(!res.pendingAction, '只读任务不应产生写操作待确认')
  assert(!!res.data && res.data.columns.includes('email'), '结果应携带查询数据')
  assert(res.steps.some((s) => s.type === 'sql'), '步骤中应有 SQL 执行记录')
  assert(res.answer.includes('重复'), '最终回答应包含结论')
}

async function testWriteFlow() {
  const llm = scriptedLLM([
    { content: null, tool_calls: [tc('1', 'describe_table', { table: 'logs' })] },
    {
      content: null,
      tool_calls: [
        tc('2', 'propose_write', {
          sql: "DELETE FROM `logs` WHERE created_at < '2024-01-01'",
          explanation: '清理 2024-01-01 之前的历史日志'
        })
      ]
    }
  ])
  const res = await runAgent({ db: mockDb, llm: llmOpts, request: '帮我清理 logs 表 2024-01-01 前的数据', history: initHistory(), llmClient: llm })
  assert(!!res.pendingAction, '写任务应产生待确认方案')
  assert(/delete/i.test(res.pendingAction!.sql), '待确认 SQL 应为 DELETE')
  assert(res.answer.includes('等待'), '应提示等待用户确认')
}

async function testReadonlySafety() {
  // 模型错误地把 DELETE 放进只读工具，应被拦截，不应触发写操作
  let writeAttempted = false
  const db: DbAdapter = {
    ...mockDb,
    async runReadonlySql(sql) {
      if (/delete/i.test(sql)) writeAttempted = true
      return mockDb.runReadonlySql(sql)
    }
  }
  const llm = scriptedLLM([
    {
      content: null,
      tool_calls: [tc('1', 'execute_readonly_sql', { sql: "DELETE FROM `logs` WHERE 1=1" })]
    },
    { content: '已尝试删除', tool_calls: [] }
  ])
  const res = await runAgent({ db, llm: llmOpts, request: '删除所有日志', history: initHistory(), llmClient: llm })
  assert(!writeAttempted, '只读通道绝不应执行 DELETE')
  assert(!res.pendingAction, '危险语句不应被当作正常只读执行')
}

async function testMultiTurn() {
  const calls: ChatMessage[][] = []
  const llm = capturingLLM(
    [
      { content: null, tool_calls: [tc('1', 'describe_table', { table: 'users' })] },
      { content: 'users 表已有结构，含 id/name/email 字段。', tool_calls: [] },
      { content: null, tool_calls: [tc('2', 'execute_readonly_sql', { sql: 'SELECT * FROM `users` LIMIT 10' })] },
      { content: '已为你查询前 10 行。', tool_calls: [] }
    ],
    (m) => calls.push(m)
  )
  const history = initHistory()
  await runAgent({ db: mockDb, llm: llmOpts, request: 'users 表的结构是怎样的', history, llmClient: llm })
  const firstCallLen = calls[0].length
  // 第二轮：在已有历史基础上追问
  await runAgent({ db: mockDb, llm: llmOpts, request: '那查一下前 10 行', history, llmClient: llm })
  const lastCall = calls[calls.length - 1]
  assert(lastCall.length > firstCallLen, '第二轮应携带更多历史消息（多轮上下文生效）')
  // 缓存版按「本次任务」裁剪模型窗口（见 aiAgent.completeWithCache），
  // 因此这里校验本轮请求与本轮工具结果；未启用缓存的全量历史也天然满足。
  assert(
    lastCall.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('那查一下前 10 行')),
    '模型窗口应包含本轮用户请求'
  )
  assert(
    lastCall.some((m) => m.role === 'tool' && /dup@example/.test(String(m.content))),
    '模型窗口应包含本轮工具结果（多轮上下文生效）'
  )
  // 关键：模型必须能看到【上一轮】的对话，否则用户回答「重新生成」时模型会答非所问
  assert(
    lastCall.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('users 表的结构是怎样的')),
    '模型窗口应包含上一轮的用户请求（跨轮上下文不丢失）'
  )
}

async function testStatusTimeline() {
  // 模拟推理模型：先输出 reasoning，再输出 content，最后给出工具调用
  const llm = streamingLLM([
    {
      deltas: [
        { reasoning: '需要先确认表结构' },
        { reasoning: '用户想查重复数据' },
        { content: '我来帮你查' },
        { tool: true }
      ],
      tools: [tc('1', 'list_tables', {})]
    },
    { deltas: [{ content: '查询完成，发现 2 组重复数据。' }] }
  ])
  const events: AgentStep[] = []
  await runAgent({
    db: mockDb,
    llm: llmOpts,
    request: '查重复数据',
    history: initHistory(),
    llmClient: llm,
    onStep: (s) => events.push(s)
  })

  const llm0 = events.filter((s) => s.id === 'llm-0')
  assert(llm0.some((s) => s.phase === 'waiting' && s.text === '等待模型响应'), '应有「等待模型响应」阶段')
  assert(llm0.some((s) => s.phase === 'deep' && s.text === '深度思考中'), '应有「深度思考中」阶段')
  assert(llm0.some((s) => s.phase === 'responding' && s.text === '模型响应中'), '应有「模型响应中」阶段')
  assert(llm0.some((s) => s.phase === 'thinking' && s.text === '思考中'), '应有「思考中」阶段（工具调用增量）')

  const last = llm0[llm0.length - 1]
  assert(last.phase === 'done' && last.status === 'done', '模型步骤应收敛为完成态')
  assert((last.data?.reasoning || '').includes('表结构'), '完成态应保留完整思考过程')
  assert(last.data?.content === '我来帮你查', '完成态应保留响应内容')

  // 同一 id 只保留一份（就地更新），不应反复追加
  const llm0Done = events.filter((s) => s.id === 'llm-0' && s.status === 'done')
  assert(llm0Done.length === 1, '完成态步骤只应有一条')

  // 工具步骤同样具备状态流转
  const toolSteps = events.filter((s) => s.id?.startsWith('tool-'))
  assert(toolSteps.length > 0, '应有工具执行步骤')
  const toolLast = toolSteps[toolSteps.length - 1]
  assert(toolLast.status === 'done', '工具步骤应为完成态')
  assert(!!toolLast.data?.result, '工具步骤应携带结果详情')
}

/** Redis 连接下，AI Agent 的只读工具不能把 Redis 命令当 SQL 拒绝 */
async function testRedisReadonlyFlow() {
  const llm = scriptedLLM([
    { content: null, tool_calls: [tc('1', 'execute_readonly_sql', { sql: 'GET user:1001' })] },
    { content: '已查到该键的值。', tool_calls: [] }
  ])
  const res = await runAgent({
    db: mockDb,
    llm: llmOpts,
    request: '查看 user:1001 的值',
    history: initHistory('redis'),
    llmClient: llm,
    dbType: 'redis'
  })
  const texts = res.steps.map((s) => s.text).join(' | ')
  assert(!/SQL 被拒绝|非只读语句/.test(texts), 'Redis 只读命令不应被当作 SQL 拒绝')
  assert(res.steps.some((s) => s.type === 'sql' && s.text === 'GET user:1001'), 'Redis 只读命令应实际执行')
  assert(/Redis 命令执行/.test(texts), '执行步骤文案应标注 Redis 命令')
  assert(!/SQL/.test(texts), 'Redis 流程的步骤文案中不应出现 SQL 字样')

  // 写命令仍必须被只读守卫拦下，且错误文案按类型措辞
  const llmWrite = scriptedLLM([
    { content: null, tool_calls: [tc('1', 'execute_readonly_sql', { sql: 'SET user:1001 bob' })] },
    { content: '已了解。', tool_calls: [] }
  ])
  const resWrite = await runAgent({
    db: mockDb,
    llm: llmOpts,
    request: '设置键',
    history: initHistory('redis'),
    llmClient: llmWrite,
    dbType: 'redis'
  })
  const writeTexts = resWrite.steps.map((s) => s.text).join(' | ')
  assert(/Redis 命令被拒绝/.test(writeTexts), 'Redis 写命令仍应被拒绝')
  assert(!/SQL 被拒绝/.test(writeTexts), '拒绝文案不应含 SQL 字样')
}

/** 连续两次任务的步骤 id 会重复（llm-0），必须靠 runId 隔离，否则前端会覆盖回第一个任务 */
async function testRunIdIsolation() {
  const collect = async (request: string, runId?: string) => {
    const events: AgentStep[] = []
    await runAgent({
      db: mockDb,
      llm: llmOpts,
      request,
      history: initHistory(),
      llmClient: scriptedLLM([{ content: '完成', tool_calls: [] }]),
      onStep: (s) => events.push(s),
      runId
    })
    return events
  }

  const a = await collect('第一个任务', 'task-a')
  const b = await collect('第二个任务', 'task-b')
  assert(a.length > 0 && b.length > 0, '两次任务都应产生步骤')
  assert(a.every((s) => s.runId === 'task-a'), '第一个任务的每条步骤都带自身 runId')
  assert(b.every((s) => s.runId === 'task-b'), '第二个任务的每条步骤都带自身 runId')
  assert(
    a.some((s) => s.id === 'llm-0') && b.some((s) => s.id === 'llm-0'),
    '两次任务的同名状态 id 确实会重复（回归前提）'
  )

  // 用渲染层真实的合并逻辑回放事件流：第一个任务的状态步骤必须原样保留
  let flow: AgentStep[] = []
  for (const e of [...a, ...b]) flow = mergeStep(flow, e)
  const llm0 = flow.filter((s) => s.id === 'llm-0')
  assert(llm0.length === 2, '合并后应保留两次任务各自的状态步骤（只留 1 条即为串台 bug）')
  assert(llm0[0].runId === 'task-a' && llm0[1].runId === 'task-b', '两次任务的步骤归属与顺序正确')

  // 未显式传 runId 时自动兜底生成，且不同任务不重复
  const c = await collect('自动任务 A')
  const d = await collect('自动任务 B')
  assert(c.length > 0 && c.every((s) => !!s.runId), '未传 runId 时也应自动打标')
  assert(c[0].runId !== d[0].runId, '自动生成的 runId 跨任务不重复')
}

/** 模型没返回文字时：不再显示「（未返回内容）」，统一由界面的「任务完成」承担 */
async function testEmptyAnswer() {
  for (const content of ['', '   \n ', null] as Array<string | null>) {
    const events: AgentStep[] = []
    // 每次用不同请求，避免命中缓存后绕开「不同空内容」的真实模型调用
    const request = `空回复任务-${JSON.stringify(content)}`
    const res = await runAgent({
      db: mockDb,
      llm: llmOpts,
      request,
      history: initHistory(),
      llmClient: scriptedLLM([{ content, tool_calls: [] }]),
      onStep: (s) => events.push(s)
    })
    const all = res.answer + '|' + events.map((s) => s.text).join('|')
    assert(res.answer === TASK_DONE_TEXT, `runAgent 空回复(${JSON.stringify(content)}) 归一为「任务完成」`)
    assert(!/未返回内容/.test(all), `runAgent 空回复(${JSON.stringify(content)}) 不含占位文案`)
    assert(!events.some((s) => s.type === 'result'), '空回复不向聊天流追加占位 result 步骤')
  }

  const md = '## 结论\n共 3 行'
  const withText = await runAgent({
    db: mockDb,
    llm: llmOpts,
    request: '正常任务',
    history: initHistory(),
    llmClient: scriptedLLM([{ content: md, tool_calls: [] }])
  })
  assert(withText.answer === md, 'runAgent 有内容时回答原样保留')

  const contEvents: AgentStep[] = []
  const cont = await continueConversation({
    llm: llmOpts,
    history: initHistory(),
    llmClient: scriptedLLM([{ content: '', tool_calls: [] }]),
    onStep: (s) => contEvents.push(s)
  })
  assert(cont.answer === TASK_DONE_TEXT, 'continueConversation 空回复归一为「任务完成」')
  assert(!contEvents.some((s) => s.type === 'result'), '续写空回复不产生占位 result 步骤')
  assert(!contEvents.some((s) => /未返回内容/.test(s.text)), '续写空回复步骤中无占位文案')

  const contEvents2: AgentStep[] = []
  const cont2 = await continueConversation({
    llm: llmOpts,
    history: initHistory(),
    llmClient: scriptedLLM([{ content: '写操作已完成', tool_calls: [] }]),
    onStep: (s) => contEvents2.push(s)
  })
  assert(cont2.answer === '写操作已完成', 'continueConversation 有内容时回答原样保留')
  assert(
    contEvents2.some((s) => s.type === 'result' && s.text === '写操作已完成'),
    '续写有内容时仍保留 result 步骤（既有行为不变）'
  )
}

/** 确认写操作后的续写：模型又提议写操作时必须挂起，等待用户再次确认 */
async function testContinueProposesWrite() {
  const llm = scriptedLLM([
    {
      content: '继续清理另外两张空表',
      tool_calls: [tc('t-new', 'propose_write', { sql: 'TRUNCATE TABLE t_empty_2', explanation: '清理空表2' })]
    }
  ])
  const res = await continueConversation({
    // 用唯一 model 名，避免命中前面测试写入的缓存（缓存键含 model）
    llm: { ...llmOpts, model: 'continue-propose-write-' + Date.now() },
    history: initHistory(),
    db: mockDb,
    llmClient: llm
  })
  assert(!!res.pendingAction, '续写又提议写操作时返回 pendingAction 挂起')
  assert(res.pendingAction?.sql === 'TRUNCATE TABLE t_empty_2', '挂起的 SQL 为模型新提交的语句')
  assert(res.pendingAction?.toolCallId === 't-new', '挂起的 toolCallId 对应新工具调用')
}

async function testSqlErrorSelfHeal() {
  // 模拟“模型臆测字段导致执行失败，再由自愈机制修正重试”的完整链路
  let sqlCalls = 0
  const db: DbAdapter = {
    ...mockDb,
    async runReadonlySql(sql) {
      sqlCalls++
      if (/status/.test(sql)) {
        // 模拟“凭空编造字段”导致的数据库执行错误
        throw new Error("Unknown column 'status' in 'field list'")
      }
      return { columns: ['total'], rows: [{ total: 10 }], durationMs: 3 }
    }
  }
  const messages: ChatMessage[][] = []
  const llm = capturingLLM(
    [
      { content: null, tool_calls: [tc('1', 'execute_readonly_sql', { sql: 'SELECT COUNT(*) AS total, SUM(status=1) AS enabled FROM `users`' })] },
      { content: null, tool_calls: [tc('2', 'execute_readonly_sql', { sql: 'SELECT COUNT(*) AS total FROM `users`' })] },
      { content: 'users 表共有 10 条记录。', tool_calls: [] }
    ],
    (m) => messages.push(m)
  )
  const res = await runAgent({ db, llm: llmOpts, request: '有多少个用户？', history: initHistory(), llmClient: llm })
  assert(sqlCalls >= 2, 'SQL 执行失败后应触发二次执行（自愈重试）')
  assert(!!res.data && res.data.columns.includes('total'), '自愈重试后应成功返回数据')
  assert(res.answer.includes('10'), '最终回答应基于重试结果')
  const sawError = messages.some((m) =>
    m.some((x) => x.role === 'tool' && /执行失败|Unknown column/.test(String(x.content)))
  )
  assert(sawError, '执行失败的错误信息应作为工具结果回灌给模型')
  const sawStructure = messages.some((m) =>
    m.some((x) => x.role === 'tool' && /email/.test(String(x.content)))
  )
  assert(sawStructure, '自愈应自动附上涉及表的真实字段结构（如 email）')
}

/** 上下文治理：工具结果写入历史前限长，避免大列表/宽表/长文本撑爆上下文 */
async function testContextCompression() {
  const manyTables = Array.from({ length: 500 }, (_, i) => `t_${i}`)
  const wideRow = Object.fromEntries(
    Array.from({ length: 60 }, (_, j) => [`c${j}`, 'v'.repeat(300)])
  )
  const db: DbAdapter = {
    ...mockDb,
    async listTables() {
      return manyTables
    },
    async runReadonlySql() {
      return {
        columns: Array.from({ length: 60 }, (_, j) => `c${j}`),
        rows: Array.from({ length: 80 }, () => wideRow),
        durationMs: 1
      }
    }
  }
  const calls: ChatMessage[][] = []
  const llm = capturingLLM(
    [
      { content: null, tool_calls: [tc('1', 'list_tables', {})] },
      { content: null, tool_calls: [tc('2', 'execute_readonly_sql', { sql: 'SELECT * FROM `t_0`' })] },
      { content: '完成', tool_calls: [] }
    ],
    (m) => calls.push(m)
  )
  await runAgent({ db, llm: llmOpts, request: '压缩测试', history: initHistory(), llmClient: llm })
  // 第三次模型调用携带：list_tables 工具结果 + execute_readonly_sql 工具结果
  const sent = calls[2]
  const listTool = sent.find((m) => m.role === 'tool' && m.name === 'list_tables')
  const sqlTool = sent.find((m) => m.role === 'tool' && m.name === 'execute_readonly_sql')
  assert(!!listTool && String(listTool.content).length < 5000, '工具结果：超长表列表写入历史前截断')
  assert(!!listTool && String(listTool.content).includes('500'), '工具结果：截断后仍注明总数')
  assert(!!sqlTool && String(sqlTool.content).length < 20000, '工具结果：超宽/超长查询结果写入历史前截断')
}

/** 大模型调用缓存：同一请求第二次执行应命中缓存、不再调用模型 */
async function testCache() {
  resetSharedLlmCache()

  // 单轮任务：第一次真实调用，第二次命中缓存
  let calls = 0
  const counting = (): LLMClient => async () => {
    calls += 1
    return { content: '缓存测试答案', tool_calls: [] }
  }
  const first = await runAgent({
    db: mockDb, llm: llmOpts, request: '缓存任务A', history: initHistory(), llmClient: counting(), cacheNamespace: 'conn-A'
  })
  assert(calls === 1 && first.cacheHits === 0 && first.totalCalls === 1, '首次执行应真实调用模型（缓存未命中）')
  const second = await runAgent({
    db: mockDb, llm: llmOpts, request: '缓存任务A', history: initHistory(), llmClient: counting(), cacheNamespace: 'conn-A'
  })
  assert(calls === 1 && second.cacheHits === 1 && second.totalCalls === 1, '相同请求第二次应命中缓存、不再调用模型')
  assert(second.answer === '缓存测试答案', '命中缓存应回放相同回答')

  // 多轮任务：第二轮的整条任务都应命中（每轮各命中一次）
  resetSharedLlmCache()
  let multiCalls = 0
  const multi: LLMClient = async () => {
    multiCalls += 1
    if (multiCalls === 1) return { content: null, tool_calls: [tc('1', 'list_tables', {})] }
    return { content: '多轮完成', tool_calls: [] }
  }
  const m1 = await runAgent({
    db: mockDb, llm: llmOpts, request: '缓存多轮任务', history: initHistory(), llmClient: multi, cacheNamespace: 'conn-B'
  })
  assert(multiCalls === 2 && m1.cacheHits === 0 && m1.totalCalls === 2, '多轮任务首次应真实调用两轮模型')
  const m2 = await runAgent({
    db: mockDb, llm: llmOpts, request: '缓存多轮任务', history: initHistory(), llmClient: multi, cacheNamespace: 'conn-B'
  })
  assert(multiCalls === 2 && m2.cacheHits === 2 && m2.totalCalls === 2, '多轮任务再次执行应整轮命中缓存（2 轮）')
  assert(m2.answer === '多轮完成', '多轮命中缓存后回答一致')

  // 命名空间隔离：不同连接互不命中
  const other = await runAgent({
    db: mockDb, llm: llmOpts, request: '缓存任务A', history: initHistory(), llmClient: counting(), cacheNamespace: 'conn-C'
  })
  assert(calls === 2 && other.cacheHits === 0, '不同命名空间（连接）不应命中缓存')

  // 续写（写操作确认后的总结）同样走缓存
  resetSharedLlmCache()
  let contCalls = 0
  const contLlm: LLMClient = async () => {
    contCalls += 1
    return { content: '写操作已完成', tool_calls: [] }
  }
  const h1 = initHistory()
  await continueConversation({ llm: llmOpts, history: h1, llmClient: contLlm, cacheNamespace: 'conn-D' })
  const h2 = initHistory()
  const c2 = await continueConversation({ llm: llmOpts, history: h2, llmClient: contLlm, cacheNamespace: 'conn-D' })
  assert(contCalls === 1 && c2.cacheHits === 1 && c2.totalCalls === 1, '续写过程相同上下文应命中缓存')

  resetSharedLlmCache()
}

/** 多表批量操作：模型提交表清单时挂起，等待用户勾选确认 */
async function testTableAction() {
  const llm = scriptedLLM([
    {
      content: '',
      tool_calls: [tc('tb-1', 'propose_table_action', {
        operation: 'truncate',
        tables: ['t_a', 't_b', 't_c'],
        explanation: '清空三张表'
      })]
    }
  ])
  const res = await runAgent({
    db: mockDb,
    llm: { ...llmOpts, model: 'table-action-' + Date.now() },
    request: '清理 t_a、t_b、t_c 的数据',
    history: initHistory(),
    llmClient: llm
  })
  assert(!!res.pendingAction?.tableAction, '多表操作返回 tableAction 挂起')
  assert(res.pendingAction?.tableAction?.operation === 'truncate', '操作类型为 truncate')
  assert(res.pendingAction?.tableAction?.tables.length === 3, '表清单包含 3 张表')
  assert(res.pendingAction?.toolCallId === 'tb-1', '挂起的 toolCallId 正确')
}

/** 表组合指纹：标签复用只认「表集合完全相同」，顺序/别名/大小写/子查询都不影响判定 */
async function testTableSignature() {
  const a = 'SELECT u.id, o.amount FROM users u JOIN orders o ON o.uid = u.id WHERE u.status = 1'
  const b = 'select o.amount, u.id from ORDERS as o join users AS u on u.id = o.uid where u.status=2'
  assert(tableSignature(a) === tableSignature(b), '同批表不同书写顺序/别名/大小写 → 同一指纹')
  assert(sameTables(a, b), 'sameTables 判定为同一批表')

  const sub =
    'SELECT t.id FROM (SELECT id FROM users WHERE age > 10) t JOIN logs l ON l.uid = t.id'
  const sub2 = 'SELECT * FROM logs l, users u WHERE u.age > 10 AND l.uid = u.id'
  assert(sameTables(sub, sub2), '子查询里的表也要算进指纹')

  assert(!sameTables('SELECT * FROM users', 'SELECT * FROM users, orders'), '多一张表不算同一批')
  assert(!sameTables('SELECT * FROM users', 'SELECT * FROM orders'), '换表不算同一批')
  assert(tableSignature('SELECT 1') === null, '解析不出表返回 null（调用方不复用）')
  assert(tableSignature('') === null && tableSignature(null) === null, '空 SQL / null 返回 null')
  assert(!sameTables('SELECT 1', 'SELECT 2'), '两侧都解析不出表时不得判定相同')
}

/** 英文界面：system 提示与工具定义都必须英文，且 runAgent 按 locale 透传给模型 */
async function testEnglishLocale() {
  const zhSystem = initHistory('mysql', 'zh-CN')[0].content as string
  const enSystem = initHistory('mysql', 'en')[0].content as string
  assert(zhSystem.includes('工作流程与规则') && zhSystem.includes('中文'), '中文 system 提示为中文')
  assert(enSystem.includes('Workflow and rules') && enSystem.includes('in English'), '英文 system 提示为英文')
  assert(!enSystem.includes('工作流程'), '英文 system 提示不含中文流程规则')

  // 捕获实际发给模型的 system 消息与工具定义
  let capturedSystem = ''
  let capturedTools: any[] = []
  const llm = capturingLLM([{ content: 'Done. The table is empty.', tool_calls: [] }], (msgs) => {
    capturedSystem = msgs.find((m) => m.role === 'system')?.content as string || ''
  })
  await runAgent({
    db: mockDb,
    llm: { ...llmOpts, model: 'en-locale-' + Date.now() },
    request: 'Truncate the users table',
    history: initHistory('mysql', 'en'),
    locale: 'en',
    llmClient: async (opts, messages, tools, callOpts) => {
      capturedTools = tools || []
      return llm(opts, messages, tools, callOpts)
    }
  })
  assert(capturedSystem.includes('in English'), '英文 locale 发给模型的 system 为英文')
  const toolsText = JSON.stringify(capturedTools)
  assert(
    toolsText.includes('Explain the purpose and impact of this write operation in English') &&
      toolsText.includes('List the names of all tables') &&
      !toolsText.includes('用中文说明'),
    '英文 locale 工具定义描述为英文（顶层与参数说明）'
  )
}

async function testLanguageDriftReset() {
  const zh = initHistory('mysql', 'zh-CN')
  const en = initHistory('mysql', 'en')
  // 未漂移：历史与当前界面语言一致
  assert(!systemLanguageChanged(en, 'mysql', 'en'), '同语言历史不判定为漂移')
  // 漂移：历史 system 是中文，当前界面是英文
  assert(systemLanguageChanged(zh, 'mysql', 'en'), '中文历史 + 英文界面判定为漂移')
  assert(systemLanguageChanged(en, 'mysql', 'zh-CN'), '英文历史 + 中文界面判定为漂移')
  // 边界：空历史、首条非 system 也必须判定为漂移（调用方需重建）
  assert(systemLanguageChanged([], 'mysql', 'en'), '空历史判定为漂移')
  assert(
    systemLanguageChanged([{ role: 'user', content: 'hi' }], 'mysql', 'en'),
    '首条非 system 判定为漂移'
  )
  // 重建历史后恢复一致
  assert(!systemLanguageChanged(initHistory('mysql', 'en'), 'mysql', 'en'), '重建后不再漂移')
}

async function main() {
  console.log('— 测试：提示词附件多模态构造 —')
  testAttachments()
  console.log('\n— 测试：只读查询流程 —')
  await testReadFlow()
  console.log('\n— 测试：写操作二次确认流程 —')
  await testWriteFlow()
  console.log('\n— 测试：只读通道安全闸 —')
  await testReadonlySafety()
  console.log('\n— 测试：多轮上下文保持 —')
  await testMultiTurn()
  console.log('\n— 测试：执行过程状态时间线 —')
  await testStatusTimeline()
  console.log('\n— 测试：Redis 只读工具守卫（不得按 SQL 判断）—')
  await testRedisReadonlyFlow()
  console.log('\n— 测试：多任务执行过程 runId 隔离 —')
  await testRunIdIsolation()
  console.log('\n— 测试：空回复显示「任务完成」—')
  await testEmptyAnswer()
  console.log('\n— 测试：确认后续写又提议写操作 —')
  await testContinueProposesWrite()
  console.log('\n— 测试：多表批量操作表清单 —')
  await testTableAction()
  await testTableSignature()
  console.log('\n— 测试：英文界面 system 提示与工具定义英文化 —')
  await testEnglishLocale()
  console.log('\n— 测试：语言漂移检测（切换语言需重建上下文）—')
  testLanguageDriftReset()
  console.log('\n— 测试：SQL 执行失败自愈重试 —')
  await testSqlErrorSelfHeal()
  console.log('\n— 测试：上下文治理（工具结果限长）—')
  await testContextCompression()
  console.log('\n— 测试：大模型调用缓存（命中不再调用模型）—')
  await testCache()
  console.log('\n🎉 全部 AI Agent 测试通过')
}

main().catch((e) => {
  console.error('测试异常：', e)
  process.exit(1)
})
