import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GITHUB_MAX_RESPONSE_BYTES,
  GITHUB_REQUEST_TIMEOUT_MS,
  GITHUB_STEP_LOG_MAX_BYTES,
  GITHUB_TOKEN_MAX_RESPONSE_BYTES,
  GitHubAppClient,
} from './github-app.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const now = Date.parse('2026-10-09T12:00:00Z');
function client(fetchImpl: typeof fetch) {
  const instance = new GitHubAppClient(
    {
      appId: 100,
      installationId: 200,
      repositoryId: 300,
      repositoryFullName: 'RevealUIStudio/revealui',
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    },
    fetchImpl,
    () => now,
  );
  // Exercise the owning transport directly without depending on a higher-level metadata parser.
  return instance as unknown as {
    request(url: URL): Promise<{ body: unknown }>;
    getWorkflowStepLog(jobId: number, step: number): Promise<string>;
  };
}
function token() {
  return Response.json(
    { token: `ghs_${'x'.repeat(36)}`, expires_at: '2026-10-09T13:00:00Z' },
    { status: 201 },
  );
}
function apiRequest(value: ReturnType<typeof client>) {
  return value.request(new URL('https://api.github.com/repos/RevealUIStudio/revealui'));
}
function stream(bytes: number, cancel = vi.fn()) {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes));
      },
      cancel,
    }),
  );
}
afterEach(() => vi.restoreAllMocks());

