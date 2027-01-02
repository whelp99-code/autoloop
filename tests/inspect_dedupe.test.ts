import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GhAdapter } from "../src/adapters/gh.ts";
import { HcAdapter } from "../src/adapters/hc.ts";
import { HideAdapter } from "../src/adapters/hide.ts";
import { SlackReadAdapter } from "../src/adapters/slack.ts";
import { SystemdHealthAdapter } from "../src/adapters/systemd.ts";
import { loadConfig } from "../src/config.ts";
import { AutoloopOrchestrator } from "../src/orchestrator.ts";
import { AutoloopStore } from "../src/store.ts";
import { runGitHubScan } from "../src/tracks/github.ts";

const HEAD = "190435daf9aeb029ec33a9158d982a2e943c834e";
const FIXED = "ec5f0861c9112b34e6f8a9b0c1d2e3f405162738";
const LATER = "7d20be914f6a4c3b8e5d1f2a3b4c5d6e7f809102";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ACTIVE = ["queued", "leased", "running", "verifying"];

const dirs: string[] = [];
const stores: AutoloopStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One PR with fake GitHub, Hide and hc replies around the real scan, queue, dispatch, reconcile and merge code. */
function setup(options: { localCheckout?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "autoloop-inspect-"));
  dirs.push(root);
  const repoDir = join(root, "repo");
  const cfg = loadConfig();
  cfg.workspaceRoot = root;
  cfg.stateDir = join(root, "state");
  cfg.hide.stateDir = join(root, "hide-state");
  cfg.hide.toolHomeDir = join(root, "hide-home");
  for (const dir of [repoDir, cfg.stateDir, cfg.hide.stateDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(cfg.hide.stateDir, "core-state.json"), JSON.stringify({ workspace_registrations: [{ path: repoDir }] }));
  cfg.knowledge = { rawDir: join(root, "raw"), knowledgeDir: join(root, "knowledge"), reportsDir: join(root, "reports"), syncToHideMemory: false };
  cfg.agentBackend.hidePreferredWhenConnected = true;
  cfg.github.repos = [{ repo: "acme/demo", localPath: options.localCheckout === false ? "" : repoDir, testCommand: "", defaultBranch: "master" }];

  const pr = {
    head: HEAD,
    open: true,
    title: "Bound the wait",
    body: "Closes #6",
    readable: true,
    mergeState: "CLEAN",
    checks: "passed" as "none" | "pending" | "passed" | "failed",
    comments: [] as string[],
    labels: [] as string[],
  };
  const merges: string[] = [];
  const inspected: string[] = [];
  let hideDone = false;
  let review = { aiReviewVerdict: "PASS", aiReviewReason: "no defects" };
  const checkNodes = () => {
    if (pr.checks === "none") return [];
    const conclusion = { pending: null, passed: "SUCCESS", failed: "FAILURE" }[pr.checks];
    return [{ __typename: "CheckRun", name: "ci", status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion }];
  };

  const gh = new GhAdapter(cfg, {
    async exec(args) {
      const json = (value: unknown) => ({ exitCode: 0, stderr: "", stdout: JSON.stringify(value) });
      const call = args.slice(0, 2).join(" ");
      const labels = pr.labels.map((name) => ({ name }));
      const common = {
        number: 7, title: pr.title, body: pr.body, url: "https://example.invalid/pull/7", isDraft: false,
        baseRefName: "master", headRefName: "fix/wait", headRefOid: pr.head, mergeable: "MERGEABLE", reviewDecision: "",
      };
      if (call === "pr merge") {
        merges.push(args[args.indexOf("--match-head-commit") + 1]);
        pr.open = false;
        return json("merged");
      }
      if (call === "pr list") return json(pr.open ? [{ ...common, updatedAt: "2027-01-01T00:00:00Z", labels, statusCheckRollup: checkNodes() }] : []);
      if (call === "issue list" || call === "run list" || call.startsWith("api repos/")) return json([]);
      if (call !== "api graphql") throw new Error(`unexpected gh call: ${args.join(" ")}`);
      if (!pr.readable) return { exitCode: 1, stderr: "unavailable", stdout: "" };
      const pullRequest = {
        ...common, state: pr.open ? "OPEN" : "MERGED", mergeStateStatus: pr.mergeState,
        labels: { pageInfo: { hasNextPage: false }, nodes: labels },
        reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
        comments: { pageInfo: { hasPreviousPage: false }, nodes: pr.comments.map((body) => ({ body })) },
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: checkNodes() } } } }] },
      };
      return json({ data: { repository: { squashMergeAllowed: true, pullRequest } } });
    },
  });
  const hide = new HideAdapter(cfg, {
    async exec(args) {
      const reply = (value: unknown) => ({ exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value }) });
      if (args[0] === "agent" && args[1] === "spawn") return reply({ spawn: { child: "agent-1" } });
      if (args[0] === "agent" && args[1] === "show") {
        return reply({ id: "agent-1", state: hideDone ? { activity: "stopped", lifecycle: "ended" } : { activity: "working", lifecycle: "running" } });
      }
      if (args[0] === "agent" && args[1] === "read") return reply({ text: "AUTOLOOP_VERIFY: PASS - fixed" });
      return reply({ panes: [], agents: [] });
    },
  });
  const hc = new HcAdapter(cfg, {
    async exec(args) {
      if (args[0] === "run") {
        inspected.push(pr.head);
        const verdict = pr.checks === "pending" ? {} : review;
        writeFileSync(
          args[args.indexOf("--receipt-json") + 1],
          JSON.stringify({ outcome: "completed", summary: "Verified", details: { headSha: pr.head, localVerifyPassed: true, ...verdict } }),
        );
        return { exitCode: 0, stderr: "", stdout: `t${inspected.length} started` };
      }
      return { exitCode: 0, stderr: "", stdout: JSON.stringify(args[0] === "get" ? { state: "finished", exit_code: 0 } : { complete: true, text: "" }) };
    },
    async rpcHello() {
      return { ok: true, version: "0" };
    },
  });
  const store = new AutoloopStore(join(cfg.stateDir, "queue.sqlite"));
  stores.push(store);
  const orchestrator = new AutoloopOrchestrator({ config: cfg, store, hc, hide, gh, slack: new SlackReadAdapter(cfg), health: new SystemdHealthAdapter(hc) });
  const ofKind = (kind: string) => store.listWorkItems({ track: "github" }).filter((item) => item.kind === kind);

  return {
    pr,
    merges,
    inspected,
    ofKind,
    active: () => ofKind("pr_inspect").filter((item) => ACTIVE.includes(item.state)).map((item) => item.headSha),
    reviewer: (next: typeof review) => { review = next; },
    scan: (now: number) => runGitHubScan(cfg, store, gh, now, true),
    dispatch: (now: number) => orchestrator.dispatchQueuedItems(true, now),
    collect: (now: number) => orchestrator.reconcileActiveRuns(now, true),
    queueFix() {
      store.enqueueWorkItem({
        dedupeKey: "fix", track: "github", kind: "pr_fix", source: "github", repo: "acme/demo", targetRef: "pr#7", headSha: HEAD,
        title: "fix", description: "",
        payload: { prNumber: 7, headRefName: "fix/wait", baseRefName: "master", headRefOid: HEAD, testCommand: "", preferHide: true, hideMode: "mission_conductor" },
      }, 1_000);
    },
    /** Start a Hide fix on HEAD and let it push FIXED. GitHub has neither a merge state nor checks for the new commit yet. */
    async fixPushed() {
      this.queueFix();
      expect((await orchestrator.dispatchQueuedItems(true, 10_000)).dispatched).toBe(1);
      Object.assign(pr, { head: FIXED, mergeState: "UNKNOWN", checks: "none" });
    },
    async fixFinishes(now: number) {
      hideDone = true;
      await orchestrator.reconcileActiveRuns(now, true);
    },
    /** One daemon minute: scan, start what is queued, collect it. */
    async round(now: number) {
      await runGitHubScan(cfg, store, gh, now, true);
      await orchestrator.dispatchQueuedItems(true, now + 1_000);
      await orchestrator.reconcileActiveRuns(now + 30_000, true);
    },
  };
}

