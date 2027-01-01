---
title: "RevealUI brand assets"
description: "Canonical SVG masters for the RevealUI identity (Cobalt v4 design language)."
visibility: internal
status: verified
audience: maintainer
---

# RevealUI brand assets

**Updated 2027-01-01: canonical Dec 5, 2026 Circuit-R.** As of Jan 1, 2027,
the accepted optically centered Dec 5, 2026 regen is the
canonical Circuit-R: light flesh, navy traces, ring vias, two amber vias, an
empty bowl counter, and the scythe tail. The v2 kit SVG locked below
(sha256 `a9403150...`) is rejected and must not be used again. The SVG masters
in this folder are true vector traces of the Dec 5 masters.

- Light variant (navy R, for light surfaces): `revealui-logo.svg`,
  `favicon.svg`, `revealui-mark.svg`, and the app public copies. sha256
  `446397e05bd568a3bbbb301028dd2541c52aafefc8189e4ca332af6ef7bc370e`.
- Dark variant (light R, for dark surfaces): `revealui-logo-dark.svg` and its
  app public copies. sha256
  `bfdd4f61d077671c2ccc4950a46e7477e9e04cd9d99e07ed3c8fe0a85ef71714`.
  `revealui-logo-dark.svg` is no longer a byte copy of `revealui-logo.svg`.
- Navy plate adapters use the dark variant: `icon-mark.svg` (sha256
  `f4a27c49e0c03d0f20181e00e2920bae0d4b00a62176adc0e662d527d242f1de`) and
  `icon-maskable.svg` (sha256
  `43d401131495767e86109b81bb98687a6551244aba5ff650a43402993449daa9`).
- Every file keeps `viewBox="0 0 512 512"`, width and height 512, and
  `overflow="hidden"`. The letter keeps the previous footprint on each tile
  and uses the Dec 5 optical placement (x is the 50/50 blend of box center
  and alpha centroid, y lifted 2 percent).
- `gen-brand-assets.cjs` no longer copies `revealui-logo.svg` over
  `revealui-logo-dark.svg`. It checks both masters for the canonical marker
  and refuses the rejected v2 markers.
- Revision 2: the traced masters are optimized (potrace opttolerance 1,
  1 decimal coordinates, svgo preset-default, silhouette path shared with its
  clip path through an internal `<use>`). Same placement, no visible change.
- `RevealUIMark` in `brand-mark.tsx` positions both variants absolutely inside one square wrapper.
  The Circuit-R rules at the end of `packages/tokens/src/tokens.css` show the
  navy R on light themes and the light R on dark themes, following the same
  precedence as the color tokens (dark-first default, system light preference,
  explicit or nested `data-theme`). This covers the admin logo and icon, the
  marketing NavBar wordmark, and BuiltWithRevealUI.
- The default midnight auth brand panel uses `revealui-logo-dark.svg`.
- Not changed here: `revealui-mark-mono.svg`, `wordmark-light.svg`, and
  `wordmark-dark.svg` still carry the older v2 letterform outline.

The older lock notes below describe the rejected v2 kit and are kept for
history only.


One Circuit-R family. Every colour derives from the OKLCH design tokens in
[`packages/tokens/src/tokens.css`](../../../../tokens/src/tokens.css), re-exported as
`@revealui/presentation/tokens.css`.

**Locked 2026-08-26** — this scythe Circuit-R is the only RevealUI letter.
Variants are that same letterform. There is no second R, no white plate, and
no inverted frost-fill twin. Never steepen the leg.

**Locked 2026-09-26** — the official mark is the kit Circuit-R master,
true alpha, transform `translate(256,256) scale(1.06) translate(-310,-320)`.
`revealui-logo.svg` and `revealui-logo-dark.svg` are the same bytes
(sha256 `a94031503236900c7711cc3c9b766e584fc1079ff820a05a969e8cc1d7acfa33`).
Do not invent a dark letterform. Do not CSS-invert the multi-color mark.
Do not bake a `#060d1a` plate into either file. Navy plate is adapter-only
(`icon-mark.svg`, `icon-maskable.svg`, apple-touch as an iOS adapter, and
maskable PWA rasters). Purpose `any` icons are the transparent master.

