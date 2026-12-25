
/**
 * dsh-skillmaket — 配对登录(host 半)。
 *
 * 全部复用 skillpie.cn 现有接口,站点零改动:
 *   1. 面板请求 pair-start → 宿主 POST <base>/openapi/auth/start → { loginCode, loginUrl }
 *   2. 宿主用系统浏览器打开 loginUrl(<base>/login?login_code=<code>),用户在官网
 *      完成登录并确认授权(微信扫码 / 邮箱都行,登录态落在系统浏览器里)
 *   3. 面板轮询 pair-poll → 宿主 GET <base>/openapi/auth/poll?login_code=<code>,
 *      status=authorized 时带 accessToken(scope=cli,有效期 180 天)
 *   4. accessToken 存进本插件自己的凭据记录 dsh-skillmaket/identity;此后请求一律
 *      `Authorization: Bearer <accessToken>`——不依赖任何浏览器 cookie,所以
 *      DSH 重启后登录态仍在(这正是旧版内嵌 webview 做不到的点)。
 *
 * 凭据服务是可选服务:每请求 ctx.get('credentials') 惰性取,禁止进 inject 依赖。
 */
import { SkillpieError, requestJson, trimBaseUrl } from './http.js'
import { IDENTITY_RECORD, readIdentitySection, writeIdentitySection, clearIdentitySection } from '../identity.js'

export { IDENTITY_RECORD }

/** 从 accessToken 里解出过期时间(毫秒时间戳);解不出返回 null。不验签——验签由服务端做。 */
export function tokenExpiry(token) {
  if (typeof token !== 'string') return null
  const segment = token.split('.')[0]
  if (!segment) return null
  try {
    const data = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    return Number.isFinite(data?.exp) ? data.exp * 1000 : null
  } catch {
    return null
  }
}

/** 只挑面板要展示的字段;email / appKey 等不下发到客户端。 */
function publicUser(user) {
  if (!user || typeof user !== 'object') return null
  return {
    id: typeof user.id === 'string' ? user.id : null,
    username: typeof user.username === 'string' ? user.username : '',
    displayName: typeof user.displayName === 'string' ? user.displayName : '',
    avatarUrl: typeof user.avatarUrl === 'string' ? user.avatarUrl : null,
    role: typeof user.role === 'string' ? user.role : '',
    skillPoints: Number.isFinite(user.skillPoints) ? user.skillPoints : null,
    memberLevel: typeof user.memberLevel === 'string' ? user.memberLevel : null,
    memberExpiresAt: typeof user.memberExpiresAt === 'string' ? user.memberExpiresAt : null,
    lastCheckInDate: typeof user.lastCheckInDate === 'string' ? user.lastCheckInDate : null,
  }
}

export function createAuth(options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const baseUrl = trimBaseUrl(options.baseUrl)
  const getCredentials = typeof options.getCredentials === 'function' ? options.getCredentials : async () => null
  const now = options.now ?? Date.now

  async function readIdentity() {
    const service = await getCredentials()
    if (typeof service?.readRecord !== 'function') return null
    const payload = await readIdentitySection(service, 'skillhub')
    if (!payload || typeof payload.accessToken !== 'string' || payload.accessToken === '') return null
    // 过期时间优先用落盘时记的;没有就从 token 里解(解不出就不拦,交给服务端判)
    const expiresAt = Number.isFinite(payload.expiresAt) ? payload.expiresAt : tokenExpiry(payload.accessToken)
    if (expiresAt !== null && expiresAt <= now()) return null
    return payload
  }

  async function writeIdentity(payload) {
    const service = await getCredentials()
    if (typeof service?.modifyRecord !== 'function') throw new SkillpieError('凭据服务不可用,无法保存登录态', 'STORAGE')
    await writeIdentitySection(service, 'skillhub', payload)
  }

  async function clearIdentity() {
    const service = await getCredentials()
    if (typeof service?.deleteRecord !== 'function' && typeof service?.modifyRecord !== 'function') return
    await clearIdentitySection(service, 'skillhub')
  }

  const auth = {
    /** 当前有效的 accessToken,没有(未登录/已过期)返回 null。 */
    async token() {
      const identity = await readIdentity()
      return identity?.accessToken ?? null
    },

    /** 当前登录用户(顺带校验 token 是否仍被服务端承认);未登录返回 null。 */
    async me() {
      const identity = await readIdentity()
      if (!identity) return null
      let data
      try {
        data = await requestJson(fetchImpl, `${baseUrl}/api/user/me`, { token: identity.accessToken })
      } catch (error) {
        // 站点退出登录/吊销会话后,立即清掉本地登录态,面板才能在下一次刷新时变回未登录。
        if (error instanceof SkillpieError && (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN')) {
          await clearIdentity()
          return null
        }
        throw error
      }
      const user = publicUser(data?.user)
      if (!user) {
        // token 已被服务端拒绝(改密/注销等):清掉本地登录态。
        await clearIdentity()
        return null
      }
      return { loggedInAt: identity.loggedInAt ?? null, expiresAt: identity.expiresAt ?? null, user }
    },

    /** 发起配对:返回 { code, loginUrl, expiresAt }。 */
    async pairStart() {
      const data = await requestJson(fetchImpl, `${baseUrl}/openapi/auth/start`, { method: 'POST' })
      if (typeof data?.loginCode !== 'string' || typeof data?.loginUrl !== 'string') {
        throw new SkillpieError('配对登录启动失败,请稍后重试', 'UPSTREAM')
      }
      // loginUrl 必须仍指向本站:宿主要把它交给系统浏览器打开,不能被上游指到别处。
      let sameSite = false
      try {
        sameSite = new URL(data.loginUrl).origin === new URL(baseUrl).origin
      } catch {
        sameSite = false
      }
      if (!sameSite) throw new SkillpieError('配对登录地址异常', 'UPSTREAM')
      return { code: data.loginCode, loginUrl: data.loginUrl, expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : null }
    },

    /**
     * 轮询配对结果。authorized 时保存凭据并带回用户信息(不含 token);
     * 其余返回 { status: 'pending' | 'expired' }。
     */
    async pairPoll(code) {
      const data = await requestJson(
        fetchImpl,
        `${baseUrl}/openapi/auth/poll?login_code=${encodeURIComponent(code)}`,
      )
      const status = typeof data?.status === 'string' ? data.status : ''
      if (status === 'authorized' && typeof data?.accessToken === 'string' && data.accessToken !== '') {
        await writeIdentity({
          accessToken: data.accessToken,
          userId: typeof data.userId === 'string' ? data.userId : null,
          expiresAt: tokenExpiry(data.accessToken),
          loggedInAt: new Date(now()).toISOString(),
        })
        const me = await auth.me()
        return { status: 'authorized', user: me?.user ?? null }
      }
      return { status: status === 'pending' || status === 'expired' ? status : 'pending' }
    },

    async logout() {
      await clearIdentity()
      return { ok: true }
    },
  }
  return auth
}
