import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { AutoloopConfig } from "./types.ts";

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function deepMerge<T>(base: T, override: Record<string, unknown>): T {
  const out = { ...(base as Record<string, unknown>) };
  for (const [key, val] of Object.entries(override)) {
    const existing = out[key];
    if (isPlainObject(existing) && isPlainObject(val)) {
      out[key] = deepMerge(existing, val);
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return out as T;
}

export function validateConfig(cfg: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(cfg)) {
    return { ok: false, errors: ["config must be a JSON object"] };
  }
  const c = cfg as Partial<AutoloopConfig>;
  if (typeof c.workspaceRoot !== "string" || !c.workspaceRoot.trim()) errors.push("workspaceRoot is required");
  if (typeof c.stateDir !== "string" || !c.stateDir.trim()) errors.push("stateDir is required");
  if (typeof c.dbPath !== "string" || !c.dbPath.trim()) errors.push("dbPath is required");
  if (typeof c.tickIntervalSeconds !== "number" || c.tickIntervalSeconds < 5) {
    errors.push("tickIntervalSeconds must be >= 5");
  }
  if (typeof c.maxConcurrentExecutions !== "number" || c.maxConcurrentExecutions < 1) {
    errors.push("maxConcurrentExecutions must be >= 1");
  }
  if (!isPlainObject(c.github) || !Array.isArray(c.github.repos)) {
    errors.push("github.repos must be an array");
  }
  for (const repo of Array.isArray(c.github?.repos) ? c.github.repos : []) {
    const env = repo.testEnv;
    if (env === undefined) continue;
    const nodeOk = env.nodeMajor === undefined || (Number.isInteger(env.nodeMajor) && env.nodeMajor > 0);
    const unsetOk = env.unsetEnv === undefined || (Array.isArray(env.unsetEnv) && env.unsetEnv.every((n) => typeof n === "string"));
    if (!nodeOk || !unsetOk) errors.push(`github.repos ${repo.repo}: testEnv takes nodeMajor (integer) and unsetEnv (names)`);
  }
  const probe = c.github?.changeProbeSeconds;
  if (probe !== undefined && (!Number.isInteger(probe) || (probe !== 0 && probe < 15))) {
    errors.push("github.changeProbeSeconds must be 0 (off) or an integer >= 15");
  }
  if (!isPlainObject(c.health) || !Array.isArray(c.health.targets)) {
    errors.push("health.targets must be an array");
  }
  return { ok: errors.length === 0, errors };
}

export function getConfigFilesMtimeMs(configPath?: string): number {
  const defaultPath = resolve(import.meta.dir, "..", "config", "autoloop.default.json");
  const localPath =
    configPath ||
    process.env.AUTOLOOP_CONFIG ||
    resolve(import.meta.dir, "..", "config", "autoloop.local.json");
  let latest = 0;
  for (const p of [defaultPath, localPath]) {
    if (p && existsSync(p)) {
      try {
        latest = Math.max(latest, statSync(p).mtimeMs);
      } catch {
        // ignore
      }
    }
  }
  return latest;
}

export function loadConfig(configPath?: string): AutoloopConfig {
  const defaultPath = resolve(import.meta.dir, "..", "config", "autoloop.default.json");
  const baseRaw = readFileSync(defaultPath, "utf-8");
  let config = JSON.parse(baseRaw) as AutoloopConfig;

  const localPath =
    configPath ||
    process.env.AUTOLOOP_CONFIG ||
    resolve(import.meta.dir, "..", "config", "autoloop.local.json");

  if (localPath && existsSync(localPath) && resolve(localPath) !== defaultPath) {
    const localRaw = readFileSync(localPath, "utf-8");
    const override = JSON.parse(localRaw) as Record<string, unknown>;
    config = deepMerge(config, override);
  }

  if (process.env.AUTOLOOP_DB_PATH) {
    config.dbPath = process.env.AUTOLOOP_DB_PATH;
  }
  if (process.env.AUTOLOOP_STATE_DIR) {
    config.stateDir = process.env.AUTOLOOP_STATE_DIR;
    config.knowledge.rawDir = resolve(config.stateDir, "raw");
    config.knowledge.reportsDir = resolve(config.stateDir, "reports");
  }
  if (process.env.AUTOLOOP_DRY_DISPATCH === "1") {
    config.agentBackend.dryDispatch = true;
  }

  const check = validateConfig(config);
  if (!check.ok) {
    throw new Error(`Invalid autoloop config: ${check.errors.join("; ")}`);
  }

  return config;
}

/**
 * Hot-reload config in-place if default/local JSON files changed on disk and pass schema validation.
 * On parse/validation error, preserves the currently running config without crashing the daemon.
 */
export function reloadConfigIfChanged(
  current: AutoloopConfig,
  lastMtimeMs: number,
  configPath?: string,
): { reloaded: boolean; mtimeMs: number; error?: string } {
  const curMtime = getConfigFilesMtimeMs(configPath);
  if (curMtime <= lastMtimeMs) {
    return { reloaded: false, mtimeMs: lastMtimeMs };
  }
  try {
    const next = loadConfig(configPath);
    Object.assign(current, next);
    return { reloaded: true, mtimeMs: curMtime };
  } catch (err) {
    return { reloaded: false, mtimeMs: curMtime, error: String(err) };
  }
}
