import { describe, expect, it } from 'vitest';

import { publicApiTagHeading } from '../generate-api.js';

describe('publicApiTagHeading', () => {
  it('retitles the revmarket group as a generic tool catalog', () => {
    expect(publicApiTagHeading('revmarket')).toBe('Tool catalog');
    expect(publicApiTagHeading('revmarket').toLowerCase().replace(/\s+/g, '-')).toBe(
      'tool-catalog',
    );
  });

  it('leaves other tag names unchanged', () => {
    expect(publicApiTagHeading('marketplace')).toBe('marketplace');
    expect(publicApiTagHeading('pricing')).toBe('pricing');
  });
});
