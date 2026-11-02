import { writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as discovery from '../discover.js';
import * as relationships from '../extract-relationships.js';
import { generateDatabaseTypes } from '../generate.js';
import { generateContracts } from '../generate-contracts.js';
import { generateZodSchemas } from '../generate-zod-schemas.js';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  writeFileSync: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(writeFileSync).mockClear();
});

describe.each([
  ['database types', generateDatabaseTypes],
  ['Zod schemas', generateZodSchemas],
  ['contract wrappers', generateContracts],
] as const)('%s generation admission', (_name, generate) => {
  it('preserves existing output after a partial native scan failure', () => {
    vi.spyOn(discovery, 'discoverTables').mockReturnValue({
      tables: [{ variableName: 'users', tableName: 'users', sourceFile: 'users.ts' }],
      errors: [{ file: 'sites.ts', message: 'native compiler unavailable' }],
    });
    expect(generate).toThrow('sites.ts: native compiler unavailable');
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  it('preserves existing output after an empty scan', () => {
    vi.spyOn(discovery, 'discoverTables').mockReturnValue({ tables: [], errors: [] });
    expect(generate).toThrow('No database tables discovered');
    expect(writeFileSync).not.toHaveBeenCalled();
  });
});

it('preserves database type output after a native relationship scan failure', () => {
  vi.spyOn(discovery, 'discoverTables').mockReturnValue({
    tables: [{ variableName: 'users', tableName: 'users', sourceFile: 'users.ts' }],
    errors: [],
  });
  vi.spyOn(relationships, 'extractRelationships').mockReturnValue({
    relationships: [],
    errors: [{ file: 'relations.ts', message: 'native compiler unavailable' }],
  });
  expect(generateDatabaseTypes).toThrow('relations.ts: native compiler unavailable');
  expect(writeFileSync).not.toHaveBeenCalled();
});
