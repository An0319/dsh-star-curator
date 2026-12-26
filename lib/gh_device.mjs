/**
 * D8-21：GitHub 登录＝OAuth Device Flow（维护者 2026-12-24 定的体验）
 *
 * 目标体验（维护者原话）：点一下按钮 → 跳到 GitHub 授权页 → 我填那串码 → 回来就配好了。
 * 绝不把"去建一个令牌、回来粘贴"这种活交给用户。
 *
 * 流程（GitHub 官方 Device Flow，gh / VS Code CLI 走的同一套）：
 *   1) POST https://github.com/login/device/code  {client_id, scope}
 *      → {device_code, user_code, verification_uri, expires_in, interval}
 *   2) 用户在同一台/另一台设备打开 verification_uri，输入 user_code，点 Authorize
 *   3) 本模块按 interval 轮询 POST https://github.com/login/oauth/access_token
 *      {client_id, device_code, grant_type=urn:ietf:params:oauth:grant-type:device_code}
 *      → pending / slow_down / expired / denied / 成功（access_token）
 *   4) 成功值立刻交给宿主凭据服务（gh_auth.setToken），**不入库、不打日志、前端只见占位编码**
 *
 * 前提：需要 OAuth App 的 client_id（公开标识，不是密钥），且该 App 必须勾了 Enable Device Flow。
 * 本模块不联网、不 import 数据库：fetch 与 sleep 全部可注入，测试里用假实现。
 */

export const DEVICE_CODE_URL = 'https://github.com/login/device/code'
export const TOKEN_URL = 'https://github.com/login/oauth/access_token'
export const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
export const DEFAULT_SCOPE = 'repo'
/**
 * D8-22-1（维护者 2026-12-24）：「产品化就该默认用户是懒惰的」。
 * 发布版把作者自己的 OAuth App client_id 填在这里，用户点【用 GitHub 登录】就能直接跳授权页，
 * 一次都不用去建 App。client_id 是公开标识（不是密钥），写在源码里是安全且必要的。
 * 留空 = 回落到「引导用户在设置里贴一次」（本机自用形态）。
 */
/**
 * 内置的公共 Client ID（= 本插件作者注册的 OAuth App `dsh-star-curator`，属主 An0319）。
 *
 * 为什么可以公开：Device Flow 是「公共客户端」流程，**不需要 client_secret**，client_id 本身
 * 就是公开标识（gh CLI、VS Code 的 client_id 也都能从二进制里读出来）。用户各自授权、各自的
 * 令牌只存在各自机器的凭据服务里，所以「内置一个」不构成任何人的密钥泄露。
 * 设置里填了自己的 Client ID 时，那个优先（想隔离的人走这条路）。
 */
export const BUILTIN_CLIENT_ID = 'Ov23livC6Xyrb89DDW4G'
export const SCOPE_CHOICES = [
  { id: 'repo', label: '含私有仓（能读你所有私有仓的收藏）', warn: 'OAuth App 只有粗粒度：这是该账号所有私有仓的读写权限' },
  { id: 'public_repo', label: '只读公开仓（权限最小）', warn: '私有仓的收藏读不到' },
]

/** device_code 是短时凭据：只活在这个进程的内存里，落盘一律禁止 */
const FLOWS = new Map()

function nowMs() { return Date.now() }

function fd(params) {
  const p = new URLSearchParams()
  for (const k of Object.keys(params)) if (params[k] != null) p.set(k, String(params[k]))
  return p
}

function cleanClientId(v) {
  return String(v == null ? '' : v).trim()
}

export class DeviceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'DeviceError'
    this.code = code
  }
}

/**
 * 第一步：拿到 user_code 与 verification_uri。
 * @returns {Promise<{flow_id:string, user_code:string, verification_uri:string, expires_in:number, interval:number, scope:string}>}
 */
export async function startDeviceFlow(opts) {
  const o = opts || {}
  const clientId = cleanClientId(o.clientId)
  if (!clientId) {
    throw new DeviceError(2, '还没填 OAuth App 的 Client ID（设置 → GitHub 登录 → Client ID）')
  }
  const scope = cleanClientId(o.scope) || DEFAULT_SCOPE
  const fetchImpl = o.fetchImpl || (typeof fetch === 'function' ? fetch : null)
  if (!fetchImpl) throw new DeviceError(9, '没有可用的 fetch')
  let res
  try {
    res = await fetchImpl(DEVICE_CODE_URL, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: fd({ client_id: clientId, scope }).toString(),
    })
  } catch (e) {
    throw new DeviceError(3, '连不上 GitHub：' + ((e && e.message) || e))
  }
  let json = null
  try { json = await res.json() } catch (_) { json = null }
  // v0.4.21 红队：GitHub 对「client_id 写错 / App 没勾 Enable Device Flow」返回 HTTP 400/422 且带 error 字段。
  // 必须先看 json.error 再看 HTTP 状态——否则详细指引永远走不到，用户只看到一句「HTTP 400」。
  if (json && json.error) {
    // 最常见的两种：client_id 写错 / 该 App 没勾 Enable Device Flow
    const hint = json.error === 'unauthorized_client' || json.error === 'invalid_client'
      ? '（检查 Client ID 是否抄错，以及该 OAuth App 是否勾了 Enable Device Flow）'
      : ''
    throw new DeviceError(3, 'GitHub 报错：' + json.error + hint)
  }
  if (!res || !res.ok || !json) throw new DeviceError(3, 'GitHub 拒绝了开始授权（HTTP ' + (res && res.status) + '）')
  if (!json.device_code || !json.user_code) throw new DeviceError(3, 'GitHub 返回里没有 device_code/user_code')
  const flowId = 'f' + nowMs().toString(36) + Math.random().toString(36).slice(2, 8)
  const interval = Number(json.interval) > 0 ? Number(json.interval) : 5
  const expiresIn = Number(json.expires_in) > 0 ? Number(json.expires_in) : 900
  FLOWS.set(flowId, {
    clientId, scope, deviceCode: json.device_code, interval,
    expiresAt: nowMs() + expiresIn * 1000, state: 'pending', covered: 0,
  })
  // 只留需要的：device_code 绝不回前端
  return {
    flow_id: flowId,
    user_code: json.user_code,
    verification_uri: json.verification_uri || 'https://github.com/login/device',
    expires_in: expiresIn,
    interval,
    scope,
  }
}

