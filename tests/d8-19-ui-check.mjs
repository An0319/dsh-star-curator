/**
 * D8-19-7/4/5 界面定稿验收（星策V2-界面定稿-2026-12-24.md §一/§二/§四）
 * 只做"定稿说的东西都在、不该有的都没有"这类静态核对；交互行为由 lib 层测试保证。
 *   node tests/d8-19-ui-check.mjs [--json]
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
const jsonOut = process.argv.includes('--json')
const store = []
function check(name, cond, detail) { store.push({ name, ok: !!cond, detail: cond ? '' : String(detail || '') }) }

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
const fakeDocument = { createElement: () => ({ setAttribute() {}, appendChild() {}, textContent: '' }), head: { appendChild() {} } }
let cfg = null
globalThis.window = { __ModuleLoader__: { load(c) { cfg = c } } }
globalThis.document = fakeDocument
await import(pathToFileURL(join(HERE, '..', 'client.js')).href)
const mod = cfg.factory((n) => { if (n === 'react') return React; throw new Error('unexpected require ' + n) })
const T = mod.__test

function texts(node, acc = []) {
  if (node == null) return acc
  if (typeof node === 'string' || typeof node === 'number') { acc.push(String(node)); return acc }
  if (Array.isArray(node)) { node.forEach((n) => texts(n, acc)); return acc }
  if (typeof node.type === 'function') { texts(node.type(node.props), acc); return acc }
  if (node.children) node.children.forEach((n) => texts(n, acc))
  return acc
}
function buttons(node, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) { node.forEach((n) => buttons(n, acc)); return acc }
  if (typeof node.type === 'function') { buttons(node.type(node.props), acc); return acc }
  if (node.type === 'button') acc.push(node)
  if (node.children) node.children.forEach((n) => buttons(n, acc))
  return acc
}
function inputs(node, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) { node.forEach((n) => inputs(n, acc)); return acc }
  if (typeof node.type === 'function') { inputs(node.type(node.props), acc); return acc }
  if (node.type === 'input') acc.push(node)
  if (node.children) node.children.forEach((n) => inputs(n, acc))
  return acc
}

// —— 渲染「数据与健康」页
const cfgNode = T.ConfigPage({ vm: { settings: {}, settingsSpec: [], health: {} } })
const cfgText = texts(cfgNode).join('|')
const cfgBtns = buttons(cfgNode)
const cfgInputs = inputs(cfgNode)

check('配置页有「GitHub 登录」区块标题', cfgText.includes('GitHub 登录'), cfgText.slice(0, 200))
check('配置页有「上传体检」区块标题', cfgText.includes('上传体检'))
// 桩里 useEffect 不执行，登录态停在"读取中"——三句文案都在源码里，逐条核对
check('登录态有"读取中"这一档（不留空白）',
  cfgText.includes('读取登录态…'), cfgText.slice(0, 240))
check('未登录态文案在码里（私有仓看不到、体检不联网）',
  SRC.includes('未登录：私有仓看不到，上传体检卡仍可用（不联网）'))
check('令牌输入框存在且是 password', cfgInputs.some((i) => i.props['aria-label'] === 'GitHub 令牌' && i.props.type === 'password'))
check('令牌输入框不自动填充', cfgInputs.some((i) => i.props.autoComplete === 'off'))
check('目录输入框存在', cfgInputs.some((i) => i.props['aria-label'] === '要上传的目录' && i.props.type === 'text'))
check('「保存令牌」按钮存在', cfgBtns.some((b) => texts(b).join('').includes('保存令牌')))
check('「清除令牌」按钮存在', cfgBtns.some((b) => texts(b).join('').includes('清除令牌')))
check('「PAT 该勾什么」折叠入口存在', cfgBtns.some((b) => texts(b).join('').includes('PAT 该勾什么')))
check('「体检」按钮存在', cfgBtns.some((b) => texts(b).join('').includes('体检')))
const auditBtn = cfgBtns.filter((b) => texts(b).join('') === '体检')[0]
check('目录为空时「体检」是禁用的（不会空跑扫描）', !!auditBtn && auditBtn.props.disabled === true, auditBtn && auditBtn.props)
const planBtn = cfgBtns.filter((b) => texts(b).join('') === '生成执行卡')[0]
check('没有体检结果时「生成执行卡」禁用', !!planBtn && planBtn.props.disabled === true)
check('保存令牌在未输入时禁用', !!cfgBtns.filter((b) => texts(b).join('') === '保存令牌')[0]
  && cfgBtns.filter((b) => texts(b).join('') === '保存令牌')[0].props.disabled === true)
check('清除令牌在未配置时禁用', !!cfgBtns.filter((b) => texts(b).join('') === '清除令牌')[0]
  && cfgBtns.filter((b) => texts(b).join('') === '清除令牌')[0].props.disabled === true)

// —— 定稿文案逐条在（含只在特定状态出现的那些）
const MUST = [
  '未登录：私有仓看不到，上传体检卡仍可用（不联网）',
  '已登录 · 来源 ',
  '令牌 ',
  '粘贴 fine-grained PAT（github_pat_ 开头）',
  '只进宿主凭据服务；页面只显示占位编码，不露任何片段',
  'PAT 该勾什么',
  '令牌只进宿主凭据服务，不写本地库、不进日志；这一页只看得到占位编码 {{secret:D8_GH_TOKEN}}。',
  '选一个目录，先看它能不能传',
  '面板只扫描和出命令，push 是你自己敲。',
  '要复制命令块，请照着输入：',
  '禁止传：命令块不提供',
  '复制执行卡',
  '复制命令块',
  '面板不会执行 git 命令；命令块复制到终端后由你自己回车。',
]
for (const m of MUST) check('定稿文案在码里：' + m.slice(0, 18), SRC.includes(m) || cfgText.includes(m))
const AUTHSRC = readFileSync(join(HERE, '..', 'lib', 'gh_auth.mjs'), 'utf8')
check('令牌形态错误的人话在后端手里（前端不重复造一套）',
  AUTHSRC.includes('形态不像 GitHub 令牌：fine-grained PAT 以 github_pat_ 开头，classic 以 ghp_ 开头'))

// —— 反向：页面上不能出现的东西
check('配置页初始渲染里没有 git push', !cfgText.includes('git push'), cfgText)
check('源码里没有"一键上传"类按钮文案', !/一键(上传|推送)/.test(SRC))
check('源码里没有显示完整令牌的开关（reveal/show token）', !/(revealToken|showToken|显示令牌)/.test(SRC))
check('上传体检不经由面板执行 git（无 exec/spawn 调用）', !/child_process|execSync|spawnSync/.test(SRC))

// —— 「我的仓库」页的私有仓提示（§二）
const pubOnly = T.OwnedPage({ vm: { owned: [{ repo_id: 1, full_name: 'a/b', visibility: 'public' }] } })
const pubText = texts(pubOnly).join('|')
check('没有私有仓时给出登录提示', pubText.includes('没有私有仓记录。私有仓要登录'), pubText)
const withPriv = T.OwnedPage({ vm: { owned: [{ repo_id: 2, full_name: 'a/secret', visibility: 'private' }] } })
const privText = texts(withPriv).join('|')
check('有私有仓时不再提示', !privText.includes('没有私有仓记录'), privText)
check('私有仓行仍显示原始 visibility（契约口径）', privText.includes('private'), privText)

// —— 后端路由都在（前端调的东西得有人接）
const SERVER = readFileSync(join(HERE, '..', 'lib', 'index.mjs'), 'utf8')
for (const r of ['/dsh-star-curator/auth', '/dsh-star-curator/auth/set', '/dsh-star-curator/auth/clear',
  '/dsh-star-curator/upload/audit', '/dsh-star-curator/upload/plan', '/dsh-star-curator/owned/fetch',
  '/dsh-star-curator/refresh']) {
  check('宿主路由存在：' + r, SERVER.includes(r))
}

// —— 私有仓抓取入口（D8-19-8 必须能从界面触发，不能只在库里有函数）
const emptyOwned = T.OwnedPage({ vm: { owned: [] } })
check('空态提示指向页头右上角的抓取按钮',
  texts(emptyOwned).join('|').includes('点右上角「抓取自有仓」'), texts(emptyOwned).join('|'))
const fetchBtn = T.OwnedFetchButton({ busy: false, onClick() {} })
check('「抓取自有仓」按钮存在（空态/有数据都常驻页头，不随列表变化）',
  buttons(fetchBtn).some((b) => texts(b).join('').includes('抓取自有仓')), buttons(fetchBtn).length)
check('抓取中按钮显示「抓取中…」并禁用', (() => {
  const busyBtn = buttons(T.OwnedFetchButton({ busy: true }))[0]
  return texts(busyBtn).join('').includes('抓取中…') && busyBtn.props.disabled === true
})())
const fullOwned = T.OwnedPage({ vm: { owned: [{ repo_id: 9, full_name: 'a/b', visibility: 'public' }] } })
check('有数据时页头按钮仍可点（由 Page 按页签渲染，不在列表里重复一份按钮）',
  SRC.includes("tab === 'owned' ? h(W.OwnedFetchButton") && SRC.includes('onClick: doOwnedFetch')
  && !buttons(fullOwned).some((b) => texts(b).join('').includes('抓取自有仓')))
check('抓取按钮接的是宿主路由（doOwnedFetch → /owned/fetch）',
  SRC.includes('doOwnedFetch') && SRC.includes("post('/dsh-star-curator/owned/fetch')"))

// —— 刷新星标入口（D8-20-1：趋势的地基，必须能一键触发）
const starsPage = T.StarsPage({ vm: { total: 1, groups: [], all: [], pending: [] }, onRefresh: () => Promise.resolve({ summary: '已刷新' }) })
check('收藏页头部有「刷新星标」按钮',
  buttons(starsPage).some((b) => texts(b).join('').includes('刷新星标')))
check('空库时也有「刷新星标」按钮（否则第一颗星永远进不来）',
  buttons(starsPage).some((b) => texts(b).join('').includes('刷新星标')))
check('空库文案不再教人跑 Python 脚本（入口已在页面上）',
  !texts(starsPage).join('').includes('refresh_stars.py'))
check('刷新按钮接的是宿主路由（onRefresh → /refresh）',
  SRC.includes('onRefresh') && SRC.includes("post('/dsh-star-curator/refresh')"))
check('刷新按钮没接上时给可读提示（不静默失败）', SRC.includes('面板未接上'))

const failed = store.filter((x) => !x.ok)
const passed = store.length - failed.length
if (jsonOut) console.log(JSON.stringify({ total: store.length, passed, failed: failed.length, store }, null, 2))
else {
  for (const x of store) console.log((x.ok ? '  ok   ' : '  FAIL ') + x.name + (x.ok ? '' : ' → ' + x.detail))
  console.log('\n== D8-19 界面定稿验收 · ' + passed + '/' + store.length + ' 通过 ==')
  if (failed.length) console.log('失败项：\n' + failed.map((f) => ' - ' + f.name + ' → ' + f.detail).join('\n'))
}
process.exit(failed.length ? 1 : 0)
