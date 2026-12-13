# autoloop-bridge (`/home/jm/autoloop`)

### PR·Issue 변경 감지

`serve`는 기본 15초 간격으로 인증된 GitHub GraphQL 요청 한 번에 등록 저장소의 열린 PR·Issue 개수와 최근 갱신 항목(종류별 5건)을 비교합니다. 첫 확인에서는 현재 항목을 대조하고, 이후에는 변경된 저장소만 기존 승인·중복 방지 규칙으로 스캔합니다. 새 작업은 기존 실행 슬롯을 사용합니다. Webhook이 아니므로 GitHub 반영 지연, 실행 중인 스캔, API 오류, 큐 대기로 실제 처리 시간은 더 길어질 수 있습니다.

`github.changeProbeSeconds`는 15 이상 정수로 조정하며 `0`이면 빠른 감지만 끕니다. 조회 실패 시 마지막 정상 기준을 유지하고 재시도 간격을 최대 16배로 늘립니다. CI·리뷰 등 빠른 조회에 포함되지 않은 변경은 별도 5분 주기 전체 스캔이 확인합니다. 운영 DB의 `sync_cursors`에서 `github:change_probe`(조회 상태), `github:last_change_scan`(마지막 변경 스캔), `github:last_scan`(전체 스캔)을 구별할 수 있습니다.

**단일 입구(Doriterm `autoloop-hub` · `hc`)**에서 **도리텀(`doriface-host` + `hc`) + Hide(`hided`) + Ovis(`herdr` 봇들)**를 하나의 흐름으로 연결하고, 24시간 GitHub·백로그·헬스 루프와 **자연어 목표 자동 분해·실행·보고 + RAW→지식화**까지 처리하는 전용 브릿지 워크스페이스입니다.

## 아키텍처 요약

- **단일 입구**: 도리텀(`https://app.doriterm.com`)에 항상 살아있는 `autoloop-hub` 세션 (`hc` 터미널, `bun run hub status`)
- **4개 연결 트랙**:
  1. **Goal (`src/tracks/goal.ts`)**: `bun run ask "..."` 또는 `backlog/inbox/goal-*.md` 자연어 지시 → AI 플래너 자동 분해(DAG 의존성 포함) → 격리 `hc` AI 워커 실행 → 종합 보고서(`/home/jm/autoloop/state/reports/`) 생성
  2. **GitHub (`src/tracks/github.ts`)**: 9개 레포 PR/이슈/CI 실패 스캔 및 격리 `git worktree` 검증 (무단 push/merge 금지)
  3. **Backlog (`src/tracks/backlog.ts`)**: `backlog/inbox/`(`.md`/`.json`) + Slack 읽기 감시 + 봇 지연 큐 관찰
  4. **Health + Ovis (`src/tracks/health.ts`, `src/adapters/herdr.ts`)**: 15개 타깃(`hided`, `hide-tailscale-proxy`, `doriface-host`, `herdr-core`, `herdr`, `dinobot`, `dori-slack-watch`, `omonyang-slack-listen`, `company-controller`, `ovis-dori`, `ovis-omonyang`, `ovis-dinobot-tui`, `ovis-gajaegun`, `ovis-superdori` + `dinobot-ingress`) 60초 감시 + 안전 복구
- **RAW 저장 → 지식화 (`src/knowledge.ts`)**:
  - 모든 실행 RAW 이벤트 → `state/raw/<itemId>/events.jsonl` & SQLite `raw_records`
  - 자동 증류 지식 카드 → `knowledge/index.md` & `knowledge/*.md` + SQLite FTS5 (`bun run knowledge search "..."`, Hide `Act` 연결 시 `hide memory add` 자동 미러링)
- **Ovis (`herdr`) 봇 브릿지 (`src/adapters/herdr.ts`)**:
  - 기존 운영 봇(`가재군 w2:p1`, `디노봇 wG:p1`, `오모냥 wR:p2`, `도리 wW:p1`, `슈퍼도리 w11:p1`)은 안정성 보장을 위해 Ovis/`herdr`에 유지한 채 읽기·상태 감시 및 `--confirm` 안전 전달로 연결

## 주요 명령

```bash
cd /home/jm/autoloop
bun run ask "이 저장소 최근 변경 요약하고 테스트 돌려줘" --repo whelp99-code/jm-omo --sync
bun run hub status            # Doriterm 상시 허브(autoloop-hub) 상태
bun run hub read --lines 40   # 허브 터미널 최근 출력 보기
bun run ovis status           # Ovis(herdr) 워크스페이스 & 봇 5종 상태 조회
bun run knowledge search "parser"  # 누적 지식 검색
bun run status                # 전체 현황판(state/latest-status.md)
bun run doctor                # 전체 정밀 진단
bun run runtime               # hc + Hide + Ovis 통합 제어 평면 JSON 스냅샷
bun run mission list          # 헤드리스 3단계 미션 목록 (clients=0 지원)
bun run gc --dry-run          # 만료된 autoloop 워크트리 안전 정리 + 디스크 요약
bun run owner list            # [대표 결정] 대기 항목 조회 (approve/hold 원클릭)
bun run digest                # 24시간 일일 운영 다이제스트 생성
bun run deploy-plan --service second-brain-web  # Rollback-First 4단계 검증/배포 파이프라인
bun run knowledge compact     # 누적 지식 카드 중복 압축
bun run gap list              # 1안->2안 보완사항(IMPROVEMENTS.md)
bun test                      # 전체 테스트 스위트 (tests/)
```

## 연결 상태 & 브라우저 접속 (도리텀 & Hide UI)

```bash
# 1. 도리텀 (app.doriterm.com) — 이미 E2EE 페어링 완료(디바이스 EE4160DD, Chrome on Linux)
#    페어링된 프로필로 바로 열기:
/home/jm/autoloop/scripts/open-doriterm-browser.sh
#    (휴대폰 등 다른 기기 추가 페어링이 필요할 때만 실행)
/home/jm/autoloop/scripts/pair-doriterm.sh

# 2. Hide 외부 도구 (`autoloop-bridge`) — `Act` 권한 연결 완료 (`toolHomeDir: state/hide-tool-home`)
#    상태 확인 / 웹 UI 주소 출력:
/home/jm/autoloop/scripts/connect-hide.sh
```

# 3. Autoloop 실시간 로컬 대시보드 & HTTP 제어 API (데몬 실행 시 자동 기동)
#    http://127.0.0.1:4190/  (/healthz, /api/status, /api/runtime, /api/owner, /api/metrics, POST /api/trigger/github)

## 관련 문서

- [PROJECT_MAP.md](./PROJECT_MAP.md) — **전체 기능·워크플로·실제 동작 검증 지도 & 로드맵 (Living Map)**
- [OPTION2_HANDOFF.md](./OPTION2_HANDOFF.md) — **Option 2 통합 앱 업스트림 이관 티켓 5종 명세**
- [WORKFLOW.md](./WORKFLOW.md) — AI 기반 운영 표준 워크플로 및 승인 경계
- [DESIGN.md](./DESIGN.md) — 1안 브릿지 전체 구조 및 2안 통합 앱 청사진
- [IMPROVEMENTS.md](./IMPROVEMENTS.md) — 1안 운영 갭 & 2안 요구사항 추적기
- [backlog/README.md](./backlog/README.md) — 지정 폴더 백로그 투입 가이드
