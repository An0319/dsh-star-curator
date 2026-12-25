/**
 * D8-19-6：9-D 开源化门禁起步（public-audit）
 *
 * 规矩只有一条：**零未豁免命中才谈「独立仓 / npm 发布」**。
 * 复用 D8-19-4 的规则表（同一套规则，不另起一套），差别只在结论口径：
 *   - 上传体检卡：blocked 才挡，warn 可以「你自己认」；
 *   - 开源门禁：warn 也不放行，除非逐条写清豁免理由（理由为空 = 豁免无效）。
 *
 * 豁免是给人看的账，不是让人闭眼的开关：每条都必须带 reason，且必须能对上 rule+path。
 */

/** 豁免条目的形状：{ rule, path?, reason } —— path 省略表示"这个规则整体豁免"（慎用） */
export function validAllowEntry(e) {
  return !!(e && typeof e.rule === 'string' && e.rule && typeof e.reason === 'string' && e.reason.trim().length >= 4)
}

export function applyAllowlist(findings, allow) {
  const list = Array.isArray(allow) ? allow : []
  const invalid = list.filter((e) => !validAllowEntry(e))
  const usable = list.filter(validAllowEntry)
  const kept = []
  const waived = []
  for (const f of findings) {
    // block 级永不豁免：密钥、超限大文件这类东西没有"写个理由就放行"这回事
    const hit = f.level === 'block'
      ? null
      : usable.find((e) => e.rule === f.rule && (!e.path || e.path === f.path))
    if (hit) waived.push(Object.assign({}, f, { reason: hit.reason.trim() }))
    else kept.push(f)
  }
  // 豁免清单里指不到任何命中的条目也要报出来（避免"写着豁免其实早就不存在"的假账）
  const stale = usable.filter((e) => !findings.some((f) => f.level !== 'block' && f.rule === e.rule && (!e.path || e.path === f.path)))
  return { kept, waived, invalid, stale }
}

/** 门禁判定：blocked 一条不过；warn 未豁免也不过 */
export function gateVerdict(findings, allow) {
  const r = applyAllowlist(findings, allow)
  const blockers = r.kept.filter((f) => f.level === 'block')
  const unwaived = r.kept.filter((f) => f.level === 'warn')
  return {
    pass: blockers.length === 0 && unwaived.length === 0 && r.invalid.length === 0,
    blockers,
    unwaived,
    waived: r.waived,
    invalid: r.invalid,
    stale: r.stale,
    reason: blockers.length
      ? '有 ' + blockers.length + ' 条 block 级命中，门禁不放行'
      : r.invalid.length
        ? '豁免文件里有 ' + r.invalid.length + ' 条没写理由（理由为空等于没写）'
        : unwaived.length
          ? '有 ' + unwaived.length + ' 条未豁免的 warn，门禁不放行（要么处理掉，要么在豁免文件里写清理由）'
          : '零未豁免命中，门禁放行',
  }
}

export function renderReport({ root, verdict, waived, stale, invalid, counts, now }) {
  const L = []
  L.push('# 9-D 开源化门禁报告（public-audit）')
  L.push('')
  L.push('- 时间：' + (now || new Date().toISOString()))
  L.push('- 目录：`' + root + '`')
  L.push('- 命中：block ' + counts.blocks + ' / warn ' + counts.warns + '；豁免 ' + waived.length + ' 条；门禁结论：**' + (verdict.pass ? '放行' : '不放行') + '**')
  L.push('')
  L.push('## 判定')
  L.push('')
  L.push(verdict.reason)
  L.push('')
  if (verdict.blockers.length) {
    L.push('## 拦下的（block，必须先处理）')
    L.push('')
    for (const f of verdict.blockers) L.push('- `' + (f.path || '（整体）') + '` · ' + f.rule + ' — ' + f.why)
    L.push('')
  }
  if (verdict.unwaived.length) {
    L.push('## 未豁免的（warn，处理掉或写豁免）')
    L.push('')
    for (const f of verdict.unwaived) L.push('- `' + (f.path || '（整体）') + '` · ' + f.rule + ' — ' + f.why)
    L.push('')
  }
  if (waived.length) {
    L.push('## 已豁免（逐条理由在册）')
    L.push('')
    for (const f of waived) L.push('- `' + (f.path || '（整体）') + '` · ' + f.rule + ' — 理由：' + f.reason)
    L.push('')
  }
  if (invalid.length) {
    L.push('## 无效豁免（没写理由）')
    L.push('')
    for (const e of invalid) L.push('- ' + JSON.stringify(e))
    L.push('')
  }
  if (stale.length) {
    L.push('## 过期豁免（指不到任何命中）')
    L.push('')
    for (const e of stale) L.push('- ' + JSON.stringify(e))
    L.push('')
  }
  L.push('## 口径')
  L.push('')
  L.push('规则表与上传体检卡（D8-19-4）同一套：`dsh-star-curator/lib/upload_audit.mjs`。')
  L.push('门禁只对"要不要开独立仓 / 发 npm"这件事表态，不替代上传前的体检。')
  L.push('零未豁免命中之后，才谈下一步（独立仓 = D8-19-5 的执行卡，npm = 另行评估）。')
  return L.join('\n')
}