describe('bounded GitHub App transport', () => {
  it.each([
    ['api', GITHUB_MAX_RESPONSE_BYTES + 1, 'github_response_too_large'],
    ['token', GITHUB_TOKEN_MAX_RESPONSE_BYTES + 1, 'github_token_response_too_large'],
  ] as const)(
    'cancels an oversized %s response before JSON materialization',
    async (kind, bytes, code) => {
      const cancel = vi.fn();
      const transport = vi.fn<typeof fetch>(async (url) =>
        String(url).endsWith('/access_tokens') && kind !== 'token'
          ? token()
          : stream(bytes, cancel),
      );
      await expect(apiRequest(client(transport))).rejects.toMatchObject({ code });
      expect(cancel).toHaveBeenCalledOnce();
      expect(transport).toHaveBeenCalledTimes(kind === 'token' ? 1 : 2);
    },
  );

  it('accepts a complete JSON response exactly at the API byte bound', async () => {
    const prefix = '{"value":"';
    const suffix = '"}';
    const raw =
      prefix + 'x'.repeat(GITHUB_MAX_RESPONSE_BYTES - prefix.length - suffix.length) + suffix;
    const value = client(async (url) =>
      String(url).endsWith('/access_tokens') ? token() : new Response(raw),
    );
    await expect(apiRequest(value)).resolves.toMatchObject({ body: { value: expect.any(String) } });
  });

  it.each(['api', 'token'] as const)(
    'enforces the fixed %s header deadline even if a transport ignores cancellation',
    async (kind) => {
      const abort = new AbortController();
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(abort.signal);
      let started: () => void = () => undefined;
      const blocked = new Promise<void>((resolve) => {
        started = resolve;
      });
      const transport: typeof fetch = async (url) => {
        if (String(url).endsWith('/access_tokens') && kind !== 'token') return token();
        started();
        return new Promise<Response>(() => {});
      };
      const pending = apiRequest(client(transport));
      const proof = expect(pending).rejects.toMatchObject({
        code: kind === 'token' ? 'github_token_unavailable' : 'github_api_unavailable',
      });
      await blocked;
      abort.abort();
      await proof;
      expect(timeout).toHaveBeenCalledWith(GITHUB_REQUEST_TIMEOUT_MS);
      expect(GITHUB_REQUEST_TIMEOUT_MS).toBe(30_000);
    },
  );

  it.each(['api', 'token'] as const)(
    'cancels a stalled %s body and sanitizes stream exceptions',
    async (kind) => {
      const abort = new AbortController();
      vi.spyOn(AbortSignal, 'timeout').mockReturnValue(abort.signal);
      const cancel = vi.fn();
      let started: () => void = () => undefined;
      const blocked = new Promise<void>((resolve) => {
        started = resolve;
      });
      const transport: typeof fetch = async (url) => {
        if (String(url).endsWith('/access_tokens') && kind !== 'token') return token();
        return new Response(
          new ReadableStream({
            start() {
              started();
            },
            cancel,
          }),
        );
      };
      const pending = apiRequest(client(transport));
      const proof = expect(pending).rejects.toMatchObject({
        code: kind === 'token' ? 'github_token_unavailable' : 'github_response_unavailable',
      });
      await blocked;
      abort.abort();
      await proof;
      expect(cancel).toHaveBeenCalledOnce();
      const failed = client(async (url) =>
        String(url).endsWith('/access_tokens') && kind !== 'token'
          ? token()
          : new Response(
              new ReadableStream({
                start(c) {
                  c.error(new Error('sensitive stream details'));
                },
              }),
            ),
      );
      vi.restoreAllMocks();
      await expect(apiRequest(failed)).rejects.toMatchObject({
        message: kind === 'token' ? 'github_token_unavailable' : 'github_response_unavailable',
      });
    },
  );

  it('does not read or retain an error response body', async () => {
    const cancel = vi.fn();
    const value = client(async (url) =>
      String(url).endsWith('/access_tokens')
        ? token()
        : new Response(new ReadableStream({ cancel }), { status: 500 }),
    );
    await expect(apiRequest(value)).rejects.toMatchObject({ code: 'github_http_500' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([GITHUB_STEP_LOG_MAX_BYTES, GITHUB_STEP_LOG_MAX_BYTES + 1])(
    'bounds signed step-log streaming at %i with credentials confined to GitHub',
    async (bytes) => {
      const cancel = vi.fn();
      const calls: { url: string; init?: RequestInit }[] = [];
      const transport: typeof fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith('/access_tokens')) return token();
        if (String(url).includes('/steps/'))
          return new Response(null, {
            status: 302,
            headers: { location: 'https://example.blob.core.windows.net/log?sig=synthetic' },
          });
        return bytes > GITHUB_STEP_LOG_MAX_BYTES
          ? stream(bytes, cancel)
          : new Response('x'.repeat(bytes));
      };
      const pending = client(transport).getWorkflowStepLog(123, 0);
      if (bytes > GITHUB_STEP_LOG_MAX_BYTES) {
        await expect(pending).rejects.toMatchObject({ code: 'workflow_step_log_too_large' });
        expect(cancel).toHaveBeenCalledOnce();
      } else expect((await pending).length).toBe(bytes);
      expect(calls).toHaveLength(3);
      expect(calls[1]?.init).toMatchObject({
        redirect: 'manual',
        headers: {
          authorization: `Bearer ghs_${'x'.repeat(36)}`,
          'x-github-api-version': '2026-03-10',
        },
      });
      expect(calls[2]?.init).toMatchObject({ redirect: 'error', signal: expect.any(AbortSignal) });
      expect(calls[2]?.init).not.toHaveProperty('headers');
      expect(calls[1]?.init?.signal).toBe(calls[2]?.init?.signal);
    },
  );

  it.each(['redirect', 'download', 'body'] as const)(
    'bounds the step-log %s and emits only a coded failure',
    async (phase) => {
      const abort = new AbortController();
      vi.spyOn(AbortSignal, 'timeout').mockReturnValue(abort.signal);
      const cancel = vi.fn();
      let started: () => void = () => undefined;
      const blocked = new Promise<void>((resolve) => {
        started = resolve;
      });
      const transport: typeof fetch = async (url) => {
        if (String(url).endsWith('/access_tokens')) return token();
        if (String(url).includes('/steps/') && phase !== 'redirect')
          return new Response(null, {
            status: 302,
            headers: {
              location: 'https://example.actions.githubusercontent.com/log?sig=synthetic',
            },
          });
        started();
        return phase === 'body'
          ? new Response(new ReadableStream({ cancel }))
          : new Promise<Response>(() => {});
      };
      const pending = client(transport).getWorkflowStepLog(123, 0);
      const proof = expect(pending).rejects.toMatchObject({
        code: 'workflow_step_log_unavailable',
        message: 'workflow_step_log_unavailable',
      });
      await blocked;
      abort.abort();
      await proof;
      if (phase === 'body') expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it('sanitizes a malformed signed location before any download request', async () => {
    const transport = vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith('/access_tokens')
        ? token()
        : new Response(null, { status: 302, headers: { location: 'invalid private signed URL' } }),
    );
    await expect(client(transport).getWorkflowStepLog(123, 0)).rejects.toMatchObject({
      code: 'workflow_step_log_url_untrusted',
    });
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe('late GitHub headers after deadline', () => {
  it.each(['api', 'token'] as const)(
    'discards a late %s body when a transport ignored abort',
    async (kind) => {
      const abort = new AbortController();
      vi.spyOn(AbortSignal, 'timeout').mockReturnValue(abort.signal);
      let deliver: (response: Response) => void = () => undefined;
      let started: () => void = () => undefined;
      const blocked = new Promise<void>((resolve) => {
        started = resolve;
      });
      const transport: typeof fetch = async (url) => {
        if (String(url).endsWith('/access_tokens') && kind !== 'token') return token();
        const late = new Promise<Response>((resolve) => {
          deliver = resolve;
        });
        started();
        return late;
      };
      const pending = apiRequest(client(transport));
      const held = expect(pending).rejects.toMatchObject({
        code: kind === 'token' ? 'github_token_unavailable' : 'github_api_unavailable',
      });
      await blocked;
      abort.abort();
      await held;
      const cancel = vi.fn();
      deliver(new Response(new ReadableStream({ cancel })));
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    },
  );
});
