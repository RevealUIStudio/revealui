/**
 * OG image generation endpoint.
 *
 * Renders a 1200×630 PNG with a title + description via satori (JSX → SVG)
 * and @resvg/resvg-wasm (SVG → PNG). Two STATIC Inter Tight instances (weights
 * 400 + 700) are read at runtime via readFileSync (same pattern as resvg WASM)
 * so tsx watch and the built bundle share one path (GAP-401). satori cannot
 * parse variable-font fvar tables, so we ship single-weight static instances.
 * Regenerate via apps/server/scripts/regen-og-fonts.sh. Build copies fonts to
 * dist/assets/fonts (copy-og-fonts); vercel.json includeFiles ships them.
 * Fonts load lazily on first /api/og hit so a missing file never takes down
 * /health (2026-07-21 post-#2027 production outage class).
 *
 * Used by marketing + (future) blog post OG meta tags:
 *   <meta property="og:image"
 *         content="https://api.revealui.com/api/og?title=…&description=…">
 *
 * The endpoint is intentionally generic — no per-app branding gates here.
 * Customise via query params (title, description) and add new params + a
 * matching style branch when a consumer needs more visual variation.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { Hono } from 'hono';
import satori from 'satori';

// One-time WASM init for resvg. The same serverless instance reuses the
// initialised module across requests; the shared promise makes concurrent
// first-requests safe.
//
// The WASM bytes are read at runtime (not imported as an ES module) and
// compiled via `WebAssembly.compile`. The earlier approach of `import resvgWasm
// from '...wasm'` (inlined via tsup's binary loader) works in Vercel Edge /
// Cloudflare Workers because WASM imports are first-class there — but crashes
// in Node, where the experimental WASM ESM loader tries to resolve the
// wasm-bindgen `wbg` glue from the .wasm's import section and fails (no `wbg`
// npm package; it's expected to be the companion `index_bg.js` glue, which is
// unreachable when the .wasm is imported directly). Reading the bytes manually
// bypasses that path; `initWasm` supplies the `wbg` bindings internally.
//
// Resolution order: prefer the copy emitted next to the built bundle by the
// `copy-resvg-wasm` build step (dist/index_bg.wasm). That colocated file is the
// one shipped on Vercel — its `@vercel/nft` tracer can't follow a dynamic
// `import.meta.resolve` into node_modules, which left `/api/og` throwing ENOENT
// in production; `vercel.json` `includeFiles` ships the colocated copy into the
// function. In dev (tsx, running from src/) the colocated file does not exist,
// so fall back to the node_modules copy. `import.meta.resolve` is sync in
// Node 20.6+ (engines requires >=26.15.1).
function readResvgWasm() {
  // Prefer the copy emitted next to the built bundle by copy-resvg-wasm
  // (dist/index_bg.wasm). Fall back to the node_modules copy in dev (tsx from
  // src/). Read with try/catch rather than an existsSync probe to avoid a
  // check-then-read race.
  const colocated = join(dirname(fileURLToPath(import.meta.url)), 'index_bg.wasm');
  try {
    return readFileSync(colocated);
  } catch {
    const fromModules = fileURLToPath(import.meta.resolve('@resvg/resvg-wasm/index_bg.wasm'));
    return readFileSync(fromModules);
  }
}

/**
 * Read a static Inter Tight face for satori.
 *
 * Fonts are NOT imported as ES modules: `tsx watch` throws
 * ERR_UNKNOWN_FILE_EXTENSION on bare `.ttf` imports (GAP-401). Runtime
 * readFileSync matches the WASM pattern.
 *
 * CRITICAL: do not call this at module top level. A throw during import of
 * og.ts (pulled in by `import ogRoute from './routes/og.js'` in index.ts)
 * aborts the entire serverless handler, including `/health` — that is the
 * 2026-07-21 production FUNCTION_INVOCATION_FAILED class after #2023.
 * Load fonts lazily on the first `/api/og` request only.
 *
 * Resolution order (covers tsup chunk cwd, Vercel includeFiles layout, tsx):
 * 1. next to this module (`dist/assets/fonts` when bundled into dist/*)
 * 2. one level up (`src/assets/fonts` when this file is at `src/routes/og.ts`)
 * 3. process.cwd()/dist/assets/fonts and process.cwd()/assets/fonts
 * 4. process.cwd()/src/assets/fonts (tsx from monorepo apps/server)
 */
export function readOgFont(filename: string): Buffer {
  const here = dirname(fileURLToPath(import.meta.url));
  const cwd = process.cwd();
  const candidates = [
    join(here, 'assets', 'fonts', filename),
    join(here, '..', 'assets', 'fonts', filename),
    join(cwd, 'dist', 'assets', 'fonts', filename),
    join(cwd, 'assets', 'fonts', filename),
    join(cwd, 'src', 'assets', 'fonts', filename),
  ];
  for (const path of candidates) {
    try {
      return readFileSync(path);
    } catch {
      // try next
    }
  }
  throw new Error(
    `OG font not found: ${filename} (ran copy-og-fonts? expected under src/assets/fonts or dist/assets/fonts)`,
  );
}

