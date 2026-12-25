/**
 * D8-22 令牌续期验收（借鉴 gh CLI 的 `--expiring`：过期令牌 + refresh_token 轮换）
 *   node tests/d8-22-refresh-check.mjs [--json]
 *
 * 只测 lib 层：不联网、不碰真凭据。fake ctx 提供 credentials 服务的最小面（resolve/set/unset/describe）。
 */
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
// 测试隔离：真机若已启用口令保险箱，不隔离会读到真文件、锁着时拿不到令牌 → 假红
process.env.D8_STAR_DIR = mkdtempSync(join(tmpdir(), 'd8refresh-'))
const AUTH = await import(pathToFileURL(join(HERE, '..', 'lib', 'gh_auth.mjs')).href)
const REFRESH = await import(pathToFileURL(join(HERE, '..', 'lib', 'gh_refresh.mjs')).href)
const DEVICE = await import(pathToFileURL(join(HERE, '..', 'lib', 'gh_device.mjs')).href)

const store = []
function eq(a, b, l) { if (a !== b) throw new Error((l || '') + ' 期望 ' + JSON.stringify(b) + ' 实际 ' + JSON.stringify(a)) }
function ok(v, l) { if (!v) throw new Error(l || '断言失败') }
function check(name, fn) {
  try { fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, detail: String((e && e.message) || e) }) }
}
async function acheck(name, fn) {
  try { await fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, detail: String((e && e.message) || e) }) }
}

/** 假凭据服务：只有 resolve/set/unset/describe 这四个面是真的会用到的 */
function fakeCtx(init) {
  const m = new Map(Object.entries(init || {}))
  return {
    _m: m,
    credentials: {
      async resolve(ref) { return m.has(ref) ? { value: m.get(ref), source: 'store' } : undefined },
      async set(ref, v) { m.set(ref, String(v)) },
      async unset(ref) { m.delete(ref) },
      async describe(ref) { return { configured: m.has(ref), writable: true } },
    },
  }
}
/** 记录调用的假 fetch：body 里带 grant_type，用来验「第二次用的是新 refresh」 */
function fakeFetch(reply) {
  const calls = []
  const f = async (url, init) => {
    const body = String((init && init.body) || '')
    calls.push({ url, body })
    const out = typeof reply === 'function' ? reply(body, calls.length) : reply
    return { status: out.status || 200, json: async () => out.json, headers: { get: () => null } }
  }
  f.calls = calls
  return f
}

const ACCESS = 'gho_' + 'A'.repeat(36)
const REFRESH1 = 'ghr_' + 'B'.repeat(36)
const REFRESH2 = 'ghr_' + 'C'.repeat(36)

let r

// 1. 内置公共 client id
check('内置 Client ID 已填（不再要每个用户自己建 App）', () => {
  ok(DEVICE.BUILTIN_CLIENT_ID && DEVICE.BUILTIN_CLIENT_ID.length >= 16, 'BUILTIN_CLIENT_ID 为空')
  ok(/^[A-Za-z0-9]{16,}$/.test(DEVICE.BUILTIN_CLIENT_ID), '形态不像 GitHub client id')
})

// 2. setToken 带 grant：access 与 refresh 各进各的引用
await acheck('存令牌时 refresh 一并入库（两条引用分开）', async () => {
  const ctx = fakeCtx({})
  const s = await AUTH.setToken(ctx, ACCESS, { refresh: REFRESH1, expiresIn: 28800 })
  eq(s.ok, true)
  eq(ctx._m.get('D8_GH_TOKEN'), ACCESS)
  eq(ctx._m.get('D8_GH_REFRESH'), REFRESH1)
})

// 3. 没有 refresh 时刷新退化成「用现有令牌」
await acheck('没有 refresh_token 时直接用现有令牌（不误判成失败）', async () => {
  const ctx = fakeCtx({ D8_GH_TOKEN: ACCESS })
  const f = fakeFetch({ json: { error: 'should_not_be_called' } })
  r = await REFRESH.refreshAccess({ ctx, clientId: 'cid', fetchImpl: f })
  eq(r.ok, true); eq(r.refreshed, false); eq(r.token, ACCESS)
  eq(f.calls.length, 0, '不该发请求')
})

// 4. 正常刷新：grant_type=refresh_token、存回新的一对、轮换生效
await acheck('刷新成功：请求体正确、access/refresh 都换成新的', async () => {
  const ctx = fakeCtx({ D8_GH_TOKEN: ACCESS, D8_GH_REFRESH: REFRESH1 })
  const newAccess = 'gho_' + 'D'.repeat(36)
  const f = fakeFetch({ json: { access_token: newAccess, refresh_token: REFRESH2, expires_in: 28800 } })
  r = await REFRESH.refreshAccess({ ctx, clientId: 'cid-1', fetchImpl: f })
  eq(r.ok, true); eq(r.refreshed, true); eq(r.token, newAccess)
  const body = f.calls[0].body
  ok(body.includes('grant_type=refresh_token'), '没带 grant_type=refresh_token：' + body)
  ok(body.includes('client_id=cid-1'), '没带 client_id')
  ok(body.includes('refresh_token=' + REFRESH1), '没带旧 refresh')
  ok(!body.includes('client_secret'), '公共客户端不该带 client_secret')
  eq(ctx._m.get('D8_GH_TOKEN'), newAccess)
  eq(ctx._m.get('D8_GH_REFRESH'), REFRESH2)
})

