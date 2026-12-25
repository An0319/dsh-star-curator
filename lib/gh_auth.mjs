/**
 * D8-19-7：登录与凭据
 *
 * 规矩（维护者 2026-12-24 定的，逐条对应下方实现）：
 *   ① 主路＝fine-grained PAT（只勾 Metadata:read + Contents:read，限自己所有仓）；
 *   ② 快捷路＝本机已有的 gh 登录态：**不读 gh 的凭据文件**（那是密钥目录，M5 红线），
 *      只认 ambient 环境变量（`GH_TOKEN` / `GITHUB_TOKEN`）——用户 `gh auth token` 出来的值
 *      放进环境变量，就是同一个东西，但走的是"用户主动给"，不是"AI 去翻"；
 *   ③ 令牌只存宿主凭据服务（`ctx.credentials`），**不写本地库、不写日志**；
 *   ④ 前端/日志/错误一律只见**占位编码**（`{{secret:D8_GH_TOKEN}}`），不露任何真值片段。
 *      D8-22 追加（维护者 2026-12-24）：「就算挡不住专门来拿，也要用占位编码做脱敏处理」——
 *      末四位也是真值字符，能拼、能对、能进截图；占位编码只说明「有/没有、是哪一把」，
 *      连一个真字符都不带（维护者 2026-12-24：挡不住专程来拿，也要脱敏）。
 *
 * 本模块是纯逻辑：不 import 任何数据库、不联网、不打日志（打码函数只返回字符串）。
 */

/** 主引用名：credential 服务的托管存储优先，ambient 环境变量兜底 */
export const CRED_REF = 'D8_GH_TOKEN'

import * as SEAL from './secret_seal.mjs'

/**
 * D8-22-8：落盘优先级 = 口令保险箱 → 宿主凭据服务（明文 YAML）→ ambient 环境变量。
 * 保险箱只在「维护者启用过」时存在（`secret.vault` 文件在 = 已启用）；启用后没解锁就取不到令牌，
 * 这时如实报 locked，绝不偷偷回落到明文那份。
 */
async function vaultState() {
  const exists = await SEAL.vaultExists()
  return { exists, unlocked: exists && SEAL.isUnlocked() }
}

export async function vaultStatus(ctx) {
  const st = await vaultState()
  let remembered = false
  if (ctx) {
    const creds = credsOf(ctx)
    if (creds) {
      try {
        const r = await creds.resolve(PASS_REF)
        remembered = !!(r && typeof r.value === 'string' && r.value)
      } catch { remembered = false }
    }
  }
  return { enabled: st.exists, unlocked: st.unlocked, remembered }
}

/** 把口令交给宿主凭据服务保管（勾了「在这台机器上记住口令」时用） */
export async function rememberPass(ctx, pass) {
  const creds = credsOf(ctx)
  if (!creds) return { ok: false, error: '宿主凭据服务不可用' }
  try {
    await creds.set(PASS_REF, String(pass || ''))
    return { ok: true }
  } catch (e) {
    return { ok: false, error: sanitizeForLog((e && e.message) || e) }
  }
}

/** 忘掉记住的口令（手动上锁、重置保险箱、口令失效时都要清） */
export async function forgetPass(ctx) {
  const creds = credsOf(ctx)
  if (!creds) return { ok: true }
  try {
    await creds.unset(PASS_REF)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: sanitizeForLog((e && e.message) || e) }
  }
}

/**
 * 启动/首次取令牌前静默自动解锁：只有「保险箱存在 + 当前锁着 + 记住过口令」三件齐了才动手。
 * 口令错了就把它从凭据服务里删掉（不反复试错），交回人工输口令。
 * @returns {Promise<{ok:boolean, reason?:string, auto?:boolean}>}
 */
