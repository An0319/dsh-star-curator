/**
 * D8-19-6 开源化门禁（public-audit）测试
 * 判据：零命中，或逐条列明豁免理由；warn 也不默认放行。
 *   node tests/d8-19-public-audit-check.mjs [--holdout]
 */
import { gateVerdict, applyAllowlist, validAllowEntry, renderReport } from '../lib/public_audit.mjs'
import { auditDir } from '../lib/upload_audit.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HO = process.argv.includes('--holdout')
const store = []
function check(n, c, d) {
  store.push({ name: n, ok: !!c, detail: c ? '' : String(d) })
  console.log((c ? 'PASS ' : 'FAIL ') + n)
}
const B = (rule, p) => ({ level: 'block', rule, path: p || '', why: rule })
const W = (rule, p) => ({ level: 'warn', rule, path: p || '', why: rule })

function devTest() {
  // 1) 零命中
  {
    const v = gateVerdict([], [])
    check('empty => pass', v.pass === true, v)
    check('empty reason says 零未豁免', v.reason.includes('零未豁免'), v.reason)
  }
  // 2) block 不放行（豁免也不放行——block 级不允许豁免）
  {
    const v = gateVerdict([B('private-key-block', 'a.txt')], [{ rule: 'private-key-block', path: 'a.txt', reason: '我觉得没事' }])
    check('block never passes', v.pass === false, v)
    check('block reason mentions block', v.reason.includes('block'), v.reason)
  }
  // 3) warn 未豁免不放行
  {
    const v = gateVerdict([W('internal-host', 'x.js')], [])
    check('unwaived warn blocks gate', v.pass === false && v.unwaived.length === 1, v)
  }
  // 4) warn 有理由 -> 放行
  {
    const v = gateVerdict([W('internal-host', 'x.js')], [{ rule: 'internal-host', path: 'x.js', reason: '夹具里的假地址' }])
    check('waived warn passes', v.pass === true && v.waived.length === 1, v)
    check('waived keeps reason', v.waived[0].reason === '夹具里的假地址', v.waived[0])
  }
  // 5) 豁免没理由 -> 无效，不放行
  {
    const v = gateVerdict([W('internal-host', 'x.js')], [{ rule: 'internal-host', path: 'x.js', reason: '  ' }])
    check('empty reason is invalid', v.pass === false && v.invalid.length === 1, v)
    check('invalid reason message', v.reason.includes('没写理由'), v.reason)
    check('validAllowEntry rejects short reason', validAllowEntry({ rule: 'a', reason: 'ok' }) === false)
  }
  // 6) 规则整体豁免（无 path）
  {
    const v = gateVerdict([W('jwt', 'a.json'), W('jwt', 'b.json')], [{ rule: 'jwt', reason: '全是示例令牌，不是真会话' }])
    check('rule-wide waiver covers all paths', v.pass === true && v.waived.length === 2, v)
  }
  // 7) 过期豁免要报出来（不影响放行，但不许消音）
  {
    const v = gateVerdict([], [{ rule: 'internal-host', path: 'gone.js', reason: '这条早就不存在了' }])
    check('stale waiver reported', v.stale.length === 1 && v.pass === true, v)
  }
  // 8) 报告内容
  {
    const v = gateVerdict([W('internal-host', 'x.js')], [{ rule: 'internal-host', path: 'x.js', reason: '夹具假地址' }])
    const md = renderReport({ root: 'C:/demo', verdict: v, waived: v.waived, stale: v.stale, invalid: v.invalid, counts: { blocks: 0, warns: 1 }, now: '2026-12-24T00:00:00Z' })
    check('report has verdict + waiver reason', md.includes('放行') && md.includes('夹具假地址'), md.slice(0, 200))
    check('report states shared rule table', md.includes('upload_audit.mjs'), md.slice(-300))
  }
  // 9) 真扫一个干净目录 -> 放行
  {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'd8196-'))
    fs.writeFileSync(path.join(d, '.gitignore'), 'node_modules/\n.env\n*.log\n__pycache__/\n')
    fs.writeFileSync(path.join(d, 'README.md'), '# hi\n\n一句话说明。\n')
    const a = auditDir(d)
    const v = gateVerdict(a.findings, [])
    check('real clean dir passes gate', v.pass === true, a.findings)
    fs.rmSync(d, { recursive: true, force: true })
  }
  // 10) applyAllowlist 不合并重复：同 rule 同 path 只豁免一次
  {
    const r = applyAllowlist([W('jwt', 'a')], [{ rule: 'jwt', path: 'a', reason: '第一条理由' }, { rule: 'jwt', path: 'a', reason: '第二条理由' }])
    check('duplicate waiver matches once', r.waived.length === 1, r.waived)
  }
}

function hoTest() {
  // 大小写/空白不匹配 -> 不豁免（规则 id 精确匹配）
  {
    const v = gateVerdict([W('internal-host', 'a')], [{ rule: 'Internal-Host', path: 'a', reason: '大写不该生效' }])
    check('holdout: rule match is exact', v.pass === false && v.stale.length === 1, v)
  }
  // 豁免 path 精确：同 rule 不同 path 不互相顶替
  {
    const v = gateVerdict([W('jwt', 'a'), W('jwt', 'b')], [{ rule: 'jwt', path: 'a', reason: '只豁免 a' }])
    check('holdout: path match is exact', v.pass === false && v.waived.length === 1 && v.unwaived.length === 1, v)
  }
  // 多条理由都保留
  {
    const v = gateVerdict([W('jwt', 'a'), W('internal-host', 'b')], [
      { rule: 'jwt', path: 'a', reason: '示例令牌' },
      { rule: 'internal-host', path: 'b', reason: '文档里的示例地址' },
    ])
    check('holdout: multiple waivers all kept', v.pass === true && v.waived.length === 2, v)
    check('holdout: reasons preserved', v.waived.map((x) => x.reason).join('|').includes('示例令牌'), v.waived)
  }
  // block + warn 混合：先报 block
  {
    const v = gateVerdict([W('jwt', 'a'), B('github-pat', 'b')], [])
    check('holdout: block reported first', v.pass === false && v.reason.includes('block'), v.reason)
  }
}

;(HO ? hoTest : devTest)()
const ok = store.filter((x) => x.ok).length
console.log(`== ${HO ? 'HOLDOUT' : 'DEV'} ${ok}/${store.length} ==`)
for (const x of store) if (!x.ok) console.log('  FAIL:', x.name, '|', x.detail)
process.exit(ok === store.length ? 0 : 1)
