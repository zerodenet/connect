#!/bin/sh
set -eu

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
gui_root=${ZNET_GUI_ROOT:-"$repo_root/../../rust/gui"}
node_bin=${NODE_BIN:-node}
browser=${ZNET_ACCEPTANCE_BROWSER:-"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
playwright_entry="$gui_root/node_modules/@playwright/test/index.mjs"

node_bin=$(command -v "$node_bin")
test -x "$node_bin"
test -x "$browser"
test -f "$playwright_entry"

major=$($node_bin -p 'Number(process.versions.node.split(".")[0])')
if [ "$major" -lt 20 ]; then
  echo "Connect management acceptance requires Node.js 20 or newer" >&2
  exit 1
fi

stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
python3 "$repo_root/scripts/prepare_znet_app.py" --out "$stage" --version "0.0.3-dev.1"
ZNET_PLAYWRIGHT_ENTRY="$playwright_entry" \
CONNECT_MANAGEMENT_PAGE="$repo_root/znet-sink/ui/management.html" \
CONNECT_MANAGEMENT_STYLE="$repo_root/znet-sink/ui/style.css" \
CONNECT_MANAGEMENT_SCRIPT="$stage/ui/manage/page.js" \
ZNET_ACCEPTANCE_BROWSER="$browser" \
  "$node_bin" "$repo_root/tests/acceptance/znet_management.mjs"
