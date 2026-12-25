/**
 * D8-19-5：9-F 上传执行卡（纯逻辑层，不碰 git、不联网）
 *
 * 一张卡要给出四样东西：
 *   ① 建仓元信息预览：名字 / 描述 / 可见性 / 许可证（都从本地目录推，可手改）
 *   ② 可复制的 git 命令块（维护者亲手粘贴执行；本模块**绝不执行任何 git 命令**）
 *   ③ 确认串（回敲才算确认——不是"点一下"）
 *   ④ push 之后的回读校验口径（同名、同可见性、体积/文件数量级对得上）
 *
 * 硬规矩：体检结论是 blocked 时，命令块整体降级为「先处理」清单，不给可复制的 push 步骤。
 */

import fs from 'node:fs'
import path from 'node:path'

/** GitHub 仓库名的合法化：小写、非字母数字下注变 -、折叠、去首尾 -，上限 100 */
export function slugFromDirName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 100) || 'repo'
}

const LICENSE_SIGNS = [
  { id: 'MIT', label: 'MIT', re: /Permission is hereby granted, free of charge/i },
  { id: 'Apache-2.0', label: 'Apache-2.0', re: /Apache License\s+Version 2\.0/i },
  { id: 'GPL-3.0', label: 'GPL-3.0', re: /GNU GENERAL PUBLIC LICENSE\s+Version 3/i },
  { id: 'BSD-3-Clause', label: 'BSD-3-Clause', re: /Redistribution and use in source and binary forms/i },
  { id: 'MPL-2.0', label: 'MPL-2.0', re: /Mozilla Public License Version 2\.0/i },
]

/** 从 LICENSE/COPYING 文件或 package.json 推许可证；推不出来就诚实说推不出来 */
export function recognizeLicense(root) {
  for (const f of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING']) {
    const p = path.join(root, f)
    if (!fs.existsSync(p)) continue
    const head = fs.readFileSync(p, 'utf8').slice(0, 4000)
    for (const s of LICENSE_SIGNS) {
      if (s.re.test(head)) return { id: s.id, label: s.label, from: f }
    }
    return { id: '', label: '未知（文件在，但认不出是哪一种）', from: f }
  }
  const pkg = path.join(root, 'package.json')
  if (fs.existsSync(pkg)) {
    try {
      const p = JSON.parse(fs.readFileSync(pkg, 'utf8'))
      if (p.license) return { id: String(p.license), label: String(p.license), from: 'package.json' }
    } catch { /* ignore */ }
  }
  return { id: '', label: '没有（建议补一个 LICENSE）', from: '' }
}

