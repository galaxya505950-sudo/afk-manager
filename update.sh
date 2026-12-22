#!/usr/bin/env bash
# Holt nur das neueste Update (ohne zu starten). Danach Panel neu starten.
cd "$(dirname "$0")" || exit 1
alt=$(git rev-parse HEAD)
git pull --ff-only || { echo "⚠️  Update fehlgeschlagen."; exit 1; }
neu=$(git rev-parse HEAD)
if [ "$alt" = "$neu" ]; then echo "✅ Schon aktuell."; exit 0; fi
git log --oneline "$alt..$neu" | head -20
npm_befehl="npm"; [ "$(npm -v 2>/dev/null | cut -d. -f1)" -lt 10 ] 2>/dev/null && npm_befehl="npx -y npm@10"
git diff --name-only "$alt" "$neu" | grep -qx 'package.json' && $npm_befehl install --omit=dev --no-audit --no-fund \
  && ( (sha1sum package.json 2>/dev/null || shasum package.json) | cut -d' ' -f1 > node_modules/.paket-stand )
echo "✅ Fertig - jetzt das Panel neu starten (Strg+C, dann ./start.sh)."
