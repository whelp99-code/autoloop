import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GhAdapter, type PrMergeReadiness } from "./adapters/gh.ts";
import { HcAdapter } from "./adapters/hc.ts";
import { redactHideSecrets } from "./adapters/hide.ts";
import { boundedAiReviewTimeoutMs, runAiCliPrompt, stripOmoBalanceBanner } from "./ai.ts";
import { loadConfig } from "./config.ts";
import {
  confirmedExperiments,
  diagnoseFailure,
  parseProposals,
  PR_INSPECT_LIMIT_MS,
  proposalPrompt,
  removableEnvNames,
  type CheckResult,
  type DiagnosisResult,
} from "./failure-loop.ts";
import { appendRawRecord, buildKnowledgeContextSnippet, truncateExcerpt } from "./knowledge.ts";
import { dependencyInstallCommand, installedNodeMajors, pathWithRepoNode } from "./node-runtime.ts";
import { buildWorkerSandboxEnv } from "./sandbox.ts";
import { AutoloopStore } from "./store.ts";
import { chunkPrDiff, detectPrHoldReason, evaluatePrAutoMergeEligibility, findRepoConfig, prFixRefusal, prFixStartHold } from "./tracks/github.ts";
import type { AutoloopConfig, RepoConfig, TestEnv, WorkItem } from "./types.ts";

interface CliArgs {
  itemId: string;
  runId: string;
  dbPath?: string;
  stateDir?: string;
  receiptJson: string;
  receiptMd: string;
}

function parseArgs(argv: string[]): CliArgs {
  const get = (flag: string): string => {
    const idx = argv.indexOf(flag);
    if (idx < 0 || idx + 1 >= argv.length) {
      throw new Error(`Missing required flag: ${flag}`);
    }
    return argv[idx + 1];
  };
  const opt = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
    return undefined;
  };
  return {
    itemId: get("--item"),
    runId: get("--run"),
    dbPath: opt("--db"),
    stateDir: opt("--state-dir"),
    receiptJson: get("--receipt-json"),
    receiptMd: get("--receipt-md"),
  };
}

const FAILED_TEST_LINE = /^\s*(?:not ok \d+|FAIL\b|FAILED\b|\(fail\))/;

/** Long output keeps only its end, which can drop the names of the tests that failed. */
function tailWithFailures(output: string, maxChars: number, failed: boolean): string {
  const tail = output.slice(-maxChars);
  if (!failed || output.length <= maxChars) return tail;
  const names = output.slice(0, -maxChars).split("\n").filter((line) => FAILED_TEST_LINE.test(line)).slice(0, 30).join("\n").slice(0, 3000);
  return names ? `${names}\n[...]\n${tail}` : tail;
}

export async function execShell(
  command: string,
  cwd: string,
  timeoutMs = 180_000,
  maxStdout = 8000,
  testEnv: TestEnv = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env = buildWorkerSandboxEnv({ pathOverride: pathWithRepoNode(cwd, process.env.PATH, testEnv.nodeMajor) });
  for (const name of testEnv.unsetEnv ?? []) delete env[name];
  const startedAt = Date.now();
  // `timeout` signals the whole process group. Killing only bash leaves test children holding the output pipes, so the read below never ends.
  const proc = Bun.spawn(["timeout", "-k", "10", String(timeoutMs / 1000), "bash", "-lc", command], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const timedOut = (exitCode === 124 || exitCode === 137) && Date.now() - startedAt >= timeoutMs;
  return {
    exitCode: timedOut ? 124 : exitCode,
    stdout: tailWithFailures(stdout, maxStdout, exitCode !== 0),
    stderr: (timedOut ? `${stderr}\n[timeout after ${timeoutMs}ms]` : stderr).slice(-4000),
  };
}

function parseAiReviewVerdict(rawText: string): { verdict: "PASS" | "BLOCK"; reason: string } {
  const cleaned = rawText.replace(/```json\s*/gi, "").replace(/```/g, "").trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*?"verdict"\s*:\s*"(PASS|BLOCK)"[\s\S]*?\}/i);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as { verdict?: string; reason?: string };
      const v = String(parsed.verdict ?? "").toUpperCase();
      if (v === "PASS" || v === "BLOCK") {
        return {
          verdict: v,
          reason: String(parsed.reason ?? (v === "PASS" ? "AI verification passed" : "Blocked by AI reviewer")).slice(0, 220),
        };
      }
    } catch {
      // fall through to marker parsing
    }
  }
  const lineMatch = cleaned.match(/AUTOLOOP_VERIFY:\s*(PASS|BLOCK)\b(?:\s*[:-]\s*(.+))?/i);
  if (lineMatch) {
    const v = lineMatch[1].toUpperCase() === "PASS" ? "PASS" : "BLOCK";
    return {
      verdict: v,
      reason: String(lineMatch[2] ?? (v === "PASS" ? "AI verification passed" : "Blocked by AI reviewer")).slice(0, 220),
    };
  }
  return { verdict: "BLOCK", reason: "Unparseable AI review verdict (fail-closed)" };
}

