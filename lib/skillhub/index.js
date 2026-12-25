
/**
 * dsh-skillmaket — Cordis entry (host half).
 *
 * Serves POST /dsh-skillmaket/api for the「技能市场」panel:
 *   { action: 'ping' }                                         → { ok, time }
 *   { action: 'me' }                                           → { ok, user, expiresAt, loggedInAt }
 *   { action: 'check-in' }                                     → { ok, alreadyCheckedIn, bonusPoints, totalBonusPoints, message }
 *   { action: 'pair-start' }                                   → { ok, code, loginUrl, expiresAt, opened }
 *   { action: 'pair-poll', code }                              → { ok, status, user? }
 *   { action: 'logout' }                                       → { ok }
 *   { action: 'skillhub-me' }                                  → { ok, user, loggedInAt }
 *   { action: 'skillhub-sms-send', phone }                     → { ok, challenge, resendAfter }
 *   { action: 'skillhub-sms-verify', challenge, code }         → { ok, user }
 *   { action: 'skillhub-token-login', token }                  → { ok, user }
 *   { action: 'skillhub-logout' }                              → { ok }
 *   { action: 'list', sources, query, categoryId, sort, filter, ownerUserId, exclude, cursor, limit } → { ok, skills, nextCursor, totalCount }
 *   { action: 'categories', sources }                          → { ok, categories }
 *   { action: 'detail', name, market, slug, namespace }        → { ok, detail }
 *   { action: 'installed' }                                    → { ok, skills }
 *   { action: 'install', name, market, slug, namespace, update } → { ok, result }
 *   { action: 'install-if-unlocked', name }                    → { ok, installed, … }
 *   { action: 'purchase', id, name, update }                   → { ok, purchased, balance, result }
 *   { action: 'purchases' }                                    → { ok, purchases }
 *   { action: 'recharge-packages' } / { action: 'membership-tiers' } → { ok, packages | tiers }
 *   { action: 'membership' }                                   → { ok, membership }
 *   { action: 'recharge-create', packageId } / { action: 'membership-create', tier } → { ok, order }
 *   { action: 'order-status', orderNo }                        → { ok, orderNo, status }
 *   { action: 'order-cancel', orderNo }                        → { ok, cancelled }
 *   { action: 'open-url', url }                                → { ok, url }(只放行站点地址;支付页兜底)
 *   { action: 'skill-file', name }                             → { ok, text }
 *   { action: 'publish-inspect', name }                        → { ok, result: { skill, existing } }
 *   { action: 'publish', name, displayName, categoryId, description, usageInstructions } → { ok, result }
 *
 * Owner-only: same-origin, and relay visitors (the bridge's
 * x-dsh-remote-relay-visitor marker, which a visitor cannot strip) are refused.
 * Transport, config and disposal live here; the work lives in auth.js and
 * market.js.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createAuth, IDENTITY_RECORD } from './auth.js'
import { SkillpieError, trimBaseUrl } from './http.js'
import { createMarket, DEFAULT_BASE_URL, DEFAULT_SKILL_ROOT, MEMBERSHIP_TIERS, SkillMarketError } from './market.js'
import { createPublisher } from './publish.js'
import { createSkillhubMarket, DEFAULT_SKILLHUB_BASE_URL } from './skillhub-source.js'
import { createUnifiedMarket } from './unified-market.js'
import { createHubAuth } from './hub-auth.js'

export const ROUTE = '/dsh-skillmaket/api'
export const SERVICE = 'dsh-skillmaket'
export const VISITOR_HEADER = 'x-dsh-remote-relay-visitor'
const MAX_BODY = 512 * 1024
const OPEN_TIMEOUT_MS = 10_000
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_EXCLUDE = 500 // list 里最多剔掉多少个已安装技能名
const SAFE_HUB_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SAFE_HUB_NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SAFE_HUB_PHONE = /^1[3-9]\d{9}$/
const SAFE_HUB_SMS_CODE = /^\d{4,8}$/
const SAFE_HUB_CHALLENGE = /^[a-f0-9]{16,64}$/
const execFileAsync = promisify(execFile)

/** One issue in the Standard Schema config vocabulary. */
const issue = (message, ...path) => ({ message, path: path.length ? path : undefined })

