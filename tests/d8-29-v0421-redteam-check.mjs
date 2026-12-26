/**
 * v0.4.21 发布前红队（2026-12-26）：代码层审核发现的可疑点逐条变成可复现断言。
 * 全部临时库 + 假 fetch，不联网、不碰真库、不碰真凭据。
 *
 * 覆盖的攻击面 / 情景：
 *  A. sync_state 写入口径（路由级）：
 *     - 完整拉取 >0 条 → fresh 且更新 last_ok_at
 *     - 完整拉取 0 条（零召回）→ error 且不更新 last_ok_at（与 D8 sync_state.py 同口径）
 *     - 匿名公开模式 → partial 且保留旧 last_ok_at
 *     - 缺 repo 权限（limited）→ partial 且保留旧 last_ok_at
 *     - 403 限流 / 网络失败 → 409 且 state=error、error 非空、旧 last_ok_at 不动
 *     - 先成功后失败：失败不清掉上次成功的时间，但状态必须变成 error（不能还挂 fresh）
 *     - recordSync 收到非法 state 归 error（防御）
 *  B. Client ID 运行期护栏（路由级）：
 *     - 库里遗留坏格式 Client ID → 第一次请求就用内置，不发坏值
 *     - 格式合法但 GitHub 不认（invalid_client）→ 自动用内置重试一次，响应 clientFallback=true
 *     - 自定义与内置都失败 → 409 原错误，不回退循环
 *     - 自定义能用 → 只发一次请求、不打 clientFallback
 *     - /auth 的 clientIdConfigured 在坏值下仍为 true（回退内置）
 *  C. Client ID 校验边界（纯函数）：长度/字符/trim/清空/超长截断
 *  D. 界面静态护栏：
 *     - statusKey / computeStats 与「待确认」筛选同口径（未知状态也归 pending）
 *     - 取消编辑 Client ID 不丢其它未保存改动
 *     - 只读提示与确认框文案不再谎称「内置」（用户已配自定义时也成立）
 *     - 回退内置时登录区必须提示（不静默换掉用户的 Client ID）
 *     - 「只看待确认」空态有取消提示
 *     - 顶部条防塌选择器与 DOM 顺序
 */
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, unlinkSync, mkdtempSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
process.env.D8_STAR_DIR = mkdtempSync(join(tmpdir(), 'd8rt-'))
const { apply } = await import(pathToFileURL(join(HERE, '..', 'lib', 'index.mjs')).href)
const { schemaPath } = await import(pathToFileURL(join(HERE, 'paths.mjs')).href)
const DEVICE = await import(pathToFileURL(join(HERE, '..', 'lib', 'gh_device.mjs')).href)
const SET = await import(pathToFileURL(join(HERE, '..', 'lib', 'settings.mjs')).href)
const { recordSync } = await import(pathToFileURL(join(HERE, '..', 'lib', 'star_fetch.mjs')).href)
const { isValidClientId, setSettings, getSettings } = SET

const SRC = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
const IDX = readFileSync(join(HERE, '..', 'lib', 'index.mjs'), 'utf8')
const BUILTIN = String(DEVICE.BUILTIN_CLIENT_ID || '')
const TOKEN = 'gho_' + 'Q'.repeat(36)
const OLD_OK = '2026-12-21T03:47:31Z'

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const eq = (a, b, m) => ok(a === b, m + '（期望 ' + JSON.stringify(b) + ' 实际 ' + JSON.stringify(a) + '）')
const has = (s, sub, m) => ok(String(s == null ? '' : s).includes(sub), m + '：缺 ' + JSON.stringify(sub))
async function acheck(name, fn) {
  try { await fn() } catch (e) { fail++; console.log('  FAIL:', name, '::', String((e && e.message) || e)) }
}

