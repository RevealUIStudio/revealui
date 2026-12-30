import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findServedTreeLeaks } from '../dist-guard.mjs';
import { docsSourceDir, resolvePublicDoc } from '../docs-publish.mjs';
import { isNeverServedPath, isPubliclyServed } from '../served-docs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const docsAppRoot = path.resolve(here, '../..');
const realPublic = path.join(docsAppRoot, 'public');

describe('docs dist guard: real tree', () => {
  it('apps/docs/public contains nothing internal', async () => {
    expect(await findServedTreeLeaks(realPublic, { kind: 'public' })).toEqual([]);
  });

  it('the publish-plane note is not under public/', () => {
    expect(fs.existsSync(path.join(realPublic, 'DOCS-PUBLISH-PLANE.txt'))).toBe(false);
    expect(fs.existsSync(path.join(docsAppRoot, 'PUBLISH-PLANE.txt'))).toBe(true);
  });

  it('owner publish checklists under docs/ are never served', async () => {
    const docsSource = docsSourceDir(docsAppRoot);
    for (const rel of [
      'distribution/VERCEL-TEMPLATE-OWNER-PUBLISH.md',
      'distribution/VSCODE-MARKETPLACE-OWNER-PUBLISH.md',
    ]) {
      expect(await resolvePublicDoc(docsSource, `/${rel}`)).toBeNull();
    }
  });
});

describe('docs dist guard: serving backstops', () => {
  const publicDoc = '---\nvisibility: public\n---\nbody';

  it('withholds owner and ops paths even when tagged public', () => {
    expect(isPubliclyServed('distribution/ANYTHING.md', publicDoc)).toBe(false);
    expect(isPubliclyServed('runbooks/X.md', publicDoc)).toBe(false);
    expect(isPubliclyServed('guides/FOO-OWNER-PUBLISH.md', publicDoc)).toBe(false);
    expect(isPubliclyServed('guides/foo-owner-launch.md', publicDoc)).toBe(false);
    expect(isPubliclyServed('guides/ROTATION-RUNBOOK.md', publicDoc)).toBe(false);
    expect(isNeverServedPath('internal\\x.md')).toBe(true);
  });

  it('withholds audience owner, internal and private even when tagged public', () => {
    for (const audience of ['owner', 'internal', 'private']) {
      expect(
        isPubliclyServed('guides/x.md', `---\nvisibility: public\naudience: ${audience}\n---\nb`),
      ).toBe(false);
    }
    expect(
      isPubliclyServed('guides/x.md', '---\nvisibility: public\naudience: developer\n---\nb'),
    ).toBe(true);
  });
});

describe('docs dist guard: findServedTreeLeaks', () => {
  let tmp: string;
  let docsSource: string;
  let dist: string;

  const write = (root: string, rel: string, body = 'x'): void => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-dist-guard-'));
    docsSource = path.join(tmp, 'docs');
    dist = path.join(tmp, 'dist');
    write(docsSource, 'guides/ok.md', '---\nvisibility: public\n---\nok');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('passes a clean dist', async () => {
    write(dist, 'index.html', '<html></html>');
    write(dist, 'robots.txt');
    write(dist, 'sitemap.xml');
    write(dist, 'llms.txt');
    write(dist, 'site.webmanifest', '{}');
    write(dist, 'assets/index-abc.js');
    write(dist, 'assets/font.woff2');
    write(dist, 'favicon.svg');
    write(dist, 'guides/ok.md', '---\nvisibility: public\n---\nok');
    write(dist, 'docs-pro/index.md', '---\nvisibility: public\n---\npro');
    expect(await findServedTreeLeaks(dist, { kind: 'dist', docsSource })).toEqual([]);
  });

  it('fails on a stray text file at the root', async () => {
    write(dist, 'DOCS-PUBLISH-PLANE.txt');
    const problems = await findServedTreeLeaks(dist, { kind: 'dist', docsSource });
    expect(problems.some((p) => p.startsWith('DOCS-PUBLISH-PLANE.txt'))).toBe(true);
  });

  it('fails on markdown that is not a publicly served doc', async () => {
    write(dist, 'distribution/VERCEL-TEMPLATE-OWNER-PUBLISH.md', '---\nvisibility: public\n---\n');
    write(dist, 'guides/unknown.md', '---\nvisibility: public\n---\n');
    const problems = await findServedTreeLeaks(dist, { kind: 'dist', docsSource });
    expect(problems.length).toBe(2);
  });

  it('fails on hidden files, source maps and other file types', async () => {
    write(dist, '.env');
    write(dist, '.gitkeep');
    write(dist, 'assets/index.js.map');
    write(dist, 'notes.txt');
    write(dist, 'backup.sql');
    write(dist, 'key.pem');
    write(dist, 'sub/robots.txt');
    const problems = await findServedTreeLeaks(dist, { kind: 'dist', docsSource });
    expect(problems.length).toBe(7);
  });

  it('fails on docs-pro markdown without a visibility key', async () => {
    write(dist, 'docs-pro/index.md', 'no frontmatter');
    const problems = await findServedTreeLeaks(dist, { kind: 'dist', docsSource });
    expect(problems.length).toBe(1);
  });

  it('refuses any markdown outside docs-pro in the public/ source tree', async () => {
    const pub = path.join(tmp, 'public');
    write(pub, 'robots.txt');
    write(pub, 'docs-pro/index.md', '---\nvisibility: public\n---\n');
    write(pub, 'ADMIN_GUIDE.md', '---\nvisibility: public\n---\n');
    const problems = await findServedTreeLeaks(pub, { kind: 'public' });
    expect(problems).toEqual([
      'ADMIN_GUIDE.md: markdown under public/ must live in docs/ (publish plane)',
    ]);
  });
});

describe('docs dist guard: NEVER_SERVE basenames are case-insensitive', () => {
  const publicDoc = '---\nvisibility: public\n---\nbody';

  it('withholds lowercase and mixed-case NEVER_SERVE basenames', () => {
    expect(isPubliclyServed('secrets.md', publicDoc)).toBe(false);
    expect(isPubliclyServed('nested/Secrets.md', publicDoc)).toBe(false);
    expect(isPubliclyServed('deployment-runbook.md', publicDoc)).toBe(false);
    expect(isPubliclyServed('SECRETS.md', publicDoc)).toBe(false);
    expect(isPubliclyServed('guides/secrets-notes.md', publicDoc)).toBe(true);
  });
});
