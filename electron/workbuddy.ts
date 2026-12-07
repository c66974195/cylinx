/**
 * WorkBuddy 模型清单与凭据（纯逻辑，主进程使用）。
 *
 * 数据来自 WorkBuddy（CodeBuddy / copilot.tencent.com）上游的 `/v3/config`，
 * 凭据来自本机已登录账号（DSH 插件写入的 workbuddy-vault，或 WorkBuddy 桌面端
 * 的 .workbuddy-auth.json）。请求形状与字段解析参考 dsh-connect-workbuddy
 * （MIT，Copyright © 2026 Corrine Hu / 项目作者），在此保留其版权与许可证归属。
 *
 * 实测结论（2026-11）：
 * - `/v3/config` 只需 `Authorization: Bearer <accessToken>` 即可读取模型目录；
 * - `/v2/chat/completions` **只支持流式**（非流式返回 code 11101），
 *   且最小头（Bearer + Content-Type）即可调用成功；
 * - 因此 Cylinx 现有 OpenAI 兼容调用链把 baseURL 设为 `.../v2` 即可直接复用。
 */

import os from 'node:os'
import type { ModelBadge } from '../src/types'
import path from 'node:path'
import fsSync from 'node:fs'
import { createHash, createDecipheriv } from 'node:crypto'
import { execFileSync } from 'node:child_process'

/** WorkBuddy 上游地址 */
export const WORKBUDDY_CN_CHAT_BASE = 'https://www.workbuddy.cn/v2'
export const WORKBUDDY_GLOBAL_CHAT_BASE = 'https://www.workbuddy.ai/v2'/** 配置接口路径（CN 失败时回退到旧版个人模型目录） */
export const WORKBUDDY_CONFIG_PATH = '/v3/config'
export const WORKBUDDY_MODELS_CATALOG_PATH = '/v2/enterprises/personal/models'
/** 上游客户端标识（读配置用 app 通道的 UA，内容更全） */
export const WORKBUDDY_PRODUCT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0'
export const WORKBUDDY_APP_UA = 'WorkBuddy/5.8.3'

/** DSH 家目录（凭据 vault 所在）；缺省 ~/.dsh */
export function dshHome(): string {
  const v = process.env.DSH_HOME
  return v && v.trim() ? v : path.join(os.homedir(), '.dsh')
}

export interface WorkbuddyCredential {
  /** 账号 id（vault 文件名 / accountId） */
  accountId: string
  accessToken: string
  refreshToken: string
  /** access token 过期时间（秒） */
  expiresAt: number
  domain: string
  uid: string
  nickname: string
  source: string
}

export interface WorkbuddyModelInfo {
  id: string
  name: string
  contextWindow: number
  maxOutput: number
  credits: string
  supportsImages: boolean
  supportsToolCall: boolean
  description: string
  /** 是否为路由器（auto 之类，由网关决定实际模型） */
  router: boolean
  /** 模型状态标签（限时免费 / 夜间折扣 / 订阅优先 …），已按当前时间与上游规则过滤 */
  badges: ModelBadge[]
  /** 官方模型图标（上游提供才有），缺省时界面用统一默认图标 */
  iconUrl: string
}

export type { ModelBadge } from '../src/types'

const DEFAULT_CTX = 256000
const DEFAULT_OUTPUT = 32000
/** 每个模型最多展示的状态标签数 */
const MAX_BADGES = 2

/** 按域判断走 CN 还是 Global 上游 */
export function chatBaseOf(domain: string): string {
  const d = (domain || '').toLowerCase()
  if (d.includes('copilot.tencent.com') || d.includes('workbuddy.cn') || d.includes('codebuddy.cn')) {
    return WORKBUDDY_CN_CHAT_BASE
  }
  return WORKBUDDY_GLOBAL_CHAT_BASE
}

/**
 * 不含 `/v2` 的站点 origin。
 * 配置目录与刷新接口挂在 origin 下（`/v3/config`、`/v2/plugin/auth/token/refresh`），
 * 而模型调用才是 `{origin}/v2/chat/completions`——两者不能混用同一个 base。
 */
export function originOf(domain: string): string {
  const d = (domain || '').toLowerCase()
  if (d.includes('codebuddy.ai')) return 'https://www.codebuddy.ai'
  if (d.includes('workbuddy.ai')) return 'https://www.workbuddy.ai'
  // copilot.tencent.com / www.workbuddy.cn / *.workbuddy.cn 均属 CN 区
  return 'https://www.workbuddy.cn'
}

// —— 桌面端凭据（含 5.6.0+ 加密字段解密） ——
// 逻辑参考 dsh-connect-workbuddy（MIT，Copyright (c) 2026 Corrine Hu / dingminhua），
// 请求形状与 AAD 转录逐字对齐，否则 GCM 标签无法通过。

