#!/usr/bin/env sh
cd "$(dirname "$0")" || exit 1
BUNDLED_NODE="/Users/macbook/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node"

if command -v node >/dev/null 2>&1; then
  NODE_BIN="node"
elif [ -x "$BUNDLED_NODE" ]; then
  NODE_BIN="$BUNDLED_NODE"
else
  echo "Node.js is required to run MyVote."
  echo "Install Node.js 18 or newer, then run this file again."
  exit 1
fi

"$NODE_BIN" server.js