// ── 路由级脚手架（同 d8-22-private-scope-check，不联网） ──
const dbPath = join(mkdtempSync(join(tmpdir(), 'd8rt-db-')), 'l.db')
function buildDb(opts) {
  const o = opts || {}
  if (existsSync(dbPath)) unlinkSync(dbPath)
  const db = new DatabaseSync(dbPath)
  db.exec(readFileSync(schemaPath(), 'utf8'))
  db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,source,revision_hash) VALUES(?,?,?,?,?)")
    .run(4242, 'octo/seed', '工具', 'github', 'h-seed')
  db.prepare("INSERT INTO sync_state(scope,state,last_ok_at) VALUES('starred','fresh',?)").run(OLD_OK)
  if (o.clientId != null) db.prepare("INSERT INTO panel_settings(key,value) VALUES('githubOauthClientId',?)").run(String(o.clientId))
  db.close()
}
function readSync() {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try { return db.prepare("SELECT state,last_ok_at,error FROM sync_state WHERE scope='starred'").get() } finally { db.close() }
}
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
async function call(server, path, method, body) {
  const h = server.routes.get(path); if (!h) throw new Error('route missing ' + path)
  const res = mkRes(); await h(mkReq(method, body), res)
  let json = null; try { json = res.body ? JSON.parse(res.body) : null } catch (_) {}
  return { status: res.status, json, raw: res.body }
}
function withServer(ctx) {
  const server = mkServer()
  apply({ get: (n) => (n === 'webServer' ? server : null), credentials: ctx.credentials }, { dbPath })
  return server
}
const ORIG_FETCH = globalThis.fetch
function installFetch(handler) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: String((init && init.body) || ''), headers: (init && init.headers) || {} })
    return handler(String(url), init || {})
  }
  return calls
}
function okJson(body, extra) {
  return new Response(JSON.stringify(body), { status: 200, headers: Object.assign({ 'content-type': 'application/json', 'x-ratelimit-remaining': '4999' }, extra || {}) })
}
function item(id, fullName, priv) {
  return { starred_at: '2026-12-20T00:00:00Z', repo: { id, full_name: fullName, private: !!priv, topics: [], stargazers_count: 3, forks_count: 1, language: 'Python', pushed_at: '2026-12-01T00:00:00Z', description: 'd', owner: { login: 'octo' } } }
}
function starFetch(pages, scopes) {
  return installFetch((url) => {
    const m = /[?&]page=(\d+)/.exec(url)
    const page = m ? Number(m[1]) : 1
    return okJson(pages[page] || [], { 'x-oauth-scopes': scopes || 'repo, read:user' })
  })
}

