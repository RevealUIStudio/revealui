#!/usr/bin/env node
// Preinstall guard: RevealFleet installs only through pnpm. This is a local
// check with no network and no npx, so it works offline and before any
// dependency is installed. pnpm sets npm_config_user_agent to "pnpm/<ver> ...".
import { pathToFileURL } from "node:url";

export function isPnpmAgent(agent) {
  return typeof agent === 'string' && agent.startsWith('pnpm/');
}

export function rejectionMessage(agent) {
  const used = (agent ?? '').split(' ')[0] || 'an unknown package manager';
  return `This repo installs with pnpm only (detected ${used}). Run: pnpm install\n`;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const agent = process.env.npm_config_user_agent;
  if (!isPnpmAgent(agent)) {
    process.stderr.write(rejectionMessage(agent));
    process.exit(1);
  }
}