export async function autoUnlock(ctx) {
  if (!(await SEAL.vaultExists())) return { ok: false, reason: 'no-vault' }
  if (SEAL.isUnlocked()) return { ok: true, already: true }
  const creds = credsOf(ctx)
  if (!creds) return { ok: false, reason: 'no-creds' }
  let pass = ''
  try {
    const r = await creds.resolve(PASS_REF)
    pass = (r && typeof r.value === 'string') ? r.value : ''
  } catch { pass = '' }
  if (!pass) return { ok: false, reason: 'no-remembered-pass' }
  try { SEAL.unlock(pass) } catch { await forgetPass(ctx); return { ok: false, reason: 'bad-pass' } }
  const chk = await SEAL.readSession()
  if (!chk.ok) {
    // 解不开就把内存里那把错口令也撤掉：不能留下「unlocked=true 但读不出」的假解锁态。
    SEAL.lock()
    await forgetPass(ctx)
    return { ok: false, reason: 'bad-pass' }
  }
  return { ok: true, auto: true }
}

/**
 * 刷新令牌的引用名。只有「OAuth App 勾了令牌过期」时才会有值；
 * 它与 CRED_REF 同住在宿主凭据服务里，同样不进库、不进日志、界面不显示任何片段。
 */
export const REFRESH_REF = 'D8_GH_REFRESH'

/**
 * 「在这台机器上记住口令」的引用名：勾了这个，口令另存一份到宿主凭据服务，
 * DSH 重启后自动解锁保险箱——不会每次都逼你重输口令、更不会逼你重新登录 GitHub。
 * 代价说清楚：这份是**同一账户下的进程能读到**的（宿主凭据服务本身受系统级保护），
 * 所以它只防"文件被拷走/被别的账户看见"，不防"同一账户里的程序"。
 */
export const PASS_REF = 'D8_VAULT_PASS'

/** 快捷路引用名（用户自己把 `gh auth token` 的值放进环境变量时走这条） */
export const AMBIENT_REFS = ['GH_TOKEN', 'GITHUB_TOKEN']

/** GitHub 令牌形态（只做形态校验，不验证有效性——验真只在真请求里发生） */
export const TOKEN_SHAPE = /^(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|gho_[A-Za-z0-9]{30,}|ghu_[A-Za-z0-9]{30,}|ghs_[A-Za-z0-9]{30,})$/

export function looksLikeToken(v) {
  return typeof v === 'string' && TOKEN_SHAPE.test(v.trim())
}

/** 占位编码：唯一允许出现在前端/日志/错误信息里的形态，不携带任何真值字符 */
export function placeholderFor(ref) {
  const name = String(ref || CRED_REF).trim() || CRED_REF
  return '{{secret:' + name + '}}'
}

/** 通用占位（来源不明的令牌串，日志清洗用） */
export const SECRET_GENERIC = '{{secret}}'

/** 令牌一律换成占位编码：不取任何前缀/后缀片段 */
export function maskToken(v) {
  const t = String(v || '').trim()
  if (!t) return ''
  return placeholderFor(CRED_REF)
}

/** 日志/错误里过一遍：把任何像令牌的串换成通用占位编码 {{secret}} */
export function sanitizeForLog(text) {
  return String(text == null ? '' : text).replace(
    /(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|gho_[A-Za-z0-9]{30,}|ghu_[A-Za-z0-9]{30,}|ghs_[A-Za-z0-9]{30,})/g,
    SECRET_GENERIC,
  )
}

function credsOf(ctx) {
  if (!ctx) return null
  try {
    if (typeof ctx.get === 'function') {
      const c = ctx.get('credentials')
      if (c && typeof c.resolve === 'function') return c
    }
    if (ctx.credentials && typeof ctx.credentials.resolve === 'function') return ctx.credentials
  } catch { /* ignore */ }
  return null
}

/**
 * 解析当前可用令牌。调用方每次操作都重新调（credential 服务的语义就是"每次重解析"，
 * 这样用户换了令牌不用重启）。
 * @returns {Promise<{token:string, source:string, ref:string} | undefined>}
 */
