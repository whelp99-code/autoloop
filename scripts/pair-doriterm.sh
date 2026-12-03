#!/bin/bash
set -euo pipefail
STATE_DIR="/home/jm/.local/state/doriface-host"
echo "=== 1. Doriterm MCP 켜기 ==="
/home/jm/.local/bin/doriface-host mcp on --state-dir "$STATE_DIR"
/home/jm/.local/bin/doriface-host mcp status --state-dir "$STATE_DIR"
echo ""
echo "=== 2. https://app.doriterm.com 에서 아래 QR/코드로 페어링 ==="
exec /home/jm/.local/bin/doriface-host pair --state-dir "$STATE_DIR"
