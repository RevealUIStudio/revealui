import {
  CRM_ACTIVITY_KINDS as DB_CRM_ACTIVITY_KINDS,
  CRM_DEAL_STAGES as DB_CRM_DEAL_STAGES,
} from '@revealui/db/schema';
import { describe, expect, it } from 'vitest';
import {
  CRM_ACTIVITY_KINDS,
  CRM_DEAL_STAGES,
  CRM_LIMITS,
  CrmActivityInsertSchema,
  CrmActivityKindSchema,
  CrmAttributionSchema,
  CrmContactInsertSchema,
  CrmDealInsertSchema,
  CrmDealStageSchema,
  CrmOrganizationInsertSchema,
  isPlainHost,
  isPlainRef,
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

  it('defaults deal stage to lead and requires a reason for closed_lost', () => {
    expect(CrmDealInsertSchema.parse({ title: 'Demo Pilot' }).stage).toBe('lead');
    expect(
      CrmDealInsertSchema.safeParse({ title: 'Demo Pilot', stage: 'closed_lost' }).success,
    ).toBe(false);
    expect(
      CrmDealInsertSchema.safeParse({
        title: 'Demo Pilot',
        stage: 'closed_lost',
        closedReason: 'Timing',
      }).success,
    ).toBe(true);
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
