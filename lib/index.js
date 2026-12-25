/**
 * dsh-skillmaket (host half).
 *
 * Registers the local HTTP JSON endpoint /dsh-skillmaket/api and exposes only
 * the skill-market actions plus login/logout. The Node web-client logic lives
 * in ./skillhub/index.js.
 */
import skillhub from './skillhub/index.js'

export const name = skillhub.name
export const inject = skillhub.inject
export const Config = skillhub.Config
export { ROUTE, SERVICE } from './skillhub/index.js'

export function apply(ctx, config) {
  return skillhub.apply(ctx, config)
}