type Run = ReturnType<typeof setup>;
const orders: Array<[string, (run: Run) => Promise<void>]> = [
  ["the fix reports before the scan", async (run) => { await run.fixFinishes(4 * MINUTE); await run.scan(4 * MINUTE + 1); }],
  ["the scan sees the commit before the fix reports", async (run) => { await run.scan(4 * MINUTE); await run.fixFinishes(4 * MINUTE + 1); }],
];

describe("one active inspection per head", () => {
  describe.each(orders)("when %s", (_name, register) => {
    test.each([["GitHub has no merge state yet", true], ["GitHub cannot be read", false]])("%s", async (_reason, readable) => {
      const run = setup();
      await run.fixPushed();
      if (readable) await register(run);
      else {
        const scan = run.scan;
        run.scan = async (now) => {
          run.pr.readable = false;
          const result = await scan(now);
          run.pr.readable = true;
          return result;
        };
        await register(run);
      }
      expect(run.active()).toEqual([FIXED]);
    });

    test("waiting for CI runs it three times, and it is inspected and merged once when CI passes", async () => {
      const run = setup();
      await run.fixPushed();
      await register(run);
      Object.assign(run.pr, { mergeState: "UNSTABLE", checks: "pending" });
      for (let minute = 5; minute < 15; minute++) await run.round(minute * MINUTE);
      expect(run.inspected).toEqual([FIXED, FIXED, FIXED]);
      Object.assign(run.pr, { mergeState: "CLEAN", checks: "passed" });
      for (let minute = 15; minute < 20; minute++) await run.round(minute * MINUTE);
      expect(run.inspected).toHaveLength(4);
      expect(run.merges).toEqual([FIXED]);
    });

    test("a new commit still gets its own inspection", async () => {
      const run = setup();
      await run.fixPushed();
      await register(run);
      run.pr.head = LATER;
      await run.scan(5 * MINUTE);
      expect(run.active().sort()).toEqual([LATER, FIXED].sort());
      Object.assign(run.pr, { mergeState: "CLEAN", checks: "passed" });
      for (let minute = 6; minute < 9; minute++) await run.round(minute * MINUTE);
      expect(run.merges).toEqual([LATER]);
    });

    test("a hold stops the merge, and its release brings one more inspection that merges", async () => {
      const run = setup();
      await run.fixPushed();
      await register(run);
      Object.assign(run.pr, { mergeState: "CLEAN", checks: "passed", comments: ["병합 금지"] });
      await run.scan(5 * MINUTE);
      expect(run.active()).toEqual([FIXED]);
      for (let minute = 6; minute < 10; minute++) await run.round(minute * MINUTE);
      expect(run.merges).toEqual([]);
      run.pr.comments = [];
      const before = run.inspected.length;
      for (let minute = 10; minute < 14; minute++) await run.round(minute * MINUTE);
      expect(run.inspected.length - before).toBe(1);
      expect(run.merges).toEqual([FIXED]);
    });

    test("an independent block merges nothing and sends the PR back to fixing", async () => {
      const run = setup();
      await run.fixPushed();
      await register(run);
      Object.assign(run.pr, { mergeState: "CLEAN", checks: "passed" });
      run.reviewer({ aiReviewVerdict: "BLOCK", aiReviewReason: "the wait is unbounded" });
      await run.dispatch(5 * MINUTE);
      await run.collect(6 * MINUTE);
      await run.scan(7 * MINUTE);
      expect(run.inspected).toEqual([FIXED]);
      expect(run.merges).toEqual([]);
      expect(run.ofKind("pr_fix").map((item) => [item.headSha, item.state])).toContainEqual([FIXED, "queued"]);
    });

    test("an owner-only PR is not merged, and approval does not add a second active inspection", async () => {
      const run = setup();
      await run.fixPushed();
      await register(run);
      Object.assign(run.pr, { mergeState: "CLEAN", checks: "passed", labels: ["needs-owner"] });
      for (let minute = 5; minute < 8; minute++) await run.round(minute * MINUTE);
      expect(run.merges).toEqual([]);
      expect(run.ofKind("owner_decision").map((item) => item.state)).toEqual(["blocked"]);

      run.pr.labels = ["owner-approved"];
      await run.scan(8 * MINUTE);
      await run.scan(8 * MINUTE + 1);
      expect(run.active()).toEqual([FIXED]);
      for (let minute = 9; minute < 12; minute++) await run.round(minute * MINUTE);
      expect(run.merges).toEqual([FIXED]);
    });
  });
});

