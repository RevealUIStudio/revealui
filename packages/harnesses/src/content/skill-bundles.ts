/** Closed, pinned Agent Skills delivery through the existing manager materializer. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { assertManagedDestination, contentRootRelative, loadManager } from '../manager/paths.js';
import type { ManagerConfig, SkillBundle } from '../manager/schema.js';
import type { GeneratedFile } from './generators/types.js';

export function skillFileHash(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Enumerate only the declared skill tree. A missing/incomplete/aliased tree is unavailable. */
function readClosedTree(root: string, relative: string, bundle: SkillBundle): GeneratedFile[] {
  assertManagedDestination(root, relative);
  const directory = join(root, relative);
  if (realpathSync(directory) !== resolve(directory) || !lstatSync(directory).isDirectory()) {
    throw new Error(`Skill bundle directory cannot be an alias: ${bundle.id}`);
  }
  const found = new Map<string, string>();
  let bytes = 0;
  let entries = 0;
  const deadline = Date.now() + 5000;
  function walk(subpath: string, depth: number): void {
    if (depth > 12 || Date.now() > deadline)
      throw new Error(`Skill bundle limit exceeded: ${bundle.id}`);
    const dir = opendirSync(join(directory, subpath));
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (++entries > 128 || Date.now() > deadline)
          throw new Error(`Skill bundle limit exceeded: ${bundle.id}`);
        const path = subpath ? `${subpath}/${entry.name}` : entry.name;
        const absolute = join(directory, path);
        const stat = lstatSync(absolute);
        if (stat.isDirectory()) {
          walk(path, depth + 1);
          continue;
        }
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          !(path in bundle.files) ||
          stat.size > 1024 * 1024
        ) {
          throw new Error(`Unpinned or unsupported skill resource: ${bundle.id}/${path}`);
        }
        assertManagedDestination(root, `${relative}/${path}`);
        const limit = Math.min(1024 * 1024, 16 * 1024 * 1024 - bytes);
        const fd = openSync(
          absolute,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        let raw: Buffer;
        try {
          const opened = fstatSync(fd);
          if (
            !opened.isFile() ||
            opened.uid !== process.getuid?.() ||
            opened.nlink !== 1 ||
            opened.dev !== stat.dev ||
            opened.ino !== stat.ino
          ) {
            throw new Error(`Skill resource custody changed: ${bundle.id}/${path}`);
          }
          if (opened.size > limit)
            throw new Error(`Skill bundle resource bound exceeded: ${bundle.id}/${path}`);
          const chunks: Buffer[] = [];
          const buffer = Buffer.alloc(Math.min(65536, limit + 1));
          let actualBytes = 0;
          while (true) {
            if (Date.now() > deadline)
              throw new Error(`Skill bundle deadline exceeded: ${bundle.id}`);
            const count = readSync(
              fd,
              buffer,
              0,
              Math.min(buffer.length, limit - actualBytes + 1),
              null,
            );
            if (count === 0) break;
            actualBytes += count;
            if (actualBytes > limit)
              throw new Error(`Skill bundle resource bound exceeded: ${bundle.id}/${path}`);
            chunks.push(Buffer.from(buffer.subarray(0, count)));
          }
          const after = fstatSync(fd);
          const named = lstatSync(absolute);
          if (
            after.dev !== opened.dev ||
            after.ino !== opened.ino ||
            after.size !== actualBytes ||
            after.mtimeMs !== opened.mtimeMs ||
            after.ctimeMs !== opened.ctimeMs ||
            named.dev !== opened.dev ||
            named.ino !== opened.ino ||
            named.nlink !== 1 ||
            realpathSync(absolute) !== resolve(absolute)
          ) {
            throw new Error(`Skill resource changed during read: ${bundle.id}/${path}`);
          }
          bytes += actualBytes;
          raw = Buffer.concat(chunks, actualBytes);
        } finally {
          closeSync(fd);
        }
        const content = raw.toString('utf8');
        if (!Buffer.from(content).equals(raw) || skillFileHash(raw) !== bundle.files[path]) {
          throw new Error(`Skill bundle hash or encoding mismatch: ${bundle.id}/${path}`);
        }
        found.set(path, content);
      }
    } finally {
      dir.closeSync();
    }
  }
  walk('', 0);
  for (const path of Object.keys(bundle.files)) {
    if (!found.has(path)) throw new Error(`Missing pinned skill resource: ${bundle.id}/${path}`);
  }
  if (found.get('agents/openai.yaml') !== 'policy:\n  allow_implicit_invocation: false\n') {
    throw new Error(`Native workflow requires explicit invocation: ${bundle.id}`);
  }
  return [...found]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, content]) => ({
      relativePath: path,
      content,
    }));
}

