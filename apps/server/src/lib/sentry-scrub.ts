/**
 * Sentry event hygiene shared by the Vercel entry (index.ts) and the Fly worker
 * (worker.ts); both call sentryHygieneOptions() in their Sentry.init.
 *
 * What is removed, exactly. A request URL query string, cookie or body can hold
 * user input (a CRM search term, a session cookie, contact names and emails).
 * In error events and in transactions:
 * - request.query_string, request.cookies and request.data are dropped;
 * - request.headers keeps only an allowlist (SAFE_HEADERS); every other header,
 *   cookie and authorization included, is dropped; referer keeps no query;
 * - the query is cut from request.url, extra.url, the transaction name and
 *   span descriptions;
 * - in the trace context, every span and every breadcrumb, http.query,
 *   url.query, http.request.body* and http.request.cookie* are deleted, the
 *   query is cut from http.url, http.target, url.full and url, and
 *   http.request.header.* and http.response.header.* keep only allowlisted
 *   names (referer without its query).
 * Console breadcrumbs are dropped (console text can carry full URLs and query
 * parameters), and the http integration is told not to capture request bodies.
 * A scrub that throws drops the event instead of sending it unscrubbed.
 *
 * Not covered: exception messages and other free text a caller puts in an
 * event (for example a driver message that echoes query parameters), custom
 * extra keys other than extra.url, and anything the SDK adds under another
 * key. Plain string handling only (indexOf, no regex).
 */

import type { Breadcrumb, ErrorEvent, Event, NodeOptions } from '@sentry/node';
import * as Sentry from '@sentry/node';

type TransactionEvent = Parameters<NonNullable<NodeOptions['beforeSendTransaction']>>[0];

/** Request and response headers that may be sent (lower case). Everything else is dropped. */
const SAFE_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'content-length',
  'content-type',
  'host',
  'referer',
  'user-agent',
]);
/** The same names as span attributes: http.request.header.user_agent. */
const SAFE_HEADER_ATTRIBUTES = new Set([...SAFE_HEADERS].map((name) => name.split('-').join('_')));
const REQUEST_HEADER_PREFIX = 'http.request.header.';
const RESPONSE_HEADER_PREFIX = 'http.response.header.';
/** Attribute prefixes deleted outright: request bodies and cookies. */
const DROPPED_PREFIXES = ['http.request.body', 'http.request.cookie'] as const;
/** Span and trace attributes that hold only the query string. */
const QUERY_ATTRIBUTES = ['http.query', 'url.query'] as const;
/** Span and trace attributes that hold a URL or target that may carry a query string. */
const URL_ATTRIBUTES = ['http.url', 'http.target', 'url.full', 'url'] as const;

/** The text before the first '?', or the value unchanged when it is not a string. */
export function stripQuery<T>(value: T): T {
  if (typeof value !== 'string') return value;
  const at = value.indexOf('?');
  return (at === -1 ? value : value.slice(0, at)) as T;
}

function scrubAttributes(data: Record<string, unknown> | undefined): void {
  if (!data) return;
  for (const key of QUERY_ATTRIBUTES) delete data[key];
  for (const key of URL_ATTRIBUTES) {
    if (key in data) data[key] = stripQuery(data[key]);
  }
  for (const key of Object.keys(data)) {
    if (DROPPED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      delete data[key];
      continue;
    }
    const prefix = [REQUEST_HEADER_PREFIX, RESPONSE_HEADER_PREFIX].find((p) => key.startsWith(p));
    if (!prefix) continue;
    const name = key.slice(prefix.length);
    if (!SAFE_HEADER_ATTRIBUTES.has(name)) delete data[key];
    else if (name === 'referer') data[key] = stripQuery(data[key]);
  }
}

function safeHeaders(headers: Record<string, string>): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (!SAFE_HEADERS.has(lower)) continue;
    // The page that made the request can hold a search term in its own query string.
    safe[name] = lower === 'referer' ? stripQuery(value) : value;
  }
  return safe;
}

/** Applies the scrub described at the top of this file to an event, in place. */
export function scrubEvent<T extends Event>(event: T): T {
  if (event.request) {
    const {
      query_string: _queryString,
      cookies: _cookies,
      data: _data,
      headers,
      ...request
    } = event.request;
    event.request = {
      ...request,
      ...(request.url !== undefined && { url: stripQuery(request.url) }),
      ...(headers && { headers: safeHeaders(headers) }),
    };
  }
  if (event.extra && 'url' in event.extra) event.extra.url = stripQuery(event.extra.url);
  if (event.transaction !== undefined) event.transaction = stripQuery(event.transaction);
  scrubAttributes(event.contexts?.trace?.data);
  for (const span of event.spans ?? []) {
    scrubAttributes(span.data);
    if (span.description !== undefined) span.description = stripQuery(span.description);
  }
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.filter((crumb) => crumb.category !== 'console');
    for (const breadcrumb of event.breadcrumbs) scrubAttributes(breadcrumb.data);
  }
  return event;
}

/** beforeSend: no error events outside production; scrubbed events in production; drop on failure. */
export function sentryBeforeSend(event: ErrorEvent): ErrorEvent | null {
  if (process.env.NODE_ENV !== 'production') return null;
  try {
    return scrubEvent(event);
  } catch {
    return null;
  }
}

/** beforeSendTransaction: every sampled transaction is scrubbed before it is sent; drop on failure. */
export function sentryBeforeSendTransaction(event: TransactionEvent): TransactionEvent | null {
  try {
    return scrubEvent(event);
  } catch {
    return null;
  }
}

/** beforeBreadcrumb: console breadcrumbs are dropped, the rest are scrubbed; drop on failure. */
export function sentryBeforeBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  try {
    if (breadcrumb.category === 'console') return null;
    scrubAttributes(breadcrumb.data);
    return breadcrumb;
  } catch {
    return null;
  }
}

/** The Sentry.init options that apply the scrub; spread them into the init call. */
export function sentryHygieneOptions(): Pick<
  NodeOptions,
  'beforeSend' | 'beforeSendTransaction' | 'beforeBreadcrumb' | 'integrations'
> {
  return {
    beforeSend: sentryBeforeSend,
    beforeSendTransaction: sentryBeforeSendTransaction,
    beforeBreadcrumb: sentryBeforeBreadcrumb,
    integrations: [Sentry.httpIntegration({ maxIncomingRequestBodySize: 'none' })],
  };
}
