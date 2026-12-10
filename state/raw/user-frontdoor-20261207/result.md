# 대표 업무 창구 대시보드 — 결과 (2026-12-08 00:0x KST)

**URL: https://jm-omachy.alpines-goldeye.ts.net:8453/** (Tailscale 연결 기기 전용, Funnel 아님)

- 형태: 업무별 창구 카드 6개 + 서비스 13곳 접속 상태표. 앱·로그인·데이터는 합치지 않았다.
- 소스: `/home/jm/ops/owner-frontdoor/` (server.ts, index.html). 서비스: `owner-frontdoor.service`(사용자 유닛, 127.0.0.1:4391).
- 상태값: 서버가 60초 캐시로 각 서비스 첫 화면에 GET 1회. 로그인 뒤 화면은 확인 대상이 아니다.
- 최종 집계: 열림3 로그인 필요10 응답 없음0
- 화면: 390px·1440px × 라이트·다크 모두 가로 넘침 없음, 카드마다 주 동작 1개, 44px 미만 버튼 0개. 캡처: `qa/`.
- 다른 기기 보기: 127.0.0.1 목적지 3곳은 링크가 아닌 '운영 PC 전용' 표시(루프백 링크 0개). 운영 PC 판별 로직은 화면에서 값을 바꿔 확인했고, 실제 휴대폰 접속으로 확인한 것은 아니다.
- Tailscale 설정: 배포 전후 비교에서 :8453 항목만 추가, Funnel 3줄 동일, Action Hub 200 유지 (`serve-before.txt`, `serve-after.txt`).

## 링크별 실제 브라우저 열기 결과 (세션 없는 새 브라우저, 운영 PC)

| 버튼 | 대상 | 결과 | 대시보드 복귀 |
|---|---|---|---|
| Price 원장 열기 | 127.0.0.1:4382 | 로그인 화면 — price · 나의 AI 세무사 | 복귀 확인 |
| CRM 업무 운영실 | jm-omachy.alpines-goldeye.ts.net:8448 | 로그인 화면 — AI 업무 운영실 | 복귀 확인 |
| 볼타에서 발행·조회 | app.bolta.io | 로그인 화면 — 볼타 | 세금계산서 발행·미수금 관리 | 복귀 확인 |
| 클로브 계산서 조회 | app.clobe.ai | 로그인 화면 — 클로브AI | 복귀 확인 |
| 볼타 개발자센터 | developers.bolta.io | 로그인 화면 — 볼타 | 세금계산서 발행·미수금 관리 | 복귀 확인 |
| 작업지시방 스레드 열기 | blrohq.slack.com | 로그인 화면 — Slack | 복귀 확인 |
| Mail Intelligence 열기 | jm-omachy.alpines-goldeye.ts.net:8451 | 브라우저 재접속 생략(인증 요구 401, 서버 확인값 사용) | — |
| JARVIS 열기 | jm-omachy.alpines-goldeye.ts.net:8444 | 브라우저 재접속 생략(인증 요구 401, 서버 확인값 사용) | — |
| JARVIS (운영 PC) | 127.0.0.1:4173 | 화면 열림 — JARVIS 현황판 | 복귀 확인 |
| Second Brain | 127.0.0.1:8765 | 로그인 화면 — Second Brain | 복귀 확인 |
| Action Hub 열기 | jm-omachy.alpines-goldeye.ts.net | 로그인 화면 — JM-AI Action Hub | 복귀 확인 |
| Ovis 현황 | jm-omachy.alpines-goldeye.ts.net:7317 | 화면 열림 — Ovis | 복귀 확인 |
| Hide 작업 공간 | jm-omachy.alpines-goldeye.ts.net:42561 | 화면 열림 — hide | 복귀 확인 |

## 한계
- 검증 브라우저에는 로그인 세션이 없어, 로그인 이후 업무 화면은 어느 서비스도 확인하지 않았다.
- Mail(:8451)·JARVIS(:8444)는 인증을 요구하는 401 응답만 확인했다. 이전에 거부된 보호 화면은 다시 시도하지 않았다.
- Slack 스레드 링크는 비로그인 상태에서 워크스페이스 로그인 화면으로 갔다. 로그인 상태에서 해당 스레드로 바로 열리는지는 미확인.
- 되돌리기: `tailscale serve --https=8453 off`, `systemctl --user disable --now owner-frontdoor.service`.

