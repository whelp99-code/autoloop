import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listOwnerDecisions } from "./owner.ts";
import { getStateDiskSummary } from "./retention.ts";
import type { AutoloopStore } from "./store.ts";
import type { AutoloopConfig } from "./types.ts";

export interface DailyDigestResult {
  dateKst: string;
  reportPath: string;
  completedLast24h: number;
  ownerDecisionsPending: number;
  unhealthyTargets: number;
}

export function formatKstDate(ms: number): string {
  return new Date(ms).toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
}

export async function generateDailyDigest(
  config: AutoloopConfig,
  store: AutoloopStore,
  now = Date.now(),
): Promise<DailyDigestResult> {
  const dateKst = formatKstDate(now);
  const sinceMs = now - 24 * 3600_000;

  const recentCompleted = store
    .listWorkItems({ state: "completed", limit: 200, orderBy: "recent" })
    .filter((i) => (i.completedAt ?? i.updatedAt) >= sinceMs);
  const ghCompleted = recentCompleted.filter((i) => i.track === "github");
  const goalCompleted = recentCompleted.filter((i) => i.track === "goal" && i.kind === "goal");
  const ownerPending = listOwnerDecisions(store);

  const configuredIds = new Set(config.health.targets.map((t) => t.id));
  const healthTargets = store.listHealthTargets().filter((h) => configuredIds.has(h.targetId));
  const unhealthy = healthTargets.filter((h) => h.lastStatus !== "healthy" && h.lastStatus !== "suppressed");
  const openGaps = store.listGaps().filter((g) => g.status === "open");
  const diskSummary = (await getStateDiskSummary(config.stateDir)).slice(0, 6);

  const lines: string[] = [
    `# Autoloop Daily Operations Digest (${dateKst} KST)`,
    "",
    `- **Generated**: ${new Date(now).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" })} KST`,
    `- **Completed (Last 24h)**: ${recentCompleted.length} total (GitHub ${ghCompleted.length}, Goals/Missions ${goalCompleted.length})`,
    `- **Owner Decisions Pending**: ${ownerPending.length}`,
    `- **Health Targets**: ${healthTargets.length - unhealthy.length}/${healthTargets.length} healthy/suppressed (${unhealthy.length} unhealthy)`,
    `- **Open Option-2 Gaps**: ${openGaps.length}`,
    "",
    "## Owner Decisions Waiting (`bun run owner list`)",
    "",
  ];

  if (ownerPending.length === 0) {
    lines.push("- (none)");
  } else {
    for (const o of ownerPending) {
      lines.push(`- \`${o.repo ?? ""} ${o.targetRef ?? ""}\` ${o.title} — ${o.summary ?? ""} (${o.url ?? "-"})`);
    }
  }

  lines.push("", "## GitHub Completed (Last 24h)", "");
  if (ghCompleted.length === 0) {
    lines.push("- (none)");
  } else {
    for (const item of ghCompleted.slice(0, 15)) {
      lines.push(`- [${item.kind}] \`${item.repo ?? ""} ${item.targetRef ?? ""}\` ${item.resultSummary ?? "done"}`);
    }
  }

  lines.push("", "## Goals & Headless Missions Completed (Last 24h)", "");
  if (goalCompleted.length === 0) {
    lines.push("- (none)");
  } else {
    for (const g of goalCompleted.slice(0, 10)) {
      lines.push(`- \`${g.id}\` ${g.title} -> ${g.resultSummary ?? "done"}`);
    }
  }

  lines.push("", "## Health Exceptions", "");
  if (unhealthy.length === 0) {
    lines.push("- All configured targets healthy or intentionally suppressed.");
  } else {
    for (const h of unhealthy) {
      lines.push(`- \`${h.targetId}\` (\`${h.lastStatus}\`, failures=${h.consecutiveFailures}): ${h.lastDetail}`);
    }
  }

  lines.push("", "## State Disk Usage (Top 6)", "");
  for (const d of diskSummary) {
    lines.push(`- \`state/${d.name}\`: ${d.human}`);
  }

  mkdirSync(config.knowledge.reportsDir, { recursive: true, mode: 0o700 });
  const reportPath = join(config.knowledge.reportsDir, `daily-${dateKst.replace(/-/g, "")}.md`);
  writeFileSync(reportPath, `${lines.join("\n")}\n`, "utf-8");

  return {
    dateKst,
    reportPath,
    completedLast24h: recentCompleted.length,
    ownerDecisionsPending: ownerPending.length,
    unhealthyTargets: unhealthy.length,
  };
}

export async function maybeWriteDailyDigest(
  config: AutoloopConfig,
  store: AutoloopStore,
  now = Date.now(),
): Promise<DailyDigestResult | null> {
  const dateKst = formatKstDate(now);
  const last = store.getCursor<{ dateKst: string }>("digest:last_kst_date");
  if (last?.dateKst === dateKst) {
    return null;
  }
  const res = await generateDailyDigest(config, store, now);
  store.setCursor("digest:last_kst_date", { dateKst, reportPath: res.reportPath }, now);
  return res;
}
