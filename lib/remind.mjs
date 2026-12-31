/**
 * dsh-star-curator — 开发借鉴提醒 · 宿主适配层（方案/20 §八 第 4 步）
 *
 * 只挂宿主公开钩子 `ctx.on('agent/pre-step', (payload, next) => ...)`：
 *   · 先 `const decision = await next()`；next() 的异常原样透传，不吞
 *   · 自己的逻辑全部包在 try/catch 里，失败 `return decision`（已 await 的那份），不再调 next
 *   · 只展开追加 `decision.messages`（不读 payload.messages，防自循环）；消息 source.kind 固定
 *   · 只在 step===1 且 decision 里有 source.kind==='user' 的用户文本时评估
 *   · 同 turn:step 只评估一次；同一仓库一会话只递一次；没有新过闸 → 原样返回 decision
 *   · 开关 devBorrowHint 从 panel_settings 读一行（缓存 TTL 30s，POST /settings 后立即失效）；
 *     关掉 / 读不到 → 不读收藏库、不读项目文件、不注入
 *   · 只读连接（immutable=1；有未落盘 WAL 时拷到临时目录读，状态根零写入）；绝不建库
 *   · 项目画像白名单：README / AGENTS / package.json / 顶层目录名；拒符号链接、realpath 限 cwd、跳 UNC
 *   · 内存计数（注入次数 / 异常次数 / 最大耗时 / 最近注入会话）；不写库、不写文件、不落盘
 *   · 同会话连续 3 次异常 → 本会话停用，下个会话自动恢复
 */
import { statSync, existsSync, mkdtempSync, copyFileSync, rmSync } from 'node:fs'
import { readFile, readdir, lstat, realpath } from 'node:fs/promises'
import { join, sep, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { buildIndex, evaluate, renderHint, DEFAULT_CONFIG, mergeConfig } from './borrow_core.mjs'

export const HOOK_SOURCE = 'dsh-star-curator:borrow-hint'
export const SETTINGS_KEY = 'devBorrowHint'
export const SETTINGS_TTL_MS = 30000
export const MAX_CONSECUTIVE_ERRORS = 3
export const READ_TIMEOUT_MS = 100
export const LIMITS = { readme: 16 * 1024, agents: 16 * 1024, pkg: 64 * 1024, dirs: 40, profileChars: 6000, queryChars: 6000 }

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'coverage', '__pycache__', '.venv', 'venv', '.cache', '.idea', '.vscode'])

function isUnc(p) {
  const s = String(p || '')
  return s.startsWith('\\\\') || s.startsWith('//')
}

function withinDir(root, target) {
  const r = root.endsWith(sep) ? root : root + sep
  return target === root || target.startsWith(r)
}

/**
 * 读项目画像（只读、白名单、拒 symlink、限 cwd 内、跳 UNC、单文件与总长度上限）。
 * 任何一项读不到/超时都只是少一段，不抛给宿主。
 */
