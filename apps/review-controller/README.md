# Review controller

This is a separately deployed RevealUI service for GitHub review-receipt
admission. It must remain isolated from `apps/server`, the agent daemon, the
license signer, and PR-controlled Actions.

## Implemented stage

The service authenticates GitHub webhook deliveries using the raw-body HMAC
signature, restricts intake to one configured repository and App installation,
and writes each delivery to a Postgres inbox before acknowledging it. The
delivery ID is unique, so GitHub retries are idempotent. A database outage
returns 503 and allows GitHub to retry. The inbox supports expiring, fenced
claims, bounded webhook retries, and a worker with graceful shutdown. For PR,
review, check-run, check-suite, and merge-group deliveries, the worker obtains
a fresh GitHub App token scoped to this repository, fetches current PR files,
base/head trees, and exact-head check runs, then appends a shadow observation.
Manifests include rename/deletion and file-mode evidence; check observations
retain GitHub check-run and check-suite IDs. The shared security classifier
records its version and matched old/new paths for renames. The controller also
fetches changed regular-file and symlink blobs from those exact trees, verifies
Git object identities, and resolves changed symlink targets within the matching
tree for security-path classification. Escaping, dangling, and chained symlinks,
binary content, and invalid UTF-8 fail closed. Review input is capped at
256 files, 1 MiB per blob, and 8 MiB of unique blob content. Deterministic
unsupported inputs receive a terminal inbox classification. Source text stays
in worker memory and is not sent to a model provider by this service. A bounded
four-snapshot cache binds content to the base/head and head repository identity while
refreshing PR state and check runs for each delivery. GitHub rate-limit reset
headers defer retries, and the worker stops making API calls until that reset.
The separate Trusted Reviewer workflow runs only protected-base code and fetches
pull-request files as data through a dedicated, narrowly scoped reviewer App.
It submits an explicit native review pinned to the complete head SHA, base SHA,
manifest digest, head repository identity, configured model and policy, and
review-contract digest in a version 3 binding.
The controller accepts only the configured reviewer App identity and that exact
binding. Public reviews contain fixed verdict summaries and neutral finding
markers plus a private evidence digest; model prose and source details are never
published in the review body. The reviewer first sends its complete assessments
and decision to `POST /review/evidence/submit` on the configured HTTPS controller
origin. Both evidence submission and lookup require a reviewer App JWT; GitHub
verifies that JWT and the controller requires the configured reviewer App ID.
Caller-decoded claims and installation tokens do not authorize this endpoint.
The controller fetches the current snapshot, checks the binding and acceptance
contract, and persists the evidence in the existing durable Postgres inbox before
returning its digest. Storage or authentication outages cannot produce an
acknowledgement or native approval. No separate evidence queue or database is
introduced. Evidence lookup uses `GET /review/evidence/:digest` with the same
App authentication. Its semantic JSON digest survives JSONB object-key
normalization while preserving ordered review samples. Findings and assessments
remain private; access is restricted to the isolated controller and reviewer.

Each review lens receives the complete changed-source context. The maintained
model profile supports `gpt-6.1-sol`, limits serialized context to 2 MiB, requires
an exact input count of at most 524,288 tokens, and reserves 32,768 tokens for
reasoning and output (`apps/review-controller/src/trusted-review-contract.ts:26`).
The reviewer sends the same model, instructions, source input, reasoning,
disabled tools, output schema, and disabled truncation to the Responses input
token-count endpoint and generation endpoint; generation adds its output budget
and disables storage (`apps/review-controller/src/trusted-reviewer.ts:263`).
Unsupported models, unavailable or malformed counts, over-budget inputs,
response failures, and the twelve-minute execution deadline produce a private
HOLD rather than approval (`apps/review-controller/src/trusted-reviewer.ts:209`).
The model profile and counting contract are included in the review-contract
digest, so older approvals cannot satisfy a changed contract
(`apps/review-controller/src/trusted-review-contract.ts:70`).

The protected reviewer workflow first plans eligible open, ready PR numbers
using only its reviewer App. Each PR then runs in a separate job with a
forty-minute timeout; at most two run concurrently (`.github/workflows/trusted-reviewer.yml:16`).
The planner rejects duplicate or malformed numbers and inventories above its
64-PR capacity rather than silently dropping work. Event-triggered reviews also
recheck current open/draft state (`apps/review-controller/src/trusted-reviewer-run.ts:17`).
Planning does not receive the model-provider credential; only the review jobs
receive it (`.github/workflows/trusted-reviewer.yml:16`).

