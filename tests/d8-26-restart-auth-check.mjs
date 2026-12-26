/**
 * D4 · 同机重启免重登 GitHub 机器断言（不联网、不碰真凭据、独立临时目录）
 *
 * 要证明的事（维护者原话：一个电脑每天登录很麻烦）：
 *   ① 首次登录 + 勾「在这台机器上记住口令」后，凭据落盘只有两样：
 *        - 密文保险箱 secret.vault（里面才是令牌，磁盘上搜不到明文）
 *        - 宿主凭据服务里的「保险箱口令」（D8_VAULT_PASS），不是令牌明文
 *   ② 模拟 DSH 重启：内存口令清空（SEAL.lock()），新开一个从同一份持久存储读的
 *      credentials 上下文 → 取令牌时自动解锁，直接拿到 vault 里的 token，**不重走登录**；
 *      期间对持久存储零写入（没有重新存 token）。
 *   ③ 重启后给界面看的登录态是「已配置、未上锁、来源 vault」，不显示未登录、不要求重新授权。
 *   ④ 对照：没勾记住口令 → 重启后是上锁态，输一次口令即可，同样不需要重新登录 GitHub；
 *      记住的口令被清掉（换机/清凭据）→ 仍是上锁态，绝不偷偷回落明文，也不误报未登录。
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'd8restart-'))
process.env.D8_STAR_DIR = tmp

const SEAL = await import('../lib/secret_seal.mjs')
const AUTH = await import('../lib/gh_auth.mjs')

const VAULT = path.join(tmp, 'secret.vault')
const PASS = 'd8-restart-test-pass'
const FAKE = 'ghp_' + 'r'.repeat(36)
const REFRESH = 'q'.repeat(40)

let pass = 0
const EXPECT = 21
async function ok(name, fn) {
  await fn()
  pass++
  console.log('ok  ' + name)
}

/** 跨重启持久的宿主凭据服务：每次读写都落到磁盘文件，新 ctx 从同一文件读（等价重启后凭据管理器还在） */
function persistentCreds(file) {
  const read = () => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} } }
  const write = (o) => writeFileSync(file, JSON.stringify(o, null, 2))
  let writes = 0
  const creds = {
    async resolve(ref) { const s = read(); return ref in s ? { value: s[ref], source: 'store' } : undefined },
    async describe(ref) { return { configured: ref in read(), writable: true } },
    async set(ref, v) { writes += 1; const s = read(); s[ref] = String(v); write(s) },
    async unset(ref) { writes += 1; const s = read(); delete s[ref]; write(s) },
  }
  return {
    ctx: { get: (n) => (n === 'credentials' ? creds : undefined), credentials: creds },
    file,
    get writes() { return writes },
    resetWrites() { writes = 0 },
    raw: read,
  }
}

const storeFile = path.join(tmp, 'cred-store.json')
const c1 = persistentCreds(storeFile)

// 首次登录态：凭据服务里有令牌（模拟 device flow 刚完成）
writeFileSync(storeFile, JSON.stringify({ [AUTH.CRED_REF]: FAKE, [AUTH.REFRESH_REF]: REFRESH }))

await ok('首次启用保险箱并勾「记住口令」：令牌搬进密文，明文那份撤掉', async () => {
  const r = await AUTH.enableVault(c1.ctx, PASS, { remember: true })
  assert.equal(r.ok, true)
  assert.equal(r.moved, 2)
  assert.equal(r.remembered, true)
  assert.equal(await SEAL.vaultExists(VAULT), true)
})

await ok('凭据服务里只剩保险箱口令，不再有令牌明文', async () => {
  const raw = c1.raw()
  assert.deepEqual(Object.keys(raw), [AUTH.PASS_REF])
  assert.equal(raw[AUTH.PASS_REF], PASS)
  assert.equal(raw[AUTH.CRED_REF], undefined)
  assert.equal(raw[AUTH.REFRESH_REF], undefined)
})

