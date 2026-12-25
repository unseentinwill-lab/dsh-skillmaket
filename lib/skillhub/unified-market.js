/**
 * dsh-skillmaket — 技能市场聚合层。
 *
 * 把 SkillPie 和 Skillhub 两个来源整理成同一个列表接口：
 *   - source 单选时直接透传，保持原分页语义；
 *   - 两个来源同时开启时，每页各取一页后合并，再按当前排序字段重排；
 *   - 合并游标分别保存两边的游标，某一来源暂时失败时另一来源仍可展示。
 */
import { SkillpieError } from './http.js'

export const MARKET_SOURCES = ['skillpie', 'skillhub']
const CATEGORY_TTL_MS = 5 * 60 * 1000
const BOTH_CURSOR_PREFIX = 'both:'

function str(value) {
  return typeof value === 'string' ? value : ''
}

/** 接受 undefined / 数组；数组元素只能是已知来源，空数组表示用户没勾选任何来源。 */
export function normalizeSources(value) {
  if (value === undefined || value === null) return [...MARKET_SOURCES]
  if (!Array.isArray(value)) throw new SkillpieError('参数 sources 不合法', 'BAD_REQUEST')
  const picked = new Set()
  for (const item of value) {
    if (typeof item !== 'string' || !MARKET_SOURCES.includes(item)) {
      throw new SkillpieError('参数 sources 不合法', 'BAD_REQUEST')
    }
    picked.add(item)
  }
  return MARKET_SOURCES.filter((source) => picked.has(source))
}

function encodeBothCursor(pie, hub) {
  if (!pie && !hub) return null
  return `${BOTH_CURSOR_PREFIX}${Buffer.from(JSON.stringify({ p: pie || null, s: hub || null })).toString('base64url')}`
}

function decodeBothCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor.startsWith(BOTH_CURSOR_PREFIX)) return { pie: null, hub: null }
  try {
    const parsed = JSON.parse(Buffer.from(cursor.slice(BOTH_CURSOR_PREFIX.length), 'base64url').toString('utf8'))
    return {
      pie: typeof parsed?.p === 'string' && parsed.p ? parsed.p : null,
      hub: typeof parsed?.s === 'string' && parsed.s ? parsed.s : null,
    }
  } catch {
    throw new SkillpieError('分页游标不合法', 'BAD_REQUEST')
  }
}

function interleave(first, second) {
  const result = []
  const length = Math.max(first.length, second.length)
  for (let index = 0; index < length; index += 1) {
    if (index < first.length) result.push(first[index])
    if (index < second.length) result.push(second[index])
  }
  return result
}

function metric(skill, sort) {
  switch (sort) {
    case 'downloads':
      return Number(skill?.downloadCount) || 0
    case 'likes':
      return Number(skill?.likeCount) || 0
    case 'latest':
    case 'updated': {
      const time = Date.parse(skill?.updatedAt || '')
      return Number.isFinite(time) ? time : 0
    }
    default:
      return null
  }
}

function mergeSkills(pieSkills, hubSkills, sort) {
  if (sort === 'comprehensive') return interleave(pieSkills, hubSkills)
  const merged = [...pieSkills, ...hubSkills]
  if (sort !== 'downloads' && sort !== 'likes' && sort !== 'latest' && sort !== 'updated') {
    return interleave(pieSkills, hubSkills)
  }
  return merged.sort((a, b) => {
    const diff = metric(b, sort) - metric(a, sort)
    if (diff !== 0) return diff
    if (a.market !== b.market) return a.market === 'skillpie' ? -1 : 1
    return String(a.name || '').localeCompare(String(b.name || ''))
  })
}

function categoryLabel(category) {
  return str(category?.displayName) || str(category?.name) || str(category?.id)
}

