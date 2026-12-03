# Autoloop Designated Folder Backlog

이 폴더는 **Track 2 (지정 폴더 백로그 자동 처리)**의 파일 기반 큐입니다.

## 폴더 구조

- `inbox/` — 새 작업(`.md` 또는 `.json`)을 넣으면 1분 내 오케스트레이터가 자동 수거합니다.
- `in_progress/` — 수거되어 실행 중인 작업(Maildir 방식 원자 이동).
- `done/` — 완료된 작업(영수증은 `/home/jm/autoloop/state/receipts/`에 저장).
- `blocked/` — 실패 초과 또는 수동 판단이 필요한 보류 작업.

## 작업 파일 형식 예시

### Markdown (`inbox/fix-check.md`)
```markdown
---
title: Verify jm-omo test suite
repo: whelp99-code/jm-omo
priority: 80
cwd: /home/jm/orca/projects/jm-omo
command: bun test
---
Run tests cleanly and archive verification receipt.
```

### JSON (`inbox/custom-task.json`) 또는 CLI
```bash
bun run /home/jm/autoloop/src/index.ts enqueue \
  --title "Check local health" \
  --command "systemctl --user is-active hided"
```