The observation store prioritizes a same-head non-approving review in one
database read, so later check snapshots or replayed approvals
cannot evict a rejection from receipt evaluation. Before signing, the controller
rechecks the selected native review against GitHub: reviewer identity, exact
revision, submission timestamp, body digest, approval state, and absence of
inline findings must still match. Missing, dismissed, changed, or non-approving
review evidence cannot reuse a cached approval. The protected gate independently
rechecks native review evidence and treats a same-head `CHANGES_REQUESTED`,
`DISMISSED`, or `COMMENTED` review by a signed reviewer as a denial, including
a review without
a verdict marker. Private evidence must be available, have the expected digest,
and satisfy the current contract before an approving App review is eligible.

The observed Codex GitHub integration can report a clean run as an issue
comment containing only an abbreviated commit SHA, and can submit findings as
a `COMMENTED` pull-request review. Neither is an explicit approving verdict
bound to the full head SHA. The controller therefore keeps these results
ineligible, even when all required checks pass. The separate Trusted Reviewer
provides the explicit App review and private evidence contract. Issue #3087
tracks validating it with live quality tests, positive and negative hosted
shadow evidence, and the protected-base rollout before owner-gate cutover.

When `REVIEW_RECEIPT_MODE=shadow` is configured, a review delivery with an
approving trusted-reviewer observation also runs the receipt evaluator. It resolves
configured check selectors by stable check name and GitHub App ID to the
current exact-head run and suite IDs, then fetches the PR again and requires
its head/base and head repository identity to remain unchanged while collecting GitHub's merge-candidate
tree; the fresh PR must still be open, ready, and mergeable. The evaluator
signs in memory and appends only eligibility, receipt ID,
and envelope digest metadata to the shadow observation. It never stores the
envelope, publishes a check, or requests a merge. Missing, duplicate, running,
or failed check evidence leaves the candidate ineligible.

Publication requires the complete Trusted Reviewer policy and distinct, valid
controller and reviewer App IDs
(`apps/review-controller/src/receipt-policy.ts:97`). The producer requires the
configured reviewer identity and private evidence binding before publication
(`apps/review-controller/src/receipt-evaluator.ts:48`,
`apps/review-controller/src/receipt-evaluator.ts:60`). Legacy subscription
observations remain available in shadow mode for diagnostics; they cannot
authorize published receipts or automated admission. The protected gate accepts
only the trusted reviewer App system
(`scripts/validate/security-review-gate.cjs:211`).

`REVIEW_RECEIPT_MODE=publish` uses the same evaluator, then appends an eligible
signed envelope to the immutable receipt store before publishing the App-owned
`RevealUI Receipt` success check with the canonical envelope in its summary.
If evaluation is ineligible, it publishes a failed receipt check. A storage or
GitHub publication error fails the webhook delivery for retry; storage failure
can never produce a success check. The signed envelope is removed before the
shadow observation is persisted. This mode does not request merges or bypass
branch protection, and the existing owner gate remains authoritative until a
separately reviewed policy cutover.

Before publishing a success check, the controller also inserts an idempotent
receipt-expiration job into that same durable inbox, due at the signed receipt's
`expiresAt`. On startup it restores missing jobs from the latest immutable
receipt per pull request. When due, the worker confirms the receipt is still the
latest one, reads the live PR, and fails the App-owned check if the PR remains
open. A superseded receipt job is a no-op; a closed PR needs no admission check.
Expiration work retries beyond the ordinary webhook attempt limit so a
temporary GitHub or database outage cannot silently turn an old success green
forever. This uses the existing worker queue and does not create a separate
scheduler or model-review path. New review/check evidence is still evaluated by
the existing signed GitHub webhook flow.

Receipt evaluation does not call a hosted model API. The controller has no
model API credentials or model-call path. The separate Trusted Reviewer uses
the OpenAI Responses API and requires an approved API project and credential;
a ChatGPT subscription alone does not provision those credentials.
The approved project must be configured as `REVEALFLEET_REVIEW_OPENAI_PROJECT_ID`;
the runner sends its project ID on every model request and rejects malformed
credential values before constructing authorization headers.
Its maintained review contract requires ten checklist assessments, confidence
of at least 0.9, no missing-context needs, and three fresh review lenses.
Any finding or request for changes vetoes approval immediately. Only uncertain
assessments are retried, at most three attempts per lens. Malformed, refused,
incomplete, oversized, or unexpected tool output cannot approve. The transport
explicitly disables tools and provider response storage. Three model contexts
are not three independent GitHub reviewer identities. The receipt policy still
requires its configured App identity and the mandatory exact-head checks.
Changes to the prompt, schema, lenses, or acceptance contract change the bound
contract digest and invalidate older review evidence. Valid unfinished
assessment prefixes and missing-context needs from uncertainty or transport
failures are retained as private HOLD evidence through the same durable inbox
before the reviewer reports failure. HOLD evidence cannot clear a receipt or
stand in for a completed approval. Uncertainty, transport failure, and evidence
storage outages never produce a native approval or rejection by themselves.
Authenticated HOLD diagnostics retain their original immutable binding when the
PR advances, closes, becomes draft, or its new snapshot exceeds review limits.
The intake validates upstream PR metadata scope and the original head repository (`src/app.ts:85`)
against protected configuration; it does not load or rebind the new snapshot
(`apps/review-controller/src/app.ts:85`). Historical HOLD remains private and
cannot authorize a native review, receipt, or idempotency result. Final approval
and rejection evidence still require the current complete snapshot.

