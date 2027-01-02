import { describe, expect, it } from 'vitest';
import { sanitizeErrorTrace } from '../sanitize-error-trace.js';

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const STRIPE_ID_RE = /\b(?:cus|sub|pi|in|ch|cs|evt)_/;

describe('sanitizeErrorTrace', () => {
  it('redacts email addresses and Stripe object IDs from error traces', () => {
    const raw = [
      'Failed webhook evt_TESTFIXTURE123 for buyer@example.invalid',
      'customer=cus_TESTFIXTURE subscription=sub_TESTFIXTURE',
      'payment_intent=pi_TESTFIXTURE invoice=in_TESTFIXTURE',
      'charge=ch_TESTFIXTURE session=cs_TESTFIXTURE',
    ].join(' ');

    const cleaned = sanitizeErrorTrace(raw);
    expect(cleaned).not.toMatch(EMAIL_RE);
    expect(cleaned).not.toMatch(STRIPE_ID_RE);
    expect(cleaned).toContain('[REDACTED_EMAIL]');
    expect(cleaned).toContain('[REDACTED_STRIPE_ID]');
  });

  it('preserves non-sensitive diagnostic text unchanged', () => {
    const msg = 'ERR_ORPHANED_STRIPE_CUSTOMER: manual reconciliation required via Stripe Dashboard';
    expect(sanitizeErrorTrace(msg)).toBe(msg);
  });
});

const E = '[REDACTED_EMAIL]';
const S = '[REDACTED_STRIPE_ID]';
const BS = String.fromCharCode(92);

function fill(unit: string, length: number): string {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
}

describe('sanitizeErrorTrace extended coverage', () => {
  it.each([
    '@',
    '%40',
    '%2540',
    '%252540',
    '&#64;',
    '&#064;',
    '&#x40;',
    '&#X040;',
    '&commat;',
    '&amp;#64;',
    `${BS}u0040`,
    `${BS}u{40}`,
    `${BS}x40`,
    '\uff20',
    '\ufe6b',
  ])('redacts an email with separator %j', (separator) => {
    expect(sanitizeErrorTrace(`before <buyer${separator}example.invalid> after`)).toBe(
      `before <${E}> after`,
    );
  });

  it.each([
    '"john doe"@example.invalid',
    `"john ${BS}"doe"@example.invalid`,
    '"john@doe.invalid smith"@example.invalid',
    'buyer@ex\u00e4mple.invalid',
    '\u00fcser@example.invalid',
    'buyer@example.\u0440\u0444',
    'buyer@example\u3002invalid',
    'buyer@example.xn--p1ai',
    'buyer@[192.0.2.1]',
    'buyer@[IPv6:2001:db8::1]',
    'buyer@example%2Einvalid',
    '%62uyer@example.invalid',
    '\u{1d400}user@example.invalid',
  ])('redacts the complete email %j', (email) => {
    expect(sanitizeErrorTrace(`failed: ${email} end`)).toBe(`failed: ${E} end`);
  });

  it('decodes uppercase hexadecimal digits', () => {
    expect(sanitizeErrorTrace('buyer%4F%4f@example.invalid')).toBe(E);
    expect(sanitizeErrorTrace(['buyer', BS, 'u0061@example', BS, 'u002Einvalid'].join(''))).toBe(E);
  });

  it.each([
    'acct',
    'ba',
    'card',
    'ch',
    'cn',
    'cs',
    'cus',
    'dp',
    'du',
    'evt',
    'ii',
    'in',
    'pi',
    'pk',
    'plan',
    'pm',
    'po',
    'price',
    'prod',
    'py',
    're',
    'rk',
    'seti',
    'si',
    'sk',
    'src',
    'sub',
    'tok',
    'tr',
    'txn',
    'we',
    'whsec',
  ])('redacts Stripe prefix %s in every letter case and mode', (prefix) => {
    for (const p of [
      prefix,
      prefix.toUpperCase(),
      prefix.charAt(0).toUpperCase() + prefix.slice(1),
    ]) {
      for (const mode of ['', 'live_', 'test_', 'LIVE_', 'TEST_']) {
        expect(sanitizeErrorTrace(`id=${p}_${mode}TESTFIXTURE123;`)).toBe(`id=${S};`);
      }
    }
  });

  it('redacts encoded Stripe identifiers and identifiers with underscore segments', () => {
    expect(sanitizeErrorTrace('CUS%5FTESTFIXTURE123')).toBe(S);
    expect(sanitizeErrorTrace('pm&#95;TESTFIXTURE123')).toBe(S);
    expect(sanitizeErrorTrace(`line${BS}ncus_TESTFIXTURE123`)).toBe(`line${BS}n${S}`);
    expect(sanitizeErrorTrace('pi_TESTFIXTURE_secret_TESTFIXTURE')).toBe(S);
  });

  it('preserves surrounding text, JSON delimiters, and original redaction coverage', () => {
    const json = JSON.stringify({
      email: 'buyer@example.invalid',
      quoted: '"john doe"@example.invalid',
      id: 'cus_TESTFIXTURE123',
    });
    expect(sanitizeErrorTrace(json)).toBe(JSON.stringify({ email: E, quoted: E, id: S }));
    expect(sanitizeErrorTrace('buyer%40@example.invalid')).toBe(E);
    expect(sanitizeErrorTrace('&#65;cus_TESTFIXTURE123')).toBe(`&#65;${S}`);
    expect(sanitizeErrorTrace('url?email=buyer%40example.invalid&next=%2Fhome')).toBe(
      `url?email=${E}&next=%2Fhome`,
    );

    for (const text of [
      '',
      'ERR_ORPHANED_STRIPE_CUSTOMER: manual reconciliation required',
      'plain diagnostic message; 100% complete; %ZZ; &#invalid;',
      '@example.invalid',
      'buyer@localhost',
      'cus_ pm_ re_',
      'Error\n    at handler (/app/server.js:10:5)',
    ]) {
      expect(sanitizeErrorTrace(text)).toBe(text);
    }
  });

  it('handles multiple values and is idempotent', () => {
    const input =
      'a@example.invalid, b%40example.invalid; CUS_TESTFIXTURE123 PM_test_TESTFIXTURE456.';
    const output = sanitizeErrorTrace(input);
    expect(output).toBe(`${E}, ${E}; ${S} ${S}.`);
    expect(sanitizeErrorTrace(output)).toBe(output);
  });
});

