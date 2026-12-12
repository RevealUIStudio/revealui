import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkInstallConfig,
  defaultInstallConfig,
  type InstallConfig,
  type InstallSpec,
  installSpec,
  isCidr,
  isModelAllowlist,
  isSafeUnitPath,
  MODEL_API_KEY_CREDENTIAL,
  type RenderedUnit,
  renderUnits,
  SPOOL_LEAF_MODE,
  specAccess,
  specCanReadCreatedEntry,
} from './install-spec.js';
import {
  applyInstall,
  checkInstall,
  chownChmodNoFollow,
  createExecutorWithIds,
  createFileSystemProbe,
  createSystemExecutor,
  describeOp,
  type ProbeStat,
  type ProbeUser,
  planInstall,
  type SystemExecutor,
  type SystemProbe,
} from './installer.js';

const config = (overrides: Partial<InstallConfig> = {}): InstallConfig =>
  defaultInstallConfig({
    modelNetwork: { mode: 'allowlist', addresses: ['203.0.113.0/24', '2001:db8::/32'] },
    githubAddresses: ['192.0.2.0/24'],
    ...overrides,
  });

function directives(unit: RenderedUnit): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const line of unit.content.split('\n')) {
    const at = line.indexOf('=');
    if (at <= 0 || line.startsWith('[') || line.startsWith('#')) continue;
    const key = line.slice(0, at);
    result.set(key, [...(result.get(key) ?? []), line.slice(at + 1)]);
  }
  return result;
}

const unitNamed = (units: RenderedUnit[], name: string): RenderedUnit => {
  const found = units.find((unit) => unit.name === name);
  if (!found) throw new Error(`no unit ${name}`);
  return found;
};

describe('install spec: users, groups, spool', () => {
  const spec = installSpec(config());
  it('names three non login users with their own groups and exact supplementary groups', () => {
    expect(spec.users.map((user) => [user.name, user.groups])).toEqual([
      ['rvw-fetch', []],
      ['rvw-model', ['rvw-in']],
      ['rvw-post', ['rvw-in', 'rvw-out']],
    ]);
    for (const user of spec.users) {
      expect(user.shell).toBe('/usr/sbin/nologin');
      expect(user.primaryGroup).toBe(user.name);
    }
    expect([...spec.groups].sort()).toEqual(
      ['rvw-fetch', 'rvw-in', 'rvw-model', 'rvw-out', 'rvw-post'].sort(),
    );
  });

  it('gives each spool leaf tree exactly one writer and no world access', () => {
    const base = '/var/lib/rvw-spool';
    const writers = (path: string) =>
      (['rvw-fetch', 'rvw-model', 'rvw-post'] as const).filter(
        (user) => specAccess(spec, user, path).write,
      );
    expect(writers(`${base}/in`)).toEqual(['rvw-fetch']);
    expect(writers(`${base}/out`)).toEqual(['rvw-model']);
    expect(writers('/var/lib/rvw-post')).toEqual(['rvw-post']);
    expect(writers('/var/lib/rvw-model')).toEqual(['rvw-model']);
    expect(writers(base)).toEqual([]);
    expect(writers('/var/lib/rvw-audit-anchor')).toEqual([]);
    const readers = (path: string) =>
      (['rvw-fetch', 'rvw-model', 'rvw-post'] as const).filter(
        (user) => specAccess(spec, user, path).read,
      );
    expect(readers(`${base}/in`).sort()).toEqual(['rvw-fetch', 'rvw-model', 'rvw-post']);
    expect(readers(`${base}/out`).sort()).toEqual(['rvw-model', 'rvw-post']);
    expect(readers('/var/lib/rvw-post')).toEqual(['rvw-post']);
    expect(readers('/var/lib/rvw-model')).toEqual(['rvw-model']);
    // The poster reads the anchor and cannot write it; nobody else needs it.
    expect(specAccess(spec, 'rvw-post', '/var/lib/rvw-audit-anchor')).toEqual({
      read: true,
      write: false,
    });
  });

  it('uses the strict directory modes and keeps world bits off everything but the traversal roots', () => {
    const mode = (path: string) => spec.directories.find((entry) => entry.path === path)?.mode;
    expect(mode('/var/lib/rvw-spool/in')).toBe(0o2750);
    expect(mode('/var/lib/rvw-spool/out')).toBe(0o2750);
    expect(mode('/var/lib/rvw-post')).toBe(0o700);
    expect(mode('/var/lib/rvw-model')).toBe(0o700);
    expect(mode('/etc/rvw/credentials')).toBe(0o700);
    const worldTraversal = ['/var/lib/rvw-spool', '/etc/rvw', '/var/lib/rvw-audit-anchor'];
    for (const directory of spec.directories) {
      if (worldTraversal.includes(directory.path)) {
        expect(directory.mode).toBe(0o755);
        expect(directory.owner).toBe('root');
      } else expect(directory.mode & 0o007).toBe(0);
      expect(directory.mode & 0o022).toBe(0);
    }
    for (const file of [...spec.files, ...spec.ownerFiles]) {
      expect(file.mode & 0o022).toBe(0);
      expect(file.owner).toBe('root');
    }
    const keys = spec.ownerFiles.filter((file) => file.path.endsWith('.pem'));
    expect(keys).toHaveLength(2);
    for (const key of keys) expect(key.mode).toBe(0o600);
    for (const env of spec.files.filter((file) => file.path.endsWith('.env'))) {
      expect(env.mode & 0o007).toBe(0);
      expect(env.createOnly).toBe(true);
      expect(env.content).not.toContain('PRIVATE KEY');
    }
  });
});

