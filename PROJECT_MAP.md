# Autoloop 프로젝트 전체 기능·워크플로·동작 검증 지도 (`PROJECT_MAP.md`)

> **이 문서의 목적**: `/home/jm/autoloop` (`autoloop-bridge`)의 **모든 기능, 워크플로, 실제 동작 검증 상태, 현재 발견된 문제, 개발 우선순위**를 한눈에 파악하고 계속 업데이트하는 **살아있는 마스터 문서(Living Map)**입니다.
>
> - **최종 검증 시점**: `2026-12-13 20:03 KST`
> - **상태**: **`v1.0 Feature-Complete (안정 운영 / Maintenance Mode)`** — 브릿지 자체 기능·안정성·관측성·자동화 완료. 이후는 실제 운영 중 장애·요구사항 발생 시에만 보완
> - **기준 커밋**: `d1f44b1+` (Tier 1~3 프로덕션 고도화 8종 완료, `main`)
> - **테스트 스위트**: `bun test ./tests/` → **76 pass / 0 fail** (14개 파일, 636 assertions, 실 `hc` 통합 테스트 포함)
> - **실시간 대시보드**: `http://127.0.0.1:4190/` (`GET /healthz`, `/api/status`, `/api/runtime`, `/api/owner`, `/api/metrics`, `POST /api/trigger/github`)
> - **관련 문서**: [README.md](file:///home/jm/autoloop/README.md) · [DESIGN.md](file:///home/jm/autoloop/DESIGN.md) · [WORKFLOW.md](file:///home/jm/autoloop/WORKFLOW.md) · [IMPROVEMENTS.md](file:///home/jm/autoloop/IMPROVEMENTS.md) · [OPTION2_HANDOFF.md](file:///home/jm/autoloop/OPTION2_HANDOFF.md)

---

## 1. 한눈에 보는 동작 검증 스코어카드 (At-a-Glance)

코드 분석 + 단위/통합 테스트(`bun test`) + 실제 라이브 진단(`bun run doctor`, `bun run status`, `systemctl`, SQLite 조회) 기준입니다.

| 영역 | 핵심 역할 | 테스트 | 라이브 상태 | 요약 / 확인된 이슈 |
| --- | --- | :---: | :---: | --- |
| **24h 오케스트레이터 데몬** | 60초 tick 루프 (`autoloop-bridge.service`) | ✅ | ✅ 정상 | `active (running)`, 매 60초 정상 순환 중 |
| **Doriterm 제어 평면 (`hc`)** | `herdr-core` v0.1.22 워커 실행 + 템플릿 4종 | ✅ | ✅ 정상 | `reachable`, 좀비 run 정리 로직 반영 완료(P0-1 해결 → 슬롯 4/4 정상 확보). 과거 `GAP-010`(27회) 단절 이력만 관찰 대상 |
| **단일 대화 입구 (`autoloop-hub`)** | Doriterm 상시 허브 세션 (`t5x`) | ✅ | ✅ 정상 | `live / working`, 부팅 프롬프트 자동 처리 + 템플릿 자동 동기화 |
| **Hide 실행 평면 (`hided`)** | `:42561` 격리 worktree 코드 구현·PR 수정 | ✅ | ⚠️ 주의 | `connected_act`, 등록 체크아웃 13개, 단 `clients 0` 시 `hide mission` 불가(`GAP-014` Path B 폴백) |
| **Track 1: Goal DAG** | 자연어 목표 AI 분해 → 병렬/의존 실행 → 보고서 | ✅ | ✅ 정상 | 누적 완료 140건 / 보류 16건 / 실패 4건 |
| **Track 2: GitHub 자율 개발** | 9개 레포 PR 수정·이슈 구현·초안 승격·자동 머지 | ✅ | ✅ 정상 | 누적 완료 150건 / 보류 27건(대표 결정 포함) / 대기 4건 / 실행 중 2건 |
| **Track 3: Backlog & Slack** | `backlog/inbox/` 파일 + Slack 읽기·봇 지연 큐 | ✅ | ✅ 정상 | 누적 완료 53건, 읽기 전용 안전 경계 유지 |
| **Track 4: Health & Ovis** | 20개 타깃 60초 헬스체크 (5대 제품 HTTP 포함) + 제한 복구 | ✅ | ✅ 정상 | **19 healthy / 1 suppressed(`omonyang-slack-listen` masked) / 0 unhealthy** — 5대 제품 6개 HTTP 엔드포인트 통합 완료 |
| **RAW → 지식화(FTS5)** | 실행 로그 아카이브 → `knowledge/*.md` 자동 증류 | ✅ | ✅ 정상 | 지식 카드 56건 누적, `log-turn` 인라인 기록 포함 (`hide memory`는 `GAP-011`로 비치명 스킵) |
| **Gap 자동 추적기** | 운영 중 한계 자동 기록 → `IMPROVEMENTS.md` | ✅ | ✅ 정상 | 총 17건 추적 중 (`verified` 2 / `mitigated` 8 / `open` 7) |

---

## 2. 전체 시스템 아키텍처 & 60초 메인 루프

```mermaid
flowchart TD
    subgraph Entry["입구 / 트리거"]
        HUB["Doriterm autoloop-hub (hc)"]
        CLI["CLI: ask / enqueue / log-turn"]
        INBOX["backlog/inbox/ (.md, .json)"]
        GHAPI["GitHub 9개 레포 (PR / Issue / CI)"]
        SLACK["Slack 읽기 + 봇 SQLite 지연 큐"]
        PROBE["15개 헬스 타깃 (systemd / hc / Ovis)"]
    end

    subgraph Daemon["autoloop-bridge.service (60초 tick · src/orchestrator.ts)"]
        T1["1. 만료 리스 회수 & 실행 중 런 Reconcile"]
        T2["2. hc / Hide 연결 확인 & Hub 세션 보장"]
        T3["3. Health Sweep (제한 복구 / 에스컬레이션)"]
        T4["4. Backlog & Slack 스캔"]
        T5["5. GitHub 스캔 (300초 간격, max 6건)"]
        T6["6. 큐 디스패치 (maxConcurrentExecutions=4)"]
        T7["7. 보고서·지식·IMPROVEMENTS.md 동기화"]
        T1 --> T2 --> T3 --> T4 --> T5 --> T6 --> T7
    end

    subgraph Exec["실행 백엔드"]
        HIDE["Hide (connected_act · codex/claude)\nPR Fix / Issue Implement / Goal Implement"]
        HC["Doriterm hc (herdr-core · worker.ts)\nPR Inspect / Promote / Goal Research·Verify / Backlog / Health"]
    end

    subgraph Store["영속 저장소"]
        DB[("state/autoloop.sqlite\nwork_items / work_runs / FTS5 / gaps")]
        RAW["state/raw/<id>/events.jsonl\nstate/receipts/ · state/reports/"]
        KB["knowledge/*.md & index.md"]
        IMP["IMPROVEMENTS.md & state/latest-status.md"]
    end

    HUB --> CLI
    CLI --> DB
    INBOX --> T4
    SLACK --> T4
    GHAPI --> T5
    PROBE --> T3

    T6 -->|"preferHide && 등록 레포"| HIDE
    T6 -->|"기본 / 폴백"| HC
    HIDE --> T1
    HC --> T1

    T1 --> DB
    T1 --> RAW
    T7 --> KB
    T7 --> IMP
```

---

## 3. 전체 기능 & 모듈 인벤토리

### 3.1 CLI 명령어 전체 ([src/index.ts](file:///home/jm/autoloop/src/index.ts))

| 명령어 (`bun run ...`) | 동작 설명 | 주요 옵션 |
| --- | --- | --- |
| `start` (`serve`) | 24시간 오케스트레이터 데몬 루프 실행 (60초 주기) | `SIGINT`/`SIGTERM` 정상 종료 |
| `tick` | 단일 tick 수동 실행 (Reconcile → 스캔 → 디스패치 → 리포트) | `--force-github` |
| `doctor` | `hc`, `hub`, `Hide`, `Ovis`, 15개 헬스 프로브 전체 정밀 진단 | — |
| `runtime` | `hc` + `Hide` + `Ovis` 3개 런타임을 단일 JSON 스키마로 통합 조회 (P2) | — |
| `mission` | UI 렌더러(`clients=0`) 없이 동작하는 네이티브 헤드리스 3단계 미션(`implement→review→verify`) | `list` \| `create "<목표>" [--repo] [--criteria] [--sync]` |
| `gc` | 만료된 autoloop 관리 워크트리 안전 정리 + 로테이션·디스크 요약 | `--dry-run`, `--force`, `--with-retention`, `--min-age-hours` |
| `owner` | `[대표 결정]` 대기 항목 조회 및 `owner-approved` / `hold` 원클릭 적용 | `list` \| `approve <repo#num> --scope "..."` \| `hold <repo#num>` (`--dry-run`) |
| `digest` | 지난 24시간 운영 다이제스트 생성 (`state/reports/daily-YYYYMMDD.md`, 매일 자동 실행) | — |
| `deploy-plan` | `WORKFLOW.md` 불변 4단계 Rollback-First 검증·반영 파이프라인 생성 | `--service <name>` `--repo <owner/repo>` `[--approved]` `[--sync]` |
| `status` / `report` | `state/latest-status.md` & `.json` 갱신 후 출력 | — |
| `ask "<목표>"` | 자연어 목표 AI 분해(DAG) → 실행 → 종합 보고서 생성 | `--repo`, `--cwd`, `--title`, `--sync`, `--no-ai` |
| `cancel <id>` | 대기/실행 중인 Goal(하위 스텝 포함) 또는 WorkItem 취소 | `--reason` |
| `hub` | Doriterm 상시 허브(`autoloop-hub`) 관리 | `status` \| `ensure` \| `read [--lines]` \| `send` \| `restart` |
| `ovis` | Ovis(`herdr`) 워크스페이스 & 봇 5종 조회/안전 전달 | `status` \| `read <pane>` \| `send <pane> <msg> --confirm [--dry-run]` |
| `knowledge` | 누적 지식 카드 조회·FTS5 검색·파일 재생성 | `list` \| `search <q>` \| `rebuild` |
| `log-turn` | 허브 Tier-0 빠른 조회 응답을 RAW + 지식에 즉시 기록 | `--title`, `--summary`, `--repo`, `--details`, `--outcome` |
| `enqueue` | `backlog/inbox/`에 수동 작업 JSON 투입 | `--title`, `--body`, `--repo`, `--command`, `--cwd`, `--kind`, `--priority` |
| `gap` | Option 1 → Option 2 보완사항 조회/추가 및 `IMPROVEMENTS.md` 동기화 | `list` \| `add --key --title ...` |
| `setup-hide` | Hide 연결 상태 확인 및 외부 도구 접근 권한 요청 | `--request` |
| `setup-doriterm` | 템플릿 동기화, Doriterm 페어링 기기·MCP 상태 조회 | `--enable-mcp` |

### 3.2 소스 코드 모듈 맵

| 구분 | 파일 | 핵심 책임 |
| --- | --- | --- |
| **코어** | [src/orchestrator.ts](file:///home/jm/autoloop/src/orchestrator.ts) | 60초 tick 조율, worktree 준비/정리, Hide/`hc` 디스패치, Reconcile, PR 자동 머지 실행 |
| | [src/worker.ts](file:///home/jm/autoloop/src/worker.ts) | `hc` 워커 프로세스: Goal/GitHub/Backlog/Health 실행, PR diff 청크 AI 리뷰, 초안 승격, 영수증 저장 |
| | [src/store.ts](file:///home/jm/autoloop/src/store.ts) | SQLite WAL 영속 원장 (`work_items`, `work_runs`, `health_targets`, `improvement_gaps`, `raw_records`, `knowledge_notes` + FTS5) |
| | [src/hub.ts](file:///home/jm/autoloop/src/hub.ts) | `autoloop-hub` 세션 보장, 부팅 시 Init-deep/Trust 프롬프트 자동 통과, `templates/*.md` → `~/.config/herdr-core/templates` 동기화 |
| | [src/ai.ts](file:///home/jm/autoloop/src/ai.ts) | `omo` (`--balance` + 직접 실행 폴백) / `claude` 비대화형 CLI 실행 및 ANSI 배너 제거 |
| | [src/knowledge.ts](file:///home/jm/autoloop/src/knowledge.ts) | `state/raw/<id>/events.jsonl` 기록, `knowledge/*.md` 증류, FTS5 컨텍스트 주입, Hide Memory 미러링 |
| | [src/report.ts](file:///home/jm/autoloop/src/report.ts) | `state/latest-status.md` & `.json` 현황판 생성 |
| | [src/improvements.ts](file:///home/jm/autoloop/src/improvements.ts) | 초기 Gap 시딩, 런타임 Gap 감지, `IMPROVEMENTS.md` 자동 생성 |
| | [src/node-runtime.ts](file:///home/jm/autoloop/src/node-runtime.ts) | `.nvmrc` 기반 Node 경로 탐색 및 의존성 설치 커맨드 결정 |
| | [src/worktree-gc.ts](file:///home/jm/autoloop/src/worktree-gc.ts) | 만료된 `wl_*`/`hide-pr-*` 워크트리 자동 GC (1시간 주기 + `bun run gc`, 수동·dirty·활성 보호) |
| | [src/sandbox.ts](file:///home/jm/autoloop/src/sandbox.ts) | 워커 단위 환경/훅 샌드박싱 (`HIDE_PANE_ID`/`CLAUDECODE`/`CODEX_THREAD_ID` 등 부모 훅 누수 차단) |
| | [src/control-plane.ts](file:///home/jm/autoloop/src/control-plane.ts) | `hc` + `Hide` + `Ovis` 통합 세션·상태 제어 평면 스냅샷 (`bun run runtime`) |
| | [src/mission.ts](file:///home/jm/autoloop/src/mission.ts) | `clients=0` 헤드리스 3단계 미션 엔진 (`implement → review → verify`, `bun run mission`) |
| | [src/retention.ts](file:///home/jm/autoloop/src/retention.ts) | `daemon.log` 로테이션(5MB/3백업), 14일 경과 `state/raw/` gzip 압축, 디스크 요약 |
| | [src/owner.ts](file:///home/jm/autoloop/src/owner.ts) | `[대표 결정]` 목록 조회 및 `owner-approved`/`hold` 라벨·코멘트 원클릭 적용 (`bun run owner`) |
| | [src/digest.ts](file:///home/jm/autoloop/src/digest.ts) | 일일 KST 운영 다이제스트 자동 생성 (`state/reports/daily-YYYYMMDD.md`, `bun run digest`) |
| | [src/deploy-pipeline.ts](file:///home/jm/autoloop/src/deploy-pipeline.ts) | Rollback-First 4단계(`snapshot→verify→apply/dry-run→post-verify`) 파이프라인 (`bun run deploy-plan`) |
| | [src/server.ts](file:///home/jm/autoloop/src/server.ts) | 내장 로컬 HTTP 제어 API & 실시간 웹 대시보드 (`127.0.0.1:4190`, `GET /`, `/api/*`, `POST /api/trigger/*`) |
| | [src/notify.ts](file:///home/jm/autoloop/src/notify.ts) | 쿨다운·중복 방지 로컬 이벤트 알림 라우터 (`state/notifications.jsonl`, `audit_log`) |
| | [src/config.ts](file:///home/jm/autoloop/src/config.ts) / [src/types.ts](file:///home/jm/autoloop/src/types.ts) | `config/autoloop.default.json` 로드 및 전체 타입 정의 |
| **트랙** | [src/tracks/goal.ts](file:///home/jm/autoloop/src/tracks/goal.ts) | 자연어 목표 → 2~5개 DAG 스텝 분해(AI/폴백), 완료 시 종합 보고서(`state/reports/<id>.md`) 합성 |
| | [src/tracks/github.ts](file:///home/jm/autoloop/src/tracks/github.ts) | 9개 레포 스캔, Owner 경계 분류, `pr_fix`/`pr_inspect`/`pr_promote`/`ci_fix`/`issue_implement` 큐잉, Fail-Closed 머지 판정 |
| | [src/tracks/backlog.ts](file:///home/jm/autoloop/src/tracks/backlog.ts) | `backlog/inbox/` 원자적 클레임(`in_progress`), Markdown frontmatter/JSON 파싱, Slack·로컬 큐 신호 수집 |
| | [src/tracks/health.ts](file:///home/jm/autoloop/src/tracks/health.ts) | 15개 타깃 프로브, 연속 2회 실패 시 제한 재시작(30분 3회/쿨다운 120초) 또는 `health_incident` 에스컬레이션 |
| **어댑터** | [src/adapters/hc.ts](file:///home/jm/autoloop/src/adapters/hc.ts) | `herdr-core` (`hc`) RPC ping, 백그라운드 실행, 상태 조회, 출력 읽기, 키 전송, 제거 |
| | [src/adapters/hide.ts](file:///home/jm/autoloop/src/adapters/hide.ts) | `hided` 상태/접근권한 스냅샷, 등록 체크아웃 매칭, 에이전트 스폰/조회/읽기/종료, 시크릿 마스킹 |
| | [src/adapters/gh.ts](file:///home/jm/autoloop/src/adapters/gh.ts) | `gh` CLI 래퍼: PR/이슈/CI 조회, GraphQL 머지 준비도(Codex 미해결 포함), PR 생성/댓글/종료/머지 |
| | [src/adapters/slack.ts](file:///home/jm/autoloop/src/adapters/slack.ts) | Slack 채널 읽기 전용 조회(`[autoloop]` 등 태그) + 3개 봇 SQLite 지연 큐 관찰 |
| | [src/adapters/systemd.ts](file:///home/jm/autoloop/src/adapters/systemd.ts) | `systemctl --user`, HTTP/Unix 소켓, `hc_core`, `ovis_pane` 통합 헬스 프로브 + 센티널 체크 |
| | [src/adapters/herdr.ts](file:///home/jm/autoloop/src/adapters/herdr.ts) | 레거시 Ovis(`herdr`) 워크스페이스/패인 조회, 봇 프로세스 상태 검사, `--confirm` 안전 전송 |
| **운영 자산** | `templates/*.md` (4종) | `autoloop-hub`, `autoloop-fixer`, `autoloop-reviewer`, `autoloop-triage` |
| | `systemd/autoloop-bridge.service` | `bun run src/index.ts serve` 상시 실행 유닛 (`Restart=always`, `state/logs/daemon.log`) |
| | `scripts/*.sh` (3종) | `open-doriterm-browser.sh`, `pair-doriterm.sh`, `connect-hide.sh` |

---

## 4. 핵심 워크플로 5종 & 동작 검증 결과

### WF-1. 자연어 목표 자율 실행 (`Goal DAG`) — ✅ 정상 동작

```mermaid
flowchart LR
    A["bun run ask 또는\nbacklog/inbox/goal-*.md"] --> B["AI 플래너 (omo --no-tools)\n2~5개 DAG 스텝 생성\n(실패 시 3단계 안전 폴백)"]
    B --> C{"스텝 역할"}
    C -->|"implement + 등록 레포"| D["Hide 에이전트\n(격리 worktree)"]
    C -->|"research / verify / 폴백"| E["hc 워커 (worker.ts)\nomo --approve 또는 셸"]
    D --> F["Reconcile & 영수증 저장"]
    E --> F
    F --> G["모든 스텝 완료 시\nsynthesizeCompletedGoals()"]
    G --> H["state/reports/<id>.md\n+ RAW + Knowledge FTS5"]
```

- **검증 근거**: `tests/goal_and_knowledge.test.ts` (4/4 pass), 라이브 누적 `goal:completed` 140건.
- **안전장치**: `--sync` 시 `driveGoalTick()`으로 1.5초 간격 빠른 구동(최대 420초), 선행 스텝 영수증을 후속 스텝 프롬프트에 자동 주입, `verify`/마지막 스텝은 최대 24,000자까지 보존.

---

### WF-2. GitHub 9개 레포 자율 개발 & Fail-Closed 자동 머지 — ✅ 정상 동작 (고도화 활발)

```mermaid
flowchart TD
    SCAN["runGitHubScan (300초 주기, 9개 레포)"] --> CLS{"제목/라벨 경계 분류"}
    CLS -->|"deferred / hold / 보류"| SKIP["스킵 (기존 대표결정 취소)"]
    CLS -->|"재무·세무 / 대외발송 / Notion / 권한 / 운영배포\n(owner-approved 없을 때)"| OWNER["[대표 결정] blocked 기록\n(구현·push·머지 금지)"]
    CLS -->|"안전 범위 또는 owner-approved"| TYPE{"대상 유형"}

    TYPE -->|"열린 이슈 (PR 미존재)"| ISS["issue_implement\nHide Conductor 전용"]
    ISS -->|"브랜치 push + 마커"| OPENPR["브리지가 PR 생성\n(Closes #N + 이슈 댓글)"]
    ISS -->|"이미 해결 마커"| CLOSEISS["브리지가 근거 댓글 + 이슈 종료"]

    TYPE -->|"안전 Draft PR (Hold 없음)"| PROMO["pr_promote (hc)\n로컬 검증 + CI 확인 → gh pr ready"]

    TYPE -->|"PR 기술적 블로커\n(CI 실패 / 충돌 / 미해결 리뷰 / AI Block)"| FIX["pr_fix (24h 최대 2회 상한)\nHide Conductor (Path A: Mission / Path B: Direct)"]
    FIX -->|"새 커밋 push"| INSP

    TYPE -->|"준비된 PR (대기 CI 0)"| INSP["pr_inspect (hc)\n로컬 테스트 + Diff 청크 AI 리뷰"]
    INSP --> GATE{"Fail-Closed 머지 관문\nCLEAN / CI 전수통과 / 스레드 0 /\nCodex 0 / Hold 0 / AI PASS / SHA 일치"}
    GATE -->|"모두 통과"| MERGE["gh pr merge --squash\n--match-head-commit"]
    GATE -->|"CI 대기 중"| REQUEUE["60초 뒤 재큐잉"]
    GATE -->|"AI Block / Hold / 실패"| HOLD["머지 보류\n(AI Block은 다음 스캔서 pr_fix 유발)"]
```

- **검증 근거**: `tests/github_track.test.ts` (13/13 pass), 라이브 누적 `github:completed` 150건, `github:blocked` 27건, 현재 실행 중 2건 + 대기 4건.
- **핵심 정책 확인**:
  - `autoPush: true`, `autoMerge: true`, `autoImplementIssues: true`, `promoteSafeDrafts: true`, `hideMissionForPrFix: true` (모두 활성화).
  - Hide 에이전트는 GitHub 이슈/PR 쓰기 권한이 없으므로 브랜치 non-force push + 마커(`AUTOLOOP_PR_TITLE`, `AUTOLOOP_PR_SUMMARY`, `AUTOLOOP_ISSUE_RESOLVED`, `AUTOLOOP_ISSUE_NOTE`)만 출력하고, 실제 PR 생성·댓글·종료·머지는 브리지(소유자 `gh` 토큰)가 수행.
  - 실패한 이슈/PR 작업은 `failedRetryCooldownHours: 6` 후 최대 3회 자동 재시도.
- **주의사항**: `GAP-014`(Hide `clients 0` 시 `hide mission create` 실패)가 17회 발생했으나 Path B Direct 모드로 자동 우회 동작 중.

---

### WF-3. 백로그 인박스 & Slack 읽기 감시 — ✅ 정상 동작

- **흐름**:
  1. `backlog/inbox/`의 `.md`(YAML frontmatter 지원) / `.json` 파일을 원자적으로 `backlog/in_progress/<ts>-<name>`으로 이동.
  2. `kind === "goal"` 또는 파일명이 `goal-`로 시작하면 WF-1(`submitNaturalGoal`)로 위임, 그 외는 `backlog_task`로 큐잉.
  3. 완료 시 `backlog/done/`, 실패/보류 시 `backlog/blocked/`로 자동 이동.
  4. Slack 채널(`C0C5Z4SJ309`, 읽기 전용 `postReplies: false`)의 `[autoloop]`/`[auto-task]`/`#autoloop` 태그 메시지와 3개 봇 로컬 SQLite(`dinobot/ingress.sqlite`, `dori/operations.sqlite`, `omo/inbox.sqlite`)의 45분(`2700s`) 이상 지연 건을 `slack_backlog`/`slack_triage`로 수집.
- **검증 근거**: `tests/backlog_track.test.ts` (2/2 pass), 라이브 누적 `backlog:completed` 53건.

---

### WF-4. 14개 타깃 헬스 감시 & 제한 복구 — ✅ 정상 동작 (13 healthy / 1 suppressed / 0 unhealthy)

- **정상 설계 흐름**:
  - 매 60초 14개 타깃(`autoloop-owned` 4개 + `shared-runtime` 2개 + `legacy-bot` 8개) 프로브.
  - `recovery*.disabled` 센티널 존재 또는 `LoadState=masked` 시 `suppressed` 처리.
  - `autoRestart: true` 타깃(`hided`, `hide-tailscale-proxy`, `doriface-host`, `herdr-core`)은 연속 2회 실패 시 `systemctl --user restart` (30분당 최대 3회, 쿨다운 120초).
  - `autoRestart: false` 타깃 또는 재시작 예산 소진 시 30분 버킷당 1회 `health_incident` 워크아이템 에스컬레이션(`journalctl` 진단 영수증 수집).
- **검증 근거**: 단위 테스트 `tests/health_track.test.ts` (2/2 pass), `tests/herdr_bridge.test.ts` (3/3 pass).
- **현재 라이브 상태 (`2026-12-13 14:30 KST`)**:
  - **13 healthy**: `hided`, `hide-tailscale-proxy`, `doriface-host`, `herdr-core`, `herdr`, `dinobot`(:8786), `dinobot-ingress`, `dori-slack-watch`, `company-controller`, `ovis-dori`(`wX:p1`), `ovis-omonyang`(`w14:p4`), `ovis-gajaegun`(`w12:p1`), `ovis-superdori`(`w16:p1`).
  - **1 suppressed**: `omonyang-slack-listen` (`systemd=masked`).
  - **0 unhealthy**: 미사용 `ovis-dinobot-tui` 타깃 제거 완료(`dinobot.service` HTTP + `dinobot-ingress`로 모니터링 일원화).

---

### WF-5. RAW 아카이브 → 지식화(FTS5) → Gap 자동 추적 — ✅ 정상 동작

- **흐름**:
  1. 모든 실행/인라인 턴(`log-turn`) 완료 시 `state/raw/<itemId>/events.jsonl` + SQLite `raw_records`에 원본 기록.
  2. `distillKnowledgeFromItem()`이 `<track>:<repo>:<kind>` 토픽 키로 `knowledge_notes` + FTS5 인덱스 갱신 및 `knowledge/*.md`, `knowledge/index.md` 자동 생성.
  3. 다음 Goal 계획/실행 시 `buildKnowledgeContextSnippet()`으로 관련 지식 자동 주입.
  4. 브릿지 런타임 예외/폴백 발생 시 `improvement_gaps` 테이블에 발생 횟수 누적 후 `IMPROVEMENTS.md` 자동 갱신.
- **검증 근거**: `tests/goal_and_knowledge.test.ts`, `tests/hide_hc_bridge.test.ts` pass, 라이브 지식 카드 **56건**, Gap **17건** 정상 동기화.

---

## 5. 우선순위 개발 로드맵 (지금 바로 고쳐야 할 것 → 다음 단계)

### 🔴 P0 — 즉시 수정 (현재 24h 운영 효율을 직접 깎고 있는 문제)

| 순번 | 문제 | 확인된 근거 | 해결 방향 | 상태 |
| --- | --- | --- | --- | --- |
| **P0-1** | **좀비 `hc` `work_runs`가 동시성 슬롯 4개 중 2개를 영구 점유** | `run_8c26b35f-c66`(12/07), `run_d30d9e63-ca2`(12/09)이 `status=running` 고착. `orchestrator.ts`에서 종료된 아이템/사라진 터미널 정리 누락 | `reconcileActiveRuns()`에서 terminal work item의 stale run 종료 + `hc.ping()` 정상 시 receipt 없이 사라진 `hc` 터미널 자동 실패/재큐잉 반영 + 데몬 재시작으로 기존 2건 정리 검증 | ✅ 완료 |
| **P0-2** | **Ovis 봇 패인 ID 하드코딩 드리프트로 헬스 인시던트 1,157건 폭주** | `config/autoloop.default.json`의 `w2:p1` 등 5개 패인이 실제 `herdr pane list`와 불일치 | `HerdrBridgeAdapter.checkPaneProcess()`에 `cwd` 기반 동적 패인 폴백 및 `display_agent`/`title` 매칭 추가 + `config/autoloop.default.json` 최신화 (`dori`/`omonyang`/`gajaegun`/`superdori` 4종 healthy 회복) | ✅ 완료 |
| **P0-3** | **`omonyang-slack-listen.service` 지속 `inactive/dead`** | 실제 확인 결과 `LoadState=masked`로 의도적 비활성화된 유닛 | `SystemdHealthAdapter.probeTarget()`이 `systemctl show` Key=Value 파싱 + `LoadState=masked`를 `suppressed`로 자동 처리하도록 수정 | ✅ 완료 |

### 🟡 P1 — 안정성 & 자동화 완성도 강화 (✅ 완료)

| 순번 | 항목 | 관련 Gap / 위치 | 결과 | 상태 |
| --- | --- | --- | --- | :---: |
| **P1-1** | Hide 스폰 폴백 원인 정규화 & 재시도 개선 | `GAP-012`, `GAP-013`, `GAP-015`, `GAP-016` / [src/improvements.ts](file:///home/jm/autoloop/src/improvements.ts) | `normalizeHideSpawnReason()`으로 경로·타임스탬프 포함 에러를 표준 코드로 정규화 + 일시 오류(`agent_trust_failed` 등) `issue_implement` 2분 빠른 재시도 | ✅ 완료 |
| **P1-2** | `hc` / `hided` 간헐 단절 복원력 강화 | `GAP-010`, `GAP-017` / [src/orchestrator.ts](file:///home/jm/autoloop/src/orchestrator.ts) | `hc.ping()` 실패 및 `hide.agentShow()` 실패 시 실행 중 런을 오탐 실패 처리하지 않고 안전 보존 (단위 테스트 검증 완료) | ✅ 완료 |
| **P1-3** | `state/worktrees/` 정리 자동화 | [src/worktree-gc.ts](file:///home/jm/autoloop/src/worktree-gc.ts) | 1시간 주기 자동 GC + `bun run gc [--dry-run]` 추가. 활성/미커밋(dirty)/수동 연구 워크트리는 자동 보호 | ✅ 완료 |

### 🔵 P2 — Option 2 통합 아키텍처 브릿지 구현 (✅ autoloop 범위 완료)

| 순번 | 항목 | 관련 Gap / 위치 | 구현 결과 (autoloop 코어 내 완료) | 외부 통합 앱 잔여 범위 | 상태 |
| --- | --- | --- | --- | --- | :---: |
| **P2-1** | **통합 제어 평면 추상화** | `GAP-004`, `GAP-007`, `GAP-009` / [src/control-plane.ts](file:///home/jm/autoloop/src/control-plane.ts) | `hc` + `Hide` + `Ovis` 3개 PTY 런타임을 단일 JSON 스키마(`bun run runtime`)로 통합 조회 | `herdr`/`herdr-core`/`hide-holder` 단일 바이너리 병합(업스트림 영역) | ✅ 완료 |
| **P2-2** | **헤드리스 미션 엔진 (`clients=0`)** | `GAP-014` / [src/mission.ts](file:///home/jm/autoloop/src/mission.ts) | Electron/브라우저 UI 렌더러 없이 SQLite DAG로 3단계(`implement→review→verify`) 미션을 자율 실행하는 `bun run mission` 엔진 구현 | Hide 업스트림 자체의 `clients=0` ACL/Project Memory 개방(`GAP-001`, `GAP-011`) | ✅ 완료 |
| **P2-3** | **워커 단위 훅/환경 샌드박싱** | `GAP-003` / [src/sandbox.ts](file:///home/jm/autoloop/src/sandbox.ts) | `worker.ts` 및 `ai.ts` 모든 서브프로세스에 `buildWorkerSandboxEnv()` 적용, 부모 세션 훅 변수(`HIDE_PANE_ID`, `CLAUDECODE`, `CODEX_THREAD_ID`, `HERDR_PANE_ID` 등) 완전 차단 | 호스트 전역 `~/.claude`/`~/.codex` 설정 파일 자체의 XDG 분리 | ✅ 완료 |

### 🟢 운영 위생·대표 결정 체크리스트 (`2026-12-13` 감사 결과)

- **대표 승인/보류 라벨 대기 (`owner`: 3건)** — 아래 3건만 `owner-approved` (+ `[대표 승인 범위]` 코멘트) 또는 `hold` 라벨 지정 시 즉시 자율 파이프라인 재개/정리:
  1. `ai-crm-project-manager #79` — CRM 18·20: 보기 계정과 review-ui Next 15.5.28 (`production deploy`)
  2. `ai-crm-project-manager #15` — core5: 노션→core5 증분 동기화 (`세무 구분`)
  3. `Orca-JARVIS #129` — feat: 회사 업무 지도와 실제 작업·승인·아침저녁 요약 연결 (`production deploys`)
- **기타 보류 (`github:blocked` 21건)**: 명시적 Hold PR 2건(`crm #67`, `dori #42`), 코드 외 작업(`not actionable`) 10건, 과거 PR 기술 블로커 9건.
- **미커밋 워크트리 보호 (1건)**: `state/worktrees/wl_a2a41a9a-029--eff` (`mail-intelligence`, `autoloop/mail-5-goal2` 브랜치에 13개 수정 파일 존재 → GC가 의도적으로 보존, 필요 시 수동 검토 후 정리). `wl_f399767a-dae--cc8`는 `.omo` 캐시만 남아 `bun run gc`로 자동 정리 완료.
- **Option 2 업스트림 이관**: [OPTION2_HANDOFF.md](file:///home/jm/autoloop/OPTION2_HANDOFF.md)에 `OPT2-01`~`OPT2-05` 5개 티켓과 완료 기준(AC) 정리 완료.

---

## 6. 지속 업데이트 & 회귀 검증 프로토콜

기능을 추가하거나 버그를 고칠 때마다 아래 3단계로 이 문서를 최신 상태로 유지합니다.

```bash
# 1. 회귀 테스트 실행 (27+ pass 확인)
bun test ./tests/

# 2. 라이브 헬스 & 데몬 상태 확인
bun run doctor && bun run status

# 3. 좀비 active run 유무 확인
bun -e 'import { AutoloopStore } from "./src/store.ts"; const s = new AutoloopStore("/home/jm/autoloop/state/autoloop.sqlite"); console.log(s.listActiveRuns()); s.close();'
```

### 업데이트 이력

| 날짜 (KST) | 커밋 | 변경 / 검증 요약 |
| --- | --- | --- |
| `2026-12-11 20:43` | `da1c44e` | 최초 마스터 지도 작성. 전체 테스트 27/27 통과 확인. 라이브 검증으로 P0 3건(좀비 `work_runs` 2건 슬롯 누수, Ovis 패인 ID 드리프트 5,226회 실패, `omonyang-slack-listen` dead) 식별 |
| `2026-12-11 20:51` | `da1c44e+` | P0-1(좀비 `hc` run 정리), P0-2(Ovis `cwd` 동적 패인 매칭 및 설정 갱신), P0-3(`masked` 유닛 `suppressed` 처리) 구현·회귀 테스트 추가(30/30 pass)·`autoloop-bridge.service` 재시작 후 라이브 검증 완료 (헬스 6 unhealthy → 1 unhealthy, 슬롯 누수 2건 해소) |
| `2026-12-11 23:11` | `da1c44e++` | P1-1(Hide 스폰 `gapKey` 정규화 + 재시도), P1-2(`hc`/`hided` 단절 복원력 검증), P1-3(워크트리 자동 GC `src/worktree-gc.ts` + `bun run gc`), P2-1(통합 런타임 제어 평면 `src/control-plane.ts` + `bun run runtime`), P2-2(헤드리스 미션 엔진 `src/mission.ts` + `bun run mission`), P2-3(워커 환경/훅 샌드박스 `src/sandbox.ts`) 완료 및 36/36 테스트·데몬 재시작 검증 |
| `2026-12-13 14:30` | `1c1fac7` | `ovis-dinobot-tui` 오탐 제거(0 unhealthy 달성), `status` `Recently Completed` `completed_at DESC` 정렬 수정, `.gitignore` & `IMPROVEMENTS.md` 타임스탬프 노이즈 억제, `github:blocked` 24건 감사, `wl_f399767a` GC 정리, 헤드리스 미션 실전 E2E 검증, [OPTION2_HANDOFF.md](file:///home/jm/autoloop/OPTION2_HANDOFF.md) 작성 (38/38 테스트 통과) |
| `2026-12-13 19:45` | `d1f44b1` | 개선 5종(5개 레포 `testCommand` 등록, `src/retention.ts` 로그·RAW 압축, Hide `waiting` 유예 90s 상향, `hc.ping` 1회 재시도, 레포/AI 타임아웃 설정화) + 자동화 5종(5대 제품 6개 HTTP 헬스 통합 → 20타깃 0 unhealthy, `bun run owner`, `bun run digest` 일일 자동 리포트, `bun run deploy-plan` Rollback-First 4단계, `bun run knowledge compact` 중복 114건 압축) 완료 (70/70 테스트 통과) |
| `2026-12-13 20:03` | `d1f44b1+` | **v1.0 Feature-Complete 달성**: Tier 1~3 프로덕션 고도화 8종 완료 — Per-Kind 워커 SLA 워치독, `pr.auto_fix_cap_reached` 헤드별 1회 중복제거, SQLite 유지보수·일일 온라인 백업(`VACUUM INTO`), 내장 HTTP 제어 API & 실시간 대시보드(`127.0.0.1:4190`), 즉시 트리거(`POST /api/trigger/github`), 쿨다운 이벤트 알림(`src/notify.ts`), Fair-Share 슬롯 예약 & AI 서킷 브레이커, 설정 검증·무중단 핫리로드 (76/76 테스트 통과, 20타깃 0 unhealthy) |
