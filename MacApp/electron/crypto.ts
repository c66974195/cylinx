import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'crypto'
import os from 'os'

const ALGO = 'aes-256-gcm'

/**
 * 机器级派生密钥：用于在本机混淆存储数据库密码 / AI 配置。
 * 注意：这并非绝对安全（密钥可由本机环境推算），目的是避免明文落盘，
 * 请勿用于高安全等级的凭据保护。
 */
function deriveKey(): Buffer {
  const seed =
    `${os.hostname()}|DBManager|${process.env.USER || os.userInfo().username}|v1`
  return createHash('sha256').update(seed).digest()
}

export function encrypt(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv(ALGO, deriveKey(), iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([iv, tag, enc]).toString('base64')
}

/** 解密；失败时返回空串（例如密钥不匹配 / 数据损坏） */
export function safeDecrypt(data: string): string {
  try {
    const buf = Buffer.from(data, 'base64')
    const iv = buf.subarray(0, 12)
    const tag = buf.subarray(12, 28)
    const enc = buf.subarray(28)
    const decipher = createDecipheriv(ALGO, deriveKey(), iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
  } catch {
    return ''
  }
}
