import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  ExecutionBackend,
  GapCategory,
  GapSeverity,
  GapStatus,
  HealthTargetState,
  ImprovementGap,
  NewWorkItemInput,
  TrackType,
  WorkItem,
  WorkItemState,
  WorkRun,
} from "./types.ts";

export interface UpsertGapInput {
  gapKey: string;
  category: GapCategory;
  severity: GapSeverity;
  title: string;
  symptom: string;
  rootCause: string;
  option1Workaround: string;
  option2Requirement: string;
  status?: GapStatus;
  evidence?: Record<string, unknown>;
}

export class AutoloopStore {
  public readonly db: Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(dbPath, { create: true, strict: true });
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA synchronous = NORMAL");
    this.db.run("PRAGMA busy_timeout = 5000");
    this.db.run("PRAGMA foreign_keys = ON");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS work_items (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        track TEXT NOT NULL,
        kind TEXT NOT NULL,
        source TEXT NOT NULL,
        repo TEXT,
        target_ref TEXT,
        head_sha TEXT,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        priority INTEGER NOT NULL DEFAULT 50,
        state TEXT NOT NULL,
        execution_backend TEXT,
        lease_owner TEXT,
        lease_expires_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        next_retry_at INTEGER,
        result_summary TEXT,
        evidence_path TEXT,
        branch_name TEXT,
        pr_number INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_work_items_state_prio
        ON work_items (state, priority DESC, created_at ASC);

      CREATE INDEX IF NOT EXISTS idx_work_items_track_state
        ON work_items (track, state);

      CREATE TABLE IF NOT EXISTS work_runs (
        run_id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        backend TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        terminal_id TEXT,
        hide_mission_id TEXT,
        hide_agent_id TEXT,
        cwd TEXT NOT NULL,
        worktree_path TEXT,
        status TEXT NOT NULL,
        exit_code INTEGER,
        receipt_path TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        output_excerpt TEXT,
        error_message TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_work_runs_item
        ON work_runs (work_item_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS health_targets (
        target_id TEXT PRIMARY KEY,
        last_status TEXT NOT NULL,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_checked_at INTEGER NOT NULL,
        last_detail TEXT NOT NULL DEFAULT '',
        restart_timestamps_json TEXT NOT NULL DEFAULT '[]',
        cooldown_until INTEGER NOT NULL DEFAULT 0,
        last_recovery_action TEXT
      );

      CREATE TABLE IF NOT EXISTS health_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_id TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT NOT NULL,
        action_taken TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_health_events_target
        ON health_events (target_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS improvement_gaps (
        id TEXT PRIMARY KEY,
        gap_key TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        symptom TEXT NOT NULL,
        root_cause TEXT NOT NULL,
        option1_workaround TEXT NOT NULL,
        option2_requirement TEXT NOT NULL,
        status TEXT NOT NULL,
        occurrences INTEGER NOT NULL DEFAULT 1,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        evidence_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS sync_cursors (
        cursor_key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        ref_id TEXT,
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
    `);
  }

  private mapWorkItem(row: Record<string, unknown>): WorkItem {
    return {
      id: String(row.id),
      dedupeKey: String(row.dedupe_key),
      track: row.track as TrackType,
      kind: String(row.kind),
      source: String(row.source),
      repo: (row.repo as string | null) ?? null,
      targetRef: (row.target_ref as string | null) ?? null,
      headSha: (row.head_sha as string | null) ?? null,
      title: String(row.title),
      description: String(row.description),
      payload: JSON.parse(String(row.payload_json || "{}")) as Record<string, unknown>,
      priority: Number(row.priority),
      state: row.state as WorkItemState,
      executionBackend: (row.execution_backend as ExecutionBackend | null) ?? null,
      leaseOwner: (row.lease_owner as string | null) ?? null,
      leaseExpiresAt: row.lease_expires_at != null ? Number(row.lease_expires_at) : null,
      attempts: Number(row.attempts),
      maxAttempts: Number(row.max_attempts),
      nextRetryAt: row.next_retry_at != null ? Number(row.next_retry_at) : null,
      resultSummary: (row.result_summary as string | null) ?? null,
      evidencePath: (row.evidence_path as string | null) ?? null,
      branchName: (row.branch_name as string | null) ?? null,
      prNumber: row.pr_number != null ? Number(row.pr_number) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      completedAt: row.completed_at != null ? Number(row.completed_at) : null,
    };
  }

  enqueueWorkItem(input: NewWorkItemInput, now = Date.now()): { item: WorkItem; created: boolean } {
    const existing = this.db
      .query("SELECT * FROM work_items WHERE dedupe_key = ?")
      .get(input.dedupeKey) as Record<string, unknown> | null;

    if (existing) {
      return { item: this.mapWorkItem(existing), created: false };
    }

    const id = `wl_${crypto.randomUUID().slice(0, 12)}`;
    this.db.run(
      `INSERT INTO work_items (
        id, dedupe_key, track, kind, source, repo, target_ref, head_sha,
        title, description, payload_json, priority, state, attempts, max_attempts,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)`,
      [
        id,
        input.dedupeKey,
        input.track,
        input.kind,
        input.source,
        input.repo ?? null,
        input.targetRef ?? null,
        input.headSha ?? null,
        input.title,
        input.description,
        JSON.stringify(input.payload ?? {}),
        input.priority ?? 50,
        input.maxAttempts ?? 3,
        now,
        now,
      ],
    );

    this.audit("work_item.enqueued", id, {
      track: input.track,
      kind: input.kind,
      dedupeKey: input.dedupeKey,
    }, now);

    const row = this.db
      .query("SELECT * FROM work_items WHERE id = ?")
      .get(id) as Record<string, unknown>;
    return { item: this.mapWorkItem(row), created: true };
  }

  getWorkItem(id: string): WorkItem | null {
    const row = this.db
      .query("SELECT * FROM work_items WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    return row ? this.mapWorkItem(row) : null;
  }

  findByDedupeKey(dedupeKey: string): WorkItem | null {
    const row = this.db
      .query("SELECT * FROM work_items WHERE dedupe_key = ?")
      .get(dedupeKey) as Record<string, unknown> | null;
    return row ? this.mapWorkItem(row) : null;
  }

  listWorkItems(filter?: { track?: TrackType; state?: WorkItemState; limit?: number }): WorkItem[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.track) {
      clauses.push("track = ?");
      params.push(filter.track);
    }
    if (filter?.state) {
      clauses.push("state = ?");
      params.push(filter.state);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter?.limit ?? 100;
    params.push(limit);
    const rows = this.db
      .query(
        `SELECT * FROM work_items ${where} ORDER BY priority DESC, created_at ASC LIMIT ?`,
      )
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapWorkItem(r));
  }

  requeueExpiredLeases(now = Date.now()): number {
    const rows = this.db
      .query(
        `SELECT id, attempts, max_attempts FROM work_items
         WHERE state IN ('leased', 'running') AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
      )
      .all(now) as Array<{ id: string; attempts: number; max_attempts: number }>;

    let changed = 0;
    for (const r of rows) {
      const nextState: WorkItemState = r.attempts >= r.max_attempts ? "failed" : "queued";
      this.db.run(
        `UPDATE work_items
         SET state = ?, lease_owner = NULL, lease_expires_at = NULL,
             result_summary = COALESCE(result_summary, 'lease expired cleanly'),
             updated_at = ?
         WHERE id = ?`,
        [nextState, now, r.id],
      );
      this.audit("work_item.lease_expired", r.id, { nextState }, now);
      changed++;
    }
    return changed;
  }

  acquireNextQueuedItem(leaseOwner: string, leaseSeconds: number, now = Date.now()): WorkItem | null {
    return this.db.transaction(() => {
      const candidate = this.db
        .query(
          `SELECT * FROM work_items
           WHERE state = 'queued' AND (next_retry_at IS NULL OR next_retry_at <= ?)
           ORDER BY priority DESC, created_at ASC
           LIMIT 1`,
        )
        .get(now) as Record<string, unknown> | null;

      if (!candidate) return null;

      const id = String(candidate.id);
      const expiresAt = now + leaseSeconds * 1000;
      const res = this.db.run(
        `UPDATE work_items
         SET state = 'leased', lease_owner = ?, lease_expires_at = ?,
             attempts = attempts + 1, updated_at = ?
         WHERE id = ? AND state = 'queued'`,
        [leaseOwner, expiresAt, now, id],
      );
      if (res.changes === 0) return null;
      const updated = this.db
        .query("SELECT * FROM work_items WHERE id = ?")
        .get(id) as Record<string, unknown>;
      return this.mapWorkItem(updated);
    })();
  }

  markWorkItemRunning(
    id: string,
    backend: ExecutionBackend,
    leaseSeconds: number,
    now = Date.now(),
  ): void {
    this.db.run(
      `UPDATE work_items
       SET state = 'running', execution_backend = ?, lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
      [backend, now + leaseSeconds * 1000, now, id],
    );
  }

  finishWorkItem(
    id: string,
    outcome: "completed" | "blocked" | "failed" | "queued",
    details: {
      summary: string;
      evidencePath?: string | null;
      branchName?: string | null;
      prNumber?: number | null;
      nextRetryAt?: number | null;
    },
    now = Date.now(),
  ): void {
    const completedAt = outcome === "completed" ? now : null;
    this.db.run(
      `UPDATE work_items
       SET state = ?, lease_owner = NULL, lease_expires_at = NULL,
           result_summary = ?, evidence_path = COALESCE(?, evidence_path),
           branch_name = COALESCE(?, branch_name), pr_number = COALESCE(?, pr_number),
           next_retry_at = ?, updated_at = ?, completed_at = COALESCE(?, completed_at)
       WHERE id = ?`,
      [
        outcome,
        details.summary,
        details.evidencePath ?? null,
        details.branchName ?? null,
        details.prNumber ?? null,
        details.nextRetryAt ?? null,
        now,
        completedAt,
        id,
      ],
    );
    this.audit(`work_item.${outcome}`, id, { summary: details.summary }, now);
  }

  insertRun(run: Omit<WorkRun, "runId"> & { runId?: string }): WorkRun {
    const runId = run.runId ?? `run_${crypto.randomUUID().slice(0, 12)}`;
    this.db.run(
      `INSERT INTO work_runs (
        run_id, work_item_id, backend, worker_name, terminal_id, hide_mission_id,
        hide_agent_id, cwd, worktree_path, status, exit_code, receipt_path,
        started_at, ended_at, output_excerpt, error_message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        runId,
        run.workItemId,
        run.backend,
        run.workerName,
        run.terminalId ?? null,
        run.hideMissionId ?? null,
        run.hideAgentId ?? null,
        run.cwd,
        run.worktreePath ?? null,
        run.status,
        run.exitCode ?? null,
        run.receiptPath ?? null,
        run.startedAt,
        run.endedAt ?? null,
        run.outputExcerpt ?? null,
        run.errorMessage ?? null,
      ],
    );
    return { ...run, runId };
  }

  updateRun(
    runId: string,
    patch: Partial<Pick<WorkRun, "status" | "exitCode" | "receiptPath" | "endedAt" | "outputExcerpt" | "errorMessage" | "terminalId" | "hideMissionId" | "hideAgentId">>,
  ): void {
    const current = this.db
      .query("SELECT * FROM work_runs WHERE run_id = ?")
      .get(runId) as Record<string, unknown> | null;
    if (!current) return;
    this.db.run(
      `UPDATE work_runs SET
        status = ?, exit_code = ?, receipt_path = ?, ended_at = ?,
        output_excerpt = ?, error_message = ?, terminal_id = ?,
        hide_mission_id = ?, hide_agent_id = ?
       WHERE run_id = ?`,
      [
        patch.status ?? String(current.status),
        patch.exitCode !== undefined ? patch.exitCode : (current.exit_code as number | null),
        patch.receiptPath !== undefined ? patch.receiptPath : (current.receipt_path as string | null),
        patch.endedAt !== undefined ? patch.endedAt : (current.ended_at as number | null),
        patch.outputExcerpt !== undefined ? patch.outputExcerpt : (current.output_excerpt as string | null),
        patch.errorMessage !== undefined ? patch.errorMessage : (current.error_message as string | null),
        patch.terminalId !== undefined ? patch.terminalId : (current.terminal_id as string | null),
        patch.hideMissionId !== undefined ? patch.hideMissionId : (current.hide_mission_id as string | null),
        patch.hideAgentId !== undefined ? patch.hideAgentId : (current.hide_agent_id as string | null),
        runId,
      ],
    );
  }

  listActiveRuns(): WorkRun[] {
    const rows = this.db
      .query("SELECT * FROM work_runs WHERE status IN ('running', 'verifying') ORDER BY started_at ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      runId: String(r.run_id),
      workItemId: String(r.work_item_id),
      backend: r.backend as ExecutionBackend,
      workerName: String(r.worker_name),
      terminalId: (r.terminal_id as string | null) ?? null,
      hideMissionId: (r.hide_mission_id as string | null) ?? null,
      hideAgentId: (r.hide_agent_id as string | null) ?? null,
      cwd: String(r.cwd),
      worktreePath: (r.worktree_path as string | null) ?? null,
      status: r.status as WorkRun["status"],
      exitCode: r.exit_code != null ? Number(r.exit_code) : null,
      receiptPath: (r.receipt_path as string | null) ?? null,
      startedAt: Number(r.started_at),
      endedAt: r.ended_at != null ? Number(r.ended_at) : null,
      outputExcerpt: (r.output_excerpt as string | null) ?? null,
      errorMessage: (r.error_message as string | null) ?? null,
    }));
  }

  getHealthTarget(targetId: string): HealthTargetState | null {
    const row = this.db
      .query("SELECT * FROM health_targets WHERE target_id = ?")
      .get(targetId) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      targetId: String(row.target_id),
      lastStatus: row.last_status as HealthTargetState["lastStatus"],
      consecutiveFailures: Number(row.consecutive_failures),
      lastCheckedAt: Number(row.last_checked_at),
      lastDetail: String(row.last_detail),
      restartTimestamps: JSON.parse(String(row.restart_timestamps_json || "[]")) as number[],
      cooldownUntil: Number(row.cooldown_until),
      lastRecoveryAction: (row.last_recovery_action as string | null) ?? null,
    };
  }

  saveHealthTarget(state: HealthTargetState, actionTaken?: string | null): void {
    this.db.run(
      `INSERT INTO health_targets (
        target_id, last_status, consecutive_failures, last_checked_at,
        last_detail, restart_timestamps_json, cooldown_until, last_recovery_action
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(target_id) DO UPDATE SET
        last_status = excluded.last_status,
        consecutive_failures = excluded.consecutive_failures,
        last_checked_at = excluded.last_checked_at,
        last_detail = excluded.last_detail,
        restart_timestamps_json = excluded.restart_timestamps_json,
        cooldown_until = excluded.cooldown_until,
        last_recovery_action = excluded.last_recovery_action`,
      [
        state.targetId,
        state.lastStatus,
        state.consecutiveFailures,
        state.lastCheckedAt,
        state.lastDetail,
        JSON.stringify(state.restartTimestamps),
        state.cooldownUntil,
        state.lastRecoveryAction ?? null,
      ],
    );
    this.db.run(
      `INSERT INTO health_events (target_id, status, detail, action_taken, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [state.targetId, state.lastStatus, state.lastDetail, actionTaken ?? null, state.lastCheckedAt],
    );
  }

  listHealthTargets(): HealthTargetState[] {
    const rows = this.db
      .query("SELECT * FROM health_targets ORDER BY target_id ASC")
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      targetId: String(row.target_id),
      lastStatus: row.last_status as HealthTargetState["lastStatus"],
      consecutiveFailures: Number(row.consecutive_failures),
      lastCheckedAt: Number(row.last_checked_at),
      lastDetail: String(row.last_detail),
      restartTimestamps: JSON.parse(String(row.restart_timestamps_json || "[]")) as number[],
      cooldownUntil: Number(row.cooldown_until),
      lastRecoveryAction: (row.last_recovery_action as string | null) ?? null,
    }));
  }

  upsertGap(input: UpsertGapInput, now = Date.now()): ImprovementGap {
    const existing = this.db
      .query("SELECT * FROM improvement_gaps WHERE gap_key = ?")
      .get(input.gapKey) as Record<string, unknown> | null;

    if (existing) {
      const mergedEvidence = {
        ...(JSON.parse(String(existing.evidence_json || "{}")) as Record<string, unknown>),
        ...(input.evidence ?? {}),
      };
      this.db.run(
        `UPDATE improvement_gaps SET
          severity = ?, title = ?, symptom = ?, root_cause = ?,
          option1_workaround = ?, option2_requirement = ?,
          status = COALESCE(?, status), occurrences = occurrences + 1,
          last_seen_at = ?, evidence_json = ?
         WHERE gap_key = ?`,
        [
          input.severity,
          input.title,
          input.symptom,
          input.rootCause,
          input.option1Workaround,
          input.option2Requirement,
          input.status ?? null,
          now,
          JSON.stringify(mergedEvidence),
          input.gapKey,
        ],
      );
      return this.getGapByKey(input.gapKey)!;
    }

    const nextNumRow = this.db
      .query("SELECT COUNT(*) AS cnt FROM improvement_gaps")
      .get() as { cnt: number };
    const id = `GAP-${String(nextNumRow.cnt + 1).padStart(3, "0")}`;
    this.db.run(
      `INSERT INTO improvement_gaps (
        id, gap_key, category, severity, title, symptom, root_cause,
        option1_workaround, option2_requirement, status, occurrences,
        first_seen_at, last_seen_at, evidence_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      [
        id,
        input.gapKey,
        input.category,
        input.severity,
        input.title,
        input.symptom,
        input.rootCause,
        input.option1Workaround,
        input.option2Requirement,
        input.status ?? "open",
        now,
        now,
        JSON.stringify(input.evidence ?? {}),
      ],
    );
    return this.getGapByKey(input.gapKey)!;
  }

  getGapByKey(gapKey: string): ImprovementGap | null {
    const r = this.db
      .query("SELECT * FROM improvement_gaps WHERE gap_key = ?")
      .get(gapKey) as Record<string, unknown> | null;
    if (!r) return null;
    return {
      id: String(r.id),
      gapKey: String(r.gap_key),
      category: r.category as GapCategory,
      severity: r.severity as GapSeverity,
      title: String(r.title),
      symptom: String(r.symptom),
      rootCause: String(r.root_cause),
      option1Workaround: String(r.option1_workaround),
      option2Requirement: String(r.option2_requirement),
      status: r.status as GapStatus,
      occurrences: Number(r.occurrences),
      firstSeenAt: Number(r.first_seen_at),
      lastSeenAt: Number(r.last_seen_at),
      evidence: JSON.parse(String(r.evidence_json || "{}")) as Record<string, unknown>,
    };
  }

  listGaps(): ImprovementGap[] {
    const rows = this.db
      .query("SELECT * FROM improvement_gaps ORDER BY id ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      gapKey: String(r.gap_key),
      category: r.category as GapCategory,
      severity: r.severity as GapSeverity,
      title: String(r.title),
      symptom: String(r.symptom),
      rootCause: String(r.root_cause),
      option1Workaround: String(r.option1_workaround),
      option2Requirement: String(r.option2_requirement),
      status: r.status as GapStatus,
      occurrences: Number(r.occurrences),
      firstSeenAt: Number(r.first_seen_at),
      lastSeenAt: Number(r.last_seen_at),
      evidence: JSON.parse(String(r.evidence_json || "{}")) as Record<string, unknown>,
    }));
  }

  getCursor<T>(cursorKey: string): T | null {
    const r = this.db
      .query("SELECT value_json FROM sync_cursors WHERE cursor_key = ?")
      .get(cursorKey) as { value_json: string } | null;
    if (!r) return null;
    return JSON.parse(r.value_json) as T;
  }

  setCursor(cursorKey: string, value: unknown, now = Date.now()): void {
    this.db.run(
      `INSERT INTO sync_cursors (cursor_key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(cursor_key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
      [cursorKey, JSON.stringify(value), now],
    );
  }

  audit(eventType: string, refId: string | null, detail: Record<string, unknown>, now = Date.now()): void {
    this.db.run(
      `INSERT INTO audit_log (event_type, ref_id, detail_json, created_at) VALUES (?, ?, ?, ?)`,
      [eventType, refId, JSON.stringify(detail), now],
    );
  }

  countsByTrackAndState(): Record<string, number> {
    const rows = this.db
      .query("SELECT track, state, COUNT(*) as cnt FROM work_items GROUP BY track, state")
      .all() as Array<{ track: string; state: string; cnt: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) {
      out[`${r.track}:${r.state}`] = r.cnt;
    }
    return out;
  }
}
