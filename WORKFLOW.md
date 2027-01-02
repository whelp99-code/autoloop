# AI-Based Operating Workflow (`jm-omachy` / `autoloop`)

이 문서는 대표가 **모바일/맥북/데스크톱 어디서나 단일 AI 입구(Doriterm `autoloop-hub`)**를 통해 5대 제품(JARVIS, Second Brain, Mail Intelligence, AI CRM, AI 세무사 Price)과 자동화 봇(Dori, Omonyang, Dinobot, Gajaegun, Superdori)을 **안정적·투명하게 운영**하는 표준 워크플로입니다.

---

## 1. 단일 제어 평면과 역할 분담

| 계층 | 구성 요소 | 맡는 일 | 건드리면 안 되는 것 |
| --- | --- | --- | --- |
| **단일 대화 입구** | Doriterm (`https://app.doriterm.com`, iPhone PWA 포함) -> `autoloop-hub` (`hc`) | 대표의 자연어 지시 접수, 빠른 조회, DAG 작업 위임, 결과·링크 보고 | 허브 터미널에서 무거운 장기 빌드를 직접 blocking 실행 |
| **24시간 데몬** | `autoloop-bridge.service` (`/home/jm/autoloop`) | 60초 주기로 GitHub 9개 레포 스캔, 백로그 인박스 소비, Ovis/헬스 15개 타깃 감시·복구 | 대표 승인 없이 `git push`, PR 자동 머지, 운영 DB 변조 |
| **구현 실행 평면** | Hide (`hided`, `connected_act`, `--kind codex`) | 등록된 레포의 격리 worktree 코드 수정·구현 작업 | 미등록 경로/운영 디렉터리 직접 수정 |
| **리서치·검증 평면** | Doriterm `hc` 워커 (`autoloop-triage`, `autoloop-reviewer`, `autoloop-fixer`) | 코드/이슈 분석, 독립 재검증(`verify`/테스트), 다중 레포 조율 | 검증 없이 통과 주장 |
| **기존 Slack 운영 봇** | Ovis (`herdr` `0.9.5`) 위 Dori(`wW:p1`), Omonyang(`w14:p2`), Dinobot(`wG:p1`), Gajaegun(`w2:p1`), Superdori(`w11:p1`) | Slack 채널 상시 응답 및 기존 RPC/인박스 처리 | `herdr` 세션 임의 종료·재배치 금지 (`bot-session-guard`와 충돌 방지) |

---

## 2. 요청 라우팅 규칙 (`autoloop-hub` 실행 기준)

### Tier 0 — 빠른 조회 / Q&A (인라인 즉시 처리 + 1초 기록)
- **대상**: 서비스 상태(`systemctl`/`curl`), `git status`/`gh pr list`, 로그/리포트 확인, 아키텍처·운영 질문처럼 **파일·설정·프로세스를 바꾸지 않는 읽기 작업**.
- **절차**:
  1. 필요한 명령으로 직접 사실 확인.
  2. 답변 후 반드시 RAW/지식에 1줄 기록:
     ```bash
     bun run /home/jm/autoloop/src/index.ts log-turn \
       --title "<짧은 제목>" \
       --summary "<확인된 사실 1줄 요약>" \
       [--repo <owner/repo>]
     ```

### Tier 2 — 실행 / 변경 / 검증 (강제 DAG 파이프라인 `ask --sync`)
- **대상**: 코드/설정/테스트 수정, 커밋·브랜치·PR 작업, 서비스 배포/재시작, 다중 레포 작업, 무거운 빌드/테스트 검증, 혹은 추적 가능한 리포트(`/home/jm/autoloop/state/reports/<id>.md`)가 필요한 모든 작업.
- **절차**:
  1. 백로그 또는 직접 요청을 단일 DAG로 실행하고 완료 JSON이 올 때까지 대기 (중간 워커 폴링 금지):
     ```bash
     bun run /home/jm/autoloop/src/index.ts ask "<명확한 목표와 완료 기준>" --sync
     ```
  2. `ask` 내부 동작:
     - AI 플래너가 DAG 단계(`research`/`implement`/`verify` 등)를 생성.
     - 등록된 레포의 `implement` 단계는 **Hide**(`connected_act`) 격리 worktree로 우선 라우팅(실패/미등록 시 `hc` 폴백).
     - `research`/`review`/`verify` 단계는 **Doriterm `hc`** 워커로 실행.
     - 실행 결과를 `/home/jm/autoloop/state/raw/` -> `state/reports/<id>.md` -> `knowledge/`(SQLite FTS5)로 자동 증류.
  3. 완료 JSON의 `parent.evidencePath`를 읽어 실제 통과/실패 사실만 대표에게 보고.