// ── A. sync_state 写入口径 ──
try {
  await acheck('A1 完整拉取 >0 条 → fresh 且更新 last_ok_at', async () => {
    buildDb()
    const ctx = fakeCtx({ D8_GH_TOKEN: TOKEN })
    starFetch({ 1: [item(911, 'octo/a', true), item(912, 'octo/b', false)] })
    const r = await call(withServer(ctx), '/dsh-star-curator/refresh', 'POST', {})
    eq(r.status, 200, 'A1 状态码')
    eq(r.json && r.json.sync, 'fresh', 'A1 响应 sync')
    const s = readSync()
    eq(s.state, 'fresh', 'A1 DB state')
    ok(s.last_ok_at && s.last_ok_at !== OLD_OK, 'A1 last_ok_at 应更新，仍是 ' + s.last_ok_at)
    eq(s.error, null, 'A1 error 清空')
  })

  await acheck('A2 完整拉取 0 条（零召回）→ error 且不更新 last_ok_at', async () => {
    buildDb()
    const ctx = fakeCtx({ D8_GH_TOKEN: TOKEN })
    starFetch({ 1: [] })
    const r = await call(withServer(ctx), '/dsh-star-curator/refresh', 'POST', {})
    eq(r.status, 200, 'A2 状态码')
    eq(r.json && r.json.sync, 'error', 'A2 响应 sync')
    const s = readSync()
    eq(s.state, 'error', 'A2 DB state')
    eq(s.last_ok_at, OLD_OK, 'A2 零召回不能刷新 last_ok_at')
    has(s.error, '零召回', 'A2 error 列应说明零召回')
  })

  await acheck('A3 匿名公开模式 → partial 且保留旧 last_ok_at', async () => {
    buildDb()
    const ctx = fakeCtx({})
    starFetch({ 1: [item(921, 'octo/pub', false)] })
    const r = await call(withServer(ctx), '/dsh-star-curator/refresh', 'POST', { user: 'octo' })
    eq(r.status, 200, 'A3 状态码')
    eq(r.json && r.json.sync, 'partial', 'A3 响应 sync')
    const s = readSync()
    eq(s.state, 'partial', 'A3 DB state')
    eq(s.last_ok_at, OLD_OK, 'A3 partial 不能动 last_ok_at')
  })

  await acheck('A4 缺 repo 权限（limited）→ partial 且保留旧 last_ok_at', async () => {
    buildDb()
    const ctx = fakeCtx({ D8_GH_TOKEN: TOKEN })
    starFetch({ 1: [item(931, 'octo/pub', false)] }, 'public_repo, read:user')
    const r = await call(withServer(ctx), '/dsh-star-curator/refresh', 'POST', {})
    eq(r.status, 200, 'A4 状态码')
    eq(r.json && r.json.mode, 'limited', 'A4 mode')
    eq(r.json && r.json.sync, 'partial', 'A4 响应 sync')
    eq(readSync().last_ok_at, OLD_OK, 'A4 limited 不能动 last_ok_at')
  })

  await acheck('A5 403 限流 → 409 且 state=error、error 非空、旧时间不动', async () => {
    buildDb()
    const ctx = fakeCtx({ D8_GH_TOKEN: TOKEN })
    installFetch(() => new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
      status: 403, headers: { 'content-type': 'application/json', 'x-oauth-scopes': 'repo' },
    }))
    const r = await call(withServer(ctx), '/dsh-star-curator/refresh', 'POST', {})
    eq(r.status, 409, 'A5 状态码')
    const s = readSync()
    eq(s.state, 'error', 'A5 DB state（失败不能还挂 fresh）')
    ok(typeof s.error === 'string' && s.error.length > 0, 'A5 error 列应写入失败原因')
    eq(s.last_ok_at, OLD_OK, 'A5 失败不能动上次成功时间')
  })

  await acheck('A6 网络失败 → 409 且 state=error', async () => {
    buildDb()
    const ctx = fakeCtx({ D8_GH_TOKEN: TOKEN })
    installFetch(() => { throw new Error('boom') })
    const r = await call(withServer(ctx), '/dsh-star-curator/refresh', 'POST', {})
    eq(r.status, 409, 'A6 状态码')
    const s = readSync()
    eq(s.state, 'error', 'A6 DB state')
    has(s.error, '网络失败', 'A6 error 列')
    eq(s.last_ok_at, OLD_OK, 'A6 上次成功时间不动')
  })

  await acheck('A7 先成功后失败：时间留上次成功值，状态变 error', async () => {
    buildDb()
    const ctx = fakeCtx({ D8_GH_TOKEN: TOKEN })
    starFetch({ 1: [item(941, 'octo/x', false)] })
    const ok1 = await call(withServer(ctx), '/dsh-star-curator/refresh', 'POST', {})
    eq(ok1.status, 200, 'A7 首次成功')
    const t1 = readSync().last_ok_at
    ok(t1 && t1 !== OLD_OK, 'A7 首次成功应更新时间')
    installFetch(() => { throw new Error('offline') })
    const bad = await call(withServer(ctx), '/dsh-star-curator/refresh', 'POST', {})
    eq(bad.status, 409, 'A7 二次失败')
    const s = readSync()
    eq(s.state, 'error', 'A7 状态必须 error')
    eq(s.last_ok_at, t1, 'A7 上次成功时间保留')
  })

  await acheck('A8 recordSync 收到非法 state 归 error（防御）', async () => {
    const db = new DatabaseSync(dbPath)
    try {
      const r = recordSync(db, { state: 'weird', at: '2026-12-26T12:00:00Z' })
      ok(r.ok === true && r.state === 'error', '非法 state 应归 error')
      eq(readSync().state, 'error', 'DB state')
    } finally { db.close() }
  })
} finally { globalThis.fetch = ORIG_FETCH }

// ── B. Client ID 运行期护栏（路由级） ──
function deviceOk() {
  return new Response(JSON.stringify({ device_code: 'dc_secret_should_not_leak', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }), {
    status: 200, headers: { 'content-type': 'application/json' },
  })
}
function deviceBad() {
  return new Response(JSON.stringify({ error: 'invalid_client' }), {
    status: 400, headers: { 'content-type': 'application/json' },
  })
}
const CUSTOM_OK = 'CustomClientId1234567890'

