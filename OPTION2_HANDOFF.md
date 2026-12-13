# Option 2 통합 앱 업스트림 이관 & 요구사항 명세 (`OPTION2_HANDOFF.md`)

> **목적**: Option 1 브릿지(`/home/jm/autoloop`) 24시간 실운영에서 검증·누적된 `GAP-001`~`GAP-017`([IMPROVEMENTS.md](./IMPROVEMENTS.md))을 **Option 2 단일 통합 앱(Doriterm + Hide + Ovis 통합 코어)** 개발팀이 바로 착수할 수 있는 **구체적 업스트림 티켓 5종**으로 정리한 이관 명세입니다.
>
> - **작성 시점**: `2026-12-13`
> - **기준 브릿지**: `autoloop-bridge` (`https://github.com/whelp99-code/autoloop`)
> - **연계 문서**: [DESIGN.md](./DESIGN.md) · [PROJECT_MAP.md](./PROJECT_MAP.md) · [IMPROVEMENTS.md](./IMPROVEMENTS.md)

---

## 1. Option 1에서 이미 해결(브릿지 완료) vs Option 2 업스트림 잔여 범위

| 축 | Option 1 (`autoloop-bridge`) 완료 내역 | Option 2 업스트림에서 근본 해결할 것 |
| --- | --- | --- |
| **제어 평면** | `src/control-plane.ts` (`bun run runtime`) 단일 JSON 스키마 집계 | `herdr` + `herdr-core` + `hide-holder` 3개 PTY 슈퍼바이저를 단일 코어 바이너리로 통합 |
| **헤드리스 미션** | `src/mission.ts` (`bun run mission`) SQLite DAG 3단계 미션 (`clients=0` 지원) | Hide 업스트림 자체의 `hide mission create`를 Electron/브라우저 렌더러(`clients > 0`)에서 분리 |
| **권한 & 메모리** | `toolHomeDir` 분리(`GAP-008`), SQLite FTS5 + `knowledge/*.md` 자체 영속화 | 브라우저 클릭 없는 로컬 systemd 서비스 ACL 토큰 발급 + `Act` 외부 도구의 Project Memory API 개방 |
| **훅/환경 격리** | `src/sandbox.ts` (`buildWorkerSandboxEnv`)로 부모 훅 환경변수 차단 | 전역 `~/.claude/settings.json`·`~/.codex/hooks.json` 변조 제거, 세션별 XDG/훅 인젝션 |
| **내구성 큐·GC** | SQLite WAL 원장 + 좀비 run 정리 + `src/worktree-gc.ts` 시간당 GC | 통합 코어 내장 내구성 워크큐·웹훅/크론 스케줄러·자동 워크트리 GC |

---

## 2. Option 2 업스트림 개발 티켓 5종

### OPT2-01 · 단일 PTY 코어 및 세션 슈퍼바이저 통합 (`GAP-004`, `GAP-009`, `GAP-010`, `GAP-017`)
- **문제**: 현재 `herdr`(0.9.5), `herdr-core`(`hc` 0.1.22), `hide-holder` 3개의 PTY 슈퍼바이저가 공존하며, 레거시 봇 워치독이 UI 패인 좌표(`w14:p4` 등)에 하드코딩되어 패인 재할당 시 드리프트가 발생함.
- **요구사항**:
  1. `herdr-core` 기반 단일 PTY 데몬에서 인터랙티브 UI 탭, 상시 봇 세션, 헤드리스 자율 워커를 통합 관리.
  2. 패인 좌표 대신 **불변 논리 세션 ID**(예: `bot:dori`, `bot:omonyang`, `hub:autoloop`)로 라우팅 및 헬스체크.
  3. `systemd` `sd_notify` 준비 신호 및 `/healthz` 엔드포인트 제공 (`GAP-006`).
- **완료 기준(AC)**:
  - `systemctl --user restart` 후 모든 상시 봇이 동일 논리 ID로 재부착.
  - `bun run runtime` 없이 단일 데몬 RPC 1회 호출로 전체 세션·헬스 조회 가능.

