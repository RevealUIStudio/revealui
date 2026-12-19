import {
  CRM_ACTIVITY_KINDS as DB_CRM_ACTIVITY_KINDS,
  CRM_DEAL_STAGES as DB_CRM_DEAL_STAGES,
} from '@revealui/db/schema';
import { describe, expect, it } from 'vitest';
import {
  CRM_ACTIVITY_KINDS,
  CRM_CLIENT_ACTIVITY_KINDS,
  CRM_DEAL_STAGES,
  CRM_LIMITS,
  CRM_OPEN_DEAL_STAGES,
  CrmActivityCreateSchema,
  CrmActivityInsertSchema,
  CrmActivityKindSchema,
  CrmAttributionSchema,
  CrmContactInsertSchema,
  CrmContactUpdateSchema,
  CrmDealInsertSchema,
  CrmDealStageMoveSchema,
  CrmDealStageSchema,
  CrmDealUpdateSchema,
  CrmOrganizationInsertSchema,
  CrmOrganizationUpdateSchema,
  hasSafeScheme,
  isPlainHost,
  isPlainRef,
  isSafeSourceRef,
  isSingleLine,
  isSingleSlashPath,
  isTextBlock,
} from '../../entities/crm.js';

const DEAL_ID = '00000000-0000-4000-8000-000000000001';

describe('crm stage and activity enums', () => {
  it('accepts every pipeline stage and rejects others', () => {
    for (const stage of CRM_DEAL_STAGES) {
      expect(CrmDealStageSchema.safeParse(stage).success).toBe(true);
    }
    expect(CrmDealStageSchema.safeParse('won').success).toBe(false);
    expect(CrmDealStageSchema.safeParse('Lead').success).toBe(false);
  });

  it('accepts every activity kind and rejects others', () => {
    for (const kind of CRM_ACTIVITY_KINDS) {
      expect(CrmActivityKindSchema.safeParse(kind).success).toBe(true);
    }
    expect(CrmActivityKindSchema.safeParse('email_sent').success).toBe(false);
  });

  it('stays in lockstep with the database CHECK vocabularies', () => {
    expect([...CRM_DEAL_STAGES]).toEqual([...DB_CRM_DEAL_STAGES]);
    expect([...CRM_ACTIVITY_KINDS]).toEqual([...DB_CRM_ACTIVITY_KINDS]);
  });
});

describe('CrmAttributionSchema', () => {
  it('accepts the allowlisted short fields', () => {
    const parsed = CrmAttributionSchema.parse({
      utmSource: 'newsletter',
      utmMedium: 'email',
      utmCampaign: 'winter-demo',
      referrerHost: 'Search.Example.invalid',
      landingPath: '/pricing',
    });
    expect(parsed.referrerHost).toBe('search.example.invalid');
  });

  it('rejects unknown keys such as an IP address or user agent', () => {
    expect(CrmAttributionSchema.safeParse({ ipAddress: '192.0.2.1' }).success).toBe(false);
    expect(CrmAttributionSchema.safeParse({ userAgent: 'Demo Browser' }).success).toBe(false);
    expect(
      CrmAttributionSchema.safeParse({ referrer: 'https://example.invalid/a?b=c' }).success,
    ).toBe(false);
  });

  it('rejects a full URL in referrerHost and a query string in landingPath', () => {
    expect(
      CrmAttributionSchema.safeParse({ referrerHost: 'https://example.invalid/path' }).success,
    ).toBe(false);
    expect(CrmAttributionSchema.safeParse({ landingPath: '/pricing?utm_source=x' }).success).toBe(
      false,
    );
    expect(CrmAttributionSchema.safeParse({ landingPath: 'pricing' }).success).toBe(false);
  });

  it('caps each value length', () => {
    const long = 'a'.repeat(CRM_LIMITS.MAX_ATTRIBUTION_VALUE_LENGTH + 1);
    expect(CrmAttributionSchema.safeParse({ utmSource: long }).success).toBe(false);
  });
});

