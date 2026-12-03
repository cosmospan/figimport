#!/bin/bash
# Double-click to start the URL to Design capture server (keep the window open while using the plugin).
cd "$(dirname "$0")/server" || exit 1
echo "== URL to Design: capture server =="

if ! command -v node >/dev/null 2>&1; then
  for p in /opt/homebrew/bin /usr/local/bin "$HOME/.volta/bin"; do [ -x "$p/node" ] && export PATH="$p:$PATH"; done
  [ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh"
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Install the LTS version from https://nodejs.org, then double-click this file again."
  read -n 1 -s -r -p "Press any key to close."; exit 1
fi
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$NODE_MAJOR" -lt 18 ]; then echo "Node $NODE_MAJOR is too old (need 18+)."; read -n 1 -s -r; exit 1; fi

# Reuse installed Google Chrome so nothing extra needs downloading
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
if [ -x "$CHROME" ]; then export CHROME_PATH="$CHROME"; fi

if [ ! -d node_modules/playwright ] || [ ! -d node_modules/sharp ]; then
  echo "Installing dependencies (first run only, about a minute)..."
  npm install --ignore-scripts --no-audit --no-fund || { echo "npm install failed."; read -n 1 -s -r; exit 1; }
fi
if [ -z "$CHROME_PATH" ]; then
  echo "Google Chrome not found; downloading Playwright's Chromium..."
  npx playwright install chromium || { echo "Chromium download failed."; read -n 1 -s -r; exit 1; }
fi

if lsof -iTCP:8787 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Something is already running on port 8787 (maybe this server). Nothing to do."
  read -n 1 -s -r -p "Press any key to close."; exit 0
fi
echo ""
echo "Server running at http://localhost:8787  -- leave this window open, press Ctrl+C to stop."
echo ""
node server.js
