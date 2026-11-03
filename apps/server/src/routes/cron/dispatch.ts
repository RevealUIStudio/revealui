/**
 * Cron Dispatcher
 *
 * Consolidates all cron jobs into a single endpoint for Vercel Hobby plan
 * (limited to 1 cron per day). Runs each handler sequentially and
 * aggregates results.
 *
 * Vercel platform crons GET /api/cron/dispatch (daily at 06:00 UTC) and send
 * Authorization: Bearer CRON_SECRET. Manual / WSL invocation remains
 * POST /api/cron/dispatch with X-Cron-Secret: REVEALUI_CRON_SECRET.
 *
 * Dispatch accepts either token (timing-safe, fail-closed), including the
 * `*_PREVIOUS` overlap vars during rotation. Sub-jobs are always invoked
 * with X-Cron-Secret set to the current REVEALUI_CRON_SECRET (never previous).
 */

import { logger } from '@revealui/core/observability/logger';
import * as Sentry from '@sentry/node';
import { Hono } from 'hono';
import {
  currentRevealuiCronSecret,
  revealuiCronSecretMatches,
  vercelCronSecretMatches,
} from '../../lib/cron-auth.js';
import {
  type CronJobOutcome,
  classifyCronJobOutcome,
  dispatchMonitorConfig,
  jobMonitorConfig,
  jobMonitorSlug,
  MONITORED_JOB_NAMES,
  missingRequiredCronJobs,
  resolveDispatchMonitorSlug,
  sentryCronEnabled,
} from '../../lib/cron-sentry-monitors.js';
import billingApp from '../billing.js';
import admissionPaidPendingExpireApp from './admission-paid-pending-expire.js';
import admissionWaitlistDrainApp from './admission-waitlist-drain.js';
import billingReadinessApp from './billing-readiness.js';
import cleanupApp from './cleanup.js';
import cogsBreakerApp from './cogs-breaker.js';
import drainUnreconciledApp from './drain-unreconciled.js';
import jobsSafetyNetApp from './jobs-safety-net.js';
import lifecycleEmailsApp from './lifecycle-emails.js';
import marginSnapshotApp from './margin-snapshot.js';
import marketplacePayoutsApp from './marketplace-payouts.js';
import publishScheduledApp from './publish-scheduled.js';
import reconcileCustomersApp from './reconcile-customers.js';
import reconcileEntitlementsApp from './reconcile-entitlements.js';
import reconcileStripeSubscriptionsApp from './reconcile-stripe-subscriptions.js';
import reconcileSubscriptionsApp from './reconcile-subscriptions.js';
import revmarketPayoutsApp from './revmarket-payouts.js';
import sweepGracePeriodsApp from './sweep-grace-periods.js';
import uptimeCheckApp from './uptime-check.js';

const app = new Hono();

const BEARER_PREFIX = 'Bearer ';

interface JobResult {
  name: string;
  status: number;
  body: unknown;
  durationMs: number;
  outcome: CronJobOutcome;
}

class CronJobResponseError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    jobName: string,
  ) {
    super(`Cron job ${jobName} did not complete successfully (HTTP ${status})`);
  }
}

class CronDispatchFailure extends Error {
  constructor(readonly response: Response) {
    super('Cron dispatch did not complete all jobs successfully');
  }
}

function extractCronToken(c: {
  req: { header: (name: string) => string | undefined };
}): string | undefined {
  const headerSecret = c.req.header('X-Cron-Secret') || c.req.header('x-cron-secret');
  if (headerSecret) return headerSecret;

  const authorization = c.req.header('Authorization') || c.req.header('authorization');
  if (!authorization?.startsWith(BEARER_PREFIX)) return undefined;
  const token = authorization.slice(BEARER_PREFIX.length);
  return token.length > 0 ? token : undefined;
}

function authorizeCronDispatch(c: {
  req: { header: (name: string) => string | undefined };
}): boolean {
  const provided = extractCronToken(c);
  if (!provided) return false;
  return revealuiCronSecretMatches(provided) || vercelCronSecretMatches(provided);
}

/** Max characters of a non-JSON sub-job body included in the dispatch error. */
const JOB_RESPONSE_SNIPPET_CHARS = 200;

/**
 * Read a sub-job body as JSON. Do not call res.json() on this response:
 * a plain-text 404 ("404 Not Found") parses the leading digits and then throws
 * "Unexpected non-whitespace character after JSON at position 4".
 */
