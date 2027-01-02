/**
 * Redacts customer emails and Stripe object identifiers from free-text error
 * traces before persistence in unreconciled_webhooks or emission to logs/alerts.
 *
 * Detection scans forward through the input. Decoding is used only for
 * detection; text outside a redaction is preserved exactly as received.
 */

const EMAIL_REDACTION = '[REDACTED_EMAIL]';
const STRIPE_REDACTION = '[REDACTED_STRIPE_ID]';
const MAX_DECODE_PASSES = 3;

const STRIPE_PREFIXES = new Set([
  'acct',
  'ba',
  'card',
  'ch',
  'cn',
  'cs',
  'cus',
  'dp',
  'du',
  'evt',
  'ii',
  'in',
  'pi',
  'pk',
  'plan',
  'pm',
  'po',
  'price',
  'prod',
  'py',
  're',
  'rk',
  'seti',
  'si',
  'sk',
  'src',
  'sub',
  'tok',
  'tr',
  'txn',
  'we',
  'whsec',
]);

const NAMED_ENTITIES = new Map<string, string>([
  ['commat', '@'],
  ['amp', '&'],
  ['quot', '"'],
  ['period', '.'],
  ['lowbar', '_'],
  ['percnt', '%'],
  ['bsol', '\\'],
]);

const UNICODE_LETTER = /^\p{L}$/u;
const UNICODE_NUMBER_OR_MARK = /^[\p{M}\p{N}]$/u;

const LOCAL = 1;
const DOMAIN = 2;
const LETTER = 4;
const DOT = 8;
const WORD = 16;
const ALNUM = 32;
const MARK = 64;
const UNICODE_MARK = /^\p{M}$/u;

interface View {
  text: string;
  starts: Int32Array | null;
  ends: Int32Array | null;
}

interface Decoded {
  value: string;
  length: number;
}

interface Edit {
  start: number;
  end: number;
  replacement: string;
}

function isDigit(c: string): boolean {
  return c >= '0' && c <= '9' && c.length === 1;
}

function isAsciiLetter(c: string): boolean {
  return c.length === 1 && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'));
}

function hexValue(c: string): number {
  if (isDigit(c)) return c.charCodeAt(0) - 48;
  if (c.length !== 1) return -1;
  if (c >= 'a' && c <= 'f') return c.charCodeAt(0) - 87;
  if (c >= 'A' && c <= 'F') return c.charCodeAt(0) - 55;
  return -1;
}

function decodeChar(code: number): string | null {
  if (code === 0xff20 || code === 0xfe6b) return '@';
  if (code === 0x3002 || code === 0xff0e || code === 0xff61) return '.';
  if (code >= 0x20 && code <= 0x7e) return String.fromCharCode(code);
  if (code >= 0xa0 && code <= 0xd7ff) {
    const c = String.fromCharCode(code);
    if (UNICODE_LETTER.test(c) || UNICODE_NUMBER_OR_MARK.test(c)) return c;
  }
  return null;
}

function readHex(s: string, start: number, length: number): number {
  let value = 0;
  for (let k = start; k < start + length; k++) {
    const digit = hexValue(s.charAt(k));
    if (digit < 0) return -1;
    value = value * 16 + digit;
  }
  return value;
}

function decoded(code: number, length: number): Decoded | null {
  const value = decodeChar(code);
  return value === null ? null : { value, length };
}

