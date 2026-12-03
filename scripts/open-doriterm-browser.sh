#!/bin/bash
set -euo pipefail
PROFILE_DIR="/home/jm/autoloop/state/doriterm-browser-profile"
echo "Launching Chromium with paired Doriterm E2EE profile (EE4160DD): $PROFILE_DIR"
exec /usr/bin/chromium --user-data-dir="$PROFILE_DIR" "https://app.doriterm.com/"