await ok('保险箱文件里搜不到任何令牌明文', async () => {
  const raw = await fs.readFile(VAULT, 'utf8')
  assert.equal(raw.includes(FAKE), false)
  assert.equal(raw.includes('ghp_'), false)
  assert.equal(raw.includes('rrrr'), false)
  assert.equal(raw.includes(PASS), false)
})

// —— 模拟 DSH 重启：内存口令清空，新开一个从同一磁盘文件读的凭据上下文 ——
SEAL.lock()
const c2 = persistentCreds(storeFile)

await ok('重启瞬间：内存里的口令确实没了（上锁态）', async () => {
  assert.equal(SEAL.isUnlocked(), false)
  const vs = await AUTH.vaultStatus(c2.ctx)
  assert.equal(vs.enabled, true)
  assert.equal(vs.unlocked, false)
  assert.equal(vs.remembered, true)
})

await ok('重启后唯一动作是自动解锁：autoUnlock 成功且标记 auto', async () => {
  const a = await AUTH.autoUnlock(c2.ctx)
  assert.equal(a.ok, true)
  assert.equal(a.auto, true)
  assert.equal(SEAL.isUnlocked(), true)
})

await ok('重启后取令牌：直接拿到 vault 里的原令牌，来源 vault', async () => {
  const t = await AUTH.resolveToken(c2.ctx)
  assert.ok(t, 'resolveToken 应返回令牌')
  assert.equal(t.token, FAKE)
  assert.equal(t.source, 'vault')
  assert.equal(t.ref, AUTH.CRED_REF)
})

await ok('重启后 refresh_token 也还在（令牌过期能续命，不必重登）', async () => {
  const r = await AUTH.resolveRefresh(c2.ctx)
  assert.equal(r, REFRESH)
})

await ok('重启后取令牌全程对持久存储零写入（没有重新存 token）', async () => {
  assert.equal(c2.writes, 0)
})

await ok('重启后面板登录态：已配置、未上锁、来源 vault、只有占位编码', async () => {
  const a = await AUTH.describeAuth(c2.ctx)
  assert.equal(a.available, true)
  assert.equal(a.configured, true)
  assert.equal(a.locked, false)
  assert.equal(a.source, 'vault')
  assert.equal(a.masked, '{{secret:' + AUTH.CRED_REF + '}}')
  assert.equal(String(a.masked).includes('rrrr'), false)
  assert.equal(a.needsReauth, undefined)
  assert.equal(a.vault.unlocked, true)
})

await ok('重启后再读一遍凭据：仍然是口令 + 密文，没有明文令牌', async () => {
  const raw = c2.raw()
  assert.deepEqual(Object.keys(raw), [AUTH.PASS_REF])
  const box = JSON.parse(await fs.readFile(VAULT, 'utf8'))
  assert.deepEqual(Object.keys(box).sort(), ['ct', 'iv', 'kdf', 'tag', 'v'])
})

// —— 对照 A：没勾「记住口令」→ 重启后要输一次口令，但仍不需要重新登录 GitHub ——
const dirB = path.join(tmp, 'no-remember')
await fs.mkdir(dirB, { recursive: true })
process.env.D8_STAR_DIR = dirB
const storeB = path.join(dirB, 'cred-store.json')
writeFileSync(storeB, JSON.stringify({ [AUTH.CRED_REF]: FAKE }))
const b1 = persistentCreds(storeB)

await ok('对照：不勾记住口令启用保险箱 → remembered:false', async () => {
  const r = await AUTH.enableVault(b1.ctx, PASS, { remember: false })
  assert.equal(r.ok, true)
  assert.equal(r.remembered, false)
  assert.equal(b1.raw()[AUTH.PASS_REF], undefined)
})

await ok('对照：重启后是上锁态，取不到令牌（不回落明文）', async () => {
  SEAL.lock()
  const t = await AUTH.resolveToken(b1.ctx)
  assert.equal(t, undefined)
  const a = await AUTH.describeAuth(b1.ctx)
  assert.equal(a.locked, true)
  assert.equal(a.vault.enabled, true)
  assert.equal(a.vault.unlocked, false)
})