try {
  await acheck('B1 库里遗留坏格式 Client ID → 第一次就用内置，不发坏值', async () => {
    DEVICE._resetFlows()
    buildDb({ clientId: 'Iv1.abc' })
    const calls = installFetch(() => deviceOk())
    const r = await call(withServer(fakeCtx({})), '/dsh-star-curator/auth/device/start', 'POST', {})
    eq(r.status, 200, 'B1 状态码 ' + r.raw)
    ok(r.json && r.json.user_code === 'ABCD-1234', 'B1 应拿到授权码')
    eq(calls.length, 1, 'B1 只发一次请求')
    ok(calls[0].body.includes('client_id=' + BUILTIN), 'B1 应直接用内置：' + calls[0].body)
    ok(!calls[0].body.includes('Iv1.abc'), 'B1 坏值不能发出去')
    ok(!r.json.clientFallback, 'B1 用内置不算回退')
    ok(!('device_code' in r.json), 'B1 响应不能泄露 device_code')
  })

  await acheck('B2 格式合法但 GitHub 不认 → 自动用内置重试一次并标 clientFallback', async () => {
    DEVICE._resetFlows()
    buildDb({ clientId: CUSTOM_OK })
    const calls = installFetch((url, init) => {
      const b = String((init && init.body) || '')
      return b.includes('client_id=' + CUSTOM_OK) ? deviceBad() : deviceOk()
    })
    const r = await call(withServer(fakeCtx({})), '/dsh-star-curator/auth/device/start', 'POST', {})
    eq(r.status, 200, 'B2 状态码 ' + r.raw)
    eq(r.json && r.json.clientFallback, true, 'B2 必须标 clientFallback（界面要提示）')
    ok(r.json && r.json.flow_id, 'B2 回退后应建立 flow')
    eq(calls.length, 2, 'B2 恰好两次请求')
    ok(calls[0].body.includes('client_id=' + CUSTOM_OK), 'B2 第一次用自定义')
    ok(calls[1].body.includes('client_id=' + BUILTIN), 'B2 第二次用内置')
  })

  await acheck('B3 自定义与内置都失败 → 409 原错误，不循环回退', async () => {
    DEVICE._resetFlows()
    buildDb({ clientId: CUSTOM_OK })
    const calls = installFetch(() => deviceBad())
    const r = await call(withServer(fakeCtx({})), '/dsh-star-curator/auth/device/start', 'POST', {})
    eq(r.status, 409, 'B3 状态码')
    has(r.json && r.json.error, 'invalid_client', 'B3 原错误要保留')
    eq(calls.length, 2, 'B3 只重试一次')
    ok(!(r.json && r.json.flow_id), 'B3 失败不能有 flow')
  })

  await acheck('B4 自定义能用 → 只发一次、不打 clientFallback', async () => {
    DEVICE._resetFlows()
    buildDb({ clientId: CUSTOM_OK })
    const calls = installFetch(() => deviceOk())
    const r = await call(withServer(fakeCtx({})), '/dsh-star-curator/auth/device/start', 'POST', {})
    eq(r.status, 200, 'B4 状态码')
    ok(!r.json.clientFallback, 'B4 正常路径不该标回退')
    eq(calls.length, 1, 'B4 只发一次')
    ok(calls[0].body.includes('client_id=' + CUSTOM_OK), 'B4 应用自定义')
  })

  await acheck('B5 /auth 在坏值下 clientIdConfigured 仍为 true（回退内置）', async () => {
    buildDb({ clientId: 'Iv1.abc' })
    const r = await call(withServer(fakeCtx({})), '/dsh-star-curator/auth', 'GET')
    eq(r.status, 200, 'B5 状态码')
    eq(r.json && r.json.device && r.json.device.clientIdConfigured, true, 'B5 clientIdConfigured')
  })

  await acheck('B6 GitHub 返回 400+invalid_client 时保留可操作指引（不是只说 HTTP 400）', async () => {
    DEVICE._resetFlows()
    const f = async () => deviceBad()
    let err = null
    try { await DEVICE.startDeviceFlow({ clientId: CUSTOM_OK, scope: 'repo', fetchImpl: f }) } catch (e) { err = e }
    ok(!!err, 'B6 应抛错')
    eq(err && err.code, 3, 'B6 错误码')
    has(err && err.message, 'invalid_client', 'B6 保留 GitHub 错误码')
    has(err && err.message, 'Enable Device Flow', 'B6 给出勾选指引')
    ok(!/HTTP 400/.test(err && err.message), 'B6 不应退化成只有 HTTP 400')
  })
} finally { globalThis.fetch = ORIG_FETCH }

