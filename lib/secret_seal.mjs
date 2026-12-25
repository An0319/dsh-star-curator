/**
 * D8-22-8：口令保险箱（passphrase vault）
 *
 * 为什么不用 DPAPI：DPAPI 的钥匙属于**当前 Windows 用户**，同一用户下跑的进程（= AI 写的
 * 代码）照样能解开，等于没上锁；而且调它要 spawn PowerShell，本机沙箱直接 EPERM 拦死。
 *
 * 这里换一条真能挡人的路：密钥 = scrypt(维护者在面板里输入的口令)，**口令不落盘、不进日志、
 * 不进库**，只在插件进程内存里活到「锁定」或重启。于是：
 *   · AI 读文件 → 只有 salt/iv/tag/密文，解不开；
 *   · AI 想解密 → 必须拿到口令，而口令只在维护者脑子里和输入框里；
 *   · 代价：DSH 重启后要重新输一次口令（或在面板里点「这次会话记住」之外别无他法）。
 *
 * 文件格式（UTF-8 JSON，一眼能看出是密文而不是"配置"）：
 *   { "v":1, "kdf":{"N":32768,"r":8,"p":1,"salt":"b64"}, "iv":"b64", "tag":"b64", "ct":"b64" }
 *
 * 注：不是"军用级"。它防的是「顺手读」「拷走文件」「别的账户」「离线爆破」，防不住
 * 「维护者自己口令太弱」。口令强度由使用说明兜底。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

export const VAULT_FILE = 'secret.vault'
export const KDF = { N: 32768, r: 8, p: 1, keylen: 32 }

// M8：唯一状态根由 index.mjs 用 dirname(resolveDbPath(dbPath)) 注入；
// 未注入时（独立脚本/单元测试）才回退旧环境变量与默认目录。
let stateRootOverride = null

export function setStateRoot(dir) {
  stateRootOverride = dir ? path.resolve(String(dir)) : null
}

export function defaultVaultPath() {
  const base = stateRootOverride || process.env.D8_STAR_DIR || path.join(os.homedir(), '.dsh', 'd8-star')
  return path.join(base, VAULT_FILE)
}

function deriveKey(pass, salt) {
  return crypto.scryptSync(String(pass), salt, KDF.keylen, {
    N: KDF.N, r: KDF.r, p: KDF.p, maxmem: 128 * 1024 * 1024,
  })
}

/** 加密：任意对象 → 写盘（原子替换） */
export async function sealFile(obj, pass, file = defaultVaultPath()) {
  const p = String(pass || '')
  if (p.length < 8) throw new Error('口令至少 8 位（太短等于没锁）')
  const salt = crypto.randomBytes(16)
  const iv = crypto.randomBytes(12)
  const key = deriveKey(p, salt)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const plain = Buffer.from(JSON.stringify(obj || {}), 'utf8')
  const ct = Buffer.concat([cipher.update(plain), cipher.final()])
  const tag = cipher.getAuthTag()
  const box = {
    v: 1,
    kdf: { N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString('base64') },
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  }
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  await fs.writeFile(tmp, JSON.stringify(box, null, 2), 'utf8')
  await fs.rename(tmp, file)
  return true
}

/** 解密：读盘 → 对象。口令不对/文件被改 → 抛错（绝不静默返回空） */
export async function unsealFile(pass, file = defaultVaultPath()) {
  const raw = await fs.readFile(file, 'utf8')
  let box
  try {
    box = JSON.parse(raw)
  } catch {
    throw new Error('保险箱文件不是合法 JSON（可能被改过）')
  }
  if (!box || box.v !== 1 || !box.kdf || !box.iv || !box.tag || !box.ct) {
    throw new Error('保险箱文件结构不对（可能被改过）')
  }
  const salt = Buffer.from(box.kdf.salt, 'base64')
  const key = deriveKey(pass, salt)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'))
  let plain
  try {
    plain = Buffer.concat([decipher.update(Buffer.from(box.ct, 'base64')), decipher.final()])
  } catch {
    throw new Error('口令不对，或保险箱文件被改动过')
  }
  return JSON.parse(plain.toString('utf8'))
}

export async function vaultExists(file = defaultVaultPath()) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

// —— 会话级解锁状态：只在插件进程内存里，重启即失效 ——
let sessionPass = null

export function unlock(pass) {
  const p = String(pass || '')
  if (!p) return false
  sessionPass = p
  return true
}

export function lock() {
  sessionPass = null
}

export function isUnlocked() {
  return !!sessionPass
}

export function _pass() {
  return sessionPass
}

/** 读保险箱（用会话口令）；未解锁 → 返回 undefined 并说明原因 */
export async function readSession(file = defaultVaultPath()) {
  if (!sessionPass) return { ok: false, error: 'locked' }
  try {
    const data = await unsealFile(sessionPass, file)
    return { ok: true, data: data || {} }
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) }
  }
}

/** 写保险箱（用会话口令）；未解锁 → 失败 */
export async function writeSession(obj, file = defaultVaultPath()) {
  if (!sessionPass) return { ok: false, error: 'locked' }
  await sealFile(obj, sessionPass, file)
  return { ok: true }
}

/** 仅测试用 */
export function _resetPass() {
  sessionPass = null
}
