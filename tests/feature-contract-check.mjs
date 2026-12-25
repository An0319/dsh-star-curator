/**
 * D8-16 兼容钩子红队：功能契约核对。
 * 用途：插件升级（换 vendored workbench kit / 改 schema / 改槽位 / 升 DSH 版本）后先跑这个，
 * 逐条确认既有功能未被静默丢弃——避免维护者在界面上才发现「导出 CSV 突然没了」。
 *   node tests/feature-contract-check.mjs
 */
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { WORKSPACE_SCHEMA, FIXTURE_SCHEMA } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLIENT = readFileSync(join(ROOT, 'client.js'), 'utf8')
const INDEX = readFileSync(join(ROOT, 'lib', 'index.mjs'), 'utf8')

const fails = []
const oks = []
function check(name, cond, detail = '') {
  if (cond) oks.push(name)
  else fails.push(name + (detail ? ' → ' + detail : ''))
}

// 用无 DOM 桩载入 client.js，取真实契约表（而非正则抠文本）
const React = {
  Fragment: 'Fragment',
  createElement(type, props, ...kids) { const p = props || {}; if (kids.length && p.children === undefined) p.children = kids.length === 1 ? kids[0] : kids; return { type, props: p, children: kids } },
  useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
  useRef(v) { return { current: v } },
  useEffect() {}, useId() { return 'u' }, Component: class { constructor(p) { this.props = p || {} } setState() {} },
}
globalThis.window = { __ModuleLoader__: { load(c) { globalThis.__cfg = c } } }
globalThis.document = { createElement: () => ({ setAttribute() {}, appendChild() {} }), head: { appendChild() {} } }
await import(pathToFileURL(join(ROOT, 'client.js')).href)
const mod = globalThis.__cfg.factory((n) => { if (n === 'react') return React; throw new Error('unexpected ' + n) })
const T = mod.__test

// contract.json 必须与代码表一致（随包分发的机器可读契约，外部接手时第一眼就能看到）
let published = null
try { published = JSON.parse(readFileSync(join(ROOT, 'contract.json'), 'utf8')) } catch (e) { published = null }
check('contract.json shipped', !!published, 'run node tests/gen-contract.mjs')
check('contract.json matches code table', !!published && JSON.stringify(published.features) === JSON.stringify(T.FEATURE_CONTRACT), 'stale contract.json — rerun tests/gen-contract.mjs')
check('contract.json records removed features', !!published && Array.isArray(published.removed) && published.removed.length >= 3)

check('contract table exported', Array.isArray(T.FEATURE_CONTRACT), typeof T.FEATURE_CONTRACT)
check('kit version recorded', typeof T.KIT_VERSION === 'string' && T.KIT_VERSION.length > 5, T.KIT_VERSION)

for (const f of T.FEATURE_CONTRACT || []) {
  check(f.id + ': front symbol present', typeof f.front === 'string' && CLIENT.includes(f.front), f.front)
  if (f.back) {
    check(f.id + ': backend route declared', INDEX.includes(f.back), f.back)
    check(f.id + ': front calls route', CLIENT.includes(f.back), f.back)
  }
  check(f.id + ': contract test exists', existsSync(join(HERE, f.test + '.mjs')), f.test)
}

// 已裁决移除的功能不得复活（防止升级时把老代码合并回来）
check('translate feature absent', !INDEX.includes('/dsh-star-curator/translate') && !CLIENT.includes('onTranslate') && !CLIENT.includes('翻译简介') && !CLIENT.includes('lib/translate.mjs'))
check('density toggle absent', !CLIENT.includes('gs-dense'))
check('note fallback absent', !INDEX.includes('pickNote'))

// 包内 schema fixture 不得与工作区正本漂移：安装布局跑测试靠它，过期＝契约在别人机器上失真
if (existsSync(WORKSPACE_SCHEMA)) {
  const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
  check('schema fixture 与正本一致（否则先跑 node tests/sync-schema.mjs）',
    existsSync(FIXTURE_SCHEMA) && sha(WORKSPACE_SCHEMA) === sha(FIXTURE_SCHEMA))
} else {
  check('安装布局：包内 schema fixture 存在', existsSync(FIXTURE_SCHEMA))
}

const total = oks.length + fails.length
console.log('== CONTRACT ' + oks.length + '/' + total + ' ==')
fails.forEach((f) => console.log('  FAIL: ' + f))
if (fails.length) process.exitCode = 1
