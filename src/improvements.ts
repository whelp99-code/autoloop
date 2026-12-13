import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AutoloopStore, UpsertGapInput } from "./store.ts";
import type { HideBridgeSnapshot } from "./types.ts";

export const SEEDED_OPTION1_GAPS: UpsertGapInput[] = [
  {
    gapKey: "hide-external-access-ui-gate",
    category: "hide",
    severity: "high",
    title: "Hide headless external access requires manual UI approval (`Settings > External tools`)",
    symptom:
      "`hide access list` / `hide agent spawn` / `hide mission` from an external daemon return `access_not_connected` or `access_pending` until a human clicks Approve inside the Hide Web UI.",
    rootCause:
      "Hide models external automation tools as interactive third-party clients requiring browser Settings approval instead of pre-authorized local systemd service tokens.",
    option1Workaround:
      "Bridge runs autonomous 24h workers natively through `hc` (`herdr-core`) without waiting on Hide UI, while using sanctioned `hide access request` + read-only `hide status`/`hide ps` and upgrading automatically to Hide dispatch once approved.",
    option2Requirement:
      "Replace browser-only approval for local daemons with file/systemd capability credentials (`act`/`view` scopes) provisioned cleanly on host setup.",
    status: "mitigated",
  },
  {
    gapKey: "hide-cwd-checkout-registration",
    category: "hide",
    severity: "high",
    title: "Hide CLI rejects non-registered orchestration folders (`checkout_not_registered`)",
    symptom:
      "Running `hide access status` or `hide mission list` inside `/home/jm/autoloop` or `/home/jm/.gajaegun/gajaeway/workspace` fails with `checkout_not_registered`.",
    rootCause:
      "Hide couples every CLI invocation to `process.cwd()` matching `workspace_registrations` in `core-state.json`.",
    option1Workaround:
      "`HideAdapter.pickRegisteredCwd()` anchors Hide CLI invocations to known registered checkouts from `core-state.json` (`second-brain-app`, `jm-omo`, etc.).",
    option2Requirement:
      "Support explicit `--workspace` / `--project` flags and an orchestrator workspace scope decoupled from `cwd`.",
    status: "mitigated",
  },
  {
    gapKey: "hide-trial-home-and-global-hooks-split",
    category: "hooks",
    severity: "high",
    title: "Split Hide state (`~/.hide` vs `hide-trial/home/.hide`) and global `~/.claude`/`~/.codex` hook injection",
    symptom:
      "Default `hide` binary reads `~/.hide` (device-node only) unless `HOME` & `HIDE_STATE_DIR` are set, while `~/.claude/settings.json` & `~/.codex/hooks.json` hardcode `/home/jm/.hide/state` hooks for every CLI spawn.",
    rootCause:
      "Host helper scripts mutate global user agent configs (`~/.claude/settings.json`, `~/.codex/hooks.json`) directly and `hide-trial` isolated itself via custom `HOME`.",
    option1Workaround:
      "`HideAdapter` passes an isolated `toolHomeDir` (`HOME`) distinct from `hided`'s `stateDir` (`HIDE_STATE_DIR`) and strips inherited `HIDE_PANE_ID`, while `hc` templates run headless workers without colliding with Hide pane hooks.",
    option2Requirement:
      "Canonical XDG state location + per-worker hook/env sandboxing injected per spawned child session rather than mutating global user configs.",
    status: "mitigated",
  },
  {
    gapKey: "dual-pty-runtime-fragmentation",
    category: "bridge",
    severity: "medium",
    title: "Three separate PTY supervisors (`herdr`, `herdr-core`/`hc`, `hide-holder`) coexist",
    symptom:
      "Legacy bots (`dori`, `omonyang`, `dinobot-tui`) live in `herdr`, UI panes run in `hide-holder`, and autonomous headless tasks run in `herdr-core` (`hc`), requiring per-layer health monitoring.",
    rootCause:
      "Trial coexistence between Herdr 0.9.5, Doriterm (`hc` 0.1.22), and Hide 1.2.10.",
    option1Workaround:
      "Track 3 probes all systemd/socket/HTTP endpoints uniformly while respecting `recovery.disabled` sentinels so `autoloop` and `omonyang-recovery` never fight over restarts.",
    option2Requirement:
      "Single unified PTY core (`herdr-core` / Doriterm engine) hosting interactive UI tabs, legacy Slack bots, and headless autonomous workers together.",
    status: "open",
  },
  {
    gapKey: "fragmented-work-ledgers-across-bots",
    category: "workflow",
    severity: "high",
    title: "Work queues fragmented across 5+ stores without unified scheduling or dedupe",
    symptom:
      "`dinobot/ingress.sqlite`, `dori/operations.sqlite`, `omo/inbox.sqlite`, `hide/missions`, `local-ci` logs, and `second-brain` backlogs have no shared task ID, lease, or trigger loop.",
    rootCause:
      "Each bot grew its own SQLite/file ledger while Hide `missions` acted as a UI map rather than a 24h event scheduler.",
    option1Workaround:
      "`autoloop` owns a canonical SQLite ledger (`state/autoloop.sqlite`) ingesting GitHub, folder/Slack backlog signals, and health incidents with idempotent dedupe keys and leases.",
    option2Requirement:
      "Built-in durable work queue & webhook/cron scheduler as a first-class core subsystem of the unified Option-2 app.",
    status: "mitigated",
  },
  {
    gapKey: "hide-idle-exit-and-systemd-supervision",
    category: "hide",
    severity: "medium",
    title: "Hide daemon defaults to 600s idle exit and `Restart=on-failure`",
    symptom:
      "Clean idle exit (`code 0`) stopped `hided.service` permanently under `Restart=on-failure` until changed to `Restart=always`.",
    rootCause:
      "Hide upstream assumes desktop client lifetime rather than a 24h headless server daemon.",
    option1Workaround:
      "`hided.service` patched to `Restart=always` with `HIDE_KEEP_ALIVE=1`, continuously verified by Track 3 HTTP/systemd probes.",
    option2Requirement:
      "Explicit `--daemon` / 24h server mode that never self-terminates on UI client disconnect and exposes `/healthz`.",
    status: "verified",
  },
  {
    gapKey: "hide-contract-cli-non-json-inconsistency",
    category: "hide",
    severity: "low",
    title: "Inconsistent `--json` flag support across Hide subcommands",
    symptom:
      "`hide mission show --json` and `hide ps --all --json` work, whereas `hide mission list --json` and `hide workspace info --json` error with `unknown flag` or `invalid_arguments`.",
    rootCause:
      "Mixed CLI arg parser definitions across Hide command families.",
    option1Workaround:
      "`HideAdapter` uses curated safe subcommands (`status --json`, `access status --json`, `ps --all --json`) plus direct read-only inspection of `missions/index.json` and `core-state.json`.",
    option2Requirement:
      "Consistent OpenRPC / JSON-RPC daemon protocol (like `hc schema` OpenRPC 1.3.2) for every control-plane operation.",
    status: "mitigated",
  },
  {
    gapKey: "hide-access-request-requires-active-ui-client",
    category: "hide",
    severity: "high",
    title: "`hide access request` fails (`hide_unavailable`) when tool `HOME` matches `hided`'s `HOME`",
    symptom:
      "`hide access request --name autoloop-bridge --no-wait --json` returned `hide_unavailable` whenever `HOME=/home/jm/hide-trial/home` matched `HIDE_STATE_DIR`'s parent (`$HOME/.hide/state`), even with `hided` running.",
    rootCause:
      "In Hide `v1.2.10` (`access_cli::state_dir`), when `env.state_dir == default_state_dir(&env.home)`, Hide overrides `HIDE_STATE_DIR` with `/etc/passwd` `account_home()/.hide/state` (`/home/jm/.hide/state`), missing `hide-trial`'s `bootstrap-socket`.",
    option1Workaround:
      "Configured dedicated `toolHomeDir` (`/home/jm/autoloop/state/hide-tool-home`) distinct from `hided`'s `HOME`; `hide access request` & Hide UI approval succeeded (`autoloop-bridge` `c5b6cdef86f0115d` promoted to `Act`).",
    option2Requirement:
      "Never ignore explicit `HIDE_STATE_DIR` when `HOME == hided` home, and support headless capability token registration without UI click.",
    status: "verified",
  },
  {
    gapKey: "hide-external-tool-memory-requires-pane-agent",
    category: "hide",
    severity: "medium",
    title: "`hide memory search/add` rejects authenticated `Act` external tools with `access_needs_agent`",
    symptom:
      "Running `hide memory search` / `hide memory add` as approved external tool `autoloop-bridge` (`level: act`) fails with `access_needs_agent` (`Only an agent in a Hide pane runs this`).",
    rootCause:
      "Hide intentionally restricts Project Memory mutations/reads to pane-bound agents rather than external tool credentials.",
    option1Workaround:
      "`autoloop` persists canonical knowledge in `state/autoloop.sqlite` FTS5 + `knowledge/*.md` and handles `access_needs_agent` non-fatally in `HideAdapter.addMemory()`.",
    option2Requirement:
      "Allow `Act`-scoped control-plane integrations to append and query Project Memory directly via API/CLI without spawning a pane agent solely for memory writes.",
    status: "mitigated",
  },
  {
    gapKey: "ovis-herdr-legacy-bot-pane-coupling",
    category: "bridge",
    severity: "medium",
    title: "Ovis (`herdr-web-ui` / `herdr` 0.9.5) bot guards are hardcoded to legacy `herdr` pane IDs",
    symptom:
      "Dori (`wW:p1`), Omonyang (`wR:p2`), Dinobot (`wG:p1`), Gajaegun (`w2:p1`), and Superdori (`w11:p1`) cannot be moved directly to Doriterm (`hc`) without breaking `bot-runtime-guard` / `omonyang-recovery` / `dori-*` timers.",
    rootCause:
      "Existing bot watchdogs call `herdr pane list` / `herdr pane process-info` by pane ID rather than talking to a unified core daemon.",
    option1Workaround:
      "`HerdrBridgeAdapter` bridges Ovis bot panes read-only into Track 3 health and offers explicit `--confirm` forwarding from Doriterm `autoloop-hub` while keeping legacy bots running safely in `herdr`.",
    option2Requirement:
      "Migrate legacy bot supervisors onto unified `herdr-core` session identities instead of UI pane coordinates.",
    status: "mitigated",
  },
  {
    gapKey: "hide-mission-requires-ui-renderer",
    category: "hide",
    severity: "high",
    title: "Hide `hide mission create` requires active UI renderer (`clients > 0`)",
    symptom:
      "Agents inside a Hide pane receive `mission_projects_loading` / `renderer_unavailable` when calling `hide mission create` while `hide status` shows `clients 0`.",
    rootCause:
      "Hide couples project loading for native `hide mission` commands to an active desktop/browser renderer client.",
    option1Workaround:
      "Conductor brief attempts native `hide mission` first and seamlessly falls back inside the same isolated Hide worktree pane to Direct PR Fix Mode, handing off CI polling and fail-closed merge to `autoloop`.",
    option2Requirement:
      "Decouple mission creation & project loading from UI renderer presence so headless 24h missions run natively at `clients 0`.",
    status: "mitigated",
  },
];

