import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GhAdapter, type GhPrSummary, type PrMergeReadiness } from "../src/adapters/gh.ts";
import type { HcAdapter } from "../src/adapters/hc.ts";
import type { HideAdapter } from "../src/adapters/hide.ts";
import type { SlackReadAdapter } from "../src/adapters/slack.ts";
import type { SystemdHealthAdapter } from "../src/adapters/systemd.ts";
import { loadConfig } from "../src/config.ts";
import { AutoloopOrchestrator } from "../src/orchestrator.ts";
import { AutoloopStore } from "../src/store.ts";
import {
  HELD_PREFIX,
  detectPrHoldReason,
  evaluatePrAutoMergeEligibility,
  prFixStartHold,
  runGitHubScan,
} from "../src/tracks/github.ts";
import type { AutoloopConfig } from "../src/types.ts";

const MARKER = "통합관리 세션 담당";
const REPO = "whelp99-code/demo";

function sha(n: number): string {
  return `head${n}`.padEnd(40, "a");
}

function pr(number: number, overrides: Partial<GhPrSummary> = {}): GhPrSummary {
  return {
    number,
    title: `Change ${number}`,
    url: `https://github.com/${REPO}/pull/${number}`,
    isDraft: false,
    headRefName: `branch-${number}`,
    headRefOid: sha(number),
    baseRefName: "main",
    mergeable: "MERGEABLE",
    reviewDecision: "",
    updatedAt: "2026-12-13T00:00:00Z",
    statusCheckRollup: [],
    labels: [],
    body: "",
    ...overrides,
  };
}

function codexClear(head: string): string {
  return `<!-- codex-review-state:v1 ${JSON.stringify({
    code_review: { status: "completed", has_unresolved_findings: false, commit_sha: head },
    security_review: { status: "completed", has_unresolved_findings: false, commit_sha: head },
  })} -->`;
}

function graphql(
  item: GhPrSummary,
  opts: { body?: string; failing?: boolean; omitBody?: boolean; labels?: string[] },
): string {
  const head = item.headRefOid;
  const check = opts.failing
    ? { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "FAILURE" }
    : { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" };
  return JSON.stringify({
    data: {
      repository: {
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: false,
        pullRequest: {
          number: item.number,
          title: item.title,
          body: opts.omitBody ? "" : (opts.body ?? item.body ?? ""),
          url: item.url,
          state: "OPEN",
          isDraft: item.isDraft,
          baseRefName: item.baseRefName,
          headRefName: item.headRefName,
          headRefOid: head,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewDecision: "APPROVED",
          labels: {
            pageInfo: { hasNextPage: false },
            nodes: (opts.labels ?? []).map((name) => ({ name })),
          },
          reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
          comments: {
            pageInfo: { hasPreviousPage: false },
            nodes: [{ body: codexClear(head) }],
          },
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: { pageInfo: { hasNextPage: false }, nodes: [check] },
                  },
                },
              },
            ],
          },
        },
      },
    },
  });
}

class FakeGh extends GhAdapter {
  readonly writes: string[] = [];
  throwOn = new Set<number>();
  down = new Set<number>();
  omitBody = new Set<number>();
  byNumber = new Map<number, GhPrSummary>();

  async inspectPrMergeReadiness(repo: string, prNumber: number): Promise<PrMergeReadiness> {
    if (this.throwOn.has(prNumber)) throw new Error("down");
    return super.inspectPrMergeReadiness(repo, prNumber);
  }
}

