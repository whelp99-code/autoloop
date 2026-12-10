import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GhAdapter } from "./adapters/gh.ts";
import { HcAdapter } from "./adapters/hc.ts";
import { redactHideSecrets } from "./adapters/hide.ts";
import { runAiCliPrompt, stripOmoBalanceBanner } from "./ai.ts";
import { loadConfig } from "./config.ts";
import { appendRawRecord, buildKnowledgeContextSnippet, truncateExcerpt } from "./knowledge.ts";
import { AutoloopStore } from "./store.ts";
import { evaluatePrAutoMergeEligibility } from "./tracks/github.ts";

interface CliArgs {
  itemId: string;
  runId: string;
  dbPath?: string;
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
    receiptJson: get("--receipt-json"),
    receiptMd: get("--receipt-md"),
  };
}

async function execShell(
  command: string,
  cwd: string,
  timeoutMs = 180_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const fastTmpDir =
    existsSync("/dev/shm") && (!process.env.TMPDIR || process.env.TMPDIR.includes(".bot-tmp"))
      ? "/dev/shm"
      : process.env.TMPDIR;
  const proc = Bun.spawn(["bash", "-lc", command], {
    cwd,
    env: {
      ...process.env,
      HOME: "/home/jm",
      NO_COLOR: "1",
      ...(fastTmpDir ? { TMPDIR: fastTmpDir } : {}),
    },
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
    stdout: stdout.slice(-8000),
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

async function runWorker(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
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

        const aiRes = await runAiCliPrompt(config.hub.plannerBin, prompt, cwd, {
          allowTools: true,
          timeoutMs: 240_000,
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
    } else if (item.track === "github") {
      const url = typeof item.payload.url === "string" ? item.payload.url : "";
      const repo = item.repo ?? "";
      const prNum = typeof item.payload.prNumber === "number" ? item.payload.prNumber : null;
      const issueNum = typeof item.payload.issueNumber === "number" ? item.payload.issueNumber : null;
      const testCmd = typeof item.payload.testCommand === "string" ? item.payload.testCommand : "";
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

      if (testCmd && existsSync(join(cwd, ".git"))) {
        const testRes = await execShell(testCmd, cwd, 180_000);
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

      if (prNum && repo && config.github.autoMerge && outcome !== "failed") {
        const gh = new GhAdapter(config);
        const readiness = await gh.inspectPrMergeReadiness(repo, prNum);
        const preGate = evaluatePrAutoMergeEligibility(readiness, {
          expectedHeadSha: item.headSha,
          hasLocalTestCommand: Boolean(testCmd),
          localVerifyPassed: typeof details.localVerifyPassed === "boolean" ? details.localVerifyPassed : null,
          aiReviewRequired: false,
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
          );
          const prDiff = await execShell(
            `${config.github.ghBin} pr diff ${prNum} -R ${repo} --exclude '*lock*' --exclude '*.lock' | head -c 20000`,
            cwd,
            25_000,
          );
          const reviewPrompt = [
            `IMPORTANT: ALL PR metadata and code diffs are ALREADY embedded below. Tools are DISABLED (--no-tools).`,
            `Do NOT write any introductory sentence, plan, or explanation before your answer. Do NOT say "I'll inspect" or "Let me check".`,
            `Task: Perform a strict fail-closed pre-merge review for ${repo} PR #${prNum} (${readiness.headRefName} -> ${readiness.baseRefName}, head ${readiness.headRefOid}).`,
            `Local test verification: ${testCmd ? `RAN (${testCmd}) -> PASSED` : "not configured (relying on GitHub CI checks passing cleanly + diff inspection)"}.`,
            "Verify against ALL 3 rules:",
            "1. Bugs, logic errors, regressions, broken error handling, type errors, or security issues in the code/lockfile metadata.",
            "2. Unintended out-of-scope edits or hardcoded secrets/tokens/credentials.",
            `3. Explicit draft/WIP/test holds or do-not-merge instructions targeting the actual base branch (${readiness.baseRefName}). Note: 'do not merge into master' does NOT block merging into '${readiness.baseRefName}' when baseRefName != 'master'.`,
            `PR Metadata:\n${prDetail.stdout.trim() || prDetail.stderr.trim()}`,
            `PR Code Diff (lockfiles summarized in Metadata; up to 20KB):\n${prDiff.stdout.trim() || "(no non-lock code diff)"}`,
            'Respond IMMEDIATELY with ONLY:\n{"verdict":"PASS"|"BLOCK","reason":"concise 1-sentence reason"}\nAUTOLOOP_VERIFY: PASS|BLOCK',
          ].join("\n\n");

          const aiRes = await runAiCliPrompt(config.hub.plannerBin, reviewPrompt, config.workspaceRoot, {
            allowTools: false,
            timeoutMs: 90_000,
          });
          const cleanOut = sanitizeWorkerOutput(aiRes.stdout);
          const parsed = aiRes.ok
            ? parseAiReviewVerdict(cleanOut)
            : { verdict: "BLOCK" as const, reason: `AI reviewer failed (exit ${aiRes.exitCode})` };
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

process.exit(await runWorker());
