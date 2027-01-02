import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { GhAdapter, PrMergeReadiness } from "./adapters/gh.ts";
import type { HcAdapter } from "./adapters/hc.ts";
import type { HerdrBridgeAdapter } from "./adapters/herdr.ts";
import type { HideAdapter } from "./adapters/hide.ts";
import type { SlackReadAdapter } from "./adapters/slack.ts";
import type { SystemdHealthAdapter } from "./adapters/systemd.ts";
import { getConfigFilesMtimeMs, reloadConfigIfChanged } from "./config.ts";
import { maybeWriteDailyDigest } from "./digest.ts";
import {
  failureSignature,
  fixPrBody,
  HOLD_POLL_MS,
  PR_INSPECT_LIMIT_MS,
  recordVerificationFailure,
  recordVerificationPass,
  settleDiagnosis,
  verificationHold,
  withRepoTestEnv,
  type DiagnosisResult,
} from "./failure-loop.ts";
import { ensureHubSession } from "./hub.ts";
import { repoNodeBinDir } from "./node-runtime.ts";
import {
  normalizeHideSpawnReason,
  recordBridgeRuntimeGaps,
  seedInitialGaps,
  writeImprovementsFile,
} from "./improvements.ts";
import { appendRawRecord, distillKnowledgeFromItem, maybeSyncKnowledgeToHideMemory } from "./knowledge.ts";
import { dispatchNotification } from "./notify.ts";
import { writeStatusReport } from "./report.ts";
import { runDbMaintenance, runStateRetention } from "./retention.ts";
import { pruneStaleWorktrees } from "./worktree-gc.ts";
import type { AutoloopStore } from "./store.ts";
import { runBacklogScan } from "./tracks/backlog.ts";
import {
  AFTER_FIX_REVIEW,
  evaluatePrAutoMergeEligibility,
  explicitPrNumbers,
  findRepoConfig,
  HELD_PREFIX,
  INTEGRATION_SESSION_OWNER_HOLD,
  isDeferredIssue,
  isNonActionableIssueLabel,
  issueBranchName,
  OWNER_APPROVED_LABEL,
  ownerBoundaryCategory,
  prFixStartHold,
  prInspectKey,
  prRejudgeKey,
  probeGitHubChanges,
  runGitHubScan,
} from "./tracks/github.ts";
import { synthesizeCompletedGoals } from "./tracks/goal.ts";
import { runHealthSweep } from "./tracks/health.ts";
import type { AutoloopConfig, ExecutionBackend, RepoConfig, TickSummary, WorkItem, WorkRun } from "./types.ts";

function buildHideConductorBrief(
  item: WorkItem,
  repoCfg: RepoConfig | null,
  config: AutoloopConfig,
): string {
  const repo = item.repo ?? "unknown-repo";
  const repoShort = repo.split("/")[1] ?? repo;
  const prNum = typeof item.payload.prNumber === "number" ? item.payload.prNumber : 0;
  const headRefName = typeof item.payload.headRefName === "string" ? item.payload.headRefName : "";
  const baseRefName =
    typeof item.payload.baseRefName === "string"
      ? item.payload.baseRefName
      : repoCfg?.defaultBranch || "main";
  const headRefOid = typeof item.payload.headRefOid === "string" ? item.payload.headRefOid : (item.headSha ?? "");
  const triggerReason =
    typeof item.payload.triggerReason === "string" ? item.payload.triggerReason : item.title;
  const testCommand =
    typeof item.payload.testCommand === "string" && item.payload.testCommand.trim()
      ? item.payload.testCommand.trim()
      : repoCfg?.testCommand || "";
  const threads = Array.isArray(item.payload.unresolvedThreads)
    ? (item.payload.unresolvedThreads as Array<{
        path?: string | null;
        line?: number | null;
        isOutdated?: boolean;
        comments?: Array<{ author?: string; body?: string }>;
      }>)
    : [];
  const ciLogs = Array.isArray(item.payload.ciFailureLogs)
    ? (item.payload.ciFailureLogs as string[])
    : [];

  const threadBlock =
    threads.length > 0
      ? threads
          .slice(0, 8)
          .map((t, idx) => {
            const loc = t.path ? `${t.path}${t.line ? `:${t.line}` : ""}` : "general";
            const last = t.comments?.[t.comments.length - 1];
            return `${idx + 1}. [${loc}${t.isOutdated ? " outdated" : ""}] ${last?.author ?? "reviewer"}: ${String(last?.body ?? "").replace(/\s+/g, " ").slice(0, 260)}`;
          })
          .join("\n")
      : "(none)";

  const ciBlock = ciLogs.length > 0 ? ciLogs.join("\n\n").slice(0, 3500) : "(no CI failure log captured)";
  const conductorKind = config.github.hideConductorKind ?? "codex";
  const checkerAgent = conductorKind === "codex" ? "claude" : "codex";
  const pushRule = config.github.autoPush
    ? `Push verified fix commits directly to origin branch '${headRefName}' using normal non-force push ('git push origin HEAD:${headRefName}'). NEVER use --force or --force-with-lease, NEVER rebase, and NEVER push to '${baseRefName}'.`
    : `autoPush=false: Keep verified fix commits in local branch/worktree and DO NOT push to origin.`;

  return [
    `# Autoloop Hide Mission Conductor Task: ${repo} PR #${prNum}`,
    `You are running INSIDE a clean Hide worktree pane for '${repoCfg?.localPath ?? process.cwd()}' as Mission Conductor.`,
    "CRITICAL CONTRACT: Do NOT ask 'Hide 미션으로 진행할까요?' or wait for permission to start. Create and start a native Hide Mission immediately!",
    `NOTE ON CONDUCTOR WORKTREE: You are on a clean temporary conductor branch worktree; always set "destination": "${baseRefName}" explicitly in your plan.json so changes and checks target '${baseRefName}' cleanly without root checkout interference.`,
    "",
    "## Target Pull Request",
    `- Repository: ${repo} (PR #${prNum}: ${String(item.payload.url ?? "")})`,
    `- Branch: ${headRefName} -> ${baseRefName} (head ${headRefOid.slice(0, 12)})`,
    `- Trigger Issues: ${triggerReason}`,
    `- Configured Local Test Command: ${testCommand || "(none configured — inspect repo test scripts/packages touched)"}`,
    "",
    "## Unresolved Review Threads / Findings",
    threadBlock,
    "",
    "## Failed CI Excerpts",
    ciBlock,
    "",
    "## Step-by-step Conductor Workflow (`hide mission` with Headless Fallback)",
    "1. Run `gh auth status` to verify GitHub permissions (never proceed with GitHub writes if auth fails).",
    `2. Attempt native Hide Mission first: \`hide mission create --title "PR #${prNum} 수정·검증 (${repoShort})" --scope pr --cap 4\``,
    `   - **PATH A (UI Renderer Connected — \`hide mission create\` succeeds)**:`,
    `     a) Write plan JSON (destination="${baseRefName}", strength="normal", 1 change node \`fix-pr-${prNum}\` with delivery="pr", cross-model checks \`review\` & \`verify\` by \`${checkerAgent}\`, clear criteria & steps) and run \`hide mission plan --file ...\` then \`hide mission start\`.`,
    `     b) Start Worker inside isolated PR worktree via \`hide agent spawn --parent here --intent <mission-id>:fix-pr-${prNum} --name w-pr${prNum} --kind codex --repo ${repoCfg?.localPath ?? "."} --branch ${headRefName} --path ${join(config.stateDir, "worktrees", `hide-pr-${prNum}-${item.id.slice(-4)}`)} --brief-file ...\`, and attach existing PR: \`hide mission node fix-pr-${prNum} --agent-id <worker-id> --pr ${prNum} --branch ${headRefName}\`.`,
    `     c) Worker runs steps below, commits, pushes cleanly, and Checker records \`review\`/\`verify\` on \`--commit <newSha>\`; Hide wakes workers up to 2 rounds; close mission (\`hide mission close --as done --report ...\`).`,
    `   - **PATH B (Headless \`clients 0\` Fallback — \`hide mission create\` returns \`mission_projects_loading\` or \`renderer_unavailable\`)**:`,
    `     Do NOT abort! Immediately perform Direct PR Remediation directly inside your current clean Hide worktree pane, then hand CI/auto-merge off to autoloop via \`AUTOLOOP_VERIFY: PASS\`:`,
    `     a) Sync worktree to PR head: \`git fetch origin pull/${prNum}/head:pr-${prNum}-head && git checkout -B ${headRefName} pr-${prNum}-head\`.`,
    `     b) If conflicting with \`origin/${baseRefName}\`, resolve cleanly via \`git merge origin/${baseRefName}\` (NO rebase).`,
    `     c) Fix ONLY the root trigger cause(s) above (failing CI check / dependency audit / unresolved review threads / regression test).`,
    `     d) Run local verification (${testCommand || "re-run the failing check/test command locally cleanly; install/link dependencies inside this isolated worktree only if missing, and clean untracked caches before commit"}).`,
    `     e) Verify ZERO hold directives exist, commit minimal clean fix on \`${headRefName}\`, and ${pushRule}`,
    `     f) For unresolved review threads that your pushed commit fixes: post concise reply referencing new commit SHA and resolve ONLY verified-fixed threads; escalate ambiguous design/policy questions instead of guessing.`,
    "3. Cap automated fix rounds cleanly: if unfixable locally, do NOT push partial/broken commits — emit `AUTOLOOP_VERIFY: BLOCK - <exact reason>`.",
    "",
    "## Strict Fail-Closed Safety Rules",
    `- If the PR has the \`owner-approved\` label, the latest PR comment starting with \`[대표 승인 범위]\` is the owner's binding scope (read it with \`gh pr view ${prNum} -R ${repo} --comments\`). Stay inside it; anything it excludes stays disabled/fail-closed in code.`,
    "- NEVER force-push, rebase shared PR history, push to base branch, or use `gh pr merge --admin`.",
    "- NEVER remove or override explicit hold directives (`Draft:`, `WIP:`, `[시험]`, `병합 금지`, `## HOLD`, `Do not ready, merge, deploy`). If a hold exists, leave the PR unmerged and close with `AUTOLOOP_VERIFY: BLOCK - explicit hold`.",
    "- A PR comment that rejects the head (`REJECT <sha>`, `반려`, `이 커밋은 병합하지 마세요`) stops only the merge. Fixing the named defects and pushing a new commit is allowed.",
    "- Merge authority: for autoloop-registered repos the owner approved autoloop's fail-closed gate as the merge path (2026-12-06, reaffirmed 2026-12-11). A Cursor ACCEPT is NOT required; do not block for its absence.",
    "- When the trigger is an AI review block, treat its sentence as a defect report: fix exactly the defects it names on the PR branch, verify, push, and emit `AUTOLOOP_VERIFY: PASS` so autoloop re-reviews the complete diff. Block only if the named defect is wrong or cannot be fixed without an owner decision.",
    "- NEVER merge the PR yourself, in Path A or Path B, and never let the mission or its workers merge it (`gh pr merge`, GitHub API, Hide or web UI). Leave it open and emit `AUTOLOOP_VERIFY: PASS`: autoloop re-reads the head, comments, holds, reviews and checks after you finish, and only its gate merges.",
    `- Final output line MUST be either \`AUTOLOOP_VERIFY: PASS - <summary>\` or \`AUTOLOOP_VERIFY: BLOCK - <reason>\`.`,
  ].join("\n");
}

