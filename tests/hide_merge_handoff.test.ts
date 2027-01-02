import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const FIXED = "5c1f0a77d2b34e6f8a9b0c1d2e3f405162738495";
const LATER = "7d20be914f6a4c3b8e5d1f2a3b4c5d6e7f809102";
const HOUR = 3_600_000;

interface PullRequest {
  head: string;
  state: "OPEN" | "MERGED";
  isDraft: boolean;
  comments: string[];
  labels: string[];
}

type Review = { aiReviewVerdict?: "PASS" | "BLOCK"; aiReviewReason?: string };

const dirs: string[] = [];
const stores: AutoloopStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One PR, a Hide worker that does what its brief says, and the real scan, dispatch, reconcile and merge code. */
function setup(initial: Partial<PullRequest> = {}) {
  const root = mkdtempSync(join(tmpdir(), "autoloop-handoff-"));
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
  cfg.github.autoMerge = true;
  cfg.github.autoPush = true;
  cfg.github.repos = [{ repo: "acme/demo", localPath: repoDir, testCommand: "", defaultBranch: "master" }];

  const pr: PullRequest = { head: HEAD, state: "OPEN", isDraft: false, comments: [], labels: [], ...initial };
  const merges: Array<{ by: "worker" | "autoloop"; head: string }> = [];
  const passed = { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS" };
  let brief = "";
  let fixerSays = "AUTOLOOP_VERIFY: PASS - fixed";
  let review: () => Review = () => ({ aiReviewVerdict: "PASS", aiReviewReason: "no defects" });

  const gh = new GhAdapter(cfg, {
    async exec(args) {
      const json = (value: unknown) => ({ exitCode: 0, stderr: "", stdout: JSON.stringify(value) });
      const call = args.slice(0, 2).join(" ");
      const listed = {
        number: 7, title: "Bound the wait", body: "Closes #6", url: "https://example.invalid/pull/7", isDraft: pr.isDraft,
        baseRefName: "master", headRefName: "fix/wait", headRefOid: pr.head, mergeable: "MERGEABLE", reviewDecision: "",
      };
      if (call === "pr merge") {
        merges.push({ by: "autoloop", head: args[args.indexOf("--match-head-commit") + 1] });
        pr.state = "MERGED";
        return json("merged");
      }
      if (call === "pr list") {
        const open = { ...listed, updatedAt: "2027-01-01T00:00:00Z", labels: pr.labels.map((name) => ({ name })), statusCheckRollup: [passed] };
        return json(pr.state === "OPEN" ? [open] : []);
      }
      if (call === "issue list" || call === "run list" || /^api repos\/.*\/statuses$/.test(call)) return json([]);
      if (call !== "api graphql") throw new Error(`unexpected gh call: ${args.join(" ")}`);
      const pullRequest = {
        ...listed, state: pr.state, mergeStateStatus: "CLEAN",
        labels: { pageInfo: { hasNextPage: false }, nodes: pr.labels.map((name) => ({ name })) },
        reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
        comments: { pageInfo: { hasPreviousPage: false }, nodes: pr.comments.map((body) => ({ body })) },
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [passed] } } } }] },
      };
      return json({ data: { repository: { squashMergeAllowed: true, pullRequest } } });
    },
  });
  const hide = new HideAdapter(cfg, {
    async exec(args) {
      const reply = (value: unknown) => ({ exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value }) });
      if (args[0] === "agent" && args[1] === "spawn") {
        brief = readFileSync(args[args.indexOf("--brief-file") + 1], "utf-8");
        return reply({ spawn: { child: "agent-1" } });
      }
      if (args[0] === "agent" && args[1] === "show") return reply({ id: "agent-1", state: { activity: "stopped", lifecycle: "ended", waiting: null } });
      if (args[0] === "agent" && args[1] === "read") return reply({ text: fixerSays });
      return reply({ panes: [], agents: [] });
    },
  });
  const hc = new HcAdapter(cfg, {
    async exec(args) {
      if (args[0] === "run") {
        const receipt = { outcome: "completed", summary: "Verified", details: { headSha: pr.head, localVerifyPassed: true, ...review() } };
        writeFileSync(args[args.indexOf("--receipt-json") + 1], JSON.stringify(receipt));
        return { exitCode: 0, stderr: "", stdout: "t1 started" };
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
    cfg,
    pr,
    merges,
    brief: () => brief,
    fix: () => ofKind("pr_fix")[0],
    inspects: () => ofKind("pr_inspect"),
    fixes: () => ofKind("pr_fix"),
    fixerSays: (text: string) => { fixerSays = text; },
    reviewer: (next: () => Review) => { review = next; },
    /** Hand the fix to the Hide worker, which pushes and, when its brief carries a merge command, merges. */
    async work(pushed?: string) {
      store.enqueueWorkItem({
        dedupeKey: "fix", track: "github", kind: "pr_fix", source: "github", repo: "acme/demo", targetRef: "pr#7", headSha: pr.head,
        title: "fix", description: "",
        payload: { prNumber: 7, headRefName: "fix/wait", baseRefName: "master", headRefOid: pr.head, testCommand: "", preferHide: true, hideMode: "mission_conductor" },
      }, 1_000);
      expect((await orchestrator.dispatchQueuedItems(true, 10_000)).dispatched).toBe(1);
      expect(brief).not.toBe("");
      if (pushed) pr.head = pushed;
      if (brief.includes("--match-head-commit")) {
        merges.push({ by: "worker", head: pr.head });
        pr.state = "MERGED";
      }
    },
    collect: () => orchestrator.reconcileActiveRuns(200_000, true),
    /** Run the queued inspection. `during` happens before its result is collected. */
    async inspect(during: () => void = () => {}) {
      expect((await orchestrator.dispatchQueuedItems(true, 210_000)).dispatched).toBe(1);
      during();
      await orchestrator.reconcileActiveRuns(400_000, true);
    },
    scan: (now: number) => runGitHubScan(cfg, store, gh, now, true),
    /** One daemon round at `now`: scan, start what is queued, collect it. */
    async round(now: number) {
      await runGitHubScan(cfg, store, gh, now, true);
      await orchestrator.dispatchQueuedItems(true, now + 1_000);
      await orchestrator.reconcileActiveRuns(now + 200_000, true);
    },
    events: () => (store.db.query("SELECT event_type FROM audit_log ORDER BY id").all() as Array<{ event_type: string }>).map((row) => row.event_type),
  };
}

describe("a Hide worker hands the merge over to autoloop", () => {
  test("its brief starts a PR-scoped mission and carries no merge command", async () => {
    const run = setup();
    await run.work();
    expect([...run.brief().matchAll(/--scope (\w+)/g)].map((match) => match[1])).toEqual(["pr"]);
    expect(run.brief()).not.toContain("--match-head-commit");
  });

  test.each<[string, (pr: PullRequest) => void, string]>([
    ["the head moves", (pr) => { pr.head = LATER; }, "scheduled independent pr_inspect gate"],
    ["a comment rejects the head", (pr) => { pr.comments.push(`REJECT ${HEAD}`); }, "blocked_head_rejected"],
    ["a comment forbids the merge", (pr) => { pr.comments.push("현재 커밋은 병합하지 마세요."); }, "blocked_merge_forbidden"],
    ["a hold label is added", (pr) => { pr.labels.push("hold"); }, "blocked_deferred_label"],
    ["the PR becomes a draft", (pr) => { pr.isDraft = true; }, "pr_is_draft"],
  ])("nothing merges when, after the handover, %s", async (_name, change, reason) => {
    const run = setup();
    await run.work();
    change(run.pr);
    await run.collect();
    expect(run.merges).toEqual([]);
    expect(run.fix().resultSummary).toContain(reason);
  });

  test("a pushed fix merges only after its own inspection", async () => {
    const run = setup();
    await run.work(FIXED);
    await run.collect();
    expect(run.merges).toEqual([]);
    await run.inspect();
    expect(run.merges).toEqual([{ by: "autoloop", head: FIXED }]);
  });

  test("a rejected head can still be fixed, and the fix merges", async () => {
    const run = setup({ comments: [`REJECT ${HEAD}. 이 커밋은 병합하지 마세요.`] });
    await run.work(FIXED);
    await run.collect();
    await run.inspect();
    expect(run.merges).toEqual([{ by: "autoloop", head: FIXED }]);
  });

  test.each<[string, (pr: PullRequest) => void]>([
    ["the fix is rejected", (pr) => { pr.comments.push(`REJECT ${FIXED}`); }],
    ["the head moves again", (pr) => { pr.head = LATER; }],
  ])("nothing merges when, during the inspection, %s", async (_name, change) => {
    const run = setup();
    await run.work(FIXED);
    await run.collect();
    await run.inspect(() => change(run.pr));
    expect(run.merges).toEqual([]);
  });

  test("a merge made by someone else is not recorded as verified by autoloop", async () => {
    const run = setup();
    await run.work();
    run.pr.state = "MERGED";
    await run.collect();
    expect(run.merges).toEqual([]);
    expect(run.fix()).toMatchObject({ state: "completed" });
    expect(run.fix().resultSummary).not.toContain("Verified");
    expect(run.events()).toContain("pr.merged_outside_gate");
    expect(run.events()).not.toContain("pr.auto_merged");
  });
});

describe("a fixer's own PASS without a new commit", () => {
  test("merges nothing by itself, and an independent PASS merges once", async () => {
    const run = setup();
    await run.work();
    await run.collect();
    expect(run.merges).toEqual([]);
    expect(run.inspects()).toMatchObject([{ state: "queued", headSha: HEAD, payload: { preferHide: false } }]);
    await run.inspect();
    expect(run.merges).toEqual([{ by: "autoloop", head: HEAD }]);
    expect(run.events()).toContain("pr.auto_merged");
  });

  test.each<[string, Review]>([
    ["blocks", { aiReviewVerdict: "BLOCK", aiReviewReason: "the wait is still unbounded" }],
    ["gives no verdict", {}],
  ])("merges nothing when the independent review %s", async (_name, verdict) => {
    const run = setup();
    run.reviewer(() => verdict);
    await run.work();
    await run.collect();
    await run.inspect();
    expect(run.merges).toEqual([]);
  });

  test("still needs a review verdict when AI review is switched off, unlike an ordinary inspection", async () => {
    const own = setup();
    own.cfg.hub.aiWorkerEnabled = false;
    own.reviewer(() => ({}));
    await own.work();
    await own.collect();
    await own.inspect();
    expect(own.merges).toEqual([]);

    const pushed = setup();
    pushed.cfg.hub.aiWorkerEnabled = false;
    pushed.reviewer(() => ({}));
    await pushed.work(FIXED);
    await pushed.collect();
    await pushed.inspect();
    expect(pushed.merges).toEqual([{ by: "autoloop", head: FIXED }]);
  });

  test.each(["AUTOLOOP_LOCAL_VERIFY: FAIL\nAUTOLOOP_VERIFY: PASS", "no verdict line"])("asks for no review after %j", async (text) => {
    const run = setup();
    run.fixerSays(text);
    await run.work();
    await run.collect();
    expect(run.merges).toEqual([]);
    expect(run.inspects()).toEqual([]);
  });

  test("the scan does not queue a second review of the same head", async () => {
    const run = setup();
    await run.work();
    await run.collect();
    await run.scan(300_000);
    await run.inspect(() => { run.pr.comments.push(`REJECT ${HEAD}`); });
    await run.scan(700_000);
    expect(run.inspects()).toHaveLength(1);
    expect(run.merges).toEqual([]);
  });

  test("a crashed reviewer is retried after the cooldown, and its PASS then merges", async () => {
    const run = setup();
    run.reviewer(() => ({ aiReviewVerdict: "BLOCK", aiReviewReason: "AI reviewer failed (exit 1)" }));
    await run.work();
    await run.collect();
    await run.inspect();
    expect(run.inspects().map((item) => item.state)).toEqual(["failed"]);
    run.reviewer(() => ({ aiReviewVerdict: "PASS" }));
    await run.round(HOUR);
    expect(run.merges).toEqual([]);
    await run.round(7 * HOUR);
    expect(run.merges).toEqual([{ by: "autoloop", head: HEAD }]);
  });

  test("fixer and reviewer that never agree stop after one extra review, even over days", async () => {
    const run = setup();
    let reviews = 0;
    run.reviewer(() => ({ aiReviewVerdict: "BLOCK", aiReviewReason: `finding ${++reviews}` }));
    for (let round = 1; round <= 40; round++) await run.round(round * 6 * HOUR);
    expect(run.merges).toEqual([]);
    expect(reviews).toBe(2);
    expect(run.fixes()).toHaveLength(2);
    expect(run.inspects()).toHaveLength(2);
  });
});
