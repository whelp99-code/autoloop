import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Environment variables that leak parent interactive session/hook state into
 * headless child workers (causing GAP-003 cross-session hook collisions).
 */
export const STRIPPED_PARENT_HOOK_VARS = [
  "HIDE_PANE_ID",
  "HIDE_AGENT_ID",
  "HIDE_MISSION_ID",
  "HIDE_STATE_DIR",
  "HIDE_SOCKET",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDECODE",
  "CODEX_THREAD_ID",
  "HERDR_PANE_ID",
  "HERDR_WORKSPACE_ID",
] as const;

export interface WorkerSandboxEnvOptions {
  baseEnv?: Record<string, string | undefined>;
  stateDir?: string;
  runId?: string;
  pathOverride?: string;
  homeDir?: string;
  extra?: Record<string, string>;
}

/**
 * Build a sanitized, per-worker isolated environment that prevents parent Hide/Claude/Codex
 * hook leakage while preserving essential auth credentials and fast temporary storage.
 */
export function buildWorkerSandboxEnv(options: WorkerSandboxEnvOptions = {}): Record<string, string> {
  const source = options.baseEnv ?? (process.env as Record<string, string | undefined>);
  const out: Record<string, string> = {};

  for (const [key, val] of Object.entries(source)) {
    if (typeof val !== "string") continue;
    if ((STRIPPED_PARENT_HOOK_VARS as readonly string[]).includes(key)) continue;
    out[key] = val;
  }

  out.HOME = options.homeDir ?? "/home/jm";
  out.NO_COLOR = "1";
  out.AUTOLOOP_SANDBOX = "1";

  if (options.runId) {
    out.AUTOLOOP_RUN_ID = options.runId;
  }
  if (options.pathOverride) {
    out.PATH = options.pathOverride;
  }

  if (existsSync("/dev/shm") && (!out.TMPDIR || out.TMPDIR.includes(".bot-tmp"))) {
    out.TMPDIR = "/dev/shm";
  } else if (options.stateDir && options.runId) {
    const runTmp = join(options.stateDir, "tmp", options.runId);
    mkdirSync(runTmp, { recursive: true, mode: 0o700 });
    out.TMPDIR = runTmp;
  }

  if (options.extra) {
    for (const [k, v] of Object.entries(options.extra)) {
      out[k] = v;
    }
  }

  return out;
}