### OPT2-02 · 헤드리스 데몬 사전 인가 ACL & `HIDE_STATE_DIR` 고정 (`GAP-001`, `GAP-002`, `GAP-008`)
- **문제**: 로컬 24시간 데몬도 브라우저 `Settings > External tools` 수동 클릭 승인이 필요하고(`GAP-001`, 803회 관측), `cwd`가 등록된 체크아웃이 아니면 CLI가 `checkout_not_registered`로 거부함(`GAP-002`).
- **요구사항**:
  1. 호스트 셋업 시 파일/소켓 기반 스코프 토큰(`view` / `act` / `admin`)을 헤드리스 발급.
  2. 모든 CLI/RPC 명령에 `--workspace` / `--project` 명시적 스코프 지원 (`cwd` 결합 제거).
  3. 명시된 `HIDE_STATE_DIR`을 `HOME` 일치 여부와 무관하게 최우선 존중 (`GAP-008`).
- **완료 기준(AC)**:
  - 브라우저 클라이언트 0개(`clients 0`) 환경에서 새 호스트 프로비저닝 → `act` 권한 획득 → 임의 디렉터리에서 워크스페이스 제어까지 무클릭 통과.

### OPT2-03 · 렌더러 비의존 헤드리스 미션 & 외부 도구 Project Memory API (`GAP-011`, `GAP-014`)
- **문제**: `clients 0`일 때 `hide mission create`가 `mission_projects_loading` / `renderer_unavailable`로 실패(`GAP-014`, 17회)하며, `Act` 외부 도구의 `hide memory add/search`가 `access_needs_agent`로 거부됨(`GAP-011`).
- **요구사항**:
  1. 프로젝트 로더와 미션 상태 머신을 데몬 코어(`hided`)로 이동해 UI 렌더러 없이 `mission create/plan/start/close` 100% 동작.
  2. `Act` 스코프 제어 평면 토큰이 패인 에이전트를 띄우지 않고도 Project Memory 읽기/쓰기 API를 직접 호출 가능.
- **완료 기준(AC)**:
  - `clients 0` 상태에서 `mission create → worker spawn → cross-model verify → close` E2E 통과.
  - 외부 제어 평면에서 `memory add` 후 즉시 `memory search`로 조회 성공.

### OPT2-04 · 워커 단위 훅/환경 샌드박싱 (`GAP-003`)
- **문제**: 호스트 설치 스크립트가 전역 `~/.claude/settings.json` 및 `~/.codex/hooks.json`을 직접 수정하여 헤드리스 워커와 인터랙티브 세션 간 훅 충돌 유발.
- **요구사항**:
  1. 전역 사용자 설정 파일 변조 금지; 스폰되는 자식 세션의 환경변수/임시 XDG 디렉터리로만 훅 주입.
  2. 워커 스폰 시 부모 세션 식별자(`HIDE_PANE_ID`, `CLAUDECODE`, `CODEX_THREAD_ID` 등) 기본 제거 (현재 `autoloop/src/sandbox.ts` 규격과 호환).
- **완료 기준(AC)**:
  - 동일 호스트에서 인터랙티브 세션과 헤드리스 워커 4개를 동시 실행해도 훅 이벤트 교차 오염 0건.

### OPT2-05 · 통합 OpenRPC 제어 프로토콜 & 내장 워크큐 (`GAP-005`, `GAP-007`, `GAP-012`~`GAP-016`)
- **문제**: CLI 하위 명령마다 `--json` 지원 여부가 불일치하고(`GAP-007`), 스폰 에러(`agent_trust_failed`, `agent_name_taken`, `native_identity_unavailable`)가 구조화된 에러 코드 없이 문자열로 반환됨.
- **요구사항**:
  1. `hc schema`(OpenRPC 1.3.2) 스타일의 단일 타입드 JSON-RPC 스키마로 모든 제어·스폰·미션·메모리 API 통일.
  2. 모든 에러에 표준 `error.code` + `error.retryable: boolean` 포함.
  3. 5개 봇에 분산된 작업 큐(`dinobot`, `dori`, `omonyang`, `autoloop`, `hide`)를 통합 코어의 단일 SQLite WAL 워크큐·리스·중복제거 엔진으로 수렴.
- **완료 기준(AC)**:
  - 모든 CLI/RPC 명령이 일관된 JSON 스키마와 표준 에러 코드 반환.
  - `autoloop-bridge`의 `src/store.ts` + `src/orchestrator.ts` 계약을 코어 모듈로 직접 이식 가능.
