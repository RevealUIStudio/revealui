import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { markdownTableCells } from '../claim-drift/numeric-claims.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../../../../');

function readRepo(rel: string): string {
  return readFileSync(join(repoRoot, rel), 'utf8');
}

const PROHIBITED_README_OFFERS = [
  'RevKit environment provisioning',
  'Fleet kit via RevForge',
  'RevealUI Fleet kit',
] as const;

// Preserve blank boundaries so excluding code cannot join separate table fragments.
function readmeProseLines(readme: string): string[] {
  let fence: { marker: '`' | '~'; width: number } | undefined;
  return readme.split('\n').map((raw) => {
    let offset = 0;
    let indent = 0;
    while (raw[offset] === ' ' || raw[offset] === '\t') {
      indent += raw[offset] === '\t' ? 4 - (indent % 4) : 1;
      offset += 1;
    }
    // Four-column indentation is code, including tabs at Markdown tab stops.
    if (indent >= 4) return '';
    const line = raw.slice(offset);
    const marker = line[0];
    let width = 0;
    if (marker === '`' || marker === '~') {
      while (line[width] === marker) width += 1;
    }
    if (fence) {
      if (marker === fence.marker && width >= fence.width && line.slice(width).trim() === '') {
        fence = undefined;
      }
      return '';
    }
    if (
      (marker === '`' || marker === '~') &&
      width >= 3 &&
      (marker === '~' || !line.slice(width).includes('`'))
    ) {
      fence = { marker, width };
      return '';
    }
    return line.trim();
  });
}

function expectReadmeMaxSummary(readme: string): void {
  const lines = readmeProseLines(readme);
  const tiersStart = lines.indexOf('## Tiers');
  expect(tiersStart, 'README Tiers section').toBeGreaterThanOrEqual(0);
  const following = lines.slice(tiersStart + 1);
  const nextSection = following.findIndex(
    (line) => line.startsWith('# ') || line.startsWith('## '),
  );
  const tiers = nextSection < 0 ? following : following.slice(0, nextSection);
  const tableStart = tiers.findIndex((line) => {
    const cells = markdownTableCells(line);
    return cells.length === 2 && cells[0] === 'Tier' && cells[1] === 'What you get';
  });
  expect(tableStart, 'README tier feature table').toBeGreaterThanOrEqual(0);
  const rows: string[][] = [];
  for (const line of tiers.slice(tableStart + 1)) {
    const cells = markdownTableCells(line);
    if (cells.length === 0) break;
    rows.push(cells);
  }
  expect(rows[0], 'README table delimiter').toHaveLength(2);
  expect(
    rows[0]?.every(
      (cell) => cell.includes('---') && [...cell].every((char) => char === '-' || char === ':'),
    ),
    'README table delimiter',
  ).toBe(true);
  expect(
    rows.filter((cells) => cells[0] === '**Max**'),
    'README Max feature row',
  ).toEqual([['**Max**', 'Unattended inference, higher limits']]);
  for (const offer of PROHIBITED_README_OFFERS) {
    expect(readme.includes(offer), offer).toBe(false);
  }
}

const MAX_SUMMARY_ROW = '|**Max**|Unattended inference, higher limits|';
const README_TIER_FIXTURE = [
  '## Tiers',
  '',
  '|Tier|What you get|',
  '|---|---|',
  MAX_SUMMARY_ROW,
].join('\n');

/**
 * Leftover public-copy pins a stranger or marketer can still copy.
 * WHAT_IS.md after #2727 is the SoT: Free = Local AI, Enterprise = inquire.
 * No regex (M2): exact leftover phrases only.
 */
const PUBLIC_COPY_SURFACES = [
  'docs/WHAT_IS.md',
  'docs/PRO.md',
  'docs/FLEET.md',
  'docs/ENTERPRISE.md',
  'docs/MARKETING_METRICS.md',
  'docs/blog/06-open-source-and-pro.md',
  'docs/blog/05-five-primitives.md',
  'docs/architecture/ai-stack.md',
  'docs/ROADMAP.md',
  'README.md',
  'AGENTS.md',
  'apps/marketing/app/content/site.ts',
  'apps/marketing/app/content/for-operators-managed.ts',
  'apps/marketing/app/components/for-operators-managed/Waitlist.tsx',
] as const;

