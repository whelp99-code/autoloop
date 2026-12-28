import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GhAdapter, parseCodexHasUnresolvedFindings, parseCodexReviewState, type PrMergeReadiness } from "../src/adapters/gh.ts";
import { HcAdapter } from "../src/adapters/hc.ts";
import { HideAdapter } from "../src/adapters/hide.ts";
import { SlackReadAdapter } from "../src/adapters/slack.ts";
import { SystemdHealthAdapter } from "../src/adapters/systemd.ts";
import { loadConfig } from "../src/config.ts";
import { AutoloopOrchestrator } from "../src/orchestrator.ts";
import { AutoloopStore } from "../src/store.ts";
import { dependencyInstallCommand, repoNodeBinDir } from "../src/node-runtime.ts";
import {
  blockEvidenceFingerprint,
  chunkPrDiff,
  detectPrHoldReason,
  evaluatePrAutoMergeEligibility,
  isDeferredIssue,
  isNonActionableIssueLabel,
  ownerBoundaryCategory,
  HELD_PREFIX,
  prFixRefusal,
  rejudgeAction,
  retryableDedupeKey,
  runGitHubScan,
} from "../src/tracks/github.ts";
import { boundedAiReviewTimeoutMs } from "../src/ai.ts";
import { partitionHealthView, partitionWorkOutcomes } from "../src/report.ts";

function makeReadiness(overrides: Partial<PrMergeReadiness> = {}): PrMergeReadiness {
  return {
    ok: true,
    number: 69,
    title: "Fix CG3 currency validation",
    body: "Bounded change for currency validation. Do not merge this subsystem into master.",
    url: "https://github.com/whelp99-code/ai-crm-project-manager/pull/69",
    state: "OPEN",
    isDraft: false,
    baseRefName: "core5-c01-c02",
    headRefName: "fix/cg3-money-hold",
    headRefOid: "e7d47d9571f439f6785faa5b9d11af73112064ee",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "",
    unresolvedThreadCount: 0,
    totalChecks: 11,
    failingChecks: [],
    pendingChecks: [],
    codexHasUnresolvedFindings: false,
    codexReviewState: "absent",
    allowMergeCommit: true,
    allowSquashMerge: true,
    allowRebaseMerge: true,
    commentsText: [],
    ...overrides,
  };
}

