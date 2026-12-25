/**
 * D8-19-7 验收：登录与凭据（纯逻辑，不联网、不碰真凭据服务）
 * 跑法：node tests/d8-19-auth-check.mjs [--json]
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
// 测试隔离：真机上可能已启用口令保险箱（~/.dsh/d8-star/secret.vault），不隔离就会读到真文件，
// 锁着时 resolveToken 一律 undefined，测试会假红。这里强制指到空临时目录。
process.env.D8_STAR_DIR = mkdtempSync(join(tmpdir(), 'd8auth-'))
const AUTH = await import('../lib/gh_auth.mjs')

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const jsonOut = process.argv.includes('--json')

const checks = []
function check(name, fn) {
  try { fn(); checks.push({ name, ok: true }) } catch (e) { checks.push({ name, ok: false, error: (e && e.message) || String(e) }) }
}
function eq(a, b, label) {
  if (a !== b) throw new Error((label || 'value') + ': 期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a))
}
function ok(v, label) { if (!v) throw new Error(label || '断言失败') }

/** 内存版 credentials 服务，照着 ctx.credentials 的契约实现 */
function fakeCreds(initial) {
  const store = new Map(Object.entries(initial || {}))
  return {
    store,
    async resolve(ref) { return store.has(ref) ? { value: store.get(ref), source: 'store' } : undefined },
    async describe(ref) { return { configured: store.has(ref), writable: true } },
    async set(ref, value) { if (!value) throw new Error('empty'); store.set(ref, value) },
    async unset(ref) { store.delete(ref) },
  }
}
function ctxWith(creds) {
  return { get: (k) => (k === 'credentials' ? creds : undefined) }
}

const GOOD = 'github_pat_' + '11ABCDEFG0123456789_' + 'x'.repeat(40)
const CLASSIC = 'ghp_' + 'a'.repeat(36)

