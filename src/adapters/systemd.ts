import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import type { HealthTargetConfig } from "../types.ts";
import type { HcAdapter } from "./hc.ts";
import type { HerdrBridgeAdapter } from "./herdr.ts";

export interface ProbeResult {
  targetId: string;
  healthy: boolean;
  suppressed: boolean;
  detail: string;
  activeState?: string;
  subState?: string;
  nRestarts?: number;
}

export interface SystemdRunner {
  exec(args: string[], timeoutMs?: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  checkHttp(url: string): Promise<{ ok: boolean; status: number | null; detail: string }>;
  checkUnixSocket(path: string): Promise<{ ok: boolean; detail: string }>;
}

async function defaultSystemdExec(
  args: string[],
  timeoutMs = 10_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["systemctl", "--user", ...args], {
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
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
  return { exitCode: timedOut ? 124 : exitCode, stdout, stderr };
}

async function defaultCheckHttp(url: string): Promise<{ ok: boolean; status: number | null; detail: string }> {
  try {
    // Second Brain's /ready waits up to 3 s for a refresh lock and then needs about 1.6 s to answer.
    const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
    return {
      ok: res.status >= 200 && res.status < 400,
      status: res.status,
      detail: `http ${res.status}`,
    };
  } catch (err) {
    return { ok: false, status: null, detail: String(err) };
  }
}

function defaultCheckUnixSocket(path: string): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    if (!existsSync(path)) {
      resolve({ ok: false, detail: `socket missing: ${path}` });
      return;
    }
    const sock = createConnection(path);
    const timer = setTimeout(() => {
      sock.destroy();
      resolve({ ok: false, detail: `socket connect timeout: ${path}` });
    }, 2000);
    sock.on("connect", () => {
      clearTimeout(timer);
      sock.end();
      resolve({ ok: true, detail: "socket reachable" });
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, detail: `socket error: ${err.message}` });
    });
  });
}

export class SystemdHealthAdapter {
  private readonly runner: SystemdRunner;

  constructor(
    private readonly hc: HcAdapter,
    runner?: SystemdRunner,
    private readonly herdr?: HerdrBridgeAdapter,
  ) {
    this.runner = runner ?? {
      exec: defaultSystemdExec,
      checkHttp: defaultCheckHttp,
      checkUnixSocket: defaultCheckUnixSocket,
    };
  }

  isSuppressed(target: HealthTargetConfig, globalDisableSentinel: string): boolean {
    if (globalDisableSentinel && existsSync(globalDisableSentinel)) return true;
    if (target.disableSentinel && existsSync(target.disableSentinel)) return true;
    return false;
  }

  async probeTarget(target: HealthTargetConfig, globalDisableSentinel: string): Promise<ProbeResult> {
    const suppressed = this.isSuppressed(target, globalDisableSentinel);

    if (target.kind === "hc_core") {
      const ping = await this.hc.ping();
      return {
        targetId: target.id,
        healthy: ping.ok,
        suppressed,
        detail: ping.ok ? `hc RPC ok (${ping.version ?? "unknown"})` : `hc RPC failed: ${ping.error ?? "unknown"}`,
      };
    }

    if (target.kind === "http_endpoint") {
      if (!target.httpUrl) {
        return {
          targetId: target.id,
          healthy: false,
          suppressed,
          detail: "missing httpUrl in config",
        };
      }
      const http = await this.runner.checkHttp(target.httpUrl);
      const accepted =
        http.ok ||
        (http.status !== null &&
          Array.isArray(target.acceptedHttpStatuses) &&
          target.acceptedHttpStatuses.includes(http.status));
      return {
        targetId: target.id,
        healthy: accepted,
        suppressed,
        detail: `${http.detail} (${target.httpUrl})`,
      };
    }

    if (target.kind === "ovis_pane") {
      if (!this.herdr || !target.paneId) {
        return {
          targetId: target.id,
          healthy: false,
          suppressed,
          detail: "herdr bridge adapter or paneId not configured",
        };
      }
      const res = await this.herdr.checkPaneProcess(target.paneId, target.expectedCmd, {
        cwd: target.cwd,
      });
      return {
        targetId: target.id,
        healthy: res.healthy,
        suppressed,
        detail: res.detail,
      };
    }

    const unit = target.unit;
    if (!unit) {
      return {
        targetId: target.id,
        healthy: false,
        suppressed,
        detail: "missing unit name in config",
      };
    }

    const show = await this.runner.exec([
      "show",
      unit,
      "-p",
      "LoadState",
      "-p",
      "ActiveState",
      "-p",
      "SubState",
      "-p",
      "MainPID",
      "-p",
      "NRestarts",
    ]);

    if (show.exitCode !== 0) {
      return {
        targetId: target.id,
        healthy: false,
        suppressed,
        detail: `systemctl show failed: ${show.stderr.trim() || show.exitCode}`,
      };
    }

    const rawLines = show.stdout
      .trim()
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    let loadState = "";
    let activeState = "";
    let subState = "";
    let nRestartsRaw = "0";

    if (rawLines.some((l) => l.includes("="))) {
      const kv = new Map<string, string>();
      for (const line of rawLines) {
        const eq = line.indexOf("=");
        if (eq > 0) kv.set(line.slice(0, eq), line.slice(eq + 1));
      }
      loadState = kv.get("LoadState") ?? "";
      activeState = kv.get("ActiveState") ?? "";
      subState = kv.get("SubState") ?? "";
      nRestartsRaw = kv.get("NRestarts") ?? "0";
    } else {
      // Backwards-compatible fallback for positional mock outputs
      [activeState = "", subState = "", , nRestartsRaw = "0", loadState = ""] = rawLines;
    }

    const nRestarts = Number.parseInt(nRestartsRaw, 10) || 0;
    if (loadState === "masked") {
      return {
        targetId: target.id,
        healthy: false,
        suppressed: true,
        detail: "systemd=masked (intentionally disabled)",
        activeState,
        subState,
        nRestarts,
      };
    }
    const details: string[] = [`systemd=${activeState}/${subState}`, `restarts=${nRestarts}`];

    let healthy = activeState === "active";

    if (healthy && target.httpUrl) {
      const http = await this.runner.checkHttp(target.httpUrl);
      details.push(http.detail);
      if (!http.ok) healthy = false;
    }

    if (healthy && target.unixSocket) {
      const sock = await this.runner.checkUnixSocket(target.unixSocket);
      details.push(sock.detail);
      if (!sock.ok) healthy = false;
    }

    return {
      targetId: target.id,
      healthy,
      suppressed,
      detail: details.join(", "),
      activeState,
      subState,
      nRestarts,
    };
  }

  async restartUnit(unit: string): Promise<{ ok: boolean; detail: string }> {
    await this.runner.exec(["reset-failed", unit]);
    const res = await this.runner.exec(["restart", unit], 25_000);
    return {
      ok: res.exitCode === 0,
      detail: res.exitCode === 0 ? `restarted ${unit}` : `restart failed: ${res.stderr.trim() || res.exitCode}`,
    };
  }
}