function readEncoding(s: string, i: number): Decoded | null {
  const c = s.charAt(i);

  if (c === '\uff20' || c === '\ufe6b' || c === '\u3002' || c === '\uff0e' || c === '\uff61') {
    return decoded(c.charCodeAt(0), 1);
  }

  if (c === '%') {
    const code = readHex(s, i + 1, 2);
    return code < 0 ? null : decoded(code, 3);
  }

  if (c === '\\') {
    const next = s.charAt(i + 1);
    if (next === '\\') return { value: '\\', length: 2 };
    if (next === 'n') return { value: '\n', length: 2 };
    if (next === 'r') return { value: '\r', length: 2 };
    if (next === 't') return { value: '\t', length: 2 };
    if (next === 'x') {
      const code = readHex(s, i + 2, 2);
      return code < 0 ? null : decoded(code, 4);
    }
    if (next === 'u') {
      if (s.charAt(i + 2) === '{') {
        let end = i + 3;
        while (end < s.length && end - (i + 3) < 6 && hexValue(s.charAt(end)) >= 0) end++;
        const length = end - (i + 3);
        if (length > 0 && s.charAt(end) === '}') {
          return decoded(readHex(s, i + 3, length), end - i + 1);
        }
        return null;
      }
      const code = readHex(s, i + 2, 4);
      return code < 0 ? null : decoded(code, 6);
    }
    return null;
  }

  if (c === '&') {
    if (s.charAt(i + 1) === '#') {
      let end = i + 2;
      const marker = s.charAt(end);
      const hex = marker === 'x' || marker === 'X';
      if (hex) end++;
      const digits = end;
      let code = 0;
      while (end < s.length) {
        const current = s.charAt(end);
        const digit = hex ? hexValue(current) : isDigit(current) ? current.charCodeAt(0) - 48 : -1;
        if (digit < 0) break;
        if (code <= 0x10ffff) code = code * (hex ? 16 : 10) + digit;
        end++;
      }
      if (end > digits && s.charAt(end) === ';') return decoded(code, end - i + 1);
      return null;
    }

    let end = i + 1;
    while (end < s.length && end - i <= 8 && isAsciiLetter(s.charAt(end))) end++;
    if (s.charAt(end) === ';') {
      const value = NAMED_ENTITIES.get(s.slice(i + 1, end).toLowerCase());
      if (value !== undefined) return { value, length: end - i + 1 };
    }
  }
  return null;
}

function originalStart(view: View, i: number): number {
  return view.starts === null ? i : (view.starts[i] ?? 0);
}

function originalEnd(view: View, i: number): number {
  return view.ends === null ? i + 1 : (view.ends[i] ?? 0);
}

function* detectionViews(input: string): Generator<View> {
  let view: View = { text: input, starts: null, ends: null };
  // Inspect the original text and every decoded view so that decoding cannot
  // remove a redaction by changing a boundary or delimiter.
  yield view;

  for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
    const s = view.text;
    let chunks: string[] | null = null;
    let starts: Int32Array | null = null;
    let ends: Int32Array | null = null;
    let written = 0;
    let copied = 0;

    const copyPlain = (from: number, to: number): void => {
      if (starts === null || ends === null) return;
      for (let k = from; k < to; k++) {
        starts[written] = originalStart(view, k);
        ends[written] = originalEnd(view, k);
        written++;
      }
    };

    let i = 0;
    while (i < s.length) {
      const c = s.charCodeAt(i);
      let item: Decoded | null = null;
      if (
        c === 37 ||
        c === 38 ||
        c === 92 ||
        c === 0xff20 ||
        c === 0xfe6b ||
        c === 0x3002 ||
        c === 0xff0e ||
        c === 0xff61
      ) {
        item = readEncoding(s, i);
      }
      if (item === null) {
        i++;
        continue;
      }
      if (chunks === null) {
        chunks = [];
        starts = new Int32Array(s.length);
        ends = new Int32Array(s.length);
      }
      if (starts === null || ends === null) break;
      copyPlain(copied, i);
      chunks.push(s.slice(copied, i), item.value);
      starts[written] = originalStart(view, i);
      ends[written] = originalEnd(view, i + item.length - 1);
      written++;
      i += item.length;
      copied = i;
    }

    if (chunks === null || starts === null || ends === null) break;
    copyPlain(copied, s.length);
    chunks.push(s.slice(copied));
    const text = chunks.join('');
    if (text === s) break;
    view = { text, starts, ends };
    yield view;
  }
}

