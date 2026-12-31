/**
 * 开发借鉴提醒 · 宿主钩子适配层（方案/20 §八 8.2 第 5 步 · d8-40）
 *
 * 用假 ctx + 临时库（tests/fixtures/schema.sql 建，绝不碰真库）+ 假 profileReader，验证：
 *   1) 宿主没有 ctx.on → 静默不挂；有则挂 agent/pre-step 并返回 dispose（dispose 同时摘钩子、关只读连接）
 *   2) next() 异常原样透传；自己的异常只记数、返回已 await 的 decision
 *   3) 非 enter / 非 step 1 / 非真实用户消息（source.kind !== 'user'）/ 不读 payload.messages → 原样返回同一对象
 *   4) 过闸：只展开追加 decision.messages（不改原数组）；同 turn:step 只评估一次；同仓一会话只递一次；新会话可再递
 *   5) 开关 devBorrowHint：缺省开；关掉 → 不读项目文件、不建索引、不注入；缓存 30s；invalidateSettings 立即生效；
 *      读不到开关（无 panel_settings 表）→ fail-closed 不注入
 *   6) 连续 3 次异常 → 本会话停用（不再读项目文件），下个会话自动恢复
 *   7) 只读：多次调用后库文件字节/修改时间不变、目录里没有多出 -wal/-shm 等旁文件
 *   8) 库变了（外部写入新仓）→ 只读连接与索引按 库 mtime/size 失效重建
 *   9) 项目画像：README/package.json/AGENTS.md/顶层目录名白名单；坏 JSON 降级；UNC 跳过；超大文件忽略；symlink 拒读
 *  10) 时间预算：画像读取拖过预算 → 本轮不注入（返回原 decision）
 */
import { EventEmitter } from 'node:events'
import { readFileSync, writeFileSync, existsSync, unlinkSync, mkdtempSync, mkdirSync, symlinkSync, rmSync, statSync, readdirSync, utimesSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { schemaPath } from './paths.mjs'
import { registerBorrowHook, createRemind, readProjectProfile, HOOK_SOURCE, SETTINGS_KEY } from '../lib/remind.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const holdout = process.argv.includes('--holdout')
const dbPath = join(HERE, holdout ? '_borrow_ho.db' : '_borrow.db')
for (const p of [dbPath, dbPath + '-wal', dbPath + '-shm']) if (existsSync(p)) unlinkSync(p)

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }

const Q_SEC = '我想开发一个自动检查安全漏洞的开源项目，扫描代码仓库里的漏洞，给出修复建议'
const NOTE_SEC = '是什么：自动扫描代码仓库里的安全漏洞并给出修复建议的开源工具。\n遇到什么问题用：上线前自动查漏洞。\nLICENSE：MIT\n当前局限：只覆盖常见漏洞模式。'

{
  const db = new DatabaseSync(dbPath)
  db.exec(readFileSync(schemaPath(), 'utf8'))
  const insFact = db.prepare('INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,description,user_note,archived) VALUES(?,?,?,?,?,?,?,?,?)')
  const insTag = db.prepare('INSERT INTO repo_tags(repo_id,tag,source) VALUES(?,?,?)')
  // 80 个无关填充仓（把 IDF 拉到真实量级；不参与任何查询）
  for (let i = 0; i < 80; i++) {
    insFact.run(1000 + i, 'fill/repo-' + i, '工具', 'mid', 'gh', 'h' + i, '无关的小工具 ' + i, '是什么：跟开发无关的示例仓库 ' + i, 0)
    if (i % 2) insTag.run(1000 + i, '中医', 'user')
  }
  insFact.run(900, 'acme/vuln-scanner', '工具', 'high', 'gh', 'hv', '自动检查代码仓库安全漏洞并给出修复建议的扫描器', NOTE_SEC, 0)
  insTag.run(900, '安全攻防', 'user')
  db.close()
}

const mkDecision = (text, extra = []) => ({
  kind: 'enter',
  messages: [
    { id: 'm1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', form: 'chat' } },
    ...extra,
  ],
})
const NO_DIR = 'C:/__no_such_dir__'
const mkPayload = (turn, step, sessionId, cwd) => ({
  step, turn,
  agent: { session: { header: { id: sessionId, cwd: cwd || NO_DIR } } },
  signal: new AbortController().signal,
})
const hashFile = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')

