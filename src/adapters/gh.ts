import { createHash } from "node:crypto";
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
  /** Present when `gh pr list` included body. Missing means the list did not carry it. */
  body?: string | null;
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

export type ReadinessFailureClass = "partial" | "malformed" | "truncated" | "unavailable" | "identity" | "invalid_ci";

export interface PrMergeReadiness {
  ok: boolean;
  error?: string;
  failureClass?: ReadinessFailureClass;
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
  codexReviewState: CodexReviewState;
  allowMergeCommit: boolean;
  allowSquashMerge: boolean;
  allowRebaseMerge: boolean;
  commentsText: string[];
  labels?: string[];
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
      labels(first:100) {
        pageInfo { hasNextPage }
        nodes { name }
      }
      reviewThreads(first:50) {
        pageInfo { hasNextPage }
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
        pageInfo { hasPreviousPage }
        nodes { body }
      }
      commits(last:1) {
        pageInfo { hasPreviousPage }
        nodes {
          commit {
            statusCheckRollup {
              contexts(first:100) {
                pageInfo { hasNextPage }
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

export type CodexReviewState = "unresolved" | "clear" | "unavailable" | "absent";

type CodexLane = { commit_sha?: string | null; has_unresolved_findings?: boolean | null; status?: string | null };

function laneCodexState(lane: CodexLane | null | undefined, relevant: boolean): CodexReviewState | null {
  if (!relevant || !lane) return null;
  if (lane.status === "failed") return "unavailable";
  if (lane.has_unresolved_findings === true) return "unresolved";
  if (lane.status === "completed") return "clear";
  return null;
}

function combineCodexStates(states: readonly CodexReviewState[]): CodexReviewState {
  if (states.includes("unresolved")) return "unresolved";
  if (states.includes("unavailable")) return "unavailable";
  if (states.includes("clear")) return "clear";
  return "absent";
}

/** Latest machine comment for this head. `failed` is review-unavailable even when the flag is true. */
export function parseCodexReviewState(comments: readonly string[], expectedSha?: string): CodexReviewState {
  for (let i = comments.length - 1; i >= 0; i--) {
    const body = comments[i] ?? "";
    const match = body.match(/<!--\s*codex-review-state:v1\s+(\{[\s\S]*?\})\s*-->/);
    if (!match?.[1]) continue;
    try {
      const parsed = JSON.parse(match[1]) as { code_review?: CodexLane; security_review?: CodexLane };
      const code = parsed.code_review;
      const sec = parsed.security_review;
      const states = [
        laneCodexState(code, !expectedSha || !code?.commit_sha || code.commit_sha === expectedSha),
        laneCodexState(sec, !expectedSha || !sec?.commit_sha || sec.commit_sha === expectedSha),
      ].filter((state): state is CodexReviewState => state !== null);
      if (states.length === 0) continue;
      return combineCodexStates(states);
    } catch {
      // Ignore malformed machine comment and check older comments
    }
  }
  return "absent";
}

export function parseCodexHasUnresolvedFindings(comments: readonly string[], expectedSha?: string): boolean {
  return parseCodexReviewState(comments, expectedSha) === "unresolved";
}

export interface GhRunner {
  exec(args: string[], timeoutMs?: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

const CHECK_RUN_STATUSES = new Set(["COMPLETED", "IN_PROGRESS", "QUEUED", "PENDING", "WAITING", "REQUESTED"]);
const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAILING_CONCLUSIONS = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STALE", "STARTUP_FAILURE"]);
const STATUS_STATES = new Set(["ERROR", "EXPECTED", "FAILURE", "PENDING", "SUCCESS"]);

type CheckNode = {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
};
type PageConnection = {
  nodes?: unknown;
  pageInfo?: { hasNextPage?: boolean; hasPreviousPage?: boolean } | null;
};

const REVIEW_THREAD_CAP = 50;
const COMMENT_CAP = 25;
const CONTEXT_CAP = 100;
const LABEL_CAP = 100;

type ListResult<T> = { ok: true; items: T[] } | { ok: false; items: []; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function partialGraphqlPayload(stdout: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.errors) || parsed.errors.length === 0 || !isRecord(parsed.data)) {
    return null;
  }
  return parsed.errors
    .map((item) => (isRecord(item) && typeof item.message === "string" && item.message ? item.message : "graphql error"))
    .join("; ");
}

function validLabelList(value: unknown, required: boolean): boolean {
  if (value === undefined) return !required;
  if (value === null || !Array.isArray(value)) return false;
  return value.every((item) => isRecord(item) && typeof item.name === "string");
}

function validRollup(value: unknown): boolean {
  if (value == null) return true;
  if (!Array.isArray(value)) return false;
  return value.every((item) => isRecord(item));
}

function parseConsumedList<T>(stdout: string, label: string, accept: (item: unknown) => item is T): ListResult<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    return { ok: false, items: [], error: String(err) };
  }
  if (!Array.isArray(parsed) || !parsed.every(accept)) {
    return { ok: false, items: [], error: `malformed ${label} list` };
  }
  return { ok: true, items: parsed };
}

function acceptPrSummary(item: unknown): item is GhPrSummary {
  if (!isRecord(item)) return false;
  if (typeof item.number !== "number" || !Number.isFinite(item.number)) return false;
  if (typeof item.title !== "string") return false;
  if (typeof item.isDraft !== "boolean") return false;
  if (typeof item.headRefName !== "string" || item.headRefName.length === 0) return false;
  if (typeof item.headRefOid !== "string") return false;
  if (item.body != null && typeof item.body !== "string") return false;
  return validLabelList(item.labels, false) && validRollup(item.statusCheckRollup);
}

function acceptIssueSummary(item: unknown): item is GhIssueSummary {
  if (!isRecord(item)) return false;
  if (typeof item.number !== "number" || !Number.isFinite(item.number)) return false;
  if (typeof item.title !== "string") return false;
  return validLabelList(item.labels, true);
}

function commentNodeFault(node: unknown): string | null {
  if (!isRecord(node)) return "malformed graphql: comments";
  if (typeof node.body !== "string") return "malformed graphql: comments";
  if (node.author == null) return null;
  if (!isRecord(node.author)) return "malformed graphql: comments";
  if (node.author.login != null && typeof node.author.login !== "string") return "malformed graphql: comments";
  return null;
}

type ConnectionFault = { failureClass: "malformed" | "truncated"; error: string };

function connectionFault(
  conn: PageConnection | null | undefined,
  label: string,
  requiredFlag: "hasNextPage" | "hasPreviousPage",
  cap: number,
): ConnectionFault | null {
  if (!conn || !Array.isArray(conn.nodes)) {
    return { failureClass: "malformed", error: `malformed graphql: missing ${label} nodes` };
  }
  if (!Object.prototype.hasOwnProperty.call(conn, "pageInfo")) {
    if (conn.nodes.length >= cap) {
      return { failureClass: "truncated", error: `truncated graphql: ${label} cap without pageInfo` };
    }
    return null;
  }
  const page = conn.pageInfo;
  if (page == null || typeof page !== "object") {
    return { failureClass: "malformed", error: `malformed graphql: ${label} pageInfo` };
  }
  if (page.hasNextPage === true || page.hasPreviousPage === true) {
    return { failureClass: "truncated", error: `truncated graphql: ${label}` };
  }
  if (page[requiredFlag] !== false) {
    return { failureClass: "malformed", error: `malformed graphql: missing ${label} ${requiredFlag}` };
  }
  return null;
}

function classifyChecks(contexts: readonly CheckNode[]): { error?: string; failing: string[]; pending: string[] } {
  const failing: string[] = [];
  const pending: string[] = [];
  for (const ctx of contexts) {
    if (ctx.__typename === "CheckRun") {
      const status = String(ctx.status ?? "").toUpperCase();
      const name = ctx.name || "check";
      if (!CHECK_RUN_STATUSES.has(status)) {
        return { error: `invalid CI state: ${name} status ${ctx.status ?? ""}`, failing, pending };
      }
      if (status !== "COMPLETED") {
        pending.push(`${name}=${status}`);
        continue;
      }
      const conclusion = String(ctx.conclusion ?? "").toUpperCase();
      if (PASSING_CONCLUSIONS.has(conclusion)) continue;
      if (FAILING_CONCLUSIONS.has(conclusion)) {
        failing.push(`${name}=${conclusion}`);
        continue;
      }
      return { error: `invalid CI state: ${name} conclusion ${ctx.conclusion ?? ""}`, failing, pending };
    }
    if (ctx.__typename === "StatusContext") {
      const name = ctx.context || "status";
      const state = String(ctx.state ?? "").toUpperCase();
      if (!STATUS_STATES.has(state)) return { error: `invalid CI state: ${name} ${ctx.state ?? ""}`, failing, pending };
      if (state === "PENDING" || state === "EXPECTED") pending.push(`${name}=${state}`);
      else if (state !== "SUCCESS") failing.push(`${name}=${state}`);
      continue;
    }
    return { error: `invalid CI state: ${ctx.__typename ?? "unknown"}`, failing, pending };
  }
  return { failing, pending };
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

const OPEN_WORK_PROBE_FAILED = "github open-work probe failed";
const OPEN_WORK_PROBE_LIMIT = 30;
const OPEN_WORK_PROBE_FIELDS =
  "hasIssuesEnabled pullRequests(first:5,states:[OPEN],orderBy:{field:UPDATED_AT,direction:DESC}){totalCount nodes{number updatedAt headRefOid isDraft}} issues(first:5,states:[OPEN],orderBy:{field:UPDATED_AT,direction:DESC}){totalCount nodes{number updatedAt}}";

type OpenWorkTuple = readonly [
  boolean,
  number,
  readonly (readonly [number, string, string, boolean])[],
  number,
  readonly (readonly [number, string])[],
];

function failOpenWorkProbe(): never {
  throw new Error(OPEN_WORK_PROBE_FAILED);
}

function splitOpenWorkRepo(repo: string): readonly [string, string] {
  const slash = repo.indexOf("/");
  if (slash <= 0 || slash !== repo.lastIndexOf("/") || slash === repo.length - 1) failOpenWorkProbe();
  return [repo.slice(0, slash), repo.slice(slash + 1)];
}

function openWorkProbeQuery(repos: readonly string[]): string {
  const selections = repos.map((repo, index) => {
    const [owner, name] = splitOpenWorkRepo(repo);
    return `r${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${OPEN_WORK_PROBE_FIELDS}}`;
  });
  return `query{${selections.join(" ")}}`;
}

function readProbeNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) failOpenWorkProbe();
  return value;
}

function readProbeString(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) failOpenWorkProbe();
  return value;
}

function readProbeBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") failOpenWorkProbe();
  return value;
}

function readProbeConnection(value: unknown): { readonly totalCount: number; readonly nodes: readonly unknown[] } {
  if (!isRecord(value) || !Array.isArray(value.nodes)) failOpenWorkProbe();
  const totalCount = readProbeNumber(value.totalCount);
  if (value.nodes.length !== Math.min(5, totalCount)) failOpenWorkProbe();
  return { totalCount, nodes: value.nodes };
}

function projectOpenWork(node: unknown): OpenWorkTuple {
  if (!isRecord(node)) failOpenWorkProbe();
  if (!("hasIssuesEnabled" in node) || !("pullRequests" in node) || !("issues" in node)) failOpenWorkProbe();
  const pullRequests = readProbeConnection(node.pullRequests);
  const issues = readProbeConnection(node.issues);
  const prTuples = pullRequests.nodes.map((item) => {
    if (!isRecord(item) || !("number" in item) || !("updatedAt" in item) || !("headRefOid" in item) || !("isDraft" in item)) {
      failOpenWorkProbe();
    }
    return [readProbeNumber(item.number), readProbeString(item.updatedAt), readProbeString(item.headRefOid), readProbeBoolean(item.isDraft)] as const;
  });
  const issueTuples = issues.nodes.map((item) => {
    if (!isRecord(item) || !("number" in item) || !("updatedAt" in item)) failOpenWorkProbe();
    return [readProbeNumber(item.number), readProbeString(item.updatedAt)] as const;
  });
  return [readProbeBoolean(node.hasIssuesEnabled), pullRequests.totalCount, prTuples, issues.totalCount, issueTuples];
}

function fingerprintOpenWork(tuple: OpenWorkTuple): string {
  return createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
}

function fingerprintsFromOpenWork(repos: readonly string[], stdout: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    failOpenWorkProbe();
  }
  if (!isRecord(parsed) || "errors" in parsed || !isRecord(parsed.data)) failOpenWorkProbe();
  const out: Record<string, string> = {};
  for (let index = 0; index < repos.length; index++) {
    const alias = `r${index}`;
    if (!(alias in parsed.data)) failOpenWorkProbe();
    const repo = repos[index];
    if (repo === undefined) failOpenWorkProbe();
    out[repo] = fingerprintOpenWork(projectOpenWork(parsed.data[alias]));
  }
  return out;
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
    let res: { exitCode: number; stdout: string; stderr: string };
    try {
      res = await this.runner.exec([
        "pr",
        "list",
        "-R",
        repo,
        "--state",
        "open",
        "--limit",
        "20",
        "--json",
        "number,title,url,isDraft,headRefName,headRefOid,baseRefName,mergeable,reviewDecision,updatedAt,labels,body,statusCheckRollup",
      ]);
    } catch (err) {
      return { ok: false, items: [], error: String(err) };
    }
    if (res.exitCode !== 0) {
      return { ok: false, items: [], error: res.stderr.trim() || `gh exit ${res.exitCode}` };
    }
    return parseConsumedList(res.stdout, "pr", acceptPrSummary);
  }

