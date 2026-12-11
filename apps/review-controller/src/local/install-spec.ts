import { isIP } from 'node:net';
import { GitHubAppError } from '../github-app.js';
import { isAsciiLetterCode, isDigitCode } from './text-shape.js';

/**
 * The laptop reviewer install, as data (plan section 5). Three least
 * privilege users, one spool with three leaf trees that each have exactly one
 * writer, and one systemd unit per stage. Everything here is a pure function
 * of InstallConfig: the same spec drives the dry run, the read only check and
 * the apply, and tests pin it. Nothing here starts, enables or activates a
 * unit: the units are installed disabled, the committed reviewer mode stays
 * off, and every stage still refuses to act unless the committed mode at the
 * base commit says laptop.
 */
export const REVIEWER_USERS = ['rvw-fetch', 'rvw-model', 'rvw-post'] as const;
export type ReviewerUser = (typeof REVIEWER_USERS)[number];
export const REVIEWER_GROUPS = ['rvw-fetch', 'rvw-model', 'rvw-post', 'rvw-in', 'rvw-out'] as const;

export type NetworkPolicy =
  /** No network at all: for a local backend and for tests. */
  | { mode: 'private' }
  /** Only these addresses (CIDR), everything else denied by the unit. */
  | { mode: 'allowlist'; addresses: readonly string[] };

export interface InstallConfig {
  /** A checkout of one reviewed commit of origin/test, owned by root, built ahead of time. */
  codeRoot: string;
  nodePath: string;
  spoolRoot: string;
  postState: string;
  modelState: string;
  anchorDir: string;
  etcDir: string;
  unitDir: string;
  /** The model stage's network: the active mode's model endpoint only. */
  modelNetwork: NetworkPolicy;
  /** The GitHub API addresses for the fetch and post stages; empty leaves them unrestricted. */
  githubAddresses: readonly string[];
  fetchIntervalSeconds: number;
}

export function defaultInstallConfig(overrides: Partial<InstallConfig> = {}): InstallConfig {
  return {
    codeRoot: '/opt/rvw/app',
    nodePath: '/usr/bin/node',
    spoolRoot: '/var/lib/rvw-spool',
    postState: '/var/lib/rvw-post',
    modelState: '/var/lib/rvw-model',
    anchorDir: '/var/lib/rvw-audit-anchor',
    etcDir: '/etc/rvw',
    unitDir: '/etc/systemd/system',
    modelNetwork: { mode: 'allowlist', addresses: [] },
    githubAddresses: [],
    fetchIntervalSeconds: 300,
    ...overrides,
  };
}

export interface SpecUser {
  name: ReviewerUser;
  primaryGroup: string;
  /** Supplementary groups, exactly. */
  groups: readonly string[];
  home: string;
  shell: string;
}

export interface SpecDirectory {
  path: string;
  owner: string;
  group: string;
  mode: number;
}

export interface SpecFile {
  path: string;
  owner: string;
  group: string;
  mode: number;
  content: string;
  /** Written only when missing, never overwritten (owner filled configuration). */
  createOnly: boolean;
}

/** A file only the owner can supply (a key, the pinned backend command, the anchor public key). Checked, never written. */
export interface SpecOwnerFile {
  path: string;
  owner: string;
  group: string;
  mode: number;
  purpose: string;
}

export interface InstallSpec {
  groups: readonly string[];
  users: readonly SpecUser[];
  directories: readonly SpecDirectory[];
  files: readonly SpecFile[];
  ownerFiles: readonly SpecOwnerFile[];
}

const NOLOGIN_SHELL = '/usr/sbin/nologin';
const SAFE_PUNCTUATION = [0x2f, 0x2e, 0x5f, 0x2d];

/** Absolute path made of ASCII letters, digits, slash, dot, underscore and hyphen only: safe inside a unit file. */
export function isSafeUnitPath(value: string): boolean {
  if (
    !value.startsWith('/') ||
    value.length > 200 ||
    value.includes('//') ||
    value.includes('/../')
  )
    return false;
  if (value.endsWith('/..') || value.includes('/./')) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (!(isAsciiLetterCode(code) || isDigitCode(code) || SAFE_PUNCTUATION.includes(code)))
      return false;
  }
  return true;
}

