import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { HcAdapter } from "../src/adapters/hc.ts";
import { SystemdHealthAdapter } from "../src/adapters/systemd.ts";
import { loadConfig } from "../src/config.ts";
import { AutoloopStore } from "../src/store.ts";
import { runHealthSweep } from "../src/tracks/health.ts";

describe("Track 3 Health Check & Bounded Auto-Recovery", () => {
  test("requires consecutive failures, respects sentinel suppression, and caps restarts in window", async () => {
    const tmpDir = `${tmpdir()}/autoloop-health-test-${crypto.randomUUID().slice(0, 8)}`;
    mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    const sentinel = `${tmpDir}/recovery-hided.disabled`;

    const cfg = loadConfig();
    cfg.health.disableGlobalSentinel = `${tmpDir}/recovery.disabled`;
    cfg.health.consecutiveFailuresBeforeRecover = 2;
    cfg.health.cooldownSeconds = 60;
    cfg.health.maxRestartsInWindow = 2;
    cfg.health.restartBudgetWindowSeconds = 1800;
    cfg.health.targets = [
      {
        id: "hided",
        kind: "systemd_unit",
        unit: "hided.service",
        owner: "autoloop-owned",
        autoRestart: true,
        disableSentinel: sentinel,
      },
    ];

    let restarts: string[] = [];
    let active = "failed";

    const hc = new HcAdapter(cfg);
    const adapter = new SystemdHealthAdapter(hc, {
      async exec(args) {
        if (args[0] === "show") {
          return { exitCode: 0, stderr: "", stdout: `${active}\ndead\n0\n0\n` };
        }
        if (args[0] === "restart") {
          restarts.push(args[1]);
          return { exitCode: 0, stderr: "", stdout: "" };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
      async checkHttp() {
        return { ok: true, status: 200, detail: "http 200" };
      },
      async checkUnixSocket() {
        return { ok: true, detail: "socket reachable" };
      },
    });

    const store = new AutoloopStore(":memory:");
    try {
      // Check 1 -> degraded, 0 restarts yet
      let r = await runHealthSweep(cfg, store, adapter, 100_000);
      expect(r.recoveriesAttempted).toBe(0);
      expect(restarts.length).toBe(0);

      // Check 2 -> 2 consecutive failures -> restart #1
      r = await runHealthSweep(cfg, store, adapter, 110_000);
      expect(r.recoveriesAttempted).toBe(1);
      expect(restarts.length).toBe(1);

      // Inside cooldown (130s < 110s + 60s) -> skipped restart
      r = await runHealthSweep(cfg, store, adapter, 130_000);
      expect(r.recoveriesAttempted).toBe(0);

      // After cooldown -> restart #2 (now hits maxRestarts=2)
      r = await runHealthSweep(cfg, store, adapter, 200_000);
      expect(r.recoveriesAttempted).toBe(1);

      // Budget exhausted after cooldown -> escalates incident, does NOT storm-restart
      r = await runHealthSweep(cfg, store, adapter, 300_000);
      expect(r.recoveriesAttempted).toBe(0);
      expect(r.escalatedIncidents).toBe(1);
      expect(store.listWorkItems({ track: "health" }).length).toBe(1);

      // Sentinel present -> suppressed
      writeFileSync(sentinel, "disabled\n", "utf-8");
      r = await runHealthSweep(cfg, store, adapter, 400_000);
      expect(store.getHealthTarget("hided")?.lastStatus).toBe("suppressed");
    } finally {
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("treats masked systemd units as suppressed without escalating incidents", async () => {
    const cfg = loadConfig();
    cfg.health.disableGlobalSentinel = "/nonexistent-sentinel";
    cfg.health.consecutiveFailuresBeforeRecover = 1;
    cfg.health.targets = [
      {
        id: "omonyang-slack-listen",
        kind: "systemd_unit",
        unit: "omonyang-slack-listen.service",
        owner: "legacy-bot",
        autoRestart: false,
      },
    ];

    const hc = new HcAdapter(cfg);
    const adapter = new SystemdHealthAdapter(hc, {
      async exec(args) {
        if (args[0] === "show") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: "LoadState=masked\nActiveState=inactive\nSubState=dead\nMainPID=0\nNRestarts=0\n",
          };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
      async checkHttp() {
        return { ok: true, status: 200, detail: "http 200" };
      },
      async checkUnixSocket() {
        return { ok: true, detail: "socket reachable" };
      },
    });

    const store = new AutoloopStore(":memory:");
    try {
      const r = await runHealthSweep(cfg, store, adapter, 100_000);
      expect(r.unhealthy).toBe(0);
      expect(r.escalatedIncidents).toBe(0);
      expect(store.getHealthTarget("omonyang-slack-listen")?.lastStatus).toBe("suppressed");
      expect(store.getHealthTarget("omonyang-slack-listen")?.lastDetail).toContain("masked");
    } finally {
      store.close();
    }
  });
});
