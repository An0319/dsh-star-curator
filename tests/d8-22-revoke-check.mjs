/**
 * D8-22-5 撤销演练验收：GitHub 侧撤销授权／面板「清除令牌」之后点刷新，必须明示「登录失效，已降级匿名」，不许空白、不许静默。
 *   node tests/d8-22-revoke-check.mjs [--json]
 *
 * 只测路由层：真库临时文件 + 假凭据服务 + 假 fetch（不联网、不碰真令牌）。
 * 判据（三条）：
 *  1) 令牌被 GitHub 判 401（撤销/过期）且续期不成 → 走匿名，返回体 `degraded:true`、`mode:'public'`、`source:'public'`。
 *  2) 话术里必须有「登录失效，已降级匿名」＋原因，且提示要重新登录才看得到私有收藏。
 *  3) 限流 403／网络错误**不许**降级（拿匿名结果冒充全量是骗人）。
 */
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, unlinkSync, mkdtempSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
// 测试隔离：不读真保险箱、不碰真凭据
process.env.D8_STAR_DIR = mkdtempSync(join(tmpdir(), 'd8revoke-'))
const { apply } = await import(pathToFileURL(join(HERE, '..', 'lib', 'index.mjs')).href)
const { schemaPath } = await import(pathToFileURL(join(HERE, 'paths.mjs')).href)

const jsonOut = process.argv.includes('--json')
const store = []
function ok(v, l) { if (!v) throw new Error(l || '断言失败') }
function eq(a, b, l) { if (a !== b) throw new Error((l || '') + '：期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a)) }
function check(name, fn) {
  try { fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, detail: String((e && e.message) || e) }) }
}
async function acheck(name, fn) {
  try { await fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, detail: String((e && e.message) || e) }) }
}

const dbPath = join(mkdtempSync(join(tmpdir(), 'd8revoke-db-')), 'l.db')
function buildDb() {
  if (existsSync(dbPath)) unlinkSync(dbPath)
  const db = new DatabaseSync(dbPath)
  db.exec(readFileSync(schemaPath(), 'utf8'))
  db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,description) VALUES(201,'octo/alpha','插件','A','github','h1','Alpha')").run()
  db.close()
}
buildDb()

function fakeCtx(init) {
  const m = new Map(Object.entries(init || {}))
  return {
    credentials: {
      async resolve(ref) { return m.has(ref) ? { value: m.get(ref), source: 'store' } : undefined },
      async set(ref, v) { m.set(ref, String(v)) },
      async unset(ref) { m.delete(ref) },
      async describe(ref) { return { configured: m.has(ref), writable: true } },
    },
  }
}
function mkReq(method, body) {
  const req = new EventEmitter(); req.method = method
  setImmediate(() => { if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') })
  return req
}
function mkRes() { return { status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } } }
function mkServer() { const routes = new Map(); return { routes, register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } } }
async function call(server, path, body) {
  const h = server.routes.get(path); if (!h) throw new Error('route missing ' + path)
  const res = mkRes(); await h(mkReq('POST', body), res)
  let json = null; try { json = res.body ? JSON.parse(res.body) : null } catch (_) {}
  return { status: res.status, json, raw: res.body }
}

const ORIG_FETCH = globalThis.fetch
/** 假 GitHub：令牌请求一律 401；匿名请求按 users/{login}/starred 给一条公开仓 */
function installFetch(mode) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    const auth = String((init && init.headers && (init.headers.authorization || init.headers.Authorization)) || '')
    calls.push({ url: u, auth: !!auth })
    if (mode === 'ratelimit' && auth) {
      return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403, headers: { 'content-type': 'application/json' } })
    }
    if (auth) {
      return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401, headers: { 'content-type': 'application/json' } })
    }
    if (/\/users\/[^/]+\/starred/.test(u)) {
      // 第 2 页起给空数组：否则假服务器每页都回同一条，分页永远不会收工
      if (/[?&]page=([2-9]|\d{2,})/.test(u)) {
        return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify([{
        starred_at: '2026-12-01T00:00:00Z',
        repo: { id: 201, full_name: 'octo/alpha', topics: [], stargazers_count: 10, owner: { login: 'octo' } },
      }]), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    // 续期端点（OAuth token exchange）没 refresh_token 时必然失败
    return new Response(JSON.stringify({ error: 'bad_refresh_token' }), { status: 400, headers: { 'content-type': 'application/json' } })
  }
  return calls
}

