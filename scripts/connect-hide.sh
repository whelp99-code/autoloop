#!/bin/bash
set -euo pipefail
echo "=== Hide Web UI 접속 주소 확인 ==="
/home/jm/hide-trial/connect.sh
echo ""
echo "=== 현재 외부 도구 연결 상태 (toolHomeDir: /home/jm/autoloop/state/hide-tool-home) ==="
cd /home/jm/autoloop && bun run setup-hide
echo ""
echo "재승인/신규 요청이 필요한 경우:"
echo "  cd /home/jm/autoloop && bun run setup-hide --request"
echo "  그 다음 Hide Web UI > Settings > External tools 에서 Act 승인"