// 5. 轮换后第二次必须用新的那只 refresh（老的在 GitHub 侧已作废）
await acheck('第二次刷新用的是轮换后的新 refresh_token', async () => {
  const ctx = fakeCtx({ D8_GH_TOKEN: ACCESS, D8_GH_REFRESH: REFRESH2 })
  const f = fakeFetch({ json: { access_token: 'gho_' + 'E'.repeat(36), refresh_token: 'ghr_' + 'F'.repeat(36) } })
  r = await REFRESH.refreshAccess({ ctx, clientId: 'cid-1', fetchImpl: f })
  eq(r.ok, true)
  ok(f.calls[0].body.includes(REFRESH2), '第二轮没用新 refresh')
  ok(!f.calls[0].body.includes(REFRESH1), '第二轮还在用旧 refresh')
})

// 6. invalid_grant：判为致命、旧令牌不动（不因刷新失败把用户登出）
await acheck('refresh 失效：报致命错但不删旧令牌', async () => {
  const ctx = fakeCtx({ D8_GH_TOKEN: ACCESS, D8_GH_REFRESH: REFRESH1 })
  const f = fakeFetch({ json: { error: 'invalid_grant', error_description: 'The refresh token passed is incorrect or expired.' } })
  r = await REFRESH.refreshAccess({ ctx, clientId: 'cid', fetchImpl: f })
  eq(r.ok, false); eq(r.fatal, true)
  ok(/invalid_grant/.test(r.error), '错误里丢了原因：' + r.error)
  ok(!r.error.includes(REFRESH1), '错误信息里出现了 refresh 明文')
  eq(ctx._m.get('D8_GH_TOKEN'), ACCESS, '旧令牌被删了')
})

// 7. 网络失败：非致命，可重试
await acheck('网络失败不算致命（还能重试）', async () => {
  const ctx = fakeCtx({ D8_GH_TOKEN: ACCESS, D8_GH_REFRESH: REFRESH1 })
  const f = async () => { throw new Error('ECONNRESET') }
  r = await REFRESH.refreshAccess({ ctx, clientId: 'cid', fetchImpl: f })
  eq(r.ok, false); eq(r.fatal, false)
  ok(/网络失败/.test(r.error))
})

// 8. 缺 client id：判致命并说清原因
await acheck('没有 Client ID 就刷不了，如实说', async () => {
  const ctx = fakeCtx({ D8_GH_TOKEN: ACCESS, D8_GH_REFRESH: REFRESH1 })
  r = await REFRESH.refreshAccess({ ctx, clientId: '', fetchImpl: fakeFetch({ json: {} }) })
  eq(r.ok, false); eq(r.fatal, true); ok(/Client ID/.test(r.error))
})

// 9. 撤销要撤干净
await acheck('清除令牌时 refresh 一起清掉', async () => {
  const ctx = fakeCtx({ D8_GH_TOKEN: ACCESS, D8_GH_REFRESH: REFRESH1 })
  const c = await AUTH.clearToken(ctx)
  eq(c.ok, true)
  eq(ctx._m.has('D8_GH_REFRESH'), false, 'refresh 还留着')
})

// 10. 刷新回来的新令牌在界面上同样只露占位编码
await acheck('刷新后的令牌在界面也只显示占位编码', async () => {
  const ctx = fakeCtx({})
  // 刻意用占位串里不出现的字符（引用名 D8_GH_TOKEN 只含大写与数字），这样才能证明没夹带真值
  const s = await AUTH.setToken(ctx, 'gho_' + 'z'.repeat(36), { refresh: REFRESH1 })
  eq(s.masked, '{{secret:D8_GH_TOKEN}}')
  ok(!s.masked.includes('z'), '占位串带了真值')
})

const failed = store.filter((x) => !x.ok)
if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ total: store.length, failed: failed.length, results: store }, null, 2))
} else {
  for (const x of store) console.log((x.ok ? '  ok   ' : '  FAIL ') + x.name + (x.ok ? '' : '\n       ' + x.detail))
  console.log('\n== D8-22 令牌续期 · ' + (store.length - failed.length) + '/' + store.length + (failed.length ? ' 失败' : ' 通过') + ' ==')
}
process.exit(failed.length ? 1 : 0)