export interface NormalizedHideSpawnReason {
  code: string;
  retryable: boolean;
  summary: string;
}

const RETRYABLE_HIDE_SPAWN_CODES = new Set([
  "agent_trust_failed",
  "agent_name_taken",
  "native_identity_unavailable",
  "hide_unavailable",
  "timeout",
]);

/**
 * Normalize verbose Hide spawn error strings (which may embed worktree paths or timestamps)
 * into a stable canonical gap code so `improvement_gaps` aggregates occurrences cleanly.
 */
export function normalizeHideSpawnReason(rawReason: string | undefined): NormalizedHideSpawnReason {
  const raw = (rawReason ?? "").trim();
  if (!raw) {
    return { code: "declined", retryable: false, summary: "unknown" };
  }
  const knownMatch = raw.match(
    /\b(agent_trust_failed|agent_name_taken|spawn_repo_required|native_identity_unavailable|checkout_not_registered|access_not_connected|hide_unavailable|mission_projects_loading|renderer_unavailable)\b/i,
  );
  if (knownMatch) {
    const code = knownMatch[1].toLowerCase();
    return {
      code,
      retryable: RETRYABLE_HIDE_SPAWN_CODES.has(code),
      summary: raw.replace(/\/[^\s)]+/g, "<path>").slice(0, 140),
    };
  }
  const slug = raw
    .toLowerCase()
    .replace(/\/[^\s)]+/g, "")
    .replace(/[^a-z0-9_.-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  const code = slug || "declined";
  return {
    code,
    retryable: RETRYABLE_HIDE_SPAWN_CODES.has(code),
    summary: raw.replace(/\/[^\s)]+/g, "<path>").slice(0, 140),
  };
}

