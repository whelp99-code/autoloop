import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { GhAdapter } from "./adapters/gh.ts";
import type { HcAdapter } from "./adapters/hc.ts";
import type { HerdrBridgeAdapter } from "./adapters/herdr.ts";
import type { HideAdapter } from "./adapters/hide.ts";
import type { SlackReadAdapter } from "./adapters/slack.ts";
import type { SystemdHealthAdapter } from "./adapters/systemd.ts";
import { ensureHubSession } from "./hub.ts";
import { recordBridgeRuntimeGaps, seedInitialGaps, writeImprovementsFile } from "./improvements.ts";
import { appendRawRecord, distillKnowledgeFromItem, maybeSyncKnowledgeToHideMemory } from "./knowledge.ts";
import { writeStatusReport } from "./report.ts";
import type { AutoloopStore } from "./store.ts";
import { runBacklogScan } from "./tracks/backlog.ts";
import { findRepoConfig, runGitHubScan } from "./tracks/github.ts";
import { synthesizeCompletedGoals } from "./tracks/goal.ts";
import { runHealthSweep } from "./tracks/health.ts";
import type { AutoloopConfig, ExecutionBackend, TickSummary, WorkItem, WorkRun } from "./types.ts";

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

export class AutoloopOrchestrator {
  constructor(private readonly deps: OrchestratorDeps) {}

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

      const prNum = typeof item.payload.prNumber === "number" ? item.payload.prNumber : null;
      const baseRef = repoCfg.defaultBranch || "main";
      let targetRev = "HEAD";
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

  private async finalizeRunOutcome(params: {
    run: WorkRun;
    item: WorkItem;
    outcome: "completed" | "blocked" | "failed";
    summary: string;
    excerpt: string;
    exitCode: number;
    evidencePath: string | null;
    now: number;
    hideConnectedAct: boolean;
  }): Promise<{ completed: number; failed: number; blocked: number }> {
    const { run, item, outcome, summary, excerpt, exitCode, evidencePath, now, hideConnectedAct } = params;
    await this.pruneCleanWorktree(item, run.worktreePath, item.branchName);

    if (outcome === "failed" && item.attempts < item.maxAttempts) {
      const retryAt = now + Math.min(300_000, 30_000 * item.attempts);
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
        { summary: `${summary} (retrying)`, evidencePath, nextRetryAt: retryAt },
        now,
      );
      return { completed: 0, failed: 1, blocked: 0 };
    }

    this.deps.store.updateRun(run.runId, {
      status: outcome,
      exitCode,
      endedAt: now,
      outputExcerpt: excerpt,
    });
    this.deps.store.finishWorkItem(
      item.id,
      outcome,
      { summary, evidencePath },
      now,
    );

