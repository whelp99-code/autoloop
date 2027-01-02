import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { GhAdapter, GhPrSummary, PrMergeReadiness } from "../adapters/gh.ts";
import type { AutoloopStore } from "../store.ts";
import type { AutoloopConfig, RepoConfig } from "../types.ts";

export interface GitHubScanResult {
  scannedRepos: number;
  enqueued: number;
  errors: string[];
}

export interface PrAutoMergeDecision {
  eligible: boolean;
  reason: string;
  pendingCi: boolean;
  mergeMethod: "squash" | "merge" | "rebase" | null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Body phrase that means an integration-management session owns the PR. */
export const INTEGRATION_SESSION_OWNER_MARKER = "통합관리 세션 담당";
export const INTEGRATION_SESSION_OWNER_HOLD = "blocked_integration_session_owner";

export function integrationSessionOwnerHold(body: string | null | undefined): string | null {
  return typeof body === "string" && body.includes(INTEGRATION_SESSION_OWNER_MARKER)
    ? INTEGRATION_SESSION_OWNER_HOLD
    : null;
}

/**
 * Fail-closed reason to refuse starting Hide/HC implementation for a queued pr_fix.
 * A failed inspection is a refusal: absence of the delegation marker was not confirmed.
 * Existing deferred, owner-decision, and explicit holds also refuse.
 */
export function prFixStartHold(readiness: PrMergeReadiness): string | null {
  if (!readiness.ok) return `pr_inspect_failed:${readiness.error ?? "unknown"}`;
  return detectPrHoldReason(readiness);
}

/** A failed inspection is retried, a hold waits for its release, and a missing target stays blocked. */
export function prFixRefusal(startHold: string): { outcome: "failed" | "blocked"; summary: string } {
  const summary = `pr_fix refused before implementation: ${startHold}`;
  if (startHold === "pr_inspect_failed:missing_target") return { outcome: "blocked", summary };
  if (startHold.startsWith("pr_inspect_failed:")) return { outcome: "failed", summary };
  return { outcome: "blocked", summary: `${HELD_PREFIX}${summary}` };
}

/** Detect explicit draft/test titles, label holds, delegation markers, or explicit do-not-merge notices in PR metadata. */
export function detectPrHoldReason(
  details: Pick<PrMergeReadiness, "title" | "body" | "baseRefName" | "commentsText"> & {
    labels?: readonly string[];
  },
): string | null {
  const labels = details.labels;
  if (labels) {
    if (isDeferredIssue(details.title, labels)) return "blocked_deferred_label";
    const boundary = ownerBoundaryCategory(details.title, labels);
    if (boundary) return `blocked_owner_boundary_${boundary}`;
  }
  const title = details.title.trim();
  if (/^(?:\[\s*(?:draft|wip|시험)\s*\]|\s*(?:draft|wip|시험)\s*:)/i.test(title)) {
    return "blocked_hold_title";
  }
  const integrationHold = integrationSessionOwnerHold(details.body);
  if (integrationHold) return integrationHold;

  const allText = [details.body, ...details.commentsText].filter(Boolean).join("\n");
  if (/(?:병합(?:\s*[·,/]\s*배포)?\s*(?:금지|하지\s*말\s*것)|초안에\s*남깁니다|초안으로\s*유지)/u.test(allText)) {
    return "blocked_explicit_korean_hold";
  }
  if (/^\s*(?:do not merge(?:\s*[.!:]|\s+this\s+(?:pr|draft)\b|$)|not for merge\b|not for production\b)/im.test(allText)) {
    return "blocked_explicit_hold_directive";
  }
  if (/^#{1,6}\s*HOLD\b/im.test(allText)) {
    return "blocked_explicit_hold_section";
  }
  if (
    /\bdo not\s+(?:ready|deploy|approve)\s*,\s*merge\b|\bthis is\s+(?:a\s+)?draft(?:\s+source\s+publication)?\s+only\b|\*\*\s*draft,\s*not for production\s*\*\*/i.test(
      allText,
    )
  ) {
    return "blocked_explicit_hold_directive";
  }
  if (details.baseRefName) {
    const branchHold = new RegExp(`do not merge[^.\\n]*\\binto\\s+${escapeRegExp(details.baseRefName)}\\b`, "i");
    if (branchHold.test(allText)) {
      return `blocked_target_branch_hold_${details.baseRefName}`;
    }
  }
  return null;
}

const SHA = "(?<![0-9a-z])[0-9a-f]{7,40}(?![0-9a-z])";
const MARKS = "[\\s:*(]*";
/** Right after a SHA: the sentence denies or withdraws the verdict instead of giving it. */
const DENIED = "[\\s*)]*(?:(?:은|는|이|가)?\\s*(?:아님|아닙니다|아니)|(?:은|는|을|를)?\\s*(?:철회|해제|취소)(?:합니다|함|됨|했습니다|됐습니다))";
const REJECTED_SHA_PATTERNS: readonly RegExp[] = [
  new RegExp(`(?<!\\b(?:not|never)\\s+)\\breject(?:ed)?\\b${MARKS}(?:(?:head|commit)\\b${MARKS})?(${SHA})(?!${DENIED})`, "gi"),
  new RegExp(`반려${MARKS}(${SHA})(?!${DENIED})`, "gi"),
  new RegExp(`(${SHA})[\\s*)]*(?:커밋)?(?:은|는|을|를)?\\s*반려(?!\\s*(?:하지|한\\s*적|된\\s*적))`, "gi"),
];
const BARE_VERDICT = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?(?:REJECT(?:ED)?|반려(?:합니다|함|입니다)?)(?:\*\*|__)?\s*(?:[.:!—–]|-\s|$)/u;
const CURRENT_COMMIT = "(?:(?:현재|최신|지금|이번|새로\\s*올린)\\s*(?:커밋|head|헤드)|(?:current|latest)\\s+(?:commit|head)\\b)";
const CURRENT_REJECTED = new RegExp(
  `${CURRENT_COMMIT}(?:도|은|는|을|를)?\\s*(?:반려(?!\\s*(?:하지|한\\s*적|된\\s*적|사유))|REJECT\\b(?!${DENIED}))|` +
    `(?<!\\b(?:not|never)\\s+)\\breject(?:ed)?\\s+(?:the\\s+)?${CURRENT_COMMIT}`,
  "i",
);
/** "This commit" in a sentence after a verdict: the commit that the verdict names. */
const REJECTED_COMMIT = /(?:이|해당|위|그|이전|앞선)\s*커밋|this\s+commit/i;
const OTHER_COMMIT = /(?:커밋|head|헤드)\s*(?:은|는|을|를|도)/i;
const MERGE_FORBIDDEN_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `(?:(${SHA})[\\s*)]*(?:커밋)?(?:은|는|을|를)?\\s*)?(?:(?:병합|머지)(?:은|는|을|를)?\\s*하지\\s*` +
      "(?:마세요|마십시오|마시오|마라|말아라|마(?![가-힣])|말아\\s*(?:주세요|주십시오)|말아야\\s*(?:합니다|해요|함))|머지\\s*금지)" +
      "(?!['’]?\\s*(?:아님|아닙니다|라는|라고|라던|라면|가\\s|는\\s|표시|문구|지시))",
    "gi",
  ),
  new RegExp(`(?:^|[.!?]\\s+)[\\s*_#]*(?:please\\s+)?(?:do not|don['’]t)\\s+merge\\s+(?:this\\s+commit\\b|(?:the\\s+)?${CURRENT_COMMIT}|(?:commit\\s+)?(${SHA}))`, "gim"),
];

