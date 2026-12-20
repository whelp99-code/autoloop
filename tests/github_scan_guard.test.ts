import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { GhAdapter, type GhPrSummary } from "../src/adapters/gh.ts";
import { loadConfig } from "../src/config.ts";
import { AutoloopStore } from "../src/store.ts";
import { chunkPrDiff, detectPrHoldReason, evaluatePrAutoMergeEligibility, runGitHubScan } from "../src/tracks/github.ts";
import type { PrMergeReadiness } from "../src/adapters/gh.ts";

test("disabled Issues preserves decisions and is distinct from an empty list or permission error", async () => {
  const cfg = loadConfig();
  const repo = "acme/demo";
  cfg.github.repos = [{ repo, localPath: "", defaultBranch: "main", testCommand: "" }];
  const store = new AutoloopStore(":memory:");
  let response = {
    exitCode: 0,
    stdout: JSON.stringify([{ number: 12, title: "Deploy to production", labels: [{ name: "needs-owner" }], url: "https://github.com/acme/demo/issues/12", updatedAt: "2026-12-13T00:00:00Z" }]),
    stderr: "",
  };
  const gh = new GhAdapter(cfg, {
    async exec(args) {
      return args[0] === "issue" ? response : { exitCode: 0, stdout: "[]", stderr: "" };
    },
  });
  const scan = (now: number) => runGitHubScan(cfg, store, gh, now, true);
  const decision = () => store.listWorkItems({ track: "github" }).find(item => item.kind === "owner_decision");
  try {
    await scan(1000);
    expect(decision()?.state).toBe("blocked");
    expect(store.getCursor("github:last_scan")).toMatchObject({ prsRead: 0, issuesRead: 1 });
    response = { exitCode: 1, stdout: "", stderr: `the '${repo}' repository has disabled issues\n` };
    expect((await scan(2000)).errors).toEqual([]);
    expect(store.getCursor("github:last_scan")).toMatchObject({ issuesDisabled: [repo], issuesRead: 0 });
    expect(decision()?.state).toBe("blocked");
    response.stderr = "permission denied";
    expect((await scan(3000)).errors).toEqual(["acme/demo issues: permission denied"]);
    expect(decision()?.state).toBe("blocked");
    response = { exitCode: 0, stdout: "[]", stderr: "" };
    await scan(4000);
    expect(decision()?.state).toBe("cancelled");
    expect(decision()?.resultSummary).toBe("Issue is no longer open");
    expect(store.getCursor("github:last_scan")).toMatchObject({ issuesDisabled: [] });
  } finally {
    store.close();
  }
});

test("an implementation blocked for an owner decision is settled once its issue closes", async () => {
  const cfg = loadConfig();
  const repo = "acme/demo";
  cfg.github.repos = [{ repo, localPath: "", defaultBranch: "main", testCommand: "" }];
  const store = new AutoloopStore(":memory:");
  const gh = new GhAdapter(cfg, { async exec() { return { exitCode: 0, stdout: "[]", stderr: "" }; } });
  const blocked = store.enqueueWorkItem(
    { dedupeKey: "gh:issue:acme/demo#79", track: "github", kind: "issue_implement", source: "github", repo, targetRef: "issue#79", title: "Implement #79", description: "https://github.com/acme/demo/issues/79", initialState: "blocked" },
    1000,
  ).item;
  store.finishWorkItem(blocked.id, "blocked", { summary: "Hide Conductor blocked (owner decision: production deploy)" }, 1000);
  const item = () => store.listWorkItems({ track: "github" }).find((row) => row.id === blocked.id);
  try {
    await runGitHubScan(cfg, store, gh, 2000, true);
    expect(item()?.state).toBe("cancelled");
    expect(item()?.resultSummary).toBe("Issue is no longer open");
  } finally {
    store.close();
  }
});

function fileDiff(name: string, bytes: number): string {
  return `diff --git a/${name} b/${name}\n${"+".repeat(bytes)}\n`;
}

function pr(number: number, overrides: Partial<GhPrSummary> = {}): GhPrSummary {
  return {
    number,
    title: `Change ${number}`,
    url: `https://github.com/whelp99-code/demo/pull/${number}`,
    isDraft: false,
    headRefName: `branch-${number}`,
    headRefOid: `head${number}`.padEnd(40, "0"),
    baseRefName: "main",
    mergeable: "MERGEABLE",
    reviewDecision: "",
    updatedAt: "2026-12-13T00:00:00Z",
    statusCheckRollup: [],
    ...overrides,
  };
}

