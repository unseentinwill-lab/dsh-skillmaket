/**
 * dsh-skillmaket — Skillhub 登录(host 半)。
 *
 * Skillhub 的浏览器登录依赖 skillhub.cn 域上的 Cookie,本插件页面跑在 DSH 的本地
 * origin,拿不到它。所以登录请求由宿主发起:
 *   1. 手机号验证码:宿主调 /api/v1/auth/sms/send,把返回的 Set-Cookie 暂存在内存
 *      的一次性 challenge 里;/api/v1/auth/sms/verify 时带回这些 Cookie。
 *      验证成功后优先用该会话创建一个个人 API Token(明文只返回一次),Token 和
 *      Cookie 一起落到 dsh-skillmaket/identity 的 skillhubSession 段。Token 创建
 *      受实名限制;创建失败时仍保留 Cookie 会话,下次请求自动用 Cookie 校验。
 *   2. 粘贴 Token:用户在 Skillhub 官网登录(微信/手机号均可)后,到
 *      /dashboard/keys 创建 Personal Access Token,再粘贴到这里;宿主用
 *      Authorization: Bearer <token> 调 /api/v1/auth/me 校验后保存。
 *
 * 浏览、搜索、安装 Skillhub 技能不需要登录;这里仅用于在面板里展示 Skillhub 账号。
 * 凭据服务按请求惰性取(禁止进 inject 依赖)。
 */
import { randomBytes } from 'node:crypto'
import { SkillpieError, pickMessage, statusToCode, trimBaseUrl } from './http.js'
import { readIdentitySection, writeIdentitySection, clearIdentitySection } from '../identity.js'

const SESSION_SECTION = 'skillhubSession'
const CHALLENGE_TTL_MS = 5 * 60_000
const RESEND_AFTER_SECONDS = 60
const MAX_CHALLENGES = 100
const SMS_CODE = /^\d{4,8}$/
const PHONE = /^1[3-9]\d{9}$/
const TOKEN_TEXT = /^[^\s]{8,512}$/

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

/** 从 Skillhub 的 user 响应里只挑面板要展示的字段,不把手机号/邮箱等下发。 */
export function publicHubUser(raw) {
  if (!raw || typeof raw !== 'object') return null
  const displayName = nonEmpty(raw.displayName)
    || nonEmpty(raw.nickname)
    || nonEmpty(raw.name)
    || nonEmpty(raw.username)
    || nonEmpty(raw.handle)
  const id = raw.id === undefined || raw.id === null ? null : String(raw.id)
  if (!id && !displayName && !nonEmpty(raw.handle)) return null
  return {
    id,
    displayName: displayName || nonEmpty(raw.handle) || 'SkillHub 用户',
    username: nonEmpty(raw.username),
    handle: nonEmpty(raw.handle),
    avatarUrl: nonEmpty(raw.avatarUrl) || nonEmpty(raw.avatar) || nonEmpty(raw.image) || null,
  }
}

function userFromPayload(data) {
  if (!data || typeof data !== 'object') return null
  return publicHubUser(data.user) || publicHubUser(data)
}

/** 从 Set-Cookie 响应头里提取 name=value(只保留会话需要的那部分)。 */
function collectSetCookies(response) {
  const headers = response?.headers
  if (!headers) return []
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie() || []
  const raw = typeof headers.get === 'function' ? headers.get('set-cookie') : ''
  return raw ? [raw] : []
}

function mergeCookies(jar, setCookies) {
  for (const raw of setCookies) {
    if (typeof raw !== 'string' || !raw) continue
    const first = raw.split(';', 1)[0]
    const index = first.indexOf('=')
    if (index <= 0) continue
    const name = first.slice(0, index).trim()
    const value = first.slice(index + 1).trim()
    if (!name) continue
    if (value === '') jar.delete(name)
    else jar.set(name, value)
  }
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

function jarFromHeader(header) {
  const jar = new Map()
  if (typeof header !== 'string') return jar
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    jar.set(part.slice(0, index).trim(), part.slice(index + 1).trim())
  }
  return jar
}

