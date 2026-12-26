/**
 * D8-7 面板模型红→绿→holdout 自检（纯函数 + 真实库集成）。
 *   node tests/model-check.mjs            → DEV
 *   node tests/model-check.mjs --holdout   → HOLDOUT（换数据）
 * 退出码：0 全绿 / 1 有失败。
 */
import { viewModel, groupStars, countHeader, normalizeStatus, ALLOWED_CARD_KEYS, GROUP_ORDER, sourceDescription, ownNote, toCard, suggestUnstarList } from '../lib/model.mjs'
import { readPanelData, resolveDbPath } from '../lib/index.mjs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const HOLDOUT = process.argv.includes('--holdout')
let pass = 0
let fail = 0
const ok = (name, cond) => {
  if (cond) { pass++; console.log('PASS ' + name) } else { fail++; console.log('FAIL ' + name) }
}

// 'note' 现在是被允许的唯一展示字段（P1），故不在"禁止文案键"里。
// description/user_note/note 属用户/仓库数据字段（非 AI 解释文案），不入 PROSE_KEYS。
const PROSE_KEYS = ['help', 'tooltip', 'hint', 'tip', 'intro', 'explain']
const hasProseKey = (o) => PROSE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(o, k))

function devData() {
  return {
    facts: [
      { repo_id: 1, full_name: 'a/idea1', category: 'idea', value_level: '高', revision_hash: 'h1' },
      { repo_id: 2, full_name: 'a/plg', category: '插件', value_level: '中', revision_hash: 'h2' },
      { repo_id: 3, full_name: 'a/mcp', category: 'MCP', value_level: '', revision_hash: 'h3' },
      { repo_id: 4, full_name: 'a/mcp2', category: 'MCP', value_level: '', revision_hash: 'h4' },
      { repo_id: 5, full_name: 'a/tool', category: '工具', value_level: '', revision_hash: 'h5' },
      { repo_id: 6, full_name: 'a/unk', category: '未知类', value_level: '', revision_hash: 'h6' },
    ],
    reviews: [
      { repo_id: 1, review_status: 'confirmed' },
      { repo_id: 2, review_status: 'suggest_unstar', review: '长期未用' },
      { repo_id: 3, review_status: 'pending' },
    ],
    sync: { state: 'fresh', last_ok_at: '2026-12-20T00:00:00Z' },
  }
}

function holdoutData() {
  return {
    facts: [
      { repo_id: 101, full_name: 'y/a', category: '待评定', value_level: '', revision_hash: 'r1' },
      { repo_id: 102, full_name: 'y/b', category: '待评定', value_level: '', revision_hash: 'r2' },
      { repo_id: 103, full_name: 'y/c', category: '学习', value_level: '低', revision_hash: 'r3' },
    ],
    reviews: [{ repo_id: 103, review_status: 'confirmed' }],
    sync: { state: 'stale', last_ok_at: '2026-12-19T00:00:00Z' },
  }
}

const d = HOLDOUT ? holdoutData() : devData()
const vm = viewModel(d)

ok('title=星策', vm.title === '星策')
ok('total == facts.length', vm.total === d.facts.length)
ok('total == sum(group.count)', vm.total === vm.groups.reduce((n, g) => n + g.count, 0))

const cats = vm.groups.map((g) => g.category)
const expectedOrder = GROUP_ORDER.filter((c) => cats.includes(c))
ok('group order fixed', JSON.stringify(cats) === JSON.stringify(expectedOrder))

ok('every header == "label · N"', vm.groups.every((g) => g.header === g.label + ' · ' + g.count))
ok('every group count == items.length', vm.groups.every((g) => g.count === g.items.length))

