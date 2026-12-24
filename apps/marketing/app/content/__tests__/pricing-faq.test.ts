import { describe, expect, it } from 'vitest';
import { PRICING_FAQS } from '../pricing-faq';

function lastFaq(): (typeof PRICING_FAQS)[number] {
  const faq = PRICING_FAQS[PRICING_FAQS.length - 1];
  if (!faq) {
    throw new Error('PRICING_FAQS is empty');
  }
  return faq;
}

describe('pricing FAQ RevealFleet honesty', () => {
  it('asks What is RevealFleet, not the RevFleet nickname', () => {
    const faq = lastFaq();
    expect(faq.question).toBe('What is RevealFleet?');
    expect(PRICING_FAQS.some((item) => item.question === 'What is RevFleet?')).toBe(false);
  });

  it('matches studio honesty: family name, buyable RevealUI catalog, RevVault inside Pro', () => {
    const faq = lastFaq();
    const answer = faq.answer;
    expect(answer.includes('RevealUI Studio ships RevealFleet')).toBe(true);
    expect(answer.includes('RevealUI is the lead product')).toBe(true);
    expect(answer.includes('buyable runtime')).toBe(true);
    expect(answer.includes('Free')).toBe(true);
    expect(answer.includes('$49')).toBe(true);
    expect(answer.includes('$99')).toBe(true);
    expect(answer.includes('Enterprise')).toBe(true);
    expect(answer.toLowerCase().includes('inquir')).toBe(true);
    expect(answer.includes('$470/yr')).toBe(true);
    expect(answer.includes('$950/yr')).toBe(true);
    expect(answer.includes('Owner Edition at $1,900 one-time, then $380/yr renewal')).toBe(true);
    expect(answer.includes('$1,499')).toBe(false);
    expect(answer.includes('Pro Perpetual')).toBe(false);
    expect(answer.includes('RevVault is encrypted secret management inside Pro')).toBe(true);
    expect(answer.includes('not a separate paid SKU')).toBe(true);
  });

  it('uses the locked Owner Edition wording in the Owner Edition answer', () => {
    const faq = PRICING_FAQS.find((item) => item.question === 'What is Owner Edition?');
    expect(faq?.answer.includes('RevealUI Owner Edition, $1,900 one-time')).toBe(true);
    expect(faq?.answer.includes('up to 15 sites, 100 users and 50,000 agent tasks a month')).toBe(
      true,
    );
    expect(faq?.answer.includes('$380/yr to renew')).toBe(true);
  });

  it('does not use retired Pro Perpetual or Perpetual Pro names', () => {
    const faq = PRICING_FAQS.find((item) => item.question === 'What is Owner Edition?');
    expect(faq?.answer.includes('Pro Perpetual')).toBe(false);
    expect(faq?.answer.includes('Perpetual Pro')).toBe(false);
  });

  it('does not sell parked or internal fleet members', () => {
    const blob = PRICING_FAQS.map((item) => `${item.question} ${item.answer}`).join(' ');
    expect(blob.includes('RevFleet')).toBe(false);
    expect(blob.includes('revfleet')).toBe(false);
    expect(blob.includes('RevForge')).toBe(false);
    expect(blob.includes('RevKit')).toBe(false);
    expect(blob.includes('RevDev')).toBe(false);
    expect(blob.includes('RevCon')).toBe(false);
    expect(blob.includes('RevSkills')).toBe(false);
    expect(blob.includes('RevMarket')).toBe(false);
    expect(blob.includes('seven products')).toBe(false);
    expect(blob.includes('Agency Perpetual')).toBe(false);
    expect(blob.includes('$8,499')).toBe(false);
  });
});

describe('Owner Edition pricing locks (t8s1, Dec 23, 2026)', () => {
  const answerFor = (question: string): string => {
    const faq = PRICING_FAQS.find((item) => item.question === question);
    if (!faq) {
      throw new Error(`missing FAQ: ${question}`);
    }
    return faq.answer;
  };

  it('keeps the four Owner Edition FAQs directly before the RevealFleet FAQ', () => {
    const questions = PRICING_FAQS.map((item) => item.question);
    const fleet = questions.indexOf('What is RevealFleet?');
    expect(fleet).toBe(questions.length - 1);
    expect(questions.slice(fleet - 4, fleet)).toEqual([
      'Where does Owner Edition run, and who controls it?',
      'How is Owner Edition different from a Studio Pilot or Launch?',
      'What is the refund policy for Owner Edition?',
      'Can I upgrade from Pro or Max to Owner Edition?',
    ]);
  });

  it('describes Owner Edition as self-hosted on your own domain, with one categorical inference line', () => {
    const answer = answerFor('Where does Owner Edition run, and who controls it?');
    expect(
      answer.includes('You run RevealUI on your own infrastructure, on your own domain.'),
    ).toBe(true);
    expect(
      answer.includes(
        'For model access, you can use subscription model access, a budget-capped API, or local self-hosted inference.',
      ),
    ).toBe(true);
  });

  it('keeps the Studio comparison price-free and links to the Studio site', () => {
    const answer = answerFor('How is Owner Edition different from a Studio Pilot or Launch?');
    expect(answer.includes('Studio details: https://revealuistudio.com')).toBe(true);
    expect(answer.includes('$')).toBe(false);
  });

  it('states the confirmed Owner Edition refund terms', () => {
    const answer = answerFor('What is the refund policy for Owner Edition?');
    expect(answer.includes('full refund within 14 days of purchase')).toBe(true);
    expect(answer.includes('processed within 5 business days')).toBe(true);
    expect(answer.includes('license key is revoked once the refund is issued')).toBe(true);
  });

  it('credits unused Pro or Max subscription time toward Owner Edition', () => {
    const answer = answerFor('Can I upgrade from Pro or Max to Owner Edition?');
    expect(
      answer.includes(
        'your unused Pro or Max subscription time is prorated and credited toward Owner Edition',
      ),
    ).toBe(true);
  });

  it('never uses keyless wording in the pricing FAQ', () => {
    const blob = PRICING_FAQS.map((item) => `${item.question} ${item.answer}`).join(' ');
    expect(blob.toLowerCase().includes('keyless')).toBe(false);
  });
});
