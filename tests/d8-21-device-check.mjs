/**
 * D8-21 验收：登录＝OAuth Device Flow（点按钮 → 授权页 → 自动完成）
 *   node tests/d8-21-device-check.mjs [--holdout] [--json]
 *
 * 为什么单独一格：维护者的原话是「不应该是：有一个按钮，我按一下，页面跳到 GitHub 授权界面，
 * 然后配置完成吗？」——这一格验的就是这条体验的程序骨架。真机授权要他亲自点，
 * 那一步不能自动化，所以这里用假 fetch 把 GitHub 的四种回包（pending/slow_down/成功/拒绝）
 * 全部提前跑一遍，保证他去点的时候不会卡在第三种状态。
 */
import { DeviceError, startDeviceFlow, pollDeviceFlow, _resetFlows, _flowCount, DEVICE_CODE_URL, TOKEN_URL, GRANT_TYPE } from '../lib/gh_device.mjs'
import { maskToken } from '../lib/gh_auth.mjs'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { schemaSql } from './paths.mjs'
import { getSettings, setSettings, describeSettings } from '../lib/settings.mjs'

const holdout = process.argv.includes('--holdout')
const jsonOut = process.argv.includes('--json')
const store = []
function check(name, fn) {
  try { fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, error: (e && e.message) || String(e) }) }
}
async function acheck(name, fn) {
  try { await fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, error: (e && e.message) || String(e) }) }
}
function eq(a, b, l) { if (a !== b) throw new Error((l || 'value') + ': 期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a)) }
function ok(v, l) { if (!v) throw new Error(l || '断言失败') }
function has(s, frag, l) { if (!String(s == null ? '' : s).includes(frag)) throw new Error((l || 'text') + ': 缺 ' + JSON.stringify(frag) + '，实际 ' + JSON.stringify(s)) }

const CLIENT = 'Iv1.0123456789abcdef'

/** 假 GitHub：记录收到的请求，按队列回包 */
function fakeGithub(replies) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init, body: String((init && init.body) || '') })
    const r = replies.shift()
    if (!r) throw new Error('fakeGithub 队列空了：多了第 ' + (calls.length) + ' 次请求 ' + url)
    if (r.throw) throw r.throw
    return { ok: r.ok !== false, status: r.status || 200, json: async () => r.json }
  }
  impl.calls = calls
  return impl
}

function jres(obj, okFlag = true, status = 200) { return { ok: okFlag, status, json: obj } }

function mkDb() {
  const dir = mkdtempSync(join(tmpdir(), 'd8-device-'))
  const db = new DatabaseSync(join(dir, 'l.db'))
  db.exec(schemaSql())
  return db
}

const START_OK = jres({ device_code: 'dc-secret-should-never-leak', user_code: 'WDJB-MJHT', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 })