// ── C. Client ID 校验边界 ──
ok(isValidClientId('') === true, 'C1 空 = 合法（用内置）')
ok(isValidClientId('   ') === true, 'C2 纯空白 trim 后 = 合法')
ok(isValidClientId(null) === true && isValidClientId(undefined) === true, 'C3 null/undefined = 合法')
ok(isValidClientId('a'.repeat(15)) === false, 'C4 15 位拒收')
ok(isValidClientId('a'.repeat(16)) === true, 'C5 16 位收')
ok(isValidClientId('a'.repeat(32)) === true, 'C6 32 位收')
ok(isValidClientId('a'.repeat(33)) === false, 'C7 33 位拒收')
ok(isValidClientId('Iv1.0123456789abcdef') === true, 'C8 Iv1. + 16 hex 收')
ok(isValidClientId('Iv1.0123456789abcdeF') === true, 'C9 Iv1. 大写 hex 收')
ok(isValidClientId('Iv1.0123456789abcde') === false, 'C10 Iv1. + 15 hex 拒收')
ok(isValidClientId('Iv1.0123456789abcdef0') === false, 'C11 Iv1. + 17 hex 拒收')
ok(isValidClientId('Iv1.0123456789abcdeg') === false, 'C12 Iv1. 非 hex 拒收')
ok(isValidClientId('Ov23livC6Xyrb89DDW4G') === true, 'C13 内置值合法')
ok(isValidClientId('abc-def-1234567890') === false, 'C14 含连字符拒收')
ok(isValidClientId('abc def 1234567890') === false, 'C15 含空格拒收')
ok(isValidClientId('中文客户端标识1234567890') === false, 'C16 非 ASCII 拒收')
ok(isValidClientId(1234567890123456) === true, 'C17 纯数字 16 位（字符串化后）收')
ok(isValidClientId('  Ov23livC6Xyrb89DDW4G  ') === true, 'C18 前后空白 trim 后可判合法')
{
  const p = join(mkdtempSync(join(tmpdir(), 'd8rt-set-')), 's.db')
  const db = new DatabaseSync(p)
  db.exec(readFileSync(schemaPath(), 'utf8'))
  const r1 = setSettings(db, { githubOauthClientId: '  Ov23livC6Xyrb89DDW4G  ' })
  ok(r1.ok === true, 'C19 带前后空白保存成功')
  eq(getSettings(db).githubOauthClientId, 'Ov23livC6Xyrb89DDW4G', 'C20 入库前已 trim')
  const r2 = setSettings(db, { githubOauthClientId: 'x'.repeat(15) })
  ok(r2.ok === false, 'C21 15 位拒绝')
  eq(getSettings(db).githubOauthClientId, 'Ov23livC6Xyrb89DDW4G', 'C22 拒收后旧值不动')
  const r3 = setSettings(db, { githubOauthClientId: '' })
  ok(r3.ok === true && getSettings(db).githubOauthClientId === '', 'C23 清空恢复内置')
  db.prepare("UPDATE panel_settings SET value=? WHERE key='githubOauthClientId'").run('y'.repeat(120))
  eq(getSettings(db).githubOauthClientId.length, 80, 'C24 脏超长值读时截断到 maxLen')
  db.close()
}

