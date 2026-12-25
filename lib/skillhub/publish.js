// 「发布技能」:把本地技能目录(技能根下的 <name>)打包成 zip,经 skillpie 的 CLI 上传接口发布。
// 技能根与宿主一致:默认 $DSH_AGENTS_HOME/skills(~/.agents/skills),显式配置 skillRoot 时只认它。
// 规则(用户要求):技能派上已存在同标识的技能 → 校验不通过,不允许发布(服务端本身允许本人再发新版本,这里一律拦)。
import { lstat, readdir, readFile, stat } from 'node:fs/promises'
import { join, posix, sep } from 'node:path'
import { requestJson, SkillpieError, trimBaseUrl } from './http.js'
import { DEFAULT_BASE_URL, parseFrontmatter } from './market.js'
import { resolveSkillRoots } from './skills-dir.js'
import { buildZip } from './zip.js'

/** 站点 /openapi/skills/upload 的上限(10MB),这里按压缩后与原始体积双重限制。 */
export const MAX_PACKAGE_BYTES = 10 * 1024 * 1024
const EXISTS_BATCH = 100 // 站点批量查重接口一次最多 100 个标识
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_ENTRIES = 2000
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.idea', '.vscode', '.DS_Store'])
const SKIP_FILES = new Set(['.dsh-skillhub.json', '.DS_Store', 'Thumbs.db'])
/** 可能带密钥的文件:不进包,也不该出现在公开的技能里(.env.example/sample/template 这类模板保留)。 */
const SENSITIVE_FILES = /^(?:\.env(?!(?:\.(?:example|sample|template))$)(?:\..+)?|.+\.pem|.+\.key|.+\.p12|.+\.pfx|id_rsa.*|id_ed25519.*|credentials?\.json|secrets?\.json|.+\.pyc)$/i
const SAFE_DIR_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** 与 skillpie 站点 normalizeSkillName 同式:小写、非字母数字折成 `-`。 */
export function normalizeSkillName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1 }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/** 递归收集目录下的文件(跳过软链、无关目录与敏感文件),返回 zip 条目。 */
async function collectFiles(root) {
  const entries = []
  const excluded = []
  const walk = async (directory, prefix) => {
    const items = await readdir(directory, { withFileTypes: true })
    for (const item of items) {
      const absolute = join(directory, item.name)
      const relative = prefix ? `${prefix}/${item.name}` : item.name
      if (item.isSymbolicLink()) { excluded.push(relative); continue }
      if (item.isDirectory()) {
        if (SKIP_DIRS.has(item.name)) { excluded.push(`${relative}/`); continue }
        await walk(absolute, relative)
        continue
      }
      if (!item.isFile()) { excluded.push(relative); continue }
      if (SKIP_FILES.has(item.name) || SENSITIVE_FILES.test(item.name)) { excluded.push(relative); continue }
      const stats = await lstat(absolute)
      if (stats.size > MAX_FILE_BYTES) throw new SkillpieError(`文件「${relative}」超过 8MB,不能打包`, 'PACKAGE_TOO_LARGE')
      entries.push({ name: relative.split(sep).join(posix.sep), data: await readFile(absolute), mtime: stats.mtime })
      if (entries.length > MAX_ENTRIES) throw new SkillpieError('技能目录文件过多,不能打包', 'PACKAGE_TOO_LARGE')
    }
  }
  await walk(root, '')
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return { entries, excluded }
}

