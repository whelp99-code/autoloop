import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GhAdapter } from "../src/adapters/gh.ts";
import { HcAdapter } from "../src/adapters/hc.ts";
import { HerdrBridgeAdapter } from "../src/adapters/herdr.ts";
import { HideAdapter } from "../src/adapters/hide.ts";
import { SlackReadAdapter } from "../src/adapters/slack.ts";
import { SystemdHealthAdapter } from "../src/adapters/systemd.ts";
import { loadConfig } from "../src/config.ts";
import { collectUnifiedRuntimeSnapshot } from "../src/control-plane.ts";
import { normalizeHideSpawnReason, seedInitialGaps, writeImprovementsFile } from "../src/improvements.ts";
import { createHeadlessMission, listHeadlessMissions } from "../src/mission.ts";
import { AutoloopOrchestrator } from "../src/orchestrator.ts";
import { buildWorkerSandboxEnv, STRIPPED_PARENT_HOOK_VARS } from "../src/sandbox.ts";
import { AutoloopStore } from "../src/store.ts";
import { pruneStaleWorktrees } from "../src/worktree-gc.ts";

describe("P1 & P2 hardening: gap normalization, outage resilience, worktree GC, sandbox, control plane & headless mission", () => {
  test("P1-1: normalizeHideSpawnReason collapses verbose path-embedded Hide errors into canonical codes", () => {
    const trust = normalizeHideSpawnReason(
      "agent_trust_failed: Codex's trust of /home/jm/autoloop/state/worktrees/wl_c7ef08f5-cf1--410 could not be recorded",
    );
    expect(trust.code).toBe("agent_trust_failed");
    expect(trust.retryable).toBe(true);
    expect(trust.summary).not.toContain("/home/jm/autoloop");
    expect(trust.summary).toContain("<path>");

    const nameTaken = normalizeHideSpawnReason(
      "agent.start failed: agent_name_taken: another pane runs an agent under its name",
    );
    expect(nameTaken.code).toBe("agent_name_taken");
    expect(nameTaken.retryable).toBe(true);

    const repoReq = normalizeHideSpawnReason("spawn_repo_required");
    expect(repoReq.code).toBe("spawn_repo_required");
    expect(repoReq.retryable).toBe(false);
  });

  test("P1-2: reconcileActiveRuns preserves active hc & Hide runs during transient daemon outages", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-outage-"));
    try {
      const cfg = loadConfig();
      cfg.workspaceRoot = tmpRoot;
      cfg.stateDir = join(tmpRoot, "state");

      // Both hc and hided temporarily unreachable
      const hc = new HcAdapter(cfg, {
        async exec() {
          return { exitCode: 1, stdout: "", stderr: "connection refused" };
        },
        async rpcHello() {
          return { ok: false, error: "socket unreachable" };
        },
      });
      const hide = new HideAdapter(cfg, {
        async exec() {
          return { exitCode: 1, stdout: "", stderr: "hided unreachable" };
        },
      });
      const gh = new GhAdapter(cfg, { async exec() { return { exitCode: 0, stdout: "[]", stderr: "" }; } });
      const slack = new SlackReadAdapter(cfg);
      const health = new SystemdHealthAdapter(hc);
      const store = new AutoloopStore(":memory:");
      try {
        const hcItem = store.enqueueWorkItem({
          dedupeKey: "outage-hc-item",
          track: "backlog",
          kind: "backlog_task",
          source: "test",
          title: "Running hc task",
          description: "test",
        }).item;
        store.acquireNextQueuedItem("owner", 600, 1000);
        store.markWorkItemRunning(hcItem.id, "hc", 600, 1000);
        store.insertRun({
          runId: "run_hc_outage",
          workItemId: hcItem.id,
          backend: "hc",
          workerName: "al-hc",
          terminalId: "t1",
          hideMissionId: null,
          hideAgentId: null,
          cwd: tmpRoot,
          worktreePath: null,
          status: "running",
          exitCode: null,
          receiptPath: join(tmpRoot, "missing.json"),
          startedAt: 1000,
          endedAt: null,
          outputExcerpt: null,
          errorMessage: null,
        });

        const hideItem = store.enqueueWorkItem({
          dedupeKey: "outage-hide-item",
          track: "github",
          kind: "pr_fix",
          source: "test",
          title: "Running hide task",
          description: "test",
        }).item;
        store.acquireNextQueuedItem("owner", 600, 1000);
        store.markWorkItemRunning(hideItem.id, "hide", 600, 1000);
        store.insertRun({
          runId: "run_hide_outage",
          workItemId: hideItem.id,
          backend: "hide",
          workerName: "al-hide",
          terminalId: null,
          hideMissionId: null,
          hideAgentId: "agent-1",
          cwd: tmpRoot,
          worktreePath: null,
          status: "running",
          exitCode: null,
          receiptPath: join(tmpRoot, "missing.md"),
          startedAt: 1000,
          endedAt: null,
          outputExcerpt: null,
          errorMessage: null,
        });

        const orchestrator = new AutoloopOrchestrator({ config: cfg, store, hc, hide, gh, slack, health });
        const rec = await orchestrator.reconcileActiveRuns(5000, false);
        expect(rec.reconciled).toBe(0);
        expect(rec.failed).toBe(0);
        expect(store.listActiveRuns().length).toBe(2);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("P1-3: pruneStaleWorktrees removes expired autoloop worktrees while keeping manual & active ones", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-gc-"));
    try {
      const cfg = loadConfig();
      cfg.stateDir = join(tmpRoot, "state");
      const wtDir = join(cfg.stateDir, "worktrees");
      mkdirSync(wtDir, { recursive: true });

      const oldTime = new Date(Date.now() - 4 * 3600_000);
      const staleDir = join(wtDir, "wl_11111111-aaa");
      const manualDir = join(wtDir, "manual-research-dir");
      const recentDir = join(wtDir, "wl_22222222-bbb");
      mkdirSync(staleDir);
      mkdirSync(manualDir);
      mkdirSync(recentDir);
      writeFileSync(join(staleDir, "note.txt"), "old");
      utimesSync(staleDir, oldTime, oldTime);
      utimesSync(manualDir, oldTime, oldTime);

      const store = new AutoloopStore(":memory:");
      try {
        const dry = await pruneStaleWorktrees(cfg, store, { dryRun: true, minAgeMs: 3600_000 });
        expect(dry.removed).toEqual(["wl_11111111-aaa"]);
        expect(dry.skippedManual).toEqual(["manual-research-dir"]);
        expect(dry.skippedRecent).toEqual(["wl_22222222-bbb"]);
        expect(existsSync(staleDir)).toBe(true);

        const real = await pruneStaleWorktrees(cfg, store, { dryRun: false, minAgeMs: 3600_000 });
        expect(real.removed).toEqual(["wl_11111111-aaa"]);
        expect(existsSync(staleDir)).toBe(false);
        expect(existsSync(manualDir)).toBe(true);
        expect(existsSync(recentDir)).toBe(true);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("P2-1: buildWorkerSandboxEnv strips leaked parent Hide/Claude/Codex/Herdr hook variables", () => {
    const dirtyEnv: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      CUSTOM_OK: "keep-me",
    };
    for (const k of STRIPPED_PARENT_HOOK_VARS) {
      dirtyEnv[k] = "leaked-value";
    }

    const sanitized = buildWorkerSandboxEnv({
      baseEnv: dirtyEnv,
      runId: "run_sandbox_1",
      pathOverride: "/custom/node/bin:/usr/bin",
    });

    for (const k of STRIPPED_PARENT_HOOK_VARS) {
      expect(sanitized[k]).toBeUndefined();
    }
    expect(sanitized.CUSTOM_OK).toBe("keep-me");
    expect(sanitized.AUTOLOOP_SANDBOX).toBe("1");
    expect(sanitized.AUTOLOOP_RUN_ID).toBe("run_sandbox_1");
    expect(sanitized.PATH).toBe("/custom/node/bin:/usr/bin");
    expect(sanitized.NO_COLOR).toBe("1");
  });

  test("P2-2: collectUnifiedRuntimeSnapshot aggregates hc, hide, and ovis into one typed schema", async () => {
    const cfg = loadConfig();
    cfg.hide.toolHomeDir = undefined;
    const hc = new HcAdapter(cfg, {
      async exec(args) {
        if (args[0] === "ls") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              terminals: [
                { address: "t5x", name: "autoloop-hub", state: "live", status: "working", cwd: "/home/jm/autoloop" },
              ],
            }),
          };
        }
        return { exitCode: 0, stderr: "", stdout: "{}" };
      },
      async rpcHello() {
        return { ok: true, version: "0.1.22" };
      },
    });
    const hide = new HideAdapter(cfg, {
      async exec(args) {
        if (args[0] === "status" && args[1] === "--json") {
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ running: true, pid: 100, port: 42561 }) };
        }
        if (args[0] === "access" && args[1] === "status") {
          return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value: { state: "connected", level: "act" } }) };
        }
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value: { panes: [], agents: [] } }) };
      },
    });
    const herdr = new HerdrBridgeAdapter(cfg, {
      async exec(args) {
        if (args[0] === "workspace") return { exitCode: 0, stderr: "", stdout: JSON.stringify({ result: { workspaces: [] } }) };
        if (args[0] === "pane" && args[1] === "list") return { exitCode: 0, stderr: "", stdout: JSON.stringify({ result: { panes: [] } }) };
        return { exitCode: 1, stderr: "missing", stdout: "" };
      },
    });
    const store = new AutoloopStore(":memory:");
    try {
      const snap = await collectUnifiedRuntimeSnapshot({ config: cfg, store, hc, hide, herdr });
      expect(snap.schemaVersion).toBe(1);
      expect(snap.runtimes.hc.reachable).toBe(true);
      expect(snap.runtimes.hc.sessionCount).toBe(1);
      expect(snap.runtimes.hide.running).toBe(true);
      expect(snap.sessions.some((s) => s.id === "hc:t5x" && s.runtime === "hc")).toBe(true);
      expect(snap.sessions.some((s) => s.runtime === "ovis")).toBe(true);
    } finally {
      store.close();
    }
  });

  test("P2-3: createHeadlessMission builds a 3-stage dependent DAG (implement -> review -> verify) at clients=0", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-mission-"));
    try {
      const cfg = loadConfig();
      cfg.knowledge = {
        rawDir: join(tmpRoot, "raw"),
        knowledgeDir: join(tmpRoot, "knowledge"),
        reportsDir: join(tmpRoot, "reports"),
        syncToHideMemory: false,
      };
      const store = new AutoloopStore(":memory:");
      try {
        const created = createHeadlessMission(cfg, store, {
          title: "Add health endpoint",
          goal: "Implement /healthz with unit tests",
          repo: "whelp99-code/jm-omo",
          acceptanceCriteria: ["Returns 200 JSON", "Tests pass"],
          now: 1000,
        });
        expect(created.missionId).toMatch(/^msn_/);
        expect(created.parent.state).toBe("verifying");
        expect(created.nodes.implement.dependsOn).toEqual([]);
        expect(created.nodes.review.dependsOn).toEqual([created.nodes.implement.id]);
        expect(created.nodes.verify.dependsOn).toEqual([
          created.nodes.implement.id,
          created.nodes.review.id,
        ]);
        expect(created.nodes.verify.payload.shellCommand).toBe("bun test");

        const listed = listHeadlessMissions(store);
        expect(listed.length).toBe(1);
        expect(listed[0].missionId).toBe(created.missionId);
        expect(listed[0].stepsTotal).toBe(3);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("writeImprovementsFile avoids rewriting IMPROVEMENTS.md when only the sync timestamp changed", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-imp-"));
    try {
      const store = new AutoloopStore(":memory:");
      try {
        seedInitialGaps(store, 1000);
        const path = writeImprovementsFile(store, tmpRoot);
        const initial = readFileSync(path, "utf-8");
        const fakeOld = initial.replace(
          /^- 마지막 동기화\(KST\): `.*`$/m,
          "- 마지막 동기화(KST): `2026-01-01 00:00:00 KST`",
        );
        writeFileSync(path, fakeOld, "utf-8");

        // No gap data changed -> should preserve file without touching timestamp
        writeImprovementsFile(store, tmpRoot);
        expect(readFileSync(path, "utf-8")).toBe(fakeOld);

        // Actual gap change -> should update file
        store.upsertGap(
          {
            gapKey: "new-test-gap",
            category: "workflow",
            severity: "low",
            title: "Test gap",
            symptom: "sym",
            rootCause: "rc",
            option1Workaround: "w1",
            option2Requirement: "r2",
          },
          2000,
        );
        writeImprovementsFile(store, tmpRoot);
        expect(readFileSync(path, "utf-8")).toContain("new-test-gap");
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
