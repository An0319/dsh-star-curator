// D8-19-1 · 待处理清单（/list 的 pending 段）。临时库（禁真库路径）。
// node tests/d8-19-pending-check.mjs [--holdout]
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { apply } from '../lib/index.mjs'
import { buildCard } from '../lib/dialectic.mjs'
import { schemaPath } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const holdout = process.argv.includes('--holdout')
const dbPath = join(HERE, holdout ? '_d819p_ho.db' : '_d819p.db')
for (const p of [dbPath, dbPath + '-wal', dbPath + '-shm']) if (existsSync(p)) unlinkSync(p)

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString()

/** 拖到库里的时间基准：卡片的 now 由服务端取当前时钟，夹具也用当前时钟倒退天数。 */
function seed() {
  const db = new DatabaseSync(dbPath)
  db.exec(readFileSync(schemaPath(), 'utf8'))
  const add = db.prepare(
    'INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,description,topics,stargazers_count,language,pushed_at,stargazed_at,user_note)'
    + ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)'
  )
  if (!holdout) {
    // clean 候选：久不推送 + 自己标了 low + 无人工笔记
    add.run(701, 't/dead-tool', '工具', 'low', 'gh', 'h1', 'a tiny converter', '["conv"]', 12, 'Go', iso(900), iso(800), '是什么：一个把 x 转成 y 的命令行工具')
    // watch 候选：推送 300 天前 + 价值中
    add.run(702, 't/half-alive', '学习', 'mid', 'gh', 'h2', 'notes about async runtimes', null, 300, 'Python', iso(300), iso(200), null)
    // keep 候选：2 天前还在推 + 高价值，不该出现在待处理页
    add.run(703, 't/alive-core', '框架', 'high', 'gh', 'h3', 'the framework we build on', '["fw"]', 50000, 'Rust', iso(2), iso(100), null)
    const snap = db.prepare('INSERT INTO star_snapshots(repo_id,taken_at,stars,language,pushed_at) VALUES(?,?,?,?,?)')
    snap.run(701, iso(500), 12, 'Go', iso(900)); snap.run(701, iso(5), 12, 'Go', iso(900))
    snap.run(702, iso(200), 300, 'Python', iso(300))
    snap.run(703, iso(200), 40000, 'Rust', iso(2)); snap.run(703, iso(5), 50000, 'Rust', iso(2))
  } else {
    // holdout：全空字段 + 一个 NaN 风险行（pushed_at 垃圾值）
    add.run(801, 'h/blank', null, null, 'gh', 'h1', null, null, null, null, null, null, null)
    add.run(802, 'h/garbage-date', '工具', 'low', 'gh', 'h2', 'x', null, 5, null, 'not-a-date', iso(10), null)
    add.run(803, 'h/fresh', '工具', 'high', 'gh', 'h3', 'y', null, 10, null, iso(1), iso(5), null)
  }
  db.close()
}
seed()

function mkRes() { return { status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } } }
const routes = new Map()
const server = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
async function getList() {
  const h = routes.get('/dsh-star-curator/list')
  if (!h) throw new Error('route missing')
  const req = new EventEmitter(); req.method = 'GET'
  setImmediate(() => req.emit('end'))
  const res = mkRes(); await h(req, res)
  return { status: res.status, json: res.body ? JSON.parse(res.body) : null }
}

const disp = apply({ get: (n) => (n === 'webServer' ? server : null) }, { dbPath })
const L = await getList()

ok(L.status === 200, '/list 200 got ' + L.status)
ok(Array.isArray(L.json.pending), 'pending is array')
ok(typeof L.json.pendingAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(L.json.pendingAt), 'pendingAt iso: ' + L.json.pendingAt)

const names = L.json.pending.map((c) => c.full_name)
if (!holdout) {
  ok(names.includes('t/dead-tool'), 'dead-tool in pending: ' + names.join(','))
  ok(names.includes('t/half-alive'), 'half-alive in pending')
  ok(!names.includes('t/alive-core'), 'alive-core excluded (keep)')
  ok(L.json.pending[0].full_name === 't/dead-tool', 'clean ranked first got ' + L.json.pending[0].full_name)
  ok(L.json.pending[0].verdict === 'clean', 'first is clean')
  const card = L.json.pending[0]
  for (const k of ['full_name', 'verdict', 'verdict_label', 'confidence', 'confidence_label', 'evidence', 'counter', 'judgement', 'uncertain', 'score']) {
    ok(card[k] !== undefined && card[k] !== null, 'card has ' + k)
  }
  ok(Array.isArray(card.evidence) && card.evidence.length >= 3, 'card evidence >=3')
  ok(card.evidence.every((s) => /\d/.test(s)), 'card evidence has digits')
  ok(/建议清理|继续观察/.test(card.verdict_label), 'card label readable: ' + card.verdict_label)
  // 页面上不给"去取消"按钮 → 载荷里不许出现任何操作指令字段
  ok(!('action' in card) && !('unstar_url' in card) && !('cmd' in card), 'no action field in card')
} else {
  ok(names.includes('h/blank'), 'blank repo surfaces: ' + names.join(','))
  ok(names.includes('h/garbage-date'), 'garbage date repo surfaces')
  ok(!names.includes('h/fresh'), 'fresh high-value excluded')
  const blank = L.json.pending.find((c) => c.full_name === 'h/blank')
  ok(blank && blank.confidence === 'low', 'blank confidence low got ' + (blank && blank.confidence))
  ok(!/undefined|null|NaN/.test(JSON.stringify(L.json.pending)), 'no undefined/null/NaN leak')
  ok(L.json.pending.every((c) => Array.isArray(c.evidence) && c.evidence.length >= 3), 'every card has evidence')
}

// 纯函数与接口一致性：同一行数据，buildCard 给什么，pending 就该是什么
{
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const row = db.prepare('SELECT repo_id,full_name,category,value_level,description,topics,stargazers_count,language,pushed_at,stargazed_at,user_note FROM repo_facts WHERE full_name=?').get(holdout ? 'h/garbage-date' : 't/dead-tool')
  const snaps = db.prepare('SELECT taken_at,stars FROM star_snapshots WHERE repo_id=?').all(row.repo_id)
  db.close()
  const direct = buildCard({ repo: row, snapshots: snaps, now: new Date(L.json.pendingAt) })
  const viaList = L.json.pending.find((c) => c.full_name === row.full_name)
  ok(direct.verdict === viaList.verdict && direct.score === viaList.score,
    'list card equals pure function: ' + direct.verdict + '/' + direct.score + ' vs ' + viaList.verdict + '/' + viaList.score)
}

disp && disp()
for (const p of [dbPath, dbPath + '-wal', dbPath + '-shm']) if (existsSync(p)) unlinkSync(p)
console.log((holdout ? '== D8-19-PENDING HOLDOUT ' : '== D8-19-PENDING DEV ') + pass + '/' + (pass + fail) + ' ==')
if (fail) process.exit(1)