export async function resolveToken(ctx) {
  // ① 口令保险箱（维护者启用后这里是唯一来源；锁着就返回 undefined，绝不回落明文）
  if (await SEAL.vaultExists()) {
    // 重启后自然是锁着的：若上次勾了「在这台机器上记住口令」，这里静默自动解锁，
    // 用户体感是"打开就能用"，不用再输口令、更不该被逼着重新登录一次 GitHub。
    if (!SEAL.isUnlocked()) await autoUnlock(ctx)
    const v = await SEAL.readSession()
    if (!v.ok) return undefined
    const tok = v.data && v.data[CRED_REF]
    if (typeof tok === 'string' && tok.trim()) return { token: tok.trim(), source: 'vault', ref: CRED_REF }
    return undefined
  }
  const creds = credsOf(ctx)
  if (!creds) return undefined
  // ② 宿主凭据服务
  try {
    const r = await creds.resolve(CRED_REF)
    if (r && typeof r.value === 'string' && r.value.trim()) {
      return { token: r.value.trim(), source: r.source || 'store', ref: CRED_REF }
    }
  } catch { /* ignore */ }
  // ③ ambient 环境变量
  for (const ref of AMBIENT_REFS) {
    let r
    try { r = await creds.resolve(ref) } catch { r = undefined }
    if (r && typeof r.value === 'string' && r.value.trim()) {
      return { token: r.value.trim(), source: 'ambient', ref }
    }
  }
  return undefined
}

/**
 * 取 refresh_token（没有就返回空串）。token 过期后这是唯一的续命手段，所以它也在凭据服务里。
 * @returns {Promise<string>}
 */
export async function resolveRefresh(ctx) {
  if (await SEAL.vaultExists()) {
    if (!SEAL.isUnlocked()) await autoUnlock(ctx)
    const v = await SEAL.readSession()
    if (!v.ok) return ''
    const rv = v.data && v.data[REFRESH_REF]
    return typeof rv === 'string' ? rv.trim() : ''
  }
  const creds = credsOf(ctx)
  if (!creds) return ''
  try {
    const r = await creds.resolve(REFRESH_REF)
    if (r && typeof r.value === 'string' && r.value.trim()) return r.value.trim()
  } catch { /* ignore */ }
  return ''
}

/**
 * 给前端看的登录态：有没有、从哪来、能不能改、占位编码（不含任何真值片段）。
 * 绝不包含完整令牌。
 */
export async function describeAuth(ctx) {
  const creds = credsOf(ctx)
  const resolved = await resolveToken(ctx)   // 先取令牌：这一步会尝试静默自动解锁
  const vs = await vaultStatus(ctx)
  const locked = !!(vs.enabled && !vs.unlocked)
  if (!creds) {
    return { available: false, configured: vs.enabled && vs.unlocked, locked, source: '', masked: '', writable: false, ref: CRED_REF, vault: vs }
  }
  let info
  try { info = await creds.describe(CRED_REF) } catch { info = undefined }
  return {
    available: true,
    configured: !!(info && info.configured) || !!resolved,
    source: resolved ? resolved.source : '',
    from: resolved ? resolved.ref : '',
    masked: resolved ? maskToken(resolved.token) : '',
    writable: !!(info ? info.writable : true),
    ref: CRED_REF,
    locked,
    ambientRefs: AMBIENT_REFS.slice(),
    vault: vs,
  }
}

/**
 * 启用保险箱：把当前凭据服务里的令牌搬进加密文件，然后把明文那份撤掉。
 * 口令不落盘——只在本进程内存里，锁一次或重启就没了。
 */
export async function enableVault(ctx, pass, opts) {
  const p = String(pass || '')
  if (p.length < 8) return { ok: false, error: '口令至少 8 位' }
  if (await SEAL.vaultExists()) return { ok: false, error: '保险箱已存在（要改口令先删掉 secret.vault）' }
  const cur = await resolveToken(ctx)
  SEAL.unlock(p)
  const obj = {}
  let moved = 0
  if (cur && cur.token && cur.source !== 'ambient') {
    obj[CRED_REF] = cur.token
    moved++
  }
  const rf = await resolveRefresh(ctx)
  if (rf) { obj[REFRESH_REF] = rf; moved++ }
  try {
    await SEAL.sealFile(obj, p)
  } catch (e) {
    SEAL.lock()
    return { ok: false, error: sanitizeForLog((e && e.message) || e) }
  }
  const creds = credsOf(ctx)
  if (creds) {
    try { await creds.unset(CRED_REF) } catch { /* ignore */ }
    try { await creds.unset(REFRESH_REF) } catch { /* ignore */ }
  }
  const remember = !(opts && opts.remember === false)
  const rem = remember ? await rememberPass(ctx, p) : { ok: false }
  const remembered = !!(remember && rem.ok)
  return {
    ok: true,
    moved,
    remembered,
    note: (moved ? '已把 ' + moved + ' 条密钥搬进保险箱，明文那份已撤' : '保险箱已建好（当时没有可搬的令牌，登录后会自动写进去）')
      + (!remember
          ? '；没有记住口令，重启 DSH 要回来输一次'
          : (remembered
              ? '；口令已记住，重启 DSH 自动解锁，不用再输一次'
              : '；口令没记住（' + (rem.error || '宿主凭据服务不可用') + '），重启 DSH 要回来输一次')),
  }
}

