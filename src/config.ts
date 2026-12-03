import { existsSync, readFileSync } from "node:fs";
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
  }
  if (process.env.AUTOLOOP_DRY_DISPATCH === "1") {
    config.agentBackend.dryDispatch = true;
  }

  return config;
}
