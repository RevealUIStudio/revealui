import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  MANAGER_DIR,
  MANAGER_FILE,
  type ManagerConfig,
  ManagerSchema,
  RelativeManagerPathSchema,
} from './schema.js';

const ClaudeOwnershipSchema = z.object({
  mode: z.literal('copy'),
  editor: z.literal('claude'),
  profiles: z.array(z.string()),
  files: z.record(
    RelativeManagerPathSchema,
    z.object({ source: z.string().min(1), sha256: z.string().length(64) }),
  ),
});

/** Existing delivery bookkeeping identifies package files, never policy bodies. */
export function loadClaudeOwnership(projectRoot: string) {
  const relative = '.claude/.revcon-manifest.json';
  assertManagedDestination(projectRoot, relative);
  let text: string;
  try {
    text = readFileSync(join(projectRoot, relative), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return {
      mode: 'copy' as const,
      editor: 'claude' as const,
      profiles: [] as string[],
      files: {} as Record<string, { source: string; sha256: string }>,
    };
  }
  return ClaudeOwnershipSchema.parse(JSON.parse(text) as unknown);
}

/** One no-alias discovery path for canonical rules and every adapter consumer. */
export function canonicalRuleFiles(
  projectRoot: string,
  contentRoot: string,
): Array<{
  id: string;
  relativePath: string;
  content: string;
}> {
  RelativeManagerPathSchema.parse(contentRoot);
  const relative = join(contentRoot, 'rules');
  let root: string;
  try {
    root = realpathSync(projectRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const directory = join(root, relative);
  let entries: string[];
  try {
    if (realpathSync(directory) !== directory || !lstatSync(directory).isDirectory()) {
      throw new Error(`canonical rules directory cannot be an alias: ${relative}`);
    }
    entries = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .sort()
    .filter((name) => name.endsWith('.md') && !name.startsWith('00-'))
    .map((name) => {
      const relativePath = join(relative, name);
      assertManagedDestination(projectRoot, relativePath);
      const absolute = join(directory, name);
      if (!lstatSync(absolute).isFile() || realpathSync(absolute) !== absolute) {
        throw new Error(`canonical project rule cannot be an alias: ${relativePath}`);
      }
      return { id: name.slice(0, -3), relativePath, content: readFileSync(absolute, 'utf8') };
    });
}

export function managerPath(projectRoot: string): string {
  return join(projectRoot, MANAGER_DIR, MANAGER_FILE);
}

/** Missing configuration uses schema defaults; malformed configuration never does. */
export function loadManager(projectRoot: string): ManagerConfig {
  assertManagedDestination(projectRoot, `${MANAGER_DIR}/${MANAGER_FILE}`);
  let text: string;
  try {
    text = readFileSync(managerPath(projectRoot), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ManagerSchema.parse({});
    throw error;
  }
  return ManagerSchema.parse(JSON.parse(text) as unknown);
}

export function contentRootRelative(config: ManagerConfig): string {
  return `${MANAGER_DIR}/${RelativeManagerPathSchema.parse(config.contentRoot)}`;
}

export function contentRootPath(projectRoot: string, config = loadManager(projectRoot)): string {
  return join(projectRoot, contentRootRelative(config));
}

/** Reject symlinks in every destination component, including dangling links. */
export function assertManagedDestination(projectRoot: string, relativePath: string): void {
  RelativeManagerPathSchema.parse(relativePath);
  let current = resolve(projectRoot);
  try {
    if (realpathSync(current) !== current)
      throw new Error('Manager project root must not be an alias');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const part of relativePath.split('/')) {
    current = join(current, part);
    try {
      const info = lstatSync(current);
      if (info.isSymbolicLink() || !(info.isFile() || info.isDirectory())) {
        throw new Error(`Managed destination must be a regular path: ${relativePath}`);
      }
      if (info.isFile() && (info.nlink !== 1 || info.uid !== process.getuid?.())) {
        throw new Error(`Managed destination has uncertain file custody: ${relativePath}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