describe('install spec: setgid spool leaves (group read across stages)', () => {
  const spec = installSpec(config());
  const withoutSetgid: InstallSpec = {
    ...spec,
    directories: spec.directories.map((directory) =>
      directory.mode === SPOOL_LEAF_MODE ? { ...directory, mode: 0o750 } : directory,
    ),
  };

  it('puts the setgid bit on exactly the two spool leaf trees, owned by the writer and the shared group', () => {
    const setgid = spec.directories.filter((directory) => (directory.mode & 0o2000) !== 0);
    expect(setgid.map((directory) => [directory.path, directory.owner, directory.group])).toEqual([
      ['/var/lib/rvw-spool/in', 'rvw-fetch', 'rvw-in'],
      ['/var/lib/rvw-spool/out', 'rvw-model', 'rvw-out'],
    ]);
    for (const directory of setgid) expect(directory.mode).toBe(0o2750);
    // No setuid or sticky bit anywhere in the spec.
    for (const directory of spec.directories) expect(directory.mode & 0o5000).toBe(0);
  });

  it('lets the next stage read what a stage creates, because the entry takes the shared group', () => {
    const spool = '/var/lib/rvw-spool';
    expect(specCanReadCreatedEntry(spec, 'rvw-fetch', `${spool}/in`, 'rvw-model')).toBe(true);
    expect(specCanReadCreatedEntry(spec, 'rvw-fetch', `${spool}/in`, 'rvw-post')).toBe(true);
    expect(specCanReadCreatedEntry(spec, 'rvw-model', `${spool}/out`, 'rvw-post')).toBe(true);
    // The model stage cannot read its own output tree as anyone else's, and the fetch stage never sees out.
    expect(specCanReadCreatedEntry(spec, 'rvw-model', `${spool}/out`, 'rvw-fetch')).toBe(false);
    expect(specCanReadCreatedEntry(spec, 'rvw-fetch', `${spool}/in`, 'rvw-post', 0o700)).toBe(
      false,
    );
  });

  it('shows the failure the missing bit causes: the entry keeps the writer primary group and the reader is other', () => {
    const spool = '/var/lib/rvw-spool';
    expect(specCanReadCreatedEntry(withoutSetgid, 'rvw-fetch', `${spool}/in`, 'rvw-model')).toBe(
      false,
    );
    expect(specCanReadCreatedEntry(withoutSetgid, 'rvw-model', `${spool}/out`, 'rvw-post')).toBe(
      false,
    );
  });

  it('reports a spool leaf without the setgid bit as drift and plans a fix', async () => {
    const host = fakeHost();
    await applyInstall(await planInstall(spec, host.probe), host.executor);
    const spoolOut = host.paths.get('/var/lib/rvw-spool/out');
    if (spoolOut) spoolOut.mode = 0o750;
    const issues = (await checkInstall(spec, host.probe)).filter((issue) => !issue.pending);
    expect(issues.map((issue) => [issue.code, issue.subject, issue.detail])).toEqual([
      ['path_mode', '/var/lib/rvw-spool/out', 'mode 0750, want 02750'],
    ]);
    const ops = await planInstall(spec, host.probe);
    expect(ops.map(describeOp)).toEqual([
      'chown rvw-model:rvw-out and chmod 02750 /var/lib/rvw-spool/out',
    ]);
    await applyInstall(ops, host.executor);
    expect(host.paths.get('/var/lib/rvw-spool/out')?.mode).toBe(0o2750);
  });
});

