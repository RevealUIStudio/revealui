import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { exportManagerMcpSource, parseManagerMcpConfig } from '../manager/mcp.js';

const roots: string[] = [];
const server = {
  type: 'http',
  url: 'https://mcp.example.test/mcp/organization',
  oauth: { scopes: ['org:read', 'project:read'] },
};
const config = { mcpServers: { monitor: server } };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'revealui-manager-mcp-'));
  roots.push(root);
  mkdirSync(join(root, '.revealui'));
  writeFileSync(
    join(root, '.revealui/manager.json'),
    JSON.stringify({ mcp: { configPath: '.revealui/mcp.json' } }),
  );
  writeFileSync(join(root, '.revealui/mcp.json'), JSON.stringify(config));
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('managed OAuth MCP source export', () => {
  it('wires the supported CLI to the same source exporter and rejects extra arguments', () => {
    const root = fixture();
    const loader = new URL('../../../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
    const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
    const args = ['--import', loader, cli, 'manager', 'mcp', 'export', '--project', root];
    const output = execFileSync(process.execPath, args, { encoding: 'utf8', timeout: 15000 });
    expect(JSON.parse(output)).toEqual(exportManagerMcpSource(root));
    expect(() =>
      execFileSync(process.execPath, [...args, '--unreviewed'], { stdio: 'pipe', timeout: 15000 }),
    ).toThrow();
  });
  it('exports the configured native source with exact bytes and digest without modifying inputs', () => {
    const root = fixture();
    const before = readFileSync(join(root, '.revealui/mcp.json'));
    const exported = exportManagerMcpSource(root);
    expect(exported.name).toBe('mcp.json');
    const bytes = Buffer.from(exported.contentBase64, 'base64');
    expect(bytes.equals(before)).toBe(true);
    expect(exported.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(JSON.parse(bytes.toString())).toEqual(config);
    expect(readFileSync(join(root, '.revealui/mcp.json')).equals(before)).toBe(true);
  });

  it.each([
    { ...server, url: 'http://mcp.example.test/mcp' },
    { ...server, url: 'https://secret@mcp.example.test/mcp' },
    { ...server, url: 'https://mcp.example.test/mcp?token=synthetic-secret' },
    { ...server, url: 'https://mcp.example.test/mcp#fragment' },
    { ...server, headers: { Authorization: 'synthetic-secret' } },
    { ...server, command: 'unreviewed-program' },
    { ...server, oauth: { scopes: ['event:write'] } },
    { ...server, oauth: { scopes: [] } },
    { ...server, oauth: { scopes: ['org:read', 'org:read'] } },
    { ...server, oauth: { scopes: ['org:read'], token: 'synthetic-secret' } },
    { url: server.url },
  ])('rejects unsupported or credential-bearing entries without echoing values', (value) => {
    const text = JSON.stringify({ mcpServers: { monitor: value } });
    expect(() => parseManagerMcpConfig(text)).toThrow('Invalid managed MCP configuration');
    try {
      parseManagerMcpConfig(text);
    } catch (error) {
      expect(String(error)).not.toContain('synthetic-secret');
    }
  });

  it.each(['__proto__', 'constructor', 'a.b', 'bad name', 'revealui'])(
    'rejects unsafe or runtime-reserved server name %s',
    (name) => {
      expect(() =>
        parseManagerMcpConfig(JSON.stringify({ mcpServers: { [name]: server } })),
      ).toThrow();
    },
  );

  it('rejects duplicate JSON keys, including escaped aliases', () => {
    const value = JSON.stringify(server);
    expect(() =>
      parseManagerMcpConfig(`{"mcpServers":{"monitor":${value},"monit\\u006fr":${value}}}`),
    ).toThrow();
  });

  it('rejects unsupported scope vocabulary and excessive server count', () => {
    expect(() =>
      parseManagerMcpConfig(
        JSON.stringify({
          mcpServers: { monitor: { ...server, oauth: { scopes: ['anything:read'] } } },
        }),
      ),
    ).toThrow();
    const mcpServers = Object.fromEntries(
      Array.from({ length: 17 }, (_, i) => [`server${i}`, server]),
    );
    expect(() => parseManagerMcpConfig(JSON.stringify({ mcpServers }))).toThrow();
  });

  it('requires the native manager configuration path instead of a vendor-tree path', () => {
    const root = fixture();
    writeFileSync(
      join(root, '.revealui/manager.json'),
      JSON.stringify({ mcp: { configPath: '.codex/mcp.json' } }),
    );
    expect(() => exportManagerMcpSource(root)).toThrow(
      'Managed MCP config must be under .revealui/',
    );
  });

  it('rejects missing, linked, and oversized files rather than using a vendor home', () => {
    const root = fixture();
    const path = join(root, '.revealui/mcp.json');
    rmSync(path);
    expect(() => exportManagerMcpSource(root)).toThrow();
    const other = join(root, 'other.json');
    writeFileSync(other, JSON.stringify(config));
    symlinkSync(other, path);
    expect(() => exportManagerMcpSource(root)).toThrow();
    rmSync(path);
    linkSync(other, path);
    expect(() => exportManagerMcpSource(root)).toThrow();
    rmSync(path);
    writeFileSync(path, ' '.repeat(65537));
    expect(() => exportManagerMcpSource(root)).toThrow();
  });
});
