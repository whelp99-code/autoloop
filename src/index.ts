import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GhAdapter } from "./adapters/gh.ts";
import { HcAdapter } from "./adapters/hc.ts";
import { HerdrBridgeAdapter } from "./adapters/herdr.ts";
import { HideAdapter } from "./adapters/hide.ts";
import { SlackReadAdapter } from "./adapters/slack.ts";
import { SystemdHealthAdapter } from "./adapters/systemd.ts";
import { loadConfig } from "./config.ts";
import { collectUnifiedRuntimeSnapshot } from "./control-plane.ts";
import { createRollbackFirstDeployPipeline } from "./deploy-pipeline.ts";
import { generateDailyDigest } from "./digest.ts";
import { ensureHubSession, getHubStatus, syncTemplatesToHerdrCore } from "./hub.ts";
import { seedInitialGaps, writeImprovementsFile } from "./improvements.ts";
import { compactKnowledgeNotes, recordInlineHubTurn, writeKnowledgeFiles } from "./knowledge.ts";
import { createHeadlessMission, listHeadlessMissions } from "./mission.ts";
import { AutoloopOrchestrator } from "./orchestrator.ts";
import { applyOwnerDecision, listOwnerDecisions } from "./owner.ts";
import { writeStatusReport } from "./report.ts";
import { getStateDiskSummary, runStateRetention } from "./retention.ts";
import { startAutoloopHttpServer } from "./server.ts";
import { AutoloopStore } from "./store.ts";
import { submitNaturalGoal } from "./tracks/goal.ts";
import { pruneStaleWorktrees } from "./worktree-gc.ts";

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
  const herdr = new HerdrBridgeAdapter(config);
  const health = new SystemdHealthAdapter(hc, undefined, herdr);
  const orchestrator = new AutoloopOrchestrator({
    config,
    store,
    hc,
    hide,
    gh,
    slack,
    health,
    herdr,
  });
  return { config, store, hc, hide, gh, slack, herdr, health, orchestrator };
}

function getFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return undefined;
}

function collectPositional(argv: string[], valuedFlags: string[], boolFlags: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (valuedFlags.includes(a)) {
      i++;
      continue;
    }
    if (boolFlags.includes(a)) {
      continue;
    }
    out.push(a);
  }
  return out;
}

