/**
 * 从 client.js 的 FEATURE_CONTRACT 生成插件根目录 contract.json（机器可读、随包分发）。
 * 为什么：外部 AI/别人接手时，不看文档也能在包根看到"这个插件有哪些功能、各由谁守"。
 *   node tests/gen-contract.mjs          # 重新生成
 *   node tests/feature-contract-check.mjs# 校验 json 与代码是否一致（不一致即 FAIL）
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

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
const T = globalThis.__cfg.factory((n) => { if (n === 'react') return React; throw new Error('unexpected ' + n) }).__test

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const out = {
  $comment: '由 tests/gen-contract.mjs 从 client.js 的 FEATURE_CONTRACT 生成；改功能先改代码表，再跑 node tests/gen-contract.mjs。',
  name: pkg.name,
  version: pkg.version,
  kitVersion: T.KIT_VERSION,
  rule: '新增/删除功能必须同步 FEATURE_CONTRACT；升级后先跑 npm test（内含 feature-contract-check）。',
  features: T.FEATURE_CONTRACT,
  removed: ['translate（简介翻译，2026-12-23 维护者判不可用）', 'gs-dense 行距密度（2026-12-23 判意义不大）', 'pickNote 说明/备注合并回退（2026-12-23 判必须分离）', 'upload.*（上传体检：面板扫描 / 执行卡，2026-12-30 判定删除——上传归 AI 代理 / GitHub 整条流程，面板体检是重复步骤）'],
}
writeFileSync(join(ROOT, 'contract.json'), JSON.stringify(out, null, 2) + '\n', 'utf8')
console.log('wrote contract.json: ' + out.features.length + ' features, kit ' + out.kitVersion)
