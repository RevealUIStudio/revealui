import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  MANAGER_DIR,
  MANAGER_FILE,
  MANAGER_MAX_CANONICAL_BYTES,
  MANAGER_MAX_ENTRIES,
  MANAGER_MAX_FILE_BYTES,
  type ManagerConfig,
  ManagerSchema,
  RelativeManagerPathSchema,
} from './schema.js';

/** A bounded UTF-8 read; size growth cannot cause an unbounded readFile allocation. */
export function readManagerTextFile(path: string, maxBytes = MANAGER_MAX_FILE_BYTES): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`Manager input must be a regular file: ${path}`);
    if (info.nlink !== 1 || info.uid !== process.getuid?.())
      throw new Error(`Manager input has uncertain file custody: ${path}`);
    if (info.size > maxBytes) throw new Error(`Manager input exceeds file byte limit: ${path}`);
    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(Math.min(65536, maxBytes + 1));
    let total = 0;
    for (;;) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, maxBytes - total + 1), null);
      if (count === 0) break;
      total += count;
      if (total > maxBytes) throw new Error(`Manager input exceeds file byte limit: ${path}`);
      chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    const bytes = Buffer.concat(chunks, total);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes)) throw new Error(`Manager input must be UTF-8: ${path}`);
    return text;
  } finally {
    closeSync(fd);
  }
}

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
    entries = [];
    const handle = opendirSync(directory);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (entries.length >= MANAGER_MAX_ENTRIES)
          throw new Error('Canonical rules exceed entry limit');
        entries.push(entry.name);
      }
    } finally {
      handle.closeSync();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  let total = 0;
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
      const content = readManagerTextFile(absolute);
      total += Buffer.byteLength(content);
      if (total > MANAGER_MAX_CANONICAL_BYTES)
        throw new Error('Canonical rules exceed total byte limit');
      return { id: name.slice(0, -3), relativePath, content };
    });
}

export function managerPath(projectRoot: string): string {
  return join(projectRoot, MANAGER_DIR, MANAGER_FILE);
}

/** Bind a review to the actual directory, including replacement at the same path. */
export function managerRootIdentity(projectRoot: string) {
  assertManagedDestination(projectRoot, MANAGER_DIR);
  const info = lstatSync(resolve(projectRoot), { bigint: true });
  if (!info.isDirectory()) throw new Error('Manager project root must be a directory');
  return { device: info.dev.toString(), inode: info.ino.toString(), owner: info.uid.toString() };
}

/** Native ownership reconciliation belongs to RevCon; do not parse its ledger here. */
export function assertNoForeignNativeOwnership(projectRoot: string): void {
  const path = '.revealui/.revcon-manifest.json';
  assertManagedDestination(projectRoot, path);
  try {
    lstatSync(join(projectRoot, path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error(
    'Native RevCon ownership requires reconciliation through its owner before transition',
  );
}

/** Missing configuration uses schema defaults; malformed configuration never does. */
export function loadManager(projectRoot: string): ManagerConfig {
  assertManagedDestination(projectRoot, `${MANAGER_DIR}/${MANAGER_FILE}`);
  let text: string;
  try {
    text = readManagerTextFile(managerPath(projectRoot));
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
