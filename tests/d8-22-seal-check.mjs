/**
 * D8-22-8 口令保险箱验收
 *
 * 口径（每条都对应一个真实威胁）：
 *   · 磁盘上搜不到明文（挡"顺手读/拷走文件"）；
 *   · 口令不对必须报错，不许当"没令牌"（否则误报未登录）；
 *   · 密文被改一个字节必须报错（挡"改密文骗解密"）；
 *   · 锁上以后不许回落到明文那份（挡"锁了等于没锁"）。
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'd8vault-'))
process.env.D8_STAR_DIR = tmp

const SEAL = await import('../lib/secret_seal.mjs')
const AUTH = await import('../lib/gh_auth.mjs')

const VAULT = path.join(tmp, 'secret.vault')
const PASS = 'd8-vault-test-pass'
const FAKE = 'ghp_' + 'k'.repeat(36)
const REFRESH = 'r'.repeat(40)

let pass = 0
const EXPECT = 28
async function ok(name, fn) {
  await fn()
  pass++
  console.log('ok  ' + name)
}

await ok('口令太短直接拒绝', async () => {
  await assert.rejects(() => SEAL.sealFile({ a: 1 }, 'short', VAULT), /至少 8 位/)
})

await ok('加密后能解回原值', async () => {
  await SEAL.sealFile({ a: FAKE }, PASS, VAULT)
  const back = await SEAL.unsealFile(PASS, VAULT)
  assert.equal(back.a, FAKE)
})

await ok('磁盘文件里没有任何明文线索', async () => {
  const raw = await fs.readFile(VAULT, 'utf8')
  assert.equal(raw.includes(FAKE), false)
  assert.equal(raw.includes('ghp_'), false)
  assert.equal(raw.includes('kkkk'), false)
  const box = JSON.parse(raw)
  assert.deepEqual(Object.keys(box).sort(), ['ct', 'iv', 'kdf', 'tag', 'v'])
})

await ok('错口令必须报错，不能返回空对象', async () => {
  await assert.rejects(() => SEAL.unsealFile('wrong-pass-123', VAULT), /口令不对/)
})

await ok('密文被改一个字节必须报错', async () => {
  const box = JSON.parse(await fs.readFile(VAULT, 'utf8'))
  const ct = Buffer.from(box.ct, 'base64')
  ct[0] = ct[0] ^ 0xff
  await fs.writeFile(VAULT + '.tampered', JSON.stringify({ ...box, ct: ct.toString('base64') }))
  await assert.rejects(() => SEAL.unsealFile(PASS, VAULT + '.tampered'), /被改过|口令不对/)
  await fs.rm(VAULT + '.tampered', { force: true })
})

await ok('锁上之后读不到（返回 locked 而不是空数据）', async () => {
  SEAL._resetPass()
  const r = await SEAL.readSession(VAULT)
  assert.equal(r.ok, false)
  assert.equal(r.error, 'locked')
})

await ok('解锁后能读到', async () => {
  assert.equal(SEAL.unlock(PASS), true)
  const r = await SEAL.readSession(VAULT)
  assert.equal(r.ok, true)
  assert.equal(r.data.a, FAKE)
})

// —— 与 gh_auth 集成 ——
function fakeCtx(map) {
  const calls = []
  const store = new Map(Object.entries(map))
  const creds = {
    async resolve(ref) { return store.has(ref) ? { value: store.get(ref), source: 'store' } : undefined },
    async describe(ref) { return { configured: store.has(ref), writable: true } },
    async set(ref, v) { calls.push(['set', ref]); store.set(ref, v) },
    async unset(ref) { calls.push(['unset', ref]); store.delete(ref) },
  }
  return { ctx: { get: (n) => (n === 'credentials' ? creds : undefined) }, calls, store }
}

await ok('未启用保险箱时照旧走凭据服务', async () => {
  await fs.rm(VAULT, { force: true })
  SEAL._resetPass()
  const f = fakeCtx({ [AUTH.CRED_REF]: FAKE })
  const r = await AUTH.resolveToken(f.ctx)
  assert.equal(r.source, 'store')
  assert.equal(r.token, FAKE)
})

await ok('enableVault 把明文搬进保险箱并撤掉明文', async () => {
  const f = fakeCtx({ [AUTH.CRED_REF]: FAKE, [AUTH.REFRESH_REF]: REFRESH })
  const r = await AUTH.enableVault(f.ctx, PASS)
  assert.equal(r.ok, true)
  assert.equal(r.moved, 2)
  assert.ok(await SEAL.vaultExists(VAULT))
  assert.equal(f.store.has(AUTH.CRED_REF), false, '明文令牌没撤')
  assert.equal(f.store.has(AUTH.REFRESH_REF), false, '明文 refresh 没撤')
  const raw = await fs.readFile(VAULT, 'utf8')
  assert.equal(raw.includes(FAKE), false)
})

await ok('保险箱模式下 resolveToken 读保险箱', async () => {
  const f = fakeCtx({})
  const r = await AUTH.resolveToken(f.ctx)
  assert.equal(r.source, 'vault')
  assert.equal(r.token, FAKE)
  assert.equal(await AUTH.resolveRefresh(f.ctx), REFRESH)
})

await ok('锁定后不回落明文（宁可报未登录）', async () => {
  AUTH.lockVault()
  const f = fakeCtx({ [AUTH.CRED_REF]: FAKE })
  assert.equal(await AUTH.resolveToken(f.ctx), undefined)
  const st = await AUTH.vaultStatus()
  assert.equal(st.enabled, true)
  assert.equal(st.unlocked, false)
})

await ok('错误的解锁口令被拒', async () => {
  const r = await AUTH.unlockVault('nope-nope-123')
  assert.equal(r.ok, false)
  assert.match(r.error, /口令不对/)
})

await ok('正确口令解锁后可用', async () => {
  const r = await AUTH.unlockVault(PASS)
  assert.equal(r.ok, true)
  assert.equal((await AUTH.resolveToken(fakeCtx({}).ctx)).source, 'vault')
})

await ok('保险箱模式写入落 vault、凭据服务不留明文', async () => {
  const f = fakeCtx({})
  const r = await AUTH.setToken(f.ctx, FAKE, { refresh: REFRESH })
  assert.equal(r.ok, true)
  assert.equal(r.where, 'vault')
  assert.equal(f.store.size, 0)
})

await ok('锁定状态下写入被拒（不许绕过口令）', async () => {
  AUTH.lockVault()
  const r = await AUTH.setToken(fakeCtx({}).ctx, FAKE)
  assert.equal(r.ok, false)
  assert.match(r.error, /未解锁/)
})

await ok('describeAuth 只给占位编码且报保险箱状态', async () => {
  await AUTH.unlockVault(PASS)
  const d = await AUTH.describeAuth(fakeCtx({}).ctx)
  assert.equal(d.masked, '{{secret:D8_GH_TOKEN}}')
  assert.equal(JSON.stringify(d).includes('kkkk'), false)
  assert.equal(d.vault.enabled, true)
  assert.equal(d.vault.unlocked, true)
})

await ok('clearToken 把保险箱里的令牌清掉', async () => {
  const f = fakeCtx({})
  await AUTH.clearToken(f.ctx)
  assert.equal(await AUTH.resolveToken(f.ctx), undefined)
})

// D8-22-9 · 忘记口令：重置必须「改名备份」而不是删除，且重置后能重新启用
await ok('忘了口令也能重来：重置＝改名备份，不删原密文', async () => {
  const f = fakeCtx({})
  // 先确保「有保险箱且已解锁」这个前置，不依赖上一条测试留下的状态
  if (!(await SEAL.vaultExists())) {
    const e = await AUTH.enableVault(f.ctx, PASS)
    assert.equal(e.ok, true)
  } else if (!(await AUTH.vaultStatus()).unlocked) {
    const u = await AUTH.unlockVault(PASS)
    assert.equal(u.ok, true)
  }
  await AUTH.setToken(f.ctx, FAKE, { refresh: REFRESH })
  const before = await SEAL.vaultExists()
  assert.equal(before, true)
  const r = await AUTH.resetVault()
  assert.equal(r.ok, true)
  assert.equal(r.reset, true)
  assert.match(String(r.backup || ''), /^secret\.vault\.bak-/)
  assert.equal(await SEAL.vaultExists(), false)
  const files = await import('node:fs')
  const dir = (await import('node:path')).dirname(SEAL.defaultVaultPath())
  const backups = files.readdirSync(dir).filter((x) => /^secret\.vault\.bak-/.test(x))
  assert.ok(backups.length >= 1, '备份文件应在原目录')
  assert.equal((await AUTH.vaultStatus()).enabled, false)
})

await ok('重置后可以重新启用（口令换了也行）', async () => {
  const f = fakeCtx({})
  const r = await AUTH.enableVault(f.ctx, 'new-pass-2026')
  assert.equal(r.ok, true)
  assert.equal((await AUTH.vaultStatus()).unlocked, true)
})

await ok('连点两次重置：第一次真重置，第二次安然无事', async () => {
  const r = await AUTH.resetVault()
  assert.equal(r.ok, true)
  assert.equal(r.reset, true)
  const r2 = await AUTH.resetVault()
  assert.equal(r2.ok, true)
  assert.equal(r2.reset, false)
})

await ok('勾了「记住口令」：重启后自动解锁，不必重新登录 GitHub', async () => {
  const f = fakeCtx({})
  const r = await AUTH.enableVault(f.ctx, PASS, { remember: true })
  assert.equal(r.ok, true)
  assert.equal(r.remembered, true)
  await AUTH.setToken(f.ctx, FAKE, { refresh: REFRESH })
  SEAL.lock()                                     // 模拟重启 DSH：内存里的口令没了
  assert.equal((await AUTH.vaultStatus(f.ctx)).unlocked, false)
  const t = await AUTH.resolveToken(f.ctx)         // 取令牌时静默自动解锁
  assert.equal(t.source, 'vault')
  assert.equal(t.token, FAKE)
})

await ok('记住的口令是错的：不反复试错，清掉并如实报未解锁', async () => {
  const f = fakeCtx({ [AUTH.PASS_REF]: 'wrong-pass-2026' })
  SEAL.lock()
  const t = await AUTH.resolveToken(f.ctx)
  assert.equal(t, undefined)                       // 绝不回落明文、也不假装有令牌
  assert.equal(f.store.has(AUTH.PASS_REF), false)  // 错口令立刻弃用，不留在凭据里
})

await ok('手动「立即上锁」会连记住的口令一起忘掉', async () => {
  const f = fakeCtx({})
  await AUTH.unlockVault(PASS, f.ctx)              // 手输一次 → 又被记住
  assert.equal(f.store.has(AUTH.PASS_REF), true)
  const r = await AUTH.lockVaultAndForget(f.ctx)
  assert.equal(r.ok, true)
  assert.equal(f.store.has(AUTH.PASS_REF), false)
  const a = await AUTH.autoUnlock(f.ctx)
  assert.equal(a.reason, 'no-remembered-pass')
})

// —— D8-22-10 · 停用上锁：解密搬回明文 → 撤掉记住的口令 → 旧密文改名备份 ——
await ok('停用上锁：上锁状态拒绝停用，不丢密文里的令牌', async () => {
  const f = fakeCtx({})
  const r = await AUTH.disableVault(f.ctx)
  assert.equal(r.ok, false)
  assert.match(String(r.error || ''), /解锁/)
  assert.equal(await SEAL.vaultExists(), true)
})

await ok('停用上锁：令牌与 refresh 搬回凭据服务，忘掉口令并撤下活动密文', async () => {
  const f = fakeCtx({})
  const u = await AUTH.unlockVault(PASS, f.ctx)
  assert.equal(u.ok, true)
  const s = await AUTH.setToken(f.ctx, FAKE, { refresh: REFRESH })
  assert.equal(s.ok, true)
  assert.equal(f.store.has(AUTH.CRED_REF), false)
  const r = await AUTH.disableVault(f.ctx)
  assert.equal(r.ok, true)
  assert.equal(r.disabled, true)
  assert.equal(r.moved, 2)
  assert.equal(r.remembered, false)
  assert.match(String(r.backup || ''), /^secret\.vault\.disabled-/)
  assert.equal(await SEAL.vaultExists(), false)
  assert.equal(f.store.get(AUTH.CRED_REF), FAKE)
  assert.equal(f.store.get(AUTH.REFRESH_REF), REFRESH)
  assert.equal(f.store.has(AUTH.PASS_REF), false, '记住的保险箱口令没忘')
  assert.equal(SEAL.isUnlocked(), false, '停用后内存口令还在')
  const st = await AUTH.vaultStatus(f.ctx)
  assert.equal(st.enabled, false)
  assert.equal(st.unlocked, false)
  assert.equal(st.remembered, false)
  const t = await AUTH.resolveToken(f.ctx)
  assert.equal(t.source, 'store')
  assert.equal(t.token, FAKE)
  const backups = (await fs.readdir(path.dirname(VAULT))).filter((x) => /^secret\.vault\.disabled-/.test(x))
  assert.ok(backups.length >= 1, '停用后的密文备份应在原目录')
})

await ok('重复点「停用上锁」：第二次安然无事', async () => {
  const f = fakeCtx({})
  const r = await AUTH.disableVault(f.ctx)
  assert.equal(r.ok, true)
  assert.equal(r.disabled, false)
})

await ok('停用途中明文写回失败：整体回滚，活动密文不动，不留下半截明文', async () => {
  const f = fakeCtx({ [AUTH.CRED_REF]: FAKE, [AUTH.REFRESH_REF]: REFRESH })
  const e = await AUTH.enableVault(f.ctx, PASS)
  assert.equal(e.ok, true)
  const backing = new Map(f.store)
  const creds = {
    async resolve(ref) { return backing.has(ref) ? { value: backing.get(ref), source: 'store' } : undefined },
    async describe(ref) { return { configured: backing.has(ref), writable: true } },
    async set(ref, v) {
      if (ref === AUTH.REFRESH_REF) throw new Error('disk full')
      backing.set(ref, String(v))
    },
    async unset(ref) { backing.delete(ref) },
  }
  const badCtx = { get: (n) => (n === 'credentials' ? creds : undefined), credentials: creds }
  const r = await AUTH.disableVault(badCtx)
  assert.equal(r.ok, false)
  assert.match(String(r.error || ''), /disk full|明文|回滚|凭据/)
  assert.equal(await SEAL.vaultExists(), true, '失败不该撤掉密文')
  assert.equal(backing.has(AUTH.CRED_REF), false, '回滚后不该有半截令牌明文')
  assert.equal(backing.has(AUTH.REFRESH_REF), false)
  assert.equal(backing.get(AUTH.PASS_REF), PASS, '失败不该先忘掉口令')
  assert.equal(SEAL.isUnlocked(), true)
  const t = await AUTH.resolveToken(f.ctx)
  assert.equal(t.source, 'vault')
  assert.equal(t.token, FAKE)
})

await ok('停用途中「忘掉口令」失败：密文改名与明文写回都回滚，仍可自动解锁', async () => {
  await SEAL.lock()
  await fs.rm(VAULT, { force: true })
  // 前面测的是写回明文失败；这里补另一半事务：密文已改名、凭据已写回，最后忘口令失败也必须全部回滚。
  const f = fakeCtx({ [AUTH.CRED_REF]: FAKE, [AUTH.REFRESH_REF]: REFRESH })
  const e = await AUTH.enableVault(f.ctx, PASS)
  assert.equal(e.ok, true)
  assert.equal(e.remembered, true)
  const backing = new Map(f.store)
  const creds = {
    async resolve(ref) { return backing.has(ref) ? { value: backing.get(ref), source: 'store' } : undefined },
    async describe(ref) { return { configured: backing.has(ref), writable: true } },
    async set(ref, v) { backing.set(ref, String(v)) },
    async unset(ref) {
      if (ref === AUTH.PASS_REF) throw new Error('unset refused')
      backing.delete(ref)
    },
  }
  const badCtx = { get: (n) => (n === 'credentials' ? creds : undefined), credentials: creds }
  const r = await AUTH.disableVault(badCtx)
  assert.equal(r.ok, false)
  assert.match(String(r.error || ''), /口令没清掉|回滚|没清掉/)
  assert.equal(await SEAL.vaultExists(), true, '回滚后活动密文必须还在')
  assert.equal(backing.has(AUTH.CRED_REF), false, '回滚后不能留下明文令牌')
  assert.equal(backing.has(AUTH.REFRESH_REF), false, '回滚后不能留下明文 refresh')
  assert.equal(backing.get(AUTH.PASS_REF), PASS, '失败时记住的口令不能被弄丢')
  assert.equal(SEAL.isUnlocked(), true)
  SEAL.lock()
  const a = await AUTH.autoUnlock(badCtx)
  assert.equal(a.ok, true, '回滚后仍应能用原口令自动解锁')
  const t = await AUTH.resolveToken(badCtx)
  assert.equal(t.source, 'vault')
  assert.equal(t.token, FAKE)
})

await fs.rm(tmp, { recursive: true, force: true })
console.log('VAULT OK ' + pass + '/' + EXPECT)
assert.equal(pass, EXPECT)
