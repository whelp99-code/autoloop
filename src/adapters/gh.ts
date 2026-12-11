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
  labels?: Array<{ name: string }>;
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

export interface UnresolvedReviewThread {
  path: string | null;
  line: number | null;
  isOutdated: boolean;
  comments: Array<{ author: string; body: string }>;
}

export interface PrMergeReadiness {
  ok: boolean;
  error?: string;
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  mergeable: string;
  mergeStateStatus: string;
  reviewDecision: string;
  unresolvedThreadCount: number;
  unresolvedThreads?: UnresolvedReviewThread[];
  totalChecks: number;
  failingChecks: string[];
  pendingChecks: string[];
  codexHasUnresolvedFindings: boolean;
  allowMergeCommit: boolean;
  allowSquashMerge: boolean;
  allowRebaseMerge: boolean;
  commentsText: string[];
}

const PR_MERGE_READINESS_QUERY = `
query($owner:String!, $name:String!, $pr:Int!) {
  repository(owner:$owner, name:$name) {
    mergeCommitAllowed
    squashMergeAllowed
    rebaseMergeAllowed
    pullRequest(number:$pr) {
      number
      title
      body
      url
      state
      isDraft
      baseRefName
      headRefName
      headRefOid
      mergeable
      mergeStateStatus
      reviewDecision
      reviewThreads(first:50) {
        nodes {
          isResolved
          isOutdated
          path
          line
          comments(last:5) {
            nodes {
              body
              author { login }
            }
          }
        }
      }
      comments(last:25) {
        nodes { body }
      }
      commits(last:1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first:100) {
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion }
                  ... on StatusContext { context state }
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

export function parseCodexHasUnresolvedFindings(comments: readonly string[], expectedSha?: string): boolean {
  for (let i = comments.length - 1; i >= 0; i--) {
    const body = comments[i] ?? "";
    const match = body.match(/<!--\s*codex-review-state:v1\s+(\{[\s\S]*?\})\s*-->/);
    if (!match) continue;
    try {
      const parsed = JSON.parse(match[1]) as {
        code_review?: { commit_sha?: string | null; has_unresolved_findings?: boolean | null; status?: string | null };
        security_review?: { commit_sha?: string | null; has_unresolved_findings?: boolean | null; status?: string | null };
      };
      const code = parsed.code_review;
      const sec = parsed.security_review;
      const codeRelevant = !expectedSha || !code?.commit_sha || code.commit_sha === expectedSha;
      const secRelevant = !expectedSha || !sec?.commit_sha || sec.commit_sha === expectedSha;
      if ((codeRelevant && code?.has_unresolved_findings === true) || (secRelevant && sec?.has_unresolved_findings === true)) {
        return true;
      }
      if (codeRelevant && code?.status === "completed") {
        return false;
      }
    } catch {
      // Ignore malformed machine comment and check older comments
    }
  }
  return false;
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
      "number,title,url,isDraft,headRefName,headRefOid,baseRefName,mergeable,reviewDecision,updatedAt,labels,statusCheckRollup",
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
      "100",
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

  /** Fetch PR mergeability, CI checks, unresolved review threads, and comments via GraphQL. */
  async inspectPrMergeReadiness(repo: string, prNumber: number): Promise<PrMergeReadiness> {
    const baseFail = (error: string): PrMergeReadiness => ({
      ok: false,
      error,
      number: prNumber,
      title: "",
      body: "",
      url: "",
      state: "",
      isDraft: true,
      baseRefName: "",
      headRefName: "",
      headRefOid: "",
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
      reviewDecision: "",
      unresolvedThreadCount: 0,
      totalChecks: 0,
      failingChecks: [],
      pendingChecks: [],
      codexHasUnresolvedFindings: false,
      allowMergeCommit: false,
      allowSquashMerge: false,
      allowRebaseMerge: false,
      commentsText: [],
    });

    const parts = repo.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return baseFail(`invalid repo slug: ${repo}`);
    }
    const [owner, name] = parts;
    const res = await this.runner.exec([
      "api",
      "graphql",
      "-f",
      `query=${PR_MERGE_READINESS_QUERY}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `pr=${prNumber}`,
    ]);
    if (res.exitCode !== 0) {
      return baseFail(res.stderr.trim() || `gh graphql exit ${res.exitCode}`);
    }

    try {
      const payload = JSON.parse(res.stdout) as {
        data?: {
          repository?: {
            mergeCommitAllowed?: boolean;
            squashMergeAllowed?: boolean;
            rebaseMergeAllowed?: boolean;
            pullRequest?: {
              number: number;
              title: string;
              body: string | null;
              url: string;
              state: string;
              isDraft: boolean;
              baseRefName: string;
              headRefName: string;
              headRefOid: string;
              mergeable: string;
              mergeStateStatus: string;
              reviewDecision: string | null;
              reviewThreads?: {
                nodes?: Array<{
                  isResolved?: boolean;
                  isOutdated?: boolean;
                  path?: string | null;
                  line?: number | null;
                  comments?: { nodes?: Array<{ body?: string | null; author?: { login?: string | null } | null }> };
                }>;
              };
              comments?: { nodes?: Array<{ body?: string | null }> };
              commits?: {
                nodes?: Array<{
                  commit?: {
                    statusCheckRollup?: {
                      contexts?: {
                        nodes?: Array<{
                          __typename?: string;
                          name?: string;
                          context?: string;
                          status?: string;
                          conclusion?: string | null;
                          state?: string;
                        }>;
                      };
                    } | null;
                  };
                }>;
              };
            } | null;
          } | null;
        };
      };

      const repoNode = payload.data?.repository;
      const pr = repoNode?.pullRequest;
      if (!repoNode || !pr) {
        return baseFail(`PR #${prNumber} not found in ${repo}`);
      }

      const threads = pr.reviewThreads?.nodes ?? [];
      const unresolvedRaw = threads.filter((t) => t.isResolved === false);
      const unresolvedThreadCount = unresolvedRaw.length;
      const unresolvedThreads: UnresolvedReviewThread[] = unresolvedRaw.map((t) => ({
        path: t.path ?? null,
        line: typeof t.line === "number" ? t.line : null,
        isOutdated: Boolean(t.isOutdated),
        comments: (t.comments?.nodes ?? [])
          .filter((c) => Boolean(c.body))
          .map((c) => ({
            author: c.author?.login ?? "reviewer",
            body: String(c.body ?? "").slice(0, 600),
          })),
      }));
      const commentsText = (pr.comments?.nodes ?? []).map((c) => c.body ?? "").filter(Boolean);
      const contexts = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];

      const failingChecks: string[] = [];
      const pendingChecks: string[] = [];
      for (const ctx of contexts) {
        if (ctx.__typename === "CheckRun") {
          const checkName = ctx.name || "check";
          if (ctx.status !== "COMPLETED") {
            pendingChecks.push(`${checkName}=${ctx.status ?? "PENDING"}`);
          } else if (!["SUCCESS", "NEUTRAL", "SKIPPED"].includes(String(ctx.conclusion ?? "").toUpperCase())) {
            failingChecks.push(`${checkName}=${ctx.conclusion ?? "FAILED"}`);
          }
        } else {
          const checkName = ctx.context || "status";
          const st = String(ctx.state ?? "").toUpperCase();
          if (st === "PENDING" || st === "EXPECTED") {
            pendingChecks.push(`${checkName}=${st}`);
          } else if (st !== "SUCCESS") {
            failingChecks.push(`${checkName}=${st || "UNKNOWN"}`);
          }
        }
      }

      return {
        ok: true,
        number: pr.number,
        title: pr.title ?? "",
        body: pr.body ?? "",
        url: pr.url ?? "",
        state: String(pr.state ?? ""),
        isDraft: Boolean(pr.isDraft),
        baseRefName: pr.baseRefName ?? "",
        headRefName: pr.headRefName ?? "",
        headRefOid: pr.headRefOid ?? "",
        mergeable: String(pr.mergeable ?? "UNKNOWN"),
        mergeStateStatus: String(pr.mergeStateStatus ?? "UNKNOWN"),
        reviewDecision: pr.reviewDecision ?? "",
        unresolvedThreadCount,
        unresolvedThreads,
        totalChecks: contexts.length,
        failingChecks,
        pendingChecks,
        codexHasUnresolvedFindings: parseCodexHasUnresolvedFindings(commentsText, pr.headRefOid),
        allowMergeCommit: Boolean(repoNode.mergeCommitAllowed),
        allowSquashMerge: Boolean(repoNode.squashMergeAllowed),
        allowRebaseMerge: Boolean(repoNode.rebaseMergeAllowed),
        commentsText,
      };
    } catch (err) {
      return baseFail(String(err));
    }
  }

  /** Collect bounded failed GitHub Actions logs for a PR head commit to brief Hide remediation conductors. */
  async inspectFailedCiLogs(repo: string, headSha: string, maxRuns = 2): Promise<string[]> {
    const runsRes = await this.runner.exec([
      "run",
      "list",
      "-R",
      repo,
      "--commit",
      headSha,
      "--limit",
      "8",
      "--json",
      "databaseId,name,conclusion,status,url",
    ]);
    if (runsRes.exitCode !== 0) return [];
    let runs: Array<{ databaseId: number; name: string; conclusion: string | null; url: string }> = [];
    try {
      runs = JSON.parse(runsRes.stdout) as typeof runs;
    } catch {
      return [];
    }
    const failed = runs
      .filter((r) => ["failure", "timed_out", "action_required"].includes(String(r.conclusion ?? "").toLowerCase()))
      .slice(0, maxRuns);
    const out: string[] = [];
    for (const run of failed) {
      const logRes = await this.runner.exec(["run", "view", String(run.databaseId), "-R", repo, "--log-failed"], 25_000);
      const excerpt = `${logRes.stdout}\n${logRes.stderr}`.trim().slice(-2400);
      out.push(`### Workflow: ${run.name} (${run.url})\n${excerpt || "(no failed step log)"}`);
    }
    return out;
  }

  /** Commits `branch` has on origin beyond `base`, or null when the branch or comparison is unavailable. */
  async branchAheadBy(repo: string, base: string, branch: string): Promise<number | null> {
    const res = await this.runner.exec(["api", `repos/${repo}/compare/${base}...${branch}`, "--jq", ".ahead_by"]);
    if (res.exitCode !== 0) return null;
    const ahead = Number(res.stdout.trim());
    return Number.isFinite(ahead) ? ahead : null;
  }

  async createPr(
    repo: string,
    params: { base: string; head: string; title: string; body: string },
  ): Promise<{ ok: boolean; number?: number; url?: string; error?: string }> {
    const res = await this.runner.exec([
      "pr",
      "create",
      "-R",
      repo,
      "--base",
      params.base,
      "--head",
      params.head,
      "--title",
      params.title,
      "--body",
      params.body,
    ]);
    const url = res.stdout.match(/https:\/\/github\.com\/\S+\/pull\/(\d+)/);
    if (res.exitCode !== 0 || !url) {
      return { ok: false, error: res.stderr.trim() || `gh pr create exit ${res.exitCode}` };
    }
    return { ok: true, number: Number(url[1]), url: url[0] };
  }

  async commentIssue(repo: string, issueNumber: number, body: string): Promise<{ ok: boolean; error?: string }> {
    const res = await this.runner.exec(["issue", "comment", String(issueNumber), "-R", repo, "--body", body]);
    return res.exitCode === 0 ? { ok: true } : { ok: false, error: res.stderr.trim() || `gh issue comment exit ${res.exitCode}` };
  }

  async closeIssueCompleted(repo: string, issueNumber: number, comment: string): Promise<{ ok: boolean; error?: string }> {
    const res = await this.runner.exec([
      "issue",
      "close",
      String(issueNumber),
      "-R",
      repo,
      "--reason",
      "completed",
      "--comment",
      comment,
    ]);
    return res.exitCode === 0 ? { ok: true } : { ok: false, error: res.stderr.trim() || `gh issue close exit ${res.exitCode}` };
  }

  /** Merge an already-verified PR using strict `--match-head-commit` protection (never `--admin`). */
  async mergePr(
    repo: string,
    prNumber: number,
    expectedHeadOid: string,
    method: "squash" | "merge" | "rebase" = "squash",
  ): Promise<{ ok: boolean; output: string; error?: string }> {
    const methodFlag = method === "merge" ? "--merge" : method === "rebase" ? "--rebase" : "--squash";
    const res = await this.runner.exec([
      "pr",
      "merge",
      String(prNumber),
      "-R",
      repo,
      methodFlag,
      "--match-head-commit",
      expectedHeadOid,
    ]);
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    if (res.exitCode !== 0) {
      return { ok: false, output: combined, error: res.stderr.trim() || `gh pr merge exit ${res.exitCode}` };
    }
    return { ok: true, output: combined };
  }
}
