
/**
 * dsh-skillmaket — SkillPie (https://skillpie.cn) 技能市场客户端 + 安装器(host 半核心)。
 *
 * 接口契约(对照 ~/Projects/skillpie 源码核实):
 *   GET  /api/skills?query=&categoryId=&sortBy=&cursor=&limit=       → { skills, totalCount, nextCursor, hasNextPage }
 *   GET  /api/categories                                              → { categories: [{ id, name, displayName, skillCount? }] }
 *   GET  /api/skills/by-normalized-name/<name>                        → { skill: { ..., version } }
 *   GET  /api/skills/by-normalized-name/<name>/download-url           → { downloadUrl, downloadLimited }
 *   POST /api/skills/<id>/purchase                                    → { success, message }(402 积分不足)
 *   GET  /api/uploads/skills/<file>.zip                               → zip(付费需与 download-url 同一身份)
 *   GET  /api/user/me/purchases?cursor=&limit=                        → { purchases, nextCursor, hasNextPage }
 *   GET  /api/user/me                                                 → { user: { skillPoints, memberLevel, memberExpiresAt, … } }
 *   GET  /api/membership                                              → { success, data: { level, active, expiresAt, tiers, … } }
 *   POST /api/recharge { packageId } / POST /api/membership { tier }  → { success, data: { orderNo, amount, payMode, payUrl, payQrcodeUrl, expiresAt } }
 *   GET  /api/orders/<orderNo>/status                                 → { orderNo, status: PENDING|PAID|CANCELLED }(站点会向网关查单落账)
 *   POST /api/orders/<orderNo>/cancel                                 → { success, message }
 *
 * 鉴权:登录后所有请求带 `Authorization: Bearer <cliAccessToken>`(见 auth.js)。
 * 付费技能:download-url 对已购 / 会员可解锁 / 作者本人返回 200,未登录 401,
 * 未购买 403,当日免费下载配额用完返回 { downloadLimited: true }。
 *
 * 安装目标:用户级技能根 <skillRoot>/<normalizedName>,默认 $DSH_AGENTS_HOME/skills(~/.agents/skills;
 * 与宿主 skill-filesystem 的 user-agents 根一致,DSH 会扫描这里)。
 * 「已安装」列表扫描宿主会扫描的全部用户级根(含 $DSH_HOME/skills),按真实路径去重。
 * 安全措施沿用 ZCode skillMarketInstall.ts:单段安全目录名、逐条目路径校验、
 * 包体积/解压体积/条目数上限、技能目录必须恰好含一个 SKILL.md。
 * 替换安装是原子的:先解压到技能根下的隐藏暂存目录,再 rename 到位。
 */
import { existsSync } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { fromBuffer } from 'yauzl'
import { SkillpieError, pickMessage, requestJson, resolveAbsoluteUrl, statusToCode, trimBaseUrl } from './http.js'
import { DEFAULT_SKILL_ROOT, resolveSkillRoots } from './skills-dir.js'

export { SkillpieError as SkillMarketError }

export const DEFAULT_BASE_URL = 'https://skillpie.cn'
export { DEFAULT_SKILL_ROOT }
/** 技能目录内的来源标记文件:记安装时间,也用来区分「本插件装的」和用户自己放的。 */
export const SIDECAR_FILE = '.dsh-skillmaket.json'
/** 改名前的来源标记文件名,老用户已装的技能仍按它识别为托管。 */
export const LEGACY_SIDECAR_FILES = ['.dsh-skillhub.json', '.dsh-skillpie.json']
/**
 * 技能根下的隐藏暂存目录。放在技能根里是为了和目标目录同卷(rename 才是原子的);
 * 宿主只认根下一层的 <dir>/SKILL.md,这里的嵌套目录不会被当成技能。
 */
export const STAGING_DIR = '.dsh-skillmaket'

const DOWNLOAD_TIMEOUT_MS = 120_000
const MAX_PACKAGE_BYTES = 20 * 1024 * 1024
const MAX_EXTRACTED_BYTES = 20 * 1024 * 1024
const MAX_ARCHIVE_ENTRIES = 4096
const MAX_SKILL_FILE_BYTES = 256 * 1024
const PAGE_LIMIT = 24
const MAX_PAGE_LIMIT = 50
/** 「仅免费」没有服务端筛选:最多合并这么多个上游页来凑满一页。 */
const MAX_FREE_FILTER_PAGES = 4
const PURCHASES_CACHE_MS = 60_000
const MAX_PURCHASE_PAGES = 20
/** 目标目录名:一个安全的单段路径,不可能穿越。 */
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SORTS = new Set(['comprehensive', 'latest', 'downloads', 'likes', 'updated'])

function str(value) {
  return typeof value === 'string' ? value : ''
}

