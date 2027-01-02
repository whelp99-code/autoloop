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
  KnowledgeNote,
  NewWorkItemInput,
  TrackType,
  WorkItem,
  WorkItemState,
  WorkRun,
} from "./types.ts";

export interface AuditRecord {
  id: number;
  eventType: string;
  refId: string | null;
  detail: Record<string, unknown>;
  createdAt: number;
}

export interface GithubTargetLatest {
  repo: string;
  targetRef: string;
  latestId: string;
  latestState: WorkItemState;
  latestKind: string;
  latestUpdatedAt: number;
  latestSummary: string | null;
  rowCount: number;
  failedRowCount: number;
}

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

      CREATE TABLE IF NOT EXISTS raw_records (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        run_id TEXT,
        track TEXT NOT NULL,
        event_kind TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        raw_file_path TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_raw_records_item
        ON raw_records (item_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS knowledge_notes (
        id TEXT PRIMARY KEY,
        topic_key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        repo TEXT,
        summary TEXT NOT NULL,
        content_md TEXT NOT NULL,
        source_item_ids_json TEXT NOT NULL DEFAULT '[]',
        raw_paths_json TEXT NOT NULL DEFAULT '[]',
        hits INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts
        USING fts5(topic_key, title, summary, content_md);
    `);

    const cols = this.db.query("PRAGMA table_info(work_items)").all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("parent_item_id")) {
      this.db.run("ALTER TABLE work_items ADD COLUMN parent_item_id TEXT");
    }
    if (!colNames.has("depends_on_json")) {
      this.db.run("ALTER TABLE work_items ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!colNames.has("step_index")) {
      this.db.run("ALTER TABLE work_items ADD COLUMN step_index INTEGER NOT NULL DEFAULT 0");
    }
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
      parentItemId: (row.parent_item_id as string | null) ?? null,
      dependsOn: JSON.parse(String(row.depends_on_json || "[]")) as string[],
      stepIndex: Number(row.step_index ?? 0),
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
    const initialState: WorkItemState = input.initialState ?? "queued";
    this.db.run(
      `INSERT INTO work_items (
        id, dedupe_key, track, kind, source, repo, target_ref, head_sha,
        title, description, payload_json, priority, state, attempts, max_attempts,
        parent_item_id, depends_on_json, step_index,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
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
        initialState,
        input.maxAttempts ?? 3,
        input.parentItemId ?? null,
        JSON.stringify(input.dependsOn ?? []),
        input.stepIndex ?? 0,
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

  listWorkItems(filter?: {
    track?: TrackType;
    state?: WorkItemState;
    limit?: number;
    orderBy?: "priority" | "recent";
  }): WorkItem[] {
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
    const orderClause =
      filter?.orderBy === "recent"
        ? "ORDER BY COALESCE(completed_at, updated_at) DESC, created_at DESC"
        : "ORDER BY priority DESC, created_at ASC";
    params.push(limit);
    const rows = this.db
      .query(`SELECT * FROM work_items ${where} ${orderClause} LIMIT ?`)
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
      const candidates = this.db
        .query(
          `SELECT * FROM work_items
           WHERE state = 'queued' AND (next_retry_at IS NULL OR next_retry_at <= ?)
           ORDER BY priority DESC, step_index ASC, created_at ASC
           LIMIT 25`,
        )
        .all(now) as Record<string, unknown>[];

      for (const candidate of candidates) {
        const deps = JSON.parse(String(candidate.depends_on_json || "[]")) as string[];
        let depsReady = true;
        let blockedBy: string | null = null;

        for (const depId of deps) {
          const dep = this.db
            .query("SELECT state FROM work_items WHERE id = ?")
            .get(depId) as { state: WorkItemState } | null;
          if (!dep) {
            depsReady = false;
            blockedBy = `missing dependency ${depId}`;
            break;
          }
          if (dep.state === "failed" || dep.state === "blocked" || dep.state === "cancelled") {
            depsReady = false;
            blockedBy = `dependency ${depId} ${dep.state}`;
            break;
          }
          if (dep.state !== "completed") {
            depsReady = false;
            break;
          }
        }

        const id = String(candidate.id);
        if (blockedBy) {
          this.db.run(
            `UPDATE work_items SET state = 'blocked', result_summary = ?, updated_at = ? WHERE id = ? AND state = 'queued'`,
            [`Blocked: ${blockedBy}`, now, id],
          );
          this.audit("work_item.blocked", id, { reason: blockedBy }, now);
          continue;
        }
        if (!depsReady) continue;

        const expiresAt = now + leaseSeconds * 1000;
        const res = this.db.run(
          `UPDATE work_items
           SET state = 'leased', lease_owner = ?, lease_expires_at = ?,
               attempts = attempts + 1, updated_at = ?
           WHERE id = ? AND state = 'queued'`,
          [leaseOwner, expiresAt, now, id],
        );
        if (res.changes === 0) continue;
        const updated = this.db
          .query("SELECT * FROM work_items WHERE id = ?")
          .get(id) as Record<string, unknown>;
        return this.mapWorkItem(updated);
      }

      return null;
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

  /** Keep long-running Hide missions alive across tick intervals without lease expiration. */
  extendWorkItemLease(id: string, leaseSeconds: number, now = Date.now()): void {
    this.db.run(
      `UPDATE work_items
       SET lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND state = 'running'`,
      [now + leaseSeconds * 1000, now, id],
    );
  }

  /** Defer a leased item cleanly when waiting on a repo-wide lock without penalizing retry attempts. */
  requeueDeferredWorkItem(id: string, nextRetryAt: number, summary: string, now = Date.now()): void {
    this.db.run(
      `UPDATE work_items
       SET state = 'queued', lease_owner = NULL, lease_expires_at = NULL,
           attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
           next_retry_at = ?, result_summary = ?, updated_at = ?
       WHERE id = ?`,
      [nextRetryAt, summary, now, id],
    );
  }

  /** The PR inspection of this head that has not finished yet, whichever path queued it and under whichever key. */
  findActivePrInspect(repo: string, targetRef: string, headSha: string): WorkItem | null {
    const row = this.db
      .query(
        `SELECT * FROM work_items
         WHERE kind = 'pr_inspect' AND repo = ? AND target_ref = ? AND head_sha = ?
           AND state IN ('queued', 'leased', 'running', 'verifying')
         LIMIT 1`,
      )
      .get(repo, targetRef, headSha) as Record<string, unknown> | null;
    return row ? this.mapWorkItem(row) : null;
  }

  /** Count dispatched/completed items for a specific repo + targetRef since `sinceMs` (for per-PR fix caps). */
  countWorkItemsByTargetSince(repo: string, targetRef: string, kind: string, sinceMs: number): number {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS c FROM work_items
         WHERE repo = ? AND target_ref = ? AND kind = ? AND created_at >= ? AND state != 'cancelled'`,
      )
      .get(repo, targetRef, kind, sinceMs) as { c?: number } | null;
    return Number(row?.c ?? 0);
  }

  finishWorkItem(
    id: string,
    outcome: "completed" | "blocked" | "failed" | "queued" | "cancelled",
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

  listAudits(filter?: { eventType?: string; limit?: number }): AuditRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.eventType) {
      clauses.push("event_type = ?");
      params.push(filter.eventType);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter?.limit ?? 500;
    params.push(limit);
    const rows = this.db
      .query(
        `SELECT id, event_type, ref_id, detail_json, created_at FROM audit_log ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      eventType: String(r.event_type),
      refId: (r.ref_id as string | null) ?? null,
      detail: JSON.parse(String(r.detail_json || "{}")) as Record<string, unknown>,
      createdAt: Number(r.created_at),
    }));
  }

  listGithubTargetLatest(): GithubTargetLatest[] {
    const rows = this.db
      .query(
        `SELECT repo, target_ref, id, state, kind, updated_at, result_summary, row_count, failed_row_count
         FROM (
           SELECT
             repo,
             target_ref,
             id,
             state,
             kind,
             updated_at,
             result_summary,
             COUNT(*) OVER (PARTITION BY repo, target_ref) AS row_count,
             SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) OVER (PARTITION BY repo, target_ref) AS failed_row_count,
             ROW_NUMBER() OVER (
               PARTITION BY repo, target_ref
               ORDER BY updated_at DESC, created_at DESC, id DESC
             ) AS rn
           FROM work_items
           WHERE track = 'github' AND repo IS NOT NULL AND target_ref IS NOT NULL
         )
         WHERE rn = 1
         ORDER BY repo ASC, target_ref ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      repo: String(r.repo),
      targetRef: String(r.target_ref),
      latestId: String(r.id),
      latestState: String(r.state) as WorkItemState,
      latestKind: String(r.kind),
      latestUpdatedAt: Number(r.updated_at),
      latestSummary: (r.result_summary as string | null) ?? null,
      rowCount: Number(r.row_count),
      failedRowCount: Number(r.failed_row_count),
    }));
  }

  audit(eventType: string, refId: string | null, detail: Record<string, unknown>, now = Date.now()): void {
    this.db.run(
      `INSERT INTO audit_log (event_type, ref_id, detail_json, created_at) VALUES (?, ?, ?, ?)`,
      [eventType, refId, JSON.stringify(detail), now],
    );
  }

  listChildren(parentItemId: string): WorkItem[] {
    const rows = this.db
      .query("SELECT * FROM work_items WHERE parent_item_id = ? ORDER BY step_index ASC, created_at ASC")
      .all(parentItemId) as Record<string, unknown>[];
    return rows.map((r) => this.mapWorkItem(r));
  }

  listWaitingGoalParents(): WorkItem[] {
    const rows = this.db
      .query("SELECT * FROM work_items WHERE track = 'goal' AND kind = 'goal' AND state = 'verifying' ORDER BY created_at ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapWorkItem(r));
  }

  insertRawRecord(record: {
    itemId: string;
    runId?: string | null;
    track: TrackType;
    eventKind: string;
    payload: Record<string, unknown>;
    rawFilePath?: string | null;
    createdAt?: number;
  }): string {
    const id = `raw_${crypto.randomUUID().slice(0, 12)}`;
    const now = record.createdAt ?? Date.now();
    this.db.run(
      `INSERT INTO raw_records (id, item_id, run_id, track, event_kind, payload_json, raw_file_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        record.itemId,
        record.runId ?? null,
        record.track,
        record.eventKind,
        JSON.stringify(record.payload),
        record.rawFilePath ?? null,
        now,
      ],
    );
    return id;
  }

  listRawRecords(itemId: string): Array<{
    id: string;
    itemId: string;
    runId: string | null;
    track: TrackType;
    eventKind: string;
    payload: Record<string, unknown>;
    rawFilePath: string | null;
    createdAt: number;
  }> {
    const rows = this.db
      .query("SELECT * FROM raw_records WHERE item_id = ? ORDER BY created_at ASC")
      .all(itemId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      itemId: String(r.item_id),
      runId: (r.run_id as string | null) ?? null,
      track: r.track as TrackType,
      eventKind: String(r.event_kind),
      payload: JSON.parse(String(r.payload_json || "{}")) as Record<string, unknown>,
      rawFilePath: (r.raw_file_path as string | null) ?? null,
      createdAt: Number(r.created_at),
    }));
  }

  upsertKnowledgeNote(input: {
    topicKey: string;
    title: string;
    repo?: string | null;
    summary: string;
    contentMd: string;
    sourceItemId?: string | null;
    rawPath?: string | null;
  }, now = Date.now()): KnowledgeNote {
    const existing = this.db
      .query("SELECT * FROM knowledge_notes WHERE topic_key = ?")
      .get(input.topicKey) as Record<string, unknown> | null;

    if (existing) {
      const prevItems = JSON.parse(String(existing.source_item_ids_json || "[]")) as string[];
      const prevRaw = JSON.parse(String(existing.raw_paths_json || "[]")) as string[];
      if (input.sourceItemId && !prevItems.includes(input.sourceItemId)) prevItems.push(input.sourceItemId);
      if (input.rawPath && !prevRaw.includes(input.rawPath)) prevRaw.push(input.rawPath);

      this.db.run(
        `UPDATE knowledge_notes SET
          title = ?, repo = COALESCE(?, repo), summary = ?, content_md = ?,
          source_item_ids_json = ?, raw_paths_json = ?, hits = hits + 1, updated_at = ?
         WHERE topic_key = ?`,
        [
          input.title,
          input.repo ?? null,
          input.summary,
          input.contentMd,
          JSON.stringify(prevItems),
          JSON.stringify(prevRaw),
          now,
          input.topicKey,
        ],
      );
      this.db.run("DELETE FROM knowledge_fts WHERE topic_key = ?", [input.topicKey]);
      this.db.run(
        "INSERT INTO knowledge_fts (topic_key, title, summary, content_md) VALUES (?, ?, ?, ?)",
        [input.topicKey, input.title, input.summary, input.contentMd],
      );
      return this.getKnowledgeNote(input.topicKey)!;
    }

    const id = `kn_${crypto.randomUUID().slice(0, 12)}`;
    const items = input.sourceItemId ? [input.sourceItemId] : [];
    const raws = input.rawPath ? [input.rawPath] : [];
    this.db.run(
      `INSERT INTO knowledge_notes (
        id, topic_key, title, repo, summary, content_md,
        source_item_ids_json, raw_paths_json, hits, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [
        id,
        input.topicKey,
        input.title,
        input.repo ?? null,
        input.summary,
        input.contentMd,
        JSON.stringify(items),
        JSON.stringify(raws),
        now,
        now,
      ],
    );
    this.db.run(
      "INSERT INTO knowledge_fts (topic_key, title, summary, content_md) VALUES (?, ?, ?, ?)",
      [input.topicKey, input.title, input.summary, input.contentMd],
    );
    return this.getKnowledgeNote(input.topicKey)!;
  }

  getKnowledgeNote(topicKey: string): KnowledgeNote | null {
    const r = this.db
      .query("SELECT * FROM knowledge_notes WHERE topic_key = ?")
      .get(topicKey) as Record<string, unknown> | null;
    if (!r) return null;
    return this.mapKnowledgeNote(r);
  }

  listKnowledgeNotes(limit = 50): KnowledgeNote[] {
    const rows = this.db
      .query("SELECT * FROM knowledge_notes ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapKnowledgeNote(r));
  }

  searchKnowledge(query: string, limit = 5): KnowledgeNote[] {
    const terms = query
      .toLowerCase()
      .split(/[\s,.;:/\\()[\]{}"'`]+/)
      .filter((t) => t.length >= 2)
      .slice(0, 6);
    if (terms.length === 0) return this.listKnowledgeNotes(limit);

    // Safe FTS5 OR query
    const ftsQuery = terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
    try {
      const ftsRows = this.db
        .query(
          `SELECT kn.* FROM knowledge_fts f
           JOIN knowledge_notes kn ON kn.topic_key = f.topic_key
           WHERE knowledge_fts MATCH ?
           LIMIT ?`,
        )
        .all(ftsQuery, limit) as Record<string, unknown>[];
      if (ftsRows.length > 0) {
        return ftsRows.map((r) => this.mapKnowledgeNote(r));
      }
    } catch {
      // Fallback to substring search cleanly
    }

    const pattern = `%${terms[0]}%`;
    const rows = this.db
      .query(
        `SELECT * FROM knowledge_notes
         WHERE lower(title) LIKE ? OR lower(summary) LIKE ? OR lower(content_md) LIKE ?
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(pattern, pattern, pattern, limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapKnowledgeNote(r));
  }

  private mapKnowledgeNote(r: Record<string, unknown>): KnowledgeNote {
    return {
      id: String(r.id),
      topicKey: String(r.topic_key),
      title: String(r.title),
      repo: (r.repo as string | null) ?? null,
      summary: String(r.summary),
      contentMd: String(r.content_md),
      sourceItemIds: JSON.parse(String(r.source_item_ids_json || "[]")) as string[],
      rawPaths: JSON.parse(String(r.raw_paths_json || "[]")) as string[],
      hits: Number(r.hits),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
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
