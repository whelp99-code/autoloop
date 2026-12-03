import type { AutoloopConfig } from "../types.ts";

export interface GhPrSummary {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  mergeable: string;
  reviewDecision: string;
  updatedAt: string;
  statusCheckRollup?: Array<{
    name?: string;
    context?: string;
    state?: string;
    status?: string;
    conclusion?: string;
  }>;
}

export interface GhIssueSummary {
  number: number;
  title: string;
  url: string;
  updatedAt: string;
  labels: Array<{ name: string }>;
}

export interface GhRunSummary {
  databaseId: number;
  name: string;
  headBranch: string;
  headSha: string;
  status: string;
  conclusion: string | null;
  url: string;
  updatedAt: string;
}

export interface GhRunner {
  exec(args: string[], timeoutMs?: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

async function defaultGhExec(
  ghBin: string,
  args: string[],
  timeoutMs = 25_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([ghBin, ...args], {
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
  return {
    exitCode: timedOut ? 124 : exitCode,
    stdout,
    stderr,
  };
}

export class GhAdapter {
  private readonly runner: GhRunner;

  constructor(
    private readonly config: AutoloopConfig,
    runner?: GhRunner,
  ) {
    this.runner = runner ?? {
      exec: (args, timeoutMs) => defaultGhExec(config.github.ghBin, args, timeoutMs),
    };
  }

  async listOpenPrs(repo: string): Promise<{ ok: boolean; items: GhPrSummary[]; error?: string }> {
    const res = await this.runner.exec([
      "pr",
      "list",
      "-R",
      repo,
      "--state",
      "open",
      "--limit",
      "20",
      "--json",
      "number,title,url,isDraft,headRefName,headRefOid,baseRefName,mergeable,reviewDecision,updatedAt,statusCheckRollup",
    ]);
    if (res.exitCode !== 0) {
      return { ok: false, items: [], error: res.stderr.trim() || `gh exit ${res.exitCode}` };
    }
    try {
      return { ok: true, items: JSON.parse(res.stdout) as GhPrSummary[] };
    } catch (err) {
      return { ok: false, items: [], error: String(err) };
    }
  }

  async listOpenIssues(repo: string): Promise<{ ok: boolean; items: GhIssueSummary[]; error?: string }> {
    const res = await this.runner.exec([
      "issue",
      "list",
      "-R",
      repo,
      "--state",
      "open",
      "--limit",
      "15",
      "--json",
      "number,title,url,updatedAt,labels",
    ]);
    if (res.exitCode !== 0) {
      return { ok: false, items: [], error: res.stderr.trim() || `gh exit ${res.exitCode}` };
    }
    try {
      return { ok: true, items: JSON.parse(res.stdout) as GhIssueSummary[] };
    } catch (err) {
      return { ok: false, items: [], error: String(err) };
    }
  }

  async listRecentRuns(repo: string, branch = "main"): Promise<{ ok: boolean; items: GhRunSummary[]; error?: string }> {
    const res = await this.runner.exec([
      "run",
      "list",
      "-R",
      repo,
      "--branch",
      branch,
      "--limit",
      "5",
      "--json",
      "databaseId,name,headBranch,headSha,status,conclusion,url,updatedAt",
    ]);
    if (res.exitCode !== 0) {
      return { ok: false, items: [], error: res.stderr.trim() || `gh exit ${res.exitCode}` };
    }
    try {
      return { ok: true, items: JSON.parse(res.stdout) as GhRunSummary[] };
    } catch (err) {
      return { ok: false, items: [], error: String(err) };
    }
  }

  async listCommitStatuses(repo: string, sha: string): Promise<Array<{ context: string; state: string; description?: string }>> {
    const res = await this.runner.exec(["api", `repos/${repo}/commits/${sha}/statuses`]);
    if (res.exitCode !== 0) return [];
    try {
      return JSON.parse(res.stdout) as Array<{ context: string; state: string; description?: string }>;
    } catch {
      return [];
    }
  }
}