describe("inspections that must still happen again", () => {
  test("a crashed reviewer is retried once after the cooldown", async () => {
    const run = setup();
    run.reviewer({ aiReviewVerdict: "BLOCK", aiReviewReason: "AI reviewer failed (exit 1)" });
    for (let minute = 1; minute < 5; minute++) await run.round(minute * MINUTE);
    expect(run.inspected).toHaveLength(1);
    run.reviewer({ aiReviewVerdict: "PASS", aiReviewReason: "no defects" });
    await run.round(HOUR);
    expect(run.merges).toEqual([]);
    await run.round(7 * HOUR);
    expect(run.inspected).toHaveLength(2);
    expect(run.merges).toEqual([HEAD]);
  });

  test("an inspection that only ran out of CI wait is repeated once under the same merge state", async () => {
    const run = setup();
    run.pr.checks = "none";
    await run.scan(MINUTE);
    Object.assign(run.pr, { mergeState: "UNSTABLE", checks: "pending" });
    for (let minute = 2; minute < 10; minute++) await run.round(minute * MINUTE);
    expect(run.inspected).toHaveLength(3);
    Object.assign(run.pr, { mergeState: "CLEAN", checks: "passed" });
    for (let minute = 10; minute < 14; minute++) await run.round(minute * MINUTE);
    expect(run.inspected).toHaveLength(4);
    expect(run.merges).toEqual([HEAD]);
  });

  test("an inspection with a real result is not repeated for the same head and merge state", async () => {
    const run = setup();
    run.pr.comments = ["병합 금지"];
    for (let minute = 1; minute < 30; minute++) await run.round(minute * MINUTE);
    expect(run.inspected).toHaveLength(1);
  });
});

