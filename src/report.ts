import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuditRecord, AutoloopStore, GithubTargetLatest } from "./store.ts";
import type { AutoloopConfig, TickSummary, WorkItemState, WorkRun } from "./types.ts";

export function partitionWorkOutcomes<T extends { id: string }>(
  items: readonly T[],
  mergedIds: ReadonlySet<string>,
): { merged: T[]; completedNotMerged: T[] } {
  return {
    merged: items.filter((item) => mergedIds.has(item.id)),
    completedNotMerged: items.filter((item) => !mergedIds.has(item.id)),
  };
}

export function partitionHealthView<
  T extends { targetId: string; lastStatus: string },
  E extends { targetId: string; status: string },
>(targets: readonly T[], events: readonly E[]): { active: T[]; historical: E[] } {
  const activeIds = new Set(
    targets.filter((target) => target.lastStatus === "down" || target.lastStatus === "degraded").map((target) => target.targetId),
  );
  return {
    active: targets.filter((target) => activeIds.has(target.targetId)),
    historical: events.filter((event) => (event.status === "down" || event.status === "degraded") && !activeIds.has(event.targetId)),
  };
}

export type GithubDisposition = "work_completed" | "proven_merge" | "termination_unknown";
export type RemoteCloseLabel = "미확인" | "종료확인";

export interface GithubTargetDisposition {
  repo: string;
  targetRef: string;
  latestId: string;
  latestState: WorkItemState;
  disposition: GithubDisposition;
  remoteClose: RemoteCloseLabel;
}

export interface GithubFailureView {
  repo: string;
  targetRef: string;
  latestId: string;
  latestState: WorkItemState;
  failedRowCount: number;
  rowCount: number;
}

export interface HideConductorRemainder {
  runId: string;
  workItemId: string;
  repo: string | null;
  targetRef: string | null;
  workState: string;
  runStatus: string;
  note: "work_done_is_not_resource_cleanup";
  terminated: false;
}

export interface RevalidationCandidate {
  repo: string;
  targetRef: string;
  id: string;
  state: WorkItemState;
  summary: string | null;
}

export interface GithubStatusView {
  dispositions: GithubTargetDisposition[];
  currentFailures: GithubFailureView[];
  pastFailures: GithubFailureView[];
  revalidationCandidates: RevalidationCandidate[];
  dedupedTargetCount: number;
  sourceRowCount: number;
  hideConductorsAfterHcFallback: HideConductorRemainder[];
}

type OpenKindEvidence = { underCap?: boolean; numbers?: number[] };

type ScanCursor = {
  pending?: boolean;
  errors?: string[];
  closedTargets?: string[];
  openEvidence?: Record<string, { prs?: OpenKindEvidence; issues?: OpenKindEvidence }>;
};

const SCAN_CURSOR_KEYS = ["github:change_probe", "github:last_change_scan", "github:last_scan"] as const;

function targetKey(repo: string, targetRef: string): string {
  return `${repo} ${targetRef}`;
}

type OpenAbsence = Map<string, { prs?: Set<number>; issues?: Set<number> }>;

function confirmedOpenAbsence(store: AutoloopStore): OpenAbsence {
  const out: OpenAbsence = new Map();
  const seenAt = new Map<string, number>();
  for (const key of SCAN_CURSOR_KEYS) {
    const cursor = store.getCursor<ScanCursor & { at?: number }>(key);
    if (!cursor || cursor.pending !== false) continue;
    if (Array.isArray(cursor.errors) && cursor.errors.length > 0) continue;
    if (!cursor.openEvidence || typeof cursor.openEvidence !== "object") continue;
    const at = typeof cursor.at === "number" ? cursor.at : 0;
    for (const [repo, kinds] of Object.entries(cursor.openEvidence)) {
      const slot = out.get(repo) ?? {};
      for (const kind of ["prs", "issues"] as const) {
        const row = kinds?.[kind];
        if (!row || row.underCap !== true || !Array.isArray(row.numbers)) continue;
        const stampKey = `${repo} ${kind}`;
        const previous = seenAt.get(stampKey);
        if (previous != null && previous > at) continue;
        seenAt.set(stampKey, at);
        slot[kind] = new Set(row.numbers.filter((n) => Number.isInteger(n)));
      }
      out.set(repo, slot);
    }
  }
  return out;
}

function targetConfirmedClosed(repo: string, targetRef: string, named: Set<string>, openAbsence: OpenAbsence): boolean {
  if (named.has(targetKey(repo, targetRef))) return true;
  const kind = targetRef.startsWith("pr#") ? "prs" : targetRef.startsWith("issue#") ? "issues" : null;
  if (!kind) return false;
  const numbers = openAbsence.get(repo)?.[kind];
  if (!numbers) return false;
  const prefix = kind === "prs" ? 3 : 6;
  const n = Number(targetRef.slice(prefix));
  return Number.isInteger(n) && !numbers.has(n);
}