function fakeExec(gh: FakeGh) {
  return async (args: string[]) => {
    const joined = args.join(" ");
    if (/\b(pr ready|pr merge|pr comment|pr review|pr edit|pr close|api .*pulls\/.*\/merge)\b/.test(joined)) {
      gh.writes.push(joined);
      return { exitCode: 1, stdout: "", stderr: "write forbidden in test" };
    }
    if (args[0] === "pr" && args[1] === "list") {
      return { exitCode: 0, stdout: JSON.stringify([...gh.byNumber.values()]), stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "list") return { exitCode: 0, stdout: "[]", stderr: "" };
    if (args[0] === "run") return { exitCode: 0, stdout: "[]", stderr: "" };
    if (args[0] === "api" && args[1]?.includes("/statuses")) return { exitCode: 0, stdout: "[]", stderr: "" };
    if (args[0] === "api" && args[1] === "graphql") {
      const prArg = args.find((arg) => arg.startsWith("pr="));
      const number = Number(prArg?.slice(3));
      const item = gh.byNumber.get(number);
      if (!item || gh.down.has(number)) return { exitCode: 1, stdout: "", stderr: "down" };
      const body = typeof item.body === "string" ? item.body : "";
      return {
        exitCode: 0,
        stderr: "",
        stdout: graphql(item, {
          body,
          omitBody: gh.omitBody.has(number),
          failing: (item.statusCheckRollup ?? []).some((c) => String(c.conclusion).toUpperCase() === "FAILURE"),
          labels: (item.labels ?? []).map((l) => l.name),
        }),
      };
    }
    return { exitCode: 1, stdout: "", stderr: `not stubbed: ${joined}` };
  };
}

function failingRollup(): GhPrSummary["statusCheckRollup"] {
  return [{ name: "ci", conclusion: "FAILURE" }];
}

describe("integration-session owner hold", () => {
  test("scan and pre-execution recheck keep marked PRs read-only and unmarked gates unchanged", async () => {
    const root = mkdtempSync(join(tmpdir(), "al-iso-"));
    const repoDir = join(root, "repo");
    const stateDir = join(root, "state");
    const dbPath = join(root, "bridge.sqlite");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const init = Bun.spawn(["git", "init", "-q"], { cwd: repoDir, stdout: "pipe", stderr: "pipe" });
    expect(await init.exited).toBe(0);

    const markedFail = pr(101, { body: `owner: ${MARKER}`, statusCheckRollup: failingRollup() });
    const unmarkedFail = pr(102, { body: "ordinary fix", statusCheckRollup: failingRollup() });
    const clean = pr(103, { body: "ordinary ready" });
    const draftReady = pr(104, { isDraft: true, title: "Safe draft", body: "no hold" });
    const draftMarked = pr(105, { isDraft: true, title: "Owned draft", body: MARKER });
    const draftInspectDown = pr(106, { isDraft: true, title: "Draft inspect down", body: "no hold" });
    const deferred = pr(107, {
      title: "Later",
      body: "no marker",
      labels: [{ name: "hold" }],
      statusCheckRollup: failingRollup(),
    });
    const ownerBoundary = pr(108, {
      title: "Needs a decision",
      body: "no marker",
      labels: [{ name: "needs-owner" }],
      statusCheckRollup: failingRollup(),
    });
    const inspectDownFail = pr(109, { body: "control inspect down", statusCheckRollup: failingRollup() });
    const markedClean = pr(110, { body: MARKER });

    const cfg = loadConfig();
    cfg.dbPath = dbPath;
    cfg.stateDir = stateDir;
    cfg.workspaceRoot = root;
    cfg.github.enabled = true;
    cfg.github.promoteSafeDrafts = true;
    cfg.github.autoImplementIssues = false;
    cfg.github.maxNewTasksPerScan = 20;
    cfg.github.hideMissionForPrFix = false;
    cfg.maxConcurrentExecutions = 1;
    cfg.agentBackend.dryDispatch = false;
    cfg.github.repos = [{ repo: REPO, localPath: repoDir, testCommand: "bun test", defaultBranch: "main" }];

    const store = new AutoloopStore(dbPath);
    let bound: FakeGh;
    const gh: FakeGh = new FakeGh(cfg, {
      exec: async (args): Promise<{ exitCode: number; stdout: string; stderr: string }> => fakeExec(bound)(args),
    });
    bound = gh;
    for (const item of [markedFail, inspectDownFail, unmarkedFail, clean, draftReady, draftMarked, draftInspectDown, deferred, ownerBoundary, markedClean]) {
      gh.byNumber.set(item.number, item);
    }
    gh.omitBody.add(101);
    gh.down.add(106);
    gh.down.add(109);

    const hideCalls: string[] = [];
    const hcCalls: string[] = [];
    const hide = {
      pickRegisteredCwd: () => {
        hideCalls.push("pick");
        return repoDir;
      },
      hasOpenMissionForProject: () => {
        hideCalls.push("mission");
        return { open: false, missionIds: [] };
      },
      listLiveAgentNames: async () => {
        hideCalls.push("list");
        return { names: new Set<string>() };
      },
      spawnAgent: async () => {
        hideCalls.push("spawn");
        return { ok: true, agentId: "should-not-start" };
      },
    } as unknown as HideAdapter;
    const hc = {
      runBg: async (req: { taskArgs?: string[] }) => {
        hcCalls.push((req.taskArgs ?? []).join(" "));
        return { ok: true, stdout: "stub", stderr: "", address: "stub-hc" };
      },
    } as unknown as HcAdapter;

    try {
      await runGitHubScan(cfg, store, gh, 1_700_000_000_000, true);
      const items = store.listWorkItems({ track: "github", limit: 50 });
      const kinds = (n: number) => items.filter((item) => item.targetRef === `pr#${n}`).map((item) => item.kind);

      expect(kinds(101)).toEqual(["pr_inspect"]);
      expect(items.find((item) => item.targetRef === "pr#101")?.payload.preferHide).toBe(false);
      expect(kinds(102)).toEqual(["pr_fix"]);
      expect(items.find((item) => item.targetRef === "pr#102")?.payload.preferHide).toBe(true);
      expect(kinds(103)).toEqual(["pr_inspect"]);
      expect(kinds(104)).toEqual(["pr_promote"]);
      expect(kinds(105)).toEqual([]);
      expect(kinds(106)).toEqual([]);
      expect(kinds(107)).toEqual([]);
      expect(kinds(108)).toEqual(["owner_decision"]);
      expect(items.find((item) => item.targetRef === "pr#108")?.state).toBe("blocked");
      expect(kinds(109)).toEqual(["pr_fix"]);
      expect(kinds(110)).toEqual(["pr_inspect"]);
      expect(gh.writes).toEqual([]);

      const markedReadiness = await gh.inspectPrMergeReadiness(REPO, 110);
      expect(detectPrHoldReason(markedReadiness)).toBe("blocked_integration_session_owner");
      expect(prFixStartHold(markedReadiness)).toBe("blocked_integration_session_owner");
      expect(prFixStartHold({ ok: false, error: "down" } as PrMergeReadiness)).toBe("pr_inspect_failed:down");
      expect(
        evaluatePrAutoMergeEligibility(markedReadiness, { expectedHeadSha: sha(110), hasLocalTestCommand: false }).reason,
      ).toBe("blocked_integration_session_owner");

      const cleanReadiness = await gh.inspectPrMergeReadiness(REPO, 103);
      expect(detectPrHoldReason(cleanReadiness)).toBeNull();
      expect(
        evaluatePrAutoMergeEligibility(cleanReadiness, { expectedHeadSha: sha(103), hasLocalTestCommand: false }),
      ).toMatchObject({ eligible: true, reason: "verified_clean" });

      const failingReadiness = await gh.inspectPrMergeReadiness(REPO, 102);
      expect(detectPrHoldReason(failingReadiness)).toBeNull();
      expect(
        evaluatePrAutoMergeEligibility(failingReadiness, { expectedHeadSha: sha(102), hasLocalTestCommand: false }).reason,
      ).toBe("failing_checks:ci=FAILURE");

      expect(
        detectPrHoldReason({
          title: "Later",
          body: MARKER,
          baseRefName: "main",
          commentsText: [],
          labels: ["hold"],
        }),
      ).toBe("blocked_deferred_label");
      expect(
        detectPrHoldReason({
          title: "Needs a decision",
          body: MARKER,
          baseRefName: "main",
          commentsText: [],
          labels: ["needs-owner"],
        }),
      ).toBe("blocked_owner_boundary_owner_label");

      const queuedBeforeMarker = store.enqueueWorkItem(
        {
          dedupeKey: "queued-pr-fix-101",
          track: "github",
          kind: "pr_fix",
          source: "github",
          repo: REPO,
          targetRef: "pr#101",
          headSha: sha(101),
          title: "[PR Fix] queued before the marker",
          description: "the scan sees the marker only in the listed body",
          payload: { prNumber: 101, preferHide: true, localPath: repoDir },
          priority: 90,
        },
        1_700_000_000_040,
      ).item;
      await runGitHubScan(cfg, store, gh, 1_700_000_000_050, true);
      expect(store.getWorkItem(queuedBeforeMarker.id)?.state).toBe("blocked");
      expect(store.getWorkItem(items.find((item) => item.targetRef === "pr#102")!.id)?.state).toBe("queued");

      const heldInspect = items.find((item) => item.targetRef === "pr#110")!;
      store.finishWorkItem(heldInspect.id, "completed", { summary: "Auto-merge held (blocked_integration_session_owner)" }, 1_700_000_000_055);
      gh.byNumber.set(110, { ...markedClean, body: "" });
      await runGitHubScan(cfg, store, gh, 1_700_000_000_060, true);
      const released = store.listWorkItems({ track: "github", limit: 50 }).filter((item) => item.targetRef === "pr#110" && item.state === "queued");
      expect(released.map((item) => item.kind)).toEqual(["pr_inspect"]);
      store.finishWorkItem(released[0]!.id, "completed", { summary: "inspected" }, 1_700_000_000_061);

      gh.omitBody.delete(101);
      const stale = store.enqueueWorkItem(
        {
          dedupeKey: "stale-pr-fix-101",
          track: "github",
          kind: "pr_fix",
          source: "github",
          repo: REPO,
          targetRef: "pr#101",
          headSha: sha(101),
          title: "[PR Fix] stale marked",
          description: "queued before the marker was rechecked",
          payload: { prNumber: 101, preferHide: true, localPath: repoDir },
          priority: 90,
        },
        1_700_000_000_100,
      ).item;

      const orch = new AutoloopOrchestrator({
        config: cfg,
        store,
        hc,
        hide,
        gh,
        slack: {} as SlackReadAdapter,
        health: {} as SystemdHealthAdapter,
      });
      const dispatched = await orch.dispatchQueuedItems(false, 1_700_000_000_200);
      expect(dispatched.dispatched).toBe(1);
      expect(store.getWorkItem(stale.id)?.state).toBe("blocked");
      expect(store.getWorkItem(stale.id)?.resultSummary).toContain("blocked_integration_session_owner");
      // The scan already queued a read-only inspection of this head, so the recheck adds no second one.
      const activeInspects = store
        .listWorkItems({ track: "github", limit: 50 })
        .filter((item) => item.kind === "pr_inspect" && item.targetRef === "pr#101" && ["queued", "leased", "running"].includes(item.state));
      expect(activeInspects).toHaveLength(1);
      const recheckInspect = activeInspects[0];
      expect(recheckInspect?.payload.preferHide).toBe(false);
      expect(store.listAudits({ eventType: "pr.fix_refused", limit: 10 }).some((row) => row.refId === stale.id)).toBe(true);

      const downItem = items.find((item) => item.targetRef === "pr#109" && item.kind === "pr_fix");
      expect(store.getWorkItem(downItem!.id)?.state).toBe("failed");
      expect(store.getWorkItem(downItem!.id)?.resultSummary).toContain("pr_inspect_failed:");
      expect(
        store.listWorkItems({ track: "github", limit: 50 }).filter((item) => item.targetRef === "pr#109").map((item) => item.kind),
      ).toEqual(["pr_fix"]);

      const allowed = items.find((item) => item.targetRef === "pr#102" && item.kind === "pr_fix");
      expect(store.getWorkItem(allowed!.id)?.state).toBe("running");
      expect(hcCalls).toEqual([expect.stringContaining(allowed!.id)]);
      expect(hideCalls).toEqual([]);
      expect(gh.writes).toEqual([]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a thrown recheck before pr_fix does not start Hide or HC", async () => {
    const root = mkdtempSync(join(tmpdir(), "al-iso-throw-"));
    const dbPath = join(root, "bridge.sqlite");
    const cfg = loadConfig();
    cfg.dbPath = dbPath;
    cfg.stateDir = root;
    cfg.maxConcurrentExecutions = 1;
    cfg.agentBackend.dryDispatch = false;
    cfg.github.repos = [{ repo: REPO, localPath: "", testCommand: "", defaultBranch: "main" }];
    const store = new AutoloopStore(dbPath);
    const gh = new FakeGh(cfg, { exec: async () => ({ exitCode: 1, stdout: "", stderr: "down" }) });
    gh.throwOn.add(201);
    gh.byNumber.set(201, pr(201));
    const hideCalls: string[] = [];
    const hcCalls: string[] = [];
    const hide = {
      spawnAgent: async () => {
        hideCalls.push("spawn");
        return { ok: true };
      },
      pickRegisteredCwd: () => {
        hideCalls.push("pick");
        return root;
      },
    } as unknown as HideAdapter;
    const hc = {
      runBg: async () => {
        hcCalls.push("runBg");
        return { ok: true, stdout: "", stderr: "" };
      },
    } as unknown as HcAdapter;
    try {
      const item = store.enqueueWorkItem(
        {
          dedupeKey: "throw-pr-fix",
          track: "github",
          kind: "pr_fix",
          source: "github",
          repo: REPO,
          targetRef: "pr#201",
          headSha: sha(201),
          title: "[PR Fix] throw",
          description: "recheck throws",
          payload: { prNumber: 201, preferHide: true },
          priority: 90,
        },
        10,
      ).item;
      const orch = new AutoloopOrchestrator({
        config: cfg as AutoloopConfig,
        store,
        hc,
        hide,
        gh,
        slack: {} as SlackReadAdapter,
        health: {} as SystemdHealthAdapter,
      });
      const result = await orch.dispatchQueuedItems(true, 20);
      expect(result.dispatched).toBe(0);
      expect(store.getWorkItem(item.id)?.state).toBe("failed");
      expect(store.getWorkItem(item.id)?.resultSummary).toContain("pr_inspect_failed:down");
      expect(hideCalls).toEqual([]);
      expect(hcCalls).toEqual([]);
      expect(store.listWorkItems({ track: "github" }).map((row) => row.kind)).toEqual(["pr_fix"]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  const merged = { exitCode: 0, stderr: "", stdout: JSON.stringify([{ number: 40, url: "https://github.com/acme/demo/pull/40", state: "MERGED" }]) };
  const none = { exitCode: 0, stderr: "", stdout: "[]" };
  test.each([
    ["needs an owner", "Needs implementation", ["needs-owner"], none, "blocked", "owner_boundary"],
    ["is approved but still blocked", "Needs implementation", ["owner-approved", "status:blocked"], none, "blocked", HELD_PREFIX],
    ["names a PR in its title", "Follow up PR #9", [], none, "blocked", HELD_PREFIX],
    ["already has a merged PR", "Needs implementation", [], merged, "blocked", "already_merged"],
    ["has an unreadable merge state", "Needs implementation", [], { exitCode: 1, stderr: "down", stdout: "" }, "failed", "lookup_failed"],
  ] as const)("a queued issue implement is refused at dispatch when the live issue %s", async (_case, title, labels, mergedPrs, state, reason) => {
    const root = mkdtempSync(join(tmpdir(), "al-iso-issue-owner-"));
    const dbPath = join(root, "bridge.sqlite");
    const cfg = loadConfig();
    cfg.dbPath = dbPath;
    cfg.stateDir = root;
    cfg.maxConcurrentExecutions = 1;
    cfg.agentBackend.dryDispatch = false;
    cfg.agentBackend.hidePreferredWhenConnected = true;
    cfg.github.repos = [{ repo: REPO, localPath: root, testCommand: "", defaultBranch: "main" }];
    const store = new AutoloopStore(dbPath);
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "issue" && args[1] === "view") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              number: 31,
              title,
              state: "OPEN",
              url: "https://github.com/acme/demo/issues/31",
              labels: labels.map((name) => ({ name })),
            }),
          };
        }
        if (args[0] === "pr" && args[1] === "list" && args.includes("autoloop/issue-31")) return mergedPrs;
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    const hideCalls: string[] = [];
    const hide = {
      spawnAgent: async () => {
        hideCalls.push("spawn");
        return { ok: true, agentId: "h1" };
      },
      pickRegisteredCwd: () => {
        hideCalls.push("pick");
        return root;
      },
    } as unknown as HideAdapter;
    const hc = { runBg: async () => ({ ok: true, stdout: "", stderr: "" }) } as unknown as HcAdapter;
    try {
      const item = store.enqueueWorkItem({
        dedupeKey: `gh:issue_impl:${REPO}#31`,
        track: "github",
        kind: "issue_implement",
        source: "github",
        repo: REPO,
        targetRef: "issue#31",
        title: "[Issue Implement] #31",
        description: "queued before the label",
        payload: { issueNumber: 31, preferHide: true, hideMode: "mission_conductor" },
        priority: 65,
      }, 10).item;
      const orch = new AutoloopOrchestrator({
        config: cfg as AutoloopConfig,
        store,
        hc,
        hide,
        gh,
        slack: {} as SlackReadAdapter,
        health: {} as SystemdHealthAdapter,
      });
      const result = await orch.dispatchQueuedItems(true, 20);
      expect(result.dispatched).toBe(0);
      expect(store.getWorkItem(item.id)?.state).toBe(state);
      expect(store.getWorkItem(item.id)?.resultSummary).toContain(reason);
      expect(hideCalls).toEqual([]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a thrown issue lookup before issue_implement does not start Hide or HC", async () => {
    const root = mkdtempSync(join(tmpdir(), "al-iso-issue-throw-"));
    const dbPath = join(root, "bridge.sqlite");
    const cfg = loadConfig();
    cfg.dbPath = dbPath;
    cfg.stateDir = root;
    cfg.maxConcurrentExecutions = 1;
    cfg.agentBackend.dryDispatch = false;
    cfg.github.repos = [{ repo: REPO, localPath: root, testCommand: "", defaultBranch: "main" }];
    const store = new AutoloopStore(dbPath);
    const gh = new GhAdapter(cfg, {
      async exec() {
        throw new Error("issue view down");
      },
    });
    const hideCalls: string[] = [];
    const hcCalls: string[] = [];
    const hide = {
      spawnAgent: async () => {
        hideCalls.push("spawn");
        return { ok: true };
      },
    } as unknown as HideAdapter;
    const hc = {
      runBg: async () => {
        hcCalls.push("runBg");
        return { ok: true, stdout: "", stderr: "" };
      },
    } as unknown as HcAdapter;
    try {
      const item = store.enqueueWorkItem({
        dedupeKey: "gh:issue_impl:acme/demo#44",
        track: "github",
        kind: "issue_implement",
        source: "github",
        repo: REPO,
        targetRef: "issue#44",
        title: "[Issue Implement] #44",
        description: "lookup throws",
        payload: { issueNumber: 44, preferHide: true },
        priority: 65,
      }, 10).item;
      const orch = new AutoloopOrchestrator({
        config: cfg as AutoloopConfig,
        store,
        hc,
        hide,
        gh,
        slack: {} as SlackReadAdapter,
        health: {} as SystemdHealthAdapter,
      });
      expect((await orch.dispatchQueuedItems(true, 20)).dispatched).toBe(0);
      expect((await orch.dispatchQueuedItems(true, 21)).dispatched).toBe(0);
      const stopped = store.getWorkItem(item.id);
      expect(stopped?.state).toBe("failed");
      expect(hideCalls).toEqual([]);
      expect(hcCalls).toEqual([]);
      expect(store.listWorkItems({ track: "github", limit: 10 })).toHaveLength(1);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("owner approval can implement again after a queued implement was stopped", async () => {
    const root = mkdtempSync(join(tmpdir(), "al-iso-issue-approved-"));
    const repoDir = join(root, "repo");
    const dbPath = join(root, "bridge.sqlite");
    mkdirSync(repoDir, { recursive: true });
    const init = Bun.spawn(["git", "init", "-q"], { cwd: repoDir, stdout: "pipe", stderr: "pipe" });
    expect(await init.exited).toBe(0);
    const cfg = loadConfig();
    cfg.dbPath = dbPath;
    cfg.stateDir = root;
    cfg.maxConcurrentExecutions = 1;
    cfg.agentBackend.dryDispatch = false;
    cfg.agentBackend.hidePreferredWhenConnected = true;
    cfg.github.autoImplementIssues = true;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: REPO, localPath: repoDir, testCommand: "bun test", defaultBranch: "main" }];
    const store = new AutoloopStore(dbPath);
    const stopped = store.enqueueWorkItem({
      dedupeKey: `gh:issue_impl:${REPO}#31`,
      track: "github",
      kind: "issue_implement",
      source: "github",
      repo: REPO,
      targetRef: "issue#31",
      title: "[Issue Implement] #31",
      description: "stopped for owner",
      payload: { issueNumber: 31, preferHide: true, hideMode: "mission_conductor" },
      priority: 65,
    }, 10).item;
    store.finishWorkItem(stopped.id, "blocked", { summary: "stopped for owner boundary" }, 11);
    let approved = false;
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
              labels: approved ? [{ name: "owner-approved" }] : [{ name: "needs-owner" }],
            }]),
          };
        }
        if (args[0] === "issue" && args[1] === "view") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              number: 31,
              title: "Needs implementation",
              state: "OPEN",
              url: "https://github.com/acme/demo/issues/31",
              labels: [{ name: "owner-approved" }],
            }),
          };
        }
        if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    const hideCalls: string[] = [];
    const hide = {
      pickRegisteredCwd: () => repoDir,
      hasOpenMissionForProject: () => ({ open: false, missionIds: [] }),
      listLiveAgentNames: async () => ({ names: new Set<string>() }),
      spawnAgent: async () => {
        hideCalls.push("spawn");
        return { ok: true, agentId: "h-approved" };
      },
    } as unknown as HideAdapter;
    const hc = { runBg: async () => ({ ok: true, stdout: "", stderr: "" }) } as unknown as HcAdapter;
    try {
      await runGitHubScan(cfg, store, gh, 30, true);
      approved = true;
      await runGitHubScan(cfg, store, gh, 40, true);
      const fresh = store.findByDedupeKey(`gh:issue_impl:${REPO}#31:approved`);
      expect(fresh?.kind).toBe("issue_implement");
      expect(fresh?.state).toBe("queued");
      expect(fresh?.id).not.toBe(stopped.id);
      const orch = new AutoloopOrchestrator({
        config: cfg as AutoloopConfig,
        store,
        hc,
        hide,
        gh,
        slack: {} as SlackReadAdapter,
        health: {} as SystemdHealthAdapter,
      });
      const result = await orch.dispatchQueuedItems(true, 50);
      expect(result.dispatched).toBe(1);
      expect(hideCalls).toEqual(["spawn"]);
      expect(store.getWorkItem(fresh!.id)?.state).toBe("running");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a temporary pr_fix inspect failure is retried after cooldown and refused until inspect succeeds", async () => {
    const root = mkdtempSync(join(tmpdir(), "al-iso-pr-retry-"));
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    const cfg = loadConfig();
    cfg.dbPath = join(root, "bridge.sqlite");
    cfg.stateDir = root;
    cfg.maxConcurrentExecutions = 1;
    cfg.agentBackend.dryDispatch = false;
    cfg.agentBackend.hidePreferredWhenConnected = true;
    cfg.github.autoImplementIssues = false;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.hideMissionForPrFix = false;
    cfg.github.failedRetryCooldownHours = 6;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: REPO, localPath: repoDir, testCommand: "bun test", defaultBranch: "main" }];
    const store = new AutoloopStore(cfg.dbPath);
    const head = "abc123abc123abc123abc123abc123abc123abc1";
    let inspectUp = false;
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr" && args[1] === "list" && !args.includes("merged")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([{
              number: 7,
              title: "Fix parser",
              url: "https://github.com/whelp99-code/demo/pull/7",
              isDraft: false,
              headRefName: "fix/parser",
              headRefOid: head,
              baseRefName: "main",
              mergeable: "MERGEABLE",
              reviewDecision: "",
              updatedAt: "2026-12-19T00:00:00Z",
              labels: [],
              body: "",
              statusCheckRollup: [{ name: "ci", conclusion: "FAILURE" }],
            }]),
          };
        }
        if (args[0] === "issue" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: "[]" };
        if (args[0] === "api" && args[1] === "graphql") {
          if (!inspectUp) throw new Error("inspect down");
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
                    url: "https://github.com/whelp99-code/demo/pull/7",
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
    const hideCalls: string[] = [];
    const hide = {
      pickRegisteredCwd: () => {
        hideCalls.push("pick");
        return repoDir;
      },
      hasOpenMissionForProject: () => ({ open: false, missionIds: [] }),
      listLiveAgentNames: async () => ({ names: new Set<string>() }),
      spawnAgent: async () => {
        hideCalls.push("spawn");
        return { ok: true, agentId: "h-pr" };
      },
    } as unknown as HideAdapter;
    const hc = { runBg: async () => ({ ok: true, stdout: "", stderr: "" }) } as unknown as HcAdapter;
    const orch = () => new AutoloopOrchestrator({
      config: cfg as AutoloopConfig,
      store,
      hc,
      hide,
      gh,
      slack: {} as SlackReadAdapter,
      health: {} as SystemdHealthAdapter,
    });
    try {
      const t0 = 5_000_000;
      const first = store.enqueueWorkItem({
        dedupeKey: `gh:pr_fix:${REPO}#7:${head.slice(0, 12)}`,
        track: "github",
        kind: "pr_fix",
        source: "github",
        repo: REPO,
        targetRef: "pr#7",
        headSha: head,
        title: "[PR Fix] #7",
        description: "inspect will fail",
        payload: { prNumber: 7, preferHide: true },
        priority: 85,
      }, t0).item;
      expect((await orch().dispatchQueuedItems(true, t0 + 1)).dispatched).toBe(0);
      expect(store.getWorkItem(first.id)?.state).toBe("failed");
      expect(hideCalls).toEqual([]);
      expect((await orch().dispatchQueuedItems(true, t0 + 2)).dispatched).toBe(0);
      expect((await runGitHubScan(cfg, store, gh, t0 + 3_600_000, true)).enqueued).toBe(0);
      expect((await runGitHubScan(cfg, store, gh, t0 + 7 * 3_600_000, true)).enqueued).toBe(1);
      const retry = store.findByDedupeKey(`gh:pr_fix:${REPO}#7:${head.slice(0, 12)}:retry1`);
      expect(retry?.state).toBe("queued");
      expect((await orch().dispatchQueuedItems(true, t0 + 7 * 3_600_000 + 1)).dispatched).toBe(0);
      expect(store.getWorkItem(retry!.id)?.state).toBe("failed");
      expect(hideCalls).toEqual([]);
      inspectUp = true;
      store.finishWorkItem(retry!.id, "queued", { summary: "inspect recovered" }, t0 + 8 * 3_600_000);
      expect((await orch().dispatchQueuedItems(true, t0 + 8 * 3_600_000 + 1)).dispatched).toBe(1);
      expect(hideCalls).toContain("spawn");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an owner-approved issue implement is queued again after a failed lookup cooldown", async () => {
    const root = mkdtempSync(join(tmpdir(), "al-iso-issue-retry-"));
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    const cfg = loadConfig();
    cfg.dbPath = join(root, "bridge.sqlite");
    cfg.stateDir = root;
    cfg.github.autoImplementIssues = true;
    cfg.github.promoteSafeDrafts = false;
    cfg.github.failedRetryCooldownHours = 6;
    cfg.github.maxNewTasksPerScan = 10;
    cfg.github.repos = [{ repo: REPO, localPath: repoDir, testCommand: "bun test", defaultBranch: "main" }];
    const store = new AutoloopStore(cfg.dbPath);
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
              url: "https://github.com/whelp99-code/demo/issues/31",
              updatedAt: "2026-12-19T00:00:00Z",
              labels: [{ name: "owner-approved" }],
            }]),
          };
        }
        if (args[0] === "api" || args[0] === "run") return { exitCode: 0, stderr: "", stdout: "[]" };
        return { exitCode: 1, stderr: "unexpected", stdout: "" };
      },
    });
    try {
      const t0 = 9_000_000;
      const failed = store.enqueueWorkItem({
        dedupeKey: `gh:issue_impl:${REPO}#31:approved`,
        track: "github",
        kind: "issue_implement",
        source: "github",
        repo: REPO,
        targetRef: "issue#31",
        title: "[Issue Implement] #31",
        description: "lookup failed",
        payload: { issueNumber: 31, preferHide: true },
        priority: 65,
      }, t0).item;
      store.finishWorkItem(failed.id, "failed", { summary: "issue_implement refused: lookup_failed:down", nextRetryAt: t0 + 6 * 3_600_000 }, t0 + 1);
      expect((await runGitHubScan(cfg, store, gh, t0 + 3_600_000, true)).enqueued).toBe(0);
      expect((await runGitHubScan(cfg, store, gh, t0 + 7 * 3_600_000, true)).enqueued).toBe(1);
      expect(store.findByDedupeKey(`gh:issue_impl:${REPO}#31:approved:retry1`)?.state).toBe("queued");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an AI reviewer timeout is not stored as a code-fix block and is not a merge pass", async () => {
    const root = mkdtempSync(join(tmpdir(), "al-iso-ai-timeout-"));
    const cfg = loadConfig();
    cfg.dbPath = join(root, "bridge.sqlite");
    cfg.stateDir = root;
    cfg.github.autoMerge = true;
    cfg.agentBackend.dryDispatch = false;
    cfg.github.repos = [{ repo: REPO, localPath: "", testCommand: "", defaultBranch: "main" }];
    const store = new AutoloopStore(cfg.dbPath);
    const head = "abc123abc123abc123abc123abc123abc123abc1";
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
                    number: 7,
                    title: "Fix parser",
                    body: "",
                    url: "https://github.com/whelp99-code/demo/pull/7",
                    state: "OPEN",
                    isDraft: false,
                    baseRefName: "main",
                    headRefName: "fix/parser",
                    headRefOid: head,
                    mergeable: "MERGEABLE",
                    mergeStateStatus: "CLEAN",
                    reviewDecision: "APPROVED",
                    reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
                    comments: { nodes: [], pageInfo: { hasPreviousPage: false } },
                    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: null } }] },
                  },
                },
              },
            }),
          };
        }
        return { exitCode: 1, stderr: "no writes", stdout: "" };
      },
    });
    const item = store.enqueueWorkItem({
      dedupeKey: "ai-timeout-inspect",
      track: "github",
      kind: "pr_inspect",
      source: "github",
      repo: REPO,
      targetRef: "pr#7",
      headSha: head,
      title: "[PR Inspect] #7",
      description: "timeout",
      payload: { prNumber: 7 },
      priority: 55,
    }, 1).item;
    const receipt = join(root, "receipt.json");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(receipt, JSON.stringify({
      details: {
        aiReviewVerdict: "BLOCK",
        aiReviewReason: "AI reviewer timed out after 120000ms (exit 124)",
        localVerifyPassed: true,
      },
    }));
    const orch = new AutoloopOrchestrator({
      config: cfg as AutoloopConfig,
      store,
      hc: { runBg: async () => ({ ok: true, stdout: "", stderr: "" }) } as unknown as HcAdapter,
      hide: {} as HideAdapter,
      gh,
      slack: {} as SlackReadAdapter,
      health: {} as SystemdHealthAdapter,
    });
    try {
      const result = await (orch as unknown as {
        maybeAutoMergeVerifiedPr: (params: unknown) => Promise<{ action: string; outcome: string; summary: string }>;
      }).maybeAutoMergeVerifiedPr({
        run: { runId: "run_timeout", backend: "hc", status: "succeeded" },
        item,
        outcome: "completed",
        summary: "reviewed",
        excerpt: "AUTOLOOP_VERIFY: BLOCK - AI reviewer timed out after 120000ms (exit 124)",
        receiptJsonPath: receipt,
        now: 50,
      });
      expect(result.action).not.toBe("merged");
      expect(result.outcome).toBe("failed");
      expect(result.summary).toContain("ai_review_blocked");
      expect(store.getCursor(`gh:ai_block:${REPO}#7`)).toBeNull();
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
