/**
 * dsh-skillmaket — Skillhub (https://skillhub.cn) 技能源（host 半）。
 *
 * 公开接口：
 *   GET /api/skills?page=&pageSize=&sortBy=&order=&keyword=&category=&labels= → { code:0, data:{ skills, total } }
 *   GET /api/v1/categories → { count, items:[{ key, name, nameEn, sortOrder }] }
 *   GET /api/v1/skills/<slug>?namespace=<handle> → { slug, skill, latestVersion, namespace, owner, ... }
 *   GET /api/v1/download?slug=<slug>&namespace=<handle> → 302 → zip
 *
 * 下载的 zip 根目录直接包含 SKILL.md，可直接交给 market.js 的 installArchive 校验和安装。
 * 本地技能目录名由 Skillhub 的 (namespace, slug) 共同生成并附带短哈希：slug 只在
 * namespace 内唯一，只按 slug 安装会让不同 namespace 的同名技能互相覆盖。
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { SkillpieError, pickMessage, requestJson, statusToCode } from './http.js'
import { installArchive, SAFE_NAME } from './market.js'
import { resolveSkillRoots } from './skills-dir.js'

export const DEFAULT_SKILLHUB_BASE_URL = 'https://api.skillhub.cn'
export const DEFAULT_SKILLHUB_SITE_URL = 'https://skillhub.cn'
const PAGE_LIMIT = 24
const MAX_PAGE_LIMIT = 50
const DOWNLOAD_TIMEOUT_MS = 120_000
const MAX_PACKAGE_BYTES = 20 * 1024 * 1024
const CATEGORY_TTL_MS = 5 * 60 * 1000
const SAFE_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SAFE_NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function str(value) {
  return typeof value === 'string' ? value : ''
}

function toFiniteNumber(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function isoDate(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    try { return new Date(value).toISOString() } catch { return null }
  }
  return typeof value === 'string' && value ? value : null
}

/**
 * 把一个 Skillhub (namespace, slug) 变成安全的本地技能目录名（必须能直接作为单段路径）。
 * Skillhub 的 slug 只在 namespace 内唯一，不同 namespace 会共享 slug（如 tencent-docs），
 * 因此目录名必须带上 namespace 的短哈希，否则安装/缓存/列表 key 会互相覆盖。
 */
export function safeSkillhubDirectoryName(slug, namespace = '') {
  const raw = str(slug).trim()
  let name = raw
  if (!SAFE_NAME.test(name)) {
    name = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/g, '')
  }
  if (!name) name = 'skill'
  const nsHash = createHash('sha1').update(str(namespace)).digest('hex').slice(0, 8)
  const prefix = name.slice(0, 55)
  return `${prefix}-${nsHash}`
}

function skillPageUrl(slug, namespace) {
  const ns = str(namespace)
  const tail = ns
    ? `skills/${encodeURIComponent(ns)}/${encodeURIComponent(slug)}`
    : `skills/${encodeURIComponent(slug)}`
  return `${DEFAULT_SKILLHUB_SITE_URL}/${tail}`
}

const SORT_MAP = {
  comprehensive: { sortBy: 'score', order: 'desc' },
  latest: { sortBy: 'updated_at', order: 'desc' },
  downloads: { sortBy: 'downloads', order: 'desc' },
  likes: { sortBy: 'stars', order: 'desc' },
  updated: { sortBy: 'updated_at', order: 'desc' },
}

function sortOf(value) {
  return SORT_MAP[value] ?? SORT_MAP.comprehensive
}

function pageOf(cursor) {
  if (typeof cursor === 'number' && Number.isFinite(cursor)) return Math.max(1, Math.trunc(cursor))
  const text = typeof cursor === 'string' ? cursor.trim().replace(/^sh:/, '') : ''
  const page = Number.parseInt(text, 10)
  return Number.isFinite(page) && page > 0 ? page : 1
}

/**
 * Skillhub 公共 API（无需登录；付费技能也提供公开下载地址，插件只负责把技能包装到本地）。
 */