const FRAMING_CODE = { file: 1, field: 2, record: 3, stream: 4 } as const
const STANDARD_FORMAT_ID = {
  file: 'WBEF1',
  field: 'WBEV1',
  record: 'WBER1',
  stream: 'WBES1'
} as const
const AAD_DOMAIN = Buffer.from('WB-AAD\0', 'ascii')
const SYMMETRIC_SCHEME = 'sym-v1'
const WORKBUDDY_APP_EXECUTABLE_ENV = 'WORKBUDDY_APP_EXECUTABLE'
const KEY_FETCH_TIMEOUT_MS = 10000
const AT_REST_KEY_FAILURE_TTL_MS = 60000
const WORKBUDDY_LIVE_FILENAMES = ['workbuddy-desktop.info', 'workbuddy-desktop-ai.info']

function encodeUint32(value: number): Buffer {
  const bytes = Buffer.allocUnsafe(4)
  bytes.writeUInt32BE(value)
  return bytes
}

function encodeLengthPrefixed(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8')
  return Buffer.concat([encodeUint32(bytes.length), bytes])
}

/** 加密字段 FIELD 框的 AAD 转录（与桌面端逐字一致） */
export function fieldAad(keyId: string, suite: number, scheme: string = SYMMETRIC_SCHEME): Buffer {
  if (!/^[0-9a-f]{16}$/.test(keyId)) throw new Error('workbuddy: envelope keyId is malformed')
  return Buffer.concat([
    AAD_DOMAIN,
    Buffer.from([1]),
    encodeLengthPrefixed(STANDARD_FORMAT_ID.field),
    encodeLengthPrefixed(scheme),
    encodeUint32(suite),
    encodeLengthPrefixed(keyId),
    Buffer.from([FRAMING_CODE.field]),
    Buffer.from([0]),
    Buffer.from([0])
  ])
}

/** 是否为桌面端加密字段信封 */
export function isEncryptedFieldWrapper(value: any): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value).sort()
  return (
    keys.length === 2 &&
    keys[0] === '$wbEncrypted' &&
    keys[1] === 'envelope' &&
    value['$wbEncrypted'] === 1 &&
    typeof value['envelope'] === 'string'
  )
}

