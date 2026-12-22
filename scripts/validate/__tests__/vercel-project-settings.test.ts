import { afterEach, describe, expect, it } from 'vitest';
import {
  assertRootVercelJsonGuard,
  diffProjectSettings,
  expectedSettingsForApp,
  fetchLiveProject,
  liveFromApiBody,
  loadExpectedSettings,
  loadProjectIdMap,
  OFFICIAL_APPS,
  parseAppVercelJson,
  parseVercelCliJson,
  patchBodyFromExpected,
  REPO_ROOT,
  vercelRestUrl,
  vercelTeamId,
} from '../vercel-project-settings';

describe('loadProjectIdMap', () => {
  it('requires prj_ ids for the four official apps', () => {
    const ids = loadProjectIdMap(
      JSON.stringify({
        api: 'prj_api',
        admin: 'prj_admin',
        marketing: 'prj_mkt',
        docs: 'prj_docs',
      }),
    );
    expect(ids.marketing).toBe('prj_mkt');
  });

  it('rejects a missing app', () => {
    let message = '';
    try {
      loadProjectIdMap(JSON.stringify({ api: 'prj_api' }));
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message.includes('.github/vercel-projects.json')).toBe(true);
  });
});

describe('parseAppVercelJson / expectedSettingsForApp', () => {
  it('maps marketing vercel.json to dashboard fields', () => {
    const spec = OFFICIAL_APPS.find((a) => a.app === 'marketing');
    if (!spec) throw new Error('missing marketing spec');
    const expected = expectedSettingsForApp(
      spec,
      {
        api: 'prj_api',
        admin: 'prj_admin',
        marketing: 'prj_mkt',
        docs: 'prj_docs',
      },
      JSON.stringify({
        framework: 'vite',
        buildCommand: 'cd ../.. && pnpm --filter marketing run vercel-build',
        outputDirectory: 'dist',
        installCommand: '',
      }),
    );
    expect(expected.framework).toBe('vite');
    expect(expected.rootDirectory).toBe('apps/marketing');
    expect(expected.outputDirectory).toBe('dist');
    expect(expected.installCommand).toBe('');
    expect(expected.commandForIgnoringBuildStep).toBe('exit 1');
    expect(expected.sourceFilesOutsideRootDirectory).toBe(true);
  });

  it('keeps framework null for Other (api)', () => {
    const parsed = parseAppVercelJson(
      JSON.stringify({
        framework: null,
        buildCommand: 'cd ../.. && pnpm --filter server run vercel-build',
      }),
    );
    expect(parsed.framework).toBeNull();
  });

  it('requires buildCommand', () => {
    const spec = OFFICIAL_APPS[0];
    expect(() =>
      expectedSettingsForApp(
        spec,
        { api: 'prj_a', admin: 'prj_b', marketing: 'prj_c', docs: 'prj_d' },
        JSON.stringify({ framework: 'vite' }),
      ),
    ).toThrow(/buildCommand/);
  });
});