function classify(s: string): Uint8Array {
  const flags = new Uint8Array(s.length);
  for (let i = 0; i < s.length; ) {
    const code = s.codePointAt(i) ?? 0;
    const length = code > 0xffff ? 2 : 1;
    const c = s.slice(i, i + length);
    let f = 0;

    if (code < 128) {
      if (isAsciiLetter(c)) {
        f = LOCAL | DOMAIN | LETTER | WORD | ALNUM;
      } else if (isDigit(c)) {
        f = LOCAL | DOMAIN | WORD | ALNUM;
      } else if (c === '_') {
        f = LOCAL | WORD;
      } else if (c === '.') {
        f = LOCAL | DOMAIN | DOT;
      } else if (c === '-') {
        f = LOCAL | DOMAIN;
      } else if (c === '%' || c === '+') {
        f = LOCAL;
      }
    } else if (UNICODE_LETTER.test(c)) {
      f = LOCAL | DOMAIN | LETTER;
    } else if (UNICODE_NUMBER_OR_MARK.test(c)) {
      f = LOCAL | DOMAIN | (UNICODE_MARK.test(c) ? MARK : 0);
    }

    flags[i] = f;
    if (length === 2) flags[i + 1] = f;
    i += length;
  }
  return flags;
}

function has(flags: Uint8Array, i: number, flag: number): boolean {
  return i >= 0 && i < flags.length && ((flags[i] ?? 0) & flag) !== 0;
}

/**
 * For each double quote, record the preceding double quote with the same
 * backslash escaping on the same line. This supports plain and JSON-escaped
 * quoted local parts without rescanning the input.
 */
function quotedStarts(s: string): Int32Array | null {
  if (!s.includes('"')) return null;
  const result = new Int32Array(s.length).fill(-1);
  let previous = new Map<number, number>();
  let backslashes = 0;

  for (let i = 0; i < s.length; i++) {
    const c = s.charAt(i);
    if (c === '\n' || c === '\r') {
      previous = new Map<number, number>();
    } else if (c === '"') {
      const opening = previous.get(backslashes);
      if (opening !== undefined) result[i] = opening - backslashes;
      previous.set(backslashes, i);
    }
    backslashes = c === '\\' ? backslashes + 1 : 0;
  }
  return result;
}

function addEdit(edits: Edit[], view: View, start: number, end: number, replacement: string): void {
  edits.push({
    start: originalStart(view, start),
    end: originalEnd(view, end - 1),
    replacement,
  });
}

function isIpCharacter(c: string): boolean {
  return isAsciiLetter(c) || isDigit(c) || c === '.' || c === ':' || c === '-';
}

function domainMatchEnd(s: string, flags: Uint8Array, start: number): number {
  if (s.charAt(start) === '[') {
    let end = start + 1;
    let separator = false;
    while (end < s.length && isIpCharacter(s.charAt(end))) {
      const c = s.charAt(end);
      if (c === '.' || c === ':') separator = true;
      end++;
    }
    return separator && s.charAt(end) === ']' ? end + 1 : -1;
  }

  let limit = start;
  while (has(flags, limit, DOMAIN)) limit++;

  let matchEnd = -1;
  for (let i = start; i < limit; i++) {
    if (!has(flags, i, DOT)) continue;
    let end = i + 1;
    let letters = 0;
    let initial = true;
    while (end < limit && !has(flags, end, DOT)) {
      if (initial) {
        if (has(flags, end, LETTER)) {
          const code = s.charCodeAt(end);
          if (!(code >= 0xdc00 && code <= 0xdfff)) letters++;
        } else if (!has(flags, end, MARK)) {
          initial = false;
        }
      }
      end++;
    }
    if (i > start && letters >= 2) matchEnd = end;
    i = end - 1;
  }
  return matchEnd;
}

