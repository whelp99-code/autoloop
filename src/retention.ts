import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AutoloopStore } from "./store.ts";
import type { AutoloopConfig } from "./types.ts";

export interface DbMaintenanceResult {
  healthEventsPruned: number;
  auditLogPruned: number;
  checkpointed: boolean;
  backupPath: string | null;
  backupsPruned: number;
  errors: string[];
}

export interface StateRetentionResult {
  logRotated: boolean;
  rawCompressed: number;
  rawBytesSaved: number;
  errors: string[];
}

export interface StateDiskEntry {
  name: string;
  bytes: number;
  human: string;
}

function dirSizeBytes(path: string): number {
  try {
    const st = statSync(path);
    if (!st.isDirectory()) return st.size;
    const res = Bun.spawnSync(["du", "-sb", path], { stdout: "pipe", stderr: "ignore" });
    if (res.exitCode === 0) {
      const firstToken = new TextDecoder().decode(res.stdout).trim().split(/\s+/)[0];
      const parsed = Number.parseInt(firstToken ?? "", 10);
      if (Number.isFinite(parsed)) return parsed;
    }
    let total = 0;
    for (const entry of readdirSync(path)) {
      total += dirSizeBytes(join(path, entry));
    }
    return total;
  } catch {
    return 0;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function getStateDiskSummary(stateDir: string): StateDiskEntry[] {
  if (!existsSync(stateDir)) return [];
  const entries: StateDiskEntry[] = [];
  for (const name of readdirSync(stateDir)) {
    const bytes = dirSizeBytes(join(stateDir, name));
    entries.push({ name, bytes, human: formatBytes(bytes) });
  }
  entries.sort((a, b) => b.bytes - a.bytes);
  return entries;
}

/**
 * Rotate `state/logs/daemon.log` when it exceeds `maxLogBytes` (default 5MB, keeping 3 backups)
 * and gzip-compress old `state/raw/<id>/events.jsonl` files older than `rawCompressAfterDays` (default 14 days).
 */
export function runStateRetention(
  config: AutoloopConfig,
  options?: {
    now?: number;
    maxLogBytes?: number;
    maxLogBackups?: number;
    rawCompressAfterDays?: number;
    dryRun?: boolean;
  },
): StateRetentionResult {
  const now = options?.now ?? Date.now();
  const maxLogBytes = options?.maxLogBytes ?? 5 * 1024 * 1024;
  const maxLogBackups = options?.maxLogBackups ?? 3;
  const rawCompressAfterMs = (options?.rawCompressAfterDays ?? 14) * 24 * 3600_000;
  const dryRun = Boolean(options?.dryRun);

  const result: StateRetentionResult = {
    logRotated: false,
    rawCompressed: 0,
    rawBytesSaved: 0,
    errors: [],
  };

  // 1. Daemon log rotation
  const logPath = join(config.stateDir, "logs", "daemon.log");
  if (existsSync(logPath)) {
    try {
      const st = statSync(logPath);
      if (st.size >= maxLogBytes) {
        if (!dryRun) {
          for (let i = maxLogBackups; i >= 1; i--) {
            const src = i === 1 ? logPath : `${logPath}.${i - 1}`;
            const dst = `${logPath}.${i}`;
            if (existsSync(src)) {
              if (i === maxLogBackups && existsSync(dst)) {
                rmSync(dst, { force: true });
              }
              renameSync(src, dst);
            }
          }
          writeFileSync(logPath, "", "utf-8");
        }
        result.logRotated = true;
      }
    } catch (err) {
      result.errors.push(`log rotate: ${String(err)}`);
    }
  }

  // 2. Old RAW events.jsonl gzip compression
  const rawDir = config.knowledge.rawDir;
  if (existsSync(rawDir)) {
    for (const itemName of readdirSync(rawDir)) {
      const eventsPath = join(rawDir, itemName, "events.jsonl");
      if (!existsSync(eventsPath)) continue;
      try {
        const st = statSync(eventsPath);
        if (now - st.mtimeMs < rawCompressAfterMs) continue;
        const rawBuf = readFileSync(eventsPath);
        const gzBuf = Bun.gzipSync(rawBuf);
        if (!dryRun) {
          writeFileSync(`${eventsPath}.gz`, gzBuf);
          rmSync(eventsPath, { force: true });
        }
        result.rawCompressed++;
        result.rawBytesSaved += Math.max(0, rawBuf.byteLength - gzBuf.byteLength);
      } catch (err) {
        result.errors.push(`raw compress ${itemName}: ${String(err)}`);
      }
    }
  }

  return result;
}

/**
 * Perform SQLite maintenance:
 * 1. Prune `health_events` and `audit_log` older than `retentionDays` (default 30d).
 * 2. Run `PRAGMA wal_checkpoint(TRUNCATE)` to bound WAL size.
 * 3. Create an online daily SQLite backup via `VACUUM INTO` (retaining latest `maxBackups`, default 7).
 */
export function runDbMaintenance(
  store: AutoloopStore,
  config: AutoloopConfig,
  options?: { now?: number; retentionDays?: number; maxBackups?: number; skipBackup?: boolean },
): DbMaintenanceResult {
  const now = options?.now ?? Date.now();
  const retentionDays = Math.max(1, options?.retentionDays ?? 30);
  const maxBackups = Math.max(1, options?.maxBackups ?? 7);
  const cutoffMs = now - retentionDays * 24 * 3600_000;

  const result: DbMaintenanceResult = {
    healthEventsPruned: 0,
    auditLogPruned: 0,
    checkpointed: false,
    backupPath: null,
    backupsPruned: 0,
    errors: [],
  };

  try {
    const hDel = store.db.run("DELETE FROM health_events WHERE created_at < ?", [cutoffMs]);
    result.healthEventsPruned = Number(hDel.changes ?? 0);
    const aDel = store.db.run("DELETE FROM audit_log WHERE created_at < ?", [cutoffMs]);
    result.auditLogPruned = Number(aDel.changes ?? 0);
  } catch (err) {
    result.errors.push(`prune tables: ${String(err)}`);
  }

  try {
    store.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    result.checkpointed = true;
  } catch (err) {
    result.errors.push(`wal_checkpoint: ${String(err)}`);
  }

  if (!options?.skipBackup && config.dbPath !== ":memory:") {
    try {
      const backupsDir = join(config.stateDir, "backups");
      mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
      const dateKst = new Date(now).toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" }).replace(/-/g, "");
      const backupFile = join(backupsDir, `autoloop-${dateKst}.sqlite`);
      if (!existsSync(backupFile)) {
        const escaped = backupFile.replace(/'/g, "''");
        store.db.run(`VACUUM INTO '${escaped}'`);
        result.backupPath = backupFile;
      }
      const existing = readdirSync(backupsDir)
        .filter((n) => /^autoloop-\d{8}\.sqlite$/.test(n))
        .sort();
      while (existing.length > maxBackups) {
        const oldest = existing.shift()!;
        rmSync(join(backupsDir, oldest), { force: true });
        result.backupsPruned++;
      }
    } catch (err) {
      result.errors.push(`sqlite backup: ${String(err)}`);
    }
  }

  return result;
}