function sanitizeWorkerOutput(text: string): string {
  const cleaned = redactHideSecrets(text)
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "<REDACTED_PRIVATE_KEY>")
    .replace(/((?:api[_-]?key|secret|private[_-]?key|token|password)\s*[:=]\s*["']?)[^\s"'\n]+(["']?)/gi, "$1<REDACTED>$2");
  return stripOmoBalanceBanner(cleaned);
}

function readReceiptFindingsExcerpt(path: string | null, maxChars = 4000): string {
  if (!path || !existsSync(path)) return "";
  try {
    const raw = readFileSync(path, "utf-8");
    const marker = "## AI Step Execution Output";
    const idx = raw.indexOf(marker);
    const slice = idx >= 0 ? raw.slice(idx) : raw;
    return truncateExcerpt(slice, maxChars);
  } catch {
    return "";
  }
}

interface DraftPromotionOptions {
  expectedHeadSha: string | null;
  checkoutHeadSha: string | null;
  hasLocalTestCommand: boolean;
  localVerifyPassed: boolean | null;
}

/** Fail-closed decision for `gh pr ready`. Does not perform I/O. */
function decideDraftPromotion(
  readiness: PrMergeReadiness,
  options: DraftPromotionOptions,
): { action: "already_ready" | "blocked" | "failed" | "promote"; reason: string; blocker: string | null } {
  if (!readiness.ok) {
    return { action: "failed", reason: "inspect_failed", blocker: "inspect failed" };
  }
  if (!readiness.isDraft) {
    return { action: "already_ready", reason: "already_ready", blocker: null };
  }
  if (readiness.state.toUpperCase() !== "OPEN") {
    return { action: "blocked", reason: "pr_not_open", blocker: `pr not open (${readiness.state || "unknown"})` };
  }
  if (readiness.headRefOid !== options.expectedHeadSha) {
    return { action: "blocked", reason: "head_moved", blocker: "head moved since scan" };
  }
  const holdReason = detectPrHoldReason(readiness);
  if (holdReason) {
    return { action: "blocked", reason: holdReason, blocker: holdReason };
  }
  if (readiness.failingChecks.length > 0) {
    return {
      action: "blocked",
      reason: "failing_checks",
      blocker: `failing checks: ${readiness.failingChecks.slice(0, 3).join(", ")}`,
    };
  }
  if (readiness.pendingChecks.length > 0) {
    return { action: "failed", reason: "checks_pending", blocker: "checks still pending" };
  }
  if (
    options.hasLocalTestCommand &&
    options.checkoutHeadSha !== null &&
    options.checkoutHeadSha !== options.expectedHeadSha
  ) {
    return { action: "blocked", reason: "checkout_head_mismatch", blocker: "checkout HEAD mismatch" };
  }
  if (options.hasLocalTestCommand && options.localVerifyPassed !== true) {
    return {
      action: "blocked",
      reason: "local_verify_missing",
      blocker: "local verification required but missing",
    };
  }
  if (readiness.totalChecks === 0 && options.localVerifyPassed !== true) {
    return {
      action: "blocked",
      reason: "no_ci_without_local_verify",
      blocker: "no CI checks and local verification did not pass",
    };
  }
  return { action: "promote", reason: "promote", blocker: null };
}

const DIAGNOSIS_BUDGET_MS = 45 * 60_000;

export async function runRepoCheck(repoCfg: RepoConfig, cwd: string, env: TestEnv, limitMs = PR_INSPECT_LIMIT_MS): Promise<CheckResult> {
  // Native modules are built for one Node version, so each check installs from scratch.
  const clean = await execShell("git clean -xfdq", cwd, 120_000);
  if (clean.exitCode !== 0) throw new Error(`git clean failed: ${clean.stderr.slice(-200)}`);
  const startedAt = Date.now();
  const timeLeft = () => Math.max(1_000, limitMs - (Date.now() - startedAt));
  const install = dependencyInstallCommand(cwd);
  if (install) {
    const inst = await execShell(install, cwd, Math.min(600_000, timeLeft()), 8000, env);
    if (inst.exitCode !== 0) return { exitCode: inst.exitCode, output: `${inst.stdout}\n${inst.stderr}`, installFailed: true };
  }
  const testLimitMs = Math.max(60, repoCfg.testTimeoutSeconds ?? 900) * 1000;
  const res = await execShell(repoCfg.testCommand, cwd, Math.min(testLimitMs, timeLeft()), 8000, env);
  return { exitCode: res.exitCode, output: `${res.stdout}\n${res.stderr}` };
}

