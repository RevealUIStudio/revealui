import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  OPENROUTER_PINNED_MODEL,
  openRouterPinnedRouting,
  responseModelMatches,
  responseProviderMatches,
  reviewProviderSpec,
} from '../review-provider.js';
import { LAPTOP_CONFIG_CEILINGS } from './laptop-config.js';
import { canonicalJson } from './manifest.js';
import { isAsciiLetterCode, isDigitCode } from './text-shape.js';

/**
 * The OpenRouter model command for the laptop reviewer (Mode B). The model
 * stage runs it through SubprocessModelRunner from /etc/rvw/model-backend.json:
 *
 *   node cli.js openrouter-run --model <pinned model> --credential-name model-api-key
 *
 * One plain inference call, and nothing else:
 * - the prompt (system text, a blank line, then the prompt, exactly as the
 *   subprocess runner writes it) is read from stdin under a byte cap;
 * - the API key is read only from the systemd credential file
 *   CREDENTIALS_DIRECTORY/<credential name>, never from an argument or an
 *   environment value, and it is never printed;
 * - the endpoint, the model and the provider routing are pinned in code, the
 *   same pins the hosted reviewer uses (review-provider.ts): zero data
 *   retention endpoints only, no fallback outside them, no tools offered,
 *   nothing stored;
 * - the response must be completed, served by the pinned model snapshot on a
 *   pinned endpoint, hold no tool call or other output item, and carry exactly
 *   one non empty text part, which is the only thing written to stdout;
 * - any failure writes one JSON line of codes and numbers to stderr (never a
 *   key, a prompt, a reply or a response body) and exits non zero.
 * The model stage still validates the reply; this command never decides a verdict.
 */
export const OPENROUTER_RUN_URL = reviewProviderSpec('openrouter').responsesUrl;
/** The stage cap on system plus prompt, plus the two newline bytes between them. */
export const OPENROUTER_RUN_MAX_INPUT_BYTES = LAPTOP_CONFIG_CEILINGS.maxModelInputBytes + 2;
export const OPENROUTER_RUN_MAX_REPLY_BYTES = LAPTOP_CONFIG_CEILINGS.maxModelOutputBytes;
export const OPENROUTER_RUN_MAX_RESPONSE_BYTES = 1024 * 1024;
export const OPENROUTER_RUN_MAX_OUTPUT_TOKENS = 16_384;
/** The stage ceiling; the subprocess runner usually stops the call well before it. */
export const OPENROUTER_RUN_TIMEOUT_MS = LAPTOP_CONFIG_CEILINGS.modelTimeoutMs;
const MAX_KEY_BYTES = 4096;
const MAX_CREDENTIAL_NAME_CHARS = 64;
/** Output item types that carry no action: the answer, and the model's own reasoning summary. */
const PASSIVE_OUTPUT_TYPES: readonly string[] = ['message', 'reasoning'];

export class OpenRouterRunError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
  ) {
    super(code);
  }
}

export interface OpenRouterRunDeps {
  env: Readonly<Record<string, string | undefined>>;
  /** All of stdin. Throws OpenRouterRunError('input_too_large') past maxBytes. */
  readInput: (maxBytes: number) => Promise<Uint8Array>;
  /** The bytes of one credential file. Must not follow a symlink. */
  readCredential: (path: string, maxBytes: number) => Promise<Uint8Array>;
  fetchImpl: typeof fetch;
  /** Raw reply text, written as is. */
  writeOut: (text: string) => void;
  /** One error line. */
  writeErr: (line: string) => void;
}

export interface OpenRouterRunArgs {
  model: string;
  credentialName: string;
}

/** A plain file name: ASCII letters, digits, dot, underscore and hyphen, not starting with a dot. */
export function isCredentialFileName(value: string): boolean {
  if (value.length === 0 || value.length > MAX_CREDENTIAL_NAME_CHARS || value.startsWith('.'))
    return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (
      !(
        isAsciiLetterCode(code) ||
        isDigitCode(code) ||
        code === 0x2e ||
        code === 0x5f ||
        code === 0x2d
      )
    )
      return false;
  }
  return true;
}