export function createPublisher(options = {}) {
  const { fetchImpl = globalThis.fetch, baseUrl = DEFAULT_BASE_URL, getToken = async () => null } = options
  const roots = resolveSkillRoots({ skillRoot: options.skillRoot, env: options.env })
  const skillRoot = roots.installRoot
  const root = trimBaseUrl(baseUrl)

  /** 目录,或指向目录的软链(与宿主一致:readdir 的 dirents 对软链只报 isSymbolicLink,要 stat 跟进);悬空链接不算。 */
  const isSkillDirectory = async (directory) => {
    const stats = await lstat(directory).catch(() => null)
    if (!stats) return false
    if (stats.isDirectory()) return true
    if (!stats.isSymbolicLink()) return false
    return stat(directory).then((info) => info.isDirectory(), () => false)
  }

  const resolveDirectory = async (name) => {
    if (!SAFE_DIR_NAME.test(String(name ?? ''))) throw new SkillpieError('技能目录名不合法', 'BAD_REQUEST')
    // 在宿主会扫描的各个技能根里找(自定义 skillRoot 时只有一个);按真实路径校验,越界一律拒绝
    const candidates = []
    for (const root of roots.scanRoots.length ? roots.scanRoots : [skillRoot]) {
      const directory = join(root, name)
      if (await isSkillDirectory(directory)) candidates.push({ directory, root })
    }
    if (candidates.length === 0) throw new SkillpieError(`本地技能库里没有「${name}」`, 'NOT_FOUND')
    return candidates[0]
  }

  const readSkill = async (directory, name) => {
    let text
    try {
      text = await readFile(join(directory, 'SKILL.md'), 'utf8')
    } catch {
      throw new SkillpieError(`「${name}」缺少 SKILL.md,无法发布`, 'NO_SKILL_MD')
    }
    const meta = parseFrontmatter(text.slice(0, 4096))
    return {
      normalizedName: name,
      slug: normalizeSkillName(name),
      displayName: meta.title || name,
      description: meta.description || '',
      categoryText: meta.category || '',
      skillMd: text.replace(/\r\n?/g, '\n'),
    }
  }

  const summarize = (skill, files, root) => ({
    normalizedName: skill.normalizedName,
    slug: skill.slug,
    displayName: skill.displayName,
    description: skill.description,
    categoryText: skill.categoryText,
    path: join(root, skill.normalizedName),
    files: files.entries.length,
    size: files.entries.reduce((sum, entry) => sum + entry.data.length, 0),
    sizeText: formatBytes(files.entries.reduce((sum, entry) => sum + entry.data.length, 0)),
    excluded: files.excluded,
  })

  /** 技能派上是否已有同标识技能(按站点自己的标准化规则查详情接口)。 */
  const findExisting = async (slug) => {
    let data
    try {
      data = await requestJson(fetchImpl, `${root}/api/skills/by-normalized-name/${encodeURIComponent(slug)}`, {})
    } catch (error) {
      if (error.code === 'NOT_FOUND') return null
      throw error
    }
    const skill = data?.skill
    if (!skill) return null
    return {
      name: skill.name,
      ownerDisplayName: skill.ownerDisplayName || '',
      ownerUserId: skill.ownerUserId || '',
      versionNo: skill.version?.versionNo ?? null,
    }
  }

  const toExisting = (skill) => (skill
    ? { name: skill.name, ownerDisplayName: skill.ownerDisplayName || '', ownerUserId: skill.ownerUserId || '', versionNo: skill.versionNo ?? null }
    : null)

  /**
   * 批量查重:一次请求问站点哪些标识已发布(POST /api/skills/exists,每批最多 100 个)。
   * 老站点没有这个接口(404/405)时退回逐个查详情接口(并发 3),功能不变只是慢。
   */
  const findExistingMany = async (slugs) => {
    const unique = [...new Set(slugs)].filter(Boolean)
    const found = {}
    for (let index = 0; index < unique.length; index += EXISTS_BATCH) {
      const batch = unique.slice(index, index + EXISTS_BATCH)
      let data
      try {
        data = await requestJson(fetchImpl, `${root}/api/skills/exists`, { method: 'POST', body: { names: batch } })
      } catch (error) {
        // 路由不存在:Next 对未注册的 POST 回 405(生产站实测),有的部署回 404
        if (error.code !== 'NOT_FOUND' && error.status !== 405) throw error
        let cursor = 0
        const worker = async () => {
          while (cursor < batch.length) { const slug = batch[cursor]; cursor += 1; found[slug] = await findExisting(slug) }
        }
        await Promise.all([worker(), worker(), worker()])
        continue
      }
      for (const slug of batch) found[slug] = toExisting(data?.skills?.[slug] ?? null)
    }
    return found
  }

  /** 发布前检查:本地目录可打包 + 技能派上不存在。 */
  const inspect = async (name) => {
    const located = await resolveDirectory(name)
    const skill = await readSkill(located.directory, name)
    const [files, existing] = await Promise.all([collectFiles(located.directory), findExisting(skill.slug)])
    return { skill: summarize(skill, files, located.root), existing }
  }

  const publish = async (input) => {
    const name = String(input?.normalizedName ?? input?.name ?? '')
    const token = await getToken()
    if (!token) throw new SkillpieError('请先登录技能派', 'UNAUTHORIZED')
    const located = await resolveDirectory(name)
    const skill = await readSkill(located.directory, name)
    // 先查技能派:已存在就直接拦(比表单校验更根本),也不给上传机会。
    const existing = await findExisting(skill.slug)
    if (existing) {
      const by = existing.ownerDisplayName ? `${existing.ownerDisplayName} 发布的 ` : ''
      throw new SkillpieError(`「${existing.name}」已在技能派上架(${by}v${existing.versionNo ?? 1}),不能重复发布`, 'SKILL_EXISTS')
    }
    const displayName = String(input.displayName ?? '').trim() || skill.displayName
    const description = String(input.description ?? '').trim() || skill.description
    if (!displayName) throw new SkillpieError('技能名称不能为空', 'BAD_REQUEST')
    if (!description) throw new SkillpieError('技能简介不能为空', 'BAD_REQUEST')
    const files = await collectFiles(located.directory)
    const rawSize = files.entries.reduce((sum, entry) => sum + entry.data.length, 0)
    if (rawSize > MAX_PACKAGE_BYTES) throw new SkillpieError(`技能目录 ${formatBytes(rawSize)},超过 10MB 上限`, 'PACKAGE_TOO_LARGE')
    if (!files.entries.some((entry) => entry.name === 'SKILL.md')) throw new SkillpieError(`「${name}」缺少 SKILL.md,无法发布`, 'NO_SKILL_MD')
    const archive = buildZip(files.entries)
    if (archive.length > MAX_PACKAGE_BYTES) throw new SkillpieError(`打包后 ${formatBytes(archive.length)},超过 10MB 上限`, 'PACKAGE_TOO_LARGE')

    const form = new FormData()
    form.set('file', new Blob([archive], { type: 'application/zip' }), `${skill.slug}.zip`)
    form.set('name', displayName)
    form.set('normalizedName', skill.slug)
    form.set('categoryId', String(input.categoryId ?? ''))
    form.set('description', description)
    form.set('usageInstructions', String(input.usageInstructions ?? ''))
    // 定价:免费/收费 + 价格(1~9999 积分)。不带这个字段时站点保持技能原值,所以这里总是明确传
    const isFree = input.isFree !== false
    const price = isFree ? null : Number(input.price)
    if (!isFree && !(Number.isInteger(price) && price >= 1 && price <= 9999)) throw new SkillpieError('收费技能的价格须是 1 ~ 9999 的整数积分', 'BAD_REQUEST')
    form.set('isFree', isFree ? 'true' : 'false')
    if (!isFree) form.set('price', String(price))
    form.set('skillMd', skill.skillMd)
    let data
    try {
      data = await requestJson(fetchImpl, `${root}/openapi/skills/upload`, { method: 'POST', token, body: form, timeout: 60_000 })
    } catch (error) {
      if (error.code === 'FORBIDDEN') throw new SkillpieError(`技能标识「${skill.slug}」已被其他用户发布,不能覆盖`, 'SKILL_EXISTS')
      if (error.code === 'CONFLICT') throw new SkillpieError('这个技能已有一个待审核的版本,请等审核结束再发', 'PENDING_VERSION')
      throw error
    }
    return {
      skill: { id: data?.skill?.id ?? null, name: data?.skill?.name ?? displayName, normalizedName: data?.skill?.normalizedName ?? skill.slug },
      version: { id: data?.version?.id ?? null, versionNo: data?.version?.versionNo ?? null },
      sizeText: formatBytes(archive.length),
      files: files.entries.length,
      excluded: files.excluded,
    }
  }

  /** 批量发布前检查:整个本地技能库一次查完,结果按目录名索引;单个技能的失败不影响其它,写进该项的 error。 */
  const inspectMany = async (names) => {
    const list = [...new Set((Array.isArray(names) ? names : []).map((name) => String(name ?? '')))].filter(Boolean)
    const found = await findExistingMany(list.map((name) => normalizeSkillName(name)))
    const results = {}
    // 先按传入顺序占位(并发检查完成顺序不定),保证结果的键序稳定
    for (const name of list) results[name] = { error: { code: 'INTERNAL', message: '未检查' } }
    await Promise.all(list.map(async (name) => {
      try {
        const located = await resolveDirectory(name)
        const skill = await readSkill(located.directory, name)
        const files = await collectFiles(located.directory)
        results[name] = { skill: summarize(skill, files, located.root), existing: found[skill.slug] ?? null }
      } catch (error) {
        results[name] = { error: { code: error?.code ?? 'INTERNAL', message: error?.message ?? String(error) } }
      }
    }))
    return results
  }

  return { inspect, inspectMany, publish }
}