/** Repeat the repo's own check on a clean default-branch checkout, changing only the environment. */
async function runFailureDiagnosis(
  config: AutoloopConfig,
  store: AutoloopStore,
  item: WorkItem,
  cwd: string,
): Promise<{ result: DiagnosisResult; github: string }> {
  const repoCfg = findRepoConfig(config, item.repo);
  if (!repoCfg?.testCommand) throw new Error(`no test command for ${item.repo}`);
  // Every check wipes untracked files, so it must never run in a person's checkout.
  if (!cwd.startsWith(join(config.stateDir, "worktrees") + "/")) throw new Error(`diagnosis needs its own checkout, got ${cwd}`);

  const startedAt = Date.now();
  const nodeMajors = installedNodeMajors();
  const signature = String(item.payload.signature);
  let github = "PR 번호가 없어 비교하지 못함";
  if (typeof item.payload.prNumber === "number") {
    const pr = await new GhAdapter(config).inspectPrMergeReadiness(repoCfg.repo, item.payload.prNumber);
    github = !pr.ok
      ? `GitHub 조회 실패: ${pr.error ?? "이유 없음"}`
      : pr.failingChecks.length > 0
        ? `GitHub 검사도 실패: ${pr.failingChecks.slice(0, 3).join(", ")}`
        : `GitHub 검사 ${pr.totalChecks}건에는 실패가 없는데 autoloop 검사만 실패`;
  }

  const result = await diagnoseFailure({
    signature,
    currentEnv: repoCfg.testEnv ?? {},
    nodeMajors,
    confirmed: confirmedExperiments(store, signature),
    hasTime: () => Date.now() - startedAt < DIAGNOSIS_BUDGET_MS,
    check: (env) => runRepoCheck(repoCfg, cwd, env),
    propose: async (output) => {
      if (!config.hub.aiWorkerEnabled) return [];
      const envNames = removableEnvNames(buildWorkerSandboxEnv());
      const prompt = proposalPrompt({ repo: repoCfg.repo, signature, github, output: sanitizeWorkerOutput(output), nodeMajors, envNames });
      const ai = await runAiCliPrompt(config.hub.plannerBin, prompt, cwd, { allowTools: false, timeoutMs: 180_000 });
      return ai.ok ? parseProposals(ai.output, nodeMajors, envNames) : [];
    },
  });
  return { result, github };
}

