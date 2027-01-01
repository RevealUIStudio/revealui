"use strict";
// sec-audit-label-decision.cjs — decides whether a PR's `sec-review:approved`
// clearance label must be REVOKED because the security audit is failing.
//
// The server-side companion to the harness sec-review audit gate: the harness
// gate withholds the label at apply time for commands run through a session;
// this catches the out-of-band case (label applied from a terminal, or an audit
// that goes red AFTER the label was added). Together they make the approval
// sign-off mean "the audit passed".
//
// CONSERVATIVE BY DESIGN: revokes ONLY on a definitive audit FAILURE, never on
// pending / missing / cancelled — so it cannot false-revoke a legitimate label
// during the audit's in-flight window (and merge is already blocked by the
// required checks in those states anyway). Deterministic: check conclusions
// only, no model (keeps ADR 2026-07-10 condition 4 — additive-to-CI — intact).
//
// It ALSO revokes when a live guardrail-2 REQUEST-CHANGES verdict stands against
// the label with no later resolving APPROVE (the revealui#1910 miss: the label was
// applied over an outstanding REQUEST-CHANGES). This makes the label un-stickable
// while a REQUEST-CHANGES is live, mirroring the audit-fail revoke.
//
// There is no repository-variable kill switch and no exemption label. A real
// exception is an owner SSHSIG or a controller receipt plus independent review.
// This decision does not honor either of those as a skip: while the audit is
// failing, or a guardrail-2 REQUEST-CHANGES verdict is live, the clearance
// label does not stand.
//
// Pure `decide()` / `checkState()` are unit-tested; the thin CLI reads a JSON
// { checkRuns, labels, reviews, comments, prAuthor } from stdin and prints
// "revoke <reason>" or "skip <reason>" for the workflow to act on. Zero deps,
// zero authored regex. A leftover `killSwitch` field is ignored.

const { evaluateGuardrail2 } = require("./guardrail2-verdict.cjs");

const REQUIRED_AUDIT_CHECKS = [
  "Security Gate",
  "CodeQL",
  "Secret Scanning (Gitleaks)",
  "Dependency Review",
];
const CLEAR_LABEL = "sec-review:approved";

// Closed mapping of check-run conclusions to one canonical lowercase token.
// GitHub's REST check-runs API (forwarded by sec-audit-label-guard.yml) returns
// lowercase values ("failure", "timed_out", ...); GraphQL returns the same
// values in uppercase. Both spellings are listed explicitly, so no case
// folding is needed and any other spelling is unknown. Lookup uses a Map, so
// inherited object keys ("constructor", "__proto__") are unknown too.
const CONCLUSION_TOKENS = new Map([
  ["success", "success"],
  ["SUCCESS", "success"],
  ["failure", "failure"],
  ["FAILURE", "failure"],
  ["timed_out", "timed_out"],
  ["TIMED_OUT", "timed_out"],
  ["action_required", "action_required"],
  ["ACTION_REQUIRED", "action_required"],
  ["startup_failure", "startup_failure"],
  ["STARTUP_FAILURE", "startup_failure"],
  ["error", "error"],
  ["ERROR", "error"],
  ["cancelled", "cancelled"],
  ["CANCELLED", "cancelled"],
  ["skipped", "skipped"],
  ["SKIPPED", "skipped"],
  ["neutral", "neutral"],
  ["NEUTRAL", "neutral"],
  ["stale", "stale"],
  ["STALE", "stale"],
]);

// Closed mapping of check-run statuses, REST lowercase and GraphQL uppercase.
const STATUS_TOKENS = new Map([
  ["queued", "queued"],
  ["QUEUED", "queued"],
  ["in_progress", "in_progress"],
  ["IN_PROGRESS", "in_progress"],
  ["completed", "completed"],
  ["COMPLETED", "completed"],
  ["waiting", "waiting"],
  ["WAITING", "waiting"],
  ["requested", "requested"],
  ["REQUESTED", "requested"],
  ["pending", "pending"],
  ["PENDING", "pending"],
]);