/**
 * 第三步：轮询一次。前端按 interval 秒调一次即可，后端不长挂连接。
 * @returns {Promise<{state:'pending'|'slow_down'|'done'|'expired'|'denied', interval?:number, masked?:string, source?:string, error?:string}>}
 */
export async function pollDeviceFlow(opts) {
  const o = opts || {}
  const flow = FLOWS.get(o.flowId)
  if (!flow) throw new DeviceError(1, '这次授权已经失效（可能是面板重启过），请重新点「用 GitHub 登录」')
  if (flow.state === 'done') return donePayload(flow)
  if (nowMs() > flow.expiresAt) {
    FLOWS.delete(o.flowId)
    return { state: 'expired', error: '这串码过期了，重新点一次「用 GitHub 登录」拿新码' }
  }
  const fetchImpl = o.fetchImpl || (typeof fetch === 'function' ? fetch : null)
  if (!fetchImpl) throw new DeviceError(9, '没有可用的 fetch')
  let res
  try {
    res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: fd({ client_id: flow.clientId, device_code: flow.deviceCode, grant_type: GRANT_TYPE }).toString(),
    })
  } catch (e) {
    return { state: 'pending', error: '网络抖了一下，继续等：' + ((e && e.message) || e) }
  }
  let json = null
  try { json = await res.json() } catch (_) { json = null }
  if (!json) return { state: 'pending', error: 'GitHub 返回看不懂，继续等' }

  if (json.access_token) {
    // 立刻交出去存凭据；内存里只留占位编码
    const store = typeof o.store === 'function' ? o.store : null
    if (store) {
      // 令牌过期开启后，GitHub 会一起给 refresh_token / expires_in；一并交给存储方
      const r = await store(json.access_token, { refresh: json.refresh_token, expiresIn: json.expires_in })
      if (!r || r.ok !== true) {
        FLOWS.delete(o.flowId)
        return { state: 'denied', error: '拿到了令牌但存不进去：' + ((r && r.error) || '凭据服务拒绝') }
      }
      flow.state = 'done'
      flow.masked = r.masked || ''
      flow.source = 'store'
      flow.deviceCode = ''
      finishScope(flow, json.scope)
      return donePayload(flow)
    }
    flow.state = 'done'
    flow.deviceCode = ''
    flow.masked = ''
    finishScope(flow, json.scope)
    return donePayload(flow)
  }

  const err = String(json.error || '')
  if (err === 'authorization_pending') return { state: 'pending', interval: flow.interval }
  if (err === 'slow_down') {
    flow.interval = flow.interval + 5 // GitHub 要求：收到 slow_down 就把间隔加 5 秒
    return { state: 'slow_down', interval: flow.interval }
  }
  if (err === 'expired_token') {
    FLOWS.delete(o.flowId)
    return { state: 'expired', error: '这串码过期了，重新点一次「用 GitHub 登录」拿新码' }
  }
  if (err === 'access_denied') {
    FLOWS.delete(o.flowId)
    return { state: 'denied', error: '你在 GitHub 那边点了拒绝；要授权就再点一次按钮' }
  }
  if (err === 'incorrect_client_credentials') {
    FLOWS.delete(o.flowId)
    return { state: 'denied', error: 'Client ID 与这次授权对不上，检查设置里填的 Client ID' }
  }
  return { state: 'pending', error: 'GitHub 说：' + (err || '未知状态') }
}

/**
 * GitHub OAuth App 的「repo」是粗粒度授权：授权页可能被账号侧改授成 public_repo 等窄范围。
 * 服务端返回的 scope 才是实际拿到的；请求了 repo 却只拿到窄范围时，界面必须明说私有收藏仍不可见。
 */
function finishScope(flow, granted) {
  const requested = String(flow.scope || '')
  const given = typeof granted === 'string' && granted.trim() ? granted.trim() : requested
  const list = given.split(/[\s,]+/).filter(Boolean)
  const wantedRepo = requested.split(/[\s,]+/).includes('repo')
  const gotRepo = list.includes('repo')
  flow.requestedScope = requested
  flow.grantedScope = given
  flow.needsRepoScope = !!(wantedRepo && typeof granted === 'string' && granted.trim() && !gotRepo)
  flow.scopeWarning = flow.needsRepoScope
    ? '授权只拿到 ' + given + '：私有仓收藏仍不可见。请重新授权并授予 repo 权限。'
    : null
}

function donePayload(flow) {
  return {
    state: 'done',
    masked: flow.masked || '',
    source: flow.source || '',
    requestedScope: flow.requestedScope || flow.scope || '',
    scope: flow.grantedScope || '',
    needsRepoScope: !!flow.needsRepoScope,
    scopeWarning: flow.scopeWarning || null,
  }
}

/** 测试与调试用：清空内存里的流程（进程重启本来就没了） */
export function _resetFlows() { FLOWS.clear() }
export function _flowCount() { return FLOWS.size }

export default {
  DEVICE_CODE_URL, TOKEN_URL, GRANT_TYPE, DEFAULT_SCOPE, SCOPE_CHOICES,
  DeviceError, startDeviceFlow, pollDeviceFlow, _resetFlows, _flowCount,
}
