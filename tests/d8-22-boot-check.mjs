/**
 * D8-22-11 · 重启恢复链路验收（不联网、不碰真凭据、独立临时保险箱目录）
 *
 * 口径：
 *   · 插件必须显式等待 credentials 服务，解析令牌时它才一定在；
 *   · 「记住口令」写失败必须如实返回 remembered:false，界面不许谎称重启免登录；
 *   · 「立即上锁」忘口令失败必须报错，不能假装已经忘掉；
 *   · 记住的口令是错的 → 不反复试错、清掉凭据、并且真的回到上锁态；
 *   · 已启用但上锁 ≠ 未登录（describeAuth 给出 locked 标记供界面分流）。
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'd8boot-'))
process.env.D8_STAR_DIR = tmp

const SEAL = await import('../lib/secret_seal.mjs')
const AUTH = await import('../lib/gh_auth.mjs')
const INDEX = await import('../lib/index.mjs')

const VAULT = path.join(tmp, 'secret.vault')
const PASS = 'd8-boot-test-pass'
const WRONG = 'wrong-pass-2026'
const FAKE = 'ghp_' + 'b'.repeat(36)

let pass = 0
const EXPECT = 6
async function ok(name, fn) {
  await fn()
  pass++
  console.log('ok  ' + name)
}
async function clean() {
  SEAL._resetPass()
  await fs.rm(VAULT, { force: true })
}

function fakeCtx(init, opts) {
  const store = new Map(Object.entries(init || {}))
  const failSet = (opts && opts.failSet) || new Set()
  const failUnset = (opts && opts.failUnset) || new Set()
  const creds = {
    async resolve(ref) { return store.has(ref) ? { value: store.get(ref), source: 'store' } : undefined },
    async describe(ref) { return { configured: store.has(ref), writable: true } },
    async set(ref, v) {
      if (failSet.has(ref)) throw new Error('cred write refused')
      store.set(ref, String(v))
    },
    async unset(ref) {
      if (failUnset.has(ref)) throw new Error('cred unset refused')
      store.delete(ref)
    },
  }
  return { ctx: { get: (n) => (n === 'credentials' ? creds : undefined), credentials: creds }, store }
}

await ok('插件显式 inject credentials，启动时等凭据服务就绪', async () => {
  assert.ok(Array.isArray(INDEX.inject), 'inject 应为数组')
  assert.ok(INDEX.inject.includes('credentials'), 'inject 缺 credentials')
})

await ok('记住的口令是错的：清掉记住值且真正回到上锁态', async () => {
  await clean()
  await SEAL.sealFile({ [AUTH.CRED_REF]: FAKE }, PASS, VAULT)
  SEAL.lock()
  const f = fakeCtx({ [AUTH.PASS_REF]: WRONG })
  const r = await AUTH.autoUnlock(f.ctx)
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'bad-pass')
  assert.equal(f.store.has(AUTH.PASS_REF), false, '错口令必须立刻弃用')
  assert.equal(SEAL.isUnlocked(), false, '错口令失败后内存解锁标志必须清掉')
})

await ok('启用时「记住口令」写失败：不谎称已记住，令牌仍已进保险箱', async () => {
  await clean()
  const f = fakeCtx({ [AUTH.CRED_REF]: FAKE }, { failSet: new Set([AUTH.PASS_REF]) })
  const r = await AUTH.enableVault(f.ctx, PASS, { remember: true })
  assert.equal(r.ok, true)
  assert.equal(r.remembered, false, '凭据写入失败却报 remembered:true')
  assert.match(String(r.note || ''), /没记住|未记住|没能记住/)
  assert.equal(f.store.has(AUTH.CRED_REF), false, '令牌明文应已搬进保险箱')
  assert.equal(f.store.has(AUTH.PASS_REF), false)
  assert.equal(await SEAL.vaultExists(VAULT), true)
})

await ok('手输口令解锁时记住失败：本次解锁有效，但如实报 remembered:false', async () => {
  await clean()
  await SEAL.sealFile({ [AUTH.CRED_REF]: FAKE }, PASS, VAULT)
  SEAL.lock()
  const f = fakeCtx({}, { failSet: new Set([AUTH.PASS_REF]) })
  const r = await AUTH.unlockVault(PASS, f.ctx)
  assert.equal(r.ok, true)
  assert.equal(r.remembered, false)
  assert.match(String(r.note || ''), /没记住|未记住|没能记住/)
  assert.equal((await AUTH.resolveToken(f.ctx)).token, FAKE)
})

await ok('立即上锁时忘口令失败：报 ok:false 并说明仍记得，不假装成功', async () => {
  await clean()
  const f = fakeCtx({ [AUTH.CRED_REF]: FAKE }, { failUnset: new Set([AUTH.PASS_REF]) })
  const e = await AUTH.enableVault(f.ctx, PASS, { remember: true })
  assert.equal(e.ok, true)
  assert.equal(f.store.get(AUTH.PASS_REF), PASS)
  const r = await AUTH.lockVaultAndForget(f.ctx)
  assert.equal(r.ok, false)
  assert.equal(r.locked, true)
  assert.equal(r.remembered, true)
  assert.match(String(r.error || ''), /口令没清掉|没忘掉/)
  assert.equal(SEAL.isUnlocked(), false, '令牌本身仍要锁住')
})

await ok('已启用但上锁：describeAuth 报 locked，不等于未登录', async () => {
  await clean()
  await SEAL.sealFile({ [AUTH.CRED_REF]: FAKE }, PASS, VAULT)
  SEAL.lock()
  const f = fakeCtx({ [AUTH.PASS_REF]: WRONG })
  const d = await AUTH.describeAuth(f.ctx)
  assert.equal(d.vault.enabled, true)
  assert.equal(d.vault.unlocked, false)
  assert.equal(d.locked, true)
  assert.equal(d.configured, false, '没有可用令牌时 configured 仍为 false')
  assert.equal(f.store.has(AUTH.PASS_REF), false)
  assert.equal(SEAL.isUnlocked(), false)
})

await fs.rm(tmp, { recursive: true, force: true })
console.log('BOOT OK ' + pass + '/' + EXPECT)
assert.equal(pass, EXPECT)
