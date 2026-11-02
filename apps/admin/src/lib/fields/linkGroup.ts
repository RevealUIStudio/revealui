import type { ArrayField, Field } from '@revealui/core';
import { deepMerge } from '@revealui/core';
import type { LinkAppearances } from './link';
import { link } from './link';

interface LinkGroupOptions {
  appearances?: LinkAppearances[] | false;
  overrides?: Partial<ArrayField>;
}

export const linkGroup = ({ appearances, overrides = {} }: LinkGroupOptions = {}): Field => {
  const generatedLinkGroup: Field = {
    name: 'links',
    type: 'array',
    fields: [
      link({
        appearances,
      }),
    ],
  };

  return deepMerge(
    generatedLinkGroup as unknown as Record<string, unknown>,
    overrides,
  ) as unknown as Field;
};
