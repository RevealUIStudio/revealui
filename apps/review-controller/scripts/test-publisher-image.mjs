// Explicit synthetic root fixture inside the maintained publisher image only.
// Delivery observer substitution is never a source-acceptance or hosted proof.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

assert.equal(process.getuid(), 0);
assert.equal(process.getgid(), 0);
readFileSync('/.dockerenv'); // Refuse execution on an operator host.
const cli = '/usr/local/bin/revvault';
const bundle = '/app/dist/publisher-run.js';
const replacement = process.argv[2] === '--replacement';
assert.ok(process.argv.length === 2 || (process.argv.length === 3 && replacement));
const custody = '/var/lib/revvault/services/1001';
const proof = '/var/lib/revvault/publisher-replacement-proof.json';
const digest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
function custodyHashes() {
  const hashes = {};
  function visit(path) {
    const stat = lstatSync(path);
    assert.equal(stat.uid, 0, 'custody must remain root-owned');
    assert.equal(stat.mode & 0o022, 0, 'custody must not be service-writable');
    assert.ok(!stat.isSymbolicLink(), 'custody must not contain symlinks');
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(`${path}/${name}`);
    } else {
      assert.equal(stat.nlink, 1);
      hashes[path.slice(custody.length + 1)] = digest(path);
    }
  }
  visit(custody);
  assert.ok(hashes['policy.toml']);
  assert.ok(hashes['identity.txt']);
  assert.ok(hashes['store/.age-recipients']);
  assert.ok(!hashes['.provisioning.toml']);
  return {
    custody: hashes,
    cli: digest(cli),
    bundle: digest(bundle),
    policy: digest('/app/config/publisher-policy.json'),
  };
}
const command = [cli, 'run', '--service', '--', '/usr/local/bin/node', bundle];
const inherited = {
  ...process.env,
  HOME: '/root/operator',
  GH_TOKEN: 'synthetic-owner-token',
  GITHUB_TOKEN: 'synthetic-owner-token',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'credential.helper',
  GIT_CONFIG_VALUE_0: 'synthetic-owner-helper',
  SSH_AUTH_SOCK: '/root/operator/ssh/socket',
  REVVAULT_STORE: '/root/operator/revvault',
  REVVAULT_IDENTITY: '/root/operator/revvault/identity',
  NODE_OPTIONS: '--require /root/operator/loader.cjs',
  REVEALFLEET_PUBLISHER_GITHUB_APP_PRIVATE_KEY: 'synthetic-ambient-key',
  REVEALFLEET_PUBLISHER_DATABASE_URL: 'synthetic-ambient-database',
};
const asPublisher = (args = command) =>
  spawnSync('/usr/sbin/runuser', ['--preserve-environment', '-u', 'publisher', '--', ...args], {
    env: inherited,
    encoding: 'utf8',
    timeout: 15_000,
  });
const denied = (result) => {
  assert.notEqual(result.status, 0);
  assert.equal(result.signal, null);
  assert.equal(result.error, undefined);
  assert.ok(!`${result.stdout}${result.stderr}`.includes('synthetic-'));
};
// Ambient publisher credentials cannot replace the absent fixed capability.
if (!replacement) {
  assert.equal(existsSync(custody), false, 'fixture requires fresh custody');
  assert.equal(existsSync(proof), false, 'fixture must not overwrite prior proof');
  const missing = asPublisher();
  denied(missing);
  assert.match(missing.stderr, /revvault_service_capability_missing/);
} else {
  assert.deepEqual(custodyHashes(), JSON.parse(readFileSync(proof, 'utf8')));
}
assert.equal(existsSync('/etc/revvault/services/1001.toml'), false);

