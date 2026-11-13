import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('renders flight and decodes action arguments with the installed RSC runtime', () => {
  // A child process activates React's server condition without changing the
  // ordinary Vitest/React client environment. Exercise the real decoder.
  const result = execFileSync(
    process.execPath,
    [
      '--conditions=react-server',
      '--input-type=module',
      '-e',
      `
        import assert from 'node:assert/strict';
        import { createRequire } from 'node:module';
        import React from 'react';
        import { decodeReply, renderToReadableStream } from 'react-server-dom-webpack/server.edge';
        const require = createRequire(import.meta.url);
        assert.equal(React.version, require('react-server-dom-webpack/package.json').version);
        assert.equal(React.version, require('react-dom/package.json').version);
        const args = ['hello', { count: 3 }];
        assert.deepEqual(await decodeReply(JSON.stringify(args), {}), args);
        const stream = await renderToReadableStream(React.createElement('p', null, 'RSC compatibility'));
        assert.match(await new Response(stream).text(), /RSC compatibility/);
        process.stdout.write('render-and-decode-ok');
      `,
    ],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  expect(result).toBe('render-and-decode-ok');
}, 20_000);
