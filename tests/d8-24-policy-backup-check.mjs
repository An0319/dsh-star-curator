// D2 机器验收：三个假旋钮改为只读披露 + 备份只留 3 份 + 恢复入口校验 + 备份计数排除 -shm/-wal。
// 临时库/临时目录，禁真库路径；Python 脚本不存在（公开仓镜像布局）时对应子项打印 SKIP。
// node tests/d8-24-policy-backup-check.mjs
import { existsSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, rmSync, statSync, utimesSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { readPanelData, apply } from '../lib/index.mjs'
import { describeSettings, describePolicy, policyText, SETTINGS_SPEC, SETTING_KEYS, BACKUP_KEEP } from '../lib/settings.mjs'
import { schemaPath } from './paths.mjs'
import { readFileSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const TMP = mkdtempSync(join(tmpdir(), 'dsh-star-d2-'))
let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const mkDb = (p) => { const db = new DatabaseSync(p); db.exec(readFileSync(schemaPath(), 'utf8')); return db }

// ── A. 可调项只剩两项；三项固定策略只读披露，含真实数值 24/500/3 ──
{
  const spec = describeSettings()
  ok(SETTING_KEYS.length === 6 && spec.length === 6, 'settingsSpec = 2 原有 + 3 涨幅开关（bool）+ 1 开发借鉴提醒（bool，默认开）')
  ok(spec.some((s) => s.key === 'hotPct' && s.type === 'int' && s.min === 1 && s.max === 50 && s.def === 10), 'hotPct editable int 1-50 def 10')
  ok(spec.some((s) => s.key === 'githubOauthClientId' && s.type === 'text' && s.maxLen === 80), 'githubOauthClientId editable text')
  ok(!spec.some((s) => ['undoWindowHours', 'auditKeep', 'backupKeep'].includes(s.key)), 'three fake knobs absent from settingsSpec')
  ok(!('undoWindowHours' in SETTINGS_SPEC) && !('auditKeep' in SETTINGS_SPEC) && !('backupKeep' in SETTINGS_SPEC), 'three fake knobs absent from SETTINGS_SPEC')
  const pol = describePolicy()
  ok(pol.length === 3 && pol.every((p) => p.key && p.label && p.unit && typeof p.value === 'number'), 'describePolicy 3 entries')
  ok(pol.find((p) => p.key === 'undoWindowHours').value === 24, 'policy undoWindowHours 24')
  ok(pol.find((p) => p.key === 'auditKeep').value === 500, 'policy auditKeep 500')
  ok(pol.find((p) => p.key === 'backupKeep').value === 3 && BACKUP_KEEP === 3, 'policy backupKeep 3')
  const txt = policyText()
  ok(/撤销窗口\s*24\s*小时/.test(txt) && /审计保留\s*500\s*条/.test(txt) && /数据库备份只留最近\s*3\s*份/.test(txt), 'policyText carries 24h/500/3: ' + txt)
}

// ── B. /list 真实路由：披露值 + 写入三项固定策略一律 400 ──
{
  const dbPath = join(TMP, 'list.db')
  const db = mkDb(dbPath); db.close()
  const routes = new Map()
  const server = { register({ path, handler }) { routes.set(path, handler); return () => {} } }
  const disp = apply({ get: (n) => (n === 'webServer' ? server : null) }, { dbPath })
  const mkReq = (method, body) => {
    const r = new EventEmitter(); r.method = method
    setImmediate(() => { if (body !== undefined) r.emit('data', Buffer.from(JSON.stringify(body))); r.emit('end') })
    return r
  }
  const mkRes = () => ({ status: 0, body: '', writeHead(s) { this.status = s; return this }, end(s) { this.body = s == null ? '' : String(s) } })
  const post = async (p, body) => { const res = mkRes(); await routes.get(p)(mkReq('POST', body), res); return { status: res.status, json: res.body ? JSON.parse(res.body) : null } }
  const get = async (p) => { const res = mkRes(); await routes.get(p)(mkReq('GET'), res); return JSON.parse(res.body) }
  const a = await get('/dsh-star-curator/list')
  ok(a.undoWindowHours === 24 && a.auditKeep === 500 && a.backupKeep === 3, '/list exposes read-only policy 24/500/3')
  ok(typeof a.settingsDisclosure === 'string' && /24\s*小时/.test(a.settingsDisclosure) && /500\s*条/.test(a.settingsDisclosure) && /3\s*份/.test(a.settingsDisclosure), '/list settingsDisclosure has 24/500/3')
  ok(a.settingsSpec.length === 6 && a.settingsSpec.every((s) => !['undoWindowHours', 'auditKeep', 'backupKeep'].includes(s.key)), '/list settingsSpec 6 可调（2 原有 + 3 涨幅开关 + 1 开发借鉴提醒）')
  for (const [k, v] of [['undoWindowHours', 24], ['auditKeep', 500], ['backupKeep', 3]]) {
    const r = await post('/dsh-star-curator/settings', { settings: { [k]: v } })
    ok(r.status === 400, `POST ${k} rejected 400`)
  }
  const good = await post('/dsh-star-curator/settings', { settings: { hotPct: 7 } })
  ok(good.status === 200 && good.json.settings.hotPct === 7, 'POST hotPct still works')
  try { disp && disp() } catch (_) {}
}

// ── C. 备份计数排除 -shm/-wal 旁文件（M4 计数虚增） ──
{
  const dir = join(TMP, 'health'); mkdirSync(dir, { recursive: true })
  const dbPath = join(dir, 'star_ledger.db')
  const db = mkDb(dbPath); db.close()
  const mk = (name, sec) => { const p = join(dir, name); writeFileSync(p, 'x'); const t = 1700000000 + sec; utimesSync(p, t, t) }
  mk('star_ledger.db.bak-20261224-042811', 1)
  mk('star_ledger.db.bak-20261224-042904', 2)
  mk('star_ledger.db.bak-20261224-082035', 3)
  mk('star_ledger.db.bak-20261224-082035-wal', 4)
  mk('star_ledger.db.bak-20261224-082035-shm', 5)
  mk('star_ledger.db.bak-20261224-999999-wal', 6)
  const vm = readPanelData(dbPath)
  ok(vm.health.backups.count === 3, 'backups.count excludes -wal/-shm (got ' + vm.health.backups.count + ')')
  ok(vm.health.backups.newest === 'star_ledger.db.bak-20261224-082035', 'backups.newest is real backup, got ' + vm.health.backups.newest)
  ok(vm.health.backups.bytes === 3, 'backups.bytes only counts real backups, got ' + vm.health.backups.bytes)
  ok(!existsSync(dbPath + '-wal') && !existsSync(dbPath + '-shm'), 'readPanelData writes no -wal/-shm side files')
}

// ── D. Python 备份/恢复/迁移脚本（源码布局才有 D8 星策/）──
{
  const pyDir = join(HERE, '..', '..', 'D8 星策')
  const backupPy = join(pyDir, 'backup_db.py')
  const migratePy = join(pyDir, 'migrate.py')
  const pyOk = existsSync(backupPy) && existsSync(migratePy) && spawnSync('python', ['--version'], { encoding: 'utf8' }).status === 0
  if (!pyOk) {
    console.log('SKIP D2 python backup/migrate checks (D8 星策 scripts or python unavailable in this layout)')
  } else {
    const run = (args, env) => spawnSync('python', args, { cwd: pyDir, encoding: 'utf8', env: Object.assign({}, process.env, env || {}) })
    const work = join(TMP, 'py'); mkdirSync(work, { recursive: true })
    const dbPath = join(work, 'star_ledger.db')
    const outDir = join(work, 'out'); mkdirSync(outDir, { recursive: true })
    {
      const db = mkDb(dbPath)
      db.prepare("INSERT INTO repo_facts(repo_id,full_name,category,value_level,source,revision_hash,starred) VALUES(1,'a/b','工具','undecided','gh','h',1)").run()
      db.close()
    }
    // D1. 默认保留 3 份：连续备份 5 次，只剩 3 个真备份
    let last = null
    for (let i = 0; i < 5; i++) {
      const r = run([backupPy, '--db', dbPath, '--out-dir', outDir])
      try { last = JSON.parse((r.stdout || '').trim().split('\n').pop()) } catch (_) { last = null }
      ok(r.status === 0 && last && last.ok === true, 'backup run ' + (i + 1) + ' ok')
    }
    const baks = readdirSync(outDir).filter((f) => f.startsWith('star_ledger.db.bak-') && !/-(shm|wal)$/i.test(f))
    ok(baks.length === 3, 'backup default keep leaves 3 (got ' + baks.length + ')')
    // 旁文件不参与 prune、不被误删
    const side = join(outDir, 'star_ledger.db.bak-20200101-000000-wal')
    writeFileSync(side, 'x'); const oldT = 1500000000; utimesSync(side, oldT, oldT)
    run([backupPy, '--db', dbPath, '--out-dir', outDir])
    ok(existsSync(side), 'prune never touches -wal side file')
    // D2. 默认值源码断言
    const bsrc = readFileSync(backupPy, 'utf8')
    const msrc = readFileSync(migratePy, 'utf8')
    ok(/DEFAULT_KEEP\s*=\s*3\b/.test(bsrc), 'backup_db.py DEFAULT_KEEP = 3')
    ok(/BACKUP_KEEP\s*=\s*3\b/.test(msrc), 'migrate.py BACKUP_KEEP = 3')
    ok(/def validate_backup\(/.test(bsrc) && /def restore\(/.test(bsrc) && /--restore/.test(bsrc), 'backup_db.py has validate_backup/restore/--restore')
    // D3. 恢复入口拒老备份（schema_version=10、无 starred 列）→ 目标库一字节不动
    const oldBak = join(work, 'star_ledger.db.bak-20260101-000000')
    {
      const d = new DatabaseSync(oldBak)
      d.exec('CREATE TABLE schema_version(version INTEGER); INSERT INTO schema_version VALUES(10);')
      d.exec('CREATE TABLE repo_facts(repo_id INTEGER PRIMARY KEY, full_name TEXT);')
      d.close()
    }
    const before = sha(dbPath)
    const rOld = run([backupPy, '--db', dbPath, '--restore', oldBak])
    let jOld = null; try { jOld = JSON.parse((rOld.stdout || '').trim().split('\n').pop()) } catch (_) {}
    ok(rOld.status === 1 && jOld && jOld.refused === true && jOld.restored === false, 'restore refuses old backup')
    ok(/schema_version=10/.test((jOld && jOld.reason) || ''), 'refusal reason mentions schema_version=10: ' + (jOld && jOld.reason))
    ok(sha(dbPath) === before, 'refused restore leaves target db byte-identical')
    // 缺 starred 列（即使版本号写成 11）也拒
    const noStarBak = join(work, 'star_ledger.db.bak-20260101-000001')
    {
      const d = new DatabaseSync(noStarBak)
      d.exec('CREATE TABLE schema_version(version INTEGER); INSERT INTO schema_version VALUES(11);')
      d.exec('CREATE TABLE repo_facts(repo_id INTEGER PRIMARY KEY, full_name TEXT);')
      d.close()
    }
    const rNo = run([backupPy, '--db', dbPath, '--restore', noStarBak])
    let jNo = null; try { jNo = JSON.parse((rNo.stdout || '').trim().split('\n').pop()) } catch (_) {}
    ok(rNo.status === 1 && jNo && jNo.refused === true && /starred/.test(jNo.reason || ''), 'restore refuses backup without starred column: ' + (jNo && jNo.reason))
    ok(sha(dbPath) === before, 'missing-starred refusal leaves target db byte-identical')
    // D4. 合法备份可恢复：先删行，再恢复，行回来；恢复前自动做安全备份
    const goodBak = join(outDir, baks.sort().slice(-1)[0])
    { const d = new DatabaseSync(dbPath); d.exec('DELETE FROM repo_facts'); d.close() }
    const rGood = run([backupPy, '--db', dbPath, '--restore', goodBak, '--out-dir', outDir])
    let jGood = null; try { jGood = JSON.parse((rGood.stdout || '').trim().split('\n').pop()) } catch (_) {}
    ok(rGood.status === 0 && jGood && jGood.ok === true && jGood.restored === true, 'valid backup restored')
    ok(jGood && typeof jGood.safety === 'string' && existsSync(jGood.safety), 'restore made safety backup of current db first')
    { const d = new DatabaseSync(dbPath); const n = d.prepare('SELECT COUNT(*) AS n FROM repo_facts').get().n; d.close(); ok(n === 1, 'restored row count 1 (got ' + n + ')') }
    const after = readdirSync(outDir).filter((f) => f.startsWith('star_ledger.db.bak-') && !/-(shm|wal)$/i.test(f))
    ok(after.length === 3, 'restore safety backup obeys keep=3 (got ' + after.length + ')')
    // D5. migrate.py 升级前备份同口径 prune 到 3 份
    {
      const mdir = join(work, 'mig'); mkdirSync(mdir, { recursive: true })
      const mdb = join(mdir, 'star_ledger.db')
      { const d = mkDb(mdb); d.close() }
      for (let i = 0; i < 5; i++) { const p = join(mdir, 'star_ledger.db.bak-2020010' + (i + 1) + '-000000'); writeFileSync(p, 'x'); const t = 1600000000 + i; utimesSync(p, t, t) }
      const code = 'import os, migrate\n'
        + 'db = os.path.join(r"' + mdir + '", "star_ledger.db")\n'
        + 'dst = migrate._backup(db)\n'
        + 'print(migrate.BACKUP_KEEP, os.path.basename(dst), len([f for f in os.listdir(os.path.dirname(db)) if ".bak-" in f]))\n'
      const r = run(['-c', code], { D8_STAR_DB: mdb })
      const line = (r.stdout || '').trim().split('\n').pop() || ''
      ok(r.status === 0 && /^3 star_ledger\.db\.bak-\d{8}-\d{6} 3$/.test(line), 'migrate._backup prunes to 3 (got: ' + line + ' ' + (r.stderr || '').trim().slice(0, 120) + ')')
    }
  }
}

// ── E. ConfigPage 界面：只读披露三段真实数值；三项固定策略没有可编辑输入框；旧「四个参数」文案已删 ──
{
  const { readFileSync: rf } = await import('node:fs')
  const { pathToFileURL } = await import('node:url')
  const SRC = rf(join(HERE, '..', 'client.js'), 'utf8')
  const React = {
    Fragment: 'Fragment',
    createElement(type, props, ...kids) {
      const children = []
      const push = (k) => { if (Array.isArray(k)) k.forEach(push); else if (k != null && k !== false) children.push(k) }
      push(kids)
      const p = props || {}
      if (children.length && p.children === undefined) p.children = children.length === 1 ? children[0] : children
      return { type, props: p, children }
    },
    useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
    useRef(v) { return { current: v } },
    useEffect() {},
    useId() { return 'uid' + (React.__uid = (React.__uid || 0) + 1) },
    Component: class { constructor(props) { this.props = props || {} } setState() {} },
  }
  let cfg = null
  globalThis.window = { __ModuleLoader__: { load(c) { cfg = c } } }
  globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
  await import(pathToFileURL(join(HERE, '..', 'client.js')).href)
  const mod = cfg.factory((n) => { if (n === 'react') return React; throw new Error('unexpected require ' + n) })
  const T = mod.__test
  const texts = (node, acc = []) => {
    if (node == null) return acc
    if (typeof node === 'string' || typeof node === 'number') { acc.push(String(node)); return acc }
    if (Array.isArray(node)) { node.forEach((n) => texts(n, acc)); return acc }
    if (typeof node.type === 'function') { texts(node.type(node.props), acc); return acc }
    if (node.children) node.children.forEach((n) => texts(n, acc))
    return acc
  }
  const inputs = (node, acc = []) => {
    if (!node || typeof node !== 'object') return acc
    if (Array.isArray(node)) { node.forEach((n) => inputs(n, acc)); return acc }
    if (typeof node.type === 'function') { inputs(node.type(node.props), acc); return acc }
    if (node.type === 'input') acc.push(node)
    if (node.children) node.children.forEach((n) => inputs(n, acc))
    return acc
  }
  const spec = describeSettings()
  const page = T.ConfigPage({
    vm: {
      settings: {}, settingsSpec: spec, health: {},
      settingsPolicy: describePolicy(), settingsDisclosure: policyText(),
      undoWindowHours: 24, auditKeep: 500, backupKeep: 3,
      syncs: [{ scope: 'starred', state: 'fresh', last_ok_at: '2026-12-21T03:47:31Z' }],
    },
  })
  const all = texts(page).join('|')
  ok(all.includes('固定策略（只读）'), 'ConfigPage shows read-only policy section')
  ok(all.includes('撤销窗口 24 小时') && all.includes('审计保留 500 条') && all.includes('数据库备份只留最近 3 份'), 'ConfigPage disclosure carries 24h/500/3')
  ok(all.includes('本地状态 · 上次完整拉取：2026-12-21 03:47:31 UTC（不等于 GitHub 当前）'), 'ConfigPage fresh wording matches final copy')
  ok(!all.includes('四个参数直接改') && !all.includes('直接生效'), 'old "four knobs" claim removed')
  const ins = inputs(page)
  ok(!ins.some((i) => ['撤销窗口', '审计保留', '数据库备份'].includes(i.props['aria-label'])), 'no editable input for the three fixed policies')
  ok(ins.every((i) => ['text', 'password', 'number', 'checkbox'].includes(i.props.type)), 'inputs types sane: ' + JSON.stringify(ins.map((i) => [i.props['aria-label'], i.props.type])))
  ok(ins.some((i) => i.props.type === 'number' && i.props['aria-label'] === '「升温」取涨幅前百分之几（在涨的仓里）'), 'hotPct still an editable number input')
  ok(ins.some((i) => i.props.type === 'text' && i.props['aria-label'] === 'OAuth App Client ID'), 'OAuth Client ID still an editable text input')
  ok(!SRC.includes('四个参数直接改'), 'client.js source no longer claims four editable params')
}

try { rmSync(TMP, { recursive: true, force: true }) } catch (_) {}
console.log((fail ? 'FAIL' : 'PASS') + ' d8-24-policy-backup-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