for (const store of ['gh', 'ssh', 'revvault']) {
  mkdirSync(`/root/operator/${store}`, { recursive: true, mode: 0o700 });
  writeFileSync(`/root/operator/${store}/secret`, 'synthetic-owner-secret', { mode: 0o600 });
}
if (!replacement) {
  const init = spawnSync(cli, ['init', '--service-policy', '/app/config/publisher-vault-policy.toml'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(init.status, 0, 'maintained fixed service initialization failed');
  for (const [path, secret] of [
    ['revealfleet/publisher/github-app-private-key', 'synthetic-scoped-app-key'],
    ['revealfleet/publisher/database-url', 'synthetic-scoped-database'],
  ]) {
    const imported = spawnSync(cli, ['set', '--service-uid', '1001', path], {
      input: secret,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(imported.status, 0, 'maintained scoped import failed');
  }
}
const original = readFileSync(bundle);
const before = custodyHashes();
// The production bundle and null acceptance policy must still deny startup.
const unaccepted = asPublisher();
denied(unaccepted);
assert.match(unaccepted.stderr, /revealfleet-publisher startup denied/);

// Root-only synthetic observer proves the image's exact service command,
// filtered environment and filesystem boundary. Restore the real bundle after.
try {
  writeFileSync(bundle, `
import assert from 'node:assert/strict';
import { readFileSync, accessSync, constants, lstatSync, readdirSync, realpathSync } from 'node:fs';
assert.equal(process.getuid(), 1001);
assert.equal(process.getgid(), 1001);
assert.ok(process.getgroups().every(g => g === 1001));
assert.equal(process.cwd(), '/app');
assert.equal(process.env.HOME, '/var/lib/revealfleet/publisher');
assert.equal(process.env.NODE_ENV, 'production');
assert.equal(process.env.REVEALFLEET_PUBLISHER_GITHUB_APP_PRIVATE_KEY, 'synthetic-scoped-app-key');
assert.equal(process.env.REVEALFLEET_PUBLISHER_DATABASE_URL, 'synthetic-scoped-database');
for (const key of Object.keys(process.env)) {
  assert.ok(['HOME', 'NODE_ENV', 'PORT', 'PATH', 'REVEALFLEET_PUBLISHER_GITHUB_APP_PRIVATE_KEY', 'REVEALFLEET_PUBLISHER_DATABASE_URL'].includes(key));
}
for (const path of ['/root/operator/gh/secret', '/root/operator/ssh/secret', '/root/operator/revvault/secret']) {
  assert.throws(() => readFileSync(path), e => e.code === 'EACCES');
}
function immutable(path) {
  const stat = lstatSync(path);
  assert.equal(stat.uid, 0);
  assert.equal(stat.gid, 0);
  if (stat.isSymbolicLink()) assert.ok(realpathSync(path).startsWith('/app/'));
  assert.throws(() => accessSync(path, constants.W_OK), e => e.code === 'EACCES');
  if (stat.isDirectory()) for (const name of readdirSync(path)) immutable(path + '/' + name);
}
immutable('/app');
immutable('/usr/local/bin/revvault');
immutable('/usr/local/bin/node');
process.stdout.write('publisher synthetic scoped delivery verified\\n');
`);
  const delivered = asPublisher();
  assert.equal(delivered.status, 0, 'publisher image scoped delivery failed');
  assert.equal(delivered.stdout, 'publisher synthetic scoped delivery verified\n');
  assert.ok(!delivered.stderr.includes('synthetic-'));
  denied(asPublisher([cli, 'run', '--service', '--', '/usr/local/bin/node', '--version']));
  denied(asPublisher([cli, 'run', '--service', '--env', 'OWNER=revealfleet/owner/key', '--', '/usr/local/bin/node', bundle]));
  const foreign = spawnSync('/usr/sbin/runuser', ['-u', 'node', '--', ...command], {
    encoding: 'utf8', timeout: 15_000,
  });
  denied(foreign);
  const unknown = asPublisher([cli, 'get', 'revealfleet/owner/key']);
  denied(unknown);
} finally {
  writeFileSync(bundle, original);
}
assert.deepEqual(readFileSync(bundle), original);
assert.deepEqual(custodyHashes(), before, 'delivery must preserve custody and production artifacts');
if (!replacement) {
  writeFileSync(proof, `${JSON.stringify(before, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
} else {
  assert.deepEqual(custodyHashes(), JSON.parse(readFileSync(proof, 'utf8')));
}
console.log(replacement ? 'publisher retained-volume replacement passed without initialization or import' : 'publisher retained-volume preparation passed');
console.log('publisher image native fixture passed; production acceptance remains held');