/**
 * Plugin config. Defaults: skillRoot = DSH's own skill root ($DSH_AGENTS_HOME/skills, ~/.agents/skills), baseUrl
 * https://skillpie.cn. Both accept a row override in cordis.patch.yml.
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: SERVICE,
    validate(input) {
      if (input === undefined || input === null) return { value: {} }
      if (typeof input !== 'object' || Array.isArray(input)) return { issues: [issue('expected an object')] }
      const issues = []
      const value = {}
      for (const key of ['skillRoot', 'baseUrl', 'skillhubBaseUrl']) {
        const raw = input[key]
        if (raw === undefined) continue
        if (typeof raw !== 'string' || !raw.trim()) {
          issues.push(issue(`expected a non-empty string`, key))
          continue
        }
        value[key] = raw.trim()
      }
      for (const key of ['baseUrl', 'skillhubBaseUrl']) {
        if (value[key] !== undefined) {
          try { new URL(value[key]) } catch {
            issues.push(issue('expected an absolute http(s) URL', key))
            delete value[key]
          }
        }
      }
      return issues.length ? { issues } : { value }
    },
  },
}

/** Read a small JSON request body. */
function readBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > MAX_BODY) {
        req.destroy()
        rejectPromise(new SkillpieError('请求体过大', 'BAD_REQUEST'))
      }
    })
    req.on('end', () => {
      if (!data.trim()) return resolvePromise({})
      try {
        const parsed = JSON.parse(data)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
        resolvePromise(parsed)
      } catch {
        rejectPromise(new SkillpieError('请求体不是合法的 JSON 对象', 'BAD_REQUEST'))
      }
    })
    req.on('error', (error) => rejectPromise(new SkillpieError(`读取请求失败: ${error?.message ?? error}`, 'BAD_REQUEST')))
  })
}

/** 请求字段校验:必须是短字符串。 */
function requireText(value, field, { max = 200 } = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new SkillpieError(`参数 ${field} 缺失或不合法`, 'BAD_REQUEST')
  }
  return value
}

function requireName(value) {
  const name = requireText(value, 'name', { max: 64 })
  if (!SAFE_NAME.test(name)) throw new SkillpieError('技能名不合法', 'BAD_REQUEST')
  return name
}

/** Skillhub 技能 slug（允许到 128 字符，比 SkillPie 的本地目录名规则宽松；安装前会安全化为目录名）。 */
function requireHubSlug(value) {
  const name = requireText(value, 'slug', { max: 128 })
  if (!SAFE_HUB_SLUG.test(name)) throw new SkillpieError('Skillhub 技能名不合法', 'BAD_REQUEST')
  return name
}

function requireHubNamespace(value) {
  const namespace = requireText(value, 'namespace', { max: 128 })
  if (!SAFE_HUB_NAMESPACE.test(namespace)) throw new SkillpieError('Skillhub 命名空间不合法', 'BAD_REQUEST')
  return namespace
}

function requireHubPhone(value) {
  if (typeof value !== 'string' || !SAFE_HUB_PHONE.test(value.trim())) {
    throw new SkillpieError('请输入正确的 11 位手机号', 'BAD_REQUEST')
  }
  return value.trim()
}

function requireHubSmsCode(value) {
  if (typeof value !== 'string' || !SAFE_HUB_SMS_CODE.test(value.trim())) {
    throw new SkillpieError('请输入短信验证码', 'BAD_REQUEST')
  }
  return value.trim()
}

function requireHubChallenge(value) {
  if (typeof value !== 'string' || !SAFE_HUB_CHALLENGE.test(value.trim())) {
    throw new SkillpieError('验证码会话无效，请重新获取', 'BAD_REQUEST')
  }
  return value.trim()
}

function requireHubToken(value) {
  const token = typeof value === 'string' ? value.trim() : ''
  if (token.length < 8 || token.length > 512 || /\s/.test(token)) {
    throw new SkillpieError('请输入有效的 SkillHub API Token', 'BAD_REQUEST')
  }
  return token
}

/** 技能 id(站点 cuid 主键,列表/详情里都是字符串形式)。 */
function requireSkillId(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!/^[a-z0-9]{1,64}$/i.test(id)) throw new SkillpieError('参数 id 缺失或不合法', 'BAD_REQUEST')
  return id
}

/** 「我的发布」按作者过滤:站点用户 id(UUID 一类的短标识)。 */
function requireOwnerId(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new SkillpieError('参数 ownerUserId 缺失或不合法', 'BAD_REQUEST')
  return id
}

/** 列表里要剔掉的技能名(已安装的):字符串数组;不合规范的名字直接丢掉(本地目录名不一定合规,只为隐藏,不值得让列表失败)。 */
function readExclude(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > MAX_EXCLUDE) throw new SkillpieError('参数 exclude 不合法', 'BAD_REQUEST')
  return [...new Set(value.filter((name) => typeof name === 'string').map((name) => name.trim()).filter((name) => SAFE_NAME.test(name)))]
}

