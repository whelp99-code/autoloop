# Option 1 Bridge → Option 2 Integrated App Blueprint (`DESIGN.md`)

## 1. Option 1 Unified Architecture (Doriterm Hub + `autoloop` + Hide + Ovis)

핵심 원칙:
- **단일 입구(Single Entry)**: 도리텀(`app.doriterm.com` / `hc`)에 24시간 상주하는 `autoloop-hub` + `autoloop-bridge` 데몬
- **새 작업/자율 실행**: 도리텀(`hc`) 워커 & Hide(`:42561`) 협업 UI
- **기존 상시 Slack 봇(`도리·오모냥·디노봇·가재군·슈퍼도리`)**: 기존 `systemd` 가드 보호를 위해 Ovis(`herdr`)에 그대로 유지하고 `HerdrBridgeAdapter`로 브릿지 연결

```text
  [Operator Single Entry]                 [24h Automated Triggers]
   Doriterm app.doriterm.com              GitHub (9 repos) / Folder inbox
     └─ autoloop-hub (hc)                   Slack read-only / Health probes
              │                                        │
              └───────────────┬────────────────────────┘
                              ▼
             [autoloop-bridge (/home/jm/autoloop)]
             - SQLite WAL (DAG + Leases + FTS5 Knowledge)
             - RAW Archive (state/raw/) -> knowledge/
             - Gap Tracker (IMPROVEMENTS.md)
        ┌─────────────────────┼─────────────────────┐
        ▼                     ▼                     ▼
 [Doriterm (`hc`)]     [Hide (`hided`)]     [Ovis (`herdr` 0.9.5)]
 - 24h 워커/AI 실행    - Mission/Diff UI    - 기존 운영 봇 유지
 - Goal DAG 서브태스크 - hide memory 미러링 - Read-only 감시 + 안전 전달
```

---

## 2. Safe Boundaries & Guardrails

- **Goal & GitHub**: 격리 `git worktree`에서만 코드 실행/검증, `autoPush=false`, `autoMerge=false`, 완료 후 읽기 전용 워크트리 자동 정리.
- **Slack & Ovis**: `readOnly=true`, `postReplies=false`; Ovis 패인 전송(`ovis send`)은 `--confirm` 필수 및 감시 전용 모드 우선.
- **Health**: `recovery*.disabled` 센티널 준수, 연속 2회 실패 후 재시작, 30분당 최대 3회 + 120초 쿨다운, Ovis 레거시 봇(`autoRestart: false`)은 `omonyang-recovery`와 충돌 금지.

---

## 3. Option 2 Unified App Roadmap

[IMPROVEMENTS.md](./IMPROVEMENTS.md)의 `GAP-001`~`GAP-009`를 기반으로 향후 단일 통합 앱 설계 시 아래를 코어에 통합합니다:

1. **Unified PTY + Session Supervisor (`GAP-004`, `GAP-006`, `GAP-009`)**: Ovis(`herdr`), Doriterm(`hc`), `hide-holder`를 단일 코어로 통합.
2. **Pre-authorized Daemon ACL (`GAP-001`, `GAP-002`, `GAP-008`)**: 브라우저 창(`clients 0`) 없이 헤드리스 서비스 권한 토큰 및 다중 워크스페이스 지원.
3. **Per-Worker Hook/Env Isolation (`GAP-003`)**: 전역 `~/.claude`/`~/.codex` 훅 오염 제거.
4. **Native Goal DAG + RAW/Knowledge Store (`GAP-005`)**: Goal 분해·GitHub·Slack·Health·RAW 아카이브·FTS5 지식을 단일 코어 DB에 내장.
5. **Typed OpenRPC Control Plane (`GAP-007`)**: 모든 제어를 일관된 JSON-RPC 스키마로 통일.
