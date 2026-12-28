import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GhAdapter } from "../src/adapters/gh.ts";
import { HcAdapter } from "../src/adapters/hc.ts";
import { HerdrBridgeAdapter } from "../src/adapters/herdr.ts";
import { HideAdapter } from "../src/adapters/hide.ts";
import { SlackReadAdapter } from "../src/adapters/slack.ts";
import { SystemdHealthAdapter } from "../src/adapters/systemd.ts";
import { isAiCircuitOpen, updateAiCircuitState } from "../src/ai.ts";
import { loadConfig, validateConfig } from "../src/config.ts";
import { dispatchNotification } from "../src/notify.ts";
import { AutoloopOrchestrator, getKindHardTimeoutMs } from "../src/orchestrator.ts";
import { runDbMaintenance } from "../src/retention.ts";
import { createAutoloopFetchHandler } from "../src/server.ts";
import { AutoloopStore } from "../src/store.ts";

describe("Tier 1-3 production hardening: SLA watchdog, DB maintenance, HTTP control plane, notifier, AI circuit & config validation", () => {
  test("Item 1: reconcileActiveRuns kills hung hc worker once kind SLA timeout is exceeded", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-sla-"));
    try {
      const cfg = loadConfig();
      cfg.stateDir = join(tmpRoot, "state");
      cfg.knowledge = {
        rawDir: join(tmpRoot, "raw"),
        knowledgeDir: join(tmpRoot, "knowledge"),
        reportsDir: join(tmpRoot, "reports"),
        syncToHideMemory: false,
      };
      const killed: string[] = [];
      const removed: string[] = [];
      const hc = new HcAdapter(cfg, {
        async exec(args) {
          if (args[0] === "get") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({ address: "t-hung", state: "live", status: "working" }),
            };
          }
          if (args[0] === "kill") killed.push(args[1]);
          if (args[0] === "rm") removed.push(args[1]);
          return { exitCode: 0, stderr: "", stdout: "" };
        },
        async rpcHello() {
          return { ok: true, version: "0.1.22" };
        },
      });
      const hide = new HideAdapter(cfg);
      const gh = new GhAdapter(cfg, { async exec() { return { exitCode: 0, stdout: "[]", stderr: "" }; } });
      const slack = new SlackReadAdapter(cfg);
      const health = new SystemdHealthAdapter(hc);
      const store = new AutoloopStore(":memory:");
      try {
        expect(getKindHardTimeoutMs("health_incident")).toBe(120_000);
        const item = store.enqueueWorkItem({
          dedupeKey: "hung-health-1",
          track: "health",
          kind: "health_incident",
          source: "test",
          title: "Hung health worker",
          description: "test",
          maxAttempts: 2,
        }).item;
        store.acquireNextQueuedItem("owner", 600, 1000);
        store.markWorkItemRunning(item.id, "hc", 600, 1000);
        store.insertRun({
          runId: "run_hung_1",
          workItemId: item.id,
          backend: "hc",
          workerName: "al-hung",
          terminalId: "t-hung",
          hideMissionId: null,
          hideAgentId: null,
          cwd: tmpRoot,
          worktreePath: null,
          status: "running",
          exitCode: null,
          receiptPath: null,
          startedAt: 1000,
          endedAt: null,
          outputExcerpt: null,
          errorMessage: null,
        });

        const orch = new AutoloopOrchestrator({ config: cfg, store, hc, hide, gh, slack, health });
        const rec = await orch.reconcileActiveRuns(1000 + 130_000, false);
        expect(rec.reconciled).toBe(1);
        expect(killed).toEqual(["t-hung"]);
        expect(removed).toEqual(["t-hung"]);
        expect(store.listActiveRuns().length).toBe(0);
        expect(store.getWorkItem(item.id)?.state).toBe("queued");
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("Item 3: runDbMaintenance prunes old health_events/audit_log and writes online SQLite backup", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-dbmaint-"));
    try {
      const cfg = loadConfig();
      cfg.stateDir = join(tmpRoot, "state");
      cfg.dbPath = join(tmpRoot, "state", "autoloop.sqlite");
      const store = new AutoloopStore(cfg.dbPath);
      try {
        const now = Date.UTC(2026, 11, 13, 10, 0, 0);
        const oldTs = now - 40 * 24 * 3600_000;
        store.audit("old.event", "ref1", {}, oldTs);
        store.audit("new.event", "ref2", {}, now);

        const res = runDbMaintenance(store, cfg, { now, retentionDays: 30, maxBackups: 7 });
        expect(res.auditLogPruned).toBeGreaterThanOrEqual(1);
        expect(res.checkpointed).toBe(true);
        expect(res.backupPath).not.toBeNull();
        expect(existsSync(res.backupPath!)).toBe(true);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("Item 4 & 5: built-in HTTP server serves /healthz, /, /api/status, /api/owner, /api/metrics", async () => {
    const cfg = loadConfig();
    cfg.stateDir = mkdtempSync(join(tmpdir(), "autoloop-http-"));
    writeFileSync(join(cfg.stateDir, "small"), "x");
    writeFileSync(join(cfg.stateDir, "big file"), "x".repeat(5000));
    const hc = new HcAdapter(cfg, {
      async exec() { return { exitCode: 0, stdout: "{}", stderr: "" }; },
      async rpcHello() { return { ok: true, version: "0.1.22" }; },
    });
    const hide = new HideAdapter(cfg, {
      async exec() { return { exitCode: 0, stdout: JSON.stringify({ running: true }), stderr: "" }; },
    });
    const herdr = new HerdrBridgeAdapter(cfg, {
      async exec() { return { exitCode: 0, stdout: JSON.stringify({ result: { workspaces: [], panes: [] } }), stderr: "" }; },
    });
    const gh = new GhAdapter(cfg, { async exec() { return { exitCode: 0, stdout: "[]", stderr: "" }; } });
    const slack = new SlackReadAdapter(cfg);
    const health = new SystemdHealthAdapter(hc);
    const store = new AutoloopStore(":memory:");
    try {
      const orchestrator = new AutoloopOrchestrator({ config: cfg, store, hc, hide, gh, slack, health, herdr });
      const handler = createAutoloopFetchHandler({ config: cfg, store, hc, hide, herdr, orchestrator });

      const healthz = await handler(new Request("http://127.0.0.1:4190/healthz"));
      expect(healthz.status).toBe(200);
      expect((await healthz.json() as { ok: boolean }).ok).toBe(true);

      const html = await handler(new Request("http://127.0.0.1:4190/"));
      expect(html.status).toBe(200);
      expect(await html.text()).toContain("Autoloop Bridge — Live Control Plane");

      const status = await handler(new Request("http://127.0.0.1:4190/api/status"));
      expect(status.status).toBe(200);
      expect((await status.json() as { maxConcurrentExecutions: number }).maxConcurrentExecutions).toBe(cfg.maxConcurrentExecutions);

      const metrics = await handler(new Request("http://127.0.0.1:4190/api/metrics"));
      expect(metrics.status).toBe(200);
      expect((await metrics.json() as { diskTop: Array<{ name: string; bytes: number }> }).diskTop).toMatchObject([
        { name: "big file", bytes: 5000 },
        { name: "small", bytes: 1 },
      ]);
    } finally {
      store.close();
      rmSync(cfg.stateDir, { recursive: true, force: true });
    }
  });

  test("Item 6: dispatchNotification deduplicates within cooldown and writes notifications.jsonl", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-notify-"));
    try {
      const cfg = loadConfig();
      cfg.stateDir = join(tmpRoot, "state");
      const store = new AutoloopStore(":memory:");
      try {
        const r1 = dispatchNotification(
          cfg,
          store,
          { key: "health:test", severity: "warn", title: "Test Alert", body: "1 unhealthy", cooldownMs: 60_000 },
          10_000,
        );
        expect(r1.sent).toBe(true);
        expect(existsSync(r1.logPath)).toBe(true);
        expect(readFileSync(r1.logPath, "utf-8")).toContain("Test Alert");

        const r2 = dispatchNotification(
          cfg,
          store,
          { key: "health:test", severity: "warn", title: "Test Alert", body: "1 unhealthy", cooldownMs: 60_000 },
          20_000,
        );
        expect(r2.sent).toBe(false);
        expect(r2.reason).toBe("suppressed_cooldown");
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("Item 7 & 8: AI circuit breaker opens after threshold and validateConfig catches broken configs", () => {
    let st = null;
    for (let i = 0; i < 5; i++) {
      st = updateAiCircuitState(st, { ok: false, latencyMs: 500, error: "timeout" }, { now: 10_000, failureThreshold: 5, cooldownMs: 60_000 });
    }
    expect(isAiCircuitOpen(st, 15_000)).toBe(true);
    expect(isAiCircuitOpen(st, 75_000)).toBe(false);

    st = updateAiCircuitState(st, { ok: true, latencyMs: 200 }, { now: 80_000 });
    expect(st.consecutiveFailures).toBe(0);
    expect(isAiCircuitOpen(st, 80_000)).toBe(false);

    const valid = validateConfig(loadConfig());
    expect(valid.ok).toBe(true);
    const invalid = validateConfig({ tickIntervalSeconds: 1, maxConcurrentExecutions: 0 });
    expect(invalid.ok).toBe(false);
    expect(invalid.errors.length).toBeGreaterThanOrEqual(4);
  });
});