function prNumberFromRef(targetRef: string): number | null {
  if (!targetRef.startsWith("pr#")) return null;
  const n = Number(targetRef.slice(3));
  return Number.isInteger(n) ? n : null;
}

/** A complete successful scan is pending===false with no errors. Individual remote close still needs that scan to name the target. */
export function confirmedClosedTargets(store: AutoloopStore): Set<string> {
  const closed = new Set<string>();
  for (const key of SCAN_CURSOR_KEYS) {
    const cursor = store.getCursor<ScanCursor>(key);
    if (!cursor || cursor.pending !== false) continue;
    if (Array.isArray(cursor.errors) && cursor.errors.length > 0) continue;
    if (!Array.isArray(cursor.closedTargets)) continue;
    for (const name of cursor.closedTargets) closed.add(name);
  }
  return closed;
}

function mergeAuditsForTarget(store: AutoloopStore, target: GithubTargetLatest, itemIds: ReadonlySet<string>): AuditRecord[] {
  const prNumber = prNumberFromRef(target.targetRef);
  const ids = [...itemIds];
  const idClause = ids.length > 0 ? `OR ref_id IN (${ids.map(() => "?").join(", ")})` : "";
  const rows = store.db
    .query(
      `SELECT id, event_type, ref_id, detail_json, created_at FROM audit_log
       WHERE event_type = 'pr.auto_merged'
         AND (
           (json_extract(detail_json, '$.repo') = ? AND json_extract(detail_json, '$.prNumber') = ?)
           ${idClause}
         )`,
    )
    .all(target.repo, prNumber, ...ids) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: Number(r.id),
    eventType: String(r.event_type),
    refId: (r.ref_id as string | null) ?? null,
    detail: JSON.parse(String(r.detail_json || "{}")) as Record<string, unknown>,
    createdAt: Number(r.created_at),
  }));
}

function mergeProven(audits: readonly AuditRecord[]): boolean {
  return audits.some((audit) => audit.eventType === "pr.auto_merged");
}