export function createSkillhubMarket(options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const apiBase = String(options.baseUrl ?? DEFAULT_SKILLHUB_BASE_URL).replace(/\/+$/u, '')
  const roots = resolveSkillRoots({ skillRoot: options.skillRoot, env: options.env })
  const skillRoot = roots.installRoot
  const scanRoots = roots.scanRoots
  const now = options.now ?? Date.now
  let installQueue = Promise.resolve()
  let categoriesCache = null

  async function loadCategories(force = false) {
    if (!force && categoriesCache && now() - categoriesCache.at < CATEGORY_TTL_MS) return categoriesCache.items
    const data = await requestJson(fetchImpl, `${apiBase}/api/v1/categories`, {
      serviceName: 'Skillhub',
      timeout: 20_000,
    })
    if (!Array.isArray(data?.items)) throw new SkillpieError('Skillhub 分类响应格式不正确', 'UPSTREAM')
    const items = data.items
      .filter((item) => item?.active !== false && str(item?.key))
      .map((item) => ({
        id: str(item.key),
        key: str(item.key),
        name: str(item.name) || str(item.key),
        nameEn: str(item.nameEn) || str(item.name) || str(item.key),
        sortOrder: Number(item.sortOrder) || 0,
      }))
      .sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0))
    categoriesCache = { at: now(), items }
    return items
  }

  async function isInstalled(name) {
    const rootsToSearch = scanRoots.length ? scanRoots : [skillRoot]
    return rootsToSearch.some((root) => existsSync(resolve(root, name, 'SKILL.md')))
  }

  function categoryKeyFor(categoryId, categories) {
    const wanted = str(categoryId).trim()
    if (!wanted) return ''
    const hit = categories.find((category) => category.key === wanted
      || category.name === wanted
      || category.nameEn === wanted)
    return hit ? hit.key : wanted
  }

  function mapSkill(raw, categories) {
    const slug = str(raw?.slug)
    const namespace = raw?.namespace && typeof raw.namespace === 'object' ? raw.namespace : {}
    const handle = str(namespace.handle) || str(namespace.displayName) || null
    const categoryKey = str(raw?.category)
    const category = categories.find((item) => item.key === categoryKey)
    const labels = raw?.labels && typeof raw.labels === 'object' ? raw.labels : {}
    const paid = typeof labels.pricing_type === 'string' && labels.pricing_type.trim() !== ''
    const displayName = str(raw?.name) || str(raw?.displayName) || slug
    const normalizedName = safeSkillhubDirectoryName(slug, handle || '')
    const description = str(raw?.description_zh) || str(raw?.description) || str(raw?.summary_zh) || str(raw?.summary) || ''
    const author = str(namespace.displayName) || handle || str(raw?.ownerName) || ''
    return {
      market: 'skillhub',
      id: slug,
      slug,
      namespace: handle,
      name: displayName,
      normalizedName,
      category: category ? (category.name || category.key) : (categoryKey || null),
      categoryId: categoryKey || null,
      description,
      author,
      ownerDisplayName: author,
      ownerAvatarUrl: /^https?:\/\//i.test(str(raw?.ownerAvatarUrl)) ? raw.ownerAvatarUrl : null,
      versionNo: str(raw?.version) || null,
      downloadCount: toFiniteNumber(raw?.downloads),
      likeCount: toFiniteNumber(raw?.stars),
      isFeatured: false,
      // Skillhub 的公开 download API 不需要登录；付费标记保留给未来扩展，当前仍可安装。
      isFree: !paid,
      price: 0,
      updatedAt: isoDate(raw?.updated_at ?? raw?.updatedAt),
      homepage: skillPageUrl(slug, handle),
      iconUrl: /^https?:\/\//i.test(str(raw?.iconUrl)) ? raw.iconUrl : null,
      upstreamSource: str(raw?.source) || null,
      installs: toFiniteNumber(raw?.installs),
    }
  }

  const market = {
    async list(options = {}) {
      const query = str(options.query).trim()
      const size = Math.min(Math.max(Number(options.limit) || PAGE_LIMIT, 1), MAX_PAGE_LIMIT)
      const page = pageOf(options.cursor)
      const categories = await loadCategories().catch(() => [])
      const category = categoryKeyFor(options.categoryId, categories)
      const sort = sortOf(options.sort)
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(size),
        sortBy: sort.sortBy,
        order: sort.order,
      })
      if (query) params.set('keyword', query)
      if (category) params.set('category', category)
      if (options.filter === 'free') params.set('labels', 'pricing_type:!paid')
      if (options.filter === 'paid') params.set('labels', 'pricing_type:paid')

      const data = await requestJson(fetchImpl, `${apiBase}/api/skills?${params.toString()}`, {
        serviceName: 'Skillhub',
        timeout: 20_000,
      })
      if (data?.code !== 0) {
        throw new SkillpieError(str(data?.message) || 'Skillhub 返回错误', 'UPSTREAM')
      }
      const pageData = data?.data
      const rawSkills = Array.isArray(pageData?.skills) ? pageData.skills : []
      const totalCount = toFiniteNumber(pageData?.total, rawSkills.length)
      const exclude = new Set(Array.isArray(options.exclude) ? options.exclude.filter((name) => typeof name === 'string' && name !== '') : [])
      const skills = rawSkills
        .map((skill) => mapSkill(skill, categories))
        .filter((skill) => !exclude.has(skill.normalizedName))

      const hasMore = rawSkills.length > 0 && page * size < totalCount
      return {
        skills,
        nextCursor: hasMore ? `sh:${page + 1}` : null,
        totalCount,
      }
    },

    async categories() {
      const items = await loadCategories()
      return items
        .filter((item) => item.key !== 'pay-skill')
        .map((item) => ({
          id: item.key,
          name: item.name,
          displayName: item.name,
          skillCount: null,
        }))
    },

    async detail(input) {
      const source = typeof input === 'string' ? { slug: input } : (input ?? {})
      const slug = str(source.slug) || str(source.name)
      const namespace = str(source.namespace)
      if (!slug) throw new SkillpieError('技能名不合法', 'BAD_REQUEST')
      const query = namespace ? `?namespace=${encodeURIComponent(namespace)}` : ''
      const data = await requestJson(fetchImpl, `${apiBase}/api/v1/skills/${encodeURIComponent(slug)}${query}`, {
        serviceName: 'Skillhub',
        timeout: 20_000,
      })
      const raw = data?.skill
      if (!raw || typeof raw !== 'object') throw new SkillpieError(`技能不存在: ${slug}`, 'NOT_FOUND')
      const categories = await loadCategories().catch(() => [])
      const latestVersion = data?.latestVersion && typeof data.latestVersion === 'object' ? data.latestVersion : {}
      const summary = mapSkill({
        ...raw,
        slug: str(raw.slug) || slug,
        name: str(raw.displayName) || str(raw.name),
        description_zh: raw.summary_zh,
        description: raw.summary,
        version: str(latestVersion.version),
        downloads: raw.stats?.downloads,
        installs: raw.stats?.installs,
        stars: raw.stats?.stars,
        updated_at: raw.updatedAt ?? raw.updated_at,
        namespace: raw.namespace || data.namespace,
      }, categories)
      const owner = data?.owner && typeof data.owner === 'object' ? data.owner : {}
      if (str(owner.displayName)) {
        summary.author = str(owner.displayName)
        summary.ownerDisplayName = summary.author
      }
      summary.ownerAvatarUrl = /^https?:\/\//i.test(str(owner.image)) ? owner.image : summary.ownerAvatarUrl
      summary.homepage = skillPageUrl(summary.slug, summary.namespace)
      const installed = await isInstalled(summary.normalizedName)
      return {
        ...summary,
        installed,
        usageInstructions: str(raw.overviewMd) || null,
        skillMd: null,
        version: {
          versionNo: str(latestVersion.version) || summary.versionNo || null,
          description: str(latestVersion.changelog) || null,
          author: summary.author || null,
          packageSize: null,
          createdAt: isoDate(latestVersion.createdAt),
        },
      }
    },

    async install(input, options = {}) {
      const source = typeof input === 'string' ? { slug: input } : (input ?? {})
      const slug = str(source.slug) || str(source.name)
      if (!SAFE_SLUG.test(slug)) throw new SkillpieError('Skillhub 技能名不合法', 'BAD_REQUEST')
      const namespace = str(source.namespace)
      if (namespace && !SAFE_NAMESPACE.test(namespace)) throw new SkillpieError('Skillhub 命名空间不合法', 'BAD_REQUEST')
      const normalizedName = safeSkillhubDirectoryName(slug, namespace)
      const targetPath = resolve(skillRoot, normalizedName)
      if (!options.update && existsSync(targetPath)) {
        return { status: 'already-installed', normalizedName, path: targetPath }
      }

      const params = new URLSearchParams({ slug })
      if (namespace) params.set('namespace', namespace)
      const downloadUrl = `${apiBase}/api/v1/download?${params.toString()}`
      let response
      try {
        response = await fetchImpl(downloadUrl, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
      } catch (error) {
        throw new SkillpieError(`Skillhub 技能包下载失败: ${error?.message ?? error}`, 'NETWORK')
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new SkillpieError(
          pickMessage(text, `Skillhub 技能包下载失败 (${response.status})`),
          statusToCode(response.status),
          { status: response.status },
        )
      }
      const declared = Number(response.headers?.get?.('content-length'))
      if (Number.isFinite(declared) && declared > MAX_PACKAGE_BYTES) {
        throw new SkillpieError('技能包超过大小限制', 'PACKAGE')
      }
      const archive = Buffer.from(await response.arrayBuffer())
      if (archive.byteLength > MAX_PACKAGE_BYTES) throw new SkillpieError('技能包超过大小限制', 'PACKAGE')

      const metadata = { market: 'skillhub', slug }
      if (namespace) metadata.namespace = namespace
      const run = async () => installArchive({
        archive,
        normalizedName,
        skillRoot,
        replace: true,
        metadata,
      })
      const result = await (installQueue = installQueue.then(run, run))
      const status = result.status === 'already-installed' ? result.status : options.update ? 'updated' : 'installed'
      return { ...result, status }
    },
  }
  return market
}