/** An IPv4 or IPv6 address with an optional prefix length, as IPAddressAllow takes it. */
export function isCidr(value: string): boolean {
  const parts = value.split('/');
  if (parts.length > 2) return false;
  const family = isIP(parts[0] ?? '');
  if (family === 0) return false;
  if (parts.length === 1) return true;
  const prefix = parts[1] ?? '';
  if (prefix.length === 0 || prefix.length > 3) return false;
  for (let index = 0; index < prefix.length; index++)
    if (!isDigitCode(prefix.charCodeAt(index))) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

export function checkInstallConfig(config: InstallConfig): InstallConfig {
  const bad = (): never => {
    throw new GitHubAppError('invalid_install_config');
  };
  for (const path of [
    config.codeRoot,
    config.nodePath,
    config.spoolRoot,
    config.postState,
    config.modelState,
    config.anchorDir,
    config.etcDir,
    config.unitDir,
  ])
    if (!isSafeUnitPath(path) || path === '/') bad();
  if (
    config.modelNetwork.mode === 'allowlist' &&
    !config.modelNetwork.addresses.every((address) => isCidr(address))
  )
    bad();
  if (!config.githubAddresses.every((address) => isCidr(address))) bad();
  if (
    !Number.isSafeInteger(config.fetchIntervalSeconds) ||
    config.fetchIntervalSeconds < 60 ||
    config.fetchIntervalSeconds > 86_400
  )
    bad();
  return config;
}

function cliPath(config: InstallConfig): string {
  return `${config.codeRoot}/apps/review-controller/dist/laptop/cli.js`;
}

function configJsonPath(config: InstallConfig): string {
  return `${config.codeRoot}/apps/review-controller/config/laptop-reviewer.json`;
}

export function installSpec(input: InstallConfig): InstallSpec {
  const config = checkInstallConfig(input);
  const spool = config.spoolRoot;
  const users: SpecUser[] = [
    {
      name: 'rvw-fetch',
      primaryGroup: 'rvw-fetch',
      groups: [],
      home: '/nonexistent',
      shell: NOLOGIN_SHELL,
    },
    {
      name: 'rvw-model',
      primaryGroup: 'rvw-model',
      groups: ['rvw-in'],
      home: config.modelState,
      shell: NOLOGIN_SHELL,
    },
    {
      name: 'rvw-post',
      primaryGroup: 'rvw-post',
      groups: ['rvw-in', 'rvw-out'],
      home: config.postState,
      shell: NOLOGIN_SHELL,
    },
  ];
  const directories: SpecDirectory[] = [
    { path: config.etcDir, owner: 'root', group: 'root', mode: 0o755 },
    { path: `${config.etcDir}/credentials`, owner: 'root', group: 'root', mode: 0o700 },
    // Root of the spool: traversal only. No stage can create anything here.
    { path: spool, owner: 'root', group: 'root', mode: 0o755 },
    { path: `${spool}/in`, owner: 'rvw-fetch', group: 'rvw-in', mode: 0o750 },
    { path: `${spool}/out`, owner: 'rvw-model', group: 'rvw-out', mode: 0o750 },
    { path: config.postState, owner: 'rvw-post', group: 'rvw-post', mode: 0o700 },
    { path: config.modelState, owner: 'rvw-model', group: 'rvw-model', mode: 0o700 },
    { path: `${config.modelState}/grok`, owner: 'rvw-model', group: 'rvw-model', mode: 0o700 },
    // Owner signed audit checkpoints: the poster reads them and cannot write them.
    { path: config.anchorDir, owner: 'root', group: 'root', mode: 0o755 },
  ];
  const files: SpecFile[] = [
    {
      path: `${config.etcDir}/fetch.env`,
      owner: 'root',
      group: 'rvw-fetch',
      mode: 0o640,
      createOnly: true,
      content: envPlaceholder('fetch'),
    },
    {
      path: `${config.etcDir}/post.env`,
      owner: 'root',
      group: 'rvw-post',
      mode: 0o640,
      createOnly: true,
      content: envPlaceholder('post'),
    },
    ...renderUnits(config).map(
      (unit): SpecFile => ({
        path: `${config.unitDir}/${unit.name}`,
        owner: 'root',
        group: 'root',
        mode: 0o644,
        createOnly: false,
        content: unit.content,
      }),
    ),
  ];
  const ownerFiles: SpecOwnerFile[] = [
    {
      path: `${config.etcDir}/model-backend.json`,
      owner: 'root',
      group: 'root',
      mode: 0o644,
      purpose: 'the pinned model command line (argv, tool-off flags, environment), no secret',
    },
    {
      path: `${config.etcDir}/credentials/fetch-app-key.pem`,
      owner: 'root',
      group: 'root',
      mode: 0o600,
      purpose: 'the read only fetch App key, handed to the fetch unit as a credential',
    },
    {
      path: `${config.etcDir}/credentials/post-app-key.pem`,
      owner: 'root',
      group: 'root',
      mode: 0o600,
      purpose: 'the reviewer App key, handed to the post unit as a credential',
    },
    {
      path: `${config.anchorDir}/anchor.pub`,
      owner: 'root',
      group: 'root',
      mode: 0o644,
      purpose: 'the owner Ed25519 public key that verifies audit checkpoints',
    },
  ];
  return { groups: REVIEWER_GROUPS, users, directories, files, ownerFiles };
}

function envPlaceholder(stage: 'fetch' | 'post'): string {
  return [
    `# Owner filled, not secret: ids of the ${stage} stage GitHub App. The key is a credential file, never here.`,
    'RVW_APP_ID=',
    'RVW_INSTALLATION_ID=',
    'RVW_REPOSITORY_ID=',
    ...(stage === 'post' ? ['RVW_REVIEWER_BOT_ID=', 'RVW_REVIEWER_BOT_LOGIN='] : []),
    '',
  ].join('\n');
}

export interface RenderedUnit {
  name: string;
  content: string;
}

const COMMON_HARDENING: readonly string[] = [
  'NoNewPrivileges=yes',
  'ProtectSystem=strict',
  'ProtectHome=yes',
  'PrivateTmp=yes',
  'PrivateDevices=yes',
  'ProtectKernelTunables=yes',
  'ProtectKernelModules=yes',
  'ProtectKernelLogs=yes',
  'ProtectControlGroups=yes',
  'ProtectClock=yes',
  'ProtectHostname=yes',
  'ProtectProc=invisible',
  'ProcSubset=pid',
  'LockPersonality=yes',
  'RestrictRealtime=yes',
  'RestrictSUIDSGID=yes',
  'RestrictNamespaces=yes',
  'SystemCallArchitectures=native',
  'CapabilityBoundingSet=',
  'AmbientCapabilities=',
  'UMask=0027',
  'KeyringMode=private',
  'RemoveIPC=yes',
];

function networkLines(addresses: readonly string[], families: string): string[] {
  const lines = [`RestrictAddressFamilies=${families}`];
  if (addresses.length > 0) {
    lines.push('IPAddressDeny=any', `IPAddressAllow=${addresses.join(' ')}`);
  }
  return lines;
}

function unit(sections: readonly (readonly string[])[]): string {
  return `${sections.map((section) => section.join('\n')).join('\n\n')}\n`;
}

/** The three stage services and the one timer. Pure text, no host lookups. */
export function renderUnits(config: InstallConfig): RenderedUnit[] {
  const spool = config.spoolRoot;
  const cli = `${config.nodePath} ${cliPath(config)}`;
  const configPath = configJsonPath(config);
  const anchorArgs = `--anchor-dir ${config.anchorDir}`;
  const hiddenFromAll = [`${config.etcDir}/credentials`];
  const fetchService = unit([
    [
      '[Unit]',
      'Description=Laptop reviewer: fetch stage (reads one pull request snapshot by API, writes the spool input)',
      'Wants=network-online.target',
      'After=network-online.target',
      'OnSuccess=rvw-model.service',
    ],
    [
      '[Service]',
      'Type=oneshot',
      'User=rvw-fetch',
      'Group=rvw-fetch',
      'Environment=REVEALFLEET_REVIEWER_MODE=laptop',
      `EnvironmentFile=${config.etcDir}/fetch.env`,
      `LoadCredential=app-key:${config.etcDir}/credentials/fetch-app-key.pem`,
      `ExecStart=${cli} fetch --spool-in ${spool}/in`,
      `ReadWritePaths=${spool}/in`,
      `InaccessiblePaths=${config.postState} ${config.modelState} ${hiddenFromAll.join(' ')}`,
      ...COMMON_HARDENING,
      ...networkLines(config.githubAddresses, 'AF_INET AF_INET6'),
      'MemoryMax=512M',
      'TasksMax=64',
      'RuntimeMaxSec=300',
    ],
  ]);
  const modelNetwork =
    config.modelNetwork.mode === 'private'
      ? ['PrivateNetwork=yes', 'RestrictAddressFamilies=AF_UNIX']
      : networkLines(config.modelNetwork.addresses, 'AF_INET AF_INET6');
  const modelService = unit([
    [
      '[Unit]',
      'Description=Laptop reviewer: model stage (reads the spool input, writes one model.json per pull request)',
      'OnSuccess=rvw-post.service',
    ],
    [
      '[Service]',
      'Type=oneshot',
      'User=rvw-model',
      'Group=rvw-model',
      'SupplementaryGroups=rvw-in',
      'Environment=REVEALFLEET_REVIEWER_MODE=laptop',
      `Environment=HOME=${config.modelState}`,
      `Environment=GROK_HOME=${config.modelState}/grok`,
      'Environment=LANG=C.UTF-8',
      'Environment=PATH=/usr/local/bin:/usr/bin:/bin',
      `ExecStart=${cli} model --spool-in ${spool}/in --out ${spool}/out --config ${configPath} --backend-config ${config.etcDir}/model-backend.json`,
      `ReadOnlyPaths=${spool}/in`,
      `ReadWritePaths=${spool}/out ${config.modelState}`,
      `InaccessiblePaths=${config.postState} ${hiddenFromAll.join(' ')}`,
      ...COMMON_HARDENING,
      ...modelNetwork,
      'MemoryMax=2G',
      'TasksMax=256',
      'RuntimeMaxSec=1800',
    ],
  ]);
  const postService = unit([
    [
      '[Unit]',
      'Description=Laptop reviewer: post stage (posts at most one review per exact head, appends the audit log)',
      'Wants=network-online.target',
      'After=network-online.target',
    ],
    [
      '[Service]',
      'Type=oneshot',
      'User=rvw-post',
      'Group=rvw-post',
      'SupplementaryGroups=rvw-in rvw-out',
      'Environment=REVEALFLEET_REVIEWER_MODE=laptop',
      `EnvironmentFile=${config.etcDir}/post.env`,
      `LoadCredential=app-key:${config.etcDir}/credentials/post-app-key.pem`,
      `ExecStart=${cli} post --spool-in ${spool}/in --out ${spool}/out --state ${config.postState} --config ${configPath} --backend-config ${config.etcDir}/model-backend.json ${anchorArgs}`,
      `ReadOnlyPaths=${spool}/in ${spool}/out ${config.anchorDir}`,
      `ReadWritePaths=${config.postState}`,
      `InaccessiblePaths=${config.modelState} ${hiddenFromAll.join(' ')}`,
      ...COMMON_HARDENING,
      ...networkLines(config.githubAddresses, 'AF_INET AF_INET6'),
      'MemoryMax=512M',
      'TasksMax=64',
      'RuntimeMaxSec=300',
    ],
  ]);
  const timer = unit([
    ['[Unit]', 'Description=Laptop reviewer: start the chain (fetch, then model, then post)'],
    [
      '[Timer]',
      'OnBootSec=180',
      `OnUnitInactiveSec=${config.fetchIntervalSeconds}`,
      'AccuracySec=30',
      'Unit=rvw-fetch.service',
    ],
    ['[Install]', 'WantedBy=timers.target'],
  ]);
  return [
    { name: 'rvw-fetch.service', content: fetchService },
    { name: 'rvw-model.service', content: modelService },
    { name: 'rvw-post.service', content: postService },
    { name: 'rvw-fetch.timer', content: timer },
  ];
}

/** What one reviewer user can do to one path under the spec, from owner, group and mode only. */
export function specAccess(
  spec: InstallSpec,
  user: ReviewerUser,
  path: string,
): { read: boolean; write: boolean } {
  const entry = spec.directories.find((directory) => directory.path === path);
  if (entry === undefined) throw new GitHubAppError('unknown_spec_path');
  const account = spec.users.find((candidate) => candidate.name === user);
  if (account === undefined) throw new GitHubAppError('unknown_spec_user');
  const memberOf = [account.primaryGroup, ...account.groups];
  const bits =
    entry.owner === user
      ? (entry.mode >> 6) & 0o7
      : memberOf.includes(entry.group)
        ? (entry.mode >> 3) & 0o7
        : entry.mode & 0o7;
  return { read: (bits & 0o4) !== 0, write: (bits & 0o2) !== 0 };
}
