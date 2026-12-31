/**
 * 一键跑全套（含 holdout）——升级后第一件事：`node tests/run-all.mjs`。
 * 顺序：契约核对（功能是否还在）→ 各功能测试（dev + holdout）。任一 FAIL 退出码 1。
 */
import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SUITES = [
  ['feature-contract-check', false],
  ['theme-check', false],
  ['contrast-check', false],
  ['layout-check', false],
  ['slots-check', true],
  ['page-check', true],
  ['v11-check', true],
  ['v11-route-check', true],
  ['radar-check', true],
  ['d8-14-write-check', true],
  ['d8-15-tags-check', true],
  ['model-check', true],
  ['suggest-check', true],
  ['http-route-check', true],
  ['list-ext-check', true],
  ['settings-check', true],
  ['d8-19-dialectic-check', false],
  ['d8-19-pending-check', false],
  ['d8-19-public-audit-check', true],
  ['d8-19-auth-check', false],
  ['d8-19-owned-fetch-check', false],
  ['d8-19-ui-check', false],
  ['d8-20-refresh-check', true],
  ['d8-20-intent-check', true],
  ['d8-20-settle-check', true],
  ['d8-21-device-check', true],
  ['d8-22-refresh-check', false],
  ['d8-22-revoke-check', false],
  ['d8-22-seal-check', false],
  ['d8-22-sync-check', true],
  ['d8-22-secret-scan-check', false],
  ['d8-22-boot-check', false],
  ['d8-22-private-scope-check', false],
  ['d8-22-vault-ui-check', false],
  ['d8-23-display-check', false],
  ['d8-24-policy-backup-check', false],
  ['d8-25-d3-check', false],
  ['d8-26-restart-auth-check', false],
  ['d8-27-redteam-check', false],
  ['d8-28-fix-check', false],
  ['d8-29-v0421-redteam-check', false],
  ['d8-30-growth-check', false],
  ['d8-31-import-check', false],
  ['d8-32-verdict-check', false],
  ['d8-33-ai-tag-check', false],
  ['d8-34-ui-feedback-check', false],
  ['d8-35-topbar-suggest-owned-check', false],
  ['d8-36-ui-polish-check', false],
  ['d8-37-ai-tag-rules-check', false],
  ['d8-38-suggest-ui-check', false],
  // v0.4.22 方案/20：开发借鉴提醒（核心纯函数 / 宿主钩子 / 开关与界面）
  ['d8-39-borrow-core-check', false],
  ['d8-40-borrow-hook-check', true],
  ['d8-41-borrow-ui-check', true],
  // v14（12-31）：新增项目 / 未添加标签 / 重点关注 + 勾选让 AI 打标签（内容二选一 + 备注模板）+ 备注换行
  ['d8-42-focus-views-check', false],
  // 0.5.0 前代码层红队（请求体/设置/标签/撤销/CSV 公式注入/前端静态面）＋ 开发借鉴提醒技术深入（两段式查询/注入对抗）
  ['d8-43-redteam-v14-check', false],
  ['d8-44-borrow-v2-check', false],
  ['d8-19-copy-check', false],
]

let bad = 0
const skipped = []
let ran = 0
for (const [name, hasHoldout] of SUITES) {
  for (const args of hasHoldout ? [[], ['--holdout']] : [[]]) {
    const r = spawnSync(process.execPath, [join(HERE, name + '.mjs'), ...args], { encoding: 'utf8' })
    if (r.error && r.error.code === 'EPERM') {
      console.log('SKIP ' + name + ' :: 本环境禁止派生子进程（EPERM），改用 bash 逐条跑')
      skipped.push(name)
      continue
    }
    const line = (r.stdout || '').trim().split('\n').filter(Boolean).pop() || '(no output)'
    const ok = r.status === 0
    ran += 1
    if (!ok) bad += 1
    // SKIPPED 不算绿：本机缺官方 token 源时对比度实测会自跳，必须让人看见而不是混进 PASS
    const isSkip = ok && /SKIPPED/i.test(line)
    if (isSkip) skipped.push(name)
    console.log((ok ? (isSkip ? 'SKIP ' : 'PASS ') : 'FAIL ') + name + (args.length ? ' --holdout' : '') + ' :: ' + line)
    if (!ok) console.log((r.stdout || '') + (r.stderr || ''))
  }
}
if (skipped.length) console.log('注意：以下套件自跳（未真正核对）：' + [...new Set(skipped)].join(', '))
if (!ran) {
  console.log('SUITE NOT RUN（全部自跳：本环境禁止派生子进程，请用 bash 逐条 node tests/<name>.mjs）')
} else {
  console.log(bad ? 'SUITE FAILED (' + bad + ')' : 'SUITE ALL GREEN' + (skipped.length ? ' (' + new Set(skipped).size + ' 项自跳)' : ''))
}
if (bad) process.exitCode = 1
