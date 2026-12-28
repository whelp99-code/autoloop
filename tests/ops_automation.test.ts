import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HcAdapter } from "../src/adapters/hc.ts";
import { SystemdHealthAdapter } from "../src/adapters/systemd.ts";
import { loadConfig } from "../src/config.ts";
import { createRollbackFirstDeployPipeline } from "../src/deploy-pipeline.ts";
import { generateDailyDigest, maybeWriteDailyDigest } from "../src/digest.ts";
import { compactKnowledgeNotes } from "../src/knowledge.ts";
import { applyOwnerDecision, listOwnerDecisions, parseOwnerTargetRef } from "../src/owner.ts";
import { runStateRetention } from "../src/retention.ts";
import { AutoloopStore } from "../src/store.ts";

describe("Operations improvements & new automations", () => {
  test("HcAdapter.ping retries once on transient socket failure and succeeds", async () => {
    const cfg = loadConfig();
    let calls = 0;
    const hc = new HcAdapter(cfg, {
      async exec() {
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async rpcHello() {
        calls++;
        if (calls === 1) return { ok: false, error: "transient ECONNREFUSED" };
        return { ok: true, version: "0.1.22" };
      },
    });
    const res = await hc.ping({ retries: 1, retryDelayMs: 5 });
    expect(res.ok).toBe(true);
    expect(res.version).toBe("0.1.22");
    expect(calls).toBe(2);
  });

  test("runStateRetention rotates oversized daemon.log and gzip-compresses old RAW events", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-ret-"));
    try {
      const cfg = loadConfig();
      cfg.stateDir = join(tmpRoot, "state");
      cfg.knowledge.rawDir = join(tmpRoot, "state", "raw");
      mkdirSync(join(cfg.stateDir, "logs"), { recursive: true });
      mkdirSync(join(cfg.knowledge.rawDir, "wl_old"), { recursive: true });
      mkdirSync(join(cfg.knowledge.rawDir, "wl_new"), { recursive: true });

      const logPath = join(cfg.stateDir, "logs", "daemon.log");
      writeFileSync(logPath, "x".repeat(2048), "utf-8");

      const oldEvents = join(cfg.knowledge.rawDir, "wl_old", "events.jsonl");
      const newEvents = join(cfg.knowledge.rawDir, "wl_new", "events.jsonl");
      writeFileSync(oldEvents, '{"event":"old"}\n'.repeat(50), "utf-8");
      writeFileSync(newEvents, '{"event":"new"}\n', "utf-8");
      const oldTime = new Date(Date.now() - 20 * 24 * 3600_000);
      utimesSync(oldEvents, oldTime, oldTime);

      const res = runStateRetention(cfg, { maxLogBytes: 1024, rawCompressAfterDays: 14 });
      expect(res.logRotated).toBe(true);
      expect(existsSync(`${logPath}.1`)).toBe(true);
      expect(readFileSync(logPath, "utf-8")).toBe("");
      expect(res.rawCompressed).toBe(1);
      expect(existsSync(`${oldEvents}.gz`)).toBe(true);
      expect(existsSync(oldEvents)).toBe(false);
      expect(existsSync(newEvents)).toBe(true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("SystemdHealthAdapter probes http_endpoint targets with acceptedHttpStatuses", async () => {
    const cfg = loadConfig();
    const hc = new HcAdapter(cfg);
    const health = new SystemdHealthAdapter(hc, {
      async exec() {
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async checkHttp(url) {
        if (url.includes(":3010")) return { ok: false, status: 401, detail: "http 401" };
        if (url.includes(":8765")) return { ok: true, status: 200, detail: "http 200" };
        return { ok: false, status: 503, detail: "http 503" };
      },
      async checkUnixSocket() {
        return { ok: true, detail: "ok" };
      },
    });

    const mail = await health.probeTarget(
      {
        id: "product-mail-intelligence",
        kind: "http_endpoint",
        httpUrl: "http://127.0.0.1:3010/health",
        acceptedHttpStatuses: [200, 401],
        owner: "product-service",
        autoRestart: false,
      },
      "/nonexistent",
    );
    expect(mail.healthy).toBe(true);

    const broken = await health.probeTarget(
      {
        id: "product-broken",
        kind: "http_endpoint",
        httpUrl: "http://127.0.0.1:9999/health",
        owner: "product-service",
        autoRestart: false,
      },
      "/nonexistent",
    );
    expect(broken.healthy).toBe(false);
  });

  test("owner decision CLI helpers list blocked owner items and apply approve/hold cleanly", async () => {
    const cfg = loadConfig();
    const store = new AutoloopStore(":memory:");
    try {
      const item = store.enqueueWorkItem({
        dedupeKey: "owner-test-79",
        track: "github",
        kind: "owner_decision",
        source: "github",
        repo: "whelp99-code/ai-crm-project-manager",
        targetRef: "issue#79",
        title: "[대표 결정] CRM #79",
        description: "desc",
        payload: { url: "https://github.com/whelp99-code/ai-crm-project-manager/issues/79" },
        initialState: "blocked",
      }).item;
      store.finishWorkItem(item.id, "blocked", { summary: "Owner decision required (production_ops)" });

      const list = listOwnerDecisions(store);
      expect(list.length).toBe(1);
      expect(list[0].targetRef).toBe("issue#79");

      const parsed = parseOwnerTargetRef(cfg, "ai-crm-project-manager#79");
      expect(parsed).toEqual({ repo: "whelp99-code/ai-crm-project-manager", number: 79, kind: "issue" });

      const dry = await applyOwnerDecision(cfg, store, {
        action: "approve",
        target: "ai-crm-project-manager#79",
        scope: "테스트 및 PR 작성만 승인",
        dryRun: true,
      });
      expect(dry.ok).toBe(true);
      expect(dry.commands.length).toBe(2);
      expect(dry.commands[0]).toContain("[대표 승인 범위]\n테스트 및 PR 작성만 승인");
      expect(dry.commands[1]).toContain("owner-approved");

      const ran: string[][] = [];
      const live = await applyOwnerDecision(cfg, store, {
        action: "hold",
        target: "whelp99-code/Orca-JARVIS#129",
        reason: "다음 주 배포 예정",
        runner: {
          async exec(args) {
            ran.push(args);
            return { exitCode: 0, stdout: "ok", stderr: "" };
          },
        },
      });
      expect(live.ok).toBe(true);
      expect(ran.length).toBe(2);
      expect(ran[1]).toContain("hold");
    } finally {
      store.close();
    }
  });

  test("generateDailyDigest and maybeWriteDailyDigest produce once-per-KST-day markdown reports", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-digest-"));
    try {
      const cfg = loadConfig();
      cfg.stateDir = join(tmpRoot, "state");
      cfg.knowledge.reportsDir = join(tmpRoot, "state", "reports");
      const store = new AutoloopStore(":memory:");
      try {
        const now = Date.UTC(2026, 11, 13, 6, 0, 0); // 2026-12-13 15:00 KST
        const first = await maybeWriteDailyDigest(cfg, store, now);
        expect(first).not.toBeNull();
        expect(first?.dateKst).toBe("2026-12-13");
        expect(existsSync(first!.reportPath)).toBe(true);
        expect(readFileSync(first!.reportPath, "utf-8")).toContain("# Autoloop Daily Operations Digest");

        // Second call same KST day -> skipped
        const second = await maybeWriteDailyDigest(cfg, store, now + 60_000);
        expect(second).toBeNull();

        // Explicit generate always writes
        const explicit = await generateDailyDigest(cfg, store, now + 60_000);
        expect(explicit.reportPath).toBe(first!.reportPath);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("createRollbackFirstDeployPipeline enforces fail-closed dry-run unless approved & allowlisted", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-deploy-"));
    try {
      const cfg = loadConfig();
      cfg.knowledge.rawDir = join(tmpRoot, "raw");
      const store = new AutoloopStore(":memory:");
      try {
        const dry = createRollbackFirstDeployPipeline(cfg, store, {
          service: "second-brain-web",
          repo: "whelp99-code/second-brain-app",
          approved: false,
          now: 1000,
        });
        expect(dry.approved).toBe(false);
        expect(String(dry.stages.apply.payload.shellCommand)).toContain("DRY_RUN");
        expect(dry.stages.postVerify.dependsOn.length).toBe(3);

        const nonAllowlisted = createRollbackFirstDeployPipeline(cfg, store, {
          service: "price-live-filing",
          approved: true,
          now: 2000,
        });
        expect(nonAllowlisted.approved).toBe(false);

        const approved = createRollbackFirstDeployPipeline(cfg, store, {
          service: "autoloop-bridge",
          approved: true,
          now: 3000,
        });
        expect(approved.approved).toBe(true);
        expect(String(approved.stages.apply.payload.shellCommand)).toContain("systemctl --user restart autoloop-bridge.service");
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("compactKnowledgeNotes deduplicates repetitive outcome summaries per topic", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "autoloop-kb-compact-"));
    try {
      const cfg = loadConfig();
      cfg.knowledge.knowledgeDir = join(tmpRoot, "knowledge");
      const store = new AutoloopStore(":memory:");
      try {
        const dupBody = [
          "### [2026-12-13 10:00:00 KST] Incident A (completed)",
          "- **Item**: `wl_11111111-111` · **Target**: `t`",
          "- **Outcome Summary**: Captured diagnostic receipt for target",
          "",
          "### [2026-12-13 09:30:00 KST] Incident B (completed)",
          "- **Item**: `wl_22222222-222` · **Target**: `t`",
          "- **Outcome Summary**: Captured diagnostic receipt for target",
          "",
          "### [2026-12-13 09:00:00 KST] Distinct event (completed)",
          "- **Item**: `wl_33333333-333` · **Target**: `t`",
          "- **Outcome Summary**: Service restarted cleanly",
        ].join("\n");
        store.upsertKnowledgeNote({
          topicKey: "health:health:health_incident",
          title: "Health patterns",
          repo: null,
          summary: "Captured diagnostic receipt for target",
          contentMd: dupBody,
        });

        const res = compactKnowledgeNotes(cfg, store);
        expect(res.topicsCompacted).toBe(1);
        expect(res.entriesRemoved).toBe(1);
        const updated = store.getKnowledgeNote("health:health:health_incident")!;
        expect(updated.contentMd).toContain("wl_11111111-111");
        expect(updated.contentMd).not.toContain("wl_22222222-222");
        expect(updated.contentMd).toContain("wl_33333333-333");
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