/** Source is explicit only at build time; subsequent checks use the local pinned delivery. */
export function skillBundleFiles(
  projectRoot: string,
  config: ManagerConfig = loadManager(projectRoot),
  sourceRoot?: string,
): GeneratedFile[] {
  if (config.skillBundles.length === 0) {
    if (sourceRoot) throw new Error('--revskills requires pinned skillBundles in manager.json');
    return [];
  }
  let revision: string | undefined;
  const sourceDeadline = Date.now() + 10000;
  if (sourceRoot) {
    const source = realpathSync(sourceRoot);
    if (source !== resolve(sourceRoot)) throw new Error('RevSkills source must not be an alias');
    const git = (args: string[]) =>
      execFileSync('git', ['--no-replace-objects', '-C', source, ...args], {
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 4096,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    const configNames = git(['config', '--null', '--name-only', '--list'])
      .split('\0')
      .map((name) => name.toLowerCase());
    if (
      configNames.some(
        (name) =>
          name === 'extensions.partialclone' ||
          (name.startsWith('remote.') && name.endsWith('.promisor')),
      )
    ) {
      throw new Error(
        'RevSkills source requires complete local Git objects; promisor repositories are unsupported',
      );
    }
    if (git(['rev-parse', '--show-toplevel']) !== source)
      throw new Error('RevSkills source must be a repository root');
    revision = git(['rev-parse', '--verify', 'HEAD']);
  }
  return config.skillBundles.flatMap((bundle) => {
    if (sourceRoot && revision !== bundle.revision)
      throw new Error(`RevSkills revision mismatch: ${bundle.id}`);
    if (sourceRoot) {
      // Bind hashes to committed source, not merely a dirty checkout bearing the same HEAD.
      const tree = execFileSync(
        'git',
        [
          '--no-replace-objects',
          '-C',
          sourceRoot,
          'ls-tree',
          '-r',
          '-z',
          bundle.revision,
          '--',
          `skills/${bundle.id}/`,
        ],
        {
          encoding: 'utf8',
          timeout: 5000,
          maxBuffer: 65536,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
        .split('\0')
        .filter(Boolean);
      const committed = tree.map((row) => {
        const [metadata, path] = row.split('\t');
        if (
          !(
            metadata &&
            path &&
            ['100644 blob', '100755 blob'].some((mode) => metadata.startsWith(`${mode} `))
          )
        ) {
          throw new Error(`Unsupported committed skill resource: ${bundle.id}`);
        }
        return path.slice(`skills/${bundle.id}/`.length);
      });
      if (
        committed.length !== Object.keys(bundle.files).length ||
        committed.some((path) => !(path in bundle.files))
      ) {
        throw new Error(`RevSkills committed closure mismatch: ${bundle.id}`);
      }
      for (const [path, expected] of Object.entries(bundle.files)) {
        const remaining = sourceDeadline - Date.now();
        if (remaining <= 0) throw new Error('RevSkills source verification deadline exceeded');
        const bytes = execFileSync(
          'git',
          [
            '--no-replace-objects',
            '-C',
            sourceRoot,
            'show',
            `${bundle.revision}:skills/${bundle.id}/${path}`,
          ],
          {
            timeout: remaining,
            maxBuffer: 1024 * 1024,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        if (skillFileHash(bytes) !== expected)
          throw new Error(`RevSkills committed source mismatch: ${bundle.id}/${path}`);
      }
    }
    const relative = sourceRoot
      ? `skills/${bundle.id}`
      : `${contentRootRelative(config)}/skills/${bundle.id}`;
    return readClosedTree(sourceRoot ?? projectRoot, relative, bundle).map((file) => ({
      relativePath: `${contentRootRelative(config)}/skills/${bundle.id}/${file.relativePath}`,
      content: file.content,
    }));
  });
}
