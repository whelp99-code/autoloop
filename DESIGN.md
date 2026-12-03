# Option 1 Bridge → Option 2 Integrated App Blueprint (`DESIGN.md`)

## 1. Option 1 Architecture (현재 가동 중인 브릿지)

핵심 원칙: **UI/협업은 Hide, 24시간 트리거·상태원장·실행 엔진은 `hc`(`herdr-core`) 측 `autoloop-bridge`가 소유**합니다.

```
+-----------------------------------------------------------------------+
|                       autoloop-bridge (Bun 24h)                       |
|  - Durable Ledger: /home/jm/autoloop/state/autoloop.sqlite (WAL)      |
|  - Gap Tracker:    /home/jm/autoloop/IMPROVEMENTS.md                  |
+-------------------+---------------------------+-----------------------+
        |                        |                          |
        v                        v                          v
  [Track 1: GitHub]      [Track 2: Backlog]        [Track 3: Health]
  - gh open PR/CI/Issue  - backlog/inbox/*.md|json - hided, proxy, hc,
  - Isolated worktrees   - Slack [autoloop] read     doriface, herdr,
  - Local tests & triage - stale bot DB queues       dinobot, dori, omo
        |                        |                          |
        +------------+-----------+--------------------------+
                     |
        +------------+--------------------------------------+
        v                                                   v
 [Primary Worker Plane: hc]                       [Collaboration UI: Hide]
 - herdr-core (0.1.22)                            - hided (1.2.10) :42561
 - Persistent PTYs & templates                    - Tailscale :42562
 - Zero browser-click gate                        - Sanctioned `hide access`
 - Receipts -> state/receipts/                    - Upgrades to `act` when approved
```

### 왜 트리거/원장을 `autoloop`(`hc` 쪽)에 두었는가?
1. Hide는 데스크톱/Web UI 중심(`access_pending` 승인 게이트, `checkout_not_registered` cwd 제약, idle 종료 기본값)이라 야간 24시간 데몬이 단독 의존하면 중단 위험이 큽니다.
2. 반대로 `hc`(`herdr-core`)는 OpenRPC 소켓과 지속 터미널을 Headless로 제공하므로 24시간 중단 없이 워커를 돌릴 수 있습니다.
3. 나중에 Option 2 통합 앱을 만들 때 **Track 1/2/3 + SQLite Ledger는 그대로 유지**하고 `HideAdapter` + `HcAdapter` 어댑터 계층만 단일 코어로 치환하면 됩니다.

---

## 2. Safe Boundaries & Guardrails

- **GitHub (Track 1)**: 격리된 `git worktree`(`state/worktrees/<id>`)와 `autoloop/*` 로컬 브랜치에서만 검증/수정하고, 무단 `git push --force`, `main` 직접 커밋, PR 자동 병합은 금지(`autoPush=false`, `autoMerge=false`).
- **Slack (Track 2)**: `readOnly=true`, `postReplies=false` 기본값으로 운영 봇(`dori`, `omonyang`, `dinobot`)과 중복 발신하지 않고 읽기/집계/백로그 수거만 수행.
- **Health (Track 3)**: `/home/jm/.omo/omonyang/recovery.disabled` 및 `recovery-<id>.disabled` 센티널 존중, 연속 2회 실패 확인, 30분당 최대 3회 재시작 예산 + 120초 쿨다운 적용, `legacy-bot` 재시작은 기존 `omonyang-recovery`와 충돌하지 않도록 감시/인시던트 에스컬레이션 전담(`autoRestart: false` for legacy bots, `autoRestart: true` for `hided`/`hide-tailscale-proxy`/`doriface-host`/`herdr-core`).

---

## 3. Option 2 Unified App Roadmap (다음 단계 신규 통합 앱 설계 기준)

`IMPROVEMENTS.md`의 누적 갭을 기반으로, 추후 단일 통합 앱을 설계할 때 아래 5개 축을 코어에 내장합니다:

1. **Unified PTY + Session Supervisor (`GAP-004`, `GAP-006`)**: `herdr-core` 스타일 Headless-first 데몬에 Hide의 Visual Diff/Browser/Mission UI를 얹고 UI는 분리 가능한 thin client로 구성.
2. **Pre-authorized Daemon Capability ACL (`GAP-001`, `GAP-002`)**: 브라우저 클릭 없이 systemd/로컬 오케스트레이터가 `act`/`view` 권한을 받고 `cwd`가 아닌 명시적 `--workspace`로 다중 저장소 제어.
3. **Isolated Per-Worker Agent Profiles & Hooks (`GAP-003`)**: 전역 `~/.claude/settings.json` / `~/.codex/hooks.json` 오염 제거, 워커 프로세스별 env/state 격리.
4. **First-class Durable Event Bus & Work Queue (`GAP-005`)**: GitHub/Slack/Folder/Health/Cron을 단일 SQLite + Event Stream으로 통합하고 동일한 ID 체계(Mission Node ↔ Work Item ↔ Terminal)로 연결.
5. **Typed Control-Plane Protocol (`GAP-007`)**: CLI `--json` 플래그 파편화를 없애고 모든 제어 기능을 단일 OpenRPC 2.0 스키마로 통일.
