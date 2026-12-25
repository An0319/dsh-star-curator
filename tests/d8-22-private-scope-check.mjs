/**
 * D8-22-12 · 私有库可见性验收（不联网、不碰真凭据）
 *
 * 口径：
 *   · 有令牌时永远走 /user/starred（带授权才能看到私有收藏），即使调用里还带了 user；
 *   · 匿名请求才走 /users/{user}/starred，且不发空 Authorization 头；
 *   · 读取 X-OAuth-Scopes：只有 public_repo 时不能谎称 full，必须提示重新授权拿 repo；
 *   · 细粒度 PAT 没有该响应头时不误报；
 *   · 设备流完成时若 GitHub 只授予 public_repo，要直接给出 repo 权限的重新授权提示；
 *   · 403 缺权限的失败响应要带 needsReauth/missingRepoScope，让界面别只说「去登录」。
 */
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, unlinkSync, mkdtempSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
process.env.D8_STAR_DIR = mkdtempSync(join(tmpdir(), 'd8scope-'))
const SF = await import(pathToFileURL(join(HERE, '..', 'lib', 'star_fetch.mjs')).href)
const DEVICE = await import(pathToFileURL(join(HERE, '..', 'lib', 'gh_device.mjs')).href)
const { apply } = await import(pathToFileURL(join(HERE, '..', 'lib', 'index.mjs')).href)
const { schemaPath } = await import(pathToFileURL(join(HERE, 'paths.mjs')).href)

const store = []
function eq(a, b, l) { if (a !== b) throw new Error((l || '') + '：期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a)) }
function ok(v, l) { if (!v) throw new Error(l || '断言失败') }
function has(s, sub, l) { if (!String(s || '').includes(sub)) throw new Error((l || '') + '：缺「' + sub + '」，实际 ' + JSON.stringify(s)) }
function check(name, fn) { try { fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, detail: String((e && e.message) || e) }) } }
async function acheck(name, fn) { try { await fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, detail: String((e && e.message) || e) }) } }

const TOKEN = 'gho_' + 'P'.repeat(36)
function item(id, fullName, priv) {
  return { starred_at: '2026-12-20T00:00:00Z', repo: { id, full_name: fullName, private: !!priv, topics: [], stargazers_count: 3, owner: { login: 'octo' } } }
}
/** 假 fetch：按页返回；headers 用真正的 Headers，兼顾大小写不敏感 */
function fakeFetch(pages, calls, headerSet) {
  return async (url, init) => {
    calls.push({ url: String(url), headers: (init && init.headers) || {} })
    const m = /[?&]page=(\d+)/.exec(String(url))
    const page = m ? Number(m[1]) : 1
    const spec = pages[page] || { body: [] }
    const headers = new Headers(Object.assign({ 'x-ratelimit-remaining': '4999' }, headerSet || {}, spec.headers || {}))
    return { status: spec.status || 200, ok: !spec.status || (spec.status >= 200 && spec.status < 300), headers, json: async () => spec.body }
  }
}

// ---------- A. 抓取路径与 scope 元数据 ----------
await acheck('有令牌即使带 user 也走 /user/starred，并拿到私有收藏 + hasRepoScope', async () => {
  const calls = []
  const r = await SF.fetchAllStarred({
    token: TOKEN, user: 'octo', fetchImpl: fakeFetch({ 1: { body: [item(901, 'octo/private-one', true)] } }, calls, { 'x-oauth-scopes': 'repo, read:user' }),
  })
  eq(r.ok, true, r.error)
  ok(calls[0].url.startsWith('https://api.github.com/user/starred?'), '有令牌却走了别的路径：' + calls[0].url)
  ok(!calls[0].url.includes('/users/octo/starred'), '有令牌不能走公开用户路径：' + calls[0].url)
  eq(calls[0].headers.authorization, 'Bearer ' + TOKEN)
  eq(r.items.length, 1)
  eq(r.items[0].repo.private, true, '私有收藏没被返回')
  eq(r.scopeKnown, true)
  eq(r.hasRepoScope, true)
  eq(r.missingRepoScope, false)
  eq((r.scopes || []).join(','), 'repo,read:user')
})

