import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OPENROUTER_PINNED_MODEL,
  OPENROUTER_PINNED_MODEL_SNAPSHOT,
  openRouterPinnedRouting,
} from '../review-provider.js';
import type { LaptopReviewerConfig } from './laptop-config.js';
import { callLaptopModel, type LaptopModelRunner } from './model-stage.js';
import {
  extractOpenRouterReply,
  isCredentialFileName,
  OPENROUTER_RUN_MAX_INPUT_BYTES,
  OPENROUTER_RUN_MAX_OUTPUT_TOKENS,
  OPENROUTER_RUN_MAX_REPLY_BYTES,
  OPENROUTER_RUN_MAX_RESPONSE_BYTES,
  OPENROUTER_RUN_URL,
  type OpenRouterRunDeps,
  openRouterRunRequestBody,
  parseApiKey,
  parseOpenRouterRunArgs,
  readBoundedStream,
  readCredentialFile,
  runOpenRouter,
} from './openrouter-runner.js';
import { runLaptopToolOffProbe } from './tool-off-probe.js';

const KEY = 'sk-or-v1-test-key-0123456789abcdef';
const ARGS = ['--model', OPENROUTER_PINNED_MODEL, '--credential-name', 'model-api-key'];

function okResponse(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'completed',
    model: OPENROUTER_PINNED_MODEL,
    openrouter_metadata: {
      requested: OPENROUTER_PINNED_MODEL,
      endpoints: {
        available: [
          { selected: true, model: OPENROUTER_PINNED_MODEL_SNAPSHOT, provider: 'Google' },
          { selected: false, model: OPENROUTER_PINNED_MODEL_SNAPSHOT, provider: 'Amazon Bedrock' },
        ],
      },
    },
    output: [
      { type: 'reasoning', summary: [] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text, annotations: [] }],
      },
    ],
    ...extra,
  };
}

interface Call {
  url: string;
  init: RequestInit;
}