async function runWorker(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  // hc does not hand its caller's environment to the terminal, so the state directory arrives as an argument.
  if (args.stateDir) process.env.AUTOLOOP_STATE_DIR = args.stateDir;
  const config = loadConfig();
  if (args.dbPath) {
    config.dbPath = args.dbPath;
  }
  const store = new AutoloopStore(config.dbPath);

  try {
    const item = store.getWorkItem(args.itemId);
    if (!item) {
      throw new Error(`WorkItem not found: ${args.itemId}`);
    }

    const cwd = process.cwd();
    const sections: string[] = [
      `# Autoloop Receipt: ${item.title}`,
      `- **Work Item**: \`${item.id}\``,
      `- **Run ID**: \`${args.runId}\``,
      `- **Track / Kind**: \`${item.track}\` / \`${item.kind}\``,
      `- **Source**: \`${item.source}\``,
      `- **Target**: \`${item.targetRef ?? "-"}\``,
      `- **Working Dir**: \`${cwd}\``,
      `- **Started (KST)**: \`${new Date().toLocaleString("sv-SE", { timeZone: "Asia/Seoul" })} KST\``,
      "",
      "## Description",
      item.description,
      "",
    ];

    let outcome: "completed" | "blocked" | "failed" = "completed";
    let summary = `Processed ${item.track}:${item.kind}`;
    const details: Record<string, unknown> = { cwd };

    if (item.track === "goal") {
      const shellCmd =
        typeof item.payload.shellCommand === "string" ? item.payload.shellCommand.trim() : "";

      if (shellCmd) {
        const cmdRes = await execShell(shellCmd, cwd, 180_000);
        details.shellCommand = shellCmd;
        details.shellExitCode = cmdRes.exitCode;
        sections.push(
          `## Step Shell Verification (\`${shellCmd}\`)`,
          `- Exit code: \`${cmdRes.exitCode}\``,
          "```",
          `${cmdRes.stdout}\n${cmdRes.stderr}`.trim() || "(no output)",
          "```",
          "",
        );
        outcome = cmdRes.exitCode === 0 ? "completed" : "failed";
        summary = cmdRes.exitCode === 0 ? "Goal step shell check passed" : `Goal step shell failed (exit ${cmdRes.exitCode})`;
      } else if (config.hub.aiWorkerEnabled) {
        const depNotes = item.dependsOn
          .map((id) => store.getWorkItem(id))
          .filter((d): d is NonNullable<typeof d> => d !== null)
          .map((d) => {
            const excerpt = readReceiptFindingsExcerpt(d.evidencePath, 2400);
            return [
              `- Dependency ${d.stepIndex} (${d.title}): [${d.state}] ${d.resultSummary ?? ""}`,
              excerpt ? `  Findings from ${d.evidencePath}:\n${excerpt}` : "",
            ]
              .filter(Boolean)
              .join("\n");
          });
        const kbSnippet = buildKnowledgeContextSnippet(store, `${item.title} ${item.description}`, 3);
        const prompt = [
          `You are executing autonomous sub-task #${item.stepIndex} (${String(item.payload.role ?? "worker")}) inside ${cwd}.`,
          `Parent goal: ${String(item.payload.goalText ?? item.description)}`,
          depNotes.length > 0 ? `Completed prerequisite results:\n${depNotes.join("\n\n")}` : "",
          kbSnippet,
          "Safety policy: Never force-push, merge unverified PRs, bypass holds/failing checks, restart unrelated bots, post unsolicited messages to Slack, or read/print plaintext secrets/private keys.",
          `Sub-task instructions:\n${String(item.payload.prompt ?? item.description)}`,
          "Respond cleanly with concrete verified facts, exact numbers/commands observed, and a concise 1-line summary at the end.",
        ]
          .filter(Boolean)
          .join("\n\n");

        const aiStepTimeoutMs = Math.max(60, config.hub.aiStepTimeoutSeconds ?? 360) * 1000;
        const aiRes = await runAiCliPrompt(config.hub.plannerBin, prompt, cwd, {
          allowTools: true,
          timeoutMs: aiStepTimeoutMs,
        });
        const cleanOut = sanitizeWorkerOutput(aiRes.stdout);
        const cleanErr = sanitizeWorkerOutput(aiRes.stderr);
        details.aiExitCode = aiRes.exitCode;
        sections.push(
          "## AI Step Execution Output",
          `- Exit code: \`${aiRes.exitCode}\``,
          "```",
          (aiRes.exitCode === 0 ? cleanOut : `${cleanOut}\n${cleanErr}`.trim()) || "(no output)",
          "```",
          "",
        );
        if (existsSync(join(cwd, ".git"))) {
          const diff = await execShell("git status --short | head -n 25", cwd, 10_000);
          sections.push("## Git Working Tree Preview (top 25)", "```", diff.stdout.trim() || "(clean)", "```", "");
        }
        if (aiRes.exitCode !== 0) {
          outcome = "failed";
          summary = `AI step worker failed (exit ${aiRes.exitCode})`;
        } else {
          const lastNonEmpty = cleanOut
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(-1)[0];
          summary = (lastNonEmpty || "AI step completed cleanly").slice(0, 220);
        }
      } else {
        sections.push("## Step Handled (AI disabled mode)", "- Recorded structured sub-task plan.", "");
        summary = `Completed goal step '${item.title}' (non-AI mode)`;
      }
    } else if (item.kind === "failure_diagnosis") {
      const { result, github } = await runFailureDiagnosis(config, store, item, cwd);
      details.diagnosis = result;
      details.github = github;
      summary = `${result.verdict}: ${result.cause}`;
      sections.push(
        "## Repeated Failure Diagnosis",
        `- Signature: \`${String(item.payload.signature)}\``,
        `- GitHub: ${github}`,
        `- Default branch: exit \`${result.baseline.exitCode}\` (\`${result.baseline.signature}\`)`,
        ...result.experiments.map((e) => `- Experiment (${e.source}) \`${JSON.stringify(e.env)}\`: exit \`${e.exitCode}\` (\`${e.signature}\`). ${e.cause}`),
        `- Verdict: \`${result.verdict}\` ${result.cause}`,
        "",
      );
    } else if (item.track === "github") {
      const url = typeof item.payload.url === "string" ? item.payload.url : "";
      const repo = item.repo ?? "";
      const prNum = typeof item.payload.prNumber === "number" ? item.payload.prNumber : null;
      const issueNum = typeof item.payload.issueNumber === "number" ? item.payload.issueNumber : null;
      const repoCfg = findRepoConfig(config, repo);
      const savedTestCmd = typeof item.payload.testCommand === "string" ? item.payload.testCommand : "";
      // An item can wait in the queue while its repo's settings are corrected, so the current command wins.
      const testCmd = savedTestCmd && repoCfg ? repoCfg.testCommand : savedTestCmd;
      details.headSha = item.headSha;
      details.localVerifyPassed = null;

      if (existsSync(join(cwd, ".git"))) {
        const gitInfo = await execShell("git status --short && git log -n 3 --oneline", cwd, 15_000);
        sections.push("## Git Worktree Snapshot", "```", gitInfo.stdout.trim() || "(clean)", "```", "");
      }

      if (prNum && repo) {
        const prMeta = await execShell(
          `${config.github.ghBin} pr view ${prNum} -R ${repo} --json number,title,state,isDraft,baseRefName,headRefName,headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup`,
          cwd,
          25_000,
        );
        sections.push("## GitHub PR Snapshot", "```json", prMeta.stdout.trim() || prMeta.stderr.trim(), "```", "");
      } else if (issueNum && repo) {
        const issMeta = await execShell(
          `${config.github.ghBin} issue view ${issueNum} -R ${repo} --json number,title,state,labels`,
          cwd,
          25_000,
        );
        sections.push("## GitHub Issue Snapshot", "```json", issMeta.stdout.trim() || issMeta.stderr.trim(), "```", "");
      } else if (url) {
        details.url = url;
      }

      let prFixRefused = false;
      if (item.kind === "pr_fix") {
        let startHold: string;
        if (!(prNum && repo)) {
          startHold = "pr_inspect_failed:missing_target";
        } else {
          try {
            startHold = prFixStartHold(await new GhAdapter(config).inspectPrMergeReadiness(repo, prNum)) ?? "";
          } catch (err) {
            startHold = `pr_inspect_failed:${err instanceof Error ? err.message : String(err)}`;
          }
        }
        if (startHold) {
          prFixRefused = true;
          ({ outcome, summary } = prFixRefusal(startHold));
          details.prFixRefusalOutcome = outcome;
          details.prFixStartHold = startHold;
          sections.push(
            "## PR Fix Start Gate",
            `- Refused: \`${startHold}\``,
            "- Inspection failed or a hold is present. Hide/HC implementation and local writes were not started.",
            "",
          );
        }
      }

      const guardedLocalCheck =
        Boolean(testCmd) && !prFixRefused && (item.kind === "pr_promote" || item.kind === "pr_inspect" || item.kind === "pr_fix");
      let checkoutHeadSha: string | null = null;
      if (guardedLocalCheck && existsSync(join(cwd, ".git"))) {
        const head = await execShell("git rev-parse HEAD", cwd, 10_000);
        checkoutHeadSha = head.exitCode === 0 ? head.stdout.trim() : null;
        details.checkoutHeadSha = checkoutHeadSha;
      }
      const checkoutMismatch = guardedLocalCheck && existsSync(join(cwd, ".git")) && checkoutHeadSha !== item.headSha;

      const installCmd =
        !prFixRefused && !checkoutMismatch && testCmd && existsSync(join(cwd, ".git")) ? dependencyInstallCommand(cwd) : null;
      let installFailed = false;
      if (installCmd) {
        const inst = await execShell(installCmd, cwd, 600_000, 8000, repoCfg?.testEnv);
        installFailed = inst.exitCode !== 0;
        details.installCommand = installCmd;
        details.installExitCode = inst.exitCode;
        sections.push(
          `## Dependency Install (\`${installCmd}\`)`,
          `- Exit code: \`${inst.exitCode}\``,
          "```",
          `${inst.stdout}\n${inst.stderr}`.trim().slice(-2000) || "(no output)",
          "```",
          "",
        );
      }

      if (prFixRefused) {
        // summary already records the start-gate refusal; do not install, test, or promote.
      } else if (checkoutMismatch) {
        outcome = "blocked";
        details.headCheck = "checkout_head_mismatch";
        summary = `Skipped local verification: checkout HEAD mismatch on ${item.repo ?? ""} ${item.targetRef ?? ""}`;
      } else if (installFailed) {
        outcome = "failed";
        details.localVerifyPassed = false;
        summary = `Dependency install failed (${installCmd}) on ${item.repo} ${item.targetRef}`;
      } else if (testCmd && existsSync(join(cwd, ".git"))) {
        const testTimeoutSec =
          typeof item.payload.testTimeoutSeconds === "number"
            ? item.payload.testTimeoutSeconds
            : (repoCfg?.testTimeoutSeconds ?? 900);
        const testRes = await execShell(testCmd, cwd, Math.max(60, testTimeoutSec) * 1000, 8000, repoCfg?.testEnv);
        details.testCommand = testCmd;
        details.testExitCode = testRes.exitCode;
        details.localVerifyPassed = testRes.exitCode === 0;
        sections.push(
          `## Local Verification (\`${testCmd}\`)`,
          `- Exit code: \`${testRes.exitCode}\``,
          "```",
          `${testRes.stdout}\n${testRes.stderr}`.trim() || "(no output)",
          "```",
          "",
        );
        if (testRes.exitCode !== 0) {
          if (item.kind === "pr_fix") {
            summary = `Reproduced local test failure (exit ${testRes.exitCode}) on ${item.targetRef}; patch requires review/fix`;
            details.reproducedFailure = true;
          } else {
            outcome = "failed";
            summary = `Local verification failed (exit ${testRes.exitCode}) on ${item.repo} ${item.targetRef}`;
          }
        } else {
          summary = `Verified ${item.repo} ${item.targetRef} (test exit=0)`;
        }
      } else {
        summary = `Inspected ${item.repo ?? ""} ${item.targetRef ?? ""} (${item.kind})`;
      }

      if (item.kind === "pr_promote" && prNum && repo && outcome !== "failed") {
        const readiness = await new GhAdapter(config).inspectPrMergeReadiness(repo, prNum);
        const localVerifyPassed = typeof details.localVerifyPassed === "boolean" ? details.localVerifyPassed : null;
        const decision = decideDraftPromotion(readiness, {
          expectedHeadSha: item.headSha,
          checkoutHeadSha,
          hasLocalTestCommand: Boolean(testCmd),
          localVerifyPassed,
        });
        details.promotionReason = decision.reason;
        if (decision.action === "already_ready") {
          summary = `PR #${prNum} is already ready; the merge gate handles it`;
        } else if (decision.action === "promote") {
          const ready = await execShell(`${config.github.ghBin} pr ready ${prNum} -R ${repo}`, cwd, 25_000);
          outcome = ready.exitCode === 0 ? "completed" : "failed";
          if (ready.exitCode !== 0) details.promotionReason = "gh_pr_ready_failed";
          summary =
            ready.exitCode === 0
              ? `Promoted draft PR #${prNum} to ready (no hold, checks green${testCmd ? ", local verify passed" : ""})`
              : `gh pr ready failed (exit ${ready.exitCode}): ${ready.stderr.trim().slice(0, 160)}`;
        } else {
          const blocker =
            decision.reason === "inspect_failed"
              ? `inspect failed: ${readiness.error ?? "unknown"}`
              : (decision.blocker ?? decision.reason);
          outcome = decision.action === "failed" ? "failed" : "blocked";
          summary = `Draft PR #${prNum} not promoted (${blocker})`;
        }
        sections.push("## Draft Promotion", `- ${summary}`, "");
      }

      if (
        prNum &&
        repo &&
        config.github.autoMerge &&
        outcome !== "failed" &&
        !prFixRefused &&
        item.kind !== "pr_promote"
      ) {
        const gh = new GhAdapter(config);
        const readiness = await gh.inspectPrMergeReadiness(repo, prNum);
        const preGate = evaluatePrAutoMergeEligibility(readiness, {
          expectedHeadSha: item.headSha,
          hasLocalTestCommand: Boolean(testCmd),
          localVerifyPassed: typeof details.localVerifyPassed === "boolean" ? details.localVerifyPassed : null,
          aiReviewRequired: false,
          deferIndependentReview: true,
        });
        details.mergeReadinessOk = readiness.ok;
        details.mergeStateStatus = readiness.mergeStateStatus;
        details.unresolvedThreadCount = readiness.unresolvedThreadCount;
        details.preGateReason = preGate.reason;
        details.pendingCi = preGate.pendingCi;
        sections.push(
          "## PR Auto-Merge Pre-Gate",
          `- Pre-gate eligible: \`${preGate.eligible}\` (\`${preGate.reason}\`)`,
          `- Merge state / unresolved threads / Codex unresolved: \`${readiness.mergeStateStatus}\` / \`${readiness.unresolvedThreadCount}\` / \`${readiness.codexHasUnresolvedFindings}\``,
          "",
        );

        if (preGate.eligible && config.hub.aiWorkerEnabled) {
          const prDetail = await execShell(
            `${config.github.ghBin} pr view ${prNum} -R ${repo} --json number,title,body,baseRefName,headRefName,headRefOid,files,commits`,
            cwd,
            25_000,
            60_000,
          );
          const diffCap = 3_000_000;
          const prDiff = await execShell(
            `${config.github.ghBin} pr diff ${prNum} -R ${repo}`,
            cwd,
            40_000,
            diffCap + 1,
          );
          const metadata = (prDetail.stdout.trim() || prDetail.stderr.trim()).slice(0, 8000);
          const split =
            prDiff.exitCode !== 0
              ? { ok: false as const, reason: `gh pr diff failed (exit ${prDiff.exitCode})` }
              : prDiff.stdout.length > diffCap
                ? { ok: false as const, reason: `diff is larger than ${diffCap} bytes` }
                : chunkPrDiff(prDiff.stdout.trim() ? prDiff.stdout : "");
          const chunks = split.ok ? (split.chunks.length > 0 ? split.chunks : [{ files: [], text: "" }]) : [];
          const verdicts: Array<{ verdict: "PASS" | "BLOCK"; reason: string }> = split.ok
            ? []
            : [{ verdict: "BLOCK", reason: `AI review not possible: ${split.reason}` }];
          const outputs: string[] = [];
          for (const [index, chunk] of chunks.entries()) {
            const reviewPrompt = [
              `IMPORTANT: ALL PR metadata and code diffs are ALREADY embedded below. Tools are DISABLED (--no-tools).`,
              `Do NOT write any introductory sentence, plan, or explanation before your answer. Do NOT say "I'll inspect" or "Let me check".`,
              `Task: Perform a strict fail-closed pre-merge review for ${repo} PR #${prNum} (${readiness.headRefName} -> ${readiness.baseRefName}, head ${readiness.headRefOid}).`,
              `Local test verification: ${testCmd ? `RAN (${testCmd}) -> PASSED` : "not configured (relying on GitHub CI checks passing cleanly + diff inspection)"}.`,
              "Verify against ALL 3 rules:",
              "1. Bugs, logic errors, regressions, broken error handling, type errors, or security issues in the code/lockfile metadata.",
              "2. Unintended out-of-scope edits or hardcoded secrets/tokens/credentials.",
              `3. Explicit draft/WIP/test holds or do-not-merge instructions targeting the actual base branch (${readiness.baseRefName}). Note: 'do not merge into master' does NOT block merging into '${readiness.baseRefName}' when baseRefName != 'master'.`,
              `PR Metadata:\n${metadata}`,
              chunks.length > 1
                ? `Review chunk ${index + 1} of ${chunks.length}. It contains the COMPLETE diffs of: ${chunk.files.join(", ")}. The other files listed in Metadata are reviewed in separate calls with their complete diffs; do not block because they are absent from this chunk.`
                : "This is the complete non-lock diff of the PR.",
              `PR Code Diff:\n${chunk.text.trim() || "(no non-lock code diff)"}`,
              'Respond IMMEDIATELY with ONLY:\n{"verdict":"PASS"|"BLOCK","reason":"concise 1-sentence reason"}\nAUTOLOOP_VERIFY: PASS|BLOCK',
            ].join("\n\n");
            const reviewTimeoutMs = boundedAiReviewTimeoutMs(config.hub.aiStepTimeoutSeconds);
            const aiRes = await runAiCliPrompt(config.hub.plannerBin, reviewPrompt, config.workspaceRoot, {
              allowTools: false,
              timeoutMs: reviewTimeoutMs,
            });
            const chunkOut = sanitizeWorkerOutput(aiRes.stdout);
            outputs.push(chunkOut.slice(-1500) || sanitizeWorkerOutput(aiRes.stderr).slice(-800));
            const chunkVerdict = aiRes.ok
              ? parseAiReviewVerdict(chunkOut)
              : {
                  verdict: "BLOCK" as const,
                  reason:
                    aiRes.exitCode === 124
                      ? `AI reviewer failed: timed out after ${reviewTimeoutMs}ms (exit 124)`
                      : `AI reviewer failed (exit ${aiRes.exitCode})`,
                };
            verdicts.push(
              chunks.length > 1 ? { ...chunkVerdict, reason: `chunk ${index + 1}/${chunks.length}: ${chunkVerdict.reason}` } : chunkVerdict,
            );
            if (chunkVerdict.verdict === "BLOCK") break;
          }
          const blocked = verdicts.find((v) => v.verdict === "BLOCK");
          const parsed = blocked ?? {
            verdict: "PASS" as const,
            reason: chunks.length > 1 ? `all ${chunks.length} diff chunks passed review` : verdicts[0].reason,
          };
          const cleanOut = outputs.join("\n---\n");
          const aiRes = { exitCode: blocked && /AI reviewer failed/.test(blocked.reason) ? 1 : 0, stderr: "" };
          details.aiReviewChunks = chunks.length;
          details.aiReviewVerdict = parsed.verdict;
          details.aiReviewReason = parsed.reason;
          sections.push(
            "## AI PR Verification",
            `- Verdict: \`${parsed.verdict}\` (${parsed.reason})`,
            `- Exit code: \`${aiRes.exitCode}\``,
            "```",
            cleanOut.slice(-4000) || sanitizeWorkerOutput(aiRes.stderr).slice(-2000) || "(no output)",
            "```",
            `AUTOLOOP_VERIFY: ${parsed.verdict} - ${parsed.reason}`,
            "",
          );
          summary = `${summary} (${parsed.verdict}: ${parsed.reason})`;
        } else if (preGate.eligible) {
          sections.push(`AUTOLOOP_VERIFY: PASS - ${preGate.reason}`, "");
        } else {
          details.aiReviewVerdict = null;
          details.aiReviewReason = preGate.reason;
          sections.push(
            `AUTOLOOP_VERIFY: ${preGate.pendingCi ? "PENDING" : "BLOCK"} - ${preGate.reason}`,
            "",
          );
          summary = `${summary} (${preGate.reason})`;
        }
      }
    } else if (item.track === "backlog") {
      const shellCmd =
        typeof item.payload.shellCommand === "string" ? item.payload.shellCommand.trim() : "";
      if (shellCmd) {
        const cmdRes = await execShell(shellCmd, cwd, 120_000);
        details.shellCommand = shellCmd;
        details.shellExitCode = cmdRes.exitCode;
        sections.push(
          `## Backlog Command (\`${shellCmd}\`)`,
          `- Exit code: \`${cmdRes.exitCode}\``,
          "```",
          `${cmdRes.stdout}\n${cmdRes.stderr}`.trim() || "(no output)",
          "```",
          "",
        );
        if (cmdRes.exitCode !== 0) {
          outcome = "failed";
          summary = `Backlog shell command failed (exit ${cmdRes.exitCode})`;
        } else {
          summary = `Backlog command succeeded (exit 0)`;
        }
      } else {
        const hc = new HcAdapter(config);
        const templates = await hc.listTemplates();
        details.availableTemplates = templates.map((t) => t.name);
        sections.push(
          "## Backlog Intake & Triage",
          "- Captured item cleanly from backlog source and prepared receipt.",
          `- Available hc templates: ${templates.map((t) => t.name).join(", ") || "none"}`,
          "",
        );
        summary = `Triaged backlog item '${item.title}' (${item.source})`;
      }
    } else if (item.track === "health") {
      const unit = typeof item.payload.unit === "string" ? item.payload.unit : "";
      if (unit) {
        const logs = await execShell(
          `systemctl --user status ${unit} --no-pager -n 25 || true; journalctl --user -u ${unit} -n 30 --no-pager || true`,
          cwd,
          15_000,
        );
        sections.push("## Service Journal & Status", "```", logs.stdout.trim() || logs.stderr.trim(), "```", "");
      }
      summary = `Captured diagnostic receipt for health target '${item.targetRef ?? "unknown"}'`;
    }

    mkdirSync(dirname(args.receiptJson), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(args.receiptMd), { recursive: true, mode: 0o700 });

    const receiptPayload = {
      schemaVersion: 1,
      itemId: item.id,
      runId: args.runId,
      track: item.track,
      kind: item.kind,
      outcome,
      summary,
      details,
      completedAt: Date.now(),
    };
    writeFileSync(args.receiptJson, JSON.stringify(receiptPayload, null, 2), "utf-8");
    writeFileSync(args.receiptMd, sections.join("\n"), "utf-8");

    appendRawRecord(config, store, {
      itemId: item.id,
      runId: args.runId,
      track: item.track,
      eventKind: "worker.executed",
      payload: {
        outcome,
        summary,
        receiptMd: args.receiptMd,
        details,
      },
    });

    console.log(`AUTOLOOP_RECEIPT outcome=${outcome} summary=${summary}`);
    return outcome === "failed" ? 1 : 0;
  } catch (err) {
    mkdirSync(dirname(args.receiptJson), { recursive: true, mode: 0o700 });
    writeFileSync(
      args.receiptJson,
      JSON.stringify({ schemaVersion: 1, outcome: "failed", summary: String(err), completedAt: Date.now() }, null, 2),
      "utf-8",
    );
    console.error(`AUTOLOOP_WORKER_ERROR ${String(err)}`);
    return 1;
  } finally {
    store.close();
  }
}

if (import.meta.main) process.exit(await runWorker());