await acheck('令牌只有 public_repo：成功但标记 missingRepoScope，不许算 full', async () => {
  const calls = []
  const r = await SF.fetchAllStarred({
    token: TOKEN, fetchImpl: fakeFetch({ 1: { body: [item(902, 'octo/only-public', false)] } }, calls, { 'x-oauth-scopes': 'public_repo, read:user' }),
  })
  eq(r.ok, true, r.error)
  eq(r.scopeKnown, true)
  eq(r.hasRepoScope, false)
  eq(r.missingRepoScope, true)
  eq((r.scopes || []).join(','), 'public_repo,read:user')
})

await acheck('响应没有 X-OAuth-Scopes（细粒度 PAT）：scopeKnown=false，不误报缺权限', async () => {
  const calls = []
  const r = await SF.fetchAllStarred({
    token: TOKEN, fetchImpl: fakeFetch({ 1: { body: [item(903, 'octo/fine-pat', true)] } }, calls),
  })
  eq(r.ok, true, r.error)
  eq(r.scopeKnown, false)
  eq(r.hasRepoScope, null)
  eq(r.missingRepoScope, false)
  eq((r.scopes || []).length, 0)
})

await acheck('细粒度 PAT 即使带空 X-OAuth-Scopes 头：仍按未知处理，不误报缺 repo', async () => {
  const calls = []
  const fine = 'github_pat_' + 'F'.repeat(40)
  const r = await SF.fetchAllStarred({
    token: fine, fetchImpl: fakeFetch({ 1: { body: [item(905, 'octo/fine-pat-2', true)] } }, calls, { 'x-oauth-scopes': '' }),
  })
  eq(r.ok, true, r.error)
  eq(r.scopeKnown, false)
  eq(r.hasRepoScope, null)
  eq(r.missingRepoScope, false)
  eq(r.items[0].repo.private, true)
})

await acheck('匿名请求走 /users/{user}/starred 且不发空 Authorization 头', async () => {
  const calls = []
  const r = await SF.fetchAllStarred({ user: 'octo', fetchImpl: fakeFetch({ 1: { body: [item(904, 'octo/public', false)] } }, calls) })
  eq(r.ok, true, r.error)
  ok(calls[0].url.startsWith('https://api.github.com/users/octo/starred?'), '匿名应走公开用户路径：' + calls[0].url)
  eq(Object.prototype.hasOwnProperty.call(calls[0].headers, 'authorization'), false, '匿名请求不该带空 Authorization')
})

await acheck('403 且响应显示只有 public_repo：明确缺 repo 权限并标记需重新授权', async () => {
  const calls = []
  const r = await SF.fetchAllStarred({
    token: TOKEN, fetchImpl: fakeFetch({ 1: { status: 403, body: { message: 'Resource not accessible' }, headers: { 'x-oauth-scopes': 'public_repo' } } }, calls),
  })
  eq(r.ok, false)
  eq(r.status, 403)
  eq(r.needsReauth, true)
  eq(r.missingRepoScope, true)
  eq(r.scopeKnown, true)
  has(r.error, 'public_repo')
  has(r.error, '缺 repo')
  has(r.error, '重新授权')
})

await acheck('403 但令牌已有 repo（疑似限流）：不误报缺权限/不需重新授权', async () => {
  const calls = []
  const r = await SF.fetchAllStarred({
    token: TOKEN, fetchImpl: fakeFetch({ 1: { status: 403, body: { message: 'API rate limit exceeded' }, headers: { 'x-oauth-scopes': 'repo' } } }, calls),
  })
  eq(r.ok, false)
  eq(r.needsReauth, false)
  eq(r.missingRepoScope, false)
})

// ---------- B. 设备流授权结果 ----------
function jres(json, status) {
  return { ok: (status || 200) >= 200 && (status || 200) < 300, status: status || 200, json: async () => json }
}
function fakeGithub(replies) {
  let i = 0
  return async () => replies[Math.min(i++, replies.length - 1)]
}
const START = jres({ device_code: 'dc-one', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 })

await acheck('设备流请求 repo 但 GitHub 只授予 public_repo：完成时返回重新授权提示', async () => {
  DEVICE._resetFlows()
  const f = fakeGithub([START, jres({ access_token: TOKEN, token_type: 'bearer', scope: 'public_repo' })])
  const out = await DEVICE.startDeviceFlow({ clientId: 'Ov23livC6Xyrb89DDW4G', scope: 'repo', fetchImpl: f })
  eq(out.scope, 'repo')
  const r = await DEVICE.pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: () => ({ ok: true, masked: '{{secret:D8_GH_TOKEN}}' }) })
  eq(r.state, 'done')
  eq(r.requestedScope, 'repo')
  eq(r.scope, 'public_repo')
  eq(r.needsRepoScope, true)
  has(r.scopeWarning, 'public_repo')
  has(r.scopeWarning, '私有仓')
  has(r.scopeWarning, '重新授权')
  has(r.scopeWarning, 'repo')
  ok(!JSON.stringify(r).includes(TOKEN), 'poll 返回体漏了令牌')
})