export async function readProjectProfile(cwd, opts = {}) {
  const timeoutMs = opts.timeoutMs || READ_TIMEOUT_MS
  const out = { hasProfile: false, text: '', parts: [] }
  if (!cwd || typeof cwd !== 'string' || isUnc(cwd)) return out
  const signal = AbortSignal.timeout(timeoutMs)
  let realCwd
  try { realCwd = await realpath(cwd, { signal }) } catch (_) { return out }
  let entries = []
  try { entries = await readdir(realCwd, { withFileTypes: true, signal }) } catch (_) { return out }

  const safeRead = async (name, cap) => {
    const p = join(realCwd, name)
    try {
      const st = await lstat(p, { signal })
      if (st.isSymbolicLink() || !st.isFile()) return ''
      if (st.size > cap) return ''
      const rp = await realpath(p, { signal })
      if (!withinDir(realCwd, rp)) return ''
      const buf = await readFile(rp, { signal })
      return buf.toString('utf8')
    } catch (_) { return '' }
  }

  const lower = new Map(entries.map((e) => [e.name.toLowerCase(), e]))
  // README：优先 README.md，其次 README
  let readme = ''
  for (const cand of ['README.md', 'README']) {
    const e = lower.get(cand.toLowerCase())
    if (e && e.isFile() && !e.isSymbolicLink()) { readme = await safeRead(e.name, LIMITS.readme); if (readme) break }
  }
  if (readme) {
    const head = readme.replace(/\r/g, '').slice(0, 2000).replace(/\s+/g, ' ').trim()
    out.parts.push(head)
    out.hasProfile = true
  }
  // package.json：只取 name/description/keywords/dependencies 名字
  const pkgEntry = lower.get('package.json')
  if (pkgEntry && pkgEntry.isFile() && !pkgEntry.isSymbolicLink()) {
    const raw = await safeRead(pkgEntry.name, LIMITS.pkg)
    if (raw) {
      try {
        const j = JSON.parse(raw)
        const bits = []
        if (j && typeof j.name === 'string') bits.push(j.name)
        if (j && typeof j.description === 'string') bits.push(j.description)
        if (j && Array.isArray(j.keywords)) bits.push(j.keywords.filter((k) => typeof k === 'string').join(' '))
        for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
          const d = j && j[field]
          if (d && typeof d === 'object') bits.push(Object.keys(d).slice(0, 60).join(' '))
        }
        const t = bits.join(' ').replace(/\s+/g, ' ').trim()
        if (t) { out.parts.push(t); out.hasProfile = true }
      } catch (_) { /* 坏 JSON 降级：忽略 package.json，其它段照读 */ }
    }
  }
  // AGENTS.md
  const agEntry = lower.get('agents.md')
  if (agEntry && agEntry.isFile() && !agEntry.isSymbolicLink()) {
    const raw = await safeRead(agEntry.name, LIMITS.agents)
    if (raw) {
      const t = raw.replace(/\r/g, '').slice(0, 1500).replace(/\s+/g, ' ').trim()
      if (t) { out.parts.push(t); out.hasProfile = true }
    }
  }
  // 顶层目录名
  const dirs = []
  for (const e of entries) {
    if (dirs.length >= LIMITS.dirs) break
    if (!e.isDirectory() || e.isSymbolicLink()) continue
    if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue
    if (!/^[\w\u4e00-\u9fa5.-]{1,40}$/.test(e.name)) continue
    dirs.push(e.name)
  }
  if (dirs.length) { out.parts.push(dirs.join(' ')); out.hasProfile = true }
  out.text = out.parts.join('\n').slice(0, LIMITS.profileChars)
  return out
}

/** 只读打开收藏库：无 WAL 用 immutable=1；有 WAL 拷到临时目录读（状态根零写入）。 */
function openHookDb(dbPath) {
  if (!dbPath || typeof dbPath !== 'string' || !existsSync(dbPath)) return null
  let st
  try { st = statSync(dbPath) } catch (_) { return null }
  let walSize = 0
  let walMtime = 0
  try { const ws = statSync(dbPath + '-wal'); walSize = ws.size; walMtime = ws.mtimeMs } catch (_) {}
  const key = [dbPath, st.mtimeMs, st.size, walMtime, walSize].join('|')
  let tmpDir = null
  let db
  try {
    if (!walSize) {
      db = new DatabaseSync(pathToFileURL(dbPath).href + '?immutable=1', { readOnly: true })
    } else {
      tmpDir = mkdtempSync(join(tmpdir(), 'dsh-star-borrow-'))
      const tmpDb = join(tmpDir, 'star_ledger.db')
      copyFileSync(dbPath, tmpDb)
      copyFileSync(dbPath + '-wal', tmpDb + '-wal')
      db = new DatabaseSync(tmpDb, { readOnly: true })
    }
    db.prepare('SELECT 1').get()
  } catch (_) {
    try { if (db) db.close() } catch (_) {}
    if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }) } catch (_) {} }
    return null
  }
  const cleanup = () => {
    try { db.close() } catch (_) {}
    if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }) } catch (_) {} }
  }
  return { key, db, cleanup }
}

/** 从只读库读星标仓（只取需要的列；旧库缺 archived 列时按 0 处理）。 */
export function readCorpus(db) {
  let facts = []
  try {
    const hasArch = db.prepare('PRAGMA table_info(repo_facts)').all().some((c) => c.name === 'archived')
    facts = db.prepare('SELECT repo_id,full_name,category,value_level,description,user_note,topics,language' + (hasArch ? ',archived' : '') + ' FROM repo_facts WHERE COALESCE(starred,1)=1 ORDER BY full_name').all()
    if (!hasArch) facts = facts.map((f) => Object.assign({}, f, { archived: 0 }))
  } catch (_) { facts = [] }
  const tagsBy = new Map()
  try {
    for (const r of db.prepare('SELECT repo_id, tag FROM repo_tags').all()) {
      const k = Number(r.repo_id)
      if (!tagsBy.has(k)) tagsBy.set(k, [])
      tagsBy.get(k).push(String(r.tag))
    }
  } catch (_) { /* 没有 repo_tags 表：按无标签降级 */ }
  return facts.map((f) => {
    let topics = []
    try { topics = JSON.parse(f.topics || '[]') } catch (_) { topics = [] }
    return {
      repo_id: Number(f.repo_id),
      full_name: String(f.full_name || ''),
      category: f.category || '',
      value_level: f.value_level || '',
      description: f.description || '',
      user_note: f.user_note || '',
      topics: Array.isArray(topics) ? topics : [],
      language: f.language || '',
      archived: f.archived ? 1 : 0,
      tags: tagsBy.get(Number(f.repo_id)) || [],
    }
  })
}

