/**
 * Minimal child-process environment for coding tools.
 *
 * Coding tools run model-chosen commands. They must never inherit the server
 * process environment, which on a hosted or self-hosted deployment holds
 * database URLs, payment keys and signing keys. Only the names below (plus an
 * operator-declared passthrough list) are copied from the parent. Same pattern
 * as the revmarket sandbox fork provider (PATH, HOME, NODE_ENV only).
 */

/** Names copied from the parent environment when present. */
const ALLOWED_ENV_NAMES = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'TMP',
  'TEMP',
  'NODE_ENV',
  'PNPM_HOME',
  'COREPACK_HOME',
  // Windows needs these to launch any child process.
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
] as const;

/** Passthrough names that look like secrets are refused even when listed. */
const SECRET_LOOKING =
  /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|DATABASE|POSTGRES|STRIPE|KEY)/i;

/**
 * Build the environment for a coding-tool child process.
 *
 * @param overrides values set explicitly by the tool (for example CI=true)
 * @param parent the environment to copy from (defaults to process.env)
 *
 * Operators may name extra variables in REVEALUI_CODING_ENV_PASSTHROUGH
 * (comma separated). Names that look like secrets are ignored.
 */
export function buildSafeEnv(
  overrides: Record<string, string> = {},
  parent: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const names = new Set<string>(ALLOWED_ENV_NAMES);

  const extra = parent.REVEALUI_CODING_ENV_PASSTHROUGH;
  if (extra) {
    for (const raw of extra.split(',')) {
      const name = raw.trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !SECRET_LOOKING.test(name)) {
        names.add(name);
      }
    }
  }

  for (const name of names) {
    const value = parent[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...overrides };
}
