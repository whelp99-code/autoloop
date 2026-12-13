import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import type { AutoloopConfig } from "../types.ts";

export interface HcTerminalRecord {
  address: string;
  name?: string | null;
  cwd?: string;
  state?: string;
  status?: string | null;
  exit_code?: number | null;
  reason?: string | null;
  pid?: number | null;
  first_message?: { sent?: boolean; reason?: string } | null;
  foreground?: { cwd?: string | null } | null;
}

export interface HcRunResult {
  ok: boolean;
  address: string | null;
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface HcReadResult {
  ok: boolean;
  complete: boolean;
  how?: string;
  text: string;
  why?: string;
}

export interface HcTemplateInfo {
  name: string;
  description?: string;
  command?: string;
}

export interface HcExecRunner {
  exec(args: string[], options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }>;
  rpcHello(socketPath: string): Promise<{ ok: boolean; version?: string; error?: string }>;
}

async function defaultExec(
  bin: string,
  args: string[],
  options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([bin, ...args], {
    cwd: options?.cwd,
    env: {
      ...process.env,
      NO_COLOR: "1",
      ...options?.env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  const timeoutMs = options?.timeoutMs ?? 20_000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore kill error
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
    stderr: timedOut ? `${stderr}\n[timeout after ${timeoutMs}ms]`.trim() : stderr,
  };
}

function defaultRpcHello(socketPath: string): Promise<{ ok: boolean; version?: string; error?: string }> {
  return new Promise((resolve) => {
    if (!existsSync(socketPath)) {
      resolve({ ok: false, error: `socket missing: ${socketPath}` });
      return;
    }
    const sock = createConnection(socketPath);
    let buffer = "";
    const timer = setTimeout(() => {
      sock.destroy();
      resolve({ ok: false, error: "rpc hello timeout" });
    }, 2500);

    sock.on("connect", () => {
      sock.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: {} }) + "\n");
    });

    sock.on("data", (chunk) => {
      buffer += chunk.toString("utf-8");
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx >= 0) {
        clearTimeout(timer);
        const line = buffer.slice(0, newlineIdx);
        sock.end();
        try {
          const parsed = JSON.parse(line) as { result?: { version?: string }; error?: { message?: string } };
          if (parsed.result) {
            resolve({ ok: true, version: parsed.result.version });
          } else {
            resolve({ ok: false, error: parsed.error?.message || "unknown rpc error" });
          }
        } catch (err) {
          resolve({ ok: false, error: String(err) });
        }
      }
    });

    sock.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
  });
}

export class HcAdapter {
  private readonly runner: HcExecRunner;

  constructor(
    private readonly config: AutoloopConfig,
    runner?: HcExecRunner,
  ) {
    this.runner = runner ?? {
      exec: (args, opts) => defaultExec(config.agentBackend.hcBin, args, opts),
      rpcHello: defaultRpcHello,
    };
  }

  async ping(options?: { retries?: number; retryDelayMs?: number }): Promise<{ ok: boolean; version?: string; error?: string }> {
    const retries = Math.max(0, options?.retries ?? 1);
    const retryDelayMs = Math.max(0, options?.retryDelayMs ?? 400);
    let last = await this.runner.rpcHello(this.config.agentBackend.hcSocketPath);
    for (let attempt = 0; !last.ok && attempt < retries; attempt++) {
      if (retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
      last = await this.runner.rpcHello(this.config.agentBackend.hcSocketPath);
    }
    return last;
  }

  async listTerminals(all = true): Promise<HcTerminalRecord[]> {
    const args = all ? ["ls", "--all", "--json"] : ["ls", "--json"];
    const res = await this.runner.exec(args);
    if (res.exitCode !== 0) return [];
    try {
      const parsed = JSON.parse(res.stdout) as { terminals?: HcTerminalRecord[] };
      return parsed.terminals ?? [];
    } catch {
      return [];
    }
  }

  async listTemplates(): Promise<HcTemplateInfo[]> {
    const res = await this.runner.exec(["templates", "--json"]);
    if (res.exitCode !== 0) return [];
    try {
      const parsed = JSON.parse(res.stdout) as { templates?: HcTemplateInfo[] };
      return parsed.templates ?? [];
    } catch {
      return [];
    }
  }

  async runBg(options: {
    name: string;
    cwd: string;
    commandOrTemplate: string;
    taskArgs?: string[];
    outliveParent?: boolean;
    keep?: boolean;
    env?: Record<string, string>;
  }): Promise<HcRunResult> {
    const args = ["run", "--bg", "--name", options.name, "--cwd", options.cwd];
    if (options.outliveParent ?? true) args.push("--outlive-parent");
    if (options.keep ?? true) args.push("--keep");
    args.push("--", options.commandOrTemplate);
    if (options.taskArgs && options.taskArgs.length > 0) {
      args.push(...options.taskArgs);
    }

    const res = await this.runner.exec(args, {
      env: {
        TMPDIR: this.config.tmpDir,
        ...options.env,
      },
      timeoutMs: 75_000,
    });

    const match = /\b(t\d+)\s+started\b/.exec(res.stdout);
    return {
      ok: res.exitCode === 0,
      address: match?.[1] ?? options.name,
      stdout: res.stdout.trim(),
      stderr: res.stderr.trim(),
      exitCode: res.exitCode,
    };
  }

  async get(target: string): Promise<HcTerminalRecord | null> {
    const res = await this.runner.exec(["get", target, "--json"]);
    if (res.exitCode !== 0) return null;
    try {
      return JSON.parse(res.stdout) as HcTerminalRecord;
    } catch {
      return null;
    }
  }

  async read(target: string, lines = 120): Promise<HcReadResult> {
    const res = await this.runner.exec(["read", target, "--lines", String(lines), "--json"]);
    if (res.exitCode !== 0) {
      return { ok: false, complete: false, text: res.stderr.trim() || res.stdout.trim() };
    }
    try {
      const parsed = JSON.parse(res.stdout) as {
        complete?: boolean;
        how?: string;
        text?: string;
        why?: string;
      };
      return {
        ok: true,
        complete: Boolean(parsed.complete),
        how: parsed.how,
        text: parsed.text ?? "",
        why: parsed.why,
      };
    } catch {
      return { ok: true, complete: false, text: res.stdout };
    }
  }

  async remove(target: string): Promise<boolean> {
    const res = await this.runner.exec(["rm", target]);
    return res.exitCode === 0;
  }

  async kill(target: string): Promise<boolean> {
    const res = await this.runner.exec(["kill", target]);
    return res.exitCode === 0;
  }

  async send(target: string, text: string): Promise<boolean> {
    const res = await this.runner.exec(["send", target, text], { timeoutMs: 25_000 });
    return res.exitCode === 0;
  }

  async keys(target: string, ...keys: string[]): Promise<boolean> {
    const res = await this.runner.exec(["keys", target, ...keys], { timeoutMs: 10_000 });
    return res.exitCode === 0;
  }
}
