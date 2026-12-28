import { existsSync, readFileSync } from "node:fs";
import type { HcAdapter } from "./adapters/hc.ts";
import type { HerdrBridgeAdapter } from "./adapters/herdr.ts";
import type { HideAdapter } from "./adapters/hide.ts";
import { collectUnifiedRuntimeSnapshot } from "./control-plane.ts";
import { generateDailyDigest } from "./digest.ts";
import { listHeadlessMissions } from "./mission.ts";
import type { AutoloopOrchestrator } from "./orchestrator.ts";
import { listOwnerDecisions } from "./owner.ts";
import { getStateDiskSummary } from "./retention.ts";
import type { AutoloopStore } from "./store.ts";
import type { AutoloopConfig } from "./types.ts";

export interface AutoloopServerContext {
  config: AutoloopConfig;
  store: AutoloopStore;
  hc: HcAdapter;
  hide: HideAdapter;
  herdr: HerdrBridgeAdapter;
  orchestrator: AutoloopOrchestrator;
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Autoloop Bridge — Live Control Plane</title>
<style>
  :root { color-scheme: dark; --bg:#0d1117; --card:#161b22; --border:#30363d; --text:#e6edf3; --muted:#8b949e; --ok:#3fb950; --warn:#d29922; --err:#f85149; --accent:#58a6ff; }
  body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--text); padding:20px; }
  header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; margin-bottom:20px; border-bottom:1px solid var(--border); padding-bottom:14px; }
  h1 { font-size:20px; margin:0; }
  .actions { display:flex; gap:8px; }
  button { background:#21262d; color:var(--text); border:1px solid var(--border); border-radius:6px; padding:6px 12px; cursor:pointer; font-size:13px; }
  button:hover { border-color:var(--accent); }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(320px,1fr)); gap:16px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px; }
  .card h2 { font-size:14px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); margin:0 0 10px 0; }
  .pill { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:600; }
  .ok { background:rgba(63,185,80,.15); color:var(--ok); }
  .warn { background:rgba(210,153,34,.15); color:var(--warn); }
  .err { background:rgba(248,81,73,.15); color:var(--err); }
  table { width:100%; border-collapse:collapse; font-size:12px; }
  td, th { text-align:left; padding:5px 4px; border-bottom:1px solid #21262d; }
  a { color:var(--accent); text-decoration:none; }
  .meta { font-size:12px; color:var(--muted); }
</style>
</head>
<body>
<header>
  <div>
    <h1>Autoloop Bridge — Live Control Plane</h1>
    <div id="stamp" class="meta">Loading...</div>
  </div>
  <div class="actions">
    <button onclick="refresh()">Refresh</button>
    <button onclick="trigger('/api/trigger/github')">Force GitHub Scan</button>
    <button onclick="trigger('/api/trigger/tick')">Run Tick</button>
  </div>
</header>
<div class="grid">
  <div class="card"><h2>Health Targets</h2><div id="health"></div></div>
  <div class="card"><h2>Owner Decisions Pending</h2><div id="owner"></div></div>
  <div class="card"><h2>Active Runs & Queue</h2><div id="runs"></div></div>
  <div class="card"><h2>AI & SLA Metrics</h2><div id="metrics"></div></div>
</div>
<script>
async function trigger(path) {
  const res = await fetch(path, { method: 'POST' });
  const data = await res.json();
  alert(JSON.stringify(data, null, 2).slice(0, 600));
  refresh();
}
async function refresh() {
  const [st, ow, mt] = await Promise.all([
    fetch('/api/status').then(r => r.json()),
    fetch('/api/owner').then(r => r.json()),
    fetch('/api/metrics').then(r => r.json()),
  ]);
  document.getElementById('stamp').textContent = 'Updated: ' + st.generatedAtKst + ' | Active: ' + st.activeRuns.length + '/' + st.maxConcurrentExecutions + ' | Open Gaps: ' + st.openGapCount;
  document.getElementById('health').innerHTML = '<table>' + st.healthTargets.map(h => {
    const cls = h.lastStatus === 'healthy' ? 'ok' : h.lastStatus === 'suppressed' ? 'warn' : 'err';
    return '<tr><td><code>' + h.targetId + '</code></td><td><span class="pill ' + cls + '">' + h.lastStatus + '</span></td><td class="meta">' + (h.lastDetail || '').slice(0, 60) + '</td></tr>';
  }).join('') + '</table>';
  document.getElementById('owner').innerHTML = ow.length === 0 ? '<div class="meta">No pending owner decisions.</div>' : '<table>' + ow.map(o =>
    '<tr><td><a target="_blank" href="' + (o.url || '#') + '">' + (o.repo || '') + ' ' + (o.targetRef || '') + '</a><div class="meta">' + (o.summary || '') + '</div></td></tr>'
  ).join('') + '</table>';
  const qRows = Object.entries(st.queueCounts).sort().map(([k,v]) => '<tr><td><code>' + k + '</code></td><td>' + v + '</td></tr>').join('');
  document.getElementById('runs').innerHTML = '<div class="meta">Active runs: ' + st.activeRuns.length + '</div><table>' + qRows + '</table>';
  document.getElementById('metrics').innerHTML = '<pre style="font-size:11px;white-space:pre-wrap;margin:0">' + JSON.stringify(mt, null, 2) + '</pre>';
}
refresh();
setInterval(refresh, 15000);
</script>
</body>
</html>`;

export function createAutoloopFetchHandler(ctx: AutoloopServerContext): (req: Request) => Promise<Response> {
  const startedAt = Date.now();

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "GET" && path === "/healthz") {
      return Response.json({
        ok: true,
        pid: process.pid,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      });
    }

    if (req.method === "GET" && path === "/") {
      return new Response(DASHBOARD_HTML, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (req.method === "GET" && path === "/api/status") {
      const configuredIds = new Set(ctx.config.health.targets.map((t) => t.id));
      const healthTargets = ctx.store.listHealthTargets().filter((h) => configuredIds.has(h.targetId));
      const now = Date.now();
      return Response.json({
        generatedAt: now,
        generatedAtKst: `${new Date(now).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" })} KST`,
        maxConcurrentExecutions: ctx.config.maxConcurrentExecutions,
        activeRuns: ctx.store.listActiveRuns(),
        queueCounts: ctx.store.countsByTrackAndState(),
        healthTargets,
        recentCompleted: ctx.store.listWorkItems({ state: "completed", limit: 10, orderBy: "recent" }),
        openGapCount: ctx.store.listGaps().filter((g) => g.status === "open").length,
      });
    }

    if (req.method === "GET" && path === "/api/runtime") {
      const snap = await collectUnifiedRuntimeSnapshot({
        config: ctx.config,
        store: ctx.store,
        hc: ctx.hc,
        hide: ctx.hide,
        herdr: ctx.herdr,
      });
      return Response.json(snap);
    }

    if (req.method === "GET" && path === "/api/owner") {
      return Response.json(listOwnerDecisions(ctx.store));
    }

    if (req.method === "GET" && path === "/api/missions") {
      return Response.json(listHeadlessMissions(ctx.store, 30));
    }

    if (req.method === "GET" && path === "/api/digest") {
      const res = await generateDailyDigest(ctx.config, ctx.store);
      const markdown = existsSync(res.reportPath) ? readFileSync(res.reportPath, "utf-8") : "";
      return Response.json({ ...res, markdown });
    }

    if (req.method === "GET" && path === "/api/metrics") {
      const aiCircuit = ctx.store.getCursor("ai:circuit_breaker") ?? { consecutiveFailures: 0, openUntil: 0 };
      const runStats = ctx.store.db
        .query(
          `SELECT backend, status, COUNT(*) as count,
                  ROUND(AVG(CASE WHEN ended_at IS NOT NULL THEN (ended_at - started_at)/1000.0 END), 1) as avgSec
           FROM work_runs GROUP BY backend, status ORDER BY count DESC`,
        )
        .all();
      return Response.json({
        aiCircuit,
        runStats,
        diskTop: (await getStateDiskSummary(ctx.config.stateDir)).slice(0, 6),
      });
    }

    if (req.method === "POST" && (path === "/api/trigger/github" || path === "/api/trigger/tick")) {
      const forceGithub = path === "/api/trigger/github";
      const summary = await ctx.orchestrator.tick({ forceGithub });
      return Response.json({ ok: true, forceGithub, summary });
    }

    return Response.json({ error: "not_found", path }, { status: 404 });
  };
}

export function startAutoloopHttpServer(
  ctx: AutoloopServerContext,
): { server: ReturnType<typeof Bun.serve> | null; url: string | null; error?: string } {
  const enabled = ctx.config.server?.enabled !== false;
  if (!enabled) return { server: null, url: null };
  const hostname = ctx.config.server?.host ?? "127.0.0.1";
  const port = ctx.config.server?.port ?? 4190;
  try {
    const server = Bun.serve({
      hostname,
      port,
      // Sizing the state directory on a busy disk takes longer than the default 10 seconds.
      idleTimeout: 120,
      fetch: createAutoloopFetchHandler(ctx),
    });
    return { server, url: `http://${hostname}:${server.port}` };
  } catch (err) {
    return { server: null, url: null, error: String(err) };
  }
}