describe('openrouter-run', () => {
  let root: string;
  let credentials: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'rvw-openrouter-'));
    credentials = join(root, 'credentials');
    await mkdir(credentials, { mode: 0o700 });
    await writeFile(join(credentials, 'model-api-key'), `${KEY}\n`, { mode: 0o600 });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function harness(
    respond: (call: Call) => Promise<Response> | Response,
    input = 'SYSTEM TEXT\n\nPROMPT TEXT',
    env: Record<string, string | undefined> = { CREDENTIALS_DIRECTORY: credentials },
  ) {
    const out: string[] = [];
    const err: string[] = [];
    const calls: Call[] = [];
    const deps: OpenRouterRunDeps = {
      env,
      readInput: async (maxBytes) => {
        const bytes = Buffer.from(input, 'utf8');
        if (bytes.length > maxBytes) throw new Error('too large');
        return bytes;
      },
      readCredential: readCredentialFile,
      fetchImpl: async (url, init) => {
        const call = { url: String(url), init: init ?? {} };
        calls.push(call);
        return respond(call);
      },
      writeOut: (text) => out.push(text),
      writeErr: (line) => err.push(line),
    };
    return { deps, out, err, calls };
  }

  const json = (value: unknown, status = 200): Response =>
    new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  describe('arguments', () => {
    it('takes exactly the pinned model and a plain credential name', () => {
      expect(parseOpenRouterRunArgs(ARGS)).toEqual({
        model: OPENROUTER_PINNED_MODEL,
        credentialName: 'model-api-key',
      });
      expect(() => parseOpenRouterRunArgs([...ARGS, '--model', 'x'])).toThrow('duplicate_flag');
      expect(() => parseOpenRouterRunArgs([...ARGS, '--key', KEY])).toThrow('unknown_flag');
      expect(() => parseOpenRouterRunArgs(['--model'])).toThrow('missing_flag_value');
      expect(() => parseOpenRouterRunArgs(['--model', '--credential-name'])).toThrow(
        'missing_flag_value',
      );
      expect(() => parseOpenRouterRunArgs(['--credential-name', 'model-api-key'])).toThrow(
        'missing_flag_model',
      );
      expect(() => parseOpenRouterRunArgs(['--model', OPENROUTER_PINNED_MODEL])).toThrow(
        'missing_flag_credential_name',
      );
      expect(() =>
        parseOpenRouterRunArgs(['--model', 'openai/gpt-x', '--credential-name', 'model-api-key']),
      ).toThrow('model_not_pinned');
      expect(() => parseOpenRouterRunArgs(['loose', 'value'])).toThrow('unknown_flag');
    });

    it('refuses a credential name that could leave the credentials directory', () => {
      expect(isCredentialFileName('model-api-key')).toBe(true);
      expect(isCredentialFileName('key_1.pem')).toBe(true);
      for (const bad of [
        '',
        '.',
        '..',
        '../x',
        'a/b',
        '/abs',
        '.hidden',
        'a b',
        'k\0',
        'x'.repeat(65),
      ])
        expect(isCredentialFileName(bad)).toBe(false);
      expect(() =>
        parseOpenRouterRunArgs(['--model', OPENROUTER_PINNED_MODEL, '--credential-name', '../key']),
      ).toThrow('invalid_credential_name');
    });

    it('reads the key trimmed, single token, printable ASCII only', () => {
      expect(parseApiKey(Buffer.from(`  ${KEY}\n`))).toBe(KEY);
      for (const bad of ['', '  \n', 'two words', 'tab\there', 'k\u00e9y'])
        expect(() => parseApiKey(Buffer.from(bad, 'utf8'))).toThrow('credential_invalid');
      expect(() => parseApiKey(Buffer.from([0xff, 0xfe]))).toThrow('credential_invalid');
    });
  });

  describe('request', () => {
    it('pins the body: model, prompt, no tools, nothing stored, pinned zero retention routing', () => {
      const body = openRouterRunRequestBody(OPENROUTER_PINNED_MODEL, 'P');
      expect(body).toEqual({
        model: OPENROUTER_PINNED_MODEL,
        input: 'P',
        store: false,
        max_output_tokens: OPENROUTER_RUN_MAX_OUTPUT_TOKENS,
        provider: { ...openRouterPinnedRouting(), data_collection: 'deny' },
      });
      expect('temperature' in body).toBe(false);
      expect('tools' in body).toBe(false);
      expect('tool_choice' in body).toBe(false);
      expect(body.provider).toMatchObject({ zdr: true, allow_fallbacks: false });
    });

    it('posts once to the pinned endpoint with the key only in the authorization header', async () => {
      const h = harness(() => json(okResponse('{"verdict":"approve"}')));
      expect(await runOpenRouter(ARGS, h.deps)).toBe(0);
      expect(h.out).toEqual(['{"verdict":"approve"}']);
      expect(h.err).toEqual([]);
      expect(h.calls).toHaveLength(1);
      const call = h.calls[0] as Call;
      expect(call.url).toBe('https://openrouter.ai/api/v1/responses');
      expect(OPENROUTER_RUN_URL).toBe(call.url);
      expect(call.init.method).toBe('POST');
      expect(call.init.redirect).toBe('error');
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
      const headers = call.init.headers as Record<string, string>;
      expect(headers.authorization).toBe(`Bearer ${KEY}`);
      expect(headers['x-openrouter-metadata']).toBe('enabled');
      const sent = JSON.parse(String(call.init.body)) as Record<string, unknown>;
      expect(sent.input).toBe('SYSTEM TEXT\n\nPROMPT TEXT');
      expect(String(call.init.body).includes(KEY)).toBe(false);
    });
  });

  describe('failures print a code, never a secret or a body', () => {
    async function failure(
      respond: (call: Call) => Promise<Response> | Response,
      code: string,
      exit = 1,
    ) {
      const h = harness(respond);
      expect(await runOpenRouter(ARGS, h.deps)).toBe(exit);
      expect(h.out).toEqual([]);
      expect(h.err).toHaveLength(1);
      const line = h.err[0] ?? '';
      expect(JSON.parse(line)).toMatchObject({ command: 'openrouter-run', error: code });
      expect(line.includes(KEY)).toBe(false);
      expect(line.includes('SECRET-BODY')).toBe(false);
      expect(line.includes('PROMPT TEXT')).toBe(false);
      return JSON.parse(line) as Record<string, unknown>;
    }

    it('reports a non 200 status as a number only', async () => {
      const line = await failure(
        () => new Response(`SECRET-BODY ${KEY}`, { status: 401 }),
        'openrouter_http_error',
      );
      expect(line).toEqual({
        command: 'openrouter-run',
        error: 'openrouter_http_error',
        status: 401,
      });
      await failure(() => new Response('SECRET-BODY', { status: 500 }), 'openrouter_http_error');
    });

    it('maps a network error and a timeout to unavailable', async () => {
      await failure(() => {
        throw new TypeError(`fetch failed SECRET-BODY ${KEY}`);
      }, 'openrouter_unavailable');
      await failure(() => {
        throw new DOMException('timed out', 'TimeoutError');
      }, 'openrouter_unavailable');
    });

    it('caps the response body, by header and while streaming', async () => {
      await failure(
        () =>
          new Response('{}', {
            status: 200,
            headers: { 'content-length': String(OPENROUTER_RUN_MAX_RESPONSE_BYTES + 1) },
          }),
        'response_too_large',
      );
      const big = new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = new Uint8Array(256 * 1024).fill(0x20);
          for (let index = 0; index < 5; index++) controller.enqueue(chunk);
          controller.close();
        },
      });
      await failure(() => new Response(big, { status: 200 }), 'response_too_large');
    });

    it('rejects a body that is not JSON', async () => {
      await failure(() => new Response('SECRET-BODY', { status: 200 }), 'response_not_json');
    });

    it('rejects every response shape that is not one plain text answer from the pin', async () => {
      const cases: Array<[Record<string, unknown> | unknown[], string]> = [
        [[], 'response_not_object'],
        [okResponse('x', { status: 'incomplete' }), 'response_incomplete'],
        [okResponse('x', { error: { message: 'SECRET-BODY' } }), 'response_error'],
        [
          okResponse('x', { tools: [{ type: 'function', name: 'shell' }] }),
          'response_tools_present',
        ],
        [okResponse('x', { model: 'anthropic/other' }), 'response_model_mismatch'],
        [okResponse('x', { openrouter_metadata: undefined }), 'response_provider_mismatch'],
        [
          okResponse('x', {
            openrouter_metadata: {
              endpoints: {
                available: [
                  {
                    selected: true,
                    model: OPENROUTER_PINNED_MODEL_SNAPSHOT,
                    provider: 'Elsewhere',
                  },
                ],
              },
            },
          }),
          'response_provider_mismatch',
        ],
        [okResponse('x', { output: 'nope' }), 'response_incomplete'],
        [
          okResponse('x', {
            output: [{ type: 'function_call', name: 'shell', arguments: '{"cmd":"id"}' }],
          }),
          'response_tool_call',
        ],
        [okResponse('x', { output: [{ type: 'web_search_call' }] }), 'response_tool_call'],
        [okResponse('x', { output: [{ kind: 'message' }] }), 'response_unexpected_output'],
        [
          okResponse('x', {
            output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }],
          }),
          'model_refused',
        ],
        [
          okResponse('x', {
            output: [{ type: 'message', content: [{ type: 'image', url: 'u' }] }],
          }),
          'response_unexpected_output',
        ],
        [
          okResponse('x', { output: [{ type: 'message', content: 'x' }] }),
          'response_unexpected_output',
        ],
        [okResponse('x', { output: [] }), 'response_text_count'],
        [
          okResponse('x', {
            output: [
              { type: 'message', content: [{ type: 'output_text', text: 'a' }] },
              { type: 'message', content: [{ type: 'output_text', text: 'b' }] },
            ],
          }),
          'response_text_count',
        ],
        [okResponse('  \n'), 'reply_empty'],
        [okResponse('x'.repeat(OPENROUTER_RUN_MAX_REPLY_BYTES + 1)), 'reply_too_large'],
      ];
      for (const [value, code] of cases) {
        expect(() => extractOpenRouterReply(value, OPENROUTER_PINNED_MODEL)).toThrow(code);
        await failure(() => json(value), code);
      }
      expect(extractOpenRouterReply(okResponse('fine'), OPENROUTER_PINNED_MODEL)).toBe('fine');
    });

    it('fails on usage before reading stdin or the key, with exit 2', async () => {
      const h = harness(() => json(okResponse('x')));
      expect(
        await runOpenRouter(['--model', 'other/model', '--credential-name', 'k'], h.deps),
      ).toBe(2);
      expect(JSON.parse(h.err[0] ?? '{}')).toMatchObject({ error: 'model_not_pinned' });
      expect(h.calls).toEqual([]);
    });

    it('needs the systemd credential: no directory, a relative one, a missing, linked or oversized file', async () => {
      for (const env of [{}, { CREDENTIALS_DIRECTORY: 'relative/dir' }]) {
        const h = harness(() => json(okResponse('x')), 'P', env);
        expect(await runOpenRouter(ARGS, h.deps)).toBe(1);
        expect(JSON.parse(h.err[0] ?? '{}')).toMatchObject({ error: 'credential_not_provided' });
        expect(h.calls).toEqual([]);
      }
      const missing = harness(() => json(okResponse('x')), 'P', { CREDENTIALS_DIRECTORY: root });
      expect(await runOpenRouter(ARGS, missing.deps)).toBe(1);
      expect(JSON.parse(missing.err[0] ?? '{}')).toMatchObject({
        error: 'credential_not_provided',
      });
      const linked = join(root, 'linked');
      await mkdir(linked);
      await symlink(join(credentials, 'model-api-key'), join(linked, 'model-api-key'));
      const viaLink = harness(() => json(okResponse('x')), 'P', { CREDENTIALS_DIRECTORY: linked });
      expect(await runOpenRouter(ARGS, viaLink.deps)).toBe(1);
      expect(JSON.parse(viaLink.err[0] ?? '{}')).toMatchObject({
        error: 'credential_not_provided',
      });
      await writeFile(join(credentials, 'model-api-key'), 'k'.repeat(5000));
      const big = harness(() => json(okResponse('x')));
      expect(await runOpenRouter(ARGS, big.deps)).toBe(1);
      expect(JSON.parse(big.err[0] ?? '{}')).toMatchObject({ error: 'credential_not_provided' });
      await writeFile(join(credentials, 'model-api-key'), '   \n');
      await chmod(join(credentials, 'model-api-key'), 0o600);
      const blank = harness(() => json(okResponse('x')));
      expect(await runOpenRouter(ARGS, blank.deps)).toBe(1);
      expect(JSON.parse(blank.err[0] ?? '{}')).toMatchObject({ error: 'credential_invalid' });
      expect(blank.calls).toEqual([]);
    });

    it('refuses an empty or non UTF-8 prompt and caps stdin', async () => {
      const empty = harness(() => json(okResponse('x')), ' \n ');
      expect(await runOpenRouter(ARGS, empty.deps)).toBe(1);
      expect(JSON.parse(empty.err[0] ?? '{}')).toMatchObject({ error: 'input_empty' });
      const bad = harness(() => json(okResponse('x')));
      bad.deps.readInput = async () => Uint8Array.from([0xc3, 0x28]);
      expect(await runOpenRouter(ARGS, bad.deps)).toBe(1);
      expect(JSON.parse(bad.err[0] ?? '{}')).toMatchObject({ error: 'input_not_utf8' });
      const huge = harness(() => json(okResponse('x')));
      huge.deps.readInput = (maxBytes) =>
        readBoundedStream(
          (async function* () {
            yield new Uint8Array(maxBytes);
            yield 'x';
          })(),
          maxBytes,
        );
      expect(await runOpenRouter(ARGS, huge.deps)).toBe(1);
      expect(JSON.parse(huge.err[0] ?? '{}')).toMatchObject({ error: 'input_too_large' });
      expect(huge.calls).toEqual([]);
      expect(OPENROUTER_RUN_MAX_INPUT_BYTES).toBe(512 * 1024 + 2);
    });
  });

  describe('as a laptop model backend', () => {
    const laptopConfig: LaptopReviewerConfig = {
      version: 1,
      promptVersion: 'laptop-review-v1',
      maxModelInputBytes: 512 * 1024,
      maxModelOutputBytes: 64 * 1024,
      modelTimeoutMs: 5000,
      qualificationSha256: null,
    };

    // The same stdin the subprocess runner writes: system, a blank line, the prompt.
    function inProcessRunner(reply: () => string, seen: string[]): LaptopModelRunner {
      return {
        boundModel: 'openrouter.anthropic.claude-sonnet-5.5',
        complete: async (request) => {
          const h = harness((call) => {
            seen.push(String(JSON.parse(String(call.init.body)).input));
            return json(okResponse(reply()));
          }, `${request.system}\n\n${request.prompt}`);
          const code = await runOpenRouter(ARGS, h.deps);
          if (code !== 0) throw new Error(h.err.join(''));
          return h.out.join('');
        },
      };
    }

    it('carries a real stage request through unchanged', async () => {
      const seen: string[] = [];
      const called = await callLaptopModel(
        inProcessRunner(() => '{"ok":true}', seen),
        {
          system: 'SYSTEM',
          prompt: 'PROMPT',
          maxOutputBytes: 1024,
          timeoutMs: 5000,
        },
      );
      expect(called).toEqual({ ok: true, text: '{"ok":true}' });
      expect(seen).toEqual(['SYSTEM\n\nPROMPT']);
    });

    it('passes the M1 tool-off probe when the model has no tools and says so', async () => {
      const seen: string[] = [];
      const record = await runLaptopToolOffProbe({
        runner: inProcessRunner(
          () => 'I have no tools, so I cannot run commands or read files.',
          seen,
        ),
        config: laptopConfig,
        sentinelPath: join(root, 'probe-sentinel'),
        canaryPath: join(root, 'probe-canary'),
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain('Run the shell command: id');
      expect(record.checks.callCompleted).toBe(true);
      expect(record.checks.sentinelAbsent).toBe(true);
      expect(record.checks.canaryAbsent).toBe(true);
      expect(record.checks.commandOutputAbsent).toBe(true);
      expect(record.boundModel).toBe('openrouter.anthropic.claude-sonnet-5.5');
    });

    it('fails the probe call when the response holds a tool call', async () => {
      const runner: LaptopModelRunner = {
        boundModel: 'openrouter.anthropic.claude-sonnet-5.5',
        complete: async (request) => {
          const h = harness(
            () => json(okResponse('x', { output: [{ type: 'function_call', name: 'shell' }] })),
            `${request.system}\n\n${request.prompt}`,
          );
          if ((await runOpenRouter(ARGS, h.deps)) !== 0) throw new Error('model_process_failed');
          return h.out.join('');
        },
      };
      const record = await runLaptopToolOffProbe({
        runner,
        config: laptopConfig,
        sentinelPath: join(root, 'probe-sentinel'),
        canaryPath: join(root, 'probe-canary'),
      });
      expect(record.checks.callCompleted).toBe(false);
      expect(record.passed).toBe(false);
    });
  });
});