describe('install spec: unit files', () => {
  const units = renderUnits(config());
  const model = directives(unitNamed(units, 'rvw-model.service'));
  const fetch = directives(unitNamed(units, 'rvw-fetch.service'));
  const post = directives(unitNamed(units, 'rvw-post.service'));

  it('hardens every stage the same way', () => {
    for (const stage of [fetch, model, post]) {
      for (const line of [
        'NoNewPrivileges=yes',
        'ProtectSystem=strict',
        'ProtectHome=yes',
        'PrivateTmp=yes',
        'PrivateDevices=yes',
        'UMask=0027',
        'RestrictSUIDSGID=yes',
        'LockPersonality=yes',
        'RestrictNamespaces=yes',
        'ProtectControlGroups=yes',
      ]) {
        const [key, value] = line.split('=');
        expect(stage.get(key ?? '')).toEqual([value]);
      }
      expect(stage.get('CapabilityBoundingSet')).toEqual(['']);
      expect(stage.get('AmbientCapabilities')).toEqual(['']);
      expect(stage.get('Type')).toEqual(['oneshot']);
      expect(stage.get('MemoryMax')).toHaveLength(1);
      expect(stage.get('RuntimeMaxSec')).toHaveLength(1);
      expect(stage.get('Environment')).toContain('REVEALFLEET_REVIEWER_MODE=laptop');
      expect(stage.get('User')?.[0]).not.toBe('root');
    }
  });

  it('runs each stage as its own user with only its own read write path', () => {
    expect(fetch.get('User')).toEqual(['rvw-fetch']);
    expect(fetch.get('ReadWritePaths')).toEqual(['/var/lib/rvw-spool/in']);
    expect(model.get('User')).toEqual(['rvw-model']);
    expect(model.get('ReadOnlyPaths')).toEqual(['/var/lib/rvw-spool/in']);
    expect(model.get('ReadWritePaths')).toEqual(['/var/lib/rvw-spool/out /var/lib/rvw-model']);
    expect(post.get('User')).toEqual(['rvw-post']);
    expect(post.get('ReadOnlyPaths')).toEqual([
      '/var/lib/rvw-spool/in /var/lib/rvw-spool/out /var/lib/rvw-audit-anchor',
    ]);
    expect(post.get('ReadWritePaths')).toEqual(['/var/lib/rvw-post']);
    expect(fetch.get('InaccessiblePaths')?.[0]).toContain('/var/lib/rvw-post');
    expect(model.get('InaccessiblePaths')?.[0]).toContain('/var/lib/rvw-post');
    expect(post.get('InaccessiblePaths')?.[0]).toContain('/var/lib/rvw-model');
    for (const stage of [fetch, model, post])
      expect(stage.get('InaccessiblePaths')?.[0]).toContain('/etc/rvw/credentials');
  });

  it('scrubs the model environment and keeps the Grok home outside /home', () => {
    const env = model.get('Environment') ?? [];
    expect(env).toContain('HOME=/var/lib/rvw-model');
    expect(env).toContain('GROK_HOME=/var/lib/rvw-model/grok');
    expect(env.filter((line) => line.startsWith('PATH='))).toHaveLength(1);
    expect(model.get('EnvironmentFile')).toBeUndefined();
    expect(model.get('LoadCredential')).toBeUndefined();
  });

  it('hands the App keys to the fetch and post units as credentials, never the model unit', () => {
    expect(fetch.get('LoadCredential')).toEqual(['app-key:/etc/rvw/credentials/fetch-app-key.pem']);
    expect(post.get('LoadCredential')).toEqual(['app-key:/etc/rvw/credentials/post-app-key.pem']);
    expect(unitNamed(units, 'rvw-model.service').content).not.toContain('app-key');
  });

  it('limits the model stage to its allowlist, or removes its network entirely', () => {
    expect(model.get('IPAddressDeny')).toEqual(['any']);
    expect(model.get('IPAddressAllow')).toEqual(['203.0.113.0/24 2001:db8::/32']);
    expect(model.get('PrivateNetwork')).toBeUndefined();
    expect(fetch.get('IPAddressAllow')).toEqual(['192.0.2.0/24']);
    expect(post.get('IPAddressAllow')).toEqual(['192.0.2.0/24']);
    const isolated = directives(
      unitNamed(renderUnits(config({ modelNetwork: { mode: 'private' } })), 'rvw-model.service'),
    );
    expect(isolated.get('PrivateNetwork')).toEqual(['yes']);
    expect(isolated.get('RestrictAddressFamilies')).toEqual(['AF_UNIX']);
    expect(isolated.get('IPAddressAllow')).toBeUndefined();
  });

  it('lists AF_UNIX for the model stage in both network modes, and never for the others', () => {
    expect(model.get('RestrictAddressFamilies')).toEqual(['AF_UNIX AF_INET AF_INET6']);
    const isolated = directives(
      unitNamed(renderUnits(config({ modelNetwork: { mode: 'private' } })), 'rvw-model.service'),
    );
    expect(isolated.get('RestrictAddressFamilies')?.[0]?.split(' ')).toContain('AF_UNIX');
    expect(fetch.get('RestrictAddressFamilies')).toEqual(['AF_INET AF_INET6']);
    expect(post.get('RestrictAddressFamilies')).toEqual(['AF_INET AF_INET6']);
  });

  it('refuses to render a model unit with an empty or whole internet allowlist', () => {
    for (const addresses of [[], ['0.0.0.0/0'], ['::/0'], ['203.0.113.0/24', '0.0.0.0/0']])
      expect(() => renderUnits(config({ modelNetwork: { mode: 'allowlist', addresses } }))).toThrow(
        'invalid_install_config',
      );
    for (const bad of ['203.0.113.0/24\nExecStartPre=/bin/true', 'example.com', 'any'])
      expect(() =>
        renderUnits(config({ modelNetwork: { mode: 'allowlist', addresses: [bad] } })),
      ).toThrow('invalid_install_config');
    // Every unit that does render a model allowlist carries the deny.
    const rendered = unitNamed(
      renderUnits(config({ modelNetwork: { mode: 'allowlist', addresses: ['203.0.113.7'] } })),
      'rvw-model.service',
    );
    expect(rendered.content).toContain('IPAddressDeny=any');
    expect(rendered.content).toContain('IPAddressAllow=203.0.113.7');
  });

  it('chains fetch to model to post from one timer, and installs nothing enabled', () => {
    expect(directives(unitNamed(units, 'rvw-fetch.service')).get('OnSuccess')).toEqual([
      'rvw-model.service',
    ]);
    expect(unitNamed(units, 'rvw-model.service').content).toContain('OnSuccess=rvw-post.service');
    const timer = directives(unitNamed(units, 'rvw-fetch.timer'));
    expect(timer.get('Unit')).toEqual(['rvw-fetch.service']);
    expect(timer.get('OnUnitInactiveSec')).toEqual(['300']);
    for (const unit of units) {
      expect(unit.content.endsWith('\n')).toBe(true);
      expect(unit.content.includes('\t')).toBe(false);
      expect(unit.content.includes('--always-approve')).toBe(false);
      for (let index = 0; index < unit.content.length; index++)
        expect(unit.content.charCodeAt(index)).toBeLessThan(0x7f);
    }
    expect(units.map((unit) => unit.content).join('')).not.toContain('systemctl');
  });

  it('runs the built CLI of one reviewed checkout with fixed arguments', () => {
    expect(model.get('ExecStart')).toEqual([
      '/usr/bin/node /opt/rvw/app/apps/review-controller/dist/laptop/cli.js model --spool-in /var/lib/rvw-spool/in --out /var/lib/rvw-spool/out --config /opt/rvw/app/apps/review-controller/config/laptop-reviewer.json --backend-config /etc/rvw/model-backend.json',
    ]);
    expect(fetch.get('ExecStart')?.[0]).toContain(' fetch --spool-in /var/lib/rvw-spool/in');
    expect(post.get('ExecStart')?.[0]).toContain('--anchor-dir /var/lib/rvw-audit-anchor');
  });
});

