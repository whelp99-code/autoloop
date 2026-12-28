import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GhAdapter } from "../src/adapters/gh.ts";
import { HcAdapter } from "../src/adapters/hc.ts";
import { HideAdapter } from "../src/adapters/hide.ts";
import { SlackReadAdapter } from "../src/adapters/slack.ts";
import { SystemdHealthAdapter } from "../src/adapters/systemd.ts";
import { loadConfig } from "../src/config.ts";
import {
  confirmedExperiments,
  diagnoseFailure,
  failureSignature,
  outputSignature,
  parseProposals,
  recordVerificationFailure,
  recordVerificationPass,
  settleDiagnosis,
  verificationHold,
  withRepoTestEnv,
  type CheckResult,
  type DiagnosisResult,
} from "../src/failure-loop.ts";
import { repoNodeBinDir } from "../src/node-runtime.ts";
import { AutoloopOrchestrator } from "../src/orchestrator.ts";
import { listOwnerDecisions } from "../src/owner.ts";
import { AutoloopStore } from "../src/store.ts";
import type { AutoloopConfig, TestEnv, WorkItem } from "../src/types.ts";
import { execShell, runRepoCheck } from "../src/worker.ts";

const REPO = "whelp99-code/ai-crm-project-manager";
const SETTINGS = resolve(import.meta.dir, "..", "config", "autoloop.default.json");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const SUMMARY = `Local verification failed (exit 1) on ${REPO} pr#94`;
const NODE22_OUTPUT = [
  " FAIL  deploy/test/crm-deploy-review-ui.integration.test.mjs > rejects aliases",
  "AssertionError: expected 'CRM_DEPLOY_REFUSED' to contain 'legacy'",
  "+ CRM_DEPLOY_REFUSED_OR_FAILED stage=prerequisites reason=node22_required",
  "+ CRM_DEPLOY_REFUSED_OR_FAILED stage=prerequisites reason=node22_required",
].join("\n");
const evidence = (output: string) => `# Receipt\n\n## Local Verification (\`pnpm run check\`)\n- Exit code: \`1\`\n\`\`\`\n${output}\n\`\`\`\n`;
const NODE22: DiagnosisResult = {
  verdict: "environment",
  cause: "검사가 Node 22를 요구합니다.",
  baseline: { exitCode: 1, signature: "reason=node22_required" },
  experiments: [{ env: { nodeMajor: 22 }, source: "rule", cause: "c", refutedIf: "r", exitCode: 0, signature: null }],
  fix: { nodeMajor: 22 },
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): { cfg: AutoloopConfig; store: AutoloopStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "autoloop-failure-loop-"));
  dirs.push(root);
  const cfg = loadConfig();
  cfg.workspaceRoot = join(root, "workspace");
  cfg.stateDir = join(root, "state");
  cfg.knowledge = { rawDir: join(root, "raw"), knowledgeDir: join(root, "knowledge"), reportsDir: join(root, "reports"), syncToHideMemory: false };
  cfg.github.repos = [{ repo: REPO, localPath: "", testCommand: "pnpm run check", defaultBranch: "master" }];
  cfg.backlog.folder = { inboxDir: join(root, "in"), inProgressDir: join(root, "wip"), doneDir: join(root, "done"), blockedDir: join(root, "blocked") };
  return { cfg, store: new AutoloopStore(":memory:"), root };
}

function inspect(store: AutoloopStore, pr: number, now = 0): WorkItem {
  return store.enqueueWorkItem(
    { dedupeKey: `inspect:${pr}`, track: "github", kind: "pr_inspect", source: "github", repo: REPO, targetRef: `pr#${pr}`, headSha: `sha${pr}`, title: `inspect ${pr}`, description: "", payload: { prNumber: pr } },
    now,
  ).item;
}

const diagnoses = (store: AutoloopStore) => store.listWorkItems({ track: "github", limit: 100 }).filter((i) => i.kind === "failure_diagnosis");