export function seedInitialGaps(store: AutoloopStore, now = Date.now()): void {
  for (const gap of SEEDED_OPTION1_GAPS) {
    const existing = store.getGapByKey(gap.gapKey);
    if (!existing) {
      store.upsertGap(gap, now);
    }
  }
}

export function recordBridgeRuntimeGaps(
  store: AutoloopStore,
  hideSnapshot: HideBridgeSnapshot,
  hcReachable: boolean,
  now = Date.now(),
): void {
  if (!hideSnapshot.running) {
    store.upsertGap(
      {
        gapKey: "runtime-hided-down",
        category: "hide",
        severity: "high",
        title: "hided daemon unreachable during autoloop tick",
        symptom: `hided stopped or unreachable (${hideSnapshot.accessReason ?? "no response"})`,
        rootCause: "Hide daemon exited or failed health check",
        option1Workaround: "Track 3 attempts bounded systemd recovery; autoloop continues running workers via `hc`.",
        option2Requirement: "Unified supervisor keeps UI and worker plane in a single supervised core daemon.",
        status: "open",
        evidence: { pid: hideSnapshot.pid, port: hideSnapshot.port },
      },
      now,
    );
  }

  if (hideSnapshot.accessState === "not_connected" || hideSnapshot.accessState === "pending" || hideSnapshot.accessState === "connected_view") {
    store.upsertGap(
      {
        gapKey: "hide-external-access-ui-gate",
        category: "hide",
        severity: "high",
        title: "Hide headless external access requires manual UI approval (`Settings > External tools`)",
        symptom: `Current Hide external access state: ${hideSnapshot.accessState} (${hideSnapshot.accessReason ?? "awaiting Settings > External tools Act approval"})`,
        rootCause: "Hide requires interactive operator approval in Settings > External tools before allowing `act` commands from outside panes.",
        option1Workaround: "Workers execute autonomously via `hc` (`herdr-core`); Hide dispatch automatically enables once `accessState === connected_act`.",
        option2Requirement: "Headless CLI/systemd capability token provisioning with zero browser click prerequisite.",
        status: "mitigated",
        evidence: {
          accessState: hideSnapshot.accessState,
          accessReason: hideSnapshot.accessReason,
          registeredCheckouts: hideSnapshot.registeredCheckoutCount,
        },
      },
      now,
    );
  }

  if (!hcReachable) {
    store.upsertGap(
      {
        gapKey: "runtime-hc-core-unreachable",
        category: "hc",
        severity: "high",
        title: "herdr-core (`hc`) socket unreachable during tick",
        symptom: "UNIX socket hello check against `herdr-core` failed",
        rootCause: "`doriface-host` / `herdr-core` exited or socket path missing",
        option1Workaround: "Track 3 restarts `doriface-host.service` within bounded budget and requeues pending leases.",
        option2Requirement: "Consolidated single core binary directly managed by systemd with readiness notification (`sd_notify`).",
        status: "open",
      },
      now,
    );
  }
}

