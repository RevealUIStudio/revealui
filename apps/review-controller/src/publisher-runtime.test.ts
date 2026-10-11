import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ failure: '', visited: [] as string[] }));
vi.mock('node:fs', () => ({
  constants: { W_OK: 2, R_OK: 4, X_OK: 1 },
  lstatSync: (file: string) => ({
    uid: file === '/app/code.js' && state.failure === 'owner' ? 1001 : 0,
    gid: 0,
  }),
  statSync: (file: string) => ({
    uid: 0,
    gid: file === '/app/code.js' && state.failure === 'group' ? 1001 : 0,
    isDirectory: () => file === '/app',
  }),
  realpathSync: (file: string) =>
    file === '/app/code.js' && state.failure === 'escape' ? '/home/operator/code.js' : file,
  readdirSync: () => ['code.js'],
  accessSync: (file: string, mode: number) => {
    if (mode === 2) {
      if (file === '/app/code.js' && state.failure === 'writable') return;
      throw Object.assign(new Error('synthetic permissions'), {
        code: state.failure === 'io' ? 'EIO' : 'EACCES',
      });
    }
    state.visited.push(file);
    if (file === '/app/code.js' && state.failure === 'unreadable')
      throw Object.assign(new Error('synthetic permissions'), { code: 'EACCES' });
  },
  readFileSync: () => {
    throw new Error('not used by filesystem fixtures');
  },
}));

import { assertPublisherFilesystem } from './publisher-runtime.js';

afterEach(() => {
  state.failure = '';
  state.visited = [];
});
describe('publisher immutable filesystem boundary', () => {
  it('checks every code/dependency/config path', () => {
    expect(() => assertPublisherFilesystem('/app')).not.toThrow();
    expect(state.visited).toEqual(['/app', '/app/code.js']);
  });
  it.each(['owner', 'group', 'escape', 'writable', 'io', 'unreadable'])(
    'denies %s paths',
    (failure) => {
      state.failure = failure;
      expect(() => assertPublisherFilesystem('/app')).toThrow();
    },
  );
});