describe("repeated failure loop", () => {
  test("groups failures by their main error, not by PR or by how the output was cut", () => {
    expect(failureSignature(SUMMARY, evidence(NODE22_OUTPUT))).toBe("reason=node22_required");
    expect(failureSignature(SUMMARY, evidence(NODE22_OUTPUT.split("\n").slice(1).join("\n")))).toBe("reason=node22_required");
    expect(failureSignature("hc worker exceeded SLA timeout (900s for pr_inspect)", "")).toBe("timeout");
    expect(failureSignature("Local verification failed (exit 124) on a/b pr#1", evidence("x"))).toBe("timeout");
    expect(failureSignature("Local verification failed (exit 2) on a/b pr#1", evidence("E   ModuleNotFoundError: x\nE   ImportError: y"))).toBe("ImportError");
    expect(failureSignature(SUMMARY, evidence("AssertionError: no other clue"))).toBe("AssertionError");
    expect(failureSignature(SUMMARY, evidence("not ok 12 - keeps the project"))).toBe("test keeps the project");
    expect(failureSignature(SUMMARY, evidence('Error: [vitest-worker]: Timeout calling "onTaskUpdate"\n ELIFECYCLE  Test failed.'))).toBe('Error: [vitest-worker]: Timeout calling "onTaskUpdate"');
    expect(failureSignature(SUMMARY, evidence("no clue"))).toBe("exit_1");
    expect(failureSignature("hc terminal t1 vanished without writing a receipt", "")).toBeNull();
  });

  test("picks Node from package.json engines unless a version file says otherwise", () => {
    const { root } = setup();
    const nvm = join(root, "nvm");
    const repo = join(root, "repo");
    mkdirSync(repo);
    for (const v of ["v20.20.2", "v22.9.0", "v22.23.2", "v24.19.0"]) {
      mkdirSync(join(nvm, v, "bin"), { recursive: true });
      writeFileSync(join(nvm, v, "bin", "node"), "");
    }
    writeFileSync(join(repo, "package.json"), JSON.stringify({ engines: { node: ">=22 <23" } }));
    expect(repoNodeBinDir(repo, nvm)).toBe(join(nvm, "v22.23.2", "bin"));
    writeFileSync(join(repo, ".nvmrc"), "24\n");
    expect(repoNodeBinDir(repo, nvm)).toBe(join(nvm, "v24.19.0", "bin"));
    rmSync(join(repo, ".nvmrc"));
    writeFileSync(join(repo, "package.json"), JSON.stringify({ engines: { node: ">=30" } }));
    expect(repoNodeBinDir(repo, nvm)).toBeNull();
    writeFileSync(join(repo, "package.json"), "{ broken");
    expect(repoNodeBinDir(repo, nvm)).toBeNull();
  });

  test("long failing output still names the test that failed", async () => {
    const { root } = setup();
    const res = await execShell("echo 'not ok 12 - keeps the project'; seq 1 20000; exit 1", root, 10_000);
    expect(outputSignature(res.exitCode, res.stdout)).toBe("test keeps the project");
    const passed = await execShell("echo 'not ok 12 - expected'; seq 1 20000", root, 10_000);
    expect(passed.stdout).not.toContain("not ok");
    const many = Array.from({ length: 40 }, (_, i) => ` FAIL  deploy.test.mjs > case ${i}`).join("\n");
    expect(outputSignature(1, `${many}\n${NODE22_OUTPUT}`)).toBe("reason=node22_required");
  });

  test("a check that times out does not wait for its child processes", async () => {
    const { root } = setup();
    expect((await execShell("sleep 300 & sleep 300", root, 500)).exitCode).toBe(124);
    expect((await execShell("exit 3", root, 5_000)).exitCode).toBe(3);
  });

  test("a diagnosis check stops at the PR inspection limit even when the repo allows longer tests", async () => {
    const { cfg, root } = setup();
    const repoDir = join(root, "checked");
    Bun.spawnSync(["git", "init", "-q", repoDir]);
    const repo = { ...cfg.github.repos[0], testTimeoutSeconds: 900 };
    expect((await runRepoCheck({ ...repo, testCommand: "sleep 300" }, repoDir, {}, 1_000)).exitCode).toBe(124);
    expect((await runRepoCheck({ ...repo, testCommand: "true" }, repoDir, {})).exitCode).toBe(0);
  });

  test("a pass in between means the failure is not repeating", () => {
    const { cfg, store } = setup();
    const repo = cfg.github.repos[0];
    const [a, b] = [inspect(store, 1), inspect(store, 2)];
    recordVerificationFailure(cfg, store, repo, a, "x", 1);
    recordVerificationFailure(cfg, store, repo, a, "x", 2);
    recordVerificationPass(cfg, store, repo, b, 3);
    expect(recordVerificationFailure(cfg, store, repo, a, "x", 4)).toBe(false);
    expect(diagnoses(store)).toHaveLength(0);
    store.close();
  });

  test("when the default branch passes, only the failing PR waits", () => {
    const { cfg, store } = setup();
    const repo = cfg.github.repos[0];
    const [bad, other] = [inspect(store, 1), inspect(store, 2)];
    for (const t of [1, 2, 3]) recordVerificationFailure(cfg, store, repo, bad, "x", t);
    expect(verificationHold(cfg, store, repo, other, 4)).toContain("원인 확인 중");
    settleDiagnosis(cfg, store, repo, diagnoses(store)[0], { ...NODE22, verdict: "pr_change", fix: null, experiments: [] }, null, 5);
    expect(store.getWorkItem(bad.id)?.state).toBe("blocked");
    expect(verificationHold(cfg, store, repo, other, 6)).toBeNull();
    expect(listOwnerDecisions(store)).toHaveLength(0);
    store.close();
  });

  test("a fix that does not help is recorded as wrong, and the second one stops automatic fixing", () => {
    const { cfg, store } = setup();
    const repo = cfg.github.repos[0];
    const pr = inspect(store, 1);
    for (const t of [1, 2, 3]) recordVerificationFailure(cfg, store, repo, pr, "x", t);
    const round = (env: TestEnv, now: number) => {
      const open = diagnoses(store).find((d) => d.state === "queued") as WorkItem;
      settleDiagnosis(cfg, store, repo, open, { ...NODE22, fix: env }, { url: "https://github.com/pr" }, now);
      store.finishWorkItem(open.id, "completed", { summary: "done" }, now);
      expect(verificationHold(cfg, store, repo, pr, now + 1)).not.toBeNull();
      repo.testEnv = env;
      expect(verificationHold(cfg, store, repo, pr, now + 2)).toBeNull();
      expect(recordVerificationFailure(cfg, store, repo, pr, "x", now + 3)).toBe(true);
    };
    round({ nodeMajor: 22 }, 10);
    expect(diagnoses(store)).toHaveLength(2);
    round({ nodeMajor: 24 }, 20);
    expect(diagnoses(store)).toHaveLength(2);
    expect(store.listAudits({ eventType: "failure_loop.refuted" })).toHaveLength(2);
    expect(listOwnerDecisions(store)[0].summary).toContain("자동 수정을 멈췄습니다");
    expect(store.listWorkItems({ state: "blocked", limit: 10 }).map((i) => i.kind)).toEqual(["failure_decision"]);
    // Nobody changed anything: one retry a day later, then it waits again without a new diagnosis.
    expect(verificationHold(cfg, store, repo, pr, 100)).not.toBeNull();
    expect(verificationHold(cfg, store, repo, pr, 30 + DAY)).toBeNull();
    expect(recordVerificationFailure(cfg, store, repo, pr, "x", 31 + DAY)).toBe(true);
    expect(verificationHold(cfg, store, repo, pr, 32 + DAY)).not.toBeNull();
    expect(diagnoses(store)).toHaveLength(2);
    expect(listOwnerDecisions(store)).toHaveLength(1);
    store.close();
  });

  test("diagnosis changes only the environment and tries at most two causes", async () => {
    const run = (passes: (env: TestEnv) => boolean, proposals = "[]") => {
      const seen: TestEnv[] = [];
      const check = async (env: TestEnv): Promise<CheckResult> => {
        seen.push(env);
        return passes(env) ? { exitCode: 0, output: "" } : { exitCode: 1, output: NODE22_OUTPUT };
      };
      const result = diagnoseFailure({
        signature: "reason=node22_required",
        currentEnv: {},
        nodeMajors: [20, 22, 24],
        confirmed: [],
        check,
        propose: async () => parseProposals(proposals, [20, 22, 24], ["TMPDIR"]),
        hasTime: () => true,
      });
      return result.then((r) => ({ r, seen }));
    };

    const pass = await run(() => true);
    expect(pass.r.verdict).toBe("pr_change");
    expect(pass.seen).toEqual([{}]);

    const node = await run((env) => env.nodeMajor === 22);
    expect(node.r).toMatchObject({ verdict: "environment", fix: { nodeMajor: 22 } });

    const ai = await run((env) => env.unsetEnv?.[0] === "TMPDIR", '[{"unsetEnv":["TMPDIR","PATH"],"cause":"c","refutedIf":"r"},{"nodeMajor":24,"cause":"c","refutedIf":"r"}]');
    expect(ai.r).toMatchObject({ verdict: "environment", fix: { unsetEnv: ["TMPDIR"] } });

    const none = await run(() => false, '[{"nodeMajor":20,"cause":"c","refutedIf":"r"},{"nodeMajor":24,"cause":"c","refutedIf":"r"}]');
    expect(none.r).toMatchObject({ verdict: "unknown", fix: null });
    expect(none.seen).toEqual([{}, { nodeMajor: 22 }, { nodeMajor: 20 }]);
  });

  test("an experiment that fails in a new way runs once more, then the leftover error is reported", async () => {
    const run = async (afterFix: CheckResult[]) => {
      const outputs = [{ exitCode: 1, output: NODE22_OUTPUT }, ...afterFix];
      return diagnoseFailure({
        signature: "reason=node22_required",
        currentEnv: {},
        nodeMajors: [22],
        confirmed: [],
        check: async () => outputs.shift() as CheckResult,
        propose: async () => [],
        hasTime: () => true,
      });
    };
    const other = { exitCode: 1, output: "TypeError: late" };
    expect(await run([other, { exitCode: 0, output: "" }])).toMatchObject({ verdict: "environment", fix: { nodeMajor: 22 } });
    const left = await run([other, other]);
    expect(left).toMatchObject({ verdict: "unknown", fix: null });
    expect(left.cause).toContain("TypeError");
  });

  test("a default branch that fails for another reason proves nothing about the repeated failure", async () => {
    const run = async (signature: string, failure: CheckResult) => {
      const seen: TestEnv[] = [];
      const result = await diagnoseFailure({
        signature,
        currentEnv: {},
        nodeMajors: [22],
        confirmed: [],
        check: async (env) => {
          seen.push(env);
          return env.nodeMajor === 22 ? { exitCode: 0, output: "" } : failure;
        },
        propose: async () => [],
        hasTime: () => true,
      });
      return { result, seen };
    };
    const other = await run("TypeError", { exitCode: 1, output: NODE22_OUTPUT });
    expect(other.result).toMatchObject({ verdict: "unknown", fix: null });
    expect(other.seen).toEqual([{}]);
    const install = await run("dependency_install", { exitCode: 1, output: "this package requires node 22", installFailed: true });
    expect(install.result).toMatchObject({ verdict: "environment", fix: { nodeMajor: 22 } });
  });

  test("an experiment keeps the removals the repo already relies on", async () => {
    const result = await diagnoseFailure({
      signature: "TypeError",
      currentEnv: { unsetEnv: ["TMPDIR"] },
      nodeMajors: [],
      confirmed: [],
      check: async (env) =>
        env.unsetEnv?.includes("TMPDIR") && env.unsetEnv.includes("CI") ? { exitCode: 0, output: "" } : { exitCode: 1, output: "TypeError: x" },
      propose: async () => [{ env: { unsetEnv: ["CI"] }, source: "ai", cause: "c", refutedIf: "r" }],
      hasTime: () => true,
    });
    expect(result).toMatchObject({ verdict: "environment", fix: { unsetEnv: ["TMPDIR", "CI"] } });
  });

  test("proposals cannot carry a command, an uninstalled Node, or a protected variable", () => {
    const text = 'Sure: [{"command":"true","cause":"c","refutedIf":"r"},{"nodeMajor":99,"cause":"c","refutedIf":"r"},{"unsetEnv":["PATH"],"cause":"c","refutedIf":"r"},{"nodeMajor":22,"command":"true","cause":"c","refutedIf":"r"},null]';
    expect(parseProposals(text, [22], ["TMPDIR"]).map((e) => e.env)).toEqual([{ nodeMajor: 22 }]);
    expect(parseProposals("not json [", [22], [])).toEqual([]);
  });

  test("the settings edit touches one repo's testEnv line and nothing else", () => {
    const before = readFileSync(SETTINGS, "utf-8");
    const added = withRepoTestEnv(before, REPO, { nodeMajor: 22 });
    expect(added.split("\n").filter((l) => !before.split("\n").includes(l))).toEqual(['        "testEnv": {"nodeMajor":22},']);
    expect(added.split("\n")).toHaveLength(before.split("\n").length + 1);
    const replaced = withRepoTestEnv(added, REPO, { nodeMajor: 24, unsetEnv: ["TMPDIR"] });
    expect(replaced.split("\n")).toHaveLength(added.split("\n").length);
    expect(() => withRepoTestEnv(before, "acme/none", {})).toThrow();
  });

  test("three CRM failures stop the repo, open a settings PR, and one passing trial releases the rest", async () => {
    const { cfg, store, root } = setup();
    const git = (cwd: string, ...args: string[]) => {
      const res = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
      if (res.exitCode !== 0) throw new Error(res.stderr.toString());
      return res.stdout.toString();
    };
    const remote = join(root, "remote.git");
    mkdirSync(join(cfg.workspaceRoot, "config"), { recursive: true });
    git(root, "init", "-q", "--bare", remote);
    git(cfg.workspaceRoot, "init", "-q", "-b", "main");
    git(cfg.workspaceRoot, "config", "user.name", "t");
    git(cfg.workspaceRoot, "config", "user.email", "t@t");
    writeFileSync(join(cfg.workspaceRoot, "config", "autoloop.default.json"), readFileSync(SETTINGS));
    git(cfg.workspaceRoot, "add", ".");
    git(cfg.workspaceRoot, "commit", "-q", "-m", "settings");
    git(cfg.workspaceRoot, "remote", "add", "origin", remote);
    git(cfg.workspaceRoot, "push", "-q", "origin", "main");

    const crm = join(root, "crm");
    const crmRemote = join(root, "crm.git");
    mkdirSync(crm);
    git(root, "init", "-q", "--bare", crmRemote);
    git(crm, "init", "-q", "-b", "master");
    git(crm, "remote", "add", "origin", crmRemote);
    git(crm, "commit", "-q", "--allow-empty", "-m", "base");
    git(crm, "push", "-q", "origin", "master");
    const baseSha = git(crm, "rev-parse", "HEAD").trim();
    git(crm, "checkout", "-q", "-b", "pr");
    git(crm, "commit", "-q", "--allow-empty", "-m", "pr change");
    const prSha = git(crm, "rev-parse", "HEAD").trim();
    for (const n of [94, 99, 106]) git(crm, "push", "-q", "origin", `HEAD:refs/pull/${n}/head`);
    git(crm, "checkout", "-q", "master");
    cfg.github.repos[0].localPath = crm;

    const created: string[][] = [];
    const gh = new GhAdapter(cfg, {
      async exec(args) {
        if (args[0] === "pr" && args[1] === "create") {
          created.push(args);
          return { exitCode: 0, stderr: "", stdout: "https://github.com/whelp99-code/autoloop/pull/9\n" };
        }
        return { exitCode: 1, stderr: "offline", stdout: "" };
      },
    });
    const done = new Set<string>();
    const hc = new HcAdapter(cfg, {
      async exec(args) {
        const term = done.has(args[1]) ? { state: "finished", exit_code: 0 } : { state: "live", status: "working" };
        return { exitCode: 0, stderr: "", stdout: JSON.stringify(args[0] === "get" ? term : { complete: true, text: "" }) };
      },
      async rpcHello() {
        return { ok: true, version: "0" };
      },
    });
    const started: string[] = [];
    const checkedOut = new Map<string, string>();
    hc.runBg = async (req) => {
      const args = req.taskArgs ?? [];
      started.push(args[args.indexOf("--item") + 1]);
      checkedOut.set(started[started.length - 1], git(req.cwd, "rev-parse", "HEAD").trim());
      return { ok: true, exitCode: 0, address: `t${started.length}`, stdout: "", stderr: "" };
    };
    const hide = new HideAdapter(cfg, { async exec() { return { exitCode: 0, stderr: "", stdout: "{}" }; } });
    const orch = new AutoloopOrchestrator({ config: cfg, store, hc, hide, gh, slack: new SlackReadAdapter(cfg), health: new SystemdHealthAdapter(hc) });

    let now = 1_000_000;
    const dispatch = async () => {
      now += 10 * MIN;
      const before = started.length;
      await orch.dispatchQueuedItems(false, now);
      return started.slice(before);
    };
    const finish = async (itemId: string, receipt: Record<string, unknown>, output = "") => {
      const run = store.listActiveRuns().find((r) => r.workItemId === itemId);
      if (!run?.receiptPath) throw new Error(`no active run for ${itemId}`);
      writeFileSync(run.receiptPath, JSON.stringify(receipt));
      writeFileSync(run.receiptPath.replace(/\.json$/, ".md"), evidence(output));
      done.add(String(run.terminalId));
      now += MIN;
      await orch.reconcileActiveRuns(now, false);
    };

    try {
      const prs = [94, 99, 106].map((n) => inspect(store, n));
      expect(await dispatch()).toHaveLength(3);
      for (const pr of prs) await finish(pr.id, { outcome: "failed", summary: SUMMARY }, NODE22_OUTPUT);

      const [diagnosis] = diagnoses(store);
      expect(diagnoses(store)).toHaveLength(1);
      expect(diagnosis.payload).toMatchObject({ signature: "reason=node22_required", count: 3, affected: 3 });
      expect(await dispatch()).toEqual([diagnosis.id]);
      expect(checkedOut.get(prs[0].id)).toBe(prSha);
      expect(checkedOut.get(diagnosis.id)).toBe(baseSha);

      await finish(diagnosis.id, { outcome: "completed", summary: "environment", details: { diagnosis: NODE22, github: "GitHub 통과" } });
      expect(created).toHaveLength(1);
      const branch = created[0][created[0].indexOf("--head") + 1];
      const pushed = git(remote, "diff", "--unified=0", "main", branch).split("\n").filter((l) => /^[+-] /.test(l));
      expect(pushed).toEqual(['+        "testEnv": {"nodeMajor":22},']);
      expect(git(cfg.workspaceRoot, "status", "--porcelain")).toBe("");
      expect(listOwnerDecisions(store)).toMatchObject([{ url: "https://github.com/whelp99-code/autoloop/pull/9" }]);
      expect(await dispatch()).toEqual([]);

      cfg.github.repos[0].testEnv = { nodeMajor: 22 };
      const trial = await dispatch();
      expect(trial).toHaveLength(1);
      await finish(trial[0], { outcome: "completed", summary: "Verified", details: { localVerifyPassed: true } });
      expect(listOwnerDecisions(store)).toEqual([]);
      expect(confirmedExperiments(store, "reason=node22_required")[0].env).toEqual({ nodeMajor: 22 });
      expect((await dispatch()).sort()).toEqual(prs.map((p) => p.id).filter((id) => id !== trial[0]).sort());
    } finally {
      store.close();
    }
  });
});