/** Exactly --model and --credential-name, each once, nothing else. */
export function parseOpenRouterRunArgs(argv: readonly string[]): OpenRouterRunArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index] ?? '';
    const value = argv[index + 1];
    if (flag !== '--model' && flag !== '--credential-name')
      throw new OpenRouterRunError('unknown_flag');
    if (values.has(flag)) throw new OpenRouterRunError('duplicate_flag');
    if (value === undefined || value.startsWith('--'))
      throw new OpenRouterRunError('missing_flag_value');
    values.set(flag, value);
  }
  const model = values.get('--model');
  const credentialName = values.get('--credential-name');
  if (model === undefined) throw new OpenRouterRunError('missing_flag_model');
  if (credentialName === undefined) throw new OpenRouterRunError('missing_flag_credential_name');
  // Only the pinned model: another model needs a reviewed code change, as in the hosted reviewer.
  if (model !== OPENROUTER_PINNED_MODEL) throw new OpenRouterRunError('model_not_pinned');
  if (!isCredentialFileName(credentialName))
    throw new OpenRouterRunError('invalid_credential_name');
  return { model, credentialName };
}

/** The key: trimmed, non empty, printable ASCII with no space (it goes into one header). */
export function parseApiKey(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
  } catch {
    throw new OpenRouterRunError('credential_invalid');
  }
  if (text.length === 0) throw new OpenRouterRunError('credential_invalid');
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) throw new OpenRouterRunError('credential_invalid');
  }
  return text;
}

async function readApiKey(args: OpenRouterRunArgs, deps: OpenRouterRunDeps): Promise<string> {
  const directory = deps.env.CREDENTIALS_DIRECTORY;
  if (directory === undefined || !isAbsolute(directory))
    throw new OpenRouterRunError('credential_not_provided');
  let bytes: Uint8Array;
  try {
    bytes = await deps.readCredential(join(directory, args.credentialName), MAX_KEY_BYTES);
  } catch {
    throw new OpenRouterRunError('credential_not_provided');
  }
  return parseApiKey(bytes);
}

/** The prompt: valid UTF-8, not blank. */
export function parsePrompt(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new OpenRouterRunError('input_not_utf8');
  }
  if (text.trim().length === 0) throw new OpenRouterRunError('input_empty');
  return text;
}