function buildHideIssueBrief(item: WorkItem, repoCfg: RepoConfig | null, config: AutoloopConfig): string {
  const repo = item.repo ?? "unknown-repo";
  const issueNum = typeof item.payload.issueNumber === "number" ? item.payload.issueNumber : 0;
  const issueTitle = typeof item.payload.issueTitle === "string" ? item.payload.issueTitle : item.title;
  const branch = typeof item.payload.branchName === "string" ? item.payload.branchName : `autoloop/issue-${issueNum}`;
  const base = typeof item.payload.baseRefName === "string" ? item.payload.baseRefName : repoCfg?.defaultBranch || "main";
  const testCommand = repoCfg?.testCommand || "";
  const nodeBin = repoCfg?.localPath ? repoNodeBinDir(repoCfg.localPath) : null;
  const pushRule = config.github.autoPush
    ? `Push ONLY the new branch with a normal push (\`git push -u origin ${branch}\`). NEVER --force/--force-with-lease, NEVER rebase, NEVER push to '${base}'.`
    : "autoPush=false: keep the commit local, do not push, and emit `AUTOLOOP_VERIFY: BLOCK - autoPush disabled`.";

  return [
    `# Autoloop Issue Implementation Task: ${repo} #${issueNum}`,
    `You run INSIDE a clean Hide worktree of '${repoCfg?.localPath ?? process.cwd()}'. Start immediately; do not ask for permission.`,
    "",
    "## Target Issue",
    `- ${repo} #${issueNum}: ${issueTitle}`,
    `- URL: ${String(item.payload.url ?? "")}`,
    `- Read it fully first: \`gh issue view ${issueNum} -R ${repo} --comments\``,
    "",
    "## Workflow",
    "1. `gh auth status` must pass; otherwise stop with BLOCK.",
    `2. \`git fetch origin && git checkout -B ${branch} origin/${base}\` (if origin/${branch} already exists, continue from it with \`git checkout -B ${branch} origin/${branch}\`).`,
    nodeBin ? `3. This repo pins Node: run \`export PATH=${nodeBin}:$PATH\` before any node/npm command.` : "3. Use the toolchain the repo declares.",
    "4. Implement the smallest complete change that meets the issue's goal and acceptance criteria. Add or update tests where the repo keeps them.",
    `5. Verify: ${testCommand || "run the repo's own test/lint/typecheck scripts for the touched area"}. Do not continue on a red result you caused.`,
    `6. Commit on '${branch}' with a message that references #${issueNum}, then ${pushRule}`,
    "7. Do NOT create PRs, comment, or close issues yourself (your GitHub token has no issue/PR write access). autoloop opens the PR from your pushed branch and posts to the issue from the marker lines below, then its fail-closed gate merges.",
    "",
    "## Stop instead of implementing when",
    "- The work needs an owner decision: tax invoice issuance, payments or transfers, external mail/message sending, Notion or ledger writes, account/permission/key changes, production data deletion, production deploys or backups. Emit `AUTOLOOP_ISSUE_NOTE: <one line naming the decision needed>` then `AUTOLOOP_VERIFY: BLOCK - owner decision: <category>`.",
    "- The issue is not code-actionable (investigation already answered, waiting on a person, external service setup). Emit `AUTOLOOP_ISSUE_NOTE: <one line of findings>` then `AUTOLOOP_VERIFY: BLOCK - not actionable: <reason>`.",
    `- The issue is already resolved on ${base}: emit \`AUTOLOOP_ISSUE_RESOLVED: <one line of evidence: fixing PR/commit and the check you ran>\` then \`AUTOLOOP_VERIFY: PASS - already resolved\`.`,
    "",
    "## Final output (last lines, one line each)",
    `- After a push: \`AUTOLOOP_PR_TITLE: <concise title>\`, \`AUTOLOOP_PR_SUMMARY: <what changed and how it was verified>\`, then \`AUTOLOOP_VERIFY: PASS - pushed ${branch}\`.`,
    "- Otherwise the NOTE/RESOLVED line above, then the matching AUTOLOOP_VERIFY line.",
    "",
    "## Safety",
    "- If the issue has the `owner-approved` label, the latest comment starting with `[대표 승인 범위]` is the owner's binding scope: implement inside it, keep everything it excludes disabled or fail-closed in code, and still never perform live issuance, sending, payments, Notion writes or production deploys yourself.",
    "- Never print or commit secrets, never touch other repos' checkouts, never restart services, never run `gh pr merge`.",
  ].join("\n");
}

export interface OrchestratorDeps {
  config: AutoloopConfig;
  store: AutoloopStore;
  hc: HcAdapter;
  hide: HideAdapter;
  gh: GhAdapter;
  slack: SlackReadAdapter;
  health: SystemdHealthAdapter;
  herdr?: HerdrBridgeAdapter;
}

const KIND_HARD_TIMEOUT_MS: Readonly<Record<string, number>> = {
  health_incident: 120_000,
  backlog_task: 300_000,
  slack_triage: 300_000,
  slack_backlog: 300_000,
  goal_step: 600_000,
  pr_promote: 600_000,
  pr_inspect: PR_INSPECT_LIMIT_MS,
  pr_fix: 1_800_000,
  // One default-branch run plus two experiments, each with a fresh install.
  failure_diagnosis: 5_400_000,
};

/** Settings PRs go to autoloop's own repo, which the GitHub track does not scan, so nothing merges them automatically. */
const AUTOLOOP_REPO = "whelp99-code/autoloop";

export function getKindHardTimeoutMs(kind: string): number {
  return KIND_HARD_TIMEOUT_MS[kind] ?? 900_000;
}

export class AutoloopOrchestrator {
  private lastConfigMtimeMs = getConfigFilesMtimeMs();
  private scanTail: Promise<void> = Promise.resolve();

  constructor(private readonly deps: OrchestratorDeps) {}

  /** Re-read the PR immediately before Hide/HC. A failed inspect or a hold means do not start implementation. */
  private async refusePrFixBeforeImplementation(item: WorkItem, now: number): Promise<boolean> {
    const prNum = typeof item.payload.prNumber === "number" ? item.payload.prNumber : null;
    const cooldownMs = (this.deps.config.github.failedRetryCooldownHours ?? 6) * 3600_000;
    const refuseTemporary = (reason: string): boolean => {
      this.deps.store.finishWorkItem(
        item.id,
        "failed",
        { summary: `pr_fix refused before Hide/HC: ${reason}`, nextRetryAt: now + cooldownMs },
        now,
      );
      this.deps.store.audit("pr.fix_refused", item.id, { repo: item.repo, prNumber: prNum, reason }, now);
      return true;
    };
    if (!item.repo || prNum == null) {
      const reason = "pr_inspect_failed:missing_target";
      this.deps.store.finishWorkItem(item.id, "blocked", { summary: `pr_fix refused before Hide/HC: ${reason}` }, now);
      this.deps.store.audit("pr.fix_refused", item.id, { reason }, now);
      return true;
    }
    let readiness;
    try {
      readiness = await this.deps.gh.inspectPrMergeReadiness(item.repo, prNum);
    } catch (err) {
      return refuseTemporary(`pr_inspect_failed:${err instanceof Error ? err.message : String(err)}`);
    }
    if (!readiness.ok) return refuseTemporary(prFixStartHold(readiness) ?? "pr_inspect_failed:unknown");
    const reason = prFixStartHold(readiness);
    if (!reason) return false;
    this.deps.store.finishWorkItem(item.id, "blocked", { summary: `${HELD_PREFIX}pr_fix refused before Hide/HC: ${reason}` }, now);
    this.deps.store.audit("pr.fix_refused", item.id, { repo: item.repo, prNumber: prNum, reason }, now);
    const head = readiness.headRefOid || item.headSha || "unknown";
    if (
      readiness.ok &&
      reason === INTEGRATION_SESSION_OWNER_HOLD &&
      !this.deps.store.findActivePrInspect(item.repo, `pr#${prNum}`, head)
    ) {
      this.deps.store.enqueueWorkItem(
        {
          dedupeKey: `gh:pr_inspect:${item.repo}#${prNum}:${head.slice(0, 12)}:integration-session`,
          track: "github",
          kind: "pr_inspect",
          source: "github",
          repo: item.repo,
          targetRef: `pr#${prNum}`,
          headSha: readiness.headRefOid || item.headSha,
          title: `[PR Inspect] ${item.repo} #${prNum}: ${readiness.title.slice(0, 80)}`,
          description: [
            `PR: ${readiness.url}`,
            `Explicit Hold Marker Detected: ${reason} (read-only hold)`,
            "Integration-session owner: read-only inspect only. Do not fix, mark ready, or merge.",
          ].join("\n"),
          payload: {
            url: readiness.url,
            prNumber: prNum,
            headRefName: readiness.headRefName,
            baseRefName: readiness.baseRefName,
            headRefOid: readiness.headRefOid,
            localPath: item.payload.localPath ?? null,
            testCommand: item.payload.testCommand ?? "",
            preferHide: false,
          },
          priority: 55,
        },
        now,
      );
    }
    return true;
  }