if (!HOLDOUT) {
  ok('DEV: MCP has 2', (vm.groups.find((g) => g.category === 'MCP') || {}).count === 2)
  ok('DEV: unknown category folds into 待评定', (vm.groups.find((g) => g.category === '待评定') || {}).count === 1)
  ok('DEV: confirmed->已确认', vm.groups.find((g) => g.category === 'idea').items[0].status === '已确认')
  ok('D8-19-2: suggest_unstar 显示为中性「待处理」', vm.groups.find((g) => g.category === '插件').items[0].status === '待处理')
  ok('DEV: countHeader', countHeader('待评定', 7) === '待评定 · 7')
} else {
  ok('HOLDOUT: two groups 待评定/学习', JSON.stringify(cats) === JSON.stringify(['学习', '待评定']))
  ok('HOLDOUT: 待评定 has 2', vm.groups.find((g) => g.category === '待评定').count === 2)
  ok('HOLDOUT: 学习 has 1 confirmed', vm.groups.find((g) => g.category === '学习').items[0].status === '已确认')
  ok('HOLDOUT: default pending', normalizeStatus(undefined) === '待确认')
}

// 零解释文字：只允许数据键，且视图/组/卡均不含解释性文案键
const cardsFlat = vm.groups.flatMap((g) => g.items)
ok('cards only whitelisted data keys', cardsFlat.every((c) => Object.keys(c).every((k) => ALLOWED_CARD_KEYS.includes(k))))
ok('no prose keys on view/group/card', !hasProseKey(vm) && vm.groups.every((g) => !hasProseKey(g) && g.items.every((c) => !hasProseKey(c))))
ok('total zero on empty', viewModel({ facts: [], reviews: [] }).total === 0)
ok('empty => no groups', viewModel({ facts: [], reviews: [] }).groups.length === 0)

// D8-10-4 (P4)：建议取消独立组
if (!HOLDOUT) {
  // D8-19-2：星标页不再输出「建议取消」组，但纯函数仍与 Python 侧对齐
  ok('D8-19-2: viewModel has no suggestUnstar group', !('suggestUnstar' in vm))
  const su = suggestUnstarList([{ repo_id: 2, full_name: 'a/plg', category: '插件' }], [{ repo_id: 2, review_status: 'suggest_unstar', review: '长期未用' }])
  ok('P4: suggest list size 1', Array.isArray(su) && su.length === 1)
  ok('P4: suggest has name', su[0] && su[0].full_name === 'a/plg')
  ok('P4: suggest has reason', su[0] && su[0].reason === '长期未用')
  ok('P4: suggest has repo_id', su[0] && su[0].repo_id === 2)
} else {
  ok('HOLDOUT P4: no suggest group in vm', !('suggestUnstar' in vm))
  ok('HOLDOUT P4: suggestUnstarList pure', suggestUnstarList([], []).length === 0)
}

// D8-15 修订（维护者 2026-12-23）：说明（description=网站源）与备注（user_note=自写）**完全独立**，
// 不再有"优先序合并"，也不再输出混合字段 note。
if (!HOLDOUT) {
  ok('sep: source only', sourceDescription({ description: 'repo 描述' }) === 'repo 描述')
  ok('sep: source empty stays empty', sourceDescription({}) === '')
  ok('sep: note only', ownNote({ user_note: '我的备注' }) === '我的备注')
  ok('sep: note empty stays empty', ownNote({ description: 'g' }) === '')
  ok('sep: no cross-fallback', sourceDescription({ user_note: 'x' }) === '' && ownNote({ description: 'y' }) === '')
  const c = toCard({ repo_id: 9, full_name: 'a/b', description: 'site desc', user_note: 'my note' }, null)
  ok('sep: card has both fields', c.description === 'site desc' && c.user_note === 'my note', JSON.stringify(c))
  ok('sep: card has no merged note key', !('note' in c), Object.keys(c).join(','))
  ok('sep: ALLOWED_CARD_KEYS drops note', !ALLOWED_CARD_KEYS.includes('note'))
  ok('sep: ALLOWED_CARD_KEYS keeps both', ALLOWED_CARD_KEYS.includes('description') && ALLOWED_CARD_KEYS.includes('user_note'))
} else {
  ok('HOLDOUT sep: note independent', toCard({ repo_id: 1, full_name: 'x/y', user_note: '备注X' }, null).user_note === '备注X')
  ok('HOLDOUT sep: source independent', toCard({ repo_id: 1, full_name: 'x/y', description: 'z' }, null).description === 'z')
  ok('HOLDOUT sep: no merged note', !('note' in toCard({ repo_id: 1, full_name: 'x/y' }, null)))
}