## 로그인된 운영 PC 브라우저(대표 Chromium)에서 연 결과 — 2026-12-08 08:3x KST

| 버튼 | 도착 주소 | 결과 |
|---|---|---|
| Price 원장 열기 | http://127.0.0.1:4382/ | 로그인 화면 — price · 나의 AI 세무사 |
| JARVIS (운영 PC) | http://127.0.0.1:4173/ | 화면 열림 — JARVIS 현황판 |
| Second Brain | http://127.0.0.1:8765/ | 로그인 화면 — Second Brain |
| Action Hub 열기 | https://jm-omachy.alpines-goldeye.ts.net/ | 로그인 화면 — JM-AI Action Hub |
| CRM 업무 운영실 | https://jm-omachy.alpines-goldeye.ts.net:8448/login | 로그인 화면 — AI 업무 운영실 |
| 볼타에서 발행·조회 | https://app.bolta.io/workspaces/…/issuance/invoice | 화면 열림 — 볼타 | 세금계산서 발행·미수금 관리 |
| 클로브 계산서 조회 | https://app.clobe.ai/auth/signin | 로그인 화면 — 클로브AI |
| 볼타 개발자센터 | https://developers.bolta.io/integrations | 화면 열림 — 볼타 개발자센터 | 세금계산서 발행·미수금 관리 |
| Ovis 현황 | https://jm-omachy.alpines-goldeye.ts.net:7317/ | 화면 열림 — OmO - 프로젝트 미완성 및 AI봇 문제 진단 - .dori · Ovi |
| Hide 작업 공간 | https://jm-omachy.alpines-goldeye.ts.net:…/ | 화면 열림 — hide |
| 작업지시방 스레드 열기 | https://blrohq.slack.com/ | 화면 열림 — Slack |

- 볼타 2곳은 로그인 상태로 업무 화면까지 열렸다. 그 밖의 로그인 화면은 이 브라우저에 세션이 없다는 뜻이다.
- Slack은 이 브라우저에 로그인돼 있지 않아 스레드 직행은 미확인.
- Mail(:8451)·JARVIS(:8444)는 이번에도 열지 않았다.
- 소스 커밋: /home/jm/ops/owner-frontdoor b3293bb (로컬, 원격 없음, 사용자 이름 autoloop-bridge 를 이 저장소에만 지정).

## 2026-12-08 G001 인수 대조 — 배포됨, 완료 아님

### 브라우저 상태 인벤토리 (로그인 세션 없는 QA 창 기준)

| 브라우저 관찰 결과 | 목적지 | 목적지별 브라우저 확인 시각 |
|---|---|---|
| 사용 가능 — 첫 화면 열림 | Ovis, Hide | 미확인 |
| 로그인 필요 | CRM 로그인 입구, 볼타, 볼타 개발자센터, 클로브, Slack, Action Hub | 미확인 |
| 운영 PC 전용 | Price·Second Brain은 로그인 화면, 로컬 JARVIS는 현황판 열림 | 미확인 |
| 미확인 — 브라우저 재접속 생략 | Mail, 원격 JARVIS | 미확인 |

`qa/click-results.json`의 개별 링크에는 타임스탬프가 없다. 레이아웃 캡처의 시계, 서버 검사 시각, 파일 수정 시각은 브라우저 접속 시각으로 사용하지 않았다. 별도 대표 브라우저에서 관찰한 결과는 위 표와 합산하지 않는다.

