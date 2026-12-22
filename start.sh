#!/usr/bin/env bash
# Startet das AFK-Panel und holt vorher automatisch das neueste Update von GitHub.
#   ./start.sh              -> Update holen + starten
#   ./start.sh --ohne-update -> nur starten
cd "$(dirname "$0")" || exit 1

if [ "$1" != "--ohne-update" ] && [ -d .git ]; then
  echo "🔎 Suche nach Updates ..."
  alt=$(git rev-parse HEAD 2>/dev/null)
  if git pull --ff-only --quiet; then
    neu=$(git rev-parse HEAD)
    if [ "$alt" != "$neu" ]; then
      echo "⬇️  Update geladen:"
      git log --oneline "$alt..$neu" | head -20
    else
      echo "✅ Schon aktuell."
    fi
  else
    echo "⚠️  Update hat nicht geklappt (kein Internet oder Dateien lokal geändert) - starte die vorhandene Version."
  fi
fi

# Pakete installieren, wenn sie fehlen oder sich package.json geändert hat -
# egal ob das Update über dieses Skript, "git pull" oder sonst wie kam.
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
paket_stand=$( (sha1sum package.json 2>/dev/null || shasum package.json) | cut -d' ' -f1)
if [ ! -d node_modules ] || [ "$(cat node_modules/.paket-stand 2>/dev/null)" != "$paket_stand" ]; then
  echo "📦 Pakete werden installiert ..."
  npm_lauf install --omit=dev --no-audit --no-fund || exit 1
  echo "$paket_stand" > node_modules/.paket-stand
fi

# Beim ersten Start einmal nach dem Discord-Token fragen (Enter = ohne Discord)
if [ -t 0 ]; then
  if [ ! -f panel.env ]; then
    if [ -f panel.env.example ]; then cp panel.env.example panel.env; else touch panel.env; fi
  fi
  if ! grep -qE "^DISCORD_TOKEN=['\"]?[^'\"[:space:]]+" panel.env && ! grep -qE '^DISCORD_NICHT_FRAGEN=1' panel.env; then
    echo
    echo "🤖 Discord-Bot-Token einfügen und Enter drücken"
    echo "   (nur Enter = ohne Discord, geht später auch noch über panel.env):"
    read -r token
    token=$(printf '%s' "$token" | tr -d "[:space:]\"'")
    if [ -n "$token" ]; then
      if grep -qE '^DISCORD_TOKEN=' panel.env; then
        sed -i "s|^DISCORD_TOKEN=.*|DISCORD_TOKEN=$token|" panel.env
      else
        printf '\nDISCORD_TOKEN=%s\n' "$token" >> panel.env
      fi
      echo "✅ Token gespeichert - wird ab jetzt nicht mehr gefragt."
    else
      printf '\n# Nicht mehr nach dem Discord-Token fragen (Zeile löschen = wieder fragen)\nDISCORD_NICHT_FRAGEN=1\n' >> panel.env
      echo "➡️  Ohne Discord. Später: Token in panel.env bei DISCORD_TOKEN= eintragen."
    fi
    chmod 600 panel.env 2>/dev/null
  fi
fi

# Einstellungen (Discord-Token usw.) - optional
if [ -f panel.env ]; then
  set -a
  . ./panel.env
  set +a
fi

exec node server.js