describe("a hold that starts while the scan's inspection is running", () => {
  const hold = (run: Run) => { run.pr.comments = ["병합 금지"]; };
  const release = (run: Run) => { run.pr.comments = []; };
  /** The inspection starts on an unheld PR, and the hold is there when its result is collected. */
  async function heldMidway(run: Run, apply = hold) {
    await run.scan(MINUTE);
    await run.dispatch(MINUTE + 1);
    apply(run);
    await run.collect(2 * MINUTE);
    expect(run.inspected).toEqual([HEAD]);
    expect(run.merges).toEqual([]);
  }
  async function rounds(run: Run, from: number, to: number) {
    for (let minute = from; minute < to; minute++) {
      await run.round(minute * MINUTE);
      expect(run.active().length).toBeLessThanOrEqual(1);
    }
  }

  test.each<[string, (run: Run) => void, (run: Run) => void]>([
    ["comment", hold, release],
    ["label", (run) => { run.pr.labels = ["hold"]; }, (run) => { run.pr.labels = []; }],
    ["owner label", (run) => { run.pr.labels = ["needs-owner"]; }, (run) => { run.pr.labels = []; }],
    ["rejection of the head", (run) => { run.pr.comments = [`REJECT ${HEAD}`]; }, release],
    ["integration session marker", (run) => { run.pr.body = "통합관리 세션 담당"; }, (run) => { run.pr.body = "Closes #6"; }],
  ])("merges nothing under a %s, and its release brings exactly one new inspection", async (_name, apply, lift) => {
    const run = setup();
    await heldMidway(run, apply);
    await rounds(run, 3, 10);
    expect(run.merges).toEqual([]);
    const before = run.inspected.length;
    lift(run);
    await run.scan(10 * MINUTE);
    await run.scan(10 * MINUTE + 1);
    expect(run.active()).toEqual([HEAD]);
    await rounds(run, 11, 16);
    expect(run.inspected.length - before).toBe(1);
    expect(run.merges).toEqual([HEAD]);
  });

  test("a hold that ends before the next scan also gets one new inspection", async () => {
    const run = setup();
    await heldMidway(run);
    release(run);
    await rounds(run, 3, 8);
    expect(run.inspected).toHaveLength(2);
    expect(run.merges).toEqual([HEAD]);
  });

  test("each later release gets one more inspection", async () => {
    const run = setup();
    await heldMidway(run);
    for (let cycle = 1; cycle <= 3; cycle++) {
      release(run);
      await run.scan(cycle * 10 * MINUTE);
      await run.dispatch(cycle * 10 * MINUTE + 1);
      hold(run);
      await run.collect((cycle * 10 + 1) * MINUTE);
      expect(run.inspected).toHaveLength(1 + cycle);
      expect(run.merges).toEqual([]);
    }
    release(run);
    await rounds(run, 50, 55);
    expect(run.inspected).toHaveLength(5);
    expect(run.merges).toEqual([HEAD]);
  });

  test("an unreadable PR does not count as released", async () => {
    const run = setup();
    await heldMidway(run);
    for (let minute = 3; minute < 20; minute++) {
      run.pr.readable = false;
      await run.scan(minute * MINUTE);
      run.pr.readable = true;
      await run.dispatch(minute * MINUTE + 1);
      await run.collect(minute * MINUTE + 30_000);
    }
    expect(run.inspected).toHaveLength(2);
    expect(run.merges).toEqual([]);
  });

  test("a rejection that still stands is never taken for a release", async () => {
    const run = setup();
    await heldMidway(run, () => { run.pr.comments = [`REJECT ${HEAD}`]; });
    await rounds(run, 3, 40);
    expect(run.inspected).toEqual([HEAD]);
    expect(run.merges).toEqual([]);
  });

  test("a block after the release merges nothing and is not inspected again", async () => {
    const run = setup();
    await heldMidway(run);
    release(run);
    run.reviewer({ aiReviewVerdict: "BLOCK", aiReviewReason: "the wait is unbounded" });
    await run.scan(3 * MINUTE);
    await run.dispatch(3 * MINUTE + 1);
    await run.collect(4 * MINUTE);
    await run.scan(5 * MINUTE);
    expect(run.inspected).toHaveLength(2);
    expect(run.active()).toEqual([]);
    expect(run.ofKind("pr_fix").map((item) => item.state)).toEqual(["queued"]);
    expect(run.merges).toEqual([]);
  });

  test("a hold during the retry of a crashed review is released the same way", async () => {
    const run = setup();
    run.reviewer({ aiReviewVerdict: "BLOCK", aiReviewReason: "AI reviewer failed (exit 1)" });
    await run.round(MINUTE);
    run.reviewer({ aiReviewVerdict: "PASS", aiReviewReason: "no defects" });
    await run.scan(7 * HOUR);
    await run.dispatch(7 * HOUR + 1);
    hold(run);
    await run.collect(7 * HOUR + MINUTE);
    expect(run.inspected).toHaveLength(2);
    release(run);
    await rounds(run, 7 * 60 + 2, 7 * 60 + 6);
    expect(run.inspected).toHaveLength(3);
    expect(run.merges).toEqual([HEAD]);
  });

  test("a new commit is inspected instead of the released one", async () => {
    const run = setup();
    await heldMidway(run);
    release(run);
    run.pr.head = LATER;
    await rounds(run, 3, 6);
    expect(run.inspected).toEqual([HEAD, LATER]);
    expect(run.merges).toEqual([LATER]);
  });
});

test.each([["already queued by the scan", true], ["not queued yet", false]])(
  "a PR taken over by an integration session keeps one read-only inspection when one is %s",
  async (_name, scanned) => {
    const run = setup();
    if (scanned) await run.scan(MINUTE);
    run.queueFix();
    run.pr.body = "통합관리 세션 담당";
    await run.dispatch(2 * MINUTE);
    expect(run.ofKind("pr_fix").map((item) => item.state)).toEqual(["blocked"]);
    expect(run.active()).toEqual([HEAD]);
    expect(run.ofKind("pr_inspect")[0].payload.preferHide).toBe(false);
    for (let minute = 3; minute < 6; minute++) await run.round(minute * MINUTE);
    expect(run.merges).toEqual([]);
  },
);

test("failing CI without a local checkout does not add a second active inspection", async () => {
  const run = setup({ localCheckout: false });
  await run.scan(MINUTE);
  run.pr.checks = "failed";
  await run.scan(2 * MINUTE);
  expect(run.active()).toEqual([HEAD]);
  await run.dispatch(3 * MINUTE);
  await run.collect(4 * MINUTE);
  await run.scan(5 * MINUTE);
  expect(run.active()).toEqual([HEAD]);
  expect(run.merges).toEqual([]);
});