**Locked 2026-08-31** — optical-center **placement** of that same v2 curved-leg
Circuit-R. The kit group is `translate(256,256) scale(1.06) translate(-310,-320)`.
Do not stem-shift off that lock. Do not put the stem on 256 if it crops the
scythe tip. The stem, bowl, curved scythe-leg, frost traces, amber vias,
and clipPaths `cs` / `cb` / `cl` are the v2 drawing.

**Locked 2026-08-31 12:42 AM ET** — dark is not a frost invert and not a
second letter. Fills stay `#0a2c5a` / `#002247` / `#0e3468`, frost traces
`#9fc9ff`, amber `#f0b519`, empty-bowl mask `#cm`. A frost-body invert is
banned as identity. Do not add chrome or extra circuit noise. The earlier
Surface 0 plate on `revealui-logo-dark.svg` is retired; that file is the
transparent kit master.

**Locked 2026-08-31 (bowl counter)** — the eye of the R is a true hole. Inner
path `M238,192 C300,190 345,196 360,222 C368,242 366,260 352,278 C334,300
290,300 238,300 Z` is punched with a `userSpaceOnUse` mask (white letter,
black hole) on the letter group. Do not rely on `clip-rule="evenodd"` alone.
No traces, pale fill, or horizontal lines in the counter.

## Tokens (sRGB)

| Role | Hex | OKLCH |
|------|-----|-------|
| Brand · Cobalt (light / strong) | `#003d94` | `oklch(0.36 0.190 240)` |
| Brand · Cobalt (dark / lifted)  | `#0083c9` | `oklch(0.58 0.150 240)` |
| Accent · Solar Amber            | `#eeb300` | `oklch(0.80 0.165 85)` |
| Surface 0 (dark page)           | `#060d1a` | `oklch(0.16 0.030 260)` |
| Paper (light page)              | `#f8fafd` | `oklch(0.985 0.005 250)` |

Circuit-R letter fills: stem `#0a2c5a`, bowl `#002247`, leg `#0e3468`.
Frost traces `#9fc9ff`. Amber vias `#f0b519`. Via cores `#dfeeff`. There is
no second colorway and no frost-body invert (`#164687` / `#1e57a8` /
`#e8f1ff` are banned). Surface 0 `#060d1a` is the adapter plate only.

## Masters (one transparent letter)

- `revealui-logo.svg` — kit Circuit-R, true alpha. Frost traces, amber vias.
  No plate, no checker, no white tile. 512×512, locked
  `translate(256,256) scale(1.06) translate(-310,-320)`.
- `revealui-logo-dark.svg` — the same file bytes as `revealui-logo.svg`.
  Kept so existing `/revealui-logo-dark.svg` paths keep working. Not a
  remade R, not a pale frost invert, and not a `#060d1a` plate.

Public chrome (marketing nav, docs headers) renders the circuit masters at a
**locked 48×48 CSS box** — light `revealui-logo.svg`, dark
`revealui-logo-dark.svg` — with overflow clipped so the `scale(1.06)` group
cannot paint a scrollbar. 48px is the size-floor minimum, not a hero size.
Do not restore 96px in the header. Admin auth (when no tenant logo is set)
is a brand panel at 112/160, not nav chrome.

Never redraw the letter. Never steepen the leg. Never put a white plate
behind the mark. Never swap in apple-touch or favicon rasters for the header.

## Variants (same letterform only)

Derived from the master. Do not invent a second R.

