CREATE TABLE public."review_controller_publisher_journal" (
  "submission_key" text PRIMARY KEY NOT NULL,
  "manifest_sha256" text NOT NULL,
  "stage" text NOT NULL,
  "state" jsonb NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "publisher_submission_key" CHECK ("submission_key" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "publisher_manifest_sha" CHECK ("manifest_sha256" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "publisher_state_scope" CHECK (COALESCE(jsonb_typeof("state") = 'object' AND
    "state" ?& ARRAY['submissionKey','manifestSha256','branch','stage'] AND
    jsonb_typeof("state"->'submissionKey') = 'string' AND
    jsonb_typeof("state"->'manifestSha256') = 'string' AND
    jsonb_typeof("state"->'stage') = 'string' AND
    jsonb_typeof("state"->'branch') = 'string' AND
    "state"->>'branch' ~ '^revealfleet/publish/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$' AND
    "state"->>'submissionKey' = "submission_key" AND "state"->>'manifestSha256' = "manifest_sha256" AND
    "state"->>'stage' = "stage" AND
    ("state" - ARRAY['submissionKey','manifestSha256','branch','stage','treeSha','commitSha','pullRequest','errorCode']) = '{}'::jsonb, false)),
  CONSTRAINT "publisher_stage" CHECK ("stage" in ('prepared','tree','commit','branch','draft','complete','held')),
  CONSTRAINT "publisher_stage_facts" CHECK (COALESCE(
    (NOT ("state" ? 'treeSha') OR
      (jsonb_typeof("state"->'treeSha') = 'string' AND "state"->>'treeSha' ~ '^[a-f0-9]{40}$')) AND
    (NOT ("state" ? 'commitSha') OR
      (jsonb_typeof("state"->'commitSha') = 'string' AND "state"->>'commitSha' ~ '^[a-f0-9]{40}$' AND "state" ? 'treeSha')) AND
    (NOT ("state" ? 'pullRequest') OR
      (jsonb_typeof("state"->'pullRequest') = 'number' AND "state"->>'pullRequest' ~ '^[1-9][0-9]*$' AND
       ("state"->>'pullRequest')::numeric <= 9007199254740991 AND "state" ? 'commitSha')) AND
    (CASE "stage"
      WHEN 'prepared' THEN NOT ("state" ?| ARRAY['treeSha','commitSha','pullRequest'])
      WHEN 'tree' THEN "state" ? 'treeSha' AND NOT ("state" ?| ARRAY['commitSha','pullRequest'])
      WHEN 'commit' THEN "state" ?& ARRAY['treeSha','commitSha'] AND NOT ("state" ? 'pullRequest')
      WHEN 'branch' THEN "state" ?& ARRAY['treeSha','commitSha'] AND NOT ("state" ? 'pullRequest')
      WHEN 'draft' THEN "state" ?& ARRAY['treeSha','commitSha','pullRequest']
      WHEN 'complete' THEN "state" ?& ARRAY['treeSha','commitSha','pullRequest']
      WHEN 'held' THEN "state" ? 'errorCode'
      ELSE false END) AND
    (CASE WHEN "stage" = 'held' THEN
      jsonb_typeof("state"->'errorCode') = 'string' AND "state"->>'errorCode' ~ '^publisher_[a-z_]+$'
      ELSE NOT ("state" ? 'errorCode') END), false))
);
--> statement-breakpoint
REVOKE ALL ON public."review_controller_publisher_journal" FROM PUBLIC;
--> statement-breakpoint
-- Enforce the same monotonic journal contract for every database writer,
-- including recovery callers. Terminal evidence cannot be rewritten.
CREATE FUNCTION public."review_controller_publisher_transition"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'publisher_journal_conflict';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."stage" <> 'prepared' THEN
      RAISE EXCEPTION 'publisher_journal_conflict';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."stage" IN ('held','complete') OR
     NEW."submission_key" IS DISTINCT FROM OLD."submission_key" OR
     NEW."manifest_sha256" IS DISTINCT FROM OLD."manifest_sha256" OR
     NEW."state"->'branch' IS DISTINCT FROM OLD."state"->'branch' OR
     (OLD."state" ? 'treeSha' AND NEW."state"->'treeSha' IS DISTINCT FROM OLD."state"->'treeSha') OR
     (OLD."state" ? 'commitSha' AND NEW."state"->'commitSha' IS DISTINCT FROM OLD."state"->'commitSha') OR
     (OLD."state" ? 'pullRequest' AND NEW."state"->'pullRequest' IS DISTINCT FROM OLD."state"->'pullRequest') OR
     (NEW."stage" = 'held' AND
       (NEW."state" - ARRAY['stage','errorCode']) IS DISTINCT FROM
       (OLD."state" - ARRAY['stage','errorCode'])) OR
     (NEW."stage" <> 'held' AND NEW."stage" IS DISTINCT FROM
       CASE OLD."stage" WHEN 'prepared' THEN 'tree' WHEN 'tree' THEN 'commit'
       WHEN 'commit' THEN 'branch' WHEN 'branch' THEN 'draft' WHEN 'draft' THEN 'complete' END) THEN
    RAISE EXCEPTION 'publisher_journal_conflict';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "review_controller_publisher_transition"
BEFORE INSERT OR UPDATE OR DELETE ON public."review_controller_publisher_journal"
FOR EACH ROW EXECUTE FUNCTION public."review_controller_publisher_transition"();
-- Publisher role provisioning is separate and owner-gated. Do not grant this
-- table to the controller runtime, or grant the publisher controller tables.