// Definitive failures only (canonical tokens). cancelled / skipped / neutral /
// stale are NOT here: a cancelled run is usually a superseded duplicate (fleet
// rule), and treating it as a failure would false-revoke.
const FAILING = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
  "error",
]);

// Normalizes one conclusion. null or undefined (a run that has not finished)
// is "none"; a value outside the closed mapping is "unknown".
function normalizeConclusion(value) {
  if (value === null || value === undefined) return "none";
  if (typeof value !== "string") return "unknown";
  return CONCLUSION_TOKENS.get(value) || "unknown";
}

// Normalizes one status. A missing status or a value outside the closed
// mapping is "unknown".
function normalizeStatus(value) {
  if (typeof value !== "string") return "unknown";
  return STATUS_TOKENS.get(value) || "unknown";
}

// checkRuns: array of { name, conclusion, status } (GitHub check-run shape,
// REST lowercase or GraphQL uppercase).
// Returns "missing" | "failing" | "ok" | "pending" for one required check name.
//
// Fails closed per entry: an unknown status, an unknown conclusion, or a
// completed run with no conclusion counts as failing, so an unrecognized
// value can never let a premature clearance label stand. A run that has not
// completed and has no conclusion yet stays pending (in-flight window).
function checkState(checkRuns, name) {
  const entries = (checkRuns || []).filter((c) => c && c.name === name);
  if (entries.length === 0) return "missing";
  let failing = false;
  let ok = false;
  for (const entry of entries) {
    const status = normalizeStatus(entry.status);
    const conclusion = normalizeConclusion(entry.conclusion);
    if (status === "unknown" || conclusion === "unknown") {
      failing = true;
    } else if (FAILING.has(conclusion)) {
      failing = true;
    } else if (conclusion === "none") {
      if (status === "completed") failing = true;
    } else if (conclusion === "success") {
      ok = true;
    }
  }
  if (failing) return "failing";
  if (ok) return "ok";
  return "pending";
}

// Returns { action: "revoke" | "skip", reason: string }.
function decide(input) {
  const checkRuns = (input && input.checkRuns) || [];
  const labels = ((input && input.labels) || []).map((l) =>
    typeof l === "string" ? l : (l && l.name) || ""
  );
  const labelSet = new Set(labels);
  if (!labelSet.has(CLEAR_LABEL)) {
    return { action: "skip", reason: "no clearance label present" };
  }

  // A live guardrail-2 REQUEST-CHANGES verdict makes the clearance label invalid,
  // just like a failing audit does. Revoke it (revealui#1910).
  const verdict = evaluateGuardrail2({
    reviews: (input && input.reviews) || [],
    comments: (input && input.comments) || [],
    authorLogin: (input && input.prAuthor) || "",
  });
  if (verdict.status === "hold") {
    return {
      action: "revoke",
      reason: `live guardrail-2 REQUEST-CHANGES verdict (reviewer ${verdict.reviewer || "unknown"}, ${verdict.timestamp || "unknown time"})`,
    };
  }

  const failing = REQUIRED_AUDIT_CHECKS.filter(
    (n) => checkState(checkRuns, n) === "failing"
  );
  if (failing.length > 0) {
    return { action: "revoke", reason: `security audit failing: ${failing.join(", ")}` };
  }
  return { action: "skip", reason: "audit not failing (green or in-flight)" };
}

module.exports = {
  decide,
  checkState,
  REQUIRED_AUDIT_CHECKS,
  CLEAR_LABEL,
};

// CLI: node sec-audit-label-decision.cjs  <  {"checkRuns":[...],"labels":[...],"reviews":[...],"comments":[...],"prAuthor":"..."}
if (require.main === module) {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    raw += d;
  });
  process.stdin.on("end", () => {
    let input;
    try {
      input = JSON.parse(raw || "{}");
    } catch {
      // Fail-safe for the ACTION: on unparseable input, do NOT revoke.
      process.stdout.write("skip could-not-parse-input\n");
      return;
    }
    const { action, reason } = decide(input);
    process.stdout.write(`${action} ${reason}\n`);
  });
}