await ok('对照：输一次口令后令牌原样可用，无需重登 GitHub', async () => {
  const u = await AUTH.unlockVault(PASS, b1.ctx)
  assert.equal(u.ok, true)
  const t = await AUTH.resolveToken(b1.ctx)
  assert.equal(t.token, FAKE)
  assert.equal(t.source, 'vault')
})

// —— 对照 B：记住的口令被清掉（换机 / 清凭据管理器）→ 上锁但绝不误报未登录、绝不回落明文 ——
const dirC = path.join(tmp, 'lost-pass')
await fs.mkdir(dirC, { recursive: true })
process.env.D8_STAR_DIR = dirC
const storeC = path.join(dirC, 'cred-store.json')
writeFileSync(storeC, JSON.stringify({ [AUTH.CRED_REF]: FAKE, [AUTH.PASS_REF]: PASS }))
const c3 = persistentCreds(storeC)

await ok('换机场景：先按正常流程建好保险箱', async () => {
  const r = await AUTH.enableVault(c3.ctx, PASS, { remember: true })
  assert.equal(r.ok, true)
  assert.equal(r.remembered, true)
})

await ok('换机场景：凭据管理器里的口令丢了 → 重启后是上锁态', async () => {
  SEAL.lock()
  writeFileSync(storeC, JSON.stringify({}))
  const a = await AUTH.autoUnlock(c3.ctx)
  assert.equal(a.ok, false)
  assert.equal(a.reason, 'no-remembered-pass')
  assert.equal(SEAL.isUnlocked(), false)
})

await ok('换机场景：取不到令牌，不回落任何明文', async () => {
  const t = await AUTH.resolveToken(c3.ctx)
  assert.equal(t, undefined)
})

await ok('换机场景：登录态标「上锁」，界面按上锁分流不误报未登录', async () => {
  const a = await AUTH.describeAuth(c3.ctx)
  assert.equal(a.locked, true)
  assert.equal(a.vault.enabled, true)
  assert.equal(a.source, '')
  const src = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(/authLocked\s*\?\s*'口令上锁已启用/.test(src), '界面在 authLocked 时优先显示上锁而不是未登录')
  assert.ok(src.includes("auth.vault.enabled && !auth.vault.unlocked"), 'authLocked 含保险箱已启用但上锁')
})

await ok('换机场景：口令丢失不等于令牌丢失——口令找回/输对后原令牌仍在', async () => {
  const u = await AUTH.unlockVault(PASS, c3.ctx)
  assert.equal(u.ok, true)
  const t = await AUTH.resolveToken(c3.ctx)
  assert.equal(t.token, FAKE)
})

await ok('换机场景：重启后凭证存储里永远没有明文令牌', async () => {
  const raw = c3.raw()
  assert.equal(raw[AUTH.CRED_REF], undefined)
  assert.equal(raw[AUTH.REFRESH_REF], undefined)
  assert.equal(Object.keys(raw).every((k) => k === AUTH.PASS_REF), true)
})

await ok('设备码流只在首次登录用：重启链路完全不依赖 device 端点', async () => {
  // 重启后的 resolveToken / describeAuth 都只读保险箱与凭据服务，不 import 也不调用 gh_device
  const src = await fs.readFile(new URL('../lib/gh_auth.mjs', import.meta.url), 'utf8')
  assert.equal(/gh_device|device\/start|device\/poll/.test(src), false)
})

await ok('证据：重启链路全部走完，凭据存储里始终只有口令（无令牌明文）', async () => {
  for (const s of [c1, c2, b1, c3]) {
    const raw = s.raw()
    assert.equal(raw[AUTH.CRED_REF], undefined)
    assert.equal(raw[AUTH.REFRESH_REF], undefined)
  }
})

console.log('== D8-26 同机重启免重登 · ' + pass + '/' + EXPECT + ' 通过 ==')
assert.equal(pass, EXPECT)