/**
 * 官网地址:技能页用 /skills?skill=<name>(站内购买弹窗就在这一页),站点首页用 /;
 * 会员 / 积分充值是首页上的两个弹窗(站点没有直达路由,全部落到首页,由用户在官网头部点开)。
 */
export function siteUrl(baseUrl, kind, name) {
  const base = trimBaseUrl(baseUrl)
  if (kind === 'site' || kind === 'member' || kind === 'points') return `${base}/`
  if (kind === 'skill') return `${base}/skills?skill=${encodeURIComponent(requireName(name))}`
  throw new SkillpieError('未知的外部地址类型', 'BAD_REQUEST')
}

/**
 * 用系统默认浏览器打开一个 http(s) 地址(桌面端 window.open 会被壳拦下再转系统浏览器,
 * 但异步回来后浏览器可能已不认用户手势;宿主侧打开最稳)。
 */
export function createOpenExternal({ platform = process.platform, run = execFileAsync, timeoutMs = OPEN_TIMEOUT_MS } = {}) {
  return async function openExternal(url) {
    let parsed
    try { parsed = new URL(url) } catch { throw new SkillpieError('外部地址无效', 'BAD_REQUEST') }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new SkillpieError('只允许打开 http(s) 地址', 'BAD_REQUEST')
    const [command, args] = platform === 'darwin' ? ['open', [url]]
      : platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]]
    try {
      await run(command, args, { timeout: timeoutMs })
    } catch (error) {
      throw new SkillpieError(`无法打开系统浏览器: ${error?.message ?? error}`, 'OPEN')
    }
    return { url }
  }
}