export function renderImprovementsMarkdown(store: AutoloopStore): string {
  const gaps = store.listGaps();
  const lines: string[] = [
    "# Option 1 → Option 2 보완사항 & 갭 추적 리스트 (`IMPROVEMENTS.md`)",
    "",
    "이 문서는 **1번 방식(Hide + Doriterm/`hc` 병렬 브릿지)**을 24시간 실제로 운영하면서 발견·누적되는 불편점, 구조적 한계, 우회 방식, 그리고 **2번 방식(두 앱 통합 신규 앱)** 개발 시 반드시 해결해야 할 요구사항을 자동 동기화합니다.",
    "",
    `- 마지막 동기화(KST): \`${new Date().toLocaleString("sv-SE", { timeZone: "Asia/Seoul" })} KST\``,
    `- 총 등록 항목: **${gaps.length}건** (SQLite \`improvement_gaps\` 테이블과 자동 동기화)`,
    "",
    "| ID | 상태 | 심각도 | 분류 | 제목 | 발생 횟수 |",
    "| --- | --- | --- | --- | --- | ---: |",
  ];

  for (const g of gaps) {
    lines.push(
      `| \`${g.id}\` | \`${g.status}\` | \`${g.severity}\` | \`${g.category}\` | ${g.title} | ${g.occurrences} |`,
    );
  }

  lines.push("", "---", "");

  for (const g of gaps) {
    lines.push(`## ${g.id}: ${g.title}`);
    lines.push(
      `- **Key**: \`${g.gapKey}\` · **Category**: \`${g.category}\` · **Severity**: \`${g.severity}\` · **Status**: \`${g.status}\` · **Occurrences**: ${g.occurrences}`,
    );
    lines.push(`- **Observed Symptom**: ${g.symptom}`);
    lines.push(`- **Root Cause**: ${g.rootCause}`);
    lines.push(`- **Option 1 Workaround (현재 적용)**: ${g.option1Workaround}`);
    lines.push(`- **Option 2 Requirement (신규 통합 앱 필수 반영)**: ${g.option2Requirement}`);
    lines.push("");
  }

  return lines.join("\n");
}

function stripTimestampLine(md: string): string {
  return md.replace(/^- 마지막 동기화\(KST\): `.*`$/m, "- 마지막 동기화(KST): `<ts>`");
}

export function writeImprovementsFile(store: AutoloopStore, workspaceRoot: string): string {
  const path = join(workspaceRoot, "IMPROVEMENTS.md");
  const next = renderImprovementsMarkdown(store);
  if (existsSync(path)) {
    const prev = readFileSync(path, "utf-8");
    if (stripTimestampLine(prev) === stripTimestampLine(next)) {
      return path;
    }
  }
  writeFileSync(path, next, "utf-8");
  return path;
}
