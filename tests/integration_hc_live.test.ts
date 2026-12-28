import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { GhAdapter } from "../src/adapters/gh.ts";
import { HcAdapter } from "../src/adapters/hc.ts";
import { HideAdapter } from "../src/adapters/hide.ts";
import { SlackReadAdapter } from "../src/adapters/slack.ts";
import { SystemdHealthAdapter } from "../src/adapters/systemd.ts";
import { loadConfig } from "../src/config.ts";
import { AutoloopOrchestrator } from "../src/orchestrator.ts";
import { AutoloopStore } from "../src/store.ts";

// Starts a real terminal in the shared hc core, so it runs only when asked for.
describe.skipIf(process.env.AUTOLOOP_LIVE_HC !== "1")("Live herdr-core (hc) integration", () => {
  test("dispatches real backlog task through hc terminal and collects completion receipt", async () => {
    const tmpBase = `/home/jm/.bot-tmp/autoloop-hc-live-${crypto.randomUUID().slice(0, 8)}`;
    mkdirSync(join(tmpBase, "inbox"), { recursive: true, mode: 0o700 });

    const cfg = loadConfig();
    cfg.workspaceRoot = tmpBase;
    cfg.stateDir = join(tmpBase, "state");
    cfg.dbPath = join(tmpBase, "state", "test.sqlite");
    cfg.knowledge = {
      rawDir: join(tmpBase, "state", "raw"),
      knowledgeDir: join(tmpBase, "knowledge"),
      reportsDir: join(tmpBase, "state", "reports"),
      syncToHideMemory: false,
    };
    cfg.backlog.folder = {
      inboxDir: join(tmpBase, "inbox"),
      inProgressDir: join(tmpBase, "in_progress"),
      doneDir: join(tmpBase, "done"),
      blockedDir: join(tmpBase, "blocked"),
    };
    cfg.backlog.slack.enabled = false;
    cfg.backlog.externalBacklogSnapshots = [];
    cfg.github.enabled = false;
    cfg.health.enabled = false;
    cfg.hub.enabled = false;
    cfg.hide.autoRequestAccess = false;

    const hc = new HcAdapter(cfg);
    const ping = await hc.ping();
    expect(ping.ok).toBe(true);

    const store = new AutoloopStore(cfg.dbPath);
    const hide = new HideAdapter(cfg);
    const gh = new GhAdapter(cfg, {
      async exec() {
        return { exitCode: 0, stderr: "", stdout: "[]" };
      },
    });
    const slack = new SlackReadAdapter(cfg);
    const health = new SystemdHealthAdapter(hc);
    const orchestrator = new AutoloopOrchestrator({ config: cfg, store, hc, hide, gh, slack, health });

    try {
      // Point test worker subprocess at this temp DB via AUTOLOOP_DB_PATH check: enqueue a folder task with deterministic echo
      const taskFile = join(cfg.backlog.folder.inboxDir, "smoke.json");
      await Bun.write(
        taskFile,
        JSON.stringify({
          title: "Live hc integration check",
          shellCommand: "echo LIVE_HC_INTEGRATION_OK",
          priority: 99,
        }),
      );

      // Pass AUTOLOOP_DB_PATH via config into worker; worker calls loadConfig() which respects AUTOLOOP_DB_PATH env
      const firstTick = await orchestrator.tick();
      expect(firstTick.hcReachable).toBe(true);
      expect(firstTick.backlogEnqueued).toBe(1);
      expect(firstTick.dispatched).toBe(1);

      // Poll reconcile until hc worker finishes (usually <1.5s)
      let doneItem = store.listWorkItems({ track: "backlog" })[0];
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && doneItem.state !== "completed" && doneItem.state !== "failed") {
        await new Promise((r) => setTimeout(r, 300));
        await orchestrator.reconcileActiveRuns();
        doneItem = store.getWorkItem(doneItem.id)!;
      }

      expect(doneItem.state).toBe("completed");
      expect(doneItem.evidencePath).toBeTruthy();
      expect(existsSync(doneItem.evidencePath!)).toBe(true);
      const md = readFileSync(doneItem.evidencePath!, "utf-8");
      expect(md).toContain("LIVE_HC_INTEGRATION_OK");
      expect(existsSync(join(cfg.knowledge.rawDir, doneItem.id))).toBe(true);
      expect(existsSync(join(import.meta.dir, "..", "state", "raw", doneItem.id))).toBe(false);
      expect(existsSync(join(cfg.backlog.folder.doneDir, `${firstTick.startedAt}-smoke.json`))).toBe(true);
    } finally {
      const ownNames = store.listWorkItems({ limit: 100 }).map((item) => `al-${item.id.slice(-8)}-`);
      for (const term of await hc.listTerminals(true)) {
        if (ownNames.some((name) => term.name?.startsWith(name))) {
          await hc.remove(term.address);
        }
      }
      store.close();
      rmSync(tmpBase, { recursive: true, force: true });
    }
  }, 20_000);
});