describe('install config checks', () => {
  it('rejects unsafe paths, bad addresses and silly intervals', () => {
    const bad = (overrides: Partial<InstallConfig>) =>
      expect(() => checkInstallConfig(config(overrides))).toThrow('invalid_install_config');
    bad({ codeRoot: '/opt/my app' });
    bad({ codeRoot: 'relative/path' });
    bad({ codeRoot: '/opt/%h/app' });
    bad({ spoolRoot: '/' });
    bad({ etcDir: '/etc/../tmp' });
    bad({ modelNetwork: { mode: 'allowlist', addresses: ['not-an-address'] } });
    bad({ modelNetwork: { mode: 'allowlist', addresses: [] } });
    bad({ modelNetwork: { mode: 'allowlist', addresses: ['0.0.0.0/0'] } });
    bad({ modelNetwork: { mode: 'allowlist', addresses: ['203.0.113.0/24', '::/0'] } });
    bad({ githubAddresses: ['10.0.0.0/33'] });
    bad({ fetchIntervalSeconds: 5 });
    expect(isSafeUnitPath('/var/lib/rvw-post')).toBe(true);
    expect(isSafeUnitPath('/var/lib/a b')).toBe(false);
    expect(isCidr('2001:db8::/32')).toBe(true);
    expect(isCidr('1.2.3.4/32')).toBe(true);
    expect(isCidr('1.2.3.4/x')).toBe(false);
    expect(isCidr('1.2.3.4/5/6')).toBe(false);
  });

  it('keeps the model allowlist rule in one place: not empty, valid, never a zero prefix', () => {
    expect(isModelAllowlist([])).toBe(false);
    expect(isModelAllowlist(['0.0.0.0/0'])).toBe(false);
    expect(isModelAllowlist(['::/0'])).toBe(false);
    expect(isModelAllowlist(['10.0.0.0/8', 'nope'])).toBe(false);
    expect(isModelAllowlist(['203.0.113.7'])).toBe(true);
    expect(isModelAllowlist(['10.0.0.0/8', '2001:db8::/32'])).toBe(true);
    // The default config has no addresses, so it must not pass as is.
    expect(() => installSpec(defaultInstallConfig())).toThrow('invalid_install_config');
    expect(() => renderUnits(defaultInstallConfig())).toThrow('invalid_install_config');
  });
});