After transient recovery, a fresh qualified review may approve the same head;
a recorded explicit adverse review remains subject to the absorbing denial
policy.

The existing security gate and branch protections remain authoritative while
the migration is validated. The target is routine PR admission through trusted
review and controller-signed receipts, with the owner signing key reserved for
explicit recovery. Issue #3087 tracks hosted evidence and cutover readiness.

The shared receipt store is append-only; shadow evaluation does not store its
signed envelope. In publish mode the fixed-output App check-run writer places
the canonical envelope in the App-authored check summary after persistence.
The signed `revealfleet-review-receipt/v2` envelope binds both the upstream
repository and the exact head repository ID/name. Version 1 receipts and
previous reviewer bindings cannot authorize this implementation. Controller,
reviewer, shared verifier, and protected gate must roll out together in shadow
mode; collect fresh evidence and receipts before enabling enforcement.
The base-trusted security gate can verify that check in shadow mode against
current PR and required-check evidence, while continuing to enforce the
existing owner gate. The runtime publisher does not request merges. Merge-queue
candidate admission and the protected-gate/ruleset cutover remain unimplemented;
the existing security gate remains authoritative until those stages are
complete and reviewed.

The production Dockerfile assembles a pnpm production deployment and keeps
only the PostgreSQL driver external to the self-contained controller bundle.
The existing Docker workflow builds this image for relevant pull requests
without publishing it; its required summary fails if the image build fails.
Deploy the Fly app from the monorepo root using
`fly deploy --config apps/review-controller/fly.toml --dockerfile apps/review-controller/Dockerfile --ha=false --remote-only` so the
Docker build context contains the workspace packages copied by that Dockerfile.
Fly resolves the config's Dockerfile path relative to the config directory;
the explicit deploy flag selects that file from the monorepo root. CI builds
the same Dockerfile. The `--ha=false` flag prevents Fly's default spare worker
on first deploy; verify the app has exactly one machine before accepting webhooks.
Keep the App
webhook inactive until the deployed service passes both `/health/live` and
`/health/ready`; activate it only for the isolated shadow rollout.
The webhook endpoint acknowledges a signed GitHub App `ping` for the configured
App ID without adding it to the review-event inbox. A successful ping verifies
delivery to the endpoint; it does not establish receipt evaluation readiness.
Other authenticated lifecycle deliveries and irrelevant actions, such as
`check_run.created`, are acknowledged only after App installation and repository
scope checks; they do not enter the inbox.
The worker stores bounded GitHub API error codes on retries for diagnosis;
untyped exception text remains excluded from the database.

## Isolation contract

The controller and Trusted Reviewer authenticate as separate GitHub Apps.
Neither requires a dedicated GitHub user or a public fork. Publisher identity
and signing are a separate maintained boundary; these Apps never receive
Contents write permission or the owner's private signing key. Machine-user
identity is excluded. Publishing fork ownership is deferred; same-repository
App review and controller shadow validation do not require a publishing fork.

### Isolated App publisher: local implementation, activation held

The separate publisher library creates no service, database or client when
imported (`src/publisher-library.ts:1`). Its maintained client creates a commit
with tree, parent and manifest digest only; it supplies no custom author,
committer or signature (`src/github-app.ts:297`). This matches GitHub's
[documented bot signature requirements](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification).
The publisher then requires the exact configured bot identity and native verified
signature on readback (`src/github-app.ts:315`); synthetic results do not establish
live GitHub signing acceptance.

Publication uses an immutable bounded manifest and a durable journal with
compare-and-swap stages (`src/publisher.ts:96`). The manifest binds the base tree
and complete intended candidate tree; reconstructed remote metadata must match
before source object upload (`src/publisher-manifest.ts:81`). It creates a new publishing branch
and a draft PR, with no merge, queue, review, check, administration or existing-ref
write capability (`src/github-app-policy.ts:1`). Incomplete operations hold for
maintained recovery; an uncertain remote effect is never blindly retried
(`src/publisher.ts:110`).

