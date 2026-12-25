/**
 * 本插件独立的凭据记录。
 *
 * 记录形状:
 *   { kind: 'grant', payload: {
 *     skillhub: { accessToken, userId, expiresAt, loggedInAt },
 *     skillhubSession: { token, cookies, userId, displayName, avatarUrl, loggedInAt },
 *   } }
 *
 * 只读写 dsh-skillmaket/identity。旧 dsh-skillhub/identity、dsh-skillpie/identity
 * 仅在首次读取时作为登录态迁移来源；不会读取或修改原 TokenBank 合并插件的记录。
 */
export const IDENTITY_RECORD = 'dsh-skillmaket/identity'
export const SKILLHUB_LEGACY_RECORDS = ['dsh-skillhub/identity', 'dsh-skillpie/identity']
const IDENTITY_SECTIONS = new Set(['skillhub', 'skillhubSession'])

export function payloadOf(record) {
  return record && record.kind === 'grant' && record.payload && typeof record.payload === 'object'
    ? record.payload
    : null
}

function sectionOf(payload, section) {
  const value = payload?.[section]
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

async function readRecord(service, name) {
  try { return await service.readRecord(name) } catch { return null }
}

/** 从独立的旧版技能市场记录迁移一次登录态;写完新记录即停止。 */
async function readLegacySkillhub(service) {
  for (const name of SKILLHUB_LEGACY_RECORDS) {
    const candidate = payloadOf(await readRecord(service, name))
    if (!candidate || typeof candidate.accessToken !== 'string' || candidate.accessToken === '') continue
    const payload = {
      accessToken: candidate.accessToken,
      userId: typeof candidate.userId === 'string' ? candidate.userId : null,
      expiresAt: Number.isFinite(candidate.expiresAt) ? candidate.expiresAt : null,
      loggedInAt: typeof candidate.loggedInAt === 'string' ? candidate.loggedInAt : null,
    }
    try { await writeIdentitySection(service, 'skillhub', payload) } catch { /* 迁移失败不影响已读到的旧登录态 */ }
    return payload
  }
  return null
}

export async function readIdentity(service) {
  if (!service || typeof service.readRecord !== 'function') return null
  return payloadOf(await readRecord(service, IDENTITY_RECORD))
}

export async function updateIdentity(service, updater) {
  if (!service || typeof service.modifyRecord !== 'function') throw new Error('credentials service unavailable')
  let saved = null
  await service.modifyRecord(IDENTITY_RECORD, async (current) => {
    const cur = payloadOf(current) ?? {}
    const next = (await updater({ ...cur })) ?? {}
    saved = next
    return { kind: 'grant', payload: next }
  })
  return saved
}

/** 读取技能市场登录态。新记录里的空对象表示已退出，不再回落到旧记录。 */
export async function readIdentitySection(service, section) {
  if (!IDENTITY_SECTIONS.has(section)) return null
  if (!service || typeof service.readRecord !== 'function') return null
  const payload = await readIdentity(service)
  if (section === 'skillhub') {
    if (payload && Object.prototype.hasOwnProperty.call(payload, 'skillhub')) {
      return sectionOf(payload, 'skillhub')
    }
    return readLegacySkillhub(service)
  }
  return sectionOf(payload, 'skillhubSession')
}

export async function writeIdentitySection(service, section, sectionPayload) {
  if (!IDENTITY_SECTIONS.has(section)) throw new Error(`unsupported identity section: ${section}`)
  return updateIdentity(service, (current) => ({
    ...current,
    [section]: sectionPayload && typeof sectionPayload === 'object' ? sectionPayload : {},
  }))
}

export async function clearIdentitySection(service, section) {
  if (!IDENTITY_SECTIONS.has(section)) throw new Error(`unsupported identity section: ${section}`)
  return updateIdentity(service, (current) => ({ ...current, [section]: {} }))
}
