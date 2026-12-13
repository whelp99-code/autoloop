import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AutoloopStore } from "./store.ts";
import type { AutoloopConfig } from "./types.ts";

export interface WorktreeGcResult {
  scanned: number;
  removed: string[];
  skippedActive: string[];
  skippedDirty: string[];
  skippedManual: string[];
  skippedRecent: string[];
  errors: string[];
}

const TERMINAL_STATES = new Set(["completed", "failed", "blocked", "cancelled"]);
const AUTOLOOP_WORKTREE_RE = /^(wl_[a-f0-9-]+|hide-pr-\d+-[a-f0-9]+)$/i;
const ITEM_ID_RE = /^(wl_[a-f0-9]{8}-[a-f0-9]{3})/i;

async function runGit(repoDir: string, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", "-C", repoDir, ...args], {
    env: { ...process.env, HOME: "/home/jm", NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function isWorktreeClean(wtPath: string): Promise<boolean> {
  if (!existsSync(join(wtPath, ".git"))) return true;
  const status = await runGit(wtPath, ["status", "--porcelain", "--untracked-files=normal"]);
  if (status.exitCode !== 0) return false;
  const nonCacheLines = status.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/^\?\?\s+(\.venv|\.pytest_cache|__pycache__|node_modules|\.omo|\.senpi)(\/|$)/.test(l));
  return nonCacheLines.length === 0;
}

/**
 * Prune stale autoloop-managed worktrees under `<stateDir>/worktrees`.
 * Never removes active runs, non-terminal items, manual non-autoloop folders, or dirty worktrees (unless force=true).
 */
export async function pruneStaleWorktrees(
  config: AutoloopConfig,
  store: AutoloopStore,
  options?: { now?: number; minAgeMs?: number; dryRun?: boolean; force?: boolean },
): Promise<WorktreeGcResult> {
  const now = options?.now ?? Date.now();
  const minAgeMs = options?.minAgeMs ?? 60 * 60_000;
  const dryRun = Boolean(options?.dryRun);
  const force = Boolean(options?.force);

  const result: WorktreeGcResult = {
    scanned: 0,
    removed: [],
    skippedActive: [],
    skippedDirty: [],
    skippedManual: [],
    skippedRecent: [],
    errors: [],
  };

  const wtRoot = join(config.stateDir, "worktrees");
  if (!existsSync(wtRoot)) return result;

  const activeRuns = store.listActiveRuns();
  const activePaths = new Set(activeRuns.map((r) => r.worktreePath).filter((p): p is string => Boolean(p)));
  const activeItemIds = new Set(activeRuns.map((r) => r.workItemId));

  const entries = readdirSync(wtRoot).sort();
  for (const name of entries) {
    const fullPath = join(wtRoot, name);
    result.scanned++;

    if (!AUTOLOOP_WORKTREE_RE.test(name)) {
      result.skippedManual.push(name);
      continue;
    }

    if (activePaths.has(fullPath)) {
      result.skippedActive.push(name);
      continue;
    }

    const itemMatch = ITEM_ID_RE.exec(name);
    const itemId = itemMatch?.[1] ?? null;
    if (itemId) {
      if (activeItemIds.has(itemId)) {
        result.skippedActive.push(name);
        continue;
      }
      const item = store.getWorkItem(itemId);
      if (item && !TERMINAL_STATES.has(item.state)) {
        result.skippedActive.push(name);
        continue;
      }
    }

    try {
      const st = statSync(fullPath);
      if (now - st.mtimeMs < minAgeMs) {
        result.skippedRecent.push(name);
        continue;
      }
    } catch (err) {
      result.errors.push(`${name}: stat failed (${String(err)})`);
      continue;
    }

    if (!force) {
      const clean = await isWorktreeClean(fullPath);
      if (!clean) {
        result.skippedDirty.push(name);
        continue;
      }
    }

    if (!dryRun) {
      try {
        // Attempt git worktree remove from parent repo if known
        if (itemId) {
          const item = store.getWorkItem(itemId);
          const repoCfg = item?.repo ? config.github.repos.find((r) => r.repo === item.repo) : null;
          if (repoCfg?.localPath && existsSync(join(repoCfg.localPath, ".git"))) {
            await runGit(repoCfg.localPath, ["worktree", "remove", "--force", fullPath]);
            await runGit(repoCfg.localPath, ["worktree", "prune"]);
          }
        }
        if (existsSync(fullPath)) {
          rmSync(fullPath, { recursive: true, force: true });
        }
      } catch (err) {
        result.errors.push(`${name}: remove failed (${String(err)})`);
        continue;
      }
    }
    result.removed.push(name);
  }

  return result;
}
