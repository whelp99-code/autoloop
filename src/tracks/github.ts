import { existsSync } from "node:fs";
import type { GhAdapter, GhPrSummary } from "../adapters/gh.ts";
import type { AutoloopStore } from "../store.ts";
import type { AutoloopConfig, RepoConfig } from "../types.ts";

export interface GitHubScanResult {
  scannedRepos: number;
  enqueued: number;
  errors: string[];
}

function summarizeFailingChecks(pr: GhPrSummary): string[] {
  const failing: string[] = [];
  for (const c of pr.statusCheckRollup ?? []) {
    const state = String(c.state ?? c.conclusion ?? "").toUpperCase();
    if (["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(state)) {
      failing.push(`${c.name ?? c.context ?? "check"}=${state}`);
    }
  }
  return failing;
}

export async function runGitHubScan(
  config: AutoloopConfig,
  store: AutoloopStore,
  gh: GhAdapter,
  now = Date.now(),
  force = false,
): Promise<GitHubScanResult> {
  if (!config.github.enabled) {
    return { scannedRepos: 0, enqueued: 0, errors: [] };
  }

  const lastScan = store.getCursor<{ at: number }>("github:last_scan");
  if (!force && lastScan && now - lastScan.at < config.github.scanIntervalSeconds * 1000) {
    return { scannedRepos: 0, enqueued: 0, errors: [] };
  }

  let enqueued = 0;
  let scannedRepos = 0;
  const errors: string[] = [];
  const cap = config.github.maxNewTasksPerScan;

  for (const repoCfg of config.github.repos) {
    if (enqueued >= cap) break;
    scannedRepos++;

    const localAvailable = Boolean(repoCfg.localPath && existsSync(repoCfg.localPath));
    const prRes = await gh.listOpenPrs(repoCfg.repo);
    if (!prRes.ok) {
      errors.push(`${repoCfg.repo} PRs: ${prRes.error}`);
    } else {
      for (const pr of prRes.items) {
        if (enqueued >= cap) break;
        const failingChecks = summarizeFailingChecks(pr);
        const statuses = await gh.listCommitStatuses(repoCfg.repo, pr.headRefOid);
        for (const st of statuses) {
          if (st.state === "failure" || st.state === "error") {
            failingChecks.push(`${st.context}=${st.state}`);
          }
        }
        const uniqueFail = [...new Set(failingChecks)];
        const hasConflict = pr.mergeable === "CONFLICTING";

        if (uniqueFail.length > 0 || hasConflict) {
          const reason = [
            uniqueFail.length > 0 ? `failing checks: ${uniqueFail.join(", ")}` : "",
            hasConflict ? "merge conflict vs base" : "",
          ]
            .filter(Boolean)
            .join("; ");

          const res = store.enqueueWorkItem(
            {
              dedupeKey: `gh:pr_fix:${repoCfg.repo}#${pr.number}:${pr.headRefOid.slice(0, 12)}`,
              track: "github",
              kind: localAvailable ? "pr_fix" : "pr_inspect",
              source: "github",
              repo: repoCfg.repo,
              targetRef: `pr#${pr.number}`,
              headSha: pr.headRefOid,
              title: `[PR Fix] ${repoCfg.repo} #${pr.number}: ${pr.title.slice(0, 80)}`,
              description: [
                `PR: ${pr.url}`,
                `Branch: ${pr.headRefName} -> ${pr.baseRefName} (head ${pr.headRefOid.slice(0, 10)})`,
                `Trigger: ${reason}`,
                `Local Checkout: ${localAvailable ? repoCfg.localPath : "NONE (remote inspect only)"}`,
                repoCfg.testCommand ? `Configured Test Cmd: ${repoCfg.testCommand}` : "",
                "Policy: Work in isolated git worktree, run checks/tests, record verified fix commit or root cause locally without force-pushing or auto-merging.",
              ]
                .filter(Boolean)
                .join("\n"),
              payload: {
                url: pr.url,
                prNumber: pr.number,
                headRefName: pr.headRefName,
                baseRefName: pr.baseRefName,
                headRefOid: pr.headRefOid,
                failingChecks: uniqueFail,
                hasConflict,
                localPath: localAvailable ? repoCfg.localPath : null,
                testCommand: repoCfg.testCommand,
                preferHide: localAvailable,
              },
              priority: 85,
            },
            now,
          );
          if (res.created) enqueued++;
        } else if (!pr.isDraft) {
          const res = store.enqueueWorkItem(
            {
              dedupeKey: `gh:pr_inspect:${repoCfg.repo}#${pr.number}:${pr.headRefOid.slice(0, 12)}`,
              track: "github",
              kind: "pr_inspect",
              source: "github",
              repo: repoCfg.repo,
              targetRef: `pr#${pr.number}`,
              headSha: pr.headRefOid,
              title: `[PR Inspect] ${repoCfg.repo} #${pr.number}: ${pr.title.slice(0, 80)}`,
              description: [
                `PR: ${pr.url}`,
                `Branch: ${pr.headRefName} -> ${pr.baseRefName} (head ${pr.headRefOid.slice(0, 10)})`,
                `Review Decision: ${pr.reviewDecision || "NONE"}`,
                "Inspect diff and test status in isolated worktree; produce structured review receipt.",
              ].join("\n"),
              payload: {
                url: pr.url,
                prNumber: pr.number,
                headRefName: pr.headRefName,
                baseRefName: pr.baseRefName,
                headRefOid: pr.headRefOid,
                localPath: localAvailable ? repoCfg.localPath : null,
                testCommand: repoCfg.testCommand,
                preferHide: localAvailable,
              },
              priority: 55,
            },
            now,
          );
          if (res.created) enqueued++;
        }
      }
    }

    if (enqueued >= cap) break;

    const runsRes = await gh.listRecentRuns(repoCfg.repo, repoCfg.defaultBranch || "main");
    if (runsRes.ok && runsRes.items.length > 0) {
      const latest = runsRes.items[0];
      if (latest.conclusion === "failure" || latest.conclusion === "timed_out") {
        const res = store.enqueueWorkItem(
          {
            dedupeKey: `gh:ci_main:${repoCfg.repo}:${latest.headSha.slice(0, 12)}:${latest.databaseId}`,
            track: "github",
            kind: localAvailable ? "ci_fix" : "ci_inspect",
            source: "github",
            repo: repoCfg.repo,
            targetRef: `${repoCfg.defaultBranch}#run-${latest.databaseId}`,
            headSha: latest.headSha,
            title: `[CI Failure] ${repoCfg.repo} ${repoCfg.defaultBranch}: ${latest.name}`,
            description: [
              `Workflow run failed: ${latest.url}`,
              `Branch: ${latest.headBranch} @ ${latest.headSha}`,
              repoCfg.testCommand ? `Local verify command: ${repoCfg.testCommand}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            payload: {
              runId: latest.databaseId,
              url: latest.url,
              headSha: latest.headSha,
              localPath: localAvailable ? repoCfg.localPath : null,
              testCommand: repoCfg.testCommand,
              preferHide: localAvailable,
            },
            priority: 90,
          },
          now,
        );
        if (res.created) enqueued++;
      }
    }

    if (enqueued >= cap) break;

    const issuesRes = await gh.listOpenIssues(repoCfg.repo);
    if (!issuesRes.ok) {
      errors.push(`${repoCfg.repo} issues: ${issuesRes.error}`);
    } else {
      for (const issue of issuesRes.items.slice(0, 3)) {
        if (enqueued >= cap) break;
        const labels = issue.labels.map((l) => l.name.toLowerCase());
        const isPriorityBug = labels.some((l) => l.includes("bug") || l.includes("auto") || l.includes("ci"));
        const res = store.enqueueWorkItem(
          {
            dedupeKey: `gh:issue:${repoCfg.repo}#${issue.number}:${issue.updatedAt}`,
            track: "github",
            kind: "issue_triage",
            source: "github",
            repo: repoCfg.repo,
            targetRef: `issue#${issue.number}`,
            title: `[Issue Triage] ${repoCfg.repo} #${issue.number}: ${issue.title.slice(0, 80)}`,
            description: [
              `Issue: ${issue.url}`,
              `Labels: ${labels.join(", ") || "none"}`,
              "Inspect issue, locate relevant files cleanly, and produce triage analysis / reproducible test plan.",
            ].join("\n"),
            payload: {
              url: issue.url,
              issueNumber: issue.number,
              labels,
              localPath: localAvailable ? repoCfg.localPath : null,
              testCommand: repoCfg.testCommand,
            },
            priority: isPriorityBug ? 65 : 40,
          },
          now,
        );
        if (res.created) enqueued++;
      }
    }
  }

  store.setCursor("github:last_scan", { at: now, scannedRepos, enqueued, errors }, now);
  return { scannedRepos, enqueued, errors };
}

export function findRepoConfig(config: AutoloopConfig, repo: string | null): RepoConfig | null {
  if (!repo) return null;
  return config.github.repos.find((r) => r.repo === repo) ?? null;
}
