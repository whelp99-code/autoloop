import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HideAdapter } from "../src/adapters/hide.ts";
import { buildAiCliArgs, isOmoBinary } from "../src/ai.ts";
import { loadConfig } from "../src/config.ts";
import { appendRawRecord, buildKnowledgeContextSnippet, distillKnowledgeFromItem } from "../src/knowledge.ts";
import { AutoloopStore } from "../src/store.ts";
import { extractPlannedStepsFromText, submitNaturalGoal, synthesizeCompletedGoals } from "../src/tracks/goal.ts";

describe("Goal decomposition, DAG scheduling, RAW archive & Knowledge distillation", () => {
  test("decomposes goal into dependent steps, preserves RAW, distills knowledge, and synthesizes report", async () => {
    const tmpBase = `/home/jm/.bot-tmp/autoloop-goal-test-${crypto.randomUUID().slice(0, 8)}`;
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
  });
});