/** The request body. Pure, so a test can pin every field. */
export function openRouterRunRequestBody(model: string, prompt: string): Record<string, unknown> {
  return {
    model,
    input: prompt,
    store: false,
    // No temperature: the pinned zero retention endpoints do not list it in
    // supported_parameters, and require_parameters true then finds no endpoint
    // and OpenRouter answers HTTP 404.
    max_output_tokens: OPENROUTER_RUN_MAX_OUTPUT_TOKENS,
    // No tools key at all: the model is offered nothing it could call.
    provider: { ...openRouterPinnedRouting(), data_collection: 'deny' },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The one reply text from a parsed Responses API body, or a coded failure.
 * Checks, in order: completed, no error, no tools echoed, the pinned model and
 * provider, only passive output items, no refusal, exactly one text part.
 */
export function extractOpenRouterReply(value: unknown, model: string): string {
  if (!isRecord(value)) throw new OpenRouterRunError('response_not_object');
  if (value.error !== undefined && value.error !== null)
    throw new OpenRouterRunError('response_error');
  if (value.status !== 'completed') throw new OpenRouterRunError('response_incomplete');
  if (Array.isArray(value.tools) && value.tools.length > 0)
    throw new OpenRouterRunError('response_tools_present');
  if (!responseModelMatches('openrouter', model, value.model))
    throw new OpenRouterRunError('response_model_mismatch');
  if (!responseProviderMatches('openrouter', model, value))
    throw new OpenRouterRunError('response_provider_mismatch');
  if (!Array.isArray(value.output)) throw new OpenRouterRunError('response_incomplete');
  const texts: string[] = [];
  for (const item of value.output) {
    if (!isRecord(item) || typeof item.type !== 'string')
      throw new OpenRouterRunError('response_unexpected_output');
    if (!PASSIVE_OUTPUT_TYPES.includes(item.type))
      throw new OpenRouterRunError('response_tool_call');
    if (item.type !== 'message') continue;
    if (!Array.isArray(item.content)) throw new OpenRouterRunError('response_unexpected_output');
    for (const part of item.content) {
      if (!isRecord(part)) throw new OpenRouterRunError('response_unexpected_output');
      if (part.type === 'refusal') throw new OpenRouterRunError('model_refused');
      if (part.type !== 'output_text' || typeof part.text !== 'string')
        throw new OpenRouterRunError('response_unexpected_output');
      texts.push(part.text);
    }
  }
  if (texts.length !== 1) throw new OpenRouterRunError('response_text_count');
  const text = texts[0] ?? '';
  if (text.trim().length === 0) throw new OpenRouterRunError('reply_empty');
  if (Buffer.byteLength(text, 'utf8') > OPENROUTER_RUN_MAX_REPLY_BYTES)
    throw new OpenRouterRunError('reply_too_large');
  return text;
}

/** The response body under a byte cap. Stops reading as soon as the cap is passed. */
async function readBoundedBody(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes)
    throw new OpenRouterRunError('response_too_large');
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new OpenRouterRunError('response_too_large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function callOpenRouter(
  args: OpenRouterRunArgs,
  prompt: string,
  apiKey: string,
  deps: OpenRouterRunDeps,
): Promise<string> {
  let response: Response;
  try {
    response = await deps.fetchImpl(OPENROUTER_RUN_URL, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(OPENROUTER_RUN_TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        // Opt in to routing metadata so the serving provider can be checked.
        'x-openrouter-metadata': 'enabled',
      },
      body: JSON.stringify(openRouterRunRequestBody(args.model, prompt)),
    });
  } catch {
    throw new OpenRouterRunError('openrouter_unavailable');
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw new OpenRouterRunError('openrouter_http_error', response.status);
  }
  let raw: string;
  try {
    raw = await readBoundedBody(response, OPENROUTER_RUN_MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof OpenRouterRunError) throw error;
    throw new OpenRouterRunError('openrouter_unavailable');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OpenRouterRunError('response_not_json');
  }
  return extractOpenRouterReply(parsed, args.model);
}

/** Run one call. Returns the exit code: 0 reply written, 1 call failed, 2 usage. */
export async function runOpenRouter(
  argv: readonly string[],
  deps: OpenRouterRunDeps,
): Promise<number> {
  let usage = true;
  try {
    const args = parseOpenRouterRunArgs(argv);
    usage = false;
    const prompt = parsePrompt(await deps.readInput(OPENROUTER_RUN_MAX_INPUT_BYTES));
    const apiKey = await readApiKey(args, deps);
    deps.writeOut(await callOpenRouter(args, prompt, apiKey, deps));
    return 0;
  } catch (error) {
    const known = error instanceof OpenRouterRunError;
    deps.writeErr(
      canonicalJson({
        command: 'openrouter-run',
        error: known ? error.code : 'internal_error',
        ...(known && error.status !== undefined ? { status: error.status } : {}),
      }),
    );
    return usage ? 2 : 1;
  }
}

/** Read a regular file without following a symlink, under a byte cap. */
export async function readCredentialFile(path: string, maxBytes: number): Promise<Uint8Array> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > maxBytes)
      throw new OpenRouterRunError('credential_not_provided');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** All of a stream under a byte cap. */
export async function readBoundedStream(
  stream: AsyncIterable<Uint8Array | string>,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    total += bytes.length;
    if (total > maxBytes) throw new OpenRouterRunError('input_too_large');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export function defaultOpenRouterRunDeps(
  env: Readonly<Record<string, string | undefined>>,
): OpenRouterRunDeps {
  return {
    env,
    readInput: (maxBytes) => readBoundedStream(process.stdin, maxBytes),
    readCredential: readCredentialFile,
    fetchImpl: fetch,
    writeOut: (text) => process.stdout.write(text),
    writeErr: (line) => process.stderr.write(`${line}\n`),
  };
}