### Tier B — 비동기 24시간 인박스 투입
- 맥북이나 스크립트에서 파일만 떨어뜨려 60초 데몬이 자동 처리하게 하려면 `/home/jm/autoloop/backlog/inbox/goal-<이름>.md` 생성.

---

## 3. 자동 실행 vs 대표 승인 경계

| 범주 | AI 자율 실행 가능 | 반드시 대표 사전 승인(또는 명시적 위임) 필요 |
| --- | --- | --- |
| **조회·진단** | 헬스체크, 로그 조회, `gh`/Notion 읽기 스냅샷, `doctor`, `status`, `knowledge search` | — |
| **격리 개발·PR 자동 개선** | `git worktree` 분기 생성, Hide Mission Conductor 기반 실패 CI/충돌/미해결 리뷰 수정(`hideMissionForPrFix=true`), 단위/통합 테스트, `autoPush=true` 기반 **열린 PR 브랜치 한정 Non-force push**(PR당 24h 최대 2회 상한) *(2026-12-07 대표 승인)* | `main`/`master` 등 기본 브랜치 직접 push, force-push·rebase, PR 본문 외 대외 발송, 한도 초과 PR 무한 재수정 |
| **이슈 자동 구현** | 승인 경계(아래 대외·재무·보안, Notion, 권한·계정·키, 운영 시작·백업·배포)에 걸리지 않는 열린 이슈 전부를 Hide 진행자가 `autoloop/issue-<번호>` 새 브랜치에서 구현·검증 → 새 브랜치 non-force push(에이전트) → 브리지가 원격 브랜치의 새 커밋을 확인한 뒤 `Closes #<번호>` ready PR 생성·이슈 댓글 → 아래 Fail-closed 관문으로만 머지. 이미 해결된 이슈는 브리지가 근거 댓글과 함께 종료. (Hide 에이전트 토큰에는 이슈·PR 쓰기 권한이 없어 GitHub 쓰기는 브리지가 맡음) 환경 실패는 6시간 뒤 최대 3회 재시도 *(2026-12-10 대표 지시 "모두 자동으로 처리되게")* | 경계에 걸린 이슈·PR(제목·라벨 자동 분류 + 구현 중 발견 시 `BLOCK - owner decision`)은 `[대표 결정]` 항목으로만 기록하고 구현·push·머지하지 않음. `[DEFERRED]`·`wontfix`·`on-hold` 라벨 이슈는 건너뜀 |
| **안전한 초안 PR** | 경계 분류에 걸리지 않고 홀드 표시가 없는 초안 PR을 로컬 검증·CI 통과 확인 후 `gh pr ready`로 올려 머지 관문에 넘김 *(2026-12-10 대표 지시)* | `[시험]`/`Draft:`/`## HOLD`/`병합하지 말 것`/`초안으로 유지` 표시가 있는 초안 |
| **PR 검증·머지** | `github.autoMerge=true` 기반 **Fail-closed 검증 통과 PR 자동 머지** (`CLEAN`·체크 전수 통과·미해결 리뷰 0건·Codex/AI 리뷰 `PASS`·설정된 로컬 테스트 통과·Draft/시험/병합금지·현재 커밋 반려 미표시·`--match-head-commit` 일치 시) *(2026-12-06 대표 승인)* | 검증 미통과 PR, 실패/대기 체크 PR, 미해결 스레드 존재 PR, `[시험]`/`Draft:`/`## HOLD`/`병합하지 말 것` 등 보류 지시 PR 임의 해제·머지, force/admin 우회 머지 |
| **로컬 운영 반영** | 사전 검증+롤백 포인트 확보 후 `autoloop-bridge`, `second-brain-web`, 검증된 `authority` 릴리스/서비스 재시작 *(2026-12-05 운영 반영 승인 기반 유지보수 범위 내)* | DB 스키마 파괴적 변경, 과거 데이터 삭제/덮어쓰기, 미검증 코드 무백업 반영 |
| **대외·재무·보안** | — | Slack 공개 채널 선제 발송, 실제 이메일 발송(`Mail.Send`), 실제 세금 신고/결제, Notion 원장 임의 수정, 시크릿/키 외부 출력 및 키 로테이션 |