describe("Track 1 GitHub scanner & fail-closed PR auto-merge", () => {
  test("detects failing PR checks, main CI failures, and dedupes by head SHA", async () => {
    const cfg = loadConfig();
    cfg.github.repos = [
      {
        repo: "whelp99-code/demo-repo",
        localPath: "/nonexistent/demo-repo",
        testCommand: "bun test",
        defaultBranch: "main",
      },
    ];
    const store = new AutoloopStore(":memory:");

    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([
              {
                number: 42,
                title: "Fix flaky parser",
                url: "https://github.com/whelp99-code/demo-repo/pull/42",
                isDraft: false,
                headRefName: "fix/parser",
                headRefOid: "abcdef1234567890",
                baseRefName: "main",
                mergeable: "MERGEABLE",
                reviewDecision: "",
                updatedAt: "2026-12-03T10:00:00Z",
                statusCheckRollup: [{ name: "ci-test", conclusion: "FAILURE" }],
              },
            ]),
          };
        }
        if (args[0] === "api") {
          return { exitCode: 0, stderr: "", stdout: "[]" };
        }
        if (args[0] === "run") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([
              {
                databaseId: 9001,
                name: "CI",
                headBranch: "main",
                headSha: "deadbeef11112222",
                status: "completed",
                conclusion: "failure",
                url: "https://github.com/whelp99-code/demo-repo/actions/runs/9001",
                updatedAt: "2026-12-03T09:00:00Z",
              },
            ]),
          };
        }
        if (args[0] === "issue") {
          return { exitCode: 0, stderr: "", stdout: "[]" };
        }
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });

    try {
      const r1 = await runGitHubScan(cfg, store, gh, 1_000_000, true);
      expect(r1.enqueued).toBe(2);
      const items = store.listWorkItems({ track: "github" });
      expect(items.length).toBe(2);
      expect(items[0].title).toContain("[CI Failure]");
      expect(items[1].title).toContain("[PR Fix]");

      // Re-scanning same SHA must enqueue 0 duplicates
      const r2 = await runGitHubScan(cfg, store, gh, 1_500_000, true);
      expect(r2.enqueued).toBe(0);

      // Local existing checkout sets preferHide=true on PR/CI fix work
      cfg.github.repos[0].localPath = process.cwd();
      const r3 = await runGitHubScan(cfg, store, gh, 2_000_000, true);
      expect(r3.enqueued).toBe(0); // same dedupeKey already completed/queued
      const newStore = new AutoloopStore(":memory:");
      try {
        const rLocal = await runGitHubScan(cfg, newStore, gh, 2_100_000, true);
        expect(rLocal.enqueued).toBe(2);
        const localItems = newStore.listWorkItems({ track: "github" });
        expect(localItems.every((it) => it.payload.preferHide === true)).toBe(true);
      } finally {
        newStore.close();
      }
    } finally {
      store.close();
    }
  });

  test("parseCodexHasUnresolvedFindings & GhAdapter.inspectPrMergeReadiness parse GraphQL cleanly", async () => {
    const unresolvedComment =
      'Summary ok <!-- codex-review-state:v1 {"code_review":{"commit_sha":"sha111","status":"completed","has_unresolved_findings":true}} -->';
    const resolvedComment =
      'All resolved <!-- codex-review-state:v1 {"code_review":{"commit_sha":"sha111","status":"completed","has_unresolved_findings":false}} -->';
    expect(parseCodexHasUnresolvedFindings([unresolvedComment], "sha111")).toBe(true);
    expect(parseCodexReviewState([unresolvedComment], "sha111")).toBe("unresolved");
    expect(parseCodexHasUnresolvedFindings([unresolvedComment, resolvedComment], "sha111")).toBe(false);
    expect(parseCodexHasUnresolvedFindings([unresolvedComment], "sha222")).toBe(false);
    const failedReview =
      'Codex failed <!-- codex-review-state:v1 {"code_review":{"commit_sha":"sha111","status":"failed","has_unresolved_findings":true}} -->';
    expect(parseCodexReviewState([failedReview], "sha111")).toBe("unavailable");
    expect(parseCodexHasUnresolvedFindings([failedReview], "sha111")).toBe(false);
    expect(
      evaluatePrAutoMergeEligibility(makeReadiness({ codexReviewState: "unavailable" }), {
        expectedHeadSha: "e7d47d9571f439f6785faa5b9d11af73112064ee",
        hasLocalTestCommand: false,
        aiReviewVerdict: null,
        aiReviewRequired: true,
      }).reason,
    ).toBe("codex_review_unavailable");
    expect(
      evaluatePrAutoMergeEligibility(makeReadiness({ codexReviewState: "unavailable" }), {
        expectedHeadSha: "e7d47d9571f439f6785faa5b9d11af73112064ee",
        hasLocalTestCommand: false,
        aiReviewVerdict: "PASS",
        aiReviewRequired: true,
      }).eligible,
    ).toBe(true);
    expect(
      evaluatePrAutoMergeEligibility(
        makeReadiness({ codexHasUnresolvedFindings: true, codexReviewState: "unresolved" }),
        {
          expectedHeadSha: "e7d47d9571f439f6785faa5b9d11af73112064ee",
          hasLocalTestCommand: false,
          aiReviewVerdict: "PASS",
          aiReviewRequired: true,
        },
      ).reason,
    ).toBe("codex_unresolved_findings");
    const sameEvidence = blockEvidenceFingerprint({
      headSha: "abc",
      failing: ["ci"],
      conflict: false,
      unresolvedCount: 0,
      codexState: "unavailable",
      aiBlockedReason: null,
    });
    const changedEvidence = blockEvidenceFingerprint({
      headSha: "abc",
      failing: ["ci"],
      conflict: false,
      unresolvedCount: 0,
      codexState: "clear",
      aiBlockedReason: null,
    });
    expect(rejudgeAction(sameEvidence, sameEvidence)).toBe("skip");
    expect(rejudgeAction(sameEvidence, changedEvidence)).toBe("enqueue");
    expect(rejudgeAction(null, sameEvidence)).toBe("enqueue");
    expect(boundedAiReviewTimeoutMs(undefined)).toBe(360_000);
    expect(boundedAiReviewTimeoutMs(90)).toBe(120_000);
    expect(boundedAiReviewTimeoutMs(900)).toBe(600_000);
    const split = partitionWorkOutcomes(
      [
        { id: "merged-item", resultSummary: "Auto-merged" },
        { id: "held-item", resultSummary: "Auto-merge held" },
      ],
      new Set(["merged-item"]),
    );
    expect(split.merged.map((item) => item.id)).toEqual(["merged-item"]);
    expect(split.completedNotMerged.map((item) => item.id)).toEqual(["held-item"]);
    const health = partitionHealthView(
      [
        { targetId: "live", lastStatus: "down", consecutiveFailures: 3 },
        { targetId: "old", lastStatus: "healthy", consecutiveFailures: 0 },
      ],
      [
        { targetId: "live", status: "down" },
        { targetId: "old", status: "degraded" },
      ],
    );
    expect(health.active.map((target) => target.targetId)).toEqual(["live"]);
    expect(health.historical.map((event) => event.targetId)).toEqual(["old"]);

    const cfg = loadConfig();
    const calls: string[][] = [];
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        calls.push(args);
        if (args[0] === "api" && args[1] === "graphql") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              data: {
                repository: {
                  mergeCommitAllowed: true,
                  squashMergeAllowed: true,
                  rebaseMergeAllowed: false,
                  pullRequest: {
                    number: 67,
                    title: "Fix pipeline",
                    body: "Ready",
                    url: "https://github.com/whelp99-code/ai-crm-project-manager/pull/67",
                    state: "OPEN",
                    isDraft: false,
                    baseRefName: "master",
                    headRefName: "fix/pipe",
                    headRefOid: "sha111",
                    mergeable: "MERGEABLE",
                    mergeStateStatus: "CLEAN",
                    reviewDecision: "",
                    reviewThreads: { nodes: [{ isResolved: true }, { isResolved: false }, { isResolved: false }] },
                    comments: { nodes: [{ body: unresolvedComment }] },
                    commits: {
                      nodes: [
                        {
                          commit: {
                            statusCheckRollup: {
                              contexts: {
                                nodes: [
                                  { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
                                  { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: null },
                                ],
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            }),
          };
        }
        if (args[0] === "pr" && args[1] === "merge") {
          return { exitCode: 0, stderr: "", stdout: "Merged via squash" };
        }
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });

    const readiness = await gh.inspectPrMergeReadiness("whelp99-code/ai-crm-project-manager", 67);
    expect(readiness.ok).toBe(true);
    expect(readiness.unresolvedThreadCount).toBe(2);
    expect(readiness.totalChecks).toBe(2);
    expect(readiness.failingChecks).toEqual([]);
    expect(readiness.pendingChecks).toEqual(["lint=IN_PROGRESS"]);
    expect(readiness.codexHasUnresolvedFindings).toBe(true);

    const mergeRes = await gh.mergePr("whelp99-code/ai-crm-project-manager", 69, "e7d47d95", "squash");
    expect(mergeRes.ok).toBe(true);
    expect(calls[1]).toEqual([
      "pr",
      "merge",
      "69",
      "-R",
      "whelp99-code/ai-crm-project-manager",
      "--squash",
      "--match-head-commit",
      "e7d47d95",
    ]);
    expect(calls[1]).not.toContain("--admin");
  });

  test("detectPrHoldReason & evaluatePrAutoMergeEligibility block all unsafe/hold PRs fail-closed", () => {
    // Allowed: #69-style targeting core5-c01-c02 while mentioning 'do not merge into master'
    const clean69 = makeReadiness();
    expect(detectPrHoldReason(clean69)).toBeNull();
    const okDecision = evaluatePrAutoMergeEligibility(clean69, {
      expectedHeadSha: clean69.headRefOid,
      hasLocalTestCommand: false,
      localVerifyPassed: null,
      aiReviewVerdict: "PASS",
      aiReviewRequired: true,
    });
    expect(okDecision).toEqual({
      eligible: true,
      pendingCi: false,
      reason: "verified_clean",
      mergeMethod: "squash",
    });

    // Blocked when same text actually targets master (#69 disclaimer safeguard)
    expect(
      evaluatePrAutoMergeEligibility(makeReadiness({ baseRefName: "master" }), {
        expectedHeadSha: clean69.headRefOid,
        hasLocalTestCommand: false,
        aiReviewVerdict: "PASS",
        aiReviewRequired: true,
      }).reason,
    ).toBe("blocked_target_branch_hold_master");

    // #113-style Draft: title & Korean do-not-merge body + Cursor draft comment
    expect(
      evaluatePrAutoMergeEligibility(
        makeReadiness({
          title: "Draft: website inquiry notification via GraphSendClient",
          body: "운영 반영이 아닙니다. 병합하지 말 것.",
          baseRefName: "main",
        }),
        { expectedHeadSha: clean69.headRefOid, hasLocalTestCommand: false, aiReviewVerdict: "PASS", aiReviewRequired: true },
      ).reason,
    ).toBe("blocked_hold_title");

    // #35-style [시험] title & 병합·배포 금지 body
    expect(
      detectPrHoldReason(
        makeReadiness({
          title: "[시험] #27 분리: 공통매입 교차검산",
          body: "병합·배포 금지. 나희 독립 검수 대상.",
          commentsText: ["초안으로 유지합니다."],
        }),
      ),
    ).toBe("blocked_hold_title");

    // #38-style draft: title & 초안에 남깁니다 comment (even without title prefix)
    expect(
      detectPrHoldReason(
        makeReadiness({
          title: "Price release target prep",
          body: "Doc note",
          commentsText: ["초안에 남깁니다"],
        }),
      ),
    ).toBe("blocked_explicit_korean_hold");

    // #69-style ## HOLD section / "This is DRAFT source publication only. Do not ready, merge, deploy"
    expect(
      detectPrHoldReason(
        makeReadiness({
          body: "## Scope\nBounded fix.\n\n## HOLD\nThis is DRAFT source publication only. Do not ready, merge, deploy.",
        }),
      ),
    ).toBe("blocked_explicit_hold_section");
    expect(
      detectPrHoldReason(
        makeReadiness({
          body: "This is DRAFT source publication only. Do not ready, merge, deploy.",
        }),
      ),
    ).toBe("blocked_explicit_hold_directive");

    // #67-style unresolved threads despite CLEAN mergeStateStatus
    expect(
      evaluatePrAutoMergeEligibility(makeReadiness({ unresolvedThreadCount: 4 }), {
        expectedHeadSha: clean69.headRefOid,
        hasLocalTestCommand: false,
        aiReviewVerdict: "PASS",
        aiReviewRequired: true,
      }).reason,
    ).toBe("unresolved_review_threads_4");

    // #127-style failing checks
    expect(
      evaluatePrAutoMergeEligibility(
        makeReadiness({ failingChecks: ["local-ci=FAILURE"], mergeStateStatus: "UNSTABLE" }),
        { expectedHeadSha: clean69.headRefOid, hasLocalTestCommand: false, aiReviewVerdict: "PASS", aiReviewRequired: true },
      ).eligible,
    ).toBe(false);

    // Pending CI flags pendingCi=true
    const pendingRes = evaluatePrAutoMergeEligibility(
      makeReadiness({ pendingChecks: ["ci=IN_PROGRESS"] }),
      { expectedHeadSha: clean69.headRefOid, hasLocalTestCommand: false, aiReviewVerdict: "PASS", aiReviewRequired: true },
    );
    expect(pendingRes.eligible).toBe(false);
    expect(pendingRes.pendingCi).toBe(true);

    // GitHub says UNSTABLE both while checks run and after one failed; only the first is worth waiting for
    const unstable = (overrides: Partial<PrMergeReadiness>) =>
      evaluatePrAutoMergeEligibility(
        makeReadiness({ mergeStateStatus: "UNSTABLE", ...overrides }),
        { expectedHeadSha: clean69.headRefOid, hasLocalTestCommand: false, aiReviewVerdict: "PASS", aiReviewRequired: true },
      );
    expect(unstable({ pendingChecks: ["ci=IN_PROGRESS"] })).toMatchObject({ eligible: false, pendingCi: true });
    expect(unstable({ pendingChecks: ["ci=IN_PROGRESS"], failingChecks: ["lint=FAILURE"] })).toMatchObject({ eligible: false, pendingCi: false });
    expect(unstable({})).toMatchObject({ eligible: false, pendingCi: false, reason: "merge_state_unstable" });

    // Missing/failed local or AI verification fail-closed
    expect(
      evaluatePrAutoMergeEligibility(clean69, {
        expectedHeadSha: clean69.headRefOid,
        hasLocalTestCommand: true,
        localVerifyPassed: false,
        aiReviewVerdict: "PASS",
        aiReviewRequired: true,
      }).reason,
    ).toBe("local_verify_failed");
    expect(
      evaluatePrAutoMergeEligibility(clean69, {
        expectedHeadSha: clean69.headRefOid,
        hasLocalTestCommand: true,
        localVerifyPassed: null,
        aiReviewVerdict: "PASS",
        aiReviewRequired: true,
      }).reason,
    ).toBe("local_verify_missing");
    expect(
      evaluatePrAutoMergeEligibility(clean69, {
        expectedHeadSha: clean69.headRefOid,
        hasLocalTestCommand: false,
        aiReviewVerdict: null,
        aiReviewRequired: true,
      }).reason,
    ).toBe("ai_review_missing_or_unconfirmed");
    expect(
      evaluatePrAutoMergeEligibility(clean69, {
        expectedHeadSha: "other-sha",
        hasLocalTestCommand: false,
        aiReviewVerdict: "PASS",
        aiReviewRequired: true,
      }).reason,
    ).toBe("head_sha_mismatch");
  });

  test("orchestrator auto-merges verified hc PR receipts, blocks holds, and requeues pending CI", async () => {
    const tmpRoot = mkdtempSync("/dev/shm/autoloop-automerge-");
    try {
      const cfg = loadConfig();
      cfg.workspaceRoot = tmpRoot;
      cfg.stateDir = join(tmpRoot, "state");
      cfg.hide.toolHomeDir = join(tmpRoot, "hide-home");
      cfg.hide.stateDir = join(tmpRoot, "hide-state");
      mkdirSync(cfg.hide.stateDir);
      writeFileSync(join(cfg.hide.stateDir, "core-state.json"), JSON.stringify({ workspace_registrations: [{ path: tmpRoot }] }));
      cfg.dbPath = ":memory:";
      cfg.knowledge = {
        rawDir: join(tmpRoot, "raw"),
        knowledgeDir: join(tmpRoot, "knowledge"),
        reportsDir: join(tmpRoot, "reports"),
        syncToHideMemory: false,
      };
      cfg.github.enabled = false;
      cfg.github.autoMerge = true;
      cfg.github.repos = [
        {
          repo: "whelp99-code/ai-crm-project-manager",
          localPath: "",
          testCommand: "",
          defaultBranch: "master",
        },
      ];
      cfg.backlog.enabled = false;
      cfg.health.enabled = false;
      cfg.hub.enabled = false;
      cfg.hub.aiWorkerEnabled = true;

      let scenario: "clean" | "hold" | "pending" = "clean";
      const mergeCalls: string[][] = [];
      const gh = new GhAdapter(cfg, {
        async exec(args) {
          if (args[0] === "api" && args[1] === "graphql") {
            const basePr = makeReadiness({
              title: scenario === "hold" ? "Draft: hold me" : "Fix CG3 currency validation",
              pendingChecks: scenario === "pending" ? ["ci=IN_PROGRESS"] : [],
            });
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                data: {
                  repository: {
                    mergeCommitAllowed: basePr.allowMergeCommit,
                    squashMergeAllowed: basePr.allowSquashMerge,
                    rebaseMergeAllowed: basePr.allowRebaseMerge,
                    pullRequest: {
                      number: basePr.number,
                      title: basePr.title,
                      body: basePr.body,
                      url: basePr.url,
                      state: basePr.state,
                      isDraft: basePr.isDraft,
                      baseRefName: basePr.baseRefName,
                      headRefName: basePr.headRefName,
                      headRefOid: basePr.headRefOid,
                      mergeable: basePr.mergeable,
                      mergeStateStatus: basePr.mergeStateStatus,
                      reviewDecision: basePr.reviewDecision,
                      reviewThreads: { nodes: [] },
                      comments: { nodes: [] },
                      commits: {
                        nodes: [
                          {
                            commit: {
                              statusCheckRollup: {
                                contexts: {
                                  nodes: [
                                    {
                                      __typename: "CheckRun",
                                      name: "ci",
                                      status: scenario === "pending" ? "IN_PROGRESS" : "COMPLETED",
                                      conclusion: scenario === "pending" ? null : "SUCCESS",
                                    },
                                  ],
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              }),
            };
          }
          if (args[0] === "pr" && args[1] === "merge") {
            mergeCalls.push(args);
            return { exitCode: 0, stderr: "", stdout: "Merged cleanly" };
          }
          return { exitCode: 1, stderr: "unexpected", stdout: "" };
        },
      });

      const hc = new HcAdapter(cfg, {
        async exec(args) {
          if (args[0] === "get") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ state: "finished", exit_code: 0, status: "idle" }),
              stderr: "",
            };
          }
          if (args[0] === "read") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ complete: true, text: "AUTOLOOP_RECEIPT outcome=completed" }),
              stderr: "",
            };
          }
          if (args[0] === "rm") {
            return { exitCode: 0, stdout: "{}", stderr: "" };
          }
          return { exitCode: 0, stdout: "{}", stderr: "" };
        },
        async rpcHello() {
          return { ok: true, version: "0.1.22" };
        },
      });

      const hide = new HideAdapter(cfg, {
        async exec(args) {
          if (args[0] === "agent" && args[1] === "show") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                value: { id: "agent-hide-q", runtime: "ended", state: { activity: "stopped", lifecycle: "ended", waiting: null } },
              }),
            };
          }
          if (args[0] === "agent" && args[1] === "read") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, value: { text: "Hide 미션으로 진행할까요, 아니면 요약만 드릴까요?" } }),
            };
          }
          return { exitCode: 0, stderr: "", stdout: "{}" };
        },
      });
      const slack = new SlackReadAdapter(cfg);
      const health = new SystemdHealthAdapter(hc);
      const store = new AutoloopStore(":memory:");
      try {
        mkdirSync(join(cfg.stateDir, "receipts"), { recursive: true });
        const orch = new AutoloopOrchestrator({ config: cfg, store, hc, hide, gh, slack, health });

        // 1. Clean verified PR merges cleanly
        const { item: item1 } = store.enqueueWorkItem({
          dedupeKey: "am-clean",
          track: "github",
          kind: "pr_inspect",
          source: "github",
          repo: "whelp99-code/ai-crm-project-manager",
          targetRef: "pr#69",
          headSha: "e7d47d9571f439f6785faa5b9d11af73112064ee",
          title: "[PR Inspect] #69",
          description: "Inspect #69",
          payload: { prNumber: 69, testCommand: "" },
        });
        const rec1 = join(cfg.stateDir, "receipts", "r1.json");
        writeFileSync(
          rec1,
          JSON.stringify({
            outcome: "completed",
            summary: "Inspected #69",
            details: {
              headSha: "e7d47d9571f439f6785faa5b9d11af73112064ee",
              localVerifyPassed: null,
              aiReviewVerdict: "PASS",
              aiReviewReason: "Bounded CG3 fix verified",
            },
          }),
          "utf-8",
        );
        store.markWorkItemRunning(item1.id, "hc", 600, 1_000);
        store.insertRun({
          runId: "run_1",
          workItemId: item1.id,
          backend: "hc",
          workerName: "al-1",
          terminalId: "t1",
          hideMissionId: null,
          hideAgentId: null,
          cwd: tmpRoot,
          worktreePath: null,
          status: "running",
          exitCode: null,
          receiptPath: rec1,
          startedAt: 1_000,
          endedAt: null,
          outputExcerpt: null,
          errorMessage: null,
        });
        await orch.reconcileActiveRuns(10_000, false);
        expect(mergeCalls.length).toBe(1);
        expect(mergeCalls[0]).toContain("e7d47d9571f439f6785faa5b9d11af73112064ee");
        expect(store.getWorkItem(item1.id)?.resultSummary).toContain("Auto-merged whelp99-code/ai-crm-project-manager #69");

        // 2. Explicit hold PR does NOT merge even if AI receipt says PASS
        scenario = "hold";
        const { item: item2 } = store.enqueueWorkItem({
          dedupeKey: "am-hold",
          track: "github",
          kind: "pr_inspect",
          source: "github",
          repo: "whelp99-code/ai-crm-project-manager",
          targetRef: "pr#69",
          headSha: "e7d47d9571f439f6785faa5b9d11af73112064ee",
          title: "[PR Inspect] #69 hold",
          description: "Inspect hold",
          payload: { prNumber: 69, testCommand: "" },
        });
        store.markWorkItemRunning(item2.id, "hc", 600, 12_000);
        store.insertRun({
          runId: "run_2",
          workItemId: item2.id,
          backend: "hc",
          workerName: "al-2",
          terminalId: "t2",
          hideMissionId: null,
          hideAgentId: null,
          cwd: tmpRoot,
          worktreePath: null,
          status: "running",
          exitCode: null,
          receiptPath: rec1,
          startedAt: 12_000,
          endedAt: null,
          outputExcerpt: null,
          errorMessage: null,
        });
        await orch.reconcileActiveRuns(20_000, false);
        expect(mergeCalls.length).toBe(1);
        expect(store.getWorkItem(item2.id)?.state).toBe("completed");
        expect(store.getWorkItem(item2.id)?.resultSummary).toContain("Auto-merge held (blocked_hold_title)");

        // 3. Pending CI requeues cleanly without merging
        scenario = "pending";
        const { item: item3 } = store.enqueueWorkItem({
          dedupeKey: "am-pending",
          track: "github",
          kind: "pr_inspect",
          source: "github",
          repo: "whelp99-code/ai-crm-project-manager",
          targetRef: "pr#69",
          headSha: "e7d47d9571f439f6785faa5b9d11af73112064ee",
          title: "[PR Inspect] #69 pending",
          description: "Inspect pending",
          payload: { prNumber: 69, testCommand: "" },
        });
        store.markWorkItemRunning(item3.id, "hc", 600, 22_000);
        store.insertRun({
          runId: "run_3",
          workItemId: item3.id,
          backend: "hc",
          workerName: "al-3",
          terminalId: "t3",
          hideMissionId: null,
          hideAgentId: null,
          cwd: tmpRoot,
          worktreePath: null,
          status: "running",
          exitCode: null,
          receiptPath: rec1,
          startedAt: 22_000,
          endedAt: null,
          outputExcerpt: null,
          errorMessage: null,
        });
        await orch.reconcileActiveRuns(30_000, false);
        expect(mergeCalls.length).toBe(1);
        expect(store.getWorkItem(item3.id)?.state).toBe("queued");
        expect(store.getWorkItem(item3.id)?.resultSummary).toContain("Waiting on CI checks");

        // 4. Hide worker without explicit AUTOLOOP_VERIFY: PASS fails closed
        scenario = "clean";
        const { item: item4 } = store.enqueueWorkItem({
          dedupeKey: "am-hide-unverified",
          track: "github",
          kind: "pr_inspect",
          source: "github",
          repo: "whelp99-code/ai-crm-project-manager",
          targetRef: "pr#69",
          headSha: "e7d47d9571f439f6785faa5b9d11af73112064ee",
          title: "[PR Inspect] #69 hide unverified",
          description: "Inspect hide",
          payload: { prNumber: 69, testCommand: "" },
        });
        store.markWorkItemRunning(item4.id, "hide", 600, 32_000);
        store.insertRun({
          runId: "run_4",
          workItemId: item4.id,
          backend: "hide",
          workerName: "al-4",
          terminalId: null,
          hideMissionId: null,
          hideAgentId: "agent-hide-q",
          cwd: tmpRoot,
          worktreePath: null,
          status: "running",
          exitCode: null,
          receiptPath: join(cfg.stateDir, "receipts", "r4.md"),
          startedAt: 32_000,
          endedAt: null,
          outputExcerpt: null,
          errorMessage: null,
        });
        await orch.reconcileActiveRuns(50_000, false);
        expect(mergeCalls.length).toBe(1);
        expect(store.getWorkItem(item4.id)?.state).toBe("completed");
        expect(store.getWorkItem(item4.id)?.resultSummary).toContain("Auto-merge held (ai_review_missing_or_unconfirmed)");
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("runGitHubScan enqueues Hide Mission Conductor pr_fix for unresolved/CI blocks, skips holds, and caps rounds", async () => {
    const tmpRepo = mkdtempSync("/dev/shm/autoloop-scan-fix-");
    mkdirSync(join(tmpRepo, ".git"));
    const store = new AutoloopStore(":memory:");
    try {
      const cfg = loadConfig();
      cfg.github.autoMerge = true;
      cfg.github.autoPush = true;
      cfg.github.hideMissionForPrFix = true;
      cfg.github.maxAutoFixRoundsPerPr = 2;
      cfg.github.repos = [
        {
          repo: "whelp99-code/ai-crm-project-manager",
          localPath: tmpRepo,
          testCommand: "pnpm test",
          defaultBranch: "master",
        },
      ];

      let currentSha = "sha11111111111111111111111111111111111111";
      const gh = new GhAdapter(cfg, {
        async exec(args) {
          if (args[0] === "pr" && args[1] === "list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify([
                {
                  number: 67,
                  title: "Add owner enrollment",
                  url: "https://github.com/whelp99-code/ai-crm-project-manager/pull/67",
                  isDraft: false,
                  headRefName: "feat/enroll",
                  headRefOid: currentSha,
                  baseRefName: "master",
                  mergeable: "MERGEABLE",
                  reviewDecision: "",
                  updatedAt: "2026-12-07T00:00:00Z",
                  statusCheckRollup: [],
                },
                {
                  number: 69,
                  title: "Hold PR",
                  url: "https://github.com/whelp99-code/ai-crm-project-manager/pull/69",
                  isDraft: false,
                  headRefName: "fix/hold",
                  headRefOid: "holdsha1234567890",
                  baseRefName: "core5-c01-c02",
                  mergeable: "MERGEABLE",
                  reviewDecision: "",
                  updatedAt: "2026-12-07T00:00:00Z",
                  statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }],
                },
              ]),
            };
          }
          if (args[0] === "api" && args[1] === "graphql") {
            const prIdx = args.indexOf("-F");
            const prVal = prIdx >= 0 ? args[prIdx + 1] : "";
            const isHold = prVal === "pr=69";
            const readinessPr = isHold
              ? {
                  number: 69,
                  title: "Hold PR",
                  body: "## HOLD\nThis is DRAFT source publication only. Do not ready, merge, deploy.",
                  url: "https://github.com/whelp99-code/ai-crm-project-manager/pull/69",
                  state: "OPEN",
                  isDraft: false,
                  baseRefName: "core5-c01-c02",
                  headRefName: "fix/hold",
                  headRefOid: "holdsha1234567890",
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "UNSTABLE",
                  reviewDecision: "",
                  reviewThreads: { nodes: [{ isResolved: false, isOutdated: false, path: "a.ts", line: 5, comments: { nodes: [] } }] },
                  comments: { nodes: [] },
                  commits: {
                    nodes: [
                      {
                        commit: {
                          statusCheckRollup: {
                            contexts: {
                              nodes: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "FAILURE" }],
                            },
                          },
                        },
                      },
                    ],
                  },
                }
              : {
                  number: 67,
                  title: "Add owner enrollment",
                  body: "Ready for merge",
                  url: "https://github.com/whelp99-code/ai-crm-project-manager/pull/67",
                  state: "OPEN",
                  isDraft: false,
                  baseRefName: "master",
                  headRefName: "feat/enroll",
                  headRefOid: currentSha,
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "CLEAN",
                  reviewDecision: "",
                  reviewThreads: {
                    nodes: [
                      {
                        isResolved: false,
                        isOutdated: false,
                        path: "apps/web/auth.ts",
                        line: 42,
                        comments: { nodes: [{ body: "Null token guard missing", author: { login: "chatgpt-codex-connector" } }] },
                      },
                    ],
                  },
                  comments: { nodes: [] },
                  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] },
                };
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                data: {
                  repository: {
                    mergeCommitAllowed: true,
                    squashMergeAllowed: true,
                    rebaseMergeAllowed: false,
                    pullRequest: readinessPr,
                  },
                },
              }),
            };
          }
          if (args[0] === "api") {
            return { exitCode: 0, stderr: "", stdout: "[]" };
          }
          if (args[0] === "run") {
            return { exitCode: 0, stderr: "", stdout: "[]" };
          }
          if (args[0] === "issue") {
            return { exitCode: 0, stderr: "", stdout: "[]" };
          }
          return { exitCode: 1, stderr: "unexpected", stdout: "" };
        },
      });

      const r1 = await runGitHubScan(cfg, store, gh, 1_000_000, true);
      expect(r1.enqueued).toBe(2);
      const items = store.listWorkItems({ track: "github" });
      const pr67 = items.find((i) => i.targetRef === "pr#67")!;
      const pr69 = items.find((i) => i.targetRef === "pr#69")!;

      expect(pr67.kind).toBe("pr_fix");
      expect(pr67.payload.hideMode).toBe("mission_conductor");
      expect(pr67.payload.preferHide).toBe(true);
      expect(pr67.payload.unresolvedThreadCount).toBe(1);
      expect(pr67.description).toContain("apps/web/auth.ts:42");

      // Explicit HOLD PR #69 must NOT enter pr_fix Conductor track
      expect(pr69.kind).toBe("pr_inspect");
      expect(pr69.payload.preferHide).toBe(false);

      // Push round 2 SHA for #67 -> enqueued; round 3 SHA -> blocked by maxAutoFixRoundsPerPr=2
      currentSha = "sha22222222222222222222222222222222222222";
      const r2 = await runGitHubScan(cfg, store, gh, 2_000_000, true);
      expect(r2.enqueued).toBe(1);

      currentSha = "sha33333333333333333333333333333333333333";
      const r3 = await runGitHubScan(cfg, store, gh, 3_000_000, true);
      expect(r3.enqueued).toBe(0);
    } finally {
      store.close();
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  test("orchestrator dispatches Hide Mission Conductor in root repo, keeps live missions alive, and handles remote merge", async () => {
    const tmpRoot = mkdtempSync("/dev/shm/autoloop-hide-cond-");
    const repoDir = join(tmpRoot, "repo");
    const hideStateDir = join(tmpRoot, "hide-state");
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    mkdirSync(join(hideStateDir, "missions"), { recursive: true });

    try {
      writeFileSync(
        join(hideStateDir, "core-state.json"),
        JSON.stringify({ workspace_registrations: [{ path: repoDir }] }),
        "utf-8",
      );
      writeFileSync(
        join(hideStateDir, "missions", "index.json"),
        JSON.stringify({ schema_version: 1, next: 2, missions: [{ id: "mission-1", project: repoDir, status: "working" }] }),
        "utf-8",
      );

      const cfg = loadConfig();
      cfg.workspaceRoot = tmpRoot;
      cfg.stateDir = join(tmpRoot, "state");
      cfg.dbPath = ":memory:";
      cfg.knowledge = {
        rawDir: join(tmpRoot, "raw"),
        knowledgeDir: join(tmpRoot, "knowledge"),
        reportsDir: join(tmpRoot, "reports"),
        syncToHideMemory: false,
      };
      cfg.hide.stateDir = hideStateDir;
      cfg.hide.toolHomeDir = join(tmpRoot, "tool-home");
      cfg.agentBackend.hidePreferredWhenConnected = true;
      cfg.github.enabled = false;
      cfg.github.autoMerge = true;
      cfg.github.autoPush = true;
      cfg.github.hideMissionForPrFix = true;
      cfg.github.hideConductorKind = "codex";
      cfg.github.repos = [
        { repo: "whelp99-code/ai-crm-project-manager", localPath: repoDir, testCommand: "pnpm test", defaultBranch: "master" },
      ];
      cfg.backlog.enabled = false;
      cfg.health.enabled = false;
      cfg.hub.enabled = false;

      let spawnArgs: string[] = [];
      let conductorLifecycle: "running" | "asleep" | "ended" = "running";
      let conductorActivity: "working" | "stopped" = "stopped";
      let conductorWaiting: { cause: string } | null = null;
      let prState: "MERGED" | "OPEN" = "MERGED";
      let prHeadOid = "newsha999";
      let endedCount = 0;

      const hide = new HideAdapter(cfg, {
        async exec(args) {
          if (args[0] === "status" && args[1] === "--json") {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ running: true, pid: 100, port: 42561 }) };
          }
          if (args[0] === "status") {
            return { exitCode: 0, stderr: "", stdout: "Hide is running pid 100 port 42561 idle 600s remaining" };
          }
          if (args[0] === "access" && args[1] === "status") {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value: { state: "connected", level: "act" } }) };
          }
          if (args[0] === "access" && args[1] === "list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, value: { connections: [{ name: "autoloop-bridge", level: "act" }] } }),
            };
          }
          if (args[0] === "ps") {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value: { panes: [], agents: [] } }) };
          }
          if (args[0] === "agent" && args[1] === "spawn") {
            spawnArgs = args;
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value: { spawn: { child: "agent-cond-1" } } }) };
          }
          if (args[0] === "agent" && args[1] === "show") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                value: {
                  id: "agent-cond-1",
                  runtime: conductorLifecycle,
                  state: { activity: conductorActivity, lifecycle: conductorLifecycle, waiting: conductorWaiting },
                },
              }),
            };
          }
          if (args[0] === "agent" && args[1] === "read") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, value: { text: "Mission closed.\nAUTOLOOP_VERIFY: PASS - Fixed & merged" } }),
            };
          }
          if (args[0] === "agent" && args[1] === "end") {
            endedCount++;
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value: { id: "agent-cond-1" } }) };
          }
          return { exitCode: 0, stderr: "", stdout: "{}" };
        },
      });

      const gh = new GhAdapter(cfg, {
        async exec(args) {
          if (args[0] === "api" && args[1] === "graphql") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                data: {
                  repository: {
                    mergeCommitAllowed: true,
                    squashMergeAllowed: true,
                    rebaseMergeAllowed: false,
                    pullRequest: {
                      number: 67,
                      title: "Add owner enrollment",
                      body: "Ready",
                      url: "https://github.com/whelp99-code/ai-crm-project-manager/pull/67",
                      state: prState,
                      isDraft: false,
                      baseRefName: "master",
                      headRefName: "feat/enroll",
                      headRefOid: prHeadOid,
                      mergeable: "UNKNOWN",
                      mergeStateStatus: "UNKNOWN",
                      reviewDecision: "APPROVED",
                      reviewThreads: { nodes: [] },
                      comments: { nodes: [] },
                      commits: { nodes: [] },
                    },
                  },
                },
              }),
            };
          }
          return { exitCode: 1, stderr: "no merge needed", stdout: "" };
        },
      });
      const hc = new HcAdapter(cfg, {
        async exec() { return { exitCode: 0, stdout: "{}", stderr: "" }; },
        async rpcHello() { return { ok: true, version: "0.1.22" }; },
      });
      const slack = new SlackReadAdapter(cfg);
      const health = new SystemdHealthAdapter(hc);
      const store = new AutoloopStore(":memory:");

      try {
        const { item } = store.enqueueWorkItem({
          dedupeKey: "hide-cond-test",
          track: "github",
          kind: "pr_fix",
          source: "github",
          repo: "whelp99-code/ai-crm-project-manager",
          targetRef: "pr#67",
          headSha: "oldsha111",
          title: "[PR Fix] whelp99-code/ai-crm-project-manager #67",
          description: "Fix unresolved threads",
          payload: {
            url: "https://github.com/whelp99-code/ai-crm-project-manager/pull/67",
            prNumber: 67,
            headRefName: "feat/enroll",
            baseRefName: "master",
            headRefOid: "oldsha111",
            triggerReason: "unresolved review threads: 4",
            unresolvedThreads: [{ path: "a.ts", line: 10, comments: [{ author: "codex", body: "Check null" }] }],
            testCommand: "pnpm test",
            preferHide: true,
            hideMode: "mission_conductor",
          },
        });
        const orch = new AutoloopOrchestrator({ config: cfg, store, hc, hide, gh, slack, health });

        // 1. Open mission already running on repoDir -> defers without incrementing attempts permanently
        const d1 = await orch.dispatchQueuedItems(true, 10_000);
        expect(d1.dispatched).toBe(0);
        expect(store.getWorkItem(item.id)?.state).toBe("queued");
        expect(store.getWorkItem(item.id)?.attempts).toBe(0);

        // 2. No open mission -> dispatches Hide Mission Conductor in isolated conductor worktree branch & sets destination
        writeFileSync(
          join(hideStateDir, "missions", "index.json"),
          JSON.stringify({ schema_version: 1, next: 2, missions: [{ id: "mission-1", project: repoDir, status: "done" }] }),
          "utf-8",
        );
        const d2 = await orch.dispatchQueuedItems(true, 80_000);
        expect(d2.dispatched).toBe(1);
        expect(spawnArgs).toContain("codex");
        const brIdx = spawnArgs.indexOf("--branch");
        expect(brIdx).toBeGreaterThan(-1);
        expect(spawnArgs[brIdx + 1]).toContain("autoloop/cond-pr67-");
        expect(spawnArgs).toContain("--path");
        const briefIdx = spawnArgs.indexOf("--brief-file");
        const briefText = readFileSync(spawnArgs[briefIdx + 1], "utf-8");
        expect(briefText).toContain("hide mission create");
        expect(briefText).toContain("PATH B (Headless");
        expect(briefText).toContain("destination");
        expect(briefText).toContain("Check null");

        // 3. While mission-2 is active and Conductor is asleep/stopped, orchestrator keeps it alive!
        writeFileSync(
          join(hideStateDir, "missions", "index.json"),
          JSON.stringify({ schema_version: 1, next: 3, missions: [{ id: "mission-2", project: repoDir, status: "working" }] }),
          "utf-8",
        );
        conductorLifecycle = "asleep";
        conductorActivity = "stopped";
        const recBusy = await orch.reconcileActiveRuns(300_000, true);
        expect(recBusy.reconciled).toBe(0);
        expect(endedCount).toBe(0);
        expect(store.getWorkItem(item.id)?.state).toBe("running");

        // 4. Once mission closes and Conductor settles/ends, orchestrator reconciles cleanly & detects remote merge!
        writeFileSync(
          join(hideStateDir, "missions", "index.json"),
          JSON.stringify({ schema_version: 1, next: 3, missions: [{ id: "mission-2", project: repoDir, status: "done" }] }),
          "utf-8",
        );
        conductorLifecycle = "ended";
        const recDone = await orch.reconcileActiveRuns(350_000, true);
        expect(recDone.completed).toBe(1);
        const doneItem = store.getWorkItem(item.id)!;
        expect(doneItem.state).toBe("completed");
        expect(doneItem.resultSummary).toContain("merged cleanly via Hide mission");

        // 5. Path B headless fallback: waitingCause="blocked" at idle prompt + AUTOLOOP_VERIFY: PASS + pushed newSha -> enqueues pr_inspect
        prState = "OPEN";
        prHeadOid = "newsha8888888888";
        conductorLifecycle = "running";
        conductorActivity = "stopped";
        conductorWaiting = { cause: "blocked" };
        const { item: itemB } = store.enqueueWorkItem({
          dedupeKey: "hide-cond-pathb",
          track: "github",
          kind: "pr_fix",
          source: "github",
          repo: "whelp99-code/ai-crm-project-manager",
          targetRef: "pr#67",
          headSha: "oldsha111",
          title: "[PR Fix] #67 Path B",
          description: "Path B headless fix",
          payload: {
            url: "https://github.com/whelp99-code/ai-crm-project-manager/pull/67",
            prNumber: 67,
            headRefName: "feat/enroll",
            baseRefName: "master",
            headRefOid: "oldsha111",
            triggerReason: "failing checks: ci=FAILURE",
            preferHide: true,
            hideMode: "mission_conductor",
          },
        });
        const d3 = await orch.dispatchQueuedItems(true, 400_000);
        expect(d3.dispatched).toBe(1);
        const recB = await orch.reconcileActiveRuns(425_000, true);
        expect(recB.completed).toBe(1);
        const doneB = store.getWorkItem(itemB.id)!;
        expect(doneB.state).toBe("completed");
        expect(doneB.resultSummary).toContain("scheduled independent pr_inspect gate");
        const followUpInspect = store.findByDedupeKey(
          "gh:pr_inspect:whelp99-code/ai-crm-project-manager#67:newsha888888",
        );
        expect(followUpInspect?.kind).toBe("pr_inspect");
        expect(followUpInspect?.payload.preferHide).toBe(false);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("Autonomous issue/PR routing with owner boundaries", () => {
  test("ownerBoundaryCategory routes approval-boundary titles and labels to the owner", () => {
    expect(ownerBoundaryCategory("Add durable sandbox Bolta issuance pipeline")).toBe("money_tax");
    expect(ownerBoundaryCategory("Port guarded Core5 Notion incremental sync to master")).toBe("notion_write");
    expect(ownerBoundaryCategory("Enable external AI classification and correction generalization")).toBe("external_send");
    expect(ownerBoundaryCategory("Mail 14·19: 보기 전용 역할과 보기 키")).toBe("access_control");
    expect(ownerBoundaryCategory("Price operating start: approved backup and read-only principal")).toBe("production_ops");
    expect(ownerBoundaryCategory("Tidy parser", ["needs-owner"])).toBe("owner_label");
    expect(ownerBoundaryCategory("fix(types): clear basedpyright errors that fail CI")).toBeNull();
    expect(ownerBoundaryCategory("Fix gated AI classification and correction replay")).toBeNull();
    expect(isDeferredIssue("[DEFERRED] 멈춘 뒤 진행 현황", [])).toBe(true);
    expect(isDeferredIssue("Refresh docs", ["wontfix"])).toBe(true);
    expect(isDeferredIssue("Refresh docs", [])).toBe(false);
    expect(isNonActionableIssueLabel(["status:blocked", "tracker:github"])).toBe(true);
    expect(isNonActionableIssueLabel(["status:in-review"])).toBe(true);
    expect(isNonActionableIssueLabel(["status:in-progress"])).toBe(true);
    expect(isNonActionableIssueLabel(["ci-blocked"])).toBe(true);
    expect(isNonActionableIssueLabel(["program:engineer-workflow"])).toBe(true);
    expect(isNonActionableIssueLabel(["bug", "tracker:github"])).toBe(false);
  });

  test("repoNodeBinDir resolves major-only .node-version-blro to highest matching nvm version", () => {
    const tmpRoot = mkdtempSync("/dev/shm/autoloop-node-");
    const repoDir = join(tmpRoot, "repo");
    const nvmDir = join(tmpRoot, "nvm");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(join(nvmDir, "v22.10.0", "bin"), { recursive: true });
    mkdirSync(join(nvmDir, "v22.23.2", "bin"), { recursive: true });
    mkdirSync(join(nvmDir, "v24.1.0", "bin"), { recursive: true });
    writeFileSync(join(nvmDir, "v22.10.0", "bin", "node"), "");
    writeFileSync(join(nvmDir, "v22.23.2", "bin", "node"), "");
    writeFileSync(join(nvmDir, "v24.1.0", "bin", "node"), "");
    writeFileSync(join(repoDir, ".node-version-blro"), "22\n");
    try {
      expect(repoNodeBinDir(repoDir, nvmDir)).toBe(join(nvmDir, "v22.23.2", "bin"));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("owner-approved and hold labels settle owner decisions and reopen work inside the approved scope", async () => {
    const tmpRepo = mkdtempSync("/dev/shm/autoloop-approve-");
    mkdirSync(join(tmpRepo, ".git"));
    const store = new AutoloopStore(":memory:");
    try {
      const cfg = loadConfig();
      cfg.github.autoImplementIssues = true;
      cfg.github.maxNewTasksPerScan = 10;
      cfg.github.repos = [{ repo: "whelp99-code/demo", localPath: tmpRepo, testCommand: "", defaultBranch: "main" }];
      let labels: Record<number, string[]> = {};
      const issue = (number: number, title: string) => ({ number, title, url: `u${number}`, updatedAt: "x", labels: (labels[number] ?? []).map((name) => ({ name })) });
      const gh = new GhAdapter(cfg, {
        async exec(args) {
          if (args[0] === "pr" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
          if (args[0] === "issue" && args[1] === "list") {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify([issue(15, "core5: 노션→core5 증분 동기화"), issue(5, "Enable external AI classification")]) };
          }
          if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
          return { exitCode: 1, stderr: "unexpected", stdout: "" };
        },
      });
      const byKey = (key: string) => store.findByDedupeKey(key);
      const closedPr = store.enqueueWorkItem(
        { dedupeKey: "gh:pr_owner:whelp99-code/demo#9:abc", track: "github", kind: "owner_decision", source: "github", repo: "whelp99-code/demo", targetRef: "pr#9", title: "t", description: "d", initialState: "blocked" },
        900_000,
      );
      expect(closedPr.item.state).toBe("blocked");

      await runGitHubScan(cfg, store, gh, 1_000_000, true);
      expect(byKey("gh:pr_owner:whelp99-code/demo#9:abc")?.state).toBe("cancelled");
      expect(byKey("gh:issue_owner:whelp99-code/demo#15")?.state).toBe("blocked");
      expect(byKey("gh:issue_owner:whelp99-code/demo#5")?.state).toBe("blocked");

      const stalled = store.enqueueWorkItem(
        { dedupeKey: "gh:issue_impl:whelp99-code/demo#15", track: "github", kind: "issue_implement", source: "github", repo: "whelp99-code/demo", targetRef: "issue#15", title: "t", description: "d" },
        1_500_000,
      );
      store.finishWorkItem(stalled.item.id, "blocked", { summary: "Hide Conductor blocked (owner decision: notion)" }, 1_500_000);

      labels = { 15: ["owner-approved"], 5: ["hold"] };
      await runGitHubScan(cfg, store, gh, 2_000_000, true);
      expect(byKey("gh:issue_impl:whelp99-code/demo#15")?.state).toBe("completed");
      expect(byKey("gh:issue_owner:whelp99-code/demo#15")?.state).toBe("completed");
      expect(byKey("gh:issue_owner:whelp99-code/demo#5")?.state).toBe("cancelled");
      expect(byKey("gh:issue_impl:whelp99-code/demo#15:approved")?.state).toBe("queued");
      expect(byKey("gh:issue_impl:whelp99-code/demo#5")).toBeNull();
    } finally {
      store.close();
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  test("a new AI review block reason on the same head opens a new capped pr_fix round", async () => {
    const tmpRepo = mkdtempSync("/dev/shm/autoloop-ai-fix-");
    mkdirSync(join(tmpRepo, ".git"));
    const store = new AutoloopStore(":memory:");
    try {
      const cfg = loadConfig();
      cfg.github.maxAutoFixRoundsPerPr = 2;
      cfg.github.repos = [{ repo: "whelp99-code/demo", localPath: tmpRepo, testCommand: "", defaultBranch: "main" }];
      const head = "b1159beb5d8927c47aa59b78846bd3c7d3b455c8";
      const gh = new GhAdapter(cfg, {
        async exec(args) {
          if (args[0] === "pr" && args[1] === "list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify([
                { number: 140, title: "Refresh AGENTS guidance", url: "u", isDraft: false, headRefName: "autoloop/issue-135", headRefOid: head, baseRefName: "main", mergeable: "MERGEABLE", reviewDecision: "", updatedAt: "x", statusCheckRollup: [] },
              ]),
            };
          }
          if (args[0] === "api" && args[1] === "graphql") {
            const pullRequest = {
              number: 140, title: "Refresh AGENTS guidance", body: "Closes #135", url: "u", state: "OPEN", isDraft: false,
              baseRefName: "main", headRefName: "autoloop/issue-135", headRefOid: head, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
              reviewDecision: "", reviewThreads: { nodes: [] }, comments: { nodes: [] },
              commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] },
            };
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ data: { repository: { mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false, pullRequest } } }) };
          }
          if (args[0] === "api" || args[0] === "run" || args[0] === "issue") return { exitCode: 0, stderr: "", stdout: "[]" };
          return { exitCode: 1, stderr: "unexpected", stdout: "" };
        },
      });
      const fixes = () => store.listWorkItems({ track: "github", limit: 50 }).filter((i) => i.kind === "pr_fix");

      store.setCursor("gh:ai_block:whelp99-code/demo#140", { headRefOid: head, reason: "diff truncated" }, 1_000);
      await runGitHubScan(cfg, store, gh, 1_000_000, true);
      expect(fixes().length).toBe(1);
      expect(fixes()[0].dedupeKey).toContain(":ai-");

      await runGitHubScan(cfg, store, gh, 1_100_000, true);
      expect(fixes().length).toBe(1);

      store.setCursor("gh:ai_block:whelp99-code/demo#140", { headRefOid: head, reason: "tests/AGENTS.md subdirectory count is wrong" }, 1_200_000);
      await runGitHubScan(cfg, store, gh, 1_300_000, true);
      expect(fixes().length).toBe(2);
      expect(fixes().map((i) => i.payload.triggerReason).join(" ")).toContain("subdirectory count");

      store.setCursor("gh:ai_block:whelp99-code/demo#140", { headRefOid: head, reason: "third reason" }, 1_400_000);
      await runGitHubScan(cfg, store, gh, 1_500_000, true);
      expect(fixes().length).toBe(2);

      store.setCursor("gh:ai_block:whelp99-code/demo#140", { headRefOid: "older", reason: "stale" }, 1_600_000);
      await runGitHubScan(cfg, store, gh, 1_700_000, true);
      const inspects = store.listWorkItems({ track: "github", limit: 50 }).filter((i) => i.kind === "pr_inspect");
      expect(inspects.map((i) => i.dedupeKey)).toEqual([`gh:pr_inspect:whelp99-code/demo#140:${head.slice(0, 12)}:clean`]);
    } finally {
      store.close();
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  test("chunkPrDiff keeps whole files per chunk and fails closed on oversized diffs", () => {
    const file = (name: string, bytes: number) => `diff --git a/${name} b/${name}\n${"+".repeat(bytes)}\n`;
    const diff = file("a.md", 6000) + file("b.md", 6000) + file("c.md", 9000);
    const split = chunkPrDiff(diff, 13_000, 6);
    expect(split.ok).toBe(true);
    if (split.ok) {
      expect(split.chunks.map((c) => c.files)).toEqual([["a.md", "b.md"], ["c.md"]]);
      expect(split.chunks.map((c) => c.text).join("")).toBe(diff);
    }
    const big = chunkPrDiff(file("huge.ts", 20_000), 13_000, 6);
    expect(big.ok).toBe(false);
    expect(chunkPrDiff(file("a", 9000) + file("b", 9000) + file("c", 9000), 13_000, 2).ok).toBe(false);
    expect(chunkPrDiff("", 13_000, 6)).toEqual({ ok: true, chunks: [] });
    const withLock = chunkPrDiff(file("src/x.ts", 100) + file("package-lock.json", 50_000) + file("bun.lock", 50_000), 13_000, 6);
    expect(withLock.ok && withLock.chunks.map((c) => c.files)).toEqual([["src/x.ts"]]);
  });

  test("GhAdapter issue/PR writers parse gh output and surface failures", async () => {
    const calls: string[][] = [];
    const gh = new GhAdapter(loadConfig(), {
      async exec(args) {
        calls.push(args);
        if (args[0] === "api") return { exitCode: 0, stderr: "", stdout: args[1].endsWith("autoloop/issue-7") ? "2\n" : "0\n" };
        if (args[0] === "pr") return { exitCode: 0, stderr: "", stdout: "https://github.com/whelp99-code/demo/pull/88\n" };
        return { exitCode: 1, stderr: "GraphQL: Resource not accessible", stdout: "" };
      },
    });
    expect(await gh.branchAheadBy("whelp99-code/demo", "main", "autoloop/issue-7")).toBe(2);
    expect(await gh.branchAheadBy("whelp99-code/demo", "main", "autoloop/issue-8")).toBe(0);
    const pr = await gh.createPr("whelp99-code/demo", { base: "main", head: "autoloop/issue-7", title: "t (#7)", body: "Closes #7" });
    expect(pr).toEqual({ ok: true, number: 88, url: "https://github.com/whelp99-code/demo/pull/88" });
    expect(calls.find((c) => c[0] === "pr")).toContain("autoloop/issue-7");
    const comment = await gh.commentIssue("whelp99-code/demo", 7, "x");
    expect(comment.ok).toBe(false);
    expect(comment.error).toContain("not accessible");
  });

  test("repoNodeBinDir honours .nvmrc only when that Node version is installed", () => {
    const root = mkdtempSync("/dev/shm/autoloop-node-");
    try {
      const repo = join(root, "repo");
      const nvm = join(root, "nvm");
      mkdirSync(repo);
      mkdirSync(join(nvm, "v24.19.0", "bin"), { recursive: true });
      writeFileSync(join(nvm, "v24.19.0", "bin", "node"), "");
      expect(repoNodeBinDir(repo, nvm)).toBeNull();
      writeFileSync(join(repo, ".nvmrc"), "24.19.0\n");
      expect(repoNodeBinDir(repo, nvm)).toBe(join(nvm, "v24.19.0", "bin"));
      writeFileSync(join(repo, ".nvmrc"), "22.1.0\n");
      expect(repoNodeBinDir(repo, nvm)).toBeNull();

      expect(dependencyInstallCommand(repo)).toBeNull();
      writeFileSync(join(repo, "package.json"), "{}");
      writeFileSync(join(repo, "package-lock.json"), "{}");
      expect(dependencyInstallCommand(repo)).toBe("npm ci --no-audit --no-fund");
      writeFileSync(join(repo, "pnpm-lock.yaml"), "");
      expect(dependencyInstallCommand(repo)).toBe("pnpm install --frozen-lockfile");
      mkdirSync(join(repo, "node_modules"));
      expect(dependencyInstallCommand(repo)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("runGitHubScan implements safe issues, promotes safe drafts, records owner decisions, and retries failures after cooldown", async () => {
    const tmpRepo = mkdtempSync("/dev/shm/autoloop-scan-issue-");
    mkdirSync(join(tmpRepo, ".git"));
    const store = new AutoloopStore(":memory:");
    try {
      const cfg = loadConfig();
      cfg.github.autoImplementIssues = true;
      cfg.github.promoteSafeDrafts = true;
      cfg.github.failedRetryCooldownHours = 6;
      cfg.github.maxNewTasksPerScan = 10;
      cfg.github.repos = [
        { repo: "whelp99-code/demo", localPath: tmpRepo, testCommand: "bun test", defaultBranch: "main" },
      ];
      const pr = (number: number, title: string, isDraft: boolean, headRefName: string) => ({
        number,
        title,
        url: `https://github.com/whelp99-code/demo/pull/${number}`,
        isDraft,
        headRefName,
        headRefOid: `head${number}`.padEnd(40, "0"),
        baseRefName: "main",
        mergeable: "MERGEABLE",
        reviewDecision: "",
        updatedAt: "2026-12-09T00:00:00Z",
        statusCheckRollup: [],
      });
      const issue = (number: number, title: string, labels: string[] = []) => ({
        number,
        title,
        url: `https://github.com/whelp99-code/demo/issues/${number}`,
        updatedAt: "2026-12-09T00:00:00Z",
        labels: labels.map((name) => ({ name })),
      });
      const graphqlCalls: string[] = [];
      const gh = new GhAdapter(cfg, {
        async exec(args) {
          if (args[0] === "pr" && args[1] === "list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify([
                pr(87, "Port guarded Core5 Notion incremental sync to master", false, "feat/notion"),
                pr(119, "Fix gated AI classification and correction replay", true, "fix/ai"),
                pr(120, "[시험] experiment", true, "exp/x"),
                pr(121, "Refresh docs (#13)", false, "autoloop/issue-13"),
              ]),
            };
          }
          if (args[0] === "issue" && args[1] === "list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify([
                issue(10, "Fix flaky parser test", ["bug"]),
                issue(11, "Enable external AI classification"),
                issue(12, "[DEFERRED] later"),
                issue(13, "Refresh docs"),
              ]),
            };
          }
          if (args[0] === "api" && args[1] === "graphql") {
            graphqlCalls.push(args.join(" "));
            const number = Number(args.find((arg) => arg.startsWith("pr="))?.slice(3));
            if (number !== 119) return { exitCode: 1, stderr: "not stubbed", stdout: "" };
            const head = `head${number}`.padEnd(40, "0");
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                data: {
                  repository: {
                    mergeCommitAllowed: true,
                    squashMergeAllowed: true,
                    rebaseMergeAllowed: false,
                    pullRequest: {
                      number,
                      title: "Fix gated AI classification and correction replay",
                      body: "no hold",
                      url: `https://github.com/whelp99-code/demo/pull/${number}`,
                      state: "OPEN",
                      isDraft: true,
                      baseRefName: "main",
                      headRefName: "fix/ai",
                      headRefOid: head,
                      mergeable: "MERGEABLE",
                      mergeStateStatus: "CLEAN",
                      reviewDecision: "",
                      labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                      reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
                      comments: { pageInfo: { hasPreviousPage: false }, nodes: [{ body: "note" }] },
                      commits: {
                        nodes: [
                          {
                            commit: {
                              statusCheckRollup: {
                                contexts: { pageInfo: { hasNextPage: false }, nodes: [] },
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              }),
            };
          }
          if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
          return { exitCode: 1, stderr: "unexpected", stdout: "" };
        },
      });

      const t0 = 1_000_000;
      await runGitHubScan(cfg, store, gh, t0, true);
      const items = store.listWorkItems({ track: "github", limit: 50 });
      const byRef = (ref: string) => items.filter((i) => i.targetRef === ref);

      const pr87 = byRef("pr#87");
      expect(pr87.map((i) => [i.kind, i.state])).toEqual([["owner_decision", "blocked"]]);
      expect(pr87[0].resultSummary).toContain("notion_write");
      expect(graphqlCalls.some((c) => c.includes("pr=87"))).toBe(false);

      expect(byRef("pr#119").map((i) => i.kind)).toEqual(["pr_promote"]);
      expect(byRef("pr#120")).toEqual([]);

      const impl = byRef("issue#10");
      expect(impl.map((i) => i.kind)).toEqual(["issue_implement"]);
      expect(impl[0].payload.hideMode).toBe("mission_conductor");
      expect(impl[0].payload.branchName).toBe("autoloop/issue-10");
      expect(impl[0].state).toBe("queued");

      expect(byRef("issue#11").map((i) => [i.kind, i.state])).toEqual([["owner_decision", "blocked"]]);
      expect(byRef("issue#12")).toEqual([]);
      expect(byRef("issue#13")).toEqual([]);

      const again = await runGitHubScan(cfg, store, gh, t0 + 1000, true);
      expect(again.enqueued).toBe(0);

      store.finishWorkItem(impl[0].id, "failed", { summary: "hide spawn failed" }, t0 + 2000);
      const tooSoon = await runGitHubScan(cfg, store, gh, t0 + 3600_000, true);
      expect(tooSoon.enqueued).toBe(0);
      const afterCooldown = await runGitHubScan(cfg, store, gh, t0 + 7 * 3600_000, true);
      expect(afterCooldown.enqueued).toBe(1);
      expect(store.findByDedupeKey("gh:issue_impl:whelp99-code/demo#10:retry1")?.state).toBe("queued");
      expect(retryableDedupeKey(store, "gh:issue_impl:whelp99-code/demo#10", t0 + 7 * 3600_000, 6 * 3600_000)).toBe(
        "gh:issue_impl:whelp99-code/demo#10:retry1",
      );
    } finally {
      store.close();
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});

describe("review follow-ups", () => {
  test("a temporary worker inspect failure is retryable and a hold stays blocked", () => {
    const refusal = (hold: string) => {
      const { outcome, summary } = prFixRefusal(hold);
      return [outcome, summary.startsWith(HELD_PREFIX)];
    };
    expect(refusal("pr_inspect_failed:down")).toEqual(["failed", false]);
    expect(refusal("pr_inspect_failed:missing_target")).toEqual(["blocked", false]);
    expect(refusal("blocked_integration_session_owner")).toEqual(["blocked", true]);
  });

  test("a real AI block is kept when Codex review is unavailable", () => {
    const decision = evaluatePrAutoMergeEligibility(makeReadiness({
      body: "ordinary change",
      codexReviewState: "unavailable",
      codexHasUnresolvedFindings: false,
    }), {
      expectedHeadSha: "e7d47d9571f439f6785faa5b9d11af73112064ee",
      hasLocalTestCommand: false,
      localVerifyPassed: true,
      aiReviewVerdict: "BLOCK",
      aiReviewRequired: true,
    });
    expect(decision.eligible).toBe(false);
    expect(decision.reason).toBe("ai_review_blocked");
    expect(decision.mergeMethod).toBeNull();
  });
});
