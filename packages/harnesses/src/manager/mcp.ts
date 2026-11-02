import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { isSafeMcpServerName } from '../protocol/config-normalizer.js';
import { assertManagedDestination, loadManager, readManagerTextFile } from './paths.js';

const MAX_MCP_BYTES = 65536;
const INVALID_CONFIG = 'Invalid managed MCP configuration';
const INSPECTION_SCOPES = [
  'org:read',
  'project:read',
  'team:read',
  'event:read',
  'alerts:read',
] as const;

/** Reviewed remote inspection connections. Tokens stay in the harness credential store. */
export const ManagerMcpConfigSchema = z.strictObject({
  mcpServers: z
    .record(
      z.string().refine((name) => isSafeMcpServerName(name) && name !== 'revealui'),
      z.strictObject({
        type: z.literal('http'),
        url: z
          .string()
          .max(2048)
          .refine((value) => {
            try {
              const url = new URL(value);
              return (
                url.protocol === 'https:' &&
                url.hostname.length > 0 &&
                !url.username &&
                !url.password &&
                !value.includes('?') &&
                !value.includes('#') &&
                url.href === value
              );
            } catch {
              return false;
            }
          }),
        oauth: z.strictObject({
          scopes: z
            .array(z.enum(INSPECTION_SCOPES))
            .min(1)
            .max(16)
            .refine((scopes) => new Set(scopes).size === scopes.length),
        }),
      }),
    )
    .refine((servers) => Object.keys(servers).length > 0 && Object.keys(servers).length <= 16),
});

export type ManagerMcpConfig = z.infer<typeof ManagerMcpConfigSchema>;

/** Reject ambiguous JSON before it can be exported into a differently parsed runtime policy. */
export function parseManagerMcpConfig(text: string): ManagerMcpConfig {
  try {
    if (Buffer.byteLength(text) > MAX_MCP_BYTES) throw new Error(INVALID_CONFIG);
    const parsed: unknown = JSON.parse(text);
    const objects: Array<Set<string> | null> = [];
    // JSON.parse establishes grammar; this bounded lexical pass checks duplicate object keys.
    for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]]/g)) {
      const value = token[0];
      if (value === '{' || value === '[') {
        objects.push(value === '{' ? new Set() : null);
        if (objects.length > 8) throw new Error(INVALID_CONFIG);
      } else if (value === '}' || value === ']') {
        objects.pop();
      } else if (/^\s*:/.test(text.slice(token.index + value.length))) {
        const keys = objects.at(-1);
        const key: string = JSON.parse(value);
        if (!keys || keys.has(key)) throw new Error(INVALID_CONFIG);
        keys.add(key);
      }
    }
    return ManagerMcpConfigSchema.parse(parsed);
  } catch {
    // Zod/JSON errors can include supplied values; never echo credential-bearing rejected input.
    throw new Error(INVALID_CONFIG);
  }
}

/** Produce one data-only source row for the existing reviewed runtime policy provisioner. */
export function exportManagerMcpSource(projectRoot: string): {
  name: 'mcp.json';
  sha256: string;
  contentBase64: string;
} {
  const manager = loadManager(projectRoot);
  const relative = manager.mcp.configPath;
  // Canonical configuration belongs to the native manager, never a vendor home.
  if (!relative.startsWith('.revealui/'))
    throw new Error('Managed MCP config must be under .revealui/');
  assertManagedDestination(projectRoot, relative);
  const text = readManagerTextFile(join(projectRoot, relative), MAX_MCP_BYTES);
  parseManagerMcpConfig(text);
  const bytes = Buffer.from(text);
  return {
    name: 'mcp.json',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    contentBase64: bytes.toString('base64'),
  };
}
