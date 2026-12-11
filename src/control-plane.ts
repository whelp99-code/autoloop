import type { HcAdapter } from "./adapters/hc.ts";
import type { HerdrBridgeAdapter } from "./adapters/herdr.ts";
import type { HideAdapter } from "./adapters/hide.ts";
import type { AutoloopStore } from "./store.ts";
import type { AutoloopConfig } from "./types.ts";

export type RuntimePlane = "hc" | "hide" | "ovis";

export interface UnifiedSession {
  id: string;
  runtime: RuntimePlane;
  name: string;
  state: string;
  cwd: string | null;
  healthy: boolean;
  detail: string;
}

export interface UnifiedRuntimeSnapshot {
  schemaVersion: 1;
  generatedAt: number;
  generatedAtKst: string;
  runtimes: {
    hc: { reachable: boolean; version: string | null; sessionCount: number };
    hide: {
      running: boolean;
      accessState: string;
      liveAgentCount: number;
      openMissionCount: number;
      registeredCheckoutCount: number;
    };
    ovis: { workspaceCount: number; paneCount: number; healthyBots: number; totalBots: number };
  };
  sessions: UnifiedSession[];
  activeRuns: Array<{
    runId: string;
    workItemId: string;
    backend: string;
    workerName: string;
    status: string;
    startedAt: number;
  }>;
  queueCounts: Record<string, number>;
  openGapCount: number;
}

/**
 * Unified read-only control plane aggregating `hc` (herdr-core), `hide` (hided),
 * and `ovis` (legacy herdr) into a single typed schema (Option-2 bridge abstraction).
 */
export async function collectUnifiedRuntimeSnapshot(deps: {
  config: AutoloopConfig;
  store: AutoloopStore;
  hc: HcAdapter;
  hide: HideAdapter;
  herdr: HerdrBridgeAdapter;
}): Promise<UnifiedRuntimeSnapshot> {
  const now = Date.now();
  const [hcPing, hcTerms, hideSnap, ovisSnap] = await Promise.all([
    deps.hc.ping(),
    deps.hc.listTerminals(true),
    deps.hide.snapshot(),
    deps.herdr.snapshot(),
  ]);

  const sessions: UnifiedSession[] = [];

  for (const t of hcTerms) {
    const st =
      typeof t.status === "object" && t.status !== null
        ? String((t.status as { state?: string }).state ?? t.state ?? "live")
        : String(t.status ?? t.state ?? "live");
    sessions.push({
      id: `hc:${t.address}`,
      runtime: "hc",
      name: t.name ?? t.address,
      state: t.state ?? st,
      cwd: t.cwd ?? null,
      healthy: t.state !== "finished",
      detail: `address=${t.address} status=${st}`,
    });
  }

  const activeRuns = deps.store.listActiveRuns();
  for (const run of activeRuns) {
    if (run.backend === "hide" && run.hideAgentId) {
      sessions.push({
        id: `hide:${run.hideAgentId}`,
        runtime: "hide",
        name: run.workerName,
        state: run.status,
        cwd: run.cwd,
        healthy: hideSnap.running,
        detail: `workItem=${run.workItemId}`,
      });
    }
  }

  for (const bot of ovisSnap.botChecks) {
    const paneMeta = ovisSnap.panes.find((p) => p.pane_id === bot.paneId);
    sessions.push({
      id: `ovis:${bot.paneId}`,
      runtime: "ovis",
      name: bot.id,
      state: bot.healthy ? "active" : "missing",
      cwd: paneMeta?.cwd ?? null,
      healthy: bot.healthy,
      detail: bot.detail,
    });
  }

  const openGapCount = deps.store.listGaps().filter((g) => g.status === "open").length;

  return {
    schemaVersion: 1,
    generatedAt: now,
    generatedAtKst: `${new Date(now).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" })} KST`,
    runtimes: {
      hc: {
        reachable: hcPing.ok,
        version: hcPing.version ?? null,
        sessionCount: hcTerms.length,
      },
      hide: {
        running: hideSnap.running,
        accessState: hideSnap.accessState,
        liveAgentCount: hideSnap.liveAgentCount,
        openMissionCount: hideSnap.openMissionCount,
        registeredCheckoutCount: hideSnap.registeredCheckoutCount,
      },
      ovis: {
        workspaceCount: ovisSnap.workspaces.length,
        paneCount: ovisSnap.panes.length,
        healthyBots: ovisSnap.botChecks.filter((b) => b.healthy).length,
        totalBots: ovisSnap.botChecks.length,
      },
    },
    sessions,
    activeRuns: activeRuns.map((r) => ({
      runId: r.runId,
      workItemId: r.workItemId,
      backend: r.backend,
      workerName: r.workerName,
      status: r.status,
      startedAt: r.startedAt,
    })),
    queueCounts: deps.store.countsByTrackAndState(),
    openGapCount,
  };
}