await acheck('设备流拿到 repo scope：不产生权限警告', async () => {
  DEVICE._resetFlows()
  const f = fakeGithub([START, jres({ access_token: TOKEN, token_type: 'bearer', scope: 'repo, read:user' })])
  const out = await DEVICE.startDeviceFlow({ clientId: 'Ov23livC6Xyrb89DDW4G', scope: 'repo', fetchImpl: f })
  const r = await DEVICE.pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: () => ({ ok: true, masked: '{{secret:D8_GH_TOKEN}}' }) })
  eq(r.state, 'done')
  eq(r.needsRepoScope, false)
  eq(r.scopeWarning, null)
})

await acheck('设备流重复 poll 仍返回同一份 scope 结果（幂等，不丢警告）', async () => {
  DEVICE._resetFlows()
  const f = fakeGithub([START, jres({ access_token: TOKEN, token_type: 'bearer', scope: 'public_repo' })])
  const out = await DEVICE.startDeviceFlow({ clientId: 'Ov23livC6Xyrb89DDW4G', scope: 'repo', fetchImpl: f })
  await DEVICE.pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: () => ({ ok: true, masked: '{{secret:D8_GH_TOKEN}}' }) })
  const again = await DEVICE.pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: () => { throw new Error('不该二次存') } })
  eq(again.state, 'done')
  eq(again.needsRepoScope, true)
  has(again.scopeWarning, '重新授权')
})

// ---------- C. /refresh 路由：真库 + 假 GitHub ----------
const dbPath = join(mkdtempSync(join(tmpdir(), 'd8scope-db-')), 'l.db')
function buildDb() {
  if (existsSync(dbPath)) unlinkSync(dbPath)
  const db = new DatabaseSync(dbPath)
  db.exec(readFileSync(schemaPath(), 'utf8'))
  db.close()
}
buildDb()

function fakeCtx(init) {
  const m = new Map(Object.entries(init || {}))
  const creds = {
    async resolve(ref) { return m.has(ref) ? { value: m.get(ref), source: 'store' } : undefined },
    async describe(ref) { return { configured: m.has(ref), writable: true } },
    async set(ref, v) { m.set(ref, String(v)) },
    async unset(ref) { m.delete(ref) },
  }
  return { get: (n) => (n === 'credentials' ? creds : undefined), credentials: creds, _m: m }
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
function installFetch(handler) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init: init || {} })
    return handler(String(url), init || {})
  }
  return calls
}
function okJson(body, extraHeaders) {
  return new Response(JSON.stringify(body), { status: 200, headers: Object.assign({ 'content-type': 'application/json', 'x-ratelimit-remaining': '4999' }, extraHeaders || {}) })
}

