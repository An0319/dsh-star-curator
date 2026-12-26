// v0.4.21 真机回归修复（2026-12-26 真机实证，全临时库）
//  1) 「该看一眼 N 个」点了只改按钮样式、列表不变 —— active 判定漏 settleOnly / onlyPending
//  2) 矮窗顶部条（刷新星标）被 flex 压扁成 1px —— 顶部条加 flex-shrink:0
//  3) 刷新后「上次完整拉取」不更新 —— /refresh 不写 sync_state；recordSync 与 sync_state.py 同口径
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPanelData } from '../lib/index.mjs'
import { recordSync } from '../lib/star_fetch.mjs'
import { isValidClientId, setSettings, getSettings } from '../lib/settings.mjs'
import { schemaPath } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
const IDX = readFileSync(join(HERE, '..', 'lib', 'index.mjs'), 'utf8')
const TMP = mkdtempSync(join(tmpdir(), 'dsh-star-fix-'))
let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }

// ── 1) 「该看一眼」筛选态 ──
ok(/const active = [^\n]*settleOnly[^\n]*onlyPending/.test(SRC), 'active 判定含 settleOnly 与 onlyPending（点按钮后列表真的筛）')
ok(/if \(settleOnly\) shown = shown\.filter/.test(SRC), 'settleOnly 过滤分支仍在')
ok(/if \(onlyPending\) shown = shown\.filter/.test(SRC), 'onlyPending 过滤分支仍在')

// ── 2) 矮窗防塌 ──
ok(/\.gs-stars>\.w-actions,\.gs-stars>\.w-toolbar\{flex-shrink:0\}/.test(SRC), 'Stars 页顶部条 flex-shrink:0（矮窗不被压扁）')

// ── 3) sync_state 写入 ──
{
  const p = join(TMP, 'sync.db')
  const db = new DatabaseSync(p)
  db.exec(readFileSync(schemaPath(), 'utf8'))
  const read = () => db.prepare("SELECT state,last_ok_at,error FROM sync_state WHERE scope='starred'").get()
  ok(read() == null, 'precondition: sync_state 空')

  const r1 = recordSync(db, { state: 'fresh', at: '2026-12-26T08:30:00Z' })
  ok(r1.ok && r1.state === 'fresh', 'recordSync fresh ok')
  ok(read().state === 'fresh' && read().last_ok_at === '2026-12-26T08:30:00Z', 'fresh 写入 state+last_ok_at')

  const r2 = recordSync(db, { state: 'partial', at: '2026-12-26T09:00:00Z' })
  ok(r2.ok && read().state === 'partial', 'partial 改 state')
  ok(read().last_ok_at === '2026-12-26T08:30:00Z', 'partial 不更新 last_ok_at（保留上次完整拉取时间）')

  db.prepare("UPDATE sync_state SET state='fresh', last_ok_at='2026-12-21T03:47:31Z' WHERE scope='starred'").run()
  recordSync(db, { state: 'partial', at: '2026-12-26T10:00:00Z' })
  ok(read().last_ok_at === '2026-12-21T03:47:31Z', '旧 fresh 被 partial 覆盖时 last_ok_at 不动')
  recordSync(db, { state: 'error', at: '2026-12-26T10:05:00Z' })
  ok(read().state === 'error' && read().last_ok_at === '2026-12-21T03:47:31Z', 'error 不改 last_ok_at')

  recordSync(db, { state: 'fresh', at: '2026-12-26T11:00:00Z' })
  ok(read().state === 'fresh' && read().last_ok_at === '2026-12-26T11:00:00Z', '再次 fresh 更新 last_ok_at')

  // 面板读到的 sync 随之更新（界面「上次完整拉取」不再停在旧时间）
  const vm = readPanelData(p)
  ok(vm.sync && vm.sync.last_ok_at === '2026-12-26T11:00:00Z', 'readPanelData.sync 反映新时间: ' + JSON.stringify(vm.sync))

  // 旧库没有 sync_state 表：不抛、返回 ok:false
  const db2 = new DatabaseSync(join(TMP, 'nosync.db'))
  db2.exec('CREATE TABLE t(x)')
  const r3 = recordSync(db2, { state: 'fresh', at: '2026-12-26T11:00:00Z' })
  ok(r3.ok === false && typeof r3.error === 'string', '缺 sync_state 表时返回 ok:false 不抛')
}

// ── 4) /refresh 路由接线 ──
ok(/SF\.recordSync\(db, \{ state: st, at: nowZ\(\)/.test(IDX), '/refresh 成功后调用 SF.recordSync')
ok(/\(anon \|\| missingRepoScope \|\| degraded\) \? 'partial'/.test(IDX), '只有完整拉取记 fresh；匿名/缺权限/降级记 partial')
ok(/sync: syncState/.test(IDX), '/refresh 返回 sync 状态')

// ── 5) 2026-12-26 追加：重新读取→失败才重试；待确认可点；Client ID 只读+确认+校验+回退 ──
ok(!/title: '只重读本地库，不联网'/.test(SRC), '常驻「重新读取」按钮已删')
ok(/加载失败：' \+ err\)/.test(SRC) && /'重试'/.test(SRC), '加载失败时才出现「重试」')
ok(/gs-statbtn/.test(SRC) && /reviewPendingOnly/.test(SRC), '「待确认 N」可点筛选')
ok(/aria-pressed': !!reviewPendingOnly/.test(SRC), '待确认按钮带按下态')
ok(/setCidDlg\(true\)/.test(SRC), 'Client ID 有「修改」按钮（先弹确认）')
ok(/我确认，继续修改/.test(SRC) && /W\.Dialog/.test(SRC), '点修改先弹确认对话框（含说明）')
ok(/setCidEdit\(true\)/.test(SRC) && /readOnly: true/.test(SRC), '确认后才出现可编辑文本框')
ok(isValidClientId('') === true, '空 = 用内置（合法）')
ok(isValidClientId('Ov23livC6Xyrb89DDW4G') === true, '内置值合法')
ok(isValidClientId('Iv1.0123456789abcdef') === true, 'Iv1. 旧式合法')
ok(isValidClientId('Iv1.abc123') === false, '格式不对拒收')
{
  const p2 = join(TMP, 'settings.db')
  const db3 = new DatabaseSync(p2)
  db3.exec(readFileSync(schemaPath(), 'utf8'))
  const r = setSettings(db3, { githubOauthClientId: 'Iv1.abc123' })
  ok(r.ok === false && r.errors.length > 0, 'setSettings 拒绝坏 Client ID')
  ok(getSettings(db3).githubOauthClientId === '', '拒收后值不变')
  const r2 = setSettings(db3, { githubOauthClientId: 'Ov23livC6Xyrb89DDW4G' })
  ok(r2.ok === true, '合法 Client ID 可保存')
  const r3 = setSettings(db3, { githubOauthClientId: '' })
  ok(r3.ok === true && getSettings(db3).githubOauthClientId === '', '清空 = 恢复内置')
}
ok(/clientId !== DEVICE\.BUILTIN_CLIENT_ID[\s\S]{0,300}clientFallback/.test(IDX), '自定义 Client ID 登录失败自动回退内置重试')
ok(/SET\.isValidClientId\(v\)/.test(IDX), '运行时坏 Client ID 不生效（回退内置）')

try { rmSync(TMP, { recursive: true, force: true }) } catch (_) {}
console.log((fail ? 'FAIL' : 'PASS') + ' d8-28-fix-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
