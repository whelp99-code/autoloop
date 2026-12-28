import type { AutoloopStore } from "./store.ts";
import type { AutoloopConfig } from "./types.ts";

export interface OwnerDecisionEntry {
  id: string;
  repo: string | null;
  targetRef: string | null;
  title: string;
  summary: string | null;
  url: string | null;
}

export interface OwnerGhRunner {
  exec(args: string[], timeoutMs?: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

async function defaultGhExec(
  ghBin: string,
  args: string[],
  timeoutMs = 20_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([ghBin, ...args], {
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

export function listOwnerDecisions(store: AutoloopStore): OwnerDecisionEntry[] {
  const blocked = store.listWorkItems({ track: "github", state: "blocked", limit: 100, orderBy: "recent" });
  return blocked
    .filter((i) => i.kind === "owner_decision" || i.kind === "failure_decision" || /owner decision/i.test(i.resultSummary ?? ""))
    .map((i) => ({
      id: i.id,
      repo: i.repo,
      targetRef: i.targetRef,
      title: i.title.replace(/^\[.*?\]\s*/, ""),
      summary: i.resultSummary,
      url: typeof i.payload.url === "string" ? i.payload.url : null,
    }));
}

export function parseOwnerTargetRef(
  config: AutoloopConfig,
  rawTarget: string,
): { repo: string; number: number; kind: "issue" | "pr" } | null {
  const trimmed = rawTarget.trim();
  const match = /^([^#\s]+?)(?:#|(?:\/(?:issues|pull)\/))(\d+)$/i.exec(trimmed);
  if (!match) return null;
  const rawRepo = match[1].replace(/^https?:\/\/github\.com\//i, "").replace(/\/+$/, "");
  const num = Number.parseInt(match[2], 10);
  if (!Number.isFinite(num) || num <= 0) return null;

  const isPr = /\/pull\/\d+$/i.test(trimmed);
  if (rawRepo.includes("/")) {
    return { repo: rawRepo, number: num, kind: isPr ? "pr" : "issue" };
  }
  const matched = config.github.repos.find(
    (r) => r.repo.toLowerCase().endsWith(`/${rawRepo.toLowerCase()}`) || r.repo.toLowerCase().includes(rawRepo.toLowerCase()),
  );
  if (!matched) return null;
  return { repo: matched.repo, number: num, kind: isPr ? "pr" : "issue" };
}

export async function applyOwnerDecision(
  config: AutoloopConfig,
  store: AutoloopStore,
  params: {
    action: "approve" | "hold";
    target: string;
    scope?: string;
    reason?: string;
    dryRun?: boolean;
    runner?: OwnerGhRunner;
  },
): Promise<{ ok: boolean; repo?: string; number?: number; commands: string[][]; detail: string }> {
  const parsed = parseOwnerTargetRef(config, params.target);
  if (!parsed) {
    return {
      ok: false,
      commands: [],
      detail: `Could not parse target '${params.target}'. Use <owner/repo>#<num> or <short-repo>#<num>.`,
    };
  }

  const label = params.action === "approve" ? "owner-approved" : "hold";
  const commentBody =
    params.action === "approve"
      ? `[대표 승인 범위]\n${params.scope?.trim() || "지정된 범위 내 구현·검증 승인 (대외 발송·실제 결제/신고·운영 배포는 별도 승인 유지)"}`
      : `autoloop 대표 보류 지정: ${params.reason?.trim() || "hold"}`;

  const subcmd = parsed.kind === "pr" ? "pr" : "issue";
  const commands: string[][] = [
    [subcmd, "comment", String(parsed.number), "-R", parsed.repo, "--body", commentBody],
    [subcmd, "edit", String(parsed.number), "-R", parsed.repo, "--add-label", label],
  ];

  if (params.dryRun) {
    return {
      ok: true,
      repo: parsed.repo,
      number: parsed.number,
      commands,
      detail: `dryRun: would apply '${label}' to ${parsed.repo}#${parsed.number}`,
    };
  }

  const runner: OwnerGhRunner = params.runner ?? {
    exec: (args, timeoutMs) => defaultGhExec(config.github.ghBin, args, timeoutMs),
  };

  for (const args of commands) {
    const res = await runner.exec(args);
    if (res.exitCode !== 0) {
      return {
        ok: false,
        repo: parsed.repo,
        number: parsed.number,
        commands,
        detail: `gh ${args.slice(0, 2).join(" ")} failed: ${(res.stderr || res.stdout).trim().slice(0, 200)}`,
      };
    }
  }

  store.audit("owner.decision_applied", `${parsed.repo}#${parsed.number}`, {
    action: params.action,
    label,
  });

  return {
    ok: true,
    repo: parsed.repo,
    number: parsed.number,
    commands,
    detail: `Applied '${label}' and comment to ${parsed.repo}#${parsed.number}`,
  };
}
