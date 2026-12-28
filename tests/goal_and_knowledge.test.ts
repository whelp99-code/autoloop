import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HideAdapter } from "../src/adapters/hide.ts";
import { buildAiCliArgs, isOmoBinary, stripOmoBalanceBanner } from "../src/ai.ts";
import { loadConfig } from "../src/config.ts";
import { syncTemplatesToHerdrCore } from "../src/hub.ts";
import {
  appendRawRecord,
  buildKnowledgeContextSnippet,
  distillKnowledgeFromItem,
  recordInlineHubTurn,
} from "../src/knowledge.ts";
import { AutoloopStore } from "../src/store.ts";
import { extractPlannedStepsFromText, submitNaturalGoal, synthesizeCompletedGoals } from "../src/tracks/goal.ts";

describe("Goal decomposition, DAG scheduling, RAW archive & Knowledge distillation", () => {
  test("decomposes goal into dependent steps, preserves RAW, distills knowledge, and synthesizes report", async () => {
    const tmpBase = `${tmpdir()}/autoloop-goal-test-${crypto.randomUUID().slice(0, 8)}`;
    mkdirSync(tmpBase, { recursive: true, mode: 0o700 });

    const cfg = loadConfig();
    cfg.workspaceRoot = tmpBase;
    cfg.stateDir = join(tmpBase, "state");
    cfg.dbPath = join(tmpBase, "state", "goal.sqlite");
    cfg.knowledge = {
      rawDir: join(tmpBase, "state", "raw"),
      knowledgeDir: join(tmpBase, "knowledge"),
      reportsDir: join(tmpBase, "state", "reports"),
      syncToHideMemory: false,
    };

    const store = new AutoloopStore(cfg.dbPath);
    const hide = new HideAdapter(cfg);

    try {
      const planned = await submitNaturalGoal(cfg, store, "Inspect parser edge cases and add test", {
        repo: "whelp99-code/demo",
        source: "test_ask",
        now: 10_000,
        planner: {
          async plan() {
            return {
              ok: true,
              output: JSON.stringify({
                steps: [
                  { role: "research", title: "Inspect parser", prompt: "Read parser.ts", dependsOnSteps: [] },
                  { role: "implement", title: "Patch edge case", prompt: "Fix null handling", dependsOnSteps: [0] },
                  { role: "verify", title: "Verify tests", prompt: "Run bun test", dependsOnSteps: [1] },
                ],
              }),
            };
          },
        },
      });

      expect(planned.usedAiPlanner).toBe(true);
      expect(planned.parent.state).toBe("verifying");
      expect(planned.steps.length).toBe(3);
      expect(planned.steps[1].dependsOn).toEqual([planned.steps[0].id]);
      expect(planned.steps[2].dependsOn).toEqual([planned.steps[1].id]);

      // Verify RAW event logged on disk and in SQLite
      const rawRows = store.listRawRecords(planned.parent.id);
      expect(rawRows.length).toBe(1);
      expect(existsSync(rawRows[0].rawFilePath!)).toBe(true);

      // Step 1 must be acquired first; step 2 cannot run until step 1 completes
      const lease1 = store.acquireNextQueuedItem("w", 60, 11_000);
      expect(lease1?.id).toBe(planned.steps[0].id);
      const leaseShouldBeNull = store.acquireNextQueuedItem("w", 60, 11_000);
      expect(leaseShouldBeNull).toBeNull();

      // Complete step 1 -> step 2 becomes acquirable
      store.finishWorkItem(planned.steps[0].id, "completed", { summary: "Found null deref in parser.ts" }, 12_000);
      const lease2 = store.acquireNextQueuedItem("w", 60, 12_000);
      expect(lease2?.id).toBe(planned.steps[1].id);
      store.finishWorkItem(planned.steps[1].id, "completed", { summary: "Added null guard commit" }, 13_000);

      // Complete step 3
      const lease3 = store.acquireNextQueuedItem("w", 60, 13_000);
      expect(lease3?.id).toBe(planned.steps[2].id);
      store.finishWorkItem(planned.steps[2].id, "completed", { summary: "All parser tests pass" }, 14_000);

      // Synthesize final report + knowledge card
      const synth = await synthesizeCompletedGoals(cfg, store, hide, false, 15_000);
      expect(synth.synthesized).toBe(1);

      const finalParent = store.getWorkItem(planned.parent.id)!;
      expect(finalParent.state).toBe("completed");
      expect(finalParent.evidencePath).toBeTruthy();
      const reportText = readFileSync(finalParent.evidencePath!, "utf-8");
      expect(reportText).toContain("Found null deref in parser.ts");
      expect(reportText).toContain("All parser tests pass");

      // Check knowledge distillation & FTS search injection
      const snippet = buildKnowledgeContextSnippet(store, "parser edge cases");
      expect(snippet).toContain("Goal completed");
      expect(existsSync(join(cfg.knowledge.knowledgeDir, "index.md"))).toBe(true);

      // Also test direct raw/distill helper
      const rawExtra = appendRawRecord(cfg, store, {
        itemId: planned.steps[0].id,
        track: "goal",
        eventKind: "note",
        payload: { hello: "world" },
      });
      expect(existsSync(rawExtra.filePath)).toBe(true);
      const kn = distillKnowledgeFromItem(cfg, store, planned.steps[0], {
        outcome: "completed",
        summary: "Guard null inputs in parser.ts",
        rawFilePath: rawExtra.filePath,
      });
      expect(kn.hits).toBe(1);
    } finally {
      store.close();
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  test("builds correct CLI args for omo vs claude planner/worker and ignores leading balance banner", () => {
    expect(isOmoBinary("/home/jm/.bun/bin/omo")).toBe(true);
    expect(isOmoBinary("/home/jm/.local/bin/omo")).toBe(true);
    expect(isOmoBinary("/home/jm/.local/bin/claude")).toBe(false);

    const omoPlan = buildAiCliArgs({
      plannerBin: "/home/jm/.local/bin/omo",
      prompt: "Plan goal",
      allowTools: false,
    });
    expect(omoPlan).toEqual(["--balance", "-p", "--mode", "text", "--no-session", "--no-tools", "--", "Plan goal"]);

    const omoDirectWork = buildAiCliArgs({
      plannerBin: "/home/jm/.bun/bin/omo",
      prompt: "Execute goal",
      allowTools: true,
    });
    expect(omoDirectWork).toEqual(["-p", "--mode", "text", "--no-session", "--approve", "--", "Execute goal"]);

    const claudePlan = buildAiCliArgs({
      plannerBin: "/home/jm/.local/bin/claude",
      prompt: "Plan goal",
      allowTools: false,
    });
    expect(claudePlan).toContain("--permission-mode");
    expect(claudePlan).toContain("acceptEdits");

    const parsed = extractPlannedStepsFromText(
      `⚡ [OMO Balance: balance] Excluded: cursor ({ "err": 1 })\n{"steps":[{"role":"verify","title":"Check omo","prompt":"echo OK","dependsOnSteps":[]}]}`,
      "goal",
      null,
      "/tmp",
    );
    expect(parsed.length).toBe(1);
    expect(parsed[0].title).toBe("Check omo");

    const ansiBanner = [
      "\x1b[36m⚡ [OMO Balance: balance (verified providers)]\x1b[0m",
      "   \x1b[90m├─ Verified providers:\x1b[0m xai",
      "   \x1b[90m└─ Fallback chain:\x1b[0m xai/grok-4.7",
      "",
      "Real findings start here",
    ].join("\n");
    expect(stripOmoBalanceBanner(ansiBanner)).toBe("Real findings start here");
  });

  test("synthesizeCompletedGoals preserves >3200-char verify synthesis output and cleanly bounds earlier steps", async () => {
    const tmpBase = `${tmpdir()}/autoloop-synth-test-${crypto.randomUUID().slice(0, 8)}`;
    mkdirSync(join(tmpBase, "receipts"), { recursive: true, mode: 0o700 });

    const cfg = loadConfig();
    cfg.workspaceRoot = tmpBase;
    cfg.stateDir = join(tmpBase, "state");
    cfg.dbPath = join(tmpBase, "state", "synth.sqlite");
    cfg.knowledge = {
      rawDir: join(tmpBase, "state", "raw"),
      knowledgeDir: join(tmpBase, "knowledge"),
      reportsDir: join(tmpBase, "state", "reports"),
      syncToHideMemory: false,
    };

    const store = new AutoloopStore(cfg.dbPath);
    const hide = new HideAdapter(cfg);

    try {
      const planned = await submitNaturalGoal(cfg, store, "Synthesize long report cleanly", {
        source: "test_synth",
        now: 20_000,
        planner: {
          async plan() {
            return {
              ok: true,
              output: JSON.stringify({
                steps: [
                  { role: "research", title: "Verbose step", prompt: "Inspect", dependsOnSteps: [] },
                  { role: "verify", title: "Final verify", prompt: "Synthesize", dependsOnSteps: [0] },
                ],
              }),
            };
          },
        },
      });

      const r1Path = join(tmpBase, "receipts", "step1.md");
      const r2Path = join(tmpBase, "receipts", "step2.md");
      const longResearchLines = Array.from({ length: 120 }, (_, i) => `research-line-${i}: detail-payload`).join("\n");
      const longVerifyBody = `${"A".repeat(3800)}\n## 우선 조치\n3. Final third priority stays intact.`;

      writeFileSync(r1Path, `# Hide Worker Receipt\n- Agent: agent-1\n\`\`\`\n${longResearchLines}\n\`\`\``, "utf-8");
      writeFileSync(r2Path, `## AI Step Execution Output\n\`\`\`\n${longVerifyBody}\n\`\`\``, "utf-8");

      store.finishWorkItem(planned.steps[0].id, "completed", { summary: "step1", evidencePath: r1Path }, 21_000);
      store.finishWorkItem(planned.steps[1].id, "completed", { summary: "step2", evidencePath: r2Path }, 22_000);

      const synth = await synthesizeCompletedGoals(cfg, store, hide, false, 23_000);
      expect(synth.synthesized).toBe(1);

      const parent = store.getWorkItem(planned.parent.id)!;
      const reportText = readFileSync(parent.evidencePath!, "utf-8");
      expect(reportText).toContain("...(truncated at 4000 chars;");
      expect(reportText).toContain("3. Final third priority stays intact.");
    } finally {
      store.close();
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  test("records inline hub turns into RAW & Knowledge, marks implement preferHide, and syncs templates", async () => {
    const tmpBase = `${tmpdir()}/autoloop-inline-test-${crypto.randomUUID().slice(0, 8)}`;
    const destTplDir = join(tmpBase, "hc-templates");
    mkdirSync(tmpBase, { recursive: true, mode: 0o700 });

    const cfg = loadConfig();
    cfg.stateDir = join(tmpBase, "state");
    cfg.dbPath = join(tmpBase, "state", "inline.sqlite");
    cfg.knowledge = {
      rawDir: join(tmpBase, "state", "raw"),
      knowledgeDir: join(tmpBase, "knowledge"),
      reportsDir: join(tmpBase, "state", "reports"),
      syncToHideMemory: false,
    };

    const store = new AutoloopStore(cfg.dbPath);
    const hide = new HideAdapter(cfg);

    try {
      const rec = await recordInlineHubTurn(
        cfg,
        store,
        hide,
        false,
        {
          title: "Check 5 repo status",
          summary: "Checked 5 repos read-only: all dirty checkouts intact",
          repo: "whelp99-code/second-brain-app",
          details: "second-brain-app master dirty=302",
        },
        30_000,
      );
      expect(existsSync(rec.rawPath)).toBe(true);
      expect(rec.hits).toBe(1);
      expect(store.listRawRecords(rec.itemId).length).toBe(1);
      expect(readFileSync(join(cfg.knowledge.knowledgeDir, "index.md"), "utf-8")).toContain("hub_inline");

      const goal = await submitNaturalGoal(cfg, store, "Fix test issue", {
        cwd: "/home/jm/orca/projects/second-brain-app",
        now: 31_000,
        planner: {
          async plan() {
            return {
              ok: true,
              output: JSON.stringify({
                steps: [
                  { role: "research", title: "Read", prompt: "Inspect", dependsOnSteps: [] },
                  { role: "implement", title: "Patch", prompt: "Edit", dependsOnSteps: [0] },
                ],
              }),
            };
          },
        },
      });
      expect(goal.steps[0].repo).toBe("whelp99-code/second-brain-app");
      expect(goal.steps[0].payload.preferHide).toBe(false);
      expect(goal.steps[1].payload.preferHide).toBe(true);

      const repoRoot = join(import.meta.dir, "..");
      const synced = syncTemplatesToHerdrCore(repoRoot, destTplDir);
      expect(synced).toContain("autoloop-hub.md");
      expect(existsSync(join(destTplDir, "autoloop-hub.md"))).toBe(true);

      // Verify `ask --help` prints usage cleanly without enqueueing a goal, and `cancel` cancels active goals
      const env = { ...process.env, AUTOLOOP_DB_PATH: cfg.dbPath, AUTOLOOP_STATE_DIR: cfg.stateDir };
      const helpProc = Bun.spawnSync([process.execPath, "run", join(repoRoot, "src", "index.ts"), "ask", "--help"], {
        cwd: repoRoot,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(helpProc.exitCode).toBe(0);
      expect(new TextDecoder().decode(helpProc.stdout)).toContain("Usage: ask");
      expect(store.listWorkItems({ track: "goal" }).filter((it) => it.title.includes("--help")).length).toBe(0);

      const cancelProc = Bun.spawnSync(
        [process.execPath, "run", join(repoRoot, "src", "index.ts"), "cancel", goal.parent.id, "--reason", "test cancel"],
        { cwd: repoRoot, env, stdout: "pipe", stderr: "pipe" },
      );
      expect(cancelProc.exitCode).toBe(0);
      expect(store.getWorkItem(goal.parent.id)?.state).toBe("cancelled");
      expect(store.getWorkItem(goal.steps[0].id)?.state).toBe("cancelled");
    } finally {
      store.close();
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