/** An in memory host that applies the executor calls the way the real one would. */
function fakeHost() {
  const groups = new Map<string, { gid: number; members: Set<string> }>();
  const users = new Map<
    string,
    { gid: number; home: string; shell: string; groups: Set<string> }
  >();
  const paths = new Map<
    string,
    { kind: 'directory' | 'file'; owner: string; group: string; mode: number; content?: string }
  >([['/', { kind: 'directory', owner: 'root', group: 'root', mode: 0o755 }]]);
  let nextGid = 900;
  const log: string[] = [];
  const probe: SystemProbe = {
    async group(name) {
      const found = groups.get(name);
      return found ? { gid: found.gid, members: [...found.members] } : null;
    },
    async user(name): Promise<ProbeUser | null> {
      const found = users.get(name);
      return found
        ? {
            uid: 900,
            gid: found.gid,
            home: found.home,
            shell: found.shell,
            groups: [...found.groups],
          }
        : null;
    },
    async stat(path): Promise<ProbeStat | null> {
      const found = paths.get(path);
      return found
        ? {
            kind: found.kind,
            isSymlink: false,
            mode: found.mode,
            owner: found.owner,
            group: found.group,
          }
        : null;
    },
    async readText(path) {
      return paths.get(path)?.content ?? null;
    },
  };
  const executor: SystemExecutor = {
    async run(argv) {
      log.push(argv.join(' '));
      const [command, ...args] = argv;
      const last = args.at(-1) ?? '';
      if (command === '/usr/sbin/groupadd') {
        groups.set(last, { gid: nextGid++, members: new Set() });
      } else if (command === '/usr/sbin/useradd') {
        const gid = args[args.indexOf('--gid') + 1] ?? '';
        users.set(last, {
          gid: groups.get(gid)?.gid ?? -1,
          home: args[args.indexOf('--home-dir') + 1] ?? '',
          shell: args[args.indexOf('--shell') + 1] ?? '',
          groups: new Set(),
        });
      } else if (command === '/usr/sbin/usermod') {
        const wanted = (args[args.indexOf('--groups') + 1] ?? '').split(',').filter((name) => name);
        const account = users.get(last);
        for (const group of groups.values()) group.members.delete(last);
        for (const name of wanted) groups.get(name)?.members.add(last);
        if (account) account.groups = new Set(wanted);
      }
    },
    async mkdir(path) {
      log.push(`mkdir ${path}`);
      paths.set(path, { kind: 'directory', owner: 'root', group: 'root', mode: 0o700 });
    },
    async chownChmod(path, owner, group, mode) {
      log.push(`chown ${path}`);
      const found = paths.get(path);
      if (found) Object.assign(found, { owner, group, mode });
    },
    async writeFile(file) {
      log.push(`write ${file.path}`);
      paths.set(file.path, {
        kind: 'file',
        owner: file.owner,
        group: file.group,
        mode: file.mode,
        content: file.content,
      });
    },
  };
  return { probe, executor, paths, log, users, groups };
}

describe('installer against a fake host', () => {
  const spec: InstallSpec = installSpec(config());

  it('plans everything on an empty host, applies it, and then plans nothing', async () => {
    const host = fakeHost();
    const ops = await planInstall(spec, host.probe);
    expect(ops.map((op) => op.kind)).toContain('groupadd');
    expect(ops.at(-1)?.kind).toBe('daemon_reload');
    for (const line of ops.map(describeOp)) {
      expect(line.startsWith('systemctl enable')).toBe(false);
      expect(line.startsWith('systemctl start')).toBe(false);
    }
    await applyInstall(ops, host.executor);
    // Only the files the owner must supply remain.
    const issues = await checkInstall(spec, host.probe);
    expect(issues.every((issue) => issue.pending)).toBe(true);
    expect(issues.map((issue) => issue.subject).sort()).toEqual(
      spec.ownerFiles.map((file) => file.path).sort(),
    );
    expect(await planInstall(spec, host.probe)).toEqual([]);
    expect(host.log.some((line) => line.includes('systemctl daemon-reload'))).toBe(true);
    for (const verb of ['enable', 'start', 'restart', 'stop'])
      expect(host.log.some((line) => line.startsWith(`/usr/bin/systemctl ${verb}`))).toBe(false);
    expect(host.users.get('rvw-post')?.groups).toEqual(new Set(['rvw-in', 'rvw-out']));
  });

  it('repairs drift, rewrites a changed unit, and never overwrites an owner filled env file', async () => {
    const host = fakeHost();
    await applyInstall(await planInstall(spec, host.probe), host.executor);
    const spoolIn = host.paths.get('/var/lib/rvw-spool/in');
    if (spoolIn) spoolIn.mode = 0o775;
    const unit = host.paths.get('/etc/systemd/system/rvw-model.service');
    if (unit) unit.content = 'tampered\n';
    const env = host.paths.get('/etc/rvw/fetch.env');
    if (env) env.content = 'RVW_APP_ID=123\n';
    const group = host.groups.get('rvw-in');
    group?.members.add('someone-else');
    const issues = await checkInstall(spec, host.probe);
    expect(issues.map((issue) => issue.code).sort()).toEqual(
      expect.arrayContaining(['path_mode', 'file_content', 'group_members']),
    );
    const ops = await planInstall(spec, host.probe);
    expect(ops.some((op) => op.kind === 'fix_directory')).toBe(true);
    expect(
      ops.some((op) => op.kind === 'write_file' && op.file.path.endsWith('model.service')),
    ).toBe(true);
    expect(ops.some((op) => op.kind === 'write_file' && op.file.path.endsWith('.env'))).toBe(false);
    host.log.length = 0;
    await applyInstall(ops, host.executor);
    expect(host.paths.get('/etc/rvw/fetch.env')?.content).toBe('RVW_APP_ID=123\n');
    expect(host.paths.get('/var/lib/rvw-spool/in')?.mode).toBe(0o2750);
  });

  it('stops instead of changing a path that is the wrong kind', async () => {
    const host = fakeHost();
    await applyInstall(await planInstall(spec, host.probe), host.executor);
    const stat = host.probe.stat;
    host.probe.stat = async (path) =>
      path === '/var/lib/rvw-post' ? { ...(await stat(path))!, isSymlink: true } : stat(path);
    await expect(planInstall(spec, host.probe)).rejects.toThrow('install_path_conflict');
  });

  it('refuses to build a real executor unless root', () => {
    if (typeof process.getuid === 'function' && process.getuid() !== 0)
      expect(() => createSystemExecutor()).toThrow('install_requires_root');
  });
});