    if (outcome === "completed") {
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
          eventKind: `run.${outcome}`,
          payload: {
            summary,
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
          outcome,
          summary,
          detailsText: excerpt,
          rawFilePath: raw.filePath,
        },
        now,
      );
      await maybeSyncKnowledgeToHideMemory(this.deps.config, this.deps.hide, hideConnectedAct, note);
    }

    return {
      completed: outcome === "completed" ? 1 : 0,
      failed: outcome === "failed" ? 1 : 0,
      blocked: outcome === "blocked" ? 1 : 0,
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

    for (const run of active) {
      const item = this.deps.store.getWorkItem(run.workItemId);
      if (!item) continue;

      if (run.backend === "hide" && run.hideAgentId) {
        const shown = await this.deps.hide.agentShow(run.hideAgentId);
        if (!shown.ok) {
          continue;
        }
        const isTerminal =
          shown.lifecycle === "ended" ||
          shown.lifecycle === "closed" ||
          (shown.activity === "stopped" && now - run.startedAt >= 12_000) ||
          Boolean(shown.waitingCause && now - run.startedAt >= 12_000);
        if (!isTerminal) {
          continue;
        }
        const resolvedId = shown.resolvedId ?? run.hideAgentId;
        const readOut = await this.deps.hide.agentRead(resolvedId, 160);
        const excerpt = readOut.text.slice(-1500);
        if (shown.lifecycle === "running" || shown.lifecycle === "asleep") {
          await this.deps.hide.agentEnd(resolvedId);
        }
        const outcome: "completed" | "blocked" | "failed" = shown.waitingCause ? "blocked" : "completed";
        const summary = shown.waitingCause
          ? `Hide agent waiting (${shown.waitingCause})`
          : `Finished via Hide (${run.workerName})`;
        if (run.receiptPath) {
          writeFileSync(
            run.receiptPath,
            `# Hide Worker Receipt\n- Item: ${item.title}\n- Agent: ${resolvedId}\n- Outcome: ${outcome}\n\n\`\`\`\n${excerpt}\n\`\`\`\n`,
            "utf-8",
          );
        }
        const counts = await this.finalizeRunOutcome({
          run,
          item,
          outcome,
          summary,
          excerpt,
          exitCode: outcome === "completed" ? 0 : 1,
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
            this.deps.store.updateRun(run.runId, { status: out, endedAt: now });
            this.deps.store.finishWorkItem(
              item.id,
              out,
              { summary: parsed.summary ?? "Completed before handle disappeared", evidencePath: fallbackEvidence },
              now,
            );
            reconciled++;
            if (out === "completed") {
              this.moveBacklogFile(item, "doneDir");
              completed++;
            } else if (out === "blocked") {
              this.moveBacklogFile(item, "blockedDir");
              blocked++;
            } else {
              failed++;
            }
          }
          continue;
        }

        const isDoneState =
          term.state === "finished" ||
          ((term.status === "idle" || term.status === "blocked" || term.status === "error") &&
            now - run.startedAt >= 3000);

        if (!isDoneState) {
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

    for (let i = 0; i < availableSlots; i++) {
      const leased = this.deps.store.acquireNextQueuedItem(
        `autoloop-pid-${process.pid}`,
        this.deps.config.leaseSeconds,
        now,
      );
      if (!leased) break;

      const receiptsDir = join(this.deps.config.stateDir, "receipts");
      mkdirSync(receiptsDir, { recursive: true, mode: 0o700 });

      const runId = `run_${crypto.randomUUID().slice(0, 12)}`;
      const receiptJsonPath = join(receiptsDir, `${leased.id}-${runId}.json`);
      const receiptMdPath = join(receiptsDir, `${leased.id}-${runId}.md`);
      const workerName = `al-${leased.id.slice(-8)}`;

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
        const briefFile = join(receiptsDir, `${leased.id}-brief.md`);
        writeFileSync(briefFile, `${leased.title}\n\n${leased.description}\n`, "utf-8");
        const isGitRepo = existsSync(join(hideRepoPath, ".git"));
        const hideBranch = isGitRepo ? `autoloop/${leased.id.slice(-8)}-${runId.slice(-4)}` : undefined;
        const hideWorktree = isGitRepo
          ? join(this.deps.config.stateDir, "worktrees", `${leased.id}-${runId.slice(-4)}`)
          : undefined;
        const spawn = await this.deps.hide.spawnAgent({
          repoPath: hideRepoPath,
          name: workerName,
          intent: `${leased.id}:${runId}`,
          kind: "codex",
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
            workerName,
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
        this.deps.store.upsertGap(
          {
            gapKey: `hide-spawn-fallback-${spawn.reason ?? "declined"}`,
            category: "hide",
            severity: "medium",
            title: `Hide spawn declined (${spawn.reason ?? "unknown"}); fell back to hc`,
            symptom: `hide agent spawn returned ok=false (${spawn.reason ?? "unknown"})`,
            rootCause: "Hide external-tool spawn refusal or unregistered checkout",
            option1Workaround: "Orchestrator fell back automatically to `hc` (`herdr-core`) worker terminal.",
            option2Requirement: "Unified worker spawn API across UI and headless queues.",
          },
          now,
        );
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
          "--receipt-json",
          receiptJsonPath,
          "--receipt-md",
          receiptMdPath,
        ],
        outliveParent: true,
        keep: true,
        env: {
          AUTOLOOP_DB_PATH: this.deps.config.dbPath,
          AUTOLOOP_STATE_DIR: this.deps.config.stateDir,
        },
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

  async tick(options?: { forceGithub?: boolean; now?: number }): Promise<TickSummary> {
    const startedAt = options?.now ?? Date.now();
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

    // 7. Sync IMPROVEMENTS.md & operational status digest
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
