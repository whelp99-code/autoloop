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

/** Detect explicit draft/test titles or explicit do-not-merge notices in PR metadata. */
export function detectPrHoldReason(
  details: Pick<PrMergeReadiness, "title" | "body" | "baseRefName" | "commentsText">,
): string | null {
  const title = details.title.trim();
  if (/^(?:\[\s*(?:draft|wip|시험)\s*\]|\s*(?:draft|wip|시험)\s*:)/i.test(title)) {
    return "blocked_hold_title";
  }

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

  const holdReason = detectPrHoldReason(details);
  if (holdReason) return reject(holdReason);

  if (details.mergeable !== "MERGEABLE") return reject(`not_mergeable_${details.mergeable.toLowerCase()}`);
  if (details.mergeStateStatus !== "CLEAN") return reject(`merge_state_${details.mergeStateStatus.toLowerCase()}`);
  if (details.reviewDecision === "CHANGES_REQUESTED" || details.reviewDecision === "REVIEW_REQUIRED") {
    return reject(`review_decision_${details.reviewDecision.toLowerCase()}`);
  }
  if (details.unresolvedThreadCount > 0) return reject(`unresolved_review_threads_${details.unresolvedThreadCount}`);
  if (details.codexHasUnresolvedFindings) return reject("codex_unresolved_findings");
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

export async function runGitHubScan(
  config: AutoloopConfig,
  store: AutoloopStore,
  gh: GhAdapter,
  now = Date.now(),
  force = false,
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
  const errors: string[] = [];
  const cap = config.github.maxNewTasksPerScan;

  for (const repoCfg of config.github.repos) {
    if (enqueued >= cap) break;
    scannedRepos++;

    const localAvailable = Boolean(repoCfg.localPath && existsSync(repoCfg.localPath));
    const prRes = await gh.listOpenPrs(repoCfg.repo);
    if (!prRes.ok) {
      errors.push(`${repoCfg.repo} PRs: ${prRes.error}`);
    } else {
      for (const pr of prRes.items) {
        if (enqueued >= cap) break;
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
        const holdReason = readiness?.ok ? detectPrHoldReason(readiness) : null;
        const unresolvedCount = readiness?.ok ? readiness.unresolvedThreadCount : 0;
        const codexUnresolved = readiness?.ok ? readiness.codexHasUnresolvedFindings : false;
        const pendingCount = readiness?.ok ? readiness.pendingChecks.length : 0;
        const aiBlockCursor = store.getCursor<{ headRefOid?: string; reason?: string }>(
          `gh:ai_block:${repoCfg.repo}#${pr.number}`,
        );
        const aiBlockedReason =
          aiBlockCursor?.headRefOid === pr.headRefOid ? (aiBlockCursor.reason ?? "ai_review_blocked") : null;

        const hasTechnicalBlock =
          !holdReason &&
          !pr.isDraft &&
          (uniqueFail.length > 0 ||
            hasConflict ||
            unresolvedCount > 0 ||
            codexUnresolved ||
            Boolean(aiBlockedReason));

        if (hasTechnicalBlock || (!readiness?.ok && (uniqueFail.length > 0 || hasConflict))) {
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
            store.audit(
              "pr.auto_fix_cap_reached",
              `${repoCfg.repo}#${pr.number}`,
              { headRefOid: pr.headRefOid, recentFixCount, maxFixRounds, reason },
              now,
            );
            continue;
          }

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
              dedupeKey: `gh:pr_fix:${repoCfg.repo}#${pr.number}:${pr.headRefOid.slice(0, 12)}`,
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
                  ? "Mode: Run as Hide Mission Conductor (`hide mission create --scope merge`, cross-model review/verify, non-force push when `autoPush=true`)."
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
          const res = store.enqueueWorkItem(
            {
              dedupeKey: `gh:pr_inspect:${repoCfg.repo}#${pr.number}:${pr.headRefOid.slice(0, 12)}`,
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
          if (res.created) enqueued++;
        }
      }
    }

    if (enqueued >= cap) break;

    const runsRes = await gh.listRecentRuns(repoCfg.repo, repoCfg.defaultBranch || "main");
    if (runsRes.ok && runsRes.items.length > 0) {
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

    if (enqueued >= cap) break;

    const issuesRes = await gh.listOpenIssues(repoCfg.repo);
    if (!issuesRes.ok) {
      errors.push(`${repoCfg.repo} issues: ${issuesRes.error}`);
    } else {
      for (const issue of issuesRes.items.slice(0, 3)) {
        if (enqueued >= cap) break;
        const labels = issue.labels.map((l) => l.name.toLowerCase());
        const isPriorityBug = labels.some((l) => l.includes("bug") || l.includes("auto") || l.includes("ci"));
        const res = store.enqueueWorkItem(
          {
            dedupeKey: `gh:issue:${repoCfg.repo}#${issue.number}:${issue.updatedAt}`,
            track: "github",
            kind: "issue_triage",
            source: "github",
            repo: repoCfg.repo,
            targetRef: `issue#${issue.number}`,
            title: `[Issue Triage] ${repoCfg.repo} #${issue.number}: ${issue.title.slice(0, 80)}`,
            description: [
              `Issue: ${issue.url}`,
              `Labels: ${labels.join(", ") || "none"}`,
              "Inspect issue, locate relevant files cleanly, and produce triage analysis / reproducible test plan.",
            ].join("\n"),
            payload: {
              url: issue.url,
              issueNumber: issue.number,
              labels,
              localPath: localAvailable ? repoCfg.localPath : null,
              testCommand: repoCfg.testCommand,
            },
            priority: isPriorityBug ? 65 : 40,
          },
          now,
        );
        if (res.created) enqueued++;
      }
    }
  }

  store.setCursor("github:last_scan", { at: now, scannedRepos, enqueued, errors }, now);
  return { scannedRepos, enqueued, errors };
}

export function findRepoConfig(config: AutoloopConfig, repo: string | null): RepoConfig | null {
  if (!repo) return null;
  return config.github.repos.find((r) => r.repo === repo) ?? null;
}