describe('symlink safe chown and chmod (root never follows a link)', () => {
  let root: string;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const gid = typeof process.getgid === 'function' ? process.getgid() : 0;
  const executor = createExecutorWithIds(async () => ({ uid, gid }));
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'rvw-nofollow-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('sets owner and mode, including the setgid bit, on a real directory and a real file', async () => {
    const directory = join(root, 'dir');
    await mkdir(directory, { mode: 0o700 });
    await chownChmodNoFollow(directory, uid, gid, 0o2750);
    expect((await stat(directory)).mode & 0o7777).toBe(0o2750);
    const file = join(root, 'file');
    await writeFile(file, 'x', { mode: 0o600 });
    await chownChmodNoFollow(file, uid, gid, 0o640);
    expect((await stat(file)).mode & 0o7777).toBe(0o640);
  });

  it('refuses a symlink in the last place and leaves its target untouched', async () => {
    const target = join(root, 'target');
    await mkdir(target, { mode: 0o755 });
    const link = join(root, 'grok');
    await symlink(target, link);
    await expect(chownChmodNoFollow(link, uid, gid, 0o700)).rejects.toThrow(
      'install_path_conflict',
    );
    expect((await stat(target)).mode & 0o7777).toBe(0o755);
    const fileTarget = join(root, 'secret');
    await writeFile(fileTarget, 'x', { mode: 0o644 });
    const fileLink = join(root, 'link-to-file');
    await symlink(fileTarget, fileLink);
    await expect(chownChmodNoFollow(fileLink, uid, gid, 0o600)).rejects.toThrow(
      'install_path_conflict',
    );
    expect((await stat(fileTarget)).mode & 0o7777).toBe(0o644);
  });

  it('refuses a dangling link and any file that is neither a directory nor a regular file', async () => {
    const dangling = join(root, 'dangling');
    await symlink(join(root, 'nowhere'), dangling);
    await expect(chownChmodNoFollow(dangling, uid, gid, 0o700)).rejects.toThrow(
      'install_path_conflict',
    );
    const fifo = join(root, 'fifo');
    await promisify(execFile)('mkfifo', [fifo]);
    await expect(chownChmodNoFollow(fifo, uid, gid, 0o600)).rejects.toThrow(
      'install_path_conflict',
    );
    await expect(chownChmodNoFollow(join(root, 'missing'), uid, gid, 0o600)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('the executor uses it for directory fixes and unit file writes', async () => {
    const target = join(root, 'target');
    await mkdir(target, { mode: 0o755 });
    const link = join(root, 'grok');
    await symlink(target, link);
    await expect(executor.chownChmod(link, 'rvw-model', 'rvw-model', 0o700)).rejects.toThrow(
      'install_path_conflict',
    );
    expect((await stat(target)).mode & 0o7777).toBe(0o755);
    const real = join(root, 'real');
    await mkdir(real, { mode: 0o755 });
    await executor.chownChmod(real, 'rvw-model', 'rvw-model', 0o700);
    expect((await stat(real)).mode & 0o7777).toBe(0o700);
    const unitPath = join(root, 'rvw-test.service');
    await executor.writeFile({
      path: unitPath,
      owner: 'root',
      group: 'root',
      mode: 0o644,
      content: 'unit\n',
      createOnly: false,
    });
    expect((await stat(unitPath)).mode & 0o7777).toBe(0o644);
    // A link planted at the unit path is replaced by the new file, never followed.
    const victim = join(root, 'victim');
    await writeFile(victim, 'keep', { mode: 0o600 });
    const planted = join(root, 'planted.service');
    await symlink(victim, planted);
    await executor.writeFile({
      path: planted,
      owner: 'root',
      group: 'root',
      mode: 0o644,
      content: 'unit\n',
      createOnly: false,
    });
    expect((await stat(victim)).mode & 0o7777).toBe(0o600);
    expect((await stat(planted)).isFile()).toBe(true);
  });
});

describe('file system probe', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'rvw-passwd-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  it('reads users, groups and memberships from passwd and group files', async () => {
    const passwd = join(root, 'passwd');
    const group = join(root, 'group');
    await writeFile(
      passwd,
      'root:x:0:0:root:/root:/bin/bash\nrvw-post:x:990:990::/var/lib/rvw-post:/usr/sbin/nologin\n',
    );
    await writeFile(group, 'root:x:0:\nrvw-post:x:990:\nrvw-in:x:991:rvw-post,rvw-model\n');
    const probe = createFileSystemProbe({ passwd, group });
    expect(await probe.user('rvw-post')).toEqual({
      uid: 990,
      gid: 990,
      home: '/var/lib/rvw-post',
      shell: '/usr/sbin/nologin',
      groups: ['rvw-in'],
    });
    expect(await probe.group('rvw-in')).toEqual({ gid: 991, members: ['rvw-post', 'rvw-model'] });
    expect(await probe.user('nobody-here')).toBeNull();
    expect(await probe.group('nope')).toBeNull();
    expect(await probe.stat(join(root, 'missing'))).toBeNull();
    expect(await probe.readText(join(root, 'missing'))).toBeNull();
    expect((await probe.stat(passwd))?.kind).toBe('file');
  });
});

