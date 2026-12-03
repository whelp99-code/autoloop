# autoloop-bridge (`/home/jm/autoloop`)

**Hide (UI/Mission 협업) + Doriterm/`hc` (`herdr-core` 24시간 지속 실행)** 병렬 1안 아키텍처를 구현한 전용 24시간 자율 실행/협업 워크스페이스입니다. 동시에 운영 중 발견되는 불편사항과 한계를 `IMPROVEMENTS.md`와 SQLite에 누적 기록해 추후 **2안(통합 앱)** 개발 요구사항으로 연결합니다.

## 포함된 3개 트랙

1. **Track 1 — GitHub PR / Issue / CI 자동 점검·수정** (`src/tracks/github.ts`)
   - 감시 대상 9개 저장소(`second-brain-app`, `jm-omo`, `dori`, `ai-crm-project-manager`, `mail-intelligence`, `price-ai-tax`, `Orca-JARVIS`, `gajae-code`, `tether-macos`)
   - 실패한 체크/충돌 PR·메인 CI 실패·신규 이슈를 SHA 기반 중복 제거로 큐잉하고 격리된 `git worktree`(`state/worktrees/`)에서 테스트·점검 실행
   - 무단 자동 머지/강제 푸시 금지 (`autoPush=false`, `autoMerge=false`)
2. **Track 2 — Slack / 지정 폴더 백로그 자동 처리** (`src/tracks/backlog.ts`)
   - 지정 폴더 `/home/jm/autoloop/backlog/inbox/` (`.md` / `.json`) 자동 수거 → `in_progress/` → `done/` 또는 `blocked/`
   - Slack 읽기 전용(`conversations.history` 태그 백로그 `[autoloop]`, `[auto-task]`, `#autoloop`) + `dinobot`/`dori`/`omonyang`/`second-brain` 장기 미처리 큐 관찰
3. **Track 3 — 서버 / 봇 헬스체크 & 안전 자동 복구** (`src/tracks/health.ts`)
   - `hided.service`, `hide-tailscale-proxy.service`, `doriface-host.service`, `herdr-core` 소켓, `herdr.service`, `dinobot`(`/healthz`), `dinobot-ingress`, `dori-slack-watch`, `omonyang-slack-listen`, `company-controller` 점검
   - 연속 2회 실패 후 재시작, 30분 내 최대 3회 제한, 120초 쿨다운, `recovery*.disabled` 센티널 파일 준수

## 주요 명령

```bash
cd /home/jm/autoloop
bun run doctor            # hc / Hide / 모든 헬스 타깃 즉시 진단
bun run setup-hide        # Hide 외부 접근 상태 확인 (--request 붙이면 승인 요청 전송)
bun run tick --force-github  # 전체 1사이클(헬스+백로그+GitHub+워커실행+리포트) 수동 실행
bun run status            # 최신 상태 보고서(state/latest-status.md) 출력
bun run enqueue --title "작업제목" --command "echo ok"
bun run gap list          # 누적 보완사항(IMPROVEMENTS.md / SQLite) 조회
bun test                  # 전체 단위 + 실제 hc 통합 테스트 실행 (tests/)
```

## Hide 연동 승인(선택 — 1회 UI 클릭)

- `hide status`는 연결되어 있으나, `hide` CLI 외부 도구 권한(`hide access`)은 Hide Web UI (`Settings > External tools`)에서 1회 `Approve (Act)` 승인이 필요합니다.
- 승인 전에도 모든 24시간 워커는 **`hc` (`herdr-core`)** 백엔드로 정상 가동되며, 승인 완료 즉시 `HideAdapter`가 자동으로 활성화됩니다.

## 관련 문서

- [DESIGN.md](./DESIGN.md) — 1안 브릿지 구조 및 2안 통합 앱 아키텍처 청사진
- [IMPROVEMENTS.md](./IMPROVEMENTS.md) — 실시간 동기화되는 1안 보완사항 & 2안 반영 리스트
- [backlog/README.md](./backlog/README.md) — 지정 폴더 백로그 투입 가이드
