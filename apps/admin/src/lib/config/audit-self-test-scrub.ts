/**
 * GAP-338: the Sentry fingerprint of the admin audit self-test failure event,
 * and the scrub applied to it in beforeSend. Kept free of imports so the edge
 * and client Sentry configs can load it.
 */

export const AUDIT_SELF_TEST_FINGERPRINT = 'admin-audit-self-test-failed';

interface ScrubbableEvent {
  fingerprint?: string[];
  request?: unknown;
  user?: unknown;
  breadcrumbs?: unknown;
  extra?: unknown;
  contexts?: Record<string, unknown>;
  server_name?: unknown;
}

/** Contexts the SDK adds on its own and that carry no request or user data. */
const KEPT_CONTEXTS = new Set([
  'trace',
  'runtime',
  'os',
  'app',
  'device',
  'culture',
  'cloud_resource',
]);

export function isAuditSelfTestEvent(event: { fingerprint?: string[] }): boolean {
  return event.fingerprint?.length === 1 && event.fingerprint[0] === AUDIT_SELF_TEST_FINGERPRINT;
}

/**
 * Drop request data, the user, breadcrumbs, extra data and the server name,
 * and keep only the allowlisted contexts. Tags and the message stay.
 */
export function scrubAuditSelfTestEvent<T extends ScrubbableEvent>(event: T): T {
  event.request = undefined;
  event.user = undefined;
  event.breadcrumbs = undefined;
  event.extra = undefined;
  event.server_name = undefined;
  if (event.contexts) {
    const kept: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(event.contexts)) {
      if (KEPT_CONTEXTS.has(name)) kept[name] = value;
    }
    event.contexts = kept;
  }
  return event;
}