  /** Re-read the issue immediately before Hide. Closed, held, blocked, owner-boundary or already merged issues do not start. A failed lookup stays failed and is not dispatched again this tick. */
  private async refuseIssueImplementBeforeStart(item: WorkItem, now: number): Promise<boolean> {
    const issueNum = typeof item.payload.issueNumber === "number" ? item.payload.issueNumber : null;
    if (!item.repo || issueNum == null) {
      this.deps.store.finishWorkItem(item.id, "failed", { summary: "issue_implement refused: missing_target", nextRetryAt: now + 6 * 3600_000 }, now);
      this.deps.store.audit("issue.implement_refused", item.id, { reason: "missing_target" }, now);
      return true;
    }
    let viewed;
    try {
      viewed = await this.deps.gh.viewIssue(item.repo, issueNum);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.deps.store.finishWorkItem(item.id, "failed", { summary: `issue_implement refused: lookup_failed:${reason}`, nextRetryAt: now + 6 * 3600_000 }, now);
      this.deps.store.audit("issue.implement_refused", item.id, { repo: item.repo, issueNumber: issueNum, reason }, now);
      return true;
    }
    if (viewed.status === "unknown") {
      this.deps.store.finishWorkItem(item.id, "failed", { summary: "issue_implement refused: lookup_failed:unknown", nextRetryAt: now + 6 * 3600_000 }, now);
      this.deps.store.audit("issue.implement_refused", item.id, { repo: item.repo, issueNumber: issueNum, reason: "unknown" }, now);
      return true;
    }
    if (viewed.status === "closed") {
      this.deps.store.finishWorkItem(item.id, "blocked", { summary: "issue_implement refused: issue_closed" }, now);
      this.deps.store.audit("issue.implement_refused", item.id, { repo: item.repo, issueNumber: issueNum, reason: "issue_closed" }, now);
      return true;
    }
    const labels = viewed.labels.map((label) => label.toLowerCase());
    if (isDeferredIssue(viewed.title, labels)) {
      this.deps.store.finishWorkItem(item.id, "blocked", { summary: `${HELD_PREFIX}issue_implement refused: deferred_or_held` }, now);
      this.deps.store.audit("issue.implement_refused", item.id, { repo: item.repo, issueNumber: issueNum, reason: "deferred_or_held" }, now);
      return true;
    }
    const boundary = ownerBoundaryCategory(viewed.title, labels);
    if (boundary) {
      this.deps.store.finishWorkItem(item.id, "blocked", { summary: `issue_implement refused: owner_boundary:${boundary}` }, now);
      this.deps.store.audit("issue.implement_refused", item.id, { repo: item.repo, issueNumber: issueNum, reason: boundary }, now);
      return true;
    }
    if (isNonActionableIssueLabel(labels) || explicitPrNumbers(viewed.title).length > 0) {
      this.deps.store.finishWorkItem(item.id, "blocked", { summary: `${HELD_PREFIX}issue_implement refused: not_actionable` }, now);
      this.deps.store.audit("issue.implement_refused", item.id, { repo: item.repo, issueNumber: issueNum, reason: "not_actionable" }, now);
      return true;
    }
    const merged = await this.deps.gh.findMergedPrForBranch(item.repo, issueBranchName(issueNum));
    if (merged.status === "unknown") {
      this.deps.store.finishWorkItem(item.id, "failed", { summary: "issue_implement refused: lookup_failed:merged_pr", nextRetryAt: now + 6 * 3600_000 }, now);
      this.deps.store.audit("issue.implement_refused", item.id, { repo: item.repo, issueNumber: issueNum, reason: "merged_pr_unknown" }, now);
      return true;
    }
    if (merged.status === "merged") {
      this.deps.store.finishWorkItem(item.id, "blocked", { summary: `issue_implement refused: already_merged:PR #${merged.number}` }, now);
      this.deps.store.audit("issue.implement_refused", item.id, { repo: item.repo, issueNumber: issueNum, reason: "already_merged" }, now);
      return true;
    }
    return false;
  }

  private async prepareExecutionCwd(item: WorkItem): Promise<{
    cwd: string;
    worktreePath: string | null;
    branchName: string | null;
  }> {
    const repoCfg = findRepoConfig(this.deps.config, item.repo);
    const localRepo = repoCfg?.localPath;
    const needsWorktree = item.track === "github" || (item.track === "goal" && item.payload.role === "implement");
    if (needsWorktree && localRepo && existsSync(join(localRepo, ".git"))) {
      const worktreePath = join(this.deps.config.stateDir, "worktrees", item.id);
      if (existsSync(join(worktreePath, ".git")) || existsSync(worktreePath)) {
        return { cwd: worktreePath, worktreePath, branchName: item.branchName };
      }

      // A diagnosis names a PR only to compare GitHub's checks; it must run on the default branch.
      const onDefaultBranch = item.kind === "failure_diagnosis";
      const prNum = !onDefaultBranch && typeof item.payload.prNumber === "number" ? item.payload.prNumber : null;
      const baseRef = repoCfg.defaultBranch || "main";
      let targetRev = "HEAD";
      if (onDefaultBranch) await this.runGit(localRepo, ["fetch", "-q", "origin", baseRef]);
      const originBaseCheck = await this.runGit(localRepo, ["rev-parse", "--verify", `origin/${baseRef}`]);
      if (originBaseCheck.exitCode === 0) {
        targetRev = `origin/${baseRef}`;
      }
      let branchName: string | null = null;

      if (prNum) {
        await this.runGit(localRepo, ["fetch", "-q", "origin", `pull/${prNum}/head`]);
        const fetchHead = await this.runGit(localRepo, ["rev-parse", "--verify", "FETCH_HEAD"]);
        if (fetchHead.exitCode === 0) {
          targetRev = fetchHead.stdout.trim();
        }
        if (this.deps.config.github.autoCreateFixBranch && item.kind === "pr_fix") {
          branchName = `autoloop/pr-${prNum}-${(item.headSha ?? "head").slice(0, 8)}`;
        }
      }

      const addArgs = branchName
        ? ["worktree", "add", "-B", branchName, worktreePath, targetRev]
        : ["worktree", "add", "--detach", worktreePath, targetRev];

      const addRes = await this.runGit(localRepo, addArgs);
      if (addRes.exitCode === 0) {
        return { cwd: worktreePath, worktreePath, branchName };
      }
      // Fallback to read-only localRepo if worktree creation had an upstream ref issue
      return { cwd: localRepo, worktreePath: null, branchName: null };
    }

    const explicitCwd = typeof item.payload.cwd === "string" ? item.payload.cwd : "";
    if (explicitCwd && existsSync(explicitCwd)) {
      return { cwd: explicitCwd, worktreePath: null, branchName: null };
    }
    if (localRepo && existsSync(localRepo)) {
      return { cwd: localRepo, worktreePath: null, branchName: null };
    }
    return { cwd: this.deps.config.workspaceRoot, worktreePath: null, branchName: null };
  }

  /**
   * Hide workers hold a GitHub token without issue write access, so they only push the branch and report
   * structured markers; the bridge (owner gh credential) opens the PR, comments and closes from those markers.
   */
  private async completeIssueImplementation(
    item: WorkItem,
    excerpt: string,
    outcome: "completed" | "blocked" | "failed",
    summary: string,
  ): Promise<{ outcome: "completed" | "blocked" | "failed"; summary: string }> {
    const repo = item.repo ?? "";
    const issueNum = typeof item.payload.issueNumber === "number" ? item.payload.issueNumber : 0;
    const branch = typeof item.payload.branchName === "string" ? item.payload.branchName : "";
    const base = typeof item.payload.baseRefName === "string" ? item.payload.baseRefName : "main";
    const issueTitle = typeof item.payload.issueTitle === "string" ? item.payload.issueTitle : item.title;
    const marker = (name: string): string | null => {
      const value = [...excerpt.matchAll(new RegExp(`${name}:\\s*([^\\n\\r]+)`, "g"))].slice(-1)[0]?.[1]?.trim();
      return value && !value.startsWith("<") ? value : null;
    };
    if (!repo || !issueNum) return { outcome, summary };
    const gh = this.deps.gh;

    if (outcome === "blocked") {
      const note = marker("AUTOLOOP_ISSUE_NOTE");
      if (!note) return { outcome, summary };
      const posted = await gh.commentIssue(repo, issueNum, `autoloop 자동 처리 보류: ${summary}\n\n${note}`);
      return { outcome, summary: posted.ok ? `${summary} (issue note posted)` : `${summary} (issue note failed: ${posted.error})` };
    }
    if (outcome !== "completed") return { outcome, summary };

    const resolved = marker("AUTOLOOP_ISSUE_RESOLVED");
    if (resolved) {
      const closed = await gh.closeIssueCompleted(repo, issueNum, `autoloop 확인: 이미 해결된 이슈입니다.\n\n${resolved}`);
      return closed.ok
        ? { outcome: "completed", summary: `Closed #${issueNum} as already resolved: ${resolved.slice(0, 120)}` }
        : { outcome: "blocked", summary: `Already resolved but closing #${issueNum} failed: ${closed.error}` };
    }

    const ahead = branch ? await gh.branchAheadBy(repo, base, branch) : null;
    if (!ahead) {
      return { outcome: "blocked", summary: `Worker reported PASS but origin/${branch} has no commits ahead of ${base}` };
    }
    const prSummary = marker("AUTOLOOP_PR_SUMMARY") ?? "See commits on the branch.";
    const title = marker("AUTOLOOP_PR_TITLE") ?? issueTitle;
    const pr = await gh.createPr(repo, {
      base,
      head: branch,
      title: `${title.slice(0, 100)} (#${issueNum})`,
      body: `Closes #${issueNum}\n\n${prSummary}\n\nautoloop issue_implement ${item.id}. Merged only by the fail-closed gate (CI, Codex/AI review, head SHA match).`,
    });
    if (!pr.ok) return { outcome: "blocked", summary: `Branch ${branch} pushed but PR creation failed: ${pr.error}` };
    await gh.commentIssue(repo, issueNum, `autoloop 자동 구현 PR: ${pr.url}`);
    return { outcome: "completed", summary: `Opened PR #${pr.number} for #${issueNum} (${branch}, ${ahead} commit(s))` };
  }

