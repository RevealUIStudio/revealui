import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { GitHubAppError } from '../github-app.js';
import type {
  InstallSpec,
  SpecDirectory,
  SpecFile,
  SpecOwnerFile,
  SpecUser,
} from './install-spec.js';
import { writeFileAtomic } from './private-file.js';

const run = promisify(execFile);

/**
 * Idempotent installer for the laptop reviewer (plan section 5). It has three
 * modes over one InstallSpec:
 * - dry run (the default): print the operations that would change anything;
 * - check: read only comparison of the host with the spec, no root needed;
 * - apply: make the host match the spec. Needs root, which only the owner
 *   has: bots never run it. It creates groups, users, directories and the
 *   unit files, then runs daemon-reload. It never enables, starts, restarts
 *   or stops a unit, never writes a key or a credential, and never
 *   overwrites an owner filled file.
 * The host is read through SystemProbe and changed through SystemExecutor,
 * so tests run the whole thing against a fake host.
 */
export interface ProbeUser {
  uid: number;
  gid: number;
  home: string;
  shell: string;
  /** Supplementary group names (not the primary group). */
  groups: string[];
}

export interface ProbeStat {
  kind: 'directory' | 'file' | 'other';
  isSymlink: boolean;
  mode: number;
  owner: string;
  group: string;
}

export interface SystemProbe {
  group(name: string): Promise<{ gid: number; members: string[] } | null>;
  user(name: string): Promise<ProbeUser | null>;
  stat(path: string): Promise<ProbeStat | null>;
  readText(path: string): Promise<string | null>;
}

export type InstallOp =
  | { kind: 'groupadd'; name: string }
  | { kind: 'useradd'; user: SpecUser }
  | { kind: 'set_groups'; user: string; groups: readonly string[] }
  | { kind: 'mkdir'; directory: SpecDirectory }
  | { kind: 'fix_directory'; directory: SpecDirectory }
  | { kind: 'write_file'; file: SpecFile }
  | { kind: 'fix_file'; file: SpecFile }
  | { kind: 'daemon_reload' };

export interface SystemExecutor {
  run(argv: readonly string[]): Promise<void>;
  mkdir(path: string): Promise<void>;
  chownChmod(path: string, owner: string, group: string, mode: number): Promise<void>;
  writeFile(file: SpecFile): Promise<void>;
}

export interface InstallIssue {
  code:
    | 'group_missing'
    | 'user_missing'
    | 'user_shell'
    | 'user_primary_group'
    | 'user_groups'
    | 'user_home'
    | 'group_members'
    | 'path_missing'
    | 'path_not_directory'
    | 'path_is_symlink'
    | 'path_owner'
    | 'path_group'
    | 'path_mode'
    | 'file_content'
    | 'owner_file_missing';
  subject: string;
  detail: string;
  /** Owner filled files that are not there yet are pending, not drift. */
  pending: boolean;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item) => right.includes(item));
}

function octal(mode: number): string {
  return `0${(mode & 0o7777).toString(8)}`;
}

function pathIssues(
  subject: string,
  stat: ProbeStat | null,
  want: { owner: string; group: string; mode: number },
  kind: 'directory' | 'file',
  pending: boolean,
): InstallIssue[] {
  if (stat === null)
    return [
      {
        code: pending ? 'owner_file_missing' : 'path_missing',
        subject,
        detail: 'does not exist',
        pending,
      },
    ];
  const issues: InstallIssue[] = [];
  const add = (code: InstallIssue['code'], detail: string): void => {
    issues.push({ code, subject, detail, pending: false });
  };
  if (stat.isSymlink) add('path_is_symlink', 'is a symlink');
  else if (stat.kind !== kind) add('path_not_directory', `is not a ${kind}`);
  else {
    if (stat.owner !== want.owner) add('path_owner', `owner ${stat.owner}, want ${want.owner}`);
    if (stat.group !== want.group) add('path_group', `group ${stat.group}, want ${want.group}`);
    if ((stat.mode & 0o7777) !== want.mode)
      add('path_mode', `mode ${octal(stat.mode)}, want ${octal(want.mode)}`);
  }
  return issues;
}

