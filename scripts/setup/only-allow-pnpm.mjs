#!/usr/bin/env node
// Preinstall guard: RevealFleet installs only through pnpm. This is a local
// check with no network and no npx, so it works offline and before any
// dependency is installed. pnpm sets npm_config_user_agent to "pnpm/<ver> ...".
//
// Limits (same as upstream only-allow): `--ignore-scripts` skips every
// preinstall, and a spoofed npm_config_user_agent passes. This is a courtesy
// check; the machine policy's npm and npx denies are the control.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isPnpmAgent(agent) {
  return typeof agent === 'string' && agent.startsWith('pnpm/');
}

export function rejectionMessage(agent) {
  const used = (agent ?? '').split(' ')[0] || 'an unknown package manager';
  return `This repo installs with pnpm only (detected ${used}). Run: pnpm install\n`;
}

// Compare real paths on both sides: running the script through a symlink must
// still run the check. An unresolvable path counts as a direct run (fail closed).
export function isDirectRun(argvPath, selfUrl = import.meta.url) {
  if (argvPath === undefined) return false;
  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(selfUrl));
  } catch {
    return true;
  }
}

const isMain = isDirectRun(process.argv[1]);
if (isMain) {
  const agent = process.env.npm_config_user_agent;
  if (!isPnpmAgent(agent)) {
    process.stderr.write(rejectionMessage(agent));
    process.exit(1);
  }
}
