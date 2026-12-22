#!/usr/bin/env bash
# Holt nur das neueste Update (ohne zu starten). Danach Panel neu starten.
cd "$(dirname "$0")" || exit 1
alt=$(git rev-parse HEAD)
git pull --ff-only || { echo "⚠️  Update fehlgeschlagen."; exit 1; }
neu=$(git rev-parse HEAD)
if [ "$alt" = "$neu" ]; then echo "✅ Schon aktuell."; exit 0; fi
git log --oneline "$alt..$neu" | head -20
# npm unter Version 10 (z.B. 9.2 von Linux Mint/Ubuntu) versteht die Paketliste nicht
# ("Invalid comparator") - auch npx nicht. Dann einmalig npm 10 in einen eigenen
# Ordner laden (ausserhalb des Panels) und damit installieren.
npm_lauf() { npm "$@"; }
if [ "$(npm -v 2>/dev/null | cut -d. -f1)" -lt 10 ] 2>/dev/null; then
  NPM10="$HOME/.cache/afk-npm10"
  if [ ! -f "$NPM10/node_modules/npm/bin/npm-cli.js" ]; then
    echo "📦 Dein npm ($(npm -v)) ist zu alt - lade einmalig npm 10 ..."
    mkdir -p "$NPM10" && (cd "$NPM10" && npm install --prefix "$NPM10" npm@10 --no-audit --no-fund --loglevel=error) \
      || { echo "❌ npm 10 konnte nicht geladen werden (Node $(node -v)). Node 18.17 oder neuer nötig."; exit 1; }
  fi
  npm_lauf() { node "$NPM10/node_modules/npm/bin/npm-cli.js" "$@"; }
fi
git diff --name-only "$alt" "$neu" | grep -qx 'package.json' && npm_lauf install --omit=dev --no-audit --no-fund \
  && ( (sha1sum package.json 2>/dev/null || shasum package.json) | cut -d' ' -f1 > node_modules/.paket-stand )
echo "✅ Fertig - jetzt das Panel neu starten (Strg+C, dann ./start.sh)."