// ── D. 界面静态护栏 + __test 纯函数 ──
const ReactStub = {
  Fragment: 'Fragment',
  createElement(type, props, ...kids) { return { type, props: props || {}, kids } },
  useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
  useRef(v) { return { current: v } },
  useEffect() {},
  useId() { return 'uid' },
  Component: class { constructor(p) { this.props = p || {} } setState() {} },
}
let cfg = null
globalThis.window = { __ModuleLoader__: { load(c) { cfg = c } } }
globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
try {
  await import(pathToFileURL(join(HERE, '..', 'client.js')).href)
  const T = cfg.factory((n) => { if (n === 'react') return ReactStub; throw new Error('unexpected ' + n) }).__test
  const statusKey = T && T.statusKey
  const computeStats = T && T.computeStats
  ok(typeof statusKey === 'function' && typeof computeStats === 'function', 'D1 __test 暴露 statusKey/computeStats')
  const sample = [
    { repo_id: 1, status: '已确认' }, { repo_id: 2, status: 'confirmed' },
    { repo_id: 3, status: 'pending' }, { repo_id: 4, status: '待确认' },
    { repo_id: 5, status: 'suggest_unstar' }, { repo_id: 6, status: undefined }, { repo_id: 7 },
  ]
  const stat = computeStats(sample, {})
  const pendRows = sample.filter((c) => statusKey(c.status) === 'pending').length
  eq(stat.confirmed, 2, 'D2 confirmed 计数')
  eq(stat.pending, 5, 'D3 pending 计数（含未知状态）')
  eq(pendRows, stat.pending, 'D4 「待确认」筛选行数 == 统计数（同口径）')
  ok(sample.every((c) => statusKey(c.status) === 'confirmed' || statusKey(c.status) === 'pending'), 'D5 状态只归两类')
} catch (e) {
  fail++; console.log('  FAIL: D1 client.js __test 载入失败 ::', String((e && e.message) || e))
}

ok(/const active = [^\n]*settleOnly[^\n]*onlyPending[^\n]*reviewPendingOnly/.test(SRC), 'D6 active 含 settleOnly/onlyPending/reviewPendingOnly')
ok(/if \(reviewPendingOnly\) shown = shown\.filter\(function \(c\) \{ return statusKey\(c\.status\) === 'pending' \}\)/.test(SRC), 'D7 待确认筛选与统计同口径（statusKey）')
ok(/'aria-pressed': !!reviewPendingOnly/.test(SRC) && /setReviewPendingOnly\(!reviewPendingOnly\)/.test(SRC), 'D8 待确认按钮可切换且带按下态')
ok(/当前在「只看待确认」筛选里；再点一次统计条上的「待确认」即可取消/.test(SRC), 'D9 只看待确认空态有取消提示')
ok(/function cancelCidEdit\(key\)/.test(SRC) && /cancelCidEdit\(s\.key\)/.test(SRC), 'D10 取消编辑走 cancelCidEdit')
{
  const m = /function cancelCidEdit\(key\) \{([\s\S]*?)\n      \}/.exec(SRC)
  ok(!!m && !/setDraft\(null\)/.test(m[1]) && /n\[key\] = cur\[key\]/.test(m[1]), 'D11 取消只还原 Client ID 这一项，不丢其它草稿')
}
ok(!SRC.includes("'内置 OAuth App · 公开标识，不是密钥'"), 'D12 只读提示不再无条件声称内置')
ok(SRC.includes('只读 · 公开标识，不是密钥；点「修改」可换用自己的 OAuth App'), 'D13 只读提示文案中性准确')
ok(!SRC.includes('现在用的是内置 OAuth App'), 'D14 确认框不再假设用户一定在用内置')
ok(/j\.clientFallback/.test(SRC) && /fallback: !!j\.clientFallback/.test(SRC) && /df && df\.fallback/.test(SRC), 'D15 回退内置时登录区提示（等待中 + 完成后都提示）')
ok(/\/用不了\|回退\/\.test\(authMsg\) \? 'warn'/.test(SRC), 'D16 回退提示用 warn 语气（不是绿色成功）')
ok(/const noteSyncError = \(msg\) =>/.test(IDX) && /noteSyncError\(e\.message\)/.test(IDX) && /SF\.recordSync\(d, \{ state: 'error'/.test(IDX), 'D17 刷新失败记 sync_state=error')
ok(/\.gs-stars>\.w-actions,\.gs-stars>\.w-toolbar\{flex-shrink:0\}/.test(SRC), 'D18 顶部条防塌 CSS 仍在')
{
  const m = /className: 'w-tabs-layout gs-stars' \},\s*\n\s*refreshBar,\s*\n\s*settleBar,\s*\n\s*(?:settlePanel,\s*\n\s*)?(?:growthBoard,\s*\n\s*)?toolbar,\s*\n\s*statsBar,\s*\n\s*tagBar,\s*\n\s*batchBar,/.exec(SRC)
  ok(!!m, 'D19 顶部条是 .gs-stars 的直接子节点（选择器真能命中）')
}

console.log((fail ? 'FAIL' : 'PASS') + ' d8-29-v0421-redteam-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
