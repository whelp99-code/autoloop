# Option 1 → Option 2 보완사항 & 갭 추적 리스트 (`IMPROVEMENTS.md`)

이 문서는 **1번 방식(Hide + Doriterm/`hc` 병렬 브릿지)**을 24시간 실제로 운영하면서 발견·누적되는 불편점, 구조적 한계, 우회 방식, 그리고 **2번 방식(두 앱 통합 신규 앱)** 개발 시 반드시 해결해야 할 요구사항을 자동 동기화합니다.

- 마지막 동기화(KST): `2026-12-03 23:56:22 KST`
- 총 등록 항목: **9건** (SQLite `improvement_gaps` 테이블과 자동 동기화)

| ID | 상태 | 심각도 | 분류 | 제목 | 발생 횟수 |
| --- | --- | --- | --- | --- | ---: |
| `GAP-001` | `mitigated` | `high` | `hide` | Hide headless external access requires manual UI approval (`Settings > External tools`) | 259 |
| `GAP-002` | `mitigated` | `high` | `hide` | Hide CLI rejects non-registered orchestration folders (`checkout_not_registered`) | 1 |
| `GAP-003` | `mitigated` | `high` | `hooks` | Split Hide state (`~/.hide` vs `hide-trial/home/.hide`) and global `~/.claude`/`~/.codex` hook injection | 1 |
| `GAP-004` | `open` | `medium` | `bridge` | Three separate PTY supervisors (`herdr`, `herdr-core`/`hc`, `hide-holder`) coexist | 1 |
| `GAP-005` | `mitigated` | `high` | `workflow` | Work queues fragmented across 5+ stores without unified scheduling or dedupe | 1 |
| `GAP-006` | `verified` | `medium` | `hide` | Hide daemon defaults to 600s idle exit and `Restart=on-failure` | 1 |
| `GAP-007` | `mitigated` | `low` | `hide` | Inconsistent `--json` flag support across Hide subcommands | 1 |
| `GAP-008` | `open` | `high` | `hide` | `hide access request` fails (`hide_unavailable`) against headless `hided` even with UI `clients 1` | 2 |
| `GAP-009` | `mitigated` | `medium` | `bridge` | Ovis (`herdr-web-ui` / `herdr` 0.9.5) bot guards are hardcoded to legacy `herdr` pane IDs | 1 |

---

## GAP-001: Hide headless external access requires manual UI approval (`Settings > External tools`)
- **Key**: `hide-external-access-ui-gate` · **Category**: `hide` · **Severity**: `high` · **Status**: `mitigated` · **Occurrences**: 259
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
- **Key**: `hide-trial-home-and-global-hooks-split` · **Category**: `hooks` · **Severity**: `high` · **Status**: `mitigated` · **Occurrences**: 1
- **Observed Symptom**: Default `hide` binary reads `~/.hide` (device-node only) unless `HOME=/home/jm/hide-trial/home` & `HIDE_STATE_DIR` are set, while `~/.claude/settings.json` & `~/.codex/hooks.json` hardcode `/home/jm/.hide/state` hooks for every CLI spawn.
- **Root Cause**: Host helper scripts mutate global user agent configs (`~/.claude/settings.json`, `~/.codex/hooks.json`) directly and `hide-trial` isolated itself via custom `HOME`.
- **Option 1 Workaround (현재 적용)**: `HideAdapter` isolates `HOME`/`HIDE_STATE_DIR` strictly to Hide commands, while `hc` templates run headless/autonomous workers without colliding with Hide pane hooks.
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

## GAP-008: `hide access request` fails (`hide_unavailable`) against headless `hided` even with UI `clients 1`
- **Key**: `hide-access-request-requires-active-ui-client` · **Category**: `hide` · **Severity**: `high` · **Status**: `open` · **Occurrences**: 2
- **Observed Symptom**: `hide access request --name autoloop-bridge --no-wait --json` returned `hide_unavailable` in registered checkouts (`second-brain-app`, `total_management`) against headless `hided.service` (port 42561) both at `clients 0` and with Web UI open (`clients 1`) on `Settings > External tools`.
- **Root Cause**: Hide external access handshake requires host desktop IPC / pane context rather than accepting CLI access requests against headless `hided.service` (`hide-trial`), whereas read/query CLI calls (`status`, `device list`, `ps`, `session list`, `memory search`) succeed directly.
- **Option 1 Workaround (현재 적용)**: `autoloop-bridge` operates autonomously on `hc` (`herdr-core`) 24/7 with `HideAdapter` reading `hided` status/state snapshots (`hide memory` usable from registered checkouts where Memory is on) and enables Hide Act dispatch automatically if connected.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Support headless/offline service registration in the core daemon without requiring an open desktop Electron host or browser click.

## GAP-009: Ovis (`herdr-web-ui` / `herdr` 0.9.5) bot guards are hardcoded to legacy `herdr` pane IDs
- **Key**: `ovis-herdr-legacy-bot-pane-coupling` · **Category**: `bridge` · **Severity**: `medium` · **Status**: `mitigated` · **Occurrences**: 1
- **Observed Symptom**: Dori (`wW:p1`), Omonyang (`wR:p2`), Dinobot (`wG:p1`), Gajaegun (`w2:p1`), and Superdori (`w11:p1`) cannot be moved directly to Doriterm (`hc`) without breaking `bot-runtime-guard` / `omonyang-recovery` / `dori-*` timers.
- **Root Cause**: Existing bot watchdogs call `herdr pane list` / `herdr pane process-info` by pane ID rather than talking to a unified core daemon.
- **Option 1 Workaround (현재 적용)**: `HerdrBridgeAdapter` bridges Ovis bot panes read-only into Track 3 health and offers explicit `--confirm` forwarding from Doriterm `autoloop-hub` while keeping legacy bots running safely in `herdr`.
- **Option 2 Requirement (신규 통합 앱 필수 반영)**: Migrate legacy bot supervisors onto unified `herdr-core` session identities instead of UI pane coordinates.