- `revealui-mark.svg` / `favicon.svg`: the same kit master bytes as
  `revealui-logo.svg` (sha256
  `a94031503236900c7711cc3c9b766e584fc1079ff820a05a969e8cc1d7acfa33`).
  No plate, no `<rect>`, no `#060d1a`. `favicon.svg` is the deployment alias.
- `icon-mark.svg` — the same Circuit-R on a `#060d1a` rounded plate (`rx=112`),
  inset at `scale(0.742)` (70% of the overshooting 1.06 master) so a circular
  crop does not clip the stem or the leg tip. Source for GitHub, apple-touch,
  and PWA `any` rasters. Never put this mark on white.
- `icon-maskable.svg` — the same navy plate at `rx=0` for full-bleed PWA
  masking. The letter stays inside the maskable spec's central 80% safe zone.
- `revealui-mark-mono.svg` — the same 3 paths, `currentColor`, no stroke. In
  app code prefer `RevealUIMark` from `@revealui/presentation`.
- `wordmark-light.svg` / `wordmark-dark.svg` — this R plus outlined "RevealUI"
  type (Inter Tight 800). No live `<text>`. In app UI prefer
  `RevealUIWordmark`, which renders live HTML text.

A dark page uses `revealui-logo-dark.svg` — the same transparent kit master,
with the page surface behind it — or the navy-plate icon-mark adapter. A
frost invert is a different identity and is banned. The navy plate is not
the official mark.

## Size floor

| Render size | Use |
|---|---|
| 16 / 32 | `favicon.svg` / `revealui-mark.svg`, the same transparent kit master. `favicon.ico` is the transparent fallback. No plate. |
| ≥48     | Circuit master: `revealui-logo.svg` and `revealui-logo-dark.svg` (same transparent kit bytes). The `#060d1a` icon-mark tile is an adapter, not the official mark. |

`favicon.svg` and `revealui-mark.svg` are the kit master, including at 16/32. Do not ship a second flat letterform. `favicon.ico` stays transparent. No plate.

## Stroke weights

Optical, not drift — each file is tuned for its own render band:

| File | `stroke-width` |
|---|---|
| `revealui-mark.svg` / `favicon.svg` | same strokes as the kit master |
| `wordmark-*.svg` | `2.4` |
| `revealui-logo.svg` / `revealui-logo-dark.svg` and navy-plate variants | `1.3` / `1.6` / `2` per trace class |

Do not normalise these to a single value.

## Known drift

- No service worker, so Chrome's "Install app" prompt does not fire on any
  app — installability criteria require a fetch-handling worker. Home-screen
  icons, `theme_color`, and chromeless launch on manual add-to-home all work
  today. Adding a worker is a separate, much larger job; don't bolt one on
  without an offline/caching strategy, or it will serve stale builds.

## Per-app deployables

`gen-brand-assets.cjs` writes the SVG copies and the generated rasters.
`revealui-logo-dark.svg`, `favicon.svg`, and `revealui-mark.svg` are byte
copies of the transparent kit master. Navy-plate SVGs (`icon-mark.svg`,
`icon-maskable.svg`) stay locked adapters. Docs maskable rasters come from
`icon-maskable.svg` (`scale(0.742)` on Surface 0, inside the 80 percent safe
zone). Docs purpose `any` PNGs are the transparent master. Marketing and
admin `icon-192.png`, `icon-512.png`, `icon-maskable-192.png`, and
`icon-maskable-512.png` are the official kit PNGs. The script must not
overwrite those four files. Do not author a frost invert, and do not put
that plate back on the official mark.

| App | Serves |
|---|---|
| marketing | `revealui-logo.svg`, `revealui-logo-dark.svg`, `favicon.svg`, `icon-mark.svg`, `favicon.png` (64), `favicon.ico`, `apple-touch-icon.png` (iOS adapter), official kit `icon-192/512.png` (any) and `icon-maskable-192/512.png` (maskable) |
| docs | `revealui-logo.svg`, `revealui-logo-dark.svg`, `favicon.svg`, `favicon.png` (32), `favicon.ico`, `apple-touch-icon.png` (iOS adapter), `icon-192/512.png` (transparent any), `icon-maskable-192/512.png` |
| admin | same SVG and favicon set as docs, plus the same official kit any and maskable PNGs as marketing |