### 모든 운영 배포의 불변 4단계 (Rollback-First)
1. **사전 스냅샷**: 현재 `current` 심볼릭 링크/커밋 SHA/드롭인 설정과 DB 백업 경로를 기록.
2. **격리 검증**: 대상 커밋·패치 세트를 격리 디렉터리에서 빌드 및 `verify`/게이트 통과 확인.
3. **원자적 전환 + 재시작**: 불변 릴리스 디렉터리 생성 후 `current` 전환 및 해당 유닛만 재시작.
4. **즉시 사후 검증**: `/health`·`/ready` HTTP 상태, systemd `active` 상태, `product-read-check` 결과를 재실행해 확인 (실패 시 즉시 1단계 포인터로 복구).

---

## 4. 5대 제품 및 접속·헬스 기준

| 제품 | 로컬 포트 / 서비스 | 원격 Tailscale URL (`jm-omachy`) | 현재 운영 원칙 / 주의사항 |
| --- | --- | --- | --- |
| **JARVIS (Control Center)** | `127.0.0.1:4173` (`jm-jarvis`, `jm-jarvis-dashboard`) / 게이트웨이 `:4176` (`jm-jarvis-phone-gateway`) | `https://jm-omachy.alpines-goldeye.ts.net:8444/` | `jarvis-svc` 권한 불변 릴리스(`authority/current`)로만 운영 |
| **Second Brain** | `127.0.0.1:8765` (`second-brain-web.service`) + `sb`/`mcp` 소켓 | 로컬 루프백(웹 API) / Tailscale 필요 시 인증 프록시 경유 | `/health`(`200`)뿐 아니라 `/ready`(`200`, `status=ready`)까지 확인. `config.toml` 접근권한 및 키 관리 준수 |
| **Mail Intelligence** | `127.0.0.1:3010` (`mail-intelligence.service`) | `https://jm-omachy.alpines-goldeye.ts.net:8451/` | 원격 `main`과 불변 릴리스 일치 확인. `Mail.Send`는 인간 승인 게이트(`human-approved-mail-send`) 유지 |
| **AI CRM (core5)** | API `:4312`, Web `:4313` (`core5-api`, `core5-web`) + `core5-notion-daily-sync` | `https://jm-omachy.alpines-goldeye.ts.net:8448/login` (API `:8449`) | `core5-notion-daily-sync`는 report-only(Notion 무쓰기). 미확인 매입일(`3e933ddb…`)은 원장 임의 수정 대신 보정본·오버라이드 기준 명확화 |
| **AI 세무사 Price** | `127.0.0.1:4382` (`price-api.service`) | (로컬 전용, 필요 시 프록시 경유) | `mode=validation`, `live_filing=false` (**실제 세무 신고·납부 불가, sandbox 검증 전용**). 릴리스 디렉터리·venv 정합성 유지 |
| **Review UI / Action Hub** | `:4174` / `:8787` | `:8450` / `/` (기본 포트) | — |

---

## 5. 일일·수시 점검 명령

```bash
cd /home/jm/autoloop
bun run doctor        # autoloop, hc, Hide, Ovis, systemd 전체 정밀 진단
bun run status        # 최신 요약 상태 확인
bun run hub status    # Doriterm 단일 입구(autoloop-hub) 세션 확인
bun run ovis status   # Ovis 봇 5종 라이브 상태 확인
bun run test          # 브릿지 자체 회귀 테스트
systemctl --user start product-read-check.service && \
  cat /home/jm/.local/state/product-read-check/last.json
```