/** Compare the host with the spec. Read only. */
export async function checkInstall(spec: InstallSpec, probe: SystemProbe): Promise<InstallIssue[]> {
  const issues: InstallIssue[] = [];
  const groups = new Map<string, { gid: number; members: string[] } | null>();
  for (const name of spec.groups) {
    const group = await probe.group(name);
    groups.set(name, group);
    if (group === null)
      issues.push({
        code: 'group_missing',
        subject: name,
        detail: 'group missing',
        pending: false,
      });
  }
  for (const user of spec.users) {
    const found = await probe.user(user.name);
    if (found === null) {
      issues.push({
        code: 'user_missing',
        subject: user.name,
        detail: 'user missing',
        pending: false,
      });
      continue;
    }
    const primary = groups.get(user.primaryGroup);
    if (found.shell !== user.shell)
      issues.push({
        code: 'user_shell',
        subject: user.name,
        detail: `shell ${found.shell}, want ${user.shell} (no login)`,
        pending: false,
      });
    if (found.home !== user.home)
      issues.push({
        code: 'user_home',
        subject: user.name,
        detail: `home ${found.home}, want ${user.home}`,
        pending: false,
      });
    if (primary && primary.gid !== found.gid)
      issues.push({
        code: 'user_primary_group',
        subject: user.name,
        detail: `primary group is not ${user.primaryGroup}`,
        pending: false,
      });
    if (!sameSet(found.groups, user.groups))
      issues.push({
        code: 'user_groups',
        subject: user.name,
        detail: `supplementary groups [${found.groups.join(',')}], want [${user.groups.join(',')}]`,
        pending: false,
      });
  }
  // Shared groups hold exactly the reviewer users the spec names, nobody else.
  for (const name of spec.groups) {
    const group = groups.get(name);
    if (!group) continue;
    const want = spec.users.filter((user) => user.groups.includes(name)).map((user) => user.name);
    if (!sameSet(group.members, want))
      issues.push({
        code: 'group_members',
        subject: name,
        detail: `members [${group.members.join(',')}], want [${want.join(',')}]`,
        pending: false,
      });
  }
  for (const directory of spec.directories)
    issues.push(
      ...pathIssues(
        directory.path,
        await probe.stat(directory.path),
        directory,
        'directory',
        false,
      ),
    );
  for (const file of spec.files) {
    const stat = await probe.stat(file.path);
    issues.push(...pathIssues(file.path, stat, file, 'file', false));
    if (stat !== null && !file.createOnly && (await probe.readText(file.path)) !== file.content)
      issues.push({
        code: 'file_content',
        subject: file.path,
        detail: 'content differs from the reviewed unit text',
        pending: false,
      });
  }
  for (const file of spec.ownerFiles)
    issues.push(...pathIssues(file.path, await probe.stat(file.path), file, 'file', true));
  return issues;
}

/** The operations that would make the host match the spec. Empty when it already does. */
export async function planInstall(spec: InstallSpec, probe: SystemProbe): Promise<InstallOp[]> {
  const ops: InstallOp[] = [];
  const issues = await checkInstall(spec, probe);
  const has = (code: InstallIssue['code'], subject: string): boolean =>
    issues.some((issue) => issue.code === code && issue.subject === subject);
  // Never chown or chmod through a symlink or onto the wrong kind of file: stop and let the owner look.
  for (const issue of issues)
    if (issue.code === 'path_is_symlink' || issue.code === 'path_not_directory')
      throw new GitHubAppError('install_path_conflict');
  const hasAny = (subject: string): boolean =>
    issues.some((issue) => issue.subject === subject && !issue.pending);
  for (const name of spec.groups)
    if (has('group_missing', name)) ops.push({ kind: 'groupadd', name });
  for (const user of spec.users) {
    if (has('user_missing', user.name)) ops.push({ kind: 'useradd', user });
    if (
      has('user_groups', user.name) ||
      (user.groups.length > 0 &&
        (has('user_missing', user.name) ||
          spec.groups.some((group) => has('group_members', group))))
    )
      ops.push({ kind: 'set_groups', user: user.name, groups: user.groups });
  }
  for (const directory of spec.directories) {
    if (has('path_missing', directory.path)) ops.push({ kind: 'mkdir', directory });
    else if (hasAny(directory.path)) ops.push({ kind: 'fix_directory', directory });
  }
  let unitsChanged = false;
  for (const file of spec.files) {
    if (has('path_missing', file.path)) {
      ops.push({ kind: 'write_file', file });
      if (file.path.endsWith('.service') || file.path.endsWith('.timer')) unitsChanged = true;
    } else if (hasAny(file.path)) {
      if (has('file_content', file.path)) {
        ops.push({ kind: 'write_file', file });
        unitsChanged = true;
      } else ops.push({ kind: 'fix_file', file });
    }
  }
  if (unitsChanged) ops.push({ kind: 'daemon_reload' });
  return dedupe(ops);
}

