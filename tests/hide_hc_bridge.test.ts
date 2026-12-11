import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GhAdapter } from "../src/adapters/gh.ts";
import { HcAdapter } from "../src/adapters/hc.ts";
import { HideAdapter, redactHideSecrets } from "../src/adapters/hide.ts";
import { SlackReadAdapter } from "../src/adapters/slack.ts";
import { SystemdHealthAdapter } from "../src/adapters/systemd.ts";
import { loadConfig } from "../src/config.ts";
import { recordBridgeRuntimeGaps, renderImprovementsMarkdown, seedInitialGaps } from "../src/improvements.ts";
import { AutoloopOrchestrator } from "../src/orchestrator.ts";
import { AutoloopStore } from "../src/store.ts";

describe("Hide adapter & Improvement gap tracker", () => {
  test("redacts tokens and handles access_not_connected without failing bridge", async () => {
    expect(redactHideSecrets("http://127.0.0.1:42561/#token=secret123")).toBe(
      "http://127.0.0.1:42561/#token=<REDACTED>",
    );

    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-hide-test-"));
    const toolHome = join(tmpRoot, "tool-home");
    try {
      writeFileSync(
        join(tmpRoot, "core-state.json"),
        JSON.stringify({ workspace_registrations: [{ path: tmpRoot }] }),
        "utf-8",
      );
      const cfg = loadConfig();
      cfg.hide.stateDir = tmpRoot;
      cfg.hide.toolHomeDir = toolHome;
      let accessLevel: "not_connected" | "act" = "not_connected";
      const capturedEnvs: Record<string, string>[] = [];

      const hide = new HideAdapter(cfg, {
        async exec(args, opts) {
          capturedEnvs.push(opts.env);
          if (args[0] === "status" && args[1] === "--json") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ running: true, pid: 1234, port: 42561, url: "http://127.0.0.1:42561/#token=abc" }),
            };
          }
          if (args[0] === "status") {
            return { exitCode: 0, stderr: "", stdout: "Hide is running pid 1234 port 42561 idle 600s remaining" };
          }
          if (args[0] === "access" && args[1] === "status") {
            if (accessLevel === "act") {
              return {
                exitCode: 0,
                stderr: "",
                stdout: JSON.stringify({ ok: true, value: { state: "connected", id: "tool1", name: "autoloop-bridge", level: "act" } }),
              };
            }
            return {
              exitCode: 2,
              stderr: "access_not_connected",
              stdout: JSON.stringify({ ok: false, error: { code: "access_not_connected", message: "Run hide access request" } }),
            };
          }
          if (args[0] === "access" && args[1] === "list") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, value: { connections: [{ name: "autoloop-bridge", level: "act" }] } }),
            };
          }
          if (args[0] === "ps") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                value: {
                  panes: [{ pane: "h1:p1", agent: { id: "agent-41", state: "going" } }],
                  agents: [{ id: "agent-3", state: "ended" }],
                },
              }),
            };
          }
          if (args[0] === "access" && args[1] === "request") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, value: { state: "pending", id: "req1", name: "autoloop-bridge" } }),
            };
          }
          if (args[0] === "agent" && args[1] === "spawn") {
            expect(args).toContain("--branch");
            expect(args).toContain("--json");
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ ok: true, value: { spawn: { id: "spn-1", child: "agent-42" } } }),
            };
          }
          if (args[0] === "agent" && args[1] === "show") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                value: { id: "agent-42", runtime: "ended", state: { activity: "stopped", lifecycle: "ended", waiting: null } },
              }),
            };
          }
          if (args[0] === "agent" && args[1] === "read") {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value: { text: "HIDE_DONE" } }) };
          }
          if (args[0] === "agent" && args[1] === "end") {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value: { id: "agent-42" } }) };
          }
          if (args[0] === "memory" && args[1] === "add") {
            return {
              exitCode: 2,
              stderr: "access_needs_agent",
              stdout: JSON.stringify({ ok: false, reason: "access_needs_agent", next_action: "Only an agent in a Hide pane runs this" }),
            };
          }
          return { exitCode: 1, stderr: "", stdout: "" };
        },
      });

      const snapBefore = await hide.snapshot();
      expect(snapBefore.running).toBe(true);
      expect(snapBefore.accessState).toBe("not_connected");
      expect(capturedEnvs[0]?.HOME).toBe(toolHome);
      expect(capturedEnvs[0]?.HIDE_STATE_DIR).toBe(tmpRoot);

      const req = await hide.requestAccess("autoloop-bridge");
      expect(req.ok).toBe(true);
      expect(req.state).toBe("pending");

      accessLevel = "act";
      const snapAfter = await hide.snapshot();
      expect(snapAfter.accessState).toBe("connected_act");
      expect(snapAfter.liveAgentCount).toBe(1);

      const spawned = await hide.spawnAgent({
        repoPath: tmpRoot,
        name: "al-test",
        intent: "it-1",
        kind: "claude",
        briefFile: join(tmpRoot, "brief.md"),
        branch: "autoloop/test",
      });
      expect(spawned.ok).toBe(true);
      expect(spawned.agentId).toBe("agent-42");

      const shown = await hide.agentShow("agent-42");
      expect(shown.ok).toBe(true);
      expect(shown.lifecycle).toBe("ended");
      const read = await hide.agentRead("agent-42");
      expect(read.text).toBe("HIDE_DONE");
      expect((await hide.agentEnd("agent-42")).ok).toBe(true);

      const mem = await hide.addMemory(tmpRoot, "test note");
      expect(mem.ok).toBe(false);
      expect(mem.detail).toContain("access_needs_agent");

      const store = new AutoloopStore(":memory:");
      try {
        seedInitialGaps(store, 1000);
        recordBridgeRuntimeGaps(store, snapAfter, true, 2000);
        const gaps = store.listGaps();
        expect(gaps.length).toBeGreaterThanOrEqual(8);
        const md = renderImprovementsMarkdown(store);
        expect(md).toContain("GAP-001");
        expect(md).toContain("GAP-008");
        expect(md).toContain("GAP-010");
        expect(md).toContain("Option 2 Requirement");
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("orchestrator dispatches and reconciles preferHide work items when connected_act", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-hide-orch-"));
    try {
      writeFileSync(
        join(tmpRoot, "core-state.json"),
        JSON.stringify({ workspace_registrations: [{ path: tmpRoot }] }),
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
        syncToHideMemory: true,
      };
      cfg.hide.stateDir = tmpRoot;
      cfg.hide.toolHomeDir = join(tmpRoot, "tool-home");
      cfg.agentBackend.hidePreferredWhenConnected = true;
      cfg.github.enabled = false;
      cfg.backlog.enabled = false;
      cfg.health.enabled = false;
      cfg.hub.enabled = false;

      let ended = false;
      let spawnArgs: string[] = [];
      const hide = new HideAdapter(cfg, {
        async exec(args) {
          if (args[0] === "status" && args[1] === "--json") {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ running: true, pid: 1234, port: 42561 }) };
          }
          if (args[0] === "status") {
            return { exitCode: 0, stderr: "", stdout: "Hide is running pid 1234 port 42561 idle 600s remaining" };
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
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value: { spawn: { id: "spn-9", child: "agent-99" } } }) };
          }
          if (args[0] === "agent" && args[1] === "show") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                ok: true,
                value: { id: "agent-99", runtime: "ended", state: { activity: "stopped", lifecycle: "ended", waiting: null } },
              }),
            };
          }
          if (args[0] === "agent" && args[1] === "read") {
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value: { text: "HIDE_ORCH_OUTPUT" } }) };
          }
          if (args[0] === "agent" && args[1] === "end") {
            ended = true;
            return { exitCode: 0, stderr: "", stdout: JSON.stringify({ ok: true, value: { id: "agent-99" } }) };
          }
          if (args[0] === "memory" && args[1] === "add") {
            return { exitCode: 2, stderr: "", stdout: JSON.stringify({ ok: false, reason: "access_needs_agent", next_action: "pane agent only" }) };
          }
          return { exitCode: 0, stderr: "", stdout: "{}" };
        },
      });

      const hc = new HcAdapter(cfg, {
        async run() {
          return { ok: true, exitCode: 0, stdout: "{}", stderr: "" };
        },
        async rpcHello() {
          return { ok: true, version: "0.1.22" };
        },
      });
      const gh = new GhAdapter(cfg, { async exec() { return { exitCode: 0, stderr: "", stdout: "[]" }; } });
      const slack = new SlackReadAdapter(cfg);
      const health = new SystemdHealthAdapter(hc);
      const store = new AutoloopStore(":memory:");
      try {
        const { item } = store.enqueueWorkItem({
          dedupeKey: "hide-pref-test",
          track: "backlog",
          kind: "backlog_task",
          source: "test",
          title: "Execute via Hide Act",
          description: "Run inside Hide pane",
          payload: { preferHide: true, cwd: tmpRoot },
          priority: 95,
        });
        const orchestrator = new AutoloopOrchestrator({ config: cfg, store, hc, hide, gh, slack, health });
        const tickRes = await orchestrator.tick({ now: 10_000 });
        expect(tickRes.hide.accessState).toBe("connected_act");
        expect(tickRes.dispatched).toBe(1);

        const done = store.getWorkItem(item.id)!;
        expect(done.state).toBe("completed");
        expect(done.executionBackend).toBe("hide");
        expect(spawnArgs).toContain("codex");
        expect(ended).toBe(false); // runtime was already "ended"
        expect(store.listKnowledgeNotes(10).length).toBe(1);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("reconcileActiveRuns closes stale runs for terminal items and vanished hc terminals without receipts", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-hc-zombie-"));
    try {
      const cfg = loadConfig();
      cfg.workspaceRoot = tmpRoot;
      cfg.stateDir = join(tmpRoot, "state");
      cfg.knowledge = {
        rawDir: join(tmpRoot, "raw"),
        knowledgeDir: join(tmpRoot, "knowledge"),
        reportsDir: join(tmpRoot, "reports"),
        syncToHideMemory: false,
      };
      const hc = new HcAdapter(cfg, {
        async exec() {
          // hc get returns non-zero (terminal vanished)
          return { exitCode: 1, stdout: "", stderr: "not found" };
        },
        async rpcHello() {
          return { ok: true, version: "0.1.22" };
        },
      });
      const hide = new HideAdapter(cfg);
      const gh = new GhAdapter(cfg, { async exec() { return { exitCode: 0, stderr: "", stdout: "[]" }; } });
      const slack = new SlackReadAdapter(cfg);
      const health = new SystemdHealthAdapter(hc);
      const store = new AutoloopStore(":memory:");
      try {
        // Case 1: work item already cancelled, but work_runs still running
        const cancelled = store.enqueueWorkItem({
          dedupeKey: "zombie-cancelled",
          track: "github",
          kind: "pr_inspect",
          source: "test",
          title: "Already cancelled item",
          description: "test",
        }).item;
        store.finishWorkItem(cancelled.id, "cancelled", { summary: "cancelled by operator" }, 1000);
        store.insertRun({
          runId: "run_zombie_1",
          workItemId: cancelled.id,
          backend: "hc",
          workerName: "al-z1",
          terminalId: "t-gone-1",
          hideMissionId: null,
          hideAgentId: null,
          cwd: tmpRoot,
          worktreePath: null,
          status: "running",
          exitCode: null,
          receiptPath: join(tmpRoot, "missing-1.json"),
          startedAt: 1000,
          endedAt: null,
          outputExcerpt: null,
          errorMessage: null,
        });

        // Case 2: work item still running, hc terminal vanished with no receipt while hc is reachable
        const vanished = store.enqueueWorkItem({
          dedupeKey: "zombie-vanished",
          track: "backlog",
          kind: "backlog_task",
          source: "test",
          title: "Vanished hc worker",
          description: "test",
          maxAttempts: 2,
        }).item;
        store.acquireNextQueuedItem("test-owner", 600, 1000);
        store.markWorkItemRunning(vanished.id, "hc", 600, 1000);
        store.insertRun({
          runId: "run_zombie_2",
          workItemId: vanished.id,
          backend: "hc",
          workerName: "al-z2",
          terminalId: "t-gone-2",
          hideMissionId: null,
          hideAgentId: null,
          cwd: tmpRoot,
          worktreePath: null,
          status: "running",
          exitCode: null,
          receiptPath: join(tmpRoot, "missing-2.json"),
          startedAt: 1000,
          endedAt: null,
          outputExcerpt: null,
          errorMessage: null,
        });

        expect(store.listActiveRuns().length).toBe(2);
        const orchestrator = new AutoloopOrchestrator({ config: cfg, store, hc, hide, gh, slack, health });
        const rec = await orchestrator.reconcileActiveRuns(5000, false);
        expect(rec.reconciled).toBe(2);
        expect(store.listActiveRuns().length).toBe(0);
        expect(store.getWorkItem(cancelled.id)?.state).toBe("cancelled");
        expect(store.getWorkItem(vanished.id)?.state).toBe("queued");
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