function readinessPayload(
  item: GhPrSummary,
  pullRequest: Record<string, unknown>,
  errors?: Array<{ message: string }>,
): string {
  return JSON.stringify({
    ...(errors ? { errors } : {}),
    data: {
      repository: {
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: false,
        pullRequest: {
          number: item.number,
          title: item.title,
          body: "",
          url: item.url,
          state: "OPEN",
          isDraft: false,
          baseRefName: item.baseRefName,
          headRefName: item.headRefName,
          headRefOid: item.headRefOid,
          mergeable: item.mergeable,
          mergeStateStatus: "CLEAN",
          reviewDecision: "",
          reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
          comments: { pageInfo: { hasPreviousPage: false }, nodes: [{ body: "note" }] },
          commits: {
            pageInfo: { hasPreviousPage: false },
            nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [] } } } }],
          },
          ...pullRequest,
        },
      },
    },
  });
}

class BranchLookupGh extends GhAdapter {
  readonly lookups: string[] = [];
  answers = new Map<string, boolean | null>();

  async hasOpenPrForBranch(repo: string, branch: string): Promise<boolean | null> {
    this.lookups.push(`${repo}:${branch}`);
    return this.answers.has(branch) ? this.answers.get(branch)! : false;
  }
}

describe("github scan guards", () => {
  test("chunkPrDiff skips only exact known lockfile names, including after a rename", () => {
    const kept = chunkPrDiff(
      fileDiff("src/clock.ts", 80) +
        fileDiff("src/block.ts", 80) +
        fileDiff("docs/lockdown.md", 80) +
        fileDiff("package-lock.json", 50_000) +
        fileDiff("bun.lock", 50_000) +
        fileDiff("vendor/yarn.lock", 50_000),
      13_000,
      6,
    );
    expect(kept.ok).toBe(true);
    if (kept.ok) {
      expect(kept.chunks.flatMap((chunk) => chunk.files)).toEqual(["src/clock.ts", "src/block.ts", "docs/lockdown.md"]);
    }

    const renamed =
      "diff --git a/package-lock.json b/src/app.ts\n" +
      "similarity index 90%\n" +
      "rename from package-lock.json\n" +
      "rename to src/app.ts\n" +
      "+export const app = 1;\n";
    const moved = chunkPrDiff(renamed + fileDiff("pnpm-lock.yaml", 50_000), 13_000, 6);
    expect(moved.ok).toBe(true);
    if (moved.ok) {
      expect(moved.chunks).toHaveLength(1);
      expect(moved.chunks[0].text).toContain("rename to src/app.ts");
      expect(moved.chunks[0].text).not.toContain("pnpm-lock.yaml");
    }
  });

  test("runGitHubScan does not enqueue pr_fix for drafts with failed CI or conflicts", async () => {
    const tmpRepo = mkdtempSync("/dev/shm/autoloop-scan-draft-");
    mkdirSync(join(tmpRepo, ".git"));
    const store = new AutoloopStore(":memory:");
    try {
      const cfg = loadConfig();
      cfg.github.promoteSafeDrafts = true;
      cfg.github.autoImplementIssues = false;
      cfg.github.maxNewTasksPerScan = 10;
      cfg.github.repos = [{ repo: "whelp99-code/demo", localPath: tmpRepo, testCommand: "bun test", defaultBranch: "main" }];
      const gh = new GhAdapter(cfg, {
        async exec(args) {
          if (args[0] === "pr" && args[1] === "list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify([
                pr(1, { isDraft: true, statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }] }),
                pr(2, { isDraft: true, mergeable: "CONFLICTING" }),
                pr(3, { isDraft: true, title: "Safe draft promotion" }),
                pr(4, { isDraft: false, statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }] }),
              ]),
            };
          }
          if (args[0] === "api" && args[1] === "graphql") {
            const number = Number(args.find((arg) => arg.startsWith("pr="))?.slice(3));
            if (number !== 3) return { exitCode: 1, stderr: "down", stdout: "" };
            return {
              exitCode: 0,
              stderr: "",
              stdout: readinessPayload(pr(3, { isDraft: true, title: "Safe draft promotion" }), { body: "no hold" }),
            };
          }
          if (args[0] === "issue" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
          if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
          return { exitCode: 1, stderr: "not stubbed", stdout: "" };
        },
      });

      await runGitHubScan(cfg, store, gh, 1_000_000, true);
      const items = store.listWorkItems({ track: "github", limit: 50 });
      const kinds = (ref: string) => items.filter((item) => item.targetRef === ref).map((item) => item.kind);
      expect(kinds("pr#1")).toEqual([]);
      expect(kinds("pr#2")).toEqual([]);
      expect(kinds("pr#3")).toEqual(["pr_promote"]);
      expect(kinds("pr#4")).toEqual(["pr_fix"]);
    } finally {
      store.close();
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  test("capped open PR lists use targeted branch lookup and fail closed", async () => {
    const tmpRepo = mkdtempSync("/dev/shm/autoloop-scan-cap-");
    mkdirSync(join(tmpRepo, ".git"));
    const store = new AutoloopStore(":memory:");
    try {
      const cfg = loadConfig();
      cfg.github.autoImplementIssues = true;
      cfg.github.promoteSafeDrafts = false;
      cfg.github.maxNewTasksPerScan = 20;
      cfg.github.repos = [{ repo: "whelp99-code/demo", localPath: tmpRepo, testCommand: "bun test", defaultBranch: "main" }];
      const open = Array.from({ length: 20 }, (_, index) =>
        pr(100 + index, { isDraft: true, headRefName: `other/pr-${index}` }),
      );
      const gh = new BranchLookupGh(cfg, {
        async exec(args) {
          if (args[0] === "pr" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: JSON.stringify(open) };
          if (args[0] === "issue" && args[1] === "list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify([
                { number: 3, title: "Unrelated parser fix", url: "https://github.com/whelp99-code/demo/issues/3", updatedAt: "2026-12-13T00:00:00Z", labels: [] },
                { number: 4, title: "Already has a PR", url: "https://github.com/whelp99-code/demo/issues/4", updatedAt: "2026-12-13T00:00:00Z", labels: [] },
                { number: 5, title: "Lookup failed", url: "https://github.com/whelp99-code/demo/issues/5", updatedAt: "2026-12-13T00:00:00Z", labels: [] },
                { number: 6, title: "Sync Notion page", url: "https://github.com/whelp99-code/demo/issues/6", updatedAt: "2026-12-13T00:00:00Z", labels: [] },
                { number: 7, title: "[DEFERRED] later", url: "https://github.com/whelp99-code/demo/issues/7", updatedAt: "2026-12-13T00:00:00Z", labels: [] },
              ]),
            };
          }
          if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
          return { exitCode: 1, stderr: "not stubbed", stdout: "" };
        },
      });
      gh.answers.set("autoloop/issue-3", false);
      gh.answers.set("autoloop/issue-4", true);
      gh.answers.set("autoloop/issue-5", null);

      const result = await runGitHubScan(cfg, store, gh, 2_000_000, true);
      const items = store.listWorkItems({ track: "github", limit: 50 });
      const byRef = (ref: string) => items.filter((item) => item.targetRef === ref);
      expect(byRef("issue#3").map((item) => item.kind)).toEqual(["issue_implement"]);
      expect(byRef("issue#4")).toEqual([]);
      expect(byRef("issue#5")).toEqual([]);
      expect(byRef("issue#6").map((item) => [item.kind, item.state])).toEqual([["owner_decision", "blocked"]]);
      expect(byRef("issue#7")).toEqual([]);
      expect(gh.lookups).toEqual([
        "whelp99-code/demo:autoloop/issue-3",
        "whelp99-code/demo:autoloop/issue-4",
        "whelp99-code/demo:autoloop/issue-5",
      ]);
      expect(result.errors.some((error) => error.includes("autoloop/issue-5"))).toBe(true);
      expect(items.some((item) => item.kind === "pr_fix")).toBe(false);
    } finally {
      store.close();
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  test("chunkPrDiff keeps a lockfile header with extra tokens or an unparseable header", () => {
    const extra = "diff --git a/package-lock.json b/package-lock.json extra\n+not a lockfile\n";
    const unparsed = "diff --git a/bun.lock\n+also reviewable\n";
    const suffix = "diff --git a/package-lock.json.extra b/package-lock.json.extra\n+suffix\n";
    const kept = chunkPrDiff(extra + unparsed + suffix + fileDiff("pnpm-lock.yaml", 40), 13_000, 6);
    expect(kept.ok).toBe(true);
    if (!kept.ok) return;
    const text = kept.chunks.map((chunk) => chunk.text).join("");
    expect(text).toContain("b/package-lock.json extra");
    expect(text).toContain("diff --git a/bun.lock\n");
    expect(text).toContain("package-lock.json.extra");
    expect(text).not.toContain("pnpm-lock.yaml");
    expect(kept.chunks.flatMap((chunk) => chunk.files)).toEqual([
      "package-lock.json",
      "bun.lock",
      "package-lock.json.extra",
    ]);
  });

  test("detectPrHoldReason blocks fresh hold and needs-owner labels, with hold beating owner-approved", () => {
    const base = { title: "Ship the parser", body: "", baseRefName: "main", commentsText: [] as string[] };
    expect(detectPrHoldReason({ ...base, labels: ["hold"] })).toBe("blocked_deferred_label");
    expect(detectPrHoldReason({ ...base, labels: ["needs-owner"] })).toBe("blocked_owner_boundary_owner_label");
    expect(detectPrHoldReason({ ...base, labels: ["owner-approved", "hold"] })).toBe("blocked_deferred_label");
    expect(detectPrHoldReason({ ...base, title: "WIP: approved slice", labels: ["owner-approved"] })).toBe("blocked_hold_title");
    expect(detectPrHoldReason({ ...base, title: "Draft: approved slice", labels: ["owner-approved"] })).toBe("blocked_hold_title");
    expect(detectPrHoldReason({ ...base, title: "[시험] approved slice", labels: ["owner-approved"] })).toBe("blocked_hold_title");
    expect(detectPrHoldReason({ ...base, title: "Notion update", labels: ["owner-approved"] })).toBeNull();
    expect(detectPrHoldReason({ ...base, title: "Draft: still held" })).toBe("blocked_hold_title");

    const decision = evaluatePrAutoMergeEligibility(
      {
        ok: true,
        number: 9,
        title: "Ship the parser",
        body: "",
        url: "https://github.com/whelp99-code/demo/pull/9",
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefName: "branch-9",
        headRefOid: "abc",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        unresolvedThreadCount: 0,
        totalChecks: 1,
        failingChecks: [],
        pendingChecks: [],
        codexHasUnresolvedFindings: false,
        codexReviewState: "absent",
        allowMergeCommit: false,
        allowSquashMerge: true,
        allowRebaseMerge: false,
        commentsText: [],
        labels: ["needs-owner"],
      } as PrMergeReadiness,
      { expectedHeadSha: "abc", hasLocalTestCommand: false, localVerifyPassed: true, aiReviewVerdict: "PASS" },
    );
    expect(decision.eligible).toBe(false);
    expect(decision.reason).toBe("blocked_owner_boundary_owner_label");
  });

  test("runGitHubScan does not enqueue pr_fix for hold titles or known readiness gaps", async () => {
    const tmpRepo = mkdtempSync("/dev/shm/autoloop-scan-hold-");
    mkdirSync(join(tmpRepo, ".git"));
    const store = new AutoloopStore(":memory:");
    try {
      const cfg = loadConfig();
      cfg.github.promoteSafeDrafts = true;
      cfg.github.autoImplementIssues = false;
      cfg.github.maxNewTasksPerScan = 10;
      cfg.github.repos = [{ repo: "whelp99-code/demo", localPath: tmpRepo, testCommand: "bun test", defaultBranch: "main" }];
      const gh = new GhAdapter(cfg, {
        async exec(args) {
          if (args[0] === "pr" && args[1] === "list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify([
                pr(1, {
                  title: "[WIP] do not fix",
                  statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }],
                }),
                pr(2, { statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }] }),
                pr(3, { statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }] }),
                pr(4, { statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }] }),
                pr(5, { statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }] }),
                pr(6, {
                  isDraft: true,
                  title: "WIP: approved slice",
                  labels: [{ name: "owner-approved" }],
                }),
                pr(7, {
                  isDraft: true,
                  title: "Notion update",
                  labels: [{ name: "owner-approved" }],
                }),
              ]),
            };
          }
          if (args[0] === "api" && args[1] === "graphql") {
            const prFlag = args.find((arg) => arg.startsWith("pr="));
            const number = Number(prFlag?.slice(3));
            const item = pr(number, { statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }] });
            if (number === 2) {
              return {
                exitCode: 0,
                stderr: "",
                stdout: readinessPayload(item, {
                  reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] },
                }),
              };
            }
            if (number === 3) {
              return {
                exitCode: 0,
                stderr: "",
                stdout: readinessPayload(item, { commits: undefined, mergeStateStatus: "CLEAN" }),
              };
            }
            if (number === 4) {
              return {
                exitCode: 0,
                stderr: "",
                stdout: readinessPayload(item, {}, [{ message: "field unavailable" }]),
              };
            }
            if (number === 7) {
              return {
                exitCode: 0,
                stderr: "",
                stdout: readinessPayload(
                  pr(7, { isDraft: true, title: "Notion update", labels: [{ name: "owner-approved" }] }),
                  { body: "no hold" },
                ),
              };
            }
            return { exitCode: 1, stderr: "connection reset", stdout: "" };
          }
          if (args[0] === "issue" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
          if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
          return { exitCode: 1, stderr: "not stubbed", stdout: "" };
        },
      });

      await runGitHubScan(cfg, store, gh, 3_000_000, true);
      const items = store.listWorkItems({ track: "github", limit: 50 });
      const kinds = (ref: string) => items.filter((item) => item.targetRef === ref).map((item) => item.kind);
      expect(kinds("pr#1")).not.toContain("pr_fix");
      expect(kinds("pr#2")).not.toContain("pr_fix");
      expect(kinds("pr#3")).not.toContain("pr_fix");
      expect(kinds("pr#4")).not.toContain("pr_fix");
      expect(kinds("pr#5")).toEqual(["pr_fix"]);
      expect(kinds("pr#6")).not.toContain("pr_promote");
      expect(kinds("pr#6")).not.toContain("pr_fix");
      expect(kinds("pr#7")).toEqual(["pr_promote"]);
    } finally {
      store.close();
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  test("runGitHubScan does not enqueue pr_fix for partial data, empty commits, or a changed PR", async () => {
    const tmpRepo = mkdtempSync("/dev/shm/autoloop-scan-gap-");
    mkdirSync(join(tmpRepo, ".git"));
    const store = new AutoloopStore(":memory:");
    try {
      const cfg = loadConfig();
      cfg.github.promoteSafeDrafts = false;
      cfg.github.autoImplementIssues = false;
      cfg.github.maxNewTasksPerScan = 20;
      cfg.github.repos = [{ repo: "whelp99-code/demo", localPath: tmpRepo, testCommand: "bun test", defaultBranch: "main" }];
      const failing = { statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" as const }] };
      const rows = [
        pr(1, failing),
        pr(2, failing),
        pr(3, failing),
        pr(4, failing),
        pr(5, failing),
        pr(6, failing),
        pr(7, failing),
      ];
      const gh = new GhAdapter(cfg, {
        async exec(args) {
          if (args[0] === "pr" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: JSON.stringify(rows) };
          if (args[0] === "api" && args[1] === "graphql") {
            const number = Number(args.find((arg) => arg.startsWith("pr="))?.slice(3));
            const item = rows.find((row) => row.number === number) ?? pr(number);
            if (number === 1) {
              return { exitCode: 0, stderr: "", stdout: readinessPayload(item, {}, [{ message: "some other field exploded" }]) };
            }
            if (number === 2) {
              return { exitCode: 1, stderr: "transport", stdout: readinessPayload(item, {}, [{ message: "returned with data" }]) };
            }
            if (number === 3) return { exitCode: 0, stderr: "", stdout: readinessPayload(item, { commits: { nodes: [] }, mergeStateStatus: "CLEAN" }) };
            if (number === 4) return { exitCode: 0, stderr: "", stdout: readinessPayload(item, { isDraft: true }) };
            if (number === 5) return { exitCode: 0, stderr: "", stdout: readinessPayload(item, { state: "CLOSED" }) };
            if (number === 6) return { exitCode: 0, stderr: "", stdout: readinessPayload(item, { headRefOid: "f".repeat(40) }) };
            if (number === 7) {
              const invalid = { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "UNRECOGNIZED" };
              const commit = { statusCheckRollup: { contexts: { nodes: [invalid] } } };
              return { exitCode: 0, stderr: "", stdout: readinessPayload(item, { commits: { nodes: [{ commit }] } }) };
            }
            return { exitCode: 1, stderr: "not stubbed", stdout: "" };
          }
          if (args[0] === "issue" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
          if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
          return { exitCode: 1, stderr: "not stubbed", stdout: "" };
        },
      });
      await runGitHubScan(cfg, store, gh, 4_000_000, true);
      const items = store.listWorkItems({ track: "github", limit: 50 });
      expect(items.some((item) => item.kind === "pr_fix")).toBe(false);

      const missing = new AutoloopStore(":memory:");
      try {
        const incomplete = new GhAdapter(cfg, {
          async exec(args) {
            if (args[0] === "pr" && args[1] === "list") {
              const row = pr(8, failing);
              const { isDraft: _draft, headRefName: _head, ...rest } = row;
              return { exitCode: 0, stderr: "", stdout: JSON.stringify([rest]) };
            }
            if (args[0] === "issue" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
            if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
            return { exitCode: 1, stderr: "not stubbed", stdout: "" };
          },
        });
        const result = await runGitHubScan(cfg, missing, incomplete, 5_000_000, true);
        expect(result.errors.length).toBeGreaterThan(0);
        expect(missing.listWorkItems({ track: "github", limit: 20 }).some((item) => item.kind === "pr_fix")).toBe(false);
      } finally {
        missing.close();
      }
    } finally {
      store.close();
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