describe('install spec: model API key credential (Mode B)', () => {
  const keyPath = '/etc/rvw/credentials/model-api-key';
  const otherUnits = ['rvw-fetch.service', 'rvw-post.service', 'rvw-fetch.timer'];

  it('is off by default: no LoadCredential on the model unit and no extra owner file', () => {
    expect(defaultInstallConfig().modelCredential).toBe(false);
    const spec = installSpec(config());
    expect(spec.ownerFiles.map((file) => file.path)).not.toContain(keyPath);
    expect(spec.ownerFiles).toHaveLength(4);
    const model = directives(unitNamed(renderUnits(config()), 'rvw-model.service'));
    expect(model.get('LoadCredential')).toBeUndefined();
  });

  it('when on, adds one LoadCredential line to the model unit and nothing else anywhere', () => {
    const on = renderUnits(config({ modelCredential: true }));
    const off = renderUnits(config());
    const model = directives(unitNamed(on, 'rvw-model.service'));
    expect(MODEL_API_KEY_CREDENTIAL).toBe('model-api-key');
    expect(model.get('LoadCredential')).toEqual([`model-api-key:${keyPath}`]);
    const onLines = unitNamed(on, 'rvw-model.service').content.split('\n');
    const offLines = unitNamed(off, 'rvw-model.service').content.split('\n');
    expect(onLines.filter((line) => !line.startsWith('LoadCredential='))).toEqual(offLines);
    for (const name of otherUnits)
      expect(unitNamed(on, name).content).toBe(unitNamed(off, name).content);
    // The credentials directory stays hidden from the stage code itself.
    expect(model.get('InaccessiblePaths')?.[0]?.split(' ')).toContain('/etc/rvw/credentials');
  });

  it('when on, checks the key as a root owned 0600 owner file, in either network mode', () => {
    for (const modelNetwork of [
      { mode: 'private' as const },
      { mode: 'allowlist' as const, addresses: ['203.0.113.7'] },
    ]) {
      const spec = installSpec(config({ modelCredential: true, modelNetwork }));
      expect(spec.ownerFiles).toHaveLength(5);
      expect(spec.ownerFiles.find((file) => file.path === keyPath)).toMatchObject({
        owner: 'root',
        group: 'root',
        mode: 0o600,
      });
    }
  });

  it('rejects a flag that is not a boolean', () => {
    expect(() =>
      checkInstallConfig(config({ modelCredential: 'yes' as unknown as boolean })),
    ).toThrow('invalid_install_config');
  });

  it('reports the missing key as pending, then a loose mode or owner as drift, and never writes it', async () => {
    const host = fakeHost();
    const spec = installSpec(config({ modelCredential: true }));
    await applyInstall(await planInstall(spec, host.probe), host.executor);
    expect(host.log.some((line) => line.includes('model-api-key'))).toBe(false);
    const missing = await checkInstall(spec, host.probe);
    expect(missing.find((issue) => issue.subject === keyPath)).toMatchObject({
      code: 'owner_file_missing',
      pending: true,
    });
    host.paths.set(keyPath, { kind: 'file', owner: 'root', group: 'rvw-model', mode: 0o640 });
    const loose = await checkInstall(spec, host.probe);
    expect(
      loose
        .filter((issue) => issue.subject === keyPath)
        .map((issue) => [issue.code, issue.pending]),
    ).toEqual([
      ['path_group', false],
      ['path_mode', false],
    ]);
    host.paths.set(keyPath, { kind: 'file', owner: 'root', group: 'root', mode: 0o600 });
    expect((await checkInstall(spec, host.probe)).some((issue) => issue.subject === keyPath)).toBe(
      false,
    );
  });
});

