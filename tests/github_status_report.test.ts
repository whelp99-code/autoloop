import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { GhAdapter } from "../src/adapters/gh.ts";
import { loadConfig } from "../src/config.ts";
import { buildGithubStatus, writeStatusReport } from "../src/report.ts";
import { AutoloopStore } from "../src/store.ts";
import { runGitHubScan } from "../src/tracks/github.ts";
import type { AutoloopConfig } from "../src/types.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openFixture(): { store: AutoloopStore; config: AutoloopConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "al-gh-report-"));
  dirs.push(dir);
  const store = new AutoloopStore(join(dir, "autoloop.sqlite"));
  const config = {
    stateDir: dir,
    maxConcurrentExecutions: 2,
    health: { targets: [{ id: "unit-a" }] },
  } as AutoloopConfig;
  return { store, config, dir };
}

describe("github status report", () => {
  test("separates work completion, proven merge, unknown termination, and deduped failures", () => {
    const { store, config, dir } = openFixture();
    try {
      store.saveHealthTarget({
        targetId: "unit-a",
        lastStatus: "down",
        consecutiveFailures: 99,
        lastCheckedAt: 1,
        lastDetail: "unit down",
        restartTimestamps: [],
        cooldownUntil: 0,
        lastRecoveryAction: null,
      });

      const plan = [
        { repo: "acme/a", ref: "pr#1", states: ["failed", "failed", "failed"] },
        { repo: "acme/a", ref: "pr#2", states: ["failed", "failed", "failed"] },
        { repo: "acme/a", ref: "pr#3", states: ["failed", "failed"] },
        { repo: "acme/b", ref: "pr#4", states: ["failed", "failed", "completed"] },
        { repo: "acme/b", ref: "pr#5", states: ["failed", "completed"] },
        { repo: "acme/b", ref: "pr#6", states: ["failed", "completed"] },
        { repo: "acme/c", ref: "pr#7", states: ["failed", "completed"] },
        { repo: "acme/c", ref: "pr#8", states: ["completed", "completed"] },
        { repo: "acme/c", ref: "pr#9", states: ["completed", "completed", "completed"] },
        { repo: "acme/d", ref: "pr#10", states: ["failed", "failed", "blocked"] },
      ];
      expect(plan.reduce((n, row) => n + row.states.length, 0)).toBe(25);
      expect(new Set(plan.map((row) => `${row.repo} ${row.ref}`)).size).toBe(10);

      let clock = 1_000;
      const latestIds = new Map<string, string>();
      for (const row of plan) {
        for (const state of row.states) {
          clock += 1_000;
          const enqueued = store.enqueueWorkItem({
            dedupeKey: `${row.repo}:${row.ref}:${clock}`,
            track: "github",
            kind: "pr_fix",
            source: "github",
            repo: row.repo,
            targetRef: row.ref,
            title: `${row.repo} ${row.ref}`,
            description: state,
            priority: 50,
          }, clock);
          store.finishWorkItem(
            enqueued.item.id,
            state as "failed" | "completed" | "blocked",
            { summary: state },
            clock + 1,
          );
          latestIds.set(`${row.repo} ${row.ref}`, enqueued.item.id);
        }
      }

      const mergedId = latestIds.get("acme/c pr#8");
      expect(mergedId).toBeTruthy();
      store.audit("pr.auto_merged", mergedId!, { repo: "acme/c", prNumber: 8, method: "squash" }, 90_000);
      store.audit("pr.auto_merged_by_hide_mission", latestIds.get("acme/c pr#9")!, { repo: "acme/c", prNumber: 9 }, 91_000);
      store.audit("pr.auto_merge_failed", latestIds.get("acme/a pr#1")!, { repo: "acme/a", prNumber: 1 }, 92_000);

      const conductor = store.enqueueWorkItem({
        dedupeKey: "hide-conductor-left",
        track: "github",
        kind: "pr_fix",
        source: "github",
        repo: "acme/z",
        targetRef: "issue#99",
        title: "leftover conductor",
        description: "hc fallback left the conductor",
        payload: { hideMode: "mission_conductor" },
        priority: 40,
      }, 100_000);
      store.finishWorkItem(conductor.item.id, "completed", { summary: "hc worker finished" }, 101_000);
      const run = store.insertRun({
        workItemId: conductor.item.id,
        backend: "hide",
        workerName: "al-c-left",
        terminalId: null,
        hideMissionId: "mission-left",
        hideAgentId: "agent-left",
        cwd: dir,
        worktreePath: null,
        status: "running",
        exitCode: null,
        receiptPath: null,
        startedAt: 100_000,
        endedAt: null,
        outputExcerpt: null,
        errorMessage: null,
      });
      store.upsertGap({
        gapKey: "hide-spawn-fallback-renderer_unavailable",
        category: "hide",
        severity: "medium",
        title: "fell back to hc",
        symptom: "hide declined",
        rootCause: "renderer",
        option1Workaround: "hc",
        option2Requirement: "headless mission",
      }, 102_000);

      const { jsonPath } = writeStatusReport(config, store, undefined);
      const payload = JSON.parse(readFileSync(jsonPath, "utf8")) as {
        workCounts: Record<string, number>;
        healthTargets: Array<{ consecutiveFailures: number }>;
        github: {
          sourceRowCount: number;
          dedupedTargetCount: number;
          dispositions: Array<{ repo: string; targetRef: string; disposition: string; remoteClose: string }>;
          currentFailures: Array<{ repo: string; targetRef: string }>;
          pastFailures: Array<{ repo: string; targetRef: string; latestState: string }>;
          hideConductorsAfterHcFallback: Array<{ runId: string; terminated: boolean; note: string; workState: string }>;
        };
      };

      const prHistory = store.db.query("SELECT COUNT(*) AS c FROM work_items WHERE track = 'github' AND target_ref LIKE 'pr#%'").get() as { c: number };
      const prTargets = store.db.query("SELECT COUNT(DISTINCT repo || ' ' || target_ref) AS c FROM work_items WHERE track = 'github' AND target_ref LIKE 'pr#%'").get() as { c: number };
      expect(prHistory.c).toBe(25);
      expect(prTargets.c).toBe(10);
      expect(payload.github.sourceRowCount).toBe(26);
      expect(payload.github.dedupedTargetCount).toBe(11);
      expect(payload.github.dispositions).toHaveLength(10);
      expect(payload.github.dispositions.every((row) => row.remoteClose === "미확인")).toBe(true);
      expect(payload.healthTargets[0]?.consecutiveFailures).toBe(99);
      expect(payload.github.currentFailures).toHaveLength(3);
      expect(payload.github.currentFailures.map((row) => row.targetRef).sort()).toEqual(["pr#1", "pr#2", "pr#3"]);
      expect(payload.github.pastFailures.map((row) => row.targetRef).sort()).toEqual(["pr#10", "pr#4", "pr#5", "pr#6", "pr#7"]);
      expect(payload.github.pastFailures.every((row) => row.latestState !== "failed")).toBe(true);

      const byRef = new Map(payload.github.dispositions.map((row) => [row.targetRef, row.disposition]));
      expect(byRef.get("pr#8")).toBe("proven_merge");
      expect(byRef.get("pr#9")).toBe("work_completed");
      expect(byRef.get("pr#4")).toBe("work_completed");
      expect(byRef.get("pr#1")).toBe("termination_unknown");
      expect(byRef.get("pr#10")).toBe("termination_unknown");
      expect(payload.workCounts["github:completed"]).toBeGreaterThan(0);

      expect(payload.github.hideConductorsAfterHcFallback).toEqual([
        expect.objectContaining({
          runId: run.runId,
          terminated: false,
          note: "work_done_is_not_resource_cleanup",
          workState: "completed",
        }),
      ]);
      const still = store.db.query("SELECT status, ended_at FROM work_runs WHERE run_id = ?").get(run.runId) as {
        status: string;
        ended_at: number | null;
      };
      expect(still.status).toBe("running");
      expect(still.ended_at).toBeNull();
    } finally {
      store.close();
    }
  });

  test("names a remote close only when a complete successful scan lists that target", () => {
    const { store, config } = openFixture();
    try {
      const enqueued = store.enqueueWorkItem({
        dedupeKey: "scan-target",
        track: "github",
        kind: "pr_fix",
        source: "github",
        repo: "acme/a",
        targetRef: "pr#1",
        title: "scan target",
        description: "one",
      }, 1);
      store.finishWorkItem(enqueued.item.id, "cancelled", { summary: "maybe closed" }, 2);
      store.setCursor("github:last_scan", { at: 3, pending: true, errors: [], closedTargets: ["acme/a pr#1"] }, 3);
      let view = writeStatusReport(config, store);
      let payload = JSON.parse(readFileSync(view.jsonPath, "utf8"));
      expect(payload.github.dispositions[0].remoteClose).toBe("미확인");

      store.setCursor("github:change_probe", {
        at: 4,
        pending: false,
        errors: ["acme/a PRs: rate"],
        closedTargets: ["acme/a pr#1"],
      }, 4);
      view = writeStatusReport(config, store);
      payload = JSON.parse(readFileSync(view.jsonPath, "utf8"));
      expect(payload.github.dispositions[0].remoteClose).toBe("미확인");

      store.setCursor("github:last_change_scan", {
        at: 5,
        pending: false,
        errors: [],
        closedTargets: ["acme/b pr#9"],
      }, 5);
      view = writeStatusReport(config, store);
      payload = JSON.parse(readFileSync(view.jsonPath, "utf8"));
      expect(payload.github.dispositions[0].remoteClose).toBe("미확인");

      store.setCursor("github:last_scan", {
        at: 6,
        pending: false,
        errors: [],
        closedTargets: ["acme/a pr#1"],
      }, 6);
      view = writeStatusReport(config, store);
      payload = JSON.parse(readFileSync(view.jsonPath, "utf8"));
      expect(payload.github.dispositions[0].remoteClose).toBe("종료확인");
      expect(payload.github.dispositions[0].disposition).toBe("termination_unknown");
    } finally {
      store.close();
    }
  });

  test("classifies a latest failure as past only when a complete under-cap open list omits it", async () => {
    const { store, config } = openFixture();
    const repoDir = mkdtempSync(join(tmpdir(), "al-gh-repo-"));
    dirs.push(repoDir);
    mkdirSync(join(repoDir, ".git"));
    const cfg = loadConfig();
    cfg.github.autoImplementIssues = false;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, defaultBranch: "main", testCommand: "" }];
    const draft = (number: number) => ({
      number,
      title: `Draft ${number}`,
      url: `https://github.com/acme/demo/pull/${number}`,
      isDraft: true,
      headRefName: `draft-${number}`,
      headRefOid: `head${number}`.padEnd(40, "0"),
      baseRefName: "main",
      mergeable: "MERGEABLE",
      reviewDecision: "",
      updatedAt: "2026-12-19T00:00:00Z",
      labels: [],
      statusCheckRollup: [],
    });
    let prItems = [draft(1)];
    let issueExit = 0;
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr" && args[1] === "list" && args.includes("merged")) {
          return { exitCode: 0, stderr: "", stdout: "[]" };
        }
        if (args[0] === "pr" && args[1] === "list") {
          return { exitCode: 0, stderr: "", stdout: JSON.stringify(prItems) };
        }
        if (args[0] === "issue" && args[1] === "list") {
          return issueExit === 0
            ? { exitCode: 0, stderr: "", stdout: JSON.stringify([{ number: 3, title: "Still open", url: "https://github.com/acme/demo/issues/3", updatedAt: "2026-12-19T00:00:00Z", labels: [] }]) }
            : { exitCode: 1, stderr: "issues down", stdout: "" };
        }
        if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    const fail = (ref: string, clock: number) => {
      const enqueued = store.enqueueWorkItem({
        dedupeKey: `fail-${ref}-${clock}`,
        track: "github",
        kind: "pr_fix",
        source: "github",
        repo: "acme/demo",
        targetRef: ref,
        title: ref,
        description: "failed",
      }, clock);
      store.finishWorkItem(enqueued.item.id, "failed", { summary: "failed" }, clock + 1);
    };
    try {
      fail("pr#1", 1_000);
      fail("pr#9", 2_000);
      fail("issue#8", 3_000);
      await runGitHubScan(cfg, store, gh, 10_000, true);
      const cursor = store.getCursor<{
        pending: boolean;
        errors: string[];
        openEvidence?: { "acme/demo"?: { prs?: { underCap: boolean; numbers: number[] }; issues?: { underCap: boolean; numbers: number[] } } };
      }>("github:last_scan");
      expect(cursor?.pending).toBe(false);
      expect(cursor?.errors).toEqual([]);
      expect(cursor?.openEvidence?.["acme/demo"]?.prs).toEqual({ underCap: true, numbers: [1] });
      expect(cursor?.openEvidence?.["acme/demo"]?.issues).toEqual({ underCap: true, numbers: [3] });
      let payload = JSON.parse(readFileSync(writeStatusReport(config, store).jsonPath, "utf8"));
      expect(payload.github.currentFailures.map((row: { targetRef: string }) => row.targetRef)).toEqual(["pr#1"]);
      expect(payload.github.pastFailures.map((row: { targetRef: string; latestState: string }) => [row.targetRef, row.latestState]).sort()).toEqual([["issue#8", "failed"], ["pr#9", "failed"]]);
      expect(payload.github.dispositions.find((row: { targetRef: string }) => row.targetRef === "pr#9").remoteClose).toBe("종료확인");
      expect(payload.github.dispositions.find((row: { targetRef: string }) => row.targetRef === "pr#1").remoteClose).toBe("미확인");

      issueExit = 1;
      await runGitHubScan(cfg, store, gh, 11_000, true);
      expect(store.getCursor<{ pending: boolean; openEvidence?: unknown }>("github:last_scan")?.pending).toBe(true);
      expect(store.getCursor<{ openEvidence?: unknown }>("github:last_scan")?.openEvidence).toBeUndefined();
      payload = JSON.parse(readFileSync(writeStatusReport(config, store).jsonPath, "utf8"));
      expect(payload.github.currentFailures.map((row: { targetRef: string }) => row.targetRef).sort()).toEqual(["issue#8", "pr#1", "pr#9"]);
      expect(payload.github.pastFailures).toEqual([]);
      expect(payload.github.dispositions.every((row: { remoteClose: string }) => row.remoteClose === "미확인")).toBe(true);

      issueExit = 0;
      prItems = Array.from({ length: 20 }, (_, index) => draft(index + 1));
      await runGitHubScan(cfg, store, gh, 12_000, true);
      const capped = store.getCursor<{ pending: boolean; openEvidence: { "acme/demo": { prs: { underCap: boolean } } } }>("github:last_scan");
      expect(capped?.pending).toBe(false);
      expect(capped?.openEvidence["acme/demo"].prs.underCap).toBe(false);
      payload = JSON.parse(readFileSync(writeStatusReport(config, store).jsonPath, "utf8"));
      expect(payload.github.currentFailures.map((row: { targetRef: string }) => row.targetRef)).toContain("pr#9");
      expect(payload.github.pastFailures.map((row: { targetRef: string }) => row.targetRef)).toEqual(["issue#8"]);
    } finally {
      store.close();
    }
  });

  test("retries the same block evidence after cooldown and rejudges a cleared head once", async () => {
    const { store } = openFixture();
    const repoDir = mkdtempSync(join(tmpdir(), "al-gh-rejudge-"));
    dirs.push(repoDir);
    const cfg = loadConfig();
    cfg.github.autoImplementIssues = false;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.hideMissionForPrFix = false;
    cfg.github.failedRetryCooldownHours = 6;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, defaultBranch: "main", testCommand: "bun test" }];
    let failing = true;
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr" && args[1] === "list" && !args.includes("merged")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([{
              number: 7,
              title: "Fix parser",
              url: "https://github.com/acme/demo/pull/7",
              isDraft: false,
              headRefName: "fix/parser",
              headRefOid: "abc123abc123abc123abc123abc123abc123abc1",
              baseRefName: "main",
              mergeable: "MERGEABLE",
              reviewDecision: "",
              updatedAt: "2026-12-19T00:00:00Z",
              labels: [],
              statusCheckRollup: failing ? [{ name: "ci", conclusion: "FAILURE" }] : [],
            }, {
              number: 8,
              title: "[WIP] hold this",
              url: "https://github.com/acme/demo/pull/8",
              isDraft: false,
              headRefName: "fix/hold",
              headRefOid: "def456def456def456def456def456def456def4",
              baseRefName: "main",
              mergeable: "MERGEABLE",
              reviewDecision: "",
              updatedAt: "2026-12-19T00:00:00Z",
              labels: [],
              statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }],
            }, {
              number: 9,
              title: "Deploy production",
              url: "https://github.com/acme/demo/pull/9",
              isDraft: false,
              headRefName: "fix/deploy",
              headRefOid: "aaa789aaa789aaa789aaa789aaa789aaa789aaa7",
              baseRefName: "main",
              mergeable: "MERGEABLE",
              reviewDecision: "",
              updatedAt: "2026-12-19T00:00:00Z",
              labels: [],
              statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }],
            }]),
          };
        }
        if (args[0] === "issue" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
        if (args[0] === "api" && args[1] === "graphql") return { exitCode: 1, stderr: "unavailable", stdout: "" };
        if (args[0] === "api" || args[0] === "run" || (args[0] === "pr" && args.includes("merged"))) {
          return { exitCode: 0, stderr: "", stdout: "[]" };
        }
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    const kinds = (ref: string) => store.listWorkItems({ track: "github", limit: 50 }).filter((item) => item.targetRef === ref).map((item) => item.kind);
    try {
      const t0 = 1_000_000;
      expect((await runGitHubScan(cfg, store, gh, t0, true)).enqueued).toBe(2);
      expect(kinds("pr#7")).toEqual(["pr_fix"]);
      expect(kinds("pr#8")).toEqual(["pr_inspect"]);
      expect(kinds("pr#9")).toEqual(["owner_decision"]);
      const fix = store.listWorkItems({ track: "github", limit: 50 }).find((item) => item.targetRef === "pr#7");
      if (!fix) throw new Error("missing pr#7 fix");
      store.finishWorkItem(fix.id, "failed", { summary: "fix failed" }, t0 + 1);
      expect((await runGitHubScan(cfg, store, gh, t0 + 3_600_000, true)).enqueued).toBe(0);
      expect((await runGitHubScan(cfg, store, gh, t0 + 7 * 3_600_000, true)).enqueued).toBe(1);
      expect(store.findByDedupeKey("gh:pr_fix:acme/demo#7:abc123abc123:retry1")?.state).toBe("queued");

      failing = false;
      expect((await runGitHubScan(cfg, store, gh, t0 + 8 * 3_600_000, true)).enqueued).toBe(1);
      expect(kinds("pr#7").filter((kind) => kind === "pr_inspect")).toEqual(["pr_inspect"]);
      expect(store.findByDedupeKey("gh:pr_inspect:acme/demo#7:abc123abc123:unknown")?.state).toBe("queued");
      expect((await runGitHubScan(cfg, store, gh, t0 + 20 * 3_600_000, true)).enqueued).toBe(0);
      expect(kinds("pr#7").filter((kind) => kind === "pr_inspect")).toEqual(["pr_inspect"]);
      expect(kinds("pr#9")).toEqual(["owner_decision"]);
    } finally {
      store.close();
    }
  });

  test("records a merged implementing PR as a revalidation candidate and does not implement it", async () => {
    const { store, config } = openFixture();
    const repoDir = mkdtempSync(join(tmpdir(), "al-gh-merged-"));
    dirs.push(repoDir);
    const cfg = loadConfig();
    cfg.github.autoImplementIssues = true;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, defaultBranch: "main", testCommand: "bun test" }];
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr" && args[1] === "list" && args.includes("merged")) {
          const head = args[args.indexOf("--head") + 1];
          if (head === "autoloop/issue-15") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify([{ number: 40, url: "https://github.com/acme/demo/pull/40", state: "MERGED" }]),
            };
          }
          return { exitCode: 0, stderr: "", stdout: "[]" };
        }
        if (args[0] === "pr" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
        if (args[0] === "issue" && args[1] === "list") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([
              { number: 15, title: "Waiting on merged PR", url: "https://github.com/acme/demo/issues/15", updatedAt: "2026-12-19T00:00:00Z", labels: [] },
              { number: 16, title: "Needs implementation", url: "https://github.com/acme/demo/issues/16", updatedAt: "2026-12-19T00:00:00Z", labels: [] },
            ]),
          };
        }
        if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    try {
      await runGitHubScan(cfg, store, gh, 5_000, true);
      const items = store.listWorkItems({ track: "github", limit: 20 });
      const issue15 = items.filter((item) => item.targetRef === "issue#15");
      expect(issue15.map((item) => [item.kind, item.state])).toEqual([["issue_revalidate", "blocked"]]);
      expect(items.some((item) => item.kind === "issue_implement" && item.targetRef === "issue#15")).toBe(false);
      expect(items.filter((item) => item.targetRef === "issue#16").map((item) => item.kind)).toEqual(["issue_implement"]);
      const payload = JSON.parse(readFileSync(writeStatusReport(config, store).jsonPath, "utf8"));
      expect(payload.github.revalidationCandidates).toEqual([
        expect.objectContaining({ repo: "acme/demo", targetRef: "issue#15", state: "blocked" }),
      ]);
      expect((await runGitHubScan(cfg, store, gh, 6_000, true)).enqueued).toBe(0);
      expect(store.listWorkItems({ track: "github", limit: 20 }).filter((item) => item.targetRef === "issue#15").map((item) => item.kind)).toEqual(["issue_revalidate"]);
    } finally {
      store.close();
    }
  });

  test("opens one post-lift inspect per block cycle when the clean inspect key is already completed", async () => {
    const { store } = openFixture();
    const repoDir = mkdtempSync(join(tmpdir(), "al-gh-lift-cycle-"));
    dirs.push(repoDir);
    const cfg = loadConfig();
    cfg.github.autoImplementIssues = false;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.hideMissionForPrFix = false;
    cfg.github.failedRetryCooldownHours = 6;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, defaultBranch: "main", testCommand: "bun test" }];
    const head = "abc123abc123abc123abc123abc123abc123abc1";
    let failing = false;
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr" && args[1] === "list" && !args.includes("merged")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([{
              number: 7,
              title: "Fix parser",
              url: "https://github.com/acme/demo/pull/7",
              isDraft: false,
              headRefName: "fix/parser",
              headRefOid: head,
              baseRefName: "main",
              mergeable: "MERGEABLE",
              reviewDecision: "",
              updatedAt: "2026-12-19T00:00:00Z",
              labels: [],
              statusCheckRollup: failing ? [{ name: "ci", conclusion: "FAILURE" }] : [],
            }]),
          };
        }
        if (args[0] === "issue" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
        if (args[0] === "api" && args[1] === "graphql") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              data: {
                repository: {
                  mergeCommitAllowed: true,
                  squashMergeAllowed: true,
                  rebaseMergeAllowed: true,
                  pullRequest: {
                    number: 7,
                    title: "Fix parser",
                    body: "",
                    url: "https://github.com/acme/demo/pull/7",
                    state: "OPEN",
                    isDraft: false,
                    baseRefName: "main",
                    headRefName: "fix/parser",
                    headRefOid: head,
                    mergeable: "MERGEABLE",
                    mergeStateStatus: "CLEAN",
                    reviewDecision: null,
                    reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
                    comments: { nodes: [], pageInfo: { hasPreviousPage: false } },
                    commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
                  },
                },
              },
            }),
          };
        }
        if (args[0] === "api" || args[0] === "run" || (args[0] === "pr" && args.includes("merged"))) {
          return { exitCode: 0, stderr: "", stdout: "[]" };
        }
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    const inspects = () => store.listWorkItems({ track: "github", limit: 20 }).filter((item) => item.kind === "pr_inspect");
    const cleanKey = "gh:pr_inspect:acme/demo#7:abc123abc123:clean";
    try {
      const t0 = 2_000_000;
      expect((await runGitHubScan(cfg, store, gh, t0, true)).enqueued).toBe(1);
      expect(store.findByDedupeKey(cleanKey)?.state).toBe("queued");
      store.finishWorkItem(store.findByDedupeKey(cleanKey)!.id, "completed", { summary: "clean inspect" }, t0 + 1);

      failing = true;
      expect((await runGitHubScan(cfg, store, gh, t0 + 3_600_000, true)).enqueued).toBe(1);
      expect(store.listWorkItems({ track: "github", limit: 20 }).some((item) => item.kind === "pr_fix")).toBe(true);

      failing = false;
      expect((await runGitHubScan(cfg, store, gh, t0 + 2 * 3_600_000, true)).enqueued).toBe(1);
      expect(store.findByDedupeKey(cleanKey)?.state).toBe("completed");
      expect(store.findByDedupeKey(`${cleanKey}:cycle1`)?.state).toBe("queued");
      expect(inspects()).toHaveLength(2);

      expect((await runGitHubScan(cfg, store, gh, t0 + 3 * 3_600_000, true)).enqueued).toBe(0);
      expect(inspects()).toHaveLength(2);
      expect(store.findByDedupeKey(`${cleanKey}:cycle1`)?.state).toBe("queued");
    } finally {
      store.close();
    }
  });

  test("retries only a failed post-lift inspect after cooldown and does not duplicate held keys", async () => {
    const { store } = openFixture();
    const repoDir = mkdtempSync(join(tmpdir(), "al-gh-lift-retry-"));
    dirs.push(repoDir);
    const cfg = loadConfig();
    cfg.github.autoImplementIssues = false;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.hideMissionForPrFix = false;
    cfg.github.failedRetryCooldownHours = 6;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, defaultBranch: "main", testCommand: "bun test" }];
    const head = "abc123abc123abc123abc123abc123abc123abc1";
    let failing = false;
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr" && args[1] === "list" && !args.includes("merged")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([{
              number: 7,
              title: "Fix parser",
              url: "https://github.com/acme/demo/pull/7",
              isDraft: false,
              headRefName: "fix/parser",
              headRefOid: head,
              baseRefName: "main",
              mergeable: "MERGEABLE",
              reviewDecision: "",
              updatedAt: "2026-12-19T00:00:00Z",
              labels: [],
              statusCheckRollup: failing ? [{ name: "ci", conclusion: "FAILURE" }] : [],
            }]),
          };
        }
        if (args[0] === "issue" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
        if (args[0] === "api" && args[1] === "graphql") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              data: {
                repository: {
                  mergeCommitAllowed: true,
                  squashMergeAllowed: true,
                  rebaseMergeAllowed: true,
                  pullRequest: {
                    number: 7,
                    title: "Fix parser",
                    body: "",
                    url: "https://github.com/acme/demo/pull/7",
                    state: "OPEN",
                    isDraft: false,
                    baseRefName: "main",
                    headRefName: "fix/parser",
                    headRefOid: head,
                    mergeable: "MERGEABLE",
                    mergeStateStatus: "CLEAN",
                    reviewDecision: null,
                    reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
                    comments: { nodes: [], pageInfo: { hasPreviousPage: false } },
                    commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
                  },
                },
              },
            }),
          };
        }
        if (args[0] === "api" || args[0] === "run" || (args[0] === "pr" && args.includes("merged"))) {
          return { exitCode: 0, stderr: "", stdout: "[]" };
        }
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    const cleanKey = "gh:pr_inspect:acme/demo#7:abc123abc123:clean";
    const cycleKey = `${cleanKey}:cycle1`;
    const hour = 3_600_000;
    try {
      const t0 = 3_000_000;
      expect((await runGitHubScan(cfg, store, gh, t0, true)).enqueued).toBe(1);
      store.finishWorkItem(store.findByDedupeKey(cleanKey)!.id, "completed", { summary: "clean inspect" }, t0 + 1);

      failing = true;
      expect((await runGitHubScan(cfg, store, gh, t0 + hour, true)).enqueued).toBe(1);

      failing = false;
      const liftedAt = t0 + 2 * hour;
      expect((await runGitHubScan(cfg, store, gh, liftedAt, true)).enqueued).toBe(1);
      const lifted = store.findByDedupeKey(cycleKey);
      expect(lifted?.state).toBe("queued");
      const failedAt = liftedAt + 1;
      store.finishWorkItem(lifted!.id, "failed", { summary: "inspect failed" }, failedAt);

      expect((await runGitHubScan(cfg, store, gh, failedAt + 6 * hour - 1, true)).enqueued).toBe(0);
      expect(store.findByDedupeKey(`${cycleKey}:retry1`)).toBeNull();

      expect((await runGitHubScan(cfg, store, gh, failedAt + 6 * hour, true)).enqueued).toBe(1);
      expect(store.findByDedupeKey(`${cycleKey}:retry1`)?.state).toBe("queued");
      expect(store.findByDedupeKey(cleanKey)?.state).toBe("completed");
      expect(store.findByDedupeKey(cycleKey)?.state).toBe("failed");

      expect((await runGitHubScan(cfg, store, gh, failedAt + 6 * hour + 1, true)).enqueued).toBe(0);
      expect(store.listWorkItems({ track: "github", limit: 20 }).filter((item) => item.kind === "pr_inspect")).toHaveLength(3);
    } finally {
      store.close();
    }
  });

  test("revalidates a merged title PR on a non-standard branch and does not implement open or failed lookups", async () => {
    const { store, config } = openFixture();
    const repoDir = mkdtempSync(join(tmpdir(), "al-gh-title-pr-"));
    dirs.push(repoDir);
    const cfg = loadConfig();
    cfg.github.autoImplementIssues = true;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, defaultBranch: "main", testCommand: "bun test" }];
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr" && args[1] === "view") {
          const number = Number(args[2]);
          if (number === 144) {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                number: 144,
                state: "MERGED",
                url: "https://github.com/acme/demo/pull/144",
                headRefName: "review/sb145",
              }),
            };
          }
          if (number === 121) {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                number: 121,
                state: "OPEN",
                url: "https://github.com/acme/demo/pull/121",
                headRefName: "mail/review-121",
              }),
            };
          }
          return { exitCode: 1, stderr: "lookup failed", stdout: "" };
        }
        if (args[0] === "pr" && args[1] === "list" && args.includes("merged")) {
          return { exitCode: 0, stderr: "", stdout: "[]" };
        }
        if (args[0] === "pr" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
        if (args[0] === "issue" && args[1] === "list") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([
              { number: 145, title: "SB145 Fix six review findings on PR #144", url: "https://github.com/acme/demo/issues/145", updatedAt: "2026-12-19T00:00:00Z", labels: [] },
              { number: 122, title: "Mail122 PR #121 리뷰 수정 및 검증", url: "https://github.com/acme/demo/issues/122", updatedAt: "2026-12-19T00:00:00Z", labels: [] },
              { number: 130, title: "Follow up PR #999", url: "https://github.com/acme/demo/issues/130", updatedAt: "2026-12-19T00:00:00Z", labels: [] },
              { number: 16, title: "Needs implementation", url: "https://github.com/acme/demo/issues/16", updatedAt: "2026-12-19T00:00:00Z", labels: [] },
            ]),
          };
        }
        if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    try {
      await runGitHubScan(cfg, store, gh, 8_000, true);
      const items = store.listWorkItems({ track: "github", limit: 20 });
      const issue145 = items.filter((item) => item.targetRef === "issue#145");
      expect(issue145.map((item) => [item.kind, item.state])).toEqual([["issue_revalidate", "blocked"]]);
      expect(issue145[0]?.payload).toEqual(expect.objectContaining({
        branchName: "review/sb145",
        mergedPrNumber: 144,
        revalidationOnly: true,
      }));
      expect(items.some((item) => item.kind === "issue_implement" && item.targetRef === "issue#145")).toBe(false);
      expect(items.some((item) => item.targetRef === "issue#122")).toBe(false);
      expect(items.some((item) => item.targetRef === "issue#130")).toBe(false);
      expect(items.filter((item) => item.targetRef === "issue#16").map((item) => item.kind)).toEqual(["issue_implement"]);
      const payload = JSON.parse(readFileSync(writeStatusReport(config, store).jsonPath, "utf8"));
      expect(payload.github.revalidationCandidates).toEqual([
        expect.objectContaining({ repo: "acme/demo", targetRef: "issue#145", state: "blocked" }),
      ]);
      expect((await runGitHubScan(cfg, store, gh, 9_000, true)).enqueued).toBe(0);
      expect(store.listWorkItems({ track: "github", limit: 20 }).filter((item) => item.kind === "issue_implement").map((item) => item.targetRef)).toEqual(["issue#16"]);
    } finally {
      store.close();
    }
  });

  test("stops a queued implement once its PR merged and keeps workflow labels above owner approval", async () => {
    const { store } = openFixture();
    const repoDir = mkdtempSync(join(tmpdir(), "al-gh-merged-queued-"));
    dirs.push(repoDir);
    const cfg = loadConfig();
    cfg.github.autoImplementIssues = true;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, defaultBranch: "main", testCommand: "bun test" }];
    const queued = [15, 145, 107, 108].map((number) =>
      store.enqueueWorkItem({
        dedupeKey: `gh:issue_impl:acme/demo#${number}`,
        track: "github",
        kind: "issue_implement",
        source: "github",
        repo: "acme/demo",
        targetRef: `issue#${number}`,
        title: `[Issue Implement] acme/demo #${number}`,
        description: "queued before the PR merged",
        payload: { issueNumber: number, preferHide: true },
        priority: 65,
      }, 1_000).item,
    );
    const issue = (number: number, title: string, labels: string[] = []) => ({
      number,
      title,
      url: `https://github.com/acme/demo/issues/${number}`,
      updatedAt: "2026-12-19T00:00:00Z",
      labels: labels.map((name) => ({ name })),
    });
    const merged = (number: number, headRefName: string) => ({ number, url: `https://github.com/acme/demo/pull/${number}`, state: "MERGED", headRefName });
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        const reply = (value: unknown) => ({ exitCode: 0, stderr: "", stdout: JSON.stringify(value) });
        if (args[0] === "pr" && args[1] === "view") return reply(merged(144, "review/sb145"));
        if (args[0] === "pr" && args[1] === "list") {
          return reply(args.includes("merged") && args.includes("autoloop/issue-15") ? [merged(40, "autoloop/issue-15")] : []);
        }
        if (args[0] === "issue" && args[1] === "list") {
          return reply([
            issue(15, "Waiting on merged PR"),
            issue(145, "Fix six review findings on PR #144"),
            issue(107, "Approved but still blocked", ["owner-approved", "status:blocked"]),
            issue(108, "Approved after an owner stop", ["owner-approved"]),
          ]);
        }
        if (args[0] === "api" || args[0] === "run") return reply([]);
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    try {
      store.finishWorkItem(queued[3]!.id, "blocked", { summary: "Owner decision required (owner_label)" }, 1_500);
      await runGitHubScan(cfg, store, gh, 2_000, true);
      await runGitHubScan(cfg, store, gh, 3_000, true);
      expect(queued.map((item) => store.getWorkItem(item.id)?.state)).toEqual(["blocked", "blocked", "blocked", "completed"]);
      const items = store.listWorkItems({ track: "github", limit: 20 });
      expect(items.filter((item) => item.kind === "issue_revalidate").map((item) => item.targetRef).sort()).toEqual(["issue#145", "issue#15"]);
      expect(items.filter((item) => item.targetRef === "issue#107").map((item) => item.state)).toEqual(["blocked"]);
      expect(items.filter((item) => item.targetRef === "issue#108" && item.state === "queued").map((item) => item.dedupeKey)).toEqual(["gh:issue_impl:acme/demo#108:approved"]);
    } finally {
      store.close();
    }
  });

  test("resumes a queued implement after a temporary hold is removed", async () => {
    const { store } = openFixture();
    const repoDir = mkdtempSync(join(tmpdir(), "al-gh-hold-lifted-"));
    dirs.push(repoDir);
    const cfg = loadConfig();
    cfg.github.autoImplementIssues = true;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, defaultBranch: "main", testCommand: "bun test" }];
    let labels: string[] = [];
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "issue" && args[1] === "list") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([{ number: 16, title: "Needs implementation", url: "https://github.com/acme/demo/issues/16", updatedAt: "2026-12-19T00:00:00Z", labels: labels.map((name) => ({ name })) }]),
          };
        }
        if (args[0] === "pr" || args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    const implementStates = () => store.listWorkItems({ track: "github", limit: 20 }).filter((item) => item.kind === "issue_implement").map((item) => item.state);
    try {
      await runGitHubScan(cfg, store, gh, 2_000, true);
      expect(implementStates()).toEqual(["queued"]);
      labels = ["hold"];
      await runGitHubScan(cfg, store, gh, 3_000, true);
      expect(implementStates()).toEqual(["blocked"]);
      labels = [];
      await runGitHubScan(cfg, store, gh, 4_000, true);
      expect(implementStates()).toEqual(["queued"]);
    } finally {
      store.close();
    }
  });

  test("records an owner decision for a non-actionable issue and does not implement it", async () => {
    const { store } = openFixture();
    const repoDir = mkdtempSync(join(tmpdir(), "al-gh-owner-label-"));
    dirs.push(repoDir);
    const cfg = loadConfig();
    cfg.github.autoImplementIssues = true;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, defaultBranch: "main", testCommand: "bun test" }];
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
        if (args[0] === "issue" && args[1] === "list") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([
              {
                number: 31,
                title: "Send the invoice",
                url: "https://github.com/acme/demo/issues/31",
                updatedAt: "2026-12-19T00:00:00Z",
                labels: [{ name: "needs-owner" }, { name: "status:in-progress" }],
              },
              {
                number: 32,
                title: "Needs implementation",
                url: "https://github.com/acme/demo/issues/32",
                updatedAt: "2026-12-19T00:00:00Z",
                labels: [],
              },
            ]),
          };
        }
        if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    try {
      await runGitHubScan(cfg, store, gh, 11_000, true);
      const items = store.listWorkItems({ track: "github", limit: 20 });
      const issue31 = items.filter((item) => item.targetRef === "issue#31");
      expect(issue31.map((item) => [item.kind, item.state])).toEqual([["owner_decision", "blocked"]]);
      expect(items.some((item) => item.kind === "issue_implement" && item.targetRef === "issue#31")).toBe(false);
      expect(items.filter((item) => item.targetRef === "issue#32").map((item) => item.kind)).toEqual(["issue_implement"]);
    } finally {
      store.close();
    }
  });

  test("does not record a merged revalidation while another titled PR is still open", async () => {
    const { store } = openFixture();
    const repoDir = mkdtempSync(join(tmpdir(), "al-gh-title-mixed-"));
    dirs.push(repoDir);
    const cfg = loadConfig();
    cfg.github.autoImplementIssues = true;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, defaultBranch: "main", testCommand: "bun test" }];
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr" && args[1] === "view") {
          const number = Number(args[2]);
          const rows: Record<number, { state: string; headRefName: string }> = {
            10: { state: "MERGED", headRefName: "fix/ten" },
            11: { state: "OPEN", headRefName: "fix/eleven" },
            12: { state: "CLOSED", headRefName: "fix/twelve" },
            13: { state: "MERGED", headRefName: "fix/thirteen" },
          };
          const row = rows[number];
          if (!row) return { exitCode: 1, stderr: "lookup failed", stdout: "" };
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              number,
              state: row.state,
              url: `https://github.com/acme/demo/pull/${number}`,
              headRefName: row.headRefName,
            }),
          };
        }
        if (args[0] === "pr" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
        if (args[0] === "issue" && args[1] === "list") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([
              { number: 40, title: "PR #10 and PR #11", url: "https://github.com/acme/demo/issues/40", updatedAt: "2026-12-19T00:00:00Z", labels: [] },
              { number: 41, title: "PR #13 and PR #12", url: "https://github.com/acme/demo/issues/41", updatedAt: "2026-12-19T00:00:00Z", labels: [] },
            ]),
          };
        }
        if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    try {
      await runGitHubScan(cfg, store, gh, 12_000, true);
      const items = store.listWorkItems({ track: "github", limit: 20 });
      expect(items.filter((item) => item.targetRef === "issue#40")).toEqual([]);
      const issue41 = items.filter((item) => item.targetRef === "issue#41");
      expect(issue41.map((item) => [item.kind, item.state])).toEqual([["issue_revalidate", "blocked"]]);
      expect(issue41[0]?.payload).toEqual(expect.objectContaining({ mergedPrNumber: 13, revalidationOnly: true }));
      expect(items.some((item) => item.kind === "issue_implement")).toBe(false);
    } finally {
      store.close();
    }
  });

  test("stops a previously queued implement when the issue later needs an owner", async () => {
    const { store } = openFixture();
    const repoDir = mkdtempSync(join(tmpdir(), "al-gh-owner-later-"));
    dirs.push(repoDir);
    const cfg = loadConfig();
    cfg.github.autoImplementIssues = true;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, defaultBranch: "main", testCommand: "bun test" }];
    const queued = store.enqueueWorkItem({
      dedupeKey: "gh:issue_impl:acme/demo#31",
      track: "github",
      kind: "issue_implement",
      source: "github",
      repo: "acme/demo",
      targetRef: "issue#31",
      title: "[Issue Implement] acme/demo #31",
      description: "queued before the owner label",
      payload: { issueNumber: 31, preferHide: true },
      priority: 65,
    }, 1_000).item;
    const running = store.enqueueWorkItem({
      dedupeKey: "gh:issue_impl:acme/demo#31:retry1",
      track: "github",
      kind: "issue_implement",
      source: "github",
      repo: "acme/demo",
      targetRef: "issue#31",
      title: "[Issue Implement] already running",
      description: "must stay running",
      payload: { issueNumber: 31 },
      priority: 65,
    }, 1_100).item;
    store.markWorkItemRunning(running.id, "hide", 60, 1_200);
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
        if (args[0] === "issue" && args[1] === "list") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([{
              number: 31,
              title: "Needs implementation",
              url: "https://github.com/acme/demo/issues/31",
              updatedAt: "2026-12-19T00:00:00Z",
              labels: [{ name: "needs-owner" }, { name: "status:in-progress" }],
            }]),
          };
        }
        if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    try {
      await runGitHubScan(cfg, store, gh, 2_000, true);
      expect(store.getWorkItem(queued.id)?.state).toBe("blocked");
      expect(store.getWorkItem(running.id)?.state).toBe("running");
      const items = store.listWorkItems({ track: "github", limit: 20 }).filter((item) => item.targetRef === "issue#31");
      expect(items.filter((item) => item.kind === "owner_decision").map((item) => item.state)).toEqual(["blocked"]);
      expect(items.filter((item) => item.kind === "issue_implement" && item.state === "queued")).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("keeps the newest successful open list when an older full scan is stored later", () => {
    const { store } = openFixture();
    try {
      for (const [repo, ref] of [["acme/new", "pr#7"], ["acme/old", "pr#8"], ["acme/capped", "pr#9"], ["acme/capped", "pr#10"]] as const) {
        const enqueued = store.enqueueWorkItem({
          dedupeKey: `${repo}:${ref}`,
          track: "github",
          kind: "pr_inspect",
          source: "github",
          repo,
          targetRef: ref,
          title: `${repo} ${ref}`,
          description: "open",
          priority: 50,
        }, 1);
        store.finishWorkItem(enqueued.item.id, "completed", { summary: "done" }, 2);
      }
      store.setCursor("github:last_change_scan", {
        at: 500,
        pending: false,
        errors: [],
        openEvidence: {
          "acme/new": { prs: { underCap: true, numbers: [7] } },
          "acme/old": { prs: { underCap: true, numbers: [] } },
          "acme/capped": { prs: { underCap: false, numbers: [] } },
        },
      }, 500);
      store.setCursor("github:last_scan", {
        at: 100,
        pending: false,
        errors: [],
        openEvidence: {
          "acme/new": { prs: { underCap: true, numbers: [] } },
          "acme/old": { prs: { underCap: true, numbers: [8] } },
          "acme/capped": { prs: { underCap: true, numbers: [] } },
        },
      }, 100);
      const view = buildGithubStatus(store);
      const closeOf = (repo: string, targetRef: string) =>
        view.dispositions.find((row) => row.repo === repo && row.targetRef === targetRef)?.remoteClose;
      expect(closeOf("acme/new", "pr#7")).toBe("미확인");
      expect(closeOf("acme/old", "pr#8")).toBe("종료확인");
      expect(closeOf("acme/capped", "pr#9")).toBe("미확인");
      expect(closeOf("acme/capped", "pr#10")).toBe("미확인");
    } finally {
      store.close();
    }
  });

  test("inspects a changed merge state once after a block clears", async () => {
    const { store } = openFixture();
    const repoDir = mkdtempSync(join(tmpdir(), "al-gh-merge-state-"));
    dirs.push(repoDir);
    const cfg = loadConfig();
    cfg.github.autoImplementIssues = false;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.hideMissionForPrFix = false;
    cfg.github.failedRetryCooldownHours = 6;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, defaultBranch: "main", testCommand: "bun test" }];
    const head = "abc123abc123abc123abc123abc123abc123abc1";
    let failing = true;
    let mergeState = "BLOCKED";
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr" && args[1] === "list" && !args.includes("merged")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([{
              number: 7,
              title: "Fix parser",
              url: "https://github.com/acme/demo/pull/7",
              isDraft: false,
              headRefName: "fix/parser",
              headRefOid: head,
              baseRefName: "main",
              mergeable: "MERGEABLE",
              reviewDecision: "",
              updatedAt: "2026-12-19T00:00:00Z",
              labels: [],
              body: "",
              statusCheckRollup: failing ? [{ name: "ci", conclusion: "FAILURE" }] : [],
            }]),
          };
        }
        if (args[0] === "issue" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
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
                    number: 7,
                    title: "Fix parser",
                    body: "",
                    url: "https://github.com/acme/demo/pull/7",
                    state: "OPEN",
                    isDraft: false,
                    baseRefName: "main",
                    headRefName: "fix/parser",
                    headRefOid: head,
                    mergeable: "MERGEABLE",
                    mergeStateStatus: mergeState,
                    reviewDecision: null,
                    reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
                    comments: { nodes: [], pageInfo: { hasPreviousPage: false } },
                    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: null } }] },
                  },
                },
              },
            }),
          };
        }
        if (args[0] === "api" || args[0] === "run" || (args[0] === "pr" && args.includes("merged"))) {
          return { exitCode: 0, stderr: "", stdout: "[]" };
        }
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    const inspects = () => store.listWorkItems({ track: "github", limit: 20 }).filter((item) => item.kind === "pr_inspect");
    try {
      const t0 = 4_000_000;
      expect((await runGitHubScan(cfg, store, gh, t0, true)).enqueued).toBe(1);
      const fix = store.listWorkItems({ track: "github", limit: 10 }).find((item) => item.kind === "pr_fix");
      if (!fix) throw new Error("missing pr_fix");
      store.finishWorkItem(fix.id, "completed", { summary: "fixed" }, t0 + 1);
      failing = false;
      expect((await runGitHubScan(cfg, store, gh, t0 + 3_600_000, true)).enqueued).toBe(1);
      expect(inspects()).toHaveLength(1);
      store.finishWorkItem(inspects()[0]!.id, "completed", { summary: "blocked state inspected" }, t0 + 3_600_000 + 1);
      mergeState = "CLEAN";
      expect((await runGitHubScan(cfg, store, gh, t0 + 2 * 3_600_000, true)).enqueued).toBe(1);
      expect(inspects()).toHaveLength(2);
      expect((await runGitHubScan(cfg, store, gh, t0 + 3 * 3_600_000, true)).enqueued).toBe(0);
      expect(inspects()).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  test("keeps a proven merge when newer unrelated merge audits exceed the global page", () => {
    const { store } = openFixture();
    try {
      const target = store.enqueueWorkItem({
        dedupeKey: "acme/demo:pr#7",
        track: "github",
        kind: "pr_fix",
        source: "github",
        repo: "acme/demo",
        targetRef: "pr#7",
        title: "acme/demo pr#7",
        description: "merged",
        priority: 50,
      }, 1);
      store.finishWorkItem(target.item.id, "completed", { summary: "merged" }, 2);
      store.audit("pr.auto_merged", target.item.id, { repo: "acme/demo", prNumber: 7 }, 3);
      for (let i = 0; i < 501; i++) {
        store.audit("pr.auto_merged", `other-${i}`, { repo: "acme/noise", prNumber: 1000 + i }, 100 + i);
      }
      const view = buildGithubStatus(store);
      expect(view.dispositions.find((row) => row.repo === "acme/demo" && row.targetRef === "pr#7")?.disposition).toBe("proven_merge");
    } finally {
      store.close();
    }
  });

});
