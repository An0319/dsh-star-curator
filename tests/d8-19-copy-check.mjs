/**
 * D8-19-9 剪贴板降级：clipboard 成功 → 成功；被拒 → textarea+execCommand；都不行 → 如实 false。
 *   node tests/d8-19-copy-check.mjs
 */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const store = []
function check(name, cond, detail) { store.push({ name, ok: !!cond, detail: cond ? '' : String(detail || '') }) }

const React = {
  Fragment: 'Fragment',
  createElement(type, props, ...kids) { return { type, props: props || {}, children: kids } },
  useState(init) { return [init, () => {}] },
  useRef(v) { return { current: v } },
  useEffect() {},
  useId() { return 'uid' },
  Component: class { constructor(p) { this.props = p || {} } setState() {} },
}

// 可编程的 document / navigator
let execResult = true
let execCalls = 0
let appended = 0
let removed = 0
let lastTextareaValue = null
const fakeBody = {
  appendChild(el) { appended += 1; lastTextareaValue = el.value; return el },
  removeChild() { removed += 1 },
}
const doc = {
  createElement() {
    return { value: '', style: {}, setAttribute() {}, select() {}, setSelectionRange() {} }
  },
  body: fakeBody,
  execCommand(cmd) { execCalls += 1; return cmd === 'copy' ? execResult : false },
}

globalThis.document = doc
globalThis.window = { __ModuleLoader__: { load(c) { globalThis.__cfg = c } } }
await import(pathToFileURL(join(HERE, '..', 'client.js')).href)
const mod = globalThis.__cfg.factory((n) => { if (n === 'react') return React; throw new Error('unexpected ' + n) })
const { copyVia } = mod.__test

function call(text, nav) {
  // Node 24 的 globalThis.navigator 只有 getter，得用 defineProperty 覆盖
  Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true })
  return new Promise((resolve) => {
    copyVia(text, (ok) => resolve(ok))
  })
}

// 1) clipboard 就绪：成功，且不碰 execCommand
execCalls = 0
let r1 = await call('hello', { clipboard: { writeText: () => Promise.resolve() } })
check('clipboard 成功 → 报成功', r1 === true, r1)
check('clipboard 成功时不走 execCommand 兜底', execCalls === 0, execCalls)

// 2) clipboard 被拒 → 兜底成功
execCalls = 0; execResult = true; appended = 0; removed = 0
let r2 = await call('abcdef', { clipboard: { writeText: () => Promise.reject(new Error('denied')) } })
check('clipboard 被拒 → 兜底成功', r2 === true, r2)
check('兜底真的用了 execCommand(copy)', execCalls === 1, execCalls)
check('兜底插入了 textarea 且内容正确', appended === 1 && lastTextareaValue === 'abcdef', { appended, lastTextareaValue })
check('兜底用完把 textarea 摘掉（不脏 DOM）', removed === 1, removed)

// 3) 没有 clipboard 且 execCommand 失败 → 如实 false
execResult = false
let r3 = await call('x', null)
check('没有剪贴板且兜底失败 → 报失败（不假装成功）', r3 === false, r3)

// 4) clipboard 抛同步异常 → 兜底
execCalls = 0; execResult = true
let r4 = await call('y', { clipboard: { writeText: () => { throw new Error('boom') } } })
check('clipboard 同步抛错 → 转兜底并成功', r4 === true && execCalls === 1, { r4, execCalls })

// 5) 页面点了复制必须给反馈（源码级：失败有明说）
const SRC = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
check('成功提示写死在码里', SRC.includes('已复制到剪贴板'))
check('源码里不再有"只调 clipboard 不管结果"的老写法', !/navigator\.clipboard\.writeText\(t\)\s*\}/.test(SRC))
check('上传体检的复制入口已删（12-30）', !SRC.includes('复制执行卡') && !SRC.includes('复制命令块') && !/copyText\(/.test(SRC))
check('页面复制统一走 copyVia（没有第二套写法）', (SRC.match(/copyVia\(/g) || []).length >= 4)

const failed = store.filter((x) => !x.ok)
for (const x of store) console.log((x.ok ? '  ok   ' : '  FAIL ') + x.name + (x.ok ? '' : ' → ' + x.detail))
console.log('\n== D8-19-9 剪贴板降级 · ' + (store.length - failed.length) + '/' + store.length + ' 通过 ==')
process.exit(failed.length ? 1 : 0)
