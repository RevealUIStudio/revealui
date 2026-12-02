// Service level commitments page content. Schema reused from LegalSection for
// layout consistency with Terms, Privacy, Security, and Support.
//
// Support policy comes from the public catalog; the 48-hour maintenance notice
// retains the existing owner-decided commitment. No uptime percentage is published.

import { PAID_SUPPORT_POLICY } from '@revealui/contracts/public-catalog';
import { SITE } from '../site';
import type { LegalSection } from './privacy';

export const SLA_META = {
  title: 'Service Level Commitments',
  lastUpdated: 'December 1, 2026',
  intro:
    'RevealUI Studio is a solo-operated company. This page states our support terms, who they cover, and how to report an issue.',
  notice: {
    variant: 'info' as const,
    title: 'The short version',
    body: `${PAID_SUPPORT_POLICY.emailResponse} ${PAID_SUPPORT_POLICY.priorityResponse} ${PAID_SUPPORT_POLICY.infrastructure} Live status is at revealui.com/status.`,
  },
} as const;

export const SLA_SECTIONS: readonly LegalSection[] = [
  {
    heading: '1. Support response times',
    listItems: [PAID_SUPPORT_POLICY.emailResponse, PAID_SUPPORT_POLICY.priorityResponse],
    paragraphs: [
      `These terms apply to email sent to ${SITE.emails.support}. Email support: replies within 1 business day (Care, Owner Edition while renewed). ${PAID_SUPPORT_POLICY.priorityResponse} There is no Slack on-call rotation.`,
      PAID_SUPPORT_POLICY.applicability,
      PAID_SUPPORT_POLICY.transition,
    ],
  },
  {
    heading: '2. Uptime and monitoring',
    paragraphs: [
      PAID_SUPPORT_POLICY.infrastructure,
      'Your deployment is your responsibility.',
      'RevealUI does not publish an uptime target. When that changes, this page will say so first.',
    ],
  },
  {
    heading: '3. Planned maintenance',
    paragraphs: [
      'When we need to take infrastructure down for planned maintenance, we give at least 48 hours of advance notice by email to affected customers and on our status page.',
    ],
  },
  {
    heading: '4. What happens if our license service is down',
    paragraphs: [
      'If license validation or a hosted service fails, contact support with the error and affected deployment. Availability depends on the configured deployment and service providers. Our Terms explain subscription cancellation and continued use of acquired perpetual versions.',
    ],
  },
  {
    heading: '5. Support coverage',
    paragraphs: [PAID_SUPPORT_POLICY.coverage],
  },
  {
    heading: '6. Status and live updates',
    paragraphs: [
      'Real-time status for revealui.com, admin.revealui.com, api.revealui.com, and docs.revealui.com is published at https://revealui.com/status.',
    ],
  },
  {
    heading: '7. Contact',
    paragraphs: [
      `Questions about these commitments, or about a specific incident, go to ${SITE.emails.support}.`,
    ],
    contactEmail: SITE.emails.support,
  },
];