function toFiniteNumber(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** 站点技能 id(Prisma cuid,如 cmt1f62ll000tlxb85n620t8o):小写字母数字,放进 URL 路径段前仍要编码。 */
const SAFE_SKILL_ID = /^[a-z0-9]{1,64}$/i

/** 订单号:站点生成规则 `MBR<时间戳><4位随机>` / 充值 `RC…`,宽松按「大写字母数字、8~64 位」校验。 */
const ORDER_NO = /^[A-Z0-9]{8,64}$/

function assertOrderNo(value) {
  const no = typeof value === 'string' ? value.trim() : ''
  if (!ORDER_NO.test(no)) throw new SkillpieError('订单号无效', 'BAD_REQUEST')
  return no
}

/**
 * 充值档位 —— 站点 lib/recharge-packages.ts 的镜像(下单只传 id,价格以服务端为准)。
 * 只用来在面板上展示;创建订单时会按 id 再核一次。
 */
export const RECHARGE_PACKAGES = Object.freeze([
  { id: 'sp100', points: 100, price: 10, bonus: 0 },
  { id: 'sp300', points: 300, price: 29, bonus: 10 },
  { id: 'sp650', points: 650, price: 59, bonus: 60 },
  { id: 'sp1140', points: 1140, price: 99, bonus: 150 },
  { id: 'sp2390', points: 2390, price: 199, bonus: 400 },
  { id: 'sp4990', points: 4990, price: 399, bonus: 1000, badge: '最划算' },
])

/**
 * 会员档位 —— 站点 lib/services/membership-service.ts MEMBERSHIP_TIERS 的镜像。
 * maxPrice / cloneQuota / downloadQuota 为 null 表示不限。label 用于面板展示。
 */
export const MEMBERSHIP_TIERS = Object.freeze({
  GOLD: Object.freeze({ label: '黄金会员', price: 49, originalPrice: 99, maxPrice: 100, cloneQuota: 20, downloadQuota: 20, agentGrant: false }),
  PLATINUM: Object.freeze({ label: '白金会员', price: 99, originalPrice: 199, maxPrice: 300, cloneQuota: 99, downloadQuota: 99, agentGrant: true }),
  DIAMOND: Object.freeze({ label: '钻石会员', price: 199, originalPrice: 399, maxPrice: null, cloneQuota: null, downloadQuota: null, agentGrant: true }),
})

/**
 * 把站点下单接口返回的 data 规整成插件内部形状:
 * 相对地址按站点根补成绝对;expiresAt 是 Date 的 JSON 形式(ISO 字符串);
 * payQrcodeUrl 只有 qrcode 模式才有。amount 以站点返回为准(会员升级是补差价)。
 */
function normalizeOrder(data, fallback) {
  const orderNo = typeof data?.orderNo === 'string' ? data.orderNo.trim() : ''
  if (!ORDER_NO.test(orderNo)) throw new SkillpieError('站点没有返回有效的订单号', 'UPSTREAM')
  const mode = ['qrcode', 'jsapi', 'sandbox'].includes(data?.payMode) ? data.payMode : 'qrcode'
  let payUrl = null
  let payQrcodeUrl = null
  try {
    if (typeof data?.payUrl === 'string' && data.payUrl.trim()) payUrl = resolveAbsoluteUrl(fallback.baseUrl, data.payUrl)
  } catch {
    payUrl = null
  }
  try {
    if (mode === 'qrcode' && typeof data?.payQrcodeUrl === 'string' && data.payQrcodeUrl.trim()) {
      payQrcodeUrl = resolveAbsoluteUrl(fallback.baseUrl, data.payQrcodeUrl)
    }
  } catch {
    payQrcodeUrl = null
  }
  return {
    orderNo,
    amount: toFiniteNumber(data?.amount, fallback.amount),
    points: toFiniteNumber(data?.points, fallback.points ?? 0),
    bonus: toFiniteNumber(data?.bonus, fallback.bonus ?? 0),
    payMode: mode,
    payUrl,
    payQrcodeUrl,
    expiresAt: typeof data?.expiresAt === 'string' ? data.expiresAt : null,
  }
}

/**
 * 从站点积分不足的文案里取当前余额:"Insufficient skill points. Required: 299, Current: 120 (Cash: 100, Bonus: 20)"
 * → 120;解析不出来返回 null(面板退回不带余额的提示)。
 */
function parseInsufficientBalance(message) {
  const match = /Current:\s*(-?\d+)/i.exec(String(message ?? ''))
  return match ? Number(match[1]) : null
}

/** 宽松映射上游字段:缺字段回退,绝不抛错。 */
function toSummary(skill) {
  const isFree = skill?.isFree !== false
  const category = str(skill?.category)
  return {
    market: 'skillpie',
    id: str(skill?.id),
    name: str(skill?.name),
    normalizedName: str(skill?.normalizedName),
    category: category !== '' ? category : null,
    categoryId: str(skill?.categoryId) || null,
    // 详情接口没有顶层 description,介绍在 version.description 里
    description: str(skill?.description) || str(skill?.version?.description),
    author: str(skill?.author),
    ownerDisplayName: str(skill?.ownerDisplayName),
    // 作者头像(站点给的是站内相对路径时补全成绝对地址;老版本站点没有,前端退回首字圆点)
    ownerAvatarUrl: str(skill?.ownerAvatarUrl) || null,
    // 当前版本序号(站点新增;老站点没有 → null,前端不显示)
    versionNo: str(skill?.versionNo) || null,
    downloadCount: toFiniteNumber(skill?.downloadCount),
    likeCount: toFiniteNumber(skill?.likeCount),
    isFeatured: skill?.isFeatured === true,
    isFree,
    // 价格单位:积分数(不是分);免费技能一律 0。
    price: isFree ? 0 : toFiniteNumber(skill?.price),
    updatedAt: str(skill?.updatedAt) || null,
  }
}

/** 作者头像只认 http(s) 绝对地址:站内相对路径补全,其它协议一律丢弃。 */
function absoluteAvatar(url, baseUrl) {
  if (!url) return null
  const abs = url.startsWith('/') ? resolveAbsoluteUrl(baseUrl, url) : url
  return /^https?:\/\//i.test(abs) ? abs : null
}

/** 宽松解析 SKILL.md frontmatter,给「已安装」列表与「发布技能」预填用。 */
export function parseFrontmatter(text) {
  const meta = { title: null, description: null, category: null }
  if (!text.startsWith('---')) return meta
  const end = text.indexOf('\n---', 3)
  if (end < 0) return meta
  const lines = text.slice(4, end).split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(name|title|description|category):[ \t]*(.*)$/u.exec(lines[index])
    if (!match) continue
    const key = match[1] === 'name' ? 'title' : match[1]
    if (meta[key] != null) continue
    let value = match[2].trim()
    const block = /^[|>][+-]?$/u.exec(value)
    if (block) {
      // YAML 块标量(`description: >` 折行 / `|` 保留换行):后面缩进更深的行都属于这个字段,很多技能这么写
      const body = []
      for (index += 1; index < lines.length && (!lines[index].trim() || /^\s/u.test(lines[index])); index += 1) body.push(lines[index])
      index -= 1
      const indent = body.find((item) => item.trim())?.match(/^\s*/u)[0].length ?? 0
      const content = body.map((item) => item.slice(indent))
      while (content.length && !content[content.length - 1].trim()) content.pop()
      value = block[0].startsWith('|')
        ? content.join('\n').trim()
        : content.map((item) => item.trim()).join(' ').replace(/\s+/gu, ' ').trim()
    } else {
      value = value.replace(/^["']|["']$/gu, '').trim()
    }
    if (value) meta[key] = value
  }
  return meta
}

export function createMarket(options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  // 显式传 skillRoot(测试/自定义配置)= 只认这一个目录;否则按宿主规则解析安装根 + 扫描根
  const roots = resolveSkillRoots({ skillRoot: options.skillRoot, env: options.env })
  const skillRoot = roots.installRoot
  const scanRoots = roots.scanRoots
  const baseUrl = trimBaseUrl(options.baseUrl)
  const getToken = typeof options.getToken === 'function' ? options.getToken : async () => null
  const now = options.now ?? Date.now
  let purchasesCache = null
  // 同一进程内的安装串行执行:暂存目录的清理不能扫到进行中的另一次安装。
  let installQueue = Promise.resolve()

  const assertSafeNormalizedName = (normalizedName) => {
    const name = typeof normalizedName === 'string' ? normalizedName.trim() : ''
    if (!SAFE_NAME.test(name)) {
      throw new SkillpieError(`unsafe skill market name: ${normalizedName}`, 'BAD_REQUEST')
    }
    return name
  }

  /** 在宿主会扫描的各个技能根里按名字找技能目录(自定义 skillRoot 时只有安装根一个)。越界一律拒绝。 */
  async function locateInstalled(name) {
    const rootsToSearch = scanRoots.length ? scanRoots : [skillRoot]
    for (const root of rootsToSearch) {
      const directory = resolve(root, name)
      if (!directory.startsWith(resolve(root) + sep)) throw new SkillpieError('unsafe skill path', 'BAD_REQUEST')
      let stat = null
      try {
        stat = await lstat(directory)
      } catch {
        // 这个根里没有,继续找下一个
      }
      if (stat) return directory
    }
    return resolve(rootsToSearch[0], name)
  }

  const market = {
    /**
     * 发现页列表。options: { query, categoryId, sort, filter, ownerUserId, exclude, cursor, limit }。
     * filter='paid' 走站点的付费专区排序(sortBy=premium);filter='free' 取回后过滤。
     * ownerUserId 只看这个作者的技能(「我的发布」);exclude 是取回后要剔掉的技能名(已安装的)。
     * 取回后还要过滤的(free / exclude)凑不满一页会接着翻页,最多 MAX_FREE_FILTER_PAGES 页。
     * 返回 { skills, nextCursor, totalCount },nextCursor 为 null 表示没有下一页。
     */
    async list(options = {}) {
      const query = typeof options.query === 'string' ? options.query.trim() : ''
      const categoryId = typeof options.categoryId === 'string' ? options.categoryId : ''
      const sort = SORTS.has(options.sort) ? options.sort : 'comprehensive'
      const freeOnly = options.filter === 'free'
      const paidOnly = options.filter === 'paid'
      const ownerUserId = typeof options.ownerUserId === 'string' ? options.ownerUserId.trim() : ''
      const exclude = new Set(Array.isArray(options.exclude) ? options.exclude.filter((name) => typeof name === 'string' && name !== '') : [])
      const size = Math.min(Math.max(Number(options.limit) || PAGE_LIMIT, 1), MAX_PAGE_LIMIT)
      const skills = []
      let cursor = typeof options.cursor === 'string' && options.cursor !== '' ? options.cursor : null
      let totalCount = null
      const pages = freeOnly || exclude.size > 0 ? MAX_FREE_FILTER_PAGES : 1
      for (let page = 0; page < pages; page += 1) {
        const params = new URLSearchParams({ sortBy: paidOnly ? 'premium' : sort, limit: String(size) })
        if (query) params.set('query', query)
        if (categoryId) params.set('categoryId', categoryId)
        if (ownerUserId) params.set('ownerUserId', ownerUserId)
        if (cursor) params.set('cursor', cursor)
        const data = await requestJson(fetchImpl, `${baseUrl}/api/skills?${params.toString()}`)
        const pageSkills = (Array.isArray(data?.skills) ? data.skills : []).map((skill) => {
          const summary = toSummary(skill)
          summary.ownerAvatarUrl = absoluteAvatar(summary.ownerAvatarUrl, baseUrl)
          return summary
        })
        if (totalCount === null) totalCount = toFiniteNumber(data?.totalCount, 0)
        skills.push(...pageSkills.filter((skill) => (!freeOnly || skill.isFree) && !exclude.has(skill.normalizedName)))
        cursor = data?.hasNextPage && data?.nextCursor ? String(data.nextCursor) : null
        if (!cursor || skills.length >= size) break
      }
      return { skills, nextCursor: cursor, totalCount }
    },

    async categories() {
      const data = await requestJson(fetchImpl, `${baseUrl}/api/categories`)
      return (Array.isArray(data?.categories) ? data.categories : [])
        .map((category) => ({
          id: str(category?.id),
          name: str(category?.name),
          displayName: str(category?.displayName) || str(category?.name),
          // 该分类下的技能数(站点新增字段,老版本没有 → null)
          skillCount: category?.skillCount != null && Number.isFinite(Number(category.skillCount)) ? Number(category.skillCount) : null,
        }))
        .filter((category) => category.id !== '')
    },

    /**
     * 技能详情。付费技能的正文(SKILL.md、使用说明)是付费内容:没有安装到本机前
     * 不下发,只给简介;装好之后直接读本机文件即可。
     */
    async detail(normalizedName) {
      const name = assertSafeNormalizedName(normalizedName)
      const data = await requestJson(
        fetchImpl,
        `${baseUrl}/api/skills/by-normalized-name/${encodeURIComponent(name)}`,
        { token: await getToken() },
      )
      const skill = data?.skill
      if (!skill) throw new SkillpieError(`技能不存在: ${name}`, 'NOT_FOUND')
      const summary = toSummary(skill)
      summary.ownerAvatarUrl = absoluteAvatar(summary.ownerAvatarUrl, baseUrl)
      const installedLocally = await locateInstalled(name).then((directory) => existsSync(join(directory, 'SKILL.md')))
      const full = summary.isFree || installedLocally
      const version = skill.version && typeof skill.version === 'object' ? skill.version : null
      return {
        ...summary,
        ownerUserId: str(skill.ownerUserId) || null,
        installed: installedLocally,
        usageInstructions: full ? str(skill.usageInstructions) || null : null,
        skillMd: full ? str(skill.skillMd) || null : null,
        version: version
          ? {
              versionNo: version.versionNo == null ? null : String(version.versionNo),
              description: str(version.description) || null,
              author: str(version.author) || null,
              packageSize: toFiniteNumber(version.packageSize, 0) || null,
              createdAt: str(version.createdAt) || null,
            }
          : null,
      }
    },

    /** 已购买列表(需登录):[{ skillId, skillName, normalizedName, price, purchasedAt }]。 */
    async purchases() {
      const token = await getToken()
      if (!token) throw new SkillpieError('请先登录', 'UNAUTHORIZED')
      if (purchasesCache && purchasesCache.token === token && now() - purchasesCache.at < PURCHASES_CACHE_MS) {
        return purchasesCache.items
      }
      const items = []
      let cursor = null
      for (let page = 0; page < MAX_PURCHASE_PAGES; page += 1) {
        const params = new URLSearchParams({ limit: '50' })
        if (cursor) params.set('cursor', cursor)
        const data = await requestJson(fetchImpl, `${baseUrl}/api/user/me/purchases?${params.toString()}`, { token })
        for (const purchase of Array.isArray(data?.purchases) ? data.purchases : []) {
          items.push({
            skillId: str(purchase?.skillId),
            skillName: str(purchase?.skillName),
            normalizedName: str(purchase?.skillNormalizedName),
            price: toFiniteNumber(purchase?.price),
            purchasedAt: str(purchase?.purchasedAt) || null,
          })
        }
        cursor = data?.hasNextPage && data?.nextCursor ? String(data.nextCursor) : null
        if (!cursor) break
      }
      purchasesCache = { token, at: now(), items }
      return items
    },

    /**
     * 向站点询问下载地址(同时就是「是否已解锁」的判定)。不扣配额以外的任何东西;
     * 已解锁但当日配额用完时抛 DOWNLOAD_LIMITED。
     */
    async resolveDownload(normalizedName) {
      const name = assertSafeNormalizedName(normalizedName)
      let data
      try {
        data = await requestJson(
          fetchImpl,
          `${baseUrl}/api/skills/by-normalized-name/${encodeURIComponent(name)}/download-url`,
          { token: await getToken() },
        )
      } catch (error) {
        if (error instanceof SkillpieError && error.code === 'FORBIDDEN') {
          throw new SkillpieError(error.message, 'NEED_PURCHASE', { status: error.status })
        }
        throw error
      }
      if (data?.downloadLimited === true) {
        throw new SkillpieError('今日下载次数已用完', 'DOWNLOAD_LIMITED')
      }
      const downloadUrl = typeof data?.downloadUrl === 'string' && data.downloadUrl !== ''
        ? resolveAbsoluteUrl(baseUrl, data.downloadUrl)
        : null
      if (!downloadUrl) throw new SkillpieError('技能包下载地址不可用', 'UPSTREAM')
      return { downloadUrl }
    },

    /**
     * 安装(或更新)一个技能到 <skillRoot>/<normalizedName>。
     * 已安装且不允许更新时返回 { status: 'already-installed' },不产生任何网络请求。
     */
    async install(normalizedName, { update = false } = {}) {
      const name = assertSafeNormalizedName(normalizedName)
      const targetPath = resolve(skillRoot, name)
      if (!update && existsSync(targetPath)) {
        return { status: 'already-installed', normalizedName: name, path: targetPath }
      }
      const { downloadUrl } = await market.resolveDownload(name)
      const archive = await downloadArchive(downloadUrl)
      const run = async () => installArchive({
        archive,
        normalizedName: name,
        skillRoot,
        replace: true,
        metadata: { market: 'skillpie' },
      })
      const result = await (installQueue = installQueue.then(run, run))
      // installArchive 一律以 replace 模式跑(先解压校验再原子替换),状态由这里按语义报
      const status = result.status === 'already-installed' ? result.status : update ? 'updated' : 'installed'
      return { ...result, status }
    },

    /**
     * 用积分解锁一个付费技能并装上:POST /api/skills/<id>/purchase → install()。
     * 站点契约(对照 app/api/skills/[id]/purchase/route.ts):成功 200 {success,message};
     * 失败只回 `{ error: message }`,规则码**不进响应体**,只能按状态码分:
     *   402 积分不足(message 形如 "Insufficient skill points. Required: 299, Current: 120 (Cash: 100, Bonus: 20)")
     *   400 其余规则错误:未登录(匿名也是 400 "Authentication required.")、已购买、技能免费、不存在
     * 所以:已购买的(400 + already purchased)不报错,直接走安装;未登录/积分不足翻译成稳定错误码,
     * 积分不足时从 message 里把余额解析出来带给面板。扣积分只发生在 purchase 这一步。
     */
    async purchase(skillId, normalizedName, { update = false } = {}) {
      const id = typeof skillId === 'string' ? skillId.trim() : ''
      if (!SAFE_SKILL_ID.test(id)) throw new SkillpieError('技能 id 无效', 'BAD_REQUEST')
      const name = assertSafeNormalizedName(normalizedName)
      const token = await getToken()
      if (!token) throw new SkillpieError('请先登录', 'UNAUTHORIZED')
      // 已经买过(或会员已解锁)就不再扣积分:install() 自己会走 download-url,能下就说明已解锁。
      // 购买记录有 60s 缓存,可能已经过期(站点上刚买/刚被解锁而本地还没同步到)——
      // 直装被 download-url 拒了(NEED_PURCHASE)就丢掉缓存走真正的 purchase,不要拿旧缓存当结论。
      if (await market.isPurchased(name)) {
        try {
          return { purchased: false, result: await market.install(name, { update }) }
        } catch (error) {
          if (!(error instanceof SkillpieError) || error.code !== 'NEED_PURCHASE') throw error
          purchasesCache = null
        }
      }
      try {
        await requestJson(fetchImpl, `${baseUrl}/api/skills/${encodeURIComponent(id)}/purchase`, { method: 'POST', token })
      } catch (error) {
        if (!(error instanceof SkillpieError)) throw error
        if (error.status === 402) {
          const balance = parseInsufficientBalance(error.message)
          throw new SkillpieError('积分不足', 'INSUFFICIENT_BALANCE', { status: 402, balance })
        }
        if (error.status === 400) {
          // 站点对未登录也回 400;本地有 token 却被拒,基本是令牌过期/被吊销
          if (/Authentication required/i.test(error.message)) throw new SkillpieError('登录已失效,请重新登录', 'UNAUTHORIZED', { status: 401 })
          if (/already purchased/i.test(error.message)) {
            purchasesCache = null
            return { purchased: false, result: await market.install(name, { update }) }
          }
        }
        throw error
      }
      purchasesCache = null
      // 购买成功后取一次新余额(失败不影响安装)
      const balance = await market.balance().catch(() => null)
      return { purchased: true, balance, result: await market.install(name, { update }) }
    },

    /**
     * 每日签到(照官网):POST /api/user/me/check-in,每天一次固定奖励 10 积分(记入活动积分)。
     * 站点今天已签到回 400 `{ error: '今天已经签到过了', alreadyCheckedIn: true }`,这里转成正常结果。
     * 返回 { alreadyCheckedIn, bonusPoints, totalBonusPoints, message }。
     */
    async checkIn() {
      const token = await getToken()
      if (!token) throw new SkillpieError('请先登录', 'UNAUTHORIZED')
      let data
      try {
        data = await requestJson(fetchImpl, `${baseUrl}/api/user/me/check-in`, { method: 'POST', token })
      } catch (error) {
        if (error instanceof SkillpieError && error.status === 400 && /签到/.test(error.message)) {
          return { alreadyCheckedIn: true, bonusPoints: 0, totalBonusPoints: null, message: error.message }
        }
        throw error
      }
      const bonus = Number(data?.bonusPoints)
      const total = Number(data?.totalBonusPoints)
      return {
        alreadyCheckedIn: false,
        bonusPoints: Number.isFinite(bonus) ? bonus : 10,
        totalBonusPoints: Number.isFinite(total) ? total : null,
        message: typeof data?.message === 'string' && data.message ? data.message : '签到成功!获得10积分',
      }
    },

    /** 当前积分余额(/api/user/me 的 skillPoints = 现金点 + 活动点);未登录 → null。 */
    async balance() {
      const token = await getToken()
      if (!token) return null
      const data = await requestJson(fetchImpl, `${baseUrl}/api/user/me`, { token })
      const value = Number(data?.user?.skillPoints)
      return Number.isFinite(value) ? value : null
    },

    /** 某个技能是否已在购买记录里(未登录 → false;购买列表有 60s 缓存)。 */
    async isPurchased(normalizedName) {
      const name = assertSafeNormalizedName(normalizedName)
      if (!(await getToken())) return false
      return (await market.purchases()).some((item) => item.normalizedName === name)
    },

    /**
     * 充值档位:站点套餐表(lib/recharge-packages.ts)的镜像。下单接口只收 packageId,
     * 金额/积分/赠送全部以服务端为准,这里只是给面板展示用的副本——
 * 站点改档位时这里要跟着改,否则面板上显示的价格会和实际扣款不一致。
     * 1 元 = 10 积分,大额额外赠送。
     */
    rechargePackages() {
      return RECHARGE_PACKAGES.map((pkg) => ({ ...pkg }))
    },

    /**
     * 创建充值订单(微信支付):POST /api/recharge { packageId }。
     * 返回 { orderNo, amount, points, bonus, payMode: 'qrcode'|'jsapi'|'sandbox', payUrl(绝对), payQrcodeUrl(绝对或 null), expiresAt }。
     * payMode 由站点按请求的 User-Agent 选:插件宿主不是微信内置浏览器,固定拿到 qrcode(或非生产的 sandbox)。
     * 站点规则错误(未登录/未知套餐)回 401/400 `{ error }`;网关未配置回 500。
     */
    async createRechargeOrder(packageId) {
      const id = typeof packageId === 'string' ? packageId.trim() : ''
      if (!RECHARGE_PACKAGES.some((pkg) => pkg.id === id)) throw new SkillpieError('充值档位无效', 'BAD_REQUEST')
      const token = await getToken()
      if (!token) throw new SkillpieError('请先登录', 'UNAUTHORIZED')
      const pkg = RECHARGE_PACKAGES.find((item) => item.id === id)
      const data = await requestJson(fetchImpl, `${baseUrl}/api/recharge`, { method: 'POST', token, body: { packageId: id } })
      return normalizeOrder(data?.data, { baseUrl, amount: pkg.price, points: pkg.points, bonus: pkg.bonus })
    },

    /**
     * 创建会员订单(微信支付):POST /api/membership { tier }。
     * 返回同 createRechargeOrder,另带 tier/tierLabel/originalPrice;升级时 amount 是补差价、
     * originalPrice 是新档全价。规则错误(降级/无效档位)回 400 `{ error, code }`,未登录 500。
     */
    async createMembershipOrder(tier) {
      const key = typeof tier === 'string' ? tier.trim().toUpperCase() : ''
      const config = MEMBERSHIP_TIERS[key]
      if (!config) throw new SkillpieError('会员档位无效', 'BAD_REQUEST')
      const token = await getToken()
      if (!token) throw new SkillpieError('请先登录', 'UNAUTHORIZED')
      let data
      try {
        data = await requestJson(fetchImpl, `${baseUrl}/api/membership`, { method: 'POST', token, body: { tier: key } })
      } catch (error) {
        if (error instanceof SkillpieError && error.upstreamCode === 'DOWNGRADE_NOT_ALLOWED') {
          throw new SkillpieError('会员有效期内不能降级,到期后再购买', 'DOWNGRADE_NOT_ALLOWED', { status: 400 })
        }
        throw error
      }
      const order = normalizeOrder(data?.data, { baseUrl, amount: config.price })
      return { ...order, tier: key, tierLabel: config.label, originalPrice: config.originalPrice }
    },

    /** 当前会员状态:GET /api/membership → { level, label, active, expiresAt, maxPrice, downloadQuota, downloadUsedToday, tiers }。 */
    async membership() {
      const token = await getToken()
      if (!token) throw new SkillpieError('请先登录', 'UNAUTHORIZED')
      const data = await requestJson(fetchImpl, `${baseUrl}/api/membership`, { token })
      return data?.data ?? null
    },

    /**
     * 订单支付状态(轮询用):GET /api/orders/<orderNo>/status → { orderNo, status: 'PENDING'|'PAID'|'CANCELLED', paidAt, tradeNo }。
     * 站点会顺带向支付网关查一次最新状态并落账,所以 PAID 一出现就是已到账。
     */
    async orderStatus(orderNo) {
      const no = assertOrderNo(orderNo)
      const token = await getToken()
      if (!token) throw new SkillpieError('请先登录', 'UNAUTHORIZED')
      const data = await requestJson(fetchImpl, `${baseUrl}/api/orders/${encodeURIComponent(no)}/status`, { token })
      const status = String(data?.status ?? 'PENDING').toUpperCase()
      return { orderNo: String(data?.orderNo ?? no), status: ['PENDING', 'PAID', 'CANCELLED'].includes(status) ? status : 'PENDING' }
    },

    /** 取消未支付订单:POST /api/orders/<orderNo>/cancel。已支付/不存在也当作取消失败返回 false,不抛错。 */
    async cancelOrder(orderNo) {
      const no = assertOrderNo(orderNo)
      const token = await getToken()
      if (!token) return false
      try {
        const data = await requestJson(fetchImpl, `${baseUrl}/api/orders/${encodeURIComponent(no)}/cancel`, { method: 'POST', token })
        return data?.success === true
      } catch {
        return false
      }
    },

    /**
     * 「已解锁就直接装」:给面板的解锁等待轮询用,只打一次 download-url。
     * 未登录 / 未购买 / 配额用完分别返回 reason,不抛错;已安装也算 installed。
     */
    async installIfUnlocked(normalizedName) {
      const name = assertSafeNormalizedName(normalizedName)
      if (!(await getToken())) return { installed: false, reason: 'login' }
      try {
        return { installed: true, result: await market.install(name) }
      } catch (error) {
        if (error instanceof SkillpieError) {
          if (error.code === 'UNAUTHORIZED') return { installed: false, reason: 'login' }
          if (error.code === 'NEED_PURCHASE') return { installed: false, reason: 'purchase' }
          if (error.code === 'DOWNLOAD_LIMITED') return { installed: false, reason: 'limit' }
        }
        throw error
      }
    },

    /**
     * 已安装的技能:扫描宿主会扫描的用户级技能根(默认 ~/.agents/skills 与 ~/.dsh/skills,按真实路径去重;
     * 自定义 skillRoot 时只扫它)。含用户自己放进去的;managed=true 表示本插件装的。
     * source 与宿主一致:'user-agents' | 'user-dsh' | 'custom'。
     */
    async installed() {
      const skills = []
      const seen = new Set()
      for (const [index, root] of scanRoots.entries()) {
        let entries
        try {
          entries = await readdir(root, { withFileTypes: true })
        } catch {
          continue
        }
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue
          // 目录,或指向目录的软链(宿主按 stat 跟进链接;悬空链接 existsSync 为 false 会被下面拦掉)
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
          const directory = join(root, entry.name)
          const skillFile = join(directory, 'SKILL.md')
          if (!existsSync(skillFile)) continue
          let real = directory
          try {
            real = await realpath(directory)
          } catch {
            // 读不到真实路径就按原样去重
          }
          if (seen.has(real)) continue
          seen.add(real)
          let meta = { title: null, description: null, category: null }
          let installedAt = null
          let installedMarket = null
          let installedSlug = null
          let installedNamespace = null
          try {
            meta = parseFrontmatter((await readFile(skillFile, 'utf8')).slice(0, 4096))
          } catch {
            // SKILL.md 读不出来也照常列出目录名。
          }
          for (const marker of [SIDECAR_FILE, ...LEGACY_SIDECAR_FILES]) {
            try {
              const sidecar = JSON.parse(await readFile(join(directory, marker), 'utf8'))
              if (installedMarket === null && (sidecar?.market === 'skillpie' || sidecar?.market === 'skillhub')) installedMarket = sidecar.market
              if (installedSlug === null && typeof sidecar?.slug === 'string') installedSlug = sidecar.slug
              if (installedNamespace === null && typeof sidecar?.namespace === 'string') installedNamespace = sidecar.namespace
              if (typeof sidecar?.installedAt === 'string') { installedAt = sidecar.installedAt; break }
            } catch {
              // 没有来源标记 = 不是本插件装的。
            }
          }
          skills.push({
            normalizedName: entry.name,
            title: meta.title,
            description: meta.description,
            category: meta.category,
            installedAt,
            managed: installedAt !== null,
            market: installedAt !== null ? (installedMarket ?? 'skillpie') : null,
            slug: installedSlug,
            namespace: installedNamespace,
            source: roots.custom ? 'custom' : index === 0 ? 'user-agents' : 'user-dsh',
            path: directory,
          })
        }
      }
      skills.sort((a, b) => (a.normalizedName < b.normalizedName ? -1 : a.normalizedName > b.normalizedName ? 1 : 0))
      return skills
    },

    /**
     * 卸载:只动技能根下一层、带 SKILL.md 的目录。先改名挪进暂存区再删——
     * 宿主的目录监听只会看到一次改名,删到一半也不会留下半个技能。越界一律拒绝:
     * 名字必须是一段安全目录名,真实路径必须仍在某个技能根里。
     * 技能可能在任意一个扫描根里(如 $DSH_HOME/skills 独有的),暂存区跟着它所在的根走。
     */
    async uninstall(normalizedName) {
      const name = assertSafeNormalizedName(normalizedName)
      const directory = await locateInstalled(name)
      let stat
      try {
        stat = await lstat(directory)
      } catch {
        throw new SkillpieError(`尚未安装: ${name}`, 'NOT_FOUND')
      }
      // 软链只摘掉链接本身,绝不跟进到链接指向的目录。
      if (stat.isSymbolicLink()) {
        await rm(directory, { force: true })
        return { normalizedName: name, path: directory, symlink: true }
      }
      if (!stat.isDirectory() || !existsSync(join(directory, 'SKILL.md'))) {
        throw new SkillpieError(`不是技能目录,不删: ${name}`, 'BAD_REQUEST')
      }
      // 所在的根按真实路径找(目录可能经过软链,比如 /tmp → /private/tmp):必须有一个扫描根的真实路径是它的祖先,否则不删
      const realDirectory = await realpath(directory)
      let owner = null
      for (const root of scanRoots.length ? scanRoots : [skillRoot]) {
        const realRoot = await realpath(root).catch(() => null)
        if (realRoot && realDirectory.startsWith(realRoot + sep)) {
          owner = root
          break
        }
      }
      if (!owner) throw new SkillpieError('unsafe skill path', 'BAD_REQUEST')
      // 暂存区跟着技能所在的根走(跨设备 rename 会失败,宿主也按根监听);挪动的是真实路径下的目录
      const stagingRoot = join(owner, STAGING_DIR)
      await mkdir(stagingRoot, { recursive: true })
      const trash = join(stagingRoot, `removed-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
      await rename(realDirectory, trash)
      await rm(trash, { recursive: true, force: true })
      await pruneStaging(stagingRoot)
      return { normalizedName: name, path: directory }
    },

    /** 读本机已安装技能的 SKILL.md 正文(给「查看说明」用)。 */
    async skillFile(normalizedName) {
      const name = assertSafeNormalizedName(normalizedName)
      const directory = await locateInstalled(name)
      const file = join(directory, 'SKILL.md')
      if (!existsSync(file)) throw new SkillpieError(`尚未安装: ${name}`, 'NOT_FOUND')
      const text = await readFile(file, 'utf8')
      return { normalizedName: name, text: text.slice(0, MAX_SKILL_FILE_BYTES) }
    },
  }
  return market

  async function downloadArchive(url) {
    const token = await getToken()
    let response
    try {
      response = await fetchImpl(url, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      })
    } catch (error) {
      throw new SkillpieError(`技能包下载失败: ${error?.message ?? error}`, 'NETWORK')
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new SkillpieError(
        pickMessage(text, `技能包下载失败 (${response.status})`),
        statusToCode(response.status) === 'FORBIDDEN' ? 'NEED_PURCHASE' : statusToCode(response.status),
        { status: response.status },
      )
    }
    const declared = Number(response.headers?.get?.('content-length'))
    if (Number.isFinite(declared) && declared > MAX_PACKAGE_BYTES) {
      throw new SkillpieError('技能包超过大小限制', 'PACKAGE')
    }
    return Buffer.from(await response.arrayBuffer())
  }
}

/** child 是否位于 parent 目录之下(比较必须带平台分隔符:Windows 的 resolve() 返回反斜杠)。 */
export function isPathInside(parent, child, separator = sep) {
  const base = parent.endsWith(separator) ? parent : parent + separator
  return child.startsWith(base)
}

/**
 * 解压下载好的技能包并把技能目录原子地放到位。
 * replace=false 且目标已存在时返回 already-installed;replace=true 时先解压校验、
 * 成功后才替换旧版本(旧版本在替换失败时会放回去)。
 */
export async function installArchive({ archive, normalizedName, skillRoot, replace = false, metadata = null }) {
  if (!(archive instanceof Buffer) || archive.byteLength === 0) throw new SkillpieError('技能包是空的', 'PACKAGE')
  if (archive.byteLength > MAX_PACKAGE_BYTES) throw new SkillpieError('技能包超过大小限制', 'PACKAGE')
  if (!SAFE_NAME.test(normalizedName)) throw new SkillpieError(`unsafe skill market directory name: ${normalizedName}`, 'BAD_REQUEST')
  const root = resolve(skillRoot)
  const targetPath = resolve(root, normalizedName)
  if (!isPathInside(root, targetPath)) throw new SkillpieError('unsafe skill install target', 'BAD_REQUEST')
  if (existsSync(targetPath) && !replace) {
    return { status: 'already-installed', normalizedName, path: targetPath }
  }
  await mkdir(root, { recursive: true })
  const stagingRoot = join(root, STAGING_DIR)
  await mkdir(stagingRoot, { recursive: true })
  await clearStaleStaging(stagingRoot)
  const work = await mkdtemp(join(stagingRoot, 'tmp-'))
  try {
    const extractRoot = join(work, 'package')
    await extractZipArchive(archive, extractRoot)
    const sourceDir = await locateSkillDirectory(extractRoot)
    const sidecar = {
      ...(metadata && typeof metadata === 'object' ? metadata : {}),
      normalizedName,
      installedAt: new Date().toISOString(),
    }
    await writeFile(join(sourceDir, SIDECAR_FILE), `${JSON.stringify(sidecar, null, 2)}\n`)
    const staged = join(work, 'skill')
    await cp(sourceDir, staged, { recursive: true, errorOnExist: true, force: false })
    let backup = null
    if (existsSync(targetPath)) {
      backup = join(work, 'previous')
      await rename(targetPath, backup)
    }
    try {
      await rename(staged, targetPath)
    } catch (error) {
      if (backup) await rename(backup, targetPath).catch(() => {})
      throw error
    }
    return { status: replace ? 'updated' : 'installed', normalizedName, path: targetPath }
  } finally {
    await rm(work, { recursive: true, force: true })
    await pruneStaging(stagingRoot)
  }
}

/** 暂存目录空了就撤掉,别在技能根下留一个空壳。 */
async function pruneStaging(stagingRoot) {
  try {
    if ((await readdir(stagingRoot)).length === 0) await rmdir(stagingRoot)
  } catch {
    // 撤不掉也无妨:宿主只认根下一层的 <dir>/SKILL.md。
  }
}

/** 清掉上次异常退出遗留的暂存目录(安装已串行化,轮到自己时剩下的都是遗留)。 */
async function clearStaleStaging(stagingRoot) {
  try {
    for (const entry of await readdir(stagingRoot, { withFileTypes: true })) {
      if (entry.name.startsWith('tmp-') || entry.name.startsWith('removed-')) {
        await rm(join(stagingRoot, entry.name), { recursive: true, force: true })
      }
    }
  } catch {
    // 清理失败不影响本次安装。
  }
}

/** 逐条目路径安全 + 总体积/条目数上限,然后流式解压。 */
async function extractZipArchive(archive, targetDir) {
  const zip = await openZipBuffer(archive).catch((error) => {
    throw new SkillpieError(`技能包不是有效的 zip: ${error?.message ?? error}`, 'PACKAGE')
  })
  let extractedBytes = 0
  let entryCount = 0
  const resolvedTarget = resolve(targetDir)

  await new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      // yauzl 自己的包校验(路径、尺寸不符等)也算「技能包有问题」,给稳定的错误码
      const cause = error instanceof Error ? error : new Error(String(error))
      const message = cause.message || ''
      rejectPromise(error instanceof SkillpieError || !/^(invalid|absolute|end of central|compressed\/uncompressed)/i.test(message)
        ? cause
        : new SkillpieError(`技能包不合法: ${message}`, 'PACKAGE'))
      try { zip.close() } catch { /* already closed */ }
    }
    const safeTargetFor = (fileName) => {
      if (fileName.startsWith('/') || fileName.includes('\\')) {
        throw new SkillpieError(`unsafe skill package entry: ${fileName}`, 'PACKAGE')
      }
      const segments = fileName.split('/')
      if (segments.some((segment) => segment === '' || segment === '..' || segment === '.')) {
        throw new SkillpieError(`unsafe skill package entry: ${fileName}`, 'PACKAGE')
      }
      const target = resolve(resolvedTarget, ...segments)
      if (!isPathInside(resolvedTarget, target)) {
        throw new SkillpieError(`unsafe skill package entry: ${fileName}`, 'PACKAGE')
      }
      return target
    }

    zip.on('error', fail)
    zip.on('entry', (entry) => {
      entryCount += 1
      if (entryCount > MAX_ARCHIVE_ENTRIES) {
        fail(new SkillpieError('技能包条目过多', 'PACKAGE'))
        return
      }
      if (extractedBytes + entry.uncompressedSize > MAX_EXTRACTED_BYTES) {
        fail(new SkillpieError('技能包解压后超过大小限制', 'PACKAGE'))
        return
      }
      let targetPath
      const isDirectory = entry.fileName.endsWith('/')
      try {
        // 目录条目带尾斜杠:先去掉再查段,免得 'dir/' 看起来像空段。
        targetPath = safeTargetFor(isDirectory ? entry.fileName.slice(0, -1) : entry.fileName)
      } catch (error) {
        fail(error)
        return
      }
      void (async () => {
        try {
          if (isDirectory) {
            await mkdir(targetPath, { recursive: true })
          } else {
            const stream = await openZipEntryStream(zip, entry)
            const chunks = []
            for await (const chunk of stream) chunks.push(Buffer.from(chunk))
            const content = Buffer.concat(chunks)
            extractedBytes += content.byteLength
            if (extractedBytes > MAX_EXTRACTED_BYTES) {
              throw new SkillpieError('技能包解压后超过大小限制', 'PACKAGE')
            }
            await mkdir(dirname(targetPath), { recursive: true })
            await writeFile(targetPath, content)
          }
          if (!settled) zip.readEntry()
        } catch (error) {
          fail(error)
        }
      })()
    })
    zip.on('end', () => {
      if (settled) return
      settled = true
      resolvePromise()
    })
    zip.readEntry()
  })
  try { zip.close() } catch { /* already closed */ }
}

function openZipBuffer(buffer) {
  return new Promise((resolvePromise, rejectPromise) => {
    fromBuffer(buffer, { lazyEntries: true, autoClose: false }, (error, zip) => {
      if (error || !zip) {
        rejectPromise(error ?? new Error('failed to open skill package'))
        return
      }
      resolvePromise(zip)
    })
  })
}

function openZipEntryStream(zip, entry) {
  return new Promise((resolvePromise, rejectPromise) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        rejectPromise(error ?? new Error('failed to read skill package entry'))
        return
      }
      resolvePromise(stream)
    })
  })
}

/** zip 根就是技能(根下有 SKILL.md),或者恰好一个子目录里有。 */
async function locateSkillDirectory(extractRoot) {
  const skillFile = join(extractRoot, 'SKILL.md')
  if (existsSync(skillFile)) return extractRoot
  const candidates = []
  const entries = await readdir(extractRoot, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = join(extractRoot, entry.name)
    if (existsSync(join(candidate, 'SKILL.md'))) candidates.push(candidate)
  }
  if (candidates.length !== 1) {
    throw new SkillpieError(
      candidates.length === 0 ? '技能包里没有 SKILL.md' : '技能包里有多个技能目录',
      'PACKAGE',
    )
  }
  return candidates[0]
}
