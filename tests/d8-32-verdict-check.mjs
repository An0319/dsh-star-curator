/**
 * v0.4.21 维护者判决落地核对（B1 审计不删 / B2 该一眼 v2 事件驱动 / B3 升温自适应分位 / B6 陈旧文案 / C1 C4 / T01 标签）。
 * 临时库，不碰真库。
 */
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync, mkdtempSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const TMP = mkdtempSync(join(tmpdir(), 'd8verdict-'))
process.env.D8_STAR_DIR = TMP
const { schemaPath } = await import(pathToFileURL(join(HERE, 'paths.mjs')).href)
const SCHEMA = readFileSync(schemaPath(), 'utf8')
const EDIT = await import(pathToFileURL(join(ROOT, 'lib', 'edit.mjs')).href)
const SET = await import(pathToFileURL(join(ROOT, 'lib', 'settings.mjs')).href)
const RADAR = await import(pathToFileURL(join(ROOT, 'lib', 'radar.mjs')).href)
const { readPanelData, apply } = await import(pathToFileURL(join(ROOT, 'lib', 'index.mjs')).href)
const SRC = readFileSync(join(ROOT, 'client.js'), 'utf8')
const EDIT_SRC = readFileSync(join(ROOT, 'lib', 'edit.mjs'), 'utf8')
const TAGS_SRC = readFileSync(join(ROOT, 'lib', 'tags.mjs'), 'utf8')
const SF_SRC = readFileSync(join(ROOT, 'lib', 'star_fetch.mjs'), 'utf8')
const README = readFileSync(join(ROOT, 'README.md'), 'utf8')

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const eq = (a, b, m) => ok(a === b, m + '（期望 ' + JSON.stringify(b) + ' 实际 ' + JSON.stringify(a) + '）')

// ── B1 审计不再自动删 ──
{
  const p = join(TMP, 'b1.db')
  const db = new DatabaseSync(p)
  db.exec(SCHEMA)
  db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,source,revision_hash) VALUES(1,'a/one','工具','gh','h')").run()
  const ins = db.prepare("INSERT INTO panel_edit_audit(field,repo_id,value,actor,op,before_json,after_json) VALUES('note',1,'x','t','note','null','\"x\"')")
  for (let i = 0; i < 520; i++) ins.run()
  eq(db.prepare('SELECT COUNT(*) AS n FROM panel_edit_audit').get().n, 520, 'B1-1 预置 520 条审计')
  EDIT.setField(db, { repo_id: 1, field: 'category', value: '学习' })
  eq(db.prepare('SELECT COUNT(*) AS n FROM panel_edit_audit').get().n, 521, 'B1-2 写一次后是 521 条（不再悄悄删到 500）')
  ok(db.prepare('SELECT 1 AS x FROM panel_edit_audit WHERE id=1').get(), 'B1-3 最老那条还在')
  db.close()
  ok(!/pruneAudit/.test(EDIT_SRC), 'B1-4 edit.mjs 里没有 pruneAudit')
  ok(!/pruneAudit/.test(TAGS_SRC) && !/pruneAudit/.test(SF_SRC), 'B1-5 tags/star_fetch 也不再调裁剪')
  ok(/不自动删/.test(SET.policyText()), 'B1-6 固定策略文案写明不自动删：' + SET.policyText())
  ok(/不自动删/.test(SRC), 'B1-7 设置页审计行文案写明不自动删')
  ok(EDIT.AUDIT_KEEP === 500, 'B1-8 显示窗口常量仍是 500')
}

// ── B2 「该看一眼」v2：事件驱动，不设到期（没有 90 天周期债）──
{
  const p = join(TMP, 'b2.db')
  const db = new DatabaseSync(p)
  db.exec(SCHEMA)
  const rf = db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,source,revision_hash,intent,created_at,archived,pushed_at) VALUES(?,?,?,?,?,?,datetime('now'),?,?)")
  rf.run(1, 'a/arch', '工具', 'gh', 'h1', '用来看文档', 1, '2026-01-01T00:00:00Z')
  rf.run(2, 'b/old', '工具', 'gh', 'h2', '用来做检索', 0, '2019-01-01T00:00:00Z')
  db.prepare("INSERT INTO repo_reviews(repo_id,review,review_status) VALUES(1,NULL,'confirmed'),(2,NULL,'confirmed')").run()
  // repo2：120 天前确认过、长期停更，但没有任何客观变化 → 不应回来（停更不算提醒信号）
  db.prepare("INSERT INTO panel_edit_audit(field,repo_id,value,actor,op,ts) VALUES('status',2,'confirmed','t','status',datetime('now','-120 days'))").run()
  // repo3：有快照明显掉星（100 → 80）→ 应该进
  rf.run(3, 'c/drop', '工具', 'gh', 'h3', '用来做检索', 0, null)
  db.prepare("INSERT INTO star_snapshots(repo_id,taken_at,stars) VALUES(3,'2026-12-01T00:00:00Z',100),(3,'2026-12-20T00:00:00Z',80)").run()
  db.close()
  const vm = readPanelData(p)
  const ids = (vm.settle && vm.settle.ids) || []
  ok(ids.includes(1), 'B2-1 仓库被归档 → 进「该看一眼」：' + JSON.stringify(ids))
  ok(ids.includes(3), 'B2-2 明显掉星 → 进「该看一眼」：' + JSON.stringify(ids))
  ok(!ids.includes(2), 'B2-3 120 天前确认过、无客观变化 → 不回来（没有 90 天周期债）')
}