Completed and held journal records are immutable (`src/publisher-journal.ts:99`).
Completed replay revalidates current remote objects without journal writes; a
failed read or changed draft denies that replay while preserving the historical
publication facts (`src/publisher.ts:272`). PostgreSQL enforces the same ordered
stages and forbids future-stage facts and terminal rewrites
(`migrations/0003_review_controller_publisher_journal.sql:36`). Completion is
publication evidence; the existing owner gate still controls admission.

The separate `publisher-run` executable serves `/publish/submit`; the controller
does not mount it (`src/publisher-run.ts:1`, `src/publisher-app.ts:1`). GitHub verifies
the configured submitter App JWT, installation and exact repository through a
read-only scoped token. Human PATs, OAuth tokens and installation tokens cannot
authenticate submissions (`src/review-evidence.ts:194`). Intake is bounded,
serialized and fail-closed; errors expose closed codes rather than credentials.

Startup pins one PostgreSQL connection and a lifetime advisory lease in the
dedicated `revealfleet-publisher` database under its distinct runtime role.
Effective grants must deny other tables, object ownership, role membership,
elevated attributes, schema/database creation, deletion and manifest identity
updates (`../../packages/db/src/review-controller.ts:22`). Before intake opens,
interrupted journal prefixes become immutable HOLD records in one transaction;
no unknown API effect is replayed (`src/publisher-journal.ts:113`). Lost database
authority denies the next external operation. The explicit
`test:publisher:postgres` lane creates its own private Unix-socket PostgreSQL 18
cluster and rejects older server binaries. It checks lease competition, session
termination without reconnect, replacement recovery and dump/restore of every
durable prefix and terminal record. Native server and client tools must be
installed; by default the lane uses `pg_config --bindir`. Test infrastructure can
select a PostgreSQL 18 binary distribution with
`REVEALFLEET_PUBLISHER_TEST_POSTGRES_BIN` and its library directory with
`REVEALFLEET_PUBLISHER_TEST_POSTGRES_LIB`. These selectors apply only to synthetic
test children. The lane accepts no external database URL, exposes no TCP listener,
and stops its cluster before removing fixture data. Embedded PostgreSQL tests do
not establish native session or restore proof, and synthetic restoration does
not accept a hosted backup policy (`src/publisher-runtime.postgres.spec.ts:1`).

The explicit `postgres-native-tests` Docker target supplies pinned PostgreSQL
18 and Node runtimes for both native database contract suites. Build from the
monorepo root with `docker build --target postgres-native-tests --file
apps/review-controller/Dockerfile --tag revealui-review-controller:postgres-fixture .`.
Run with `docker run --rm --network none --cpus 2 --memory 2g --pids-limit 256
revealui-review-controller:postgres-fixture`.

The fixture runs as an unprivileged user, rejects supplied database credentials,
and creates disposable Unix-socket clusters without host mounts or TCP listeners.
It checks controller migration permissions and publisher session/recovery
contracts, then stops its clusters and removes fixture data. The default image
remains the production controller. These tests do not establish hosted database
or production activation acceptance.

The Dockerfile's `publisher` target uses UID/GID 1001 and a private home. It copies
the independent executable, dependencies, public candidate policies and the
hash-checked RevVault CLI artifact into a digest-pinned glibc-compatible Node
runtime. The named build context `revealfleet-vault-runtime` supplies only the
CLI artifact from RevVault's maintained `Dockerfile` runtime target;
`REVEALFLEET_REVVAULT_SHA256` must match its executable. Missing or mismatched
hashes deny the build. Artifact inputs are source review material, not runtime
credentials or acceptance. The Dockerfile-specific source context retains the
required policy JSON and excludes operator state and encrypted vault files.

The shared build uses injected workspace dependencies synchronized after each
package build. Production deployment derives its dedicated lockfile from the
shared lockfile and runs frozen, offline and with networking disabled. The
existing legacy deployment workaround is removed from this owning Dockerfile.
The explicit `lockfile` target runs metadata-only lockfile generation in a clean
source container using repository registry configuration. It exports only the
lockfile, excludes operator credentials and skips lifecycle hooks only for
metadata generation; normal installation, builds and validation remain enabled.
Review generated dependency changes before accepting the artifact.