describe('crm insert schemas', () => {
  it('lowercases contact email and rejects an invalid one', () => {
    const parsed = CrmContactInsertSchema.parse({
      displayName: 'Demo Buyer',
      email: 'Buyer@Example.invalid',
    });
    expect(parsed.email).toBe('buyer@example.invalid');
    expect(
      CrmContactInsertSchema.safeParse({ displayName: 'Demo Buyer', email: 'not-an-email' })
        .success,
    ).toBe(false);
  });

  it('requires an organization name and a bare domain', () => {
    expect(CrmOrganizationInsertSchema.safeParse({ name: '' }).success).toBe(false);
    expect(
      CrmOrganizationInsertSchema.safeParse({
        name: 'Example Agency Client',
        domain: 'example.invalid',
      }).success,
    ).toBe(true);
    expect(
      CrmOrganizationInsertSchema.safeParse({
        name: 'Example Agency Client',
        domain: 'https://example.invalid',
      }).success,
    ).toBe(false);
  });

  it('creates deals open: default lead, never closed, and no closed reason', () => {
    expect(CrmDealInsertSchema.parse({ title: 'Demo Pilot' }).stage).toBe('lead');
    for (const stage of CRM_OPEN_DEAL_STAGES) {
      expect(CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', stage }).success).toBe(true);
    }
    for (const stage of ['closed_won', 'closed_lost']) {
      expect(CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', stage }).success).toBe(false);
    }
    expect(
      CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', closedReason: 'Timing' }).success,
    ).toBe(false);
  });

  it('rejects a negative amount and a source ref with a query string', () => {
    expect(CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', amountCents: -1 }).success).toBe(
      false,
    );
    expect(
      CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', sourceRef: '/contact?ref=1' }).success,
    ).toBe(false);
    expect(
      CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', sourceRef: '/contact' }).success,
    ).toBe(true);
  });

  it('caps activity body length at the public inquiry limit', () => {
    expect(CRM_LIMITS.MAX_BODY_LENGTH).toBe(5000);
    expect(
      CrmActivityInsertSchema.safeParse({ kind: 'note', dealId: DEAL_ID, body: 'a'.repeat(5000) })
        .success,
    ).toBe(true);
    expect(
      CrmActivityInsertSchema.safeParse({ kind: 'note', dealId: DEAL_ID, body: 'a'.repeat(5001) })
        .success,
    ).toBe(false);
  });

  it('rejects an activity with no deal, contact or organization', () => {
    expect(CrmActivityInsertSchema.safeParse({ kind: 'note', body: 'Orphan' }).success).toBe(false);
  });
});

describe('crm request schemas exclude server-owned fields', () => {
  it('rejects ownerId on deal create and update', () => {
    expect(CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', ownerId: 'user-1' }).success).toBe(
      false,
    );
    expect(CrmDealUpdateSchema.safeParse({ ownerId: 'user-1' }).success).toBe(false);
  });

  it('keeps stage and closed reason out of a deal update', () => {
    expect(CrmDealUpdateSchema.safeParse({ stage: 'pilot' }).success).toBe(false);
    expect(CrmDealUpdateSchema.safeParse({ closedReason: 'Timing' }).success).toBe(false);
    expect(CrmDealUpdateSchema.safeParse({ title: 'Demo Launch' }).success).toBe(true);
  });

  it('accepts an ISO next action time and rejects a bare date string', () => {
    expect(
      CrmDealUpdateSchema.safeParse({ nextActionAt: '2030-01-02T15:00:00.000Z' }).success,
    ).toBe(true);
    expect(CrmDealUpdateSchema.safeParse({ nextActionAt: 'next week' }).success).toBe(false);
  });

  it('rejects authorId, occurredAt, externalRef and stage_change on activity create', () => {
    const base = { kind: 'note', body: 'Demo note' };
    expect(CrmActivityCreateSchema.safeParse(base).success).toBe(true);
    for (const extra of [
      { authorId: 'user-1' },
      { occurredAt: '2030-01-02T15:00:00.000Z' },
      { externalRef: 'ref-1' },
    ]) {
      expect(CrmActivityCreateSchema.safeParse({ ...base, ...extra }).success).toBe(false);
      expect(
        CrmActivityInsertSchema.safeParse({ ...base, dealId: DEAL_ID, ...extra }).success,
      ).toBe(false);
    }
    expect(CrmActivityCreateSchema.safeParse({ kind: 'stage_change', body: 'x' }).success).toBe(
      false,
    );
    expect(CRM_CLIENT_ACTIVITY_KINDS).not.toContain('stage_change');
  });

  it('rejects unknown keys on organization and contact updates', () => {
    expect(CrmOrganizationUpdateSchema.safeParse({ archivedAt: null }).success).toBe(false);
    expect(CrmContactUpdateSchema.safeParse({ id: DEAL_ID }).success).toBe(false);
    expect(CrmContactUpdateSchema.safeParse({ title: 'Founder' }).success).toBe(true);
  });

  it('requires a reason to move a deal to closed_lost', () => {
    expect(CrmDealStageMoveSchema.safeParse({ to: 'closed_lost' }).success).toBe(false);
    expect(CrmDealStageMoveSchema.safeParse({ to: 'closed_lost', reason: 'Timing' }).success).toBe(
      true,
    );
    expect(CrmDealStageMoveSchema.safeParse({ to: 'pilot' }).success).toBe(true);
    expect(CrmDealStageMoveSchema.safeParse({ to: 'won' }).success).toBe(false);
  });
});

describe('crm ref helpers', () => {
  it('isPlainHost accepts bare hosts only', () => {
    expect(isPlainHost('example.invalid')).toBe(true);
    expect(isPlainHost('example.invalid:443')).toBe(false);
    expect(isPlainHost('.example.invalid')).toBe(false);
    expect(isPlainHost('')).toBe(false);
  });

  it('isPlainRef rejects query strings, fragments and spaces', () => {
    expect(isPlainRef('/blog/demo-post')).toBe(true);
    expect(isPlainRef('/blog#top')).toBe(false);
    expect(isPlainRef('/blog demo')).toBe(false);
  });
});

describe('crm free text and reference hardening', () => {
  it('rejects NUL and other C0 controls in single-line fields', () => {
    expect(isSingleLine('Demo Pilot')).toBe(true);
    for (const bad of ['a\u0000b', 'a\nb', 'a\tb', 'a\u001fb', 'a\u007fb']) {
      expect(isSingleLine(bad)).toBe(false);
    }
    expect(CrmDealInsertSchema.safeParse({ title: 'Demo\u0000Pilot' }).success).toBe(false);
    expect(CrmContactInsertSchema.safeParse({ displayName: 'Demo\nBuyer' }).success).toBe(false);
    expect(CrmOrganizationInsertSchema.safeParse({ name: 'Demo\u0000Org' }).success).toBe(false);
  });

  it('rejects U+2028, U+2029 and C1 controls anywhere in a value', () => {
    const codes = [0x2028, 0x2029, 0x80, 0x85, 0x9b, 0x9f];
    for (const code of codes) {
      const mark = String.fromCodePoint(code);
      for (const text of [`a${mark}b`, `${mark}ab`, `ab${mark}`]) {
        expect(isSingleLine(text)).toBe(false);
        expect(isTextBlock(text)).toBe(false);
      }
      expect(CrmDealInsertSchema.safeParse({ title: `Demo${mark}Pilot` }).success).toBe(false);
      expect(
        CrmActivityCreateSchema.safeParse({ kind: 'note', body: `Demo${mark}note` }).success,
      ).toBe(false);
    }
    // The first code points past the C1 block stay allowed.
    expect(isSingleLine('Caf\u00e9 \u00a0Demo')).toBe(true);
    expect(isSingleLine('Demo\u2027Pilot')).toBe(true);
  });

  it('keeps tab, LF and CR in text blocks but rejects NUL and bidi overrides', () => {
    expect(isTextBlock('line one\n\tline two\r\n')).toBe(true);
    expect(isTextBlock('a\u0000b')).toBe(false);
    for (const code of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
      const text = `a${String.fromCodePoint(code)}b`;
      expect(isTextBlock(text)).toBe(false);
      expect(CrmActivityCreateSchema.safeParse({ kind: 'note', body: text }).success).toBe(false);
    }
    expect(CrmActivityCreateSchema.safeParse({ kind: 'note', body: 'a\u0000b' }).success).toBe(
      false,
    );
    expect(CrmActivityCreateSchema.safeParse({ kind: 'note', body: 'two\nlines' }).success).toBe(
      true,
    );
    expect(CrmOrganizationInsertSchema.safeParse({ name: 'Demo', notes: 'x\u0000' }).success).toBe(
      false,
    );
    expect(
      CrmDealStageMoveSchema.safeParse({ to: 'closed_lost', reason: 'a\u202eb' }).success,
    ).toBe(false);
  });

  it('bounds amountCents to the 32-bit column', () => {
    const base = { title: 'Demo Pilot' };
    expect(CrmDealInsertSchema.safeParse({ ...base, amountCents: 2147483647 }).success).toBe(true);
    expect(CrmDealInsertSchema.safeParse({ ...base, amountCents: 2147483648 }).success).toBe(false);
    expect(CrmDealInsertSchema.safeParse({ ...base, amountCents: -1 }).success).toBe(false);
    expect(CrmDealInsertSchema.safeParse({ ...base, amountCents: 1.5 }).success).toBe(false);
  });

  it('accepts only slugs, paths and http(s) links as a source ref', () => {
    expect(hasSafeScheme('/contact')).toBe(true);
    expect(hasSafeScheme('referral-2026')).toBe(true);
    expect(hasSafeScheme('/a/b:c')).toBe(true);
    expect(hasSafeScheme('https://example.invalid/x')).toBe(true);
    expect(hasSafeScheme('HTTP://example.invalid/x')).toBe(true);
    for (const bad of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,x',
      'mailto:a@b.invalid',
      'ftp://example.invalid',
    ]) {
      expect(hasSafeScheme(bad)).toBe(false);
      expect(CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', sourceRef: bad }).success).toBe(
        false,
      );
    }
    expect(
      CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', sourceRef: 'https://example.invalid/x' })
        .success,
    ).toBe(true);
    expect(
      CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', sourceRef: 'a\u0000b' }).success,
    ).toBe(false);
  });

  it('applies the single-slash rule to the path form of a source ref', () => {
    expect(isSafeSourceRef('/contact')).toBe(true);
    expect(isSafeSourceRef('referral-2026')).toBe(true);
    expect(isSafeSourceRef('https://example.invalid/x')).toBe(true);
    for (const bad of [
      '//evil.example',
      '//evil.example/x',
      '\\\\evil.example',
      '/\\evil',
      'https://example.invalid\\x',
    ]) {
      expect(isSafeSourceRef(bad)).toBe(false);
      expect(CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', sourceRef: bad }).success).toBe(
        false,
      );
    }
    expect(
      CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', sourceRef: '/contact' }).success,
    ).toBe(true);
  });

  it('requires landingPath to be a single-slash relative path', () => {
    expect(isSingleSlashPath('/pricing')).toBe(true);
    expect(isSingleSlashPath('/')).toBe(true);
    for (const bad of [
      '//example.invalid',
      '//example.invalid/x',
      '/\\example.invalid',
      'pricing',
      'https://example.invalid',
    ]) {
      expect(isSingleSlashPath(bad)).toBe(false);
      expect(CrmAttributionSchema.safeParse({ landingPath: bad }).success).toBe(false);
    }
    expect(CrmAttributionSchema.safeParse({ landingPath: '/pricing' }).success).toBe(true);
  });
});