The SVG sync is load-bearing: marketing and docs chrome read
`/revealui-logo.svg` from the app-local copy, and favicon/PWA copies read the
app-local files, not the masters. **Do not reintroduce hand-copying.**

## PWA manifests

| App | File | `display` | Why |
|---|---|---|---|
| marketing | `public/site.webmanifest` | `browser` | Public site. Gives home-screen icons and address-bar tint without offering to install a brochure. |
| docs | `public/site.webmanifest` | `standalone` | Reasonable to keep open as an app window. |
| admin | `src/app/manifest.ts` | `standalone` | Operator console. |

Admin's is a **Next dynamic route, not a static file** — the app is
white-labelled via `REVEALUI_BRAND_NAME` / `REVEALUI_TENANT_NAME`, and a
static manifest would pin every tenant kit's home-screen label to
"RevealUI admin". It derives `name` exactly as
`(frontend)/layout.tsx`'s `generateMetadata` does; keep the two in step.
Next injects `<link rel="manifest">` itself, so admin's layout needs no
icon wiring. The Vite apps declare theirs in `index.html` alongside a
`<meta name="theme-color" content="#060d1a">`.

All three list separate icon entries: `icon-192.png` and `icon-512.png`
(`any`, transparent), `icon-maskable-192.png` and `icon-maskable-512.png`
(`maskable`, opaque navy plate), plus `favicon.svg` (`sizes` `any`,
`image/svg+xml`, `purpose` `any`). Marketing and admin any and maskable
PNGs are the official kit files. Never one entry with purpose `any maskable`.

## Regenerating

Generated rasters and the `.ico` come from the kit master (transparent, no
plate) and the locked navy-plate adapters (`icon-mark.svg`,
`icon-maskable.svg`) via
[`scripts/gen-brand-assets.cjs`](../../../../../scripts/gen-brand-assets.cjs) at
the repo root, using `sharp` (resolved from `apps/admin`'s dependency, no new
package added). The script leaves marketing and admin
`icon-192.png`, `icon-512.png`, `icon-maskable-192.png`, and
`icon-maskable-512.png` untouched. Edit the master, then run:

```bash
node scripts/gen-brand-assets.cjs
```

Expected output, four lines:

```
brand: favicon.svg and revealui-mark.svg (kit master bytes), revealui-logo-dark.svg (same bytes), favicon.ico (transparent, no plate), favicon-32.png, apple-touch-icon.png (iOS adapter, 180), icon-192/512.png (transparent any), icon-maskable-192/512.png
marketing: favicon.svg, icon-mark.svg, revealui-logo.svg, revealui-logo-dark.svg, favicon.png (64), favicon.ico (transparent, no plate), apple-touch-icon.png (iOS adapter, 180), icon-192/512.png and icon-maskable-192/512.png left as official kit PNGs
docs: favicon.svg, revealui-logo.svg, revealui-logo-dark.svg, favicon.png (32), favicon.ico (transparent, no plate), apple-touch-icon.png (iOS adapter, 180), icon-192/512.png (transparent any), icon-maskable-192/512.png
admin: favicon.svg, revealui-logo.svg, revealui-logo-dark.svg, favicon.png (32), favicon.ico (transparent, no plate), apple-touch-icon.png (iOS adapter, 180), icon-192/512.png and icon-maskable-192/512.png left as official kit PNGs
```

That is the whole pipeline. There is no follow-up copy step for the official kit PNGs.

The master is authored in the RevealUI Design System project and lands here
via its `repo-drop/` folder. Type outlining uses `@shuding/opentype.js`
against Inter Tight 800; the outlining step lives in the design-system
project, not this repo.
