import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GhAdapter } from "./adapters/gh.ts";
import { HcAdapter } from "./adapters/hc.ts";
import { HideAdapter } from "./adapters/hide.ts";
import { SlackReadAdapter } from "./adapters/slack.ts";
import { SystemdHealthAdapter } from "./adapters/systemd.ts";
import { loadConfig } from "./config.ts";
import { seedInitialGaps, writeImprovementsFile } from "./improvements.ts";
import { AutoloopOrchestrator } from "./orchestrator.ts";
import { writeStatusReport } from "./report.ts";
import { AutoloopStore } from "./store.ts";

function buildContext() {
  const config = loadConfig();
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(config.stateDir, "logs"), { recursive: true, mode: 0o700 });
  const store = new AutoloopStore(config.dbPath);
  seedInitialGaps(store);
  const hc = new HcAdapter(config);
  const hide = new HideAdapter(config);
  const gh = new GhAdapter(config);
  const slack = new SlackReadAdapter(config);
  const health = new SystemdHealthAdapter(hc);
  const orchestrator = new AutoloopOrchestrator({ config, store, hc, hide, gh, slack, health });
  return { config, store, hc, hide, gh, slack, health, orchestrator };
}

function getFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return undefined;
}

async function cmdDoctor(): Promise<number> {
  const ctx = buildContext();
  try {
    const hcPing = await ctx.hc.ping();
    const templates = await ctx.hc.listTemplates();
    const hideSnap = await ctx.hide.snapshot();
    const healthChecks = [];
    for (const t of ctx.config.health.targets) {
      healthChecks.push(await ctx.health.probeTarget(t, ctx.config.health.disableGlobalSentinel));
    }

    const out = {
      workspaceRoot: ctx.config.workspaceRoot,
      dbPath: ctx.config.dbPath,
      hc: { reachable: hcPing.ok, version: hcPing.version, error: hcPing.error, templates },
      hide: hideSnap,
      healthProbes: healthChecks,
    };
    console.log(JSON.stringify(out, null, 2));
    return hcPing.ok ? 0 : 1;
  } finally {
    ctx.store.close();
  }
}

async function cmdTick(argv: string[]): Promise<number> {
  const ctx = buildContext();
  try {
    const forceGithub = argv.includes("--force-github");
    const summary = await ctx.orchestrator.tick({ forceGithub });
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  } finally {
    ctx.store.close();
  }
}

