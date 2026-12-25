/**
 * 刷新访问令牌（借鉴 gh CLI 的 `--expiring` 路线，2026-12-24 维护者「我们也借鉴成熟方案」）。
 *
 * 背景：OAuth App 一旦勾了「Expire user access tokens」，设备码换来的 access_token 会带
 * `expires_in` 与 `refresh_token`。gh 的做法是：令牌快过期/已 401 时，用 refresh_token 换新，
 * **并且每次都把新 refresh_token 一起存回去**（GitHub 每次刷新都会轮换 refresh_token，老的立即作废）。
 *
 * 这条模块只做一件事：把「换新 + 存回去」封装成一次调用；它不判断该不该刷新，由调用方在拿到 401 时决定。
 * 不联网就没法刷新——所以失败时**绝不删旧令牌**，只回报原因，让面板提示「重新登录」。
 */
import { resolveToken, resolveRefresh, setToken } from './gh_auth.mjs'

export const TOKEN_URL = 'https://github.com/login/oauth/access_token'

function fd(obj) {
  const p = new URLSearchParams()
  for (const k of Object.keys(obj)) {
    const v = obj[k]
    if (v === undefined || v === null || v === '') continue
    p.append(k, String(v))
  }
  return p
}

/**
 * 用 refresh_token 换一对新令牌。
 * @param {{ctx:object, clientId:string, fetchImpl?:Function}} opts
 * @returns {Promise<{ok:true, token:string, refreshed:boolean} | {ok:false, error:string, fatal:boolean}>}
 */
export async function refreshAccess(opts) {
  const o = opts || {}
  const fetchImpl = o.fetchImpl || (typeof fetch === 'function' ? fetch : null)
  if (!fetchImpl) return { ok: false, error: '这个运行环境没有 fetch，无法刷新令牌', fatal: false }
  const clientId = String(o.clientId || '').trim()
  if (!clientId) return { ok: false, error: '没有 Client ID，无法刷新令牌', fatal: true }

  let refresh = ''
  try { refresh = (await resolveRefresh(o.ctx)) || '' } catch { refresh = '' }
  if (!refresh) {
    const t = await resolveToken(o.ctx)
    if (t && t.token) return { ok: true, token: t.token, refreshed: false }
    return { ok: false, error: '没有可用的 refresh_token，只能重新登录一次', fatal: true }
  }

  let res
  try {
    res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: fd({ client_id: clientId, grant_type: 'refresh_token', refresh_token: refresh }).toString(),
    })
  } catch (e) {
    return { ok: false, error: '网络失败，令牌没换到：' + ((e && e.message) || String(e)), fatal: false }
  }
  let json = null
  try { json = await res.json() } catch (_) { json = null }
  if (!json || !json.access_token) {
    const code = String((json && json.error) || '')
    const why = String((json && (json.error_description || json.error)) || ('GitHub 返回 ' + (res && res.status)))
    // invalid_grant = refresh 已失效（撤销/过期/轮换后被替换），只能重新登录
    // 只在「错误码」上判，descripiton 里可能只写人话（GitHub 的实际返回就是 description 更细）
    const fatal = /invalid_grant|bad_refresh_token|unsupported_grant_type/i.test(code) ||
      /invalid_grant|bad_refresh_token|unsupported_grant_type/i.test(why)
    const shown = code && code !== why ? code + '：' + why : why
    return { ok: false, error: '刷新失败：' + shown, fatal }
  }

  const stored = await setToken(o.ctx, json.access_token, { refresh: json.refresh_token, expiresIn: json.expires_in })
  if (!stored || stored.ok !== true) {
    return { ok: false, error: '换到了新令牌但存不进去：' + ((stored && stored.error) || '凭据服务拒绝'), fatal: false }
  }
  return { ok: true, token: String(json.access_token), refreshed: true }
}