async function readJsonJobBody(res: Response, jobName: string): Promise<unknown> {
  const status = res.status;
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  const text = await res.text();
  const snippet = text.slice(0, JOB_RESPONSE_SNIPPET_CHARS);
  if (!contentType.includes('application/json')) {
    throw new Error(
      `expected application/json from ${jobName}, got status ${status} content-type ${contentType || '(none)'} body ${snippet}`,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (parseErr) {
    const detail = parseErr instanceof Error ? parseErr.message : String(parseErr);
    throw new Error(
      `json parse failed for ${jobName} (status ${status}): ${detail}; body ${snippet}`,
    );
  }
}

const JOBS = [
  // drain-unreconciled runs first so any failed webhook replays land back in
  // the accounting DB before billing-readiness evaluates price parity and
  // sweep-grace-periods transitions past_due → expired.
  { name: 'drain-unreconciled', app: drainUnreconciledApp, path: '/drain-unreconciled' },
  // reconcile-subscriptions follows so any drift we detect (e.g. Stripe says
  // past_due, we say active) surfaces in logs before sweep-grace-periods
  // acts on our stored state.
  {
    name: 'reconcile-subscriptions',
    app: reconcileSubscriptionsApp,
    path: '/reconcile-subscriptions',
  },
  // reconcile-customers follows reconcile-subscriptions so the Stripe→local
  // walk runs while reconcile-subscriptions' drift logs are still adjacent
  // in the dispatcher output. Surface 10 Gap B / GAP-143 — alert-only orphan
  // detection. Writes rows to `unreconciledWebhooks` keyed by
  // `cron-orphan:<customerId>`; the next dispatcher tick's
  // `drain-unreconciled` will see them with a `customer.orphaned` event_type
  // (which it cannot replay — drain-unreconciled is signature-bound to real
  // Stripe events, so these rows surface to ops via the dashboard / aged
  // alert path).
  { name: 'reconcile-customers', app: reconcileCustomersApp, path: '/reconcile-customers' },
  // reconcile-stripe-subscriptions walks Stripe subscriptions INWARD and flags
  // any LIVE sub with no `accountSubscriptions` row — hosted entitlement state
  // that was never created (e.g. a checkout.session.completed webhook that
  // failed during an outage), which the OUTWARD-walking crons cannot see.
  // Alert-only: writes `subscription.unsynced` rows to `unreconciledWebhooks`.
  {
    name: 'reconcile-stripe-subscriptions',
    app: reconcileStripeSubscriptionsApp,
    path: '/reconcile-stripe-subscriptions',
  },
  { name: 'billing-readiness', app: billingReadinessApp, path: '/billing-readiness' },
  { name: 'publish-scheduled', app: publishScheduledApp, path: '/publish-scheduled' },
  { name: 'sweep-grace-periods', app: sweepGracePeriodsApp, path: '/sweep-grace-periods' },
  // reconcile-entitlements (GAP-356 F4) checks the one invariant none of the
  // crons above cover: a healthy, FRESH subscription (or an active license) MUST
  // have a matching `account_entitlements` row. Alerts on drift; heals upward
  // from the local subscription row.
  //
  // It runs AFTER sweep-grace-periods on purpose. All ~13 jobs share ONE 30s
  // function (Vercel Hobby allows a single daily cron), so a job that overruns
  // starves every job behind it. sweep-grace-periods is the cron that EXPIRES
  // access for non-payers; letting a healer that GRANTS access run ahead of the
  // revoker means a bad day for the healer becomes a free-access day for
  // everyone who stopped paying. Revoke first, then heal.
  //
  // Running after the sweep also means this job sees the sweep's own
  // expirations, so it will not re-grant what was just expired: the sweep sets
  // account_subscriptions.status = 'expired', which fails the healthy check.
  {
    name: 'reconcile-entitlements',
    app: reconcileEntitlementsApp,
    path: '/reconcile-entitlements',
  },
  { name: 'marketplace-payouts', app: marketplacePayoutsApp, path: '/marketplace-payouts' },
  // Revmarket publisher pay. Monday UTC inside this Hobby dispatcher
  // (REVMARKET_PAYOUT_FORCE=1 overrides). Not a second vercel.json cron.
  { name: 'revmarket-payouts', app: revmarketPayoutsApp, path: '/revmarket-payouts' },
  { name: 'cleanup', app: cleanupApp, path: '/cleanup' },
  // GAP-256 PR-2: margin snapshot (free/paid COGS + MRR daily). No-op unless
  // MARGIN_SNAPSHOT_CRON_ENABLED=true. Runs via this single Hobby cron path
  // (not a second vercel.json cron entry).
  { name: 'margin-snapshot', app: marginSnapshotApp, path: '/margin-snapshot' },
  { name: 'cogs-breaker', app: cogsBreakerApp, path: '/cogs-breaker' },
  // GAP-256 PR-8: waitlist drain + unpaid paid-pending reclaim. No-op unless
  // ADMISSION_WAITLIST_DRAIN_ENABLED / ADMISSION_PAID_PENDING_EXPIRE_ENABLED.
  // Same Hobby dispatcher as snapshot (not extra vercel.json crons).
  {
    name: 'admission-waitlist-drain',
    app: admissionWaitlistDrainApp,
    path: '/admission-waitlist-drain',
  },
  {
    name: 'admission-paid-pending-expire',
    app: admissionPaidPendingExpireApp,
    path: '/admission-paid-pending-expire',
  },
  // lifecycle-emails evaluates onboarding day-0/day-1/day-7 sends for Pro/Max.
  // Hosted test arms when the Gmail mailbox path is present; production stays
  // disarmed unless LIFECYCLE_EMAILS_ENABLED=true. Missing mailbox fails closed.
  { name: 'lifecycle-emails', app: lifecycleEmailsApp, path: '/lifecycle-emails' },
  { name: 'uptime-check', app: uptimeCheckApp, path: '/uptime-check' },
  { name: 'jobs-safety-net', app: jobsSafetyNetApp, path: '/jobs-safety-net' },
  // report-agent-overage emits previous-cycle agent_task_overage to Stripe
  // Billing Meters via protectedStripe.billing.meterEvents.create. Idempotent
  // per (userId, prevCycle) so daily firings collapse to one charge per cycle.
  // No-op until STRIPE_AGENT_OVERAGE_PRICE_ID + STRIPE_AGENT_METER_EVENT_NAME
  // are set AND active subscriptions carry the metered item.
  { name: 'report-agent-overage', app: billingApp, path: '/report-agent-overage' },
];

app.on(['GET', 'POST'], '/dispatch', async (c) => {
  if (!authorizeCronDispatch(c)) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const runDispatch = async (): Promise<Response> => {
    logger.info('[cron-dispatch] Starting consolidated cron run');

    const results: JobResult[] = [];
    const fanoutSecret = currentRevealuiCronSecret();
    const fanoutHeaders: Record<string, string> = fanoutSecret
      ? { 'X-Cron-Secret': fanoutSecret }
      : {};

    for (const job of JOBS) {
      const start = Date.now();
      try {
        const runJob = async () => {
          const req = new Request(`http://localhost${job.path}`, {
            method: 'POST',
            headers: fanoutHeaders,
          });
          const res = await job.app.fetch(req);
          const body = await readJsonJobBody(res, job.name);
          const outcome = classifyCronJobOutcome(
            res.status,
            body,
            MONITORED_JOB_NAMES.has(job.name),
          );
          if (outcome === 'error') throw new CronJobResponseError(res.status, body, job.name);
          return { res, body, outcome };
        };
        const { res, body, outcome } =
          sentryCronEnabled() && MONITORED_JOB_NAMES.has(job.name)
            ? await Sentry.withMonitor(jobMonitorSlug(job.name), runJob, jobMonitorConfig)
            : await runJob();
        results.push({
          name: job.name,
          status: res.status,
          body,
          outcome,
          durationMs: Date.now() - start,
        });
        logger.info(`[cron-dispatch] ${job.name}: ${res.status} (${Date.now() - start}ms)`);
      } catch (err) {
        const durationMs = Date.now() - start;
        const message = err instanceof Error ? err.message : String(err);
        results.push({
          name: job.name,
          status: err instanceof CronJobResponseError ? err.status : 500,
          body: err instanceof CronJobResponseError ? err.body : { error: message },
          durationMs,
          outcome: 'error',
        });
        logger.error(`[cron-dispatch] ${job.name} failed: ${message} (${durationMs}ms)`);
      }
    }

    for (const name of missingRequiredCronJobs(results.map((result) => result.name))) {
      results.push({
        name,
        status: 500,
        body: { error: 'Required cron job was not dispatched' },
        durationMs: 0,
        outcome: 'error',
      });
    }
    const failed = results.filter((r) => r.outcome === 'error');
    const totalMs = results.reduce((sum, r) => sum + r.durationMs, 0);

    logger.info(
      `[cron-dispatch] Complete: ${results.length} jobs, ${failed.length} failed, ${totalMs}ms total`,
    );

    const response = c.json(
      {
        status: failed.length === 0 ? 'ok' : 'partial',
        jobs: results.length,
        failed: failed.length,
        totalMs,
        results,
        dispatchedAt: new Date().toISOString(),
      },
      failed.length === 0 ? 200 : 503,
    );
    // withMonitor marks resolved callbacks as OK, regardless of HTTP status.
    if (failed.length > 0) throw new CronDispatchFailure(response);
    return response;
  };

  try {
    if (!sentryCronEnabled()) return await runDispatch();
    return await Sentry.withMonitor(
      resolveDispatchMonitorSlug(),
      runDispatch,
      dispatchMonitorConfig,
    );
  } catch (err) {
    if (err instanceof CronDispatchFailure) return err.response;
    throw err;
  }
});

export default app;