The fixed entry point is `revvault run --service` followed by the absolute Node
and publisher bundle paths. No caller-selected secret map, personal store or
ambient publisher credential can replace the absent kernel service capability.
The public `publisher-vault-policy.toml` is a candidate input to maintained root
`init --service-policy` and `set --service-uid` provisioning; it does not install
the active capability, create an identity, or approve its selectors. Production
custody requires reviewed root-owned policy and an independent private store
outside the image. The image contains neither identity nor ciphertext and
denies boot before custody is provisioned. Scoped delivery clears inherited
credential and loader routes before executing Node. Publisher startup then
rejects foreign groups,
mutable application files and escaping dependency links. Its fixed root-owned
policy requires an owner-accepted bundle hash and distinct App identities
(`src/publisher-runtime.ts:1`). `config/publisher-policy.json` remains unconfigured;
startup denies activation. A local build supplies no acceptance pin. Only scoped
publisher App/database secrets, `REVEALFLEET_PUBLISHER_GITHUB_APP_PRIVATE_KEY` and
`REVEALFLEET_PUBLISHER_DATABASE_URL`, belong in this process. Shared operator vault and
controller/reviewer stores are excluded from its deployment.

The explicit `publisher-native-tests` target owns the disposable synthetic image
fixture. Run it with no host mounts or network and bounded CPU, memory and PIDs.
It exercises maintained init/import, missing-capability and null-policy denial,
the exact service command, scoped environment and kernel filesystem checks.
Its root-only temporary delivery observer is restored after the test; it is
neither a production bundle nor publisher source acceptance. Its replacement
fixture mode uses a fresh container of the same image and the same synthetic
volume at `/var/lib/revvault`; it verifies unchanged custody and production
artifact hashes before scoped delivery, without initialization or import. Only
the native fixture accepts that mode; the production entry point is unchanged. Fly selects only
the `publisher` target. Native fixture proof does not accept production custody,
three-agent isolation, hosted database recovery, App permissions or publication.

The existing `db:migrate` command has an explicit publisher mode. Run
`pnpm --filter @revealui/review-controller db:migrate --publisher --sql` to export
its credential-free transaction for owner review. The SQL export and
`--publisher --apply` use the same maintained plan; application requires
`REVEALFLEET_PUBLISHER_MIGRATION_DATABASE_URL`, kept outside the runtime. This
mode selects the publisher journal and runtime grants from the shared migration
sources, excluding controller tables/grants. It requires PostgreSQL 18, database
`revealfleet-publisher`, its database owner and an idle publisher lease. It rejects
foreign public relations, untracked schema and conflicting migration hashes.
It creates a passwordless login role with no elevated attributes or membership,
grants only journal read/insert and state/stage/timestamp updates, and checks
effective authority using the same predicate as runtime startup. Its owner can
assume the role for that inspection; the runtime receives no owner membership or
credential. Repeated application preserves journal facts. Password provisioning,
scoped vault delivery, hosted recovery and activation remain separate owner gates.

The separate `fly.publisher.toml` selects this existing Dockerfile's `publisher`
target, port 8081 and database-backed `/health/ready` check. Its proposed Fly
application is `revealfleet-publisher`, in region `iad`. This is an unpublished
deployment candidate; no application reservation or deployment is implied. Keep
one machine (`--ha=false`) and use the monorepo root build context, as for the
controller, plus the reviewed named CLI artifact context and executable hash.
A remote build that omits these inputs cannot build the publisher. Hosted
activation must use an accepted immutable image artifact through the maintained
disposition path; local tags and test images grant no deployment authority.
The canonical private App registry owns the selected organization
and current nonsecret identities. The null runtime policy still denies startup;
this configuration grants no source acceptance, vault capability or credentials.

The candidate's single `revealfleet_publisher_custody` volume mounts at
`/var/lib/revvault`. Creation and attachment require reviewed disposition;
this configuration creates neither a live volume nor credentials. The maintained
RevVault loader and initializer keep the root-owned policy, independent identity,
recipients and encrypted store together at `/var/lib/revvault/services/1001`.
With the same accepted immutable image, Machine replacement reads the intact
capability from that volume without reinitialization or key replacement. Runtime
stays UID/GID1001; the volume and ancestors must remain root-owned and nonwritable
by the service. Initial provisioning/import uses the existing reviewed root-only
RevVault primitives, not a runtime bootstrap.