interface OgFonts {
  regular: Buffer;
  bold: Buffer;
}

let ogFontsCache: OgFonts | null = null;

/** Lazy singleton — safe for cold starts; never runs at import time. */
export function loadOgFonts(): OgFonts {
  if (!ogFontsCache) {
    ogFontsCache = {
      regular: readOgFont('InterTight-Regular.ttf'),
      bold: readOgFont('InterTight-Bold.ttf'),
    };
  }
  return ogFontsCache;
}

/** Test-only: drop the singleton so path-resolution tests can re-run. */
export function resetOgFontsCacheForTests(): void {
  ogFontsCache = null;
}

let wasmInitPromise: Promise<void> | null = null;
function ensureWasm(): Promise<void> {
  if (!wasmInitPromise) {
    wasmInitPromise = initWasm(WebAssembly.compile(readResvgWasm()));
  }
  return wasmInitPromise;
}

const WIDTH = 1200;
const HEIGHT = 630;
const DEFAULT_TITLE = 'RevealUI';
const DEFAULT_DESCRIPTION = 'Build a business your agents can run.';
const MAX_TITLE_LENGTH = 100;
const MAX_DESCRIPTION_LENGTH = 220;

function clamp(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

interface SatoriNode {
  type: string;
  props: {
    style?: Record<string, string | number>;
    children?: SatoriNode | SatoriNode[] | string;
  };
}

function buildNode(title: string, description: string): SatoriNode {
  return {
    type: 'div',
    props: {
      style: {
        height: '100%',
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        backgroundColor: '#060d1a',
        backgroundImage: 'linear-gradient(135deg, #06245e 0%, #060d1a 62%)',
        padding: '72px',
        fontFamily: 'Inter Tight',
      },
      children: [
        // Brand wordmark, top-left: "Reveal" paper white + "UI" cobalt
        {
          type: 'div',
          props: {
            style: { display: 'flex', fontSize: 40, fontWeight: 700, letterSpacing: '-0.01em' },
            children: [
              { type: 'span', props: { style: { color: '#f8fafd' }, children: 'Reveal' } },
              { type: 'span', props: { style: { color: '#0083c9' }, children: 'UI' } },
            ],
          },
        },
        // Title + Solar Amber accent rule + description
        {
          type: 'div',
          props: {
            style: { display: 'flex', flexDirection: 'column' },
            children: [
              {
                type: 'div',
                props: {
                  style: {
                    display: 'flex',
                    width: '96px',
                    height: '6px',
                    backgroundColor: '#eeb300',
                    borderRadius: '3px',
                    marginBottom: '28px',
                  },
                  children: '',
                },
              },
              {
                type: 'div',
                props: {
                  style: {
                    fontSize: 68,
                    fontWeight: 700,
                    color: '#f8fafd',
                    letterSpacing: '-0.02em',
                    lineHeight: 1.05,
                    maxWidth: '1000px',
                  },
                  children: title,
                },
              },
              {
                type: 'div',
                props: {
                  style: {
                    fontSize: 30,
                    color: '#93a3bd',
                    marginTop: '24px',
                    maxWidth: '880px',
                    lineHeight: 1.35,
                  },
                  children: description,
                },
              },
            ],
          },
        },
        // Footer
        {
          type: 'div',
          props: {
            style: { display: 'flex', fontSize: 24, color: '#5b93d6' },
            children: 'revealui.com',
          },
        },
      ],
    },
  };
}

const app = new Hono();

app.get('/', async (c) => {
  await ensureWasm();

  const title = clamp(c.req.query('title') ?? DEFAULT_TITLE, MAX_TITLE_LENGTH);
  const description = clamp(
    c.req.query('description') ?? DEFAULT_DESCRIPTION,
    MAX_DESCRIPTION_LENGTH,
  );

  const node = buildNode(title, description);
  const fonts = loadOgFonts();

  // satori's signature is typed against React's ReactNode. We construct a
  // ReactNode-compatible object tree manually to avoid a runtime React dep
  // in apps/server.
  const svg = await satori(node as unknown as Parameters<typeof satori>[0], {
    width: WIDTH,
    height: HEIGHT,
    fonts: [
      { name: 'Inter Tight', data: fonts.regular, weight: 400, style: 'normal' },
      { name: 'Inter Tight', data: fonts.bold, weight: 700, style: 'normal' },
    ],
  });

  // Resvg returns a Uint8Array<ArrayBufferLike>; wrap in Buffer so the
  // Response constructor accepts it without a type assertion.
  const png = Buffer.from(new Resvg(svg).render().asPng());

  return new Response(png, {
    status: 200,
    headers: {
      'Content-Type': 'image/png',
      // 24h browser cache + 24h CDN cache. OG images are referenced from
      // social-media crawlers and rarely change for a given title/description
      // combination, so aggressive caching is fine.
      'Cache-Control': 'public, max-age=86400, s-maxage=86400, immutable',
    },
  });
});

export default app;