/** 描述：README 第一段非标题非徽章行 > package.json description > 目录名 */
export function deriveDescription(root, dirName) {
  const rd = path.join(root, 'README.md')
  if (fs.existsSync(rd)) {
    const lines = fs.readFileSync(rd, 'utf8').split(/\r?\n/)
    let buf = []
    for (const l of lines) {
      const t = l.trim()
      if (!t) { if (buf.length) break; else continue }
      if (/^#{1,6}\s/.test(t)) { if (buf.length) break; else continue }
      if (/^\[!\[|^!\[|^<|^---|^\|/.test(t)) { if (buf.length) break; else continue }
      buf.push(t)
      if (buf.join(' ').length > 120) break
    }
    const d = buf.join(' ').replace(/\s+/g, ' ').trim()
    if (d) return { text: d.slice(0, 200), from: 'README.md' }
  }
  const pkg = path.join(root, 'package.json')
  if (fs.existsSync(pkg)) {
    try {
      const p = JSON.parse(fs.readFileSync(pkg, 'utf8'))
      if (p.description) return { text: String(p.description).slice(0, 200), from: 'package.json' }
    } catch { /* ignore */ }
  }
  return { text: '待维护者手写一句（这个仓是干什么的）', from: '' }
}

/**
 * 生成整张卡。
 * @param {object} o
 * @param {string} o.root 本地目录
 * @param {object} o.audit auditDir() 的返回值（必需：卡的结论由它定）
 * @param {string} o.user GitHub 用户名（建仓用）
 * @param {'private'|'public'} [o.visibility] 默认 private
 * @param {object} [o.overrides] 手工覆盖 {name, description, license}
 */
export function buildPlan(o) {
  const root = path.resolve(o.root)
  const audit = o.audit
  if (!audit) throw new Error('buildPlan 需要 audit（先跑 auditDir）')
  const dirName = path.basename(root)
  const name = o.overrides && o.overrides.name ? o.overrides.name : slugFromDirName(dirName)
  const desc = o.overrides && o.overrides.description
    ? { text: o.overrides.description, from: '手动填' }
    : deriveDescription(root, dirName)
  const lic = o.overrides && o.overrides.license
    ? { id: o.overrides.license, label: o.overrides.license, from: '手动填' }
    : recognizeLicense(root)
  const user = o.user || 'YOUR-USER'
  const visibility = o.visibility === 'public' ? 'public' : 'private'

  const meta = {
    owner_repo: user + '/' + name,
    name,
    description: desc.text,
    description_from: desc.from,
    visibility,
    license: lic.label,
    license_id: lic.id,
    license_from: lic.from,
  }

  const warnings = []
  if (visibility === 'public' && audit.conclusion === 'needs_work') {
    warnings.push('要公开传，但体检有 ' + audit.findings.filter((f) => f.level === 'warn').length + ' 条需处理项——公开比私有更该先清干净（尤其内网地址、绝对路径）。')
  }
  if (!lic.id) warnings.push('没识别出许可证：别人拿到代码不知道能怎么用。建议先放一个 LICENSE。')
  if (!fs.existsSync(path.join(root, 'README.md'))) warnings.push('目录里没有 README.md：GitHub 首页会是一张空白脸。')
  if (!fs.existsSync(path.join(root, '.gitignore')) ) warnings.push('没有 .gitignore：这次不传的东西，下次容易误传。')
  if (audit.files > 1000) warnings.push('文件数 ' + audit.files + '：首推会明显变慢，考虑先只传源码与文档。')

  const blocked = audit.conclusion === 'blocked'
  const cmds = blocked ? [] : [
    'git init -b main',
    'git add -A',
    'git commit -m "init: ' + name + '"',
    'git remote add origin https://github.com/' + meta.owner_repo + '.git',
    'git push -u origin main',
  ]

  // 回读校验：push 之后跑，口径必须能判「传上去的是不是这个目录」
  const verify = [
    'gh api repos/' + meta.owner_repo + ' --jq \'{name:.name,private:.private,size_kb:.size,license:(.license.spdx_id // "none"),branch:.default_branch}\'',
    'gh api "repos/' + meta.owner_repo + '/git/trees/main?recursive=1" --jq \'.tree | length\'',
    'gh api repos/' + meta.owner_repo + '/contents --jq \'[.[].name] | length\'',
  ]
  const verifyRule = [
    '第 1 条：private 必须等于卡上的 ' + (visibility === 'private') + '，branch 应为 main，license 与卡一致（不一致就是漏传 LICENSE）。',
    '第 2 条：tree 数量应 ≈ 本地 ' + audit.files + ' 个文件（git 只传文件，空目录不算，差几个正常）。',
    '第 3 条：根目录条目数对得上本地根的条目数（差说明 .gitignore 吞了东西）。',
    '体积：size_kb≈本地 ' + (audit.bytes / 1024).toFixed(0) + ' KB（GitHub 按压缩后算，明显偏小说明大文件没传上去或被忽略）。',
  ]

  return {
    conclusion: audit.conclusion,
    blocked,
    meta,
    commands: cmds,
    confirm: 'CREATE ' + meta.owner_repo + ' ' + visibility,
    verify,
    verifyRule,
    warnings,
    audit: {
      conclusion: audit.conclusion,
      files: audit.files,
      bytes: audit.bytes,
      blocks: audit.findings.filter((f) => f.level === 'block').length,
      warns: audit.findings.filter((f) => f.level === 'warn').length,
      findings: audit.findings,
    },
    nextWhenBlocked: blocked
      ? [
        '先把 block 级命中处理掉（换掉密钥、大文件走 release 附件或 Git LFS、删掉 .env 再补 .gitignore），',
        '然后重跑体检；只有结论不再是「禁止传」，这张卡才会出现可复制的 git 命令。',
      ]
      : [],
  }
}

/** 人读版卡面（终端/面板都能直接显示；不含任何自动执行） */
export function renderPlanCard(plan) {
  const L = []
  const label = { ok: '可传', needs_work: '需处理', blocked: '禁止传' }[plan.conclusion] || plan.conclusion
  L.push('== 9-F 上传执行卡 · ' + label + ' ==')
  L.push('目录：' + plan.audit.files + ' 个文件 / ' + (plan.audit.bytes / 1048576).toFixed(1) + ' MiB'
    + '（拦 ' + plan.audit.blocks + ' / 警 ' + plan.audit.warns + '）')
  L.push('')
  L.push('建仓元信息预览')
  L.push('  仓库名   ' + plan.meta.owner_repo)
  L.push('  描述     ' + plan.meta.description + (plan.meta.description_from ? '（来自 ' + plan.meta.description_from + '）' : ''))
  L.push('  可见性   ' + plan.meta.visibility)
  L.push('  许可证   ' + plan.meta.license + (plan.meta.license_from ? '（来自 ' + plan.meta.license_from + '）' : ''))
  if (plan.warnings.length) {
    L.push('')
    L.push('建仓前该看一眼')
    for (const w of plan.warnings) L.push('  · ' + w)
  }
  L.push('')
  if (plan.blocked) {
    L.push('命令块：未生成（结论是「禁止传」）')
    for (const s of plan.nextWhenBlocked) L.push('  ' + s)
    L.push('')
    L.push('体检明细')
    for (const f of plan.audit.findings.filter((x) => x.level === 'block')) L.push('  [拦] ' + (f.path || '（整个目录）') + ' — ' + f.why)
  } else {
    L.push('确认串（回敲这一行才算确认，确认后你自己粘命令）')
    L.push('  ' + plan.confirm)
    L.push('')
    L.push('git 命令块（复制粘贴执行；push 这一步永远是你亲手）')
    for (const c of plan.commands) L.push('  ' + c)
    L.push('')
    L.push('push 之后的回读校验')
    for (const v of plan.verify) L.push('  ' + v)
    for (const r of plan.verifyRule) L.push('  · ' + r)
  }
  return L.join('\n')
}
