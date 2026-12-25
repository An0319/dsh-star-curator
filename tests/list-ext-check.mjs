/**
 * D8-11-8 红队：GET /list 扩展（readPanelData 返回 owned/suggestions/syncs/dbPath，旧库优雅降级）。
 *   node tests/list-ext-check.mjs            # DEV
 *   node tests/list-ext-check.mjs --holdout  # HOLDOUT
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, rmSync, mkdtempSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { schemaSql } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCHEMA = schemaSql()
const IDX = await import(pathToFileURL(join(HERE, '..', 'lib', 'index.mjs')).href)

const dev = []
const ho = []
function check(store, name, cond, detail = '') { store.push({ name, ok: !!cond, detail }) }
function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'd8118-'))
  const p = join(dir, 't.db')
  const db = new DatabaseSync(p)
  return { dir, p, db }
}
const cleanup = (o) => { try { o.db.close() } catch (_) {} try { rmSync(o.dir, { recursive: true, force: true }) } catch (_) {} }

function seedFull(o) {
  o.db.exec(SCHEMA)
  o.db.prepare('INSERT INTO repo_facts(repo_id,full_name,category) VALUES(?,?,?)').run(1, 's/one', 'idea')
  o.db.prepare('INSERT INTO owned_facts(repo_id,full_name,visibility) VALUES(?,?,?)').run(2, 'me/proj', 'public')
  o.db.prepare("INSERT INTO unstar_suggestions(repo_id,full_name,reason,status,actor) VALUES(?,?,?, 'proposed','AI')").run(1, 's/one', '过时')
  o.db.prepare("INSERT INTO sync_state(scope,state,last_ok_at) VALUES('starred','fresh','2026-12-21T00:00:00Z')").run()
  o.db.prepare("INSERT INTO sync_state(scope,state,last_ok_at) VALUES('owned','fresh','2026-12-21T00:00:00Z')").run()
}

function devTest() {
  const o = fresh()
  try {
    seedFull(o)
    o.db.close()
    const vm = IDX.readPanelData(o.p)
    check(dev, 'owned included', Array.isArray(vm.owned) && vm.owned.length === 1 && vm.owned[0].full_name === 'me/proj', JSON.stringify(vm.owned))
    check(dev, 'suggestions included', vm.suggestions.length === 1 && vm.suggestions[0].status === 'proposed')
    check(dev, 'syncs both scopes', vm.syncs.length === 2 && vm.syncs.map((s) => s.scope).sort().join(',') === 'owned,starred', JSON.stringify(vm.syncs))
    check(dev, 'dbPath returned', typeof vm.dbPath === 'string' && vm.dbPath.endsWith('t.db'), vm.dbPath)
    check(dev, 'viewModel still works', vm.total === 1 && Array.isArray(vm.groups), 'total=' + vm.total)
  } finally { cleanup(o) }
}

function hoTest() {
  const o = fresh()
  try {
    // 旧库：只有 v1 三表，无 owned_facts / unstar_suggestions
    o.db.exec('CREATE TABLE schema_version(version INTEGER);')
    o.db.exec('CREATE TABLE repo_facts(repo_id INTEGER PRIMARY KEY, full_name TEXT UNIQUE, category TEXT, value_level TEXT, revision_hash TEXT);')
    o.db.exec('CREATE TABLE repo_reviews(repo_id INTEGER PRIMARY KEY, review_status TEXT, review TEXT);')
    o.db.exec("CREATE TABLE sync_state(scope TEXT PRIMARY KEY, state TEXT, last_ok_at TEXT, error TEXT);")
    o.db.prepare('INSERT INTO repo_facts(repo_id,full_name) VALUES(1,\'old/one\')').run()
    o.db.close()
    const vm = IDX.readPanelData(o.p)
    check(ho, 'old db owned degrades []', Array.isArray(vm.owned) && vm.owned.length === 0)
    check(ho, 'old db suggestions degrades []', Array.isArray(vm.suggestions) && vm.suggestions.length === 0)
    check(ho, 'old db still renders', vm.total === 1)
    check(ho, 'old db syncs []', Array.isArray(vm.syncs) && vm.syncs.length === 0)
  } finally { cleanup(o) }
}

function report(store, title) {
  const ok = store.filter((x) => x.ok).length
  console.log(`== ${title} ${ok}/${store.length} ==`)
  for (const x of store) if (!x.ok) console.log('  FAIL:', x.name, '|', x.detail)
  return ok === store.length
}
if (process.argv.includes('--holdout')) { hoTest(); process.exit(report(ho, 'HOLDOUT') ? 0 : 1) }
devTest(); process.exit(report(dev, 'DEV') ? 0 : 1)