  async listOpenIssues(repo: string): Promise<{ ok: boolean; items: GhIssueSummary[]; error?: string; issuesDisabled?: boolean }> {
    let res: { exitCode: number; stdout: string; stderr: string };
    try {
      res = await this.runner.exec([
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
    } catch (err) {
      return { ok: false, items: [], error: String(err) };
    }
    if (res.exitCode !== 0) {
      const error = res.stderr.trim() || `gh exit ${res.exitCode}`;
      if (error === `the '${repo}' repository has disabled issues`) {
        return { ok: false, items: [], error, issuesDisabled: true };
      }
      return { ok: false, items: [], error };
    }
    return parseConsumedList(res.stdout, "issue", acceptIssueSummary);
  }

  /** One GraphQL read of open PRs and issues. SHA-256 hex per full repo name. */
  async probeOpenWork(repos: string[]): Promise<Record<string, string>> {
    if (repos.length === 0) return {};
    if (repos.length > OPEN_WORK_PROBE_LIMIT) failOpenWorkProbe();
    const query = openWorkProbeQuery(repos);
    let res: { exitCode: number; stdout: string; stderr: string };
    try {
      res = await this.runner.exec(["api", "graphql", "-f", `query=${query}`], 10000);
    } catch {
      failOpenWorkProbe();
    }
    if (res.exitCode !== 0) failOpenWorkProbe();
    return fingerprintsFromOpenWork(repos, res.stdout);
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
    let res: { exitCode: number; stdout: string; stderr: string };
    try {
      res = await this.runner.exec(["api", `repos/${repo}/commits/${sha}/statuses`]);
    } catch {
      return [];
    }
    if (res.exitCode !== 0) return [];
    try {
      return JSON.parse(res.stdout) as Array<{ context: string; state: string; description?: string }>;
    } catch {
      return [];
    }
  }

  /** Fetch PR mergeability, CI checks, unresolved review threads, and comments via GraphQL. */
  async inspectPrMergeReadiness(repo: string, prNumber: number): Promise<PrMergeReadiness> {
    const baseFail = (error: string, failureClass: ReadinessFailureClass = "unavailable"): PrMergeReadiness => ({
      ok: false,
      error,
      failureClass,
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
      codexReviewState: "absent",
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
    let res: { exitCode: number; stdout: string; stderr: string };
    try {
      res = await this.runner.exec([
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
    } catch (err) {
      return baseFail(String(err));
    }
    if (res.exitCode !== 0) {
      const partial = partialGraphqlPayload(res.stdout);
      if (partial) return baseFail(partial, "partial");
      return baseFail(res.stderr.trim() || `gh graphql exit ${res.exitCode}`);
    }

    try {
      const payload = JSON.parse(res.stdout) as {
        errors?: Array<{ message?: string }>;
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
              labels?: {
                pageInfo?: { hasNextPage?: boolean } | null;
                nodes?: Array<{ name?: string }>;
              };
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

      if (Array.isArray(payload.errors) && payload.errors.length > 0) {
        return baseFail(payload.errors.map((item) => item.message || "graphql error").join("; "), "partial");
      }

      const repoNode = payload.data?.repository;
      const pr = repoNode?.pullRequest;
      if (!repoNode || !pr) {
        return baseFail(`PR #${prNumber} not found in ${repo}`);
      }
      if (typeof pr.number !== "number" || !pr.state || !pr.headRefOid || !pr.mergeable || !pr.mergeStateStatus) {
        return baseFail("malformed graphql: missing essential pullRequest fields", "malformed");
      }
      if (pr.number !== prNumber) return baseFail(`malformed graphql: pullRequest number ${pr.number} != ${prNumber}`, "malformed");
      if (typeof pr.isDraft !== "boolean") return baseFail("malformed graphql: missing isDraft", "malformed");
      if (typeof pr.body !== "string") return baseFail("malformed graphql: missing body", "malformed");
      const threadFault = connectionFault(pr.reviewThreads, "reviewThreads", "hasNextPage", REVIEW_THREAD_CAP);
      if (threadFault) return baseFail(threadFault.error, threadFault.failureClass);
      const commentFault = connectionFault(pr.comments, "comments", "hasPreviousPage", COMMENT_CAP);
      if (commentFault) return baseFail(commentFault.error, commentFault.failureClass);
      let labels: string[] | undefined;
      if (Object.prototype.hasOwnProperty.call(pr, "labels")) {
        if (pr.labels == null) return baseFail("malformed graphql: labels", "malformed");
        const labelFault = connectionFault(pr.labels, "labels", "hasNextPage", LABEL_CAP);
        if (labelFault) return baseFail(labelFault.error, labelFault.failureClass);
        labels = [];
        for (const node of pr.labels.nodes ?? []) {
          if (!isRecord(node) || typeof node.name !== "string") return baseFail("malformed graphql: labels", "malformed");
          labels.push(node.name);
        }
      }
      if (!pr.commits || !Array.isArray(pr.commits.nodes)) {
        return baseFail("malformed graphql: missing commits nodes", "malformed");
      }
      // Path B reconcile rewrites a merged PR as OPEN with mergeStateStatus UNKNOWN and no commits.
      // A fresh OPEN response that claims any other merge state and has no commits is incomplete.
      if (
        pr.state === "OPEN" &&
        pr.commits.nodes.length === 0 &&
        String(pr.mergeStateStatus).toUpperCase() !== "UNKNOWN"
      ) {
        return baseFail("malformed graphql: missing commits for OPEN pullRequest", "malformed");
      }

      const threads = pr.reviewThreads?.nodes ?? [];
      for (const thread of threads) {
        if (!thread || typeof thread.isResolved !== "boolean") return baseFail("malformed graphql: missing isResolved", "malformed");
        if (thread.comments != null) {
          if (!Array.isArray(thread.comments.nodes)) return baseFail("malformed graphql: comments", "malformed");
          for (const node of thread.comments.nodes) {
            const fault = commentNodeFault(node);
            if (fault) return baseFail(fault, "malformed");
          }
        }
      }
      for (const node of pr.comments?.nodes ?? []) {
        const fault = commentNodeFault(node);
        if (fault) return baseFail(fault, "malformed");
      }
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
      let contexts: CheckNode[] = [];
      if (pr.commits.nodes.length > 0) {
        const commit = pr.commits.nodes[0]?.commit;
        if (!commit || !Object.prototype.hasOwnProperty.call(commit, "statusCheckRollup")) {
          return baseFail("malformed graphql: missing statusCheckRollup", "malformed");
        }
        if (commit.statusCheckRollup != null) {
          const contextFault = connectionFault(commit.statusCheckRollup.contexts, "contexts", "hasNextPage", CONTEXT_CAP);
          if (contextFault) return baseFail(contextFault.error, contextFault.failureClass);
          contexts = commit.statusCheckRollup.contexts?.nodes ?? [];
        }
      }
      const classified = classifyChecks(contexts);
      if (classified.error) return baseFail(classified.error, "invalid_ci");
      const failingChecks = classified.failing;
      const pendingChecks = classified.pending;

      return {
        ok: true,
        number: pr.number,
        title: pr.title ?? "",
        body: pr.body ?? "",
        url: pr.url ?? "",
        state: String(pr.state ?? ""),
        isDraft: pr.isDraft,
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
        codexReviewState: parseCodexReviewState(commentsText, pr.headRefOid),
        codexHasUnresolvedFindings: parseCodexReviewState(commentsText, pr.headRefOid) === "unresolved",
        allowMergeCommit: Boolean(repoNode.mergeCommitAllowed),
        allowSquashMerge: Boolean(repoNode.squashMergeAllowed),
        allowRebaseMerge: Boolean(repoNode.rebaseMergeAllowed),
        commentsText,
        ...(labels !== undefined ? { labels } : {}),
      };
    } catch (err) {
      return baseFail(String(err));
    }
  }

  /** Collect bounded failed GitHub Actions logs for a PR head commit to brief Hide remediation conductors. */
  async inspectFailedCiLogs(repo: string, headSha: string, maxRuns = 2): Promise<string[]> {
    let runsRes: { exitCode: number; stdout: string; stderr: string };
    try {
      runsRes = await this.runner.exec([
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
    } catch {
      return [];
    }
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
      let logRes: { exitCode: number; stdout: string; stderr: string };
      try {
        logRes = await this.runner.exec(["run", "view", String(run.databaseId), "-R", repo, "--log-failed"], 25_000);
      } catch (err) {
        out.push(`### Workflow: ${run.name} (${run.url})\n${String(err)}`);
        continue;
      }
      const excerpt = `${logRes.stdout}\n${logRes.stderr}`.trim().slice(-2400);
      out.push(`### Workflow: ${run.name} (${run.url})\n${excerpt || "(no failed step log)"}`);
    }
    return out;
  }

  /** Merged PR on `branch`, none, or unknown when the lookup itself failed. */
  async findMergedPrForBranch(
    repo: string,
    branch: string,
  ): Promise<{ status: "merged"; number: number; url: string } | { status: "none" } | { status: "unknown" }> {
    let res: { exitCode: number; stdout: string; stderr: string };
    try {
      res = await this.runner.exec([
        "pr",
        "list",
        "-R",
        repo,
        "--state",
        "merged",
        "--head",
        branch,
        "--limit",
        "1",
        "--json",
        "number,url,state",
      ]);
    } catch {
      return { status: "unknown" };
    }
    if (res.exitCode !== 0) return { status: "unknown" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      return { status: "unknown" };
    }
    if (!Array.isArray(parsed)) return { status: "unknown" };
    const row = parsed.find((item) => {
      if (!item || typeof item !== "object") return false;
      return (item as { state?: unknown }).state === "MERGED";
    }) as { number?: unknown; url?: unknown } | undefined;
    if (!row) return { status: "none" };
    if (typeof row.number !== "number" || !Number.isFinite(row.number) || typeof row.url !== "string") {
      return { status: "unknown" };
    }
    return { status: "merged", number: row.number, url: row.url };
  }

  /** Same-repo PR named by number. Unknown when gh fails, JSON is bad, or identity fields are missing. */
  async viewPullRequest(
    repo: string,
    prNumber: number,
  ): Promise<
    | { status: "open" | "merged" | "closed"; number: number; url: string; headRefName: string }
    | { status: "unknown" }
  > {
    let res: { exitCode: number; stdout: string; stderr: string };
    try {
      res = await this.runner.exec([
        "pr",
        "view",
        String(prNumber),
        "-R",
        repo,
        "--json",
        "number,state,url,headRefName",
      ]);
    } catch {
      return { status: "unknown" };
    }
    if (res.exitCode !== 0) return { status: "unknown" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      return { status: "unknown" };
    }
    if (!parsed || typeof parsed !== "object") return { status: "unknown" };
    const row = parsed as { number?: unknown; state?: unknown; url?: unknown; headRefName?: unknown };
    if (row.number !== prNumber || typeof row.url !== "string" || !row.url || typeof row.headRefName !== "string" || !row.headRefName) {
      return { status: "unknown" };
    }
    const state = String(row.state ?? "").toUpperCase();
    if (state === "OPEN") return { status: "open", number: prNumber, url: row.url, headRefName: row.headRefName };
    if (state === "MERGED") return { status: "merged", number: prNumber, url: row.url, headRefName: row.headRefName };
    if (state === "CLOSED") return { status: "closed", number: prNumber, url: row.url, headRefName: row.headRefName };
    return { status: "unknown" };
  }

  /** One issue. Unknown when gh fails, JSON is bad, or the number does not match. */
  async viewIssue(
    repo: string,
    issueNumber: number,
  ): Promise<
    | { status: "open"; number: number; title: string; url: string; labels: string[] }
    | { status: "closed"; number: number }
    | { status: "unknown" }
  > {
    let res: { exitCode: number; stdout: string; stderr: string };
    try {
      res = await this.runner.exec([
        "issue",
        "view",
        String(issueNumber),
        "-R",
        repo,
        "--json",
        "number,title,state,url,labels",
      ]);
    } catch {
      return { status: "unknown" };
    }
    if (res.exitCode !== 0) return { status: "unknown" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      return { status: "unknown" };
    }
    if (!parsed || typeof parsed !== "object") return { status: "unknown" };
    const row = parsed as { number?: unknown; title?: unknown; state?: unknown; url?: unknown; labels?: unknown };
    if (row.number !== issueNumber) return { status: "unknown" };
    const state = String(row.state ?? "").toUpperCase();
    if (state === "CLOSED") return { status: "closed", number: issueNumber };
    if (state !== "OPEN" || typeof row.title !== "string" || typeof row.url !== "string") return { status: "unknown" };
    const labels = Array.isArray(row.labels)
      ? row.labels.flatMap((label) => {
          if (!label || typeof label !== "object" || typeof (label as { name?: unknown }).name !== "string") return [];
          return [(label as { name: string }).name];
        })
      : [];
    return { status: "open", number: issueNumber, title: row.title, url: row.url, labels };
  }

  /** True when an open PR targets `branch`, false when the capped list is empty, null when the answer is uncertain. */
  async hasOpenPrForBranch(repo: string, branch: string): Promise<boolean | null> {
    let res: { exitCode: number; stdout: string; stderr: string };
    try {
      res = await this.runner.exec([
        "pr",
        "list",
        "-R",
        repo,
        "--state",
        "open",
        "--head",
        branch,
        "--limit",
        "1",
        "--json",
        "number",
      ]);
    } catch {
      return null;
    }
    if (res.exitCode !== 0) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed) || parsed.length > 1) return null;
    if (parsed.length === 0) return false;
    const number = parsed[0] && typeof parsed[0] === "object" ? (parsed[0] as { number?: unknown }).number : undefined;
    return typeof number === "number" && Number.isFinite(number) ? true : null;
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