try {
  await acheck('路由：带令牌刷新即使 body 带 user 也走授权端点，私有库落库且 mode=full', async () => {
    buildDb()
    const ctx = fakeCtx({ D8_GH_TOKEN: TOKEN })
    const calls = installFetch((url, init) => {
      const page = Number(/[?&]page=(\d+)/.exec(url)[1])
      return okJson(page === 1 ? [item(911, 'octo/private-api', true)] : [], { 'x-oauth-scopes': 'repo, read:user' })
    })
    const server = mkServer()
    apply({ get: (n) => (n === 'webServer' ? server : null), credentials: ctx.credentials }, { dbPath })
    const r = await call(server, '/dsh-star-curator/refresh', { user: 'octo' })
    eq(r.status, 200, r.raw)
    eq(r.json.ok, true)
    eq(r.json.mode, 'full')
    eq(r.json.missingRepoScope, false)
    eq(r.json.hasRepoScope, true)
    eq(r.json.needsReauth, false)
    ok(calls[0].url.startsWith('https://api.github.com/user/starred?'), '路由传了 user 就走公开端点：' + calls[0].url)
    ok(String(calls[0].init.headers.authorization || '').startsWith('Bearer '))
    const db = new DatabaseSync(dbPath)
    try {
      const row = db.prepare('SELECT repo_id, full_name FROM repo_facts WHERE repo_id=911').get()
      ok(row && row.full_name === 'octo/private-api', '私有收藏没有落库')
    } finally { db.close() }
    ok(!/gho_|PPPPPPPP/.test(r.raw), '返回体漏了令牌')
  })

  await acheck('路由：令牌只有 public_repo → 200 但 mode=limited 且 summary 提示重新授权 repo', async () => {
    buildDb()
    const ctx = fakeCtx({ D8_GH_TOKEN: TOKEN })
    installFetch((url) => {
      const page = Number(/[?&]page=(\d+)/.exec(url)[1])
      return okJson(page === 1 ? [item(912, 'octo/public-only', false)] : [], { 'x-oauth-scopes': 'public_repo, read:user' })
    })
    const server = mkServer()
    apply({ get: (n) => (n === 'webServer' ? server : null), credentials: ctx.credentials }, { dbPath })
    const r = await call(server, '/dsh-star-curator/refresh', {})
    eq(r.status, 200, r.raw)
    eq(r.json.ok, true)
    eq(r.json.mode, 'limited')
    eq(r.json.missingRepoScope, true)
    eq(r.json.hasRepoScope, false)
    eq(r.json.needsReauth, true)
    eq((r.json.scopes || []).join(','), 'public_repo,read:user')
    has(r.json.summary, '缺 repo')
    has(r.json.summary, '重新授权')
  })

  await acheck('路由：403 缺 repo 权限 → 409 失败体带 needsReauth/missingRepoScope 和可操作提示', async () => {
    buildDb()
    const ctx = fakeCtx({ D8_GH_TOKEN: TOKEN })
    installFetch((url) => {
      return new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), {
        status: 403, headers: { 'content-type': 'application/json', 'x-oauth-scopes': 'public_repo' },
      })
    })
    const server = mkServer()
    apply({ get: (n) => (n === 'webServer' ? server : null), credentials: ctx.credentials }, { dbPath })
    const r = await call(server, '/dsh-star-curator/refresh', {})
    eq(r.status, 409, r.raw)
    eq(r.json.ok, undefined)
    eq(r.json.needsReauth, true)
    eq(r.json.missingRepoScope, true)
    has(r.json.error, 'public_repo')
    has(r.json.error, '重新授权')
    ok(!/degraded/.test(r.raw), '403 缺权限不是撤销，不能降级假装匿名成功')
  })

  await acheck('路由：403 限流（有 repo）不误标 needsReauth', async () => {
    buildDb()
    const ctx = fakeCtx({ D8_GH_TOKEN: TOKEN })
    installFetch(() => new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
      status: 403, headers: { 'content-type': 'application/json', 'x-oauth-scopes': 'repo' },
    }))
    const server = mkServer()
    apply({ get: (n) => (n === 'webServer' ? server : null), credentials: ctx.credentials }, { dbPath })
    const r = await call(server, '/dsh-star-curator/refresh', {})
    eq(r.status, 409, r.raw)
    ok(r.json.needsReauth !== true, '限流不该要求重新授权：' + r.raw)
    ok(!/degraded/.test(r.raw), '限流不能降级')
  })
} finally {
  globalThis.fetch = ORIG_FETCH
}

// 界面静态护栏：必须使用后端 scopeWarning，且刷新错误不能再一律改写成「去登录」
const CLIENT = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
check('界面：设备授权完成时展示后端 scopeWarning（提示重新授权 repo）', () => {
  has(CLIENT, 'j.scopeWarning')
  has(CLIENT, 'needsRepoScope')
})
check('界面：刷新失败保留后端具体原因（不把缺权限 403 一律改写成去 GitHub 登录）', () => {
  const m = /function doRefresh\(\)[\s\S]{0,1800}/.exec(CLIENT)
  ok(m, '没找到 doRefresh')
  const block = m[0]
  ok(!block.includes('noAuth'), 'doRefresh 里还有把错误一律归类为没登录的 noAuth 分流')
  has(block, "刷新失败：' + m")
})

const failed = store.filter((x) => !x.ok)
for (const x of store) console.log((x.ok ? 'ok   ' : 'FAIL ') + x.name + (x.ok ? '' : ' :: ' + x.detail))
if (failed.length) {
  console.error('PRIVATE SCOPE FAIL ' + failed.length + '/' + store.length)
  process.exitCode = 1
} else {
  console.log('PRIVATE SCOPE OK ' + store.length + '/' + store.length)
}