// ---------- 1. 令牌被撤（401）→ 降级匿名并说明 ----------
{
  const server = mkServer()
  apply({ get: (n) => (n === 'webServer' ? server : null) }, { dbPath })
  const ctx = fakeCtx({ D8_GH_TOKEN: 'ghp_' + 'revoked' + 'A'.repeat(32) })
  installFetch('401')
  let r = null
  await acheck('撤销后刷新：降级匿名且话术说清', async () => {
    // apply 用的 ctx 在闭包里；这里再 apply 一次换成带凭据的 ctx
    const server2 = mkServer()
    apply({ get: (n) => (n === 'webServer' ? server2 : null), credentials: ctx.credentials }, { dbPath })
    r = await call(server2, '/dsh-star-curator/refresh', {})
    eq(r.status, 200, 'HTTP 状态')
    ok(r.json && r.json.ok === true, '仍要返回 ok:true（匿名成功了）')
    eq(r.json && r.json.degraded, true, 'degraded 标记')
    eq(r.json && r.json.mode, 'public', 'mode')
    eq(r.json && r.json.source, 'public', 'source')
    ok(/登录失效，已降级匿名/.test(String(r.json && r.json.summary)), '话术要含「登录失效，已降级匿名」：' + String(r.json && r.json.summary))
    ok(/重新登录/.test(String(r.json && r.json.summary)), '话术要点明重新登录才看得到私有收藏')
    ok(r.json && r.json.degradedReason, 'degradedReason 要带上 GitHub 的原话')
    ok(!/ghp_|gho_|github_pat_/.test(r.raw || ''), '返回体不能漏令牌片段')
  })
}

// ---------- 2. 限流 403 不许降级 ----------
{
  const ctx = fakeCtx({ D8_GH_TOKEN: 'ghp_' + 'ratelimited' + 'B'.repeat(28) })
  installFetch('ratelimit')
  await acheck('限流 403 不降级（不许拿匿名冒充全量）', async () => {
    const server2 = mkServer()
    apply({ get: (n) => (n === 'webServer' ? server2 : null), credentials: ctx.credentials }, { dbPath })
    const r = await call(server2, '/dsh-star-curator/refresh', {})
    ok(r.status !== 200, '失败要报失败，实际 ' + r.status)
    ok(!/degraded/.test(r.raw || ''), '返回体不该出现 degraded')
  })
}

// ---------- 3. 没令牌（清除令牌后）→ 直接匿名，不算「登录失效」 ----------
{
  const ctx = fakeCtx({})
  installFetch('401')
  await acheck('清除令牌后刷新：匿名跑通但不谎报登录失效', async () => {
    const server2 = mkServer()
    apply({ get: (n) => (n === 'webServer' ? server2 : null), credentials: ctx.credentials }, { dbPath })
    const r = await call(server2, '/dsh-star-curator/refresh', {})
    eq(r.status, 200, 'HTTP 状态')
    eq(r.json && r.json.mode, 'public', 'mode')
    ok(!r.json || r.json.degraded !== true, '没令牌不是「登录失效」，不该带 degraded')
    ok(!/登录失效/.test(String(r.json && r.json.summary)), '不该出现「登录失效」')
  })
}

globalThis.fetch = ORIG_FETCH

const pass = store.filter((s) => s.ok).length
const fail = store.length - pass
if (jsonOut) console.log(JSON.stringify({ pass, fail, results: store }, null, 2))
else {
  for (const s of store) if (!s.ok) console.log('  FAIL:', s.name, '—', s.detail)
  console.log(`d8-22-revoke-check: ${pass}/${store.length} 通过`)
}
process.exit(fail === 0 ? 0 : 1)