export function deriveAtRestKeyId(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

/** 从桌面端 key payload 推导 32 字节字段密钥（哈希 base64 文本，不是解码字节） */
export function deriveAtRestKey(payloadJson: string): Buffer {
  let payload: any
  try {
    payload = JSON.parse(payloadJson)
  } catch {
    throw new Error('workbuddy: at-rest key payload is not valid JSON')
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('workbuddy: at-rest key payload is not an object')
  }
  const secret = payload['atRestSecretKey']
  if (typeof secret !== 'string' || secret === '') {
    throw new Error('workbuddy: at-rest key payload carries no atRestSecretKey')
  }
  return createHash('sha256').update(secret, 'utf8').digest()
}

/** 打开一个加密字段；密钥 / 转录不匹配时抛错，绝不退化成残缺 token */
export function openEncryptedField(field: { envelope: string }, key: Buffer): string {
  let envelope: any
  try {
    envelope = JSON.parse(Buffer.from(field.envelope, 'base64').toString('utf8'))
  } catch {
    throw new Error('workbuddy: encrypted field envelope is not valid JSON')
  }
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
    throw new Error('workbuddy: encrypted field envelope is not an object')
  }
  const suite = envelope['suite']
  const keyId = envelope['keyId']
  const nonce = envelope['nonce']
  const authTag = envelope['authTag']
  const ciphertext = envelope['ciphertext']
  if (typeof suite !== 'number' || typeof keyId !== 'string') {
    throw new Error('workbuddy: encrypted field envelope is missing suite or keyId')
  }
  if (typeof nonce !== 'string' || typeof authTag !== 'string' || typeof ciphertext !== 'string') {
    throw new Error('workbuddy: encrypted field envelope is missing nonce, authTag or ciphertext')
  }
  const expectedKeyId = deriveAtRestKeyId(key)
  if (keyId !== expectedKeyId) {
    throw new Error(`workbuddy: encrypted field belongs to key ${keyId}, not the available key ${expectedKeyId}`)
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'), { authTagLength: 16 })
  decipher.setAAD(fieldAad(keyId, suite))
  decipher.setAuthTag(Buffer.from(authTag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8')
}

/** 读取一个字段：明文直接返回；加密信封在拿到密钥时解密 */
function credentialField(value: any, key: Buffer | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (!isEncryptedFieldWrapper(value)) return undefined
  if (key === undefined) return undefined
  return openEncryptedField(value, key)
}

function optionalCredentialField(value: any, key: Buffer | undefined): string | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value
  if (!isEncryptedFieldWrapper(value)) return undefined
  if (key === undefined) return undefined
  try {
    return openEncryptedField(value, key)
  } catch {
    return undefined
  }
}

/** 过期时间可能是秒或毫秒，统一成毫秒 */
function expiryToMs(value: number): number {
  if (value <= 0) return 0
  return value > 0xe8d4a51000 ? value : value * 1000
}

function nonEmptyEnv(value: string | undefined): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function authFileName(file: string): string {
  const sep = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'))
  return sep === -1 ? file : file.slice(sep + 1)
}

function isLiveDesktopAuthFileName(name: string): boolean {
  return WORKBUDDY_LIVE_FILENAMES.includes(name)
}

interface ParsedAuth {
  accessToken: string
  refreshToken: string
  expiresAtMs: number
  lastRefreshAtMs?: number
  domain: string
  uid: string
  uin: string
  nickname: string
  filePath: string
  live: boolean
}

/** 解析桌面端 / vault 凭据文档（嵌套 auth/account 或扁平结构），必要时解密字段 */
function parseAuthDocument(text: string, filePath: string, atRestKey: Buffer | undefined): ParsedAuth | undefined {
  let doc: any
  try {
    doc = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return undefined
  const auth = doc.auth && typeof doc.auth === 'object' ? doc.auth : doc
  const identity = doc.account && typeof doc.account === 'object' ? doc.account : doc
  let accessToken: string | undefined
  let refreshToken: string | undefined
  try {
    accessToken = credentialField(auth['accessToken'], atRestKey)
    refreshToken = credentialField(auth['refreshToken'], atRestKey)
  } catch {
    return undefined
  }
  if (!accessToken) return undefined
  const expiresAtMs = typeof auth['expiresAt'] === 'number' ? expiryToMs(auth['expiresAt']) : 0
  const lastRefreshAtMs =
    typeof auth['lastRefreshTime'] === 'number' ? expiryToMs(auth['lastRefreshTime']) : undefined
  const nickname =
    optionalCredentialField(identity['displayName'], atRestKey) ||
    optionalCredentialField(identity['enterpriseUserName'], atRestKey) ||
    optionalCredentialField(identity['nickname'], atRestKey) ||
    ''
  const uin = optionalCredentialField(identity['uin'], atRestKey) || ''
  const uid = optionalCredentialField(identity['uid'], atRestKey) || uin
  const domain = optionalCredentialField(auth['domain'], atRestKey) || ''
  return {
    accessToken,
    refreshToken: refreshToken ?? '',
    expiresAtMs,
    ...(lastRefreshAtMs === undefined ? {} : { lastRefreshAtMs }),
    domain,
    uid,
    uin,
    nickname,
    filePath,
    live: isLiveDesktopAuthFileName(authFileName(filePath))
  }
}

/** 文档是否含加密字段（决定是否值得向桌面端索取密钥） */
function hasEncryptedCredentialFields(text: string): boolean {
  let doc: any
  try {
    doc = JSON.parse(text)
  } catch {
    return false
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return false
  const auth = doc.auth && typeof doc.auth === 'object' ? doc.auth : doc
  const identity = doc.account && typeof doc.account === 'object' ? doc.account : doc
  return (
    isEncryptedFieldWrapper(auth['accessToken']) ||
    isEncryptedFieldWrapper(auth['refreshToken']) ||
    isEncryptedFieldWrapper(identity['nickname']) ||
    isEncryptedFieldWrapper(identity['uin']) ||
    isEncryptedFieldWrapper(identity['uid']) ||
    isEncryptedFieldWrapper(identity['enterpriseId']) ||
    isEncryptedFieldWrapper(auth['domain'])
  )
}

/** 读取 bundle 内真实可执行文件名（WorkBuddy 的 CFBundleExecutable 是 Electron） */
function macosBundleExecutable(bundle: string): string | undefined {
  let plist: string
  try {
    plist = fsSync.readFileSync(path.join(bundle, 'Contents', 'Info.plist'), 'utf8')
  } catch {
    return undefined
  }
  const name = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1]?.trim()
  if (name === undefined || name === '' || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    return undefined
  }
  return path.join(bundle, 'Contents', 'MacOS', name)
}

/** 定位 WorkBuddy 桌面端可执行文件（用于索取 at-rest 字段密钥） */
function findWorkbuddyAppExecutable(): string | undefined {
  const explicit = nonEmptyEnv(process.env[WORKBUDDY_APP_EXECUTABLE_ENV])
  if (explicit && fsSync.existsSync(explicit)) return explicit
  const home = os.homedir()
  const candidates: string[] = []
  if (process.platform === 'win32') {
    const local = nonEmptyEnv(process.env.LOCALAPPDATA) || path.join(home, 'AppData', 'Local')
    const progFiles = nonEmptyEnv(process.env.ProgramFiles) || 'C:\\Program Files'
    const progFilesX86 = nonEmptyEnv(process.env['ProgramFiles(x86)']) || 'C:\\Program Files (x86)'
    for (const base of [local, progFiles, progFilesX86]) {
      candidates.push(path.join(base, 'Programs', 'WorkBuddy', 'WorkBuddy.exe'))
      candidates.push(path.join(base, 'WorkBuddy', 'WorkBuddy.exe'))
      candidates.push(path.join(base, 'Programs', 'WorkBuddyAI', 'WorkBuddyAI.exe'))
      candidates.push(path.join(base, 'WorkBuddyAI', 'WorkBuddyAI.exe'))
    }
  } else if (process.platform === 'darwin') {
    for (const name of ['WorkBuddy.app', 'WorkBuddy AI.app']) {
      const exe = macosBundleExecutable(path.join('/Applications', name))
      if (exe) candidates.push(exe)
    }
    try {
      for (const entry of fsSync.readdirSync('/Applications')) {
        if (!/workbuddy/i.test(entry) || !entry.endsWith('.app')) continue
        const exe = macosBundleExecutable(path.join('/Applications', entry))
        if (exe) candidates.push(exe)
      }
    } catch {
      /* /Applications 不可读时忽略 */
    }
  }
  return candidates.find((f) => fsSync.existsSync(f))
}

/** 让桌面端以 Node 模式调用原生绑定，取回 at-rest key payload */
function fetchAtRestKeyPayload(executable: string): string {
  const script =
    "try{process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())}" +
    'catch(e){process.exitCode=3;process.stderr.write(String(e&&e.message||e))}'
  const stdout = execFileSync(executable, ['-e', script], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    timeout: KEY_FETCH_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const payload = String(stdout || '').trim()
  if (!payload) throw new Error('workbuddy: desktop app returned an empty at-rest key payload')
  return payload
}

let cachedAtRestKey: Buffer | undefined
let atRestKeyFailedAt = 0

/**
 * 桌面端 at-rest 字段密钥（进程内缓存；失败 60s 内不重复探测）。
 * 拿不到时返回 undefined，调用方据此区分「未登录」与「已登录但读不出」。
 */
export function readAtRestKey(): Buffer | undefined {
  if (cachedAtRestKey) return cachedAtRestKey
  if (Date.now() - atRestKeyFailedAt < AT_REST_KEY_FAILURE_TTL_MS) return undefined
  const executable = findWorkbuddyAppExecutable()
  if (!executable) {
    atRestKeyFailedAt = Date.now()
    return undefined
  }
  try {
    cachedAtRestKey = deriveAtRestKey(fetchAtRestKeyPayload(executable))
    return cachedAtRestKey
  } catch {
    atRestKeyFailedAt = Date.now()
    return undefined
  }
}

/** 稳定账号 id：uin 优先，其次 uid / 昵称；与插件口径一致 */
function workbuddyAccountId(stable: string): string {
  return createHash('sha256').update(`workbuddy\0${stable}`).digest('hex').slice(0, 24)
}

/** 平台相关的桌面端凭据目录 */
function desktopAuthDirs(): string[] {
  const home = os.homedir()
  if (process.platform === 'darwin') {
    return [
      path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      path.join(home, 'Library', 'Application Support', 'WorkBuddy'),
      path.join(home, 'Library', 'Application Support', 'CodeBuddy'),
      path.join(home, '.workbuddy'),
      path.join(home, '.config', 'workbuddy')
    ]
  }
  if (process.platform === 'win32') {
    const local = nonEmptyEnv(process.env.LOCALAPPDATA) || path.join(home, 'AppData', 'Local')
    const roaming = nonEmptyEnv(process.env.APPDATA) || path.join(home, 'AppData', 'Roaming')
    return [
      path.join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      path.join(roaming, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      path.join(home, '.workbuddy'),
      path.join(home, '.config', 'workbuddy')
    ]
  }
  const config = nonEmptyEnv(process.env.XDG_CONFIG_HOME) || path.join(home, '.config')
  const data = nonEmptyEnv(process.env.XDG_DATA_HOME) || path.join(home, '.local', 'share')
  return [
    path.join(config, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    path.join(data, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
  ]
}

/** 旧版桌面端凭据文件候选（保留兼容） */
function legacyAuthFiles(): string[] {
  const home = os.homedir()
  const files = [
    path.join(home, 'Library', 'Application Support', 'WorkBuddy', '.workbuddy-auth.json'),
    path.join(home, 'Library', 'Application Support', 'CodeBuddy', '.workbuddy-auth.json'),
    path.join(home, '.workbuddy', '.workbuddy-auth.json'),
    path.join(home, '.config', 'workbuddy', '.workbuddy-auth.json'),
    path.join(home, '.codebuddy', '.workbuddy-auth.json')
  ]
  return files.filter((f) => {
    try {
      return fsSync.existsSync(f)
    } catch {
      return false
    }
  })
}

/** 桌面端凭据目录里的文件名白名单（vault 用的是另一套命名，不能共用） */
export function isDesktopAuthFileName(name: string): boolean {
  return /^workbuddy-desktop(?:-ai)?(?:[.].*)?\.info$/i.test(name) || name.startsWith('.workbuddy-auth')
}

/** 收集所有候选凭据文件（去重；live 文件标记出来） */
function collectAuthFiles(): Array<{ file: string; live: boolean }> {
  const out: Array<{ file: string; live: boolean }> = []
  const seen = new Set<string>()
  const addFile = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    out.push({ file, live: isLiveDesktopAuthFileName(authFileName(file)) })
  }
  /** accept 决定目录下哪些文件算凭据：桌面端按白名单，vault 接受全部 .json */
  const addDir = (dir: string, accept: (name: string) => boolean) => {
    let entries: string[] = []
    try {
      entries = fsSync.readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (!accept(name)) continue
      const full = path.join(dir, name)
      let stat: fsSync.Stats
      try {
        stat = fsSync.statSync(full)
      } catch {
        continue
      }
      if (!stat.isFile()) continue
      addFile(full)
    }
  }

  const explicit = process.env.WORKBUDDY_AUTH_FILE
  if (explicit) {
    try {
      const stat = fsSync.statSync(explicit)
      if (stat.isDirectory()) addDir(explicit, (n) => isDesktopAuthFileName(n) || n.endsWith('.json'))
      else if (stat.isFile()) addFile(explicit)
    } catch {
      /* 路径无效：忽略 */
    }
  }

  // DSH vault：$DSH_HOME/workbuddy-vault/<region>/<accountId>.json
  // 文件名是 accountId，不含 workbuddy 前缀，必须按 .json 全收，否则多账号只看得见一个。
  const vaultDir = path.join(dshHome(), 'workbuddy-vault')
  try {
    for (const region of fsSync.readdirSync(vaultDir)) {
      addDir(path.join(vaultDir, region), (n) => n.toLowerCase().endsWith('.json'))
    }
  } catch {
    // vault 不存在：忽略
  }

  for (const dir of desktopAuthDirs()) addDir(dir, isDesktopAuthFileName)
  for (const file of legacyAuthFiles()) addFile(file)
  return out
}

/**
 * 同一账号的多份凭据副本谁更新：
 * 1) 桌面端 live 文件优先于备份；
 * 2) 过期时间更晚的优先——**必须排在刷新时间之前**，否则会像本机这样：
 *    vault 里的有效副本（无 lastRefreshTime）被 9 月的过期备份（有 lastRefreshTime）顶掉，
 *    账号直接从列表里消失；
 * 3) 再比最近刷新时间。
 */
function isFresherDoc(candidate: ParsedAuth, incumbent: ParsedAuth): boolean {
  if (candidate.live !== incumbent.live) return candidate.live
  const aExp = candidate.expiresAtMs || 0
  const bExp = incumbent.expiresAtMs || 0
  if (aExp !== bExp) return aExp > bExp
  const a = candidate.lastRefreshAtMs ?? 0
  const b = incumbent.lastRefreshAtMs ?? 0
  if (a !== b) return a > b
  return false
}

/**
 * 自动发现本机可用的 WorkBuddy 凭据：
 * 1) 显式 WORKBUDDY_AUTH_FILE 指定的文件或目录；
 * 2) $DSH_HOME/workbuddy-vault/<region>/<account>.json；
 * 3) 桌面端凭据目录（含 Windows / macOS / Linux 平台约定）。
 * 5.6.0+ 桌面端会加密 token 字段，此时会向已安装的桌面端索取密钥后解密。
 * 返回按过期时间降序排列的候选（未过期的在前）。
 */
export async function discoverCredentials(): Promise<WorkbuddyCredential[]> {
  const files = collectAuthFiles()
  const parsed: ParsedAuth[] = []
  let atRestKey: Buffer | undefined
  let keyTried = false

  for (const { file } of files) {
    let text: string
    try {
      const stat = fsSync.statSync(file)
      if (stat.size > 4 * 1024 * 1024) continue
      text = fsSync.readFileSync(file, 'utf-8')
    } catch {
      continue
    }
    let doc = parseAuthDocument(text, file, undefined)
    if (!doc && hasEncryptedCredentialFields(text)) {
      if (!keyTried) {
        atRestKey = readAtRestKey()
        keyTried = true
      }
      if (atRestKey) doc = parseAuthDocument(text, file, atRestKey)
    }
    if (doc) parsed.push(doc)
  }

  // 同一账号的 live / 备份文件去重：live 优先，其次最近刷新时间、过期时间
  const best = new Map<string, ParsedAuth>()
  for (const doc of parsed) {
    const stable = doc.uin || doc.uid || doc.nickname || `token:${doc.accessToken.slice(0, 24)}`
    const prev = best.get(stable)
    if (!prev || isFresherDoc(doc, prev)) best.set(stable, doc)
  }

  const nowSec = Math.floor(Date.now() / 1000)
  return [...best.values()]
    .map((doc) => {
      const legacy = authFileName(doc.filePath).startsWith('.workbuddy-auth')
      const stable = doc.uin || doc.uid || doc.nickname || `token:${doc.accessToken.slice(0, 24)}`
      return {
        accountId: legacy
          ? authFileName(doc.filePath).replace(/\.json$/, '')
          : workbuddyAccountId(stable),
        accessToken: doc.accessToken,
        refreshToken: doc.refreshToken,
        expiresAt: doc.expiresAtMs > 0 ? Math.floor(doc.expiresAtMs / 1000) : 0,
        domain: doc.domain || 'www.workbuddy.cn',
        uid: doc.uid,
        nickname: doc.nickname,
        source: doc.filePath
      }
    })
    .sort((a, b) => {
      const aLive = a.expiresAt > nowSec ? 1 : 0
      const bLive = b.expiresAt > nowSec ? 1 : 0
      if (aLive !== bLive) return bLive - aLive
      return b.expiresAt - a.expiresAt
    })
}

/** 凭据是否已过期 */
export function isExpired(c: WorkbuddyCredential): boolean {
  return c.expiresAt > 0 && c.expiresAt <= Math.floor(Date.now() / 1000)
}

interface RawModel {
  [k: string]: any
}

/** 解析单个上游模型条目（字段与上游 /v3/config 的 models 一致） */
function parseModel(raw: RawModel): WorkbuddyModelInfo | null {
  if (!raw || typeof raw !== 'object') return null
  if (raw.disabled === true) return null
  const id = typeof raw.id === 'string' ? raw.id : ''
  if (!id) return null
  const input = typeof raw.maxInputTokens === 'number' ? raw.maxInputTokens : 0
  const output = typeof raw.maxOutputTokens === 'number' ? raw.maxOutputTokens : 0
  if (input <= 0 || output <= 0) return null
  const name = typeof raw.name === 'string' && raw.name ? raw.name : id
  const creditsRaw = raw.credits
  const credits = typeof creditsRaw === 'string' ? creditsRaw : ''
  return {
    id,
    name,
    contextWindow: Math.floor(input),
    maxOutput: Math.floor(output),
    credits,
    supportsImages: raw.disabledMultimodal === true ? false : raw.supportsImages === true,
    supportsToolCall: raw.supportsToolCall === true,
    description:
      typeof raw.descriptionZh === 'string' && raw.descriptionZh
        ? raw.descriptionZh
        : typeof raw.descriptionEn === 'string'
          ? raw.descriptionEn
          : '',
    router: /^(auto|router)$/i.test(id),
    badges: [],
    iconUrl: typeof raw.iconUrl === 'string' && raw.iconUrl
      ? raw.iconUrl
      : typeof raw.iconUrl_en === 'string' && raw.iconUrl_en
        ? raw.iconUrl_en
        : ''
  }
}

/** 提取 cli agent 的名单顺序；缺失时返回空数组 */
function cliRoster(data: any): string[] {
  const agents = Array.isArray(data?.agents) ? data.agents : []
  for (const a of agents) {
    if (!a || typeof a !== 'object') continue
    const key = String(a.id ?? a.name ?? '')
    if (key === 'cli') {
      return Array.isArray(a.models) ? a.models.filter((x: any) => typeof x === 'string') : []
    }
  }
  return []
}

/** 解析 /v3/config（或回退目录）的响应体为归一模型列表 */
export function parseWorkbuddyCatalog(envelope: any, nowMs = Date.now()): WorkbuddyModelInfo[] {
  const data = envelope && typeof envelope.data === 'object' && envelope.data ? envelope.data : {}
  const rawModels: RawModel[] = Array.isArray(data.models) ? data.models : []
  const byId = new Map<string, WorkbuddyModelInfo>()
  for (const raw of rawModels) {
    const m = parseModel(raw)
    if (m) byId.set(m.id, m)
  }
  // 状态标签（促销 / 会员档位），按当前时间过滤后挂到模型上
  const badgesById = collectBadges(data, nowMs)
  for (const m of byId.values()) {
    m.badges = badgesById.get(m.id) || []
  }
  // 以官方客户端展示口径为准：只输出 cli agent 名单里的模型（顺序一致）。
  // 名单缺失时才退回全部可用模型（上游结构异常时宁可多给，也不要空列表）。
  const roster = cliRoster(data)
  const ordered: WorkbuddyModelInfo[] = []
  const seen = new Set<string>()
  for (const id of roster) {
    const m = byId.get(id)
    if (m && !seen.has(m.id)) {
      seen.add(m.id)
      ordered.push(m)
    }
  }
  if (ordered.length === 0) {
    for (const m of byId.values()) {
      if (!seen.has(m.id)) {
        seen.add(m.id)
        ordered.push(m)
      }
    }
  }
  return ordered
}

// —— 状态标签（限时免费 / 夜间折扣 / 订阅优先 …） ——

/** 把 "HH:mm" 转成分钟数 */
function hmToMinutes(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim())
  if (!m) return -1
  return Number(m[1]) * 60 + Number(m[2])
}

/** 取指定时区的当前分钟数（用于判断 daily 时段，缺省 Asia/Shanghai） */
function minutesInZone(timezone: string, at: Date): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'Asia/Shanghai',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit'
    }).formatToParts(at)
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0')
    return get('hour') % 24 * 60 + get('minute')
  } catch {
    return at.getHours() * 60 + at.getMinutes()
  }
}

/** 判断 promotion 在当前时刻是否生效（validFrom/validUntil 与 daily 时段） */
function promotionActive(p: any, nowMs: number, tzMinutes: number): boolean {
  if (p?.enabled === false) return false
  const schedule = p?.schedule && typeof p.schedule === 'object' ? p.schedule : undefined
  if (!schedule) return true
  const from = schedule.validFrom ? Date.parse(schedule.validFrom) : NaN
  const until = schedule.validUntil ? Date.parse(schedule.validUntil) : NaN
  if (Number.isFinite(from) && nowMs < from) return false
  if (Number.isFinite(until) && nowMs > until) return false
  const daily = Array.isArray(schedule.daily) ? schedule.daily : []
  if (daily.length > 0) {
    const inWindow = daily.some((w: any) => {
      const s = hmToMinutes(w?.start)
      const e = hmToMinutes(w?.end)
      if (s < 0 || e < 0) return false
      // 支持跨天时段（如 23:00—次日 7:50）
      return s <= e ? tzMinutes >= s && tzMinutes <= e : tzMinutes >= s || tzMinutes <= e
    })
    if (!inWindow) return false
  }
  return true
}

/**
 * 汇总每个模型的状态标签：
 * - modelPromotions（限时免费 / 夜间折扣 / 限时折扣…），按 priority 排序；
 * - modelTiers（订阅优先…）。
 * 已失效或不在活动时段的标签会被剔除。
 */
export function collectBadges(
  data: any,
  nowMs = Date.now(),
  maxPerModel = MAX_BADGES
): Map<string, ModelBadge[]> {
  const out = new Map<string, ModelBadge[]>()
  const push = (id: string, badge: ModelBadge, rank: number) => {
    const list = out.get(id) || []
    list.push({ badge, rank, seq: list.length } as any)
    out.set(id, list)
  }

  const tzMinutes = minutesInZone('Asia/Shanghai', new Date(nowMs))

  const promos = Array.isArray(data?.modelPromotions) ? data.modelPromotions : []
  for (const p of promos) {
    if (!promotionActive(p, nowMs, tzMinutes)) continue
    const label = p?.badge && typeof p.badge.label === 'string' ? p.badge.label : ''
    if (!label) continue
    const ids = Array.isArray(p.modelIds) ? p.modelIds : []
    for (const id of ids) {
      if (typeof id !== 'string') continue
      push(id, {
        label,
        color: typeof p.badge?.color === 'string' ? p.badge.color : undefined,
        hint: typeof p.hover?.textZh === 'string' ? p.hover.textZh : undefined,
        kind: 'promotion'
      }, typeof p.priority === 'number' ? p.priority : 0)
    }
  }

  const tiers = Array.isArray(data?.modelTiers) ? data.modelTiers : []
  for (const t of tiers) {
    if (t?.enabled === false) continue
    const label = t?.badge && typeof t.badge.label === 'string' ? t.badge.label : ''
    if (!label) continue
    const ids = Array.isArray(t.modelIds) ? t.modelIds : []
    for (const id of ids) {
      if (typeof id !== 'string') continue
      push(id, {
        label,
        color: typeof t.badge?.color === 'string' ? t.badge.color : undefined,
        hint: typeof t.hover?.textZh === 'string' ? t.hover.textZh : undefined,
        kind: 'tier'
      }, typeof t.priority === 'number' ? t.priority : 0)
    }
  }

  const result = new Map<string, ModelBadge[]>()
  for (const [id, list] of out) {
    list.sort((a: any, b: any) => b.rank - a.rank || a.seq - b.seq)
    result.set(id, list.slice(0, maxPerModel).map((x: any) => x.badge))
  }
  return result
}

// —— 积分余量（billing） ——

const CN_BILLING_BASE = 'https://www.codebuddy.cn'
const GLOBAL_BILLING_BASE = 'https://www.workbuddy.ai'

/** 积分账单所属上游：CN 走 codebuddy.cn，国际区走 workbuddy.ai */
export function billingBaseOf(domain: string): string {
  const d = (domain || '').toLowerCase()
  if (d.includes('workbuddy.ai') || d.includes('codebuddy.ai')) return GLOBAL_BILLING_BASE
  return CN_BILLING_BASE
}

export interface WorkbuddyCreditPackage {
  packageName: string
  remain: number
  size?: number
  monthly: boolean
  expiresAtMs?: number
  refreshAtMs?: number
}

export interface WorkbuddyCredits {
  /** 可用积分合计 */
  total: number
  /** 3 天内即将到期的积分 */
  expiringSoon: number
  packages: WorkbuddyCreditPackage[]
}

/** 账单接口的时间格式：YYYY-MM-DD HH:mm:ss */
function billingStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function creditNumber(raw: any): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw !== '') {
    const n = Number.parseFloat(raw)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

/**
 * 读取账号积分余量。
 * 上游：POST {billingBase}/v2/billing/meter/get-user-resource
 * 返回的 Accounts 是「积分包」列表，这里按包逐个取剩余量并合计，
 * 同时标出 3 天内到期的部分（与 WorkBuddy 客户端口径一致）。
 */
export async function fetchWorkbuddyCredits(
  cred: WorkbuddyCredential,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<WorkbuddyCredits> {
  const base = billingBaseOf(cred.domain)
  const now = new Date()
  const timeout = options.timeoutMs ?? 15000
  const res = await fetch(`${base}/v2/billing/meter/get-user-resource`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cred.accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(cred.uid ? { 'X-User-Id': cred.uid } : {}),
      ...(cred.domain ? { 'X-Domain': cred.domain } : {})
    },
    body: JSON.stringify({
      PageNumber: 1,
      PageSize: 100,
      ProductCode: 'p_tcaca',
      Status: [0, 3],
      PackageEndTimeRangeBegin: billingStamp(now),
      PackageEndTimeRangeEnd: billingStamp(new Date(now.getTime() + 3185136e6))
    }),
    signal: options.signal ?? AbortSignal.timeout(timeout)
  })
  const envelope = await readEnvelope(res)
  if (!res.ok || envelope.code !== 0) {
    throw new Error(`workbuddy credits: HTTP ${res.status} ${JSON.stringify(envelope).slice(0, 160)}`)
  }
  const wrapper = envelope.data && typeof envelope.data === 'object' ? envelope.data : {}
  const data = wrapper['Response'] && typeof wrapper['Response'] === 'object' ? wrapper['Response'] : {}
  const inner = data['Data'] && typeof data['Data'] === 'object' ? data['Data'] : {}
  const accounts: any[] = Array.isArray(inner['Accounts']) ? inner['Accounts'] : []

  const SOON_MS = 2592e5 // 3 天
  let total = 0
  let expiringSoon = 0
  const packages: WorkbuddyCreditPackage[] = []
  for (const account of accounts) {
    if (!account || typeof account !== 'object') continue
    const monthly = account['CapacityType'] === 4
    const size = creditNumber(account['CycleCapacitySize'] ?? account['CycleCapacitySizePrecise']) ??
      creditNumber(account['CapacitySize'] ?? account['CapacitySizePrecise'])
    const remain = creditNumber(account['CycleCapacityRemain'] ?? account['CycleCapacityRemainPrecise']) ??
      creditNumber(account['CapacityRemain'] ?? account['CapacityRemainPrecise'])
    if (remain === undefined) continue
    const capped = remain < 0 ? 0 : remain
    const cycleEndMs = typeof account['CycleEndTime'] === 'string' ? Date.parse(account['CycleEndTime']) : NaN
    const expiredMs = typeof account['ExpiredTime'] === 'string' ? Date.parse(account['ExpiredTime']) : NaN
    const expiresAtMs = monthly ? undefined : (Number.isFinite(expiredMs) ? expiredMs : Number.isFinite(cycleEndMs) ? cycleEndMs : undefined)
    // 非月包：已用完或已过期的不计入
    if (!monthly && (capped <= 0 || (expiresAtMs !== undefined && expiresAtMs <= Date.now()))) continue
    total += capped
    if (expiresAtMs !== undefined && expiresAtMs - Date.now() <= SOON_MS) expiringSoon += capped
    packages.push({
      packageName: typeof account['PackageName'] === 'string' ? account['PackageName'] : '(未命名)',
      remain: capped,
      ...(size === undefined ? {} : { size }),
      monthly,
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
      ...(monthly && Number.isFinite(cycleEndMs) ? { refreshAtMs: cycleEndMs + 1000 } : {})
    })
  }
  return { total, expiringSoon, packages }
}

