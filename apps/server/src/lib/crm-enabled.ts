/**
 * Default-off gate for the operator Studio CRM.
 *
 * Exact string "true" turns the routes on. Any other value (unset, empty,
 * "1", "yes") keeps them off so a missing env var cannot open the surface.
 */

export function isCrmEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.REVEALUI_CRM_ENABLED === 'true';
}