export function createUnifiedMarket({ skillpie, skillhub, now = Date.now }) {
  let categoriesCache = null

  async function loadBothCategories() {
    if (categoriesCache && now() - categoriesCache.at < CATEGORY_TTL_MS) return categoriesCache
    const [pieResult, hubResult] = await Promise.allSettled([skillpie.categories(), skillhub.categories()])
    if (pieResult.status === 'rejected' && hubResult.status === 'rejected') {
      throw pieResult.reason instanceof Error ? pieResult.reason : new SkillpieError('无法读取分类', 'UPSTREAM')
    }
    const pieItems = pieResult.status === 'fulfilled' && Array.isArray(pieResult.value) ? pieResult.value : []
    const hubItems = hubResult.status === 'fulfilled' && Array.isArray(hubResult.value) ? hubResult.value : []
    const merged = new Map()
    const add = (category) => {
      const label = categoryLabel(category)
      if (!label) return
      const key = label.toLocaleLowerCase()
      const count = Number.isFinite(category?.skillCount) ? Number(category.skillCount) : null
      const existing = merged.get(key)
      if (!existing) {
        merged.set(key, { id: label, name: label, displayName: label, skillCount: count })
        return
      }
      if (count !== null) {
        existing.skillCount = existing.skillCount === null ? count : existing.skillCount + count
      }
    }
    pieItems.forEach(add)
    hubItems.forEach(add)
    categoriesCache = { at: now(), pieItems, hubItems, merged: Array.from(merged.values()) }
    return categoriesCache
  }

  function matchCategory(categoryId, items) {
    const wanted = str(categoryId).trim().toLocaleLowerCase()
    if (!wanted) return null
    return items.find((item) => {
      const label = categoryLabel(item).toLocaleLowerCase()
      return str(item?.id).toLocaleLowerCase() === wanted
        || str(item?.name).toLocaleLowerCase() === wanted
        || label === wanted
    }) ?? null
  }

  function warningsOf(results) {
    const warnings = []
    for (const { source, result } of results) {
      if (result.status === 'rejected') {
        warnings.push({
          market: source,
          message: result.reason?.message ?? String(result.reason ?? 'unknown error'),
        })
      }
    }
    return warnings
  }

  async function listBoth(options) {
    const categoryId = str(options.categoryId).trim()
    let pieCategoryId
    let hubCategoryId
    if (categoryId) {
      const categories = await loadBothCategories().catch(() => null)
      if (categories) {
        pieCategoryId = matchCategory(categoryId, categories.pieItems)?.id ?? null
        hubCategoryId = matchCategory(categoryId, categories.hubItems)?.id ?? null
      } else {
        pieCategoryId = categoryId
        hubCategoryId = categoryId
      }
    } else {
      pieCategoryId = undefined
      hubCategoryId = undefined
    }

    const ownerOnly = str(options.ownerUserId) !== ''
    const { pie: pieCursor, hub: hubCursor } = decodeBothCursor(options.cursor)
    const runPie = categoryId ? pieCategoryId !== null : true
    const runHub = !ownerOnly && (categoryId ? hubCategoryId !== null : true)

    const tasks = []
    if (runPie) {
      tasks.push({
        source: 'skillpie',
        result: Promise.resolve().then(() => skillpie.list({
          ...options,
          categoryId: pieCategoryId,
          cursor: pieCursor ?? undefined,
        })),
      })
    }
    if (runHub) {
      tasks.push({
        source: 'skillhub',
        result: Promise.resolve().then(() => skillhub.list({
          ...options,
          categoryId: hubCategoryId,
          cursor: hubCursor ?? undefined,
        })),
      })
    }

    const settled = await Promise.all(tasks.map(async ({ source, result }) => ({
      source,
      result: await result.then(
        (value) => ({ status: 'fulfilled', value }),
        (reason) => ({ status: 'rejected', reason }),
      ),
    })))

    if (settled.length > 0 && settled.every((item) => item.result.status === 'rejected')) {
      const first = settled[0].result
      throw first.reason instanceof Error ? first.reason : new SkillpieError('技能市场暂时不可用', 'UPSTREAM')
    }
    const warnings = warningsOf(settled)
    let pie = null
    let hub = null
    for (const item of settled) {
      if (item.result.status !== 'fulfilled') continue
      if (item.source === 'skillpie') pie = item.result.value
      if (item.source === 'skillhub') hub = item.result.value
    }
    const pieSkills = Array.isArray(pie?.skills) ? pie.skills : []
    const hubSkills = Array.isArray(hub?.skills) ? hub.skills : []
    const skills = mergeSkills(pieSkills, hubSkills, str(options.sort) || 'comprehensive')
    const nextCursor = encodeBothCursor(pie?.nextCursor ?? null, hub?.nextCursor ?? null)
    const totalCount = (Number(pie?.totalCount) || 0) + (Number(hub?.totalCount) || 0)
    return {
      skills,
      nextCursor,
      totalCount,
      ...(warnings.length ? { warnings } : {}),
    }
  }

  return {
    async list(options = {}) {
      const sources = normalizeSources(options.sources)
      if (sources.length === 0) return { skills: [], nextCursor: null, totalCount: 0 }
      if (sources.length === 1) {
        if (sources[0] === 'skillpie') return skillpie.list(options)
        // 「我的发布」是 SkillPie 账户功能；只开了 Skillhub 时不能把作者过滤透传给 Skillhub。
        return str(options.ownerUserId) !== ''
          ? { skills: [], nextCursor: null, totalCount: 0 }
          : skillhub.list(options)
      }
      return listBoth(options)
    },

    async categories(options = {}) {
      const sources = normalizeSources(options.sources)
      if (sources.length === 0) return []
      if (sources.length === 1) return sources[0] === 'skillpie' ? skillpie.categories() : skillhub.categories()
      return (await loadBothCategories()).merged
    },

    async detail(input = {}) {
      if (input.market === 'skillhub') {
        return skillhub.detail({ slug: input.slug || input.name, namespace: input.namespace })
      }
      return skillpie.detail(input.name)
    },

    async install(input = {}) {
      const update = input.update === true
      if (input.market === 'skillhub') {
        return skillhub.install({ slug: input.slug || input.name, namespace: input.namespace }, { update })
      }
      return skillpie.install(input.name, { update })
    },
  }
}
