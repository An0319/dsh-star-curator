/**
 * D8-22-6 验收：周普查的密钥扫描器真的能抓到泄漏，也不会被自家占位串和白名单干扰。
 *   node tests/d8-22-secret-scan-check.mjs [--json]
 *
 * 判据：
 *  1) 真令牌（ghp_/github_pat_/私钥/AWS）命中并让退出码变 1；
 *  2) 界面占位串 {{secret:…}} / {{secret}} 不算命中；
 *  3) 白名单里的字面量跳过（测试假令牌走这条）；
 *  4) 二进制/数据库文件不读。
 */
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCAN = join(HERE, '..', 'tools', 'secret_scan.mjs')
if (!existsSync(SCAN)) {
  console.log('SKIP d8-22-secret-scan-check（tools/secret_scan.mjs 不在本仓，仅作者工作区有）')
  process.exit(0)
}
const { scanText, run } = await import(pathToFileURL(SCAN).href)

const jsonOut = process.argv.includes('--json')
const store = []
function ok(v, l) { if (!v) throw new Error(l || '断言失败') }
function eq(a, b, l) { if (a !== b) throw new Error((l || '') + '：期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a)) }
function check(name, fn) {
  try { fn(); store.push({ name, ok: true }) } catch (e) { store.push({ name, ok: false, detail: String((e && e.message) || e) }) }
}

// secret-scan:allow —— 测试夹具专用假令牌（不是真凭据；真凭据由 d8-19-auth-check 断言挡在占位串之外）
const ALLOW = new Set(['ghp_' + 'GHRNIWZPLCGUDMVSNMYBXBPMWK7385261368AB']) // secret-scan:allow

check('真令牌命中 github-token', () => {
  const t = 'const k = "ghp_' + 'A'.repeat(36) + '"\n' // secret-scan:allow
  const h = scanText(t, ALLOW)
  eq(h.length, 1, '命中数')
  eq(h[0].kind, 'github-token', 'kind')
  eq(h[0].line, 1, '行号')
})
check('细粒度 PAT 也命中', () => {
  const t = 'token: github_pat_' + 'B'.repeat(30) + '\n'
  eq(scanText(t, ALLOW)[0].kind, 'github-pat', 'kind')
})
check('界面占位串不算命中', () => {
  const t = '已配置：{{secret:D8_GH_TOKEN}}；日志里是 {{secret}}\n'
  eq(scanText(t, ALLOW).length, 0, '占位串不该报')
})
check('白名单字面量跳过', () => {
  const t = 'const fake = "ghp_' + 'GHRNIWZPLCGUDMVSNMYBXBPMWK7385261368AB"\n' // secret-scan:allow
  eq(scanText(t, ALLOW).length, 0, '白名单应跳过')
})
check('私钥与 AWS key 命中', () => {
  const t = '-----BEGIN RSA ' + 'PRIVATE KEY-----\nAKIA' + 'C'.repeat(16) + '\n' // secret-scan:allow
  const kinds = scanText(t, ALLOW).map((x) => x.kind).sort()
  eq(kinds.join(','), 'aws-key,rsa-private-key', 'kinds')
})
check('JWT 命中、普通 base64 不误报', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U' // secret-scan:allow
  eq(scanText(jwt, ALLOW).length, 1, 'JWT')
  eq(scanText('IyIxMjM0NTY3ODkwIn0', ALLOW).length, 0, '普通片段不该报')
})

// ---------- CLI：退出码与跳过规则 ----------
function mkTree() {
  const d = mkdtempSync(join(tmpdir(), 'd8scan-'))
  mkdirSync(join(d, 'sub'))
  writeFileSync(join(d, 'leak.js'), 'const t = "ghp_' + 'D'.repeat(36) + '"\n', 'utf8')
  writeFileSync(join(d, 'sub', 'ok.js'), 'const p = "{{secret:D8_GH_TOKEN}}"\n', 'utf8')
  writeFileSync(join(d, 'blob.db'), 'ghp_' + 'E'.repeat(36), 'utf8')
  return d
}
// 沙箱里 spawn node 会 EPERM，所以直接调 run()（与 CLI 同一条路径，只差 process.exit）
check('CLI 有命中 → 退出码 1', () => {
  const d = mkTree()
  const r = run(["--json", d], { silent: true })
  eq(r.code, 1, '退出码')
  ok(r.res.hits.some((h) => /leak\.js$/.test(h.file)), '要报 leak.js')
  ok(!r.res.hits.some((h) => /blob\.db$/.test(h.file)), '.db 不该读')
  ok(!r.res.hits.some((h) => /ok\.js$/.test(h.file)), '占位串不该报')
})
check('CLI 干净目录 → 退出码 0 且不进 .db', () => {
  const d = mkdtempSync(join(tmpdir(), 'd8scan2-'))
  writeFileSync(join(d, 'a.js'), 'const p = "{{secret}}"\n', 'utf8')
  writeFileSync(join(d, 'x.db'), 'ghp_' + 'F'.repeat(36), 'utf8')
  const r = run(["--json", d], { silent: true })
  eq(r.code, 0, '退出码')
  eq(r.res.ok, true, 'ok')
  ok(!r.res.hits.length, '不该有命中')
})

const pass = store.filter((s) => s.ok).length
const fail = store.length - pass
if (jsonOut) console.log(JSON.stringify({ pass, fail, results: store }, null, 2))
else {
  for (const s of store) if (!s.ok) console.log('  FAIL:', s.name, '—', s.detail)
  console.log(`d8-22-secret-scan-check: ${pass}/${store.length} 通过`)
}
process.exit(fail === 0 ? 0 : 1)