  private async runGit(repoDir: string, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn(["git", "-C", repoDir, ...args], {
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

  private async pruneCleanWorktree(item: WorkItem, worktreePath: string | null, branchName: string | null): Promise<void> {
    if (!worktreePath || branchName) return;
    const repoCfg = findRepoConfig(this.deps.config, item.repo);
    const localRepo = repoCfg?.localPath;
    if (!localRepo || !existsSync(worktreePath)) return;
    // Ignore ephemeral test caches (.venv, node_modules, __pycache__) when pruning read-only inspection worktrees
    const status = await this.runGit(worktreePath, ["status", "--porcelain", "--untracked-files=normal"]);
    if (status.exitCode !== 0) return;
    const nonCacheLines = status.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((l) => !/^\?\?\s+(\.venv|\.pytest_cache|__pycache__|node_modules)(\/|$)/.test(l));
    if (nonCacheLines.length === 0) {
      await this.runGit(localRepo, ["worktree", "remove", "--force", worktreePath]);
      if (existsSync(worktreePath)) {
        rmSync(worktreePath, { recursive: true, force: true });
      }
      await this.runGit(localRepo, ["worktree", "prune"]);
    }
  }

  private moveBacklogFile(item: WorkItem, destFolderKey: "doneDir" | "blockedDir"): string | null {
    if (item.source !== "folder_inbox") return null;
    const inProg = typeof item.payload.inProgressPath === "string" ? item.payload.inProgressPath : "";
    const destDir = typeof item.payload[destFolderKey] === "string" ? item.payload[destFolderKey] : "";
    if (!inProg || !destDir || !existsSync(inProg)) return null;
    mkdirSync(destDir, { recursive: true, mode: 0o700 });
    const destPath = join(destDir, basename(inProg));
    renameSync(inProg, destPath);
    return destPath;
  }

  private async maybeAutoMergeVerifiedPr(params: {
    run: WorkRun;
    item: WorkItem;
    outcome: "completed" | "blocked" | "failed";
    summary: string;
    excerpt: string;
    receiptJsonPath: string | null;
    now: number;
  }): Promise<{
    action: "not_applicable" | "merged" | "held" | "requeue" | "merge_failed";
    outcome: "completed" | "blocked" | "failed";
    summary: string;
  }> {
    const { run, item, outcome, summary, excerpt, receiptJsonPath, now } = params;
    if (
      outcome !== "completed" ||
      item.track !== "github" ||
      (item.kind !== "pr_inspect" && item.kind !== "pr_fix") ||
      !this.deps.config.github.autoMerge ||
      this.deps.config.agentBackend.dryDispatch ||
      !item.repo
    ) {
      return { action: "not_applicable", outcome, summary };
    }

    const prNum = typeof item.payload.prNumber === "number" ? item.payload.prNumber : null;
    if (!prNum) {
      return { action: "not_applicable", outcome, summary };
    }

    let expectedHeadSha = item.headSha;
    let localVerifyPassed: boolean | null = null;
    let aiReviewVerdict: "PASS" | "BLOCK" | null = null;
    let aiReviewReason: string | null = null;

    if (receiptJsonPath && existsSync(receiptJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(receiptJsonPath, "utf-8")) as {
          details?: Record<string, unknown>;
        };
        const d = parsed.details;
        if (d) {
          if (typeof d.headSha === "string" && d.headSha.trim()) {
            expectedHeadSha = d.headSha.trim();
          }
          if (typeof d.localVerifyPassed === "boolean") {
            localVerifyPassed = d.localVerifyPassed;
          }
          if (d.aiReviewVerdict === "PASS" || d.aiReviewVerdict === "BLOCK") {
            aiReviewVerdict = d.aiReviewVerdict;
          }
          if (typeof d.aiReviewReason === "string" && d.aiReviewReason.trim()) {
            aiReviewReason = d.aiReviewReason.trim();
          }
        }
      } catch {
        // Fail closed when receipt JSON cannot be parsed
      }
    } else if (run.backend === "hide") {
      const verifyMatches = [...excerpt.matchAll(/AUTOLOOP_VERIFY:\s*(PASS|BLOCK)\b/gi)];
      const lastVerify = verifyMatches.slice(-1)[0]?.[1]?.toUpperCase();
      if (lastVerify === "PASS" || lastVerify === "BLOCK") {
        aiReviewVerdict = lastVerify;
      }
      const localMatch = [...excerpt.matchAll(/AUTOLOOP_LOCAL_VERIFY:\s*(PASS|FAIL)\b/gi)]
        .slice(-1)[0]?.[1]
        ?.toUpperCase();
      if (localMatch === "PASS") localVerifyPassed = true;
      else if (localMatch === "FAIL") localVerifyPassed = false;
    }
    // A fixer's PASS on its own work is not a review. It only asks for one.
    const fixerPassed = run.backend === "hide" && item.kind === "pr_fix" && aiReviewVerdict === "PASS";
    if (fixerPassed) aiReviewVerdict = null;

    const repoCfg = findRepoConfig(this.deps.config, item.repo);
    const hasLocalTestCommand = Boolean(
      (typeof item.payload.testCommand === "string" && item.payload.testCommand.trim()) ||
        repoCfg?.testCommand,
    );
    const aiReviewRequired =
      this.deps.config.hub.aiWorkerEnabled || run.backend === "hide" || item.dedupeKey.includes(AFTER_FIX_REVIEW);

    const readiness = await this.deps.gh.inspectPrMergeReadiness(item.repo, prNum);
    const decision = evaluatePrAutoMergeEligibility(readiness, {
      expectedHeadSha,
      hasLocalTestCommand,
      localVerifyPassed,
      aiReviewVerdict,
      aiReviewRequired,
    });

    if (!decision.eligible) {
      if (decision.reason === "already_merged_remotely") {
        this.deps.store.audit(
          "pr.merged_outside_gate",
          item.id,
          {
            repo: item.repo,
            prNumber: prNum,
            headRefOid: readiness.headRefOid,
            baseRefName: readiness.baseRefName,
            url: readiness.url,
          },
          now,
        );
        return {
          action: "merged",
          outcome: "completed",
          summary: `${item.repo} #${prNum} was already merged outside autoloop's gate -> ${readiness.baseRefName} (@ ${readiness.headRefOid.slice(0, 8)})`,
        };
      }
      if (decision.reason === "head_sha_mismatch" && item.kind === "pr_fix" && readiness.state === "OPEN") {
        this.enqueuePostFixInspect(
          item.repo,
          readiness,
          `gh:pr_inspect:${item.repo}#${prNum}:${readiness.headRefOid.slice(0, 12)}`,
          now,
        );
        this.deps.store.audit(
          "pr.fix_pushed",
          item.id,
          { repo: item.repo, prNumber: prNum, prevSha: expectedHeadSha, newSha: readiness.headRefOid },
          now,
        );
        return {
          action: "held",
          outcome: "completed",
          summary: `Hide fix pushed commit ${readiness.headRefOid.slice(0, 8)}; scheduled independent pr_inspect gate`,
        };
      }
      const onlyReviewMissing =
        fixerPassed &&
        evaluatePrAutoMergeEligibility(readiness, {
          expectedHeadSha,
          hasLocalTestCommand: false,
          localVerifyPassed: localVerifyPassed !== false,
          deferIndependentReview: true,
        }).eligible;
      if (onlyReviewMissing) {
        const approved = (readiness.labels ?? []).some((label) => label.toLowerCase() === OWNER_APPROVED_LABEL);
        const inspectKey = `${prInspectKey(item.repo, readiness, { mergeStateStatus: readiness.mergeStateStatus, approved })}${AFTER_FIX_REVIEW}`;
        if (this.enqueuePostFixInspect(item.repo, readiness, inspectKey, now)) {
          // Tell the scan that this head's finding is answered and its review is queued, or it would start another of each.
          const rejudgeKey = prRejudgeKey(item.repo, readiness);
          this.deps.store.setCursor(
            rejudgeKey,
            { ...this.deps.store.getCursor<Record<string, unknown>>(rejudgeKey), done: true, at: now, inspectKey },
            now,
          );
          this.deps.store.setCursor(`gh:ai_block:${item.repo}#${prNum}`, {}, now);
          return {
            action: "held",
            outcome: "completed",
            summary: `Hide fix made no new commit; scheduled independent review of ${readiness.headRefOid.slice(0, 8)}`,
          };
        }
      }
      // The reviewer itself failed: no finding to fix and no pass, so this run counts as failed and is retried after the cooldown.
      const reviewerFailed =
        decision.reason === "ai_review_blocked" &&
        /unparseable|ai reviewer failed|timed out after|exit 124/i.test(aiReviewReason ?? "");
      if (decision.reason === "ai_review_blocked" && readiness.headRefOid && !reviewerFailed) {
        this.deps.store.setCursor(
          `gh:ai_block:${item.repo}#${prNum}`,
          { headRefOid: readiness.headRefOid, reason: aiReviewReason ?? "ai_review_blocked" },
          now,
        );
      }
      if (decision.pendingCi && item.attempts < item.maxAttempts) {
        this.deps.store.audit(
          "pr.auto_merge_deferred",
          item.id,
          { repo: item.repo, prNumber: prNum, reason: decision.reason },
          now,
        );
        return {
          action: "requeue",
          outcome: "completed",
          summary: `Waiting on CI checks (${decision.reason}); re-queued`,
        };
      }
      this.deps.store.audit(
        "pr.auto_merge_skipped",
        item.id,
        { repo: item.repo, prNumber: prNum, headRefOid: readiness.headRefOid, reason: decision.reason },
        now,
      );
      return {
        action: "held",
        outcome: reviewerFailed ? "failed" : "completed",
        summary: `${summary} | Auto-merge held (${decision.reason})`,
      };
    }

    const mergeRes = await this.deps.gh.mergePr(
      item.repo,
      prNum,
      readiness.headRefOid,
      decision.mergeMethod!,
    );
    if (!mergeRes.ok) {
      const errText = mergeRes.error ?? mergeRes.output ?? "gh pr merge failed";
      this.deps.store.audit(
        "pr.auto_merge_failed",
        item.id,
        {
          repo: item.repo,
          prNumber: prNum,
          headRefOid: readiness.headRefOid,
          method: decision.mergeMethod,
          error: errText,
        },
        now,
      );
      return {
        action: "merge_failed",
        outcome: "blocked",
        summary: `Verified ${item.repo} #${prNum}, but merge failed: ${errText.slice(0, 180)}`,
      };
    }

    const reasonSuffix = aiReviewReason ? `: ${aiReviewReason}` : "";
    this.deps.store.audit(
      "pr.auto_merged",
      item.id,
      {
        repo: item.repo,
        prNumber: prNum,
        headRefOid: readiness.headRefOid,
        baseRefName: readiness.baseRefName,
        method: decision.mergeMethod,
        url: readiness.url,
      },
      now,
    );
    return {
      action: "merged",
      outcome: "completed",
      summary: `Auto-merged ${item.repo} #${prNum} -> ${readiness.baseRefName} (${decision.mergeMethod} @ ${readiness.headRefOid.slice(0, 8)})${reasonSuffix}`,
    };
  }

  /** Queue an inspection by a worker that did not write the fix. False means this head has an active one or the key was used. */
  private enqueuePostFixInspect(repo: string, readiness: PrMergeReadiness, dedupeKey: string, now: number): boolean {
    // The scan may have seen the pushed commit first and queued its inspection already.
    if (this.deps.store.findActivePrInspect(repo, `pr#${readiness.number}`, readiness.headRefOid)) return false;
    const repoCfg = findRepoConfig(this.deps.config, repo);
    const localAvailable = Boolean(repoCfg?.localPath && existsSync(repoCfg.localPath));
    return this.deps.store.enqueueWorkItem(
      {
        dedupeKey,
        track: "github",
        kind: "pr_inspect",
        source: "github",
        repo,
        targetRef: `pr#${readiness.number}`,
        headSha: readiness.headRefOid,
        title: `[PR Inspect] ${repo} #${readiness.number}: ${readiness.title.slice(0, 80)}`,
        description: [
          `PR: ${readiness.url}`,
          `Branch: ${readiness.headRefName} -> ${readiness.baseRefName} (head ${readiness.headRefOid.slice(0, 10)})`,
          repoCfg?.testCommand ? `Configured Test Cmd: ${repoCfg.testCommand}` : "",
          "Independent post-fix inspection: inspect diff, checks, and holds on this head; emit AUTOLOOP_VERIFY: PASS or BLOCK.",
        ]
          .filter(Boolean)
          .join("\n"),
        payload: {
          url: readiness.url,
          prNumber: readiness.number,
          headRefName: readiness.headRefName,
          baseRefName: readiness.baseRefName,
          headRefOid: readiness.headRefOid,
          localPath: localAvailable ? repoCfg?.localPath : null,
          testCommand: repoCfg?.testCommand ?? "",
          preferHide: false,
        },
        priority: 65,
      },
      now,
    ).created;
  }

  private readReceiptDetails(receiptJsonPath: string | null): Record<string, unknown> {
    if (!receiptJsonPath || !existsSync(receiptJsonPath)) return {};
    try {
      return (JSON.parse(readFileSync(receiptJsonPath, "utf-8")) as { details?: Record<string, unknown> }).details ?? {};
    } catch {
      return {}; // Hide receipts are markdown.
    }
  }

  /** Feed a PR verification result to the repeated-failure loop. True means its repo is stopped. */
  private trackVerification(
    item: WorkItem,
    outcome: "completed" | "blocked" | "failed",
    summary: string,
    evidencePath: string | null,
    details: Record<string, unknown>,
    now: number,
  ): boolean {
    const repoCfg = item.kind === "pr_inspect" ? findRepoConfig(this.deps.config, item.repo) : null;
    if (!repoCfg) return false;
    if (details.localVerifyPassed === true) {
      recordVerificationPass(this.deps.config, this.deps.store, repoCfg, item, now);
      return false;
    }
    if (outcome !== "failed") return false;
    const evidence = evidencePath && existsSync(evidencePath) ? readFileSync(evidencePath, "utf-8") : "";
    const signature = failureSignature(summary, evidence);
    return signature ? recordVerificationFailure(this.deps.config, this.deps.store, repoCfg, item, signature, now) : false;
  }

  private async finishDiagnosis(item: WorkItem, details: Record<string, unknown>, now: number): Promise<void> {
    const repoCfg = findRepoConfig(this.deps.config, item.repo);
    if (!repoCfg) return;
    const result = (details.diagnosis as DiagnosisResult | undefined) ?? null;
    const described = { ...item, payload: { ...item.payload, github: details.github } };
    const fixPr = result?.fix ? await this.openTestEnvPr(repoCfg.repo, described, result) : null;
    settleDiagnosis(this.deps.config, this.deps.store, repoCfg, item, result, fixPr, now);
  }

  /** Put a confirmed environment fix on a new branch of autoloop's settings and open a PR for the owner. */
  private async openTestEnvPr(repo: string, item: WorkItem, result: DiagnosisResult): Promise<{ url?: string; error?: string }> {
    const root = this.deps.config.workspaceRoot;
    const branch = `autoloop/test-env-${repo.split("/")[1]}-${item.id.slice(-6)}`;
    const checkout = join(this.deps.config.stateDir, "worktrees", `${item.id}-settings`);
    const file = join("config", "autoloop.default.json");
    const git = async (dir: string, ...args: string[]) => {
      const res = await this.runGit(dir, args);
      if (res.exitCode !== 0) throw new Error(`git ${args[0]}: ${(res.stderr || res.stdout).trim().slice(0, 200)}`);
    };
    try {
      await git(root, "fetch", "-q", "origin", "main");
      await git(root, "worktree", "add", "-q", "--no-track", "-b", branch, checkout, "origin/main");
      try {
        const path = join(checkout, file);
        writeFileSync(path, withRepoTestEnv(readFileSync(path, "utf-8"), repo, result.fix ?? {}), "utf-8");
        const title = `fix(config): ${repo.split("/")[1]} PR 검사 환경 수정`;
        await git(checkout, "commit", "-q", "-m", title, "--", file);
        await git(checkout, "push", "-q", "origin", branch);
        const pr = await this.deps.gh.createPr(AUTOLOOP_REPO, { base: "main", head: branch, title, body: fixPrBody(repo, item, result) });
        return pr.ok ? { url: pr.url } : { error: pr.error };
      } finally {
        await this.runGit(root, ["worktree", "remove", "--force", checkout]);
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async finalizeRunOutcome(params: {
    run: WorkRun;
    item: WorkItem;
    outcome: "completed" | "blocked" | "failed";
    summary: string;
    excerpt: string;
    exitCode: number;
    evidencePath: string | null;
    receiptJsonPath?: string | null;
    now: number;
    hideConnectedAct: boolean;
  }): Promise<{ completed: number; failed: number; blocked: number }> {
    const { run, item, outcome, summary, excerpt, exitCode, evidencePath, now, hideConnectedAct } = params;
    await this.pruneCleanWorktree(item, run.worktreePath, item.branchName);
    const receiptDetails = this.readReceiptDetails(params.receiptJsonPath ?? null);
    const stopped = this.trackVerification(item, outcome, summary, evidencePath, receiptDetails, now);

    if (outcome === "failed" && (stopped || item.attempts < item.maxAttempts)) {
      const retryAt = now + (stopped ? HOLD_POLL_MS : Math.min(300_000, 30_000 * item.attempts));
      this.deps.store.updateRun(run.runId, {
        status: "failed",
        exitCode,
        endedAt: now,
        outputExcerpt: excerpt,
        errorMessage: summary,
      });
      this.deps.store.finishWorkItem(
        item.id,
        "queued",
        { summary: `${summary} (${stopped ? "stopped: repeated failure" : "retrying"})`, evidencePath, nextRetryAt: retryAt },
        now,
      );
      return { completed: 0, failed: 1, blocked: 0 };
    }

    const mergeResult = await this.maybeAutoMergeVerifiedPr({
      run,
      item,
      outcome,
      summary,
      excerpt,
      receiptJsonPath: params.receiptJsonPath ?? null,
      now,
    });

    if (mergeResult.action === "requeue") {
      this.deps.store.updateRun(run.runId, {
        status: "completed",
        exitCode,
        endedAt: now,
        outputExcerpt: excerpt,
      });
      this.deps.store.finishWorkItem(
        item.id,
        "queued",
        { summary: mergeResult.summary, evidencePath, nextRetryAt: now + 60_000 },
        now,
      );
      return { completed: 0, failed: 0, blocked: 0 };
    }

    const finalOutcome = mergeResult.outcome;
    const finalSummary = mergeResult.summary;

    this.deps.store.updateRun(run.runId, {
      status: finalOutcome,
      exitCode,
      endedAt: now,
      outputExcerpt: excerpt,
    });
    this.deps.store.finishWorkItem(
      item.id,
      finalOutcome,
      { summary: finalSummary, evidencePath },
      now,
    );
    if (item.kind === "failure_diagnosis") await this.finishDiagnosis(item, receiptDetails, now);

    if (finalOutcome === "completed") {
      this.moveBacklogFile(item, "doneDir");
    } else {
      this.moveBacklogFile(item, "blockedDir");
    }

    if (item.kind !== "goal") {
      const raw = appendRawRecord(
        this.deps.config,
        this.deps.store,
        {
          itemId: item.id,
          runId: run.runId,
          track: item.track,
          eventKind: `run.${finalOutcome}`,
          payload: {
            summary: finalSummary,
            evidencePath,
            excerpt: excerpt.slice(-600),
          },
        },
        now,
      );
      const note = distillKnowledgeFromItem(
        this.deps.config,
        this.deps.store,
        item,
        {
          outcome: finalOutcome,
          summary: finalSummary,
          detailsText: excerpt,
          rawFilePath: raw.filePath,
        },
        now,
      );
      await maybeSyncKnowledgeToHideMemory(this.deps.config, this.deps.hide, hideConnectedAct, note);
    }

    return {
      completed: finalOutcome === "completed" ? 1 : 0,
      failed: finalOutcome === "failed" ? 1 : 0,
      blocked: finalOutcome === "blocked" ? 1 : 0,
    };
  }

  async reconcileActiveRuns(now = Date.now(), hideConnectedAct = false): Promise<{
    reconciled: number;
    completed: number;
    failed: number;
    blocked: number;
  }> {
    const active = this.deps.store.listActiveRuns();
    let reconciled = 0;
    let completed = 0;
    let failed = 0;
    let blocked = 0;

    let hcReachableCache: boolean | null = null;
    const isHcReachable = async (): Promise<boolean> => {
      if (hcReachableCache === null) {
        const ping = await this.deps.hc.ping();
        hcReachableCache = ping.ok;
      }
      return hcReachableCache;
    };
    const terminalItemStates = new Set(["completed", "failed", "blocked", "cancelled"]);

    for (const run of active) {
      const item = this.deps.store.getWorkItem(run.workItemId);
      if (!item) {
        this.deps.store.updateRun(run.runId, {
          status: "failed",
          endedAt: now,
          errorMessage: "Orphaned run: parent work item missing",
        });
        reconciled++;
        continue;
      }

      if (terminalItemStates.has(item.state)) {
        const runStatus =
          item.state === "completed" ? "completed" : item.state === "blocked" ? "blocked" : "failed";
        this.deps.store.updateRun(run.runId, {
          status: runStatus,
          endedAt: now,
          errorMessage: `Closed stale run after work item became ${item.state}`,
        });
        reconciled++;
        continue;
      }

      if (run.backend === "hide" && run.hideAgentId) {
        const isMissionConductor = item.payload.hideMode === "mission_conductor";
        if (isMissionConductor) {
          this.deps.store.extendWorkItemLease(item.id, this.deps.config.leaseSeconds, now);
        }
        const shown = await this.deps.hide.agentShow(run.hideAgentId);
        if (!shown.ok) {
          continue;
        }

        let isTerminal = false;
        let prefetchedText: string | null = null;
        if (isMissionConductor) {
          const repoProject = findRepoConfig(this.deps.config, item.repo)?.localPath ?? run.cwd;
          const openMissions = this.deps.hide.hasOpenMissionForProject(repoProject);
          const elapsedMs = now - run.startedAt;
          const hardTimeout = elapsedMs >= (item.kind === "issue_implement" ? 90 : 45) * 60_000;
          let hasVerifyMarker = false;
          if (!openMissions.open && (shown.activity === "stopped" || Boolean(shown.waitingCause)) && elapsedMs >= 15_000) {
            const peek = await this.deps.hide.agentRead(shown.resolvedId ?? run.hideAgentId, 160);
            prefetchedText = peek.text;
            hasVerifyMarker = /AUTOLOOP_VERIFY:\s*(PASS|BLOCK)\b/i.test(peek.text);
          }
          const settledStopped =
            !openMissions.open &&
            (hasVerifyMarker ||
              ((shown.activity === "stopped" ||
                shown.lifecycle === "asleep" ||
                Boolean(shown.waitingCause)) &&
                elapsedMs >= 120_000));
          isTerminal =
            shown.lifecycle === "ended" ||
            shown.lifecycle === "closed" ||
            settledStopped ||
            hardTimeout;
        } else {
          const elapsedMs = now - run.startedAt;
          isTerminal =
            shown.lifecycle === "ended" ||
            shown.lifecycle === "closed" ||
            (shown.activity === "stopped" && elapsedMs >= 20_000) ||
            Boolean(shown.waitingCause && elapsedMs >= 90_000);
        }
        if (!isTerminal) {
          continue;
        }
        const resolvedId = shown.resolvedId ?? run.hideAgentId;
        const readOut =
          prefetchedText !== null ? { ok: true, text: prefetchedText } : await this.deps.hide.agentRead(resolvedId, 160);
        const excerpt = readOut.text.slice(item.kind === "issue_implement" ? -4000 : -1500);
        if (shown.lifecycle === "running" || shown.lifecycle === "asleep") {
          await this.deps.hide.agentEnd(resolvedId);
        }
        if (/mission_projects_loading|renderer_unavailable/i.test(excerpt)) {
          this.deps.store.upsertGap(
            {
              gapKey: "hide-mission-requires-ui-renderer",
              category: "hide",
              severity: "high",
              title: "Hide `hide mission create` requires active UI renderer (`clients > 0`)",
              symptom: "Agent inside Hide pane received `mission_projects_loading` / `renderer_unavailable` while `clients 0`.",
              rootCause: "Hide desktop/renderer project loader couples `hide mission` commands to an active UI window client.",
              option1Workaround: "Conductor brief seamlessly switches to Direct Hide-Pane PR Fix Mode when `mission_projects_loading` or `renderer_unavailable` occurs.",
              option2Requirement: "Decouple mission creation & project loading from Electron/browser renderer presence so headless 24h missions run at `clients 0`.",
              status: "mitigated",
            },
            now,
          );
        }
        const verifyMatch = [...excerpt.matchAll(/AUTOLOOP_VERIFY:\s*(PASS|BLOCK)\b(?:\s*-\s*([^\n\r]+))?/gi)].slice(-1)[0];
        const explicitVerdict = verifyMatch?.[1]?.toUpperCase();
        const explicitReason = verifyMatch?.[2]?.trim();
        const outcome: "completed" | "blocked" | "failed" =
          explicitVerdict === "PASS"
            ? "completed"
            : explicitVerdict === "BLOCK"
              ? "blocked"
              : shown.waitingCause || item.kind === "issue_implement"
                ? "blocked"
                : "completed";
        const summary =
          explicitVerdict === "PASS"
            ? `Hide Conductor verified PASS (${run.workerName})${explicitReason ? `: ${explicitReason.slice(0, 140)}` : ""}`
            : explicitVerdict === "BLOCK"
              ? `Hide Conductor blocked (${explicitReason?.slice(0, 160) ?? shown.waitingCause ?? "hold"})`
              : shown.waitingCause
                ? `Hide agent waiting (${shown.waitingCause})`
                : isMissionConductor
                  ? `Hide Mission Conductor finished (${run.workerName})`
                  : `Finished via Hide (${run.workerName})`;
        const settled =
          item.kind === "issue_implement"
            ? await this.completeIssueImplementation(item, excerpt, outcome, summary)
            : { outcome, summary };
        if (run.receiptPath) {
          writeFileSync(
            run.receiptPath,
            `# Hide Worker Receipt\n- Item: ${item.title}\n- Agent: ${resolvedId}\n- Outcome: ${settled.outcome}\n- Summary: ${settled.summary}\n\n\`\`\`\n${excerpt}\n\`\`\`\n`,
            "utf-8",
          );
        }
        const counts = await this.finalizeRunOutcome({
          run,
          item,
          outcome: settled.outcome,
          summary: settled.summary,
          excerpt,
          exitCode: settled.outcome === "completed" ? 0 : 1,
          evidencePath: run.receiptPath,
          now,
          hideConnectedAct,
        });
        reconciled++;
        completed += counts.completed;
        failed += counts.failed;
        blocked += counts.blocked;
        continue;
      }

      if (run.backend === "hc" && run.terminalId) {
        const term = await this.deps.hc.get(run.terminalId);
        if (!term) {
          // Terminal vanished unexpectedly; read receipt if it finished writing cleanly
          if (run.receiptPath && existsSync(run.receiptPath)) {
            const parsed = JSON.parse(readFileSync(run.receiptPath, "utf-8")) as {
              outcome?: "completed" | "blocked" | "failed";
              summary?: string;
            };
            const out = parsed.outcome ?? "completed";
            const mdFallback = run.receiptPath.replace(/\.json$/, ".md");
            const fallbackEvidence = existsSync(mdFallback) ? mdFallback : run.receiptPath;
            const counts = await this.finalizeRunOutcome({
              run,
              item,
              outcome: out,
              summary: parsed.summary ?? "Completed before handle disappeared",
              excerpt: parsed.summary ?? "",
              exitCode: out === "completed" ? 0 : 1,
              evidencePath: fallbackEvidence,
              receiptJsonPath: run.receiptPath,
              now,
              hideConnectedAct,
            });
            reconciled++;
            completed += counts.completed;
            failed += counts.failed;
            blocked += counts.blocked;
          } else if (await isHcReachable()) {
            const counts = await this.finalizeRunOutcome({
              run,
              item,
              outcome: "failed",
              summary: `hc terminal ${run.terminalId} vanished without writing a receipt`,
              excerpt: `hc terminal ${run.terminalId} vanished without writing a receipt`,
              exitCode: 1,
              evidencePath: null,
              receiptJsonPath: null,
              now,
              hideConnectedAct,
            });
            reconciled++;
            completed += counts.completed;
            failed += counts.failed;
            blocked += counts.blocked;
          }
          continue;
        }

        const isDoneState =
          term.state === "finished" ||
          ((term.status === "idle" || term.status === "blocked" || term.status === "error") &&
            now - run.startedAt >= 3000);

        const hardTimeoutMs = getKindHardTimeoutMs(item.kind);
        if (!isDoneState) {
          if (now - run.startedAt >= hardTimeoutMs) {
            await this.deps.hc.kill(run.terminalId);
            await this.deps.hc.remove(run.terminalId);
            const counts = await this.finalizeRunOutcome({
              run,
              item,
              outcome: "failed",
              summary: `hc worker exceeded SLA timeout (${Math.round(hardTimeoutMs / 1000)}s for ${item.kind})`,
              excerpt: `Killed hung hc terminal ${run.terminalId} after ${Math.round((now - run.startedAt) / 1000)}s`,
              exitCode: 124,
              evidencePath: null,
              receiptJsonPath: null,
              now,
              hideConnectedAct,
            });
            reconciled++;
            completed += counts.completed;
            failed += counts.failed;
            blocked += counts.blocked;
          } else if (item.kind === "failure_diagnosis") {
            // Runs longer than one lease; without this the item would be handed out a second time.
            this.deps.store.extendWorkItemLease(item.id, this.deps.config.leaseSeconds, now);
          }
          continue;
        }

        const readOut = await this.deps.hc.read(run.terminalId, 160);
        const excerpt = readOut.text.slice(-1500);
        let outcome: "completed" | "blocked" | "failed" = "completed";
        let summary = `Finished via hc (${run.workerName})`;

        if (run.receiptPath && existsSync(run.receiptPath)) {
          try {
            const receipt = JSON.parse(readFileSync(run.receiptPath, "utf-8")) as {
              outcome?: "completed" | "blocked" | "failed";
              summary?: string;
            };
            outcome = receipt.outcome ?? outcome;
            summary = receipt.summary ?? summary;
          } catch {
            // keep defaults
          }
        } else if (term.state === "finished" && (term.exit_code ?? 0) !== 0) {
          outcome = "failed";
          summary = `hc terminal exited with code ${term.exit_code}`;
        } else if (term.status === "blocked" || term.status === "error") {
          outcome = "blocked";
          summary = `hc agent status=${term.status}`;
        }

        const mdCandidate = run.receiptPath ? run.receiptPath.replace(/\.json$/, ".md") : null;
        const evidencePath = mdCandidate && existsSync(mdCandidate) ? mdCandidate : run.receiptPath;

        await this.deps.hc.remove(run.terminalId);
        const counts = await this.finalizeRunOutcome({
          run,
          item,
          outcome,
          summary,
          excerpt,
          exitCode: term.exit_code ?? (outcome === "completed" ? 0 : 1),
          evidencePath,
          receiptJsonPath: run.receiptPath,
          now,
          hideConnectedAct,
        });
        reconciled++;
        completed += counts.completed;
        failed += counts.failed;
        blocked += counts.blocked;
      }
    }

    await synthesizeCompletedGoals(this.deps.config, this.deps.store, this.deps.hide, hideConnectedAct, now);
    return { reconciled, completed, failed, blocked };
  }

  async dispatchQueuedItems(
    hideConnectedAct: boolean,
    now = Date.now(),
  ): Promise<{ dispatched: number; completedInline: number }> {
    const activeRuns = this.deps.store.listActiveRuns();
    const availableSlots = Math.max(0, this.deps.config.maxConcurrentExecutions - activeRuns.length);
    let dispatched = 0;
    let completedInline = 0;

    for (let leases = 0; dispatched < availableSlots && leases < 25; leases++) {
      const leased = this.deps.store.acquireNextQueuedItem(
        `autoloop-pid-${process.pid}`,
        this.deps.config.leaseSeconds,
        now,
      );
      if (!leased) break;

      // Fair-Share: reserve the final concurrency slot for interactive `goal` work when maxConcurrent >= 3
      const isLastSlot =
        this.deps.config.maxConcurrentExecutions >= 3 &&
        activeRuns.length + dispatched >= this.deps.config.maxConcurrentExecutions - 1;
      if (isLastSlot && leased.track !== "goal") {
        const queuedGoals = this.deps.store.listWorkItems({ track: "goal", state: "queued", limit: 1 });
        if (queuedGoals.length > 0) {
          this.deps.store.requeueDeferredWorkItem(
            leased.id,
            now + 15_000,
            "Deferred: final concurrency slot reserved for waiting goal task",
            now,
          );
          continue;
        }
      }

      const verifyRepo = leased.kind === "pr_inspect" ? findRepoConfig(this.deps.config, leased.repo) : null;
      const hold = verifyRepo ? verificationHold(this.deps.config, this.deps.store, verifyRepo, leased, now) : null;
      if (hold) {
        this.deps.store.requeueDeferredWorkItem(leased.id, now + HOLD_POLL_MS, hold, now);
        continue;
      }

      const receiptsDir = join(this.deps.config.stateDir, "receipts");
      mkdirSync(receiptsDir, { recursive: true, mode: 0o700 });

      if (leased.kind === "pr_fix" && (await this.refusePrFixBeforeImplementation(leased, now))) {
        continue;
      }
      if (leased.kind === "issue_implement" && (await this.refuseIssueImplementBeforeStart(leased, now))) {
        continue;
      }

      const runId = `run_${crypto.randomUUID().slice(0, 12)}`;
      const receiptJsonPath = join(receiptsDir, `${leased.id}-${runId}.json`);
      const receiptMdPath = join(receiptsDir, `${leased.id}-${runId}.md`);
      const workerName = `al-${leased.id.slice(-8)}-${runId.slice(-3)}`;

      if (this.deps.config.agentBackend.dryDispatch) {
        const { cwd, worktreePath, branchName } = await this.prepareExecutionCwd(leased);
        writeFileSync(
          receiptJsonPath,
          JSON.stringify({ schemaVersion: 1, itemId: leased.id, runId, outcome: "completed", summary: "dryDispatch simulated completion", completedAt: now }, null, 2),
          "utf-8",
        );
        writeFileSync(receiptMdPath, `# Dry Dispatch Receipt\n- Item: ${leased.title}\n- CWD: ${cwd}\n`, "utf-8");
        this.deps.store.insertRun({
          runId,
          workItemId: leased.id,
          backend: "local",
          workerName,
          terminalId: null,
          hideMissionId: null,
          hideAgentId: null,
          cwd,
          worktreePath,
          status: "completed",
          exitCode: 0,
          receiptPath: receiptMdPath,
          startedAt: now,
          endedAt: now,
          outputExcerpt: "dryDispatch",
          errorMessage: null,
        });
        this.deps.store.finishWorkItem(
          leased.id,
          "completed",
          {
            summary: "dryDispatch simulated completion",
            evidencePath: receiptMdPath,
            branchName,
          },
          now,
        );
        this.moveBacklogFile(leased, "doneDir");
        dispatched++;
        completedInline++;
        continue;
      }

      // Check Hide Act dispatch before pre-creating an autoloop git worktree so Hide can manage its own worktree cleanly
      const repoCfg = findRepoConfig(this.deps.config, leased.repo);
      const explicitCwd = typeof leased.payload.cwd === "string" && existsSync(leased.payload.cwd) ? leased.payload.cwd : "";
      const hideRepoPath = repoCfg?.localPath ?? (explicitCwd || this.deps.config.workspaceRoot);
      const prefersHide =
        this.deps.config.agentBackend.hidePreferredWhenConnected &&
        hideConnectedAct &&
        leased.payload.preferHide === true &&
        this.deps.hide.pickRegisteredCwd(hideRepoPath) === hideRepoPath;

      let backendUsed: ExecutionBackend = "hc";
      if (prefersHide) {
        const isMissionConductor = leased.payload.hideMode === "mission_conductor";
        if (isMissionConductor) {
          const openForRepo = this.deps.hide.hasOpenMissionForProject(hideRepoPath);
          const siblingConductorRunning = this.deps.store
            .listActiveRuns()
            .some((r) => {
              if (r.backend !== "hide") return false;
              const siblingItem = this.deps.store.getWorkItem(r.workItemId);
              return siblingItem?.payload.hideMode === "mission_conductor" && siblingItem?.repo === leased.repo;
            });
          if (openForRepo.open || siblingConductorRunning) {
            const waitLabel = openForRepo.open
              ? `open Hide mission (${openForRepo.missionIds.join(",")})`
              : "active Hide Conductor in repo";
            this.deps.store.requeueDeferredWorkItem(
              leased.id,
              now + 60_000,
              `Deferred awaiting ${waitLabel} on ${hideRepoPath}`,
              now,
            );
            continue;
          }
        }

        const prTag =
          typeof leased.payload.prNumber === "number"
            ? `pr${leased.payload.prNumber}`
            : typeof leased.payload.issueNumber === "number"
              ? `is${leased.payload.issueNumber}`
              : leased.id.slice(-6);
        const baseHideName = isMissionConductor ? `al-c-${prTag}-${runId.slice(-4)}` : workerName;
        const liveAgents = await this.deps.hide.listLiveAgentNames(hideRepoPath);
        const spawnName = liveAgents.names.has(baseHideName)
          ? `${baseHideName}-${crypto.randomUUID().slice(0, 3)}`
          : baseHideName;

        const briefFile = join(receiptsDir, `${leased.id}-brief.md`);
        const briefContent = isMissionConductor
          ? leased.kind === "issue_implement"
            ? buildHideIssueBrief(leased, repoCfg, this.deps.config)
            : buildHideConductorBrief(leased, repoCfg, this.deps.config)
          : `${leased.title}\n\n${leased.description}\n`;
        writeFileSync(briefFile, briefContent, "utf-8");

        const isGitRepo = existsSync(join(hideRepoPath, ".git"));
        // Hide requires --branch (& --path) for every Git repository checkout; Conductor gets its own clean branch & sets destination in plan.json
        const hideBranch = isGitRepo
          ? isMissionConductor
            ? `autoloop/cond-${prTag}-${runId.slice(-4)}`
            : `autoloop/${leased.id.slice(-8)}-${runId.slice(-4)}`
          : undefined;
        const hideWorktree = isGitRepo
          ? join(this.deps.config.stateDir, "worktrees", `${leased.id}-${runId.slice(-4)}`)
          : undefined;
        const hideKind = isMissionConductor ? (this.deps.config.github.hideConductorKind ?? "codex") : "codex";

        const spawn = await this.deps.hide.spawnAgent({
          repoPath: hideRepoPath,
          name: spawnName,
          intent: `${leased.id}:${runId}`,
          kind: hideKind,
          briefFile,
          branch: hideBranch,
          worktreePath: hideWorktree,
        });
        if (spawn.ok) {
          backendUsed = "hide";
          this.deps.store.markWorkItemRunning(leased.id, "hide", this.deps.config.leaseSeconds, now);
          this.deps.store.insertRun({
            runId,
            workItemId: leased.id,
            backend: "hide",
            workerName: spawnName,
            terminalId: null,
            hideMissionId: null,
            hideAgentId: spawn.agentId ?? null,
            cwd: hideWorktree ?? hideRepoPath,
            worktreePath: hideWorktree ?? null,
            status: "running",
            exitCode: null,
            receiptPath: receiptMdPath,
            startedAt: now,
            endedAt: null,
            outputExcerpt: null,
            errorMessage: null,
          });
          dispatched++;
          continue;
        }
        // Fallback to hc if Hide declined spawn cleanly
        const normSpawn = normalizeHideSpawnReason(spawn.reason);
        this.deps.store.upsertGap(
          {
            gapKey: `hide-spawn-fallback-${normSpawn.code}`,
            category: "hide",
            severity: "medium",
            title: `Hide spawn declined (${normSpawn.code}); fell back to hc`,
            symptom: `hide agent spawn returned ok=false (${normSpawn.summary})`,
            rootCause: "Hide external-tool spawn refusal or transient Codex/worktree trust failure",
            option1Workaround: "Orchestrator fell back automatically to `hc` (`herdr-core`) worker terminal (or deferred retry for Hide-only issue_implement).",
            option2Requirement: "Unified worker spawn API across UI and headless queues.",
          },
          now,
        );
        if (leased.kind === "issue_implement") {
          const retryDelayMs = normSpawn.retryable ? 120_000 : 600_000;
          this.deps.store.requeueDeferredWorkItem(
            leased.id,
            now + retryDelayMs,
            `Deferred (${normSpawn.code}): issue implementation awaits connected Hide conductor`,
            now,
          );
          continue;
        }
      }

      if (leased.kind === "issue_implement") {
        this.deps.store.requeueDeferredWorkItem(
          leased.id,
          now + 600_000,
          "Deferred: issue implementation runs only through a connected Hide conductor",
          now,
        );
        continue;
      }

      const { cwd, worktreePath, branchName } = await this.prepareExecutionCwd(leased);

      const workerScript = join(import.meta.dir, "worker.ts");
      const hcRes = await this.deps.hc.runBg({
        name: workerName,
        cwd,
        commandOrTemplate: process.execPath,
        taskArgs: [
          "run",
          workerScript,
          "--item",
          leased.id,
          "--run",
          runId,
          "--db",
          this.deps.config.dbPath,
          "--state-dir",
          this.deps.config.stateDir,
          "--receipt-json",
          receiptJsonPath,
          "--receipt-md",
          receiptMdPath,
        ],
        outliveParent: true,
        keep: true,
      });

      if (!hcRes.ok) {
        const retryAt = now + 30_000;
        this.deps.store.finishWorkItem(
          leased.id,
          leased.attempts >= leased.maxAttempts ? "failed" : "queued",
          {
            summary: `hc launch failed: ${hcRes.stderr || hcRes.stdout}`,
            nextRetryAt: leased.attempts >= leased.maxAttempts ? null : retryAt,
          },
          now,
        );
        continue;
      }

      this.deps.store.markWorkItemRunning(leased.id, backendUsed, this.deps.config.leaseSeconds, now);
      this.deps.store.insertRun({
        runId,
        workItemId: leased.id,
        backend: backendUsed,
        workerName,
        terminalId: hcRes.address ?? workerName,
        hideMissionId: null,
        hideAgentId: null,
        cwd,
        worktreePath,
        status: "running",
        exitCode: null,
        receiptPath: receiptJsonPath,
        startedAt: now,
        endedAt: null,
        outputExcerpt: hcRes.stdout,
        errorMessage: null,
      });
      dispatched++;
    }

    return { dispatched, completedInline };
  }

  /**
   * Lightweight goal-execution tick used by `ask --sync` without spamming
   * systemd/Ovis/GitHub scans every 1.5 seconds.
   */
  async driveGoalTick(now = Date.now()): Promise<{ dispatched: number; reconciled: number }> {
    this.deps.store.requeueExpiredLeases(now);
    const hideSnap = await this.deps.hide.snapshot();
    const hideAct = hideSnap.accessState === "connected_act";
    const recPre = await this.reconcileActiveRuns(now, hideAct);
    const disp = await this.dispatchQueuedItems(hideAct, now);
    await new Promise((r) => setTimeout(r, 250));
    const recPost = await this.reconcileActiveRuns(Date.now(), hideAct);
    return {
      dispatched: disp.dispatched,
      reconciled: recPre.reconciled + recPost.reconciled,
    };
  }

  // HTTP triggers and the daemon share the same scan cursor and worker slots.
  private serializeScan<T>(action: () => Promise<T>): Promise<T> {
    const result = this.scanTail.then(action);
    this.scanTail = result.then(() => undefined, () => undefined);
    return result;
  }

  checkGitHubChanges() {
    return this.serializeScan(async () => {
      const { config, store, gh, hide } = this.deps;
      const result = await probeGitHubChanges(config, store, gh);
      if (result.enqueued > 0) {
        const snapshot = await hide.snapshot();
        await this.dispatchQueuedItems(snapshot.accessState === "connected_act");
      }
      return result;
    });
  }

  tick(options?: { forceGithub?: boolean; now?: number }): Promise<TickSummary> {
    return this.serializeScan(() => this.runTick(options));
  }

  private async runTick(options?: { forceGithub?: boolean; now?: number }): Promise<TickSummary> {
    const startedAt = options?.now ?? Date.now();
    const reload = reloadConfigIfChanged(this.deps.config, this.lastConfigMtimeMs);
    this.lastConfigMtimeMs = reload.mtimeMs;
    if (reload.reloaded) {
      this.deps.store.audit("config.hot_reloaded", "autoloop", { mtimeMs: reload.mtimeMs }, startedAt);
    } else if (reload.error) {
      this.deps.store.audit("config.hot_reload_failed", "autoloop", { error: reload.error }, startedAt);
    }
    seedInitialGaps(this.deps.store, startedAt);

    // 1. Requeue stale expired leases + reconcile running hc workers
    this.deps.store.requeueExpiredLeases(startedAt);
    const hideSnapshotPre = await this.deps.hide.snapshot();
    const rec = await this.reconcileActiveRuns(startedAt, hideSnapshotPre.accessState === "connected_act");

    // 2. Check hc + Hide bridge connectivity + persistent autoloop-hub
    const hcPing = await this.deps.hc.ping();
    const hideSnapshot = hideSnapshotPre;
    if (
      this.deps.config.hide.autoRequestAccess &&
      hideSnapshot.running &&
      hideSnapshot.accessState === "not_connected"
    ) {
      await this.deps.hide.requestAccess(this.deps.config.hide.accessToolName);
    }
    recordBridgeRuntimeGaps(this.deps.store, hideSnapshot, hcPing.ok, startedAt);

    let hubRunning = false;
    let hubAddress: string | null = null;
    if (this.deps.config.hub.enabled && this.deps.config.hub.autoEnsure && hcPing.ok) {
      const hubRes = await ensureHubSession(this.deps.config, this.deps.hc, this.deps.store, startedAt);
      hubRunning = hubRes.ensured;
      hubAddress = hubRes.address;
    }

    // 3. Track 3: Health sweep & bounded auto-recovery
    const healthRes = await runHealthSweep(this.deps.config, this.deps.store, this.deps.health, startedAt);

    // 4. Track 2: Designated folder & Slack read-only backlog scan
    const backlogRes = await runBacklogScan(this.deps.config, this.deps.store, this.deps.slack, startedAt);

    // 5. Track 1: GitHub PR / issue / CI scan
    const githubRes = await runGitHubScan(
      this.deps.config,
      this.deps.store,
      this.deps.gh,
      startedAt,
      Boolean(options?.forceGithub),
    );

    // 6. Dispatch queued work items up to concurrency limit
    const disp = await this.dispatchQueuedItems(hideSnapshot.accessState === "connected_act", startedAt);

    // Reconcile once more after short settle if dryDispatch or ultra-fast tasks finished immediately
    await new Promise((r) => setTimeout(r, 250));
    const recAfter = await this.reconcileActiveRuns(Date.now(), hideSnapshot.accessState === "connected_act");

    // 7. Periodic stale worktree GC (1h), state retention (6h), daily KST digest, IMPROVEMENTS.md & status sync
    const lastGc = this.deps.store.getCursor<{ at: number }>("gc:last_worktree_prune");
    if (!lastGc || startedAt - lastGc.at >= 3600_000) {
      const gcRes = await pruneStaleWorktrees(this.deps.config, this.deps.store, { now: startedAt });
      this.deps.store.setCursor("gc:last_worktree_prune", { at: startedAt, removed: gcRes.removed.length }, startedAt);
    }

    const lastRetention = this.deps.store.getCursor<{ at: number }>("retention:last_run");
    if (!lastRetention || startedAt - lastRetention.at >= 6 * 3600_000) {
      const retRes = runStateRetention(this.deps.config, { now: startedAt });
      const dbRes = runDbMaintenance(this.deps.store, this.deps.config, { now: startedAt });
      this.deps.store.setCursor(
        "retention:last_run",
        {
          at: startedAt,
          logRotated: retRes.logRotated,
          rawCompressed: retRes.rawCompressed,
          healthEventsPruned: dbRes.healthEventsPruned,
          auditLogPruned: dbRes.auditLogPruned,
          backupPath: dbRes.backupPath,
        },
        startedAt,
      );
    }

    if (healthRes.unhealthy > 0) {
      dispatchNotification(
        this.deps.config,
        this.deps.store,
        {
          key: "health:unhealthy_targets",
          severity: "warn",
          title: `Autoloop health alert: ${healthRes.unhealthy} unhealthy target(s)`,
          body: `Probed ${healthRes.probed} targets; ${healthRes.unhealthy} unhealthy, ${healthRes.recoveriesAttempted} recoveries attempted.`,
        },
        startedAt,
      );
    }

    await maybeWriteDailyDigest(this.deps.config, this.deps.store, startedAt);
    writeImprovementsFile(this.deps.store, this.deps.config.workspaceRoot);

    const finishedAt = Date.now();
    const summary: TickSummary = {
      startedAt,
      finishedAt,
      hide: hideSnapshot,
      hcReachable: hcPing.ok,
      hubRunning,
      hubAddress,
      healthProbed: healthRes.probed,
      healthUnhealthy: healthRes.unhealthy,
      healthRecoveries: healthRes.recoveriesAttempted,
      githubEnqueued: githubRes.enqueued,
      backlogEnqueued: backlogRes.folderPicked + backlogRes.slackSignalsEnqueued,
      dispatched: disp.dispatched,
      reconciled: rec.reconciled + recAfter.reconciled,
      completed: rec.completed + recAfter.completed + disp.completedInline,
      failed: rec.failed + recAfter.failed,
      blocked: rec.blocked + recAfter.blocked,
    };

    this.deps.store.setCursor("orchestrator:last_tick", summary, finishedAt);
    writeStatusReport(this.deps.config, this.deps.store, summary);
    return summary;
  }
}
