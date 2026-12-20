import { expect, test } from "bun:test";
import { GhAdapter } from "../src/adapters/gh.ts";
import { HcAdapter } from "../src/adapters/hc.ts";
import { HideAdapter } from "../src/adapters/hide.ts";
import { SlackReadAdapter } from "../src/adapters/slack.ts";
import { SystemdHealthAdapter } from "../src/adapters/systemd.ts";
import { AutoloopOrchestrator } from "../src/orchestrator.ts";
import { loadConfig, validateConfig } from "../src/config.ts";
import { AutoloopStore } from "../src/store.ts";
import { probeGitHubChanges, runGitHubScan } from "../src/tracks/github.ts";

function fixture() {
  const config = loadConfig();
  config.github.enabled = true;
  config.github.changeProbeSeconds = 15;
  config.github.scanIntervalSeconds = 300;
  config.github.repos = ["acme/a", "acme/b"].map(repo => ({
    repo, defaultBranch: "main", testCommand: "", localPath: process.cwd(),
  }));
  const store = new AutoloopStore(":memory:");
  const reads: string[] = [];
  const hashes: Record<string, string> = { "acme/a": "a1", "acme/b": "b1" };
  let fail = false;
  let unavailable = false;
  const gh = new GhAdapter(config, {
    async exec(args) {
      const repo = args[args.indexOf("-R") + 1];
      reads.push(`${repo}:${args[0]}`);
      if (fail && args[0] === "issue") return { exitCode: 1, stderr: "denied", stdout: "" };
      const rows = args[0] === "issue" && hashes[repo] !== `${repo.slice(-1)}1`
        ? [{ number: 42, title: "Fix parser", labels: [], url: `https://github.com/${repo}/issues/42`, updatedAt: "2026-12-13T00:01:02Z" }]
        : [];
      return { exitCode: 0, stdout: JSON.stringify(rows), stderr: "" };
    },
  });
  let calls = 0;
  gh.probeOpenWork = async () => {
    calls++;
    if (unavailable) throw new Error("unavailable");
    return { ...hashes };
  };
  return {
    config, store, gh, hashes, reads,
    probe: (t: number) => probeGitHubChanges(config, store, gh, t),
    calls: () => calls,
    failReads: (v: boolean) => { fail = v; },
    failProbe: (v: boolean) => { unavailable = v; },
  };
}

test("fast issue detection scans only the changed repo and never postpones full reconciliation", async () => {
  const { config, store, gh, hashes, reads, probe } = fixture();
  try {
    await runGitHubScan(config, store, gh, 1000, true);
    await probe(2000);
    reads.length = 0;
    hashes["acme/b"] = "b2";
    expect((await probe(17000)).enqueued).toBe(1);
    expect(reads).toEqual(["acme/b:pr", "acme/b:issue", "acme/b:pr"]);
    expect(store.listWorkItems().map(i => [i.repo, i.targetRef])).toEqual([["acme/b", "issue#42"]]);
    reads.length = 0;
    expect((await probe(32000)).enqueued).toBe(0);
    expect(reads).toEqual([]);
    expect(store.getCursor("github:last_scan")).toMatchObject({ at: 1000 });
    expect((await runGitHubScan(config, store, gh, 301000)).scannedRepos).toBe(2);
    expect(store.listWorkItems()).toHaveLength(1);
  } finally { store.close(); }
});

test("probe errors and failed targeted reads do not consume changes or stop reconciliation", async () => {
  const { config, store, gh, hashes, failProbe, failReads, probe } = fixture();
  try {
    await probe(1000);
    hashes["acme/a"] = "a2";
    failProbe(true);
    expect((await probe(16000)).errors).toHaveLength(1);
    failProbe(false);
    failReads(true);
    expect((await probe(46000)).errors).toHaveLength(1);
    failReads(false);
    expect((await probe(106000)).enqueued).toBe(1);
    expect((await runGitHubScan(config, store, gh, 107000)).scannedRepos).toBe(2);
  } finally { store.close(); }
});

test("a capped scan leaves the other changed repository eligible on the next probe", async () => {
  const { config, store, hashes, probe } = fixture();
  try {
    config.github.maxNewTasksPerScan = 1;
    await probe(1000);
    hashes["acme/a"] = "a2";
    hashes["acme/b"] = "b2";
    expect((await probe(16000)).enqueued).toBe(1);
    expect((await probe(31000)).enqueued).toBe(1);
    expect(store.listWorkItems()).toHaveLength(2);
  } finally { store.close(); }
});

test("disabled and throttled probes cannot dispatch or call GitHub", async () => {
  const { config, store, calls, probe } = fixture();
  try {
    config.github.changeProbeSeconds = 0;
    await probe(1000);
    config.github.changeProbeSeconds = 1;
    expect(validateConfig(config).ok).toBe(false);
    config.github.changeProbeSeconds = 15;
    config.github.enabled = false;
    await probe(2000);
    expect(calls()).toBe(0);
    config.github.enabled = true;
    await probe(3000);
    await probe(4000);
    expect(calls()).toBe(1);
  } finally { store.close(); }
});

test("overlapping change checks use one batch and immediately offer new work to dispatch", async () => {
  const { config, store, gh, calls, hashes, probe } = fixture();
  try {
    await probe(Date.now() - 20_000);
    hashes["acme/a"] = "a2";
    const hc = new HcAdapter(config);
    const hide = new HideAdapter(config);
    hide.snapshot = async () => ({
      running: false, accessState: "not_connected", accessReason: null, pid: null, port: null,
      idleRemainingSec: null, liveAgentCount: 0, openMissionCount: 0, registeredCheckoutCount: 0,
    });
    const orchestrator = new AutoloopOrchestrator({
      config, store, gh, hc, hide, slack: new SlackReadAdapter(config), health: new SystemdHealthAdapter(hc),
    });
    const offered: string[] = [];
    orchestrator.dispatchQueuedItems = async () => {
      offered.push(...store.listWorkItems({ state: "queued" }).map(i => i.targetRef ?? ""));
      return { dispatched: 0, completedInline: 0 };
    };
    await Promise.all([orchestrator.checkGitHubChanges(), orchestrator.checkGitHubChanges()]);
    expect(calls()).toBe(2);
    expect(offered).toEqual(["issue#42"]);
  } finally { store.close(); }
});
