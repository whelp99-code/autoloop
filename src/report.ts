import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AutoloopStore } from "./store.ts";
import type { AutoloopConfig, TickSummary } from "./types.ts";

export function formatKst(ms: number): string {
  return `${new Date(ms).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" })} KST`;
}

export function writeStatusReport(
  config: AutoloopConfig,
  store: AutoloopStore,
  lastTick?: TickSummary,
): { jsonPath: string; mdPath: string } {
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });

  const resolvedTick = lastTick ?? store.getCursor<TickSummary>("orchestrator:last_tick") ?? undefined;
  const counts = store.countsByTrackAndState();
  const configuredTargetIds = new Set(config.health.targets.map((t) => t.id));
  const healthTargets = store.listHealthTargets().filter((h) => configuredTargetIds.has(h.targetId));
  const gaps = store.listGaps();
  const activeRuns = store.listActiveRuns();
  const recentQueued = store.listWorkItems({ state: "queued", limit: 10 });
  const recentCompleted = store.listWorkItems({ state: "completed", limit: 10, orderBy: "recent" });
  const knowledgeNotes = store.listKnowledgeNotes(5);

  const payload = {
    generatedAt: Date.now(),
    generatedAtKst: formatKst(Date.now()),
    lastTick: resolvedTick ?? null,
    workCounts: counts,
    activeRunsCount: activeRuns.length,
    healthTargets,
    gapCount: gaps.length,
    knowledgeCount: knowledgeNotes.length,
  };

  const lines: string[] = [
    "# Autoloop Bridge 24h Status Report",
    "",
    `- **Generated**: ${payload.generatedAtKst}`,
    `- **herdr-core (hc)**: ${resolvedTick ? (resolvedTick.hcReachable ? "REACHABLE" : "UNREACHABLE") : "unknown"}`,
    `- **Doriterm Hub (\`autoloop-hub\`)**: ${resolvedTick?.hubRunning ? `RUNNING (${resolvedTick.hubAddress ?? "autoloop-hub"})` : "STOPPED"}`,
    `- **Hide daemon**: ${resolvedTick ? (resolvedTick.hide.running ? `RUNNING (pid=${resolvedTick.hide.pid}, port=${resolvedTick.hide.port}, idle=${resolvedTick.hide.idleRemainingSec ?? "?"}s, access=${resolvedTick.hide.accessState}, checkouts=${resolvedTick.hide.registeredCheckoutCount})` : "STOPPED") : "unknown"}`,
    `- **Active Runs**: ${activeRuns.length} / ${config.maxConcurrentExecutions}`,
    `- **Tracked Option-2 Gaps**: ${gaps.length} (see [IMPROVEMENTS.md](./IMPROVEMENTS.md))`,
    `- **Knowledge Notes**: ${store.listKnowledgeNotes(500).length} (see [knowledge/index.md](./knowledge/index.md))`,
    "",
    "## Queue Summary",
    "",
  ];

  const entries = Object.entries(counts).sort();
  if (entries.length === 0) {
    lines.push("- (empty)");
  } else {
    for (const [k, v] of entries) {
      lines.push(`- \`${k}\`: ${v}`);
    }
  }

  lines.push("", "## Health Targets", "", "| Target | Status | Failures | Last Detail | Action |", "| --- | --- | ---: | --- | --- |");
  for (const h of healthTargets) {
    lines.push(`| \`${h.targetId}\` | \`${h.lastStatus}\` | ${h.consecutiveFailures} | ${h.lastDetail} | ${h.lastRecoveryAction ?? "-"} |`);
  }

  if (recentQueued.length > 0) {
    lines.push("", "## Next Queued Work Items", "");
    for (const item of recentQueued) {
      lines.push(`- [${item.track}/${item.kind}] \`${item.id}\` (p=${item.priority}) ${item.title}`);
    }
  }

  if (recentCompleted.length > 0) {
    lines.push("", "## Recently Completed", "");
    for (const item of recentCompleted) {
      lines.push(`- [${item.track}] \`${item.id}\` ${item.title} -> ${item.resultSummary ?? "done"}`);
    }
  }

  const jsonPath = join(config.stateDir, "latest-status.json");
  const mdPath = join(config.stateDir, "latest-status.md");
  writeFileSync(jsonPath, JSON.stringify(payload, null, 2), "utf-8");
  writeFileSync(mdPath, lines.join("\n") + "\n", "utf-8");
  return { jsonPath, mdPath };
}
