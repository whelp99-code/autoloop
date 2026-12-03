import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HcAdapter } from "./adapters/hc.ts";
import { loadConfig } from "./config.ts";
import { AutoloopStore } from "./store.ts";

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
  const proc = Bun.spawn(["bash", "-lc", command], {
    cwd,
    env: {
      ...process.env,
      HOME: "/home/jm",
      NO_COLOR: "1",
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

    if (item.track === "github") {
      const url = typeof item.payload.url === "string" ? item.payload.url : "";
      const repo = item.repo ?? "";
      const prNum = typeof item.payload.prNumber === "number" ? item.payload.prNumber : null;
      const issueNum = typeof item.payload.issueNumber === "number" ? item.payload.issueNumber : null;
      const testCmd = typeof item.payload.testCommand === "string" ? item.payload.testCommand : "";

      if (existsSync(join(cwd, ".git"))) {
        const gitInfo = await execShell("git status --short && git log -n 3 --oneline", cwd, 15_000);
        sections.push("## Git Worktree Snapshot", "```", gitInfo.stdout.trim() || "(clean)", "```", "");
      }

      if (prNum && repo) {
        const prMeta = await execShell(
          `${config.github.ghBin} pr view ${prNum} -R ${repo} --json number,title,state,mergeable,headRefOid,statusCheckRollup`,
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
        sections.push(
          `## Local Verification (\`${testCmd}\`)`,
          `- Exit code: \`${testRes.exitCode}\``,
          "```",
          `${testRes.stdout}\n${testRes.stderr}`.trim() || "(no output)",
          "```",
          "",
        );
        if (testRes.exitCode !== 0 && item.kind === "pr_fix") {
          summary = `Reproduced local test failure (exit ${testRes.exitCode}) on ${item.targetRef}; patch requires review/fix`;
          // Still completes triage & reproduction receipt cleanly unless explicitly marked failed
          details.reproducedFailure = true;
        } else {
          summary = `Verified ${item.repo} ${item.targetRef} (test exit=${testRes.exitCode})`;
        }
      } else {
        summary = `Inspected ${item.repo ?? ""} ${item.targetRef ?? ""} (${item.kind})`;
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
        // Optional hc template verification check cleanly recorded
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