describe('assertRootVercelJsonGuard', () => {
  it('accepts git.deploymentEnabled false only', () => {
    expect(
      assertRootVercelJsonGuard(
        JSON.stringify({
          $schema: 'https://openapi.vercel.sh/vercel.json',
          git: { deploymentEnabled: false },
        }),
      ),
    ).toEqual([]);
  });

  it('rejects a root framework/build that would look like an app', () => {
    const errors = assertRootVercelJsonGuard(
      JSON.stringify({
        git: { deploymentEnabled: false },
        framework: 'vite',
        buildCommand: 'pnpm turbo build --filter=marketing',
        outputDirectory: 'apps/marketing/dist',
      }),
    );
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('diffProjectSettings', () => {
  const expected = expectedSettingsForApp(
    OFFICIAL_APPS[0],
    { api: 'prj_a', admin: 'prj_b', marketing: 'prj_c', docs: 'prj_d' },
    JSON.stringify({
      framework: 'vite',
      buildCommand: 'cd ../.. && pnpm --filter marketing run vercel-build',
      outputDirectory: 'dist',
      installCommand: '',
    }),
  );

  it('is empty when live matches', () => {
    const live = liveFromApiBody({
      id: 'prj_c',
      name: 'revealui-marketing',
      framework: 'vite',
      rootDirectory: 'apps/marketing',
      buildCommand: 'cd ../.. && pnpm --filter marketing run vercel-build',
      outputDirectory: 'dist',
      installCommand: '',
      commandForIgnoringBuildStep: 'exit 1',
      sourceFilesOutsideRootDirectory: true,
    });
    expect(diffProjectSettings(expected, live)).toEqual([]);
  });

  it('reports the dashboard buildCommand mismatch', () => {
    const live = liveFromApiBody({
      id: 'prj_c',
      name: 'revealui-marketing',
      framework: 'vite',
      rootDirectory: 'apps/marketing',
      buildCommand: 'cd ../.. && pnpm turbo build --filter=marketing',
      outputDirectory: null,
      installCommand: 'cd ../.. && pnpm install --no-frozen-lockfile',
      commandForIgnoringBuildStep: 'exit 1',
      sourceFilesOutsideRootDirectory: true,
    });
    const fields = diffProjectSettings(expected, live).map((d) => d.field);
    expect(fields).toContain('buildCommand');
    expect(fields).toContain('outputDirectory');
    expect(fields).toContain('installCommand');
  });

  it('fails closed when Git is connected', () => {
    const live = liveFromApiBody({
      id: 'prj_c',
      framework: 'vite',
      rootDirectory: 'apps/marketing',
      buildCommand: expected.buildCommand,
      outputDirectory: 'dist',
      installCommand: '',
      commandForIgnoringBuildStep: 'exit 1',
      sourceFilesOutsideRootDirectory: true,
      link: { type: 'github', repo: 'revealui' },
    });
    expect(diffProjectSettings(expected, live).some((d) => d.field === 'git')).toBe(true);
  });
});

describe('loadExpectedSettings (repo files)', () => {
  it('loads all four official apps from the checkout', () => {
    const all = loadExpectedSettings(REPO_ROOT);
    expect(all.map((a) => a.app).sort()).toEqual(['admin', 'api', 'docs', 'marketing']);
    const marketing = all.find((a) => a.app === 'marketing');
    expect(marketing?.framework).toBe('vite');
    expect(marketing?.buildCommand).toContain('pnpm --filter marketing run vercel-build');
    expect(marketing?.outputDirectory).toBe('dist');
    const api = all.find((a) => a.app === 'api');
    expect(api?.framework).toBeNull();
    expect(api?.rootDirectory).toBe('apps/server');
  });
});

describe('patchBodyFromExpected', () => {
  it('sends framework null for Other', () => {
    const api = loadExpectedSettings(REPO_ROOT).find((a) => a.app === 'api');
    if (!api) throw new Error('missing api');
    expect(patchBodyFromExpected(api).framework).toBeNull();
  });
});

describe('parseVercelCliJson', () => {
  const warning =
    'Error while parsing config file: "/home/runner/work/revealui/revealui/pnpm-lock.yaml"';
  const project = {
    id: 'prj_api',
    name: 'revealui-api',
    framework: null,
    rootDirectory: 'apps/server',
  };

  it('parses clean JSON stdout', () => {
    expect(parseVercelCliJson(`${JSON.stringify(project, null, 2)}\n`)).toEqual(project);
  });

  it('ignores the pnpm-lock.yaml config warning appended after the JSON (Deploy run regression)', () => {
    const stdout = `${JSON.stringify(project, null, 2)}\n${warning}\n`;
    expect(() => JSON.parse(stdout)).toThrow(/after JSON/);
    expect(parseVercelCliJson(stdout)).toEqual(project);
  });

  it('ignores the pnpm-lock.yaml config warning prepended before the JSON', () => {
    const stdout = `${warning}\n${JSON.stringify(project)}\n`;
    expect(parseVercelCliJson(stdout)).toEqual(project);
  });

  it('ignores the warning around compact JSON', () => {
    const stdout = `${warning}\n${JSON.stringify(project)}\n${warning}\n`;
    expect(parseVercelCliJson(stdout)).toEqual(project);
  });

  it('still fails on truncated JSON, even with the warning present', () => {
    const full = JSON.stringify(project, null, 2);
    const truncated = full.slice(0, full.length - 12);
    expect(() => parseVercelCliJson(`${truncated}\n${warning}\n`)).toThrow(SyntaxError);
  });

  it('still fails on malformed JSON', () => {
    expect(() => parseVercelCliJson(`{"id": "prj_api",,}\n${warning}\n`)).toThrow(SyntaxError);
  });

  it('still fails on other non-JSON stdout lines', () => {
    expect(() =>
      parseVercelCliJson(`${JSON.stringify(project)}\nVercel CLI 69.5.1 | some other notice\n`),
    ).toThrow(SyntaxError);
  });

  it('still fails on empty stdout', () => {
    expect(() => parseVercelCliJson('')).toThrow(SyntaxError);
    expect(() => parseVercelCliJson(`${warning}\n`)).toThrow(SyntaxError);
  });
});

describe('vercelTeamId / vercelRestUrl', () => {
  it('prefers VERCEL_TEAM_ID, then VERCEL_ORG_ID', () => {
    expect(vercelTeamId({ VERCEL_TEAM_ID: 'team_a', VERCEL_ORG_ID: 'team_b' })).toBe('team_a');
    expect(vercelTeamId({ VERCEL_ORG_ID: 'team_b' })).toBe('team_b');
    expect(vercelTeamId({})).toBe('');
  });

  it('adds teamId only when a team id is set', () => {
    expect(vercelRestUrl('/v9/projects/prj_api', 'team_b')).toBe(
      'https://api.vercel.com/v9/projects/prj_api?teamId=team_b',
    );
    expect(vercelRestUrl('/v9/projects/prj_api', '')).toBe(
      'https://api.vercel.com/v9/projects/prj_api',
    );
  });
});

describe('fetchLiveProject transport', () => {
  const saved = {
    token: process.env.VERCEL_TOKEN,
    org: process.env.VERCEL_ORG_ID,
    team: process.env.VERCEL_TEAM_ID,
  };
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [key, value] of [
      ['VERCEL_TOKEN', saved.token],
      ['VERCEL_ORG_ID', saved.org],
      ['VERCEL_TEAM_ID', saved.team],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('calls the Vercel REST API directly when VERCEL_TOKEN is set', async () => {
    process.env.VERCEL_TOKEN = 'test-token-not-real';
    process.env.VERCEL_ORG_ID = 'team_test';
    delete process.env.VERCEL_TEAM_ID;
    const calls: Array<{ url: string; auth: string | null; method: string | undefined }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        auth: headers.get('authorization'),
        method: init?.method,
      });
      return new Response(
        JSON.stringify({ id: 'prj_api', name: 'revealui-api', rootDirectory: 'apps/server' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const live = await fetchLiveProject('prj_api');
    expect(live.id).toBe('prj_api');
    expect(live.rootDirectory).toBe('apps/server');
    expect(calls).toEqual([
      {
        url: 'https://api.vercel.com/v9/projects/prj_api?teamId=team_test',
        auth: 'Bearer test-token-not-real',
        method: 'GET',
      },
    ]);
  });

  it('fails loudly on a non-2xx REST response', async () => {
    process.env.VERCEL_TOKEN = 'test-token-not-real';
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: 'forbidden' } }), {
        status: 403,
      })) as typeof fetch;
    await expect(fetchLiveProject('prj_api')).rejects.toThrow(/HTTP 403/);
  });

  it('fails loudly on malformed REST JSON', async () => {
    process.env.VERCEL_TOKEN = 'test-token-not-real';
    globalThis.fetch = (async () => new Response('{"id": ', { status: 200 })) as typeof fetch;
    await expect(fetchLiveProject('prj_api')).rejects.toThrow(/malformed JSON/);
  });
});