/** Drop what the author only quotes: reply quotes, quoted speech and code. Code that names a commit stays. */
function withoutQuotations(text: string, namesCommit: (token: string) => boolean): string {
  const codeNamesCommit = (code: string) => (code.match(new RegExp(SHA, "gi")) ?? []).some(namesCommit);
  return text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1.*$|$(?![\s\S]))/gm, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    .replace(/`([^`\n]*)`/g, (_match, code: string) => (codeNamesCommit(code) ? code : " "))
    .replace(/"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』/g, " ");
}

/** The rejected commit that an order not to merge refers to, or null when the order stands on its own. */
function commitOfEarlierVerdict(text: string, verdicts: ReadonlyArray<{ sha: string; end: number }>, order: RegExpExecArray): string | null {
  const verdict = verdicts.filter(({ end }) => end <= order.index).sort((a, b) => b.end - a.end)[0];
  if (!verdict) return null;
  const since = text.slice(verdict.end, order.index + order[0].length);
  const sentence = since.split(/\n|[.!?]\s/).pop() ?? "";
  if (new RegExp(CURRENT_COMMIT, "i").test(since) || /\bPR/i.test(sentence)) return null;
  if (REJECTED_COMMIT.test(sentence)) return verdict.sha;
  return OTHER_COMMIT.test(sentence) || since.includes("\n") ? null : verdict.sha;
}

/**
 * A reviewer's rejection of the current head, or a request not to merge it, in the PR body or a comment.
 * It blocks only the merge: fixing the PR stays allowed, and a verdict that names an earlier commit no longer applies.
 * Without a commit name the verdict cannot be dated, so it blocks.
 */
export function detectHeadRejection(details: Pick<PrMergeReadiness, "body" | "commentsText" | "headRefOid">): string | null {
  const isHead = (sha: string) => details.headRefOid.toLowerCase().startsWith(sha.toLowerCase());
  // Seven hex letters can be a word ("defaced"), so a token without digits is a commit only when it is this head.
  const namesCommit = (token: string) => /\d/.test(token) || isHead(token);
  for (const [index, raw] of [details.body, ...details.commentsText].entries()) {
    const text = withoutQuotations(raw, namesCommit);
    const verdicts = REJECTED_SHA_PATTERNS.flatMap((pattern) => [...text.matchAll(pattern)])
      .map((match) => ({ sha: String(match[1]), end: match.index + match[0].length }))
      .filter(({ sha }) => namesCommit(sha));
    if (verdicts.some(({ sha }) => isHead(sha)) || CURRENT_REJECTED.test(text)) return "blocked_head_rejected";
    const isComment = index > 0;
    const bareVerdict = (line: string) => BARE_VERDICT.test(line) && !(line.match(new RegExp(SHA, "gi")) ?? []).some(namesCommit);
    if (isComment && text.split("\n").some(bareVerdict)) return "blocked_head_rejected";
    for (const order of MERGE_FORBIDDEN_PATTERNS.flatMap((pattern) => [...text.matchAll(pattern)])) {
      const named = order[1] && namesCommit(order[1]) ? order[1] : commitOfEarlierVerdict(text, verdicts, order);
      if (!named || isHead(named)) return "blocked_merge_forbidden";
    }
  }
  return null;
}

const OWNER_BOUNDARY_RULES: ReadonlyArray<{ category: string; pattern: RegExp }> = [
  { category: "money_tax", pattern: /세금계산서|발행|issuance|bolta|볼타|세무|홈택스|hometax|결제|송금|payment|payout|원장|분개/i },
  { category: "external_send", pattern: /mail\.send|send\s*mail|메일\s*발송|외부\s*발송|graphsendclient|카톡|kakao|\bsms\b|external\s*ai|외부\s*ai/i },
  { category: "notion_write", pattern: /notion|노션/i },
  { category: "access_control", pattern: /권한|permission|역할|\brole\b|계정|account|credential|자격\s*증명|secret|api\s*key|보기\s*키|키\s*발급|oauth/i },
  { category: "production_ops", pattern: /운영\s*시작|operating\s*start|production|운영\s*db|backup|백업|deploy|배포|데이터\s*삭제|drop\s+table/i },
];
const OWNER_LABELS = new Set(["needs-owner", "owner-decision", "대표결정", "대표-결정"]);
export const OWNER_APPROVED_LABEL = "owner-approved";
const DEFERRED_LABELS = new Set(["deferred", "wontfix", "on-hold", "hold", "보류"]);
const NON_ACTIONABLE_ISSUE_LABELS = new Set([
  "blocked",
  "status:blocked",
  "ci-blocked",
  "status:in-review",
  "status:in-progress",
]);

/** Category of an owner-only approval boundary named by a title or labels (money, sending, Notion, access, production), else null. */
export function ownerBoundaryCategory(title: string, labels: readonly string[] = []): string | null {
  const lowered = labels.map((l) => l.toLowerCase());
  if (lowered.includes(OWNER_APPROVED_LABEL)) return null;
  if (lowered.some((l) => OWNER_LABELS.has(l))) return "owner_label";
  const text = [title, ...labels].join(" ");
  return OWNER_BOUNDARY_RULES.find((rule) => rule.pattern.test(text))?.category ?? null;
}

function readinessBlocksAutoFix(
  readiness: PrMergeReadiness | null,
  listed: { number: number; headRefOid: string },
): boolean {
  if (!readiness) return false;
  // Only the existing list-only fallback can run without a successful inspection.
  if (!readiness.ok) return readiness.failureClass !== "unavailable";
  return (
    readiness.isDraft ||
    readiness.state !== "OPEN" ||
    readiness.number !== listed.number ||
    readiness.headRefOid !== listed.headRefOid
  );
}

export function isDeferredIssue(title: string, labels: readonly string[]): boolean {
  return /\[\s*(?:deferred|보류)\s*\]/i.test(title) || labels.some((l) => DEFERRED_LABELS.has(l.toLowerCase()));
}

/** Issue-only workflow labels that mean work is blocked, already in review/progress, or an umbrella program epic. */
export function isNonActionableIssueLabel(labels: readonly string[]): boolean {
  return labels.some((raw) => {
    const l = raw.toLowerCase();
    return NON_ACTIONABLE_ISSUE_LABELS.has(l) || l.startsWith("program:");
  });
}

export function blockEvidenceFingerprint(input: {
  headSha: string;
  failing: readonly string[];
  conflict: boolean;
  unresolvedCount: number;
  codexState: string;
  aiBlockedReason: string | null;
}): string {
  return [
    input.headSha,
    [...input.failing].sort().join(","),
    input.conflict ? "conflict" : "clean",
    String(input.unresolvedCount),
    input.codexState,
    input.aiBlockedReason ?? "",
  ].join("|");
}

/** Same block evidence does not enqueue again. A changed head, check, Codex state, or AI reason does. */
export function rejudgeAction(previousFingerprint: string | null, currentFingerprint: string): "skip" | "enqueue" {
  if (previousFingerprint === currentFingerprint) return "skip";
  return "enqueue";
}

export function issueBranchName(issueNumber: number): string {
  return `autoloop/issue-${issueNumber}`;
}

/** PR numbers explicitly named in an issue title (`PR #144`, `PR#121`). Bare `#N` is not a reference. */
export function explicitPrNumbers(title: string): number[] {
  const found: number[] = [];
  for (const match of title.matchAll(/\bPR\s*#(\d+)/gi)) {
    const n = Number(match[1]);
    if (!Number.isInteger(n) || n <= 0 || found.includes(n)) continue;
    found.push(n);
  }
  return found;
}

const REVIEW_SKIP_LOCKFILES = new Set([
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
]);

function isKnownLockfile(path: string): boolean {
  const base = path.split("/").pop() ?? path;
  return REVIEW_SKIP_LOCKFILES.has(base);
}

/** Skip only when the diff header is exactly `a/<known> b/<known>`. Extra tokens or an unparseable header stay reviewable. */
function isExactLockfileDiff(part: string): boolean {
  const headerLine = part.split("\n", 1)[0] ?? "";
  const header = headerLine.match(/^diff --git a\/(\S+) b\/(\S+)$/);
  if (!header) return false;
  return isKnownLockfile(header[1]) && isKnownLockfile(header[2]);
}

/**
 * Split a unified PR diff into review chunks of whole files so an AI reviewer always sees complete file diffs.
 * Fails closed when one file alone exceeds the chunk budget or the PR needs more than `maxChunks` reviews.
 */
export function chunkPrDiff(
  diff: string,
  maxBytes = 40_000,
  maxChunks = 6,
): { ok: true; chunks: Array<{ files: string[]; text: string }> } | { ok: false; reason: string } {
  const parts = diff.split(/^(?=diff --git )/m).filter((p) => p.trim());
  const chunks: Array<{ files: string[]; text: string }> = [];
  for (const part of parts) {
    const file = part.match(/^diff --git a\/(\S+)/)?.[1] ?? "unknown";
    if (isExactLockfileDiff(part)) continue;
    const size = Buffer.byteLength(part);
    if (size > maxBytes) return { ok: false, reason: `diff for ${file} is ${size} bytes, over the ${maxBytes}-byte review budget` };
    const last = chunks[chunks.length - 1];
    if (last && Buffer.byteLength(last.text) + size <= maxBytes) {
      last.files.push(file);
      last.text += part;
    } else {
      chunks.push({ files: [file], text: part });
    }
  }
  if (chunks.length > maxChunks) return { ok: false, reason: `diff needs ${chunks.length} review chunks (max ${maxChunks})` };
  return { ok: true, chunks };
}

/** Dedupe key that opens a fresh retry round once the previous round failed and its cooldown passed. */
export function retryableDedupeKey(
  store: AutoloopStore,
  baseKey: string,
  now: number,
  cooldownMs: number,
  maxRetries = 3,
): string {
  let key = baseKey;
  for (let round = 1; round <= maxRetries; round++) {
    const existing = store.findByDedupeKey(key);
    if (!existing || existing.state !== "failed" || now - existing.updatedAt < cooldownMs) return key;
    key = `${baseKey}:retry${round}`;
  }
  return key;
}

/** Ends the key of the one review a head gets after its fixer passed it without a new commit. */
export const AFTER_FIX_REVIEW = ":after-fix";

/** Inspection key for one head and merge state. The scan and the fix handover share it, so neither repeats the other's review. */
export function prInspectKey(
  repo: string,
  pr: { number: number; headRefOid: string },
  state: { mergeStateStatus?: string; held?: boolean; approved?: boolean },
): string {
  return `gh:pr_inspect:${repo}#${pr.number}:${pr.headRefOid.slice(0, 12)}:${(state.mergeStateStatus ?? "unknown").toLowerCase()}${state.held ? "-held" : ""}${state.approved ? ":approved" : ""}`;
}

export function prRejudgeKey(repo: string, pr: { number: number; headRefOid: string }): string {
  return `gh:pr_rejudge:${repo}#${pr.number}:${pr.headRefOid.slice(0, 12)}`;
}

const AFTER_CI_WAIT = ":after-ci";

/**
 * Key for the next inspection of a head whose last one ended without judging it: one more after a run that only waited
 * for CI, and one per release after a run that ended under a hold. Call it only for a PR that was read and is not held.
 */
function reopenUnjudged(store: AutoloopStore, inspectKey: string, now: number, cooldownMs: number): string {
  let key = inspectKey;
  for (let round = 1; ; round++) {
    const last = store.findByDedupeKey(retryableDedupeKey(store, key, now, cooldownMs));
    const result = last?.state === "completed" ? (last.resultSummary ?? "") : "";
    if (result.includes("Auto-merge held (pending_checks:") && !key.endsWith(AFTER_CI_WAIT)) key = `${key}${AFTER_CI_WAIT}`;
    else if (result.includes("Auto-merge held (blocked_")) key = `${inspectKey}:after-hold${round}`;
    else return key;
  }
}

/** Marks a blocked item that may run again once its hold is gone. Owner decisions, closed issues and merged PRs do not get it. */
export const HELD_PREFIX = "Held until released: ";

/** Queue an item again if only a hold stopped it. Call it once the scan has found the target actionable. */
function releaseHeld(store: AutoloopStore, dedupeKey: string, now: number): string {
  const item = store.findByDedupeKey(dedupeKey);
  if (item?.state === "blocked" && item.resultSummary?.startsWith(HELD_PREFIX)) {
    store.requeueDeferredWorkItem(item.id, now, "Hold released", now);
  }
  return dedupeKey;
}

/** Block work queued before its issue or PR was held, merged, or started needing an owner decision. Running items are left alone. */
function stopQueued(store: AutoloopStore, kind: "issue_implement" | "pr_fix", repo: string, targetRef: string, summary: string, now: number): void {
  for (const item of store.listWorkItems({ track: "github", state: "queued", limit: 1000 })) {
    if (item.repo !== repo || item.targetRef !== targetRef || item.kind !== kind) continue;
    store.finishWorkItem(item.id, "blocked", { summary }, now);
  }
}

/** Close a pending `[대표 결정]` record once the owner approved (label) or put the item on hold. */
function settleOwnerDecision(store: AutoloopStore, dedupeKey: string, outcome: "approved" | "hold", now: number): void {
  const pending = store.findByDedupeKey(dedupeKey);
  if (!pending || pending.state !== "blocked") return;
  store.finishWorkItem(
    pending.id,
    outcome === "approved" ? "completed" : "cancelled",
    { summary: outcome === "approved" ? "Owner approved a scope (owner-approved label)" : "Owner put this on hold" },
    now,
  );
}

/**
 * Close blocked records of a repo whose PR or issue is no longer open: `[대표 결정]` records and work
 * (such as an implementation) blocked on an owner decision. Nothing is left to decide on a closed target.
 */
function settleClosedTargets(store: AutoloopStore, repo: string, prefix: "pr#" | "issue#", openNumbers: Set<number>, now: number): void {
  for (const item of store.listWorkItems({ track: "github", state: "blocked", limit: 1000 })) {
    if (item.repo !== repo || !item.targetRef?.startsWith(prefix)) continue;
    if (openNumbers.has(Number(item.targetRef.slice(prefix.length)))) continue;
    store.finishWorkItem(item.id, "cancelled", { summary: `${prefix === "pr#" ? "PR" : "Issue"} is no longer open` }, now);
  }
}

function recordIssueRevalidation(
  store: AutoloopStore,
  input: { repo: string; issueNumber: number; title: string; url: string; branchName: string; mergedPrNumber: number; mergedPrUrl: string },
  now: number,
): void {
  const res = store.enqueueWorkItem(
    {
      dedupeKey: `gh:issue_revalidate:${input.repo}#${input.issueNumber}`,
      track: "github",
      kind: "issue_revalidate",
      source: "github",
      repo: input.repo,
      targetRef: `issue#${input.issueNumber}`,
      title: `[Revalidate] ${input.repo} #${input.issueNumber}: ${input.title.slice(0, 80)}`,
      description: [
        `Issue: ${input.url}`,
        `Merged PR: ${input.mergedPrUrl}`,
        `Branch ${input.branchName} already has merged PR #${input.mergedPrNumber}.`,
        "Do not implement again. This is a revalidation candidate only.",
      ].join("\n"),
      payload: {
        url: input.url,
        issueNumber: input.issueNumber,
        branchName: input.branchName,
        mergedPrNumber: input.mergedPrNumber,
        mergedPrUrl: input.mergedPrUrl,
        revalidationOnly: true,
      },
      priority: 20,
      initialState: "blocked",
    },
    now,
  );
  if (res.created) {
    store.finishWorkItem(res.item.id, "blocked", { summary: "Revalidation candidate: implementing PR already merged" }, now);
  }
}

function recordOwnerDecision(
  store: AutoloopStore,
  input: { dedupeKey: string; repo: string; targetRef: string; headSha?: string; title: string; url: string; category: string },
  now: number,
): void {
  const res = store.enqueueWorkItem(
    {
      dedupeKey: input.dedupeKey,
      track: "github",
      kind: "owner_decision",
      source: "github",
      repo: input.repo,
      targetRef: input.targetRef,
      headSha: input.headSha,
      title: `[대표 결정] ${input.repo} ${input.targetRef}: ${input.title.slice(0, 80)}`,
      description: `${input.url}\nOwner approval boundary: ${input.category}. Autoloop does not implement, push or merge this item.`,
      payload: { url: input.url, category: input.category },
      priority: 30,
      initialState: "blocked",
    },
    now,
  );
  if (res.created) {
    store.finishWorkItem(res.item.id, "blocked", { summary: `Owner decision required (${input.category})` }, now);
  }
}

/**
 * Fail-closed gate determining whether a PR is safe for automatic remote merge.
 * Rejects drafts, hold notices, merge conflicts, pending/failing CI, unresolved review
 * threads, unresolved Codex findings, or failed local/AI verification.
 */
export function evaluatePrAutoMergeEligibility(
  details: PrMergeReadiness,
  opts: {
    expectedHeadSha: string | null;
    hasLocalTestCommand: boolean;
    localVerifyPassed?: boolean | null;
    aiReviewVerdict?: "PASS" | "BLOCK" | null;
    aiReviewRequired?: boolean;
    /** Worker pre-gate only: let an independent review run before treating Codex failure as a merge block. */
    deferIndependentReview?: boolean;
  },
): PrAutoMergeDecision {
  const reject = (reason: string, pendingCi = false): PrAutoMergeDecision => ({
    eligible: false,
    reason,
    pendingCi,
    mergeMethod: null,
  });

  if (!details.ok) return reject(`pr_inspect_failed:${details.error ?? "unknown"}`);
  if (details.state === "MERGED") return reject("already_merged_remotely");
  if (details.state !== "OPEN") return reject(`pr_not_open_${details.state.toLowerCase()}`);
  if (details.isDraft) return reject("pr_is_draft");
  if (opts.expectedHeadSha && details.headRefOid !== opts.expectedHeadSha) {
    return reject("head_sha_mismatch");
  }

  const holdReason = detectPrHoldReason(details) ?? detectHeadRejection(details);
  if (holdReason) return reject(holdReason);

  if (details.mergeable !== "MERGEABLE") return reject(`not_mergeable_${details.mergeable.toLowerCase()}`);
  // GitHub reports UNSTABLE while checks are still running; the pending check below makes the item wait for them.
  const onlyWaitingOnChecks =
    details.mergeStateStatus === "UNSTABLE" && details.pendingChecks.length > 0 && details.failingChecks.length === 0;
  if (details.mergeStateStatus !== "CLEAN" && !onlyWaitingOnChecks) {
    return reject(`merge_state_${details.mergeStateStatus.toLowerCase()}`);
  }
  if (details.reviewDecision === "CHANGES_REQUESTED" || details.reviewDecision === "REVIEW_REQUIRED") {
    return reject(`review_decision_${details.reviewDecision.toLowerCase()}`);
  }
  if (details.unresolvedThreadCount > 0) return reject(`unresolved_review_threads_${details.unresolvedThreadCount}`);
  if (details.codexHasUnresolvedFindings || details.codexReviewState === "unresolved") {
    return reject("codex_unresolved_findings");
  }
  if (details.codexReviewState === "unavailable" && opts.aiReviewVerdict === "BLOCK") {
    return reject("ai_review_blocked");
  }
  if (details.codexReviewState === "unavailable" && opts.aiReviewVerdict !== "PASS" && !opts.deferIndependentReview) {
    return reject("codex_review_unavailable");
  }
  if (details.failingChecks.length > 0) return reject(`failing_checks:${details.failingChecks.slice(0, 3).join(",")}`);
  if (details.pendingChecks.length > 0) return reject(`pending_checks:${details.pendingChecks.slice(0, 3).join(",")}`, true);

  if (details.totalChecks === 0 && opts.localVerifyPassed !== true) {
    return reject("no_ci_checks_and_no_local_verify");
  }
  if (opts.localVerifyPassed === false) {
    return reject("local_verify_failed");
  }
  if (opts.hasLocalTestCommand && opts.localVerifyPassed !== true) {
    return reject("local_verify_missing");
  }
  if (opts.aiReviewVerdict === "BLOCK") {
    return reject("ai_review_blocked");
  }
  if (opts.aiReviewRequired && opts.aiReviewVerdict !== "PASS") {
    return reject("ai_review_missing_or_unconfirmed");
  }

  const mergeMethod = details.allowSquashMerge
    ? "squash"
    : details.allowMergeCommit
      ? "merge"
      : details.allowRebaseMerge
        ? "rebase"
        : null;
  if (!mergeMethod) return reject("no_merge_method_allowed");

  return {
    eligible: true,
    pendingCi: false,
    reason: "verified_clean",
    mergeMethod,
  };
}

function summarizeFailingChecks(pr: GhPrSummary): string[] {
  const failing: string[] = [];
  for (const c of pr.statusCheckRollup ?? []) {
    const state = String(c.state ?? c.conclusion ?? "").toUpperCase();
    if (["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(state)) {
      failing.push(`${c.name ?? c.context ?? "check"}=${state}`);
    }
  }
  return failing;
}

interface ChangeProbeCursor {
  at: number;
  hashes: Record<string, string>;
  failures: number;
}

export async function probeGitHubChanges(
  config: AutoloopConfig,
  store: AutoloopStore,
  gh: GhAdapter,
  now = Date.now(),
): Promise<GitHubScanResult> {
  const empty = { scannedRepos: 0, enqueued: 0, errors: [] as string[] };
  const interval = config.github.changeProbeSeconds;
  if (!config.github.enabled || !interval || !config.github.repos.length) return empty;
  const key = "github:change_probe";
  const prev = store.getCursor<ChangeProbeCursor>(key);
  const delay = interval * 1000 * 2 ** Math.min(prev?.failures ?? 0, 4);
  if (prev && now >= prev.at && now - prev.at < delay) return empty;

  const repos = config.github.repos.map(r => r.repo);
  let hashes: Record<string, string>;
  try {
    hashes = await gh.probeOpenWork(repos);
  } catch {
    store.setCursor(key, {
      at: now, hashes: prev?.hashes ?? {}, failures: (prev?.failures ?? 0) + 1, error: "probe_failed",
    }, now);
    return { ...empty, errors: ["github change probe failed"] };
  }

  const changed = repos.filter(repo => prev?.hashes[repo] !== hashes[repo]);
  const result = changed.length
    ? await runGitHubScan(config, store, gh, now, true, new Set(changed))
    : empty;
  // A capped or failed pass can leave items unread even in its last repository.
  const complete = result.errors.length === 0 && result.enqueued < config.github.maxNewTasksPerScan;
  store.setCursor(key, {
    at: now, hashes: complete ? hashes : prev?.hashes ?? {},
    failures: result.errors.length ? (prev?.failures ?? 0) + 1 : 0,
    changed, pending: !complete, scannedRepos: result.scannedRepos, enqueued: result.enqueued,
  }, now);
  return result;
}

export async function runGitHubScan(
  config: AutoloopConfig,
  store: AutoloopStore,
  gh: GhAdapter,
  now = Date.now(),
  force = false,
  changedRepos?: ReadonlySet<string>,
): Promise<GitHubScanResult> {
  if (!config.github.enabled) {
    return { scannedRepos: 0, enqueued: 0, errors: [] };
  }

  const lastScan = store.getCursor<{ at: number }>("github:last_scan");
  if (!force && lastScan && now - lastScan.at < config.github.scanIntervalSeconds * 1000) {
    return { scannedRepos: 0, enqueued: 0, errors: [] };
  }

  let enqueued = 0;
  let scannedRepos = 0;
  let prsRead = 0;
  let issuesRead = 0;
  const issuesDisabled: string[] = [];
  const errors: string[] = [];
  const openEvidence: Record<string, { prs?: { underCap: boolean; numbers: number[] }; issues?: { underCap: boolean; numbers: number[] } }> = {};
  let stoppedForCap = false;
  const cap = config.github.maxNewTasksPerScan;
  const retryCooldownMs = (config.github.failedRetryCooldownHours ?? 6) * 3600_000;

  for (const repoCfg of config.github.repos) {
    if (changedRepos && !changedRepos.has(repoCfg.repo)) continue;
    if (enqueued >= cap) {
      stoppedForCap = true;
      break;
    }
    scannedRepos++;

    const localAvailable = Boolean(repoCfg.localPath && existsSync(repoCfg.localPath));
    const prRes = await gh.listOpenPrs(repoCfg.repo);
    if (!prRes.ok) {
      errors.push(`${repoCfg.repo} PRs: ${prRes.error}`);
    } else {
      prsRead += prRes.items.length;
      const prNumbers = prRes.items.map((pr) => pr.number);
      openEvidence[repoCfg.repo] = {
        ...openEvidence[repoCfg.repo],
        prs: prRes.items.length < 20 ? { underCap: true, numbers: prNumbers } : { underCap: false, numbers: [] },
      };
      if (prRes.items.length < 20) {
        settleClosedTargets(store, repoCfg.repo, "pr#", new Set(prNumbers), now);
      }
      for (const pr of prRes.items) {
        if (enqueued >= cap) break;
        const prLabels = (pr.labels ?? []).map((l) => l.name.toLowerCase());
        const prOwnerKey = `gh:pr_owner:${repoCfg.repo}#${pr.number}:${pr.headRefOid.slice(0, 12)}`;
        if (isDeferredIssue(pr.title, prLabels)) {
          settleOwnerDecision(store, prOwnerKey, "hold", now);
          continue;
        }
        const approvedSuffix = prLabels.includes(OWNER_APPROVED_LABEL) ? ":approved" : "";
        if (approvedSuffix) settleOwnerDecision(store, prOwnerKey, "approved", now);
        const prBoundary = ownerBoundaryCategory(pr.title, prLabels);
        if (prBoundary) {
          recordOwnerDecision(
            store,
            {
              dedupeKey: prOwnerKey,
              repo: repoCfg.repo,
              targetRef: `pr#${pr.number}`,
              headSha: pr.headRefOid,
              title: pr.title,
              url: pr.url,
              category: prBoundary,
            },
            now,
          );
          continue;
        }
        const failingChecks = summarizeFailingChecks(pr);
        const statuses = await gh.listCommitStatuses(repoCfg.repo, pr.headRefOid);
        for (const st of statuses) {
          if (st.state === "failure" || st.state === "error") {
            failingChecks.push(`${st.context}=${st.state}`);
          }
        }
        const readiness = !pr.isDraft ? await gh.inspectPrMergeReadiness(repoCfg.repo, pr.number) : null;
        if (readiness?.ok) {
          for (const fc of readiness.failingChecks) {
            failingChecks.push(fc);
          }
        }

        const uniqueFail = [...new Set(failingChecks)];
        const hasConflict = pr.mergeable === "CONFLICTING" || readiness?.mergeable === "CONFLICTING";
        const listedBody = typeof pr.body === "string" ? pr.body : "";
        const inspectedBody = readiness?.ok ? readiness.body : "";
        // The list and the inspect read the body at different moments. A marker in either one holds the PR.
        const holdReason = detectPrHoldReason(
          readiness?.ok
            ? {
                ...readiness,
                body: [listedBody, inspectedBody].filter(Boolean).join("\n"),
                labels: readiness.labels ?? prLabels,
              }
            : {
                title: pr.title,
                body: listedBody,
                baseRefName: pr.baseRefName,
                commentsText: [],
                labels: prLabels,
              },
        );
        if (holdReason) stopQueued(store, "pr_fix", repoCfg.repo, `pr#${pr.number}`, `${HELD_PREFIX}${holdReason}`, now);
        const readinessGap = readinessBlocksAutoFix(readiness, pr);
        const unresolvedCount = readiness?.ok ? readiness.unresolvedThreadCount : 0;
        const codexState = readiness?.ok ? readiness.codexReviewState : "absent";
        const codexUnresolved = codexState === "unresolved";
        const pendingCount = readiness?.ok ? readiness.pendingChecks.length : 0;
        const aiBlockCursor = store.getCursor<{ headRefOid?: string; reason?: string }>(
          `gh:ai_block:${repoCfg.repo}#${pr.number}`,
        );
        const aiBlockedReason =
          aiBlockCursor?.headRefOid === pr.headRefOid ? (aiBlockCursor.reason ?? "ai_review_blocked") : null;

        const failingOrConflict = uniqueFail.length > 0 || hasConflict;
        const hasTechnicalBlock =
          !holdReason &&
          !pr.isDraft &&
          (failingOrConflict || unresolvedCount > 0 || codexUnresolved || Boolean(aiBlockedReason));

        const blockFingerprint = blockEvidenceFingerprint({
          headSha: pr.headRefOid,
          failing: uniqueFail,
          conflict: hasConflict,
          unresolvedCount,
          codexState,
          aiBlockedReason,
        });
        const evidenceKey = `gh:block_evidence:${repoCfg.repo}#${pr.number}`;
        const previousFingerprint = store.getCursor<{ fingerprint?: string }>(evidenceKey)?.fingerprint ?? null;
        const rejudgeKey = prRejudgeKey(repoCfg.repo, pr);
        const inspectActive = store.findActivePrInspect(repoCfg.repo, `pr#${pr.number}`, pr.headRefOid) !== null;
        if (!readinessGap && hasTechnicalBlock) {
          const prevRejudge = store.getCursor<{ done?: boolean; cycle?: number }>(rejudgeKey);
          const cycle = prevRejudge?.done === false ? (prevRejudge.cycle ?? 1) : (prevRejudge?.cycle ?? 0) + 1;
          store.setCursor(rejudgeKey, { done: false, cycle }, now);
          store.setCursor(evidenceKey, { fingerprint: blockFingerprint, at: now }, now);
          const reasonParts = [
            uniqueFail.length > 0 ? `failing checks: ${uniqueFail.join(", ")}` : "",
            hasConflict ? "merge conflict vs base" : "",
            unresolvedCount > 0 ? `unresolved review threads: ${unresolvedCount}` : "",
            codexUnresolved ? "unresolved Codex findings" : "",
            aiBlockedReason ? `AI review block: ${aiBlockedReason}` : "",
          ].filter(Boolean);
          const reason = reasonParts.join("; ");

          const maxFixRounds = config.github.maxAutoFixRoundsPerPr ?? 2;
          const recentFixCount = store.countWorkItemsByTargetSince(
            repoCfg.repo,
            `pr#${pr.number}`,
            "pr_fix",
            now - 24 * 3600_000,
          );
          if (localAvailable && recentFixCount >= maxFixRounds) {
            const capKey = `gh:pr_cap_notified:${repoCfg.repo}#${pr.number}`;
            const prevCap = store.getCursor<{ headRefOid?: string }>(capKey);
            if (prevCap?.headRefOid !== pr.headRefOid) {
              store.audit(
                "pr.auto_fix_cap_reached",
                `${repoCfg.repo}#${pr.number}`,
                { headRefOid: pr.headRefOid, recentFixCount, maxFixRounds, reason },
                now,
              );
              store.setCursor(capKey, { headRefOid: pr.headRefOid, at: now, reason }, now);
            }
            continue;
          }

          // Without a checkout this queues an inspection, not a fix.
          if (!localAvailable && inspectActive) continue;
          const threadSummaries = (readiness?.unresolvedThreads ?? []).slice(0, 8).map((t, idx) => {
            const loc = t.path ? `${t.path}${t.line ? `:${t.line}` : ""}` : "general";
            const last = t.comments[t.comments.length - 1];
            return `${idx + 1}. [${loc}${t.isOutdated ? " outdated" : ""}] ${last?.author ?? "reviewer"}: ${(last?.body ?? "").replace(/\s+/g, " ").slice(0, 260)}`;
          });
          const ciFailureLogs =
            uniqueFail.length > 0 ? await gh.inspectFailedCiLogs(repoCfg.repo, pr.headRefOid, 2) : [];
          const useHideMission =
            localAvailable && config.github.hideMissionForPrFix !== false;

          const res = store.enqueueWorkItem(
            {
              dedupeKey: releaseHeld(
                store,
                retryableDedupeKey(
                  store,
                  `gh:pr_fix:${repoCfg.repo}#${pr.number}:${pr.headRefOid.slice(0, 12)}${
                    aiBlockedReason ? `:ai-${createHash("sha1").update(aiBlockedReason).digest("hex").slice(0, 8)}` : ""
                  }${approvedSuffix}`,
                  now,
                  retryCooldownMs,
                ),
                now,
              ),
              track: "github",
              kind: localAvailable ? "pr_fix" : "pr_inspect",
              source: "github",
              repo: repoCfg.repo,
              targetRef: `pr#${pr.number}`,
              headSha: pr.headRefOid,
              title: `[PR Fix] ${repoCfg.repo} #${pr.number}: ${pr.title.slice(0, 80)}`,
              description: [
                `PR: ${pr.url}`,
                `Branch: ${pr.headRefName} -> ${pr.baseRefName} (head ${pr.headRefOid.slice(0, 10)})`,
                `Trigger: ${reason}`,
                `Local Checkout: ${localAvailable ? repoCfg.localPath : "NONE (remote inspect only)"}`,
                repoCfg.testCommand ? `Configured Test Cmd: ${repoCfg.testCommand}` : "",
                threadSummaries.length > 0
                  ? `Unresolved Review Threads (${unresolvedCount}):\n${threadSummaries.join("\n")}`
                  : "",
                ciFailureLogs.length > 0 ? `Failed CI Excerpts:\n${ciFailureLogs.join("\n\n")}` : "",
                useHideMission
                  ? "Mode: Run as Hide Mission Conductor (`hide mission create --scope pr`, cross-model review/verify, non-force push when `autoPush=true`); only autoloop's gate merges."
                  : "Policy: Work in isolated git worktree, run checks/tests, record verified fix commit or root cause locally without force-pushing; auto-merge runs strictly via the verified orchestrator gate when all checks pass.",
              ]
                .filter(Boolean)
                .join("\n"),
              payload: {
                url: pr.url,
                prNumber: pr.number,
                prTitle: pr.title,
                headRefName: pr.headRefName,
                baseRefName: pr.baseRefName,
                headRefOid: pr.headRefOid,
                failingChecks: uniqueFail,
                hasConflict,
                unresolvedThreadCount: unresolvedCount,
                unresolvedThreads: readiness?.unresolvedThreads ?? [],
                codexHasUnresolvedFindings: codexUnresolved,
                aiBlockedReason,
                ciFailureLogs,
                triggerReason: reason,
                localPath: localAvailable ? repoCfg.localPath : null,
                testCommand: repoCfg.testCommand,
                preferHide: localAvailable,
                hideMode: useHideMission ? "mission_conductor" : "worker",
              },
              priority: 85,
            },
            now,
          );
          if (res.created) enqueued++;
        } else if (!pr.isDraft && pendingCount === 0) {
          // Leave the cursors alone: the next scan decides again once the active inspection has finished.
          if (inspectActive) continue;
          const priorBlockSameHead = Boolean(previousFingerprint?.startsWith(`${pr.headRefOid}|`));
          const rejudge = store.getCursor<{ done?: boolean; cycle?: number; inspectKey?: string }>(rejudgeKey);
          const oneShotRejudge = priorBlockSameHead || Boolean(rejudge);
          if (oneShotRejudge) {
            if (previousFingerprint) store.setCursor(evidenceKey, { fingerprint: "", clearedAt: now }, now);
          }
          // An inspect finished under a hold says nothing about the PR once the hold is gone, so it gets its own key.
          const inspectBase = prInspectKey(repoCfg.repo, pr, {
            mergeStateStatus: readiness?.mergeStateStatus,
            held: Boolean(holdReason),
            approved: Boolean(approvedSuffix),
          });
          const liftCycle = rejudge?.cycle ?? 1;
          const priorInspect = oneShotRejudge ? store.findByDedupeKey(inspectBase) : null;
          const storedKey = rejudge?.inspectKey;
          const storedMatches = typeof storedKey === "string" && (storedKey === inspectBase || storedKey.startsWith(`${inspectBase}:`));
          const currentKey = storedMatches
            ? storedKey
            : (priorInspect?.state === "completed" ? `${inspectBase}:cycle${liftCycle}` : inspectBase);
          // The gate also holds a rejected head, so a rejection that still stands is not a release.
          const released = readiness?.ok === true && !holdReason && !detectHeadRejection(readiness);
          const inspectKey = released ? reopenUnjudged(store, currentKey, now, retryCooldownMs) : currentKey;
          if (oneShotRejudge) {
            store.setCursor(rejudgeKey, { done: rejudge?.done === true, at: now, cycle: liftCycle, inspectKey }, now);
          }
          const original = store.findByDedupeKey(inspectKey);
          if (oneShotRejudge && storedKey === inspectKey && rejudge?.done === true && (!original || original.state !== "failed")) {
            continue;
          }
          const dedupeKey = retryableDedupeKey(store, inspectKey, now, retryCooldownMs);
          const retryHit = dedupeKey === inspectKey ? original : store.findByDedupeKey(dedupeKey);
          if (retryHit && retryHit.state !== "failed") {
            continue;
          }
          const res = store.enqueueWorkItem(
            {
              dedupeKey,
              track: "github",
              kind: "pr_inspect",
              source: "github",
              repo: repoCfg.repo,
              targetRef: `pr#${pr.number}`,
              headSha: pr.headRefOid,
              title: `[PR Inspect] ${repoCfg.repo} #${pr.number}: ${pr.title.slice(0, 80)}`,
              description: [
                `PR: ${pr.url}`,
                `Branch: ${pr.headRefName} -> ${pr.baseRefName} (head ${pr.headRefOid.slice(0, 10)})`,
                `Review Decision: ${pr.reviewDecision || "NONE"}`,
                holdReason ? `Explicit Hold Marker Detected: ${holdReason} (read-only hold)` : "",
                repoCfg.testCommand ? `Configured Test Cmd: ${repoCfg.testCommand}` : "",
                "Inspect diff, check status, and explicit do-not-merge holds in isolated worktree; run configured verification and emit AUTOLOOP_VERIFY: PASS or BLOCK.",
              ]
                .filter(Boolean)
                .join("\n"),
              payload: {
                url: pr.url,
                prNumber: pr.number,
                headRefName: pr.headRefName,
                baseRefName: pr.baseRefName,
                headRefOid: pr.headRefOid,
                localPath: localAvailable ? repoCfg.localPath : null,
                testCommand: repoCfg.testCommand,
                preferHide: false,
              },
              priority: 55,
            },
            now,
          );
          if (oneShotRejudge) store.setCursor(rejudgeKey, { done: true, at: now, cycle: liftCycle, inspectKey }, now);
          if (res.created) enqueued++;
        } else if (
          pr.isDraft &&
          config.github.promoteSafeDrafts &&
          !failingOrConflict &&
          !holdReason
        ) {
          const draftReadiness = await gh.inspectPrMergeReadiness(repoCfg.repo, pr.number);
          // Failed inspection is not "no hold". Do not enqueue ready/write.
          const confirmedHold = draftReadiness.ok ? detectPrHoldReason(draftReadiness) : "pr_inspect_failed";
          if (confirmedHold) {
            // Confirmed hold, including an integration-session owner, or a failed inspect: do not mark ready.
          } else {
            const res = store.enqueueWorkItem(
              {
                dedupeKey: retryableDedupeKey(
                  store,
                  `gh:pr_promote:${repoCfg.repo}#${pr.number}:${pr.headRefOid.slice(0, 12)}${approvedSuffix}`,
                  now,
                  retryCooldownMs,
                ),
                track: "github",
                kind: "pr_promote",
                source: "github",
                repo: repoCfg.repo,
                targetRef: `pr#${pr.number}`,
                headSha: pr.headRefOid,
                title: `[PR Promote] ${repoCfg.repo} #${pr.number}: ${pr.title.slice(0, 80)}`,
                description: [
                  `PR: ${pr.url}`,
                  `Branch: ${pr.headRefName} -> ${pr.baseRefName} (head ${pr.headRefOid.slice(0, 10)})`,
                  "Draft without hold markers: verify locally and with CI, then mark ready so the fail-closed merge gate can take it.",
                ].join("\n"),
                payload: {
                  url: pr.url,
                  prNumber: pr.number,
                  headRefName: pr.headRefName,
                  baseRefName: pr.baseRefName,
                  headRefOid: pr.headRefOid,
                  localPath: localAvailable ? repoCfg.localPath : null,
                  testCommand: repoCfg.testCommand,
                  preferHide: false,
                },
                priority: 50,
              },
              now,
            );
            if (res.created) enqueued++;
          }
        }
      }
    }

    if (enqueued >= cap) break;

    const runsRes = changedRepos ? null : await gh.listRecentRuns(repoCfg.repo, repoCfg.defaultBranch || "main");
    if (runsRes?.ok && runsRes.items.length > 0) {
      const latest = runsRes.items[0];
      if (latest.conclusion === "failure" || latest.conclusion === "timed_out") {
        const res = store.enqueueWorkItem(
          {
            dedupeKey: `gh:ci_main:${repoCfg.repo}:${latest.headSha.slice(0, 12)}:${latest.databaseId}`,
            track: "github",
            kind: localAvailable ? "ci_fix" : "ci_inspect",
            source: "github",
            repo: repoCfg.repo,
            targetRef: `${repoCfg.defaultBranch}#run-${latest.databaseId}`,
            headSha: latest.headSha,
            title: `[CI Failure] ${repoCfg.repo} ${repoCfg.defaultBranch}: ${latest.name}`,
            description: [
              `Workflow run failed: ${latest.url}`,
              `Branch: ${latest.headBranch} @ ${latest.headSha}`,
              repoCfg.testCommand ? `Local verify command: ${repoCfg.testCommand}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            payload: {
              runId: latest.databaseId,
              url: latest.url,
              headSha: latest.headSha,
              localPath: localAvailable ? repoCfg.localPath : null,
              testCommand: repoCfg.testCommand,
              preferHide: localAvailable,
            },
            priority: 90,
          },
          now,
        );
        if (res.created) enqueued++;
      }
    }

    if (enqueued >= cap) {
      stoppedForCap = true;
      break;
    }

    const issuesRes = await gh.listOpenIssues(repoCfg.repo);
    if (issuesRes.issuesDisabled) {
      issuesDisabled.push(repoCfg.repo);
    } else if (!issuesRes.ok) {
      errors.push(`${repoCfg.repo} issues: ${issuesRes.error}`);
    } else {
      issuesRead += issuesRes.items.length;
      const issueNumbers = issuesRes.items.map((issue) => issue.number);
      openEvidence[repoCfg.repo] = {
        ...openEvidence[repoCfg.repo],
        issues: issuesRes.items.length < 100
          ? { underCap: true, numbers: issueNumbers }
          : { underCap: false, numbers: [] },
      };
      if (issuesRes.items.length < 100) {
        settleClosedTargets(store, repoCfg.repo, "issue#", new Set(issueNumbers), now);
      }
      const openPrBranches = prRes.ok ? new Set(prRes.items.map((pr) => pr.headRefName)) : null;
      for (const issue of issuesRes.items) {
        if (enqueued >= cap) break;
        const labels = issue.labels.map((l) => l.name.toLowerCase());
        const issueOwnerKey = `gh:issue_owner:${repoCfg.repo}#${issue.number}`;
        if (isDeferredIssue(issue.title, labels)) {
          settleOwnerDecision(store, issueOwnerKey, "hold", now);
          stopQueued(store, "issue_implement", repoCfg.repo, `issue#${issue.number}`, `${HELD_PREFIX}issue is deferred or held`, now);
          continue;
        }
        const issueApproved = labels.includes(OWNER_APPROVED_LABEL);
        if (issueApproved) {
          settleOwnerDecision(store, issueOwnerKey, "approved", now);
          // Approval settles only a row the owner boundary stopped. One stopped by a hold or a merged PR keeps its own reason.
          const implementKey = `gh:issue_impl:${repoCfg.repo}#${issue.number}`;
          if (/owner[ _](?:decision|boundary)/i.test(store.findByDedupeKey(implementKey)?.resultSummary ?? "")) {
            settleOwnerDecision(store, implementKey, "approved", now);
          }
        }
        const boundary = ownerBoundaryCategory(issue.title, labels);
        if (boundary) {
          recordOwnerDecision(
            store,
            {
              dedupeKey: issueOwnerKey,
              repo: repoCfg.repo,
              targetRef: `issue#${issue.number}`,
              title: issue.title,
              url: issue.url,
              category: boundary,
            },
            now,
          );
          stopQueued(store, "issue_implement", repoCfg.repo, `issue#${issue.number}`, `Owner decision required (${boundary})`, now);
          continue;
        }
        // Owner approval does not override a workflow label: an approved issue can still be blocked or in progress elsewhere.
        if (isNonActionableIssueLabel(labels)) {
          stopQueued(store, "issue_implement", repoCfg.repo, `issue#${issue.number}`, `${HELD_PREFIX}workflow label`, now);
          continue;
        }
        const branchName = issueBranchName(issue.number);
        if (!config.github.autoImplementIssues || !localAvailable || !openPrBranches || openPrBranches.has(branchName)) {
          continue;
        }
        if (prRes.ok && prRes.items.length >= 20) {
          let covered: boolean | null;
          try {
            covered = await gh.hasOpenPrForBranch(repoCfg.repo, branchName);
          } catch (err) {
            errors.push(`${repoCfg.repo} open PR list capped; branch lookup failed for ${branchName}: ${String(err)}`);
            continue;
          }
          if (covered !== false) {
            if (covered === null) {
              errors.push(`${repoCfg.repo} open PR list capped; branch lookup failed for ${branchName}`);
            }
            continue;
          }
        }
        const titledPrs = explicitPrNumbers(issue.title);
        if (titledPrs.length > 0) {
          let mergedRef: { number: number; url: string; headRefName: string } | null = null;
          let everySettled = true;
          for (const prNumber of titledPrs) {
            const viewed = await gh.viewPullRequest(repoCfg.repo, prNumber);
            if (viewed.status === "merged") {
              mergedRef = viewed;
              continue;
            }
            if (viewed.status === "closed") continue;
            everySettled = false;
            if (viewed.status === "unknown") {
              errors.push(`${repoCfg.repo} title PR #${prNumber} lookup failed for issue #${issue.number}`);
            }
          }
          if (everySettled && mergedRef) {
            stopQueued(store, "issue_implement", repoCfg.repo, `issue#${issue.number}`, `PR #${mergedRef.number} is already merged`, now);
            recordIssueRevalidation(
              store,
              {
                repo: repoCfg.repo,
                issueNumber: issue.number,
                title: issue.title,
                url: issue.url,
                branchName: mergedRef.headRefName,
                mergedPrNumber: mergedRef.number,
                mergedPrUrl: mergedRef.url,
              },
              now,
            );
          }
          continue;
        }
        const merged = await gh.findMergedPrForBranch(repoCfg.repo, branchName);
        if (merged.status === "unknown") {
          errors.push(`${repoCfg.repo} merged PR lookup failed for ${branchName}`);
          continue;
        }
        if (merged.status === "merged") {
          stopQueued(store, "issue_implement", repoCfg.repo, `issue#${issue.number}`, `PR #${merged.number} is already merged`, now);
          recordIssueRevalidation(
            store,
            {
              repo: repoCfg.repo,
              issueNumber: issue.number,
              title: issue.title,
              url: issue.url,
              branchName,
              mergedPrNumber: merged.number,
              mergedPrUrl: merged.url,
            },
            now,
          );
          continue;
        }
        const isPriorityBug = labels.some((l) => l.includes("bug") || l.includes("auto") || l.includes("ci"));
        const res = store.enqueueWorkItem(
          {
            dedupeKey: releaseHeld(
              store,
              retryableDedupeKey(
                store,
                `gh:issue_impl:${repoCfg.repo}#${issue.number}${issueApproved ? ":approved" : ""}`,
                now,
                retryCooldownMs,
              ),
              now,
            ),
            track: "github",
            kind: "issue_implement",
            source: "github",
            repo: repoCfg.repo,
            targetRef: `issue#${issue.number}`,
            title: `[Issue Implement] ${repoCfg.repo} #${issue.number}: ${issue.title.slice(0, 80)}`,
            description: [
              `Issue: ${issue.url}`,
              `Labels: ${labels.join(", ") || "none"}`,
              `Implement on branch ${branchName}, verify, push it and open a ready PR that closes the issue; the fail-closed merge gate merges it.`,
            ].join("\n"),
            payload: {
              url: issue.url,
              issueNumber: issue.number,
              issueTitle: issue.title,
              labels,
              branchName,
              baseRefName: repoCfg.defaultBranch || "main",
              localPath: repoCfg.localPath,
              testCommand: repoCfg.testCommand,
              preferHide: true,
              hideMode: "mission_conductor",
            },
            priority: isPriorityBug ? 65 : 45,
          },
          now,
        );
        if (res.created) enqueued++;
      }
    }
  }

  const scanComplete = errors.length === 0 && !stoppedForCap;
  store.setCursor(changedRepos ? "github:last_change_scan" : "github:last_scan", {
    at: now, scannedRepos, prsRead, issuesRead, issuesDisabled, enqueued, errors,
    pending: !scanComplete,
    ...(scanComplete ? { openEvidence } : {}),
    ...(changedRepos ? { repos: [...changedRepos] } : {}),
  }, now);
  return { scannedRepos, enqueued, errors };
}

export function findRepoConfig(config: AutoloopConfig, repo: string | null): RepoConfig | null {
  if (!repo) return null;
  return config.github.repos.find((r) => r.repo === repo) ?? null;
}
