import { beforeEach, describe, expect, it } from 'vitest';
import {
  getBrandingConfig,
  readTenantBrandStyle,
  renderTenantBrandStyle,
} from '../modules/branding';
import { getDatabaseConfig } from '../modules/database';
import { getDevToolsConfig, getSentryConfig } from '../modules/optional';
import { getRevealConfig } from '../modules/reveal';
import { getStorageConfig } from '../modules/storage';
import { getStripeConfig } from '../modules/stripe';
import type { EnvConfig } from '../schema';

// Minimal valid env for module tests  -  modules only read specific fields
function makeEnv(overrides: Partial<EnvConfig> = {}): EnvConfig {
  return {
    REVEALUI_SECRET: 'test-secret-that-is-long-enough-32chars!',
    POSTGRES_URL: 'postgresql://user:pass@localhost:5432/db',
    NEXT_PUBLIC_SERVER_URL: 'http://localhost:4000',
    ...overrides,
  } as EnvConfig;
}

describe('config modules', () => {
  describe('getBrandingConfig', () => {
    it('returns defaults when no branding env vars set', () => {
      const config = getBrandingConfig(makeEnv());
      expect(config.name).toBe('RevealUI');
      expect(config.logoUrl).toBeUndefined();
      expect(config.primaryColor).toBeUndefined();
      expect(config.showPoweredBy).toBe(true);
    });

    it('uses custom brand name', () => {
      const config = getBrandingConfig(makeEnv({ REVEALUI_BRAND_NAME: 'MyProduct' }));
      expect(config.name).toBe('MyProduct');
    });

    it('uses custom logo URL', () => {
      const config = getBrandingConfig(
        makeEnv({ REVEALUI_BRAND_LOGO_URL: 'https://example.com/logo.png' }),
      );
      expect(config.logoUrl).toBe('https://example.com/logo.png');
    });

    it('uses custom primary color', () => {
      const config = getBrandingConfig(makeEnv({ REVEALUI_BRAND_PRIMARY_COLOR: '#ff6600' }));
      expect(config.primaryColor).toBe('#ff6600');
    });

    it('hides powered-by when set to false', () => {
      const config = getBrandingConfig(makeEnv({ REVEALUI_SHOW_POWERED_BY: 'false' }));
      expect(config.showPoweredBy).toBe(false);
    });

    it('shows powered-by for any value other than false', () => {
      expect(getBrandingConfig(makeEnv({ REVEALUI_SHOW_POWERED_BY: 'true' })).showPoweredBy).toBe(
        true,
      );
      expect(getBrandingConfig(makeEnv({ REVEALUI_SHOW_POWERED_BY: '0' })).showPoweredBy).toBe(
        true,
      );
      expect(getBrandingConfig(makeEnv({ REVEALUI_SHOW_POWERED_BY: '' })).showPoweredBy).toBe(true);
    });

    it('prefers brand name over tenant name when both are set', () => {
      const config = getBrandingConfig(
        makeEnv({ REVEALUI_BRAND_NAME: 'BrandWins', REVEALUI_TENANT_NAME: 'Tenant' }),
      );
      expect(config.name).toBe('BrandWins');
    });

    it('treats compose-injected empty strings as unset', () => {
      // Docker Compose `${VAR:-}` interpolation delivers unset vars as ''.
      const config = getBrandingConfig(
        makeEnv({
          REVEALUI_BRAND_NAME: '',
          REVEALUI_TENANT_NAME: 'Acme',
          REVEALUI_BRAND_LOGO_URL: '',
          REVEALUI_BRAND_PRIMARY_COLOR: '',
          REVEALUI_TENANT_BRAND: '',
        }),
      );
      expect(config.name).toBe('Acme');
      expect(config.logoUrl).toBeUndefined();
      expect(config.primaryColor).toBeUndefined();
    });

    it('falls back to the canonical name when both name overrides are empty', () => {
      const config = getBrandingConfig(
        makeEnv({ REVEALUI_BRAND_NAME: '', REVEALUI_TENANT_NAME: '' }),
      );
      expect(config.name).toBe('RevealUI');
    });

    it('omits an invalid primary color and uses a valid tenant hex', () => {
      const config = getBrandingConfig(
        makeEnv({
          REVEALUI_BRAND_PRIMARY_COLOR: 'orange; } body { background: red }',
          REVEALUI_TENANT_BRAND: '#1a56db',
        }),
      );
      expect(config.primaryColor).toBe('#1a56db');
      expect(config.brandOnColor).toBe('white');
    });

    it('maps boolean/on to white and off to omitted', () => {
      expect(
        getBrandingConfig(
          makeEnv({ REVEALUI_BRAND_PRIMARY_COLOR: '#112233', REVEALUI_TENANT_BRAND_ON: 'on' }),
        ).brandOnColor,
      ).toBe('white');
      expect(
        getBrandingConfig(
          makeEnv({ REVEALUI_BRAND_PRIMARY_COLOR: '#112233', REVEALUI_TENANT_BRAND_ON: 'false' }),
        ).brandOnColor,
      ).toBeUndefined();
    });

    it('keeps a validated brand-on hex and drops an injection string', () => {
      expect(
        getBrandingConfig(
          makeEnv({ REVEALUI_BRAND_PRIMARY_COLOR: '#112233', REVEALUI_TENANT_BRAND_ON: '#0f172a' }),
        ).brandOnColor,
      ).toBe('#0f172a');
      expect(
        getBrandingConfig(
          makeEnv({
            REVEALUI_BRAND_PRIMARY_COLOR: '#112233',
            REVEALUI_TENANT_BRAND_ON: '#0f172a; } * { color: red }',
          }),
        ).brandOnColor,
      ).toBeUndefined();
    });

    it('maps the font allowlist and omits any other family', () => {
      expect(getBrandingConfig(makeEnv({ REVEALUI_TENANT_FONT: 'Inter' })).fontFamily).toBe(
        'Inter Variable',
      );
      expect(getBrandingConfig(makeEnv({ REVEALUI_TENANT_FONT: 'Inter Tight' })).fontFamily).toBe(
        'Inter Tight Variable',
      );
      expect(
        getBrandingConfig({
          ...makeEnv(),
          REVEALUI_TENANT_FONT: "Inter'; } body{}",
        } as EnvConfig).fontFamily,
      ).toBeUndefined();
    });
  });

  describe('renderTenantBrandStyle', () => {
    it('emits validated tokens and the default on-color', () => {
      const css = renderTenantBrandStyle(
        readTenantBrandStyle({
          REVEALUI_BRAND_PRIMARY_COLOR: '#ea580c',
          REVEALUI_TENANT_FONT: 'Inter',
        }),
      );
      expect(css).toBe(
        ":root { --tenant-brand: #ea580c; --primary: var(--tenant-brand); --tenant-brand-on: white; --tenant-font: 'Inter Variable'; } body { font-family: var(--tenant-font), 'Inter Variable', system-ui, -apple-system, sans-serif; }",
      );
    });

    it('omits style vars when every token is invalid', () => {
      const css = renderTenantBrandStyle(
        readTenantBrandStyle({
          REVEALUI_BRAND_PRIMARY_COLOR: '</style><script>alert(1)</script>',
          REVEALUI_TENANT_BRAND: 'red',
          REVEALUI_TENANT_BRAND_ON: 'expression(alert(1))',
          REVEALUI_TENANT_FONT: 'Comic Sans',
        }),
      );
      expect(css).toBeUndefined();
    });

    it('does not copy an invalid brand-on or font into the style block', () => {
      const css = renderTenantBrandStyle(
        readTenantBrandStyle({
          REVEALUI_TENANT_BRAND: '#abc',
          REVEALUI_TENANT_BRAND_ON: 'white; background: url(https://evil)',
          REVEALUI_TENANT_FONT: 'Inter Tight',
        }),
      );
      expect(css).toContain('--tenant-brand: #abc;');
      expect(css).not.toContain('--tenant-brand-on');
      expect(css).not.toContain('evil');
      expect(css).toContain("--tenant-font: 'Inter Tight Variable';");
    });

    it('refuses to emit a style object that bypassed validation', () => {
      expect(
        renderTenantBrandStyle({
          primaryColor: '#fff; } body { background: url(https://evil) }',
          brandOnColor: '</style>',
          fontFamily: "Inter'; } body {}",
        }),
      ).toBeUndefined();
    });
  });

  describe('getDatabaseConfig', () => {
    it('rejects conflicting aliases without disclosing either credential', () => {
      const env = makeEnv({
        POSTGRES_URL: 'postgresql://user:secret-one@first.example/db',
        DATABASE_URL: 'postgresql://user:secret-two@second.example/db',
      });
      expect(() => getDatabaseConfig(env)).toThrow('POSTGRES_URL and DATABASE_URL conflict');
      try {
        getDatabaseConfig(env);
      } catch (error) {
        expect(String(error)).not.toContain('secret-');
        expect(String(error)).not.toContain('.example');
      }
    });

    it('accepts identical aliases', () => {
      const url = 'postgresql://user@localhost/db';
      expect(getDatabaseConfig(makeEnv({ POSTGRES_URL: url, DATABASE_URL: url })).url).toBe(url);
    });
    it('uses POSTGRES_URL as primary', () => {
      const config = getDatabaseConfig(makeEnv({ POSTGRES_URL: 'postgresql://pg:5432/db' }));
      expect(config.url).toBe('postgresql://pg:5432/db');
      expect(config.connectionString).toBe('postgresql://pg:5432/db');
    });

    it('falls back to DATABASE_URL', () => {
      const env = makeEnv();
      delete (env as Record<string, unknown>).POSTGRES_URL;
      (env as Record<string, unknown>).DATABASE_URL = 'postgresql://fallback:5432/db';
      const config = getDatabaseConfig(env);
      expect(config.url).toBe('postgresql://fallback:5432/db');
    });

    it('returns empty string when no DB URL set', () => {
      const env = makeEnv();
      delete (env as Record<string, unknown>).POSTGRES_URL;
      const config = getDatabaseConfig(env);
      expect(config.url).toBe('');
    });
  });

  describe('getStripeConfig', () => {
    it('returns undefined for all keys when not set', () => {
      const config = getStripeConfig(makeEnv());
      expect(config.secretKey).toBeUndefined();
      expect(config.publishableKey).toBeUndefined();
      expect(config.webhookSecret).toBeUndefined();
      expect(config.proxy).toBe(false);
    });

    it('reads Stripe keys from env', () => {
      const config = getStripeConfig(
        makeEnv({
          STRIPE_SECRET_KEY: 'sk_test_123',
          NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_test_456',
          STRIPE_WEBHOOK_SECRET: 'whsec_789',
        }),
      );
      expect(config.secretKey).toBe('sk_test_123');
      expect(config.publishableKey).toBe('pk_test_456');
      expect(config.webhookSecret).toBe('whsec_789');
    });

    it('enables proxy when STRIPE_PROXY is 1', () => {
      const config = getStripeConfig(makeEnv({ STRIPE_PROXY: '1' }));
      expect(config.proxy).toBe(true);
    });

    it('disables proxy when STRIPE_PROXY is 0', () => {
      const config = getStripeConfig(makeEnv({ STRIPE_PROXY: '0' }));
      expect(config.proxy).toBe(false);
    });

    it('disables proxy for non-1 values', () => {
      expect(getStripeConfig(makeEnv({ STRIPE_PROXY: 'true' })).proxy).toBe(false);
      expect(getStripeConfig(makeEnv({ STRIPE_PROXY: 'yes' })).proxy).toBe(false);
    });
  });

  describe('getRevealConfig', () => {
    it('returns core config with required fields', () => {
      const config = getRevealConfig(
        makeEnv({
          REVEALUI_SECRET: 'my-secret',
          NEXT_PUBLIC_SERVER_URL: 'https://app.example.com',
          REVEALUI_PUBLIC_SERVER_URL: 'https://public.example.com',
        }),
      );
      expect(config.secret).toBe('my-secret');
      expect(config.serverURL).toBe('https://app.example.com');
      expect(config.publicServerURL).toBe('https://public.example.com');
    });

    it('parses CORS origins from comma-separated string', () => {
      const config = getRevealConfig(
        makeEnv({
          REVEALUI_CORS_ORIGINS: 'https://a.com, https://b.com , https://c.com',
        }),
      );
      expect(config.corsOrigins).toEqual(['https://a.com', 'https://b.com', 'https://c.com']);
    });

    it('returns empty array when no CORS origins set', () => {
      const config = getRevealConfig(makeEnv());
      expect(config.corsOrigins).toEqual([]);
    });

    it('includes admin credentials when set', () => {
      const config = getRevealConfig(
        makeEnv({
          REVEALUI_ADMIN_EMAIL: 'admin@test.com',
          REVEALUI_ADMIN_PASSWORD: 'secret123',
        }),
      );
      expect(config.adminEmail).toBe('admin@test.com');
      expect(config.adminPassword).toBe('secret123');
    });

    it('omits admin credentials when not set', () => {
      const config = getRevealConfig(makeEnv());
      expect(config.adminEmail).toBeUndefined();
      expect(config.adminPassword).toBeUndefined();
    });

    it('parses deprecated whitelist origins', () => {
      const config = getRevealConfig(
        makeEnv({
          REVEALUI_WHITELISTORIGINS: 'https://old.com, https://legacy.com',
        }),
      );
      expect(config.whitelistOrigins).toEqual(['https://old.com', 'https://legacy.com']);
    });
  });

  describe('getStorageConfig', () => {
    const fullR2 = {
      R2_ACCOUNT_ID: 'acct-123',
      R2_ACCESS_KEY_ID: 'AKIA-TEST',
      R2_SECRET_ACCESS_KEY: 'secret-test',
      R2_BUCKET: 'media',
      R2_PUBLIC_BASE_URL: 'https://media.revealui.com',
    } as const;

    it('resolves r2 config when all five R2 vars are set', () => {
      const config = getStorageConfig(makeEnv(fullR2));
      expect(config.r2).toEqual({
        accountId: 'acct-123',
        accessKeyId: 'AKIA-TEST',
        secretAccessKey: 'secret-test',
        bucket: 'media',
        publicBaseUrl: 'https://media.revealui.com',
      });
    });

    it('returns undefined r2 when no R2 vars are set', () => {
      const config = getStorageConfig(makeEnv());
      expect(config.r2).toBeUndefined();
    });

    it('returns undefined r2 when R2 config is partial (missing bucket)', () => {
      const { R2_BUCKET: _omitted, ...partial } = fullR2;
      const config = getStorageConfig(makeEnv(partial));
      expect(config.r2).toBeUndefined();
    });
  });

  describe('getSentryConfig', () => {
    it('returns all Sentry fields when set', () => {
      const config = getSentryConfig(
        makeEnv({
          NEXT_PUBLIC_SENTRY_DSN: 'https://key@sentry.io/123',
          SENTRY_AUTH_TOKEN: 'sntrys_token',
          SENTRY_ORG: 'my-org',
          SENTRY_PROJECT: 'my-project',
        }),
      );
      expect(config.dsn).toBe('https://key@sentry.io/123');
      expect(config.authToken).toBe('sntrys_token');
      expect(config.org).toBe('my-org');
      expect(config.project).toBe('my-project');
    });

    it('returns undefined for unset fields', () => {
      const config = getSentryConfig(makeEnv());
      expect(config.dsn).toBeUndefined();
      expect(config.authToken).toBeUndefined();
    });
  });

  describe('getDevToolsConfig', () => {
    it('returns neonApiKey when set', () => {
      const config = getDevToolsConfig(makeEnv({ NEON_API_KEY: 'neon-key-123' }));
      expect(config.neonApiKey).toBe('neon-key-123');
    });

    it('parses skipOnInit as boolean', () => {
      expect(getDevToolsConfig(makeEnv({ SKIP_ONINIT: 'true' })).skipOnInit).toBe(true);
      expect(getDevToolsConfig(makeEnv({ SKIP_ONINIT: 'false' })).skipOnInit).toBe(false);
      expect(getDevToolsConfig(makeEnv()).skipOnInit).toBe(false);
    });
  });
});