async function main() {
  // ── DEV：协议与状态机 ─────────────────────────────────────────────
  await acheck('DEV：没填 Client ID 先明确拦住（code 2，不空转到 GitHub）', async () => {
    const f = fakeGithub([])
    let err = null
    try { await startDeviceFlow({ clientId: '', fetchImpl: f }) } catch (e) { err = e }
    ok(err, '应当抛错')
    eq(err.code, 2)
    has(err.message, 'Client ID')
    eq(f.calls.length, 0, '没 client_id 就发请求')
  })

  await acheck('DEV：start 打对端点、参数与头（device flow 的官方形状）', async () => {
    _resetFlows()
    const f = fakeGithub([START_OK])
    const out = await startDeviceFlow({ clientId: CLIENT, scope: 'repo', fetchImpl: f })
    eq(f.calls.length, 1)
    eq(f.calls[0].url, DEVICE_CODE_URL)
    eq(f.calls[0].init.method, 'POST')
    eq(String(f.calls[0].init.headers.accept), 'application/json')
    const p = new URLSearchParams(f.calls[0].body)
    eq(p.get('client_id'), CLIENT)
    eq(p.get('scope'), 'repo')
    eq(p.get('grant_type'), null, 'start 不该带 grant_type')
    eq(out.user_code, 'WDJB-MJHT')
    eq(out.verification_uri, 'https://github.com/login/device')
    eq(out.interval, 5)
    eq(out.scope, 'repo')
    ok(out.flow_id, '要有 flow_id')
  })

  await acheck('DEV：device_code 绝不回给前端（只留 flow_id）', async () => {
    _resetFlows()
    const f = fakeGithub([START_OK])
    const out = await startDeviceFlow({ clientId: CLIENT, fetchImpl: f })
    const s = JSON.stringify(out)
    ok(!s.includes('dc-secret'), 'device_code 泄漏到返回体：' + s)
    ok(!s.toLowerCase().includes('device_code'), '返回体里出现了 device_code 字段名')
  })

  await acheck('DEV：App 没勾 Enable Device Flow 时给出确切指引', async () => {
    _resetFlows()
    const f = fakeGithub([jres({ error: 'unauthorized_client' })])
    let err = null
    try { await startDeviceFlow({ clientId: CLIENT, fetchImpl: f }) } catch (e) { err = e }
    ok(err)
    eq(err.code, 3)
    has(err.message, 'Enable Device Flow')
  })

  await acheck('DEV：连不上 GitHub 报 code 3，不抛原生异常', async () => {
    _resetFlows()
    const f = fakeGithub([{ throw: new Error('getaddrinfo ENOTFOUND github.com') }])
    let err = null
    try { await startDeviceFlow({ clientId: CLIENT, fetchImpl: f }) } catch (e) { err = e }
    ok(err instanceof DeviceError)
    eq(err.code, 3)
    has(err.message, '连不上 GitHub')
  })

  await acheck('DEV：poll 未授权 → pending（不报错、不写入任何东西）', async () => {
    _resetFlows()
    const stores = []
    const f = fakeGithub([START_OK, jres({ error: 'authorization_pending' })])
    const out = await startDeviceFlow({ clientId: CLIENT, fetchImpl: f })
    const r = await pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: (t) => { stores.push(t); return { ok: true, masked: maskToken(t) } } })
    eq(r.state, 'pending')
    eq(stores.length, 0, 'pending 阶段不该调 store')
    eq(f.calls[1].url, TOKEN_URL)
    const p = new URLSearchParams(f.calls[1].body)
    eq(p.get('grant_type'), GRANT_TYPE)
    eq(p.get('device_code'), 'dc-secret-should-never-leak')
    eq(p.get('client_id'), CLIENT)
  })

  await acheck('DEV：slow_down → 间隔 +5 秒（照 GitHub 的规矩退避）', async () => {
    _resetFlows()
    const f = fakeGithub([START_OK, jres({ error: 'slow_down' }), jres({ error: 'slow_down' })])
    const out = await startDeviceFlow({ clientId: CLIENT, fetchImpl: f })
    const r1 = await pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: () => ({ ok: true }) })
    eq(r1.state, 'slow_down')
    eq(r1.interval, 10)
    const r2 = await pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: () => ({ ok: true }) })
    eq(r2.interval, 15)
  })

  await acheck('DEV：授权成功后立刻交给凭据服务，返回值只有末四位', async () => {
    _resetFlows()
    const token = 'gho_' + 'A'.repeat(36)
    const seen = []
    const f = fakeGithub([START_OK, jres({ access_token: token, token_type: 'bearer', scope: 'repo' })])
    const out = await startDeviceFlow({ clientId: CLIENT, fetchImpl: f })
    const r = await pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: (t) => { seen.push(t); return { ok: true, masked: maskToken(t) } } })
    eq(r.state, 'done')
    eq(seen.length, 1, 'store 应被调用一次')
    eq(seen[0], token, '传给 store 的应是完整令牌（由凭据服务保管）')
    ok(!JSON.stringify(r).includes(token), 'poll 返回体里出现了完整令牌：' + JSON.stringify(r))
    eq(r.masked, '{{secret:D8_GH_TOKEN}}', 'masked 应当是占位编码，不含任何真值片段')
    ok(!r.masked.includes('AAAA'), 'masked 里出现了令牌片段')
  })

  await acheck('DEV：凭据服务拒收 → 明确报错，不假报成功', async () => {
    _resetFlows()
    const f = fakeGithub([START_OK, jres({ access_token: 'gho_' + 'B'.repeat(36) })])
    const out = await startDeviceFlow({ clientId: CLIENT, fetchImpl: f })
    const r = await pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: () => ({ ok: false, error: '宿主凭据服务不可用' }) })
    eq(r.state, 'denied')
    has(r.error, '存不进去')
  })

  await acheck('DEV：拒绝授权 / 过期 → 状态明确，且流程被丢弃', async () => {
    _resetFlows()
    const f1 = fakeGithub([START_OK, jres({ error: 'access_denied' })])
    const o1 = await startDeviceFlow({ clientId: CLIENT, fetchImpl: f1 })
    const r1 = await pollDeviceFlow({ flowId: o1.flow_id, fetchImpl: f1, store: () => ({ ok: true }) })
    eq(r1.state, 'denied')
    has(r1.error, '拒绝')

    const f2 = fakeGithub([START_OK, jres({ error: 'expired_token' })])
    const o2 = await startDeviceFlow({ clientId: CLIENT, fetchImpl: f2 })
    const r2 = await pollDeviceFlow({ flowId: o2.flow_id, fetchImpl: f2, store: () => ({ ok: true }) })
    eq(r2.state, 'expired')
    has(r2.error, '过期')
    eq(_flowCount(), 0, '两种终态都该清掉内存里的流程')
  })

  await acheck('DEV：flow_id 不存在（面板重启过）→ code 1 并让用户重点一次', async () => {
    _resetFlows()
    let err = null
    try { await pollDeviceFlow({ flowId: 'f-nope', fetchImpl: fakeGithub([START_OK]), store: () => ({ ok: true }) }) } catch (e) { err = e }
    ok(err)
    eq(err.code, 1)
    has(err.message, '重新点')
  })

  check('DEV：Client ID 是可调项里的文本项，默认空、能存、能清', () => {
    const db = mkDb()
    eq(getSettings(db).githubOauthClientId, '', '默认应为空')
    const r1 = setSettings(db, { githubOauthClientId: 'Iv1.0123456789abcdef' })
    eq(r1.ok, true)
    eq(getSettings(db).githubOauthClientId, 'Iv1.0123456789abcdef')
    const r2 = setSettings(db, { githubOauthClientId: '' })
    eq(r2.ok, true)
    eq(getSettings(db).githubOauthClientId, '', '应能清空重来')
    db.close()
  })

  check('DEV：Client ID 含空格/超长一律拒（不留半截脏值）', () => {
    const db = mkDb()
    setSettings(db, { githubOauthClientId: 'Iv1.0123456789abcdef' })
    const bad1 = setSettings(db, { githubOauthClientId: 'Iv1. has space' })
    eq(bad1.ok, false)
    eq(getSettings(db).githubOauthClientId, 'Iv1.0123456789abcdef', '拒收后不该被改掉')
    const bad2 = setSettings(db, { githubOauthClientId: 'x'.repeat(81) })
    eq(bad2.ok, false)
    db.close()
  })

  check('DEV：设置说明表里这一项标成文本，且不比数值项少信息', () => {
    const spec = describeSettings().find((s) => s.key === 'githubOauthClientId')
    ok(spec, '说明表里没有 Client ID 项')
    eq(spec.type, 'text')
    eq(spec.maxLen, 80)
    ok(spec.label, '要有标签')
  })

  // ── HOLDOUT：恶意与边界 ───────────────────────────────────────────
  if (holdout) {
    await acheck('HO：GitHub 回 200 但没有 json → 不当成成功、不当成崩溃', async () => {
      _resetFlows()
      const f = fakeGithub([START_OK, { ok: true, status: 200, json: async () => { throw new Error('not json') } }])
      const out = await startDeviceFlow({ clientId: CLIENT, fetchImpl: f })
      const r = await pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: () => ({ ok: true }) })
      eq(r.state, 'pending')
    })

    await acheck('HO：access_token 是空串 → 不当成授权成功', async () => {
      _resetFlows()
      const f = fakeGithub([START_OK, jres({ access_token: '' })])
      const out = await startDeviceFlow({ clientId: CLIENT, fetchImpl: f })
      const r = await pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: () => { throw new Error('store 不该被调') } })
      eq(r.state, 'pending')
    })

    await acheck('HO：完成后再 poll 一次 → 仍报 done（幂等，不重复存令牌）', async () => {
      _resetFlows()
      let n = 0
      const f = fakeGithub([START_OK, jres({ access_token: 'gho_' + 'C'.repeat(36) })])
      const out = await startDeviceFlow({ clientId: CLIENT, fetchImpl: f })
      await pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: (t) => { n += 1; return { ok: true, masked: maskToken(t) } } })
      const r2 = await pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: (t) => { n += 1; return { ok: true, masked: maskToken(t) } } })
      eq(r2.state, 'done')
      eq(n, 1, '令牌被重复写入')
      eq(f.calls.length, 2, '完成后不该再打 GitHub')
    })

    await acheck('HO：scope 可切 public_repo（最小权限那条路留着）', async () => {
      _resetFlows()
      const f = fakeGithub([START_OK])
      const out = await startDeviceFlow({ clientId: CLIENT, scope: 'public_repo', fetchImpl: f })
      eq(out.scope, 'public_repo')
      eq(new URLSearchParams(f.calls[0].body).get('scope'), 'public_repo')
    })

    await acheck('HO：未知错误码不当成成功、不吞掉', async () => {
      _resetFlows()
      const f = fakeGithub([START_OK, jres({ error: 'weird_new_error' })])
      const out = await startDeviceFlow({ clientId: CLIENT, fetchImpl: f })
      const r = await pollDeviceFlow({ flowId: out.flow_id, fetchImpl: f, store: () => ({ ok: true }) })
      eq(r.state, 'pending')
      has(r.error, 'weird_new_error')
    })
  }

  const failed = store.filter((x) => !x.ok)
  const passed = store.length - failed.length
  if (jsonOut) console.log(JSON.stringify({ total: store.length, passed, failed: failed.length, store }, null, 2))
  else {
    for (const x of store) console.log((x.ok ? '  ok   ' : '  FAIL ') + x.name + (x.ok ? '' : ' → ' + x.error))
    console.log('\n== D8-21 登录（Device Flow）· ' + (holdout ? 'HOLDOUT ' : 'DEV ') + passed + '/' + store.length + ' 通过 ==')
    if (failed.length) console.log('失败项：\n' + failed.map((f) => ' - ' + f.name + ' → ' + f.error).join('\n'))
  }
  process.exit(failed.length ? 1 : 0)
}

main()