export async function dispatch(deps, body) {
  const { auth, hubAuth, market, marketplace, publisher, openExternal, baseUrl, notifySkillsChanged } = deps
  const action = typeof body?.action === 'string' ? body.action : ''
  switch (action) {
    case 'ping':
      return { ok: true, time: Date.now() }
    case 'me': {
      const me = await auth.me()
      return { ok: true, user: me?.user ?? null, expiresAt: me?.expiresAt ?? null, loggedInAt: me?.loggedInAt ?? null }
    }
    case 'check-in':
      return { ok: true, ...(await market.checkIn()) }
    case 'pair-start': {
      const start = await auth.pairStart()
      // 打开失败不中断配对:登录地址照常返回,面板给「点此打开」兜底。
      let opened = true
      let openError = null
      try { await openExternal(start.loginUrl) } catch (error) {
        opened = false
        openError = error?.message ?? String(error)
      }
      return { ok: true, code: start.code, loginUrl: start.loginUrl, expiresAt: start.expiresAt, opened, openError }
    }
    case 'pair-poll': {
      const result = await auth.pairPoll(requireText(body.code, 'code', { max: 100 }))
      return { ok: true, ...result }
    }
    case 'logout':
      await auth.logout()
      return { ok: true }
    case 'skillhub-me': {
      const me = await hubAuth.me()
      return { ok: true, user: me?.user ?? null, loggedInAt: me?.loggedInAt ?? null }
    }
    case 'skillhub-sms-send':
      return { ok: true, ...(await hubAuth.sendSms(requireHubPhone(body.phone))) }
    case 'skillhub-sms-verify':
      return { ok: true, ...(await hubAuth.verifySms(requireHubChallenge(body.challenge), requireHubSmsCode(body.code))) }
    case 'skillhub-token-login':
      return { ok: true, ...(await hubAuth.loginWithToken(requireHubToken(body.token))) }
    case 'skillhub-logout':
      await hubAuth.logout()
      return { ok: true }
    case 'list':
      return {
        ok: true,
        ...(await marketplace.list({
          sources: body.sources,
          query: body.query,
          categoryId: body.categoryId,
          sort: body.sort,
          filter: body.filter,
          ownerUserId: body.ownerUserId === undefined ? undefined : requireOwnerId(body.ownerUserId),
          exclude: readExclude(body.exclude),
          cursor: body.cursor,
          limit: body.limit,
        })),
      }
    case 'categories':
      return { ok: true, categories: await marketplace.categories({ sources: body.sources }) }
    case 'detail':
      if (body.market === 'skillhub') {
        return {
          ok: true,
          detail: await marketplace.detail({
            market: 'skillhub',
            slug: requireHubSlug(body.slug || body.name),
            namespace: body.namespace ? requireHubNamespace(body.namespace) : undefined,
          }),
        }
      }
      return { ok: true, detail: await marketplace.detail({ market: 'skillpie', name: requireName(body.name) }) }
    case 'installed':
      return { ok: true, skills: await market.installed() }
    case 'install':
      {
        const result = body.market === 'skillhub'
          ? await marketplace.install({
            market: 'skillhub',
            slug: requireHubSlug(body.slug || body.name),
            namespace: body.namespace ? requireHubNamespace(body.namespace) : undefined,
            update: body.update === true,
          })
          : await marketplace.install({ market: 'skillpie', name: requireName(body.name), update: body.update === true })
        notifySkillsChanged?.() // 宿主斜杠菜单按会话缓存技能目录,装完广播一次让它当场重取
        return { ok: true, result }
      }
    case 'install-if-unlocked':
      return { ok: true, ...(await market.installIfUnlocked(requireName(body.name))) }
    case 'purchase':
      {
        const result = await market.purchase(requireSkillId(body.id), requireName(body.name), { update: body.update === true })
        notifySkillsChanged?.()
        return { ok: true, ...result }
      }
    case 'purchases':
      return { ok: true, purchases: await market.purchases() }
    // 充值 / 会员(微信支付):档位表给面板展示用,下单/查单/取消都由宿主带 token 打站点
    case 'recharge-packages':
      return { ok: true, packages: market.rechargePackages() }
    case 'membership-tiers':
      return { ok: true, tiers: MEMBERSHIP_TIERS }
    case 'membership':
      return { ok: true, membership: await market.membership() }
    case 'recharge-create':
      return { ok: true, order: await market.createRechargeOrder(body.packageId) }
    case 'membership-create':
      return { ok: true, order: await market.createMembershipOrder(body.tier) }
    case 'order-status':
      return { ok: true, ...(await market.orderStatus(requireText(body.orderNo, 'orderNo', { max: 64 }))) }
    case 'order-cancel':
      return { ok: true, cancelled: await market.cancelOrder(requireText(body.orderNo, 'orderNo', { max: 64 })) }
    case 'skill-file':
      return { ok: true, ...(await market.skillFile(requireName(body.name))) }
    case 'uninstall':
      {
        const result = await market.uninstall(requireName(body.name))
        notifySkillsChanged?.()
        return { ok: true, result }
      }
    case 'open-external': {
      if (body.market === 'skillhub' && body.kind === 'skill') {
        const slug = requireHubSlug(body.slug || body.name)
        const namespace = body.namespace ? requireHubNamespace(body.namespace) : ''
        const url = namespace
          ? `https://skillhub.cn/skills/${encodeURIComponent(namespace)}/${encodeURIComponent(slug)}`
          : `https://skillhub.cn/skills/${encodeURIComponent(slug)}`
        await openExternal(url)
        return { ok: true, url }
      }
      const url = siteUrl(baseUrl, body.kind, body.name)
      await openExternal(url)
      return { ok: true, url }
    }
    case 'open-url': {
      // 支付页兜底(二维码被 CSP 挡住时):只放行站点自己的地址,宿主不被当成任意 URL 打开器
      const base = trimBaseUrl(baseUrl)
      const url = requireText(body.url, 'url', { max: 2048 })
      if (!url.startsWith(`${base}/`)) throw new SkillpieError('只允许打开 skillpie.cn 的地址', 'BAD_REQUEST')
      await openExternal(url)
      return { ok: true, url }
    }
    case 'publish-inspect':
      if (!publisher) throw new SkillpieError('发布功能不可用', 'INTERNAL')
      return { ok: true, result: await publisher.inspect(requireName(body.name)) }
    case 'publish-inspect-all': {
      // 批量:一次请求查完整个本地技能库(站点有批量查重接口时只打一次,否则宿主内部退回逐个查)
      if (!publisher) throw new SkillpieError('发布功能不可用', 'INTERNAL')
      const names = Array.isArray(body.names) ? body.names.map((name) => String(name ?? '')) : []
      if (names.length === 0) throw new SkillpieError('没有要检查的技能', 'BAD_REQUEST')
      if (names.length > 1000) throw new SkillpieError('一次最多检查 1000 个技能', 'BAD_REQUEST')
      return { ok: true, result: { results: await publisher.inspectMany(names) } }
    }
    case 'publish':
      if (!publisher) throw new SkillpieError('发布功能不可用', 'INTERNAL')
      return {
        ok: true,
        result: await publisher.publish({
          normalizedName: requireName(body.name),
          displayName: body.displayName,
          categoryId: body.categoryId,
          description: body.description,
          usageInstructions: body.usageInstructions,
          isFree: body.isFree,
          price: body.price,
        }),
      }
    default:
      throw new SkillpieError(`未知操作: ${action || '(空)'}`, 'BAD_REQUEST')
  }
}