async function cmdDoctor(): Promise<number> {
  const ctx = buildContext();
  try {
    const hcPing = await ctx.hc.ping();
    const templates = await ctx.hc.listTemplates();
    const hub = await getHubStatus(ctx.config, ctx.hc);
    const hideSnap = await ctx.hide.snapshot();
    const ovisSnap = await ctx.herdr.snapshot();
    const healthChecks = [];
    for (const t of ctx.config.health.targets) {
      healthChecks.push(await ctx.health.probeTarget(t, ctx.config.health.disableGlobalSentinel));
    }

    const out = {
      workspaceRoot: ctx.config.workspaceRoot,
      dbPath: ctx.config.dbPath,
      hc: { reachable: hcPing.ok, version: hcPing.version, error: hcPing.error, templates },
      hub,
      hide: hideSnap,
      ovis: {
        workspaceCount: ovisSnap.workspaces.length,
        paneCount: ovisSnap.panes.length,
        botChecks: ovisSnap.botChecks,
      },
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
  const http = startAutoloopHttpServer({
    config: ctx.config,
    store: ctx.store,
    hc: ctx.hc,
    hide: ctx.hide,
    herdr: ctx.herdr,
    orchestrator: ctx.orchestrator,
  });
  const stop = () => {
    running = false;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  console.log(
    `[autoloop-bridge] started daemon pid=${process.pid} interval=${ctx.config.tickIntervalSeconds}s workspace=${ctx.config.workspaceRoot}${http.url ? ` http=${http.url}` : ""}`,
  );

  try {
    while (running) {
      try {
        const summary = await ctx.orchestrator.tick();
        console.log(
          `[tick] hc=${summary.hcReachable} hub=${summary.hubRunning ? "up" : "down"} hide=${summary.hide.running ? summary.hide.accessState : "down"} gh+=${summary.githubEnqueued} backlog+=${summary.backlogEnqueued} disp=${summary.dispatched} comp=${summary.completed} unhealthy=${summary.healthUnhealthy}`,
        );
      } catch (err) {
        console.error(`[tick-error] ${String(err)}`);
      }

      const nextTick = Date.now() + Math.max(5, ctx.config.tickIntervalSeconds) * 1000;
      while (running && Date.now() < nextTick) {
        try {
          const probe = await ctx.orchestrator.checkGitHubChanges();
          if (probe.scannedRepos || probe.errors.length) {
            console.log(`[github-probe] scanned=${probe.scannedRepos} enqueued=${probe.enqueued} errors=${probe.errors.length}`);
          }
        } catch (err) {
          console.error(`[github-probe-error] ${String(err)}`);
        }
        if (running) await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(0, nextTick - Date.now()))));
      }
    }
  } finally {
    http.server?.stop(true);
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

async function cmdSetupDoriterm(argv: string[]): Promise<number> {
  const ctx = buildContext();
  ctx.store.close();
  const syncedTemplates = syncTemplatesToHerdrCore(ctx.config.workspaceRoot);
  const stateDir = "/home/jm/.local/state/doriface-host";
  const runHost = async (args: string[]) => {
    const proc = Bun.spawn(["/home/jm/.local/bin/doriface-host", ...args, "--state-dir", stateDir], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, output: (stdout || stderr).trim() };
  };

  if (argv.includes("--enable-mcp")) {
    await runHost(["mcp", "on"]);
  }
  const [devices, mcp] = await Promise.all([
    runHost(["devices", "list"]),
    runHost(["mcp", "status"]),
  ]);
  console.log(
    JSON.stringify(
      {
        stateDir,
        syncedTemplates,
        devices: devices.output,
        mcp: mcp.output,
        pairCommand: `doriface-host pair --state-dir ${stateDir}`,
        appUrl: "https://app.doriterm.com",
      },
      null,
      2,
    ),
  );
  return 0;
}

async function cmdAsk(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(
      [
        'Usage: ask "<natural language task>" [options]',
        "",
        "Options:",
        "  --repo <owner/repo>  Target GitHub repository",
        "  --cwd <dir>          Explicit working directory",
        "  --title <text>       Custom goal title",
        "  --sync               Drive DAG steps until completion and print JSON report",
        "  --no-ai              Use fallback 3-step DAG instead of AI planner",
        "  -h, --help           Show this help message without enqueueing a goal",
      ].join("\n"),
    );
    return 0;
  }

  const ctx = buildContext();
  try {
    const repo = getFlagValue(argv, "--repo") ?? null;
    const cwd = getFlagValue(argv, "--cwd") ?? null;
    const title = getFlagValue(argv, "--title");
    const syncWait = argv.includes("--sync");
    const noAi = argv.includes("--no-ai");
    const pos = collectPositional(argv, ["--repo", "--cwd", "--title"], ["--sync", "--no-ai"]);
    const goalText = pos.join(" ").trim();
    if (!goalText) {
      console.error('Usage: ask "<natural language task>" [--repo <owner/repo>] [--cwd <dir>] [--sync] [--no-ai]');
      return 1;
    }

    const res = await submitNaturalGoal(ctx.config, ctx.store, goalText, {
      title,
      repo,
      cwd,
      source: "ask_cli",
      skipAiPlanner: noAi,
    });

    if (syncWait) {
      const deadline = Date.now() + 420_000;
      while (Date.now() < deadline) {
        await ctx.orchestrator.driveGoalTick();
        const cur = ctx.store.getWorkItem(res.parent.id);
        if (cur && ["completed", "failed", "blocked", "cancelled"].includes(cur.state)) {
          console.log(JSON.stringify({ parent: cur, steps: ctx.store.listChildren(res.parent.id) }, null, 2));
          return cur.state === "completed" ? 0 : 1;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    }

    console.log(JSON.stringify(res, null, 2));
    return 0;
  } finally {
    ctx.store.close();
  }
}

async function cmdOvis(argv: string[]): Promise<number> {
  const ctx = buildContext();
  try {
    const sub = argv[0] ?? "status";
    if (sub === "status") {
      const snap = await ctx.herdr.snapshot();
      console.log(JSON.stringify(snap, null, 2));
      return 0;
    }
    if (sub === "read") {
      const paneId = argv[1];
      if (!paneId) {
        console.error("Usage: ovis read <paneId> [--lines 40]");
        return 1;
      }
      const lines = Number.parseInt(getFlagValue(argv, "--lines") ?? "40", 10) || 40;
      const out = await ctx.herdr.readPane(paneId, lines);
      console.log(out.text);
      return out.ok ? 0 : 1;
    }
    if (sub === "send") {
      const paneId = argv[1];
      const text = argv[2];
      const confirm = argv.includes("--confirm");
      const dryRun = argv.includes("--dry-run");
      if (!paneId || !text) {
        console.error('Usage: ovis send <paneId> "<text>" --confirm [--dry-run]');
        return 1;
      }
      const res = await ctx.herdr.sendTextSafe(paneId, text, { confirm, dryRun });
      ctx.store.audit("ovis.send", paneId, { confirm, dryRun, ok: res.ok, detail: res.detail });
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    console.error("Usage: ovis status | read <paneId> | send <paneId> <text> --confirm");
    return 1;
  } finally {
    ctx.store.close();
  }
}

async function cmdHub(argv: string[]): Promise<number> {
  const ctx = buildContext();
  try {
    const sub = argv[0] ?? "status";
    if (sub === "status") {
      console.log(JSON.stringify(await getHubStatus(ctx.config, ctx.hc), null, 2));
      return 0;
    }
    if (sub === "ensure") {
      const res = await ensureHubSession(ctx.config, ctx.hc, ctx.store);
      console.log(JSON.stringify(res, null, 2));
      return res.ensured ? 0 : 1;
    }
    if (sub === "read") {
      const lines = Number.parseInt(getFlagValue(argv, "--lines") ?? "60", 10) || 60;
      const res = await ctx.hc.read(ctx.config.hub.sessionName, lines);
      console.log(res.text);
      return res.ok ? 0 : 1;
    }
    if (sub === "send") {
      const text = collectPositional(argv.slice(1), [], []).join(" ");
      if (!text) {
        console.error('Usage: hub send "<message>"');
        return 1;
      }
      const ok = await ctx.hc.send(ctx.config.hub.sessionName, text);
      console.log(JSON.stringify({ ok }));
      return ok ? 0 : 1;
    }
    if (sub === "restart") {
      await ctx.hc.kill(ctx.config.hub.sessionName);
      await ctx.hc.remove(ctx.config.hub.sessionName);
      const res = await ensureHubSession(ctx.config, ctx.hc, ctx.store);
      console.log(JSON.stringify(res, null, 2));
      return res.ensured ? 0 : 1;
    }
    console.error("Usage: hub status | ensure | read | send <text> | restart");
    return 1;
  } finally {
    ctx.store.close();
  }
}

function cmdKnowledge(argv: string[]): number {
  const ctx = buildContext();
  try {
    const sub = argv[0] ?? "list";
    if (sub === "search") {
      const q = argv.slice(1).join(" ").trim();
      console.log(JSON.stringify(ctx.store.searchKnowledge(q, 10), null, 2));
      return 0;
    }
    if (sub === "rebuild") {
      writeKnowledgeFiles(ctx.config, ctx.store);
      console.log(JSON.stringify({ ok: true, count: ctx.store.listKnowledgeNotes(500).length }));
      return 0;
    }
    if (sub === "compact") {
      const res = compactKnowledgeNotes(ctx.config, ctx.store);
      console.log(JSON.stringify({ ok: true, ...res }, null, 2));
      return 0;
    }
    console.log(JSON.stringify(ctx.store.listKnowledgeNotes(50), null, 2));
    return 0;
  } finally {
    ctx.store.close();
  }
}

async function cmdCancel(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h") || !argv[0]) {
    console.log('Usage: cancel <workItemId> [--reason "<text>"]');
    return argv[0] ? 0 : 1;
  }
  const itemId = argv[0];
  const reason = getFlagValue(argv.slice(1), "--reason") ?? "Cancelled by operator/hub CLI";
  const ctx = buildContext();
  try {
    const item = ctx.store.getWorkItem(itemId);
    if (!item) {
      console.error(`WorkItem not found: ${itemId}`);
      return 1;
    }
    const cancelledIds: string[] = [];
    const targets = [item, ...ctx.store.listChildren(item.id)];
    const terminalStates = new Set(["completed", "failed", "blocked", "cancelled"]);
    for (const target of targets) {
      if (!terminalStates.has(target.state)) {
        ctx.store.finishWorkItem(target.id, "cancelled", { summary: reason });
        cancelledIds.push(target.id);
      }
    }
    console.log(JSON.stringify({ ok: true, cancelledIds }, null, 2));
    return 0;
  } finally {
    ctx.store.close();
  }
}

async function cmdLogTurn(argv: string[]): Promise<number> {
  const ctx = buildContext();
  try {
    const title = getFlagValue(argv, "--title")?.trim() ?? "";
    const summary = getFlagValue(argv, "--summary")?.trim() ?? "";
    const repo = getFlagValue(argv, "--repo") ?? null;
    const details = getFlagValue(argv, "--details") ?? "";
    const outcomeRaw = getFlagValue(argv, "--outcome");
    const outcome: "completed" | "failed" | "blocked" =
      outcomeRaw === "failed" || outcomeRaw === "blocked" ? outcomeRaw : "completed";
    if (!title || !summary) {
      console.error('Usage: log-turn --title "<t>" --summary "<s>" [--repo <owner/repo>] [--details "<text>"]');
      return 1;
    }
    const hideSnap = await ctx.hide.snapshot();
    const res = await recordInlineHubTurn(
      ctx.config,
      ctx.store,
      ctx.hide,
      hideSnap.accessState === "connected_act",
      { title, summary, repo, details, outcome },
    );
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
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
    const kind = getFlagValue(argv, "--kind") ?? "backlog_task";
    const priority = Number.parseInt(getFlagValue(argv, "--priority") ?? "75", 10) || 75;

    const safeName = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "task";
    const file = join(ctx.config.backlog.folder.inboxDir, `${Date.now()}-${safeName}.json`);
    mkdirSync(ctx.config.backlog.folder.inboxDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      file,
      JSON.stringify({ title, description: body, kind, repo, cwd, shellCommand: cmd, priority }, null, 2),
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
      const status = getFlagValue(argv, "--status") as "open" | "mitigated" | "verified" | "deferred_to_v2" | null;
      if (!key || !title) {
        console.error("Usage: gap add --key <k> --title <t> [--symptom ...] [--cause ...] [--workaround ...] [--v2 ...] [--status ...]");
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
        status: status ?? undefined,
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

async function cmdRuntime(): Promise<number> {
  const ctx = buildContext();
  try {
    const snap = await collectUnifiedRuntimeSnapshot({
      config: ctx.config,
      store: ctx.store,
      hc: ctx.hc,
      hide: ctx.hide,
      herdr: ctx.herdr,
    });
    console.log(JSON.stringify(snap, null, 2));
    return 0;
  } finally {
    ctx.store.close();
  }
}

async function cmdGc(argv: string[]): Promise<number> {
  const ctx = buildContext();
  try {
    const dryRun = argv.includes("--dry-run");
    const force = argv.includes("--force");
    const withRetention = argv.includes("--with-retention");
    const minAgeHoursRaw = getFlagValue(argv, "--min-age-hours");
    const minAgeMs =
      minAgeHoursRaw !== undefined ? Math.max(0, Number(minAgeHoursRaw) * 3600_000) : force ? 0 : 3600_000;
    const res = await pruneStaleWorktrees(ctx.config, ctx.store, { dryRun, force, minAgeMs });
    const retention = withRetention ? runStateRetention(ctx.config, { dryRun }) : null;
    const disk = (await getStateDiskSummary(ctx.config.stateDir)).slice(0, 8);
    console.log(JSON.stringify({ dryRun, force, ...res, retention, disk }, null, 2));
    return res.errors.length === 0 ? 0 : 1;
  } finally {
    ctx.store.close();
  }
}

async function cmdOwner(argv: string[]): Promise<number> {
  const ctx = buildContext();
  try {
    const sub = argv[0] ?? "list";
    if (sub === "list") {
      console.log(JSON.stringify(listOwnerDecisions(ctx.store), null, 2));
      return 0;
    }
    if (sub === "approve" || sub === "hold") {
      const target = argv[1];
      if (!target) {
        console.error(
          sub === "approve"
            ? 'Usage: owner approve <repo#num> --scope "<approved scope>" [--dry-run]'
            : 'Usage: owner hold <repo#num> [--reason "<reason>"] [--dry-run]',
        );
        return 1;
      }
      const res = await applyOwnerDecision(ctx.config, ctx.store, {
        action: sub,
        target,
        scope: getFlagValue(argv.slice(2), "--scope"),
        reason: getFlagValue(argv.slice(2), "--reason"),
        dryRun: argv.includes("--dry-run"),
      });
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    console.error("Usage: owner list | approve <repo#num> --scope \"...\" [--dry-run] | hold <repo#num> [--reason \"...\"] [--dry-run]");
    return 1;
  } finally {
    ctx.store.close();
  }
}

async function cmdDigest(): Promise<number> {
  const ctx = buildContext();
  try {
    const res = await generateDailyDigest(ctx.config, ctx.store);
    console.log(JSON.stringify(res, null, 2));
    return 0;
  } finally {
    ctx.store.close();
  }
}

async function cmdDeployPlan(argv: string[]): Promise<number> {
  const ctx = buildContext();
  try {
    const service = getFlagValue(argv, "--service") ?? "";
    const repo = getFlagValue(argv, "--repo") ?? null;
    const cwd = getFlagValue(argv, "--cwd") ?? null;
    const approved = argv.includes("--approved");
    const syncWait = argv.includes("--sync");
    if (!service) {
      console.error("Usage: deploy-plan --service <name> [--repo <owner/repo>] [--cwd <dir>] [--approved] [--sync]");
      return 1;
    }
    const created = createRollbackFirstDeployPipeline(ctx.config, ctx.store, {
      service,
      repo,
      cwd,
      approved,
    });
    if (syncWait) {
      const deadline = Date.now() + 300_000;
      while (Date.now() < deadline) {
        await ctx.orchestrator.driveGoalTick();
        const cur = ctx.store.getWorkItem(created.parent.id);
        if (cur && ["completed", "failed", "blocked", "cancelled"].includes(cur.state)) {
          console.log(JSON.stringify({ deployId: created.deployId, parent: cur, stages: ctx.store.listChildren(created.parent.id) }, null, 2));
          return cur.state === "completed" ? 0 : 1;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    console.log(JSON.stringify(created, null, 2));
    return 0;
  } finally {
    ctx.store.close();
  }
}

async function cmdMission(argv: string[]): Promise<number> {
  const ctx = buildContext();
  try {
    const sub = argv[0] ?? "list";
    if (sub === "list") {
      console.log(JSON.stringify(listHeadlessMissions(ctx.store, 30), null, 2));
      return 0;
    }
    if (sub === "create") {
      const rest = argv.slice(1);
      const repo = getFlagValue(rest, "--repo") ?? null;
      const cwd = getFlagValue(rest, "--cwd") ?? null;
      const title = getFlagValue(rest, "--title");
      const destination = getFlagValue(rest, "--destination") ?? null;
      const criteriaRaw = getFlagValue(rest, "--criteria") ?? "";
      const syncWait = rest.includes("--sync");
      const pos = collectPositional(
        rest,
        ["--repo", "--cwd", "--title", "--destination", "--criteria"],
        ["--sync"],
      );
      const goal = pos.join(" ").trim();
      if (!goal) {
        console.error(
          'Usage: mission create "<goal>" [--repo <owner/repo>] [--title <t>] [--destination <branch>] [--criteria "a;b"] [--sync]',
        );
        return 1;
      }
      const created = createHeadlessMission(ctx.config, ctx.store, {
        title: title?.trim() || goal.slice(0, 80),
        goal,
        repo,
        cwd,
        destination,
        acceptanceCriteria: criteriaRaw ? criteriaRaw.split(";").map((s) => s.trim()).filter(Boolean) : [],
      });
      if (syncWait) {
        const deadline = Date.now() + 420_000;
        while (Date.now() < deadline) {
          await ctx.orchestrator.driveGoalTick();
          const cur = ctx.store.getWorkItem(created.parent.id);
          if (cur && ["completed", "failed", "blocked", "cancelled"].includes(cur.state)) {
            console.log(JSON.stringify({ missionId: created.missionId, parent: cur, steps: ctx.store.listChildren(created.parent.id) }, null, 2));
            return cur.state === "completed" ? 0 : 1;
          }
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
      console.log(JSON.stringify(created, null, 2));
      return 0;
    }
    console.error("Usage: mission list | create \"<goal>\" [--repo ...] [--sync]");
    return 1;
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
    case "runtime":
      return cmdRuntime();
    case "gc":
      return cmdGc(rest);
    case "owner":
      return cmdOwner(rest);
    case "digest":
      return cmdDigest();
    case "deploy-plan":
      return cmdDeployPlan(rest);
    case "mission":
      return cmdMission(rest);
    case "setup-hide":
      return cmdSetupHide(rest);
    case "setup-doriterm":
      return cmdSetupDoriterm(rest);
    case "ask":
      return cmdAsk(rest);
    case "cancel":
      return cmdCancel(rest);
    case "ovis":
      return cmdOvis(rest);
    case "hub":
      return cmdHub(rest);
    case "knowledge":
      return cmdKnowledge(rest);
    case "log-turn":
      return cmdLogTurn(rest);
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
          "  serve                        Run 24h orchestrator daemon loop",
          "  tick [--force-github]        Execute one complete reconciliation + scan + dispatch tick",
          "  doctor                       Check hc, hub, Hide, Ovis panes, and health probes",
          "  runtime                      Unified control-plane snapshot across hc, Hide, and Ovis",
          "  mission list|create \"<g>\"    Run native headless 3-stage mission (implement/review/verify) at clients=0",
          "  gc [--dry-run] [--force]     Prune stale autoloop-managed worktrees safely",
          "  owner list|approve|hold      List or apply owner-approved/hold decisions to GitHub items",
          "  digest                       Generate 24h daily operations digest (state/reports/daily-*.md)",
          "  deploy-plan --service <s>    Create Rollback-First 4-stage deploy/verify pipeline",
          "  ask \"<goal>\" [--sync]        Decompose natural-language goal, execute, synthesize report & knowledge",
          "  cancel <id> [--reason <r>]   Cancel a queued/running goal or work item cleanly",
          "  hub status|ensure|read|send  Manage persistent autoloop-hub entry point in Doriterm (hc)",
          "  ovis status|read|send        Bridge to existing Ovis (herdr) workspaces & bots safely",
          "  knowledge list|search|rebuild  Query distilled knowledge cards from RAW runs",
          "  log-turn --title ... --summary ... Record fast inline hub reply to RAW + Knowledge",
          "  setup-hide [--request]       Check Hide connection state / request access",
          "  setup-doriterm [--enable-mcp]  Inspect Doriterm device pairing & MCP state",
          "  status | report              Print & refresh latest status markdown/JSON",
          "  enqueue --title <t> ...      Drop a task file into backlog/inbox/",
          "  gap list|add ...             Inspect or append Option-1->Option-2 gaps",
        ].join("\n"),
      );
      return cmd ? 1 : 0;
  }
}

process.exit(await main());