function mergePair(a: Edit, b: Edit): Edit {
  return {
    start: Math.min(a.start, b.start),
    end: Math.max(a.end, b.end),
    replacement:
      a.replacement === EMAIL_REDACTION || b.replacement === EMAIL_REDACTION
        ? EMAIL_REDACTION
        : STRIPE_REDACTION,
  };
}

function mergeSorted(left: Edit[], right: Edit[]): Edit[] {
  const merged: Edit[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    const l = left[i];
    const r = right[j];
    let next: Edit;
    if (l !== undefined && (r === undefined || l.start <= r.start)) {
      next = l;
      i++;
    } else if (r !== undefined) {
      next = r;
      j++;
    } else {
      break;
    }
    const last = merged[merged.length - 1];
    if (last !== undefined && next.start < last.end) {
      merged[merged.length - 1] = mergePair(last, next);
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

function applyEdits(input: string, edits: Edit[]): string {
  if (edits.length === 0) return input;
  const chunks: string[] = [];
  let copied = 0;
  for (const edit of edits) {
    chunks.push(input.slice(copied, edit.start), edit.replacement);
    copied = edit.end;
  }
  chunks.push(input.slice(copied));
  return chunks.join('');
}

function findEmails(view: View): Edit[] {
  const s = view.text;
  if (!s.includes('@')) return [];

  const flags = classify(s);
  const quotes = quotedStarts(s);
  const runs = new Int32Array(s.length);
  for (let i = 0; i < s.length; i++) {
    runs[i] = i > 0 && has(flags, i - 1, LOCAL) ? (runs[i - 1] ?? 0) : i;
  }

  const localStart = (i: number): number =>
    i > 0 && has(flags, i - 1, LOCAL) ? (runs[i - 1] ?? i) : i;

  const edits: Edit[] = [];

  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) !== 64) continue;

    let start = localStart(i);
    if (quotes !== null && i > 0 && s.charAt(i - 1) === '"') {
      const quoted = quotes[i - 1] ?? -1;
      if (quoted >= 0 && quoted < i - 1) start = localStart(quoted);
    }
    if (start === i) continue;

    const end = domainMatchEnd(s, flags, i + 1);
    if (end < 0) continue;

    let edit: Edit = {
      start: originalStart(view, start),
      end: originalEnd(view, end - 1),
      replacement: EMAIL_REDACTION,
    };
    // A quoted address can enclose an earlier candidate in its local part.
    while (edits.length > 0) {
      const last = edits[edits.length - 1];
      if (last === undefined || (edit.start >= last.end && edit.start >= last.start)) break;
      edits.pop();
      edit = mergePair(last, edit);
    }
    edits.push(edit);
  }
  return edits;
}

function findStripeIds(view: View): Edit[] {
  const s = view.text;
  if (!s.includes('_')) return [];

  const flags = classify(s);
  const edits: Edit[] = [];

  for (let i = 0; i < s.length; ) {
    if (!has(flags, i, WORD)) {
      i++;
      continue;
    }

    const start = i;
    let end = i;
    while (has(flags, end, WORD)) end++;
    i = end;

    let underscore = start;
    while (underscore < end && underscore - start <= 8 && isAsciiLetter(s.charAt(underscore))) {
      underscore++;
    }
    if (underscore === start || underscore >= end || s.charAt(underscore) !== '_') continue;
    if (!STRIPE_PREFIXES.has(s.slice(start, underscore).toLowerCase())) continue;

    const suffix = underscore + 1;
    if (suffix >= end || !has(flags, suffix, ALNUM)) continue;

    addEdit(edits, view, start, end, STRIPE_REDACTION);
  }
  return edits;
}

export function sanitizeErrorTrace(input: string): string {
  let emails: Edit[] = [];
  let stripe: Edit[] = [];
  for (const view of detectionViews(input)) {
    emails = mergeSorted(emails, findEmails(view));
    stripe = mergeSorted(stripe, findStripeIds(view));
  }
  return applyEdits(input, mergeSorted(emails, stripe));
}