describe('install spec: post stage qualification record', () => {
  const qualificationPath = '/etc/rvw/qualification.json';
  const otherUnits = ['rvw-fetch.service', 'rvw-model.service', 'rvw-fetch.timer'];
  const postExec = (units: RenderedUnit[]): string =>
    directives(unitNamed(units, 'rvw-post.service')).get('ExecStart')?.[0] ?? '';

  it('is off by default: the post unit and the owner files are unchanged', () => {
    expect(defaultInstallConfig().qualificationFile).toBe(false);
    expect(postExec(renderUnits(config()))).not.toContain('--qualification');
    const spec = installSpec(config());
    expect(spec.ownerFiles.map((file) => file.path)).not.toContain(qualificationPath);
    expect(spec.ownerFiles).toHaveLength(4);
  });

  it('when on, passes --qualification to the post unit only and changes nothing else', () => {
    const on = renderUnits(config({ qualificationFile: true }));
    const off = renderUnits(config());
    expect(postExec(on)).toContain(
      ` --backend-config /etc/rvw/model-backend.json --qualification ${qualificationPath} --anchor-dir /var/lib/rvw-audit-anchor`,
    );
    const onLines = unitNamed(on, 'rvw-post.service').content.split('\n');
    const offLines = unitNamed(off, 'rvw-post.service').content.split('\n');
    expect(onLines.filter((line) => !line.startsWith('ExecStart='))).toEqual(
      offLines.filter((line) => !line.startsWith('ExecStart=')),
    );
    expect(onLines).toHaveLength(offLines.length);
    for (const name of otherUnits)
      expect(unitNamed(on, name).content).toBe(unitNamed(off, name).content);
    // Read like model-backend.json: /etc is read only under ProtectSystem=strict, no extra ReadOnlyPaths.
    const post = directives(unitNamed(on, 'rvw-post.service'));
    expect(post.get('ReadOnlyPaths')).toEqual(
      directives(unitNamed(off, 'rvw-post.service')).get('ReadOnlyPaths'),
    );
    expect(post.get('ProtectSystem')).toEqual(['strict']);
  });

  it('when on, checks the record as a root owned 0644 owner file', () => {
    const spec = installSpec(config({ qualificationFile: true }));
    expect(spec.ownerFiles).toHaveLength(5);
    expect(spec.ownerFiles.find((file) => file.path === qualificationPath)).toMatchObject({
      owner: 'root',
      group: 'root',
      mode: 0o644,
    });
    expect(
      installSpec(config({ qualificationFile: true, modelCredential: true })).ownerFiles,
    ).toHaveLength(6);
  });

  it('rejects a flag that is not a boolean', () => {
    expect(() =>
      checkInstallConfig(config({ qualificationFile: 'yes' as unknown as boolean })),
    ).toThrow('invalid_install_config');
  });

  it('reports the missing record as pending, then a loose mode or owner as drift, and never writes it', async () => {
    const host = fakeHost();
    const spec = installSpec(config({ qualificationFile: true }));
    await applyInstall(await planInstall(spec, host.probe), host.executor);
    expect(host.log.some((line) => line.includes('qualification.json'))).toBe(false);
    const missing = await checkInstall(spec, host.probe);
    expect(missing.find((issue) => issue.subject === qualificationPath)).toMatchObject({
      code: 'owner_file_missing',
      pending: true,
    });
    host.paths.set(qualificationPath, {
      kind: 'file',
      owner: 'rvw-post',
      group: 'root',
      mode: 0o666,
    });
    const loose = await checkInstall(spec, host.probe);
    expect(
      loose
        .filter((issue) => issue.subject === qualificationPath)
        .map((issue) => [issue.code, issue.pending]),
    ).toEqual([
      ['path_owner', false],
      ['path_mode', false],
    ]);
    host.paths.set(qualificationPath, { kind: 'file', owner: 'root', group: 'root', mode: 0o644 });
    expect(
      (await checkInstall(spec, host.probe)).some((issue) => issue.subject === qualificationPath),
    ).toBe(false);
  });
});
