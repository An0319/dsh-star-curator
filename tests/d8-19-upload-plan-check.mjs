/**
 * D8-19-5 上传执行卡测试（元信息预览 / 命令块 / 确认串 / 回读校验）
 * 判据：卡可直接复制执行；blocked 时不给可执行的 push 步骤；确认串必须回敲。
 *   node tests/d8-19-upload-plan-check.mjs [--holdout]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { auditDir } from '../lib/upload_audit.mjs'
import { buildPlan, renderPlanCard, slugFromDirName, recognizeLicense, deriveDescription } from '../lib/upload_plan.mjs'

const HO = process.argv.includes('--holdout')
const store = []
function check(name, cond, detail) {
  store.push({ name, ok: !!cond, detail: cond ? '' : String(detail) })
  console.log((cond ? 'PASS ' : 'FAIL ') + name)
}
function mk(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), 'd8195-' + tag + '-')) }
function put(root, rel, c) {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, c)
}
function rm(d) { try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ } }
const GI = 'node_modules/\n.env\n*.log\n__pycache__/\n'
const MIT = 'Permission is hereby granted, free of charge, to any person obtaining a copy\n'

function devTest() {
  // 1) 仓名合法化
  check('slug: spaces and caps', slugFromDirName('My Cool Repo') === 'my-cool-repo', slugFromDirName('My Cool Repo'))
  check('slug: illegal chars collapsed', slugFromDirName('a@@b##c') === 'a-b-c', slugFromDirName('a@@b##c'))
  check('slug: keeps dot dash underscore', slugFromDirName('dsh-github_stars.v2') === 'dsh-github_stars.v2', slugFromDirName('dsh-github_stars.v2'))
  check('slug: empty -> repo', slugFromDirName('   ') === 'repo', slugFromDirName('   '))
  check('slug: length cap 100', slugFromDirName('x'.repeat(200)).length === 100)

  // 2) 许可证识别
  {
    const d = mk('lic')
    put(d, 'LICENSE', MIT)
    const lic = recognizeLicense(d)
    check('license: MIT recognized', lic.id === 'MIT' && lic.from === 'LICENSE', lic)
    rm(d)
    const d2 = mk('lic2')
    put(d2, 'package.json', JSON.stringify({ license: 'Apache-2.0' }))
    check('license: from package.json', recognizeLicense(d2).id === 'Apache-2.0', recognizeLicense(d2))
    rm(d2)
    const d3 = mk('lic3')
    put(d3, 'a.txt', 'x')
    check('license: none is honest', /没有/.test(recognizeLicense(d3).label), recognizeLicense(d3))
    rm(d3)
  }

  // 3) 描述推导
  {
    const d = mk('desc')
    put(d, 'README.md', '# 标题\n\n[![badge](x)](y)\n\n这是一个给维护者用的本地工作台，只读本地库。\n\n第二段不该被取。\n')
    const r = deriveDescription(d, 'x')
    check('desc: first paragraph from README', r.text === '这是一个给维护者用的本地工作台，只读本地库。' && r.from === 'README.md', r)
    rm(d)
    const d2 = mk('desc2')
    put(d2, 'package.json', JSON.stringify({ description: '来自 pkg' }))
    check('desc: falls back to package.json', deriveDescription(d2, 'x').text === '来自 pkg', deriveDescription(d2, 'x'))
    rm(d2)
    const d3 = mk('desc3')
    check('desc: placeholder when nothing', /待维护者手写/.test(deriveDescription(d3, 'x').text), deriveDescription(d3, 'x'))
    rm(d3)
  }

  // 4) blocked：不给命令块
  {
    const d = mk('blk')
    put(d, '.gitignore', GI)
    put(d, '.env', 'A=' + '1'.repeat(20) + '\n')
    const audit = auditDir(d)
    const plan = buildPlan({ root: d, audit, user: 'An0319' })
    check('blocked: no commands', plan.blocked === true && plan.commands.length === 0, plan.commands)
    check('blocked: tells what to do first', plan.nextWhenBlocked.length >= 1, plan.nextWhenBlocked)
    check('blocked: card has no push line', !renderPlanCard(plan).includes('git push'), renderPlanCard(plan).slice(0, 200))
    rm(d)
  }

  // 5) ok：完整命令块 + 确认串 + 回读
  {
    const d = mk('ok')
    put(d, '.gitignore', GI)
    put(d, 'README.md', '# demo\n\n一个演示用的仓。\n')
    put(d, 'LICENSE', MIT)
    put(d, 'src/a.js', 'export const a = 1\n')
    const audit = auditDir(d)
    const plan = buildPlan({ root: d, audit, user: 'An0319' })
    check('ok: conclusion passes through', plan.conclusion === 'ok', plan.conclusion)
    check('ok: five git steps', plan.commands.length === 5 && plan.commands[0] === 'git init -b main' && plan.commands[4] === 'git push -u origin main', plan.commands)
    check('ok: default private', plan.meta.visibility === 'private', plan.meta.visibility)
    check('ok: confirm string format', plan.confirm === 'CREATE An0319/' + plan.meta.name + ' private', plan.confirm)
    check('ok: verify uses gh api + jq', plan.verify.every((v) => v.startsWith('gh api')) && plan.verify[0].includes('--jq'), plan.verify)
    check('ok: verify rule mentions local file count', plan.verifyRule.some((r) => r.includes(String(audit.files))), plan.verifyRule)
    const card = renderPlanCard(plan)
    check('ok: card shows meta block', card.includes('建仓元信息预览') && card.includes('可见性') && card.includes('许可证'), card.slice(0, 120))
    check('ok: card shows confirm + verify', card.includes('确认串') && card.includes('push 之后的回读校验'), card)
    check('ok: card says push is manual', card.includes('push 这一步永远是你亲手'), card)
    rm(d)
  }

  // 6) 卡面绝不含自动执行：源码里不许出现 child_process / execSync
  {
    const src = fs.readFileSync(new URL('../lib/upload_plan.mjs', import.meta.url), 'utf8')
    check('plan module never shells out', !/child_process|execSync|spawnSync/.test(src))
    const cliUrl = new URL('../tools/upload-prep.mjs', import.meta.url)
    if (fs.existsSync(cliUrl)) {
      const cli = fs.readFileSync(cliUrl, 'utf8')
      check('cli never shells out', !/child_process|execSync|spawnSync/.test(cli))
    } else {
      console.log('SKIP cli never shells out（tools/upload-prep.mjs 不在本仓）')
    }
  }
}

function hoTest() {
  // 描述截断到 200
  {
    const d = mk('hodesc')
    put(d, 'README.md', '# t\n\n' + '很长的描述'.repeat(60) + '\n')
    const plan = buildPlan({ root: d, audit: auditDir(d), user: 'u' })
    check('holdout: description capped 200', plan.meta.description.length <= 200, plan.meta.description.length)
    rm(d)
  }
  // overrides 生效（名字/描述/许可证）
  {
    const d = mk('hoov')
    put(d, '.gitignore', GI)
    const audit = auditDir(d)
    const plan = buildPlan({ root: d, audit, user: 'An0319', overrides: { name: 'custom-name', description: '手写的描述', license: 'MIT' } })
    check('holdout: overrides win', plan.meta.name === 'custom-name' && plan.meta.description === '手写的描述' && plan.meta.license === 'MIT', plan.meta)
    check('holdout: override description tagged', plan.meta.description_from === '手动填', plan.meta.description_from)
    rm(d)
  }
  // public + needs_work 提醒
  {
    const d = mk('hopub')
    put(d, 'a.txt', 'host=10.0.0.7\n')
    const audit = auditDir(d)
    const plan = buildPlan({ root: d, audit, user: 'u', visibility: 'public' })
    check('holdout: public warning present', plan.warnings.some((w) => w.includes('公开')), plan.warnings)
    check('holdout: confirm says public', plan.confirm.endsWith(' public'), plan.confirm)
    check('holdout: private flag not true in verify rule', plan.verifyRule[0].includes('false'), plan.verifyRule[0])
    rm(d)
  }
  // 无 README 的提醒
  {
    const d = mk('hnord')
    put(d, '.gitignore', GI)
    put(d, 'a.txt', 'x\n')
    const plan = buildPlan({ root: d, audit: auditDir(d), user: 'u' })
    check('holdout: warns missing README', plan.warnings.some((w) => w.includes('README')), plan.warnings)
    rm(d)
  }
}

;(HO ? hoTest : devTest)()
const ok = store.filter((x) => x.ok).length
console.log(`== ${HO ? 'HOLDOUT' : 'DEV'} ${ok}/${store.length} ==`)
for (const x of store) if (!x.ok) console.log('  FAIL:', x.name, '|', x.detail)
process.exit(ok === store.length ? 0 : 1)