describe('sanitizeErrorTrace linear-time adversarial input', () => {
  const MB = 1024 * 1024;
  const cases: Array<[string, (n: number) => string]> = [
    ['no at sign', (n) => 'a'.repeat(n)],
    ['repeated cus_', (n) => fill('cus_', n)],
    ['repeated uppercase CUS_', (n) => fill('CUS_', n)],
    ['repeated at signs', (n) => '@'.repeat(n)],
    ['repeated incomplete emails', (n) => fill('a@', n)],
    ['domain without a valid suffix', (n) => `a@${fill('b.', n - 3)}1`],
    ['repeated malformed percent encoding', (n) => '%'.repeat(n)],
    ['repeated encoded separators', (n) => fill('a%40', n)],
    ['long HTML numeric entity', (n) => `&#${'0'.repeat(n - 2)}`],
    ['repeated backslashes', (n) => BS.repeat(n)],
    ['repeated failed quoted addresses', (n) => fill('"john doe"@!', n)],
    ['unterminated quoted addresses', (n) => fill(`"${BS}"a@`, n)],
    ['repeated IP literals', (n) => fill('a@[192.0.2.1', n)],
    ['Unicode combining marks', (n) => `a@\u00e9${'\u0301'.repeat(n - 3)}`],
  ];

  it.each(cases)('processes 1 MiB of %s within the time limit', (name, make) => {
    const input = make(MB);
    const started = performance.now();
    const output = sanitizeErrorTrace(input);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(5000);
    const expected = name === 'repeated cus_' || name === 'repeated uppercase CUS_' ? S : input;
    // Compare booleans so a failure does not print a 1 MiB diff.
    expect(output === expected).toBe(true);
  });

  it('redacts sensitive values at both ends of a 1 MiB input', () => {
    const middle = 'a'.repeat(MB);
    expect(sanitizeErrorTrace(`buyer%40example.invalid ${middle} PM_live_TESTFIXTURE123`)).toBe(
      `${E} ${middle} ${S}`,
    );
  });
});

describe('sanitizeErrorTrace long input without an at sign', () => {
  it.each([
    ['80,000 characters', 80_000, 1_000],
    ['1 MiB', 1024 * 1024, 2_000],
  ])('processes %s quickly and preserves the text', (_label, size, limitMs) => {
    const input = 'a'.repeat(size);
    expect(input.includes('@')).toBe(false);
    sanitizeErrorTrace('warmup');

    // Measure the best of a few runs to reduce the effect of shared CI load.
    // The CI limits are looser than the local targets (100 ms and 200 ms).
    let best = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 3; attempt++) {
      const started = performance.now();
      const output = sanitizeErrorTrace(input);
      best = Math.min(best, performance.now() - started);
      expect(output === input).toBe(true);
      if (best < limitMs) break;
    }
    expect(best).toBeLessThan(limitMs);
  });
});
