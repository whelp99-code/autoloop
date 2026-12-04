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

const DIRECT_OMO_BIN = "/home/jm/.bun/bin/omo";
const DIRECT_OMO_FALLBACK_ARGS = [
  "--model",
  "xai/grok-4.7",
  "--models",
  "xai/grok-4.3,anthropic-subscription/claude-sonnet-5-5,chatgpt-subscription/gpt-6.1-sol",
];

async function spawnAiOnce(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  stripBalanceBanner: boolean,
): Promise<{ exitCode: number; stdout: string; stderr: string; ok: boolean; output: string }> {
  const proc = Bun.spawn([bin, ...args], {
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
  if (stripBalanceBanner && cleanStdout.startsWith("⚡ [OMO Balance")) {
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

export async function runAiCliPrompt(
  plannerBin: string,
  prompt: string,
  cwd: string,
  options: { allowTools: boolean; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string; ok: boolean; output: string }> {
  const timeoutMs = options.timeoutMs ?? (options.allowTools ? 240_000 : 45_000);
  const args = buildAiCliArgs({ plannerBin, prompt, allowTools: options.allowTools });
  const first = await spawnAiOnce(plannerBin, args, cwd, timeoutMs, isOmoBalanceWrapper(plannerBin));
  if (first.ok || !isOmoBalanceWrapper(plannerBin)) {
    return first;
  }

  // Fallback directly to OmO binary if balance router pre-flight probe failed/timed out
  const directArgs = [
    ...DIRECT_OMO_FALLBACK_ARGS,
    ...buildAiCliArgs({ plannerBin: DIRECT_OMO_BIN, prompt, allowTools: options.allowTools }),
  ];
  return spawnAiOnce(DIRECT_OMO_BIN, directArgs, cwd, timeoutMs, false);
}