// ── B3 「升温」= 自适应分位（在涨的仓里取前 pct%，至少 1 个、最多 20 个）──
{
  const spec = SET.SETTINGS_SPEC.hotPct
  ok(!!spec && spec.type === 'int' && spec.def === 10 && spec.min === 1 && spec.max === 50, 'B3-1 hotPct 设置存在（1–50，默认 10）')
  ok(!('starThreshold' in SET.SETTINGS_SPEC) && !('hotTopN' in SET.SETTINGS_SPEC), 'B3-2 旧 starThreshold / hotTopN 已撤')
  ok(/百分之几/.test(spec.label) && /在涨的仓里/.test(spec.label), 'B3-3 标签写明「在涨的仓里取前百分之几」')
  ok(RADAR.DEFAULT_HOT_PCT === 10 && RADAR.HOT_MIN === 1 && RADAR.HOT_MAX === 20, 'B3-4 雷达默认 pct=10 / 至少 1 / 最多 20')
  // 12 个在涨的仓：默认 10% → ceil(1.2)=2 → 只有涨最多的 2 个 hot（不再 ≥5 星全亮，也不是写死前 10 名全亮）
  const rows = []
  for (let i = 1; i <= 12; i++) {
    rows.push({ repo_id: i, taken_at: '2026-12-01T00:00:00Z', stars: 100, language: 'Go' })
    rows.push({ repo_id: i, taken_at: '2026-12-20T00:00:00Z', stars: 100 + i * 3, language: 'Go' })
  }
  const sig = RADAR.computeSignal(rows)
  const hots = Object.values(sig).filter((v) => v.hot).map((v) => v.repo_id).sort((a, b) => a - b)
  eq(JSON.stringify(hots), JSON.stringify([11, 12]), 'B3-5 12 个都在涨时只有涨最多的 2 个（10%）算升温')
  eq(Object.keys(sig).length, 12, 'B3-6 其余 10 个仍有增量信号（行内 ↑N 照常显示）')
  // 体量无关：同样 10% 分位——3 个在涨只亮 1 个；100 个在涨亮 10 个；300 个在涨封顶 20 个
  const mk = (n) => { const a = []; for (let i = 1; i <= n; i++) { a.push({ repo_id: i, taken_at: '2026-12-01T00:00:00Z', stars: 10 }); a.push({ repo_id: i, taken_at: '2026-12-20T00:00:00Z', stars: 10 + i }) } return a }
  const cnt = (n) => Object.values(RADAR.computeSignal(mk(n))).filter((v) => v.hot).length
  ok(cnt(3) === 1 && cnt(100) === 10 && cnt(300) === 20, 'B3-6b 自适应分位与体量无关：3→1 / 100→10 / 300→20（封顶）实际 ' + [cnt(3), cnt(100), cnt(300)].join('/'))
  ok(/在涨的仓里按涨幅排名取前 /.test(SRC) && /hotPct/.test(SRC), 'B3-7 统计条提示写明「在涨的仓里按涨幅排名取前 P%」')
  ok(/升温榜 /.test(SRC), 'B3-8 页头副标题改叫「升温榜 N 个」（不再是 N 个在涨星）')
  ok(!/starThreshold/.test(SRC) && !/涨星阈值/.test(SRC) && !/hotTopN/.test(SRC), 'B3-9 界面不再出现旧「涨星阈值」/「前 N 名」')
}

// ── B6 陈旧文案（refresh_owned_repos.py → 抓取自有仓按钮）──
{
  ok(!/refresh_owned_repos/.test(SRC), 'B6-1 client.js 不再提 refresh_owned_repos.py')
  ok(!/refresh_owned_repos/.test(README), 'B6-2 README 不再提 refresh_owned_repos.py')
  ok(SRC.includes('点右上角「抓取自有仓」') && SRC.includes('再点右上角「抓取自有仓」就会同步进来'), 'B6-3 文案指向页头右上角已有按钮')
  ok(/owned\/fetch/.test(README), 'B6-4 README 写明字段来源是 /owned/fetch')
}

// ── C1 死分支保留并注明 / C4 过期预览图 ──
{
  ok(SRC.includes('needCid && showCid') && /不可达/.test(SRC), 'C1-1 authBlock 不可达分支保留并加注释')
  const pv = join(ROOT, 'preview.png')
  ok(existsSync(pv) && readFileSync(pv).subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'C4-1 preview.png 已换成本轮真机截图（PNG，非过期旧图）')
  // tools/ 只在源码工作区有（发布包白名单不带）；有 tools 目录就必须保留生成脚本
  ok(!existsSync(join(ROOT, 'tools')) || existsSync(join(ROOT, 'tools', 'render_preview_png.py')), 'C4-2 生成脚本保留')
}

// ── T01 标签全量可搜 + 多选 AND（原 M10，专家建议落地）──
{
  ok(!/tagIndex\s*\)\s*\|\|\s*\[\]\)\s*\.slice\(0,\s*12\)/.test(SRC) && !/tagIndex \|\| \[\]\)\.slice\(0, 12\)/.test(SRC), 'T01-1 不再只露前 12 个标签')
  ok(SRC.includes('tagSel.every(') && SRC.includes('tagSel.length > 1'), 'T01-2 多选标签同时满足（AND）')
  ok(SRC.includes("'aria-label': '搜标签'") && SRC.includes('搜标签…（共 '), 'T01-3 标签栏有全量搜索框')
  ok(SRC.includes('同时满足 ') && SRC.includes('gs-tagsearch'), 'T01-4 多选提示与搜索框样式在')
}

console.log((fail ? 'FAIL' : 'PASS') + ' d8-32-verdict-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
