/**
 * D8-19-4 上传体检卡·扫描器测试
 * 判据：密钥/凭据模式、大文件（>50MiB 警告、>100MiB 拦）、.gitignore 缺口、体积与文件数，
 *      出「可传/需处理/禁止传」三级结论。
 * 全部 temp 目录（os.tmpdir 下 uuid），绝不扫真目录、绝不联网。
 *   node tests/d8-19-upload-audit-check.mjs            # DEV
 *   node tests/d8-19-upload-audit-check.mjs --holdout  # HOLDOUT
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { auditDir, LIMITS, MiB, CONCLUSION_LABEL, readSample } from '../lib/upload_audit.mjs'

const dev = []
const ho = []
const HO = process.argv.includes('--holdout')
const store = HO ? ho : dev

function mk() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'd8194-'))
}
function put(root, rel, content) {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content)
}
function rm(root) {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
}
function check(name, cond, detail) {
  store.push({ name, ok: !!cond, detail: cond ? '' : String(detail) })
  console.log((cond ? 'PASS ' : 'FAIL ') + name)
}

function hasConclusion(r, c) { return r.conclusion === c }
function hasRule(r, rule) { return r.findings.some((f) => f.rule === rule) }
function hasLevel(r, rule, level) { return r.findings.some((f) => f.rule === rule && f.level === level) }

function devTest() {
  // 1) 干净目录 -> 可传
  {
    const d = mk()
    put(d, 'README.md', '# hi\n')
    put(d, 'src/a.js', 'export const a = 1\n')
    put(d, '.gitignore', 'node_modules/\n.env\n*.log\n__pycache__/\n')
    const r = auditDir(d)
    check('clean dir => ok', hasConclusion(r, 'ok'), r.findings.map((f) => f.rule).join(','))
    check('clean dir file count', r.files === 3, r.files)
    check('clean dir human says 可传', r.human.includes('可传'), r.human)
    rm(d)
  }
  // 2) .env -> 禁止传
  {
    const d = mk()
    put(d, '.gitignore', 'node_modules/\n.env\n*.log\n__pycache__/\n')
    put(d, '.env', 'OPENAI_API_KEY=sk-' + 'gfibizitmjkqnhlegwqzxotidx9679' + '47\n')
    const r = auditDir(d)
    check('env file => blocked', hasConclusion(r, 'blocked'), r.conclusion)
    check('env file rule', hasLevel(r, 'secret-file', 'block'), JSON.stringify(r.findings))
    check('env content also caught', hasRule(r, 'openai-key'), r.findings.map((f) => f.rule).join(','))
    rm(d)
  }
  // 3) 私钥块 / GitHub 令牌 / AWS / Anthropic 各拦一条
  {
    const d = mk()
    put(d, '.gitignore', 'node_modules/\n.env\n*.log\n__pycache__/\n')
    put(d, 'k.txt', '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----\nabc\n')
    const r1 = auditDir(d)
    check('private key block', hasLevel(r1, 'private-key-block', 'block'), r1.findings)
    rm(d)

    const d2 = mk()
    put(d2, '.gitignore', 'node_modules/\n.env\n*.log\n__pycache__/\n')
    put(d2, 'c.js', "const t = 'ghp_" + 'A'.repeat(36) + "'\n")
    check('github pat block', hasLevel(auditDir(d2), 'github-pat', 'block'))
    rm(d2)

    const d3 = mk()
    put(d3, '.gitignore', 'node_modules/\n.env\n*.log\n__pycache__/\n')
    put(d3, 'aws.md', 'AKIA' + 'B'.repeat(16) + '\n')
    check('aws akid block', hasLevel(auditDir(d3), 'aws-akid', 'block'))
    rm(d3)

    const d4 = mk()
    put(d4, '.gitignore', 'node_modules/\n.env\n*.log\n__pycache__/\n')
    put(d4, 'a.py', "key = 'sk-ant-" + 'x'.repeat(24) + "'\n")
    check('anthropic block', hasLevel(auditDir(d4), 'anthropic-key', 'block'))
    rm(d4)
  }
  // 4) 大文件阈值（缩小阈值测逻辑，不造 100MiB 夹具）
  {
    const d = mk()
    put(d, '.gitignore', 'node_modules/\n.env\n*.log\n__pycache__/\n')
    fs.writeFileSync(path.join(d, 'big.bin'), Buffer.alloc(3000, 1))
    fs.writeFileSync(path.join(d, 'mid.bin'), Buffer.alloc(1500, 2))
    const r = auditDir(d, { limits: { warnBytes: 1000, blockBytes: 2000 } })
    check('huge file blocked', hasLevel(r, 'huge-file', 'block'), r.findings.map((f) => f.rule))
    check('big file warned', hasLevel(r, 'big-file', 'warn'), r.findings.map((f) => f.rule))
    check('threshold constants sane', LIMITS.warnBytes === 50 * MiB && LIMITS.blockBytes === 100 * MiB, [LIMITS.warnBytes, LIMITS.blockBytes])
    rm(d)
  }
  // 5) 无 .gitignore -> 需处理
  {
    const d = mk()
    put(d, 'a.txt', 'hello\n')
    const r = auditDir(d)
    check('no gitignore => needs_work', hasConclusion(r, 'needs_work'), r.conclusion)
    check('no gitignore rule', hasRule(r, 'no-gitignore'), r.findings.map((f) => f.rule))
    rm(d)
  }
  // 6) .gitignore 缺条目 -> 缺口被点名
  {
    const d = mk()
    put(d, '.gitignore', 'node_modules/\n')
    put(d, 'x.log', 'log\n')
    const r = auditDir(d)
    check('gitignore gap env', r.gitignore.gaps.some((g) => g.includes('.env')), r.gitignore.gaps)
    check('gitignore gap log', r.gitignore.gaps.some((g) => g.includes('*.log')), r.gitignore.gaps)
    check('gap => needs_work', hasConclusion(r, 'needs_work'), r.conclusion)
    rm(d)
  }
  // 7) block 压过 warn（结论优先级）
  {
    const d = mk()
    put(d, '.gitignore', 'node_modules/\n')
    put(d, '.env', 'A=1\n')
    put(d, 'x.log', 'log\n')
    const r = auditDir(d)
    check('block wins over warn', hasConclusion(r, 'blocked'), r.conclusion)
    check('human says 禁止传', r.human.includes('禁止传'), r.human)
    rm(d)
  }
  // 8) 内网地址/绝对路径 -> warn，不是 block
  {
    const d = mk()
    put(d, '.gitignore', 'node_modules/\n.env\n*.log\n__pycache__/\n')
    put(d, 'cfg.ini', 'host=192.168.1.20\nport=8080\n')
    const r = auditDir(d)
    check('internal host warn', hasLevel(r, 'internal-host', 'warn'), r.findings.map((f) => f.rule))
    check('internal host not block', !hasLevel(r, 'internal-host', 'block'))
    rm(d)
  }
  // 9) 跳过目录不计体积
  {
    const d = mk()
    put(d, '.gitignore', 'node_modules/\n.env\n*.log\n__pycache__/\n')
    put(d, 'node_modules/pkg/index.js', 'x'.repeat(5000))
    put(d, 'a.js', 'ok\n')
    const r = auditDir(d)
    check('skips node_modules', r.files === 2, r.files)
    check('skipped listed', r.skipped.includes('node_modules'), r.skipped)
    check('skip dir not counted in bytes', r.bytes < 100, r.bytes)
    rm(d)
  }
  // 10) 不存在的目录必须抛错，不许给「可传」
  {
    let threw = false
    try { auditDir(path.join(os.tmpdir(), 'definitely-not-here-d8194-' + Date.now())) } catch { threw = true }
    check('missing dir throws', threw)
  }
}

function hoTest() {
  // 二进制文件不被内容规则误扫（含 NUL）
  {
    const d = mk()
    put(d, '.gitignore', 'node_modules/\n.env\n*.log\n__pycache__/\n')
    const buf = Buffer.alloc(64, 0)
    buf.write('ghp_' + 'C'.repeat(36))
    fs.writeFileSync(path.join(d, 'blob.dat'), buf)
    const r = auditDir(d)
    check('holdout: binary skipped by content rules', !hasRule(r, 'github-pat'), r.findings.map((f) => f.rule))
    check('holdout: binary dir still ok', hasConclusion(r, 'ok'), r.conclusion)
    rm(d)
  }
  // 空目录 => 可传（0 文件）
  {
    const d = mk()
    put(d, '.gitignore', 'node_modules/\n.env\n*.log\n__pycache__/\n')
    const r = auditDir(d)
    check('holdout: empty dir ok', hasConclusion(r, 'ok') && r.files === 1, [r.conclusion, r.files])
    rm(d)
  }
  // JWT 只 warn
  {
    const d = mk()
    put(d, '.gitignore', 'node_modules/\n.env\n*.log\n__pycache__/\n')
    put(d, 't.json', '{"t":"eyJ' + 'lqMqhTkxEvFGYuS3OtE9' + '.' + 'rgJowBGiDaAcOyX6MQS8' + '.' + 'BZnrPt2hpeyyceomvbrmmntgrnsskwqxy' + '"}\n')
    const r = auditDir(d)
    check('holdout: jwt is warn', hasLevel(r, 'jwt', 'warn') && hasConclusion(r, 'needs_work'), [r.conclusion, r.findings])
    rm(d)
  }
  // 三级标签齐全
  {
    check('holdout: labels', CONCLUSION_LABEL.ok === '可传' && CONCLUSION_LABEL.needs_work === '需处理' && CONCLUSION_LABEL.blocked === '禁止传', CONCLUSION_LABEL)
  }
  // readSample 大文件截断
  {
    const d = mk()
    const big = path.join(d, 'b.txt')
    fs.writeFileSync(big, 'A'.repeat(LIMITS.sampleHead + LIMITS.sampleTail + 1000))
    const s = readSample(big, fs.statSync(big).size)
    check('holdout: sample truncated', s.truncated === true && s.buf.length === LIMITS.sampleHead + LIMITS.sampleTail, [s.truncated, s.buf.length])
    rm(d)
  }
}

function report() {
  const ok = store.filter((x) => x.ok).length
  console.log(`== ${HO ? 'HOLDOUT' : 'DEV'} ${ok}/${store.length} ==`)
  for (const x of store) if (!x.ok) console.log('  FAIL:', x.name, '|', x.detail)
  return ok === store.length
}

;(HO ? hoTest : devTest)()
process.exit(report() ? 0 : 1)