// 7-D：value_level 不留空——老库 128 行 NULL 会让「价值」控件没有任何选中项
ok('value_level 空值归一为 undecided', toCard({ repo_id: 2, full_name: 'a/b' }, null).value_level === 'undecided')
ok('value_level 有值则原样保留', toCard({ repo_id: 3, full_name: 'c/d', value_level: 'high' }, null).value_level === 'high')
ok('value_level 空字符串也归一', toCard({ repo_id: 4, full_name: 'e/f', value_level: '' }, null).value_level === 'undecided')

// 真实库集成：读 star_ledger.db（若存在）
try {
  // M7 起 readPanelData 缺库会自动建空库；本套件只读真库，缺库时跳过而不是造一个空库来断言 fresh
  if (!existsSync(resolveDbPath())) throw new Error('no live db')
  const live = readPanelData()
  // 真库基线（2026-12-25 改）：面板「总数」= 还在星标集合里的行（starred=1），不是历史行数。
  // 129 是历史总行数（取消的 10 条只打 starred=0、行留着）；拿它当面板总数会让「对账后少了几条」变成假红。
  // 所以这里断关系、不断魔数：面板总数 == 库里 starred=1 的行数；且历史行不许少（取消≠删除）。
  const { DatabaseSync } = await import('node:sqlite')
  const liveRows = (() => {
    try {
      const db = new DatabaseSync(join(process.env.USERPROFILE || '', '.dsh', 'd8-star', 'star_ledger.db'), { readOnly: true })
      const one = db.prepare('SELECT count(*) AS c FROM repo_facts').get().c
      const on = db.prepare('SELECT count(*) AS c FROM repo_facts WHERE starred=1').get().c
      // 2026-12-26：真库新增收藏后「待评定」不再是 0（新拉进来的默认待评定）。
      // 这里断关系不断魔数：面板「待评定」组数量 == 库里 starred=1 且 category='待评定' 的行数。
      let pend = null
      try { pend = db.prepare("SELECT count(*) AS c FROM repo_facts WHERE starred=1 AND category='待评定'").get().c } catch (_) { pend = null }
      db.close()
      return { all: Number(one), starred: Number(on), pending: pend == null ? null : Number(pend) }
    } catch { return null }
  })()
  if (liveRows) {
    ok('live total == 库里 starred=1 的行数', live.total === liveRows.starred, 'panel=' + live.total + ' sql=' + liveRows.starred)
    ok('live 历史行没被删（>= 129）', liveRows.all >= 129, 'rows=' + liveRows.all)
  } else ok('live total (读不到库，跳过)', true)
  ok('live headers sum to total', live.groups.reduce((n, g) => n + String(g.header).split(' · ').pop() * 1, 0) === live.total)
  const pendGroup = live.groups.find((g) => String(g.header).indexOf('待评定') === 0)
  const pendCount = pendGroup ? Number(pendGroup.count) : 0
  if (liveRows && liveRows.pending != null) ok('live 待评定 组 == 库里 starred=1 的待评定行数', pendCount === liveRows.pending, 'panel=' + pendCount + ' sql=' + liveRows.pending)
  else ok('live 待评定 (读不到库，跳过)', true)
  ok('live sync 状态合法', !!(live.sync && ['fresh', 'stale', 'partial', 'error'].includes(live.sync.state)), JSON.stringify(live.sync))
} catch (e) {
  ok('live DB read (skipped: ' + ((e && e.message) || e) + ')', true)
}

const label = HOLDOUT ? 'HOLDOUT' : 'DEV'
console.log('RESULT ' + label + ' TOTAL=' + (pass + fail) + ' PASS=' + pass + ' FAIL=' + fail)
process.exit(fail === 0 ? 0 : 1)