export async function unlockVault(pass, ctx) {
  if (!(await SEAL.vaultExists())) return { ok: false, error: '还没启用保险箱' }
  const p = String(pass || '')
  if (!p) return { ok: false, error: '口令不能为空' }
  try {
    await SEAL.unsealFile(p)
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) }
  }
  SEAL.unlock(p)
  // 手输过一次就记住它：下次重启自动解锁，免得又走一遍"以为掉登录 → 重新授权"
  if (ctx) {
    const rem = await rememberPass(ctx, p)
    if (!rem.ok) return { ok: true, remembered: false, note: '已解锁，但口令没记住（' + (rem.error || '宿主凭据服务不可用') + '），重启 DSH 要回来输一次' }
    return { ok: true, remembered: true }
  }
  return { ok: true, remembered: false }
}

export function lockVault() {
  SEAL.lock()
  return { ok: true }
}

/** 手动「立即上锁」：锁内存 + 忘掉记住的口令（否则重启又自动解开，跟没锁一样） */
export async function lockVaultAndForget(ctx) {
  SEAL.lock()
  const f = await forgetPass(ctx)
  if (!f.ok) return { ok: false, locked: true, remembered: true, error: '已上锁，但记住的口令没清掉：' + (f.error || '宿主凭据服务不可用') }
  return { ok: true, note: '已上锁，并忘掉这台机器上记住的口令；下次重启要手输口令' }
}

/**
 * D8-22-9 · 忘记口令的正规出口：口令丢了＝文件解不开，那就把密文**改名备份**（不删），
 * 清掉内存里的口令，回到「未启用」状态；之后重新登录一次即可。
 * 为什么备份而不删：万一维护者只是暂时想不起来，备份还在原地，日后有口令仍可解。
 */
export async function resetVault(ctx) {
  const file = SEAL.defaultVaultPath()
  const fs = await import('node:fs')
  const path = await import('node:path')
  SEAL.lock()
  await forgetPass(ctx)
  if (!fs.existsSync(file)) return { ok: true, reset: false, note: '本来就没有保险箱，无需重置' }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
  const backup = path.join(path.dirname(file), 'secret.vault.bak-' + stamp)
  try {
    fs.renameSync(file, backup)
  } catch (e) {
    return { ok: false, error: '备份失败，没动原文件：' + sanitizeForLog((e && e.message) || e) }
  }
  return {
    ok: true,
    reset: true,
    backup: path.basename(backup),
    note: '旧密文已改名备份，保险箱回到未启用。口令想不起来也没关系——现在点【用 GitHub 登录】重授权一次即可（GitHub 上那把旧授权会留在已授权应用列表里，需要的话在 GitHub 设置里撤掉）。',
  }
}

/**
 * D8-22-11 · 停用上锁：把令牌/refresh 退回宿主凭据服务（明文），忘掉记住的口令，
 * 再把 active 的 secret.vault 改名留档（不删）。整个过程按「可回滚」做：
 *   ① 先确认能读到明文、凭据服务可用；读不到/写不进就原样保留保险箱，绝不丢令牌；
 *   ② 明文写回成功后才改名密文；改名失败就回滚刚写的明文；
 *   ③ 忘口令失败就把密文改回来并回滚明文，恢复启用状态。
 * 停用不是「忘记口令」：口令丢了、保险箱解不开，应走 resetVault（那条才会丢令牌要求重登）。
 */
