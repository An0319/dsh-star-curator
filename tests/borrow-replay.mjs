#!/usr/bin/env node
/**
 * 开发借鉴提醒 · 离线回放（方案/20 §八 第 2–3 步）
 *
 * 直接 import 同一份 lib/borrow_core.mjs（不另写实现），对语料只读、不写库、不接线。
 * 语料路径全部走参数，默认不读任何私人路径：
 *   node tests/borrow-replay.mjs --corpus <corpus.json> --queries <queries.json> [--labels <labels.json>]
 *        [--split dev|holdout|all] [--config <config.json>] [--verbose] [--json <out.json>]
 *
 * 输出：逐条查询的递出列表、汇总指标（精确率 / Wilson 95% 下界 / top1 相关 / 误触发 / 关系正确率）。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { buildIndex, evaluate, renderHint, DEFAULT_CONFIG, RELATION_ORDER } from '../lib/borrow_core.mjs'

function arg(name, def) {
  const i = process.argv.indexOf('--' + name)
  if (i < 0) return def
  const v = process.argv[i + 1]
  return v && !v.startsWith('--') ? v : true
}

const corpusPath = arg('corpus')
const queriesPath = arg('queries')
if (typeof corpusPath !== 'string' || typeof queriesPath !== 'string') {
  console.log('usage: node tests/borrow-replay.mjs --corpus <corpus.json> --queries <queries.json> [--labels <labels.json>] [--split dev|holdout|all] [--config <config.json>] [--verbose] [--json <out.json>]')
  process.exit(0)
}
const labelsPath = arg('labels', null)
const split = String(arg('split', 'all'))
const verbose = !!arg('verbose', false)
const jsonOut = arg('json', null)
const configPath = arg('config', null)

const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'))
const queries = JSON.parse(readFileSync(queriesPath, 'utf8'))
const labels = labelsPath ? JSON.parse(readFileSync(labelsPath, 'utf8')) : null
const negPath = arg('neg', null)
let negSessions = []
if (typeof negPath === 'string') {
  try {
    const j = JSON.parse(readFileSync(negPath, 'utf8'))
    negSessions = Array.isArray(j) ? j : (j.negatives || j.items || [])
  } catch (e) { negSessions = [] }
}
let cfgOverride = {}
if (typeof configPath === 'string') cfgOverride = JSON.parse(readFileSync(configPath, 'utf8'))
const config = Object.assign({}, DEFAULT_CONFIG, cfgOverride)

const index = buildIndex(corpus.repos)
const positives = (queries.positives || []).map((q) => Object.assign({ kind: 'pos' }, q))
const generic = (queries.negatives || []).map((q) => Object.assign({ kind: 'generic' }, q))

// 切分：按 id 固定 7:3（前 21 正例 dev，后 9 holdout），避免每次随机换样本
const DEV_IDS = new Set(positives.slice(0, 21).map((x) => x.id))
const inSplit = (id) => split === 'all' || (split === 'dev' ? DEV_IDS.has(id) : !DEV_IDS.has(id))

const RELEVANT = new Set(['coupling', 'branch', 'complement', 'contrast'])

function wilson(k, n, z = 1.96) {
  if (!n) return { p: 0, lo: 0, hi: 0 }
  const p = k / n
  const d = 1 + z * z / n
  const c = (p + z * z / (2 * n)) / d
  const h = (z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n)) / d
  return { p, lo: Math.max(0, c - h), hi: Math.min(1, c + h) }
}

const report = { split, generated_at: new Date().toISOString(), positives: [], generic: [], sessions: [], metrics: {} }
let deliveredTotal = 0
let relevantDelivered = 0
let top1Relevant = 0
let top1Scored = 0
let relCorrect = 0
let relScored = 0
let posTriggered = 0
const noiseNames = ['stophobia/deerflow2.0-enhanced', 'PDFMathTranslate']
let noiseHits = 0
let unlabeled = 0

for (const q of positives) {
  if (!inSplit(q.id)) continue
  const hasProfile = !!q.project
  const ev = evaluate(index, q.text, config, { hasProfile })
  const hint = renderHint(q.text, ev, index)
  const lab = labels && labels[q.id] ? labels[q.id] : null
  const items = ev.delivered.map((e) => {
    const cid = lab ? Object.keys(lab).find((k) => k.endsWith('__' + e.full)) : null
    const label = lab ? (lab[e.full] != null ? lab[e.full] : (cid ? lab[cid] : null)) : null
    return { full: e.full, relation: e.info.relation, score: Math.round(e.info.score * 10) / 10, label: label || null, hits: e.info.tagHits.concat(e.info.noteHits.map((h) => h.term)).slice(0, 6) }
  })
  if (items.length) posTriggered++
  if (lab) {
    for (const it of items) {
      deliveredTotal++
      if (RELEVANT.has(it.label)) {
        relevantDelivered++
        relScored++
        if (it.relation === it.label) relCorrect++
      } else if (it.label == null) unlabeled++
      if (noiseNames.some((n) => it.full === n) && q.id === 'S1') noiseHits++
    }
    if (items.length) {
      top1Scored++
      if (RELEVANT.has(items[0].label)) top1Relevant++
    }
  }
  report.positives.push({ id: q.id, split: DEV_IDS.has(q.id) ? 'dev' : 'holdout', title: q.project || '', delivered: items, hint_chars: hint.text.length, hint_count: hint.count })
  if (verbose) {
    console.log('\n=== ' + q.id + ' ' + (q.project || '') + ' ===')
    console.log(q.text.slice(0, 80).replace(/\n/g, ' '))
    for (const it of items) console.log(`  [${it.relation}] ${it.full}  score=${it.score}  label=${it.label}  hits=${it.hits.join(',')}`)
    if (!items.length) console.log('  (无递出)')
  }
}

// 泛句反例
for (const g of generic) {
  const ev = evaluate(index, g.text, config)
  const top = ev.best ? { full: ev.best.full, relation: ev.best.info.relation, score: Math.round(ev.best.info.score * 10) / 10, tagHits: ev.best.info.tagHits, noteHits: ev.best.info.noteHits.map((h) => h.term), asciiHits: ev.best.info.asciiHits } : null
  report.generic.push({ id: g.id, text: g.text, triggered: ev.delivered.length > 0, delivered: ev.delivered.map((e) => ({ full: e.full, relation: e.info.relation, score: Math.round(e.info.score * 10) / 10 })), top })
  if (verbose) console.log(`[generic ${g.id}] ${g.text} → delivered=${ev.delivered.length} best=${top ? top.full + ':' + top.score : '-'}`)
}

// 非开发会话反例
for (const n of negSessions) {
  const ev = evaluate(index, n.text, config)
  const top = ev.best ? { full: ev.best.full, relation: ev.best.info.relation, score: Math.round(ev.best.info.score * 10) / 10, tagHits: ev.best.info.tagHits, noteHits: ev.best.info.noteHits.map((h) => h.term), asciiHits: ev.best.info.asciiHits } : null
  report.sessions.push({ id: n.id, triggered: ev.delivered.length > 0, delivered: ev.delivered.map((e) => ({ full: e.full, relation: e.info.relation, score: Math.round(e.info.score * 10) / 10 })), top })
  if (verbose) console.log(`[neg ${n.id}] delivered=${ev.delivered.length} best=${top ? top.full + ':' + top.score + ' tags=' + top.tagHits.join(',') + ' notes=' + top.noteHits.join(',') + ' ascii=' + top.asciiHits.join(',') : '-'}`)
}

const gTrig = report.generic.filter((x) => x.triggered).length
const nTrig = report.sessions.filter((x) => x.triggered).length
const w = wilson(relevantDelivered, deliveredTotal)
report.metrics = {
  positives_in_split: report.positives.length,
  triggered_positives: posTriggered,
  delivered_total: deliveredTotal,
  delivered_relevant: relevantDelivered,
  delivered_unlabeled: unlabeled,
  precision: deliveredTotal ? Math.round((relevantDelivered / deliveredTotal) * 1000) / 10 : null,
  precision_wilson95_low: deliveredTotal ? Math.round(w.lo * 1000) / 10 : null,
  top1_relevant_rate: top1Scored ? Math.round((top1Relevant / top1Scored) * 1000) / 10 : null,
  relation_accuracy: relScored ? Math.round((relCorrect / relScored) * 1000) / 10 : null,
  generic_triggered: gTrig + '/' + report.generic.length,
  neg_sessions_triggered: nTrig + '/' + report.sessions.length,
  neg_trigger_rate: report.sessions.length ? Math.round((nTrig / report.sessions.length) * 1000) / 10 : null,
  noise_repo_hits_S1: noiseHits,
}
console.log(JSON.stringify(report.metrics, null, 2))
if (typeof jsonOut === 'string') writeFileSync(jsonOut, JSON.stringify(report, null, 1))