async function cmdServe(): Promise<number> {
  const ctx = buildContext();
  let running = true;
  const stop = () => {
    running = false;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  console.log(
    `[autoloop-bridge] started daemon pid=${process.pid} interval=${ctx.config.tickIntervalSeconds}s workspace=${ctx.config.workspaceRoot}`,
  );

  try {
    while (running) {
      try {
        const summary = await ctx.orchestrator.tick();
        console.log(
          `[tick] hc=${summary.hcReachable} hide=${summary.hide.running ? summary.hide.accessState : "down"} gh+=${summary.githubEnqueued} backlog+=${summary.backlogEnqueued} disp=${summary.dispatched} comp=${summary.completed} unhealthy=${summary.healthUnhealthy}`,
        );
      } catch (err) {
        console.error(`[tick-error] ${String(err)}`);
      }

      const sleepMs = Math.max(5, ctx.config.tickIntervalSeconds) * 1000;
      const stepMs = 1000;
      for (let waited = 0; waited < sleepMs && running; waited += stepMs) {
        await new Promise((r) => setTimeout(r, stepMs));
      }
    }
  } finally {
    ctx.store.close();
  }
  console.log("[autoloop-bridge] stopped cleanly");
  return 0;
}

async function cmdSetupHide(argv: string[]): Promise<number> {
  const ctx = buildContext();
  try {
    const requestFlag = argv.includes("--request");
    const snap = await ctx.hide.snapshot();
    if (requestFlag && snap.running && snap.accessState === "not_connected") {
      const reqRes = await ctx.hide.requestAccess(ctx.config.hide.accessToolName);
      console.log(JSON.stringify({ snapshot: snap, accessRequest: reqRes }, null, 2));
    } else {
      console.log(JSON.stringify({ snapshot: snap }, null, 2));
    }
    writeImprovementsFile(ctx.store, ctx.config.workspaceRoot);
    return 0;
  } finally {
    ctx.store.close();
  }
}

async function cmdStatus(): Promise<number> {
  const ctx = buildContext();
  try {
    const { mdPath } = writeStatusReport(ctx.config, ctx.store);
    console.log(readFileSync(mdPath, "utf-8"));
    return 0;
  } finally {
    ctx.store.close();
  }
}

async function cmdEnqueue(argv: string[]): Promise<number> {
  const ctx = buildContext();
  try {
    const title = getFlagValue(argv, "--title") ?? "Manual autoloop task";
    const body = getFlagValue(argv, "--body") ?? title;
    const repo = getFlagValue(argv, "--repo") ?? null;
    const cmd = getFlagValue(argv, "--command") ?? null;
    const cwd = getFlagValue(argv, "--cwd") ?? null;
    const priority = Number.parseInt(getFlagValue(argv, "--priority") ?? "75", 10) || 75;

    const safeName = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "task";
    const file = join(ctx.config.backlog.folder.inboxDir, `${Date.now()}-${safeName}.json`);
    mkdirSync(ctx.config.backlog.folder.inboxDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      file,
      JSON.stringify({ title, description: body, repo, cwd, shellCommand: cmd, priority }, null, 2),
      "utf-8",
    );
    console.log(JSON.stringify({ ok: true, inboxFile: file }));
    return 0;
  } finally {
    ctx.store.close();
  }
}

function cmdGap(argv: string[]): number {
  const ctx = buildContext();
  try {
    const sub = argv[0] ?? "list";
    if (sub === "add") {
      const key = getFlagValue(argv, "--key");
      const title = getFlagValue(argv, "--title");
      const symptom = getFlagValue(argv, "--symptom") ?? "";
      const rootCause = getFlagValue(argv, "--cause") ?? "";
      const workaround = getFlagValue(argv, "--workaround") ?? "";
      const req = getFlagValue(argv, "--v2") ?? "";
      if (!key || !title) {
        console.error("Usage: gap add --key <k> --title <t> [--symptom ...] [--cause ...] [--workaround ...] [--v2 ...]");
        return 1;
      }
      const gap = ctx.store.upsertGap({
        gapKey: key,
        category: (getFlagValue(argv, "--category") as "bridge" | "hide" | "hc" | "hooks" | "workflow" | "observability") ?? "workflow",
        severity: (getFlagValue(argv, "--severity") as "high" | "medium" | "low") ?? "medium",
        title,
        symptom,
        rootCause,
        option1Workaround: workaround,
        option2Requirement: req,
      });
      writeImprovementsFile(ctx.store, ctx.config.workspaceRoot);
      console.log(JSON.stringify(gap, null, 2));
      return 0;
    }

    const gaps = ctx.store.listGaps();
    writeImprovementsFile(ctx.store, ctx.config.workspaceRoot);
    console.log(JSON.stringify(gaps, null, 2));
    return 0;
  } finally {
    ctx.store.close();
  }
}

async function main(): Promise<number> {
  const [, , cmd, ...rest] = process.argv;
  switch (cmd) {
    case "serve":
      return cmdServe();
    case "tick":
      return cmdTick(rest);
    case "doctor":
      return cmdDoctor();
    case "setup-hide":
      return cmdSetupHide(rest);
    case "status":
    case "report":
      return cmdStatus();
    case "enqueue":
      return cmdEnqueue(rest);
    case "gap":
      return cmdGap(rest);
    default:
      console.log(
        [
          "autoloop-bridge CLI",
          "",
          "Commands:",
          "  serve                   Run 24h orchestrator daemon loop",
          "  tick [--force-github]   Execute one complete reconciliation + scan + dispatch tick",
          "  doctor                  Check hc, Hide, and systemd/HTTP/socket health probes",
          "  setup-hide [--request]  Check Hide connection state (and optionally request external access)",
          "  status | report         Print & refresh latest status markdown/JSON",
          "  enqueue --title <t> ... Drop a task file into backlog/inbox/",
          "  gap list|add ...        Inspect or append Option-1->Option-2 gaps in SQLite & IMPROVEMENTS.md",
        ].join("\n"),
      );
      return cmd ? 1 : 0;
  }
}

process.exit(await main());
