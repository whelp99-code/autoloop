import { basename } from "node:path";

export function isOmoBinary(plannerBin: string): boolean {
  const name = basename(plannerBin).toLowerCase();
  return name === "omo" || name.startsWith("omo.") || name.startsWith("omo-");
}

const CLAUDE_ALLOWED_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Edit",
  "Write",
  "Bash(bun *)",
  "Bash(git *)",
  "Bash(gh *)",
  "Bash(hc *)",
  "Bash(herdr *)",
  "Bash(uv *)",
  "Bash(npm *)",
  "Bash(pytest *)",
  "Bash(systemctl --user status *)",
  "Bash(systemctl --user is-active *)",
  "Bash(ls *)",
  "Bash(cat *)",
].join(",");

export function isOmoBalanceWrapper(plannerBin: string): boolean {
  return plannerBin.includes("/.local/bin/") && isOmoBinary(plannerBin);
}

/**
 * Build CLI arguments for non-interactive goal planning (`allowTools=false`)
 * or autonomous execution (`allowTools=true`) across `omo` and `claude`.
 */
export function buildAiCliArgs(options: {
  plannerBin: string;
  prompt: string;
  allowTools: boolean;
}): string[] {
  if (isOmoBinary(options.plannerBin)) {
    const args: string[] = [];
    if (isOmoBalanceWrapper(options.plannerBin)) {
      args.push("--balance");
    }
    args.push("-p", "--mode", "text", "--no-session");
    if (options.allowTools) {
      args.push("--approve");
    } else {
      args.push("--no-tools");
    }
    args.push("--", options.prompt);
    return args;
  }

  if (options.allowTools) {
    return [
      "-p",
      "--output-format",
      "text",
      "--permission-mode",
      "acceptEdits",
      "--allowedTools",
      CLAUDE_ALLOWED_TOOLS,
      "--",
      options.prompt,
    ];
  }

  return ["-p", "--output-format", "text", "--permission-mode", "acceptEdits", options.prompt];
}

export async function runAiCliPrompt(
  plannerBin: string,
  prompt: string,
  cwd: string,
  options: { allowTools: boolean; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string; ok: boolean; output: string }> {
  const timeoutMs = options.timeoutMs ?? (options.allowTools ? 240_000 : 45_000);
  const args = buildAiCliArgs({ plannerBin, prompt, allowTools: options.allowTools });
  const proc = Bun.spawn([plannerBin, ...args], {
    cwd,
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

  const normExit = timedOut ? 124 : exitCode;
  const trimmedStderr = timedOut ? `${stderr}\n[timeout after ${timeoutMs}ms]`.trim() : stderr.trim();
  let cleanStdout = stdout.trim();
  if (isOmoBalanceWrapper(plannerBin) && cleanStdout.startsWith("⚡ [OMO Balance")) {
    const lines = cleanStdout.split(/\r?\n/);
    let bodyStart = 0;
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t === "" || t.startsWith("⚡ [") || t.startsWith("├─") || t.startsWith("└─")) {
        bodyStart = i + 1;
      } else {
        break;
      }
    }
    cleanStdout = lines.slice(bodyStart).join("\n").trim();
  }
  return {
    exitCode: normExit,
    stdout: cleanStdout.slice(-12000),
    stderr: trimmedStderr.slice(-4000),
    ok: !timedOut && normExit === 0,
    output: (cleanStdout || trimmedStderr).trim(),
  };
}
