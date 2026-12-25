// 临时：真库辩证卡分布抽样（只读，不入测）
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { buildCard } from '../lib/dialectic.mjs'
const p = join(homedir(), '.dsh', 'd8-star', 'star_ledger.db')
const db = new DatabaseSync(p, { readOnly: true })
const rows = db.prepare('SELECT repo_id,full_name,pushed_at,stargazers_count,description,topics,language,value_level,category,user_note,stargazed_at FROM repo_facts').all()
const snaps = db.prepare('SELECT repo_id,taken_at,stars FROM star_snapshots ORDER BY taken_at').all()
db.close()
const by = {}
for (const s of snaps) (by[s.repo_id] = by[s.repo_id] || []).push(s)
const now = new Date('2026-12-24T00:00:00Z')
const cards = rows.map((r) => buildCard({ repo: r, snapshots: by[r.repo_id] || [], now }))
const dist = {}, conf = {}
for (const c of cards) { dist[c.verdict] = (dist[c.verdict] || 0) + 1; conf[c.confidence] = (conf[c.confidence] || 0) + 1 }
console.log('仓数', cards.length, '结论', JSON.stringify(dist), '置信度', JSON.stringify(conf))
for (const v of ['clean', 'watch', 'keep']) {
  const c = cards.find((x) => x.verdict === v)
  if (!c) continue
  console.log('\n== ' + c.full_name + ' | ' + c.verdict_label + ' | 置信' + c.confidence_label + ' | score ' + c.score)
  c.evidence.forEach((e, i) => console.log('  依据' + (i + 1) + '. ' + e))
  console.log('  反方. ' + c.counter)
  console.log('  净判断. ' + c.judgement)
  console.log('  不确定. ' + c.uncertain)
}