function dedupe(ops: InstallOp[]): InstallOp[] {
  const seen = new Set<string>();
  const result: InstallOp[] = [];
  for (const op of ops) {
    const key = JSON.stringify(op);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(op);
  }
  return result;
}

/** One printable line per operation: the exact command or change, no secret. */
export function describeOp(op: InstallOp): string {
  switch (op.kind) {
    case 'groupadd':
      return `groupadd --system ${op.name}`;
    case 'useradd':
      return `useradd --system --gid ${op.user.primaryGroup} --no-create-home --home-dir ${op.user.home} --shell ${op.user.shell} ${op.user.name}`;
    case 'set_groups':
      return `usermod --groups ${op.groups.join(',')} ${op.user}`;
    case 'mkdir':
      return `mkdir ${op.directory.path} (${op.directory.owner}:${op.directory.group} ${octal(op.directory.mode)})`;
    case 'fix_directory':
      return `chown ${op.directory.owner}:${op.directory.group} and chmod ${octal(op.directory.mode)} ${op.directory.path}`;
    case 'write_file':
      return `write ${op.file.path} (${op.file.owner}:${op.file.group} ${octal(op.file.mode)}${op.file.createOnly ? ', only because it is missing' : ''})`;
    case 'fix_file':
      return `chown ${op.file.owner}:${op.file.group} and chmod ${octal(op.file.mode)} ${op.file.path}`;
    case 'daemon_reload':
      return 'systemctl daemon-reload (units are not enabled or started)';
  }
}

/** Run the plan. The executor does the work; this only orders it. */
export async function applyInstall(
  ops: readonly InstallOp[],
  executor: SystemExecutor,
): Promise<void> {
  for (const op of ops) {
    switch (op.kind) {
      case 'groupadd':
        await executor.run(['/usr/sbin/groupadd', '--system', op.name]);
        break;
      case 'useradd':
        await executor.run([
          '/usr/sbin/useradd',
          '--system',
          '--gid',
          op.user.primaryGroup,
          '--no-create-home',
          '--home-dir',
          op.user.home,
          '--shell',
          op.user.shell,
          op.user.name,
        ]);
        break;
      case 'set_groups':
        await executor.run(['/usr/sbin/usermod', '--groups', op.groups.join(','), op.user]);
        break;
      case 'mkdir':
        await executor.mkdir(op.directory.path);
        await executor.chownChmod(
          op.directory.path,
          op.directory.owner,
          op.directory.group,
          op.directory.mode,
        );
        break;
      case 'fix_directory':
        await executor.chownChmod(
          op.directory.path,
          op.directory.owner,
          op.directory.group,
          op.directory.mode,
        );
        break;
      case 'write_file':
        await executor.writeFile(op.file);
        break;
      case 'fix_file':
        await executor.chownChmod(op.file.path, op.file.owner, op.file.group, op.file.mode);
        break;
      case 'daemon_reload':
        await executor.run(['/usr/bin/systemctl', 'daemon-reload']);
        break;
    }
  }
}