function hubError(data, status) {
  const upstream = nonEmpty(data?.error) || nonEmpty(data?.code)
  const lower = upstream.toLowerCase()
  if (lower === 'invalid_sms_code' || status === 401 && lower.includes('sms')) {
    return new SkillpieError('验证码错误或已过期', 'HUB_SMS_INVALID', { status })
  }
  if (lower.includes('sms_code_required')) {
    return new SkillpieError('请先获取并填写短信验证码', 'BAD_REQUEST', { status })
  }
  if (lower.includes('too_many_requests') || lower.includes('too_frequent') || status === 429) {
    return new SkillpieError('操作过于频繁，请稍后重试', 'RATE_LIMITED', { status })
  }
  if (lower.includes('invalid_phone') || lower.includes('phone')) {
    return new SkillpieError('请输入正确的手机号', 'BAD_REQUEST', { status })
  }
  return new SkillpieError(
    pickMessage(data, `Skillhub request failed (${status})`),
    statusToCode(status),
    { status },
  )
}

export function createHubAuth(options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const baseUrl = trimBaseUrl(options.baseUrl)
  const getCredentials = typeof options.getCredentials === 'function' ? options.getCredentials : async () => null
  const now = options.now ?? Date.now
  const challenges = new Map()

  function pruneChallenges() {
    const cutoff = now()
    for (const [id, entry] of challenges) {
      if (!entry || entry.expiresAt <= cutoff) challenges.delete(id)
    }
    // 正常使用不会接近上限;若被滥用,丢掉最旧的 challenge,避免内存无限涨。
    while (challenges.size > MAX_CHALLENGES) challenges.delete(challenges.keys().next().value)
  }

  async function request(path, { method = 'GET', body = null, token = null, cookie = '', timeout = 15_000 } = {}) {
    const headers = { accept: 'application/json' }
    if (token) headers.authorization = `Bearer ${token}`
    if (cookie) headers.cookie = cookie
    let payload
    if (body !== null && body !== undefined) {
      headers['content-type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    let response
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(timeout),
      })
    } catch (error) {
      throw new SkillpieError(`请求 Skillhub 失败: ${error?.message ?? error}`, 'NETWORK')
    }
    const text = await response.text().catch(() => '')
    let data = null
    if (text) {
      try { data = JSON.parse(text) } catch { /* 非 JSON 响应按状态码处理 */ }
    }
    if (!response.ok) throw hubError(data, response.status)
    return { data, setCookies: collectSetCookies(response) }
  }

  async function credentials() {
    const service = await getCredentials()
    if (typeof service?.readRecord !== 'function') return null
    return service
  }

  async function readSession() {
    const service = await credentials()
    if (!service) return null
    const payload = await readIdentitySection(service, SESSION_SECTION)
    return payload && Object.keys(payload).length > 0 ? payload : null
  }

  async function writeSession(payload) {
    const service = await getCredentials()
    if (typeof service?.modifyRecord !== 'function') {
      throw new SkillpieError('凭据服务不可用，无法保存登录态', 'STORAGE')
    }
    await writeIdentitySection(service, SESSION_SECTION, payload)
  }

  async function clearSession() {
    const service = await credentials()
    if (!service || typeof service.modifyRecord !== 'function') return
    await clearIdentitySection(service, SESSION_SECTION)
  }

  function sessionShape(user, extra) {
    return {
      userId: user?.id ?? null,
      displayName: user?.displayName ?? '',
      avatarUrl: user?.avatarUrl ?? null,
      loggedInAt: new Date(now()).toISOString(),
      ...extra,
    }
  }

  async function meWithCookie(cookie) {
    const { data } = await request('/api/v1/auth/me', { cookie })
    return userFromPayload(data)
  }

  const hubAuth = {
    async sendSms(phone) {
      if (!PHONE.test(phone)) throw new SkillpieError('请输入正确的 11 位手机号', 'BAD_REQUEST')
      pruneChallenges()
      // 发送验证码时先留着 Set-Cookie;有些风控/会话绑定会让验证码校验依赖同一组 Cookie。
      const { data, setCookies } = await request('/api/v1/auth/sms/send', { method: 'POST', body: { phone } })
      const challenge = randomBytes(18).toString('hex')
      const jar = new Map()
      mergeCookies(jar, setCookies)
      challenges.set(challenge, { phone, cookies: jar, expiresAt: now() + CHALLENGE_TTL_MS, attempts: 0 })
      const resendAfter = Number.isFinite(data?.resendAfter) && data.resendAfter > 0
        ? Math.min(Math.ceil(data.resendAfter), 300)
        : RESEND_AFTER_SECONDS
      return { challenge, resendAfter }
    },

    async verifySms(challenge, code) {
      pruneChallenges()
      const entry = challenges.get(challenge)
      if (!entry) throw new SkillpieError('验证码已过期，请重新获取', 'HUB_SMS_EXPIRED')
      if (entry.expiresAt <= now()) {
        challenges.delete(challenge)
        throw new SkillpieError('验证码已过期，请重新获取', 'HUB_SMS_EXPIRED')
      }
      entry.attempts += 1
      if (entry.attempts > 6) {
        challenges.delete(challenge)
        throw new SkillpieError('验证码尝试次数过多，请重新获取', 'RATE_LIMITED')
      }
      let result
      try {
        result = await request('/api/v1/auth/sms/verify', {
          method: 'POST',
          body: { phone: entry.phone, code },
          cookie: cookieHeader(entry.cookies),
        })
      } catch (error) {
        // 只有确定的验证码错误才消耗掉 challenge;网络故障保留,方便用户重试同一条验证码。
        if (error?.code !== 'NETWORK') challenges.delete(challenge)
        throw error
      }
      challenges.delete(challenge)
      const jar = entry.cookies
      mergeCookies(jar, result.setCookies)
      let user = userFromPayload(result.data)
      if (!user) user = await meWithCookie(cookieHeader(jar))
      if (!user) throw new SkillpieError('登录成功但未能读取 Skillhub 账号信息', 'UPSTREAM')

      let token = ''
      try {
        const created = await request('/api/v1/auth/tokens', {
          method: 'POST',
          body: { label: 'DSH 技能市场' },
          cookie: cookieHeader(jar),
        })
        if (typeof created.data?.token === 'string' && created.data.token) token = created.data.token
      } catch { /* 未实名/接口失败不阻挡登录;下面还有 Cookie 会话兜底 */ }
      const cookies = cookieHeader(jar)
      if (!token && !cookies) {
        throw new SkillpieError('登录会话没有保存成功，请改用 API Token 登录', 'HUB_SESSION_MISSING')
      }
      await writeSession(sessionShape(user, { token, cookies }))
      return { user }
    },

    async loginWithToken(token) {
      const raw = typeof token === 'string' ? token.trim() : ''
      if (!TOKEN_TEXT.test(raw)) throw new SkillpieError('请输入有效的 SkillHub API Token', 'BAD_REQUEST')
      const { data } = await request('/api/v1/auth/me', { token: raw })
      const user = userFromPayload(data)
      if (!user) throw new SkillpieError('Token 未能读取账号信息', 'UPSTREAM')
      await writeSession(sessionShape(user, { token: raw, cookies: '' }))
      return { user }
    },

    async me() {
      const session = await readSession()
      if (!session) return null
      const { token, cookies, loggedInAt } = session
      if (typeof token === 'string' && token) {
        try {
          const { data } = await request('/api/v1/auth/me', { token })
          const user = userFromPayload(data)
          if (user) return { user, loggedInAt: typeof loggedInAt === 'string' ? loggedInAt : null }
          await clearSession()
          return null
        } catch (error) {
          if (error?.code === 'NETWORK' || error?.code === 'RATE_LIMITED') throw error
          // Token 被吊销/过期时,若还留着 Cookie 会话(验证码登录创建 Token 失败的情况)再试一次。
          if (!cookies) {
            if (error?.code === 'UNAUTHORIZED' || error?.code === 'FORBIDDEN') { await clearSession(); return null }
            throw error
          }
        }
      }
      if (typeof cookies === 'string' && cookies) {
        try {
          const user = await meWithCookie(cookies)
          if (user) return { user, loggedInAt: typeof loggedInAt === 'string' ? loggedInAt : null }
        } catch (error) {
          if (error?.code === 'NETWORK' || error?.code === 'RATE_LIMITED') throw error
        }
      }
      await clearSession()
      return null
    },

    async logout() {
      await clearSession()
      return { ok: true }
    },
  }

  return hubAuth
}