async function main() {
  // —— 形态与打码
  check('fine-grained PAT 形态通过', () => ok(AUTH.looksLikeToken(GOOD)))
  check('classic PAT 形态通过', () => ok(AUTH.looksLikeToken(CLASSIC)))
  check('非令牌形态被拒（"hello"）', () => ok(!AUTH.looksLikeToken('hello')))
  check('非令牌形态被拒（空）', () => ok(!AUTH.looksLikeToken('')))
  check('非令牌形态被拒（ghp_ 太短）', () => ok(!AUTH.looksLikeToken('ghp_abc')))
  check('打码用占位编码', () => eq(AUTH.maskToken(GOOD), '{{secret:D8_GH_TOKEN}}'))
  check('打码对短串也走同一占位', () => eq(AUTH.maskToken('abcd'), '{{secret:D8_GH_TOKEN}}'))
  check('打码对空串返回空', () => eq(AUTH.maskToken(''), ''))
  check('占位编码不含任何真值片段', () => {
    const ph = AUTH.maskToken(GOOD)
    ok(!ph.includes('•'), '还留着遮掩点号')
    for (let i = 0; i + 4 <= GOOD.length; i += 1) {
      ok(!ph.includes(GOOD.slice(i, i + 4)), '占位里出现了令牌片段：' + GOOD.slice(i, i + 4))
    }
  })
  check('日志清洗换掉令牌原值', () => {
    const line = 'request failed with token ' + GOOD + ' at 2026'
    const out = AUTH.sanitizeForLog(line)
    ok(!out.includes(GOOD), '原值仍在')
    ok(out.includes('{{secret}}'), '没有占位痕迹')
    ok(out.includes('2026'), '非令牌内容被误伤')
  })

  // —— 未配置
  {
    const creds = fakeCreds({})
    const ctx = ctxWith(creds)
    const r = await AUTH.resolveToken(ctx)
    check('空存储 → resolveToken 为 undefined', () => eq(r, undefined))
    const d = await AUTH.describeAuth(ctx)
    check('空存储 → describeAuth.configured=false', () => eq(d.configured, false))
    check('空存储 → masked 为空', () => eq(d.masked, ''))
    check('空存储 → available=true（服务在）', () => eq(d.available, true))
  }

  // —— 存 → 解析
  {
    const creds = fakeCreds({})
    const ctx = ctxWith(creds)
    const s = await AUTH.setToken(ctx, GOOD)
    check('setToken 成功', () => eq(s.ok, true))
    check('setToken 只回占位编码', () => eq(s.masked, AUTH.maskToken(GOOD)))
    check('setToken 落进托管存储的键是 D8_GH_TOKEN', () => eq(creds.store.get('D8_GH_TOKEN'), GOOD))
    const r = await AUTH.resolveToken(ctx)
    check('resolveToken 拿到令牌', () => eq(r.token, GOOD))
    check('resolveToken 来源标 store', () => eq(r.ref, 'D8_GH_TOKEN'))
    const d = await AUTH.describeAuth(ctx)
    check('describeAuth.configured=true', () => eq(d.configured, true))
    check('describeAuth.masked 只占位编码', () => eq(d.masked, AUTH.maskToken(GOOD)))
    check('describeAuth 整体序列化后不含完整令牌', () => ok(!JSON.stringify(d).includes(GOOD), '完整令牌泄漏到前端体'))
  }

  // —— 来源优先：托管存储 > ambient
  {
    const creds = fakeCreds({ GH_TOKEN: CLASSIC })
    const ctx = ctxWith(creds)
    const r1 = await AUTH.resolveToken(ctx)
    check('无托管令牌时走 ambient GH_TOKEN', () => eq(r1.ref, 'GH_TOKEN'))
    check('ambient 路径拿到的是那个值', () => eq(r1.token, CLASSIC))
    const d1 = await AUTH.describeAuth(ctx)
    check('ambient 也算 configured', () => eq(d1.configured, true))
    check('ambient 来源如实标出', () => eq(d1.from, 'GH_TOKEN'))

    await AUTH.setToken(ctx, GOOD)
    const r2 = await AUTH.resolveToken(ctx)
    check('两个都在时托管存储优先', () => eq(r2.ref, 'D8_GH_TOKEN'))
    check('优先级切换后值正确', () => eq(r2.token, GOOD))
  }

  // —— 拒写
  {
    const creds = fakeCreds({})
    const ctx = ctxWith(creds)
    const bad = await AUTH.setToken(ctx, 'not-a-token')
    check('形态不对被拒', () => eq(bad.ok, false))
    check('形态不对时提示点名 github_pat_/ghp_', () => ok(/github_pat_|ghp_/.test(bad.error || '')))
    check('形态不对时一个字节都没写', () => eq(creds.store.size, 0))
    const empty = await AUTH.setToken(ctx, '   ')
    check('空令牌被拒', () => eq(empty.ok, false))
    check('空令牌时一个字节都没写', () => eq(creds.store.size, 0))
  }

  // —— 清空
  {
    const creds = fakeCreds({ GH_TOKEN: CLASSIC })
    const ctx = ctxWith(creds)
    await AUTH.setToken(ctx, GOOD)
    const c = await AUTH.clearToken(ctx)
    check('clearToken 成功', () => eq(c.ok, true))
    check('clearToken 清掉托管键', () => eq(creds.store.has('D8_GH_TOKEN'), false))
    check('clearToken 如实报告 ambient 仍可用', () => eq(c.stillAvailableFrom, 'ambient'))
    check('clearToken 提示用户自己去环境里删', () => ok(/环境/.test(c.note || '')))
    const r = await AUTH.resolveToken(ctx)
    check('清空后回落到 ambient', () => eq(r.ref, 'GH_TOKEN'))
  }

  // —— 服务缺失
  {
    const ctx = { get: () => undefined }
    const d = await AUTH.describeAuth(ctx)
    check('无 credentials 服务 → available=false', () => eq(d.available, false))
    const s = await AUTH.setToken(ctx, GOOD)
    check('无 credentials 服务 → setToken 明确失败', () => eq(s.ok, false))
    check('无 credentials 服务 → 错误里点明 ctx.credentials', () => ok(/ctx\.credentials/.test(s.error || '')))
    const c = await AUTH.clearToken(ctx)
    check('无 credentials 服务 → clearToken 明确失败', () => eq(c.ok, false))
  }

  // —— 给用户的清单
  check('PAT 清单 5 条', () => eq(AUTH.PAT_CHECKLIST.length, 5))
  check('清单含 Metadata 只读', () => ok(AUTH.PAT_CHECKLIST.some((x) => /Metadata/.test(x))))
  check('清单含 Contents 只读', () => ok(AUTH.PAT_CHECKLIST.some((x) => /Contents/.test(x))))
  check('清单要求其余不勾', () => ok(AUTH.PAT_CHECKLIST.some((x) => /一律不勾/.test(x))))
  check('说明里讲清只存凭据服务', () => ok(/凭据服务/.test(AUTH.PAT_NOTE)))
  check('说明里讲清只显示占位编码', () => ok(/占位编码/.test(AUTH.PAT_NOTE)))

  // —— 源码守卫
  {
    const src = readFileSync(join(ROOT, 'lib', 'gh_auth.mjs'), 'utf8')
    check('模块不碰数据库', () => { ok(!/node:sqlite|DatabaseSync|\.db\b/.test(src)) })
    check('模块不联网', () => { ok(!/\bfetch\(|node:https?|axios/.test(src)) })
    check('模块不读 gh 凭据文件', () => { ok(!/hosts\.yml|\.config\/gh/.test(src)) })
    check('模块不跑子进程', () => { ok(!/child_process|execSync|spawnSync/.test(src)) })
  }

  const passed = checks.filter((c) => c.ok).length
  const failed = checks.filter((c) => !c.ok)
  if (jsonOut) {
    console.log(JSON.stringify({ total: checks.length, passed, failed: failed.length, checks }, null, 2))
  } else {
    for (const c of checks) console.log((c.ok ? '  ok   ' : '  FAIL ') + c.name + (c.ok ? '' : ' → ' + c.error))
    console.log('\n== D8-19-7 登录与凭据 · ' + passed + '/' + checks.length + ' 通过 ==')
    if (failed.length) console.log('失败项：\n' + failed.map((f) => ' - ' + f.name + ' → ' + f.error).join('\n'))
  }
  process.exit(failed.length ? 1 : 0)
}

main()