- **배포:** 현재 Serve 설정에서 `:8453/`은 `127.0.0.1:4391`로 연결되고, `:8453`에 Funnel은 켜져 있지 않다. 앞선 세션의 ‘미배포’ 보고는 이 결과로 정정한다.
- **C001 (업무별 이동):** `qa/click-results.json`에는 390px·1440px 라이트/다크 각각 카드 6개, 카드별 주 동작 1개, 가로 넘침 없음이 기록되어 있다. 링크 13개 중 11개의 복귀 기록이 있지만 클릭 기록에 화면 폭이 없으므로, 양쪽 폭에서 모든 링크를 확인했다고 볼 수 없다. 1280px 기록도 없다. Mail·JARVIS 보호 화면은 재시도 대상이 아니다.
- **C002 (직접 확인 및 자동 실행 금지):** 현재 `index.html`은 열릴 때 `/api/status`를 호출한다. `server.ts`는 캐시가 없거나 만료된 경우 CRM·Mail을 포함한 서비스 13곳에 GET을 보낸다. 표시 시각은 이 HTTP 검사 시각이지 브라우저 확인 시각이 아니다. 이를 직접 접속 결과로 인정하지 않는다. 기존 증빙을 읽는 동안 페이지나 상태 API를 열지 않았다.
- **운영 PC 제한:** 모의 다른 기기에서 루프백 링크 0개라는 증빙은 있다. 운영 PC 판별 자체는 화면 폭이 아닌 요청 주소에 의존한다. 휴대폰 실기기에서 확인했다는 뜻은 아니다.
- **주 버튼과 상태 불일치:** `qa/dash-iphone-14-dark-other-device.png`와 `qa/dash-desktop-1440-light-other-device.png`에서 ‘거래·원장 확인’의 주 버튼은 CRM, Price는 ‘운영 PC 전용’이다. 그런데 `index.html`의 `render()`는 배지를 실제 주 버튼(`first`)이 아닌 고정된 첫 서비스(`job.use[0]`, Price)로 계산한다. 수정 후 CRM 버튼과 CRM 배지가 같은 브라우저 확인 기록을 쓰는지 확인해야 한다.
- **남은 검증:** 페이지 열람에서 자동 서비스 요청을 분리하고 브라우저 증빙이 없는 값은 ‘미확인’으로 표시해야 한다. 이후 허용된 링크만 화면 폭별로 열고 복귀를 기록한다. G001의 SDK 원장에는 완료를 기록하지 않았다.

## 통합 대시보드 재구성 — 2026-12-09 07:5x KST

대표 정의("링크 제공이 아니라 모든 제품의 정보를 보고, 세부는 클릭해 접근")에 맞춰 다시 만들었다. 주소는 그대로 https://jm-omachy.alpines-goldeye.ts.net:8453/ .

- 구성: '확인이 필요한 것' 요약 + 정보 패널 6개(재무, 대장 검토, 세금계산서, 메일, 지식, 에이전트) + 서비스 접속 상태표. 패널마다 핵심 수치, 내역, 기준 시각, 출처, 해당 제품으로 가는 버튼.
- 출처: 일일 보고 전용 동기화 보고서(Price·CRM), 오모냥 스레드 조회 기록, 볼타 테스트 발행 기록, Mail/Second Brain/JARVIS/Ovis/Hide 상태 API, Action Hub 오늘 요약(로컬 API 키로 GET만), hc 터미널 목록, systemd 타이머 상태. 모두 읽기 전용. Price·CRM·Mail에는 로그인하지 않는다.
- 미확인으로 표시한 것: 볼타 운영 발행 내역, 클로브 내역, 메일 본문·건수. 서버가 읽을 승인된 경로가 없다.
- 접속 제한: tailscale serve의 사용자 헤더가 대표 계정이거나 운영 PC일 때만 응답. 확인: 로컬 200, 다른 기기 위장 403, 다른 사용자 헤더 403, tailnet 주소 200.
- 화면 확인(실제 브라우저, 게시 주소): 390px·1440px × 라이트·다크에서 패널 6개·수치 23개·요약 6건 표시, 가로 넘침·글자 잘림·44px 미만 버튼 0. '더 보기' 6→17행 펼침, 요약 항목 클릭 시 해당 패널로 이동, 다른 기기 보기에서 루프백 링크 0·'운영 PC 전용' 3. 캡처와 수치: `qa2/`.
- 대시보드가 드러낸 사실: CRM·Price 일일 동기화 타이머가 꺼져 있고 마지막 실행은 12/07 07:00 실패 종료. 12/08·12/09 보고서 없음. 타이머는 건드리지 않았다.
- 한계: 실제 휴대폰 접속은 미확인. 검토 패널은 12/08 08:36 조회 기록 기준이며 자동 갱신되지 않는다. 볼타 패널도 12/07 실행 기록 기준.
