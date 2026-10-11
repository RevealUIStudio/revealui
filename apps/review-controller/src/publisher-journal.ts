import {
  publisherRecoveryLease,
  type ReviewControllerDatabase,
  reviewControllerPublisherJournal,
} from '@revealui/db/review-controller';
import { and, eq, notInArray, sql } from 'drizzle-orm';
import { publisherBranch } from './github-app-policy.js';
import { publisherFail, publisherSha } from './publisher-manifest.js';

export type PublisherStage =
  | 'prepared'
  | 'tree'
  | 'commit'
  | 'branch'
  | 'draft'
  | 'complete'
  | 'held';
export interface PublisherRecord {
  submissionKey: string;
  manifestSha256: string;
  branch: string;
  stage: PublisherStage;
  treeSha?: string;
  commitSha?: string;
  pullRequest?: number;
  errorCode?: string;
}
export interface PublisherJournal {
  ready(): Promise<void>;
  begin(value: PublisherRecord): Promise<{ owned: boolean; record: PublisherRecord }>;
  advance(previous: PublisherRecord, next: PublisherRecord): Promise<void>;
}
export function validatePublisherRecord(value: unknown): PublisherRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    publisherFail('publisher_invalid_journal');
  const row = value as Record<string, unknown>;
  if (
    Object.keys(row).some(
      (key) =>
        ![
          'submissionKey',
          'manifestSha256',
          'branch',
          'stage',
          'treeSha',
          'commitSha',
          'pullRequest',
          'errorCode',
        ].includes(key),
    ) ||
    typeof row.submissionKey !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.submissionKey) ||
    typeof row.manifestSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.manifestSha256) ||
    !publisherBranch(row.branch) ||
    typeof row.stage !== 'string' ||
    !['prepared', 'tree', 'commit', 'branch', 'draft', 'complete', 'held'].includes(
      String(row.stage),
    ) ||
    (row.treeSha !== undefined && !publisherSha(row.treeSha)) ||
    (row.commitSha !== undefined && !publisherSha(row.commitSha)) ||
    (row.pullRequest !== undefined &&
      !(Number.isSafeInteger(row.pullRequest) && Number(row.pullRequest) > 0)) ||
    (row.errorCode !== undefined &&
      !(typeof row.errorCode === 'string' && /^publisher_[a-z_]+$/.test(row.errorCode)))
  )
    publisherFail('publisher_invalid_journal');
  if (
    (['tree', 'commit', 'branch', 'draft', 'complete'].includes(String(row.stage)) &&
      !row.treeSha) ||
    (['commit', 'branch', 'draft', 'complete'].includes(String(row.stage)) && !row.commitSha) ||
    (['draft', 'complete'].includes(String(row.stage)) && !row.pullRequest) ||
    (row.stage === 'prepared' &&
      (row.treeSha !== undefined ||
        row.commitSha !== undefined ||
        row.pullRequest !== undefined)) ||
    (row.stage === 'tree' && (row.commitSha !== undefined || row.pullRequest !== undefined)) ||
    (['commit', 'branch'].includes(String(row.stage)) && row.pullRequest !== undefined) ||
    (row.commitSha !== undefined && row.treeSha === undefined) ||
    (row.pullRequest !== undefined && row.commitSha === undefined) ||
    (row.stage === 'held' && row.errorCode === undefined) ||
    (row.stage !== 'held' && row.errorCode !== undefined)
  )
    publisherFail('publisher_invalid_journal');
  return structuredClone(row) as unknown as PublisherRecord;
}
export function publisherAdvance(previous: PublisherRecord, next: PublisherRecord): void {
  validatePublisherRecord(previous);
  validatePublisherRecord(next);
  const stages: PublisherStage[] = ['prepared', 'tree', 'commit', 'branch', 'draft', 'complete'];
  if (
    previous.submissionKey !== next.submissionKey ||
    previous.manifestSha256 !== next.manifestSha256 ||
    previous.branch !== next.branch ||
    ['treeSha', 'commitSha', 'pullRequest'].some(
      (key) =>
        previous[key as keyof PublisherRecord] !== undefined &&
        previous[key as keyof PublisherRecord] !== next[key as keyof PublisherRecord],
    ) ||
    ['held', 'complete'].includes(previous.stage) ||
    (next.stage === 'held' &&
      ['treeSha', 'commitSha', 'pullRequest'].some(
        (key) => previous[key as keyof PublisherRecord] !== next[key as keyof PublisherRecord],
      )) ||
    (next.stage !== 'held' && stages.indexOf(next.stage) !== stages.indexOf(previous.stage) + 1)
  )
    publisherFail('publisher_journal_conflict');
}

