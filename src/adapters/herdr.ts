import type { AutoloopConfig } from "../types.ts";

export interface HerdrWorkspaceInfo {
  workspace_id: string;
  label: string;
  number: number;
  pane_count: number;
  tab_count: number;
  agent_status?: string;
}

export interface HerdrPaneInfo {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  cwd: string;
  foreground_cwd?: string;
  agent?: string;
  agent_status?: string;
  display_agent?: string;
  title?: string;
  terminal_title_stripped?: string;
}

export interface HerdrForegroundProcess {
  pid: number;
  name?: string;
  cmdline?: string;
  cwd?: string;
  argv?: string[];
}

export interface HerdrPaneProcessInfo {
  pane_id: string;
  shell_pid?: number;
  foreground_processes: HerdrForegroundProcess[];
}

export interface HerdrRunner {
  exec(args: string[], timeoutMs?: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

const SHELL_NAMES = new Set(["bash", "zsh", "fish", "sh", "dash"]);

async function defaultHerdrExec(
  bin: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([bin, ...args], {
    env: { ...process.env, HOME: "/home/jm", NO_COLOR: "1" },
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

function extractResultJson<T>(raw: string): T | null {
  const idx = raw.indexOf("{");
  if (idx < 0) return null;
  try {
    const parsed = JSON.parse(raw.slice(idx)) as { result?: T };
    return parsed.result ?? null;
  } catch {
    return null;
  }
}

export class HerdrBridgeAdapter {
  private readonly runner: HerdrRunner;

  constructor(
    private readonly config: AutoloopConfig,
    runner?: HerdrRunner,
  ) {
    this.runner = runner ?? {
      exec: (args, timeoutMs) => defaultHerdrExec(config.ovis.herdrBin, args, timeoutMs),
    };
  }

  async listWorkspaces(): Promise<HerdrWorkspaceInfo[]> {
    const res = await this.runner.exec(["workspace", "list"]);
    if (res.exitCode !== 0) return [];
    const parsed = extractResultJson<{ workspaces?: HerdrWorkspaceInfo[] }>(res.stdout);
    return parsed?.workspaces ?? [];
  }

  async listPanes(workspaceId?: string): Promise<HerdrPaneInfo[]> {
    const args = workspaceId ? ["pane", "list", "--workspace", workspaceId] : ["pane", "list"];
    const res = await this.runner.exec(args);
    if (res.exitCode !== 0) return [];
    const parsed = extractResultJson<{ panes?: HerdrPaneInfo[] }>(res.stdout);
    return parsed?.panes ?? [];
  }

  async getProcessInfo(paneId: string): Promise<HerdrPaneProcessInfo | null> {
    const res = await this.runner.exec(["pane", "process-info", "--pane", paneId]);
    if (res.exitCode !== 0) return null;
    const parsed = extractResultJson<{ process_info?: HerdrPaneProcessInfo }>(res.stdout);
    return parsed?.process_info ?? null;
  }

  async readPane(paneId: string, lines = 40): Promise<{ ok: boolean; text: string }> {
    const res = await this.runner.exec([
      "pane",
      "read",
      paneId,
      "--lines",
      String(lines),
      "--format",
      "text",
    ]);
    if (res.exitCode !== 0) {
      return { ok: false, text: res.stderr.trim() || res.stdout.trim() };
    }
    return { ok: true, text: res.stdout };
  }

  private evaluatePaneProcess(
    paneId: string,
    info: HerdrPaneProcessInfo,
    expectedSubstring?: string,
    paneMeta?: HerdrPaneInfo,
    resolvedFrom?: string,
  ): { healthy: boolean; detail: string; resolvedPaneId: string } {
    const procs = info.foreground_processes ?? [];
    if (procs.length === 0) {
      return { healthy: false, detail: `pane ${paneId} has no foreground process`, resolvedPaneId: paneId };
    }
    const first = procs[0];
    const firstName = first.name ?? "";
    if (SHELL_NAMES.has(firstName)) {
      return {
        healthy: false,
        detail: `pane ${paneId} sitting at bare shell (${firstName})`,
        resolvedPaneId: paneId,
      };
    }
    if (expectedSubstring) {
      const needle = expectedSubstring.toLowerCase();
      const procMatched = procs.some(
        (p) =>
          (p.name ?? "").toLowerCase().includes(needle) ||
          (p.cmdline ?? "").toLowerCase().includes(needle) ||
          (p.cwd ?? "").toLowerCase().includes(needle) ||
          (p.argv ?? []).some((a) => String(a ?? "").toLowerCase().includes(needle)),
      );
      const metaMatched = Boolean(
        paneMeta &&
          ((paneMeta.display_agent ?? "").toLowerCase().includes(needle) ||
            (paneMeta.title ?? "").toLowerCase().includes(needle) ||
            (paneMeta.terminal_title_stripped ?? "").toLowerCase().includes(needle) ||
            (paneMeta.cwd ?? "").toLowerCase().includes(needle)),
      );
      if (!procMatched && !metaMatched) {
        return {
          healthy: false,
          detail: `pane ${paneId} running '${firstName || "unknown"}' instead of '${expectedSubstring}'`,
          resolvedPaneId: paneId,
        };
      }
    }
    const via = resolvedFrom && resolvedFrom !== paneId ? ` [resolved from ${resolvedFrom}]` : "";
    return {
      healthy: true,
      detail: `pane ${paneId} active (${firstName || "unknown"}, pid=${first.pid})${via}`,
      resolvedPaneId: paneId,
    };
  }

  async checkPaneProcess(
    paneId: string,
    expectedSubstring?: string,
    fallback?: { cwd?: string; panes?: HerdrPaneInfo[] },
  ): Promise<{ healthy: boolean; detail: string; resolvedPaneId: string }> {
    const directInfo = await this.getProcessInfo(paneId);
    const panes = fallback?.panes ?? (!directInfo && fallback?.cwd ? await this.listPanes() : undefined);
    const directMeta = panes?.find((p) => p.pane_id === paneId);

    if (directInfo) {
      const directRes = this.evaluatePaneProcess(paneId, directInfo, expectedSubstring, directMeta);
      if (directRes.healthy || !fallback?.cwd) {
        return directRes;
      }
      // If direct pane didn't match expectedSubstring (e.g., Korean display_agent) and we didn't have pane metadata yet, fetch metadata once
      if (!directMeta && expectedSubstring) {
        const fetchedPanes = await this.listPanes();
        const meta = fetchedPanes.find((p) => p.pane_id === paneId);
        if (meta) {
          return this.evaluatePaneProcess(paneId, directInfo, expectedSubstring, meta);
        }
      }
      return directRes;
    }

    if (fallback?.cwd) {
      const normCwd = fallback.cwd.replace(/\/+$/, "");
      const candidateList = (panes ?? (await this.listPanes())).filter((p) => {
        const pCwd = (p.cwd ?? "").replace(/\/+$/, "");
        const fgCwd = (p.foreground_cwd ?? "").replace(/\/+$/, "");
        return pCwd === normCwd || fgCwd === normCwd;
      });
      const needle = (expectedSubstring ?? "").toLowerCase();
      candidateList.sort((a, b) => {
        const score = (p: HerdrPaneInfo): number => {
          let s = 0;
          if (needle && ((p.display_agent ?? "").toLowerCase().includes(needle) || (p.title ?? "").toLowerCase().includes(needle))) s += 4;
          if (p.agent) s += 2;
          if (p.agent_status && p.agent_status !== "unknown") s += 1;
          return s;
        };
        return score(b) - score(a);
      });

      let bestFallback: { healthy: boolean; detail: string; resolvedPaneId: string } | null = null;
      for (const cand of candidateList) {
        const candInfo = await this.getProcessInfo(cand.pane_id);
        if (!candInfo) continue;
        const evalRes = this.evaluatePaneProcess(cand.pane_id, candInfo, expectedSubstring, cand, paneId);
        if (evalRes.healthy) return evalRes;
        if (!bestFallback) bestFallback = evalRes;
      }
      if (bestFallback) return bestFallback;
    }

    return {
      healthy: false,
      detail: `ovis/herdr pane ${paneId} unreachable or missing`,
      resolvedPaneId: paneId,
    };
  }

  async sendTextSafe(
    paneId: string,
    text: string,
    options?: { confirm?: boolean; dryRun?: boolean; pressEnter?: boolean },
  ): Promise<{ ok: boolean; detail: string }> {
    const confirmed = Boolean(options?.confirm) || this.config.ovis.allowUnsafeSendWithoutConfirm;
    if (!confirmed) {
      return {
        ok: false,
        detail: `Refused unsafe send to Ovis pane ${paneId} without explicit confirm=true`,
      };
    }
    if (options?.dryRun) {
      return { ok: true, detail: `dryRun: would send ${text.length} chars to ${paneId}` };
    }
    const sendRes = await this.runner.exec(["pane", "send-text", paneId, text]);
    if (sendRes.exitCode !== 0) {
      return { ok: false, detail: sendRes.stderr.trim() || `send-text exit ${sendRes.exitCode}` };
    }
    if (options?.pressEnter ?? true) {
      const keyRes = await this.runner.exec(["pane", "send-keys", paneId, "Enter"]);
      if (keyRes.exitCode !== 0) {
        return { ok: false, detail: `text sent but Enter failed: ${keyRes.stderr.trim()}` };
      }
    }
    return { ok: true, detail: `sent message to Ovis pane ${paneId}` };
  }

  async snapshot(): Promise<{
    workspaces: HerdrWorkspaceInfo[];
    panes: HerdrPaneInfo[];
    botChecks: Array<{ id: string; paneId: string; healthy: boolean; detail: string }>;
  }> {
    const [workspaces, panes] = await Promise.all([this.listWorkspaces(), this.listPanes()]);
    const botChecks: Array<{ id: string; paneId: string; healthy: boolean; detail: string }> = [];
    for (const bot of this.config.ovis.botPanes) {
      const chk = await this.checkPaneProcess(bot.paneId, bot.expectedCmd, { cwd: bot.cwd, panes });
      botChecks.push({ id: bot.id, paneId: chk.resolvedPaneId, healthy: chk.healthy, detail: chk.detail });
    }
    return { workspaces, panes, botChecks };
  }
}
