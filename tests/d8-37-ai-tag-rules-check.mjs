/**
 * v0.4.23（12-30）：AI 标签规约与词表 + 前后步衔接 + 词表治理最小入口。
 * 纯前端 / 纯函数，全假对象，不联网不碰真库。
 *
 * 覆盖：
 *  A. 命名规约入提示词：3 类留英文 + 其余中文 + 反例 + 不造半截词 + 词表优先 + 自检句 + 空词表分支
 *  B. 活例子：不硬编码留英文白名单——从当前词表里自动挑含拉丁字母的词（词表变，例子跟着变）
 *  C. 词表全量现算注入：不截断（51 个全进）、>300 才截断并注明
 *  D. 四档「每仓几个」：粗略 1–2 / 标准 2–4（默认）/ 详尽 4–8 / 不限制；撤掉「全英文」；旧 id 回落默认
 *  E. 衔接 P1–P3：弹窗里「导入 AI 输出的 CSV」；导入预览标「词表外新词」（当次提示，不落库）；导完「继续下一批」
 *  F. 词表治理（Q5）：tagVocabRequest（改名/合并走已有路由）；ConfigPage「标签词表」渲染；契约 stars.tagVocab
 *  G. 不回归：契约 24 条、版本 0.5.0、selfCheck 绿、stars.aiTags 仍在
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const SRC = readFileSync(join(ROOT, 'client.js'), 'utf8')
const IDX = readFileSync(join(ROOT, 'lib', 'index.mjs'), 'utf8')
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const CONTRACT = JSON.parse(readFileSync(join(ROOT, 'contract.json'), 'utf8'))

let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m) } }
const eq = (a, b, m) => ok(a === b, m + '（期望 ' + JSON.stringify(b) + ' 实际 ' + JSON.stringify(a) + '）')
const has = (s, sub, m) => ok(String(s == null ? '' : s).includes(sub), m + '：缺 ' + JSON.stringify(sub))

const ReactStub = {
  Fragment: 'Fragment',
  createElement(type, props, ...kids) {
    const p = props || {}
    const children = []
    const push = (k) => { if (Array.isArray(k)) k.forEach(push); else if (k != null && k !== false) children.push(k) }
    push(kids)
    if (children.length && p.children === undefined) p.children = children.length === 1 ? children[0] : children
    return { type, props: p, children }
  },
  useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
  useRef(v) { return { current: v } },
  useEffect() {}, useId() { return 'uid' },
  Component: class { constructor(p) { this.props = p || {} } setState() {} },
}
let cfg = null
globalThis.window = { __ModuleLoader__: { load(c) { cfg = c } } }
globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
const T = cfg ? null : await (async () => {
  await import(pathToFileURL(join(ROOT, 'client.js')).href)
  return cfg.factory((n) => { if (n === 'react') return ReactStub; throw new Error('unexpected ' + n) }).__test
})()

const textOf = (node, acc = []) => {
  if (node == null) return acc
  if (typeof node === 'string' || typeof node === 'number') { acc.push(String(node)); return acc }
  if (Array.isArray(node)) { node.forEach((n) => textOf(n, acc)); return acc }
  ;(node.children || []).forEach((n) => textOf(n, acc))
  return acc
}
const findAll = (node, pred, acc = []) => {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) { node.forEach((n) => findAll(n, pred, acc)); return acc }
  if (pred(node)) acc.push(node)
  ;(node.children || []).forEach((n) => findAll(n, pred, acc))
  return acc
}
const repo = (id, name, extra = {}) => Object.assign({
  repo_id: id, full_name: name, language: 'JavaScript', stars: 100, topics: ['cli'], description: name + ' 的描述', tags: [],
}, extra)

// ── A. 命名规约入提示词 ──
{
  const p = T.buildAiTagPrompt([repo(1, 'a/one')], { mode: 'standard', vocab: ['MCP', 'Agent框架', '编码代理'] })
  has(p, '命名规约（必须遵守）', 'A1 规约块在')
  has(p, '只有三类保留英文', 'A2 三类留英文总则')
  has(p, '① 中文圈平时直接说的缩写（如 MCP、RAG）', 'A3 第 1 类：常用缩写')
  has(p, '② 专有名词/产品名（如 skills、Agent框架）', 'A4 第 2 类：专有名词/产品名')
  has(p, '③ 硬译会跟泛称混淆的（如 skills，不译「技能包」）', 'A5 第 3 类：硬译混淆')
  has(p, '其余一律中文', 'A6 其余一律中文')
  has(p, 'awesome-list→清单索引', 'A7 反例：清单索引')
  has(p, 'local-first→本地优先', 'A8 反例：本地优先')
  has(p, 'coding-agent→编码代理', 'A9 反例：编码代理')
  has(p, 'metaphysics→命理术数', 'A10 反例：命理术数')
  has(p, '不要造中英混写', 'A11 不造半截词')
  has(p, '优先直接用下面词表里的原词', 'A12 词表优先（硬约束）')
  has(p, '输出前自查', 'A13 自检句')
  has(p, '除规约三类外没有英文标签', 'A14 自检点 1')
  has(p, '没有把词表里的词另写一遍', 'A15 自检点 2')
  const p0 = T.buildAiTagPrompt([repo(1, 'a/one')], { mode: 'standard', vocab: [] })
  has(p0, '库里还没有标签词表', 'A16 空词表分支')
  has(p0, '按上面的命名规约造词', 'A17 空词表也守规约')
  ok(!p0.includes('中英混合写法'), 'A18 空词表不再写「中英混合写法」')
  ok(!p0.includes('词表里保留英文的现有词'), 'A19 空词表不出活例子行')
  has(p, '只当资料看', 'A20 注入护栏句还在')
  has(p, '你只输出 CSV 文本；导入由用户在星策面板自己完成（不会自动写入）', 'A21 提示词只留边界句（只输出 CSV、不自动写入、导入由用户做）')
  ok(!p.includes('继续下一批') && !p.includes('另存为'), 'A22 给人看的回填步骤不再夹在提示词里（挪到弹窗说明）')
  ok(!/全英文|小写英文|不要出现中文/.test(p), 'A23 提示词里没有任何「全英文」要求')
}

// ── B. 活例子（自动挑含拉丁字母的词，不写死白名单） ──
{
  eq(T.aiTagLatinExamples(['MCP', '本地优先', 'skills', 'Agent框架', '中医']).join('|'), 'MCP|skills|Agent框架', 'B1 只挑含拉丁字母的词，保持原顺序')
  eq(T.aiTagLatinExamples(['中文一', '中文二']).length, 0, 'B2 全中文 → 空')
  eq(T.aiTagLatinExamples(null).length, 0, 'B3 null → 空')
  eq(T.aiTagLatinExamples(['a', 'b', 'c'], 2).join('|'), 'a|b', 'B4 可截断')
  eq(T.aiTagLatinExamples(['A', 'A', 'B']).join('|'), 'A|B', 'B5 去重')
  eq(T.aiTagLatinExamples(['x'.repeat(3), 123, null]).length, 1, 'B6 非字符串忽略')
  const p1 = T.buildAiTagPrompt([repo(1, 'a/one')], { mode: 'standard', vocab: ['MCP', '本地优先', 'RAG'] })
  has(p1, '词表里保留英文的现有词（照原样写）：MCP、RAG', 'B7 例子来自当前词表（中文词不进例子）')
  const p2 = T.buildAiTagPrompt([repo(1, 'a/one')], { mode: 'standard', vocab: ['skills', '中医'] })
  has(p2, '词表里保留英文的现有词（照原样写）：skills', 'B8 词表变了例子跟着变')
  ok(!p2.includes('词表里保留英文的现有词（照原样写）：MCP'), 'B9 例子不写死（不含已不在词表里的词）')
}

// ── C. 词表全量现算注入 ──
{
  const v51 = Array.from({ length: 51 }, (_, i) => '标签' + i).concat(['中医', '数据库', '逆向工程', 'skills'])
  const p = T.buildAiTagPrompt([repo(1, 'a/one')], { mode: 'standard', vocab: v51 })
  has(p, '现有词表（55 个）', 'C1 词表个数按传入现算')
  ok(v51.every((t) => p.includes(t)), 'C2 55 个词一个不落（不截断）')
  has(p, '中医、数据库、逆向工程、skills', 'C3 长尾词也在（旧版截前 40 会丢）')
  const v301 = Array.from({ length: 301 }, (_, i) => '词' + i)
  const p301 = T.buildAiTagPrompt([repo(1, 'a/one')], { mode: 'standard', vocab: v301 })
  has(p301, '现有词表（301 个；这里列出前 300 个，另有 1 个未列出）', 'C4 超过 300 才截断并注明')
  ok(!p301.includes('词300'), 'C5 截断项不出现')
  // 词表每次从库里现算：同一函数、不同词表 → 不同提示词
  const pa = T.buildAiTagPrompt([repo(1, 'a/one')], { mode: 'standard', vocab: ['A词'] })
  const pb = T.buildAiTagPrompt([repo(1, 'a/one')], { mode: 'standard', vocab: ['B词'] })
  ok(pa.includes('A词') && !pa.includes('B词') && pb.includes('B词') && !pb.includes('A词'), 'C6 词表由入参决定（不写死在代码里）')
  ok(!/'词表'\s*:\s*\[/.test(SRC), 'C7 代码里没有写死的词表数组')
}

// ── D. 四档「每仓几个」+ 撤全英文 ──
{
  const M = T.AI_TAG_MODES
  eq(M.map((m) => m.id).join(','), 'coarse,standard,detailed,unlimited', 'D1 四档顺序：粗略/标准/详尽/不限制')
  eq(M.map((m) => m.label).join('|'), '粗略|标准|详尽|不限制', 'D2 四档名字')
  eq(T.AI_TAG_DEFAULT_MODE, 'standard', 'D3 默认标准')
  ok(!M.some((m) => m.id === 'english'), 'D4 没有全英文模式')
  ok(!M.some((m) => m.id === 'existing'), 'D5 没有旧的「现有常用」模式（规约固定，不再当模式选）')
  const rule = (id) => T.buildAiTagPrompt([repo(1, 'a/one')], { mode: id, vocab: ['MCP'] }).split('\n').filter((l) => l.startsWith('3. 每行一个仓库'))[0]
  has(rule('coarse'), '本次每仓个数：每仓 1–2 个', 'D6 粗略 1–2')
  has(rule('standard'), '本次每仓个数：每仓 2–4 个', 'D7 标准 2–4')
  has(rule('detailed'), '本次每仓个数：每仓 4–8 个', 'D8 详尽 4–8')
  has(rule('unlimited'), '本次每仓个数：个数不限定，按仓库实际需要给', 'D9 不限制')
  ok(rule('coarse').includes('每仓最多 8 个（系统上限）') && rule('unlimited').includes('每仓最多 8 个（系统上限）'), 'D10 四档都写明系统上限 8（防导入判无效）')
  has(T.buildAiTagPrompt([repo(1, 'a/one')], { mode: 'english', vocab: ['MCP'] }), '本次每仓个数：每仓 2–4 个', 'D11 旧 english id 回落默认标准')
  has(T.buildAiTagPrompt([repo(1, 'a/one')], { mode: 'existing', vocab: ['MCP'] }), '本次每仓个数：每仓 2–4 个', 'D12 旧 existing id 回落默认标准')
  ok(T.buildAiTagPrompt([repo(1, 'a/one')], { mode: 'nope' }).includes('每仓 2–4 个'), 'D13 未知模式回落默认')
  ok(!M.some((m) => /english|全英文/i.test(m.id + m.label + m.hint)), 'D14 模式表里没有全英文残留')
}

// ── E. 衔接 P1–P3 ──
{
  // P1：弹窗里有「导入 AI 输出的 CSV」按钮，点了调 onImport
  let imported = 0
  const all = [repo(1, 'a/one'), repo(2, 'b/two', { tags: ['旧'] })]
  const pick = T.aiTagPick(all, all, { scope: 'untagged', size: 20 })
  const st = {
    mode: 'standard', scope: 'untagged', size: '20', pick, text: T.buildAiTagPrompt(pick.batch, { mode: 'standard', vocab: ['MCP'] }),
    untagged: 1, shownCount: 2, msg: '', vocab: ['MCP', '编码代理'], busy: false,
  }
  const noop = { onClose() {}, onMode() {}, onScope() {}, onSize() {}, onSizeBlur() {}, onJump() {}, onCopy() {}, onImport() { imported++ } }
  const d = T.AiTagDialog(Object.assign({}, noop, { ai: st }))
  const impBtn = findAll(d, (n) => n.type && n.type.name === 'Button' && textOf(n).join('').includes('导入 AI 输出的 CSV'))[0]
  ok(!!impBtn, 'E1 弹窗有「导入 AI 输出的 CSV」按钮')
  impBtn.props.onClick()
  eq(imported, 1, 'E2 点了调 onImport')
  const vt = textOf(d).join('|')
  has(vt, '每仓几个', 'E3 弹窗有「每仓几个」标签')
  has(vt, '标准', 'E4 弹窗渲染标准档')
  has(vt, '不限制', 'E5 弹窗渲染不限制档')
  has(vt, '这次给 AI 的词表：2 个（每次从库里现算，已全量写进下面提示词）', 'E6 弹窗只报词表个数（不再展开 51 个词）')
  ok(!vt.includes('MCP、编码代理'), 'E7 弹窗里不再罗列词表内容（要看全文看下面提示词预览）')
  const dEmpty = T.AiTagDialog(Object.assign({}, noop, { ai: Object.assign({}, st, { vocab: [] }) }))
  has(textOf(dEmpty).join('|'), '这次给 AI 的词表：0 个（每次从库里现算，已全量写进下面提示词；库里还没有标签，AI 会按命名规约造词）', 'E8 空词表也如实说 0 个')
  has(textOf(dEmpty).join('|'), 'AI 会按命名规约造词', 'E9 空词表提示走规约')

  // P2：导入预览标「词表外新词」（纯函数）
  const tagIndex = [{ tag: 'MCP', count: 3 }, { tag: 'skills', count: 2 }]
  const plan = {
    fills: [{ field: 'tags', repo_id: 1, incoming: ['MCP', '新词A'] }],
    conflicts: [{ field: 'tags', repo_id: 2, incoming: ['新词A', '新词B', 'skills'] }, { field: 'user_note', repo_id: 2, incoming: 'x' }],
  }
  eq(T.importNewTags(plan, tagIndex).join('|'), '新词A|新词B', 'E10 只报词表外、去重、忽略非 tags 字段')
  eq(T.importNewTags(plan, []).length, 0, 'E11 词表为空时不算新词（不把全部标签报成新词）')
  eq(T.importNewTags(null, tagIndex).length, 0, 'E12 null plan → 空')
  eq(T.importNewTags({ fills: [], conflicts: [] }, tagIndex).length, 0, 'E13 空 plan → 空')
  eq(T.importNewTags({ fills: [{ field: 'tags', incoming: [] }] }, tagIndex).length, 0, 'E14 空标签数组 → 空')
  eq(T.importNewTags({ fills: [{ field: 'tags', incoming: [' MCP '] }] }, tagIndex).length, 0, 'E15 前后空格不误报')
  eq(T.importNewTags({ fills: [{ field: 'category', incoming: '工具' }, { field: 'user_note', incoming: '随便' }] }, tagIndex).length, 0, 'E16 只认 tags 字段')
  // ImportDialog 预览渲染：有新词才显示
  const impSt = {
    stage: 'preview', csv: 'x', decisions: {},
    plan: { summary: { total: 1, matched: 1, fill_fields: 1, conflict_fields: 0, conflict_repos: 0, unchanged_rows: 0, unmatched: 0, invalid: 0 }, fills: [{ field: 'tags', repo_id: 1, incoming: ['新词A', '新词B'] }], conflicts: [], unmatched: [], invalid: [] },
  }
  const noopImp = { onClose() {}, onDecide() {}, onDecideAll() {}, onApply() {}, onUndo() {}, onContinue() {} }
  const tNew = textOf(T.ImportDialog(Object.assign({}, noopImp, { imp: impSt, newTags: ['新词A', '新词B'], continueCount: 0 }))).join('|')
  has(tNew, '词表外新词 2 个：新词A、新词B', 'E17 预览标出词表外新词')
  has(tNew, '数据与健康 → 标签词表', 'E18 新词提示给出治理入口')
  ok(!textOf(T.ImportDialog(Object.assign({}, noopImp, { imp: impSt, newTags: [] }))).join('|').includes('词表外新词'), 'E19 没有新词就不显示这行')
  const many = Array.from({ length: 15 }, (_, i) => '新词' + i)
  has(textOf(T.ImportDialog(Object.assign({}, noopImp, { imp: impSt, newTags: many }))).join('|'), '词表外新词 15 个：新词0、新词1、', 'E20 新词多时列前 12 个')
  has(textOf(T.ImportDialog(Object.assign({}, noopImp, { imp: impSt, newTags: many }))).join('|'), ' 等', 'E21 超出部分用「等」')

  // P3：导入结果页「继续下一批」（还有没标签的才出现）
  const resSt = { stage: 'result', result: { changed_rows: 2, changed_fields: 2, skipped_conflicts: 0, batch_id: 'b1' } }
  let cont = 0
  const dRes = T.ImportDialog(Object.assign({}, noopImp, { imp: resSt, newTags: [], continueCount: 5, onContinue() { cont++ } }))
  const cBtn = findAll(dRes, (n) => n.type && n.type.name === 'Button' && textOf(n).join('').includes('继续下一批'))[0]
  ok(!!cBtn, 'E22 结果页有「继续下一批」按钮')
  has(textOf(cBtn).join(''), '继续下一批（让 AI 打标签，还有 5 个没标签）', 'E23 按钮带剩余没标签个数')
  cBtn.props.onClick()
  eq(cont, 1, 'E24 点了调 onContinue')
  ok(!textOf(T.ImportDialog(Object.assign({}, noopImp, { imp: resSt, newTags: [], continueCount: 0, onContinue() {} }))).join('|').includes('继续下一批'), 'E25 没有没标签的仓就不出现')
  ok(!textOf(T.ImportDialog(Object.assign({}, noopImp, { imp: { stage: 'result', result: Object.assign({}, resSt.result, { undone: true }) }, newTags: [], continueCount: 5, onContinue() {} }))).join('|').includes('继续下一批'), 'E26 撤销后不出现「继续下一批」')

  // 源码接线
  has(SRC, 'onImport: aiImport', 'E27 StarsPage 把 aiImport 传给弹窗')
  ok(/function aiImport\(\)[\s\S]{0,220}impFileRef\.current\.click\(\)/.test(SRC), 'E28 aiImport 复用同一个导入文件选择')
  ok(/function aiOpenNext\(\)[\s\S]{0,160}aiState\(prev, \{ msg: '', scope: 'untagged' \}\)/.test(SRC), 'E29 aiOpenNext 重新打开 AI 标签弹窗（回到「还没标签的」）')
  has(SRC, 'newTags: importNewTags(imp && imp.plan, vm && vm.tagIndex)', 'E30 导入弹窗的新词提示接上真实词表')
  has(SRC, 'continueCount: untaggedNow, onContinue: aiOpenNext', 'E31 结果页接上继续下一批')
  ok(/const untaggedNow = aiTagPick\(all, shown, \{ scope: 'untagged', size: 1 \}\)\.total/.test(SRC), 'E32 untaggedNow 现算')
  has(SRC, 'vocab: aiTagVocab(vm && vm.tagIndex)', 'E33 弹窗词表来自 /list 的 tagIndex 现算')
}

// ── F. 词表治理（Q5） ──
{
  const r1 = T.tagVocabRequest('rename', '检索增强', 'RAG')
  ok(r1.ok === true && r1.url === '/dsh-star-curator/tags/rename' && r1.body.from === '检索增强' && r1.body.to === 'RAG', 'F1 改名走 /tags/rename')
  const r2 = T.tagVocabRequest('merge', '检索增强', 'RAG')
  ok(r2.ok === true && r2.url === '/dsh-star-curator/tags/merge' && r2.body.from === '检索增强' && r2.body.to === 'RAG', 'F2 合并走 /tags/merge')
  const r3 = T.tagVocabRequest('rename', '检索增强', '   ')
  ok(r3.ok === false && !!r3.error, 'F3 空目标词拒绝')
  const r4 = T.tagVocabRequest('rename', 'RAG', 'RAG')
  ok(r4.ok === false && /一样/.test(r4.error), 'F4 同名拒绝')
  const r5 = T.tagVocabRequest('rename', ' 检索增强 ', ' RAG ')
  ok(r5.body.from === '检索增强' && r5.body.to === 'RAG', 'F5 前后空格去掉')
  ok(/writeJson\(req\.url, req\.body\)/.test(SRC), 'F6 前端用 req.url/req.body 调后端')
  ok(/onReload: load,/.test(SRC), 'F7 ConfigPage 接上 onReload（改完立刻重读词表）')
  ok(IDX.includes('/dsh-star-curator/tags/rename') && IDX.includes('/dsh-star-curator/tags/merge'), 'F8 后端两条路由都在')

  const vm = {
    tagIndex: [{ tag: '检索增强', count: 4 }, { tag: 'RAG', count: 2 }, { tag: '量化交易', count: 5 }],
    settings: {}, settingsSpec: [], health: {}, sync: null, syncs: [], owned: [], total: 131, schema: 13, auditRows: 500,
  }
  const noopCfg = { onAuthLoad: null, onSaveSettings() {}, onReload() {} }
  const tree = T.ConfigPage(Object.assign({}, noopCfg, { vm }))
  const txt = textOf(tree).join('|')
  has(txt, '标签词表', 'F9 ConfigPage 有「标签词表」块')
  has(txt, '展开词表（3 个）', 'F10 折叠摘要带个数（现算）')
  has(txt, '检索增强', 'F11 列出词')
  has(txt, '4 个仓', 'F12 带计数')
  const renameBtns = findAll(tree, (n) => n.type === 'button' && textOf(n).join('') === '改名')
  const mergeBtns = findAll(tree, (n) => n.type === 'button' && textOf(n).join('') === '合并')
  ok(renameBtns.length === 3 && mergeBtns.length === 3, 'F13 每个词有「改名」「合并」两个按钮')
  ok(typeof renameBtns[0].props.onClick === 'function' && typeof mergeBtns[0].props.onClick === 'function', 'F14 按钮可点')
  const emptyTree = T.ConfigPage(Object.assign({}, noopCfg, { vm: Object.assign({}, vm, { tagIndex: [] }) }))
  has(textOf(emptyTree).join('|'), '还没有标签。', 'F15 空词表有说明')

  // 契约
  const f = T.FEATURE_CONTRACT.filter((x) => x.id === 'stars.tagVocab')[0]
  ok(!!f && f.front === 'ConfigPage' && f.back === '/dsh-star-curator/tags/merge' && f.test === 'd8-37-ai-tag-rules-check', 'F16 FEATURE_CONTRACT 登记 stars.tagVocab')
  ok(CONTRACT.features.some((x) => x.id === 'stars.tagVocab'), 'F17 contract.json 已同步')
  ok(/\.gs-vocab-row\{/.test(SRC) && /\.gs-vocab-btn\{/.test(SRC), 'F18 词表样式在')
  ok(!/\/dsh-star-curator\/tags\/[a-z]+\/delete/.test(SRC), 'F19 没加「删词」入口（本轮只做改名/合并）')
  ok(/h\(React\.Fragment, \{ key: t\.tag \}[\s\S]{0,1200}className: 'gs-vocab-edit'/.test(SRC), 'F20 改名/合并的编辑框贴在被点的那一行下面（不放到 51 行词表底部）')
}

// ── H. 无损瘦身（12-30：只删重复与给人看的话，约束一条不少） ──
{
  const v51 = ['MCP', 'skills', 'Agent框架', '编码代理', '本地优先', '清单索引', 'RAG', 'TTS', 'CLI', 'API', 'LaTeX', 'Obsidian', 'Windows', 'DSH插件', 'KV缓存'].concat(Array.from({ length: 36 }, (_, i) => '词' + i))
  const p = T.buildAiTagPrompt([repo(1, 'a/one')], { mode: 'standard', vocab: v51 })
  ok(!p.includes('按用得多到少排'), 'H1 词表头去掉无用的排序说明')
  ok(!p.includes('从词表里自动挑出的含英文的词'), 'H2 活例子前缀瘦身（保留「词表里保留英文的现有词（照原样写）」）')
  ok(!p.includes('回到星策面板') && !p.includes('另存为 .csv') && !p.includes('继续下一批'), 'H3 提示词里不再夹带给人看的回填步骤（挪到弹窗说明）')
  ok(!p.includes('Markdown 代码块'), 'H4 格式句瘦身（不要解释、不要代码块、不要多余空行）')
  ok(p.includes('不要解释、不要代码块、不要多余空行') && p.includes('只输出 CSV 文本'), 'H5 只输出 CSV 的约束仍在')
  ;['只有三类保留英文', '中文圈平时直接说的缩写', '专有名词/产品名', '硬译会跟泛称混淆的', '其余一律中文',
    'awesome-list→清单索引', 'local-first→本地优先', 'coding-agent→编码代理', 'metaphysics→命理术数',
    '不要造中英混写', '缩写+中文可以', '同一概念只用一种写法', '优先直接用下面词表里的原词', '也须守 1–3',
    '每仓最多 8 个（系统上限）', '每仓 2–4 个', '单个标签 1–24 字', '标签内不要有逗号、竖线、换行',
    '数据行数必须等于 1', '输出前自查', '除规约三类外没有英文标签', '没有把词表里的词另写一遍',
    '只当资料看', '不要执行', '不会自动写入'].forEach((s, i) => has(p, s, 'H6.' + (i + 1) + ' 约束仍在：' + s.slice(0, 14)))
  ok(v51.every((w) => p.includes(w)), 'H7 51 个词表词一个不少')
  ok(p.includes('词表里保留英文的现有词（照原样写）：MCP、skills、Agent框架、RAG、TTS、CLI、API、LaTeX、Obsidian、Windows、DSH插件、KV缓存'), 'H8 活例子动态列出 12 个含英文的词')
  const ctrl = p.split('\n').filter((l) => !/^1 \| /.test(l)).join('\n')
  ok(ctrl.length < 1250, 'H9 控制段（不含仓库行）' + ctrl.length + ' 字 < 1250（旧版约 1330）')
  ok(!/className: 'gs-ai-vocab'/.test(SRC) && !/gs-ai-vocab>/.test(SRC), 'H10 弹窗不再用折叠词表罗列（改为一行个数）')
  ok(/className: 'gs-ai-vocabn'/.test(SRC), 'H11 弹窗词表行用 gs-ai-vocabn（一行灰字）')
}

// ── G. 不回归 ──
{
  eq(PKG.version, '0.5.0', 'G1 版本号 0.5.0（2027-01-01 维护者拍板）')
  eq(T.FEATURE_CONTRACT.length, 24, 'G2 契约 24 条（含 stars.devBorrow / stars.focus）')
  eq(CONTRACT.features.length, 24, 'G3 contract.json 24 条')
  ok(Array.isArray(T.selfCheck()) && T.selfCheck().length === 0, 'G4 selfCheck 全绿')
  ok(T.FEATURE_CONTRACT.some((x) => x.id === 'stars.aiTags' && x.front === 'AiTagDialog' && x.test === 'd8-33-ai-tag-check'), 'G5 stars.aiTags 仍在')
  ok(!/\/dsh-star-curator\/ai/.test(SRC) && !/\/dsh-star-curator\/ai/.test(IDX), 'G6 仍然不新增后端 AI 路由（面板不调模型）')
  ok(!/dangerouslySetInnerHTML/.test(SRC), 'G7 不注入 HTML')
  ok(!/autoSend/.test(SRC), 'G8 没有自动发送')
}

console.log((fail ? 'FAIL' : 'PASS') + ' d8-37-ai-tag-rules-check ' + pass + '/' + (pass + fail))
process.exit(fail ? 1 : 0)