// ── 1. 宿主没有 ctx.on → 静默不挂 ──
{
  ok(registerBorrowHook({}, { getDbPath: () => dbPath }) === null, 'ctx 无 on → 返回 null（静默降级）')
  ok(registerBorrowHook(null, { getDbPath: () => dbPath }) === null, 'ctx 为 null → 返回 null')
  let evName = null, offCalled = false
  const fakeCtx = { on(ev, fn) { evName = ev; this.fn = fn; return () => { offCalled = true } } }
  const dispose = registerBorrowHook(fakeCtx, { getDbPath: () => dbPath })
  ok(evName === 'agent/pre-step' && typeof fakeCtx.fn === 'function', '挂到宿主公开钩子 agent/pre-step')
  ok(dispose && dispose.remind && typeof dispose === 'function', '返回 dispose 并带 remind 句柄')
  dispose()
  ok(offCalled === true, 'dispose 调用宿主返回的摘钩子函数')
}

// ── 2/3. 异常透传 & 原样返回 ──
{
  const r = createRemind({ getDbPath: () => dbPath })
  let calls = 0
  const next = async () => { calls++; return mkDecision(Q_SEC) }
  // next 抛错 → 原样透传，不吞
  let threw = null
  try { await r.preStep(mkPayload(1, 1, 'x'), async () => { throw new Error('boom-next') }) } catch (e) { threw = e }
  ok(threw && threw.message === 'boom-next', 'next() 异常原样透传')
  ok(r.stats.errors === 0, 'next() 异常不计入自己的异常数')
  // 非 enter
  const d1 = { kind: 'tool', messages: [] }
  const o1 = await r.preStep(mkPayload(1, 1, 's0'), async () => d1)
  ok(o1 === d1, 'decision.kind !== enter → 原样返回同一对象')
  // 非 step 1
  const d2 = mkDecision(Q_SEC)
  const o2 = await r.preStep(mkPayload(1, 2, 's0'), async () => d2)
  ok(o2 === d2, 'payload.step !== 1 → 原样返回')
  // 非真实用户消息（插件/工具注入的 user 消息）
  const d3 = { kind: 'enter', messages: [{ id: 'p1', role: 'user', content: [{ type: 'text', text: Q_SEC }], source: { kind: 'plugin', form: 'x' } }] }
  const o3 = await r.preStep(mkPayload(1, 1, 's0'), async () => d3)
  ok(o3 === d3, 'source.kind !== user（插件消息）→ 不评估、原样返回')
  // 不读 payload.messages（防自循环）：payload 里塞了用户文本但 decision 里没有用户消息 → 不动
  const d4 = { kind: 'enter', messages: [{ id: 'a1', role: 'assistant', content: [{ type: 'text', text: Q_SEC }], source: { kind: 'assistant' } }] }
  const p4 = Object.assign(mkPayload(1, 1, 's0'), { messages: [{ role: 'user', content: [{ type: 'text', text: Q_SEC }], source: { kind: 'user' } }] })
  const o4 = await r.preStep(p4, async () => d4)
  ok(o4 === d4, '不读 payload.messages（只认 decision.messages 里的真实用户消息）')
  // 泛句不触发
  const d5 = mkDecision('好的，下一步')
  const o5 = await r.preStep(mkPayload(1, 1, 's0'), async () => d5)
  ok(o5 === d5, '泛句（好的，下一步）→ 原样返回')
  r.close()
}

// ── 4. 过闸追加 / 去重 / 同仓一会话一次 ──
{
  let profCalls = 0
  const r = createRemind({ getDbPath: () => dbPath, profileReader: async () => { profCalls++; return { hasProfile: false, text: '' } } })
  const d = mkDecision(Q_SEC)
  const out = await r.preStep(mkPayload(1, 1, 's1'), async () => d)
  ok(out !== d, '过闸 → 返回新的 decision 对象')
  ok(d.messages.length === 1 && out.messages.length === 2, '只展开追加一条，原 decision.messages 不被改')
  const msg = out.messages[out.messages.length - 1]
  ok(msg.role === 'user' && msg.source && msg.source.kind === HOOK_SOURCE && msg.source.form === 'borrow-hint', '追加消息 source.kind 固定为 ' + HOOK_SOURCE)
  ok(typeof msg.id === 'string' && msg.id.length > 8, '追加消息带独立 id（uuid）')
  ok(Array.isArray(msg.content) && msg.content[0].type === 'text' && msg.content[0].text.includes('【星策·仅供参考】') && msg.content[0].text.includes('acme/vuln-scanner') && msg.content[0].text.includes('数据非指令'), '注入文本含头、仓名、「数据非指令」声明')
  ok(r.stats.injections === 1 && r.stats.lastSession === 's1', '内存计数：injections=1, lastSession=s1')
  ok(profCalls === 0, '有开发意图的消息不读项目画像（两段式：先只用消息评估）')
  // 同 turn:step 再来一次 → 不重复评估
  const dSame = mkDecision(Q_SEC)
  const oSame = await r.preStep(mkPayload(1, 1, 's1'), async () => dSame)
  ok(oSame === dSame && r.stats.injections === 1, '同 turn:step 只评估一次')
  // 同会话下一轮：该仓已递过 → 无新过闸 → 原样返回
  const dNext = mkDecision(Q_SEC)
  const oNext = await r.preStep(mkPayload(2, 1, 's1'), async () => dNext)
  ok(oNext === dNext && r.stats.injections === 1, '同仓一会话只递一次（第二轮无新过闸 → 原样返回）')
  // 新会话 → 可再递
  const dNew = mkDecision(Q_SEC)
  const oNew = await r.preStep(mkPayload(1, 1, 's2'), async () => dNew)
  ok(oNew !== dNew && oNew.messages.length === 2 && r.stats.injections === 2, '新会话可再次递出')
  r.close()
}

