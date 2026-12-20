# Option 1 → Option 2 보완사항 & 갭 추적 리스트 (`IMPROVEMENTS.md`)

이 문서는 **1번 방식(Hide + Doriterm/`hc` 병렬 브릿지)**을 24시간 실제로 운영하면서 발견·누적되는 불편점, 구조적 한계, 우회 방식, 그리고 **2번 방식(두 앱 통합 신규 앱)** 개발 시 반드시 해결해야 할 요구사항을 자동 동기화합니다.

- 마지막 동기화(KST): `2026-12-20 06:42:18 KST`
- 총 등록 항목: **21건** (SQLite `improvement_gaps` 테이블과 자동 동기화)

| ID | 상태 | 심각도 | 분류 | 제목 | 발생 횟수 |
| --- | --- | --- | --- | --- | ---: |
| `GAP-001` | `mitigated` | `high` | `hide` | Hide headless external access requires manual UI approval (`Settings > External tools`) | 803 |
| `GAP-002` | `mitigated` | `high` | `hide` | Hide CLI rejects non-registered orchestration folders (`checkout_not_registered`) | 1 |
| `GAP-003` | `mitigated` | `high` | `hooks` | Split Hide state (`~/.hide` vs `hide-trial/home/.hide`) and global `~/.claude`/`~/.codex` hook injection | 2 |
| `GAP-004` | `open` | `medium` | `bridge` | Three separate PTY supervisors (`herdr`, `herdr-core`/`hc`, `hide-holder`) coexist | 1 |
| `GAP-005` | `mitigated` | `high` | `workflow` | Work queues fragmented across 5+ stores without unified scheduling or dedupe | 1 |
| `GAP-006` | `verified` | `medium` | `hide` | Hide daemon defaults to 600s idle exit and `Restart=on-failure` | 1 |
| `GAP-007` | `mitigated` | `low` | `hide` | Inconsistent `--json` flag support across Hide subcommands | 1 |
| `GAP-008` | `verified` | `high` | `hide` | `hide access request` fails (`hide_unavailable`) when tool `HOME` matches `hided`'s `HOME` | 3 |
| `GAP-009` | `mitigated` | `medium` | `bridge` | Ovis (`herdr-web-ui` / `herdr` 0.9.5) bot guards are hardcoded to legacy `herdr` pane IDs | 1 |
| `GAP-010` | `open` | `high` | `hc` | herdr-core (`hc`) socket unreachable during tick | 74 |
| `GAP-011` | `mitigated` | `medium` | `hide` | `hide memory search/add` rejects authenticated `Act` external tools with `access_needs_agent` | 1 |
| `GAP-012` | `open` | `medium` | `hide` | Hide spawn declined (agent.start failed: agent_name_taken: another pane runs an agent under its name); fell back to hc | 1 |
| `GAP-013` | `open` | `medium` | `hide` | Hide spawn declined (spawn_repo_required); fell back to hc | 2 |
| `GAP-014` | `mitigated` | `high` | `hide` | Hide `hide mission create` requires active UI renderer (`clients > 0`) | 32 |
| `GAP-015` | `open` | `medium` | `hide` | Hide spawn declined (native_identity_unavailable); fell back to hc | 3 |
| `GAP-016` | `open` | `medium` | `hide` | Hide spawn declined (agent_trust_failed: Codex's trust of /home/jm/autoloop/state/worktrees/wl_c7ef08f5-cf1--410 could not be recorded (/home/jm/hide-trial/home/.codex/config.toml could not be written: Codex it did not answer in time: codex app-server did not answer initialize in time and was stopped)); fell back to hc | 1 |
| `GAP-017` | `open` | `high` | `hide` | hided daemon unreachable during autoloop tick | 14 |
| `GAP-018` | `open` | `medium` | `hide` | Hide spawn declined (delivery_timeout_spawn_spawn-563_could_n); fell back to hc | 1 |
| `GAP-019` | `open` | `medium` | `hide` | Hide spawn declined (delivery_timeout); fell back to hc | 1 |
| `GAP-020` | `open` | `medium` | `hide` | Hide spawn declined (exit_143); fell back to hc | 1 |
| `GAP-021` | `open` | `medium` | `hide` | Hide spawn declined (spawn_busy); fell back to hc | 10 |

---

## GAP-001: Hide headless external access requires manual UI approval (`Settings > External tools`)
- **Key**: `hide-external-access-ui-gate` · **Category**: `hide` · **Severity**: `high` · **Status**: `mitigated` · **Occurrences**: 803
- **Observed Symptom**: Current Hide external access state: not_connected (Run hide access request --name <name> first)
- **Root Cause**: Hide requires interactive operator approval in Settings > External tools before allowing `act` commands from outside panes.
- **Option 1 Workaround (현재 적용)**: Workers execute autonomously via `hc` (`herdr-core`); Hide dispatch automatically enables once `accessState === connected_act`.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Headless CLI/systemd capability token provisioning with zero browser click prerequisite.

## GAP-002: Hide CLI rejects non-registered orchestration folders (`checkout_not_registered`)
- **Key**: `hide-cwd-checkout-registration` · **Category**: `hide` · **Severity**: `high` · **Status**: `mitigated` · **Occurrences**: 1
- **Observed Symptom**: Running `hide access status` or `hide mission list` inside `/home/jm/autoloop` or `/home/jm/.gajaegun/gajaeway/workspace` fails with `checkout_not_registered`.
- **Root Cause**: Hide couples every CLI invocation to `process.cwd()` matching `workspace_registrations` in `core-state.json`.
- **Option 1 Workaround (현재 적용)**: `HideAdapter.pickRegisteredCwd()` anchors Hide CLI invocations to known registered checkouts from `core-state.json` (`second-brain-app`, `jm-omo`, etc.).
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Support explicit `--workspace` / `--project` flags and an orchestrator workspace scope decoupled from `cwd`.

## GAP-003: Split Hide state (`~/.hide` vs `hide-trial/home/.hide`) and global `~/.claude`/`~/.codex` hook injection
- **Key**: `hide-trial-home-and-global-hooks-split` · **Category**: `hooks` · **Severity**: `high` · **Status**: `mitigated` · **Occurrences**: 2
- **Observed Symptom**: Default `hide` binary reads `~/.hide` (device-node only) unless `HOME` & `HIDE_STATE_DIR` are set, while `~/.claude/settings.json` & `~/.codex/hooks.json` hardcode `/home/jm/.hide/state` hooks for every CLI spawn.
- **Root Cause**: Host helper scripts mutate global user agent configs (`~/.claude/settings.json`, `~/.codex/hooks.json`) directly and `hide-trial` isolated itself via custom `HOME`.
- **Option 1 Workaround (현재 적용)**: `HideAdapter` passes an isolated `toolHomeDir` (`HOME`) distinct from `hided`'s `stateDir` (`HIDE_STATE_DIR`) and strips inherited `HIDE_PANE_ID`, while `hc` templates run headless workers without colliding with Hide pane hooks.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Canonical XDG state location + per-worker hook/env sandboxing injected per spawned child session rather than mutating global user configs.

## GAP-004: Three separate PTY supervisors (`herdr`, `herdr-core`/`hc`, `hide-holder`) coexist
- **Key**: `dual-pty-runtime-fragmentation` · **Category**: `bridge` · **Severity**: `medium` · **Status**: `open` · **Occurrences**: 1
- **Observed Symptom**: Legacy bots (`dori`, `omonyang`, `dinobot-tui`) live in `herdr`, UI panes run in `hide-holder`, and autonomous headless tasks run in `herdr-core` (`hc`), requiring per-layer health monitoring.
- **Root Cause**: Trial coexistence between Herdr 0.9.5, Doriterm (`hc` 0.1.22), and Hide 1.2.10.
- **Option 1 Workaround (현재 적용)**: Track 3 probes all systemd/socket/HTTP endpoints uniformly while respecting `recovery.disabled` sentinels so `autoloop` and `omonyang-recovery` never fight over restarts.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Single unified PTY core (`herdr-core` / Doriterm engine) hosting interactive UI tabs, legacy Slack bots, and headless autonomous workers together.

## GAP-005: Work queues fragmented across 5+ stores without unified scheduling or dedupe
- **Key**: `fragmented-work-ledgers-across-bots` · **Category**: `workflow` · **Severity**: `high` · **Status**: `mitigated` · **Occurrences**: 1
- **Observed Symptom**: `dinobot/ingress.sqlite`, `dori/operations.sqlite`, `omo/inbox.sqlite`, `hide/missions`, `local-ci` logs, and `second-brain` backlogs have no shared task ID, lease, or trigger loop.
- **Root Cause**: Each bot grew its own SQLite/file ledger while Hide `missions` acted as a UI map rather than a 24h event scheduler.
- **Option 1 Workaround (현재 적용)**: `autoloop` owns a canonical SQLite ledger (`state/autoloop.sqlite`) ingesting GitHub, folder/Slack backlog signals, and health incidents with idempotent dedupe keys and leases.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Built-in durable work queue & webhook/cron scheduler as a first-class core subsystem of the unified Option-2 app.

## GAP-006: Hide daemon defaults to 600s idle exit and `Restart=on-failure`
- **Key**: `hide-idle-exit-and-systemd-supervision` · **Category**: `hide` · **Severity**: `medium` · **Status**: `verified` · **Occurrences**: 1
- **Observed Symptom**: Clean idle exit (`code 0`) stopped `hided.service` permanently under `Restart=on-failure` until changed to `Restart=always`.
- **Root Cause**: Hide upstream assumes desktop client lifetime rather than a 24h headless server daemon.
- **Option 1 Workaround (현재 적용)**: `hided.service` patched to `Restart=always` with `HIDE_KEEP_ALIVE=1`, continuously verified by Track 3 HTTP/systemd probes.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Explicit `--daemon` / 24h server mode that never self-terminates on UI client disconnect and exposes `/healthz`.

## GAP-007: Inconsistent `--json` flag support across Hide subcommands
- **Key**: `hide-contract-cli-non-json-inconsistency` · **Category**: `hide` · **Severity**: `low` · **Status**: `mitigated` · **Occurrences**: 1
- **Observed Symptom**: `hide mission show --json` and `hide ps --all --json` work, whereas `hide mission list --json` and `hide workspace info --json` error with `unknown flag` or `invalid_arguments`.
- **Root Cause**: Mixed CLI arg parser definitions across Hide command families.
- **Option 1 Workaround (현재 적용)**: `HideAdapter` uses curated safe subcommands (`status --json`, `access status --json`, `ps --all --json`) plus direct read-only inspection of `missions/index.json` and `core-state.json`.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Consistent OpenRPC / JSON-RPC daemon protocol (like `hc schema` OpenRPC 1.3.2) for every control-plane operation.

## GAP-008: `hide access request` fails (`hide_unavailable`) when tool `HOME` matches `hided`'s `HOME`
- **Key**: `hide-access-request-requires-active-ui-client` · **Category**: `hide` · **Severity**: `high` · **Status**: `verified` · **Occurrences**: 3
- **Observed Symptom**: `hide access request --name autoloop-bridge --no-wait --json` returned `hide_unavailable` whenever `HOME=/home/jm/hide-trial/home` matched `HIDE_STATE_DIR`'s parent (`$HOME/.hide/state`), even with `hided` running.
- **Root Cause**: In Hide `v1.2.10` (`access_cli::state_dir`), when `env.state_dir == default_state_dir(&env.home)`, Hide overrides `HIDE_STATE_DIR` with `/etc/passwd` `account_home()/.hide/state` (`/home/jm/.hide/state`), missing `hide-trial`'s `bootstrap-socket`.
- **Option 1 Workaround (현재 적용)**: Configured dedicated `toolHomeDir` (`/home/jm/autoloop/state/hide-tool-home`) distinct from `hided`'s `HOME`; `hide access request` & Hide UI approval succeeded (`autoloop-bridge` `c5b6cdef86f0115d` promoted to `Act`).
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Never ignore explicit `HIDE_STATE_DIR` when `HOME == hided` home, and support headless capability token registration without UI click.

## GAP-009: Ovis (`herdr-web-ui` / `herdr` 0.9.5) bot guards are hardcoded to legacy `herdr` pane IDs
- **Key**: `ovis-herdr-legacy-bot-pane-coupling` · **Category**: `bridge` · **Severity**: `medium` · **Status**: `mitigated` · **Occurrences**: 1
- **Observed Symptom**: Dori (`wW:p1`), Omonyang (`wR:p2`), Dinobot (`wG:p1`), Gajaegun (`w2:p1`), and Superdori (`w11:p1`) cannot be moved directly to Doriterm (`hc`) without breaking `bot-runtime-guard` / `omonyang-recovery` / `dori-*` timers.
- **Root Cause**: Existing bot watchdogs call `herdr pane list` / `herdr pane process-info` by pane ID rather than talking to a unified core daemon.
- **Option 1 Workaround (현재 적용)**: `HerdrBridgeAdapter` bridges Ovis bot panes read-only into Track 3 health and offers explicit `--confirm` forwarding from Doriterm `autoloop-hub` while keeping legacy bots running safely in `herdr`.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Migrate legacy bot supervisors onto unified `herdr-core` session identities instead of UI pane coordinates.

## GAP-010: herdr-core (`hc`) socket unreachable during tick
- **Key**: `runtime-hc-core-unreachable` · **Category**: `hc` · **Severity**: `high` · **Status**: `open` · **Occurrences**: 74
- **Observed Symptom**: UNIX socket hello check against `herdr-core` failed
- **Root Cause**: `doriface-host` / `herdr-core` exited or socket path missing
- **Option 1 Workaround (현재 적용)**: Track 3 restarts `doriface-host.service` within bounded budget and requeues pending leases.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Consolidated single core binary directly managed by systemd with readiness notification (`sd_notify`).

## GAP-011: `hide memory search/add` rejects authenticated `Act` external tools with `access_needs_agent`
- **Key**: `hide-external-tool-memory-requires-pane-agent` · **Category**: `hide` · **Severity**: `medium` · **Status**: `mitigated` · **Occurrences**: 1
- **Observed Symptom**: Running `hide memory search` / `hide memory add` as approved external tool `autoloop-bridge` (`level: act`) fails with `access_needs_agent` (`Only an agent in a Hide pane runs this`).
- **Root Cause**: Hide intentionally restricts Project Memory mutations/reads to pane-bound agents rather than external tool credentials.
- **Option 1 Workaround (현재 적용)**: `autoloop` persists canonical knowledge in `state/autoloop.sqlite` FTS5 + `knowledge/*.md` and handles `access_needs_agent` non-fatally in `HideAdapter.addMemory()`.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Allow `Act`-scoped control-plane integrations to append and query Project Memory directly via API/CLI without spawning a pane agent solely for memory writes.

## GAP-012: Hide spawn declined (agent.start failed: agent_name_taken: another pane runs an agent under its name); fell back to hc
- **Key**: `hide-spawn-fallback-agent.start failed: agent_name_taken: another pane runs an agent under its name` · **Category**: `hide` · **Severity**: `medium` · **Status**: `open` · **Occurrences**: 1
- **Observed Symptom**: hide agent spawn returned ok=false (agent.start failed: agent_name_taken: another pane runs an agent under its name)
- **Root Cause**: Hide external-tool spawn refusal or unregistered checkout
- **Option 1 Workaround (현재 적용)**: Orchestrator fell back automatically to `hc` (`herdr-core`) worker terminal.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Unified worker spawn API across UI and headless queues.

## GAP-013: Hide spawn declined (spawn_repo_required); fell back to hc
- **Key**: `hide-spawn-fallback-spawn_repo_required` · **Category**: `hide` · **Severity**: `medium` · **Status**: `open` · **Occurrences**: 2
- **Observed Symptom**: hide agent spawn returned ok=false (spawn_repo_required)
- **Root Cause**: Hide external-tool spawn refusal or unregistered checkout
- **Option 1 Workaround (현재 적용)**: Orchestrator fell back automatically to `hc` (`herdr-core`) worker terminal.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Unified worker spawn API across UI and headless queues.

## GAP-014: Hide `hide mission create` requires active UI renderer (`clients > 0`)
- **Key**: `hide-mission-requires-ui-renderer` · **Category**: `hide` · **Severity**: `high` · **Status**: `mitigated` · **Occurrences**: 32
- **Observed Symptom**: Agent inside Hide pane received `mission_projects_loading` / `renderer_unavailable` while `clients 0`.
- **Root Cause**: Hide desktop/renderer project loader couples `hide mission` commands to an active UI window client.
- **Option 1 Workaround (현재 적용)**: Conductor brief seamlessly switches to Direct Hide-Pane PR Fix Mode when `mission_projects_loading` or `renderer_unavailable` occurs.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Decouple mission creation & project loading from Electron/browser renderer presence so headless 24h missions run at `clients 0`.

## GAP-015: Hide spawn declined (native_identity_unavailable); fell back to hc
- **Key**: `hide-spawn-fallback-native_identity_unavailable` · **Category**: `hide` · **Severity**: `medium` · **Status**: `open` · **Occurrences**: 3
- **Observed Symptom**: hide agent spawn returned ok=false (native_identity_unavailable)
- **Root Cause**: Hide external-tool spawn refusal or transient Codex/worktree trust failure
- **Option 1 Workaround (현재 적용)**: Orchestrator fell back automatically to `hc` (`herdr-core`) worker terminal (or deferred retry for Hide-only issue_implement).
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Unified worker spawn API across UI and headless queues.

## GAP-016: Hide spawn declined (agent_trust_failed: Codex's trust of /home/jm/autoloop/state/worktrees/wl_c7ef08f5-cf1--410 could not be recorded (/home/jm/hide-trial/home/.codex/config.toml could not be written: Codex it did not answer in time: codex app-server did not answer initialize in time and was stopped)); fell back to hc
- **Key**: `hide-spawn-fallback-agent_trust_failed: Codex's trust of /home/jm/autoloop/state/worktrees/wl_c7ef08f5-cf1--410 could not be recorded (/home/jm/hide-trial/home/.codex/config.toml could not be written: Codex it did not answer in time: codex app-server did not answer initialize in time and was stopped)` · **Category**: `hide` · **Severity**: `medium` · **Status**: `open` · **Occurrences**: 1
- **Observed Symptom**: hide agent spawn returned ok=false (agent_trust_failed: Codex's trust of /home/jm/autoloop/state/worktrees/wl_c7ef08f5-cf1--410 could not be recorded (/home/jm/hide-trial/home/.codex/config.toml could not be written: Codex it did not answer in time: codex app-server did not answer initialize in time and was stopped))
- **Root Cause**: Hide external-tool spawn refusal or unregistered checkout
- **Option 1 Workaround (현재 적용)**: Orchestrator fell back automatically to `hc` (`herdr-core`) worker terminal.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Unified worker spawn API across UI and headless queues.

## GAP-017: hided daemon unreachable during autoloop tick
- **Key**: `runtime-hided-down` · **Category**: `hide` · **Severity**: `high` · **Status**: `open` · **Occurrences**: 14
- **Observed Symptom**: hided stopped or unreachable (hided not running)
- **Root Cause**: Hide daemon exited or failed health check
- **Option 1 Workaround (현재 적용)**: Track 3 attempts bounded systemd recovery; autoloop continues running workers via `hc`.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Unified supervisor keeps UI and worker plane in a single supervised core daemon.

## GAP-018: Hide spawn declined (delivery_timeout_spawn_spawn-563_could_n); fell back to hc
- **Key**: `hide-spawn-fallback-delivery_timeout_spawn_spawn-563_could_n` · **Category**: `hide` · **Severity**: `medium` · **Status**: `open` · **Occurrences**: 1
- **Observed Symptom**: hide agent spawn returned ok=false (delivery_timeout: spawn spawn-563 could not name pane h4W:p1: delivery_timeout)
- **Root Cause**: Hide external-tool spawn refusal or transient Codex/worktree trust failure
- **Option 1 Workaround (현재 적용)**: Orchestrator fell back automatically to `hc` (`herdr-core`) worker terminal (or deferred retry for Hide-only issue_implement).
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Unified worker spawn API across UI and headless queues.

## GAP-019: Hide spawn declined (delivery_timeout); fell back to hc
- **Key**: `hide-spawn-fallback-delivery_timeout` · **Category**: `hide` · **Severity**: `medium` · **Status**: `open` · **Occurrences**: 1
- **Observed Symptom**: hide agent spawn returned ok=false (delivery_timeout)
- **Root Cause**: Hide external-tool spawn refusal or transient Codex/worktree trust failure
- **Option 1 Workaround (현재 적용)**: Orchestrator fell back automatically to `hc` (`herdr-core`) worker terminal (or deferred retry for Hide-only issue_implement).
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Unified worker spawn API across UI and headless queues.

## GAP-020: Hide spawn declined (exit_143); fell back to hc
- **Key**: `hide-spawn-fallback-exit_143` · **Category**: `hide` · **Severity**: `medium` · **Status**: `open` · **Occurrences**: 1
- **Observed Symptom**: hide agent spawn returned ok=false (exit_143)
- **Root Cause**: Hide external-tool spawn refusal or transient Codex/worktree trust failure
- **Option 1 Workaround (현재 적용)**: Orchestrator fell back automatically to `hc` (`herdr-core`) worker terminal (or deferred retry for Hide-only issue_implement).
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Unified worker spawn API across UI and headless queues.

## GAP-021: Hide spawn declined (spawn_busy); fell back to hc
- **Key**: `hide-spawn-fallback-spawn_busy` · **Category**: `hide` · **Severity**: `medium` · **Status**: `open` · **Occurrences**: 10
- **Observed Symptom**: hide agent spawn returned ok=false (spawn_busy)
- **Root Cause**: Hide external-tool spawn refusal or transient Codex/worktree trust failure
- **Option 1 Workaround (현재 적용)**: Orchestrator fell back automatically to `hc` (`herdr-core`) worker terminal (or deferred retry for Hide-only issue_implement).
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Unified worker spawn API across UI and headless queues.
