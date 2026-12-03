#!/bin/bash
set -euo pipefail
echo "=== Hide Web UI 접속 주소 확인 ==="
/home/jm/hide-trial/connect.sh
echo ""
echo "Hide 웹 UI를 브라우저에서 연 뒤 아래 명령으로 외부 도구 승인을 요청하고 Settings > External tools에서 Act 승인하세요:"
echo "  cd /home/jm/autoloop && bun run setup-hide --request"