describe('WHAT_IS leftover public-copy pins (#528 claim-drift)', () => {
  it('keeps Free as Local AI in the canonical What-is table', () => {
    const whatIs = readRepo('docs/WHAT_IS.md');
    expect(whatIs.includes('| Free | $0 | 1 | 3 | Local AI | 200 |')).toBe(true);
    expect(whatIs.includes('| Free | $0 | 1 | 3 | 1,000 |')).toBe(false);
  });

  it('does not leave Free 1,000 agent-task quota on public What-is / tier surfaces', () => {
    for (const rel of PUBLIC_COPY_SURFACES) {
      const text = readRepo(rel);
      expect(text.includes('| **Agent tasks/mo** | 1,000 |'), rel).toBe(false);
      expect(text.includes('| Free | 1,000 tasks |'), rel).toBe(false);
      expect(text.includes('| Free | $0 | 1 | 3 | 1,000 |'), rel).toBe(false);
    }
  });

  it('does not leave Enterprise $1,499/mo or Agency $8,499 as a public catalog pin', () => {
    for (const rel of PUBLIC_COPY_SURFACES) {
      const text = readRepo(rel);
      expect(text.includes('$1,499/mo'), rel).toBe(false);
      expect(text.includes('$1,499/month'), rel).toBe(false);
      expect(text.includes('$8,499'), rel).toBe(false);
    }
  });

  it('does not leave Cloud waitlist, Starter Kit checkout, or Fleet-as-SKU catalog copy', () => {
    for (const rel of PUBLIC_COPY_SURFACES) {
      const text = readRepo(rel);
      expect(text.includes('Join the waitlist'), rel).toBe(false);
      expect(text.includes('RevealUI Cloud waitlist'), rel).toBe(false);
      expect(text.includes('Cloud (waitlist)'), rel).toBe(false);
      expect(text.includes('starterKitCheckout'), rel).toBe(false);
      expect(text.includes('buy.stripe.com/dRmeVegcH'), rel).toBe(false);
      expect(text.includes('deployment-level commercial product'), rel).toBe(false);
    }
  });

  it('does not pin Free to a public 1,000 agent-task quota in contracts', () => {
    const pricing = readRepo('packages/contracts/src/pricing.ts');
    expect(pricing.includes('free: { sites: 1, users: 3, agentTasks: 1_000')).toBe(false);
    expect(pricing.includes('free: { sites: 1, users: 3, agentTasks: 0')).toBe(true);
  });

  it('does not sell RevKit or a Fleet kit on the public README tier summary', () => {
    expectReadmeMaxSummary(readRepo('README.md'));
  });

  it('keeps Max pricing on the canonical What-is pricing surface', () => {
    const maxPriceRow = readRepo('docs/WHAT_IS.md')
      .split('\n')
      .map(markdownTableCells)
      .find((cells) => cells[0] === 'Max');
    expect(maxPriceRow?.[1]).toBe('$99/mo · $799/yr');
  });

  it('accepts compact and whitespace-padded tier tables', () => {
    expectReadmeMaxSummary(README_TIER_FIXTURE);
    expectReadmeMaxSummary(README_TIER_FIXTURE.split('|').join('  |\t'));
  });

  it.each([
    ['missing Tiers section', README_TIER_FIXTURE.replace('## Tiers', '## Other')],
    ['missing Tiers table', README_TIER_FIXTURE.replace('|Tier|What you get|', '')],
    ['missing Max row', README_TIER_FIXTURE.replace(MAX_SUMMARY_ROW, '')],
    ['unrecognized Max name', README_TIER_FIXTURE.replace('**Max**', '**Unknown**')],
    ['unrecognized Max features', README_TIER_FIXTURE.replace('higher limits', 'a mystery offer')],
    ['duplicate Max row', `${README_TIER_FIXTURE}\n${MAX_SUMMARY_ROW}`],
    [
      'Max row outside Tiers',
      `${README_TIER_FIXTURE.replace(MAX_SUMMARY_ROW, '')}\n## Other\n\n${MAX_SUMMARY_ROW}`,
    ],
  ])('rejects a %s', (_name, readme) => {
    expect(() => expectReadmeMaxSummary(readme)).toThrow();
  });

  it.each(['```', '~~~'])('excludes %s fenced examples from tier recognition', (fence) => {
    const table = README_TIER_FIXTURE.split('\n').slice(2).join('\n');
    expect(() =>
      expectReadmeMaxSummary(['## Tiers', '', `${fence}md`, table, fence].join('\n')),
    ).toThrow('README tier feature table');
    expect(() => expectReadmeMaxSummary([fence, README_TIER_FIXTURE, fence].join('\n'))).toThrow(
      'README Tiers section',
    );
  });

  it.each(['```', '~~~'])('keeps a longer %s fence open past a short closer', (fence) => {
    expect(() =>
      expectReadmeMaxSummary([`${fence}${fence[0]}`, fence, README_TIER_FIXTURE].join('\n')),
    ).toThrow('README Tiers section');
  });

  it.each(['    ', '\t', ' \t'])('excludes code indented with %j', (indent) => {
    const indented = README_TIER_FIXTURE.split('\n').map((line) => `${indent}${line}`);
    expect(() => expectReadmeMaxSummary(indented.join('\n'))).toThrow('README Tiers section');
    expect(() => expectReadmeMaxSummary(['## Tiers', '', ...indented.slice(2)].join('\n'))).toThrow(
      'README tier feature table',
    );
  });

  it.each(['```', '~~~'])('recognizes the real table after a closed %s example', (fence) => {
    expectReadmeMaxSummary(
      [
        `  ${fence}md`,
        README_TIER_FIXTURE.replace('higher limits', 'example only'),
        `   ${fence}${fence[0]}`,
        '',
        README_TIER_FIXTURE,
      ].join('\n'),
    );
  });

  it.each(PROHIBITED_README_OFFERS)('rejects restored prohibited offer: %s', (offer) => {
    expect(() => expectReadmeMaxSummary(`${README_TIER_FIXTURE}\n\n${offer}`)).toThrow(offer);
  });

  it('does not sell RevKit environment provisioning on leftover Max copy after #2848', () => {
    const surfaces = [
      'docs/blog/01-why-we-built-revealui.md',
      'apps/marketing/app/content/claims-evidence/blog-body-claims.ts',
      'scripts/setup/stripe-catalog.ts',
      'packages/contracts/src/pricing.ts',
    ] as const;
    for (const rel of surfaces) {
      const text = readRepo(rel);
      expect(text.includes('RevKit environment provisioning'), rel).toBe(false);
      expect(text.includes('RevKit Environment Provisioning'), rel).toBe(false);
      expect(text.includes('unattended inference and RevKit'), rel).toBe(false);
    }
  });
});
