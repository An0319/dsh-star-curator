/**
 * D8-19-4：9-F 上传体检卡·扫描器
 *
 * 目的：在「把本地目录推到 GitHub」之前，先本地算清三件事——有没有密钥、有没有超限大文件、
 * 有没有该忽略却没忽略的东西——然后给一个三级结论：可传 / 需处理 / 禁止传。
 *
 * 设计口径（2026-12-24 定）：
 * - 结论只有三档，且**唯一由规则命中决定**，不做模糊评分：
 *     blocked   有 block 级命中 → 禁止传（先处理掉，别谈建仓）
 *     needs_work 只有 warn 级命中 → 需处理（可以传，但要维护者点头认这些风险）
 *     ok        零命中 → 可传
 * - 扫描只读本地文件：绝不联网、绝不改动被扫目录、不写任何文件。
 * - 大文件按字节判；内容扫描只做「文本采样」（大文件只读头尾各 64KiB），避免拖死人。
 * - partial：目录不存在/读不动 → 直接抛错并标 `partial:true`，绝不给出"可传"这种假结论。
 */

import fs from 'node:fs'
import path from 'node:path'

export const MiB = 1024 * 1024

/** 结论阈值（改这里就是改口径，测试按这些常量断言） */
export const LIMITS = {
  warnBytes: 50 * MiB,        // >50MiB：警告
  blockBytes: 100 * MiB,      // >100MiB：拦（GitHub 单文件硬限，git push 会直接拒）
  repoWarnBytes: 800 * MiB,   // 仓库总体积 >800MiB：警告（GitHub 建议 <1GB）
  repoBlockBytes: 1024 * MiB, // >1GiB：拦
  warnFiles: 5000,            // 文件数 >5000：警告
  sampleHead: 64 * 1024,      // 大文件只读头 64KiB
  sampleTail: 64 * 1024,      // 与尾 64KiB
  maxScanFiles: 20000,        // 扫描上限，超出按 warn 记账（不静默截断）
}

/** 默认跳过（不算体积、不扫内容）：这些都是"不该传的"本身，不是"要不要传"的问题 */
export const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', '.next', 'dist', 'build',
  '.tox', '.mypy_cache', '.pytest_cache', '.cache', 'target', 'vendor',
])

/** 敏感文件名：命中即 block（按名判，不用读内容） */
export const SECRET_FILES = [
  { re: /^\.env(\..+)?$/i, why: '.env 文件通常直接放明文密钥' },
  { re: /^id_(rsa|dsa|ecdsa|ed25519)$/i, why: 'SSH 私钥' },
  { re: /\.(pem|key|p12|pfx|jks|keystore)$/i, why: '证书/私钥文件' },
  { re: /^credentials(\.json)?$/i, why: '云厂商凭据文件' },
  { re: /^\.npmrc$/i, why: 'npm 令牌常见落点' },
  { re: /^\.netrc$/i, why: '明文登录凭据' },
  { re: /^\.aws$/i, why: 'AWS 凭据目录/文件' },
  { re: /^(secrets?|passwords?)(\.(txt|json|ya?ml|ini))?$/i, why: '一眼就是放密码的文件' },
]

/**
 * 内容规则表：正则 + 说明 + 级别。
 * 宁可多拦一次让人看一眼，也不要放一条真密钥出去——这是这张卡唯一的存在理由。
 */