/** 路由处理器:同源限定、拒绝中转访客、错误统一回 { ok:false, error, code }。 */
export function createHandler(deps) {
  return async (req, res) => {
    const send = (status, payload) => {
      try {
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(JSON.stringify(payload))
      } catch { /* 对端已断开 */ }
    }
    try {
      // 中转隧道会把 Origin/Host 剥掉,同源校验对它形同虚设;访客标记头由桥接在剥头之后打上,访客删不掉。
      if (req.headers?.[VISITOR_HEADER] !== undefined) {
        send(403, { ok: false, error: 'visitor request refused', code: 'FORBIDDEN' })
        return
      }
      // Same-origin only: a cross-origin fetch with a "simple" content
      // type would skip preflight and could otherwise trigger writes.
      const origin = req.headers?.origin
      if (typeof origin === 'string' && origin !== '') {
        let sameOrigin = false
        try { sameOrigin = new URL(origin).host === req.headers.host } catch { sameOrigin = false }
        if (!sameOrigin) {
          send(403, { ok: false, error: 'cross-origin request refused', code: 'FORBIDDEN' })
          return
        }
      }
      if (req.method !== 'POST') {
        send(200, { ok: true, service: SERVICE, route: ROUTE })
        return
      }
      send(200, await dispatch(deps, await readBody(req)))
    } catch (error) {
      send(200, {
        ok: false,
        error: error?.message ?? String(error),
        code: typeof error?.code === 'string' ? error.code : 'INTERNAL',
        // 积分不足时带上站点给的余额与技能价格,面板据此提示「还差多少」
        balance: typeof error?.balance === 'number' ? error.balance : undefined,
        price: typeof error?.price === 'number' ? error.price : undefined,
      })
    }
  }
}

/** Cordis plugin entry (service-object export form). */
export default {
  name: SERVICE,
  Config,
  inject: [],
  apply(ctx, config = null) {

    const cfg = config ?? {}
    const baseUrl = cfg.baseUrl ?? DEFAULT_BASE_URL
    // 凭据服务按请求惰性取(进 inject 会让 fiber 永远 pending)。
    const auth = createAuth({
      baseUrl,
      getCredentials: async () => ctx.get('credentials'),
    })
    // skillRoot 留空 = 按宿主规则解析($DSH_AGENTS_HOME/skills,默认 ~/.agents/skills;列表同时扫 $DSH_HOME/skills)
    const skillRoot = typeof cfg.skillRoot === 'string' && cfg.skillRoot.trim() ? cfg.skillRoot.trim() : undefined
    const market = createMarket({ skillRoot, baseUrl, getToken: () => auth.token() })
    const skillhub = createSkillhubMarket({
      skillRoot,
      baseUrl: cfg.skillhubBaseUrl ?? DEFAULT_SKILLHUB_BASE_URL,
    })
    const hubAuth = createHubAuth({
      baseUrl: cfg.skillhubBaseUrl ?? DEFAULT_SKILLHUB_BASE_URL,
      getCredentials: async () => ctx.get('credentials'),
    })
    const marketplace = createUnifiedMarket({ skillpie: market, skillhub })
    const publisher = createPublisher({ skillRoot, baseUrl, getToken: () => auth.token() })
    const openExternal = typeof cfg.openExternal === 'function' ? cfg.openExternal : createOpenExternal()
    const deps = { auth, hubAuth, market, skillhub, marketplace, publisher, openExternal, baseUrl,
      // 装完/卸完技能广播 plugin-manager/changed:宿主 ui-skill 的斜杠目录按会话缓存,
      // 只有插件变动/预设切换/连接重置才失效;借这条已白名单的广播让当前会话当场重取,
      // 不用新开会话(广播沿 cordis 事件冒泡到宿主根上下文,由 api-remotes 转发给客户端)。
      notifySkillsChanged: () => { try { ctx.emit('plugin-manager/changed', { reason: 'skills' }) } catch { /* 没有 emit 通道就退回旧行为 */ } } }

    ctx.effect(() => () => {}, 'dsh-skillmaket: lifetime')

    // HTTP carrier for the client half. Optional: headless assemblies keep
    // the module loadable without the web layer.
    ctx.inject(['webServer'], (child) => {
      child.effect(() => child.webServer.register({
        kind: 'exact',
        path: ROUTE,
        handler: createHandler(deps),
      }), 'dsh-skillmaket: http api')
    })
  },
}

export { createMarket, DEFAULT_BASE_URL, DEFAULT_SKILL_ROOT, SkillMarketError, IDENTITY_RECORD }