function idsForTarget(store: AutoloopStore, repo: string, targetRef: string): Set<string> {
  const rows = store.db
    .query(
      "SELECT id FROM work_items WHERE track = 'github' AND repo = ? AND target_ref = ?",
    )
    .all(repo, targetRef) as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

export function buildGithubStatus(store: AutoloopStore): GithubStatusView {
  const latest = store.listGithubTargetLatest();
  const closed = confirmedClosedTargets(store);
  const openAbsence = confirmedOpenAbsence(store);
  const closedTarget = (repo: string, targetRef: string) => targetConfirmedClosed(repo, targetRef, closed, openAbsence);
  const dispositions: GithubTargetDisposition[] = [];
  for (const target of latest) {
    if (!target.targetRef.startsWith("pr#")) continue;
    const ids = idsForTarget(store, target.repo, target.targetRef);
    const disposition: GithubDisposition = mergeProven(mergeAuditsForTarget(store, target, ids))
      ? "proven_merge"
      : target.latestState === "completed"
        ? "work_completed"
        : "termination_unknown";
    dispositions.push({
      repo: target.repo,
      targetRef: target.targetRef,
      latestId: target.latestId,
      latestState: target.latestState,
      disposition,
      remoteClose: closedTarget(target.repo, target.targetRef) ? "종료확인" : "미확인",
    });
  }

  const toFailure = (target: GithubTargetLatest): GithubFailureView => ({
    repo: target.repo,
    targetRef: target.targetRef,
    latestId: target.latestId,
    latestState: target.latestState,
    failedRowCount: target.failedRowCount,
    rowCount: target.rowCount,
  });
  const failedRows = latest.filter((t) => t.failedRowCount > 0);
  const currentFailures = failedRows
    .filter((t) => t.latestState === "failed" && !closedTarget(t.repo, t.targetRef))
    .map(toFailure);
  const pastFailures = failedRows
    .filter((t) => t.latestState !== "failed" || closedTarget(t.repo, t.targetRef))
    .map(toFailure);
  const revalidationCandidates: RevalidationCandidate[] = [];
  for (const item of store.listWorkItems({ track: "github", state: "blocked", limit: 1000 })) {
    if (item.kind !== "issue_revalidate" || !item.repo || !item.targetRef) continue;
    revalidationCandidates.push({
      repo: item.repo,
      targetRef: item.targetRef,
      id: item.id,
      state: item.state,
      summary: item.resultSummary,
    });
  }

  return {
    dispositions,
    currentFailures,
    pastFailures,
    revalidationCandidates,
    dedupedTargetCount: latest.length,
    sourceRowCount: latest.reduce((sum, t) => sum + t.rowCount, 0),
    hideConductorsAfterHcFallback: listHideConductorsAfterHcFallback(store),
  };
}

function listHideConductorsAfterHcFallback(store: AutoloopStore): HideConductorRemainder[] {
  const fellBack = store.listGaps().some((g) => g.gapKey.startsWith("hide-spawn-fallback-"));
  if (!fellBack) return [];
  const out: HideConductorRemainder[] = [];
  for (const run of store.listActiveRuns()) {
    if (!isRemainingHideConductor(store, run)) continue;
    const item = store.getWorkItem(run.workItemId);
    out.push({
      runId: run.runId,
      workItemId: run.workItemId,
      repo: item?.repo ?? null,
      targetRef: item?.targetRef ?? null,
      workState: item?.state ?? "missing",
      runStatus: run.status,
      note: "work_done_is_not_resource_cleanup",
      terminated: false,
    });
  }
  return out;
}

function isRemainingHideConductor(store: AutoloopStore, run: WorkRun): boolean {
  if (run.backend !== "hide" || run.status !== "running") return false;
  if (run.hideMissionId) return true;
  const item = store.getWorkItem(run.workItemId);
  return item?.payload.hideMode === "mission_conductor";
}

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
  const github = buildGithubStatus(store);

  const payload = {
    generatedAt: Date.now(),
    generatedAtKst: formatKst(Date.now()),
    lastTick: resolvedTick ?? null,
    workCounts: counts,
    activeRunsCount: activeRuns.length,
    healthTargets,
    gapCount: gaps.length,
    knowledgeCount: knowledgeNotes.length,
    github,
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

  lines.push(
    "",
    "## GitHub PR outcomes",
    "",
    "Work completion is not a merge. A merge is proven only by an audit row `pr.auto_merged`. Anything else is termination_unknown. Remote close stays 미확인 unless a complete successful scan (`pending: false`, no errors) names that target in `closedTargets` or omits it from a per-kind open list that is under the list cap. A partial or failed scan does not confirm a close. A latest failed row for a confirmed-closed target is a past failure. Health failure counts are not used.",
    "",
    "| Repo | Target | Disposition | Remote close | Latest state |",
    "| --- | --- | --- | --- | --- |",
  );
  if (github.dispositions.length === 0) {
    lines.push("| - | - | - | - | - |");
  } else {
    for (const row of github.dispositions) {
      lines.push(`| \`${row.repo}\` | \`${row.targetRef}\` | ${row.disposition} | ${row.remoteClose} | ${row.latestState} |`);
    }
  }

  lines.push(
    "",
    "## GitHub failures by repo+target",
    "",
    `- Deduped targets: ${github.dedupedTargetCount} (source rows ${github.sourceRowCount})`,
    `- Current failures: ${github.currentFailures.length}`,
    `- Past failures: ${github.pastFailures.length}`,
    "",
  );
  for (const row of github.currentFailures) {
    lines.push(`- current \`${row.repo}\` \`${row.targetRef}\` failed_rows=${row.failedRowCount} latest=${row.latestId}`);
  }
  for (const row of github.pastFailures) {
    lines.push(`- past \`${row.repo}\` \`${row.targetRef}\` latest_state=${row.latestState} failed_rows=${row.failedRowCount}`);
  }

  lines.push("", "## Revalidation candidates", "");
  if (github.revalidationCandidates.length === 0) {
    lines.push("- (none)");
  } else {
    for (const row of github.revalidationCandidates) {
      lines.push(`- \`${row.repo}\` \`${row.targetRef}\` ${row.id} state=${row.state} ${row.summary ?? ""}`);
    }
  }

  lines.push("", "## Hide conductors remaining after hc fallback", "");
  if (github.hideConductorsAfterHcFallback.length === 0) {
    lines.push("- (none)");
  } else {
    lines.push("- 작업 완료와 자원 정리는 다릅니다. 이 보고서는 conductor를 종료하지 않습니다.");
    for (const row of github.hideConductorsAfterHcFallback) {
      lines.push(`- run=${row.runId} item=${row.workItemId} work_state=${row.workState} run_status=${row.runStatus} note=${row.note} terminated=${row.terminated}`);
    }
  }

  const jsonPath = join(config.stateDir, "latest-status.json");
  const mdPath = join(config.stateDir, "latest-status.md");
  writeFileSync(jsonPath, JSON.stringify(payload, null, 2), "utf-8");
  writeFileSync(mdPath, lines.join("\n") + "\n", "utf-8");
  return { jsonPath, mdPath };
}