export async function disableVault(ctx) {
  const file = SEAL.defaultVaultPath()
  const fs = await import('node:fs')
  const path = await import('node:path')
  if (!(await SEAL.vaultExists())) {
    SEAL.lock()
    return { ok: true, disabled: false, moved: 0, remembered: false, note: '口令上锁本来就没启用，无需停用' }
  }
  if (!SEAL.isUnlocked()) {
    return { ok: false, error: '保险箱当前已上锁：请先输入口令解锁，再点停用上锁（否则密文解不开，令牌搬不回明文）' }
  }
  const cur = await SEAL.readSession()
  if (!cur.ok) {
    SEAL.lock()
    return { ok: false, error: '读不到保险箱明文，为避免丢令牌，本次没有停用：' + sanitizeForLog(cur.error || '解密失败') }
  }
  const data = cur.data || {}
  const token = typeof data[CRED_REF] === 'string' ? data[CRED_REF].trim() : ''
  const refresh = typeof data[REFRESH_REF] === 'string' ? data[REFRESH_REF].trim() : ''
  const creds = credsOf(ctx)
  if ((token || refresh) && !creds) {
    return { ok: false, error: '宿主凭据服务不可用：令牌没地方退回明文，保险箱保持原样' }
  }

  const snap = async (key) => {
    if (!creds) return ''
    try {
      const r = await creds.resolve(key)
      return r && typeof r.value === 'string' ? r.value : ''
    } catch { return '' }
  }
  const restorePlain = async (key, prev, wrote) => {
    if (!creds || !wrote) return
    try {
      if (prev) await creds.set(key, prev)
      else await creds.unset(key)
    } catch { /* 回滚尽力而为；原密文仍保留，令牌不会因回滚失败而消失 */ }
  }

  const prevToken = await snap(CRED_REF)
  const prevRefresh = await snap(REFRESH_REF)
  let wroteToken = false
  let wroteRefresh = false
  let moved = 0
  try {
    if (token) {
      await creds.set(CRED_REF, token)
      wroteToken = true
      moved++
    }
    if (refresh) {
      await creds.set(REFRESH_REF, refresh)
      wroteRefresh = true
      moved++
    }
    // 写后再读一遍确认明文真的可用了；任何一步失败都回滚，保险箱还是原样。
    if (token) {
      const chk = await creds.resolve(CRED_REF)
      if (!chk || chk.value !== token) throw new Error('令牌写回明文后校验不一致')
    }
  } catch (e) {
    await restorePlain(REFRESH_REF, prevRefresh, wroteRefresh)
    await restorePlain(CRED_REF, prevToken, wroteToken)
    return { ok: false, error: '退回明文失败，已回滚，保险箱保持原样：' + sanitizeForLog((e && e.message) || e) }
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')
  let backup = path.join(path.dirname(file), 'secret.vault.disabled-' + stamp)
  for (let n = 1; fs.existsSync(backup); n++) {
    backup = path.join(path.dirname(file), 'secret.vault.disabled-' + stamp + '-' + n)
  }
  try {
    fs.renameSync(file, backup)
  } catch (e) {
    await restorePlain(REFRESH_REF, prevRefresh, wroteRefresh)
    await restorePlain(CRED_REF, prevToken, wroteToken)
    return { ok: false, error: '旧密文改名归档失败，已回滚明文，保险箱保持原样：' + sanitizeForLog((e && e.message) || e) }
  }

  const prevPass = await snap(PASS_REF)
  const f = await forgetPass(ctx)
  if (!f.ok) {
    // 口令没清掉 = 停用不完整；把密文和明文都恢复回原状，绝不留下「一半停用」。
    try { if (!fs.existsSync(file)) fs.renameSync(backup, file) } catch { /* 保持备份，至少密文还在 */ }
    if (prevPass) { try { await creds.set(PASS_REF, prevPass) } catch { /* ignore */ } }
    await restorePlain(REFRESH_REF, prevRefresh, wroteRefresh)
    await restorePlain(CRED_REF, prevToken, wroteToken)
    return { ok: false, error: '记住的口令没清掉，已回滚，保险箱保持原样：' + (f.error || '宿主凭据服务不可用') }
  }
  SEAL.lock()
  return {
    ok: true,
    disabled: true,
    moved,
    remembered: false,
    backup: path.basename(backup),
    note: '已停用上锁：' + moved + ' 个凭据已退回宿主凭据存储（明文），并已忘掉记住的口令',
  }
}

/**
 * 存令牌（只进凭据服务）。形态不对直接拒，不写入任何地方。
 * @param {object} ctx
 * @param {string} value access_token（或 PAT）
 * @param {{refresh?:string, expiresIn?:number}} [grant] 设备码/刷新换来的附带授权信息；
 *        GitHub 每次刷新都会轮换 refresh_token，所以**每次**都要整只覆盖存回去
 */
export async function setToken(ctx, value, grant) {
  const creds = credsOf(ctx)
  const v = String(value || '').trim()
  if (!v) return { ok: false, error: '空令牌不写（要清空请用 unset）' }
  if (!looksLikeToken(v)) {
    return { ok: false, error: '形态不像 GitHub 令牌：fine-grained PAT 以 github_pat_ 开头，classic 以 ghp_ 开头' }
  }
  const r = grant && typeof grant.refresh === 'string' ? grant.refresh.trim() : ''
  // ① 口令保险箱已启用：只往保险箱写（必须先解锁）
  if (await SEAL.vaultExists()) {
    const cur = await SEAL.readSession()
    if (!cur.ok) return { ok: false, error: '保险箱未解锁，写不进去（先在面板里输入口令解锁）' }
    const next = { ...(cur.data || {}), [CRED_REF]: v }
    if (r) next[REFRESH_REF] = r
    const w = await SEAL.writeSession(next)
    if (!w.ok) return { ok: false, error: '保险箱写入失败：' + w.error }
    if (creds) {
      try { await creds.unset(CRED_REF) } catch { /* ignore */ }
      try { await creds.unset(REFRESH_REF) } catch { /* ignore */ }
    }
    return { ok: true, masked: maskToken(v), where: 'vault' }
  }
  if (!creds) return { ok: false, error: '宿主凭据服务不可用（ctx.credentials 未注入）' }
  try {
    await creds.set(CRED_REF, v)
    if (r) await creds.set(REFRESH_REF, r)
    return { ok: true, masked: maskToken(v), where: 'store' }
  } catch (e) {
    return { ok: false, error: sanitizeForLog((e && e.message) || e) }
  }
}

/** 清掉托管存储里的令牌（ambient 环境变量它管不着，如实说） */
export async function clearToken(ctx) {
  const creds = credsOf(ctx)
  const hasVault = await SEAL.vaultExists()
  if (!creds && !hasVault) return { ok: false, error: '宿主凭据服务不可用' }
  try {
    if (hasVault) {
      const cur = await SEAL.readSession()
      if (cur.ok) {
        const next = { ...(cur.data || {}) }
        delete next[CRED_REF]
        delete next[REFRESH_REF]
        await SEAL.writeSession(next)
      }
    }
    if (creds) {
      try { await creds.unset(CRED_REF) } catch { /* ignore */ }
      // 撤销就要撤干净：refresh_token 也是令牌，留着等于留了一把钥匙
      try { await creds.unset(REFRESH_REF) } catch { /* 没有就没有 */ }
    }
    const after = await resolveToken(ctx)
    return {
      ok: true,
      stillAvailableFrom: after ? after.source : '',
      note: after ? '托管存储已清空，但 ' + after.ref + ' 仍在环境里（那条只能你自己去环境里删）' : '',
    }
  } catch (e) {
    return { ok: false, error: sanitizeForLog((e && e.message) || e) }
  }
}

/** fine-grained PAT 该勾什么——写成给用户看的清单，不给"全勾了就行"这种懒建议 */
export const PAT_CHECKLIST = [
  'Repository access：Only select repositories → 勾你自己所有的仓（或 All repositories）',
  'Repository permissions：Metadata = Read-only（必勾，否则连仓列表都读不到）',
  'Repository permissions：Contents = Read-only（读私有仓的树与文件才需要）',
  '其余权限一律不勾：星标、建仓、删除这些写操作 D8 不做，勾了就是白送风险',
  'Expiration：不超过 90 天，到期这里会显示「未配置」，重贴一次即可',
]

export const PAT_NOTE = '令牌只进宿主凭据服务，不写本地库、不进日志；这一页只看得到占位编码 {{secret:D8_GH_TOKEN}}，连末四位都不露。'