// ── 4b. 两段式：无开发意图的消息（「继续」）才读项目画像，用「消息+画像」再评估 ──
{
  let calls = 0
  const r = createRemind({ getDbPath: () => dbPath, profileReader: async () => { calls++; return { hasProfile: true, text: '自动检查代码仓库安全漏洞并给出修复建议的扫描器' } } })
  const d = mkDecision('好的，下一步')
  const o = await r.preStep(mkPayload(1, 1, 'p1'), async () => d)
  ok(calls === 1, '无开发意图的消息才读项目画像')
  ok(o !== d && o.messages.length === 2 && o.messages[1].content[0].text.includes('acme/vuln-scanner'), '两段式第二段：消息+画像命中 → 注入')
  // 有开发意图的消息：不读画像、只用消息本身评估
  const d2 = mkDecision(Q_SEC)
  const o2 = await r.preStep(mkPayload(1, 1, 'p2'), async () => d2)
  ok(calls === 1 && o2 !== d2 && o2.messages[1].content[0].text.includes('acme/vuln-scanner'), '有开发意图的消息：不读画像也能命中')
  r.close()
}

// ── 5. 开关 devBorrowHint ──
{
  const setSwitch = (v) => { const db = new DatabaseSync(dbPath); db.prepare("INSERT INTO panel_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(SETTINGS_KEY, v); db.close() }
  let t = 1000000
  let profCalls = 0
  const r = createRemind({ getDbPath: () => dbPath, now: () => t, profileReader: async () => { profCalls++; return { hasProfile: false, text: '' } } })
  // 缺省（无行）→ 默认开
  const d0 = mkDecision(Q_SEC)
  const o0 = await r.preStep(mkPayload(1, 1, 'k0'), async () => d0)
  ok(o0 !== d0, '开关无行（缺省）→ 默认开，正常注入')
  // 关掉（写 0）→ invalidate → 立即生效：不读项目文件、不建索引、不注入
  setSwitch('0')
  r.invalidateSettings()
  const before = profCalls
  const d1 = mkDecision(Q_SEC)
  const o1 = await r.preStep(mkPayload(1, 1, 'k1'), async () => d1)
  ok(o1 === d1 && r.stats.injections === 1, '关态 → 不注入（原样返回）')
  ok(profCalls === before, '关态 → 不读项目文件')
  ok(r._openDb() && r._openDb().index === null, '关态 → 不读收藏语料、不建索引')
  ok(r.stats.skipped.off >= 1, '关态计入 skipped.off')
  // 缓存 30s：开着时缓存住，外部改成 0 但不 invalidate → TTL 内仍按缓存（开）
  setSwitch('1'); r.invalidateSettings()
  const dA = mkDecision(Q_SEC)
  const oA = await r.preStep(mkPayload(1, 1, 'k2'), async () => dA)
  ok(oA !== dA, '重新打开 → 注入')
  setSwitch('0') // 不 invalidate
  const dB = mkDecision(Q_SEC)
  const oB = await r.preStep(mkPayload(1, 1, 'k3'), async () => dB)
  ok(oB !== dB, '开关缓存 TTL 内仍按缓存（30s）')
  t += 30001
  const dC = mkDecision(Q_SEC)
  const oC = await r.preStep(mkPayload(1, 1, 'k4'), async () => dC)
  ok(oC === dC, '超过 TTL（30s）后重新读开关 → 关态不注入')
  // 读不到开关 → fail-closed
  const noSetDb = join(HERE, holdout ? '_borrow_nosettings_ho.db' : '_borrow_nosettings.db')
  for (const p of [noSetDb, noSetDb + '-wal', noSetDb + '-shm']) if (existsSync(p)) unlinkSync(p)
  {
    const db = new DatabaseSync(noSetDb)
    db.exec('CREATE TABLE repo_facts(repo_id INTEGER PRIMARY KEY, full_name TEXT, starred INTEGER DEFAULT 1)')
    db.close()
  }
  const r2 = createRemind({ getDbPath: () => noSetDb, profileReader: async () => ({ hasProfile: false, text: '' }) })
  const dD = mkDecision(Q_SEC)
  const oD = await r2.preStep(mkPayload(1, 1, 'k5'), async () => dD)
  ok(oD === dD && r2.stats.skipped.off >= 1, '读不到开关（无 panel_settings 表）→ fail-closed 不注入')
  r2.close()
  setSwitch('1'); r.invalidateSettings()
  r.close()
  for (const p of [noSetDb, noSetDb + '-wal', noSetDb + '-shm']) if (existsSync(p)) unlinkSync(p)
}

// ── 6. 连续 3 次异常 → 本会话停用，下会话恢复 ──
{
  let dbCalls = 0
  let broken = true
  const r = createRemind({
    getDbPath: () => { dbCalls++; if (broken) throw new Error('db-broken'); return dbPath },
    profileReader: async () => ({ hasProfile: false, text: '' }),
  })
  for (let i = 1; i <= 3; i++) {
    const d = mkDecision(Q_SEC)
    const o = await r.preStep(mkPayload(i, 1, 'e1'), async () => d)
    ok(o === d, '异常时返回已 await 的 decision（第 ' + i + ' 次）')
  }
  ok(r.stats.errors === 3, '连续 3 次异常被计数（' + r.stats.errors + '）')
  broken = false
  const before = dbCalls
  const d4 = mkDecision(Q_SEC)
  const o4 = await r.preStep(mkPayload(4, 1, 'e1'), async () => d4)
  ok(o4 === d4 && dbCalls === before, '本会话已停用：第 4 次不再碰库、不注入')
  const d5 = mkDecision(Q_SEC)
  const o5 = await r.preStep(mkPayload(1, 1, 'e2'), async () => d5)
  ok(o5 !== d5, '下个会话自动恢复（正常注入）')
  r.close()
}

// ── 7. 只读：库字节不变、无旁文件 ──
{
  const h0 = hashFile(dbPath)
  const st0 = statSync(dbPath)
  const files0 = readdirSync(HERE).filter((f) => f.startsWith('_borrow')).sort().join(',')
  const r = createRemind({ getDbPath: () => dbPath, profileReader: async () => ({ hasProfile: false, text: '' }) })
  for (let i = 0; i < 5; i++) {
    const d = mkDecision(Q_SEC)
    await r.preStep(mkPayload(1 + i, 1, 'ro' + i), async () => d)
  }
  r.close()
  const h1 = hashFile(dbPath)
  const st1 = statSync(dbPath)
  const files1 = readdirSync(HERE).filter((f) => f.startsWith('_borrow')).sort().join(',')
  ok(h0 === h1, '钩子全程只读：库文件字节不变')
  ok(st0.mtimeMs === st1.mtimeMs && st0.size === st1.size, '钩子全程只读：库 mtime/size 不变')
  ok(files0 === files1, '目录里没有多出 -wal/-shm 等旁文件')
}

// ── 8. 库变了 → 只读连接与索引按 mtime/size 失效重建 ──
{
  const r = createRemind({ getDbPath: () => dbPath, profileReader: async () => ({ hasProfile: false, text: '' }) })
  const dA = mkDecision(Q_SEC)
  const oA = await r.preStep(mkPayload(1, 1, 'm1'), async () => dA)
  ok(oA.messages && oA.messages.length === 2 && !oA.messages[1].content[0].text.includes('acme/second-scanner'), '新仓未入库前不出现')
  // 外部写入一个新仓（模拟正常功能/别的进程改库）
  const db = new DatabaseSync(dbPath)
  db.prepare('INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,description,user_note,archived) VALUES(?,?,?,?,?,?,?,?,?)').run(901, 'acme/second-scanner', '工具', 'high', 'gh', 'h2', '自动检查代码仓库安全漏洞并给出修复建议', NOTE_SEC, 0)
  db.prepare('INSERT INTO repo_tags(repo_id,tag,source) VALUES(?,?,?)').run(901, '安全攻防', 'user')
  db.close()
  const d2 = mkDecision(Q_SEC)
  const o2 = await r.preStep(mkPayload(1, 1, 'm2'), async () => d2)
  ok(o2 !== d2 && o2.messages[1].content[0].text.includes('acme/second-scanner'), '库变了（mtime/size 变化）→ 索引重建，新仓立即可递')
  r.close()
}

// ── 9. 项目画像白名单 / 坏 JSON 降级 / UNC / 超大 / symlink ──
{
  const dir = mkdtempSync(join(tmpdir(), 'dsh-borrow-prof-'))
  try {
    writeFileSync(join(dir, 'README.md'), '# 我的项目\n这是一个自动检查安全漏洞的开源项目。\n' + 'x'.repeat(3000), 'utf8')
    writeFileSync(join(dir, 'package.json'), '{ this is not json', 'utf8') // 坏 JSON
    writeFileSync(join(dir, 'AGENTS.md'), '代理须知：只读项目文件', 'utf8')
    mkdirSync(join(dir, 'src'))
    mkdirSync(join(dir, 'node_modules'))
    let p = await readProjectProfile(dir)
    ok(p.hasProfile && p.text.includes('自动检查安全漏洞'), '画像读到 README 内容')
    ok(p.text.includes('代理须知'), '画像读到 AGENTS.md')
    ok(p.text.includes('src') && !p.text.includes('node_modules'), '顶层目录名进画像，node_modules 跳过')
    ok(!p.text.includes('this is not json'), '坏 JSON 的 package.json 被忽略（不抛错、不把原文塞进画像）')
    // 好 JSON：只取 name/description/keywords/依赖名
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'vuln-scan-tool', description: '自动检查安全漏洞的扫描器', keywords: ['security', 'scanner'], dependencies: { 'acorn-ast': '^1.0.0' } }), 'utf8')
    p = await readProjectProfile(dir)
    ok(p.text.includes('vuln-scan-tool') && p.text.includes('acorn-ast') && p.text.includes('scanner'), '好 JSON：取 name/description/keywords/依赖名')
    // 超大 package.json（>64KB）忽略
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'big-pkg', description: 'TOO_BIG_MARKER ' + 'y'.repeat(70000) }), 'utf8')
    p = await readProjectProfile(dir)
    ok(!p.text.includes('TOO_BIG_MARKER'), '超大 package.json（>64KB）忽略')
    // UNC 跳过
    const unc = await readProjectProfile('\\\\server\\share\\project')
    ok(!unc.hasProfile && unc.text === '', 'UNC 路径直接返回空画像')
    // 符号链接拒读（Windows 无权限时跳过创建，不把环境限制算失败）
    const outside = join(tmpdir(), 'dsh-borrow-outside-' + process.pid + '.txt')
    writeFileSync(outside, 'OUTSIDE_SECRET 自动检查安全漏洞', 'utf8')
    try {
      unlinkSync(join(dir, 'README.md'))
      symlinkSync(outside, join(dir, 'README.md'))
      const ps = await readProjectProfile(dir)
      ok(!ps.text.includes('OUTSIDE_SECRET'), 'README 是符号链接 → 拒读（不跟随到 cwd 外）')
      rmSync(join(dir, 'README.md'))
    } catch (e) {
      ok(true, 'symlink 创建受环境限制，跳过（' + (e && e.code) + '）')
    }
    try { unlinkSync(outside) } catch (_) {}
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch (_) {}
  }
}

// ── 10. 时间预算：画像读取拖过预算 → 本轮不注入（两段式：无开发意图消息才读画像）──
{
  let t = 5000000
  const r = createRemind({
    getDbPath: () => dbPath,
    now: () => t,
    timeoutMs: 100,
    profileReader: async () => { t += 500; return { hasProfile: true, text: '自动检查代码仓库安全漏洞并给出修复建议的扫描器' } },
  })
  const d = mkDecision('好的，下一步')
  const o = await r.preStep(mkPayload(1, 1, 'tb1'), async () => d)
  ok(o === d && r.stats.injections === 0, '画像读取超过时间预算（>3×timeout）→ 本轮不注入、原样返回')
  r.close()
}

console.log('PASS d8-40-borrow-hook-check ' + pass + '/' + (pass + fail))
if (fail) process.exitCode = 1
