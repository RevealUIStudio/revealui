// 2026-07-12 claims-ratchet 2: FAQ prose is code-indexed in claims-evidence.ts;
// the overage-billing and open-weight-model answers corrected to match shipped
// code (no pre-overage dashboard; model names generalized).
// Sourced from: app/routes/PricingPage.tsx (Phase 1, no copy changes). Per the internal marketing-overhaul plan §4.4.

import { SITE } from './site';
import type { FaqItem } from './types';

export const PRICING_FAQ_SECTION = {
  heading: 'Frequently Asked Questions',
} as const;

export const PRICING_FAQS: readonly FaqItem[] = [
  {
    question: 'Can I use the Free tier for commercial projects?',
    answer:
      'Yes. The Free tier is fully open-source (MIT) and can be used for commercial projects. You get full source code access and can deploy it anywhere you like.',
  },
  {
    question: 'What happens after the free trial ends?',
    answer:
      'Pro and Max include a 7-day free trial. If you do not cancel, your selected monthly or annual subscription begins at the price shown at checkout. Cancel during the trial to avoid a charge.',
  },
  {
    question: 'How does agent task billing work?',
    answer:
      'Every paid subscription includes a monthly task allowance: 10,000 tasks on Pro, 50,000 on Max, unlimited on Enterprise. Metered overage billing ships later; nothing is charged beyond the allowance today.',
  },
  {
    question: 'What is Owner Edition?',
    answer:
      'RevealUI Owner Edition, $1,900 one-time. One-time, self-hosted license for your domain: built and licensed for your domain, yours to keep. Includes Pro and Max on one licensed domain, up to 15 sites, 100 users and 50,000 agent tasks a month. The first year of updates and email support is included, then $380/yr to renew.',
  },
  {
    question: 'Can I upgrade or downgrade my plan?',
    answer: `Yes, you can upgrade your plan at any time. You'll be charged the prorated amount immediately. To downgrade, visit your billing portal or contact ${SITE.emails.support}.`,
  },
  {
    question: 'How does AI inference work?',
    answer:
      'Configure a supported local model or hosted provider. You manage the local infrastructure or pay the model provider for usage. Check the local AI guide for the supported setup paths.',
  },
  {
    question: 'What does "full source code access" mean?',
    answer:
      'Inspect RevealUI’s published source in the public monorepo. Infrastructure packages (@revealui/core, auth, db, contracts, security, utils, config, cache, resilience, openapi, sync) are MIT-licensed. The five Pro packages (@revealui/ai, @revealui/engines, @revealui/harnesses, @revealui/mcp, @revealui/services) ship under Fair Source (FSL-1.1-MIT): source is visible, commercial use is permitted except for building a directly competing developer platform, and MIT conversion follows each package’s published Change Date and anniversary terms. All paid tiers add runtime entitlements (license validation, feature gates, priority updates) on top of that source access, and nothing is hidden behind a closed binary.',
  },
  {
    question: 'What is Fair Source (FSL-1.1-MIT)?',
    answer: `Fair Source is a middle path between closed commercial and plain open-source. Our five Pro packages (@revealui/ai, @revealui/engines, @revealui/harnesses, @revealui/mcp, @revealui/services) are source-visible on GitHub, installable from npm, and legally usable in commercial products, with one non-compete clause: you can't ship a substantially similar developer platform that competes with RevealUI on top of them. Two years after each release, that release automatically converts to MIT. Same license model used by Sentry, GitButler, and Keygen. Source-available under FSL: free for everyone except SaaS competitors. Pro and Enterprise on /pricing are a license plus studio support on admin.revealui.com; you self-host. Enforcement is not baked into the npm packages. Full explainer at /fair-source.`,
  },
  {
    question: 'How do I buy Enterprise?',
    answer: `Enterprise is a license. Contact ${SITE.emails.support} to inquire. See /support-terms for support terms.`,
  },
  {
    question: 'Where does Owner Edition run, and who controls it?',
    answer:
      'You run RevealUI on your own infrastructure, on your own domain. Owner Edition is a one-time, self-hosted license for your domain, yours to keep. For model access, you can use subscription model access, a budget-capped API, or local self-hosted inference. If you are not sure what your setup needs, a Consultation is the place to scope it: Consultation, $300/hr. A paid session of 1 to 8 hours, on a video call, to scope your work. Booking: https://revealuistudio.com/consultation/book',
  },
  {
    question: 'How is Owner Edition different from a Studio Pilot or Launch?',
    answer:
      'Owner Edition is the software license. A Pilot and a Launch are Studio services that set RevealUI up for you. A Pilot sets up RevealUI on one domain, with 1 Adapter, and you can add Owner Edition at Pilot checkout. A Launch sets it up on one domain with up to 3 Adapters and includes Owner Edition for your domain, with the first year of updates and support. Studio details: https://revealuistudio.com',
  },
  {
    question: 'What is the refund policy for Owner Edition?',
    answer:
      'You may request a full refund within 14 days of purchase, for any reason, no questions asked. Refunds are processed within 5 business days. Your license key is revoked once the refund is issued. After the 14-day window, refunds are available only for documented product defects, at our discretion.',
  },
  {
    question: 'Can I upgrade from Pro or Max to Owner Edition?',
    answer:
      'Yes. If you have a Pro or Max subscription and upgrade to Owner Edition, your unused Pro or Max subscription time is prorated and credited toward Owner Edition.',
  },
  {
    question: 'What is RevealFleet?',
    answer:
      'RevealUI Studio ships RevealFleet. RevealUI is the lead product and the buyable runtime on this site. RevealFleet sits with the tools you already use: payments, database, hosting, git, calendar, mail, and a BYO model. The catalog is Free, Pro at $49/mo or $470/yr, Max at $99/mo or $950/yr, and Owner Edition at $1,900 one-time, then $380/yr renewal. Enterprise is by inquiry. RevVault is encrypted secret management inside Pro. It is not a separate paid SKU.',
  },
];