/** Read /etc/passwd and /etc/group (or copies of them) as a SystemProbe. */
export function createFileSystemProbe(
  files: { passwd: string; group: string } = { passwd: '/etc/passwd', group: '/etc/group' },
): SystemProbe {
  interface Passwd {
    name: string;
    uid: number;
    gid: number;
    home: string;
    shell: string;
  }
  interface Group {
    name: string;
    gid: number;
    members: string[];
  }
  const readTable = async (path: string): Promise<string[][]> =>
    (await readFile(path, 'utf8'))
      .split('\n')
      .filter((line) => line.length > 0 && !line.startsWith('#'))
      .map((line) => line.split(':'));
  const passwd = async (): Promise<Passwd[]> =>
    (await readTable(files.passwd)).map((fields) => ({
      name: fields[0] ?? '',
      uid: Number(fields[2]),
      gid: Number(fields[3]),
      home: fields[5] ?? '',
      shell: fields[6] ?? '',
    }));
  const groups = async (): Promise<Group[]> =>
    (await readTable(files.group)).map((fields) => ({
      name: fields[0] ?? '',
      gid: Number(fields[2]),
      members: (fields[3] ?? '').split(',').filter((member) => member.length > 0),
    }));
  return {
    async group(name) {
      const found = (await groups()).find((group) => group.name === name);
      return found ? { gid: found.gid, members: found.members } : null;
    },
    async user(name) {
      const found = (await passwd()).find((account) => account.name === name);
      if (!found) return null;
      const memberOf = (await groups())
        .filter((group) => group.members.includes(name))
        .map((group) => group.name);
      return {
        uid: found.uid,
        gid: found.gid,
        home: found.home,
        shell: found.shell,
        groups: memberOf,
      };
    },
    async stat(path) {
      let stats: Awaited<ReturnType<typeof lstat>>;
      try {
        stats = await lstat(path);
      } catch {
        return null;
      }
      const owner = (await passwd()).find((account) => account.uid === stats.uid)?.name;
      const group = (await groups()).find((entry) => entry.gid === stats.gid)?.name;
      return {
        kind: stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : 'other',
        isSymlink: stats.isSymbolicLink(),
        mode: stats.mode & 0o7777,
        owner: owner ?? String(stats.uid),
        group: group ?? String(stats.gid),
      };
    },
    async readText(path) {
      try {
        return await readFile(path, 'utf8');
      } catch {
        return null;
      }
    },
  };
}

/**
 * chown then chmod one path without ever following a symlink. The path is
 * opened with O_NOFOLLOW (so a symlink in the last place is refused, never
 * followed) and the owner and mode are set on the open descriptor, so a swap
 * after the open changes nothing. Only a directory or a regular file is
 * accepted. This closes the window where a path that sits inside a directory
 * owned by a less trusted user (the model home) is replaced by a link between
 * the plan and the apply. Throws install_path_conflict for a link or any
 * other kind of file.
 */
export async function chownChmodNoFollow(
  path: string,
  uid: number,
  gid: number,
  mode: number,
): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOTDIR') throw new GitHubAppError('install_path_conflict');
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!(stats.isDirectory() || stats.isFile())) throw new GitHubAppError('install_path_conflict');
    await handle.chown(uid, gid);
    await handle.chmod(mode);
  } finally {
    await handle.close();
  }
}

/**
 * An executor over an owner and group resolver. createSystemExecutor is the
 * root only entry point; this split lets tests run the same code against the
 * current user's ids.
 */
export function createExecutorWithIds(
  ids: (owner: string, group: string) => Promise<{ uid: number; gid: number }>,
): SystemExecutor {
  return {
    async run(argv) {
      const [command, ...args] = argv;
      if (command === undefined) throw new GitHubAppError('install_bad_command');
      await run(command, args, { timeout: 60_000 });
    },
    async mkdir(path) {
      await mkdir(path, { mode: 0o700 });
    },
    async chownChmod(path, owner, group, mode) {
      const { uid, gid } = await ids(owner, group);
      await chownChmodNoFollow(path, uid, gid, mode);
    },
    async writeFile(file) {
      const { uid, gid } = await ids(file.owner, file.group);
      await writeFileAtomic(file.path, Buffer.from(file.content, 'utf8'), file.mode);
      await chownChmodNoFollow(file.path, uid, gid, file.mode);
    },
  };
}

/** The real executor. Refuses to run unless the process is root. */
export function createSystemExecutor(): SystemExecutor {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0)
    throw new GitHubAppError('install_requires_root');
  return createExecutorWithIds(async (owner, group) => {
    const probe = createFileSystemProbe();
    const user = await probe.user(owner);
    const grp = await probe.group(group);
    if (user === null || grp === null) throw new GitHubAppError('install_unknown_owner');
    return { uid: user.uid, gid: grp.gid };
  });
}

export type { SpecOwnerFile };
