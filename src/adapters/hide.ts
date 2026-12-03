import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { AutoloopConfig, HideBridgeSnapshot } from "../types.ts";

export interface HideRunner {
  exec(
    args: string[],
    options: { cwd: string; env: Record<string, string>; timeoutMs?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

async function defaultHideExec(
  bin: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([bin, ...args], {
    cwd: options.cwd,
    env: {
      ...process.env,
      NO_COLOR: "1",
      ...options.env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  const timeoutMs = options.timeoutMs ?? 10_000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return {
    exitCode: timedOut ? 124 : exitCode,
    stdout,
    stderr: timedOut ? `${stderr}\n[timeout after ${timeoutMs}ms]`.trim() : stderr,
  };
}

export function redactHideSecrets(text: string): string {
  return text.replace(/(token=)([A-Za-z0-9._-]+)/gi, "$1<REDACTED>");
}

export class HideAdapter {
  private readonly runner: HideRunner;

  constructor(
    private readonly config: AutoloopConfig,
    runner?: HideRunner,
  ) {
    this.runner = runner ?? {
      exec: (args, opts) => defaultHideExec(config.hide.bin, args, opts),
    };
  }

  private hideEnv(): Record<string, string> {
    return {
      HOME: this.config.hide.homeDir,
      HIDE_STATE_DIR: this.config.hide.stateDir,
      HIDE_ACCESS: this.config.hide.accessToolName,
    };
  }

  readStateMetadata(): {
    registeredPaths: string[];
    openMissions: Array<{ id: string; title: string; status: string; project: string }>;
  } {
    const coreStatePath = join(this.config.hide.stateDir, "core-state.json");
    const missionsIdxPath = join(this.config.hide.stateDir, "missions", "index.json");

    const registeredPaths: string[] = [];
    if (existsSync(coreStatePath)) {
      try {
        const parsed = JSON.parse(readFileSync(coreStatePath, "utf-8")) as {
          workspace_registrations?: Array<{ path?: string; device_id?: string }>;
        };
        for (const reg of parsed.workspace_registrations ?? []) {
          if (reg.path && existsSync(reg.path)) {
            registeredPaths.push(reg.path);
          }
        }
      } catch {
        // ignore unreadable core state
      }
    }

    const openMissions: Array<{ id: string; title: string; status: string; project: string }> = [];
    if (existsSync(missionsIdxPath)) {
      try {
        const idx = JSON.parse(readFileSync(missionsIdxPath, "utf-8")) as {
          missions?: Array<{ id: string; title: string; status: string; project: string }>;
        };
        for (const m of idx.missions ?? []) {
          if (m.status !== "done" && m.status !== "cancelled") {
            openMissions.push(m);
          }
        }
      } catch {
        // ignore
      }
    }

    return { registeredPaths, openMissions };
  }

  pickRegisteredCwd(preferred?: string | null): string | null {
    const { registeredPaths } = this.readStateMetadata();
    if (preferred && registeredPaths.includes(preferred)) {
      return preferred;
    }
    return registeredPaths[0] ?? null;
  }

  async status(): Promise<{
    running: boolean;
    pid: number | null;
    port: number | null;
    idleRemainingSec: number | null;
  }> {
    const cwd = this.pickRegisteredCwd() ?? this.config.workspaceRoot;
    const jsonRes = await this.runner.exec(["status", "--json"], {
      cwd,
      env: this.hideEnv(),
    });
    let running = false;
    let pid: number | null = null;
    let port: number | null = null;
    if (jsonRes.exitCode === 0 && jsonRes.stdout.trim()) {
      try {
        const parsed = JSON.parse(jsonRes.stdout) as {
          running?: boolean;
          pid?: number;
          port?: number;
        };
        running = Boolean(parsed.running);
        pid = parsed.pid ?? null;
        port = parsed.port ?? null;
      } catch {
        // fallback below
      }
    }

    let idleRemainingSec: number | null = null;
    const textRes = await this.runner.exec(["status"], {
      cwd,
      env: this.hideEnv(),
    });
    const idleMatch = /\bidle\s+(\d+)s\s+remaining\b/i.exec(textRes.stdout);
    if (idleMatch) {
      idleRemainingSec = Number(idleMatch[1]);
    }

    return { running, pid, port, idleRemainingSec };
  }

  async accessStatus(cwdOverride?: string | null): Promise<{
    state: HideBridgeSnapshot["accessState"];
    reason: string | null;
    raw: Record<string, unknown> | null;
  }> {
    const cwd = cwdOverride ?? this.pickRegisteredCwd();
    if (!cwd) {
      return {
        state: "error",
        reason: "no registered project checkout found in Hide core-state.json",
        raw: null,
      };
    }

    const res = await this.runner.exec(["access", "status", "--json"], {
      cwd,
      env: this.hideEnv(),
    });
    try {
      const parsed = JSON.parse(res.stdout) as {
        ok?: boolean;
        value?: { state?: string; level?: string };
        error?: { code?: string; message?: string };
      };
      if (!parsed.ok) {
        const code = parsed.error?.code ?? parsed.error?.message ?? "access_status_failed";
        if (code === "access_not_connected") {
          return { state: "not_connected", reason: parsed.error?.message ?? code, raw: parsed as Record<string, unknown> };
        }
        if (code === "access_pending") {
          return { state: "pending", reason: parsed.error?.message ?? code, raw: parsed as Record<string, unknown> };
        }
        if (code === "access_view_only") {
          return { state: "connected_view", reason: parsed.error?.message ?? code, raw: parsed as Record<string, unknown> };
        }
        return {
          state: "error",
          reason: code,
          raw: parsed as Record<string, unknown>,
        };
      }
      const st = parsed.value?.state ?? "not_connected";
      if (st === "connected") {
        // Verify write capability conservatively using access list or explicit level if present
        const level = String(parsed.value?.level ?? "").toLowerCase();
        if (level === "view") {
          return { state: "connected_view", reason: null, raw: parsed as Record<string, unknown> };
        }
        return { state: "connected_act", reason: null, raw: parsed as Record<string, unknown> };
      }
      if (st === "pending") {
        return { state: "pending", reason: "awaiting operator approval in Hide Settings > External tools", raw: parsed as Record<string, unknown> };
      }
      return { state: "not_connected", reason: st, raw: parsed as Record<string, unknown> };
    } catch {
      return {
        state: "error",
        reason: redactHideSecrets(res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`),
        raw: null,
      };
    }
  }

  async requestAccess(toolName = this.config.hide.accessToolName): Promise<{
    ok: boolean;
    state: string;
    message: string;
  }> {
    const cwd = this.pickRegisteredCwd();
    if (!cwd) {
      return {
        ok: false,
        state: "checkout_not_registered",
        message: "No registered project checkout exists in Hide state to anchor access request",
      };
    }
    const res = await this.runner.exec(
      ["access", "request", "--name", toolName, "--no-wait", "--json"],
      { cwd, env: this.hideEnv() },
    );
    try {
      const parsed = JSON.parse(res.stdout) as {
        ok?: boolean;
        value?: { state?: string };
        error?: { code?: string; message?: string };
      };
      if (parsed.ok) {
        return {
          ok: true,
          state: parsed.value?.state ?? "pending",
          message: `Hide external access requested as '${toolName}' (${parsed.value?.state ?? "pending"})`,
        };
      }
      return {
        ok: false,
        state: parsed.error?.code ?? "error",
        message: parsed.error?.message ?? res.stdout.trim(),
      };
    } catch {
      return {
        ok: false,
        state: "error",
        message: redactHideSecrets(res.stderr.trim() || res.stdout.trim()),
      };
    }
  }

  async psCount(cwdOverride?: string | null): Promise<number> {
    const cwd = cwdOverride ?? this.pickRegisteredCwd();
    if (!cwd) return 0;
    const res = await this.runner.exec(["ps", "--all", "--json"], {
      cwd,
      env: this.hideEnv(),
    });
    if (res.exitCode !== 0) return 0;
    try {
      const parsed = JSON.parse(res.stdout) as {
        value?: { agents?: Array<{ state?: string }> };
      };
      return (parsed.value?.agents ?? []).filter((a) => a.state === "running").length;
    } catch {
      return 0;
    }
  }

  async snapshot(): Promise<HideBridgeSnapshot> {
    const meta = this.readStateMetadata();
    const status = await this.status();
    if (!status.running) {
      return {
        running: false,
        pid: null,
        port: null,
        idleRemainingSec: null,
        accessState: "error",
        accessReason: "hided not running",
        liveAgentCount: 0,
        openMissionCount: meta.openMissions.length,
        registeredCheckoutCount: meta.registeredPaths.length,
      };
    }

    const cwd = this.pickRegisteredCwd();
    const acc = await this.accessStatus(cwd);
    const liveAgentCount = await this.psCount(cwd);

    // Also inspect whether pending external-access files exist in Hide state
    const accessDir = join(this.config.hide.stateDir, "access");
    let effectiveState = acc.state;
    let effectiveReason = acc.reason;
    if (acc.state === "connected_act") {
      // Probe one read-only access list call to differentiate view vs act if level wasn't explicit
      const listRes = await this.runner.exec(["access", "list", "--json"], {
        cwd: cwd!,
        env: this.hideEnv(),
      });
      try {
        const lp = JSON.parse(listRes.stdout) as {
          ok?: boolean;
          value?: { connections?: Array<{ name?: string; level?: string }> };
          error?: { code?: string };
        };
        if (lp.ok) {
          const mine = (lp.value?.connections ?? []).find(
            (c) => c.name === this.config.hide.accessToolName,
          );
          if (mine?.level === "view") {
            effectiveState = "connected_view";
            effectiveReason = "Hide access granted as view-only; switch to Act in Settings > External tools";
          }
        } else if (lp.error?.code === "access_pending") {
          effectiveState = "pending";
        }
      } catch {
        // ignore
      }
    } else if (acc.state === "not_connected" && existsSync(accessDir)) {
      try {
        if (readdirSync(accessDir).some((f) => f.includes(this.config.hide.accessToolName))) {
          effectiveReason = "external access file exists but awaiting Hide approval/connection";
        }
      } catch {
        // ignore
      }
    }

    return {
      running: status.running,
      pid: status.pid,
      port: status.port,
      idleRemainingSec: status.idleRemainingSec,
      accessState: effectiveState,
      accessReason: effectiveReason,
      liveAgentCount,
      openMissionCount: meta.openMissions.length,
      registeredCheckoutCount: meta.registeredPaths.length,
    };
  }

  async spawnAgent(options: {
    repoPath: string;
    name: string;
    intent: string;
    kind: string;
    briefFile: string;
  }): Promise<{ ok: boolean; agentId?: string; reason?: string }> {
    const res = await this.runner.exec(
      [
        "agent",
        "spawn",
        "--name",
        options.name,
        "--intent",
        options.intent,
        "--kind",
        options.kind,
        "--repo",
        options.repoPath,
        "--brief-file",
        options.briefFile,
      ],
      {
        cwd: options.repoPath,
        env: this.hideEnv(),
        timeoutMs: 25_000,
      },
    );
    try {
      const parsed = JSON.parse(res.stdout) as {
        ok?: boolean;
        value?: { id?: string };
        error?: { code?: string; message?: string };
      };
      if (parsed.ok) {
        return { ok: true, agentId: parsed.value?.id };
      }
      return { ok: false, reason: parsed.error?.code ?? parsed.error?.message ?? res.stdout.trim() };
    } catch {
      return {
        ok: res.exitCode === 0,
        reason: redactHideSecrets(res.stderr.trim() || res.stdout.trim()),
      };
    }
  }
}