/** 读开关一行（缓存 TTL 30s）。返回 {on:boolean, ok:boolean}；读不到 → fail-closed（on:false）。 */
function readSwitchFromDb(db) {
  try {
    const row = db.prepare('SELECT value FROM panel_settings WHERE key=?').get(SETTINGS_KEY)
    if (row == null) return { on: true, ok: true } // 没写过 = 默认开（SETTINGS_SPEC def:1）
    const v = String(row.value)
    return { on: v === '1' || v === 'true', ok: true }
  } catch (_) {
    return { on: false, ok: false } // 表没有/读失败 → 不注入
  }
}

/**
 * 创建钩子处理器。
 * @param {Object} opts { getDbPath: () => string, config?: object, now?: () => number, profileReader?: Function, timeoutMs?: number }
 */
export function createRemind(opts = {}) {
  const getDbPath = typeof opts.getDbPath === 'function' ? opts.getDbPath : () => ''
  const config = mergeConfig(opts.config || {})
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const profileReader = typeof opts.profileReader === 'function' ? opts.profileReader : readProjectProfile
  const timeoutMs = opts.timeoutMs || READ_TIMEOUT_MS

  const sessions = new Map() // sessionId -> {seen:Set, delivered:Set, errors:number, disabled:boolean}
  const stats = { injections: 0, errors: 0, maxMs: 0, lastSession: null, skipped: { off: 0, noIntent: 0, noHit: 0, dedupe: 0, noDb: 0 } }
  let settingsCache = { at: -Infinity, dbPath: null, on: null }
  let dbCache = null // {key, db, cleanup, index}

  const invalidateSettings = () => { settingsCache = { at: -Infinity, dbPath: null, on: null } }
  const close = () => {
    if (dbCache) { try { dbCache.cleanup() } catch (_) {} ; dbCache = null }
  }

  function getSessionState(sessionId) {
    let s = sessions.get(sessionId)
    if (!s) { s = { seen: new Set(), delivered: new Set(), errors: 0, disabled: false }; sessions.set(sessionId, s) }
    return s
  }

  function currentDb() {
    const p = getDbPath()
    const opened = openHookDb(p)
    if (!opened) { close(); return null }
    if (dbCache && dbCache.key === opened.key) { opened.cleanup(); return dbCache }
    close()
    dbCache = { key: opened.key, db: opened.db, cleanup: opened.cleanup, index: null }
    return dbCache
  }

  /** 索引按需构建：开关关着时只读开关那一行，不读收藏语料、不建索引 */
  function ensureIndex(c) {
    if (c.index) return c.index
    try {
      const idx = buildIndex(readCorpus(c.db), { tagVocab: opts.tagVocab })
      c.index = idx && idx.N ? idx : null
    } catch (_) { c.index = null }
    return c.index
  }

  function switchState() {
    const p = getDbPath()
    const t = now()
    if (settingsCache.on != null && settingsCache.dbPath === p && t - settingsCache.at < SETTINGS_TTL_MS) return settingsCache.on
    const c = currentDb()
    if (!c) { settingsCache = { at: t, dbPath: p, on: false }; return false }
    const sw = readSwitchFromDb(c.db)
    settingsCache = { at: t, dbPath: p, on: sw.on }
    return sw.on
  }

  function extractUserText(decision) {
    const msgs = Array.isArray(decision && decision.messages) ? decision.messages : []
    const texts = []
    for (const m of msgs) {
      if (!m || m.role !== 'user') continue
      const kind = m.source && m.source.kind
      if (kind !== 'user') continue // 只认真正的用户消息（排除插件注入/子代理/工具结果/自己的消息）
      const content = Array.isArray(m.content) ? m.content : []
      for (const b of content) if (b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) texts.push(b.text)
    }
    return texts.join('\n').trim()
  }

  async function maybeInject(payload, decision) {
    if (!decision || decision.kind !== 'enter') return null
    if (!payload || payload.step !== 1) return null
    const userText = extractUserText(decision)
    if (!userText) return null
    const header = payload.agent && payload.agent.session && payload.agent.session.header ? payload.agent.session.header : {}
    const sessionId = String(header.id || 'unknown')
    const st = getSessionState(sessionId)
    if (st.disabled) { stats.skipped.dedupe++; return null }
    const stepKey = String(payload.turn != null ? payload.turn : '') + ':' + String(payload.step)
    if (st.seen.has(stepKey)) { stats.skipped.dedupe++; return null }
    st.seen.add(stepKey)
    if (!switchState()) { stats.skipped.off++; return null }
    const started = now()
    const c = currentDb()
    const idx = c ? ensureIndex(c) : null
    if (!idx) { stats.skipped.noDb++; return null }
    // 两段式评估（2027-01-01 技术深入 A/B，方案/22）：
    //   ① 先用当前用户消息单独评估——不把项目画像拼进 BM25 查询（实测：拼 200 字画像精度 97%→92%；
    //      拼长画像（README+AGENTS+package.json）把消息挤出 6000 字上限，精度掉到 0% 且全是噪声）。
    //   ② 只有①因「无开发意图」被跳过（「继续」「好的」这类回合）且有项目画像时，才读画像、用「消息+画像」再评估一次。
    //      ①评估过但没命中 → 不回退画像（宁可不报，不拿项目级噪声凑数）；画像读取也因此只在需要时才发生。
    const ev1 = evaluate(idx, userText, config, { hasProfile: false })
    let ev = ev1
    let query = userText
    if (ev1.skipped === 'no-dev-intent') {
      let profile = { hasProfile: false, text: '' }
      try {
        const cwd = header.cwd || header.workspace || ''
        if (cwd) profile = await profileReader(cwd, { timeoutMs })
      } catch (_) { profile = { hasProfile: false, text: '' } }
      if (now() - started > timeoutMs * 3) return null
      if (profile.hasProfile && profile.text) {
        const q2 = [userText, profile.text].join('\n').slice(0, LIMITS.queryChars)
        const ev2 = evaluate(idx, q2, config, { hasProfile: true })
        if (ev2.delivered && ev2.delivered.length) { ev = ev2; query = q2 }
      }
    }
    if (!ev.delivered || !ev.delivered.length) { stats.skipped.noHit++; return null }
    const fresh = ev.delivered.filter((e) => !st.delivered.has(e.full))
    if (!fresh.length) { stats.skipped.noHit++; return null }
    const freshSet = new Set(fresh.map((e) => e.full))
    const groups = {}
    for (const rel of Object.keys(ev.groups)) groups[rel] = ev.groups[rel].filter((e) => freshSet.has(e.full))
    const hint = renderHint(query, { groups }, idx)
    if (!hint.text || !hint.count) { stats.skipped.noHit++; return null }
    const msg = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: hint.text }],
      source: { kind: HOOK_SOURCE, form: 'borrow-hint' },
    }
    for (const e of fresh) st.delivered.add(e.full)
    st.errors = 0
    stats.injections++
    stats.lastSession = sessionId
    const ms = now() - started
    if (ms > stats.maxMs) stats.maxMs = ms
    return { ...decision, messages: [...(decision.messages || []), msg] }
  }

  /** 宿主钩子本体：next() 异常透传；自己的异常只记数并返回已 await 的 decision。 */
  async function preStep(payload, next) {
    const decision = await next()
    try {
      const out = await maybeInject(payload, decision)
      return out || decision
    } catch (e) {
      stats.errors++
      try {
        const header = payload && payload.agent && payload.agent.session && payload.agent.session.header ? payload.agent.session.header : {}
        const st = getSessionState(String(header.id || 'unknown'))
        st.errors++
        if (st.errors >= MAX_CONSECUTIVE_ERRORS) st.disabled = true
      } catch (_) {}
      return decision
    }
  }

  return {
    preStep,
    invalidateSettings,
    close,
    stats,
    _sessions: sessions,
    _config: config,
    _openDb: () => dbCache,
  }
}

/**
 * 注册到宿主 ctx：先探测 typeof ctx.on === 'function'，没有就静默降级（不抛）。
 * 返回 dispose 函数（或 null）。
 */
export function registerBorrowHook(ctx, opts = {}) {
  try {
    if (!ctx || typeof ctx.on !== 'function') return null
    const remind = createRemind(opts)
    const off = ctx.on('agent/pre-step', (payload, next) => remind.preStep(payload, next))
    const dispose = () => {
      try { if (typeof off === 'function') off() } catch (_) {}
      try { remind.close() } catch (_) {}
    }
    dispose.remind = remind
    return dispose
  } catch (_) {
    return null
  }
}

export { DEFAULT_CONFIG }