A pending provisioning record blocks runtime admission even after policy
publication. Exact reviewed `init --service-policy --resume` finalizes that
fresh interrupted layout under a provenance lock without rewriting published
policy or keys. Finalized stores and arbitrary populated stores remain rejected
by initialization/resume. Legacy split-root capabilities are rejected rather
than adopted. Host/source/image acceptance, mounted-volume replacement and backup
validation remain required before actual App key custody. Fly documents ephemeral
rootfs, one volume per Machine, and no volume access in builds or release commands
([Fly Volumes overview](https://docs.fly.io/volumes/overview)). No rootfs-only keys,
symlink relocation, personal-store fallback or release-command/manual restore
recipe supplies custody acceptance.

Activation still requires the distinct approved publisher App and repository
installation and submitter policy, live authenticated submission/admission,
publisher database role and journal provisioning, accepted runtime/vault deployment,
native database/image isolation, native signing
acceptance, and hosted shadow evidence. These are pending owner boundaries;
neither this library nor a local fixture grants them. Keep shadow mode and the
owner gate until the recorded disposition. Private issue #2119's current criteria
remain unverified without approved App access or supplied contents.

### Controller installation

- Use a dedicated GitHub App installation for `RevealUIStudio/revealui` only.
- Subscribe only to `pull_request`, `pull_request_review`, `check_run`,
  `check_suite`, and `merge_group`. Request `Checks: write`, `Contents: read`,
  `Merge queues: read`, and `Pull requests: write` (GitHub also requires
  repository metadata read). Receipt evaluation additionally needs `Actions:
  read` to verify isolated execution evidence. Protected
  `REVIEW_RECEIPT_CODEQL_EVIDENCE_ENABLED=true` additionally requests Code
  scanning alerts read; this permission change requires owner authorization
  before configuration or deployment (`src/github-app-policy.ts:18`). Observe-only
  installation tokens do not request either permission. The source contract is `src/github-app-policy.ts`; do not
  grant Contents write, Actions write, repository administration, or a ruleset
  bypass role.
- Store the controller App key and webhook secret in this Fly app's secret store, never in
  repository Actions secrets, agent workspaces, the general product worker,
  the license signer, or RevVault paths used by those services.
- Use a dedicated Neon project for the controller, with its own Postgres
  database, branch, compute, migration owner, and runtime role. A second
  database in the product's Neon project is insufficient for this security
  boundary: roles and the migration owner can be shared across databases on
  that branch. Do not place the product database owner credential in this
  service or its deployment workflow. Create the controller runtime role with
  SQL rather than the Neon Console, CLI, or API so it does not inherit
  `neon_superuser`.
  `pnpm --filter @revealui/review-controller db:migrate` applies only the
  controller migration journal, using `REVIEW_CONTROLLER_MIGRATION_DATABASE_URL`
  for a migration-owner connection. The migration config binds that URL to the
  isolated journal (`apps/review-controller/drizzle.config.ts:3`). It validates that the runtime role has no
  elevated attributes or role membership
  (`apps/review-controller/migrations/0002_review_controller_runtime_grants.sql:13`,
  `apps/review-controller/migrations/0002_review_controller_runtime_grants.sql:21`),
  then grants only inbox processing access and append-only observation/receipt
  access (`apps/review-controller/migrations/0002_review_controller_runtime_grants.sql:69`).
  The runtime role must not own schema or migration objects and receives no DDL,
  receipt mutation, or observation mutation privileges
  (`apps/review-controller/migrations/0002_review_controller_runtime_grants.sql:37`).
  The canonical schema is
  `packages/db/src/schema/internal/review-controller.ts`; the isolated journal
  owns its table and trigger migrations under `apps/review-controller/migrations/`.
  The `Drizzle Migrations (suite)` CI job applies that isolated journal to a
  fresh PostgreSQL 18 service, matching the dedicated Neon project, and checks
  its table scope, migration count, runtime grants, and receipt immutability
  with a real runtime-role login. Product migrations retain their separate
  pgvector-enabled PostgreSQL 16 service.
- Keep one controller machine during the initial Fly-volume/inbox design.
  Run one worker process. Queue leases recover work and prevent duplicate
  claims; they do not fence concurrent check writes for the same PR. Scale only
  after per-PR receipt/check mutation serialization is covered by tests.

## Configuration

Required runtime settings are `DATABASE_URL`, `GITHUB_WEBHOOK_SECRET`,
`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_REPOSITORY_ID`,
`GITHUB_REPOSITORY_FULL_NAME`, `GITHUB_INSTALLATION_ID`, and `PORT`. The
`GITHUB_APP_PRIVATE_KEY` value is the complete RSA PEM downloaded from the
dedicated GitHub App, including its `BEGIN` and `END` lines. Store the PEM
contents as the secret value, rather than its filename or an SSH signing key.
The webhook secret must contain at least 32 characters. The App installation
token is restricted to the configured repository and requests Checks write,
Contents read, Merge queues read, and Pull requests write. Receipt evaluation
additionally requests Actions read; protected CodeQL evidence opt-in also
requests Code scanning alerts read (`src/github-app-policy.ts:18`). The App has no Contents write,
Administration, ruleset bypass, or Actions write permission.
Model-provider credentials are not part of this service configuration.

When the configured trusted reviewer is enabled, the controller also requires
`GITHUB_REVIEWER_APP_ID` for authenticated private evidence intake. Its trusted
reviewer policy settings are `REVIEW_RECEIPT_REVIEWER_ID`,
`REVIEW_RECEIPT_REVIEWER_LOGIN`, `REVIEW_RECEIPT_REVIEWER_MODEL`, and
`REVIEW_RECEIPT_REVIEWER_POLICY_VERSION`; keep them consistent with the reviewer workflow.
Publish mode requires all four reviewer policy settings, `GITHUB_APP_ID`, and
`GITHUB_REVIEWER_APP_ID`; the two App IDs must differ
(`apps/review-controller/src/receipt-policy.ts:97`).
The reviewer workflow reads protected repository variables
`REVEALFLEET_REVIEWER_APP_ID`, `REVEALFLEET_REVIEWER_INSTALLATION_ID`,
`REVEALFLEET_REVIEWER_BOT_ID`, `REVEALFLEET_REVIEWER_BOT_LOGIN`,
`REVEALFLEET_REVIEW_MODEL`, `REVEALFLEET_REVIEW_POLICY_VERSION`,
`REVEALFLEET_REVIEW_OPENAI_PROJECT_ID`, and `REVEALFLEET_REVIEW_CONTROLLER_URL`.
The controller URL maps to the runner's `REVIEW_CONTROLLER_URL` and must be an
HTTPS origin with no credentials, path, query, or fragment. The reviewer App PEM
and scoped OpenAI credential are separate reviewer secrets
`REVEALFLEET_REVIEWER_APP_PRIVATE_KEY` and
`REVEALFLEET_REVIEWER_OPENAI_API_KEY`; the controller has neither secret.

`REVEALFLEET_REVIEW_ALLOWED_HEAD_REPOSITORIES` optionally supplies an exact JSON
array of `{ "id": <positive repository ID>, "fullName": "<owner>/<repository>" }`
to the controller and reviewer. The protected gate maps the same repository
variable to `REVIEW_RECEIPT_ALLOWED_HEAD_REPOSITORIES`. Missing or blank configuration
permits only the configured upstream repository. Unknown fork IDs, renamed or
mismatched repository names, duplicate entries, and malformed configuration
cannot authorize a fork. Tokens remain scoped to the upstream installation and
all PR/content API requests remain upstream requests. Required Actions evidence
must come from the upstream workflow ID/path/event and matching check suite,
with its `head_repository.id` equal to the exact PR head repository. The existing
workflow/local Action change hold remains in force. Fork activation requires an
explicitly approved identity and actual hosted commit/blob/check provenance
proof; mocked fork tests do not establish that proof. Fork ownership is deferred,
so do not configure a fork allowance as part of the current same-repository
reviewer/controller rollout.

Receipt evaluation is disabled by default. Set `REVIEW_RECEIPT_MODE=shadow` for
metadata-only evaluation or `REVIEW_RECEIPT_MODE=publish` to persist and publish
receipt checks. Both modes require
`REVIEW_RECEIPT_KEY_ID`, `REVIEW_RECEIPT_PRIVATE_KEY` (Ed25519 PKCS#8 PEM),
`REVIEW_RECEIPT_POLICY_VERSION`, `REVIEW_RECEIPT_MAX_LIFETIME_MS` (60 seconds
to 24 hours), and `REVIEW_RECEIPT_REQUIRED_CHECKS` (a JSON array containing
the `CI Feedback` selector for `.github/workflows/ci.yml` plus `CodeQL` from App `57789` and `Security Gate`,
`Dependency Review`, and `Secret Scanning (Gitleaks)` from GitHub Actions App
`15368`). Every Actions selector also requires `workflowId`, `workflowPath`,
and `event: "pull_request"`. The shared resolver requires immutable execution
context from every successful job in the latest run attempt: exact repository,
PR, head, Git first-parent base, merge commit/tree, workflow source, run/attempt,
and GitHub-owned job/check/suite linkage (`../../packages/security/src/review-receipt.ts:356`).
The maintained local Action records context immediately after pinned explicit
checkout, before any PR code, cache or package setup (`../../.github/actions/review-ci-context/action.yml:1`).
The controller reads only that successful isolated step's bounded log through
Actions read and never treats mutable PR associations as executed base evidence
(`src/github-app.ts:538`). Workflow, local Action and CodeQL configuration changes
hold for trusted workflow rollout (`../../packages/security/src/review-receipt.ts:372`).

CodeQL retains the independent exact-head successful native App check and also
requires a protected `codeql` selector containing `jobName`, `analysisKey`,
`category`, and `maximumResults: 0`, plus workflow ID/path/event
(`../../packages/security/src/review-receipt.ts:43`). The static JavaScript/TypeScript
job uses no-build analysis and executes no PR lifecycle scripts before capturing
its trusted SARIF upload ID (`../../.github/workflows/security.yml:110`). The
consumer requires that upload to be processed and its single CodeQL analysis to
match the current merge SHA/ref and configured key/category, with positive rule
count, zero results, and empty error/warning fields; nonzero results hold for
structured triage (`../../packages/security/src/review-receipt.ts:441`). The
native aggregate check is an additional required guard; its identity alone is
not claimed to prove the fresh analysis (`../../packages/security/src/review-receipt.ts:470`).
Legacy selectors, missing logs, partial attempts and unavailable read permission
hold. Full reruns must include every historical job name in the current attempt;
admission supports at most ten attempts and 1,000 cumulative jobs
(`../../packages/security/src/review-receipt.ts:257`). Synthetic tests do not establish hosted producer/API acceptance; approved
App-only live shadow validation is required before activation (`src/github-app.ts:604`). The key must live in this controller's
dedicated secret store.
The same maintained `provision:shadow` command supports metadata updates without
rotation. `pnpm --filter @revealui/review-controller provision:shadow --configure --dry-run`
produces a validated public settings plan without network operations, signer
access, or key generation. After the deployment/configuration disposition is
authorized, `--configure` validates live repository and workflow identities (`scripts/provision-shadow.ts:69`) and
imports only those metadata settings into the configured Fly app. It preserves
the existing receipt key ID, private key, and public key files. Reviewer App
identity, model/policy bindings, receipt policy version/checks, and the optional
head repository policy use the same validation primitives as runtime startup.
This command does not activate enforcement or grant publisher permissions.
Credential and signer rotations remain deferred; use configuration mode for the
current shadow migration.

The maintained `pnpm --filter @revealui/review-controller provision:shadow --key-id <unique-key-id>` command validates
`config/shadow-policy.json`, generates a dedicated Ed25519 pair in memory,
imports the complete shadow configuration to the isolated Fly app in one
operation, and writes only the public SPKI PEM (`.spki`) under `config/trusted-keys/` for
review and later gate configuration. Revalidate configured workflow IDs and
repository ownership before every provisioning or rotation, especially after
the move to `revealui-studio`. Never reuse the owner SSH signing key.
Stable selectors use check name and GitHub App ID; current run and suite IDs
come from the live GitHub response.
Unknown modes and partial or malformed configuration stop startup. Publishing
requires the controller's dedicated Ed25519 private key and receipt database;
never store the signing key in repository variables.

The gate's independent verifier uses repository variables
`REVIEW_RECEIPT_MODE=shadow` or `REVIEW_RECEIPT_MODE=enforce`,
`REVIEW_RECEIPT_CONTROLLER_APP_ID`,
`REVIEW_RECEIPT_TRUSTED_KEYS` (a JSON object mapping key IDs to Ed25519 public
PEM keys), `REVIEW_RECEIPT_POLICY_VERSION`,
`REVIEW_RECEIPT_MAX_LIFETIME_MS`, and `REVIEW_RECEIPT_REQUIRED_CHECKS`. It reads
the envelope only from the configured controller App's exact-head `RevealUI
Receipt` check summary, verifies the live required-check evidence digests, then
re-fetches the PR to detect head/base or head-repository movement. A check rerun invalidates the
receipt even if GitHub reuses its check-run and suite IDs.
In `shadow` mode, invalid or unavailable evidence is logged and does not alter
the existing owner-gate decision. In `enforce` mode, a verified exact-candidate
receipt clears the routine owner-signature requirement; missing, invalid, stale,
or unavailable receipt evidence holds the gate. A live `REQUEST-CHANGES` verdict
always holds, and a valid owner SSHSIG remains an explicit recovery path during
receipt-service outages. The mode is read from the base-trusted workflow's
repository variables, so PR-controlled code cannot enable or weaken it.

Enforce mode currently evaluates pull-request merge candidates. It does not
admit `merge_group` candidates: those are observed but not evaluated or
published. Do not enable merge queue admission until the controller can bind
every queued PR receipt and required check to the exact group head/base, persist
an immutable group receipt, and publish a check on that group head. Tests must
cover multi-PR groups, stacked PRs, incomplete/ambiguous membership, stale or
rerun evidence, candidate movement, retry idempotency, and persistence failure.
Receipt enforcement on direct PRs and merge-queue admission therefore remain
separate reviewed rollout stages.