async function readEnvelope(res: Response): Promise<any> {  const text = await res.text()
  let payload: any
  try {
    payload = JSON.parse(text)
  } catch {
    payload = { code: -1, msg: text.slice(0, 200) }
  }
  if (!res.ok || (payload && payload.code !== 0)) {
    throw new Error(payload?.msg || `HTTP ${res.status}`)
  }
  return payload
}

/** 拉取某凭据下的 WorkBuddy 模型清单（CN 失败自动回退旧目录） */
export async function fetchWorkbuddyModels(
  cred: WorkbuddyCredential,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<WorkbuddyModelInfo[]> {
  const base = originOf(cred.domain)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cred.accessToken}`,
    Accept: 'application/json',
    Origin: base,
    Referer: `${base}/`,
    'User-Agent': WORKBUDDY_PRODUCT_UA
  }
  const timeout = options.timeoutMs ?? 20000

  const read = async (p: string): Promise<WorkbuddyModelInfo[]> => {
    const res = await fetch(`${base}${p}`, {
      method: 'GET',
      headers,
      signal: options.signal ?? AbortSignal.timeout(timeout)
    })
    return parseWorkbuddyCatalog(await readEnvelope(res))
  }

  try {
    return await read(WORKBUDDY_CONFIG_PATH)
  } catch (e) {
    const legacy = await read(WORKBUDDY_MODELS_CATALOG_PATH)
    if (legacy.length === 0) throw e
    return legacy
  }
}

/**
 * 刷新 access token（仅在手上的 token 已过期时调用）。
 * 需要 refreshToken；返回新的 accessToken/refreshToken/expiresIn。
 */
export async function refreshWorkbuddyToken(
  cred: WorkbuddyCredential,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<{ accessToken: string; refreshToken?: string; expiresInSec?: number }> {
  const base = originOf(cred.domain)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cred.accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': WORKBUDDY_APP_UA,
    'X-Refresh-Token': cred.refreshToken,
    'X-Auth-Refresh-Source': 'workbuddy'
  }
  const res = await fetch(`${base}/v2/plugin/auth/token/refresh`, {
    method: 'POST',
    headers,
    signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 20000)
  })
  const env = await readEnvelope(res)
  const data = env?.data && typeof env.data === 'object' ? env.data : {}
  const accessToken = typeof data.accessToken === 'string' ? data.accessToken : ''
  if (!accessToken) throw new Error('WorkBuddy 令牌刷新未返回新令牌，请在 WorkBuddy 重新登录')
  return {
    accessToken,
    ...(typeof data.refreshToken === 'string' && data.refreshToken ? { refreshToken: data.refreshToken } : {}),
    ...(typeof data.expiresIn === 'number' && data.expiresIn > 0 ? { expiresInSec: data.expiresIn } : {})
  }
}