/** Each CAS commits before the next API effect. Terminal evidence is immutable; incomplete effects hold replay. */
export class PostgresPublisherJournal implements PublisherJournal {
  constructor(
    private readonly db: Pick<
      ReviewControllerDatabase,
      'select' | 'insert' | 'update' | 'transaction' | 'execute'
    >,
  ) {}
  /** Before intake opens, under the runtime's exclusive database session lease.
   * A crash can occur after an API effect but before its CAS. Never reissue that
   * effect or manufacture missing facts; preserve the durable prefix as HOLD.
   */
  async recoverInterrupted(): Promise<number> {
    return this.db.transaction(async (transaction) => {
      const lease = await transaction
        .select({ owned: publisherRecoveryLease })
        .from(sql`pg_catalog.pg_roles`)
        .where(sql`rolname = current_user`);
      if (lease[0]?.owned !== true) publisherFail('publisher_runtime_already_active');
      const rows = await transaction
        .select()
        .from(reviewControllerPublisherJournal)
        .where(notInArray(reviewControllerPublisherJournal.stage, ['complete', 'held']));
      const journal = new PostgresPublisherJournal(transaction);
      for (const row of rows) {
        const previous = validatePublisherRecord(row.state);
        if (
          previous.submissionKey !== row.submissionKey ||
          previous.manifestSha256 !== row.manifestSha256 ||
          previous.stage !== row.stage
        )
          publisherFail('publisher_invalid_journal');
        await journal.advance(previous, {
          ...previous,
          stage: 'held',
          errorCode: 'publisher_execution_interrupted',
        });
      }
      return rows.length;
    });
  }
  async ready(): Promise<void> {
    await this.db
      .select({ key: reviewControllerPublisherJournal.submissionKey })
      .from(reviewControllerPublisherJournal)
      .limit(0);
  }
  async begin(input: PublisherRecord): Promise<{ owned: boolean; record: PublisherRecord }> {
    const value = validatePublisherRecord(input);
    if (value.stage !== 'prepared' || value.treeSha || value.commitSha || value.pullRequest)
      publisherFail('publisher_invalid_journal');
    const inserted = await this.db
      .insert(reviewControllerPublisherJournal)
      .values({
        submissionKey: value.submissionKey,
        manifestSha256: value.manifestSha256,
        stage: value.stage,
        state: value,
      })
      .onConflictDoNothing()
      .returning({ key: reviewControllerPublisherJournal.submissionKey });
    const [row] = await this.db
      .select()
      .from(reviewControllerPublisherJournal)
      .where(eq(reviewControllerPublisherJournal.submissionKey, value.submissionKey))
      .limit(1);
    if (!row) publisherFail('publisher_invalid_journal');
    const record = validatePublisherRecord(row.state);
    if (
      record.submissionKey !== value.submissionKey ||
      record.manifestSha256 !== row.manifestSha256 ||
      record.stage !== row.stage
    )
      publisherFail('publisher_invalid_journal');
    if (record.manifestSha256 !== value.manifestSha256)
      publisherFail('publisher_submission_conflict');
    return { owned: inserted.length === 1, record };
  }
  async advance(previous: PublisherRecord, next: PublisherRecord): Promise<void> {
    publisherAdvance(previous, next);
    const updated = await this.db
      .update(reviewControllerPublisherJournal)
      .set({ state: next, stage: next.stage, updatedAt: new Date() })
      .where(
        and(
          eq(reviewControllerPublisherJournal.submissionKey, previous.submissionKey),
          eq(reviewControllerPublisherJournal.state, previous),
        ),
      )
      .returning({ key: reviewControllerPublisherJournal.submissionKey });
    if (updated.length !== 1) publisherFail('publisher_journal_conflict');
  }
}
