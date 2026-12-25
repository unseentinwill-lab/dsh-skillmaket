/**
 * dsh-skillhub — 技能根目录解析(与 DSH 宿主 `skill-filesystem` 同一套规则)。
 *
 * 宿主(`@deepseek-ai/dsh-skill-filesystem`)扫描的用户级技能根有两个,都要照顾到:
 *   - `user-dsh`    : $DSH_HOME/skills(默认 ~/.dsh/skills),跳过 .system
 *   - `user-agents` : $DSH_AGENTS_HOME/skills(默认 ~/.agents/skills)
 * 优先级(高 → 低):显式配置 > 环境变量 > 默认值;空白的环境变量按未设置处理。
 * 本机常见 ~/.dsh/skills 是指向 ~/.agents/skills 的软链,这时两个根其实是同一个目录,
 * 列表要按真实路径去重;安装/卸载目标固定是 user-agents 根(通用约定,多个 agent 共用)。
 */
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const DSH_HOME_ENV = 'DSH_HOME'
export const AGENTS_HOME_ENV = 'DSH_AGENTS_HOME'

export function expandHomePath(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

/** 解析一个用户数据根:显式配置 > 环境变量(空白视为未设置) > 默认。 */
export function resolveRoot(configured, env, envName, fallback) {
  const fromEnv = env?.[envName]
  const selected = configured ?? (fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv : fallback())
  return resolve(expandHomePath(String(selected)))
}

/** DSH 配置根(默认 ~/.dsh)。 */
export function resolveDshHome(configured, env = process.env) {
  return resolveRoot(configured, env, DSH_HOME_ENV, () => join(homedir(), '.dsh'))
}

/** 通用 agent 配置根(默认 ~/.agents)。 */
export function resolveAgentsHome(configured, env = process.env) {
  return resolveRoot(configured, env, AGENTS_HOME_ENV, () => join(homedir(), '.agents'))
}

/** 安装/卸载/发布用的技能根:$DSH_AGENTS_HOME/skills(默认 ~/.agents/skills)。 */
export function defaultSkillRoot(env = process.env) {
  return join(resolveAgentsHome(undefined, env), 'skills')
}

/**
 * 技能根的解析结果。
 *   installRoot   安装、卸载、发布的目标目录
 *   scanRoots     列表要扫描的全部用户级技能根(按真实路径去重;不存在的目录不列)
 *   dshSkillRoot  宿主自己的技能根 $DSH_HOME/skills(自定义 skillRoot 时为 null)
 */
export function resolveSkillRoots({ skillRoot, env = process.env } = {}) {
  if (skillRoot) {
    const root = resolve(expandHomePath(String(skillRoot)))
    return { installRoot: root, scanRoots: [root], dshSkillRoot: null, custom: true }
  }
  const agentsRoot = defaultSkillRoot(env)
  const dshRoot = join(resolveDshHome(undefined, env), 'skills')
  const scanRoots = []
  const seen = new Set()
  for (const root of [agentsRoot, dshRoot]) {
    if (!existsSync(root)) continue
    let key = root
    try {
      key = realpathSync(root)
    } catch {
      // 读不到真实路径就按原样比较
    }
    if (seen.has(key)) continue
    seen.add(key)
    scanRoots.push(root)
    if (scanRoots.length >= 2) break
  }
  return { installRoot: agentsRoot, dshSkillRoot: dshRoot, custom: false, scanRoots }
}

export const DEFAULT_SKILL_ROOT = defaultSkillRoot()