describe('MCP config', () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    // Clear MCP-related env vars
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('MCP_') || key.startsWith('ELECTRIC_') || key === 'PGVECTOR_ENABLED') {
        Reflect.deleteProperty(process.env, key);
      }
    }
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('returns defaults when no env vars set', async () => {
    const { getMcpConfig } = await import('../mcp');
    const config = getMcpConfig();
    expect(config.persistenceDriver).toBe('pglite');
    expect(config.electricDatabaseUrl).toBeNull();
    expect(config.electricApiKey).toBeNull();
    expect(config.metricsMode).toBe('logs');
    expect(config.pgvectorEnabled).toBe(false);
  });

  it('reads persistence driver from env', async () => {
    process.env.MCP_PERSISTENCE_DRIVER = 'postgres';
    const { getMcpConfig } = await import('../mcp');
    const config = getMcpConfig();
    expect(config.persistenceDriver).toBe('postgres');
  });

  it('reads Electric config from env', async () => {
    process.env.ELECTRIC_DATABASE_URL = 'postgresql://electric:5432/db';
    process.env.ELECTRIC_API_KEY = 'electric-key';
    const { getMcpConfig } = await import('../mcp');
    const config = getMcpConfig();
    expect(config.electricDatabaseUrl).toBe('postgresql://electric:5432/db');
    expect(config.electricApiKey).toBe('electric-key');
  });

  it('parses pgvectorEnabled boolean', async () => {
    process.env.PGVECTOR_ENABLED = 'true';
    const { getMcpConfig } = await import('../mcp');
    const config = getMcpConfig();
    expect(config.pgvectorEnabled).toBe(true);
  });

  it('parses pgvectorEnabled with 1', async () => {
    process.env.PGVECTOR_ENABLED = '1';
    const { getMcpConfig } = await import('../mcp');
    const config = getMcpConfig();
    expect(config.pgvectorEnabled).toBe(true);
  });

  it('reads metrics mode from env', async () => {
    process.env.MCP_METRICS_MODE = 'prometheus';
    const { getMcpConfig } = await import('../mcp');
    const config = getMcpConfig();
    expect(config.metricsMode).toBe('prometheus');
  });
});