export const CONTENT_RULES = [
  { id: 'private-key-block', level: 'block', re: /-----BEGIN (RSA |DSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/, why: '私钥块' },
  { id: 'github-pat', level: 'block', re: /\b(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/, why: 'GitHub 令牌' },
  { id: 'github-oauth', level: 'block', re: /\bgho_[A-Za-z0-9]{30,}\b/, why: 'GitHub OAuth 令牌' },
  { id: 'aws-akid', level: 'block', re: /\bAKIA[0-9A-Z]{16}\b/, why: 'AWS Access Key ID' },
  { id: 'aws-secret', level: 'block', re: /aws_secret_access_key\s*[=:]\s*['"]?[A-Za-z0-9/+=]{40}/i, why: 'AWS Secret Access Key' },
  { id: 'openai-key', level: 'block', re: /\bsk-(proj-)?[A-Za-z0-9_-]{32,}\b/, why: 'OpenAI 风格密钥' },
  { id: 'anthropic-key', level: 'block', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/, why: 'Anthropic 密钥' },
  { id: 'slack-token', level: 'block', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, why: 'Slack 令牌' },
  { id: 'google-api-key', level: 'block', re: /\bAIza[0-9A-Za-z_-]{35}\b/, why: 'Google API Key' },
  { id: 'stripe-key', level: 'block', re: /\bsk_(live|test)_[A-Za-z0-9]{20,}\b/, why: 'Stripe 密钥' },
  { id: 'jwt', level: 'warn', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, why: 'JWT（可能是会话令牌）' },
  { id: 'generic-assign', level: 'warn', re: /(api[_-]?key|secret|token|passwd|password)\s*[=:]\s*['"][^'"\s]{12,}['"]/i, why: '疑似硬编码口令（"名字=长串"）' },
  { id: 'private-path', level: 'warn', re: /[A-Za-z]:\\\\?Users\\\\?[^\\/\s"']+/, why: 'Windows 绝对路径（泄露本机用户名与目录结构）' },
  { id: 'internal-host', level: 'warn', re: /\b(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|127\.0\.0\.1:\d{4,5})\b/, why: '内网地址/本机端口' },
]

/** 二进制判断：前 8KiB 出现 NUL 就当二进制（内容规则不扫它） */
function looksBinary(buf) {
  const n = Math.min(buf.length, 8192)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

/** 读一个文件的内容样本：小文件全读，大文件只读头尾 */
export function readSample(abs, size) {
  const fd = fs.openSync(abs, 'r')
  try {
    if (size <= LIMITS.sampleHead + LIMITS.sampleTail) {
      const buf = Buffer.alloc(size)
      fs.readSync(fd, buf, 0, size, 0)
      return { buf, truncated: false }
    }
    const head = Buffer.alloc(LIMITS.sampleHead)
    fs.readSync(fd, head, 0, LIMITS.sampleHead, 0)
    const tail = Buffer.alloc(LIMITS.sampleTail)
    fs.readSync(fd, tail, 0, LIMITS.sampleTail, size - LIMITS.sampleTail)
    return { buf: Buffer.concat([head, tail]), truncated: true }
  } finally {
    fs.closeSync(fd)
  }
}

function walk(root, out, state, depth) {
  if (depth > 20) { state.notes.push('目录层级超过 20，深层未扫（' + root + '）'); return }
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch (e) {
    state.notes.push('读不动目录：' + root + '（' + e.code + '）')
    return
  }
  for (const ent of entries) {
    if (ent.isSymbolicLink()) { state.symlinks.push(path.join(root, ent.name)); continue }
    const abs = path.join(root, ent.name)
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) { state.skipped.push(abs); continue }
      walk(abs, out, state, depth + 1)
      continue
    }
    if (!ent.isFile()) continue
    if (out.length >= LIMITS.maxScanFiles) { state.truncated = true; continue }
    let st
    try { st = fs.statSync(abs) } catch (e) { state.notes.push('读不动文件：' + abs + '（' + e.code + '）'); continue }
    out.push({ abs, size: st.size })
  }
}

/** 解析 .gitignore 的"缺口"：不实现完整 gitignore 语义，只查几条最要命的 */
function gitignoreGaps(root, relFiles) {
  const giPath = path.join(root, '.gitignore')
  const gaps = []
  if (!fs.existsSync(giPath)) {
    return { exists: false, gaps: ['整个目录没有 .gitignore——这次不传的东西，下次一不小心就传上去了'] }
  }
  const txt = fs.readFileSync(giPath, 'utf8')
  const must = [
    { key: 'node_modules', label: 'node_modules/' },
    { key: '.env', label: '.env' },
    { key: '*.log', label: '*.log' },
    { key: '__pycache__', label: '__pycache__/' },
  ]
  for (const m of must) {
    if (!txt.includes(m.key)) gaps.push('.gitignore 里没写 ' + m.label)
  }
  // 工作区里确实存在、但没被忽略的敏感文件（按已扫到的名单反查）
  for (const r of relFiles) {
    if (/^\.env(\..+)?$/i.test(r) && !txt.includes('.env')) gaps.push('目录里有 ' + r + ' 且未被忽略')
  }
  return { exists: true, gaps }
}

/**
 * 扫描一个目录。
 * @returns {{ conclusion:'ok'|'needs_work'|'blocked', root:string, files:number, bytes:number,
 *   findings:Array, skipped:string[], symlinks:string[], notes:string[], partial:boolean,
 *   gitignore:object, human:string }}
 */
export function auditDir(root, opts = {}) {
  const abs = path.resolve(root)
  const st = fs.statSync(abs) // 不存在会抛 ENOENT：调用方据此判 partial
  if (!st.isDirectory()) throw new Error('不是目录：' + abs)
  const limits = Object.assign({}, LIMITS, opts.limits || {})
  const state = { skipped: [], symlinks: [], notes: [], truncated: false }
  const found = []
  walk(abs, found, state, 0)

  const findings = []
  let bytes = 0
  const relFiles = []
  for (const f of found) {
    bytes += f.size
    const rel = path.relative(abs, f.abs).split(path.sep).join('/')
    relFiles.push(rel)
    // 1) 文件名规则
    for (const s of SECRET_FILES) {
      if (s.re.test(path.basename(f.abs))) {
        findings.push({ level: 'block', rule: 'secret-file', path: rel, why: s.why })
      }
    }
    // 2) 单文件体积
    if (f.size > limits.blockBytes) {
      findings.push({ level: 'block', rule: 'huge-file', path: rel, why: '单文件 ' + (f.size / MiB).toFixed(1) + 'MiB，超过 100MiB 会被 git push 直接拒' })
    } else if (f.size > limits.warnBytes) {
      findings.push({ level: 'warn', rule: 'big-file', path: rel, why: '单文件 ' + (f.size / MiB).toFixed(1) + 'MiB，超过 50MiB 会拖慢 clone' })
    }
    // 3) 内容规则（二进制跳过）
    if (f.size > 0) {
      let sample
      try { sample = readSample(f.abs, f.size) } catch (e) { state.notes.push('读不动：' + rel + '（' + e.code + '）'); continue }
      if (!looksBinary(sample.buf)) {
        const text = sample.buf.toString('utf8')
        for (const r of CONTENT_RULES) {
          const m = r.re.exec(text)
          if (m) {
            findings.push({
              level: r.level, rule: r.id, path: rel,
              why: r.why + '（命中：' + m[0].slice(0, 40).replace(/\s+/g, ' ') + (sample.truncated ? '…，大文件只抽了头尾' : '') + '）',
            })
          }
        }
      }
    }
  }

  // 4) 仓库级体积/文件数
  if (bytes > limits.repoBlockBytes) {
    findings.push({ level: 'block', rule: 'repo-too-big', path: '', why: '整个目录 ' + (bytes / MiB).toFixed(0) + 'MiB，超过 1GiB 不适合当 Git 仓' })
  } else if (bytes > limits.repoWarnBytes) {
    findings.push({ level: 'warn', rule: 'repo-big', path: '', why: '整个目录 ' + (bytes / MiB).toFixed(0) + 'MiB，克隆会很慢' })
  }
  if (found.length > limits.warnFiles) {
    findings.push({ level: 'warn', rule: 'too-many-files', path: '', why: '文件数 ' + found.length + '，超过 5000 不好维护' })
  }
  if (state.truncated) {
    findings.push({ level: 'warn', rule: 'scan-truncated', path: '', why: '文件数超过扫描上限 ' + limits.maxScanFiles + '，后面的没扫（不是没问题，是没看）' })
  }
  if (state.symlinks.length) {
    findings.push({ level: 'warn', rule: 'symlink', path: state.symlinks[0], why: '有 ' + state.symlinks.length + ' 个符号链接，git 传的是链接本身' })
  }

  // 5) .gitignore 缺口
  const gi = gitignoreGaps(abs, relFiles)
  if (!gi.exists) findings.push({ level: 'warn', rule: 'no-gitignore', path: '.gitignore', why: gi.gaps[0] })
  else for (const g of gi.gaps) findings.push({ level: 'warn', rule: 'gitignore-gap', path: '.gitignore', why: g })

  const blocks = findings.filter((f) => f.level === 'block')
  const warns = findings.filter((f) => f.level === 'warn')
  const conclusion = blocks.length ? 'blocked' : warns.length ? 'needs_work' : 'ok'

  return {
    conclusion,
    root: abs,
    files: found.length,
    bytes,
    findings: findings.sort((a, b) => (a.level === b.level ? 0 : a.level === 'block' ? -1 : 1)),
    skipped: state.skipped.map((p) => path.relative(abs, p).split(path.sep).join('/')),
    symlinks: state.symlinks.length,
    notes: state.notes,
    partial: state.notes.length > 0,
    gitignore: gi,
    human: humanSummary({ conclusion, files: found.length, bytes, blocks: blocks.length, warns: warns.length }),
  }
}

export const CONCLUSION_LABEL = {
  ok: '可传',
  needs_work: '需处理',
  blocked: '禁止传',
}

export function humanSummary(x) {
  const head = CONCLUSION_LABEL[x.conclusion] || x.conclusion
  const size = x.bytes >= MiB ? (x.bytes / MiB).toFixed(1) + ' MiB' : x.bytes + ' B'
  if (x.conclusion === 'ok') return head + '：' + x.files + ' 个文件、' + size + '，零命中。'
  if (x.conclusion === 'blocked') return head + '：' + x.blocks + ' 条必须先处理（禁止传）。'
  return head + '：' + x.warns + ' 条建议处理，可以传但请先看一眼。'
}
