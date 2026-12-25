
/**
 * dsh-skillhub — 访问 skillpie.cn 的小工具:host 半共用。
 *
 * requestJson:带超时的 JSON 请求,把 HTTP 状态码翻译成稳定的错误码
 * (code),下游(面板)只认错误码、不认文案,方便做多语言提示。
 */

/** 带错误码的插件错误;code 见 statusToCode 与各调用点的细化。 */
export class SkillpieError extends Error {
  constructor(message, code = 'UPSTREAM', extra = {}) {
    super(message)
    this.name = 'SkillpieError'
    this.code = code
    Object.assign(this, extra)
  }
}

/** HTTP 状态码 → 稳定错误码。 */
export function statusToCode(status) {
  if (status === 401) return 'UNAUTHORIZED'
  if (status === 402) return 'INSUFFICIENT_BALANCE'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 409) return 'CONFLICT'
  if (status === 429) return 'RATE_LIMITED'
  return 'UPSTREAM'
}

/** 从上游错误响应里取一句人话(message / error / 纯文本),取不到用 fallback。 */
export function pickMessage(data, fallback) {
  if (typeof data === 'string' && data.trim()) return data.trim().slice(0, 200)
  if (data && typeof data === 'object') {
    for (const key of ['message', 'error']) {
      const value = data[key]
      if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 200)
    }
  }
  return fallback
}

/** 去掉末尾斜杠的站点根地址。 */
export function trimBaseUrl(baseUrl) {
  return String(baseUrl ?? 'https://skillpie.cn').replace(/\/+$/u, '')
}

/** 把上游返回的相对地址(/api/…)按站点根补成绝对地址(根相对路径认 origin,不认 baseUrl 的子路径)。 */
export function resolveAbsoluteUrl(baseUrl, url) {
  if (typeof url !== 'string' || url.trim() === '') throw new SkillpieError('上游没有返回下载地址', 'UPSTREAM')
  try {
    return new URL(url, `${trimBaseUrl(baseUrl)}/`).toString()
  } catch {
    throw new SkillpieError(`下载地址不合法: ${url.slice(0, 200)}`, 'UPSTREAM')
  }
}

/**
 * JSON 请求。token 是 skillpie 的 CLI accessToken,走 `Authorization: Bearer`。
 * 非 2xx 一律抛 SkillpieError(message 取上游文案,code 见 statusToCode)。
 */
export async function requestJson(fetchImpl, url, options = {}) {
  const { method = 'GET', token = null, body = null, timeout = 15_000, serviceName = 'skillpie' } = options
  const headers = { accept: 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  let payload
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    payload = body // multipart:boundary 由 fetch 自己定,不能手写 content-type
  } else if (body !== null && body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  let response
  try {
    response = await fetchImpl(url, { method, headers, body: payload, signal: AbortSignal.timeout(timeout) })
  } catch (error) {
    throw new SkillpieError(`请求 ${serviceName} 失败: ${error?.message ?? error}`, 'NETWORK')
  }
  const text = await response.text().catch(() => '')
  let data = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      // 非 JSON 响应:按状态码处理。
    }
  }
  if (!response.ok) {
    throw new SkillpieError(
      pickMessage(data, `${serviceName} request failed (${response.status})`),
      statusToCode(response.status),
      // 站点的规则错误(会员/购买路由)会把规则码放在响应体 code 里,文案只给人看;留给调用点按 code 细分
      { status: response.status, upstreamCode: typeof data?.code === 'string' ? data.code : undefined },
    )
  }
  return data
}
