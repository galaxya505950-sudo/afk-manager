// ============================================================
// CLASHSMP ULTIMATE PANEL - AFK-Manager Edition (alles in einer Datei)
// ============================================================
// Requirements:
//   npm i mineflayer express socket.io discord.js
//
// Start:
//   node server.js   (Benutzer legst du im Panel unter "Verwaltung" an)
//
// Optional:
//   PANEL_HOST=127.0.0.1
//   WEB_PORT=3000
//   PANEL_PUBLIC_ORIGIN=https://panel.example.de   (bei https -> Secure-Cookie)
//   TRUST_PROXY=1               (1 = hinter Cloudflare-Tunnel/Reverse-Proxy, damit
//                                das Login-Limit die ECHTE Besucher-IP sieht)
//   SESSION_SECRET=...          (gesetzt: Login ueberlebt einen Neustart)
//   START_DELAY=10000
//   RECONNECT_BASE=30000        (1. Reconnect nach 30s)
//   RECONNECT_MAX=60000         (danach immer 60s)
//   RECONNECT_QUEUE_GAP=5000    (Pause zwischen Queue-Verbindungen)
//   LOG_FILE=panel.log          (leer = nur Konsole)
//   LOG_MAX_MB=5                (ab dieser Groesse wird die Logdatei rotiert)
//   LOW_HEALTH=6                (Discord-Warnung ab diesem Leben oder weniger)
//   MC_TIMEOUT=90000            (Wartezeit ohne Keep-Alive, bevor getrennt wird;
//                                hoeher setzen, wenn der Server oft laggt)
//   MC_VIEW_DISTANCE=tiny       (tiny|short|normal|far - klein = viel weniger CPU)
//   XBOX_RETRY_DELAY=300000     (Wartezeit nach einem Microsoft/Xbox-429)
//   MAINTENANCE_RETRY_DELAY=180000 (Wartezeit bei Serverwartung)
//   STUCK_AFTER=180000          (haengender Account wird danach neu angestossen)
//   DISCORD_NOTE_DELAY=8000     (Meldungen werden so lange gesammelt)
//   DISCORD_STATUS_INTERVAL=60000 (Takt der Status-Uebersicht in Discord)
//   ONLINE_NOTE_AFTER=300000    ("wieder online" erst nach so langer Auszeit melden)
//   CHAT_DEDUPE_CROSS_MS=15000  (gleiche Chatzeile von anderen Bots unterdruecken)
//   DISCORD_CHAT_DELAY=4000     (Chat wird so lange gesammelt und dann als Block geschickt)
//   DISCORD_CHAT_COLORS=0       (Chat ohne Farben, schlichter Text)
//   QUIET=0                     (Rohausgabe der Bibliotheken wieder einschalten)
//   MC_HIDE_ERRORS=0            (desgleichen, direkt in mineflayer)
//   MC_VERSION=1.20.4           (feste Minecraft-Version statt automatischer Erkennung)
//   DISCORD_TOKEN=...
//   DISCORD_ADMIN_ROLE_ID=...   (ohne: nur Discord-Administratoren)
//   DISCORD_ALERT_ROLE_ID=...   (wird bei Tod / Keyword-Treffer gepingt)
//   TZ=Europe/Berlin            (Zeitzone fuer den Zeitplan)
// ============================================================

'use strict';

// panel.env selbst einlesen (Discord-Token usw.) - so klappt es auch, wenn das
// Panel nicht über start.sh läuft (pm2, systemd ...). Was schon in der
// Umgebung steht, hat Vorrang.
(function panelEnvLaden() {
  try {
    const datei = require('path').join(__dirname, 'panel.env');
    if (!require('fs').existsSync(datei)) return;
    for (const zeile of require('fs').readFileSync(datei, 'utf8').split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(zeile);
      if (!m || zeile.trim().startsWith('#')) continue;
      let wert = m[2];
      if ((wert.startsWith('"') && wert.endsWith('"')) || (wert.startsWith("'") && wert.endsWith("'"))) wert = wert.slice(1, -1);
      if (wert !== '' && process.env[m[1]] === undefined) process.env[m[1]] = wert;
    }
  } catch (err) {
    console.warn('[PANEL] panel.env konnte nicht gelesen werden:', err.message);
  }
})();

const mineflayer = require('mineflayer');
const { createBedrockBot } = require('./bedrock');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

// Discord ist optional: ohne installiertes discord.js laeuft das Panel ganz normal,
// nur eben ohne Discord (spart auf schwacher Hardware wie dem Pi 3 Zeit und RAM)
let discordLib = null;
try {
  discordLib = require('discord.js');
} catch {
  discordLib = null;
}

const {
  Client,
  GatewayIntentBits,
  Events,
  SlashCommandBuilder,
  REST,
  Routes,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  ChannelType
} = discordLib || {};

const SERVER_HOST = process.env.MC_HOST || 'clashsmp.de';
const SERVER_PORT = Number(process.env.MC_PORT || 25565);

const WEB_HOST = process.env.PANEL_HOST || '127.0.0.1';
const WEB_PORT = Number(process.env.WEB_PORT || 3000);
const PANEL_PUBLIC_ORIGIN = process.env.PANEL_PUBLIC_ORIGIN || '';

// Hinter einem Cloudflare-Tunnel kommt JEDER Request von 127.0.0.1. Ohne das hier
// landen alle Login-Versuche im selben Topf, d.h. 5 Fehlversuche von irgendwem
// sperren auch dich aus - und eine echte IP-Sperre gibt es gar nicht.
const TRUST_PROXY = process.env.TRUST_PROXY || '';

// Stoerende Dauerausgaben von Bibliotheken herausfiltern (QUIET=0 zeigt alles)
const QUIET_CONSOLE = process.env.QUIET !== '0';

const LOG_FILE = process.env.LOG_FILE || '';
const LOG_MAX_BYTES = Number(process.env.LOG_MAX_MB || 5) * 1024 * 1024;
const LOW_HEALTH = Number(process.env.LOW_HEALTH || 6);

// Wartezeit ohne Keep-Alive-Paket, bevor die Verbindung als tot gilt.
// minecraft-protocol nimmt sonst 30s - zu knapp fuer laggige Server.
const MC_TIMEOUT = Number(process.env.MC_TIMEOUT || 90000);

// 'tiny' | 'short' | 'normal' | 'far' - kleiner = deutlich weniger CPU/RAM pro Bot
const MC_VIEW_DISTANCE = process.env.MC_VIEW_DISTANCE || 'tiny';

// Bibliotheks-Eigengeschwaetz unterdruecken (siehe buildBotOptions).
// MC_HIDE_ERRORS=0 bringt die Rohausgabe zum Debuggen zurueck.
const MC_HIDE_ERRORS = process.env.MC_HIDE_ERRORS !== '0';

// Feste Protokollversion fuer die Bots. Ohne Angabe wird die Version des Servers
// automatisch uebernommen. Bei "Parse error ... array size is abnormally large"
// kann die Bibliothek die neueste Version noch nicht sauber lesen (meist bei
// Items mit vielen Daten wie vollen Shulkern oder GUI-Menues) - dann hilft eine
// aeltere, gut unterstuetzte Version wie 1.20.4 (Server braucht ViaVersion).
const MC_VERSION = (process.env.MC_VERSION || '').trim() || false;

// Pakete, die die Bibliothek nicht lesen konnte (Versions-/Bibliotheksproblem,
// kein Netzwerkfehler und nichts, was der Account falsch macht)
const PARSE_ERROR_RE = /parse error|deserialization error|abnormally large|read error for|konnte nicht gelesen werden/i;
const parseErrorNotiz = new Map(); // name -> Zeitpunkt der letzten Discord-Meldung

// Sonderfaelle, bei denen schnelles Nachfassen nichts bringt. Aufgegeben wird
// trotzdem nie - es wird nur laenger gewartet und dann normal weiterprobiert.
const XBOX_RETRY_DELAY = Number(process.env.XBOX_RETRY_DELAY || 300000);          // 5 Min
const MAINTENANCE_RETRY_DELAY = Number(process.env.MAINTENANCE_RETRY_DELAY || 180000); // 3 Min

// Waechter: haengt ein Account zu lange in "connecting"/"logging_in"/"Fehler",
// ohne online zu werden, wird er von selbst neu angestossen.
const STUCK_AFTER = Number(process.env.STUCK_AFTER || 180000);

// Anmeldung laeuft ueber Benutzer (Name + Passwort), die im Panel unter
// "Verwaltung" angelegt werden. Beim allerersten Start legst du dort deinen
// eigenen Benutzer an - der Einrichtungscode steht im Terminal.

const START_DELAY = Number(process.env.START_DELAY || 10000);
const RECONNECT_BASE = Number(process.env.RECONNECT_BASE || 30000);
const RECONNECT_MAX = Number(process.env.RECONNECT_MAX || 60000);
const RECONNECT_QUEUE_GAP = Number(process.env.RECONNECT_QUEUE_GAP || 5000);
const RECONNECT_CONNECT_WAIT = Number(process.env.RECONNECT_CONNECT_WAIT || 45000);

const MAX_CHAT_LENGTH = 200;
const MAX_ACCOUNTS = 100;
const MAX_AUTOCHAT = 20;
const MAX_SERVERS = 25;
const MAX_ALERTS = 30;

// Dieselbe Chatzeile von einem ANDEREN Bot ist eine Dopplung (alle sehen ja
// denselben Server) - grosszuegig unterdruecken. Vom GLEICHEN Bot ist eine
// Wiederholung dagegen oft echt, da nur ganz kurz dichtmachen.
const CHAT_DEDUPE_CROSS_MS = Number(process.env.CHAT_DEDUPE_CROSS_MS || 15000);
const CHAT_DEDUPE_SAME_MS = Number(process.env.CHAT_DEDUPE_SAME_MS || 700);

let shuttingDown = false;

// ------------------------------------------------------------
// Logging: zusaetzlich in eine Datei schreiben, damit man nach einem
// naechtlichen Absturz ueberhaupt nachschauen kann. Rotiert bei LOG_MAX_MB
// einmalig nach <datei>.1 (eine Generation reicht und laeuft nicht voll).
// ------------------------------------------------------------

const LOG_PATH = LOG_FILE ? path.resolve(__dirname, LOG_FILE) : '';

// WICHTIG: Hier wird NICHT synchron geschrieben. Jedes fs.appendFileSync blockiert
// den kompletten Event-Loop, und genau der muss die Keep-Alive-Pakete des
// Minecraft-Servers rechtzeitig beantworten. Auf langsamen Platten und mit
// mehreren Bots reicht das, um Verbindungen reihenweise wegbrechen zu lassen
// ("client timed out after ... milliseconds" / keepAliveError).
// Stattdessen: im Speicher sammeln und gebuendelt asynchron rausschreiben.
let logBuffer = [];
let logBytesWritten = 0;
let logFlushScheduled = false;
let logWriting = false;

function initLogSize() {
  if (!LOG_PATH) return;
  try {
    logBytesWritten = fs.statSync(LOG_PATH).size;
  } catch {
    logBytesWritten = 0;
  }
}

initLogSize();

function flushLog() {
  logFlushScheduled = false;

  if (!LOG_PATH || logWriting || !logBuffer.length) return;

  const chunk = logBuffer.join('');
  logBuffer = [];
  logWriting = true;

  const done = () => {
    logWriting = false;
    // Waehrend des Schreibens neu Angefallenes gleich hinterherschicken
    if (logBuffer.length) scheduleLogFlush();
  };

  // Rotation mitzaehlen statt bei jedem Schreiben zu statten
  if (logBytesWritten + chunk.length > LOG_MAX_BYTES) {
    fs.rename(LOG_PATH, LOG_PATH + '.1', () => {
      logBytesWritten = 0;
      fs.appendFile(LOG_PATH, chunk, { mode: 0o600 }, () => {
        logBytesWritten += chunk.length;
        done();
      });
    });
    return;
  }

  fs.appendFile(LOG_PATH, chunk, { mode: 0o600 }, () => {
    logBytesWritten += chunk.length;
    done();
  });
}

function scheduleLogFlush() {
  if (logFlushScheduled) return;
  logFlushScheduled = true;
  // unref: ein wartender Flush soll den Prozess nicht am Beenden hindern
  setTimeout(flushLog, 1000).unref();
}

function writeLogFile(level, text) {
  if (!LOG_PATH) return;

  logBuffer.push(`${new Date().toISOString()} [${level}] ${text}\n`);

  // Notbremse, falls jemand in einer Schleife loggt
  if (logBuffer.length > 5000) logBuffer.splice(0, logBuffer.length - 5000);

  scheduleLogFlush();
}

// Beim Herunterfahren nicht die letzten Zeilen verlieren - hier ist synchron ok,
// da ist der Bot-Betrieb ohnehin schon beendet.
function flushLogSync() {
  if (!LOG_PATH || !logBuffer.length) return;

  const chunk = logBuffer.join('');
  logBuffer = [];

  try {
    fs.appendFileSync(LOG_PATH, chunk, { mode: 0o600 });
  } catch {}
}

// Zeilen, die Bibliotheken ungefragt auf die Konsole schreiben und die hier
// niemandem helfen. Zweite Absicherung zusaetzlich zu hideErrors - manche
// Pakete loggen auch ohne diese Option munter weiter.
const NOISE_RE = /^(Chunk size is \d+ but only|partial packet|\s*at [\w.$]+ \(.*protodef)/;

function istRauschen(args) {
  if (!QUIET_CONSOLE) return false;

  const first = args[0];
  if (typeof first !== 'string') return false;

  return NOISE_RE.test(first);
}

// console.log/warn/error so umbiegen, dass das Rauschen verschwindet und
// ALLES andere (auch Fehler aus mineflayer und discord.js) in der Logdatei
// landet, ohne jeden Aufrufer anzufassen.
for (const [method, level] of [['log', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR']]) {
  const original = console[method].bind(console);

  console[method] = (...args) => {
    if (istRauschen(args)) return;

    original(...args);

    if (!LOG_PATH) return;

    writeLogFile(
      level,
      args
        .map(a => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a)))
        .join(' ')
    );
  };
}

// ------------------------------------------------------------
// Discord configuration
// ------------------------------------------------------------

const DISCORD_TOKEN = discordLib ? process.env.DISCORD_TOKEN || '' : '';

if (!discordLib && process.env.DISCORD_TOKEN) {
  console.warn('[DISCORD] Token gesetzt, aber discord.js ist nicht installiert - Discord bleibt aus. (npm install discord.js)');
}
let DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || '';
let DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID || '';
const DISCORD_ADMIN_ROLE_ID = process.env.DISCORD_ADMIN_ROLE_ID || '';
// Wird bei wichtigen Ereignissen (Tod, Keyword-Treffer) wirklich angepingt
const DISCORD_ALERT_ROLE_ID = process.env.DISCORD_ALERT_ROLE_ID || '';
// Wer bei Stichwort-Treffern gepingt wird: Rollen-ID oder Rollenname (Standard: "AFK Manager")
const DISCORD_KEYWORD_PING = process.env.DISCORD_KEYWORD_PING || 'AFK Manager';
let keywordPingRoleId = /^\d{15,25}$/.test(DISCORD_KEYWORD_PING) ? DISCORD_KEYWORD_PING : '';

// So lange werden Statusmeldungen gesammelt, bevor sie als EINE Nachricht
// rausgehen. Bei einem Serverneustart melden sich sonst alle Bots einzeln.
const DISCORD_NOTE_DELAY = Number(process.env.DISCORD_NOTE_DELAY || 8000);

// Wie oft die Statusuebersicht aktualisiert wird (sie wird bearbeitet, nicht neu gepostet)
const DISCORD_STATUS_INTERVAL = Number(process.env.DISCORD_STATUS_INTERVAL || 60000);

// "ist wieder online" nur melden, wenn der Bot laenger als das hier weg war
const ONLINE_NOTE_AFTER = Number(process.env.ONLINE_NOTE_AFTER || 300000);

// Chat wird gesammelt und als EIN Block geschickt statt Nachricht fuer Nachricht
const DISCORD_CHAT_DELAY = Number(process.env.DISCORD_CHAT_DELAY || 4000);
// Farben brauchen einen ANSI-Codeblock. DISCORD_CHAT_COLORS=0 -> schlichter Text.
const DISCORD_CHAT_COLORS = process.env.DISCORD_CHAT_COLORS !== '0';

const DISCORD_CHANNELS = {
  status: process.env.DISCORD_STATUS_CHANNEL_ID || '',
  chat: process.env.DISCORD_CHAT_CHANNEL_ID || '',
  // frueher "bot-steuerung" -> jetzt Stichwort-Alarm
  alerts: process.env.DISCORD_ALERT_CHANNEL_ID || process.env.DISCORD_CONTROL_CHANNEL_ID || '',
  logs: process.env.DISCORD_LOG_CHANNEL_ID || '',
  auth: process.env.DISCORD_AUTH_CHANNEL_ID || ''
};

// Fehlende Kanal-IDs: Kanal mit diesem Namen suchen, sonst anlegen
const DISCORD_CHANNEL_NAMES = {
  status: 'status',
  chat: 'chat',
  alerts: 'stichwort-alarm',
  logs: 'logs',
  auth: 'microsoft-login'
};

let discord = null;

const discordChannels = new Map();
const discordEventDedupe = new Map();

// ------------------------------------------------------------
// Panel security
// ------------------------------------------------------------

if (process.env.PANEL_PASSWORD || process.env.PANEL_ADMIN_PASSWORD) {
  console.warn('[LOGIN] PANEL_PASSWORD / PANEL_ADMIN_PASSWORD werden nicht mehr benutzt - Benutzer legst du im Panel unter "Verwaltung" an.');
}

// ------------------------------------------------------------
// Paths
// ------------------------------------------------------------

const ROOT_DIR = __dirname;
const ACCOUNTS_DIR = path.join(ROOT_DIR, 'accounts');

const { createUserStore, createAudit, describeBrowser } = require('./users');
const userStore = createUserStore({ dir: ACCOUNTS_DIR });
const audit = createAudit({ dir: ACCOUNTS_DIR });

// Echte Minecraft-Bilder (werden auf Knopfdruck von Mojang geladen, bleiben lokal)
const { createTextureStore } = require('./textures');
const textures = createTextureStore({ dir: path.join(ROOT_DIR, 'texture-cache') });

// Kartenbilder (128x128 Farbnummern), pro Server + Karten-ID. Der Server schickt
// sie nur fuer Karten, die ein Bot im Inventar hat - deshalb merken wir sie uns.
const KARTEN_DIR = path.join(ACCOUNTS_DIR, 'karten');
const karten = new Map();      // "server_id" -> { buf, timer }

function kartenSchluessel(serverId, id) {
  return String(serverId || 'default').replace(/[^A-Za-z0-9_-]/g, '') + '_' + Number(id);
}

function karteLaden(schluessel) {
  if (karten.has(schluessel)) return karten.get(schluessel).buf;
  try {
    const buf = fs.readFileSync(path.join(KARTEN_DIR, schluessel + '.bin'));
    if (buf.length === 16384) { karten.set(schluessel, { buf, timer: null }); return buf; }
  } catch {}
  return null;
}

function karteEmpfangen(serverId, p) {
  if (!p || !Number.isInteger(p.itemDamage) || !p.columns || !p.data) return;
  const schluessel = kartenSchluessel(serverId, p.itemDamage);
  let eintrag = karten.get(schluessel);
  if (!eintrag) {
    const buf = karteLaden(schluessel) || Buffer.alloc(16384);
    eintrag = karten.get(schluessel) || { buf, timer: null };
    karten.set(schluessel, eintrag);
  }
  const cols = p.columns, rows = p.rows || 0, x0 = p.x || 0, y0 = p.y || 0;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const zx = x0 + x, zy = y0 + y;
      if (zx < 128 && zy < 128) eintrag.buf[zy * 128 + zx] = p.data[y * cols + x];
    }
  }
  // gesammelt speichern
  if (!eintrag.timer) {
    eintrag.timer = setTimeout(() => {
      eintrag.timer = null;
      try {
        fs.mkdirSync(KARTEN_DIR, { recursive: true });
        fs.writeFileSync(path.join(KARTEN_DIR, schluessel + '.bin'), eintrag.buf);
      } catch {}
    }, 5000);
    eintrag.timer.unref?.();
  }
}

// Skins fuer Spielerkoepfe (von Mojang, einmal laden und merken)
const SKIN_DIR = path.join(ACCOUNTS_DIR, 'skins');
const skinLaeuft = new Map();

async function skinHolen(hash) {
  const datei = path.join(SKIN_DIR, hash + '.png');
  if (fs.existsSync(datei)) return datei;
  if (skinLaeuft.has(hash)) return skinLaeuft.get(hash);
  const p = (async () => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8000);
    try {
      const r = await fetch('https://textures.minecraft.net/texture/' + hash, { signal: ctl.signal });
      if (!r.ok) return null;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 200000 || buf.readUInt32BE(0) !== 0x89504e47) return null; // nur PNG
      fs.mkdirSync(SKIN_DIR, { recursive: true });
      fs.writeFileSync(datei, buf);
      return datei;
    } catch {
      return null;
    } finally {
      clearTimeout(t);
      skinLaeuft.delete(hash);
    }
  })();
  skinLaeuft.set(hash, p);
  return p;
}
const ACCOUNTS_FILE = path.join(ACCOUNTS_DIR, 'accounts.json');
const META_FILE = path.join(ACCOUNTS_DIR, 'panel-meta.json');
let statusNachrichtId = ''; // Discord-Statusnachricht, die immer bearbeitet wird
// Von Hand gestoppte Bots: bleiben auch nach einem Neustart des Panels aus,
// bis jemand sie wieder startet
const manuellGestoppt = new Set();
function gestopptMerken(name, an) {
  const vorher = manuellGestoppt.has(name);
  if (an) manuellGestoppt.add(name); else manuellGestoppt.delete(name);
  if (vorher !== !!an) { try { saveMeta(); } catch {} }
}
const SERVERS_FILE = path.join(ACCOUNTS_DIR, 'servers.json');

// ------------------------------------------------------------
// Express / Socket.IO
// ------------------------------------------------------------

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: false },
  maxHttpBufferSize: 32 * 1024
});

app.disable('x-powered-by');

// TRUST_PROXY=1 -> Express liest die echte Client-IP aus X-Forwarded-For.
// Das ist NUR sicher, wenn wirklich ein Proxy davor haengt (Cloudflare-Tunnel,
// nginx): sonst koennte jeder den Header selbst setzen und das Limit umgehen.
app.set('trust proxy', TRUST_PROXY ? (/^\d+$/.test(TRUST_PROXY) ? Number(TRUST_PROXY) : TRUST_PROXY) : false);

// ------------------------------------------------------------
// Validation
// ------------------------------------------------------------

function validAccountName(name) {
  // Ein Punkt am Anfang ist erlaubt: Bedrock-Spieler heißen über Geyser meist ".Name"
  return typeof name === 'string' && /^\.?[A-Za-z0-9_-]{1,32}$/.test(name);
}

// E-Mail ODER reiner Minecraft-/Bot-Name (das Panel legt Accounts nur mit dem Namen an)
function validEmail(email) {
  return (
    typeof email === 'string' &&
    email.length <= 254 &&
    (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || /^\.?[A-Za-z0-9_-]{1,32}$/.test(email))
  );
}

function cleanMessage(message) {
  return String(message ?? '').replace(/\s+/g, ' ').trim();
}

function validHost(h) {
  return typeof h === 'string' && h.length <= 255 && /^[A-Za-z0-9.-]{1,255}$/.test(h);
}

function validPort(p) {
  const n = Number(p);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

// ------------------------------------------------------------
// Files
// ------------------------------------------------------------

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
}

ensureDir(ACCOUNTS_DIR);

if (!fs.existsSync(ACCOUNTS_FILE)) {
  fs.writeFileSync(ACCOUNTS_FILE, '[]\n', { mode: 0o600 });
}

function safeReadAccounts() {
  try {
    const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));

    if (!Array.isArray(parsed)) {
      throw new Error('accounts.json is not an array');
    }

    return parsed
      .filter(a => a && typeof a === 'object')
      .map(a => ({
        name: String(a.name || ''),
        email: String(a.email || ''),
        mcName: String(a.mcName || ''),
        server: typeof a.server === 'string' ? a.server : '',
        // Gesetzt bei einer Kopie auf einem weiteren Server: Name des Accounts,
        // dessen Microsoft-Anmeldung (Profilordner) mitbenutzt wird
        profile: typeof a.profile === 'string' && validAccountName(a.profile) && a.profile !== a.name ? a.profile : '',
        // Bedrock-Accounts (über Geyser); fehlt das Feld, ist es ein Java-Account
        ...(a.edition === 'bedrock' ? { edition: 'bedrock' } : {}),
        // Bedrock-Account, der die Microsoft-Anmeldung eines Java-Accounts mitnutzt
        ...(a.edition === 'bedrock' && typeof a.bedrockVon === 'string' && validAccountName(a.bedrockVon) ? { bedrockVon: a.bedrockVon } : {}),
        // Name steht fest (schon automatisch angepasst oder selbst umbenannt)
        ...(a.edition === 'bedrock' && a.nameFest === true ? { nameFest: true } : {}),
        ...(a.edition === 'bedrock' && typeof a.verknuepftMit === 'string' && validAccountName(a.verknuepftMit) ? { verknuepftMit: a.verknuepftMit } : {}),
        // Welcher Panel-Benutzer den Account angelegt hat ("Alle starten" lässt fremde aus)
        ...(typeof a.angelegtVon === 'string' && a.angelegtVon && a.angelegtVon.length <= 40 ? { angelegtVon: a.angelegtVon } : {})
      }))
      .filter(a => validAccountName(a.name) && validEmail(a.email));
  } catch (err) {
    console.error('[FILES] Could not read accounts.json:', err.message);
    return [];
  }
}

let accounts = safeReadAccounts();

// ------------------------------------------------------------
// Server-Ziele (mehrere Minecraft-Server, pro Account waehlbar)
// ------------------------------------------------------------

let servers = [];

function loadServers() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SERVERS_FILE, 'utf8'));

    if (Array.isArray(parsed)) {
      servers = parsed
        .filter(s => s && typeof s === 'object' && typeof s.id === 'string' && validHost(s.host) && validPort(s.port))
        .map(s => ({ id: s.id, name: String(s.name || s.host).slice(0, 40) || s.host, host: s.host, port: Number(s.port), ...(validPort(s.bedrockPort) ? { bedrockPort: Number(s.bedrockPort) } : {}) }));
    }
  } catch {}

  if (!servers.length) {
    servers = [{ id: 'default', name: 'ClashSMP (Standard)', host: SERVER_HOST, port: SERVER_PORT }];
  }
}

function saveServers() {
  writeJsonAtomic(SERVERS_FILE, servers);
}

// Accounts, deren Server entfernt wurde, stehen auf "kein Server" (bleiben aus)
const KEIN_SERVER_ID = '-';
const KEIN_SERVER = Object.freeze({ id: KEIN_SERVER_ID, name: 'Kein Server', host: '', port: 0 });

function getServer(id) {
  if (id === KEIN_SERVER_ID) return KEIN_SERVER;
  return servers.find(s => s.id === id) || servers[0] || KEIN_SERVER;
}

loadServers();
saveServers();

function writeJsonAtomic(file, data) {
  const temp = `${file}.${process.pid}.tmp`;

  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });

  try {
    fs.chmodSync(temp, 0o600);
  } catch {}

  fs.renameSync(temp, file);

  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

function saveAccounts() {
  writeJsonAtomic(ACCOUNTS_FILE, accounts);
}

// ------------------------------------------------------------
// Utility
// ------------------------------------------------------------

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function randomJitter(max = 5000) {
  return Math.floor(Math.random() * max);
}

function formatUptime(ms) {
  const total = Math.floor(ms / 1000);
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;

  return d > 0 ? `${d}d ${h}h ${m}m` : `${h}h ${m}m ${s}s`;
}

function accountProfileDir(name) {
  if (!validAccountName(name)) {
    throw new Error('Invalid account name');
  }
  // Namen mit Punkt (".Name" bei Bedrock) und Namen eigener Panel-Ordner nicht
  // direkt als Ordner nehmen - sonst könnte z.B. ".session-secret" auf die
  // Schlüsseldatei zeigen. "@" kommt in Account-Namen nie vor.
  if (name.startsWith('.')) return path.join(ACCOUNTS_DIR, '@' + name.slice(1));
  if (/^(karten|skins)$/i.test(name)) return path.join(ACCOUNTS_DIR, '@@' + name);
  return path.join(ACCOUNTS_DIR, name);
}

// ------------------------------------------------------------
// Kick-Grund lesbar machen
// Ab Minecraft 1.20.3 kommt der Grund als NBT ({"type":"compound","value":...})
// statt als JSON-Text. Beides wird hier zu normalem Text ohne Farbcodes.
// ------------------------------------------------------------

function nbtSimplify(node) {
  if (!node || typeof node !== 'object') return node;
  if (typeof node.type === 'string' && 'value' in node) {
    const v = node.value;
    if (node.type === 'compound') {
      const out = {};
      for (const [k, child] of Object.entries(v || {})) out[k] = nbtSimplify(child);
      return out;
    }
    if (node.type === 'list') {
      const inner = v && typeof v === 'object' ? v : {};
      const arr = Array.isArray(inner.value) ? inner.value : [];
      return arr.map(item => nbtSimplify(inner.type ? { type: inner.type, value: item } : item));
    }
    return v;
  }
  if (Array.isArray(node)) return node.map(nbtSimplify);
  return node;
}

function componentText(c, depth = 0) {
  if (depth > 20 || c === null || c === undefined) return '';
  if (typeof c === 'string' || typeof c === 'number' || typeof c === 'boolean') return String(c);
  if (Array.isArray(c)) return c.map(x => componentText(x, depth + 1)).join('');
  if (typeof c !== 'object') return '';

  // NBT-Huelle? Erst vereinfachen
  if (typeof c.type === 'string' && 'value' in c) return componentText(nbtSimplify(c), depth + 1);

  let out = '';
  // Leerer Schluessel "" = reiner Text-Knoten in NBT-Listen
  if (typeof c[''] === 'string') out += c[''];
  if (c.text !== undefined) out += componentText(c.text, depth + 1);
  if (c.translate) {
    const args = Array.isArray(c.with) ? c.with.map(x => componentText(x, depth + 1)) : [];
    let i = 0;
    out += String(c.translate).replace(/%(\d+\$)?s/g, (m, pos) => {
      const idx = pos ? parseInt(pos, 10) - 1 : i++;
      return args[idx] !== undefined ? args[idx] : '';
    });
    if (!/%s/.test(c.translate) && args.length) out += ' ' + args.join(' ');
  }
  if (c.extra) out += componentText(c.extra, depth + 1);
  return out;
}

function kickReasonText(reason) {
  let r = reason;

  if (typeof r === 'string') {
    const t = r.trim();
    if (t.startsWith('{') || t.startsWith('[') || t.startsWith('"')) {
      try {
        r = JSON.parse(t);
      } catch {
        return stripSection(t);
      }
    } else {
      return stripSection(t);
    }
  }

  let text = '';
  try {
    text = componentText(r);
  } catch {}

  if (!text.trim()) {
    try {
      text = JSON.stringify(reason);
    } catch {
      text = String(reason);
    }
  }

  return stripSection(text);
}

function stripSection(t) {
  return String(t)
    .replace(/§[0-9a-fk-orx]/gi, '')   // §-Farbcodes
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function secureProfileDir(name) {
  const dir = accountProfileDir(name);
  ensureDir(dir);
  return dir;
}

// Wessen Microsoft-Anmeldung benutzt dieser Account? Bei einer Kopie auf einem
// weiteren Server die des Haupt-Accounts - so ist kein zweiter Login noetig.
function authProfileName(acc) {
  return acc && acc.profile ? acc.profile : acc ? acc.name : '';
}

// Ist "server" fuer diese Anmeldung schon belegt (Haupt-Account oder eine Kopie)?
function profileOnServer(profileName, serverId, exceptName = '') {
  return accounts.some(
    a => a.name !== exceptName && authProfileName(a) === profileName && getServer(a.server).id === serverId
  );
}

// ------------------------------------------------------------
// Runtime state
// ------------------------------------------------------------

const bots = new Map();
const accountStatus = new Map();
const reconnectCount = new Map();
const reconnectTimers = new Map();
const stoppedBots = new Set();
const authRequests = new Map();
const sessions = new Map();
const loginAttempts = new Map();

// Panel-Zusatzdaten
let primaryName = '';
const autochat = new Map();       // name -> [{ text, delaySeconds, randomSeconds }]
const queueInfo = new Map();      // name -> { pos, at }
const controlTimers = new Map();  // "name:control" -> Timeout
const recentLines = new Map();    // Chat-Dedupe
const chatHistory = [];           // letzte Chatzeilen fuer das Panel
// Reine Anzeige: wie oft ein Bot zuletzt direkt nach dem Verbinden wieder rausflog.
// Beeinflusst die Wartezeit NICHT mehr - bei einem Serverneustart ist das normal.
const kurzeSitzungen = new Map();
// Wann ein Bot zuletzt die Verbindung verlor - damit "ist wieder online" nur
// nach einer laengeren Auszeit gemeldet wird und nicht bei jedem Reconnect.
const letzteTrennung = new Map();
// Seit wann ein Account im aktuellen Zustand ist (fuer den Haenger-Waechter)
const statusSince = new Map();
let pushTimer = null;

const schedules = new Map();      // name -> { enabled, start: "HH:MM", stop: "HH:MM" }
let alertKeywords = [];           // Begriffe, die im Chat einen Discord-Ping ausloesen
// Zeilen mit diesen Texten loesen nie einen Alarm aus (z.B. Server-Werbung mit deinem Namen)
const DEFAULT_ALERT_IGNORE = ['bestelle benötigte Items mit /order'];
let alertIgnore = DEFAULT_ALERT_IGNORE.slice();

function cleanAutochatEntry(e) {
  const text = cleanMessage(e && e.text).slice(0, MAX_CHAT_LENGTH);
  const d = Math.floor(Number(e && e.delaySeconds));
  if (!text || !Number.isFinite(d)) return null;
  // Zufall: +/- so viele Sekunden um die Wartezeit herum (0 = immer genau)
  const r = Math.floor(Number(e && e.randomSeconds));
  const entry = { text, delaySeconds: Math.min(Math.max(d, 0), 3600) };
  if (Number.isFinite(r) && r > 0) entry.randomSeconds = Math.min(r, 3600);
  return entry;
}

// Tatsaechliche Wartezeit eines Auto-Text-Eintrags (mit Zufall)
function autochatWartezeitMs(e) {
  const r = e.randomSeconds || 0;
  const sek = e.delaySeconds + (r ? (Math.random() * 2 - 1) * r : 0);
  return Math.max(0, Math.round(sek * 1000));
}

// "HH:MM" pruefen/normalisieren (z.B. "8:5" -> "08:05")
function cleanTime(value) {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(value || '').trim());
  if (!m) return null;

  const h = Number(m[1]);
  const min = Number(m[2]);

  if (h < 0 || h > 23 || min < 0 || min > 59) return null;

  return String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0');
}

function cleanSchedule(value) {
  if (!value || typeof value !== 'object') return null;

  const start = cleanTime(value.start);
  const stop = cleanTime(value.stop);

  if (!start || !stop || start === stop) return null;

  return { enabled: value.enabled !== false, start, stop };
}

function cleanKeyword(value) {
  return cleanMessage(value).slice(0, 60);
}

function cleanIgnoreText(value) {
  return cleanMessage(value).slice(0, 120);
}

try {
  const p = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
  if (typeof p.primary === 'string') primaryName = p.primary;
  if (typeof p.statusNachricht === 'string' && /^\d{5,25}$/.test(p.statusNachricht)) statusNachrichtId = p.statusNachricht;
  if (Array.isArray(p.gestoppt)) for (const n of p.gestoppt) if (typeof n === 'string' && validAccountName(n)) manuellGestoppt.add(n);

  for (const [k, v] of Object.entries(p.autochat || {})) {
    if (validAccountName(k) && Array.isArray(v)) {
      autochat.set(k, v.map(cleanAutochatEntry).filter(Boolean).slice(0, MAX_AUTOCHAT));
    }
  }

  for (const [k, v] of Object.entries(p.schedules || {})) {
    const s = cleanSchedule(v);
    if (validAccountName(k) && s) schedules.set(k, s);
  }

  if (Array.isArray(p.alerts)) {
    alertKeywords = p.alerts.map(cleanKeyword).filter(Boolean).slice(0, MAX_ALERTS);
  }

  if (Array.isArray(p.alertIgnore)) {
    alertIgnore = p.alertIgnore.map(cleanIgnoreText).filter(Boolean).slice(0, MAX_ALERTS);
  }
} catch {}

function saveMeta() {
  writeJsonAtomic(META_FILE, {
    primary: primaryName,
    autochat: Object.fromEntries(autochat),
    schedules: Object.fromEntries(schedules),
    alerts: alertKeywords,
    alertIgnore,
    ...(statusNachrichtId ? { statusNachricht: statusNachrichtId } : {}),
    gestoppt: [...manuellGestoppt].filter(n => accounts.some(a => a.name === n))
  });
}

function getPrimary() {
  if (primaryName && accounts.some(a => a.name === primaryName)) return primaryName;
  return accounts[0] ? accounts[0].name : '';
}

function getAccount(name) {
  return accounts.find(a => a.name === name);
}

function onlineCount() {
  return [...accountStatus.values()].filter(s => s === 'online').length;
}

// Spielerzahl je Minecraft-Server (Server-ID -> Anzahl). Frueher wurde einfach
// der erste Bot genommen - bei mehreren Servern war das die Zahl eines
// zufaellig ausgewaehlten Servers.
function playerCountsByServer() {
  const out = new Map();

  for (const rt of bots.values()) {
    if (!rt.bot?.players) continue;

    const acc = getAccount(rt.name);
    const id = getServer(acc ? acc.server : undefined).id;

    // Pro Server reicht ein Bot - alle sehen dieselbe Spielerliste
    if (!out.has(id)) out.set(id, Object.keys(rt.bot.players).length);
  }

  return out;
}

// Summe ueber alle Server (fuer Titelzeile und Gesamtstatus)
function getPlayerCount() {
  let total = 0;
  for (const count of playerCountsByServer().values()) total += count;
  return total;
}

function updateTitle() {
  const title = `ClashSMP | ${onlineCount()}/${accounts.length} | Players ${getPlayerCount()}`;
  process.title = title;

  // Nur im echten Terminal: unter pm2/systemd wuerde die Escape-Sequenz
  // sonst bei jedem Statuswechsel die Logdatei zumuellen.
  if (process.stdout.isTTY) {
    process.stdout.write(`\x1b]0;${title}\x07`);
  }
}

function publicBots() {
  return accounts.map(acc => {
    const runtime = bots.get(acc.name);
    const srv = getServer(acc.server);

    return {
      name: acc.name,
      email: acc.email,
      server: srv.name,
      status: accountStatus.get(acc.name) || 'offline',
      reconnects: reconnectCount.get(acc.name) || 0,
      uptime:
        runtime && accountStatus.get(acc.name) === 'online'
          ? formatUptime(Date.now() - runtime.startTime)
          : 'offline'
    };
  });
}

function statusPayload(user = null) {
  const counts = playerCountsByServer();
  const bots = publicBots().filter(b => canSee(user, b.name));

  return {
    bots,
    online: user ? bots.filter(b => b.status === 'online').length : onlineCount(),
    players: getPlayerCount(),
    // Pro Server aufgeschluesselt, damit das Panel bei mehreren Servern
    // nicht eine einzige (zufaellige) Zahl anzeigt
    serverPlayers: servers.map(s => ({ id: s.id, name: s.name, players: counts.get(s.id) ?? null }))
  };
}

// Nur authentifizierte Sockets erhalten Live-Daten
function broadcast(event, data) {
  io.to('authed').emit(event, data);

  // Eingeschraenkte Zugaenge bekommen nur, was ihre Accounts betrifft
  for (const s of limitedSockets) {
    // Rechte frisch lesen (koennen sich in der Verwaltung geaendert haben)
    const fresh = s.data.uid ? userStore.rights(s.data.uid) : null;
    if (fresh) s.data.user = fresh;
    const out = limitedPayload(s.data.user, event, data);
    if (out !== undefined) s.emit(event, out);
  }
}

const limitedSockets = new Set();

function limitedPayload(user, event, data) {
  if (event === 'chatline') return data && canSee(user, data.bot) ? data : undefined;
  if (event === 'status') return statusPayload(user);
  if (event === 'auth' || event.startsWith('bot:')) return data && canSee(user, data.name) ? data : undefined;
  if (event === 'massdrop') return undefined;
  return data;
}

// Panel soll seine Account-Liste neu laden (gebuendelt)
function pushAccounts() {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    broadcast('accounts', {});
  }, 200);
}

const STATUS_TEXT = {
  offline: 'gestoppt',
  connecting: 'Verbindet…',
  logging_in: 'Anmeldung…',
  online: 'online',
  reconnecting: 'Reconnect geplant',
  kicked: 'Gekickt',
  error: 'Fehler',
  disconnected: 'Getrennt',
  in_use: 'Woanders eingeloggt'
};

function panelAccounts() {
  const primary = getPrimary();

  return accounts.map(acc => {
    const raw = accountStatus.get(acc.name) || 'offline';
    const rt = bots.get(acc.name);
    let q = queueInfo.get(acc.name);

    if (q && Date.now() - q.at > 120000) {
      queueInfo.delete(acc.name);
      q = null;
    }

    const req = authRequests.get(acc.name);
    const srv = getServer(acc.server);
    const active = raw !== 'offline' || bots.has(acc.name) || reconnectTimers.has(acc.name);

    return {
      username: acc.name,
      mcName: acc.mcName || '',
      status: raw === 'online' && q ? 'Warteschlange: ' + q.pos : STATUS_TEXT[raw] || raw,
      rawStatus: raw,
      primary: acc.name === primary,
      startedAt: raw === 'online' && rt ? rt.startTime : null,
      reconnects: reconnectCount.get(acc.name) || 0,
      slot: (rt && rt.bot && rt.bot.quickBarSlot) || 0,
      autochat: autochat.get(acc.name) || [],
      auth: req ? { code: req.code, link: req.link } : null,
      server: srv.id,
      serverName: srv.name,
      copyOf: acc.profile || '',
      edition: acc.edition === 'bedrock' ? 'bedrock' : 'java',
      bedrockVon: acc.bedrockVon || '',
      angelegtVon: acc.angelegtVon || '',
      canChangeServer: !active,
      schedule: schedules.get(acc.name) || null,
      deaths: rt ? rt.deaths || 0 : 0,
      // Nur zur Anzeige: wie oft er zuletzt direkt nach dem Verbinden wieder rausflog
      flaps: kurzeSitzungen.get(acc.name) || 0
    };
  });
}

// Liefert den Bot nur zurueck, wenn seine Verbindung wirklich noch steht.
// Ohne diese Pruefung schreibt das Panel (Steuerung, Auto-Chat, Chat) noch in
// einen bereits geschlossenen Socket - das ist die Quelle der "write EPIPE"-
// Fehler, die dann als Bot-Fehler auftauchen und einen Reconnect ausloesen.
// mineflayer wartet nach jedem open_window mit bot.once('setWindowItems:<id>')
// auf den Inhalt. Schliesst der Bot/Server das Fenster vorher (schnelle GUIs,
// /sell, Crates), bleibt dieser Warter fuer immer haengen. Sie sammeln sich
// (MaxListenersExceededWarning) und feuern spaeter alle auf einmal mit alten
// Fenstern als 'windowOpen'. Hier merken wir uns genau diese Warter und
// raeumen sie weg, sobald das Fenster nicht mehr aktuell ist.
function fensterWarterAufraeumen(bot) {
  const client = bot && bot._client;
  if (!client || typeof client.prependListener !== 'function') return;

  let offen = []; // [{ ev, fn }]

  const wegraeumen = () => {
    for (const { ev, fn } of offen) bot.removeListener(ev, fn);
    offen = [];
  };

  // prependListener laeuft immer VOR mineflayers open_window-Handler. Was
  // danach neu an 'setWindowItems:<id>' haengt, ist mineflayers Warter.
  // (Erst nach dem Paket nachsehen - unsere Listener koennen vor denen von
  // mineflayer angemeldet worden sein.)
  client.prependListener('open_window', p => {
    wegraeumen(); // ein neues Fenster ersetzt jedes alte
    const ev = 'setWindowItems:' + p.windowId;
    const alt = bot.rawListeners(ev).slice();
    process.nextTick(() => {
      for (const fn of bot.rawListeners(ev)) {
        if (!alt.includes(fn)) offen.push({ ev, fn });
      }
    });
  });
  // Inhalt kam an -> der Warter hat sich selbst entfernt
  client.on('window_items', p => {
    offen = offen.filter(o => o.ev !== 'setWindowItems:' + p.windowId);
  });
  bot.on('windowClose', wegraeumen);
  client.on('respawn', wegraeumen);
}

function liveBot(rt) {
  if (!rt || rt.dead || !rt.bot) return null;

  const socket = rt.bot._client && rt.bot._client.socket;
  if (socket && (socket.destroyed || socket.writableEnded)) return null;

  return rt.bot;
}

// Einheitlicher Schreibpfad: prueft die Verbindung und faengt Fehler ab,
// damit ein toter Bot nie den Aufrufer mitreisst.
// Chat-Mitleser von Erweiterungen: fn(accountName, text) -> true = Zeile ausblenden
const chatHooks = [];

function registerChatHook(fn) {
  if (typeof fn === 'function') chatHooks.push(fn);
}

// ------------------------------------------------------------
// Server-Ansagen ausblenden
// ------------------------------------------------------------
// Der Server schickt jedem Bot eine eigene Ansage ("Hey <Botname>, ..."). Die werden komplett ausgeblendet - im Panel, in Discord
// und beim Stichwort-Alarm. Andere Nachrichten, die nur den Bot-Namen enthalten
// und bei allen Bots gleich ankommen, erscheinen nur noch einmal.
const HIDE_SERVER_ADS = process.env.HIDE_SERVER_ADS !== '0';
const adSeen = new Map();

function istEigenerBotName(n) {
  const klein = String(n || '').toLowerCase();
  if (!klein) return false;
  return accounts.some(acc => {
    if (acc.name.toLowerCase() === klein) return true;
    if (acc.mcName && String(acc.mcName).toLowerCase() === klein) return true;
    const rt = bots.get(acc.name);
    return !!(rt?.bot?.username && rt.bot.username.toLowerCase() === klein);
  });
}

function istServerAnsage(name, text) {
  if (!HIDE_SERVER_ADS) return false;
  const t = String(text || '').replace(/§[0-9a-fk-or]/gi, '').trim();

  // "Hey <eigener Bot>, ..." -> immer weg. Vorne koennen Symbole aus dem
  // Server-Texturpaket, Leerzeichen oder unsichtbare Zeichen stehen -> ignorieren.
  const kern = t.replace(/^[^\p{L}\p{N}]+/u, '');
  // Bedrock-Spieler haben über Geyser einen Punkt vor dem Namen (".Name")
  const m = /^hey\s+(\.?[A-Za-z0-9_]{2,16})\s*[,!]/i.exec(kern);
  if (m && (istEigenerBotName(m[1]) || (m[1].startsWith('.') && istEigenerBotName(m[1].slice(1))))) return true;

  // Gleiche Nachricht mit anderem Bot-Namen schon gesehen -> nur einmal zeigen
  const key = chatDedupeKey(t);
  if (!key.includes('@')) return false;
  const now = Date.now();
  const vorher = adSeen.get(key);
  adSeen.set(key, { t: now, bot: vorher && now - vorher.t < 20000 ? vorher.bot : name });
  if (adSeen.size > 300) for (const [k, v] of adSeen) if (now - v.t > 60000) adSeen.delete(k);
  return !!(vorher && now - vorher.t < 20000 && vorher.bot !== name);
}

registerChatHook(istServerAnsage);
if (HIDE_SERVER_ADS) console.log('[CHAT] Server-Ansagen ("Hey <Bot>, ...") werden ausgeblendet.');

// Alles, was ein Bot in den Chat schreibt (Panel, Auto-Chat, Discord, ...),
// kann hier mitgelesen werden (fuer Erweiterungen)
const outgoingHooks = [];

function registerOutgoingHook(fn) {
  if (typeof fn === 'function') outgoingHooks.push(fn);
}

// Inventar/Fenster geaendert -> Panel sofort neu laden lassen
function watchInventory(name, bot) {
  let timer = null;
  const melden = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      broadcast('bot:inv', { name });
    }, 120);
  };
  const angehaengt = new WeakSet();
  const anhaengen = w => {
    if (!w || angehaengt.has(w) || typeof w.on !== 'function') return;
    angehaengt.add(w);
    w.on('updateSlot', melden);
  };
  bot.once('spawn', () => anhaengen(bot.inventory));
  bot.on('windowOpen', w => { anhaengen(w); melden(); });
  bot.on('windowClose', melden);
  bot.on('heldItemChanged', melden);
}

function watchOutgoingChat(name, bot) {
  if (!bot || typeof bot.chat !== 'function' || bot.__outgoingWrapped) return;
  const rawChat = bot.chat.bind(bot);
  bot.__outgoingWrapped = true;
  bot.chat = message => {
    for (const hook of outgoingHooks) {
      try { hook(name, String(message)); } catch (err) { console.warn('[CHAT-HOOK]', err.message); }
    }
    return rawChat(message);
  };
}

function botWrite(rt, label, fn) {
  const bot = liveBot(rt);
  if (!bot) return false;

  try {
    fn(bot);
    return true;
  } catch (err) {
    console.warn(`[WRITE] ${rt.name} (${label}):`, err.message);
    return false;
  }
}

function onlineRuntime(name) {
  if (!validAccountName(name)) return null;
  const rt = bots.get(name);
  if (!rt || accountStatus.get(name) !== 'online') return null;
  return liveBot(rt) ? rt : null;
}

// Verbindung geordnet beenden: quit() schreibt selbst noch ein Paket, was auf
// einem bereits toten Socket wieder EPIPE gibt. Deshalb erst pruefen, und wenn
// der Socket schon weg ist, nur noch hart schliessen.
function endRuntime(rt, reason) {
  if (!rt || !rt.bot) return;

  const bot = rt.bot;
  const wasAlive = !!liveBot(rt);

  rt.dead = true;

  try {
    if (wasAlive) bot.quit(reason);
    else bot._client?.socket?.destroy();
  } catch (err) {
    // Beim Beenden interessiert der Grund nicht mehr - Hauptsache, der Socket ist zu
    try {
      bot._client?.socket?.destroy();
    } catch {}
  }
}

// "Account ist woanders eingeloggt" kommt je nach Server/Version als kicked,
// als error ODER als Grund im end-Event an. Deshalb an allen drei Stellen
// mit derselben Erkennung pruefen statt nur bei kicked.
const IN_USE_RE =
  /already (logged|connected|online)|another location|logged in from another|duplicate_login|duplicate login|account.{0,20}in use|bereits (angemeldet|verbunden|online)|anderen? (ort|standort)|von einem anderen/i;

function looksLikeAccountInUse(text) {
  return IN_USE_RE.test(String(text || ''));
}

// Abgerissene Verbindung statt echtem Botfehler:
//  - "client timed out after ..." / keepAliveError -> Server hat zu lange kein
//    Keep-Alive geschickt bzw. wir konnten nicht rechtzeitig antworten
//  - EPIPE / ECONNRESET / ETIMEDOUT / EHOSTUNREACH -> Socket ist einfach weg
const NET_HICCUP_RE =
  /keepalive|client timed out|EPIPE|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|socket hang up|read ECONN|Connection reset/i;

function isNetworkHiccup(text) {
  return NET_HICCUP_RE.test(String(text || ''));
}

// Microsoft/Xbox gibt bei zu vielen Loginversuchen 429 zurueck. Sofort erneut
// zu probieren macht es nur schlimmer - hier hilft nur abwarten. Danach geht es
// aber ganz normal weiter, der Account ist NICHT kaputt.
const XBOX_RE =
  /429|too many requests|login_with_xbox|xbox|XSTS|authentication|auth.{0,15}fail|invalid.{0,10}(token|grant)|rate.?limit/i;

function isXboxThrottle(text) {
  return XBOX_RE.test(String(text || ''));
}

// Serverwartung: der Server ist gerade absichtlich weg und kommt wieder.
// Dauerndes Anklopfen bringt nichts, aufgeben aber erst recht nicht.
const MAINTENANCE_RE =
  /wartung|maintenance|wird neu ?gestartet|restarting|server (is )?(down|restart)|neustart|offline für|closed for/i;

function isMaintenance(text) {
  return MAINTENANCE_RE.test(String(text || ''));
}

// ------------------------------------------------------------
// Zeitplan: Bot laeuft automatisch nur in einem Zeitfenster
// ------------------------------------------------------------

function minutesOfDay(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

// Liegt "jetzt" im Fenster? Ueber Mitternacht (z.B. 22:00-06:00) wird
// korrekt behandelt, indem das Fenster in zwei Teile zerfaellt.
function inScheduleWindow(schedule, date = new Date()) {
  const now = date.getHours() * 60 + date.getMinutes();
  const start = minutesOfDay(schedule.start);
  const stop = minutesOfDay(schedule.stop);

  return start < stop ? now >= start && now < stop : now >= start || now < stop;
}

// true/false = Zeitplan aktiv und sagt an/aus, null = kein Zeitplan
function scheduleWantsOnline(name) {
  const schedule = schedules.get(name);
  if (!schedule || !schedule.enabled) return null;
  return inScheduleWindow(schedule);
}

let lastScheduleCheck = Date.now();

// Reagiert auf den UEBERGANG (Uhrzeit wurde seit dem letzten Lauf ueberschritten),
// nicht auf den Zustand. Sonst wuerde ein manuell gestoppter Bot sofort wieder
// hochfahren, solange das Zeitfenster laeuft.
function timeCrossed(hhmm, fromDate, toDate) {
  const target = minutesOfDay(hhmm);
  const from = fromDate.getHours() * 60 + fromDate.getMinutes();
  const to = toDate.getHours() * 60 + toDate.getMinutes();

  // Tageswechsel zwischen den beiden Pruefungen
  if (to < from) return target > from || target <= to;

  return target > from && target <= to;
}

async function runScheduleTick() {
  if (shuttingDown) return;

  const now = new Date();
  const before = new Date(lastScheduleCheck);

  lastScheduleCheck = now.getTime();

  for (const account of [...accounts]) {
    const schedule = schedules.get(account.name);
    if (!schedule || !schedule.enabled) continue;

    try {
      if (timeCrossed(schedule.start, before, now)) {
        const status = accountStatus.get(account.name) || 'offline';

        if (!['online', 'connecting', 'logging_in'].includes(status)) {
          console.log(`[ZEITPLAN] ${account.name} wird gestartet (${schedule.start}).`);
          await startBot(account.name);
        }
      } else if (timeCrossed(schedule.stop, before, now)) {
        const active =
          bots.has(account.name) ||
          reconnectTimers.has(account.name) ||
          (accountStatus.get(account.name) || 'offline') !== 'offline';

        if (active) {
          console.log(`[ZEITPLAN] ${account.name} wird gestoppt (${schedule.stop}).`);
          await stopBot(account.name);
        }
      }
    } catch (err) {
      console.error(`[ZEITPLAN] ${account.name}:`, err.message);
    }
  }
}

// ------------------------------------------------------------
// Keyword-Alerts: bestimmte Woerter im Chat melden
// ------------------------------------------------------------

function matchedKeyword(text) {
  const lowered = String(text || '').toLowerCase();
  if (alertIgnore.some(t => lowered.includes(t.toLowerCase()))) return null;
  return alertKeywords.find(word => lowered.includes(word.toLowerCase())) || null;
}

// Alles, was das Panel im Steuerung-Tab ueber einen Bot anzeigt. Ersetzt die
// frueher geplante 3D-Live-Ansicht: gleiche Information, aber ohne native
// Module und ohne zusaetzlichen Port.
// Ein Item fuer die Panel-Anzeige (mit eigenem Namen, Lore, Haltbarkeit)
function itemText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') {
    const t = v.trim();
    if (t.startsWith('{') || t.startsWith('[') || t.startsWith('"')) {
      try { return stripSection(componentText(JSON.parse(t))); } catch {}
    }
    return stripSection(t);
  }
  try { return stripSection(componentText(v)); } catch { return ''; }
}

// ---------- Zusatzdaten fuer Vorschauen (Shulker-Inhalt, Karten, Koepfe) ----------

function itemKomponente(it, typ) {
  try { return it.componentMap ? it.componentMap.get(typ)?.data : undefined; } catch { return undefined; }
}

// Alte Versionen (vor 1.20.5) haben die Daten im NBT
function itemNbtWert(it, ...pfad) {
  try {
    let n = it.nbt;
    for (const k of pfad) {
      if (!n) return undefined;
      n = n.value !== undefined && n.type ? n.value : n;
      n = n[k];
    }
    return n && n.type ? n.value : n;
  } catch { return undefined; }
}

// Irgendwo im Objekt nach etwas suchen (Profil-Formate aendern sich je Version)
function tiefSuchen(obj, test, tiefe = 0) {
  if (!obj || typeof obj !== 'object' || tiefe > 5) return undefined;
  if (test(obj)) return obj;
  for (const v of Object.values(obj)) {
    const r = tiefSuchen(v, test, tiefe + 1);
    if (r !== undefined) return r;
  }
  return undefined;
}

// Kopf: Skin-Hash (echter Kopf) oder wenigstens der Spielername
function kopfInfo(it) {
  let prof = itemKomponente(it, 'profile');
  if (prof === undefined) prof = itemNbtWert(it, 'SkullOwner');
  if (!prof) return null;
  if (typeof prof === 'string') return /^[A-Za-z0-9_]{2,16}$/.test(prof) ? { kopfName: prof } : null;
  const tex = tiefSuchen(prof, o => String(o.name || o.Name || '').toLowerCase() === 'textures' && typeof (o.value || o.Value) === 'string');
  if (tex) {
    try {
      const j = JSON.parse(Buffer.from(tex.value || tex.Value, 'base64').toString('utf8'));
      const url = j && j.textures && j.textures.SKIN && j.textures.SKIN.url;
      const hash = url ? String(url).split('/').pop() : '';
      if (/^[0-9a-f]{20,80}$/i.test(hash)) return { kopf: hash.toLowerCase() };
    } catch {}
  }
  const nameObj = tiefSuchen(prof, o => typeof (o.name || o.Name) === 'string' && /^[A-Za-z0-9_]{2,16}$/.test(o.name || o.Name));
  return nameObj ? { kopfName: nameObj.name || nameObj.Name } : null;
}

function kartenId(it) {
  const id = itemKomponente(it, 'map_id');
  if (Number.isInteger(id)) return id;
  const alt = itemNbtWert(it, 'map');
  return Number.isInteger(alt) ? alt : null;
}

// Inhalt eines Shulkers/Bundles als Liste kurzer Items (mit Platz-Nummer)
function behaelterInhalt(bot, it) {
  const out = [];
  const c = itemKomponente(it, 'container') || itemKomponente(it, 'bundle_contents');
  if (c) {
    const liste = Array.isArray(c) ? c : Array.isArray(c.contents) ? c.contents : [];
    liste.forEach((raw, i) => {
      if (!raw || !(raw.itemCount > 0 || raw.count > 0)) return;
      let x = null;
      try {
        // Container-Eintraege sind rohe Netzwerk-Items -> wie im Inventar umwandeln
        x = raw.name && raw.count ? raw : it.constructor.fromNotch(raw);
      } catch {}
      if (x) out.push(itemInfo(bot, x, raw.slot !== undefined ? raw.slot : i, true));
    });
    return out.filter(Boolean);
  }
  // Alte Versionen: BlockEntityTag.Items
  const alt = itemNbtWert(it, 'BlockEntityTag', 'Items');
  const items = alt && (alt.value || alt);
  if (Array.isArray(items)) {
    for (const e of items) {
      const v = k => e[k] && e[k].value !== undefined ? e[k].value : e[k];
      const id = String(v('id') || '').replace(/^minecraft:/, '');
      if (id) out.push({ s: Number(v('Slot')) || out.length, id, name: id, c: Number(v('Count') || v('count')) || 1 });
    }
  }
  return out;
}

function behaelterAnzahl(it) {
  const c = itemKomponente(it, 'container') || itemKomponente(it, 'bundle_contents');
  if (c) {
    const liste = Array.isArray(c) ? c : Array.isArray(c.contents) ? c.contents : [];
    return liste.filter(r => r && (r.itemCount > 0 || r.count > 0)).length;
  }
  const alt = itemNbtWert(it, 'BlockEntityTag', 'Items');
  const items = alt && (alt.value || alt);
  return Array.isArray(items) ? items.length : 0;
}

// ---------- Farbige Item-Texte (Name, Lore, Verzauberungen) wie im Spiel ----------
let nbtLib = null;
try { nbtLib = require('prismarine-nbt'); } catch {}
function nbtEinfach(v) {
  try { if (v && typeof v === 'object' && v.type && 'value' in v && nbtLib) return nbtLib.simplify(v); } catch {}
  return v;
}
// Text-Komponente -> "§e..."-Text; standardFarbe greift, wenn die Komponente selbst keine Farbe hat
function komponenteMotd(bot, v, standardFarbe) {
  try {
    if (v === undefined || v === null) return '';
    let w = nbtEinfach(v);
    if (Array.isArray(w)) w = w.map(nbtEinfach);
    if (typeof w === 'string' && /^\s*[[{"]/.test(w)) { try { w = JSON.parse(w); } catch {} }
    const Kl = bot.__chatKl || (bot.__chatKl = require('prismarine-chat')(bot.registry));
    let m = chatKomponenteZuMotd(Kl, w, 200);
    const eigeneFarbe = w && typeof w === 'object' && !Array.isArray(w) && w.color;
    if (m && standardFarbe && !eigeneFarbe && !/^§(#[0-9a-fA-F]{6}|[0-9a-fA-F])/.test(m)) m = standardFarbe + m;
    return m;
  } catch { return ''; }
}

// ---------- Verzauberungen ----------
const VERZ_DE = {
  aqua_affinity: 'Wasseraffinität', bane_of_arthropods: 'Nemesis der Gliederfüßer', binding_curse: 'Fluch der Bindung',
  blast_protection: 'Explosionsschutz', breach: 'Durchbruch', channeling: 'Entladung', density: 'Dichte',
  depth_strider: 'Wasserläufer', efficiency: 'Effizienz', feather_falling: 'Federfall', fire_aspect: 'Verbrennung',
  fire_protection: 'Feuerschutz', flame: 'Flamme', fortune: 'Glück', frost_walker: 'Eisläufer', impaling: 'Harpune',
  infinity: 'Unendlichkeit', knockback: 'Rückstoß', looting: 'Plünderung', loyalty: 'Treue', luck_of_the_sea: 'Glück des Meeres',
  lunge: 'Ausfall', lure: 'Köder', mending: 'Reparatur', multishot: 'Mehrfachschuss', piercing: 'Durchschuss', power: 'Stärke',
  projectile_protection: 'Schusssicher', protection: 'Schutz', punch: 'Schlag', quick_charge: 'Schnellladen',
  respiration: 'Atmung', riptide: 'Sog', sharpness: 'Schärfe', silk_touch: 'Behutsamkeit', smite: 'Bann',
  soul_speed: 'Seelenläufer', sweeping_edge: 'Schwungkraft', sweeping: 'Schwungkraft', swift_sneak: 'Huschen',
  thorns: 'Dornen', unbreaking: 'Haltbarkeit', vanishing_curse: 'Fluch des Verschwindens', wind_burst: 'Windstoß'
};
const ROEMISCH = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

// Der Server schickt beim Login die Liste der Verzauberungen (ab 1.20.5 sind die
// Item-Daten nur Nummern) - die merken wir uns, dann stimmen auch eigene Verzauberungen
function verzRegistryMerken(bot) {
  try {
    bot._client.on('registry_data', p => {
      try {
        const id = String(p.id || p.codec?.id || '').replace(/^minecraft:/, '');
        if (id !== 'enchantment') return;
        const eintraege = p.entries || p.codec?.entries || [];
        bot.__verzListe = eintraege.map(e => String(e.key || e.id || e.name || '').replace(/^minecraft:/, ''));
        // Eigene Verzauberungen des Servers bringen Name und Farbe gleich mit
        bot.__verzMotd = eintraege.map(e => {
          try {
            const wert = nbtEinfach(e.value);
            const d = wert && wert.description;
            if (!d) return '';
            const dd = nbtEinfach(d);
            if (dd && typeof dd === 'object' && dd.translate && !dd.color && !dd.extra) return '';
            return komponenteMotd(bot, dd, '§7');
          } catch { return ''; }
        });
      } catch {}
    });
  } catch {}
}

function verzName(bot, id) {
  const key = verzKey(bot, id);
  if (!key) return 'Verzauberung #' + id;
  return VERZ_DE[key] || key.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function verzKey(bot, id) {
  let key = '';
  if (typeof id === 'number') {
    key = (bot && bot.__verzListe && bot.__verzListe[id]) || '';
    if (!key) {
      try { key = bot.registry.enchantments[id]?.name || ''; } catch {}
    }
  } else key = String(id || '');
  return key.replace(/^.*[:/]/, '');
}

function verzListeAus(bot, daten) {
  if (!daten) return [];
  const roh = Array.isArray(daten) ? daten : Array.isArray(daten.enchantments) ? daten.enchantments
    : daten.levels && typeof daten.levels === 'object' ? Object.entries(daten.levels).map(([id, level]) => ({ id, level })) : [];
  return roh.map(e => ({ id: e.id !== undefined ? e.id : e.name, lvl: Number(e.level ?? e.lvl ?? 1) || 1 }));
}

// -> { glint, liste: ['Schärfe V', ...] }
function verzauberungen(bot, it) {
  let liste = [];
  let glintOverride;
  try {
    const komp = verzListeAus(bot, itemKomponente(it, 'enchantments'));
    const buch = verzListeAus(bot, itemKomponente(it, 'stored_enchantments'));
    liste = komp.concat(buch);
    const o = itemKomponente(it, 'enchantment_glint_override');
    if (o !== undefined && o !== null) glintOverride = typeof o === 'object' ? !!(o.value ?? o.glint ?? true) : !!o;
  } catch {}
  if (!liste.length && !it.componentMap?.size) {
    try { liste = (it.enchants || []).map(e => ({ id: e.name, lvl: e.lvl })); } catch {}
  }
  const texte = liste.slice(0, 16).map(e => {
    const key = verzKey(bot, e.id);
    const einzel = /^(mending|silk_touch|infinity|aqua_affinity|channeling|flame|multishot|binding_curse|vanishing_curse)$/.test(key);
    const stufe = einzel && e.lvl === 1 ? '' : ' ' + (ROEMISCH[e.lvl] || e.lvl);
    // eigene Server-Verzauberung mit eigener Farbe (z. B. "Eternal" gelb)
    const eigen = typeof e.id === 'number' && bot && bot.__verzMotd && bot.__verzMotd[e.id];
    if (eigen && !VERZ_DE[key]) return eigen + stufe;
    const farbe = /curse/.test(key) ? '§c' : '§7';
    return farbe + verzName(bot, e.id) + stufe;
  });
  return { glint: glintOverride !== undefined ? glintOverride : liste.length > 0, liste: texte };
}

function itemInfo(bot, it, slot, innen) {
  if (!it) return null;
  let dur = null;
  try {
    const max = it.maxDurability;
    if (max && typeof it.durabilityUsed === 'number' && it.durabilityUsed > 0) dur = Math.max(0, 1 - it.durabilityUsed / max);
  } catch {}
  let ench = false, enchListe = [];
  try { const v = verzauberungen(bot, it); ench = v.glint; enchListe = v.liste; } catch {}
  let block = false;
  try { block = !!bot.registry?.blocksByName?.[it.name]; } catch {}
  let name = '', nameMotd = '';
  try { name = it.customName ? itemText(nbtEinfach(it.customName)) : ''; } catch {}
  try { nameMotd = it.customName ? komponenteMotd(bot, it.customName) : ''; } catch {}
  let lore = [], loreMotd = [];
  try {
    const l = it.customLore;
    if (Array.isArray(l)) {
      lore = l.map(x => itemText(nbtEinfach(x))).filter(Boolean).slice(0, 12);
      // Lore ohne eigene Farbe ist im Spiel lila
      loreMotd = l.slice(0, 12).map(x => komponenteMotd(bot, x, '§5')).filter(x => x.replace(/§(#[0-9a-fA-F]{6}|.)/g, '').trim());
    }
  } catch {}
  const info = {
    s: slot,
    id: it.name,
    name: name || it.displayName || it.name,
    c: it.count,
    e: ench,
    b: block,
    d: dur == null ? null : Math.round(dur * 1000) / 1000,
    lore: lore.map(x => x.slice(0, 120))
  };
  if (enchListe.length) info.en = enchListe;
  if (nameMotd && /§/.test(nameMotd)) info.nm = nameMotd.slice(0, 160);
  if (loreMotd.length && loreMotd.some(x => /§/.test(x))) info.lm = loreMotd.map(x => x.slice(0, 200));

  // Vorschau-Daten nur bei den Items, die sie brauchen (haelt die Daten klein)
  try {
    if (/shulker_box$|bundle$/.test(it.name) && !innen) {
      const n = behaelterAnzahl(it);
      if (n) info.inh = n; // Inhalt selbst holt der Browser erst beim Drueberfahren
    }
    if (it.name === 'filled_map') {
      const id = kartenId(it);
      if (id !== null) info.karte = id;
    }
    if (it.name === 'player_head') Object.assign(info, kopfInfo(it) || {});
  } catch {}

  return info;
}

function windowTitle(title) {
  if (!title) return '';
  if (typeof title === 'object') return itemText(title);
  return itemText(String(title));
}

function botDetails(name) {
  const rt = onlineRuntime(name);

  if (!rt) return null;

  const bot = rt.bot;
  const pos = bot.entity?.position;
  const acc = getAccount(name);
  const srv = getServer(acc ? acc.server : undefined);

  const inventory = (() => {
    try {
      return (bot.inventory?.items() || []).slice(0, 45).map(item => ({
        name: item.displayName || item.name,
        count: item.count,
        slot: item.slot
      }));
    } catch {
      return [];
    }
  })();

  // Alle Slots wie im Spiel: 0 Crafting-Ergebnis, 1-4 Crafting, 5-8 Ruestung,
  // 9-35 Inventar, 36-44 Hotbar, 45 Offhand
  const slots = (() => {
    try {
      const out = [];
      const list = bot.inventory?.slots || [];
      for (let i = 0; i <= 45 && i < list.length; i++) {
        const info = itemInfo(bot, list[i], i);
        if (info) out.push(info);
      }
      return out;
    } catch {
      return [];
    }
  })();

  // Offenes Fenster (Kiste, Werkbank, /shop, /ah ...)
  const win = (() => {
    const w = bot.currentWindow;
    if (!w || w === bot.inventory) return null;
    try {
      const size = w.inventoryStart;
      const container = [];
      for (let i = 0; i < size; i++) {
        const info = itemInfo(bot, w.slots[i], i);
        if (info) container.push(info);
      }
      // Spieler-Teil des Fensters (27 Inventar + 9 Hotbar)
      const inv = [];
      for (let i = w.inventoryStart; i < w.inventoryEnd; i++) {
        const info = itemInfo(bot, w.slots[i], i);
        if (info) inv.push(info);
      }
      return {
        id: w.id,
        type: String(w.type || ''),
        title: windowTitle(w.title) || 'Fenster',
        size,
        invStart: w.inventoryStart,
        invEnd: w.inventoryEnd,
        container,
        inv
      };
    } catch {
      return null;
    }
  })();

  const cursor = (() => {
    try {
      const w = bot.currentWindow || bot.inventory;
      return itemInfo(bot, w?.selectedItem, -1);
    } catch {
      return null;
    }
  })();

  const nearWorkbench = (() => {
    try {
      const id = bot.registry?.blocksByName?.crafting_table?.id;
      return !!(id !== undefined && bot.findBlock({ matching: id, maxDistance: 4.5 }));
    } catch {
      return false;
    }
  })();

  const held = (() => {
    try {
      return bot.heldItem ? { name: bot.heldItem.displayName || bot.heldItem.name, count: bot.heldItem.count } : null;
    } catch {
      return null;
    }
  })();

  return {
    name,
    mcName: bot.username || (acc ? acc.mcName : '') || '',
    server: srv.name,
    dimension: String(bot.game?.dimension || '').replace(/^minecraft:/, '') || '-',
    gameMode: bot.game?.gameMode || '-',
    position: pos ? { x: Math.round(pos.x * 10) / 10, y: Math.round(pos.y * 10) / 10, z: Math.round(pos.z * 10) / 10 } : null,
    health: typeof bot.health === 'number' ? Math.round(bot.health * 10) / 10 : null,
    food: typeof bot.food === 'number' ? bot.food : null,
    experience: bot.experience ? bot.experience.level : null,
    ping: typeof bot.player?.ping === 'number' ? bot.player.ping : null,
    timeOfDay: typeof bot.time?.timeOfDay === 'number' ? bot.time.timeOfDay : null,
    isRaining: !!bot.isRaining,
    players: Object.keys(bot.players || {}).length,
    slot: bot.quickBarSlot || 0,
    held,
    inventory,
    slots,
    win,
    cursor,
    nearWorkbench,
    deaths: rt.deaths || 0,
    lastDeath: rt.lastDeath || null
  };
}

function isOwnPlayer(username) {
  const u = String(username || '').toLowerCase();
  if (!u) return false;
  return accounts.some(a => a.mcName && a.mcName.toLowerCase() === u);
}

// Bevorzugt den Primaer-Account; mit serverId nur Bots auf diesem Server
function firstOnlineRuntime(serverId) {
  let list = [...bots.values()].filter(x => accountStatus.get(x.name) === 'online' && liveBot(x));
  if (serverId) list = list.filter(x => (getAccount(x.name)?.server || hauptServerId()) === serverId);
  return list.find(x => x.name === getPrimary()) || list[0];
}

// Sendet eine Nachricht ueber den ersten online Bot, gibt dessen Namen zurueck
function sendMinecraftChat(text, serverId) {
  const runtime = firstOnlineRuntime(serverId);
  if (!runtime) return null;

  const ok = botWrite(runtime, 'chat', bot => bot.chat(cleanMessage(text).slice(0, MAX_CHAT_LENGTH)));

  return ok ? runtime.name : null;
}

// Chatzeile ans Panel (dedupliziert, weil jeder Bot dieselbe Zeile sieht).
// Jede Zeile bekommt die Server-ID des sendenden Accounts, damit der Chat
// im Panel pro Server getrennt angezeigt werden kann.
// motd: dieselbe Zeile mit §-Formatierung (Rangfarben) - optional, leer wenn
// die Nachricht keine Formatierung hat oder prismarine-chat sie nicht liefert.
// ---------- Chat-Popups (Hover/Klick wie in Minecraft) ----------
// Zerlegt eine Chatnachricht in Stuecke mit eigenem Popup oder Klick-Befehl.
// Ergebnis nur, wenn wirklich etwas dabei ist - sonst bleibt die Zeile wie bisher.

function chatEreignis(node, alt, neu) {
  const e = node[alt] || (node.json && (node.json[alt] || node.json[neu]));
  return e && typeof e === 'object' && typeof e.action === 'string' ? e : null;
}

function chatKomponenteZuMotd(Klasse, wert, max = 800) {
  try {
    if (wert === undefined || wert === null) return '';
    if (typeof wert === 'string') {
      // manchmal als JSON-Text verpackt
      if (/^\s*[[{"]/.test(wert)) { try { wert = JSON.parse(wert); } catch {} }
    }
    if (Array.isArray(wert)) wert = { text: '', extra: wert };
    if (typeof wert === 'string' || typeof wert === 'number') wert = { text: String(wert) };
    return String(new Klasse(wert).toMotd()).slice(0, max);
  } catch {
    return '';
  }
}

function chatHoverDaten(Klasse, h) {
  const a = h.action;
  if (a === 'show_text') {
    const m = chatKomponenteZuMotd(Klasse, h.contents !== undefined ? h.contents : h.value);
    return m ? { m } : null;
  }
  if (a === 'show_item') {
    const it = h.contents && typeof h.contents === 'object' ? h.contents : h;
    const id = String(it.id || '').replace(/^minecraft:/, '');
    if (!id) return null;
    const comps = it.components || {};
    const komp = k => comps['minecraft:' + k] !== undefined ? comps['minecraft:' + k] : comps[k];
    const name = chatKomponenteZuMotd(Klasse, komp('custom_name') || komp('item_name'), 120);
    const loreRoh = komp('lore');
    const lore = Array.isArray(loreRoh) ? loreRoh.slice(0, 12).map(l => chatKomponenteZuMotd(Klasse, l, 160)) : [];
    const ench = komp('enchantments');
    return { i: { id, c: Number(it.count || it.Count) || 1, n: name, lore, e: !!(ench && Object.keys(ench.levels || ench).length) } };
  }
  if (a === 'show_entity') {
    const en = h.contents && typeof h.contents === 'object' ? h.contents : h;
    const name = chatKomponenteZuMotd(Klasse, en.name, 120);
    const typ = String(en.type || en.id || '').replace(/^minecraft:/, '');
    return name || typ ? { m: (name || typ) + (typ ? '\n\u00a77' + typ : '') } : null;
  }
  return null;
}

function chatKlickDaten(k) {
  const a = k.action;
  const v = k.value !== undefined ? k.value : k.command !== undefined ? k.command : k.url !== undefined ? k.url : k.page;
  if (v === undefined || v === null) return null;
  if (!['run_command', 'suggest_command', 'open_url', 'copy_to_clipboard'].includes(a)) return null;
  const wert = String(v).slice(0, 256);
  if (a === 'open_url' && !/^https?:\/\//i.test(wert)) return null;
  return { a, v: wert };
}

function chatSegmente(msg) {
  if (!msg || typeof msg.toMotd !== 'function') return null;
  const Klasse = msg.constructor;
  const seg = [], hov = [], klick = [];
  const hovIdx = new Map(), klickIdx = new Map();
  let gefunden = false;

  const index = (daten, liste, map) => {
    if (!daten) return -1;
    const key = JSON.stringify(daten);
    if (map.has(key)) return map.get(key);
    if (liste.length >= 12) return -1;
    liste.push(daten);
    map.set(key, liste.length - 1);
    return liste.length - 1;
  };

  function walk(node, parent, h, k, tiefe) {
    if (!node || tiefe > 12 || seg.length > 80) return;
    const eigenH = chatEreignis(node, 'hoverEvent', 'hover_event');
    const eigenK = chatEreignis(node, 'clickEvent', 'click_event');
    const hi = eigenH ? index(chatHoverDaten(Klasse, eigenH), hov, hovIdx) : h;
    const ki = eigenK ? index(chatKlickDaten(eigenK), klick, klickIdx) : k;
    if (hi >= 0 || ki >= 0) gefunden = true;

    // Nur der eigene Text dieses Bausteins (ohne Kinder), mit geerbter Formatierung
    const kinder = node.extra;
    node.extra = undefined;
    let eigen = '';
    try { eigen = String(node.toMotd(undefined, parent || {}, 0)); } catch {}
    node.extra = kinder;

    if (eigen) {
      const letzte = seg[seg.length - 1];
      if (letzte && letzte[1] === hi && letzte[2] === ki) letzte[0] += eigen;
      else seg.push([eigen, hi, ki]);
    }
    if (Array.isArray(kinder)) for (const c of kinder) walk(c, node, hi, ki, tiefe + 1);
  }

  try { walk(msg, null, -1, -1, 0); } catch { return null; }
  if (!gefunden) return null;
  for (const s of seg) s[0] = s[0].replace(/[\r\n]+/g, ' ').slice(0, 600);
  return { seg: seg.slice(0, 60), hov, klick };
}

function addChatLine(botName, text, motd = '', extras = null) {
  const now = Date.now();
  const acc = getAccount(botName);
  const srv = getServer(acc ? acc.server : undefined);
  const serverId = srv ? srv.id : '';

  // Jeder Bot auf demselben Server sieht dieselbe Servernachricht. Frueher wurde
  // nur ein 1,5-Sekunden-Fenster geprueft - laggt der Server oder joinen die Bots
  // versetzt, kam dieselbe Zeile trotzdem mehrfach im Panel an (einmal pro Account).
  //
  // Jetzt wird gemerkt, WELCHER Bot eine Zeile zuerst gemeldet hat:
  //   - dieselbe Zeile von einem ANDEREN Bot -> unterdruecken (das ist die Dopplung)
  //   - dieselbe Zeile vom GLEICHEN Bot -> durchlassen, sobald der kurze
  //     Schutz gegen echte Doppelpakete vorbei ist (jemand schreibt zweimal dasselbe)
  const dedupeKey = serverId + '\u0000' + text;
  const seen = recentLines.get(dedupeKey);

  if (seen) {
    const age = now - seen.at;
    const vonAnderemBot = seen.bot !== botName;

    if (vonAnderemBot ? age < CHAT_DEDUPE_CROSS_MS : age < CHAT_DEDUPE_SAME_MS) return;
  }

  recentLines.set(dedupeKey, { at: now, bot: botName });

  if (recentLines.size > 400) {
    for (const [k, v] of recentLines) {
      if (now - v.at > CHAT_DEDUPE_CROSS_MS) recentLines.delete(k);
    }
  }

  // Keyword-Treffer: im Panel hervorheben und per Discord melden
  const keyword = matchedKeyword(text);

  const line = { t: now, bot: botName, text, server: serverId, alert: keyword || null };

  // Nur mitschicken, wenn wirklich Formatierung drinsteckt - sonst waere es
  // doppelt dieselbe Zeichenkette in jedem Verlaufseintrag.
  if (motd && motd.includes('\u00a7')) line.motd = motd;

  // Popups/Klick-Befehle wie in Minecraft (nur wenn vorhanden)
  if (extras && extras.seg && extras.seg.length) {
    line.seg = extras.seg;
    if (extras.hov.length) line.hov = extras.hov;
    if (extras.klick.length) line.klick = extras.klick;
  }

  chatHistory.push(line);
  if (chatHistory.length > 500) chatHistory.shift();

  broadcast('chatline', line);

  // Chat nach Discord - gesammelt und mit Farben (siehe discordChatLine)
  discordChatLine(line);

  // Gleiche Zeile von mehreren Bots nur einmal melden (Namen herausgerechnet)
  if (keyword && discordOnce(`alert:${keyword}:${chatDedupeKey(text)}`, 20000)) {
    discordAlert(
      'alerts',
      `🔔 ${keyword}`,
      `>>> ${text.slice(0, 1500)}`,
      [
        { name: 'Server', value: srv ? srv.name : '?', inline: true },
        { name: 'Gesehen von', value: botName || '?', inline: true }
      ],
      { color: 0xf0a020, footer: 'Nicht mehr melden: im Panel Rechtsklick auf die Zeile → Ausnahme', pingRole: keywordPingRoleId || DISCORD_ALERT_ROLE_ID }
    ).catch(() => {});
  }
}

// Wird von startBot() direkt nach createBot aufgerufen
function attachPanelHooks(name, bot, runtime) {
  const isCurrent = () => bots.get(name) === runtime;
  const timers = [];

  // Zeitpunkt des letzten Keep-Alive-Pakets mitschreiben. Genau dieses Paket
  // haelt die Verbindung am Leben: bleibt es MC_TIMEOUT lang aus, kappt
  // minecraft-protocol selbst mit "client timed out ..." / keepAliveError.
  // Beim Trennen sieht man damit sofort, ob der Server aufgehoert hat zu senden
  // (dann liegt es nicht am Panel) oder ob die Pakete bis zuletzt ankamen.
  try {
    // Haengende Fenster-Warter von mineflayer aufraeumen (siehe Funktion)
    fensterWarterAufraeumen(bot);

    // Kartenbilder mitschneiden (fuer die Vorschau im Inventar)
    bot._client?.on('map', p => {
      try { karteEmpfangen(getAccount(name)?.server, p); } catch {}
    });

    bot._client?.on('keep_alive', () => {
      runtime.lastKeepAlive = Date.now();
      runtime.keepAlives = (runtime.keepAlives || 0) + 1;
    });
  } catch {
    // Aeltere/abweichende Versionen: dann fehlt nur die Diagnose, sonst nichts
  }

  bot.on('message', jsonMsg => {
    if (!isCurrent()) return;

    let text = '';
    try {
      text = jsonMsg.toString();
    } catch {
      return;
    }

    text = text.replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!text) return;

    // Dieselbe Nachricht nochmal MIT Formatierung: toMotd() liefert den Text
    // samt §-Codes (Rangfarben, fett, kursiv ...) und loest dabei auch
    // uebersetzte Serverbausteine korrekt auf. Daraus baut das Panel spaeter
    // die echten Farben, und Discord bekommt daraus ANSI-Farben.
    let motd = '';
    try {
      if (typeof jsonMsg.toMotd === 'function') {
        motd = String(jsonMsg.toMotd()).replace(/[\r\n]+/g, ' ').slice(0, 1200);
      }
    } catch {
      // Aeltere prismarine-chat-Version: dann gibt es eben nur den reinen Text
    }

    // Warteschlangen-Position (best effort)
    if (/warteschlange|queue/i.test(text)) {
      const m = text.match(/(\d{1,5})/);

      if (m) {
        const pos = Number(m[1]);
        const cur = queueInfo.get(name);
        queueInfo.set(name, { pos, at: Date.now() });
        if (!cur || cur.pos !== pos) pushAccounts();
      }
    }

    // Erweiterungen lesen mit und koennen Zeilen ausblenden -
    // ausgeblendete Zeilen landen weder im Panel-Chat noch in Discord
    let ausblenden = false;
    for (const hook of chatHooks) {
      try {
        if (hook(name, text) === true) ausblenden = true;
      } catch (err) {
        console.warn('[CHAT-HOOK]', err.message);
      }
    }
    if (ausblenden) return;

    let extras = null;
    try { extras = chatSegmente(jsonMsg); } catch {}

    addChatLine(name, text, motd, extras);
  });

  // Auto-Chat: Nachrichten/Befehle nach dem Spawn mit Verzoegerung
  bot.once('spawn', () => {
    for (const e of autochat.get(name) || []) {
      timers.push(
        setTimeout(() => {
          // Verbindung kann in der Verzoegerung weggebrochen sein -> nicht blind schreiben
          if (!isCurrent()) return;
          botWrite(runtime, 'autochat', b => b.chat(e.text));
        }, autochatWartezeitMs(e))
      );
    }
  });

  bot.on('heldItemChanged', () => {
    if (isCurrent()) pushAccounts();
  });

  bot.once('end', () => {
    // Sofort als tot markieren - ab hier darf NICHTS mehr in den Socket
    // geschrieben werden (siehe liveBot/botWrite), sonst gibt es EPIPE.
    runtime.dead = true;

    timers.forEach(clearTimeout);
    queueInfo.delete(name);

    for (const [key, t] of controlTimers) {
      if (key.startsWith(name + ':')) {
        clearTimeout(t);
        controlTimers.delete(key);
      }
    }
  });
}

// ------------------------------------------------------------
// Discord helpers
// ------------------------------------------------------------

function discordChannel(key) {
  return discordChannels.get(key) || null;
}

async function discordSend(key, content, extra = {}) {
  const channel = discordChannel(key);
  if (!channel?.isTextBased()) return;

  try {
    await channel.send({
      content: String(content || '').slice(0, 1900),
      allowedMentions: { parse: [] },
      ...extra
    });
  } catch (err) {
    console.error('[DISCORD]', err.message);
  }
}

async function discordEmbed(key, title, description, fields = []) {
  const channel = discordChannel(key);
  if (!channel?.isTextBased()) return;

  try {
    const embed = new EmbedBuilder()
      .setTitle(String(title).slice(0, 256))
      .setDescription(String(description || '').slice(0, 4096) || null)
      .setTimestamp();

    if (fields.length) {
      embed.addFields(
        fields.slice(0, 25).map(field => ({
          name: String(field.name).slice(0, 256),
          value: String(field.value || '-').slice(0, 1024),
          inline: !!field.inline
        }))
      );
    }

    await channel.send({
      embeds: [embed],
      allowedMentions: { parse: [] }
    });
  } catch (err) {
    console.error('[DISCORD EMBED]', err.message);
  }
}

// Wichtige Meldung mit echtem Ping (Tod, Keyword-Treffer). Ohne konfigurierte
// Alarm-Rolle bleibt es eine normale Nachricht ohne Erwaehnung.
async function discordAlert(key, title, description, fields = [], opts = {}) {
  const channel = discordChannel(key) || discordChannel('logs') || discordChannel('status');
  if (!channel?.isTextBased()) return;

  try {
    const embed = new EmbedBuilder()
      .setTitle(String(title).slice(0, 256))
      .setDescription(String(description || '').slice(0, 4096) || null)
      .setColor(opts.color != null ? opts.color : 0xed4245)
      .setTimestamp();
    if (opts.footer) embed.setFooter({ text: String(opts.footer).slice(0, 2048) });

    if (fields.length) {
      embed.addFields(
        fields.slice(0, 25).map(field => ({
          name: String(field.name).slice(0, 256),
          value: String(field.value || '-').slice(0, 1024),
          inline: !!field.inline
        }))
      );
    }

    const rolle = opts.pingRole !== undefined ? opts.pingRole : DISCORD_ALERT_ROLE_ID;
    await channel.send({
      content: rolle ? `<@&${rolle}>` : undefined,
      embeds: [embed],
      allowedMentions: rolle ? { roles: [rolle] } : { parse: [] }
    });
  } catch (err) {
    console.error('[DISCORD ALERT]', err.message);
  }
}

// ------------------------------------------------------------
// Kurze Statusmeldungen statt grosser Embeds
// ------------------------------------------------------------
//
// Fruher gab es pro Zustandswechsel ein Embed mit Titel, Beschreibung und zwei
// Feldern. Bei mehreren Bots und einem Serverneustart waren das dutzende
// Nachrichten in Folge. Jetzt:
//   - Routinekram (verbindet / reconnect / angemeldet) wird gar nicht gemeldet
//   - alles andere ist eine Zeile, die in einem Zeitfenster gesammelt und
//     als EINE Nachricht geschickt wird
//   - nur echte Probleme pingen die Alarmrolle

const noteQueue = [];
let noteTimer = null;

// Die letzten Ereignisse stehen direkt in der Statusnachricht
const recentEvents = [];
const MAX_RECENT_EVENTS = 8;

// "🟢 **Name** ist online." -> { icon, name, rest }
function splitNote(line) {
  const m = /^(\S+)\s+\*\*(.+?)\*\*\s*(.*)$/s.exec(line);
  return m ? { icon: m[1], name: m[2], rest: m[3] } : null;
}

// Gleiche Meldungen fuer mehrere Accounts zusammenfassen:
// "🟢 **A** ist online." + "🟢 **B** ist online." -> "🟢 **A**, **B** ist online."
function mergeNotes(lines) {
  const out = [];
  const groups = new Map();

  for (const line of lines) {
    const p = splitNote(line);
    if (!p) { out.push({ line }); continue; }

    const key = p.icon + '|' + p.rest;
    if (groups.has(key)) {
      const g = groups.get(key);
      if (!g.names.includes(p.name)) g.names.push(p.name);
      continue;
    }

    const g = { icon: p.icon, rest: p.rest, names: [p.name] };
    groups.set(key, g);
    out.push({ group: g });
  }

  return out.map(o => {
    if (o.line) return o.line;
    const g = o.group;
    const namen = g.names.length > 6
      ? g.names.slice(0, 6).map(n => `**${n}**`).join(', ') + ` +${g.names.length - 6}`
      : g.names.map(n => `**${n}**`).join(', ');
    return `${g.icon} ${namen} ${mehrzahl(g.rest, g.names.length)}`.trim();
  });
}

// "ist online" -> "sind online", wenn es mehrere sind
function mehrzahl(rest, anzahl) {
  return anzahl > 1 ? String(rest).replace(/^ist\b/, 'sind').replace(/^hat\b/, 'haben') : rest;
}

function addRecentEvent(line) {
  const t = Date.now();
  const p = splitNote(line);
  const last = recentEvents[recentEvents.length - 1];

  // innerhalb von 2 Minuten gleiche Meldung -> an die vorige anhaengen
  if (p && last && last.p && last.p.icon === p.icon && last.p.rest === p.rest && t - last.t < 120000) {
    if (!last.names.includes(p.name)) last.names.push(p.name);
    last.t = t;
  } else {
    recentEvents.push({ t, line, p, names: p ? [p.name] : [] });
    if (recentEvents.length > MAX_RECENT_EVENTS) recentEvents.shift();
  }

  statusDirty = true;
}

function recentEventText(e) {
  const uhr = new Date(e.t).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  let text = e.line;
  if (e.p && e.names.length > 1) {
    const namen = e.names.length > 5
      ? e.names.slice(0, 5).map(n => `**${n}**`).join(', ') + ` +${e.names.length - 5}`
      : e.names.map(n => `**${n}**`).join(', ');
    text = `${e.p.icon} ${namen} ${mehrzahl(e.p.rest, e.names.length)}`;
  }
  return `\`${uhr}\` ${text}`.slice(0, 200);
}

// wichtig = Alarmrolle pingen, routine = nur in der Statusnachricht, nicht in den Logs
function discordNote(text, wichtig = false, routine = false) {
  const line = String(text || '').trim();
  if (!line) return;

  addRecentEvent(line);
  if (routine) return;

  noteQueue.push({ line, wichtig });

  // Sammeln statt sofort senden: bei einem Serverneustart kommen alle Bots
  // fast gleichzeitig - das wird dann EINE Nachricht statt zehn.
  if (noteTimer) return;

  noteTimer = setTimeout(() => {
    noteTimer = null;

    const batch = noteQueue.splice(0, noteQueue.length);
    if (!batch.length) return;

    const wichtig = batch.some(b => b.wichtig);
    const lines = mergeNotes(batch.map(b => b.line));
    const text = lines.join('\n').slice(0, 3900);

    const channel = discordChannel('logs') || discordChannel('status');
    if (!channel?.isTextBased()) return;

    const farbe = wichtig ? 0xed4245 : /gekickt|❌|⚠️/.test(text) ? 0xf0a020 : 0x5865f2;
    const embed = new EmbedBuilder().setDescription(text).setColor(farbe).setTimestamp();

    channel
      .send({
        content: wichtig && DISCORD_ALERT_ROLE_ID ? `<@&${DISCORD_ALERT_ROLE_ID}>` : undefined,
        embeds: [embed],
        allowedMentions: wichtig && DISCORD_ALERT_ROLE_ID ? { roles: [DISCORD_ALERT_ROLE_ID] } : { parse: [] }
      })
      .catch(err => console.error('[DISCORD]', err.message));
  }, DISCORD_NOTE_DELAY);

  noteTimer.unref?.();
}

// Allgemeines Embed fuer Erweiterungen
async function discordPost(key, { title, description, color, fields, footer, url } = {}) {
  const channel = discordChannel(key);
  if (!channel?.isTextBased() || !EmbedBuilder) return false;

  try {
    const embed = new EmbedBuilder().setTimestamp();
    if (title) embed.setTitle(String(title).slice(0, 256));
    if (description) embed.setDescription(String(description).slice(0, 4096));
    if (color != null) embed.setColor(color);
    if (footer) embed.setFooter({ text: String(footer).slice(0, 2048) });
    if (url) embed.setURL(url);
    if (Array.isArray(fields) && fields.length) {
      embed.addFields(
        fields.slice(0, 25).map(f => ({
          name: String(f.name).slice(0, 256),
          value: String(f.value || '-').slice(0, 1024),
          inline: !!f.inline
        }))
      );
    }
    await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    return true;
  } catch (err) {
    console.error('[DISCORD POST]', err.message);
    return false;
  }
}

// ------------------------------------------------------------
// Discord aufraeumen: alle Panel-Kanaele ausser dem Chat leeren
// ------------------------------------------------------------
// Bis 14 Tage alte Nachrichten gehen in einem Rutsch (bulkDelete), aeltere muss
// Discord einzeln loeschen (ca. 1 pro Sekunde). Angepinnte Nachrichten bleiben.
let cleanupRunning = false;

async function discordCleanup(onProgress) {
  if (cleanupRunning) return { error: 'Läuft bereits.' };
  if (!discord) return { error: 'Discord ist nicht verbunden.' };
  cleanupRunning = true;

  const ergebnis = {};
  try {
    for (const key of ['status', 'logs', 'alerts', 'auth']) {
      const channel = discordChannel(key);
      if (!channel?.messages || typeof channel.bulkDelete !== 'function') continue;
      let geloescht = 0;

      for (let runde = 0; runde < 200; runde++) {
        let batch;
        try {
          batch = await channel.messages.fetch({ limit: 100 });
        } catch (err) {
          console.warn(`[DISCORD] #${channel.name}: ${err.message}`);
          break;
        }

        const weg = batch.filter(m => !m.pinned);
        if (!weg.size) break;

        const grenze = Date.now() - 13.5 * 24 * 3600 * 1000;
        const jung = weg.filter(m => m.createdTimestamp > grenze);
        const alt = weg.filter(m => m.createdTimestamp <= grenze);

        if (jung.size >= 2) {
          const r = await channel.bulkDelete(jung, true).catch(err => {
            console.warn(`[DISCORD] #${channel.name}: ${err.message}`);
            return null;
          });
          if (!r) break;
          geloescht += r.size;
        } else if (jung.size === 1) {
          await jung.first().delete().catch(() => {});
          geloescht++;
        }

        for (const m of alt.values()) {
          await m.delete().catch(() => {});
          geloescht++;
          await sleep(1100);
        }

        if (onProgress) onProgress(key, geloescht);
      }

      ergebnis[channel.name] = geloescht;
      console.log(`[DISCORD] #${channel.name}: ${geloescht} Nachrichten gelöscht`);
    }
  } finally {
    cleanupRunning = false;
    // Statusnachricht frisch anlegen
    statusMessage = null;
    recentEvents.length = 0;
    await updateStatusOverview().catch(() => {});
  }

  return { ok: true, ergebnis };
}

function cleanupText(r) {
  if (r.error) return '❌ ' + r.error;
  const teile = Object.entries(r.ergebnis || {}).map(([n, z]) => `#${n}: ${z}`);
  return '🧹 Aufgeräumt – ' + (teile.join(' · ') || 'nichts gefunden') + '. Der Chat-Kanal wurde nicht angefasst.';
}

// Rolle fuer Stichwort-Pings ueber den Namen finden (z.B. "AFK Manager")
async function resolveKeywordPing(client) {
  if (keywordPingRoleId) return;
  try {
    const guild = client.guilds.cache.get(DISCORD_GUILD_ID) || (await client.guilds.fetch(DISCORD_GUILD_ID));
    const roles = await guild.roles.fetch();
    const gesucht = DISCORD_KEYWORD_PING.replace(/^@/, '').trim().toLowerCase();
    const role = roles.find(r => r.name.toLowerCase() === gesucht);
    if (role) {
      keywordPingRoleId = role.id;
      console.log(`[DISCORD] Stichwort-Treffer pingen @${role.name}`);
      if (!role.mentionable) {
        console.warn(`[DISCORD] Rolle @${role.name} ist nicht "erwähnbar" - der Bot braucht das Recht "@everyone, @here und alle Rollen erwähnen" oder die Rolle muss erwähnbar sein.`);
      }
    } else {
      console.warn(`[DISCORD] Rolle "${DISCORD_KEYWORD_PING}" nicht gefunden - Stichwort-Treffer ohne Ping.`);
    }
  } catch (err) {
    console.warn('[DISCORD] Rolle für Stichwort-Ping nicht gefunden:', err.message);
  }
}

// Alte Kanalnamen einmalig umbenennen (braucht "Kanäle verwalten"; sonst bleibt der Name)
async function renameOldChannels() {
  const plan = [
    ['alerts', /bot-?steuerung/i, 'bot-steuerung', '🔔', 'stichwort-alarm'],
  ];

  for (const [key, re, , icon, neu] of plan) {
    const ch = discordChannel(key);
    if (!ch || !re.test(ch.name || '') || typeof ch.setName !== 'function') continue;

    // Schreibweise beibehalten: "🎮・bot-steuerung" -> "🔔・stichwort-alarm"
    const m = /^(\p{Extended_Pictographic}️?)(\s*\S?\s*)?(.*)$/u.exec(ch.name);
    const name = m && m[1] ? icon + (m[2] || '') + neu : neu;

    try {
      await ch.setName(name, 'AFK-Panel: Kanal hat eine neue Aufgabe');
      console.log(`[DISCORD] Kanal umbenannt: #${name}`);
    } catch (err) {
      console.warn(`[DISCORD] Kanal ${ch.name} konnte nicht umbenannt werden (${err.message}) - bitte selbst umbenennen.`);
    }
  }
}

// ------------------------------------------------------------
// Chat nach Discord - mit den echten Rangfarben
// ------------------------------------------------------------
//
// Discord kann Farben nur in einem Codeblock mit der Sprache "ansi". Die
// §-Codes aus Minecraft werden daher auf ANSI-Farben umgesetzt. Discord kennt
// acht Grundfarben plus "hell" - damit lassen sich die 16 Minecraft-Farben
// sauber abbilden.
const MOTD_TO_ANSI = {
  0: '30', // schwarz
  1: '34', // dunkelblau
  2: '32', // dunkelgruen
  3: '36', // dunkles tuerkis
  4: '31', // dunkelrot
  5: '35', // dunkelviolett
  6: '33', // gold
  7: '37', // grau
  8: '1;30', // dunkelgrau
  9: '1;34', // blau
  a: '1;32', // gruen
  b: '1;36', // tuerkis
  c: '1;31', // rot
  d: '1;35', // helllila
  e: '1;33', // gelb
  f: '1;37' // weiss
};

const ANSI_RESET = '\u001b[0m';

// Hex-Farben (neuere Server) auf die naechstgelegene der 16 Farben abbilden,
// damit auch die nicht einfach verlorengehen.
function hexZuAnsi(hex) {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);

  if ([r, g, b].some(v => Number.isNaN(v))) return null;

  const hell = Math.max(r, g, b) > 140;
  const stark = v => (v > 100 ? 1 : 0);
  const muster = `${stark(r)}${stark(g)}${stark(b)}`;

  const basis = { '000': '30', '100': '31', '010': '32', '110': '33', '001': '34', '101': '35', '011': '36', '111': '37' };
  const code = basis[muster] || '37';

  return hell ? '1;' + code : code;
}

function motdZuAnsi(motd) {
  let out = '';
  let i = 0;

  while (i < motd.length) {
    const zeichen = motd[i];

    if (zeichen !== '§') {
      out += zeichen;
      i++;
      continue;
    }

    const rest = motd.slice(i + 1);

    // Hex-Farbe in der Form §#rrggbb
    const hex = /^#[0-9a-fA-F]{6}/.exec(rest);

    if (hex) {
      const code = hexZuAnsi(hex[0]);
      out += code ? `\u001b[${code}m` : '';
      i += 1 + hex[0].length;
      continue;
    }

    const code = rest[0] ? rest[0].toLowerCase() : '';
    i += 2;

    if (MOTD_TO_ANSI[code]) out += `\u001b[${MOTD_TO_ANSI[code]}m`;
    else if (code === 'l') out += '\u001b[1m';
    else if (code === 'n') out += '\u001b[4m';
    else if (code === 'r') out += ANSI_RESET;
    // k (verschleiert), o (kursiv), m (durchgestrichen) kann Discord nicht
  }

  return out;
}

// Reiner Text ohne jede Formatierung
function motdStrip(motd) {
  return String(motd || '').replace(/§(#[0-9a-fA-F]{6}|.)/g, '');
}

// Chat pro Server getrennt: der erste Server bleibt in #chat, jeder weitere
// bekommt einen eigenen Kanal (#chat-<servername>) neben #chat.
const chatQueues = new Map();      // serverId -> [Zeilen]
const chatTimers = new Map();      // serverId -> Timer
const chatKanaele = new Map();     // serverId -> Promise<Kanal|null>
const chatKanalServer = new Map(); // Discord-Kanal-ID -> serverId

function hauptServerId() {
  return servers[0] ? servers[0].id : '';
}

function chatKanalName(srv) {
  const slug = String(srv.name || srv.host || srv.id).toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return 'chat-' + (slug || 'server');
}

async function chatKanalSuchen(serverId, haupt) {
  const srv = getServer(serverId);
  const name = chatKanalName(srv);
  try {
    const alle = await haupt.guild.channels.fetch();
    const ohneDeko = n => String(n || '').toLowerCase().replace(/^[^a-z0-9]+/, '');
    let ch = alle.find(c => c && c.type === ChannelType.GuildText && ohneDeko(c.name) === name);
    if (!ch) {
      ch = await haupt.guild.channels.create({
        name,
        type: ChannelType.GuildText,
        parent: haupt.parentId || undefined,
        topic: `Minecraft-Chat von ${srv.name} (${srv.host}) – was du hier schreibst, geht auf diesem Server ins Spiel.`
      });
      console.log(`[DISCORD] Chat-Kanal für ${srv.name} angelegt: #${name}`);
    }
    chatKanalServer.set(ch.id, serverId);
    return ch;
  } catch (err) {
    console.warn(`[DISCORD] Chat-Kanal für ${srv.name} geht nicht (${err.message}) - Chat landet in #chat.`);
    // spaeter nochmal versuchen (z.B. nachdem das Recht vergeben wurde)
    setTimeout(() => chatKanaele.delete(serverId), 10 * 60 * 1000).unref?.();
    return null;
  }
}

// Kanal fuer den Chat eines Servers (null = Hauptkanal mit Ueberschrift)
function chatKanalFuer(serverId) {
  const haupt = discordChannel('chat');
  if (!haupt) return Promise.resolve(null);
  if (!serverId || serverId === hauptServerId() || !servers.some(x => x.id === serverId)) return Promise.resolve(haupt);
  if (!chatKanaele.has(serverId)) chatKanaele.set(serverId, chatKanalSuchen(serverId, haupt));
  return chatKanaele.get(serverId);
}

// Beim Discord-Start: Kanaele fuer alle Server mit Accounts bereitlegen,
// damit Schreiben in #chat-<server> sofort funktioniert
function chatKanaeleVorbereiten() {
  const benutzt = new Set(accounts.map(a => a.server));
  for (const srv of servers) {
    if (srv.id !== hauptServerId() && benutzt.has(srv.id)) chatKanalFuer(srv.id);
  }
}

// Server-Ansagen kommen bei jedem Bot an ("Hey <Botname>, ...").
// Nach Discord geht so eine Nachricht nur EINMAL.
const chatSeen = new Map();

function chatDedupeKey(text) {
  let t = String(text || '');
  const namen = new Set();
  for (const acc of accounts) {
    namen.add(acc.name);
    if (acc.mcName) namen.add(acc.mcName);
    const rt = bots.get(acc.name);
    if (rt?.bot?.username) namen.add(rt.bot.username);
  }
  for (const n of namen) {
    if (!n) continue;
    // Keine \b-Grenzen: Bedrock-Namen beginnen mit einem Punkt (".Name")
    t = t.replace(new RegExp('(?<![\\w.])' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w])', 'gi'), '@');
  }
  return t.toLowerCase();
}

function discordChatLine(line) {
  if (!discordChannel('chat')) return;

  const serverId = line.server || hauptServerId();
  const key = serverId + '|' + chatDedupeKey(line.text);
  const now = Date.now();
  const zuletzt = chatSeen.get(key);
  if (zuletzt && now - zuletzt < 20000 && key.includes('@')) return;
  chatSeen.set(key, now);
  if (chatSeen.size > 500) {
    for (const [k, t] of chatSeen) if (now - t > 60000) chatSeen.delete(k);
  }

  if (!chatQueues.has(serverId)) chatQueues.set(serverId, []);
  const queue = chatQueues.get(serverId);
  queue.push(line);

  // Notbremse bei Chatflut: lieber die aeltesten Zeilen fallenlassen, als
  // unbegrenzt Speicher zu sammeln.
  if (queue.length > 300) queue.splice(0, queue.length - 300);

  if (chatTimers.has(serverId)) return;

  const timer = setTimeout(async () => {
    chatTimers.delete(serverId);

    const batch = queue.splice(0, queue.length);
    if (!batch.length) return;

    const kanal = await chatKanalFuer(serverId);
    const haupt = discordChannel('chat');
    const ziel = kanal || haupt;
    if (!ziel?.isTextBased?.()) return;

    // Landet der Chat eines anderen Servers doch in #chat: farbige Ueberschrift
    const srv = getServer(serverId);
    const fremd = ziel === haupt && serverId !== hauptServerId() && servers.length > 1;

    const zeilen = batch.map(l => {
      const uhrzeit = new Date(l.t).toLocaleTimeString('de-DE', { hour12: false });

      if (!DISCORD_CHAT_COLORS) {
        return `[${uhrzeit}] ${l.text}`;
      }

      // Uhrzeit dezent grau, danach die Originalfarben des Servers
      const inhalt = l.motd ? motdZuAnsi(l.motd) : l.text;
      return `\u001b[1;30m[${uhrzeit}]${ANSI_RESET} ${inhalt}${ANSI_RESET}`;
    });

    const kopf = !fremd ? ''
      : DISCORD_CHAT_COLORS ? `\u001b[1;36m▌ ${srv.name}${ANSI_RESET}` : `**[${srv.name}]**`;

    // Backticks entschaerfen, sonst bricht der Codeblock auf
    const sicher = t => t.replace(/```/g, "'''");

    // In Haeppchen schicken, damit das 2000-Zeichen-Limit nicht reisst
    let block = [];
    let laenge = 0;

    const abschicken = () => {
      if (!block.length) return;

      const text = sicher((kopf && DISCORD_CHAT_COLORS ? [kopf] : []).concat(block).join('\n'));
      const inhalt = DISCORD_CHAT_COLORS ? '```ansi\n' + text + '\n```' : (kopf ? kopf + '\n' : '') + text;

      ziel.send({ content: inhalt.slice(0, 1990), allowedMentions: { parse: [] } })
        .catch(err => console.error('[DISCORD]', err.message));
      block = [];
      laenge = 0;
    };

    for (const zeile of zeilen) {
      const kurz = zeile.slice(0, 1700);

      if (laenge + kurz.length > 1700) abschicken();

      block.push(kurz);
      laenge += kurz.length + 1;
    }

    abschicken();
  }, DISCORD_CHAT_DELAY);

  timer.unref?.();
  chatTimers.set(serverId, timer);
}

// ------------------------------------------------------------
// Statusuebersicht: EINE Nachricht, die bearbeitet statt neu gepostet wird
// ------------------------------------------------------------

let statusMessage = null;
let statusDirty = false;
const PANEL_STARTED = Date.now();
const STATUS_MARK = 'AFK-Panel · Status';

function kurzeDauer(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), min = m % 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${min}m`;
  return `${min}m`;
}

function statusEmbed(beendet = false) {
  const symbol = {
    online: '🟢', connecting: '🔵', logging_in: '🔵', reconnecting: '🟡',
    offline: '⚪', kicked: '🟠', error: '🔴', disconnected: '🟠', in_use: '🔒'
  };

  // Server nur anzeigen, wenn nicht alle auf demselben sind
  const serverNamen = new Set(accounts.map(a => getServer(a.server).name));
  const mitServer = serverNamen.size > 1;

  const gruppen = { online: [], wartet: [], problem: [], aus: [] };
  for (const acc of accounts) {
    const raw = beendet ? 'offline' : accountStatus.get(acc.name) || 'offline';
    const rt = bots.get(acc.name);
    const srv = mitServer ? ` · ${getServer(acc.server).name}` : '';
    if (raw === 'online') {
      const dauer = rt ? ' · ' + kurzeDauer(Date.now() - rt.startTime) : '';
      gruppen.online.push(`${symbol.online} \`${acc.name}\`${dauer}${srv}`);
    } else if (['connecting', 'logging_in', 'reconnecting'].includes(raw)) {
      gruppen.wartet.push(`${symbol[raw]} \`${acc.name}\` · ${STATUS_TEXT[raw]}${srv}`);
    } else if (['kicked', 'error', 'disconnected', 'in_use'].includes(raw)) {
      gruppen.problem.push(`${symbol[raw]} \`${acc.name}\` · ${STATUS_TEXT[raw]}${srv}`);
    } else {
      gruppen.aus.push(`\`${acc.name}\``);
    }
  }

  const online = gruppen.online.length;
  const gesamt = accounts.length;
  const farbe = beendet ? 0x747f8d
    : gruppen.problem.length ? 0xf0a020
    : online === gesamt && gesamt ? 0x3ba55d
    : online ? 0xfee75c : 0xed4245;

  const embed = new EmbedBuilder()
    .setColor(farbe)
    .setTitle(beendet ? '⏹️ Panel ist aus' : `${online === gesamt && gesamt ? '🟢' : online ? '🟡' : '🔴'} ${online} von ${gesamt} Bots online`)
    .setDescription(
      beendet
        ? `Heruntergefahren <t:${Math.floor(Date.now() / 1000)}:R> – alle Bots sind offline.`
        : `Panel läuft seit **${kurzeDauer(Date.now() - PANEL_STARTED)}** · Server: ${[...serverNamen].join(', ') || '–'}`
    )
    .setFooter({ text: STATUS_MARK })
    .setTimestamp();

  const feld = (name, list) => {
    if (!list.length) return;
    // Discord: max 1024 Zeichen pro Feld -> notfalls aufteilen
    let teil = [], laenge = 0, n = 0;
    const raus = () => {
      embed.addFields({ name: n++ ? '​' : name, value: teil.join('\n') });
      teil = []; laenge = 0;
    };
    for (const z of list) {
      if (laenge + z.length + 1 > 1000) raus();
      teil.push(z); laenge += z.length + 1;
    }
    raus();
  };

  if (!beendet) {
    feld(`Online (${gruppen.online.length})`, gruppen.online);
    feld(`Verbindet (${gruppen.wartet.length})`, gruppen.wartet);
    feld(`⚠️ Probleme (${gruppen.problem.length})`, gruppen.problem);
    if (gruppen.aus.length) embed.addFields({ name: `Gestoppt (${gruppen.aus.length})`, value: gruppen.aus.join(' · ').slice(0, 1024) });
  }

  if (recentEvents.length) {
    embed.addFields({
      name: 'Letzte Ereignisse',
      value: recentEvents.slice().reverse().map(recentEventText).join('\n').slice(0, 1024)
    });
  }

  return embed;
}

function statusNachrichtMerken(msg) {
  const id = msg?.id || '';
  if (id === statusNachrichtId) return;
  statusNachrichtId = id;
  try { saveMeta(); } catch {}
}

// Beim Start die eigene Statusnachricht wiederfinden und weiterbenutzen.
// Es soll immer nur EINE geben: ältere Kopien (z.B. nach einem Neustart, bei dem
// die alte nicht gefunden wurde) werden gelöscht.
async function findStatusMessage() {
  const channel = discordChannel('status');
  if (!channel?.isTextBased() || !channel.messages) return;

  const istStatus = m =>
    m.author?.id === discord?.user?.id &&
    ((m.embeds[0] && m.embeds[0].footer && m.embeds[0].footer.text === STATUS_MARK) ||
      /^\*\*ClashSMP Bots\*\*/.test(m.content || ''));

  try {
    // 1. Die gemerkte Nachricht direkt holen
    let gemerkt = null;
    if (statusNachrichtId) gemerkt = await channel.messages.fetch(statusNachrichtId).catch(() => null);

    // 2. Die letzten 300 Nachrichten nach weiteren Statusnachrichten durchsuchen
    const gefunden = [];
    let vor;
    for (let i = 0; i < 3; i++) {
      const list = await channel.messages.fetch({ limit: 100, ...(vor ? { before: vor } : {}) });
      if (!list.size) break;
      for (const m of list.values()) if (istStatus(m)) gefunden.push(m);
      vor = list.last().id;
      if (list.size < 100) break;
    }
    if (gemerkt && !gefunden.some(m => m.id === gemerkt.id)) gefunden.push(gemerkt);

    // Behalten: die gemerkte, sonst die neueste; alle anderen löschen
    gefunden.sort((a, b) => b.createdTimestamp - a.createdTimestamp);
    statusMessage = (gemerkt && istStatus(gemerkt) ? gemerkt : gefunden[0]) || null;
    for (const m of gefunden) {
      if (m.id !== statusMessage?.id) await m.delete().catch(() => {});
    }
    if (statusMessage) statusNachrichtMerken(statusMessage);
    const weg = gefunden.length - (statusMessage ? 1 : 0);
    if (weg > 0) console.log(`[DISCORD STATUS] ${weg} alte Statusnachricht(en) gelöscht – es gibt nur noch eine.`);
  } catch (err) {
    console.warn('[DISCORD STATUS] Alte Statusnachricht nicht gefunden:', err.message);
  }
}

async function updateStatusOverview(beendet = false) {
  const channel = discordChannel('status');
  if (!channel?.isTextBased()) return;

  const payload = { content: '', embeds: [statusEmbed(beendet)], allowedMentions: { parse: [] } };

  try {
    if (statusMessage) {
      await statusMessage.edit(payload);
      return;
    }

    statusMessage = await channel.send(payload);
    statusNachrichtMerken(statusMessage);
  } catch (err) {
    // Nachricht wurde geloescht o.ae. -> beim naechsten Mal neu anlegen
    statusMessage = null;
    console.error('[DISCORD STATUS]', err.message);
  }
}

// Ohne konfigurierte Rolle duerfen nur Discord-Administratoren steuern
function canManageDiscord(interaction) {
  if (DISCORD_ADMIN_ROLE_ID) {
    return !!interaction.member?.roles?.cache?.has(DISCORD_ADMIN_ROLE_ID);
  }
  return !!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);
}

async function sendDiscordAuth(request) {
  const channel =
    discordChannel('auth') || discordChannel('logs') || discordChannel('status');

  if (!channel?.isTextBased()) return;

  const embed = new EmbedBuilder()
    .setTitle('🔐 Microsoft Anmeldung')
    .setDescription(`**${request.bot}** benötigt eine Microsoft-Anmeldung.`)
    .addFields(
      {
        name: 'Code',
        value: request.code ? `\`${request.code}\`` : '-',
        inline: true
      },
      {
        name: 'Login',
        value: request.link ? `[Microsoft Login](${request.link})` : '-',
        inline: true
      }
    )
    .setTimestamp();

  await channel
    .send({ embeds: [embed], allowedMentions: { parse: [] } })
    .catch(() => {});
}

function discordControlRows(name) {
  const encoded = encodeURIComponent(name);

  const button = (id, label, style = ButtonStyle.Secondary) =>
    new ButtonBuilder()
      .setCustomId(`move:${encoded}:${id}`)
      .setLabel(label)
      .setStyle(style);

  return [
    new ActionRowBuilder().addComponents(
      button('forward', '⬆️ Vor', ButtonStyle.Primary),
      button('back', '⬇️ Zurück'),
      button('jump', '🦘 Springen', ButtonStyle.Success)
    ),
    new ActionRowBuilder().addComponents(
      button('left', '⬅️ Links'),
      button('right', '➡️ Rechts')
    )
  ];
}

function discordOnce(key, ttl = 5000) {
  if (discordEventDedupe.has(key)) return false;

  discordEventDedupe.set(key, Date.now());

  const timer = setTimeout(() => discordEventDedupe.delete(key), ttl);
  timer.unref?.();

  return true;
}

// ------------------------------------------------------------
// Discord setup
// ------------------------------------------------------------

// Server und Kanaele automatisch finden: ohne eingetragene IDs nimmt der Bot
// den Discord-Server, auf dem er ist, und sucht dort Kanaele mit passendem
// Namen. Fehlt einer, legt er ihn an (Recht "Kanäle verwalten" noetig).
async function discordKanaeleEinrichten(client) {
  try {
    if (!DISCORD_GUILD_ID) {
      const guilds = await client.guilds.fetch();
      if (guilds.size === 1) {
        DISCORD_GUILD_ID = guilds.first().id;
      } else {
        if (guilds.size > 1) console.warn('[DISCORD] Bot ist auf mehreren Servern - bitte DISCORD_GUILD_ID in panel.env eintragen.');
        else console.warn('[DISCORD] Bot ist noch auf keinem Discord-Server - lade ihn zuerst ein.');
        return;
      }
    }

    const fehlend = Object.keys(DISCORD_CHANNELS).filter(k => !DISCORD_CHANNELS[k] && DISCORD_CHANNEL_NAMES[k]);
    if (!fehlend.length) return;

    const guild = await client.guilds.fetch(DISCORD_GUILD_ID);
    const alle = await guild.channels.fetch();
    const ohneDeko = n => String(n || '').toLowerCase().replace(/^[^a-z0-9]+/, '');
    const textKanaele = alle.filter(c => c && c.type === ChannelType.GuildText);
    let kategorie = null;

    for (const key of fehlend) {
      const name = DISCORD_CHANNEL_NAMES[key];
      let ch = textKanaele.find(c => ohneDeko(c.name) === name);
      if (!ch) {
        try {
          if (!kategorie) {
            kategorie = alle.find(c => c && c.type === ChannelType.GuildCategory && /afk/i.test(c.name)) ||
              (await guild.channels.create({ name: 'AFK Manager', type: ChannelType.GuildCategory }));
          }
          ch = await guild.channels.create({ name, type: ChannelType.GuildText, parent: kategorie.id });
          console.log(`[DISCORD] Kanal angelegt: #${name}`);
        } catch (err) {
          console.warn(`[DISCORD] Kanal #${name} konnte nicht angelegt werden (${err.message}) - Bot braucht "Kanäle verwalten" oder lege ihn selbst an.`);
          continue;
        }
      }
      DISCORD_CHANNELS[key] = ch.id;
    }
  } catch (err) {
    console.warn('[DISCORD] Kanäle konnten nicht eingerichtet werden:', err.message);
  }
}

async function setupDiscord() {
  if (!DISCORD_TOKEN) {
    console.log('[DISCORD] Kein Token gesetzt – Discord deaktiviert.');
    return;
  }

  discord = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent
    ],
    allowedMentions: { parse: [] }
  });

  discord.once(Events.ClientReady, async client => {
    console.log(`[DISCORD] Eingeloggt als ${client.user.tag}`);

    // Andere Discord-App (z.B. Panel-Kopie bei einem Freund): die fest eingetragenen IDs
    // gehören zu einem fremden Discord -> eigene App-ID nehmen und Server/Kanäle selbst suchen
    if (!process.env.DISCORD_CLIENT_ID && DISCORD_CLIENT_ID !== client.user.id) DISCORD_CLIENT_ID = client.user.id;
    if (DISCORD_GUILD_ID && !process.env.DISCORD_GUILD_ID) {
      const guilds = await client.guilds.fetch().catch(() => null);
      if (guilds && !guilds.has(DISCORD_GUILD_ID)) {
        console.log('[DISCORD] Bot ist nicht auf dem voreingestellten Discord-Server – suche Server und Kanäle automatisch.');
        DISCORD_GUILD_ID = '';
        // Kanäle, auf die dieser Bot keinen Zugriff hat, neu suchen lassen
        for (const k of Object.keys(DISCORD_CHANNELS)) {
          const id = DISCORD_CHANNELS[k];
          if (!id) continue;
          const da = await client.channels.fetch(id).then(c => !!c).catch(() => false);
          if (!da) DISCORD_CHANNELS[k] = '';
        }
      }
    }
    await discordKanaeleEinrichten(client);

    for (const [key, id] of Object.entries(DISCORD_CHANNELS)) {
      if (!id) continue;
      try {
        const channel = await client.channels.fetch(id);

        if (channel) {
          discordChannels.set(key, channel);
          console.log(`[DISCORD] ${key}: #${channel.name}`);
        }
      } catch (err) {
        console.error(`[DISCORD] Channel ${key} konnte nicht geladen werden:`, err.message);
      }
    }

    await renameOldChannels();
    await resolveKeywordPing(client);
    chatKanaeleVorbereiten();

    // Vorhandene Statusnachricht wiederverwenden statt bei jedem Start eine neue
    await findStatusMessage();
    await updateStatusOverview();

    await registerDiscordCommands();
  });

  // Discord-Chat -> Minecraft
  discord.on(Events.MessageCreate, async message => {
    if (message.author.bot) return;

    // #chat = erster Server (sonst irgendein Bot), #chat-<server> = nur dieser Server
    const imHaupt = message.channel.id === DISCORD_CHANNELS.chat;
    const serverId = imHaupt ? hauptServerId() : chatKanalServer.get(message.channel.id);
    if (!imHaupt && !serverId) return;

    const text = cleanMessage(message.content);
    if (!text) return;

    const gesendet = sendMinecraftChat(text, serverId) || (imHaupt && sendMinecraftChat(text));
    if (!gesendet) {
      await message.channel.send({
        content: imHaupt ? '❌ Kein Minecraft-Bot ist aktuell online.' : `❌ Kein Bot ist gerade auf ${getServer(serverId).name} online.`,
        allowedMentions: { parse: [] }
      }).catch(() => {});
    }
  });

  discord.on(Events.InteractionCreate, async interaction => {
    // ---------------- Buttons ----------------
    if (interaction.isButton()) {
      if (!interaction.customId.startsWith('move:')) return;

      if (!canManageDiscord(interaction)) {
        await interaction.reply({ content: '❌ Keine Berechtigung.', ephemeral: true });
        return;
      }

      const parts = interaction.customId.split(':');
      let name = '';

      try {
        name = decodeURIComponent(parts[1] || '');
      } catch {}

      const direction = parts[2] || '';
      const result = moveBot(name, direction);

      await interaction.reply({
        content: result
          ? `✅ ${name}: ${direction}`
          : '❌ Bewegung konnte nicht ausgeführt werden.',
        ephemeral: true
      });

      return;
    }

    if (!interaction.isChatInputCommand()) return;

    const command = interaction.commandName;

    // Befehle gehen in allen Panel-Kanaelen. Antworten sieht nur, wer den Befehl
    // geschickt hat - so bleiben Status, Logs usw. sauber.
    const chatKanal = interaction.channelId === DISCORD_CHANNELS.chat || chatKanalServer.has(interaction.channelId);
    if (!Object.values(DISCORD_CHANNELS).includes(interaction.channelId) && !chatKanal) {
      await interaction.reply({
        content: '❌ Befehle gehen nur in den Kanälen des Panels.',
        ephemeral: true
      });
      return;
    }

    if (!chatKanal) {
      for (const fn of ['reply', 'deferReply', 'followUp']) {
        if (typeof interaction[fn] !== 'function') continue;
        const orig = interaction[fn].bind(interaction);
        interaction[fn] = o => orig(typeof o === 'string' ? { content: o, ephemeral: true } : { ...(o || {}), ephemeral: true });
      }
    }

    if (
      ['start', 'stop', 'chat', 'controls', 'addaccount', 'removeaccount', 'move', 'aufraeumen'].includes(command) &&
      !canManageDiscord(interaction)
    ) {
      await interaction.reply({ content: '❌ Keine Berechtigung.', ephemeral: true });
      return;
    }

    try {
      // Verhindert "Interaction failed" bei laengeren Aktionen (3s-Limit)
      await interaction.deferReply();

      const reply = payload =>
        interaction.editReply(typeof payload === 'string' ? { content: payload } : payload);

      if (command === 'aufraeumen') {
        await reply('🧹 Räume auf … ältere Nachrichten (über 14 Tage) dauern etwas, ca. 1 pro Sekunde.');
        discordCleanup().then(r => {
          interaction.followUp({ content: cleanupText(r) }).catch(() => {});
        });
        return;
      }

      if (command === 'status') {
        await reply({
          embeds: [
            new EmbedBuilder()
              .setTitle('📊 ClashSMP Status')
              .setDescription(
                `**Server:** ${SERVER_HOST}:${SERVER_PORT}\n**Bots:** ${onlineCount()}/${accounts.length}\n**Spieler:** ${getPlayerCount()}`
              )
              .setTimestamp()
          ]
        });
        return;
      }

      if (command === 'bots') {
        const list = publicBots();

        const text = list.length
          ? list
              .map(
                b =>
                  `**${b.name}** (${b.server}) — ${b.status} — Reconnects: ${b.reconnects} — Uptime: ${b.uptime}`
              )
              .join('\n')
          : 'Keine Accounts vorhanden.';

        await reply({
          embeds: [
            new EmbedBuilder()
              .setTitle('🤖 Bots')
              .setDescription(text.slice(0, 4096))
              .setTimestamp()
          ]
        });
        return;
      }

      if (command === 'start') {
        const name = interaction.options.getString('name', true);
        const result = await startBot(name);

        await reply(
          result ? `✅ ${name} wird gestartet.` : `❌ ${name} konnte nicht gestartet werden (läuft bereits?).`
        );
        return;
      }

      if (command === 'stop') {
        const name = interaction.options.getString('name', true);
        if (getAccount(name)) gestopptMerken(name, true);
        const result = await stopBot(name);

        await reply(result ? `✅ ${name} wurde gestoppt.` : `❌ ${name} ist nicht gestartet.`);
        return;
      }

      if (command === 'chat') {
        const message = interaction.options.getString('message', true);
        const botName = sendMinecraftChat(message);

        await reply(
          botName ? `✅ Nachricht über **${botName}** gesendet.` : '❌ Kein Bot online.'
        );
        return;
      }

      if (command === 'move') {
        const name = interaction.options.getString('name', true);
        const direction = interaction.options.getString('direction', true);

        await reply(
          moveBot(name, direction) ? `✅ ${name}: ${direction}` : '❌ Bewegung nicht möglich.'
        );
        return;
      }

      if (command === 'controls') {
        const name = interaction.options.getString('name', true);
        const runtime = bots.get(name);

        if (!runtime?.bot) {
          await reply(`❌ ${name} ist nicht online.`);
          return;
        }

        await reply({
          content: `🎮 Steuerung für **${name}**`,
          components: discordControlRows(name)
        });
        return;
      }

      if (command === 'addaccount') {
        const name = interaction.options.getString('name', true);
        const email = interaction.options.getString('email') || name;

        await addAccount(name, email);
        await reply(`✅ Account **${name}** wurde hinzugefügt.`);
        return;
      }

      if (command === 'removeaccount') {
        const name = interaction.options.getString('name', true);
        const result = await removeAccount(name);

        await reply(
          result ? `✅ Account **${name}** wurde entfernt.` : '❌ Account konnte nicht entfernt werden.'
        );
        return;
      }
    } catch (err) {
      console.error('[DISCORD COMMAND]', err);

      const payload = { content: `❌ Fehler: ${err.message}` };

      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(payload).catch(() => {});
      } else {
        await interaction.reply({ ...payload, ephemeral: true }).catch(() => {});
      }
    }
  });

  try {
    await discord.login(DISCORD_TOKEN);
  } catch (err) {
    console.error('[DISCORD] Login fehlgeschlagen:', err.message);
    discord = null;
  }
}

// ------------------------------------------------------------
// Discord command registration
// ------------------------------------------------------------

async function registerDiscordCommands() {
  if (!DISCORD_CLIENT_ID || !DISCORD_GUILD_ID) {
    console.warn('[DISCORD] Client ID oder Guild ID fehlt.');
    return;
  }

  const nameOption = (description = 'Name des Accounts') => option =>
    option.setName('name').setDescription(description).setRequired(true);

  const commands = [
    new SlashCommandBuilder()
      .setName('status')
      .setDescription('Zeigt den aktuellen Panel-Status.'),

    new SlashCommandBuilder()
      .setName('bots')
      .setDescription('Zeigt alle Minecraft-Bots.'),

    new SlashCommandBuilder()
      .setName('start')
      .setDescription('Startet einen Bot.')
      .addStringOption(nameOption()),

    new SlashCommandBuilder()
      .setName('stop')
      .setDescription('Stoppt einen Bot.')
      .addStringOption(nameOption()),

    new SlashCommandBuilder()
      .setName('chat')
      .setDescription('Sendet eine Minecraft-Nachricht.')
      .addStringOption(option =>
        option
          .setName('message')
          .setDescription('Nachricht')
          .setMaxLength(MAX_CHAT_LENGTH)
          .setRequired(true)
      ),

    new SlashCommandBuilder()
      .setName('move')
      .setDescription('Bewegt einen Minecraft-Bot.')
      .addStringOption(nameOption('Bot-Name'))
      .addStringOption(option =>
        option
          .setName('direction')
          .setDescription('Richtung')
          .setRequired(true)
          .addChoices(
            { name: 'Vorwärts', value: 'forward' },
            { name: 'Zurück', value: 'back' },
            { name: 'Links', value: 'left' },
            { name: 'Rechts', value: 'right' },
            { name: 'Springen', value: 'jump' }
          )
      ),

    new SlashCommandBuilder()
      .setName('controls')
      .setDescription('Zeigt die Bot-Steuerung.')
      .addStringOption(nameOption('Bot-Name')),

    new SlashCommandBuilder()
      .setName('addaccount')
      .setDescription('Fügt einen Microsoft-Account hinzu.')
      .addStringOption(nameOption('Bot-Name'))
      .addStringOption(option =>
        option.setName('email').setDescription('Microsoft E-Mail (optional)').setRequired(false)
      ),

    new SlashCommandBuilder()
      .setName('aufraeumen')
      .setDescription('Löscht alle Nachrichten in Status, Logs, Alarm und Auth (nicht im Chat).'),

    new SlashCommandBuilder()
      .setName('removeaccount')
      .setDescription('Entfernt einen Account.')
      .addStringOption(nameOption('Bot-Name'))
  ].map(command => command.toJSON());

  try {
    const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);

    await rest.put(
      Routes.applicationGuildCommands(DISCORD_CLIENT_ID, DISCORD_GUILD_ID),
      { body: commands }
    );

    console.log('[DISCORD] Slash Commands registriert.');
  } catch (err) {
    console.error('[DISCORD] Slash Commands konnten nicht registriert werden:', err.message);
  }
}

// ------------------------------------------------------------
// Bot movement (Discord)
// ------------------------------------------------------------

function moveBot(name, direction) {
  const runtime = bots.get(name);

  if (!['forward', 'back', 'left', 'right', 'jump'].includes(direction)) {
    return false;
  }

  if (!botWrite(runtime, 'move', bot => bot.setControlState(direction, true))) {
    return false;
  }

  setTimeout(
    () => botWrite(runtime, 'move-release', bot => bot.setControlState(direction, false)),
    direction === 'jump' ? 500 : 750
  );

  return true;
}

// ------------------------------------------------------------
// Authentication (Cookie-Sessions)
// ------------------------------------------------------------

const COOKIE_NAME = 'clashsmp_sid';
const SESSION_SECONDS = Number(process.env.SESSION_DAYS || 14) * 24 * 60 * 60;
const SECURE_COOKIE = PANEL_PUBLIC_ORIGIN.startsWith('https://');

function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

// Vergleicht SHA-256-Hashes -> konstante Laenge, kein Laengen-Leak
function timingSafeEqual(a, b) {
  const aa = crypto.createHash('sha256').update(String(a)).digest();
  const bb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(aa, bb);
}

// Sessions sind signierte Cookies. Das Secret wird einmal erzeugt und in
// accounts/.session-secret gespeichert -> Login ueberlebt Neustarts.
const SESSION_SECRET = (() => {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = path.join(ACCOUNTS_DIR, '.session-secret');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {}
  const fresh = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(ACCOUNTS_DIR, { recursive: true });
    fs.writeFileSync(file, fresh + '\n', { mode: 0o600 });
  } catch (err) {
    console.warn('[LOGIN] Session-Secret konnte nicht gespeichert werden:', err.message);
  }
  return fresh;
})();
const revokedSessions = new Set(); // ausgeloggte Tokens (bis zum Ablauf)

function signSession(payload) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
}

// Token: <Zeit>.<Zufall>u<BenutzerId>v<Version>.<Signatur>
function createSession(userId, ver) {
  const payload = `${Date.now()}.${crypto.randomBytes(12).toString('hex')}u${userId}v${ver || 0}`;
  return `${payload}.${signSession(payload)}`;
}

function removeSession(token) {
  if (typeof token !== 'string' || !token) return;
  sessions.delete(token);
  if (token.split('.').length === 3) revokedSessions.add(token);
}

function sessionInfo(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const m = /u([0-9a-f]{12})v(\d+)$/.exec(parts[1]);
  return m ? { uid: m[1], ver: Number(m[2]) } : null;
}

// Angemeldeter Benutzer mit seinen Rechten (oder null)
function sessionUser(token) {
  if (!validSessionBase(token)) return null;
  const info = sessionInfo(token);
  if (!info) return null;
  const r = userStore.rights(info.uid);
  // Passwort geaendert oder Benutzer geloescht -> alter Login gilt nicht mehr
  if (!r || r.ver !== info.ver) return null;
  return r;
}

// Sieht nicht alle Accounts?
function isLimited(user) {
  return !!(user && user.accounts !== '*');
}

// Darf diese Session den Account sehen/steuern?
function canSee(user, name) {
  if (!user || user.accounts === '*') return true;
  name = String(name || '');
  if (!name) return false;
  const acc = getAccount(name);
  if (!acc) return user.lower.has(String(name).toLowerCase());

  if (user.lower.has(acc.name.toLowerCase())) return true;

  // Bedrock-Accounts heißen im Spiel wie ihr Java-Account (GEZ_Investor_BE ->
  // "GEZ_Investor"). Darum nur freigeben, wenn sie selbst angehakt sind - oder
  // eine Server-Kopie eines angehakten Bedrock-Accounts sind.
  if (acc.edition === 'bedrock') {
    const quelle = acc.profile ? getAccount(acc.profile) : null;
    return !!quelle && quelle.edition === 'bedrock' && user.lower.has(quelle.name.toLowerCase());
  }

  return (
    user.lower.has(String(authProfileName(acc) || '').toLowerCase()) ||
    (!!acc.mcName && user.lower.has(String(acc.mcName).toLowerCase()))
  );
}

function validSession(token) {
  return !!sessionUser(token);
}

function validSessionBase(token) {
  if (typeof token !== 'string' || !token) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || revokedSessions.has(token)) return false;

  const [issuedAt, id, signature] = parts;
  const expected = signSession(`${issuedAt}.${id}`);
  if (!timingSafeEqual(signature, expected)) return false;

  const age = Date.now() - Number(issuedAt);
  return Number.isFinite(age) && age >= 0 && age < SESSION_SECRET_MAX_AGE;
}

const SESSION_SECRET_MAX_AGE = SESSION_SECONDS * 1000;

function parseCookies(header) {
  const out = Object.create(null);

  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }

  return out;
}

function cookieHeader(value, maxAge) {
  return (
    `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` +
    (SECURE_COOKIE ? '; Secure' : '')
  );
}

const sidOf = req => parseCookies(req.headers.cookie)[COOKIE_NAME];

function sameOrigin(origin, host) {
  if (!origin) return true;

  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function requireAuth(req, res, next) {
  if (validSession(sidOf(req))) return next();
  return res.status(401).json({ error: 'Unauthorized' });
}

// Eingeschraenkte Zugaenge: nur eigene Accounts ueber /:name-Routen
app.param('name', (req, res, next, name) => {
  const user = sessionUser(sidOf(req));
  if (isLimited(user) && !canSee(user, name)) return res.status(403).json({ error: 'Kein Zugriff auf diesen Account.' });
  next();
});

// ------------------------------------------------------------
// Login attempt protection
// ------------------------------------------------------------

function getClientKey(req) {
  // Cloudflare setzt die echte Besucher-IP in CF-Connecting-IP. Die wird nur
  // benutzt, wenn TRUST_PROXY gesetzt ist - ohne Proxy davor koennte sie
  // sonst jeder frei erfinden und damit die Sperre umgehen.
  if (TRUST_PROXY) {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (cf) return cf;
  }

  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

function checkLoginRate(key) {
  const now = Date.now();
  const current = loginAttempts.get(key);

  if (!current) return true;
  if (current.blockedUntil > now) return false;

  if (now - current.first > 15 * 60 * 1000) {
    current.count = 0;
    current.first = now;
  }

  return true;
}

function recordFailedLogin(key) {
  const now = Date.now();
  let current = loginAttempts.get(key);

  if (!current) {
    current = { count: 0, first: now, blockedUntil: 0 };
    loginAttempts.set(key, current);
  }

  current.count++;

  if (current.count >= 5) {
    current.blockedUntil = now + 5 * 60 * 1000;
    current.count = 0;
  }
}

function clearLoginAttempts(key) {
  loginAttempts.delete(key);
}

// ------------------------------------------------------------
// Middleware
// ------------------------------------------------------------

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; " +
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src https://fonts.gstatic.com; connect-src 'self' ws: wss:; " +
      "img-src 'self' data: https://mc-heads.net; frame-ancestors 'none'"
  );

  // Schreibende Requests nur von der eigenen Seite (zusaetzlich zu SameSite=Strict)
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !sameOrigin(req.headers.origin, req.headers.host)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  next();
});

app.use(express.json({ limit: '32kb' }));

// Rechte pruefen: Verwaltung nur fuer Admins, Accounts anlegen/loeschen nur mit Recht
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  const user = sessionUser(sidOf(req));
  if (!user) return next(); // requireAuth der Route entscheidet

  const p = req.path;
  const m = req.method;

  const nurAdmin =
    (m !== 'GET' && (p === '/api/servers' || /^\/api\/servers\//.test(p))) ||
    p.startsWith('/api/alerts') || p.startsWith('/api/alert-ignore') ||
    p === '/api/discord/cleanup' || p.startsWith('/api/users') || p.startsWith('/api/protokoll') ||
    (m !== 'GET' && p === '/api/textures');

  if (nurAdmin && !user.admin && !(m === 'GET' && p === '/api/alerts')) {
    return res.status(403).json({ error: 'Nur für Admins.' });
  }

  const nurManage =
    (m === 'POST' && (p === '/api/accounts' || /^\/api\/accounts\/[^/]+\/(make-primary|rename|copy)$/.test(p))) ||
    (m === 'DELETE' && /^\/api\/accounts\/[^/]+$/.test(p));

  if (nurManage && !user.manage) {
    return res.status(403).json({ error: 'Du darfst keine Accounts anlegen oder löschen.' });
  }

  req.user = user;
  next();
});

// ------------------------------------------------------------
// Protokoll: wer hat was gemacht (mit IP und Browser)
// ------------------------------------------------------------

function clientIp(req) {
  if (TRUST_PROXY) {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (cf) return cf;
  }
  return String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

function protokoll(req, action, detail, ok = true) {
  const user = req.user || sessionUser(sidOf(req));
  audit.add({
    user: user ? user.name : req.auditName || '–',
    ip: clientIp(req),
    browser: describeBrowser(req.headers['user-agent']),
    action,
    detail,
    ok
  });
}

// Lesbare Namen fuer die Aktionen im Protokoll
const PROTOKOLL_TEXT = [
  [/^POST \/api\/start-all$/, 'Alle gestartet'],
  [/^POST \/api\/stop-all$/, 'Alle gestoppt'],
  [/^POST \/api\/start\/(.+)$/, 'Gestartet', 1],
  [/^POST \/api\/stop\/(.+)$/, 'Gestoppt', 1],
  [/^POST \/api\/chat$/, 'Chat gesendet'],
  [/^POST \/api\/accounts$/, 'Account hinzugefügt'],
  [/^DELETE \/api\/accounts\/(.+)$/, 'Account gelöscht', 1],
  [/^POST \/api\/accounts\/(.+)\/rename$/, 'Account umbenannt', 1],
  [/^POST \/api\/accounts\/(.+)\/make-primary$/, 'Als Primär gesetzt', 1],
  [/^POST \/api\/accounts\/(.+)\/copy$/, 'Account auf weiteren Server kopiert', 1],
  [/^POST \/api\/accounts\/(.+)\/server$/, 'Server gewechselt', 1],
  [/^POST \/api\/accounts\/(.+)\/autochat$/, 'Auto-Chat geändert', 1],
  [/^POST \/api\/accounts\/(.+)\/autochat\/\d+$/, 'Auto-Chat geändert', 1],
  [/^POST \/api\/accounts\/(.+)\/schedule$/, 'Zeitplan geändert', 1],
  [/^POST \/api\/servers$/, 'Server hinzugefügt'],
  [/^DELETE \/api\/servers\/(.+)$/, 'Server gelöscht', 1],
  [/^POST \/api\/alerts$/, 'Stichwort hinzugefügt'],
  [/^DELETE \/api\/alerts\/(.+)$/, 'Stichwort gelöscht'],
  [/^POST \/api\/alert-ignore$/, 'Alarm-Ausnahme hinzugefügt'],
  [/^DELETE \/api\/alert-ignore\/(.+)$/, 'Alarm-Ausnahme gelöscht'],
  [/^POST \/api\/discord\/cleanup$/, 'Discord aufgeräumt'],
  [/^POST \/api\/textures$/, 'Echte Texturen geladen (EULA bestätigt)'],
  [/^DELETE \/api\/textures$/, 'Echte Texturen entfernt'],
  [/^POST \/api\/inv\/(.+)\/workbench$/, 'Werkbank geöffnet', 1],
  [/^POST \/api\/inv\/(.+)\/close$/, 'Fenster geschlossen', 1],
  [/^POST \/api\/inv\/(.+)$/, 'Inventar benutzt', 1]
];

// Haeufige Klicks (Bewegung, Inventar) nur einmal pro Minute und Account protokollieren
const protokollGedrosselt = new Map();

app.use((req, res, next) => {
  if (!req.user || req.method === 'GET' || !req.path.startsWith('/api/')) return next();
  if (/^\/api\/(users|login|logout|setup|me\/ui)/.test(req.path)) return next(); // eigene Eintraege / Ansicht

  const key = `${req.method} ${req.path}`;
  let action = null, wer = '';
  for (const [re, text, gruppe] of PROTOKOLL_TEXT) {
    const m = re.exec(key);
    if (m) { action = text; if (gruppe) wer = decodeURIComponent(m[gruppe]); break; }
  }

  // Steuerung (Laufen, Klicks, Hotbar) zusammenfassen
  if (!action && /^\/api\/(control|move|look|click|hotbar|drop|action)/.test(req.path)) action = 'Steuerung';
  if (!action) action = key;

  if (action === 'Steuerung' || action === 'Inventar benutzt') {
    const k = req.user.name + '|' + action + '|' + (wer || req.path);
    const last = protokollGedrosselt.get(k) || 0;
    if (Date.now() - last < 60000) return next();
    protokollGedrosselt.set(k, Date.now());
  }

  const b = req.body || {};
  const teile = [];
  if (wer) teile.push(wer);
  if (b.username && !wer) teile.push(String(b.username));
  if (b.name && action !== key) teile.push(String(b.name));
  if (b.message) teile.push('„' + String(b.message).slice(0, 120) + '“');
  if (b.host) teile.push(String(b.host));
  if (b.keyword || b.text) teile.push('„' + String(b.keyword || b.text).slice(0, 80) + '“');
  if (b.newName) teile.push('→ ' + b.newName);
  if (b.enabled !== undefined) teile.push(b.enabled ? 'an' : 'aus');

  res.on('finish', () => {
    protokoll(req, action, teile.join(' · '), res.statusCode < 400);
  });
  next();
});

// ------------------------------------------------------------
// Pages + Login / Logout
// ------------------------------------------------------------

app.get('/login', (req, res) => {
  if (validSession(sidOf(req))) return res.redirect('/');
  res.type('html').send(LOGIN_HTML);
});

app.get('/', (req, res) => {
  const user = sessionUser(sidOf(req));
  if (!user) return res.redirect('/login');
  res.type('html').send(pageFor(user));
});

// Gibt es schon Benutzer? Sonst zeigt die Login-Seite die Einrichtung.
app.get('/api/setup', (req, res) => {
  res.json({ setup: userStore.count() === 0 });
});

// Allererster Benutzer = Admin. Nur mit dem Code aus dem Terminal.
app.post('/api/setup', (req, res) => {
  const key = getClientKey(req);
  if (!checkLoginRate(key)) return res.status(429).json({ error: 'Zu viele Versuche. Bitte später erneut versuchen.' });
  if (userStore.count() > 0) return res.status(409).json({ error: 'Das Panel ist schon eingerichtet.' });

  const code = String(req.body?.code || '').trim().toUpperCase();
  if (!timingSafeEqual(code, userStore.setupCode)) {
    recordFailedLogin(key);
    return res.status(401).json({ error: 'Falscher Einrichtungscode (steht im Terminal).' });
  }

  try {
    const u = userStore.create({ name: req.body?.name, password: req.body?.password, admin: true });
    clearLoginAttempts(key);
    const full = userStore.get(u.id);
    userStore.noteLogin(u.id, clientIp(req), describeBrowser(req.headers['user-agent']));
    req.auditName = u.name;
    protokoll(req, 'Panel eingerichtet', 'Erster Admin: ' + u.name);
    res.setHeader('Set-Cookie', cookieHeader(createSession(full.id, full.ver), SESSION_SECONDS));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/login', (req, res) => {
  const key = getClientKey(req);

  if (!checkLoginRate(key)) {
    return res.status(429).json({ error: 'Zu viele Versuche. Bitte später erneut versuchen.' });
  }

  const name = String(req.body?.name || '').trim();
  const password = String(req.body?.password || '');
  const u = userStore.verify(name, password);

  if (!u) {
    recordFailedLogin(key);
    req.auditName = name || '–';
    protokoll(req, 'Login fehlgeschlagen', name ? 'Name: ' + name.slice(0, 30) : '', false);
    return res.status(401).json({ error: 'Name oder Passwort falsch.' });
  }

  clearLoginAttempts(key);
  userStore.noteLogin(u.id, clientIp(req), describeBrowser(req.headers['user-agent']));
  req.auditName = u.name;
  protokoll(req, 'Login', '');
  res.setHeader('Set-Cookie', cookieHeader(createSession(u.id, u.ver || 0), SESSION_SECONDS));
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const user = sessionUser(sidOf(req));
  if (user) protokoll(req, 'Logout', '');
  removeSession(sidOf(req));
  res.setHeader('Set-Cookie', cookieHeader('', 0));
  res.json({ ok: true });
});

// ------------------------------------------------------------
// Ansicht pro Benutzer (eingeklappte Karten, Anordnung, Farbschema ...)
// wird auf dem Server gespeichert -> PC, iPad und Handy sehen gleich aus
// ------------------------------------------------------------
const UI_PREFS_FILE = path.join(ACCOUNTS_DIR, 'ui-prefs.json');
const UI_KEYS = new Set([
  'afk-manager-theme', 'afk-manager-font', 'foldedCards', 'foldedAccounts', 'panelLayout2',
  'verwDrawer', 'mcColors', 'petAnimal', 'crBot'
]);
let uiPrefs = {};
try {
  const raw = JSON.parse(fs.readFileSync(UI_PREFS_FILE, 'utf8'));
  if (raw && typeof raw === 'object') uiPrefs = raw;
} catch {}
let uiSaveTimer = null;
function uiPrefsSpeichern() {
  if (uiSaveTimer) return;
  uiSaveTimer = setTimeout(() => {
    uiSaveTimer = null;
    try {
      const tmp = UI_PREFS_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(uiPrefs), { mode: 0o600 });
      fs.renameSync(tmp, UI_PREFS_FILE);
    } catch (err) {
      console.warn('[UI] Ansicht konnte nicht gespeichert werden:', err.message);
    }
  }, 1000);
}

app.post('/api/me/ui', requireAuth, (req, res) => {
  const u = sessionUser(sidOf(req));
  if (!u) return res.status(401).json({ error: 'Nicht angemeldet.' });
  const set = req.body && typeof req.body.set === 'object' && req.body.set ? req.body.set : {};
  const mine = uiPrefs[u.id] && typeof uiPrefs[u.id] === 'object' ? uiPrefs[u.id] : {};
  for (const [k, v] of Object.entries(set).slice(0, 30)) {
    if (!UI_KEYS.has(k)) continue;
    if (v === null) delete mine[k];
    else if (typeof v === 'string' && v.length <= 30000) mine[k] = v;
  }
  uiPrefs[u.id] = mine;
  uiPrefsSpeichern();
  res.json({ ok: true });
});

// Wer bin ich? (fuer die Oberflaeche)
app.get('/api/me', requireAuth, (req, res) => {
  const u = sessionUser(sidOf(req));
  res.json({ ok: true, name: u.name, admin: u.admin, manage: u.manage, accounts: u.accounts });
});

// ------------------------------------------------------------
// Benutzer verwalten (nur Admins)
// ------------------------------------------------------------

app.get('/api/users', requireAuth, (req, res) => {
  res.json({ ok: true, users: userStore.list(), accounts: accounts.map(a => a.name), me: req.user.id });
});

app.post('/api/users', requireAuth, (req, res) => {
  try {
    const b = req.body || {};
    const u = userStore.create({
      name: b.name, password: b.password, admin: b.admin === true,
      accounts: b.accounts, manage: b.manage === true
    });
    protokoll(req, 'Benutzer angelegt', u.name + (u.admin ? ' (Admin)' : ''));
    res.json({ ok: true, users: userStore.list() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/users/:id', requireAuth, (req, res) => {
  try {
    const b = req.body || {};
    const vorher = userStore.get(req.params.id);
    if (!vorher) return res.status(404).json({ error: 'Benutzer nicht gefunden.' });
    const changes = {};
    for (const k of ['name', 'admin', 'accounts', 'manage', 'password']) {
      if (b[k] !== undefined && b[k] !== '') changes[k] = b[k];
    }
    const u = userStore.update(req.params.id, changes);
    const was = Object.keys(changes).map(k => (k === 'password' ? 'Passwort' : k)).join(', ');
    protokoll(req, 'Benutzer geändert', u.name + (was ? ' · ' + was : ''));
    pushAccounts();
    res.json({ ok: true, users: userStore.list() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/users/:id', requireAuth, (req, res) => {
  try {
    if (req.params.id === req.user.id) return res.status(400).json({ error: 'Du kannst dich nicht selbst löschen.' });
    const u = userStore.get(req.params.id);
    userStore.remove(req.params.id);
    protokoll(req, 'Benutzer gelöscht', u ? u.name : req.params.id);
    res.json({ ok: true, users: userStore.list() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Eigenes Passwort aendern (jeder Benutzer)
app.post('/api/me/password', requireAuth, (req, res) => {
  const u = userStore.get(req.user.id);
  if (!u || !userStore.verify(u.name, String(req.body?.old || ''))) {
    return res.status(400).json({ error: 'Altes Passwort stimmt nicht.' });
  }
  try {
    const neu = userStore.update(u.id, { password: req.body?.password });
    protokoll(req, 'Eigenes Passwort geändert', '');
    const full = userStore.get(neu.id);
    res.setHeader('Set-Cookie', cookieHeader(createSession(full.id, full.ver), SESSION_SECONDS));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/protokoll', requireAuth, (req, res) => {
  const entries = audit.query({
    user: req.query.user ? String(req.query.user) : '',
    q: req.query.q ? String(req.query.q) : '',
    before: Number(req.query.before) || 0,
    limit: Math.min(300, Number(req.query.limit) || 100)
  });
  res.json({ ok: true, entries, users: audit.users() });
});

// ------------------------------------------------------------
// Status / Accounts API
// ------------------------------------------------------------

app.get('/api/status', requireAuth, (req, res) => {
  res.json({
    ok: true,
    server: { host: SERVER_HOST, port: SERVER_PORT },
    uptime: formatUptime(process.uptime() * 1000),
    // Gleiche Struktur wie das Socket.IO-Event 'status', damit beide Wege
    // dieselben Felder liefern (u.a. serverPlayers pro Minecraft-Server).
    ...statusPayload(isLimited(sessionUser(sidOf(req))) ? sessionUser(sidOf(req)) : null)
  });
});

app.get('/api/panel/accounts', requireAuth, (req, res) => {
  const user = sessionUser(sidOf(req));
  const list = panelAccounts().filter(a => canSee(user, a.username));
  const primary = getPrimary();
  res.json({ ok: true, accounts: list, primary: canSee(user, primary) ? primary : null, limited: isLimited(user), manage: !!user?.manage, ansicht: ansichtFuer(user), ich: user?.name || '' });
});

// ---------------- Server-Ziele ----------------

app.get('/api/panel/servers', requireAuth, (req, res) => {
  const inUse = new Set(accounts.map(a => getServer(a.server).id));
  res.json({ ok: true, servers: servers.map(s => ({ ...s, inUse: inUse.has(s.id) })) });
});

app.post('/api/servers', requireAuth, (req, res) => {
  let host = String(req.body?.host || '').trim().toLowerCase();
  let rawPort = req.body?.port;

  // "play.server.de:25566" im Host-Feld erlauben
  const hp = host.match(/^([^:\s]+):(\d{1,5})$/);
  if (hp) {
    host = hp[1];
    if (rawPort === undefined || rawPort === null || rawPort === '') rawPort = hp[2];
  }

  // Ohne Port: 25565 - damit loest minecraft-protocol auch SRV-Eintraege auf,
  // so wie der normale Minecraft-Client (Server ohne Port in der Adresse)
  const port = rawPort === undefined || rawPort === null || rawPort === '' ? 25565 : Number(rawPort);
  const name = (String(req.body?.name || '').trim() || host).slice(0, 40);

  if (!validHost(host)) return res.status(400).json({ error: 'Ungültiger Host.' });
  if (!validPort(port)) return res.status(400).json({ error: 'Ungültiger Port (1–65535).' });
  if (servers.length >= MAX_SERVERS) return res.status(400).json({ error: `Maximal ${MAX_SERVERS} Server erlaubt.` });
  if (servers.some(s => s.name.toLowerCase() === name.toLowerCase())) {
    return res.status(400).json({ error: 'Ein Server mit diesem Namen existiert bereits.' });
  }

  let id;
  do {
    id = crypto.randomBytes(4).toString('hex');
  } while (servers.some(s => s.id === id));

  const server = { id, name, host, port };
  servers.push(server);
  saveServers();
  pushAccounts();

  res.json({ ok: true, server });
});

// Bedrock-Port eines Servers (Geyser). Leer = Standard 19132
app.post('/api/servers/:id/bedrock', requireAuth, (req, res) => {
  const srv = servers.find(s => s.id === req.params.id);
  if (!srv) return res.status(404).json({ error: 'Server nicht gefunden.' });
  const roh = req.body?.port;
  if (roh === '' || roh === null || roh === undefined) {
    delete srv.bedrockPort;
  } else {
    const port = Number(roh);
    if (!validPort(port)) return res.status(400).json({ error: 'Ungültiger Port (1–65535).' });
    srv.bedrockPort = port;
  }
  saveServers();
  res.json({ ok: true, server: srv });
});

app.delete('/api/servers/:id', requireAuth, (req, res) => {
  const id = req.params.id;

  if (!servers.some(s => s.id === id)) {
    return res.status(404).json({ error: 'Server nicht gefunden.' });
  }

  // Accounts darauf: stoppen und auf "kein Server" setzen (vorher getServer
  // auswerten - danach würde er auf den ersten Server zurückfallen)
  const betroffen = accounts.filter(a => getServer(a.server).id === id);
  servers = servers.filter(s => s.id !== id);
  for (const acc of betroffen) {
    acc.server = KEIN_SERVER_ID;
    stopBot(acc.name).catch(() => {});
  }
  saveAccounts();
  saveServers();
  pushAccounts();
  res.json({ ok: true, ohneServer: betroffen.map(a => a.name) });
});

const accountParam = (req, res) => {
  const n = req.params.name;

  if (!validAccountName(n) || !getAccount(n)) {
    res.status(404).json({ error: 'Account nicht gefunden.' });
    return null;
  }

  return n;
};

app.post('/api/accounts', requireAuth, async (req, res) => {
  try {
    // Der Minecraft-Name dient zugleich als Login-Hinweis; die Anmeldung laeuft per Device-Code.
    const name = String(req.body?.username || '').trim();
    const serverId = String(req.body?.server || '') || getServer().id;
    const edition = req.body?.edition === 'bedrock' ? 'bedrock' : 'java';
    const user = req.user || sessionUser(sidOf(req));
    await addAccount(name, name, serverId, edition, user?.name || '');

    // Eingeschraenkter Benutzer legt einen Account an -> der gehoert ab jetzt
    // zu seinen sichtbaren Accounts (vorher sah ihn nur der Admin)
    if (isLimited(user)) {
      try {
        const liste = Array.isArray(user.accounts) ? user.accounts : [];
        if (!liste.some(n => n.toLowerCase() === name.toLowerCase())) {
          userStore.update(user.id, { accounts: [...liste, name] });
        }
      } catch (err) {
        console.warn('[BENUTZER] Account konnte nicht zugeordnet werden:', err.message);
      }
      pushAccounts();
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/accounts/:name/server', requireAuth, async (req, res) => {
  const name = accountParam(req, res);
  if (!name) return;

  const serverId = String(req.body?.server || '');

  if (!servers.some(s => s.id === serverId)) {
    return res.status(400).json({ error: 'Server nicht gefunden.' });
  }

  const acc = getAccount(name);

  if (profileOnServer(authProfileName(acc), serverId, name)) {
    return res.status(400).json({ error: 'Dieser Account ist auf dem Server schon drin.' });
  }

  const wasActive = bots.has(name) || reconnectTimers.has(name) || (accountStatus.get(name) || 'offline') !== 'offline';

  if (wasActive) await stopBot(name);

  acc.server = serverId;
  saveAccounts();
  pushAccounts();

  res.json({ ok: true, wasRunning: wasActive });
});

// Denselben Account zusaetzlich auf einem weiteren Server laufen lassen
app.post('/api/accounts/:name/copy', requireAuth, async (req, res) => {
  const name = accountParam(req, res);
  if (!name) return;

  try {
    const copy = await addServerCopy(name, String(req.body?.server || ''), req.body?.start === true);
    res.json({ ok: true, name: copy.name });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Zu einem Java-Account einen Bedrock-Account anlegen, der dieselbe
// Microsoft-Anmeldung nutzt (kein neuer Code nötig)
app.post('/api/accounts/:name/bedrock', requireAuth, async (req, res) => {
  const name = accountParam(req, res);
  if (!name) return;
  const quelle = getAccount(name);
  if (!quelle || quelle.edition === 'bedrock') return res.status(400).json({ error: 'Das geht nur bei Java-Accounts.' });
  const root = authProfileName(quelle);
  const javaAcc = getAccount(root) || quelle;
  if (accounts.some(a => a.bedrockVon === javaAcc.name)) {
    return res.status(400).json({ error: 'Für diesen Account gibt es schon einen Bedrock-Account.' });
  }

  // Name: <Java-Name>_BE (max. 16 Zeichen), notfalls mit Nummer
  const basis = javaAcc.name.slice(0, 13) + '_BE';
  let neu = basis;
  for (let i = 2; accounts.some(a => a.name.toLowerCase() === neu.toLowerCase()); i++) {
    neu = javaAcc.name.slice(0, 12 - String(i).length + 1) + '_BE' + i;
  }

  try {
    const serverId = String(req.body?.server || '') || javaAcc.server || getServer().id;
    await addAccount(neu, neu, serverId, 'bedrock', javaAcc.angelegtVon || '');
    const acc = getAccount(neu);
    acc.bedrockVon = javaAcc.name;
    saveAccounts();

    const user = req.user || sessionUser(sidOf(req));
    if (isLimited(user)) {
      try {
        const liste = Array.isArray(user.accounts) ? user.accounts : [];
        if (!liste.some(n => n.toLowerCase() === neu.toLowerCase())) userStore.update(user.id, { accounts: [...liste, neu] });
      } catch (err) {
        console.warn('[BENUTZER] Account konnte nicht zugeordnet werden:', err.message);
      }
    }

    pushAccounts();
    if (req.body?.start === true) startBot(neu).catch(err => console.warn('[BEDROCK] Start fehlgeschlagen:', err.message));
    res.json({ ok: true, name: neu });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/accounts/:name', requireAuth, async (req, res) => {
  const name = accountParam(req, res);
  if (!name) return;

  try {
    const ok = await removeAccount(name);
    res.json({ ok });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/accounts/:name/make-primary', requireAuth, (req, res) => {
  const name = accountParam(req, res);
  if (!name) return;

  primaryName = name;
  saveMeta();
  pushAccounts();
  res.json({ ok: true });
});

app.post('/api/accounts/:name/rename', requireAuth, async (req, res) => {
  const old = accountParam(req, res);
  if (!old) return;

  const nn = String(req.body?.newUsername || '').trim();

  if (!validAccountName(nn)) {
    return res.status(400).json({ error: 'Ungültiger Name.' });
  }

  if (nn.toLowerCase() !== old.toLowerCase() && accounts.some(a => a.name.toLowerCase() === nn.toLowerCase())) {
    return res.status(400).json({ error: 'Name existiert bereits.' });
  }

  try {
    // Bedrock: Login-Name behalten, sonst ist die gespeicherte Anmeldung weg
    await accountUmbenennen(old, nn, { loginNameBehalten: getAccount(old)?.edition === 'bedrock' });
    const acc = getAccount(nn);
    if (acc && acc.edition === 'bedrock') { acc.nameFest = true; saveAccounts(); }
    pushAccounts();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Account umbenennen (stoppt den Bot). loginNameBehalten: der gespeicherte
// Microsoft-Login hängt am Login-Namen - beim automatischen Umbenennen behalten.
// Module melden sich hier an, um beim Umbenennen ihre Daten mitzunehmen
const umbenennenHaken = [];
async function accountUmbenennen(old, nn, { loginNameBehalten = false } = {}) {
  {
    await stopBot(old);

    const acc = getAccount(old);
    const from = accountProfileDir(old);
    const to = accountProfileDir(nn);

    if (fs.existsSync(from) && from !== to) fs.renameSync(from, to);

    if (acc.email === old && !loginNameBehalten) acc.email = nn;
    acc.name = nn;
    userStore.renameAccount(old, nn);

    // Kopien auf anderen Servern benutzen den (verschobenen) Profilordner mit
    for (const other of accounts) {
      if (other.profile === old) {
        other.profile = nn;
        other.email = acc.email; // gleicher Login-Name -> gleicher Anmelde-Cache
      }
      if (other.bedrockVon === old) other.bedrockVon = nn;
    }

    for (const m of [accountStatus, reconnectCount]) {
      if (m.has(old)) {
        m.set(nn, m.get(old));
        m.delete(old);
      }
    }

    stoppedBots.delete(old);
    authRequests.delete(old);
    saveAccounts();

    if (autochat.has(old)) {
      autochat.set(nn, autochat.get(old));
      autochat.delete(old);
    }

    if (schedules.has(old)) {
      schedules.set(nn, schedules.get(old));
      schedules.delete(old);
    }

    if (primaryName === old) primaryName = nn;
    if (manuellGestoppt.delete(old)) manuellGestoppt.add(nn);
    saveMeta();
    ansichtenUmbenennen(old, nn);
    for (const f of umbenennenHaken) {
      try { f(old, nn); } catch (err) { console.warn('[UMBENENNEN]', err.message); }
    }
  }
}

// Bedrock-Account, der auf dem Server mit seinem Java-Account verknüpft ist
// (Floodgate-Linking): er joint mit dem Java-Namen statt ".Gamertag" -> der
// Server hält beide für denselben Spieler und kickt einen ("duplicate_login").
function bedrockVerknuepfungPruefen(account, bot) {
  if (!account || account.edition !== 'bedrock') return;
  // Nur der Name aus der Spielerliste des Servers zählt - der Gamertag allein
  // (ohne Geysers Punkt davor) würde fälschlich wie ein Java-Name aussehen
  if (!bot.nameVomServer) return;
  const imSpiel = String(bot.username || '').trim().toLowerCase();
  if (!imSpiel) return;
  const java = accounts.find(a => a.edition !== 'bedrock' &&
    (a.name.toLowerCase() === imSpiel || String(a.mcName || '').toLowerCase() === imSpiel));
  if (!java) { account.verknuepftMit = ''; return; }
  if (account.verknuepftMit === java.name) return; // schon gemeldet
  account.verknuepftMit = java.name;
  saveAccounts();
  console.warn(`[BEDROCK] ${account.name} joint als "${bot.username}" = Java-Account ${java.name} (Konten auf dem Server verknüpft)`);
  discordNote(
    `⚠️ **${account.name}** joint auf dem Server als **${bot.username}** – das ist derselbe Spieler wie der Java-Account **${java.name}** ` +
      `(Bedrock- und Java-Konto sind dort verknüpft). Dann kann immer nur einer von beiden online sein.\n` +
      `Beide gleichzeitig: Verknüpfung lösen – im Spiel \`/unlinkaccount\` eingeben bzw. auf link.geysermc.org.`,
    true
  );
}

// Bedrock: Account nach dem ersten Join so nennen, wie er auf dem Server heißt
function bedrockNamePruefen(account, bot) {
  if (!account || account.edition !== 'bedrock' || account.nameFest) return;
  // Den echten Server-Namen (".Name") abwarten, sonst würde nach dem Gamertag benannt
  if (!bot.nameVomServer) return;
  const imSpiel = String(bot.username || '').trim();
  if (!imSpiel) return;
  const wunsch = imSpiel.replace(/\s+/g, '_').replace(/(?!^\.)[^A-Za-z0-9_-]/g, '').slice(0, 33);
  const alt = account.name;
  if (wunsch === alt) { account.nameFest = true; saveAccounts(); return; }
  if (!validAccountName(wunsch) || accounts.some(a => a !== account && a.name.toLowerCase() === wunsch.toLowerCase())) {
    console.log(`[BEDROCK] ${alt}: Name "${imSpiel}" geht nicht oder ist vergeben - Name bleibt`);
    account.nameFest = true;
    saveAccounts();
    return;
  }
  account.nameFest = true;
  setTimeout(async () => {
    try {
      console.log(`[BEDROCK] ${alt} heißt im Spiel "${imSpiel}" - Account wird umbenannt`);
      await accountUmbenennen(alt, wunsch, { loginNameBehalten: true });
      saveAccounts();
      pushAccounts();
      await startBot(wunsch);
    } catch (err) {
      console.warn(`[BEDROCK] Umbenennen von ${alt} fehlgeschlagen:`, err.message);
    }
  }, 1500);
}

// ---------------- Auto-Chat ----------------

app.post('/api/accounts/:name/autochat', requireAuth, (req, res) => {
  const name = accountParam(req, res);
  if (!name) return;

  const entry = cleanAutochatEntry(req.body);

  if (!entry) {
    return res.status(400).json({ error: 'Ungültiger Text oder ungültige Verzögerung.' });
  }

  const list = autochat.get(name) || [];

  if (list.length >= MAX_AUTOCHAT) {
    return res.status(400).json({ error: `Maximal ${MAX_AUTOCHAT} Einträge.` });
  }

  list.push(entry);
  autochat.set(name, list);
  saveMeta();
  pushAccounts();

  res.json({ ok: true, autochat: list });
});

// Eintrag aendern (z.B. Wartezeit oder Zufall nachtraeglich einstellen)
app.post('/api/accounts/:name/autochat/:index', requireAuth, (req, res) => {
  const name = accountParam(req, res);
  if (!name) return;

  const list = autochat.get(name) || [];
  const i = Number(req.params.index);
  if (!Number.isInteger(i) || i < 0 || i >= list.length) {
    return res.status(404).json({ error: 'Eintrag nicht gefunden.' });
  }

  const b = req.body || {};
  const entry = cleanAutochatEntry({
    text: b.text !== undefined ? b.text : list[i].text,
    delaySeconds: b.delaySeconds !== undefined ? b.delaySeconds : list[i].delaySeconds,
    randomSeconds: b.randomSeconds !== undefined ? b.randomSeconds : list[i].randomSeconds
  });
  if (!entry) return res.status(400).json({ error: 'Ungültiger Text oder ungültige Verzögerung.' });

  list[i] = entry;
  autochat.set(name, list);
  saveMeta();
  pushAccounts();
  res.json({ ok: true, autochat: list });
});

app.delete('/api/accounts/:name/autochat/:index', requireAuth, (req, res) => {
  const name = accountParam(req, res);
  if (!name) return;

  const list = autochat.get(name) || [];
  const i = Number(req.params.index);

  if (!Number.isInteger(i) || i < 0 || i >= list.length) {
    return res.status(404).json({ error: 'Eintrag nicht gefunden.' });
  }

  list.splice(i, 1);
  autochat.set(name, list);
  saveMeta();
  pushAccounts();

  res.json({ ok: true, autochat: list });
});

// ---------------- Zeitplan ----------------

app.post('/api/accounts/:name/schedule', requireAuth, (req, res) => {
  const name = accountParam(req, res);
  if (!name) return;

  // Ohne Body-Zeiten (oder enabled:false ohne Zeiten) wird der Zeitplan geloescht
  if (req.body?.enabled === false && !req.body?.start && !req.body?.stop) {
    schedules.delete(name);
    saveMeta();
    pushAccounts();
    return res.json({ ok: true, schedule: null });
  }

  const schedule = cleanSchedule(req.body);

  if (!schedule) {
    return res.status(400).json({
      error: 'Ungültige Zeiten. Format HH:MM, Start und Stopp dürfen nicht gleich sein.'
    });
  }

  schedules.set(name, schedule);
  saveMeta();
  pushAccounts();

  res.json({ ok: true, schedule });
});

app.delete('/api/accounts/:name/schedule', requireAuth, (req, res) => {
  const name = accountParam(req, res);
  if (!name) return;

  schedules.delete(name);
  saveMeta();
  pushAccounts();

  res.json({ ok: true });
});

// ---------------- Keyword-Alerts ----------------

app.post('/api/discord/cleanup', requireAuth, (req, res) => {
  if (!discord) return res.status(409).json({ error: 'Discord ist nicht verbunden.' });
  if (cleanupRunning) return res.status(409).json({ error: 'Läuft bereits.' });
  discordCleanup().then(r => broadcast('discordCleanup', { text: cleanupText(r) }));
  res.json({ ok: true });
});

app.get('/api/alerts', requireAuth, (req, res) => {
  res.json({ ok: true, alerts: alertKeywords, ignore: alertIgnore, pingRole: !!DISCORD_ALERT_ROLE_ID });
});

// Ausnahmen: Zeilen mit diesem Text loesen keinen Alarm aus
app.post('/api/alert-ignore', requireAuth, (req, res) => {
  const text = cleanIgnoreText(req.body?.text);

  if (!text) return res.status(400).json({ error: 'Text fehlt.' });
  if (alertIgnore.length >= MAX_ALERTS) return res.status(400).json({ error: `Maximal ${MAX_ALERTS} Ausnahmen.` });
  if (alertIgnore.some(t => t.toLowerCase() === text.toLowerCase())) {
    return res.status(400).json({ error: 'Diese Ausnahme gibt es schon.' });
  }

  alertIgnore.push(text);
  saveMeta();
  broadcast('alerts', { alerts: alertKeywords, ignore: alertIgnore });
  res.json({ ok: true, alerts: alertKeywords, ignore: alertIgnore });
});

app.delete('/api/alert-ignore/:index', requireAuth, (req, res) => {
  const i = Number(req.params.index);

  if (!Number.isInteger(i) || i < 0 || i >= alertIgnore.length) {
    return res.status(404).json({ error: 'Ausnahme nicht gefunden.' });
  }

  alertIgnore.splice(i, 1);
  saveMeta();
  broadcast('alerts', { alerts: alertKeywords, ignore: alertIgnore });
  res.json({ ok: true, alerts: alertKeywords, ignore: alertIgnore });
});

app.post('/api/alerts', requireAuth, (req, res) => {
  const word = cleanKeyword(req.body?.keyword);

  if (!word) return res.status(400).json({ error: 'Stichwort fehlt.' });
  if (alertKeywords.length >= MAX_ALERTS) {
    return res.status(400).json({ error: `Maximal ${MAX_ALERTS} Stichwörter.` });
  }
  if (alertKeywords.some(k => k.toLowerCase() === word.toLowerCase())) {
    return res.status(400).json({ error: 'Stichwort existiert bereits.' });
  }

  alertKeywords.push(word);
  saveMeta();
  broadcast('alerts', { alerts: alertKeywords, ignore: alertIgnore });

  res.json({ ok: true, alerts: alertKeywords, ignore: alertIgnore });
});

app.delete('/api/alerts/:index', requireAuth, (req, res) => {
  const i = Number(req.params.index);

  if (!Number.isInteger(i) || i < 0 || i >= alertKeywords.length) {
    return res.status(404).json({ error: 'Stichwort nicht gefunden.' });
  }

  alertKeywords.splice(i, 1);
  saveMeta();
  broadcast('alerts', { alerts: alertKeywords, ignore: alertIgnore });

  res.json({ ok: true, alerts: alertKeywords, ignore: alertIgnore });
});

// ---------------- Start / Stop ----------------

app.post('/api/start/:name', requireAuth, async (req, res) => {
  const name = req.params.name;

  if (!validAccountName(name)) {
    return res.status(400).json({ error: 'Ungültiger Botname.' });
  }

  try {
    return res.json({ ok: await startBot(name) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/stop/:name', requireAuth, async (req, res) => {
  const name = req.params.name;

  if (!validAccountName(name)) {
    return res.status(400).json({ error: 'Ungültiger Botname.' });
  }

  try {
    gestopptMerken(name, true);
    return res.json({ ok: await stopBot(name) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ------------------------------------------------------------
// Ansicht pro Panel-Benutzer: eigene Reihen, Reihenfolge und welche Accounts
// "Alle starten/stoppen" auslässt. Reine Anzeige - accounts.json bleibt gleich.
// ------------------------------------------------------------
const ANSICHT_FILE = path.join(ACCOUNTS_DIR, 'ansicht.json');
let ansichten = {};
try { ansichten = JSON.parse(fs.readFileSync(ANSICHT_FILE, 'utf8')) || {}; } catch { ansichten = {}; }

function ansichtSchluessel(user) { return user ? 'u:' + user.id : '_'; }

function ansichtSaeubern(a) {
  const out = { reihen: [], ohneReihe: [], auslassen: {} };
  if (!a || typeof a !== 'object') return out;
  const namen = l => (Array.isArray(l) ? [...new Set(l.filter(n => typeof n === 'string' && validAccountName(n)))].slice(0, 500) : []);
  const gesehen = new Set();
  const neu = n => { if (gesehen.has(n)) return false; gesehen.add(n); return true; };
  if (Array.isArray(a.reihen)) {
    for (const r of a.reihen.slice(0, 30)) {
      if (!r || typeof r !== 'object') continue;
      const id = typeof r.id === 'string' && /^[a-z0-9]{1,16}$/i.test(r.id) ? r.id : crypto.randomBytes(4).toString('hex');
      const name = String(r.name || '').replace(/[<>"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Reihe';
      out.reihen.push({ id, name, accounts: namen(r.accounts).filter(neu), ...(r.auslassen ? { auslassen: true } : {}), ...(r.zu ? { zu: true } : {}) });
    }
  }
  out.ohneReihe = namen(a.ohneReihe).filter(neu);
  if (a.auslassen && typeof a.auslassen === 'object') {
    for (const [k, v] of Object.entries(a.auslassen).slice(0, 500)) if (validAccountName(k) && typeof v === 'boolean') out.auslassen[k] = v;
  }
  return out;
}

function ansichtFuer(user) { return ansichtSaeubern(ansichten[ansichtSchluessel(user)]); }

function ansichtenSpeichern() {
  try { writeJsonAtomic(ANSICHT_FILE, ansichten); } catch (err) { console.warn('[ANSICHT] Speichern fehlgeschlagen:', err.message); }
}

// Account umbenannt -> in allen Ansichten mitziehen
function ansichtenUmbenennen(alt, neu) {
  let geaendert = false;
  const tausch = l => l.map(n => (n === alt ? ((geaendert = true), neu) : n));
  for (const a of Object.values(ansichten)) {
    if (!a || typeof a !== 'object') continue;
    if (Array.isArray(a.reihen)) for (const r of a.reihen) if (Array.isArray(r.accounts)) r.accounts = tausch(r.accounts);
    if (Array.isArray(a.ohneReihe)) a.ohneReihe = tausch(a.ohneReihe);
    if (a.auslassen && alt in a.auslassen) { a.auslassen[neu] = a.auslassen[alt]; delete a.auslassen[alt]; geaendert = true; }
  }
  if (geaendert) ansichtenSpeichern();
}

// Haupt-Account (Kopien auf weiteren Servern gehören zu ihm)
const wurzelVon = acc => acc.profile || acc.name;

// Lässt "Alle starten/stoppen" dieses Accounts für diesen Benutzer aus?
// 1. eigener Schalter am Account  2. Schalter an der Reihe  3. von jemand anderem angelegt
function ausgelassen(user, acc, ansicht) {
  const w = wurzelVon(acc);
  if (typeof ansicht.auslassen[w] === 'boolean') return ansicht.auslassen[w];
  if (ansicht.reihen.some(r => r.auslassen && r.accounts.includes(w))) return true;
  const ersteller = (getAccount(w) || acc).angelegtVon;
  return !!(ersteller && user && ersteller.toLowerCase() !== String(user.name || '').toLowerCase());
}

// Accounts in der Reihenfolge, wie der Benutzer sie sieht
function nachAnsicht(ansicht, liste) {
  const pos = new Map();
  [...ansicht.reihen.flatMap(r => r.accounts), ...ansicht.ohneReihe].forEach((n, i) => pos.set(n, i));
  const rang = acc => (pos.has(wurzelVon(acc)) ? pos.get(wurzelVon(acc)) : 100000 + accounts.indexOf(acc));
  return [...liste].sort((a, b) => rang(a) - rang(b));
}

const startLaeuft = new Set();

async function nacheinanderStarten(schluessel, liste) {
  if (startLaeuft.has(schluessel)) return;
  startLaeuft.add(schluessel);
  try {
    for (const acc of liste) {
      if (shuttingDown) return;
      if (!getAccount(acc.name)) continue;
      if (['online', 'connecting', 'logging_in'].includes(accountStatus.get(acc.name))) continue;
      try {
        await startBot(acc.name);
      } catch (err) {
        console.error('[START ALL]', acc.name, err.message);
      }
      await sleep(START_DELAY + randomJitter(5000));
    }
  } finally {
    startLaeuft.delete(schluessel);
  }
}

async function alleStoppen(liste) {
  for (const acc of liste) gestopptMerken(acc.name, true);
  for (const acc of liste) {
    const active = bots.has(acc.name) || reconnectTimers.has(acc.name) || (accountStatus.get(acc.name) || 'offline') !== 'offline';
    if (!active) continue;
    try {
      await stopBot(acc.name);
    } catch (err) {
      console.error('[STOP ALL]', acc.name, err.message);
    }
  }
}

app.get('/api/ansicht', requireAuth, (req, res) => {
  res.json({ ok: true, ansicht: ansichtFuer(req.user || sessionUser(sidOf(req))) });
});

app.post('/api/ansicht', requireAuth, (req, res) => {
  const user = req.user || sessionUser(sidOf(req));
  const ansicht = ansichtSaeubern(req.body?.ansicht);
  ansichten[ansichtSchluessel(user)] = ansicht;
  ansichtenSpeichern();
  res.json({ ok: true, ansicht });
});

// Eine Reihe starten/stoppen (hier zählt nur die Reihe, nicht "auslassen")
app.post('/api/reihe/:id/:aktion', requireAuth, (req, res) => {
  const user = req.user || sessionUser(sidOf(req));
  const ansicht = ansichtFuer(user);
  const reihe = ansicht.reihen.find(r => r.id === req.params.id);
  if (!reihe) return res.status(404).json({ error: 'Reihe nicht gefunden.' });
  const namen = new Set(reihe.accounts);
  const liste = nachAnsicht(ansicht, accounts.filter(a => namen.has(wurzelVon(a)) && canSee(user, a.name)));
  if (req.params.aktion === 'start') {
    nacheinanderStarten(ansichtSchluessel(user) + ':' + reihe.id, liste.filter(a => getServer(a.server).id !== KEIN_SERVER_ID));
  } else if (req.params.aktion === 'stop') {
    alleStoppen(liste);
  } else {
    return res.status(400).json({ error: 'Unbekannte Aktion.' });
  }
  res.json({ ok: true, anzahl: liste.length });
});

app.post('/api/start-all', requireAuth, (req, res) => {
  const user = sessionUser(sidOf(req));
  const ansicht = ansichtFuer(user);
  const sichtbar = accounts.filter(a => canSee(user, a.name));
  const liste = nachAnsicht(ansicht, sichtbar.filter(a => !ausgelassen(user, a, ansicht) && getServer(a.server).id !== KEIN_SERVER_ID));
  nacheinanderStarten(ansichtSchluessel(user), liste);
  res.json({ ok: true, anzahl: liste.length, ausgelassen: sichtbar.length - liste.length });
});

app.post('/api/stop-all', requireAuth, async (req, res) => {
  const user = sessionUser(sidOf(req));
  const ansicht = ansichtFuer(user);
  const liste = accounts.filter(a => canSee(user, a.name) && !ausgelassen(user, a, ansicht));
  await alleStoppen(liste);
  res.json({ ok: true, anzahl: liste.length });
});

// ---------------- Chat / Tab-Complete ----------------

const hChat = (req, res) => {
  const message = cleanMessage(req.body?.message).slice(0, MAX_CHAT_LENGTH);

  if (!message) {
    return res.status(400).json({ error: 'Nachricht fehlt.' });
  }

  let username = String(req.body?.username || '');
  const user = req.user || sessionUser(sidOf(req));

  if (isLimited(user)) {
    if (username && !canSee(user, username)) return res.status(403).json({ error: 'Kein Zugriff auf diesen Account.' });
    if (!username) {
      const own = accounts.find(a => canSee(user, a.name) && onlineRuntime(a.name));
      if (!own) return res.status(409).json({ error: 'Keiner deiner Accounts ist online.' });
      username = own.name;
    }
  }

  if (!username) {
    const botName = sendMinecraftChat(message);
    return botName ? res.json({ ok: true, bot: botName }) : res.status(409).json({ error: 'Kein Bot online.' });
  }

  const rt = onlineRuntime(username);

  if (!rt) {
    return res.status(409).json({ error: `${username} ist nicht online.` });
  }

  if (!botWrite(rt, 'chat', bot => bot.chat(message))) {
    return res.status(409).json({ error: `Verbindung zu ${username} ist gerade weg.` });
  }

  res.json({ ok: true, bot: username });
};
app.post('/api/chat', requireAuth, hChat);

app.post('/api/tabcomplete', requireAuth, async (req, res) => {
  if (!canSee(sessionUser(sidOf(req)), String(req.body?.username || ''))) return res.json({ matches: [] });
  const rt = onlineRuntime(String(req.body?.username || ''));
  const text = String(req.body?.text || '').slice(0, 256);

  if (!rt || !text.startsWith('/')) return res.json({ matches: [] });

  try {
    const raw = await Promise.race([
      rt.bot.tabComplete(text),
      new Promise(resolve => setTimeout(() => resolve([]), 3000))
    ]);

    const matches = [...new Set((raw || []).map(m => (typeof m === 'string' ? m : String((m && m.match) || ''))).filter(Boolean))].slice(0, 50);

    if (!matches.length) return res.json({ matches: [] });

    const sp = text.lastIndexOf(' ');
    let start = sp >= 0 ? sp + 1 : 1;

    // Aeltere Server liefern den Slash mit
    if (sp < 0 && matches[0].startsWith('/')) start = 0;

    res.json({ matches, start, length: text.length - start });
  } catch {
    res.json({ matches: [] });
  }
});

app.get('/api/players/:name', requireAuth, (req, res) => {
  const rt = onlineRuntime(req.params.name);
  res.json({ players: rt ? Object.keys(rt.bot.players || {}) : [] });
});

// Details des ausgewaehlten Bots (ersetzt die frueher geplante Live-Ansicht)
app.get('/api/details/:name', requireAuth, (req, res) => {
  const name = accountParam(req, res);
  if (!name) return;

  const details = botDetails(name);

  if (!details) {
    return res.status(409).json({ error: `${name} ist nicht online.` });
  }

  res.json({ ok: true, details });
});

// ---------------- Echte Texturen ----------------

app.get('/api/textures', requireAuth, (req, res) => {
  res.json({ ok: true, ...textures.status() });
});

app.post('/api/textures', requireAuth, (req, res) => {
  if (req.body?.eula !== true) {
    return res.status(400).json({ error: 'Bitte zuerst die Minecraft-EULA bestätigen.' });
  }
  // Version der Bots nehmen, damit die Bilder zum Server passen
  const rt = firstOnlineRuntime();
  const wanted = (rt && rt.bot && rt.bot.version) || process.env.MC_VERSION || '';
  textures.download(wanted).catch(() => {});
  res.json({ ok: true, ...textures.status() });
});

app.delete('/api/textures', requireAuth, (req, res) => {
  textures.remove();
  res.json({ ok: true, ...textures.status() });
});

app.get('/tex/:id.png', (req, res) => {
  if (!validSession(sidOf(req))) return res.status(401).end();
  const file = textures.find(req.params.id);
  if (!file) return res.status(404).end();
  res.setHeader('Cache-Control', 'private, max-age=604800');
  res.type('png').sendFile(file);
});

// ---------------- Inventar benutzen ----------------

function invRuntime(req, res) {
  const name = String(req.params.name || '');
  const rt = onlineRuntime(name);
  if (!rt) { res.status(409).json({ error: `${name} ist nicht online.` }); return null; }
  return rt;
}

function mitTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error('Zeitüberschreitung')), ms))]);
}

// Klick wie im Spiel: button 0 = links, 1 = rechts; mode 0 = normal, 1 = Shift.
// slot -999 = ausserhalb des Fensters (Item auf der Maus wegwerfen).
const hInvClick = async (req, res) => {
  const rt = invRuntime(req, res);
  if (!rt) return;
  const bot = rt.bot;
  const w = bot.currentWindow || bot.inventory;
  const slot = Number(req.body?.slot);
  const button = Number(req.body?.button) === 1 ? 1 : 0;
  const mode = Number(req.body?.mode) === 1 ? 1 : 0;

  if (!Number.isInteger(slot) || (slot !== -999 && (slot < 0 || slot >= w.slots.length))) {
    return res.status(400).json({ error: 'Ungültiger Slot.' });
  }
  if (slot === -999 && mode !== 0) return res.status(400).json({ error: 'Ungültiger Klick.' });

  try {
    await mitTimeout(bot.clickWindow(slot, button, mode), 4000);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Klick fehlgeschlagen: ' + err.message });
  }
  broadcast('bot:inv', { name: rt.name });
};
app.post('/api/inv/:name', requireAuth, hInvClick);

// Inhalt eines Shulkers/Bundles in einem Slot (erst beim Drueberfahren geholt)
app.get('/api/inv/:name/inhalt/:slot', requireAuth, (req, res) => {
  const rt = onlineRuntime(String(req.params.name || ''));
  const bot = rt && liveBot(rt);
  if (!bot) return res.status(409).json({ error: 'Nicht online.' });
  const slot = Number(req.params.slot);
  const fenster = req.query.w === '1' && bot.currentWindow ? bot.currentWindow : bot.inventory;
  const it = Number.isInteger(slot) && fenster && fenster.slots ? fenster.slots[slot] : null;
  if (!it) return res.json({ ok: true, inh: [] });
  res.json({ ok: true, inh: behaelterInhalt(bot, it).slice(0, 64) });
});

// Kartenbild: 16384 Farbnummern (128x128)
app.get('/api/karte/:server/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 0) return res.status(400).end();
  const buf = karteLaden(kartenSchluessel(req.params.server, id));
  if (!buf) return res.status(404).json({ error: 'Kartenbild unbekannt.' });
  res.setHeader('Cache-Control', 'private, max-age=30');
  res.type('application/octet-stream').send(buf);
});

// Skin fuer einen Spielerkopf
// ---------- Neuigkeiten & Hilfe (Inhalte in hilfe.js, Bilder in hilfe-bilder/) ----------
let hilfeDaten = { NEUIGKEITEN: [], HILFE: [] };
try { hilfeDaten = require('./hilfe'); } catch (err) { console.warn('[HILFE] hilfe.js fehlt:', err.message); }

app.get('/api/hilfe', requireAuth, (req, res) => {
  const user = req.user || sessionUser(sidOf(req));
  // Private Teile nur für Benutzer, die die Extras sehen dürfen
  const extras = false;
  const ok = x => extras || !x.privat;
  res.json({
    ok: true,
    neuigkeiten: hilfeDaten.NEUIGKEITEN.filter(ok).map(n => ({ ...n, punkte: (n.punkte || []).filter(ok) })).filter(n => n.punkte.length),
    hilfe: hilfeDaten.HILFE.filter(ok)
  });
});

app.get('/hilfe-bilder/:datei', (req, res) => {
  if (!validSession(sidOf(req))) return res.status(401).end();
  const datei = String(req.params.datei || '');
  if (!/^[a-z0-9-]{1,40}\.(jpg|png|webp)$/.test(datei)) return res.status(400).end();
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(path.join(__dirname, 'hilfe-bilder', datei), err => { if (err && !res.headersSent) res.status(404).end(); });
});

app.get('/skin/:hash.png', async (req, res) => {
  if (!validSession(sidOf(req))) return res.status(401).end();
  const hash = String(req.params.hash || '').toLowerCase();
  if (!/^[0-9a-f]{20,80}$/.test(hash)) return res.status(400).end();
  const datei = await skinHolen(hash);
  if (!datei) return res.status(404).end();
  res.setHeader('Cache-Control', 'private, max-age=604800');
  res.type('png').sendFile(datei);
});

// Offenes Fenster schliessen (Items aus dem Crafting-Feld wandern zurueck ins Inventar)
const hInvClose = (req, res) => {
  const rt = invRuntime(req, res);
  if (!rt) return;
  try {
    rt.bot.closeWindow(rt.bot.currentWindow || rt.bot.inventory);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
  res.json({ ok: true });
  broadcast('bot:inv', { name: rt.name });
};
app.post('/api/inv/:name/close', requireAuth, hInvClose);

// Werkbank in der Naehe oeffnen
const hInvWorkbench = async (req, res) => {
  const rt = invRuntime(req, res);
  if (!rt) return;
  const bot = rt.bot;
  try {
    const id = bot.registry?.blocksByName?.crafting_table?.id;
    const block = id !== undefined ? bot.findBlock({ matching: id, maxDistance: 4.5 }) : null;
    if (!block) return res.status(404).json({ error: 'Keine Werkbank in Reichweite.' });
    await mitTimeout(bot.activateBlock(block), 5000);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Werkbank ließ sich nicht öffnen: ' + err.message });
  }
  broadcast('bot:inv', { name: rt.name });
};
app.post('/api/inv/:name/workbench', requireAuth, hInvWorkbench);

// ---------------- Steuerung ----------------

const CONTROLS = new Set(['forward', 'back', 'left', 'right', 'jump', 'sneak']);

const hCtrlState = (req, res) => {
  const name = req.params.name;
  const rt = onlineRuntime(name);

  if (!rt) return res.status(409).json({ error: 'Bot ist nicht online.' });

  const control = String(req.body?.control || '');

  if (!CONTROLS.has(control)) {
    return res.status(400).json({ error: 'Ungültige Steuerung.' });
  }

  const on = req.body?.state === true;

  if (!botWrite(rt, 'control', bot => bot.setControlState(control, on))) {
    return res.status(409).json({ error: 'Verbindung zum Bot ist gerade weg.' });
  }

  // Sicherheitsnetz: haengengebliebene Tasten loesen sich nach 4s (Client sendet alle 1,5s neu)
  const key = `${name}:${control}`;

  clearTimeout(controlTimers.get(key));
  controlTimers.delete(key);

  if (on) {
    controlTimers.set(
      key,
      setTimeout(() => {
        controlTimers.delete(key);
        // In diesen 4 Sekunden kann die Verbindung weg sein - botWrite prueft das
        botWrite(rt, 'control-release', bot => bot.setControlState(control, false));
      }, 4000)
    );
  }

  res.json({ ok: true });
};
app.post('/api/control/:name/state', requireAuth, hCtrlState);

const hCtrlAction = async (req, res) => {
  const rt = onlineRuntime(req.params.name);

  if (!rt) return res.status(409).json({ error: 'Bot ist nicht online.' });

  const bot = liveBot(rt);

  if (!bot) return res.status(409).json({ error: 'Verbindung zum Bot ist gerade weg.' });

  const action = String(req.body?.action || '');

  // Nicht jede mineflayer-Version hat entityAtCursor/blockAtCursor -> Feature-Check statt Absturz
  const cursorEntity = typeof bot.entityAtCursor === 'function' ? bot.entityAtCursor(4) : null;
  const cursorBlock = typeof bot.blockAtCursor === 'function' ? bot.blockAtCursor(5) : null;

  try {
    if (action === 'dismount') {
      bot.dismount();
    } else if (action === 'leftclick') {
      if (cursorEntity) {
        bot.attack(cursorEntity);
      } else {
        if (cursorBlock && (typeof bot.canDigBlock !== 'function' || bot.canDigBlock(cursorBlock))) {
          bot.dig(cursorBlock).catch(() => {});
        }
        bot.swingArm('right');
      }
    } else if (action === 'rightclick') {
      if (cursorEntity && typeof bot.activateEntity === 'function') {
        await bot.activateEntity(cursorEntity);
      } else if (cursorBlock) {
        await bot.activateBlock(cursorBlock);
      } else {
        bot.activateItem();
      }
    } else if (action === 'drop' || action === 'dropall') {
      const item = bot.heldItem;

      if (!item) return res.status(409).json({ error: `Kein Item im ausgewählten Hotbar-Slot (${(bot.quickBarSlot || 0) + 1}).` });

      if (action === 'dropall') await bot.tossStack(item);
      else await bot.toss(item.type, item.metadata != null ? item.metadata : null, 1);
    } else if (action === 'hotbar') {
      const slot = Number(req.body?.slot);

      if (!Number.isInteger(slot) || slot < 0 || slot > 8) {
        return res.status(400).json({ error: 'Ungültiger Slot.' });
      }

      bot.setQuickBarSlot(slot);
      pushAccounts();
    } else {
      return res.status(400).json({ error: 'Unbekannte Aktion.' });
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
app.post('/api/control/:name/action', requireAuth, hCtrlAction);

// ------------------------------------------------------------
// Socket.IO (Cookie-Auth)
// ------------------------------------------------------------

io.use((socket, next) => {
  const h = socket.handshake.headers;

  if (!sameOrigin(h.origin, h.host)) return next(new Error('forbidden'));

  const sid = parseCookies(h.cookie)[COOKIE_NAME];

  if (!validSession(sid)) return next(new Error('unauthorized'));

  socket.data.sid = sid;
  next();
});

io.on('connection', socket => {
  if (!validSession(socket.data.sid)) {
    socket.disconnect(true);
    return;
  }

  const user = sessionUser(socket.data.sid);
  socket.data.uid = user.id;



  // Schnellweg: Steuerung und Inventar ueber die offene Verbindung statt
  // einzelner HTTP-Anfragen (spart pro Klick einen Umweg durch den Tunnel)
  let rpcFenster = Date.now(), rpcAnzahl = 0;
  socket.on('rpc', async (msg, ack) => {
    const antwort = typeof ack === 'function' ? ack : () => {};
    const now = Date.now();
    if (now - rpcFenster > 1000) { rpcFenster = now; rpcAnzahl = 0; }
    if (++rpcAnzahl > 40) return antwort({ status: 429, body: { error: 'Zu viele Befehle.' } });

    const u = sessionUser(socket.data.sid);
    if (!u) return antwort({ status: 401, body: { error: 'Nicht angemeldet.' } });

    const url = String(msg?.url || '');

    // Chat ueber die offene Verbindung: kein eigener HTTP-Umweg durch den Tunnel
    if (url === '/api/chat') {
      const body = msg?.body && typeof msg.body === 'object' ? msg.body : {};
      const req = { body, headers: socket.handshake.headers || {}, user: u, method: 'POST', path: url, ip: socket.handshake.address, socket: {} };
      let fertigC = false;
      const resC = {
        statusCode: 200,
        status(c) { this.statusCode = c; return this; },
        json(o) { if (!fertigC) { fertigC = true; antwort({ status: this.statusCode, body: o }); } return this; }
      };
      try { hChat(req, resC); } catch (err) { resC.status(500).json({ error: err.message }); }
      if (resC.statusCode < 400) protokoll(req, 'Chat gesendet', String(body.username || '') + ' · „' + String(body.message || '').slice(0, 120) + '“');
      return;
    }

    const m = /^\/api\/(control|inv)\/([^/]+)(?:\/(state|action|close|workbench))?$/.exec(url);
    if (!m) return antwort({ status: 404, body: { error: 'Unbekannt.' } });
    const name = decodeURIComponent(m[2]);
    if (isLimited(u) && !canSee(u, name)) return antwort({ status: 403, body: { error: 'Kein Zugriff auf diesen Account.' } });

    const handler =
      m[1] === 'control' ? (m[3] === 'state' ? hCtrlState : m[3] === 'action' ? hCtrlAction : null)
        : m[3] === 'close' ? hInvClose : m[3] === 'workbench' ? hInvWorkbench : !m[3] ? hInvClick : null;
    if (!handler) return antwort({ status: 404, body: { error: 'Unbekannt.' } });

    const fakeReq = {
      params: { name },
      body: msg?.body && typeof msg.body === 'object' ? msg.body : {},
      user: u,
      headers: socket.handshake.headers || {},
      ip: socket.handshake.address,
      socket: {},
      method: 'POST',
      path: url
    };
    let fertig = false;
    const fakeRes = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(o) { if (!fertig) { fertig = true; antwort({ status: this.statusCode, body: o }); } return this; },
      setHeader() {},
      on() {}
    };

    // Protokoll (gedrosselt wie bei HTTP)
    const action = m[1] === 'control' ? 'Steuerung' : m[3] === 'workbench' ? 'Werkbank geöffnet' : m[3] === 'close' ? 'Fenster geschlossen' : 'Inventar benutzt';
    const k = u.name + '|' + action + '|' + name;
    if (action !== 'Steuerung' && action !== 'Inventar benutzt' || now - (protokollGedrosselt.get(k) || 0) > 60000) {
      protokollGedrosselt.set(k, now);
      protokoll(fakeReq, action, name);
    }

    try {
      await handler(fakeReq, fakeRes);
    } catch (err) {
      fakeRes.status(500).json({ error: err.message });
    }
  });

  if (isLimited(user)) {
    socket.data.user = user;
    limitedSockets.add(socket);
    socket.on('disconnect', () => limitedSockets.delete(socket));
    socket.emit('chathistory', chatHistory.filter(l => canSee(user, l.bot)));
    return;
  }

  socket.join('authed');
  socket.emit('chathistory', chatHistory);
});

// ------------------------------------------------------------
// Microsoft authentication helpers
// ------------------------------------------------------------

function createAuthRequest(name) {
  const existing = authRequests.get(name);
  if (existing) return existing;

  const request = {
    bot: name,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    code: null,
    link: null
  };

  authRequests.set(name, request);
  return request;
}

function clearAuthRequest(name) {
  authRequests.delete(name);
}

function handleMicrosoftAuth(name, data) {
  const request = createAuthRequest(name);

  if (data && typeof data === 'object') {
    if (data.userCode) request.code = String(data.userCode);
    if (data.verificationUri) request.link = String(data.verificationUri);
  }

  request.updatedAt = Date.now();

  sendDiscordAuth(request).catch(() => {});

  broadcast('auth', { name });
  pushAccounts();

  return request;
}

// ------------------------------------------------------------
// Mineflayer options
// ------------------------------------------------------------

function buildBotOptions(account) {
  const srv = getServer(account.server);

  return {
    host: srv.host,
    port: srv.port,
    username: account.email,
    auth: 'microsoft',
    version: MC_VERSION,
    profilesFolder: secureProfileDir(authProfileName(account)),

    // Schaltet das Eigengeschwaetz der Bibliotheken ab - vor allem die endlose
    // Zeile "Chunk size is 67 but only 33 was read ; partial packet : ..." aus
    // protodef, die bei vielen Entities im Sekundentakt kommt und die Konsole
    // unbrauchbar macht. Das Fehler-EVENT bleibt davon unberuehrt: unser eigener
    // 'error'-Handler loggt jeden echten Fehler weiterhin mit Accountnamen.
    hideErrors: MC_HIDE_ERRORS,

    // Wie lange ohne Keep-Alive-Paket vom Server gewartet wird, bevor
    // minecraft-protocol die Verbindung selbst kappt ("client timed out after
    // ... milliseconds" -> end-Grund "keepAliveError"). Standard waere 30s;
    // bei laggigen Servern oder schwacher Hardware ist das schnell zu knapp.
    checkTimeoutInterval: MC_TIMEOUT,

    // Sichtweite klein halten: AFK-Bots brauchen keine weit geladenen Chunks,
    // und jeder Chunk kostet CPU und Speicher. Bei mehreren Bots auf schwacher
    // Hardware ist das der groesste Hebel gegen blockierte Event-Loops.
    viewDistance: MC_VIEW_DISTANCE,

    // Liefert den Microsoft-Device-Code (statt ihn aus dem Chat zu raten)
    onMsaCode: data => {
      handleMicrosoftAuth(account.name, {
        userCode: data?.user_code,
        verificationUri: data?.verification_uri || 'https://www.microsoft.com/link'
      });
    }
  };
}

// Java-Daten, mit denen Bedrock-Items/Chat wie bei Java-Bots angezeigt werden
let bedrockJava = null;
function bedrockJavaDaten() {
  if (bedrockJava) return bedrockJava;
  const mcData = require('minecraft-data');
  const wunsch = MC_VERSION || (require('minecraft-protocol').supportedVersions || []).slice(-1)[0] || '1.21.4';
  const registry = mcData(wunsch) || mcData('1.21.4');
  let ChatMessage = null;
  try { ChatMessage = require('prismarine-chat')(registry); } catch {}
  bedrockJava = { registry, ChatMessage };
  return bedrockJava;
}

function buildBedrockOptions(account) {
  const srv = getServer(account.server);
  const java = bedrockJavaDaten();
  // Mit einem Java-Account verknüpft? Dann dessen gespeicherte Microsoft-Anmeldung
  // mitbenutzen (gleicher Ordner, gleicher Login-Name) -> kein neuer Code nötig.
  const quelle = account.bedrockVon ? getAccount(account.bedrockVon) : null;
  const login = quelle && quelle.edition !== 'bedrock'
    ? { username: quelle.email, ordner: secureProfileDir(authProfileName(quelle)) }
    : { username: account.email, ordner: path.join(secureProfileDir(authProfileName(account)), 'bedrock') };
  ensureDir(login.ordner);
  return {
    host: srv.host,
    port: srv.bedrockPort || 19132,
    username: login.username,
    profilesFolder: login.ordner,
    javaRegistry: java.registry,
    ChatMessage: java.ChatMessage,
    onMsaCode: data => {
      handleMicrosoftAuth(account.name, {
        userCode: data?.user_code,
        verificationUri: data?.verification_uri || 'https://www.microsoft.com/link'
      });
    }
  };
}

// ------------------------------------------------------------
// Bot status helpers
// ------------------------------------------------------------

function setBotStatus(name, status) {
  // Seit wann der Account in diesem Zustand ist - der Waechter weiter unten
  // erkennt daran haengengebliebene Bots.
  if (accountStatus.get(name) !== status) {
    statusSince.set(name, Date.now());
    statusDirty = true;
  }

  accountStatus.set(name, status);
  updateTitle();
  broadcast('status', statusPayload());
}

// Frueher: fuer JEDEN Zustandswechsel ein grosses Embed mit Account- und
// Statusfeld. Bei einem Serverneustart mit mehreren Bots wurde der Kanal damit
// unlesbar. Die Funktion wird nicht mehr gebraucht - Meldungen laufen ueber
// discordNote(), der Gesamtzustand ueber die Statusuebersicht.

// ------------------------------------------------------------
// Start bot
// ------------------------------------------------------------

async function startBot(name) {
  if (!validAccountName(name)) {
    throw new Error('Ungültiger Accountname.');
  }

  const account = getAccount(name);

  if (!account) {
    throw new Error(`Account ${name} existiert nicht.`);
  }

  if (getServer(account.server).id === KEIN_SERVER_ID) {
    setBotStatus(name, 'offline');
    throw new Error(`${name} hat keinen Server – beim Account unter „Server wechseln“ einen auswählen.`);
  }

  stoppedBots.delete(name);
  gestopptMerken(name, false);

  const existing = bots.get(name);

  if (existing?.bot) {
    const status = accountStatus.get(name);

    if (status === 'online' || status === 'connecting' || status === 'logging_in') {
      return false;
    }
  }

  if (reconnectTimers.has(name)) {
    clearTimeout(reconnectTimers.get(name));
    reconnectTimers.delete(name);
  }

  removeFromReconnectQueue(name);

  if (existing) {
    // Zuerst entfernen, damit der 'end'-Handler der alten Instanz ignoriert wird
    bots.delete(name);
    endRuntime(existing, 'Restarting bot');
  }

  // Still: "verbindet sich" steht in der Statusuebersicht und waere sonst
  // bei jedem Reconnect eine eigene Discord-Nachricht.
  setBotStatus(name, 'connecting');

  // Waehrend des awaits koennte gestoppt worden sein
  if (stoppedBots.has(name)) {
    setBotStatus(name, 'offline');
    return false;
  }

  const runtime = {
    name,
    bot: null,
    startTime: Date.now(),
    connectedAt: null,
    lastError: null
  };

  bots.set(name, runtime);

  let bot;

  try {
    bot = account.edition === 'bedrock'
      ? createBedrockBot(buildBedrockOptions(account))
      : mineflayer.createBot(buildBotOptions(account));
    runtime.bot = bot;
    watchOutgoingChat(name, bot);
    watchInventory(name, bot);
    if (account.edition !== 'bedrock') verzRegistryMerken(bot);
  } catch (err) {
    runtime.lastError = err.message;

    if (bots.get(name) === runtime) bots.delete(name);

    setBotStatus(name, 'error');

    console.error(`[START] ${name} konnte nicht erstellt werden: ${err.message}`);

    scheduleReconnect(name, 0, err.message);

    return false;
  }

  const isCurrent = () => bots.get(name) === runtime;

  // Panel: Chatverlauf, Auto-Chat, Warteschlange
  attachPanelHooks(name, bot, runtime);

  // Server verlangt ein Ressourcenpaket (z.B. "Annehmen, sonst kein Join"):
  // immer annehmen. Der Bot laedt es nicht wirklich herunter, antwortet dem
  // Server aber genau wie ein echter Client: angenommen -> heruntergeladen ->
  // erfolgreich geladen. Bewusst NICHT ueber bot.acceptResourcePack(): das
  // schickt bei manchen Versionen (1.20.3+) die Antwort im falschen Format bzw.
  // ohne "heruntergeladen" - dann wartet der Server ewig und der Bot joint nie.
  // Funktioniert auch, wenn das Paket schon waehrend des Logins kommt.
  const packAntwort = packet => {
    if (!isCurrent()) return;

    const uuid = packet ? packet.uuid : undefined;
    const url = packet && packet.url ? String(packet.url).slice(0, 80) : '';
    const phase = bot._client && bot._client.state ? bot._client.state : '?';

    const senden = result => {
      try {
        bot._client.write(
          'resource_pack_receive',
          uuid !== undefined ? { uuid, result } : { hash: packet ? packet.hash : '', result }
        );
        return true;
      } catch (err) {
        console.warn(`[PACK] ${name}: Antwort ${result} fehlgeschlagen: ${err.message}`);
        return false;
      }
    };

    // 3 = angenommen, 4 = heruntergeladen (gibt es erst seit 1.20.3), 0 = erfolgreich geladen
    const ok = senden(3) && (uuid === undefined || senden(4)) && senden(0);

    console.log(`[PACK] ${name}: Ressourcenpaket ${ok ? 'angenommen' : 'NICHT angenommen'} (Phase: ${phase})` + (url ? ` ${url}` : ''));
  };

  if (bot._client) {
    bot._client.on('add_resource_pack', packAntwort);   // ab 1.20.3
    bot._client.on('resource_pack_send', packAntwort);  // bis 1.20.2
  }

  bot.on('login', async () => {
    if (!isCurrent()) return;

    setBotStatus(name, 'logging_in');
  });

  bot.once('spawn', async () => {
    if (!isCurrent()) return;

    runtime.connectedAt = Date.now();
    runtime.startTime = Date.now();

    reconnectCount.set(name, 0);
    clearAuthRequest(name);

    if (account.edition === 'bedrock') {
      const pruefen = () => {
        const acc = getAccount(name);
        if (!acc || !isCurrent()) return;
        if (bot.username && acc.mcName !== bot.username) { acc.mcName = bot.username; saveAccounts(); pushAccounts(); }
        bedrockVerknuepfungPruefen(acc, bot);
        bedrockNamePruefen(acc, bot);
      };
      if (bot.nameVomServer) pruefen(); else bot.once('bedrockName', pruefen);
    }
    if (bot.username && account.mcName !== bot.username) {
      account.mcName = bot.username;
      try {
        saveAccounts();
      } catch (err) {
        console.error('[FILES] mcName konnte nicht gespeichert werden:', err.message);
      }
    }

    setBotStatus(name, 'online');

    // Nur melden, wenn der Bot laenger weg war. Nach einem Serverneustart
    // kommen sonst alle Bots einzeln mit "ist jetzt online" um die Ecke.
    const wegSeit = letzteTrennung.get(name);

    if (!wegSeit || Date.now() - wegSeit > ONLINE_NOTE_AFTER) {
      discordNote(`🟢 **${name}** ist online.`, false, true);
    }

    letzteTrennung.delete(name);
    broadcast('bot:online', { name });
  });

  // Der Chat nach Discord laeuft NICHT mehr hier, sondern zentral in
  // addChatLine(). Das hat zwei Vorteile: es gilt genau dieselbe Entdopplung
  // wie im Panel, und es kommt der KOMPLETTE Serverchat an (Ansagen, Rang-
  // nachrichten, Joins) statt nur reiner Spielerchat - inklusive Farben.

  bot.on('playerJoined', async player => {
    if (!isCurrent() || !player?.username) return;
    if (!isOwnPlayer(player.username)) return;
    if (!discordOnce(`join:${player.username}`, 3000)) return;

    // frueher eine Logzeile pro Join - steht jetzt in der Statusnachricht
  });

  bot.on('playerLeft', async player => {
    if (!isCurrent() || !player?.username) return;
    if (!isOwnPlayer(player.username)) return;
    if (!discordOnce(`leave:${player.username}`, 3000)) return;

    // frueher eine Logzeile pro Verlassen - steht jetzt in der Statusnachricht
  });

  bot.on('kicked', async reason => {
    if (!isCurrent()) return;

    const text = kickReasonText(reason);
    console.log(`[KICK] ${name}: ${text.slice(0, 300)}`);

    runtime.lastError = text;

    if (looksLikeAccountInUse(text)) {
      runtime.accountInUse = true;
    }

    setBotStatus(name, 'kicked');

    // Nur melden, wenn es kein Routine-Kick ist (Wartung/Neustart passiert staendig)
    if (!isMaintenance(text)) {
      discordNote(`⚠️ **${name}** gekickt: ${String(text).slice(0, 300)}`);
    }

    broadcast('bot:kicked', { name, reason: String(text).slice(0, 1500) });
  });

  bot.on('error', async err => {
    if (!isCurrent()) return;

    const message = err?.message || String(err);

    runtime.lastError = message;

    // Bricht der Server schon waehrend des Logins ab, kommt der Grund hier an
    // (und nicht als 'kicked') - ohne diese Pruefung wuerde er trotzdem reconnecten.
    if (looksLikeAccountInUse(message)) {
      runtime.accountInUse = true;
    }

    // Paket konnte nicht gelesen werden: kein Grund fuer Status "Fehler" und schon
    // gar nicht fuer eine rote Discord-Meldung pro Paket. Hoechstens alle 30 Minuten
    // ein Hinweis, damit man weiss, dass MC_VERSION / ein Update helfen kann.
    if (PARSE_ERROR_RE.test(message)) {
      runtime.parseErrors = (runtime.parseErrors || 0) + 1;
      console.warn(`[PAKET] ${name}: ${message.slice(0, 200)}`);

      const zuletzt = parseErrorNotiz.get(name) || 0;
      if (Date.now() - zuletzt > 30 * 60 * 1000) {
        parseErrorNotiz.set(name, Date.now());
        discordNote(err?.bedrockPaket
          ? `⚠️ **${name}**: Bedrock-Paket \`${err.bedrockPaket}\` konnte nicht gelesen werden ` +
            `(Bot nutzt ${bot.version || '?'}${bot.serverProtokoll ? `, Server meldet Protokoll ${bot.serverProtokoll}` : ''}). ` +
            `Das Paket wird übersprungen, der Bot bleibt online.`
          : `⚠️ **${name}**: Ein Paket vom Server konnte nicht gelesen werden ` +
            `(Version ${bot.version || '?'}). Hilft meist: mineflayer aktualisieren oder MC_VERSION=1.20.4 setzen.`
        );
      }
      return;
    }

    // Abgerissene Verbindungen (Timeout, EPIPE, Reset) sind normaler Netzwerkalltag
    // und KEIN Botfehler. Frueher gab es dafuer jedes Mal Status "Fehler" plus
    // Discord-Embed - bei einer instabilen Leitung war das reiner Spam, und der
    // eigentliche Grund ging darin unter.
    if (isNetworkHiccup(message)) {
      runtime.dead = true;
      runtime.netErrors = (runtime.netErrors || 0) + 1;

      console.warn(`[NETZ] ${name}: ${message}`);

      // Das 'end'-Event kommt gleich hinterher und kuemmert sich um den Reconnect
      return;
    }

    console.error(`[BOT ERROR] ${name}:`, message);

    setBotStatus(name, 'error');

    // Bedrock: Microsoft lässt das Konto nicht in Minecraft Bedrock (keine Bedrock
    // Edition oder nie dort angemeldet). Neu versuchen bringt nichts.
    if (/multiplayer\/bedrock\/authentication|Ensure that you are able to sign-in to Minecraft/i.test(message)) {
      runtime.dauerhaft = true;
      runtime.dead = true;
      if (bots.get(name) === runtime) bots.delete(name);
      discordNote(
        `❌ **${name}**: Dieses Microsoft-Konto kommt nicht in Minecraft **Bedrock** rein – ` +
          `es besitzt die Bedrock Edition nicht oder war noch nie in Bedrock angemeldet. Kein Reconnect.\n` +
          `Lösung: mit genau diesem Microsoft-Konto einmal Minecraft Bedrock starten (PC/Handy) und ins Hauptmenü gehen, danach den Account hier neu starten.`,
        true
      );
      broadcast('bot:error', { name, error: 'Konto hat keinen Zugang zu Minecraft Bedrock' });
      return;
    }

    // Microsoft/Xbox-Fehler (z.B. 429 "Too Many Requests" beim login_with_xbox)
    // treten auf, BEVOR eine Verbindung steht - es kommt also kein 'end'-Event,
    // das den Reconnect anstossen wuerde. Frueher blieb der Account damit fuer
    // immer auf "Fehler" stehen. Jetzt wird hier selbst neu geplant.
    if (isXboxThrottle(message)) {
      runtime.dead = true;

      if (bots.get(name) === runtime) bots.delete(name);

      discordNote(`🔁 **${name}**: Microsoft-Anmeldung abgelehnt, wird später erneut versucht.\nGrund: ${message.slice(0, 250)}`);
      scheduleReconnect(name, 0, message);
      return;
    }

    discordNote(`❌ **${name}**: ${message.slice(0, 300)}`, true);

    broadcast('bot:error', { name, error: message });
  });

  bot.on('end', async reason => {
    // Alte/gestoppte Instanzen duerfen den Zustand einer neuen nicht zerstoeren
    if (!isCurrent()) return;

    const text = reason ? String(reason) : 'Connection closed';

    // Wie lange hat die Sitzung gehalten? Sehr kurze Sitzungen hintereinander
    // heissen: irgendwas stimmt grundsaetzlich nicht (Server voll, Anticheat,
    // schlechte Leitung). Dann bringt sofortiges Wiederverbinden nichts.
    const onlineFor = runtime.connectedAt ? Date.now() - runtime.connectedAt : 0;
    const shortLived = onlineFor > 0 && onlineFor < 120000;

    if (!runtime.connectedAt || shortLived) {
      kurzeSitzungen.set(name, (kurzeSitzungen.get(name) || 0) + 1);
    } else {
      kurzeSitzungen.delete(name);
    }

    // Wann kam das letzte Keep-Alive? Das unterscheidet "Server hat aufgehoert
    // zu senden" (grosser Abstand) von "Verbindung einfach weggebrochen" (klein).
    const keepAliveAgo = runtime.lastKeepAlive ? Math.round((Date.now() - runtime.lastKeepAlive) / 1000) : null;

    console.log(
      `[BOT END] ${name}: ${text}` +
        (runtime.connectedAt ? ` (war ${Math.round(onlineFor / 1000)}s online` : ' (kam nie online') +
        (keepAliveAgo !== null
          ? `, letztes Keep-Alive vor ${keepAliveAgo}s, ${runtime.keepAlives || 0} insgesamt)`
          : ', kein Keep-Alive empfangen)')
    );

    letzteTrennung.set(name, Date.now());

    if (!stoppedBots.has(name)) noteDisconnect(name, text);

    runtime.bot = null;
    bots.delete(name);
    clearAuthRequest(name);

    const stopped = stoppedBots.has(name);

    // Auch den Trenngrund selbst pruefen - manche Server schicken den Hinweis
    // erst hier und weder als 'kicked' noch als 'error'.
    const inUse =
      !stopped && (runtime.accountInUse || looksLikeAccountInUse(text) || looksLikeAccountInUse(runtime.lastError));

    setBotStatus(name, stopped ? 'offline' : inUse ? 'in_use' : 'disconnected');

    broadcast('bot:offline', { name, reason: text });

    if (stopped) {
      discordNote(`⏹️ **${name}** gestoppt.`, false, true);
      return;
    }

    // Fehler, bei dem neu versuchen nichts bringt (schon gemeldet)
    if (runtime.dauerhaft) {
      setBotStatus(name, 'error');
      return;
    }

    // Account ist woanders eingeloggt -> NICHT reconnecten
    if (inUse) {
      discordNote(
        `🔒 **${name}** ist woanders eingeloggt – kein Reconnect. Dort ausloggen und hier wieder starten.`,
        true
      );
      return;
    }

    // Normale Trennungen laufen still ab: der Reconnect kommt ja sowieso, und
    // bei einem Serverneustart waeren das sonst dutzende Discord-Nachrichten.
    scheduleReconnect(name, 0, text || runtime.lastError);
  });

  bot.on('health', () => {
    if (!isCurrent()) return;

    // Das Event feuert bei jedem Regenerations- und Hunger-Tick. Ungebremst
    // schickt das bei mehreren Bots staendig Socket.IO-Nachrichten und kostet
    // Zeit im Event-Loop, die fuer die Keep-Alive-Antworten fehlt.
    const now = Date.now();

    if (now - (runtime.lastHealthPush || 0) > 2000) {
      runtime.lastHealthPush = now;
      broadcast('bot:health', { name, health: bot.health, food: bot.food });
    }

    // Warnung bei wenig Leben - aber nur einmal, bis er sich wieder erholt hat,
    // sonst kommt bei jedem Schadens-Tick eine neue Discord-Nachricht.
    const low = typeof bot.health === 'number' && bot.health > 0 && bot.health <= LOW_HEALTH;

    if (low && !runtime.lowHealthWarned) {
      runtime.lowHealthWarned = true;

      discordAlert(
        'logs',
        `❤️ ${name} hat wenig Leben`,
        `**${name}** ist auf **${Math.round(bot.health * 10) / 10}** Leben gefallen.`,
        [
          { name: 'Leben', value: String(Math.round(bot.health * 10) / 10), inline: true },
          { name: 'Hunger', value: String(bot.food ?? '-'), inline: true },
          { name: 'Position', value: positionText(bot), inline: false }
        ]
      ).catch(() => {});
    }

    if (!low && typeof bot.health === 'number' && bot.health > LOW_HEALTH) {
      runtime.lowHealthWarned = false;
    }
  });

  // Tod: bisher unbemerkt - der Bot galt weiter als "online", stand aber tot
  // rum bzw. wurde zum Spawn teleportiert.
  bot.on('death', () => {
    if (!isCurrent()) return;

    runtime.deaths = (runtime.deaths || 0) + 1;
    runtime.lastDeath = Date.now();
    runtime.lowHealthWarned = false;

    console.warn(`[DEATH] ${name} ist gestorben (${runtime.deaths}. Mal)`);

    broadcast('bot:death', { name, deaths: runtime.deaths, at: runtime.lastDeath });
    pushAccounts();

    discordAlert(
      'logs',
      `💀 ${name} ist gestorben`,
      `**${name}** ist gestorben und wurde neu gespawnt.`,
      [
        { name: 'Tode (diese Sitzung)', value: String(runtime.deaths), inline: true },
        { name: 'Letzte Position', value: runtime.lastDeathPos || positionText(bot), inline: false }
      ]
    ).catch(() => {});
  });

  // Position kurz vor dem Tod merken (nach dem Respawn ist sie weg)
  bot.on('entityHurt', entity => {
    if (!isCurrent()) return;
    if (entity !== bot.entity) return;
    runtime.lastDeathPos = positionText(bot);
  });

  return true;
}

// Position als lesbarer Text fuer Discord-Meldungen
function positionText(bot) {
  const p = bot?.entity?.position;
  if (!p) return '-';

  const dim = String(bot.game?.dimension || '').replace(/^minecraft:/, '');

  return `X ${Math.round(p.x)} / Y ${Math.round(p.y)} / Z ${Math.round(p.z)}${dim ? ` (${dim})` : ''}`;
}

// ------------------------------------------------------------
// Reconnect system
// ------------------------------------------------------------

const reconnectQueue = [];
let reconnectWorkerRunning = false;

// ------------------------------------------------------------
// Diagnose: brechen MEHRERE Bots fast gleichzeitig weg, liegt es fast immer am
// Minecraft-Server oder an der eigenen Leitung - nicht an den Accounts. Ohne
// diesen Hinweis sucht man den Fehler sonst ewig bei den einzelnen Bots.
// ------------------------------------------------------------

const recentDrops = [];   // { name, at } der letzten Trennungen
let lastMassDropWarn = 0;

function noteDisconnect(name, reason) {
  const now = Date.now();

  recentDrops.push({ name, at: now });
  while (recentDrops.length && now - recentDrops[0].at > 20000) recentDrops.shift();

  // VERSCHIEDENE Accounts zaehlen - ein einzelner Bot, der dreimal hintereinander
  // rausfliegt, ist kein gemeinsamer Ausfall (dafuer gibt es die Flapping-Bremse).
  const namen = new Set(recentDrops.map(d => d.name));

  if (namen.size < 2) return;
  if (now - lastMassDropWarn < 120000) return; // nicht im Minutentakt meckern

  lastMassDropWarn = now;

  const text =
    `${namen.size} verschiedene Bots wurden innerhalb von 20 Sekunden getrennt ` +
    `(zuletzt ${name}: ${reason}). Wenn mehrere gleichzeitig fliegen, liegt es am ` +
    'Minecraft-Server oder an deiner Internetverbindung – nicht an den einzelnen Accounts.';

  console.warn('[NETZ] ' + text);

  discordAlert('logs', '📡 Mehrere Bots gleichzeitig getrennt', text).catch(() => {});
  broadcast('massdrop', { count: namen.size, at: now });
}

function removeFromReconnectQueue(name) {
  const i = reconnectQueue.indexOf(name);
  if (i >= 0) reconnectQueue.splice(i, 1);
}

// Verbindet immer nur EINEN Bot gleichzeitig, danach kurze Pause
async function runReconnectQueue() {
  if (reconnectWorkerRunning) return;
  reconnectWorkerRunning = true;

  try {
    while (reconnectQueue.length && !shuttingDown) {
      const name = reconnectQueue.shift();

      if (stoppedBots.has(name) || !getAccount(name)) continue;

      try {
        await startBot(name);
      } catch (err) {
        console.error(`[RECONNECT] ${name}:`, err.message);
        scheduleReconnect(name);
        continue;
      }

      // Warten, bis der Bot online ist oder fehlgeschlagen ist
      const started = Date.now();

      while (Date.now() - started < RECONNECT_CONNECT_WAIT) {
        const status = accountStatus.get(name);
        if (status !== 'connecting' && status !== 'logging_in') break;
        await sleep(500);
      }

      await sleep(RECONNECT_QUEUE_GAP);
    }
  } finally {
    reconnectWorkerRunning = false;
  }
}

// grund: optionaler Trenn-/Fehlertext. Daraus wird die passende Wartezeit
// abgeleitet - aufgegeben wird NIE, der Bot probiert es immer weiter.
function scheduleReconnect(name, minDelay = 0, grund = '') {
  if (stoppedBots.has(name)) return;
  if (reconnectTimers.has(name)) return;
  if (reconnectQueue.includes(name)) return;
  if (!getAccount(name)) return;
  if (getServer(getAccount(name).server).id === KEIN_SERVER_ID) return;

  const next = (reconnectCount.get(name) || 0) + 1;

  reconnectCount.set(name, next);

  // Normalfall: 1. Versuch nach 30s, danach immer 60s.
  let base = next <= 1 ? RECONNECT_BASE : RECONNECT_MAX;
  let hinweis = '';

  // Microsoft/Xbox hat dichtgemacht (429 "Too Many Requests"). Schnelles
  // Nachfassen verlaengert die Sperre nur - also deutlich laenger warten.
  if (isXboxThrottle(grund)) {
    base = Math.max(base, XBOX_RETRY_DELAY);
    hinweis = 'Microsoft/Xbox bremst die Anmeldung aus';
  } else if (isMaintenance(grund)) {
    // Serverwartung: der Server ist absichtlich weg und kommt wieder.
    base = Math.max(base, MAINTENANCE_RETRY_DELAY);
    hinweis = 'Server macht Wartungsarbeiten';
  }

  const delay = Math.max(minDelay, base) + randomJitter(3000);

  console.log(
    `[RECONNECT] ${name} in ${Math.round(delay / 1000)}s (Versuch ${next})` + (hinweis ? ` – ${hinweis}` : '')
  );

  setBotStatus(name, 'reconnecting');

  // Routine-Reconnects fluten sonst Discord. Gemeldet wird nur, wenn ungewoehnlich
  // lange gewartet wird (Xbox-Sperre/Wartung) - das will man naemlich wissen.
  if (hinweis) {
    discordNote(`⏳ **${name}**: ${hinweis}. Nächster Versuch in ${Math.round(delay / 60000)} Min.`, false, true);
  }

  const timer = setTimeout(() => {
    reconnectTimers.delete(name);

    if (stoppedBots.has(name)) return;

    reconnectQueue.push(name);
    runReconnectQueue().catch(err => console.error('[RECONNECT QUEUE]', err));
  }, delay);

  reconnectTimers.set(name, timer);
}

// ------------------------------------------------------------
// Stop bot
// ------------------------------------------------------------

async function stopBot(name) {
  if (!validAccountName(name)) return false;

  const runtime = bots.get(name);

  stoppedBots.add(name);

  if (reconnectTimers.has(name)) {
    clearTimeout(reconnectTimers.get(name));
    reconnectTimers.delete(name);
  }

  removeFromReconnectQueue(name);

  if (!runtime?.bot) {
    bots.delete(name);
    clearAuthRequest(name);

    if (getAccount(name)) {
      setBotStatus(name, 'offline');
      discordNote(`⏹️ **${name}** ist offline.`, false, true);
    }

    return false;
  }

  // Aus der Map entfernen, damit der spaetere 'end'-Event ignoriert wird
  bots.delete(name);
  endRuntime(runtime, 'Stopped from panel');

  runtime.bot = null;

  clearAuthRequest(name);
  queueInfo.delete(name);

  setBotStatus(name, 'offline');

  broadcast('bot:offline', { name, reason: 'Stopped' });

  discordNote(`⏹️ **${name}** gestoppt.`, false, true);

  return true;
}

// ------------------------------------------------------------
// Start all / stop all
// ------------------------------------------------------------

async function startAllBots() {
  console.log(`[START] Starte ${accounts.length} Accounts...`);

  for (const account of [...accounts]) {
    if (shuttingDown) return;
    if (getServer(account.server).id === KEIN_SERVER_ID) continue; // Server wurde entfernt
    if (manuellGestoppt.has(account.name)) {
      console.log(`[START] ${account.name} bleibt aus (von Hand gestoppt).`);
      setBotStatus(account.name, 'offline');
      continue;
    }

    // Zeitplan sagt "jetzt aus" -> gar nicht erst starten (z.B. Panel-Neustart
    // um 03:00 bei einem Fenster von 08:00 bis 23:00)
    if (scheduleWantsOnline(account.name) === false) {
      const schedule = schedules.get(account.name);
      console.log(`[ZEITPLAN] ${account.name} bleibt aus (Fenster ${schedule.start}-${schedule.stop}).`);
      setBotStatus(account.name, 'offline');
      continue;
    }

    try {
      stoppedBots.delete(account.name);
      await startBot(account.name);
    } catch (err) {
      console.error(`[START ALL] ${account.name}:`, err.message);
      scheduleReconnect(account.name);
    }

    await sleep(START_DELAY + randomJitter(5000));
  }
}

async function stopAllBots() {
  for (const name of [...bots.keys()]) {
    try {
      await stopBot(name);
    } catch (err) {
      console.error(`[STOP ALL] ${name}:`, err.message);
    }
  }
}

// ------------------------------------------------------------
// Add / remove account
// ------------------------------------------------------------

async function addAccount(name, email, serverId, edition, angelegtVon) {
  name = String(name || '').trim();
  email = String(email || '').trim();

  if (!validAccountName(name)) {
    throw new Error('Ungültiger Botname.');
  }

  if (!validEmail(email)) {
    throw new Error('Ungültige E-Mail-Adresse.');
  }

  if (accounts.length >= MAX_ACCOUNTS) {
    throw new Error(`Maximal ${MAX_ACCOUNTS} Accounts erlaubt.`);
  }

  if (accounts.some(a => a.name.toLowerCase() === name.toLowerCase())) {
    throw new Error('Ein Account mit diesem Namen existiert bereits.');
  }

  if (accounts.some(a => a.email.toLowerCase() === email.toLowerCase())) {
    throw new Error('Diese E-Mail-Adresse ist bereits vorhanden.');
  }

  const server = servers.find(s => s.id === serverId) || servers[0];
  if (!server) throw new Error('Es gibt noch keinen Server – erst unter „Server“ einen hinzufügen.');

  accounts.push({
    name, email, server: server.id,
    ...(edition === 'bedrock' ? { edition: 'bedrock' } : {}),
    ...(angelegtVon ? { angelegtVon: String(angelegtVon).slice(0, 40) } : {})
  });
  saveAccounts();

  accountStatus.set(name, 'offline');
  reconnectCount.set(name, 0);

  secureProfileDir(name);

  updateTitle();

  pushAccounts();
  broadcast('status', statusPayload());

  discordNote(`➕ Account **${name}** hinzugefügt.`);

  return { name, email };
}

function copyNameFor(base, srv) {
  const tail = String(srv.name || srv.host).replace(/[^A-Za-z0-9_]/g, '').slice(0, 12) || 'srv';
  const stem = (base + '-' + tail).slice(0, 32);
  let name = stem;
  let n = 2;

  while (accounts.some(a => a.name.toLowerCase() === name.toLowerCase())) {
    const suffix = '-' + n++;
    name = stem.slice(0, 32 - suffix.length) + suffix;
  }

  return name;
}

async function addServerCopy(baseName, serverId, startNow = false) {
  const base = getAccount(baseName);
  if (!base) throw new Error('Account nicht gefunden.');

  const srv = servers.find(s => s.id === serverId);
  if (!srv) throw new Error('Server nicht gefunden.');

  const root = authProfileName(base);
  const rootAcc = getAccount(root) || base;

  if (profileOnServer(root, srv.id)) {
    throw new Error('Dieser Account ist auf ' + srv.name + ' schon drin.');
  }

  if (accounts.length >= MAX_ACCOUNTS) {
    throw new Error(`Maximal ${MAX_ACCOUNTS} Accounts erlaubt.`);
  }

  const name = copyNameFor(root, srv);

  accounts.push({
    name,
    email: rootAcc.email,
    mcName: rootAcc.mcName || '',
    server: srv.id,
    profile: root,
    ...(rootAcc.edition === 'bedrock' ? { edition: 'bedrock' } : {}),
    ...(rootAcc.angelegtVon ? { angelegtVon: rootAcc.angelegtVon } : {})
  });
  saveAccounts();

  accountStatus.set(name, 'offline');
  reconnectCount.set(name, 0);

  updateTitle();
  pushAccounts();
  broadcast('status', statusPayload());

  discordNote(`➕ **${root}** joint zusätzlich auf **${srv.name}** (als ${name}).`);

  if (startNow) {
    try {
      await startBot(name);
    } catch (err) {
      console.error('[COPY] Start fehlgeschlagen:', err.message);
    }
  }

  return { name };
}

async function removeAccount(name) {
  name = String(name || '').trim();

  if (!validAccountName(name)) return false;
  if (!accounts.some(a => a.name === name)) return false;

  await stopBot(name);

  accounts = accounts.filter(a => a.name !== name);
  saveAccounts();

  accountStatus.delete(name);
  reconnectCount.delete(name);
  authRequests.delete(name);
  stoppedBots.delete(name);
  queueInfo.delete(name);

  const hadSchedule = schedules.delete(name);

  if (autochat.delete(name) || hadSchedule || primaryName === name) {
    if (primaryName === name) primaryName = '';
    saveMeta();
  }

  updateTitle();

  pushAccounts();
  broadcast('status', statusPayload());

  discordNote(`➖ Account **${name}** entfernt.`);

  return true;
}

// ------------------------------------------------------------
// Frontend
// HINWEIS: Die Seiten stehen in String.raw-Templates. Darin duerfen weder
// Backticks noch Dollar-Klammer-Ausdruecke vorkommen - das Client-Skript
// nutzt daher nur String-Verkettung.
// ------------------------------------------------------------

// Farbschemata: [name, bg, glow-RGB, glow-alpha, card, accent, accent-strong, accent-text,
//                chatlog, chat-time, status-off-dot, chip-text, katze-koerper, katze-kopf, extra-css]
const THEMES = [
  ['purple', '#150f1c', '155,89,245', '.12', '#201a2c', '#9b59f5', '#b07dfa', '', '#120d18', '#c9a3ff', '#7b7191', '#dfc7ff', '#b28fd6', '#c4a3e8', ''],
  ['green', '#0d1713', '46,204,159', '.12', '#17221d', '#2ecc9f', '#4fe0b7', '#06231a', '#0b120f', '#7bdbc0', '#5f7a70', '#b8f0dc', '#7fb894', '#93cca8', ''],
  ['red', '#180f0f', '255,107,82', '.12', '#241919', '#ff6b52', '#ff8a70', '', '#140d0d', '#ff9d82', '#8a6f6b', '#ffcfc2', '#d68f7c', '#e5a690', ''],
  ['orange', '#180f0a', '255,159,64', '.13', '#241811', '#ff9f40', '#ffb666', '#241400', '#140d09', '#ffc588', '#8a7a6b', '#ffd4a3', '#d69a5c', '#e5b378', ''],
  ['cyan', '#08161a', '34,211,238', '.13', '#0f2126', '#22d3ee', '#5fe3f5', '#052a2f', '#08171b', '#7de8fa', '#5c8087', '#a6ecfa', '#6bb8c4', '#85cdd8', ''],
  ['pink', '#180d15', '255,95,168', '.13', '#241420', '#ff5fa8', '#ff85c0', '#2b0619', '#150b12', '#ffa8d4', '#8a6b7c', '#ffc2e2', '#d67fa8', '#e594bd', ''],
  ['mono', '#0c0c0d', '255,255,255', '.06', '#17171a', '#e4e6ec', '#ffffff', '#101114', '#09090a', '#b8bcc8', '#7a7d87', '#e4e6ec', '#9a9ba3', '#b5b6be',
    '--card-border:rgba(255,255,255,.09);--tab-chip-bg:rgba(255,255,255,.10);--tab-chip-border:rgba(255,255,255,.28);--msa-bg:rgba(255,255,255,.06);--msa-border:rgba(255,255,255,.25);']
];

const LIGHT_THEME_CSS =
  'html[data-theme="light"]{--bg-body:#f0f1f5;--bg-body-glow:radial-gradient(ellipse 900px 500px at 20% -10%,rgba(79,140,255,.06),transparent 60%);' +
  '--bg-card:#fff;--card-border:rgba(20,25,40,.08);--card-shadow:0 10px 30px rgba(30,35,60,.08);--text-main:#1e1f26;--text-sub:#666d80;' +
  '--text-heading:#4a5066;--border-color:#d8d8de;--border-row:#e9e9ee;--bg-input:#f7f7f9;--input-text:#1e1f26;--accent:#3d7bfd;' +
  '--accent-strong:#5c92ff;--accent-text:#fff;--chatlog-bg:#f4f5f9;--chat-time-color:#2f6fd1;--status-online-bg:#dff5e4;' +
  '--status-online-text:#1f8f4e;--status-online-dot:#22b25c;--status-off-bg:#eceef2;--status-off-text:#666d80;--status-off-dot:#9aa0b4;' +
  '--status-other-bg:#fbe7c2;--status-other-text:#8a6412;--status-other-dot:#d68f14;--tab-chip-bg:#e6ecfb;--tab-chip-text:#2f4f9c;' +
  '--tab-chip-border:#b9c9f0;--msa-bg:#fdf3d9;--msa-border:#e0c477}' +
  'html[data-theme="light"] .cat-whisker{stroke:#c8c8ce}';

function themeCss() {
  const rules = THEMES.map(([n, bg, rgb, ga, card, acc, accS, accT, log, time, off, chipT, catB, catH, extra]) => {
    const t = 'html[data-theme="' + n + '"]';

    return (
      t + '{--bg-body:' + bg + ';--bg-body-glow:radial-gradient(ellipse 900px 500px at 20% -10%,rgba(' + rgb + ',' + ga + '),transparent 60%);' +
      '--bg-card:' + card + ';--accent:' + acc + ';--accent-strong:' + accS + ';' + (accT ? '--accent-text:' + accT + ';' : '') +
      '--chatlog-bg:' + log + ';--chat-time-color:' + time + ';--status-off-dot:' + off + ';' +
      '--tab-chip-bg:rgba(' + rgb + ',.14);--tab-chip-text:' + chipT + ';--tab-chip-border:rgba(' + rgb + ',.4);' + extra + '}' +
      t + ' .cat-body,' + t + ' .cat-paw,' + t + ' .cat-ear,' + t + ' .cat-tail{fill:' + catB + '}' +
      t + ' .cat-head{fill:' + catH + '}' +
      t + ' .rc-body,' + t + ' .rc-head,' + t + ' .rc-ear{fill:' + catB + '}' +
      t + ' .rc-tail{stroke:' + catB + '}' +
      (n === 'mono' ? t + ' .cat-ear-inner{fill:#6b6c74}' : '')
    );
  });

  return rules.join('\n') + '\n' + LIGHT_THEME_CSS;
}

const LOGIN_HTML = String.raw`<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8" />
<title>Login - AFK Manager</title>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@600;700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  * { box-sizing: border-box; }
  body {
    font-family: 'Inter', -apple-system, Segoe UI, Roboto, Arial, sans-serif;
    background: radial-gradient(ellipse 900px 500px at 20% -10%, rgba(79, 140, 255, 0.12), transparent 60%), #0f1115;
    background-attachment: fixed;
    color: #eef1f6; margin: 0; min-height: 100vh;
    display: flex; align-items: center; justify-content: center; padding: 20px;
    -webkit-font-smoothing: antialiased;
  }
  .box {
    background: #171921; border: 1px solid rgba(255, 255, 255, 0.07);
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35); border-radius: 16px;
    padding: 32px 26px; width: 100%; max-width: 320px;
  }
  .lock-dot { width: 10px; height: 10px; border-radius: 50%; background: #4f8cff; margin-bottom: 12px; }
  h1 { font-family: 'Space Grotesk', sans-serif; font-size: 19px; font-weight: 700; letter-spacing: -0.01em; margin: 0 0 2px 0; }
  .sub { color: #8a90a6; font-size: 13px; margin-bottom: 22px; }
  .pw-wrap { position: relative; margin-bottom: 14px; }
  input {
    width: 100%; font-size: 15px; padding: 11px 42px 11px 13px; border-radius: 9px;
    border: 1px solid #33384a; background: #12141b; color: #eef1f6;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  input:focus { outline: none; border-color: #4f8cff; box-shadow: 0 0 0 3px rgba(79, 140, 255, 0.25); }
  .toggle-pw {
    position: absolute; right: 11px; top: 50%; transform: translateY(-50%);
    background: none; border: none; padding: 4px; cursor: pointer; color: #8a90a6;
    width: auto; display: flex; align-items: center; transition: color 0.15s ease;
  }
  .toggle-pw:hover { color: #eef1f6; background: none; transform: translateY(-50%); }
  .toggle-pw:active { transform: translateY(calc(-50% + 1px)); }
  button {
    width: 100%; cursor: pointer; background: #4f8cff; border: none; color: white;
    font-family: 'Space Grotesk', sans-serif; font-weight: 600; font-size: 15px;
    padding: 11px 12px; border-radius: 9px; transition: background 0.15s ease, transform 0.1s ease;
  }
  button:hover { background: #6ea1ff; }
  button:active { transform: translateY(1px); }
  .error { color: #ef5b5b; font-size: 13px; margin-bottom: 12px; min-height: 16px; }
  .note { font-size: 12.5px; color: #b8bdd0; background: rgba(79,140,255,.08); border: 1px solid rgba(79,140,255,.25); border-radius: 9px; padding: 9px 11px; margin-bottom: 14px; line-height: 1.45; }
</style>
</head>
<body>
  <div class="box">
    <div class="lock-dot"></div>
    <h1 id="title">AFK Manager</h1>
    <div class="sub" id="subtitle">clashsmp.de</div>
    <div class="note" id="setupNote" style="display:none;">
      Erster Start: Leg deinen eigenen Benutzer an. Der bekommt alle Rechte.
      Den <b>Einrichtungscode</b> findest du im Terminal, in dem das Panel läuft.
    </div>
    <div class="error" id="errorMsg"></div>
    <input type="text" id="codeInput" placeholder="Einrichtungscode" autocomplete="off" style="display:none; margin-bottom:10px; padding-right:13px; text-transform:uppercase;" />
    <input type="text" id="nameInput" placeholder="Benutzername" autocomplete="username" autofocus style="margin-bottom:10px; padding-right:13px;" />
    <div class="pw-wrap">
      <input type="password" id="passwordInput" placeholder="Passwort" autocomplete="current-password" />
      <button class="toggle-pw" id="togglePw" type="button" title="Passwort anzeigen">
        <svg id="eyeIcon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
          <circle cx="12" cy="12" r="3"/>
        </svg>
        <svg id="eyeOffIcon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:none">
          <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/>
          <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/>
          <line x1="1" y1="1" x2="23" y2="23"/>
        </svg>
      </button>
    </div>
    <input type="password" id="password2Input" placeholder="Passwort wiederholen" autocomplete="new-password" style="display:none; margin-bottom:14px; padding-right:13px;" />
    <button id="loginBtn">Anmelden</button>
  </div>

<script>
var setupMode = false;
var nameInput = document.getElementById('nameInput');
var passwordInput = document.getElementById('passwordInput');
var password2Input = document.getElementById('password2Input');
var codeInput = document.getElementById('codeInput');
var errorMsg = document.getElementById('errorMsg');
var eyeIcon = document.getElementById('eyeIcon');
var eyeOffIcon = document.getElementById('eyeOffIcon');

fetch('/api/setup').then(function (r) { return r.json(); }).then(function (d) {
  if (!d || !d.setup) return;
  setupMode = true;
  document.getElementById('title').textContent = 'Panel einrichten';
  document.getElementById('subtitle').textContent = 'Erster Admin';
  document.getElementById('setupNote').style.display = '';
  codeInput.style.display = '';
  password2Input.style.display = '';
  passwordInput.autocomplete = 'new-password';
  passwordInput.placeholder = 'Passwort (mind. 8 Zeichen)';
  document.getElementById('loginBtn').textContent = 'Einrichten';
  codeInput.focus();
}).catch(function () {});

document.getElementById('togglePw').addEventListener('click', function () {
  var show = passwordInput.type === 'password';
  passwordInput.type = show ? 'text' : 'password';
  eyeIcon.style.display = show ? 'none' : '';
  eyeOffIcon.style.display = show ? '' : 'none';
  passwordInput.focus();
});

document.getElementById('loginBtn').addEventListener('click', go);
[nameInput, passwordInput, password2Input, codeInput].forEach(function (el) {
  el.addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
});

async function go() {
  errorMsg.textContent = '';
  var name = nameInput.value.trim();
  var password = passwordInput.value;
  if (!name || !password) { errorMsg.textContent = 'Name und Passwort eingeben.'; return; }
  var url = '/api/login', body = { name: name, password: password };
  if (setupMode) {
    if (password !== password2Input.value) { errorMsg.textContent = 'Die Passwörter sind nicht gleich.'; return; }
    url = '/api/setup';
    body.code = codeInput.value.trim();
  }
  try {
    var res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (res.ok) { window.location.href = '/'; return; }
    var data = await res.json().catch(function () { return {}; });
    errorMsg.textContent = data.error || 'Anmeldung fehlgeschlagen';
    passwordInput.value = '';
    password2Input.value = '';
    passwordInput.focus();
  } catch (e) {
    errorMsg.textContent = 'Verbindungsfehler, bitte erneut versuchen';
  }
}
</script>
</body>
</html>`;

const INDEX_HTML = String.raw`<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8" />
<title>AFK Manager - clashsmp.de</title>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600;700&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&family=Orbitron:wght@600;700;800;900&family=Rajdhani:wght@600;700&family=Bebas+Neue&family=Chakra+Petch:wght@600;700&family=Press+Start+2P&family=Audiowide&display=swap" rel="stylesheet">
<style>
  :root {
    --font-display: 'Space Grotesk', 'Inter', sans-serif;
    --bg-body: #0f1115;
    --bg-body-glow: radial-gradient(ellipse 900px 500px at 20% -10%, rgba(79, 140, 255, 0.10), transparent 60%);
    --bg-card: #171921;
    --card-border: rgba(255, 255, 255, 0.07);
    --card-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
    --text-main: #eef1f6;
    --text-sub: #8a90a6;
    --text-heading: #a7aec4;
    --border-color: #33384a;
    --border-row: rgba(255, 255, 255, 0.06);
    --bg-input: #12141b;
    --input-text: #eef1f6;
    --accent: #4f8cff;
    --accent-strong: #6ea1ff;
    --accent-text: #ffffff;
    --danger: #ef5b5b;
    --chatlog-bg: #0b0c11;
    --chat-time-color: #6fb1ff;
    --status-online-bg: rgba(46, 204, 113, 0.14);
    --status-online-text: #52e08a;
    --status-online-dot: #34d97a;
    --status-off-bg: rgba(255, 255, 255, 0.06);
    --status-off-text: #9aa0b4;
    --status-off-dot: #6b7186;
    --status-other-bg: rgba(245, 166, 35, 0.14);
    --status-other-text: #f6b94f;
    --status-other-dot: #f5a623;
    --tab-chip-bg: rgba(79, 140, 255, 0.12);
    --tab-chip-text: #bcd4ff;
    --tab-chip-border: rgba(79, 140, 255, 0.35);
    --msa-bg: rgba(245, 166, 35, 0.10);
    --msa-border: rgba(245, 166, 35, 0.35);
  }

  __THEME_CSS__

  html[data-font="orbitron"] { --font-display: 'Orbitron', 'Inter', sans-serif; }
  html[data-font="rajdhani"] { --font-display: 'Rajdhani', 'Inter', sans-serif; }
  html[data-font="bebas"] { --font-display: 'Bebas Neue', 'Inter', sans-serif; }
  html[data-font="chakra"] { --font-display: 'Chakra Petch', 'Inter', sans-serif; }
  html[data-font="audiowide"] { --font-display: 'Audiowide', 'Inter', sans-serif; }
  html[data-font="press-start"] { --font-display: 'Press Start 2P', 'JetBrains Mono', monospace; }

  * { box-sizing: border-box; }
  body {
    font-family: 'Inter', -apple-system, Segoe UI, Roboto, Arial, sans-serif;
    background: var(--bg-body-glow), var(--bg-body);
    background-attachment: fixed;
    color: var(--text-main);
    margin: 0; padding: 16px 18px;
    -webkit-font-smoothing: antialiased;
  }
  h1 { font-family: var(--font-display); font-size: 22px; font-weight: 700; letter-spacing: -0.01em; margin: 0 0 2px 0; }
  .sub { color: var(--text-sub); font-size: 13px; }
  .top-bar { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 14px; margin-bottom: 18px; }
  .status-strip {
    display: inline-flex; align-items: center; gap: 6px; margin-top: 8px; padding: 4px 10px 4px 8px;
    background: var(--bg-card); border: 1px solid var(--card-border); border-radius: 999px;
    font-size: 12px; color: var(--text-heading); width: fit-content;
  }
  #statusStripText { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
  .status-strip .ss-seg { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
  .status-strip .ss-seg + .ss-seg { padding-left: 10px; border-left: 1px solid var(--card-border); }
  .status-strip .ss-seg b { font-weight: 700; }
  .status-strip .dot.off { background: var(--text-sub); opacity: .5; animation: none; }
  /* Sparmodus / Fenster im Hintergrund: keine Dauer-Animationen (spart CPU, v.a. über Fernsteuerung) */
  body.sparmodus *, body.sparmodus *::before, body.sparmodus *::after { animation: none !important; transition: none !important; }
  body.anim-pause *, body.anim-pause *::before, body.anim-pause *::after { animation-play-state: paused !important; }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; } }
  .status-strip .dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--status-online-dot); animation: pulse-dot 2s ease-in-out infinite; }
  @keyframes pulse-dot { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
  .picker-group { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
  .theme-picker { display: flex; align-items: center; gap: 8px; }
  .theme-picker label { font-size: 12px; color: var(--text-sub); }
  .theme-picker select { width: auto; margin-bottom: 0; padding: 7px 10px; font-size: 13px; }
  .layout { display: grid; grid-template-columns: 340px 1fr; gap: 20px; }
  .card { background: var(--bg-card); border: 1px solid var(--card-border); box-shadow: var(--card-shadow); border-radius: 16px; padding: 20px; margin-bottom: 18px; }
  .card h2 {
    font-family: var(--font-display); font-size: 13px; font-weight: 600; text-transform: uppercase;
    letter-spacing: 0.06em; margin: 0 0 14px 0; color: var(--text-heading); display: flex; align-items: center; gap: 8px;
  }
  .card h2::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); flex-shrink: 0; }
  .accounts-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; flex-wrap: wrap; gap: 8px; }
  .accounts-header h2 { margin: 0; }
  input, select, button {
    font-family: inherit; font-size: 14px; padding: 10px 12px; border-radius: 9px;
    border: 1px solid var(--border-color); background: var(--bg-input); color: var(--input-text);
    transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease, transform 0.1s ease;
  }
  input, select { width: 100%; margin-bottom: 10px; }
  input:focus, select:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 25%, transparent); }
  input::placeholder { color: var(--text-sub); }
  button {
    cursor: pointer; background: var(--accent); border: 1px solid transparent; color: var(--accent-text);
    font-weight: 600; font-family: var(--font-display); letter-spacing: 0.01em;
  }
  button:hover { background: var(--accent-strong); }
  button:active { transform: translateY(1px); }
  button:focus-visible { outline: none; box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 35%, transparent); }
  button.stop { background: transparent; border-color: color-mix(in srgb, var(--danger) 45%, transparent); color: var(--danger); }
  button.stop:hover { background: color-mix(in srgb, var(--danger) 14%, transparent); }
  button.ghost { background: transparent; border-color: var(--border-color); color: var(--text-sub); }
  button.ghost:hover { background: color-mix(in srgb, var(--danger) 14%, transparent); border-color: color-mix(in srgb, var(--danger) 45%, transparent); color: var(--danger); }
  button.small { padding: 6px 10px; font-size: 12px; border-radius: 999px; margin-left: 0; }
  button.icon-btn { padding: 5px 7px; font-size: 12px; line-height: 1; border-radius: 999px; }
  .account-row { padding: 12px 0; border-bottom: 1px solid var(--border-row); }
  .acc-fold { background: transparent; border: 0; color: var(--text-sub); padding: 0 2px; margin: 0 -2px 0 0; font-size: 13px; line-height: 1; cursor: pointer; width: 16px; box-shadow: none; }
  .acc-fold:hover { color: var(--text-main, inherit); background: transparent; }
  .acc-fold-name { cursor: pointer; }
  .account-row.acc-folded > :not(.account-name-line) { display: none !important; }
  .acc-spacer { flex: 1; }
  .acc-head { margin-bottom: 6px; }
  /* Reihen (eigene Gruppen pro Benutzer) */
  .reihe { margin: 10px 0 4px; border: 1px solid var(--border-row); border-radius: 12px; padding: 4px 10px 6px; }
  .reihe-kopf { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 6px 0 4px; border-bottom: 1px dashed var(--border-row); }
  .reihe-kopf strong { font-size: 14px; cursor: pointer; }
  .reihe-zahl { font-size: 11.5px; }
  .reihe.zu .reihe-body { display: none; }
  .reihe-body { min-height: 34px; }
  .reihe-leer { padding: 10px 2px; font-size: 12px; }
  .reihe-ohne { border-style: dashed; }
  .zieh { cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; color: var(--text-sub); font-size: 15px; line-height: 1; padding: 2px 4px 2px 0; }
  .zieh:active { cursor: grabbing; }
  .account-row.zieht { opacity: .35; }
  .zieh-linie { height: 3px; margin: 2px 0; border-radius: 3px; background: var(--accent, #5b8cff); box-shadow: 0 0 8px var(--accent, #5b8cff); }
  body.am-ziehen, body.am-ziehen * { user-select: none !important; -webkit-user-select: none !important; cursor: grabbing !important; }
  .ausl-btn.aktiv { color: var(--danger) !important; border-color: color-mix(in srgb, var(--danger) 45%, transparent) !important; }
  .von-badge { font-size: 10.5px; padding: 2px 7px; border-radius: 999px; background: rgba(127,127,127,.14); color: var(--text-sub); }
  .alle-info { font-size: 12px; margin-left: 6px; }
  .tab-chip.verlauf { opacity: .85; }
  .acc-pills { display: inline-flex; flex-wrap: wrap; gap: 4px; }
  .bedrock-port-lbl { margin-left: auto; font-size: 11px; white-space: nowrap; }
  .bedrock-port { width: 110px !important; margin: 0 6px !important; padding: 4px 8px !important; font-size: 12px !important; }
  .bedrock-add { color: #7bd88f !important; border-color: rgba(76,175,80,.35) !important; }
  .ed-badge { font-size: 10px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; padding: 2px 7px; border-radius: 999px; background: rgba(76,175,80,.16); color: #7bd88f; border: 1px solid rgba(76,175,80,.35); }
  .srv-pill { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 600; padding: 2px 8px 2px 6px;
    border-radius: 999px; background: var(--status-off-bg); color: var(--status-off-text); }
  .srv-pill::before, .srv-name::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: var(--status-off-dot); flex-shrink: 0; }
  .srv-pill.st-on { background: var(--status-online-bg); color: var(--status-online-text); }
  .srv-pill.st-on::before, .acc-inst.st-on .srv-name::before { background: var(--status-online-dot); }
  .srv-pill.st-wait { background: var(--status-other-bg); color: var(--status-other-text); }
  .srv-pill.st-wait::before, .acc-inst.st-wait .srv-name::before { background: var(--status-other-dot); animation: pulse-dot 1.4s ease-in-out infinite; }
  .srv-pill.st-queue { background: rgba(138, 99, 255, 0.14); color: #a97fff; }
  .srv-pill.st-queue::before, .acc-inst.st-queue .srv-name::before { background: #8a63ff; }
  .acc-inst { margin: 6px 0 0 8px; padding: 8px 10px; border-left: 3px solid var(--border-row); border-radius: 0 10px 10px 0; background: rgba(127,127,127,.045); }
  .acc-inst.st-on { border-left-color: var(--status-online-dot); }
  .acc-inst.st-wait { border-left-color: var(--status-other-dot); }
  .acc-inst.st-queue { border-left-color: #8a63ff; }
  .acc-inst-line, .acc-inst-tools { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
  .acc-inst-tools { margin-top: 6px; }
  .acc-inst .uptime-row { margin-top: 6px; }
  .srv-name { display: inline-flex; align-items: center; gap: 6px; font-weight: 700; font-size: 13.5px; }
  .acc-inst-id { font-size: 11px; }
  .acc-move { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; }
  .acc-move select { width: auto; margin: 0; font-size: 11.5px; padding: 3px 6px; }
  .acc-join { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin: 8px 0 0 8px; padding: 6px 10px;
    border: 1px dashed var(--border-row); border-radius: 10px; }
  .acc-join select { width: auto; margin: 0; font-size: 12px; padding: 4px 8px; }
  .ac-zeit { display: inline-flex; align-items: center; gap: 2px; font-size: 11px; color: var(--text-sub); white-space: nowrap; }
  .ac-zeit input { width: 46px; margin: 0; padding: 2px 4px; font-size: 11px; text-align: right; }
  .ac-zeit.an { color: var(--accent); }
  .ac-rand-input { width: 86px; }
  .account-row.acc-folded .account-name-line { margin-bottom: 0; }

  /* ---------- Kopfzeile wie eine App: Titel, Server, ☰ ---------- */
  .top-bar.app-kopf { position: sticky; top: 0; z-index: 35; flex-wrap: nowrap; align-items: center; gap: 14px;
    margin: -24px -24px 18px; padding: 12px 24px; background: color-mix(in srgb, var(--bg-body) 82%, transparent);
    backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); border-bottom: 1px solid var(--card-border); }
  .app-kopf .kopf-links { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; min-width: 0; flex: 1; }
  .app-kopf h1 { margin: 0; font-size: 20px; white-space: nowrap; }
  .app-kopf .status-strip { margin-top: 0; }
  .app-kopf > div > .sub { display: none; }
  .menue-knopf { width: 40px; height: 40px; padding: 0; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center; flex: none; position: relative; }
  .menue-knopf svg { width: 20px; height: 20px; }
  .menue-knopf.hat-neu::after { top: 6px; right: 6px; }
  .menue { position: fixed; top: 64px; right: 16px; width: 340px; max-width: calc(100vw - 24px); max-height: calc(100vh - 80px); overflow-y: auto; z-index: 9000;
    background: var(--bg-card); border: 1px solid var(--border-color); border-radius: 16px; box-shadow: 0 24px 60px rgba(0,0,0,.45); padding: 8px; }
  .menue[hidden] { display: none; }
  .menue-gruppe { padding: 6px 4px 8px; }
  .menue-gruppe + .menue-gruppe { border-top: 1px solid var(--border-row); }
  .menue-titel { font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--text-sub); padding: 4px 8px 6px; }
  .menue .me-box { padding: 8px 10px 4px; }
  .menue button.small { display: flex; align-items: center; gap: 8px; width: 100%; justify-content: flex-start; text-align: left; margin: 2px 0;
    border: none; background: transparent; color: var(--text-main); padding: 9px 10px; border-radius: 10px; font-size: 13.5px; box-shadow: none; }
  .menue button.small:hover { background: var(--bg-input); }
  .menue button.small.hat-neu::after { position: static; margin-left: auto; }
  .menue .theme-picker { justify-content: space-between; padding: 4px 10px; }
  .menue .theme-picker select { width: 180px; margin: 0; }
  .menue .dash-size-box { display: flex; justify-content: space-between; padding: 6px 10px; font-size: 13px; }
  .menue .dash-size-box input { flex: 1; width: auto; margin: 0 10px; }
  .menue-aus { display: flex; align-items: center; gap: 8px; padding: 6px 10px; font-size: 13.5px; }
  .menue-aus span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .menue .menue-aus button.small { flex: none; width: auto; margin: 0; padding: 6px 12px; background: var(--bg-input); }
  .menue-leer { padding: 4px 10px 6px; font-size: 12.5px; color: var(--text-sub); }
  @media (max-width: 700px) { .top-bar.app-kopf { margin: -12px -12px 12px; padding: 10px 12px; } .menue { top: 58px; right: 8px; } }
  /* Modul-Knöpfe (verschieben, eigenes Fenster, ausblenden) */
  .dash-tools .dash-ico { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 6px; color: var(--text-sub); opacity: .55; cursor: pointer; }
  .dash-tools .dash-ico:hover { opacity: 1; background: var(--bg-input); color: var(--text-main); }
  .dash-tools .dash-ico svg { width: 15px; height: 15px; }
  .modul-aus, .modul-ausgelagert { display: none !important; }
  .mit-werkzeug { flex-wrap: wrap; }
  .accounts-header.mit-werkzeug > .dash-tools { margin-left: auto; order: 1; }
  .accounts-header.mit-werkzeug > .account-buttons { order: 2; flex-basis: 100%; }
  .dash.dash-mobil .dash-ico.nur-pc { display: none; }
  /* Modul in eigenem Fenster */
  body.popout { padding: 10px !important; }
  body.popout .top-bar, body.popout .verw-drawer, body.popout .menue { display: none !important; }
  body.popout .dash { display: flex !important; flex-direction: column; }
  body.popout .dash > .card:not(.popout-modul) { display: none !important; }
  body.popout .dash > .card.popout-modul { width: auto !important; height: auto !important; min-height: calc(100vh - 34px); }
  body.popout .dash-grip, body.popout .dash-resize, body.popout .dash-ico { display: none !important; }
  body.popout .dash > .card.popout-modul #chatlog { height: calc(100vh - 230px) !important; }
  /* Reihe als eigenes Modul */
  .reihe-modul .reihe { border: none; padding: 0; margin: 0; }
  .reihe-modul .reihe-kopf strong, .reihe-modul .reihe-kopf [data-reihe-fold], .reihe-modul .reihe-kopf [data-reihe-hoch], .reihe-modul .reihe-kopf [data-reihe-runter], .reihe-modul .reihe-kopf [data-reihe-weg], .reihe-modul .reihe-kopf [data-reihe-name] { display: none; }
  .reihe-modul .reihe-kopf { border-bottom: none; padding-top: 0; }
  .reihe-modul [data-reihe-modul] { display: none; }
  .reihe-modul .reihe.zu .reihe-body { display: block; }
  .reihe-modul-host { min-height: 40px; }
  /* Steuerung aufgeteilt */
  .modul-bot { font-size: 12px; color: var(--text-sub); margin: -4px 0 8px; }

  /* Verwaltung als Seitenfenster */
  .hdr-btns { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
  .verw-drawer { position: fixed; top: 0; right: 0; bottom: 0; width: 480px; max-width: 100vw; z-index: 40;
    background: var(--bg-body); border-left: 1px solid var(--card-border); box-shadow: -12px 0 40px rgba(0,0,0,.35);
    overflow-y: auto; padding: 0 16px 24px; transform: translateX(105%); transition: transform .22s ease, width .22s ease; }
  body.verw-open .verw-drawer { transform: none; }
  body.verw-max .verw-drawer { width: 100vw; }
  .verw-dhead { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 6px; padding: 14px 0 12px; background: var(--bg-body); }
  .verw-dhead b { flex: 1; font-family: var(--font-display); font-size: 15px; }
  .verw-dhead button { width: auto; }
  @media (min-width: 1200px) { body.verw-open:not(.verw-max) { padding-right: 504px; } }
  body.verw-max { overflow: hidden; }
  .verw-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 440px), 1fr)); gap: 16px; align-items: start; }
  .verw-grid > .card { margin-bottom: 0; min-width: 0; }
  body.verw-max .verw-grid > .card.verw-wide { grid-column: 1 / -1; }
  .verw-drawer .dash-tools, .verw-drawer .dash-resize { display: none !important; }
  body:not(.verw-max) .verw-drawer .prot-row { grid-template-columns: 96px minmax(0, 1fr); }
  body:not(.verw-max) .verw-drawer .prot-row .pu, body:not(.verw-max) .verw-drawer .prot-row .pa, body:not(.verw-max) .verw-drawer .prot-row .pm { grid-column: 2; }
  body:not(.verw-max) .verw-drawer .prot-row .pt { grid-row: 1 / span 3; font-size: 12px; }
  body:not(.verw-max) .verw-drawer .user-row { grid-template-columns: 1fr; }

  /* Dashboard-Raster */
  .dash { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); grid-auto-rows: 8px; column-gap: 12px; row-gap: 0; align-items: start; }
  .dash > .card { margin-bottom: 12px; min-width: 0; position: relative; padding: calc(16px * var(--z, 1)); border-radius: 14px; }
  .dash > .card.dash-fixed { align-self: stretch; overflow: auto; margin-bottom: 12px; height: calc(100% - 12px); }
  /* Inhalt einer Karte wird mit ihr kleiner (--z setzt das Raster-Script) */
  .dash > .card > *:not(.dash-resize) { zoom: var(--z, 1); }
  .dash > .card h2 { margin-bottom: 10px; }
  .dash > .card.dash-fixed:has(#chatlog) { display: flex; flex-direction: column; }
  .dash > .card.dash-fixed #chatlog { flex: 1 1 auto; height: auto; min-height: 200px; }
  .dash > .card.dash-fixed.dash-measure #chatlog { flex: none; height: 200px; }
  .dash-size-box { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-sub); padding: 0 4px; }
  .dash-size-box input { width: 90px; margin: 0; padding: 0; accent-color: var(--accent); }
  .dash-size-box b { min-width: 34px; color: var(--text-main); font-weight: 600; }
  .dash > .card.dash-measure { height: auto !important; align-self: start !important; overflow: visible !important; }
  .dash.dash-mobil { display: flex; flex-direction: column; align-items: stretch; }
  .dash.dash-mobil > .card { width: auto; max-width: 100%; }
  .dash.dash-mobil > .card { height: auto !important; }
  .dash-item.dash-dragging { z-index: 30; box-shadow: 0 0 0 2px var(--accent), 0 18px 50px rgba(0,0,0,.45); opacity: .95; }
  body.dash-dragging-body { user-select: none; cursor: grabbing; }
  .dash-tools { margin-left: auto; display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; }
  h2.fold-head .dash-tools { margin-left: auto; }
  .accounts-header .dash-tools, .chat-header-row .dash-tools, .pet-head .dash-tools { margin-left: 4px; }
  .dash-grip { color: var(--text-sub); opacity: .55; font-size: 15px; line-height: 1; padding: 3px 5px; border-radius: 6px; cursor: grab; touch-action: none; user-select: none; }
  .dash-grip:hover { opacity: 1; background: var(--bg-input); }
  .dash-resize { position: absolute; right: 2px; bottom: 2px; width: 16px; height: 16px; cursor: nwse-resize; touch-action: none; opacity: .35;
    background: linear-gradient(135deg, transparent 50%, var(--text-sub) 50%, var(--text-sub) 58%, transparent 58%, transparent 70%, var(--text-sub) 70%, var(--text-sub) 78%, transparent 78%); border-bottom-right-radius: 12px; }
  .dash-item:hover .dash-resize { opacity: .8; }
  .dash.dash-mobil .dash-resize, .dash.dash-mobil .dash-grip { display: none; }
  .card.folded > .fold-head .dash-tools { display: inline-flex !important; }
  .card.folded > .dash-resize { display: none !important; }
  body.verw-open .mc-cursor { z-index: 60; }
  .verw-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
  .verw-head h2 { margin: 0 auto 0 0 !important; }
  .verw-head input, .verw-head select { width: auto; margin: 0; min-width: 0; }
  .user-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px 12px; padding: 12px 0; border-bottom: 1px solid var(--border-row); align-items: center; }
  .user-row:last-child { border-bottom: 0; }
  .user-name { font-weight: 600; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .u-badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border-color); color: var(--text-sub); font-weight: 500; }
  .u-badge.admin { color: #f2c94c; border-color: rgba(242,201,76,.45); }
  .user-meta { font-size: 12px; color: var(--text-sub); grid-column: 1 / -1; }
  .user-form { border: 1px solid var(--border-color); border-radius: 12px; padding: 14px; margin-bottom: 14px; background: var(--bg-input); }
  .user-form .uf-row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
  .user-form .uf-row input[type=text], .user-form .uf-row input[type=password] { flex: 1; min-width: 160px; margin: 0; }
  .user-form label.chk { display: flex; align-items: center; gap: 8px; font-size: 13px; margin: 6px 0; cursor: pointer; }
  .user-form label.chk input { width: auto; margin: 0; }
  .uf-accs { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0 4px 24px; }
  .uf-accs label { display: flex; align-items: center; gap: 5px; font-size: 12.5px; border: 1px solid var(--border-color); border-radius: 8px; padding: 4px 9px; cursor: pointer; }
  .uf-accs label input { width: auto; margin: 0; }
  .prot-row { display: grid; grid-template-columns: 120px 110px minmax(0, 1fr); gap: 4px 12px; padding: 8px 0; border-bottom: 1px solid var(--border-row); font-size: 13px; }
  .prot-row .pt { color: var(--text-sub); font-variant-numeric: tabular-nums; }
  .prot-row .pu { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .prot-row .pa b { font-weight: 600; }
  .prot-row.fail .pa b { color: #ff5c6c; }
  .prot-row .pm { grid-column: 3; font-size: 11.5px; color: var(--text-sub); }
  @media (max-width: 640px) { .prot-row { grid-template-columns: 1fr; } .prot-row .pm { grid-column: 1; } }
  .me-box { font-size: 12.5px; display: flex; align-items: center; gap: 5px; }
  .me-badge { font-size: 10.5px; padding: 1px 7px; border-radius: 999px; color: #f2c94c; border: 1px solid rgba(242,201,76,.45); }

  /* Frei verschiebbare Karten */
  .dash-col { display: flex; flex-wrap: wrap; gap: 18px; align-content: flex-start; align-items: flex-start; min-height: 60px; }
  .dash-col > .card, .dash-col > .dash-ph { flex: 1 1 100%; min-width: 0; margin-bottom: 0; }
  .dash-col > div:not(.card):not(.dash-ph) { flex: 1 1 100%; min-width: 0; }
  @media (min-width: 900px) {
    .dash-col > .card.dash-half, .dash-col > .dash-ph.dash-half { flex: 1 1 calc(50% - 9px); }
  }
  .dash-ph { border: 2px dashed var(--accent); border-radius: 16px; opacity: .6; background: rgba(79,140,255,.06); }
  .card.dash-drag { position: fixed; z-index: 1000; pointer-events: none; opacity: .92; box-shadow: 0 18px 50px rgba(0,0,0,.45); max-height: 70vh; overflow: hidden; }
  body.dash-dragging { user-select: none; cursor: grabbing; }
  .dash-tools { margin-left: auto; display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; }
  .accounts-header .dash-tools, .chat-header-row .dash-tools, .pet-head .dash-tools { margin-left: 4px; }
  h2.fold-head .dash-tools { margin-left: auto; }
  .dash-grip, .dash-size { color: var(--text-sub); opacity: .55; font-size: 15px; line-height: 1; padding: 3px 5px; border-radius: 6px; background: transparent; border: 0; margin: 0; box-shadow: none; width: auto; cursor: grab; touch-action: none; user-select: none; }
  .dash-size { font-size: 13px; cursor: pointer; }
  .dash-grip:hover, .dash-size:hover { opacity: 1; background: var(--bg-input); }
  @media (max-width: 899px) { .dash-size { display: none; } }
  /* linke (schmale) Spalte: immer volle Breite */
  .layout > .dash-col:first-child .dash-size { display: none; }
  .layout > .dash-col:first-child > .card.dash-half, .layout > .dash-col:first-child > .dash-ph.dash-half { flex-basis: 100%; }
  .accounts-header .dash-tools { margin-left: 0; }
  .card.folded > .fold-head .dash-tools { display: inline-flex !important; }

  /* Karten einklappen */
  .fold-head h2, h2.fold-head { cursor: pointer; user-select: none; }
  h2.fold-head { width: 100%; }
  .fold-chev { display: inline-block; margin-left: 4px; font-size: 11px; color: var(--text-sub); transition: transform .15s; }
  .card.folded .fold-chev { transform: rotate(-90deg); }
  .card.folded > :not(.fold-head) { display: none !important; }
  .card.folded > .fold-head { margin-bottom: 0 !important; }
  .card.folded > h2.fold-head { margin-bottom: 0 !important; }
  .card.folded { padding-bottom: 16px; }
  .card.folded .cat-svg-wrap, .card.folded #catBubble { display: none !important; }
  .account-row:last-child { border-bottom: none; }
  .account-name-line { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 9px; }
  .account-name-line strong { font-size: 14.5px; font-weight: 600; }
  .account-controls-line { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px; }
  .account-buttons { display: flex; flex-wrap: wrap; gap: 4px; }
  .uptime-row { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
  .uptime-bar { flex: 1; height: 4px; background: var(--border-row); border-radius: 4px; overflow: hidden; }
  .uptime-fill { height: 100%; background: var(--accent); border-radius: 4px; transition: width 0.4s ease; }
  .autochat-area { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border-row); }
  .autochat-list { margin-bottom: 8px; }
  .autochat-item { display: flex; align-items: center; gap: 6px; font-size: 12px; padding: 4px 0; border-bottom: 1px solid var(--border-row); }
  .autochat-item:last-child { border-bottom: none; }
  .autochat-item .tag {
    background: color-mix(in srgb, var(--accent) 15%, transparent); color: var(--accent-strong);
    border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent); border-radius: 999px; padding: 1px 7px;
    font-family: 'JetBrains Mono', monospace; font-size: 11px; white-space: nowrap;
  }
  .autochat-item .delay-tag { background: var(--status-off-bg); color: var(--text-sub); border-radius: 999px; padding: 1px 7px; font-size: 11px; white-space: nowrap; flex-shrink: 0; }
  .autochat-item .text { flex: 1; color: var(--text-main); font-family: 'JetBrains Mono', monospace; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .autochat-add-row { display: flex; gap: 6px; align-items: flex-end; flex-wrap: wrap; margin-top: 6px; }
  .autochat-add-row input { margin-bottom: 0; font-size: 12px; padding: 6px 8px; }
  .autochat-text-input { flex: 1; min-width: 120px; }
  .autochat-delay-input { width: 72px; flex-shrink: 0; }
  .uptime-text { font-size: 11px; color: var(--text-sub); white-space: nowrap; flex-shrink: 0; }
  .status { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 500; padding: 4px 10px 4px 8px; border-radius: 999px; }
  .status::before { content: ''; width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
  .status.online { background: var(--status-online-bg); color: var(--status-online-text); }
  .status.online::before { background: var(--status-online-dot); }
  .status.gestoppt { background: var(--status-off-bg); color: var(--status-off-text); }
  .status.gestoppt::before { background: var(--status-off-dot); }
  .status.other { background: var(--status-other-bg); color: var(--status-other-text); }
  .status.queue { background: rgba(138, 99, 255, 0.14); color: #a97fff; }
  .status.queue::before { background: #8a63ff; }
  .status.other::before { background: var(--status-other-dot); animation: pulse-dot 1.4s ease-in-out infinite; }
  .primary-badge {
    font-size: 10.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em;
    background: color-mix(in srgb, var(--accent) 16%, transparent); color: var(--accent-strong);
    border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent); padding: 2px 8px; border-radius: 999px;
  }
  .chat-header-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }
  .chat-tools { display: flex; align-items: center; gap: 6px; }
  .chat-tools input { width: 180px; margin-bottom: 0; font-size: 12.5px; padding: 7px 10px; }
  #chatlog {
    height: 340px; overflow-y: auto; background: var(--chatlog-bg); border: 1px solid var(--card-border);
    border-radius: 12px; padding: 14px; font-family: 'JetBrains Mono', ui-monospace, monospace;
    font-size: 12.5px; line-height: 1.6; white-space: pre-wrap; word-break: break-word;
  }
  #chatlog::-webkit-scrollbar { width: 8px; }
  #chatlog::-webkit-scrollbar-track { background: transparent; }
  #chatlog::-webkit-scrollbar-thumb { background: var(--border-color); border-radius: 8px; }
  .chat-line { margin-bottom: 5px; }
  .chat-user { color: var(--chat-time-color); opacity: 0.85; }
  .chat-off { color: var(--text-sub); font-style: italic; padding: 10px; }

  /* Serverchat in Originalfarben. Die Minecraft-Palette ist für dunklen
     Hintergrund gemacht (Schwarz und Weiß kommen beide vor), deshalb bekommt
     der Chatbereich in diesem Modus einen festen dunklen Grund - wie im Spiel. */
  #chatlog.mc-colors {
    background: #0e0f13;
    border-color: rgba(255, 255, 255, .09);
    color: #d9dbe3;
  }
  #chatlog.mc-colors .chat-user { color: #6f7484; }
  #chatlog.mc-colors .chat-off { color: #6f7484; }
  .mc-0 { color: #000000; } .mc-1 { color: #0000aa; } .mc-2 { color: #00aa00; } .mc-3 { color: #00aaaa; }
  .mc-4 { color: #aa0000; } .mc-5 { color: #aa00aa; } .mc-6 { color: #ffaa00; } .mc-7 { color: #aaaaaa; }
  .mc-8 { color: #555555; } .mc-9 { color: #5555ff; } .mc-a { color: #55ff55; } .mc-b { color: #55ffff; }
  .mc-c { color: #ff5555; } .mc-d { color: #ff55ff; } .mc-e { color: #ffff55; } .mc-f { color: #ffffff; }
  .mc-bold { font-weight: 700; }
  .mc-italic { font-style: italic; }
  .mc-underline { text-decoration: underline; }
  .mc-strike { text-decoration: line-through; }
  .mc-underline.mc-strike { text-decoration: underline line-through; }
  /* "Verschleiert" (§k): im Spiel flackernde Zeichen - hier dezent angedeutet */
  .mc-obf { opacity: .55; filter: blur(0.4px); }
  .send-row { display: flex; gap: 8px; margin-top: 12px; }
  .send-row select { width: 100px; flex-shrink: 0; margin-bottom: 0; font-size: 12px; padding: 10px 6px; }
  .send-row input { margin-bottom: 0; flex: 1; min-width: 0; }
  .send-row button { margin-bottom: 0; flex-shrink: 0; }
  #tabBtn { background: transparent; border-color: var(--border-color); color: var(--text-sub); padding: 8px 14px; font-weight: bold; }
  #tabBtn:hover { background: color-mix(in srgb, var(--accent) 14%, transparent); border-color: color-mix(in srgb, var(--accent) 45%, transparent); color: var(--accent-strong); }
  .tab-suggestions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
  /* Neu- und Hilfe-Fenster */
  .hm-overlay { position: fixed; inset: 0; z-index: 9000; background: rgba(0,0,0,.55); backdrop-filter: blur(3px); display: flex; align-items: center; justify-content: center; padding: 12px; }
  .hm-overlay[hidden] { display: none; }
  .hm-box { width: min(780px, 100%); max-height: 90vh; display: flex; flex-direction: column; background: var(--bg-card); border: 1px solid var(--border-color); border-radius: 16px; box-shadow: 0 20px 60px rgba(0,0,0,.5); overflow: hidden; }
  .hm-kopf { display: flex; align-items: center; gap: 10px; padding: 14px 16px; border-bottom: 1px solid var(--border-row); flex-wrap: wrap; }
  .hm-kopf h3 { margin: 0; font-size: 17px; flex: 1; min-width: 140px; }
  .hm-kopf input { flex: 1 1 200px; margin: 0; }
  .hm-inhalt { overflow-y: auto; padding: 10px 16px 16px; }
  .hm-fuss { display: flex; gap: 8px; justify-content: flex-end; padding: 10px 16px; border-top: 1px solid var(--border-row); flex-wrap: wrap; }
  .hm-inhalt details { border: 1px solid var(--border-row); border-radius: 12px; margin: 8px 0; background: rgba(127,127,127,.04); }
  .hm-inhalt summary { cursor: pointer; padding: 11px 14px; font-weight: 700; list-style: none; display: flex; align-items: center; gap: 8px; }
  .hm-inhalt summary::-webkit-details-marker { display: none; }
  .hm-inhalt summary::after { content: '▸'; margin-left: auto; color: var(--text-sub); transition: transform .15s; }
  .hm-inhalt details[open] summary::after { transform: rotate(90deg); }
  .hm-inhalt summary .hm-datum { font-weight: 500; font-size: 12px; color: var(--text-sub); }
  .hm-text { padding: 0 16px 12px; line-height: 1.55; font-size: 14px; }
  .hm-text p { margin: 8px 0; }
  .hm-text ul { margin: 6px 0; padding-left: 20px; }
  .hm-text li { margin: 4px 0; }
  .hm-text code { font-family: var(--font-mono, monospace); font-size: 12.5px; background: rgba(127,127,127,.16); padding: 1px 6px; border-radius: 6px; word-break: break-all; }
  .hm-bild { margin: 10px 0; }
  .hm-bild img { max-width: 100%; border-radius: 10px; border: 1px solid var(--border-row); cursor: zoom-in; display: block; }
  .hm-bild figcaption { font-size: 12px; color: var(--text-sub); margin-top: 4px; }
  .hm-gross { position: fixed; inset: 0; z-index: 9500; background: rgba(0,0,0,.85); display: flex; align-items: center; justify-content: center; padding: 16px; cursor: zoom-out; }
  .hm-gross img { max-width: 100%; max-height: 100%; border-radius: 10px; }
  .hm-leer { padding: 16px; color: var(--text-sub); }
  .hat-neu { position: relative; }
  .hat-neu::after { content: ''; position: absolute; top: 2px; right: 2px; width: 8px; height: 8px; border-radius: 50%; background: var(--danger); box-shadow: 0 0 6px var(--danger); }
  .tab-chip {
    background: var(--tab-chip-bg); color: var(--tab-chip-text); border: 1px solid var(--tab-chip-border);
    border-radius: 999px; padding: 5px 13px; font-size: 12.5px; font-family: 'JetBrains Mono', ui-monospace, monospace;
    cursor: pointer; transition: background 0.15s ease, transform 0.1s ease;
  }
  .tab-chip:hover, .tab-chip.active { background: var(--accent); color: var(--accent-text); border-color: var(--accent); }
  .msa-box { background: var(--msa-bg); border: 1px solid var(--msa-border); border-left: 3px solid var(--status-other-dot); border-radius: 10px; padding: 14px 16px; margin-bottom: 14px; }
  .msa-box a { color: var(--chat-time-color); font-weight: bold; }
  .msa-code {
    font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 18px; letter-spacing: 0.04em;
    background: var(--chatlog-bg); border: 1px solid var(--card-border); padding: 5px 10px; border-radius: 6px; display: inline-block; margin: 6px 0;
  }

  .cat-card { text-align: center; }
  .cat-stage { position: relative; display: flex; justify-content: center; padding-top: 10px; transition: transform 0.32s cubic-bezier(0.34, 1.56, 0.64, 1); }
  .cat-svg { width: 130px; height: auto; cursor: pointer; user-select: none; animation: cat-breathe 3.2s ease-in-out infinite; transform-origin: 60px 90px; }
  @keyframes cat-breathe { 0%, 100% { transform: scaleY(1); } 50% { transform: scaleY(1.03); } }
  .cat-svg:hover { filter: brightness(1.05); }
  .cat-svg.cat-bounce { animation: cat-bounce 0.5s ease; }
  @keyframes cat-bounce {
    0% { transform: translateY(0) scale(1); } 30% { transform: translateY(-14px) scale(1.04); }
    55% { transform: translateY(0) scale(0.98); } 75% { transform: translateY(-4px) scale(1.01); } 100% { transform: translateY(0) scale(1); }
  }
  .cat-body, .cat-paw, .cat-ear, .cat-tail { fill: #e0a862; }
  .cat-head { fill: #eab876; }
  .cat-ear-inner { fill: #f5c2c2; }
  .cat-nose { fill: #f08a9c; }
  .cat-mouth { fill: none; stroke: #6b4a34; stroke-width: 1.6; stroke-linecap: round; }
  .cat-tear { fill: none; stroke: #6fb1ff; stroke-width: 2; stroke-linecap: round; }
  .cat-svg.sad .cat-mouth-happy { display: none !important; }
  .cat-svg.sad .cat-mouth-sad { display: block !important; }
  .cat-svg.sad .cat-tear { display: block !important; animation: cat-tear-fall 1.2s ease-in infinite; }
  @keyframes cat-tear-fall { 0% { opacity: 0; transform: translateY(0); } 30% { opacity: 1; } 100% { opacity: 0; transform: translateY(6px); } }
  .cat-whisker { stroke: #ffffff; stroke-width: 1.3; opacity: 0.8; }
  .cat-eye-white { fill: #fffaf2; }
  .cat-pupil { fill: #2b2118; transition: transform 0.08s ease; }
  .cat-tail { transform-origin: 18px 96px; animation: cat-tail-wag 2.4s ease-in-out infinite; }
  @keyframes cat-tail-wag { 0%, 100% { transform: rotate(14deg); } 50% { transform: rotate(-6deg); } }
  .cat-bubble {
    position: absolute; top: -6px; left: 50%; transform: translateX(-50%) scale(0.85);
    background: var(--bg-card); border: 1px solid var(--card-border); color: var(--text-main);
    font-size: 12.5px; font-family: var(--font-display); padding: 5px 12px; border-radius: 999px; white-space: nowrap;
    opacity: 0; pointer-events: none; transition: opacity 0.2s ease, transform 0.2s ease; box-shadow: var(--card-shadow);
  }
  .cat-bubble.show { opacity: 1; transform: translateX(-50%) scale(1); }

  .pet-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; text-align: left; }
  .pet-head select { width: auto; margin: 0; font-size: 12.5px; padding: 6px 8px; }
  .ears-round, .ears-long, .ears-floppy, .pet-patches, .pet-muzzle { display: none; }
  .cat-svg[data-animal="dog"] .ears-pointy, .cat-svg[data-animal="bunny"] .ears-pointy,
  .cat-svg[data-animal="panda"] .ears-pointy, .cat-svg[data-animal="bear"] .ears-pointy { display: none; }
  .cat-svg[data-animal="dog"] .ears-floppy, .cat-svg[data-animal="bunny"] .ears-long,
  .cat-svg[data-animal="panda"] .ears-round, .cat-svg[data-animal="bear"] .ears-round,
  .cat-svg[data-animal="panda"] .pet-patches { display: inline; }
  .cat-svg[data-animal="dog"] .pet-muzzle, .cat-svg[data-animal="fox"] .pet-muzzle,
  .cat-svg[data-animal="bear"] .pet-muzzle { display: inline; }
  .cat-svg[data-animal="dog"] .cat-whisker, .cat-svg[data-animal="panda"] .cat-whisker,
  .cat-svg[data-animal="bear"] .cat-whisker { display: none; }
  .cat-svg[data-animal="bunny"] .cat-tail, .cat-svg[data-animal="panda"] .cat-tail,
  .cat-svg[data-animal="bear"] .cat-tail { display: none; }

  .cat-svg[data-animal="dog"] .cat-body, .cat-svg[data-animal="dog"] .cat-paw, .cat-svg[data-animal="dog"] .cat-tail { fill: #b9814f; }
  .cat-svg[data-animal="dog"] .cat-head { fill: #c99260; }
  .cat-svg[data-animal="dog"] .ear-floppy { fill: #7d5233; }
  .cat-svg[data-animal="dog"] .pet-muzzle { fill: #ecd3b4; }
  .cat-svg[data-animal="dog"] .cat-nose { fill: #3a2a22; }

  .cat-svg[data-animal="fox"] .cat-body, .cat-svg[data-animal="fox"] .cat-paw,
  .cat-svg[data-animal="fox"] .cat-ear, .cat-svg[data-animal="fox"] .cat-tail { fill: #e2793a; }
  .cat-svg[data-animal="fox"] .cat-head { fill: #ec8a48; }
  .cat-svg[data-animal="fox"] .cat-ear-inner { fill: #3a2620; }
  .cat-svg[data-animal="fox"] .pet-muzzle { fill: #fbefe2; }
  .cat-svg[data-animal="fox"] .cat-nose { fill: #2b2118; }
  .cat-svg[data-animal="fox"] .cat-paw { fill: #4a3328; }

  .cat-svg[data-animal="bunny"] .cat-body, .cat-svg[data-animal="bunny"] .cat-paw, .cat-svg[data-animal="bunny"] .ear-long { fill: #d9d4df; }
  .cat-svg[data-animal="bunny"] .cat-head { fill: #e8e3ee; }
  .cat-svg[data-animal="bunny"] .ear-long-inner { fill: #f5b8c8; }
  .cat-svg[data-animal="bunny"] .cat-whisker { stroke: #9a93a6; }

  .cat-svg[data-animal="panda"] .cat-body { fill: #f2f2f2; }
  .cat-svg[data-animal="panda"] .cat-head { fill: #fafafa; }
  .cat-svg[data-animal="panda"] .cat-paw, .cat-svg[data-animal="panda"] .ear-round,
  .cat-svg[data-animal="panda"] .pet-patch, .cat-svg[data-animal="panda"] .cat-nose { fill: #2a2a30; }
  .cat-svg[data-animal="panda"] .ear-round-inner { fill: #2a2a30; }
  .cat-svg[data-animal="panda"] .cat-mouth { stroke: #2a2a30; }

  .cat-svg[data-animal="bear"] .cat-body, .cat-svg[data-animal="bear"] .cat-paw, .cat-svg[data-animal="bear"] .ear-round { fill: #8b5a3c; }
  .cat-svg[data-animal="bear"] .cat-head { fill: #9b6846; }
  .cat-svg[data-animal="bear"] .ear-round-inner { fill: #c9a07a; }
  .cat-svg[data-animal="bear"] .pet-muzzle { fill: #d2ae86; }
  .cat-svg[data-animal="bear"] .cat-nose { fill: #3a2418; }

  .rc-ear-round, .rc-ear-long, .rc-ear-flop { display: none; }
  .roam-cat[data-animal="dog"] .rc-ear, .roam-cat[data-animal="bunny"] .rc-ear,
  .roam-cat[data-animal="panda"] .rc-ear, .roam-cat[data-animal="bear"] .rc-ear { display: none; }
  .roam-cat[data-animal="dog"] .rc-ear-flop, .roam-cat[data-animal="bunny"] .rc-ear-long,
  .roam-cat[data-animal="panda"] .rc-ear-round, .roam-cat[data-animal="bear"] .rc-ear-round { display: inline; }
  .roam-cat[data-animal="dog"] .rc-body, .roam-cat[data-animal="dog"] .rc-head { fill: #b9814f; }
  .roam-cat[data-animal="dog"] .rc-tail { stroke: #b9814f; }
  .roam-cat[data-animal="dog"] .rc-ear-flop, .roam-cat[data-animal="dog"] .rc-leg { fill: #7d5233; }
  .roam-cat[data-animal="fox"] .rc-body, .roam-cat[data-animal="fox"] .rc-head, .roam-cat[data-animal="fox"] .rc-ear { fill: #e2793a; }
  .roam-cat[data-animal="fox"] .rc-tail { stroke: #e2793a; stroke-width: 6; }
  .roam-cat[data-animal="fox"] .rc-leg { fill: #4a3328; }
  .roam-cat[data-animal="bunny"] .rc-body, .roam-cat[data-animal="bunny"] .rc-head, .roam-cat[data-animal="bunny"] .rc-ear-long { fill: #d9d4df; }
  .roam-cat[data-animal="bunny"] .rc-leg { fill: #bdb6c6; }
  .roam-cat[data-animal="bunny"] .rc-tail { display: none; }
  .roam-cat[data-animal="panda"] .rc-body, .roam-cat[data-animal="panda"] .rc-head { fill: #f2f2f2; }
  .roam-cat[data-animal="panda"] .rc-leg, .roam-cat[data-animal="panda"] .rc-ear-round { fill: #2a2a30; }
  .roam-cat[data-animal="panda"] .rc-tail { display: none; }
  .roam-cat[data-animal="bear"] .rc-body, .roam-cat[data-animal="bear"] .rc-head, .roam-cat[data-animal="bear"] .rc-ear-round { fill: #8b5a3c; }
  .roam-cat[data-animal="bear"] .rc-leg { fill: #6e4630; }
  .roam-cat[data-animal="bear"] .rc-tail { display: none; }

  .roam-strip { position: relative; width: 100%; height: 44px; margin-top: 10px; overflow: hidden; pointer-events: none; }
  .roam-cat { position: absolute; bottom: 0; left: 0; width: 60px; height: 34px; will-change: transform; }
  .roam-cat svg { width: 100%; height: 100%; display: block; }
  .rc-body, .rc-head, .rc-ear { fill: #e0a862; }
  .rc-eye { fill: #2b2118; }
  .rc-leg { fill: #c9925a; transform-origin: top center; animation: rc-walk 0.5s ease-in-out infinite; }
  .rc-leg1 { animation-delay: 0s; } .rc-leg2 { animation-delay: 0.25s; } .rc-leg3 { animation-delay: 0.12s; } .rc-leg4 { animation-delay: 0.37s; }
  @keyframes rc-walk { 0%, 100% { transform: rotate(-14deg); } 50% { transform: rotate(14deg); } }
  .rc-tail { fill: none; stroke: #e0a862; stroke-width: 4; stroke-linecap: round; transform-origin: 12px 20px; animation: rc-tailwag 0.9s ease-in-out infinite; }
  @keyframes rc-tailwag { 0%, 100% { transform: rotate(0deg); } 50% { transform: rotate(-12deg); } }

  .details-box {
    background: var(--chatlog-bg); border: 1px solid var(--card-border);
    border-radius: 12px; padding: 10px 12px; margin-bottom: 12px;
  }
  .details-msg { text-align: center; padding: 6px 0; }
  .details-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 14px; }
  .detail { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; min-width: 0; }
  .detail-label { color: var(--text-sub); font-size: 12px; flex-shrink: 0; }
  .detail-value {
    font-size: 13px; font-weight: 600; text-align: right;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .detail-value.low { color: var(--danger); }
  .details-inv { margin-top: 10px; border-top: 1px solid var(--border-row); padding-top: 8px; }
  .inv-items { display: flex; flex-wrap: wrap; gap: 4px; max-height: 104px; overflow-y: auto; }
  /* Inventar wie im Spiel */
  .mc-inv { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 9fr); gap: 10px; align-items: start; max-width: 500px; }
  .mc-side { display: grid; gap: 3px; }
  .mc-side .mc-gap { height: 6px; }
  .mc-grid { display: grid; grid-template-columns: repeat(9, minmax(0, 1fr)); gap: 3px; }
  .mc-hotbar { margin-top: 8px; }
  .mc-cap { font-size: 10.5px; color: var(--text-sub); text-transform: uppercase; letter-spacing: .05em; margin: 0 0 4px; }
  .mc-slot { position: relative; aspect-ratio: 1; background: var(--bg-input); border: 1px solid var(--border-color); border-radius: 6px; display: flex; align-items: center; justify-content: center; min-width: 0; }
  .mc-slot svg { width: 72%; height: 72%; display: block; }
  .mc-slot.mc-empty-armor::after { content: attr(data-ph); font-size: 9px; color: var(--text-sub); opacity: .5; }
  .mc-slot.mc-sel { border: 2px solid var(--accent); box-shadow: 0 0 0 2px rgba(79,140,255,.18); }
  .mc-slot .mc-n { position: absolute; right: 3px; bottom: 1px; font-size: 11px; font-weight: 700; color: #fff; text-shadow: 1px 1px 0 #000, -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000; line-height: 1.1; pointer-events: none; }
  .mc-slot .mc-dur { position: absolute; left: 12%; right: 12%; bottom: 3px; height: 3px; background: #111; border-radius: 2px; overflow: hidden; }
  .mc-slot .mc-dur > i { display: block; height: 100%; }
  .mc-slot.mc-ench svg { filter: drop-shadow(0 0 3px rgba(190, 120, 255, .9)); animation: mcGlow 2.4s ease-in-out infinite; }
  /* Verzauberte Items: lila Kachel mit langsam wanderndem Schimmer (überall gleich, auch am Handy) */
  .mc-slot.mc-ench, .mc-cursor.mc-ench {
    background: linear-gradient(135deg, rgba(150, 95, 235, .46) 0%, rgba(72, 40, 135, .30) 40%, rgba(138, 88, 225, .42) 66%, rgba(52, 28, 98, .28) 100%), var(--bg-input);
    border-color: rgba(160, 110, 255, .35); overflow: hidden;
  }
  .mc-cursor.mc-ench { border: 1px solid rgba(160, 110, 255, .45); border-radius: 6px; }
  .mc-slot.mc-ench::before, .mc-cursor.mc-ench::before {
    content: ''; position: absolute; inset: 0; border-radius: inherit; pointer-events: none;
    background: linear-gradient(115deg, transparent 32%, rgba(205, 160, 255, .30) 46%, rgba(170, 110, 255, .10) 52%, transparent 62%);
    background-size: 260% 260%; animation: mcGlint 4.5s linear infinite;
  }
  .mc-slot.mc-ench .mc-ico img.mc-tex, .mc-cursor.mc-ench .mc-ico img.mc-tex { filter: drop-shadow(0 0 2px rgba(180, 120, 255, .45)); }
  @keyframes mcGlint { from { background-position: 130% 0; } to { background-position: -130% 0; } }
  .mc-tip .mc-verz, .mc-wahl .mc-verz { margin-top: 3px; color: #aaaaaa; line-height: 1.35; }
  .mc-lore-farbig { color: #aa00aa; }
  .mc-tip .mc-tip-name .mc-bold, .mc-wahl .mc-bold { font-weight: 800; }
  .mc-wahl .mc-verz .mc-fluch { color: #ff5555; }
  .mc-slot.mc-gewaehlt { border: 2px solid var(--accent); box-shadow: 0 0 0 2px rgba(79,140,255,.22); }
  .mc-wahl { margin-top: 12px; }
  .mc-wahl-box { background: var(--bg-input); border: 1px solid var(--border-color); border-radius: 12px; padding: 12px 14px; font-size: 14px; }
  .mc-wahl-box .mc-wahl-name { font-size: 16px; font-weight: 700; }
  .mc-wahl-box .mc-lore { margin-top: 6px; }
  .mc-wahl-knoepfe { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  .mc-wahl-knoepfe button { flex: 1 1 auto; min-width: 0; }
  .mc-wahl .mc-hint { margin-top: 6px; }
  .mc-wahl .mc-tip-inh { margin-top: 10px; }
  .mc-inh-titel { font-weight: 700; margin-bottom: 6px; }
  .mc-wahl .mc-lore { font-size: inherit; line-height: 1.35; }
  .mc-inh-gross { display: grid; grid-template-columns: repeat(9, minmax(0, 1fr)); gap: 4px; }
  .mc-inh-gross .mc-slot.mc-inh-slot { width: auto; min-width: 0; height: auto; aspect-ratio: 1; padding: 0; }
  .mc-inh-gross .mc-slot.mc-inh-slot.mc-gewaehlt { border-width: 2px; }
  .mc-inh-summe { margin-top: 6px; }
  .mc-inh-info:not(:empty) { margin-top: 8px; padding: 8px 10px; border-radius: 10px; background: var(--bg-card, rgba(0,0,0,.2)); border: 1px solid var(--border-color); font-size: 13px; }
  .mc-tip .mc-verz .mc-fluch { color: #ff5555; }
  @keyframes mcGlow { 50% { filter: drop-shadow(0 0 1px rgba(190,120,255,.4)); } }
  .mc-slot:hover { border-color: var(--accent); }
  .mc-tip { position: fixed; z-index: 50; pointer-events: none; background: #1a0f24; border: 2px solid #3b1d6b; color: #fff; border-radius: 6px; padding: 5px 8px; font-size: 12px; white-space: nowrap; display: none; }
  .mc-tip .sub { color: #aaa; font-size: 11px; }
  .mc-sum { font-size: 11.5px; color: var(--text-sub); margin-top: 8px; }
  #invItems { max-width: 470px; }
  .mc-top { display: grid; grid-template-columns: repeat(9, minmax(0, 1fr)); grid-auto-rows: auto; gap: 3px; align-items: start; }
  .mc-craftcap { font-size: 10.5px; color: var(--text-sub); text-transform: uppercase; letter-spacing: .05em; align-self: end; }
  .mc-arrow { display: flex; align-items: center; justify-content: center; color: var(--text-sub); font-size: 18px; align-self: center; }
  .mc-slot.mc-result { border-color: rgba(60,207,122,.55); }
  .mc-slot[data-slot] { cursor: pointer; touch-action: none; user-select: none; }
  .mc-winbar { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .mc-wintitle { font-weight: 600; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mc-tools { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 10px; }
  .mc-drop { flex: 1; min-width: 160px; border: 2px dashed rgba(255,92,108,.45); color: #ff8a96; border-radius: 10px; padding: 8px 10px; font-size: 12.5px; text-align: center; cursor: pointer; user-select: none; }
  .mc-drop:hover { background: rgba(255,92,108,.08); }
  .mc-hint { font-size: 11.5px; color: var(--text-sub); margin-top: 8px; }
  .mc-cursor { position: fixed; z-index: 60; width: 34px; height: 34px; pointer-events: none; display: none; filter: drop-shadow(0 3px 6px rgba(0,0,0,.5)); }
  .mc-cursor svg { width: 100%; height: 100%; }
  .mc-ico { display: block; width: 72%; height: 72%; position: relative; }
  .mc-ico svg { width: 100%; height: 100%; display: block; }
  .mc-ico img.mc-tex + svg { display: none; }
  img.mc-kopf { object-fit: contain; }
  .chat-hov { border-bottom: 1px dotted rgba(255,255,255,.35); cursor: help; }
  .chat-hov.chat-klick { cursor: pointer; border-bottom-style: dashed; }
  .chat-hov:hover { background: rgba(255,255,255,.07); border-radius: 3px; }
  .chat-hinweis { color: #ff8a8a; font-size: 12px; padding: 2px 0; }
  .chat-tip { position: fixed; z-index: 60; display: none; pointer-events: none; max-width: min(360px, calc(100vw - 16px));
    background: #1a0f24; border: 2px solid #3b1d6b; border-radius: 6px; padding: 6px 9px; color: #fff;
    font-family: var(--font-mono, ui-monospace, monospace); font-size: 12.5px; line-height: 1.45; box-shadow: 0 8px 24px rgba(0,0,0,.45); }
  .chat-tip.fest { pointer-events: auto; }
  .chat-tip-text { white-space: pre-wrap; word-break: break-word; }
  .chat-tip .sub { color: #aaa; font-size: 11px; }
  .chat-tip-akt { margin-top: 6px; padding-top: 6px; border-top: 1px solid rgba(255,255,255,.12); word-break: break-all; }
  .chat-tip-akt code { color: #ffe08a; font-size: 11.5px; }
  .chat-tip-akt .small, .chat-tip-akt a.small { margin-top: 6px; display: inline-block; text-decoration: none; }
  .mc-tip-inh { margin-top: 6px; }
  .mc-mini-grid { display: grid; grid-template-columns: repeat(9, 22px); gap: 2px; }
  .mc-mini-grid .mc-slot.mc-mini { width: 22px; height: 22px; min-width: 0; padding: 0; border-width: 1px; }
  .mc-mini-grid .mc-slot.mc-mini .mc-n { font-size: 9px; right: 1px; bottom: 0; }
  .mc-mini-grid .mc-slot.mc-mini .mc-dur { display: none; }
  .mc-tip-karte { margin-top: 6px; }
  .mc-tip-karte canvas { width: 192px; height: 192px; image-rendering: pixelated; display: block; border: 2px solid #3b1d6b; border-radius: 4px; background: #d8c8a0; }
  .mc-tip.mc-tip-fest { pointer-events: auto; }
  img.mc-tex { width: 100%; height: 100%; display: block; object-fit: cover; object-position: top; image-rendering: pixelated; pointer-events: none; }
  .mc-cursor .mc-ico { width: 100%; height: 100%; }
  .mc-cursor .mc-n { position: absolute; right: -2px; bottom: -3px; font-size: 12px; font-weight: 700; color: #fff; text-shadow: 1px 1px 0 #000, -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000; }
  .mc-lore { margin-top: 4px; color: #b9a6ff; font-size: 11.5px; white-space: normal; max-width: 320px; }
  .mc-tip { white-space: normal; max-width: 340px; }
  @media (max-width: 480px) { .mc-slot .mc-n { font-size: 9.5px; } .mc-grid, .mc-side { gap: 2px; } }
  .inv-item {
    font-size: 11px; padding: 2px 7px; border-radius: 6px;
    background: var(--tab-chip-bg); color: var(--tab-chip-text);
    border: 1px solid var(--tab-chip-border); white-space: nowrap;
  }
  .inv-empty { font-size: 12px; color: var(--text-sub); }
  .sched-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 6px; }
  .sched-row input[type="time"] {
    padding: 4px 6px; font-size: 12px; border-radius: 6px;
    border: 1px solid var(--border-color); background: var(--bg-input); color: var(--input-text);
  }
  .flap-badge {
    font-size: 11px; padding: 2px 7px; border-radius: 6px; margin-left: 6px;
    background: rgba(255, 159, 64, .16); color: #ff9f40; border: 1px solid rgba(255, 159, 64, .4);
  }
  .sched-badge {
    font-size: 11px; padding: 2px 7px; border-radius: 6px;
    background: var(--tab-chip-bg); color: var(--tab-chip-text); border: 1px solid var(--tab-chip-border);
  }
  .chat-line.alert { background: rgba(255, 159, 64, .12); border-left: 3px solid #ff9f40; padding-left: 6px; }
  .control-account-select { width: 100%; margin-bottom: 12px; }
  .control-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; max-width: 220px; margin: 0 auto 14px auto; }
  .ctrl-btn { padding: 14px 0; font-size: 15px; font-weight: 700; user-select: none; -webkit-user-select: none; touch-action: none; }
  .ctrl-btn:active, .ctrl-btn.active { background: var(--accent-strong); }
  .control-row { display: flex; flex-wrap: wrap; gap: 6px; justify-content: center; margin-bottom: 14px; }
  .hotbar-row { display: grid; grid-template-columns: repeat(9, 1fr); gap: 4px; }
  .hotbar-btn { padding: 8px 0; font-size: 12px; text-align: center; }

  .cat-control-row { display: block; }
  .cat-control-row > .card { margin-bottom: 16px; }
  .split-row { display: block; }
  .split-row > .card { margin-bottom: 16px; }

  @media (min-width: 900px) {
    .layout { grid-template-columns: 380px 1fr; }
    .cat-control-row { display: flex; gap: 16px; align-items: flex-start; }
    .cat-control-row > .card { flex: 1; min-width: 0; }
    .split-row { display: flex; gap: 16px; align-items: flex-start; }
    .split-row > .card { flex: 1; min-width: 0; }
  }
  @media (max-width: 800px) {
    body { padding: 14px; }
    .layout { grid-template-columns: 1fr; }
    #chatlog { height: 300px; }
  }
  @media (max-width: 480px) {
    .send-row { flex-wrap: wrap; }
    .send-row input { flex: 1 1 100%; order: -1; margin-bottom: 6px; }
  }
</style>
</head>

<body>

<div class="top-bar">
  <div>
    <h1>AFK Manager</h1>
    <div class="sub">Zielserver: clashsmp.de</div>
    <div class="status-strip" id="statusStrip">
      <span id="statusStripText"><span class="ss-seg"><span class="dot"></span>– / – online</span></span>
    </div>
  </div>
  <div class="picker-group">
    <div class="theme-picker">
      <label for="themeSelect">Farbschema:</label>
      <select id="themeSelect">
        <option value="dark">Blau (Standard)</option>
        <option value="purple">Lila</option>
        <option value="green">Grün</option>
        <option value="red">Rot</option>
        <option value="orange">Orange</option>
        <option value="cyan">Cyan</option>
        <option value="pink">Pink</option>
        <option value="mono">Mono</option>
        <option value="light">Hell</option>
      </select>
    </div>
    <div class="theme-picker">
      <label for="fontSelect">Schriftart:</label>
      <select id="fontSelect">
        <option value="default">Space Grotesk (Standard)</option>
        <option value="orbitron">Orbitron</option>
        <option value="rajdhani">Rajdhani</option>
        <option value="bebas">Bebas Neue</option>
        <option value="chakra">Chakra Petch</option>
        <option value="audiowide">Audiowide</option>
        <option value="press-start">Press Start 2P (Retro)</option>
      </select>
    </div>
  </div>
</div>

<div id="msaContainer"></div>
<!--TAB_NAV-->
<!--ADMIN_TAB-->

<div class="layout">
  <div>
    <div class="card full-only verw-card">
      <h2>Account hinzufügen</h2>
      <input id="newUsername" placeholder="Minecraft-Benutzername" />
      <select id="newAccountEdition" title="Java oder Bedrock">
        <option value="java">Java-Account</option>
        <option value="bedrock">Bedrock-Account (über Geyser)</option>
      </select>
      <select id="newAccountServer"></select>
      <button id="addAccountBtn">Hinzufügen</button>
      <div class="sub" style="margin-top:8px;">
        Nach dem Start erscheint hier oben ein Microsoft-Login-Code, den du bestätigen musst.
      </div>
    </div>

    <div class="card">
      <div class="accounts-header">
        <h2 style="margin:0;">Accounts</h2>
        <div class="account-buttons">
          <button class="small ghost" onclick="neueReihe()" title="Eigene Reihe anlegen (z.B. für die Accounts eines Freundes)">＋ Reihe</button>
          <button class="small" onclick="startAllAccounts()">Alle starten</button>
          <button class="small stop" onclick="stopAllAccounts()">Alle stoppen</button>
          <span id="alleInfo" class="sub alle-info"></span>
        </div>
      </div>
      <div id="accountList"></div>
    </div>

  </div>

  <div>
    <div class="card">
      <div class="chat-header-row">
        <h2 style="margin:0;">Chat <span id="chatPrimaryInfo" class="sub"></span></h2>
        <div class="chat-tools">
          <select id="chatServerSelect" style="width:auto; margin-bottom:0; font-size:12.5px; padding:7px 10px;"></select>
          <input id="chatSearch" placeholder="Suche im Verlauf..." />
          <button class="icon-btn ghost" id="colorBtn" title="Serverfarben an/aus">🎨</button>
          <button class="icon-btn ghost" id="exportChatBtn" title="Verlauf exportieren">⬇</button>
        </div>
      </div>
      <div id="chatlog"></div>
      <div class="send-row">
        <select id="chatAccountSelect"></select>
        <input id="chatInput" placeholder="Nachricht oder /befehl" />
        <button id="tabBtn" title="Vervollständigen (wie Tab)">⇥</button>
        <button id="verlaufBtn" title="Zuletzt geschrieben (auch Pfeil hoch/runter im Feld)">🕘</button>
        <button id="sendChatBtn">Senden</button>
      </div>
      <div id="tabSuggestions" class="tab-suggestions"></div>
    </div>



    <div class="cat-control-row">
      <div class="card">
        <h2>Steuerung</h2>
        <div style="display:flex; align-items:center; gap:12px; margin-bottom:12px;">
          <img id="ctrlAvatar" width="48" height="48" alt=""
            style="border-radius:8px; background:var(--bg-input); border:1px solid var(--border-color); flex-shrink:0; object-fit:cover;">
          <select id="controlAccountSelect" class="control-account-select" style="margin-bottom:0;"></select>
        </div>

        <div class="details-box" id="detailsBox">
          <div class="details-msg sub" id="detailsMsg">Kein Account ausgewählt.</div>
          <div class="details-grid" id="detailsGrid" style="display:none">
            <div class="detail"><span class="detail-label">Leben</span><span class="detail-value" id="dHealth">–</span></div>
            <div class="detail"><span class="detail-label">Hunger</span><span class="detail-value" id="dFood">–</span></div>
            <div class="detail"><span class="detail-label">Position</span><span class="detail-value" id="dPos">–</span></div>
            <div class="detail"><span class="detail-label">Dimension</span><span class="detail-value" id="dDim">–</span></div>
            <div class="detail"><span class="detail-label">Ping</span><span class="detail-value" id="dPing">–</span></div>
            <div class="detail"><span class="detail-label">Spieler</span><span class="detail-value" id="dPlayers">–</span></div>
            <div class="detail"><span class="detail-label">In der Hand</span><span class="detail-value" id="dHeld">–</span></div>
            <div class="detail"><span class="detail-label">Tode</span><span class="detail-value" id="dDeaths">–</span></div>
          </div>
          <div class="details-inv" id="detailsInv" style="display:none">
            <div id="invItems"></div>
            <div id="invWahl" class="mc-wahl" style="display:none"></div>
          </div>
        </div>

        <div class="control-grid">
          <div></div>
          <button class="ctrl-btn" id="ctrlForward" title="Vorwärts">W</button>
          <div></div>
          <button class="ctrl-btn" id="ctrlLeft" title="Links">A</button>
          <button class="ctrl-btn" id="ctrlJump" title="Springen">⤒</button>
          <button class="ctrl-btn" id="ctrlRight" title="Rechts">D</button>
          <div></div>
          <button class="ctrl-btn" id="ctrlBack" title="Rückwärts">S</button>
          <div></div>
        </div>

        <div class="control-row">
          <button class="small" id="ctrlSneak">Schleichen</button>
          <button class="small ghost" id="ctrlDismount">Absteigen</button>
          <button class="small" id="ctrlLeftclick">Linksklick</button>
          <button class="small" id="ctrlRightclick">Rechtsklick</button>
          <button class="small ghost" id="ctrlDrop">Drop</button>
          <button class="small ghost" id="ctrlDropAll">Drop Stack</button>
        </div>

        <div class="hotbar-row" id="hotbarRow"></div>
        <div class="sub" id="controlMsg" style="min-height:16px; margin-top:8px;"></div>
      </div>

      <div class="card cat-card" data-fold="pet">
        <div class="pet-head">
          <h2 style="margin:0;"><span id="petTitle">Katzenpause</span></h2>
          <select id="petSelect" title="Tier wählen">
            <option value="cat">🐱 Katze</option>
            <option value="dog">🐶 Hund</option>
            <option value="fox">🦊 Fuchs</option>
            <option value="bunny">🐰 Hase</option>
            <option value="panda">🐼 Panda</option>
            <option value="bear">🐻 Bär</option>
          </select>
        </div>
        <div class="cat-stage" id="catStage">
          <div class="cat-bubble" id="catBubble"></div>
          <svg id="catSvg" class="cat-svg" viewBox="0 0 120 110" xmlns="http://www.w3.org/2000/svg">
            <ellipse class="cat-tail" cx="18" cy="86" rx="8" ry="26" transform="rotate(20 18 86)"/>
            <g class="cat-body-group">
              <ellipse class="cat-body" cx="60" cy="82" rx="34" ry="22"/>
              <ellipse class="cat-paw" cx="42" cy="100" rx="7" ry="6"/>
              <ellipse class="cat-paw" cx="78" cy="100" rx="7" ry="6"/>
              <g class="cat-head-group">
                <g class="ears-pointy">
                  <polygon class="cat-ear" points="34,38 44,10 54,40"/>
                  <polygon class="cat-ear-inner" points="38,34 43,18 49,35"/>
                  <polygon class="cat-ear" points="86,38 76,10 66,40"/>
                  <polygon class="cat-ear-inner" points="82,34 77,18 71,35"/>
                </g>
                <g class="ears-round">
                  <circle class="ear-round" cx="37" cy="24" r="11"/>
                  <circle class="ear-round-inner" cx="37" cy="24" r="5.5"/>
                  <circle class="ear-round" cx="83" cy="24" r="11"/>
                  <circle class="ear-round-inner" cx="83" cy="24" r="5.5"/>
                </g>
                <g class="ears-long">
                  <ellipse class="ear-long" cx="47" cy="17" rx="8" ry="17" transform="rotate(-8 47 17)"/>
                  <ellipse class="ear-long-inner" cx="47" cy="18" rx="3.6" ry="12" transform="rotate(-8 47 18)"/>
                  <ellipse class="ear-long" cx="73" cy="17" rx="8" ry="17" transform="rotate(8 73 17)"/>
                  <ellipse class="ear-long-inner" cx="73" cy="18" rx="3.6" ry="12" transform="rotate(8 73 18)"/>
                </g>
                <circle class="cat-head" cx="60" cy="48" r="30"/>
                <g class="ears-floppy">
                  <ellipse class="ear-floppy" cx="34" cy="44" rx="9" ry="19" transform="rotate(18 34 44)"/>
                  <ellipse class="ear-floppy" cx="86" cy="44" rx="9" ry="19" transform="rotate(-18 86 44)"/>
                </g>
                <g class="pet-patches">
                  <ellipse class="pet-patch" cx="47" cy="47" rx="10" ry="12" transform="rotate(25 47 47)"/>
                  <ellipse class="pet-patch" cx="73" cy="47" rx="10" ry="12" transform="rotate(-25 73 47)"/>
                </g>
                <ellipse class="pet-muzzle" cx="60" cy="62" rx="15" ry="10"/>
                <g class="cat-eye-l">
                  <circle class="cat-eye-white" cx="48" cy="46" r="7"/>
                  <circle class="cat-pupil" cx="48" cy="46" r="3.2"/>
                </g>
                <g class="cat-eye-r">
                  <circle class="cat-eye-white" cx="72" cy="46" r="7"/>
                  <circle class="cat-pupil" cx="72" cy="46" r="3.2"/>
                </g>
                <polygon class="cat-nose" points="60,54 56,60 64,60"/>
                <path class="cat-mouth cat-mouth-happy" d="M60,60 Q54,68 46,62 M60,60 Q66,68 74,62" />
                <path class="cat-mouth cat-mouth-sad" d="M60,62 Q54,58 46,64 M60,62 Q66,58 74,64" style="display:none" />
                <path class="cat-tear" d="M44,50 q-3,5 0,9" style="display:none" />
                <path class="cat-tear cat-tear-r" d="M76,50 q3,5 0,9" style="display:none" />
                <line class="cat-whisker" x1="14" y1="50" x2="36" y2="52"/>
                <line class="cat-whisker" x1="14" y1="58" x2="36" y2="58"/>
                <line class="cat-whisker" x1="84" y1="52" x2="106" y2="50"/>
                <line class="cat-whisker" x1="84" y1="58" x2="106" y2="58"/>
              </g>
            </g>
          </svg>
        </div>
        <div class="sub" style="text-align:center; margin-top:6px;">Klick mich</div>
      </div>
    </div>


    <div class="split-row">
      <div class="card admin-only">
        <h2>Server verwalten</h2>
        <div id="serverList" style="margin-bottom:12px;"></div>
        <div class="autochat-add-row">
          <input id="newServerName" placeholder="Anzeigename" style="flex:1; min-width:100px; margin-bottom:0;">
          <input id="newServerHost" placeholder="Host / IP" style="flex:1; min-width:100px; margin-bottom:0;">
          <input id="newServerPort" type="number" min="1" max="65535" placeholder="Port (optional)" style="width:120px; margin-bottom:0;">
          <button class="small" id="addServerBtn">+</button>
        </div>
        <div class="sub" style="margin-top:8px;">Port leer lassen = Standard (wie im Minecraft-Client ohne Port). Ein Account kann über „Auch auf“ gleichzeitig auf mehreren Servern sein.</div>
      </div>

      <div class="card admin-only">
        <h2>Stichwort-Alarm</h2>
        <div id="alertList" style="margin-bottom:12px;"></div>
        <div class="autochat-add-row">
          <input id="newAlertWord" placeholder="z.B. dein Name" maxlength="60" style="flex:1; min-width:120px; margin-bottom:0;">
          <button class="small" id="addAlertBtn">+</button>
        </div>
        <div class="sub" style="margin-top:8px;" id="alertHint">
          Taucht eines dieser Wörter im Chat auf, wird es hier markiert und nach Discord gemeldet.
        </div>

        <div class="detail-label" style="margin:14px 0 6px;">Ausnahmen – Zeilen mit diesem Text nie melden</div>
        <div id="alertIgnoreList" style="margin-bottom:12px;"></div>
        <div class="autochat-add-row">
          <input id="newAlertIgnore" placeholder="z.B. bestelle benötigte Items mit /order" maxlength="120" style="flex:1; min-width:120px; margin-bottom:0;">
          <button class="small" id="addAlertIgnoreBtn">+</button>
        </div>
        <div class="sub" style="margin-top:8px;">Tipp: Rechtsklick auf eine markierte Chat-Zeile → „Nicht mehr melden“.</div>

        <div class="detail-label" style="margin:16px 0 6px;">Discord</div>
        <button class="small ghost" id="discordCleanupBtn">🧹 Discord aufräumen</button>
        <span class="sub" id="discordCleanupInfo" style="margin-left:6px;"></span>
        <div class="sub" style="margin-top:6px;">Löscht alle Nachrichten in Status, Logs, Stichwort-Alarm und Auth. Der Chat-Kanal bleibt. Geht auch in Discord mit <b>/aufraeumen</b>.</div>
      </div>
    </div>
  </div>
</div>

<div class="roam-strip" id="roamStrip">
  <div class="roam-cat" id="roamCat">
    <svg viewBox="0 0 60 34" xmlns="http://www.w3.org/2000/svg">
      <path class="rc-tail" d="M12,20 Q0,10 6,2"/>
      <ellipse class="rc-body" cx="30" cy="20" rx="18" ry="9"/>
      <rect class="rc-leg rc-leg1" x="16" y="26" width="4" height="8" rx="2"/>
      <rect class="rc-leg rc-leg2" x="24" y="26" width="4" height="8" rx="2"/>
      <rect class="rc-leg rc-leg3" x="34" y="26" width="4" height="8" rx="2"/>
      <rect class="rc-leg rc-leg4" x="42" y="26" width="4" height="8" rx="2"/>
      <circle class="rc-head" cx="50" cy="14" r="8"/>
      <polygon class="rc-ear" points="46,8 48,2 51,8"/>
      <polygon class="rc-ear" points="53,8 55,2 57,9"/>
      <circle class="rc-ear-round" cx="45.5" cy="7.5" r="3"/>
      <circle class="rc-ear-round" cx="54.5" cy="7.5" r="3"/>
      <ellipse class="rc-ear-long" cx="47.5" cy="4" rx="1.8" ry="5"/>
      <ellipse class="rc-ear-long" cx="52.5" cy="4" rx="1.8" ry="5"/>
      <ellipse class="rc-ear-flop" cx="45" cy="13" rx="2.6" ry="5"/>
      <circle class="rc-eye" cx="53" cy="13" r="1.3"/>
    </svg>
  </div>
</div>

<script src="/socket.io/socket.io.js"></script>
<script>
// ---------- Farbschema ----------
const THEME_STORAGE_KEY = 'afk-manager-theme';

function applyTheme(theme) {
  if (theme === 'dark') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', theme);
  }
}

function initTheme() {
  const saved = localStorage.getItem(THEME_STORAGE_KEY) || 'dark';
  applyTheme(saved);
  const select = document.getElementById('themeSelect');
  select.value = saved;
  select.addEventListener('change', () => {
    applyTheme(select.value);
    localStorage.setItem(THEME_STORAGE_KEY, select.value);
  });
}
initTheme();

// ---------- Schriftart ----------
const FONT_STORAGE_KEY = 'afk-manager-font';

function applyFont(font) {
  if (font === 'default') {
    document.documentElement.removeAttribute('data-font');
  } else {
    document.documentElement.setAttribute('data-font', font);
  }
}

function initFont() {
  const saved = localStorage.getItem(FONT_STORAGE_KEY) || 'default';
  applyFont(saved);
  const select = document.getElementById('fontSelect');
  select.value = saved;
  select.addEventListener('change', () => {
    applyFont(select.value);
    localStorage.setItem(FONT_STORAGE_KEY, select.value);
  });
}
initFont();

// ---------- Pausen-Tier (Katze, Hund, Fuchs, ...) ----------
const PETS = {
  cat: { title: 'Katzenpause', sad: '😿', msgs: ['Miau!', 'Streichel mich!', 'Pfoten hoch 🐾', 'Purr~', 'Alles online?', 'Mach Pause!'] },
  dog: { title: 'Hundepause', sad: '🐶', msgs: ['Wuff!', 'Stöckchen? 🦴', 'Gassi gehen?', 'Braver Bot!', 'Alles online?', 'Mach Pause!'] },
  fox: { title: 'Fuchspause', sad: '🦊', msgs: ['Ring-ding-ding!', 'Schlau wie ein Fuchs', 'Hehe~', 'Pfoten hoch 🐾', 'Alles online?', 'Mach Pause!'] },
  bunny: { title: 'Hasenpause', sad: '🐰', msgs: ['Hoppel!', 'Karotte? 🥕', 'Mümmel mümmel', 'Alles online?', 'Mach Pause!'] },
  panda: { title: 'Pandapause', sad: '🐼', msgs: ['Bambus! 🎋', 'Gähn…', 'Kuscheln?', 'Alles online?', 'Mach Pause!'] },
  bear: { title: 'Bärenpause', sad: '🐻', msgs: ['Brumm!', 'Honig? 🍯', 'Bärenstark!', 'Alles online?', 'Mach Pause!'] }
};
let petAnimal = 'cat';

function setPet(animal) {
  if (!PETS[animal]) animal = 'cat';
  petAnimal = animal;
  const svg = document.getElementById('catSvg');
  const roam = document.getElementById('roamCat');
  const title = document.getElementById('petTitle');
  const sel = document.getElementById('petSelect');
  if (svg) svg.setAttribute('data-animal', animal);
  if (roam) roam.setAttribute('data-animal', animal);
  if (title) title.textContent = PETS[animal].title;
  if (sel) sel.value = animal;
  try { localStorage.setItem('petAnimal', animal); } catch (e) {}
}

(function initPetSelect() {
  let saved = 'cat';
  try { saved = localStorage.getItem('petAnimal') || 'cat'; } catch (e) {}
  setPet(saved);
  const sel = document.getElementById('petSelect');
  if (sel) sel.addEventListener('change', () => {
    setPet(sel.value);
    const svg = document.getElementById('catSvg');
    if (svg) { svg.classList.remove('cat-bounce'); void svg.offsetWidth; svg.classList.add('cat-bounce'); }
    showCatBubble(PETS[petAnimal].msgs[0]);
  });
})();
let catBubbleTimer = null;
let dodgeCooldownUntil = 0;

function showCatBubble(msg) {
  const bubble = document.getElementById('catBubble');
  if (!bubble) return;
  bubble.textContent = msg;
  bubble.classList.add('show');
  clearTimeout(catBubbleTimer);
  catBubbleTimer = setTimeout(() => bubble.classList.remove('show'), 2200);
}

function catHappy() {
  const svg = document.getElementById('catSvg');
  if (!svg) return;
  svg.classList.remove('sad');
  svg.classList.remove('cat-bounce');
  void svg.offsetWidth;
  svg.classList.add('cat-bounce');
  showCatBubble('Yay, alle online! 🎉');
}

function catSad() {
  const svg = document.getElementById('catSvg');
  if (!svg) return;
  svg.classList.add('sad');
  showCatBubble('Schade, alle offline... ' + PETS[petAnimal].sad);
}

function launchConfetti() {
  const colors = ['#4f8cff', '#52e08a', '#f6b94f', '#ef5b5b', '#c9a3ff'];
  const container = document.createElement('div');
  container.style.position = 'fixed';
  container.style.inset = '0';
  container.style.pointerEvents = 'none';
  container.style.zIndex = '9999';
  document.body.appendChild(container);

  for (let i = 0; i < 60; i++) {
    const piece = document.createElement('div');
    const size = 6 + Math.random() * 6;
    piece.style.position = 'absolute';
    piece.style.top = '-20px';
    piece.style.left = Math.random() * 100 + 'vw';
    piece.style.width = size + 'px';
    piece.style.height = size * 0.6 + 'px';
    piece.style.background = colors[Math.floor(Math.random() * colors.length)];
    piece.style.opacity = '0.9';
    piece.style.borderRadius = '2px';
    piece.style.transform = 'rotate(' + Math.random() * 360 + 'deg)';
    const duration = 2200 + Math.random() * 1400;
    const drift = (Math.random() - 0.5) * 200;
    piece.animate(
      [
        { transform: 'translate(0, 0) rotate(0deg)', opacity: 0.9 },
        { transform: 'translate(' + drift + 'px, 100vh) rotate(' + (360 + Math.random() * 360) + 'deg)', opacity: 0.6 },
      ],
      { duration, easing: 'ease-in', fill: 'forwards' }
    );
    container.appendChild(piece);
  }

  setTimeout(() => container.remove(), 3800);
}

function initCat() {
  const svg = document.getElementById('catSvg');
  if (!svg) return;
  const stage = document.getElementById('catStage');
  const pupils = svg.querySelectorAll('.cat-pupil');

  document.addEventListener('mousemove', (e) => {
    const rect = svg.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height * 0.35;
    const dx = e.clientX - cx;
    const dy = e.clientY - cy;
    const dist = Math.hypot(dx, dy);

    const eyeDist = Math.min(2.4, dist / 60);
    const angle = Math.atan2(dy, dx);
    const ox = Math.cos(angle) * eyeDist;
    const oy = Math.sin(angle) * eyeDist;
    pupils.forEach((p) => {
      p.style.transform = 'translate(' + ox + 'px, ' + oy + 'px)';
    });

    // Kleines Versteckspiel: wenn der Mauszeiger sehr nah kommt, weicht die Katze kurz aus
    if (dist < 55 && Date.now() > dodgeCooldownUntil) {
      dodgeCooldownUntil = Date.now() + 2500;
      const dodgeX = dx >= 0 ? -22 : 22;
      stage.style.transform = 'translateX(' + dodgeX + 'px)';
      setTimeout(() => {
        stage.style.transform = '';
      }, 380);
    }
  });

  svg.addEventListener('click', () => {
    svg.classList.remove('cat-bounce');
    void svg.offsetWidth; // Reflow erzwingen, damit die Animation neu startet
    svg.classList.add('cat-bounce');
    const msgs = PETS[petAnimal].msgs;
    showCatBubble(msgs[Math.floor(Math.random() * msgs.length)]);
  });
}
initCat();

// ---------- Frei laufende Katze am unteren Rand ----------
function initRoamingCat() {
  const strip = document.getElementById('roamStrip');
  const cat = document.getElementById('roamCat');
  if (!strip || !cat) return;

  let pos = Math.random() * 100;
  let dir = 1;
  let pauseUntil = 0;
  const speed = 0.55; // Pixel pro Frame

  let maxX = 0;
  let gemessen = 0;
  function frame(time) {
    // Sparmodus / Fenster im Hintergrund: Katze bleibt stehen, nur selten nachsehen
    const ruhe = document.body.classList.contains('sparmodus') || document.body.classList.contains('anim-pause') || document.hidden;
    if (ruhe) {
      setTimeout(() => requestAnimationFrame(frame), 700);
      return;
    }
    // Breite nur einmal pro Sekunde messen (jede Messung zwingt den Browser zum Layout)
    if (time - gemessen > 1000) {
      maxX = strip.clientWidth - cat.clientWidth;
      gemessen = time;
    }
    if (maxX > 0) {
      if (time > pauseUntil) {
        pos += dir * speed;
        if (pos >= maxX) {
          pos = maxX;
          dir = -1;
          pauseUntil = time + 800 + Math.random() * 1200;
        } else if (pos <= 0) {
          pos = 0;
          dir = 1;
          pauseUntil = time + 800 + Math.random() * 1200;
        }
      }
      cat.style.transform = 'translateX(' + pos + 'px) scaleX(' + dir + ')';
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
initRoamingCat();

// ---------- Panel ----------
// Animationen anhalten, solange das Panel nicht im Vordergrund ist
(function () {
  function pruefen() {
    var weg = document.hidden || !document.hasFocus();
    document.body.classList.toggle('anim-pause', weg);
  }
  window.addEventListener('blur', pruefen);
  window.addEventListener('focus', pruefen);
  document.addEventListener('visibilitychange', pruefen);
  if (document.body) pruefen(); else document.addEventListener('DOMContentLoaded', pruefen);
})();

const socket = io();

const accountListEl = document.getElementById('accountList');

// ---------- Reihen als eigene Module (pro Gerät) ----------
// Jede so markierte Reihe bekommt eine eigene Karte im Raster. Die Account-Liste
// zeichnet ihre Accounts dort hinein; Klicks, Ziehen usw. funktionieren gleich,
// weil die Liste ihre Listener auch an diese Karten hängt.
var reihenModule = {};
try { reihenModule = JSON.parse(localStorage.getItem('reihenModule') || '{}') || {}; } catch (e) { reihenModule = {}; }
var reihenHosts = [];
(function () {
  var nach = accountListEl.closest('.card');
  if (!nach) return;
  Object.keys(reihenModule).forEach(function (id) {
    if (!/^[a-z0-9]{1,16}$/i.test(id)) return;
    var c = document.createElement('div');
    c.className = 'card reihe-modul';
    c.setAttribute('data-fold', 'reihe-' + id);
    c.innerHTML = '<div class="accounts-header"><h2 style="margin:0;"></h2><div class="account-buttons">' +
      '<button class="small ghost" title="Diese Reihe wieder in der Account-Liste zeigen">⧉ Zurück in die Liste</button></div></div>' +
      '<div class="reihe-modul-host" data-modul-reihe="' + id + '"></div>';
    c.querySelector('h2').textContent = String(reihenModule[id] || 'Reihe').slice(0, 40);
    c.querySelector('button').addEventListener('click', function () {
      delete reihenModule[id];
      try { localStorage.setItem('reihenModule', JSON.stringify(reihenModule)); } catch (e) {}
      location.reload();
    });
    nach.parentNode.insertBefore(c, nach.nextSibling);
    nach = c;
    reihenHosts.push(c.querySelector('.reihe-modul-host'));
  });
  if (!reihenHosts.length) return;
  var oAdd = accountListEl.addEventListener.bind(accountListEl);
  accountListEl.addEventListener = function (t, fn, o) { oAdd(t, fn, o); reihenHosts.forEach(function (h) { h.addEventListener(t, fn, o); }); };
  var oContains = accountListEl.contains.bind(accountListEl);
  accountListEl.contains = function (n) { return oContains(n) || reihenHosts.some(function (h) { return h.contains(n); }); };
  var oAlle = accountListEl.querySelectorAll.bind(accountListEl);
  accountListEl.querySelectorAll = function (sel) {
    var a = [].slice.call(oAlle(sel));
    reihenHosts.forEach(function (h) { a = a.concat([].slice.call(h.querySelectorAll(sel))); });
    return a;
  };
  var oEins = accountListEl.querySelector.bind(accountListEl);
  accountListEl.querySelector = function (sel) {
    return oEins(sel) || reihenHosts.map(function (h) { return h.querySelector(sel); }).filter(Boolean)[0] || null;
  };
})();
const chatlogEl = document.getElementById('chatlog');
const chatAccountSelect = document.getElementById('chatAccountSelect');
const chatServerSelect = document.getElementById('chatServerSelect');
const controlAccountSelect = document.getElementById('controlAccountSelect');
const msaContainer = document.getElementById('msaContainer');
const chatPrimaryInfo = document.getElementById('chatPrimaryInfo');

let primaryUsername = null;
let chatActive = false;
var onChatServerListChanged; // wird unten im Panel-IIFE gesetzt, von renderServerList() aufgerufen

document.getElementById('addAccountBtn').addEventListener('click', async () => {
  const username = document.getElementById('newUsername').value.trim();
  if (!username) return;
  const server = document.getElementById('newAccountServer').value;
  const edition = document.getElementById('newAccountEdition').value;
  const res = await fetch('/api/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, server, edition }),
  });
  const data = await res.json();
  if (!res.ok) alert(data.error || 'Fehler');
  document.getElementById('newUsername').value = '';
});

// ---------------- Server-Verwaltung ----------------

let serverListCache = [];

function escHtml(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

function renderServerList(list) {
  serverListCache = list;

  var newAccSel = document.getElementById('newAccountServer');
  var prevNew = newAccSel.value;
  newAccSel.innerHTML = list.map(function (s) {
    return '<option value="' + escHtml(s.id) + '">' + escHtml(s.name) + ' (' + escHtml(s.host) + ':' + s.port + ')</option>';
  }).join('');
  if (list.some(function (s) { return s.id === prevNew; })) newAccSel.value = prevNew;

  // Chat wird pro Server getrennt angezeigt -> eigener Umschalter über dem Chatverlauf
  // Nur neu aufbauen (und den Chat neu zeichnen), wenn sich die Serverliste
  // wirklich geändert hat - früher passierte das bei jeder Statusänderung
  // irgendeines Bots und hat den ganzen Chat jedes Mal neu gezeichnet.
  var chatSrvSel = document.getElementById('chatServerSelect');
  var prevChatSrv = chatSrvSel.value;
  var srvSchluessel = list.map(function (s) { return s.id + '\u0001' + s.name; }).join('\u0000');
  if (chatSrvSel._liste !== srvSchluessel) {
    chatSrvSel._liste = srvSchluessel;
    chatSrvSel.innerHTML = list.map(function (s) {
      return '<option value="' + escHtml(s.id) + '">' + escHtml(s.name) + '</option>';
    }).join('');
    chatSrvSel.value = list.some(function (s) { return s.id === prevChatSrv; }) ? prevChatSrv : (list[0] ? list[0].id : '');
    if (typeof onChatServerListChanged === 'function') onChatServerListChanged(chatSrvSel.value !== prevChatSrv);
  }

  var box = document.getElementById('serverList');
  box.innerHTML = list.map(function (s) {
    return '<div class="autochat-item">' +
      '<span class="text">' + escHtml(s.name) + ' — ' + escHtml(s.host) + ':' + s.port + '</span>' +
      '<span class="sub bedrock-port-lbl">Bedrock-Port</span><input class="bedrock-port" type="number" min="1" max="65535" data-server-bedrock="' + escHtml(s.id) + '" value="' + (s.bedrockPort ? s.bedrockPort : '') + '" placeholder="Bedrock 19132" title="Bedrock-Port (Geyser) für Bedrock-Accounts. Leer = 19132">' +
      (list.length > 1 && !s.inUse
        ? '<button class="icon-btn ghost" data-server-del="' + escHtml(s.id) + '" title="Löschen">✕</button>'
        : '<span class="delay-tag" title="Wird noch genutzt oder einziger Server">gesperrt</span>') +
      '</div>';
  }).join('') || '<div class="sub">Keine Server konfiguriert.</div>';
}

function loadServers() {
  return fetch('/api/panel/servers').then(function (r) { return r.json(); })
    .then(function (d) { if (d && d.servers) renderServerList(d.servers); })
    .catch(function () {});
}

document.getElementById('serverList').addEventListener('change', function (e) {
  var inp = e.target.closest('input[data-server-bedrock]');
  if (!inp) return;
  fetch('/api/servers/' + encodeURIComponent(inp.getAttribute('data-server-bedrock')) + '/bedrock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ port: inp.value.trim() })
  }).then(function (r) { return r.json(); }).then(function (d) { if (d && d.error) alert(d.error); return loadServers(); });
});

document.getElementById('serverList').addEventListener('click', function (e) {
  var b = e.target.closest('button[data-server-del]');
  if (!b) return;
  var id = b.getAttribute('data-server-del');
  if (!confirm('Diesen Server wirklich entfernen?')) return;
  fetch('/api/servers/' + encodeURIComponent(id), { method: 'DELETE' })
    .then(function (r) { return r.json(); })
    .then(function (d) { if (d && d.error) alert(d.error); return loadServers(); });
});

document.getElementById('addServerBtn').addEventListener('click', function () {
  var name = document.getElementById('newServerName').value.trim();
  var host = document.getElementById('newServerHost').value.trim();
  var portText = document.getElementById('newServerPort').value.trim();
  if (!host) { alert('Bitte mindestens den Host / die IP ausfüllen.'); return; }
  var body = { name: name || host, host: host };
  if (portText) body.port = parseInt(portText, 10);
  fetch('/api/servers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(function (r) { return r.json(); }).then(function (d) {
    if (d && d.error) { alert(d.error); return; }
    document.getElementById('newServerName').value = '';
    document.getElementById('newServerHost').value = '';
    document.getElementById('newServerPort').value = '';
    loadServers();
  });
});

loadServers();

// ---------------- Stichwort-Alarm ----------------
function renderAlertList(list) {
  var box = document.getElementById('alertList');
  box.innerHTML = list.map(function (word, i) {
    return '<div class="autochat-item">' +
      '<span class="text">' + escHtml(word) + '</span>' +
      '<button class="icon-btn ghost" data-alert-del="' + i + '" title="Löschen">✕</button>' +
      '</div>';
  }).join('') || '<div class="sub">Keine Stichwörter – der Chat wird nicht überwacht.</div>';
}

function renderAlertIgnore(list) {
  var box = document.getElementById('alertIgnoreList');
  if (!box || !list) return;
  box.innerHTML = list.map(function (t, i) {
    return '<div class="autochat-item">' +
      '<span class="text">' + escHtml(t) + '</span>' +
      '<button class="icon-btn ghost" data-ignore-del="' + i + '" title="Löschen">✕</button>' +
      '</div>';
  }).join('') || '<div class="sub">Keine Ausnahmen.</div>';
}

function addAlertIgnore(text) {
  return fetch('/api/alert-ignore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: text })
  }).then(function (r) { return r.json(); }).then(function (d) {
    if (d && d.error) { alert(d.error); return false; }
    if (d && d.ignore) renderAlertIgnore(d.ignore);
    return true;
  });
}

document.getElementById('alertIgnoreList').addEventListener('click', function (e) {
  var b = e.target.closest('button[data-ignore-del]');
  if (!b) return;
  fetch('/api/alert-ignore/' + encodeURIComponent(b.getAttribute('data-ignore-del')), { method: 'DELETE' })
    .then(function (r) { return r.json(); })
    .then(function (d) { if (d && d.ignore) renderAlertIgnore(d.ignore); });
});

document.getElementById('addAlertIgnoreBtn').addEventListener('click', function () {
  var input = document.getElementById('newAlertIgnore');
  var text = input.value.trim();
  if (!text) { alert('Bitte einen Text eingeben.'); return; }
  addAlertIgnore(text).then(function (ok) { if (ok) input.value = ''; });
});

document.getElementById('newAlertIgnore').addEventListener('keydown', function (e) {
  if (e.key === 'Enter') document.getElementById('addAlertIgnoreBtn').click();
});

document.getElementById('discordCleanupBtn').addEventListener('click', function () {
  if (!confirm('Wirklich alle Nachrichten in Status, Logs, Stichwort-Alarm und Auth löschen?\n\nDer Chat-Kanal bleibt.')) return;
  var info = document.getElementById('discordCleanupInfo');
  info.textContent = 'läuft …';
  fetch('/api/discord/cleanup', { method: 'POST' }).then(function (r) { return r.json(); }).then(function (d) {
    if (d && d.error) info.textContent = d.error;
  }).catch(function () { info.textContent = 'Fehler'; });
});

function loadAlerts() {
  return fetch('/api/alerts').then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d || !d.alerts) return;
      renderAlertList(d.alerts);
      renderAlertIgnore(d.ignore);
      if (!d.pingRole) {
        document.getElementById('alertHint').textContent =
          'Taucht eines dieser Wörter im Chat auf, wird es hier markiert und nach Discord gemeldet. ' +
          'Für einen echten Ping DISCORD_ALERT_ROLE_ID setzen.';
      }
    })
    .catch(function () {});
}

document.getElementById('alertList').addEventListener('click', function (e) {
  var b = e.target.closest('button[data-alert-del]');
  if (!b) return;
  fetch('/api/alerts/' + encodeURIComponent(b.getAttribute('data-alert-del')), { method: 'DELETE' })
    .then(function (r) { return r.json(); })
    .then(function (d) { if (d && d.alerts) renderAlertList(d.alerts); });
});

document.getElementById('addAlertBtn').addEventListener('click', function () {
  var input = document.getElementById('newAlertWord');
  var word = input.value.trim();
  if (!word) { alert('Bitte ein Stichwort eingeben.'); return; }
  fetch('/api/alerts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keyword: word }),
  }).then(function (r) { return r.json(); }).then(function (d) {
    if (d && d.error) { alert(d.error); return; }
    input.value = '';
    if (d && d.alerts) renderAlertList(d.alerts);
  });
});

document.getElementById('newAlertWord').addEventListener('keydown', function (e) {
  if (e.key === 'Enter') document.getElementById('addAlertBtn').click();
});

loadAlerts();

document.getElementById('sendChatBtn').addEventListener('click', sendChat);
document.getElementById('tabBtn').addEventListener('click', () => handleTabComplete());

let tabState = null; // { matches, index, baseText } fuer zyklisches Durch-Tabben/Antippen
const tabSuggestionsEl = document.getElementById('tabSuggestions');

// ---------- Chat-Verlauf: selbst geschriebene Nachrichten (bleibt im Browser) ----------
let chatVerlauf = [];
try { chatVerlauf = JSON.parse(localStorage.getItem('chatVerlauf') || '[]') || []; } catch (e) { chatVerlauf = []; }
let verlaufPos = -1;   // -1 = nicht am Blättern
let verlaufEntwurf = '';

function verlaufMerken(text) {
  if (!text.trim()) return;
  chatVerlauf = chatVerlauf.filter((t) => t !== text);
  chatVerlauf.push(text);
  if (chatVerlauf.length > 100) chatVerlauf = chatVerlauf.slice(-100);
  try { localStorage.setItem('chatVerlauf', JSON.stringify(chatVerlauf)); } catch (e) {}
  verlaufPos = -1;
}

function verlaufBlaettern(richtung) {
  const input = document.getElementById('chatInput');
  if (!chatVerlauf.length) return;
  if (verlaufPos === -1) {
    if (richtung > 0) return;
    verlaufEntwurf = input.value;
    verlaufPos = chatVerlauf.length;
  }
  verlaufPos += richtung;
  if (verlaufPos < 0) verlaufPos = 0;
  if (verlaufPos >= chatVerlauf.length) { verlaufPos = -1; input.value = verlaufEntwurf; }
  else input.value = chatVerlauf[verlaufPos];
  clearTabState();
  input.setSelectionRange(input.value.length, input.value.length);
}

document.getElementById('verlaufBtn').addEventListener('click', () => {
  // Letzte Nachrichten als antippbare Vorschläge (praktisch auf dem Handy)
  clearTabState();
  const input = document.getElementById('chatInput');
  const liste = chatVerlauf.slice(-12).reverse();
  if (!liste.length) { tabSuggestionsEl.innerHTML = '<span class="sub">Noch nichts geschrieben.</span>'; return; }
  liste.forEach((t) => {
    const chip = document.createElement('span');
    chip.className = 'tab-chip verlauf';
    chip.textContent = t;
    chip.title = 'Ins Feld übernehmen';
    chip.onclick = () => { input.value = t; tabSuggestionsEl.innerHTML = ''; input.focus(); };
    tabSuggestionsEl.appendChild(chip);
  });
});

// ---------- Vorschläge beim Tippen (wie im Spiel) ----------
let vorschlagTimer = null;
document.getElementById('chatInput').addEventListener('input', () => {
  verlaufPos = -1;
  clearTimeout(vorschlagTimer);
  const input = document.getElementById('chatInput');
  const text = input.value;
  if (!text.startsWith('/') || text.length > 200) { if (!tabState) tabSuggestionsEl.innerHTML = ''; return; }
  vorschlagTimer = setTimeout(async () => {
    const username = chatAccountSelect.value;
    if (!username || input.value !== text) return;
    try {
      const res = await fetch('/api/tabcomplete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, text }) });
      const data = await res.json();
      if (input.value !== text) return; // inzwischen weitergetippt
      if (data.matches && data.matches.length) {
        tabState = { matches: data.matches, index: -1, baseText: text, live: true,
          start: typeof data.start === 'number' ? data.start : null, length: typeof data.length === 'number' ? data.length : null };
        renderTabSuggestions();
      } else if (!tabState) tabSuggestionsEl.innerHTML = '';
    } catch (e) {}
  }, 300);
});

document.getElementById('chatInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    sendChat();
    return;
  }
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    verlaufBlaettern(e.key === 'ArrowUp' ? -1 : 1);
    return;
  }
  if (e.key === 'Tab') {
    e.preventDefault();
    handleTabComplete();
    return;
  }
  // Bei jeder anderen Taste: Tab-Zyklus zuruecksetzen
  clearTabState();
});

function clearTabState() {
  tabState = null;
  tabSuggestionsEl.innerHTML = '';
}

async function handleTabComplete() {
  const input = document.getElementById('chatInput');
  const username = chatAccountSelect.value;
  if (!username) return;

  // Mitten in einem Tab-Zyklus: zum naechsten Treffer springen
  if (tabState && tabState.matches.length > 0) {
    tabState.index = (tabState.index + 1) % tabState.matches.length;
    applyTabMatch(input, tabState);
    renderTabSuggestions();
    return;
  }

  const text = input.value;

  if (text.startsWith('/')) {
    // Server-seitige Befehls-Vervollstaendigung (wie im echten Minecraft-Chat)
    try {
      const res = await fetch('/api/tabcomplete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, text }),
      });
      const data = await res.json();
      if (data.matches && data.matches.length > 0) {
        tabState = {
          matches: data.matches,
          index: 0,
          baseText: text,
          start: typeof data.start === 'number' ? data.start : null,
          length: typeof data.length === 'number' ? data.length : null,
        };
        applyTabMatch(input, tabState);
        renderTabSuggestions();
      }
    } catch (e) {
      // kein Treffer
    }
  } else {
    // Spielername-Vervollstaendigung anhand aktuell online sichtbarer Spieler
    const parts = text.split(' ');
    const lastWord = parts[parts.length - 1];
    if (!lastWord) return;
    try {
      const res = await fetch('/api/players/' + encodeURIComponent(username));
      const data = await res.json();
      const matches = (data.players || []).filter((p) =>
        p.toLowerCase().startsWith(lastWord.toLowerCase())
      );
      if (matches.length > 0) {
        tabState = { matches, index: 0, baseText: text, start: null, length: null };
        applyTabMatch(input, tabState);
        renderTabSuggestions();
      }
    } catch (e) {
      // kein Treffer
    }
  }
}

function renderTabSuggestions() {
  tabSuggestionsEl.innerHTML = '';
  if (!tabState || (tabState.matches.length <= 1 && !tabState.live)) return;
  tabState.matches.forEach((m, i) => {
    const chip = document.createElement('span');
    chip.className = 'tab-chip' + (i === tabState.index ? ' active' : '');
    chip.textContent = m;
    chip.onclick = () => {
      tabState.index = i;
      applyTabMatch(document.getElementById('chatInput'), tabState);
      renderTabSuggestions();
      document.getElementById('chatInput').focus();
    };
    tabSuggestionsEl.appendChild(chip);
  });
}

function applyTabMatch(input, state) {
  const match = state.matches[state.index];
  if (state.start !== null && state.length !== null) {
    // Server sagt genau, welchen Bereich wir ersetzen sollen
    const before = state.baseText.slice(0, state.start);
    const after = state.baseText.slice(state.start + state.length);
    input.value = before + match + after;
  } else if (state.start === null && state.baseText.startsWith('/')) {
    input.value = match;
  } else {
    // Spielername: letztes Wort ersetzen
    const parts = state.baseText.split(' ');
    parts[parts.length - 1] = match;
    input.value = parts.join(' ');
  }
  input.setSelectionRange(input.value.length, input.value.length);
}

// Senden blockiert nichts: Feld sofort leeren, Nachricht über die offene
// Verbindung schicken (HTTP nur als Ersatz). Klappt es nicht, kommt der Text
// zurück ins Feld und der Grund steht im Chat.
function chatSenden(username, message) {
  const body = { username, message };
  return new Promise((resolve) => {
    if (typeof socket !== 'undefined' && socket && socket.connected) {
      socket.timeout(6000).emit('rpc', { url: '/api/chat', body }, (err, r) => {
        if (!err && r) return resolve({ ok: r.status < 400, d: r.body || {} });
        resolve(null);
      });
    } else resolve(null);
  }).then((r) => {
    if (r) return r;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ctrl ? setTimeout(() => ctrl.abort(), 8000) : null;
    return fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl ? ctrl.signal : undefined,
    }).then((res) => res.json().catch(() => ({})).then((d) => ({ ok: res.ok, d })))
      .catch(() => ({ ok: false, d: { error: 'Keine Verbindung zum Panel.' } }))
      .finally(() => { if (t) clearTimeout(t); });
  });
}

function chatHinweis(text) {
  const log = document.getElementById('chatlog');
  if (!log) return;
  const d = document.createElement('div');
  d.className = 'chat-hinweis';
  d.textContent = '⚠ ' + text;
  log.appendChild(d);
  log.scrollTop = log.scrollHeight;
  setTimeout(() => d.remove(), 8000);
}

function sendChat() {
  const input = document.getElementById('chatInput');
  const username = chatAccountSelect.value;
  const message = input.value;
  if (!username || !message.trim()) return;
  input.value = '';
  clearTabState();
  verlaufMerken(message);
  chatSenden(username, message).then((r) => {
    if (r.ok) return;
    if (!input.value) input.value = message;
    chatHinweis('Nicht gesendet (' + username + '): ' + ((r.d && r.d.error) || 'unbekannter Fehler'));
  });
}

async function startAccount(username) {
  const d = await fetch('/api/start/' + encodeURIComponent(username), { method: 'POST' }).then(r => r.json()).catch(() => ({}));
  if (d && d.error) alert(d.error);
}
async function stopAccount(username) {
  await fetch('/api/stop/' + encodeURIComponent(username), { method: 'POST' });
}
async function removeAccount(username) {
  if (!confirm('Account ' + username + ' wirklich entfernen?')) return;
  await fetch('/api/accounts/' + encodeURIComponent(username), { method: 'DELETE' });
}
async function makePrimary(username) {
  await fetch('/api/accounts/' + encodeURIComponent(username) + '/make-primary', { method: 'POST' });
}
function toggleAutoChat(username) {
  const area = document.getElementById('autochat-' + username);
  if (!area) return;
  area.style.display = area.style.display === 'none' ? 'block' : 'none';
}
async function addAutoChat(username) {
  const textEl = document.getElementById('autochat-text-' + username);
  const delayEl = document.getElementById('autochat-delay-' + username);
  const randEl = document.getElementById('autochat-rand-' + username);
  const text = textEl ? textEl.value.trim() : '';
  const delay = delayEl ? parseInt(delayEl.value, 10) : NaN;
  const rand = randEl ? Math.max(0, parseInt(randEl.value, 10) || 0) : 0;
  if (!text) { alert('Bitte einen Text eingeben.'); return; }
  if (isNaN(delay) || delay < 0) { alert('Bitte eine gültige Verzögerung in Sekunden eingeben (0 oder mehr).'); return; }
  const res = await fetch('/api/accounts/' + encodeURIComponent(username) + '/autochat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, delaySeconds: delay, randomSeconds: rand }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { alert(data.error || 'Fehler beim Hinzufügen'); return; }
  if (textEl) textEl.value = '';
  if (delayEl) delayEl.value = '';
  if (randEl) randEl.value = '';
}
async function deleteAutoChat(username, index) {
  await fetch('/api/accounts/' + encodeURIComponent(username) + '/autochat/' + index, { method: 'DELETE' });
}
function toggleSchedule(username) {
  const area = document.getElementById('schedule-' + username);
  if (!area) return;
  area.style.display = area.style.display === 'none' ? 'block' : 'none';
}
async function saveSchedule(username) {
  const startEl = document.getElementById('sched-start-' + username);
  const stopEl = document.getElementById('sched-stop-' + username);
  const start = startEl ? startEl.value : '';
  const stop = stopEl ? stopEl.value : '';
  if (!start || !stop) { alert('Bitte Start- und Stoppzeit angeben.'); return; }
  const res = await fetch('/api/accounts/' + encodeURIComponent(username) + '/schedule', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, start, stop }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) alert(data.error || 'Zeitplan konnte nicht gespeichert werden.');
}
async function deleteSchedule(username) {
  await fetch('/api/accounts/' + encodeURIComponent(username) + '/schedule', { method: 'DELETE' });
}
async function renameAccountPrompt(username) {
  const newName = prompt('Neuer Name für ' + username + ':', username);
  if (!newName) return;
  const trimmed = newName.trim();
  if (!trimmed || trimmed === username) return;
  const res = await fetch('/api/accounts/' + encodeURIComponent(username) + '/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ newUsername: trimmed }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) alert(data.error || 'Fehler beim Umbenennen');
}
function alleInfo(text) {
  const el = document.getElementById('alleInfo');
  if (!el) return;
  el.textContent = text;
  clearTimeout(alleInfo._t);
  alleInfo._t = setTimeout(() => { el.textContent = ''; }, 8000);
}
async function startAllAccounts() {
  const d = await fetch('/api/start-all', { method: 'POST' }).then(r => r.json()).catch(() => ({}));
  if (d && typeof d.anzahl === 'number') alleInfo(d.anzahl + ' werden gestartet' + (d.ausgelassen ? ', ' + d.ausgelassen + ' ausgelassen' : ''));
}
async function stopAllAccounts() {
  const d = await fetch('/api/stop-all', { method: 'POST' }).then(r => r.json()).catch(() => ({}));
  if (d && typeof d.anzahl === 'number') alleInfo(d.anzahl + ' gestoppt');
}

(function () {
  var accounts = [];
  var lines = [];
  var pendingList = null;
  var refreshTimer = null;
  var firstRender = true;
  var wasAllOnline = false;
  var hadOnline = false;
  var controlMsgTimer = null;

  var chatSearch = document.getElementById('chatSearch');
  var hotbarRow = document.getElementById('hotbarRow');
  var stripText = document.getElementById('statusStripText');
  var statusStrip = document.getElementById('statusStrip');
  var controlMsgEl = document.getElementById('controlMsg');
  var colorBtn = document.getElementById('colorBtn');

  // Serverfarben im Chat - Einstellung bleibt im Browser gespeichert
  var farbenAn = true;
  try { farbenAn = localStorage.getItem('mcColors') !== '0'; } catch (e) {}

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }

  function statusCls(s) {
    if (s === 'online') return 'online';
    if (s === 'gestoppt') return 'gestoppt';
    if (s && s.indexOf('Warteschlange') === 0) return 'queue';
    return 'other';
  }

  function fmtDur(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + 'd ' + h + 'h ' + m + 'm';
    if (h > 0) return h + 'h ' + m + 'm';
    return m + 'm ' + (s % 60) + 's';
  }

  // Zeigt kurz eine Rueckmeldung unter der Steuerung an (z.B. "Kein Item in der Hand.")
  function showControlMsg(text, isError) {
    if (!controlMsgEl) return;
    controlMsgEl.textContent = text || '';
    controlMsgEl.style.color = isError ? 'var(--danger)' : 'var(--text-sub)';
    clearTimeout(controlMsgTimer);
    if (text) controlMsgTimer = setTimeout(function () { controlMsgEl.textContent = ''; }, 4000);
  }

  function post(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
  }

  // Wie post(), meldet aber Fehler sichtbar unter der Steuerung statt sie stillschweigend zu verwerfen
  // Steuerung/Inventar ueber die offene Socket-Verbindung (schneller), sonst HTTP
  function fastPost(url, body) {
    if (!socket || !socket.connected || typeof socket.timeout !== 'function') return post(url, body);
    return new Promise(function (resolve) {
      socket.timeout(6000).emit('rpc', { url: url, body: body }, function (err, r) {
        if (err || !r) { resolve(post(url, body)); return; }
        resolve({ ok: r.status < 400, status: r.status, json: function () { return Promise.resolve(r.body || {}); } });
      });
    });
  }

  function controlPost(url, body) {
    return fastPost(url, body).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) showControlMsg(data.error || 'Fehler (' + res.status + ')', true);
        return data;
      });
    }).catch(function () {
      showControlMsg('Keine Verbindung zum Panel.', true);
    });
  }

  // ---------------- Account-Liste ----------------
  function btn(act, user, label, cls, title, extra) {
    return '<button class="' + cls + '" data-act="' + act + '" data-user="' + esc(user) + '"' +
      (title ? ' title="' + title + '"' : '') + (extra || '') + '>' + label + '</button>';
  }

  function serverSelectHtml(a) {
    var opts = (a.server === '-' ? '<option value="-" selected>– kein Server –</option>' : '') +
      (serverListCache.length ? serverListCache : [{ id: a.server, name: a.serverName }]).map(function (s) {
      return '<option value="' + esc(s.id) + '"' + (s.id === a.server ? ' selected' : '') + '>' + esc(s.name) + '</option>';
    }).join('');

    return '<select class="server-select" data-user="' + esc(a.username) + '" ' +
      'style="width:auto; margin-bottom:0; font-size:12px; padding:4px 8px;"' +
      (a.canChangeServer ? '' : ' disabled title="Zum Wechseln zuerst stoppen"') + '>' + opts + '</select>';
  }

  // Server, auf denen diese Anmeldung (Haupt-Account + Kopien) noch NICHT ist
  function freeServersFor(a) {
    var root = a.copyOf || a.username;
    var used = {};
    (accounts || []).forEach(function (x) {
      if ((x.copyOf || x.username) === root) used[x.server] = true;
    });
    return (serverListCache || []).filter(function (s) { return !used[s.id]; });
  }

  function srvState(a) {
    if (a.rawStatus === 'online') return a.status && a.status.indexOf('Warteschlange') === 0 ? 'queue' : 'on';
    if (['connecting', 'logging_in', 'reconnecting'].indexOf(a.rawStatus) >= 0) return 'wait';
    return 'off';
  }

  function autochatItemHtml(a, e, i) {
    var r = e.randomSeconds || 0;
    return '<div class="autochat-item">' +
      '<span class="tag">' + (e.text.charAt(0) === '/' ? 'cmd' : 'chat') + '</span>' +
      '<span class="text" title="' + esc(e.text) + '">' + esc(e.text) + '</span>' +
      '<label class="ac-zeit" title="Wartezeit nach dem Join in Sekunden">' +
        '<input type="number" min="0" max="3600" value="' + esc(e.delaySeconds) + '" data-ac-edit="delaySeconds" data-user="' + esc(a.username) + '" data-idx="' + i + '">s</label>' +
      '<label class="ac-zeit' + (r ? ' an' : '') + '" title="Zufall: sendet bis zu so viele Sekunden früher oder später">±' +
        '<input type="number" min="0" max="3600" value="' + esc(r) + '" data-ac-edit="randomSeconds" data-user="' + esc(a.username) + '" data-idx="' + i + '">s</label>' +
      btn('delchat', a.username, '✕', 'icon-btn ghost', 'Löschen', ' data-idx="' + i + '"') +
      '</div>';
  }

  // Ein Server-Eintrag eines Accounts (Haupt-Account oder Kopie)
  function instHtml(a, root) {
    var running = ['online', 'connecting', 'logging_in', 'reconnecting'].indexOf(a.rawStatus) >= 0;
    var u = esc(a.username);
    var st = srvState(a);
    var list = (a.autochat || []).map(function (e, i) { return autochatItemHtml(a, e, i); }).join('');
    var mitZufall = (a.autochat || []).some(function (e) { return e.randomSeconds; });

    return '<div class="acc-inst st-' + st + '" data-inst="' + u + '">' +
      '<div class="acc-inst-line">' +
        '<span class="srv-name" title="Server">' + esc(a.serverName || a.server) + '</span>' +
        (a.username !== root ? '<span class="sub acc-inst-id" title="Name dieser Verbindung im Panel">' + u + '</span>' : '') +
        '<span class="status ' + statusCls(a.status) + '">' + esc(a.status) + '</span>' +
        (a.primary ? '<span class="primary-badge" title="Chat und Steuerung laufen standardmäßig über diesen">Primär</span>' : '') +
        (a.flaps >= 3
          ? '<span class="flap-badge" title="Nur ein Hinweis – der Bot verbindet sich trotzdem immer weiter">⚠ ' + a.flaps + '× kurz drin</span>'
          : '') +
        '<span class="acc-spacer"></span>' +
        (running ? btn('stop', a.username, '■ Stopp', 'small stop') : btn('start', a.username, '▶ Start', 'small')) +
      '</div>' +
      '<div class="uptime-row"><div class="uptime-bar"><div class="uptime-fill" data-started="' + (a.startedAt || '') + '" style="width:0"></div></div>' +
        '<span class="uptime-text" data-started="' + (a.startedAt || '') + '" data-reco="' + a.reconnects + '">–</span></div>' +
      '<div class="acc-inst-tools">' +
        btn('autochat', a.username, 'Auto-Text (' + (a.autochat || []).length + ')' + (mitZufall ? ' 🎲' : ''), 'small ghost') +
        btn('schedule', a.username, a.schedule && a.schedule.enabled ? '⏱ ' + esc(a.schedule.start) + '–' + esc(a.schedule.stop) : '⏱ Zeitplan', 'small ghost') +
        (a.primary ? '' : btn('primary', a.username, 'Primär', 'small ghost', 'Chat und Steuerung standardmäßig über diesen Account')) +
        (a.canChangeServer && (serverListCache.length > 1 || (a.server === '-' && serverListCache.length))
          ? '<label class="sub acc-move" title="Diesen Eintrag auf einen anderen Server verschieben">' + (a.server === '-' ? 'Server wählen ' : 'Server wechseln ') + serverSelectHtml(a) + '</label>'
          : '') +
        '<span class="acc-spacer"></span>' +
        btn('remove', a.username, '✕', 'icon-btn ghost',
          a.username === root ? 'Account entfernen' : 'Von ' + esc(a.serverName || a.server) + ' entfernen') +
      '</div>' +
      '<div class="schedule-area" id="schedule-' + u + '" data-user="' + u + '" style="display:none">' +
        '<div class="sched-row">' +
          '<span class="sub">Online von</span>' +
          '<input type="time" id="sched-start-' + u + '" value="' + esc(a.schedule ? a.schedule.start : '08:00') + '">' +
          '<span class="sub">bis</span>' +
          '<input type="time" id="sched-stop-' + u + '" value="' + esc(a.schedule ? a.schedule.stop : '23:00') + '">' +
          btn('savesched', a.username, 'Speichern', 'small') +
          (a.schedule ? btn('delsched', a.username, 'Aus', 'small ghost') : '') +
        '</div>' +
        '<div class="sub" style="margin-top:6px;">' +
          (a.schedule && a.schedule.enabled
            ? 'Aktiv: startet um ' + esc(a.schedule.start) + ', stoppt um ' + esc(a.schedule.stop) + ' (Serverzeit).'
            : 'Kein Zeitplan – der Bot läuft, bis du ihn stoppst.') +
        '</div>' +
      '</div>' +
      '<div class="autochat-area" id="autochat-' + u + '" data-user="' + u + '" style="display:none">' +
        '<div class="autochat-list">' + (list || '<div class="sub">Noch keine Einträge.</div>') + '</div>' +
        '<div class="autochat-add-row">' +
          '<input class="autochat-text-input" id="autochat-text-' + u + '" placeholder="Text oder /befehl" maxlength="200">' +
          '<input class="autochat-delay-input" id="autochat-delay-' + u + '" type="number" min="0" placeholder="Sek." title="Wartezeit nach dem Join">' +
          '<input class="autochat-delay-input ac-rand-input" id="autochat-rand-' + u + '" type="number" min="0" placeholder="± Zufall" title="Zufall in Sekunden (leer = genau)">' +
          btn('addchat', a.username, '+', 'small') +
        '</div><div class="sub" style="margin-top:6px;">Wird nach dem Join gesendet. Mit <b>± Zufall</b> z. B. 30 s ± 10 → irgendwann zwischen 20 und 40 s, jedes Mal anders. Werte in der Liste kannst du direkt ändern.</div>' +
      '</div>' +
    '</div>';
  }

  // Ein Microsoft-Login mit allen Servern, auf denen er ist
  function groupHtml(g) {
    var root = g.root;
    var zu = foldedAccs[root];
    var r = esc(root);
    var pills = g.items.map(function (a) {
      return '<span class="srv-pill st-' + srvState(a) + '" title="' + esc(a.serverName || a.server) + ': ' + esc(a.status) + '">' +
        esc(a.serverName || a.server) + '</span>';
    }).join('');
    var free = freeServersFor(g.items[0]);
    var opts = free.map(function (s) { return '<option value="' + esc(s.id) + '">' + esc(s.name) + '</option>'; }).join('');

    return '<div class="account-row acc-group' + (zu ? ' acc-folded' : '') + '" data-row="' + r + '">' +
      '<div class="account-name-line acc-head">' +
        '<span class="zieh" data-zieh="' + r + '" title="Ziehen zum Verschieben (auch in eine andere Reihe)">⠿</span>' +
        '<button class="acc-fold" data-fold-acc="' + r + '" title="' + (zu ? 'Aufklappen' : 'Einklappen') + '">' + (zu ? '▸' : '▾') + '</button>' +
        '<strong class="acc-fold-name" data-fold-acc="' + r + '">' + r + '</strong>' +
        (g.items[0].edition === 'bedrock' ? '<span class="ed-badge" title="Bedrock-Account (über Geyser)' + (g.items[0].bedrockVon ? ' · nutzt die Anmeldung von ' + esc(g.items[0].bedrockVon) : '') + '">Bedrock</span>' : '') +
        '<span class="acc-pills">' + pills + '</span>' +
        (g.items[0].angelegtVon && (!ichName || g.items[0].angelegtVon.toLowerCase() !== ichName.toLowerCase())
          ? '<span class="von-badge" title="Von diesem Panel-Benutzer angelegt">von ' + esc(g.items[0].angelegtVon) + '</span>' : '') +
        '<span class="acc-spacer"></span>' +
        auslassenKnopf(root, g.items[0].angelegtVon) +
        (g.items[0].edition !== 'bedrock' && !hatBedrock[root]
          ? btn('bedrock', root, '＋ Bedrock', 'small ghost bedrock-add', 'Bedrock-Account mit derselben Microsoft-Anmeldung hinzufügen (kein neuer Code nötig)')
          : '') +
        btn('rename', root, '✎', 'icon-btn ghost', 'Umbenennen') +
      '</div>' +
      g.items.map(function (a) { return instHtml(a, root); }).join('') +
      (free.length
        ? '<div class="acc-join"><span class="sub">＋ Auch auf anderem Server joinen:</span>' +
            '<select class="copy-select" id="copy-' + r + '">' + opts + '</select>' +
            btn('copy', root, 'Joinen', 'small ghost', 'Gleiche Microsoft-Anmeldung zusätzlich auf diesem Server starten') +
          '</div>'
        : '') +
    '</div>';
  }

  // Haupt-Account + Kopien zusammenfassen (Reihenfolge wie geliefert)
  function gruppieren(list) {
    var map = {}, out = [];
    list.forEach(function (a) {
      var root = a.copyOf || a.username;
      if (!map[root]) { map[root] = { root: root, items: [] }; out.push(map[root]); }
      map[root].items.push(a);
    });
    out.forEach(function (g) {
      g.items.sort(function (x, y) { return (x.username === g.root ? 0 : 1) - (y.username === g.root ? 0 : 1); });
    });
    return out;
  }

  // Eingeklappte Accounts (bleibt im Browser gespeichert)
  var foldedAccs = {};
  try { foldedAccs = JSON.parse(localStorage.getItem('foldedAccounts') || '{}') || {}; } catch (e) { foldedAccs = {}; }

  function toggleAccountFold(name) {
    if (foldedAccs[name]) delete foldedAccs[name]; else foldedAccs[name] = 1;
    try { localStorage.setItem('foldedAccounts', JSON.stringify(foldedAccs)); } catch (e) {}
    var row = accountListEl.querySelector('.account-row[data-row="' + (window.CSS && CSS.escape ? CSS.escape(name) : name) + '"]');
    if (!row) return;
    var zu = !!foldedAccs[name];
    row.classList.toggle('acc-folded', zu);
    var b = row.querySelector('button.acc-fold');
    if (b) { b.textContent = zu ? '▸' : '▾'; b.title = zu ? 'Aufklappen' : 'Einklappen'; }
  }

  accountListEl.addEventListener('click', function (e) {
    var f = e.target.closest('[data-fold-acc]');
    if (f) toggleAccountFold(f.getAttribute('data-fold-acc'));
  });

  // ---------- Reihen: eigene Gruppen + Reihenfolge (pro Benutzer, liegt im Panel) ----------
  var ansicht = { reihen: [], ohneReihe: [], auslassen: {} };
  var ichName = '';
  var zieh = null; // laufendes Ziehen

  function ansichtSpeichern() {
    fetch('/api/ansicht', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ansicht: ansicht }) })
      .then(function (r) { return r.json(); })
      .then(function (d) { if (d && d.ansicht) ansicht = d.ansicht; })
      .catch(function () {});
  }

  // Wie der Server: eigener Schalter > Schalter der Reihe > von jemand anderem angelegt
  function ausgelassenInfo(root, angelegtVon) {
    if (typeof ansicht.auslassen[root] === 'boolean') return { an: ansicht.auslassen[root], grund: ansicht.auslassen[root] ? 'Von dir ausgenommen' : 'Von dir eingeschlossen' };
    var r = ansicht.reihen.filter(function (x) { return x.auslassen && x.accounts.indexOf(root) >= 0; })[0];
    if (r) return { an: true, grund: 'Die Reihe „' + r.name + '“ ist ausgenommen' };
    if (angelegtVon && ichName && angelegtVon.toLowerCase() !== ichName.toLowerCase()) return { an: true, grund: 'Von ' + angelegtVon + ' angelegt' };
    return { an: false, grund: '' };
  }

  function auslassenKnopf(root, angelegtVon) {
    var i = ausgelassenInfo(root, angelegtVon);
    return '<button class="icon-btn ghost ausl-btn' + (i.an ? ' aktiv' : '') + '" data-ausl="' + esc(root) + '" data-von="' + esc(angelegtVon || '') + '" title="' +
      (i.an ? '„Alle starten/stoppen“ lässt diesen Account aus (' + esc(i.grund) + '). Klicken zum Einschließen.' : '„Alle starten/stoppen“ schließt diesen Account ein. Klicken zum Auslassen.') + '">' +
      (i.an ? '⊘' : '⚡') + '</button>';
  }

  var ohneZu = false;
  try { ohneZu = localStorage.getItem('ohneReiheZu') === '1'; } catch (e) {}

  function reiheHtml(r, gs) {
    var id = r ? r.id : '';
    var on = gs.filter(function (g) { return g.items.some(function (a) { return a.rawStatus === 'online'; }); }).length;
    var zu = r ? !!r.zu : ohneZu;
    var e = esc(id);
    return '<div class="reihe' + (r ? '' : ' reihe-ohne') + (zu ? ' zu' : '') + '" data-reihe-box="' + e + '">' +
      '<div class="reihe-kopf" data-reihe-kopf="' + e + '">' +
        '<button class="acc-fold" data-reihe-fold="' + e + '" title="' + (zu ? 'Aufklappen' : 'Einklappen') + '">' + (zu ? '▸' : '▾') + '</button>' +
        '<strong data-reihe-fold="' + e + '">' + (r ? esc(r.name) : 'Ohne Reihe') + '</strong>' +
        '<span class="sub reihe-zahl">' + on + ' / ' + gs.length + ' online</span>' +
        '<span class="acc-spacer"></span>' +
        (r
          ? '<button class="icon-btn ghost ausl-btn' + (r.auslassen ? ' aktiv' : '') + '" data-reihe-ausl="' + e + '" title="' +
              (r.auslassen ? '„Alle starten/stoppen“ lässt diese Reihe aus. Klicken zum Einschließen.' : 'Bei „Alle starten/stoppen“ diese Reihe auslassen') + '">' + (r.auslassen ? '⊘' : '⚡') + '</button>' +
            '<button class="small ghost" data-reihe-start="' + e + '" title="Alle Accounts dieser Reihe starten">▶</button>' +
            '<button class="small ghost" data-reihe-stop="' + e + '" title="Alle Accounts dieser Reihe stoppen">■</button>' +
            '<button class="icon-btn ghost" data-reihe-hoch="' + e + '" title="Reihe nach oben">▲</button>' +
            '<button class="icon-btn ghost" data-reihe-runter="' + e + '" title="Reihe nach unten">▼</button>' +
            '<button class="icon-btn ghost" data-reihe-modul="' + e + '" title="Als eigenes Modul – frei verschiebbar, z.B. neben andere Listen">⧉</button>' +
            '<button class="icon-btn ghost" data-reihe-name="' + e + '" title="Umbenennen">✎</button>' +
            '<button class="icon-btn ghost" data-reihe-weg="' + e + '" title="Reihe löschen (die Accounts bleiben)">✕</button>'
          : '') +
      '</div>' +
      '<div class="reihe-body" data-reihe="' + e + '">' +
        (gs.length ? gs.map(groupHtml).join('') : '<div class="reihe-leer sub">Accounts mit ⠿ hierher ziehen</div>') +
      '</div>' +
    '</div>';
  }

  function reihenHtml(gruppen) {
    var nachName = {}, benutzt = {};
    gruppen.forEach(function (g) { nachName[g.root] = g; });
    var html = '';
    var imModul = {};
    reihenHosts.forEach(function (h) { imModul[h.getAttribute('data-modul-reihe')] = h; });
    ansicht.reihen.forEach(function (r) {
      var gs = r.accounts.map(function (n) { return nachName[n]; }).filter(function (g) { return g && !benutzt[g.root]; });
      gs.forEach(function (g) { benutzt[g.root] = 1; });
      if (imModul[r.id]) {
        // Reihe hat eine eigene Karte
        var host = imModul[r.id];
        host.innerHTML = reiheHtml(r, gs);
        var h2 = host.closest('.card').querySelector('h2');
        if (h2 && h2.firstChild && h2.firstChild.nodeType === 3 && h2.firstChild.nodeValue !== r.name) {
          h2.firstChild.nodeValue = r.name;
          reihenModule[r.id] = r.name;
          try { localStorage.setItem('reihenModule', JSON.stringify(reihenModule)); } catch (e) {}
        }
        delete imModul[r.id];
        return;
      }
      html += reiheHtml(r, gs);
    });
    Object.keys(imModul).forEach(function (id) {
      imModul[id].innerHTML = '<div class="reihe-leer sub">Diese Reihe gibt es nicht mehr – „⧉ Zurück in die Liste“ entfernt das Modul.</div>';
    });
    var rest = ansicht.ohneReihe.map(function (n) { return nachName[n]; }).filter(function (g) { return g && !benutzt[g.root]; });
    rest.forEach(function (g) { benutzt[g.root] = 1; });
    gruppen.forEach(function (g) { if (!benutzt[g.root]) rest.push(g); });
    if (ansicht.reihen.length) return html + reiheHtml(null, rest);
    return '<div class="reihe-body" data-reihe="">' + rest.map(groupHtml).join('') + '</div>';
  }

  // Reihenfolge so übernehmen, wie sie gerade auf dem Bildschirm steht
  function ansichtAusListe() {
    var nachId = {};
    ansicht.reihen.forEach(function (r) { nachId[r.id] = r; });
    accountListEl.querySelectorAll('.reihe-body').forEach(function (body) {
      var namen = [];
      body.querySelectorAll(':scope > .account-row').forEach(function (row) { namen.push(row.getAttribute('data-row')); });
      var id = body.getAttribute('data-reihe');
      if (id && nachId[id]) nachId[id].accounts = namen;
      else if (!id) ansicht.ohneReihe = namen;
    });
  }

  function reiheFinden(id) { return ansicht.reihen.filter(function (r) { return r.id === id; })[0]; }

  window.neueReihe = function () {
    var name = prompt('Name der neuen Reihe (z.B. „Meine“ oder der Name eines Freundes):', '');
    if (!name || !name.trim()) return;
    ansicht.reihen.push({ id: Math.random().toString(36).slice(2, 10), name: name.trim().slice(0, 40), accounts: [] });
    ansichtSpeichern();
    renderList(accounts);
  };

  accountListEl.addEventListener('click', function (e) {
    var t;
    if ((t = e.target.closest('[data-ausl]'))) {
      var root = t.getAttribute('data-ausl');
      var info = ausgelassenInfo(root, t.getAttribute('data-von'));
      ansicht.auslassen[root] = !info.an;
      ansichtSpeichern(); renderList(accounts); return;
    }
    if ((t = e.target.closest('[data-reihe-fold]'))) {
      var id = t.getAttribute('data-reihe-fold');
      if (!id) { ohneZu = !ohneZu; try { localStorage.setItem('ohneReiheZu', ohneZu ? '1' : '0'); } catch (x) {} }
      else { var r = reiheFinden(id); if (r) { r.zu = !r.zu; ansichtSpeichern(); } }
      renderList(accounts); return;
    }
    var r2;
    if ((t = e.target.closest('[data-reihe-ausl]')) && (r2 = reiheFinden(t.getAttribute('data-reihe-ausl')))) {
      r2.auslassen = !r2.auslassen; ansichtSpeichern(); renderList(accounts); return;
    }
    if ((t = e.target.closest('[data-reihe-modul]')) && (r2 = reiheFinden(t.getAttribute('data-reihe-modul')))) {
      reihenModule[r2.id] = r2.name;
      try { localStorage.setItem('reihenModule', JSON.stringify(reihenModule)); } catch (x) {}
      location.reload();
      return;
    }
    if ((t = e.target.closest('[data-reihe-name]')) && (r2 = reiheFinden(t.getAttribute('data-reihe-name')))) {
      var n = prompt('Neuer Name der Reihe:', r2.name);
      if (n && n.trim()) { r2.name = n.trim().slice(0, 40); ansichtSpeichern(); renderList(accounts); }
      return;
    }
    if ((t = e.target.closest('[data-reihe-weg]')) && (r2 = reiheFinden(t.getAttribute('data-reihe-weg')))) {
      if (!confirm('Reihe „' + r2.name + '“ löschen? Die Accounts bleiben und landen unter „Ohne Reihe“.')) return;
      ansicht.ohneReihe = r2.accounts.concat(ansicht.ohneReihe);
      ansicht.reihen = ansicht.reihen.filter(function (x) { return x !== r2; });
      ansichtSpeichern(); renderList(accounts); return;
    }
    if ((t = e.target.closest('[data-reihe-hoch], [data-reihe-runter]'))) {
      var hoch = t.hasAttribute('data-reihe-hoch');
      var i = ansicht.reihen.indexOf(reiheFinden(t.getAttribute(hoch ? 'data-reihe-hoch' : 'data-reihe-runter')));
      var j = hoch ? i - 1 : i + 1;
      if (i < 0 || j < 0 || j >= ansicht.reihen.length) return;
      var tmp = ansicht.reihen[i]; ansicht.reihen[i] = ansicht.reihen[j]; ansicht.reihen[j] = tmp;
      ansichtSpeichern(); renderList(accounts); return;
    }
    if ((t = e.target.closest('[data-reihe-start], [data-reihe-stop]'))) {
      var start = t.hasAttribute('data-reihe-start');
      fetch('/api/reihe/' + encodeURIComponent(t.getAttribute(start ? 'data-reihe-start' : 'data-reihe-stop')) + '/' + (start ? 'start' : 'stop'), { method: 'POST' })
        .then(function (r) { return r.json(); })
        .then(function (d) { if (d && d.error) alert(d.error); else if (d) alleInfo(d.anzahl + (start ? ' werden gestartet' : ' gestoppt')); });
    }
  });

  // ---------- Ziehen & Ablegen (Maus und Finger) ----------
  var ziehLinie = document.createElement('div');
  ziehLinie.className = 'zieh-linie';

  accountListEl.addEventListener('pointerdown', function (e) {
    var h = e.target.closest('[data-zieh]');
    if (!h || (e.pointerType === 'mouse' && e.button !== 0)) return;
    var row = h.closest('.account-row');
    if (!row) return;
    e.preventDefault();
    zieh = { row: row, y0: e.clientY, aktiv: false, id: e.pointerId };
    try { h.setPointerCapture(e.pointerId); } catch (x) {}
  });

  function ziehZiel(x, y) {
    ziehLinie.style.display = 'none';
    var el = document.elementFromPoint(x, y);
    ziehLinie.style.display = '';
    if (!el) return;
    var row = el.closest('.account-row');
    if (row && row !== zieh.row && accountListEl.contains(row)) {
      var box = row.getBoundingClientRect();
      row.parentNode.insertBefore(ziehLinie, y < box.top + box.height / 2 ? row : row.nextSibling);
      return;
    }
    var reihe = el.closest('[data-reihe-box]');
    var body = reihe ? reihe.querySelector('.reihe-body') : el.closest('.reihe-body');
    if (body && accountListEl.contains(body)) {
      if (reihe && reihe.classList.contains('zu')) return;
      var leer = body.querySelector('.reihe-leer');
      if (leer) body.insertBefore(ziehLinie, leer); else if (ziehLinie.parentNode !== body) body.appendChild(ziehLinie);
    }
  }

  document.addEventListener('pointermove', function (e) {
    if (!zieh || e.pointerId !== zieh.id) return;
    if (!zieh.aktiv) {
      if (Math.abs(e.clientY - zieh.y0) < 5) return;
      zieh.aktiv = true;
      zieh.row.classList.add('zieht');
      document.body.classList.add('am-ziehen');
    }
    e.preventDefault();
    ziehZiel(e.clientX, e.clientY);
    // Am Rand automatisch scrollen
    if (e.clientY < 60) window.scrollBy(0, -14);
    else if (e.clientY > window.innerHeight - 60) window.scrollBy(0, 14);
  }, { passive: false });

  function ziehEnde(abbrechen) {
    if (!zieh) return;
    var z = zieh;
    zieh = null;
    document.body.classList.remove('am-ziehen');
    z.row.classList.remove('zieht');
    if (z.aktiv && !abbrechen && ziehLinie.parentNode) {
      ziehLinie.parentNode.insertBefore(z.row, ziehLinie);
      ziehLinie.remove();
      ansichtAusListe();
      ansichtSpeichern();
    }
    ziehLinie.remove();
    renderList(pendingList || accounts);
  }
  document.addEventListener('pointerup', function (e) { if (zieh && e.pointerId === zieh.id) ziehEnde(false); });
  document.addEventListener('pointercancel', function (e) { if (zieh && e.pointerId === zieh.id) ziehEnde(true); });
  document.addEventListener('keydown', function (e) { if (zieh && e.key === 'Escape') ziehEnde(true); });

  // Java-Accounts, zu denen es schon einen Bedrock-Account gibt
  var hatBedrock = {};

  function renderList(list) {
    hatBedrock = {};
    (list || []).forEach(function (a) { if (a.bedrockVon) hatBedrock[a.bedrockVon] = true; });
    var active = document.activeElement;
    if ((active && active.tagName === 'INPUT' && accountListEl.contains(active)) || zieh) {
      pendingList = list; // nicht waehrend des Tippens/Ziehens neu zeichnen
      return;
    }
    pendingList = null;

    // Aufgeklappte Bereiche merken, damit sie beim Neuzeichnen offen bleiben
    var open = {};
    accountListEl.querySelectorAll('.autochat-area, .schedule-area').forEach(function (el) {
      if (el.style.display !== 'none') open[el.className + ':' + el.getAttribute('data-user')] = true;
    });

    accountListEl.innerHTML = list.length || ansicht.reihen.length
      ? reihenHtml(gruppieren(list))
      : '<div class="sub">Noch keine Accounts.</div>';

    accountListEl.querySelectorAll('.autochat-area, .schedule-area').forEach(function (el) {
      if (open[el.className + ':' + el.getAttribute('data-user')]) el.style.display = 'block';
    });
    tick();
  }

  function fillSelect(sel, names, primary) {
    var prev = sel.value;
    var schluessel = names.join('\u0000');
    // Gleiche Liste -> nichts anfassen. Sonst klappt ein gerade offenes
    // Auswahlfeld zu bzw. springt zurück, während man umschaltet.
    if (sel._namen === schluessel && sel.options.length === names.length) {
      if (names.indexOf(prev) < 0) sel.value = names.indexOf(primary) >= 0 ? primary : (names[0] || '');
      return;
    }
    if (document.activeElement === sel && names.indexOf(prev) >= 0) {
      setTimeout(function () { if (document.activeElement !== sel) fillSelect(sel, names, primary); }, 400);
      return;
    }
    sel._namen = schluessel;
    sel.innerHTML = names.map(function (n) { return '<option value="' + esc(n) + '">' + esc(n) + '</option>'; }).join('');
    sel.value = names.indexOf(prev) >= 0 ? prev : (names.indexOf(primary) >= 0 ? primary : (names[0] || ''));
  }

  function renderMsa(list) {
    msaContainer.innerHTML = list.filter(function (a) { return a.auth && a.auth.code; }).map(function (a) {
      var link = /^https:\/\/[^\s"<>]+$/.test(a.auth.link || '') ? a.auth.link : 'https://www.microsoft.com/link';
      return '<div class="msa-box"><strong>Microsoft-Anmeldung für ' + esc(a.username) + '</strong><br>' +
        'Öffne <a href="' + esc(link) + '" target="_blank" rel="noopener noreferrer">' + esc(link) + '</a> und gib diesen Code ein:<br>' +
        '<span class="msa-code">' + esc(a.auth.code) + '</span></div>';
    }).join('');
  }

  function selectedControlAccount() {
    return accounts.filter(function (x) { return x.username === controlAccountSelect.value; })[0];
  }

  function updateHotbar() {
    var a = selectedControlAccount();
    var slot = a ? a.slot : -1;
    Array.prototype.forEach.call(hotbarRow.children, function (b, i) {
      b.classList.toggle('active', i === slot);
    });
  }

  function updateAvatar() {
    var a = selectedControlAccount();
    var img = document.getElementById('ctrlAvatar');
    var mcName = a ? (a.mcName || a.username) : '';
    img.src = mcName ? ('https://mc-heads.net/avatar/' + encodeURIComponent(mcName) + '/64') : '';
    img.alt = mcName || '';
  }

  // ---------------- Details des ausgewählten Accounts ----------------
  var detailsMsg = document.getElementById('detailsMsg');
  var detailsGrid = document.getElementById('detailsGrid');
  var detailsInv = document.getElementById('detailsInv');
  var invItems = document.getElementById('invItems');
  var detailsBusy = false;

  function showDetailsMsg(text) {
    detailsMsg.textContent = text;
    detailsMsg.style.display = 'block';
    detailsGrid.style.display = 'none';
    detailsInv.style.display = 'none';
  }

  function setDetail(id, value, low) {
    var el = document.getElementById(id);
    el.textContent = value;
    el.classList.toggle('low', !!low);
  }

  function renderDetails(d) {
    detailsMsg.style.display = 'none';
    detailsGrid.style.display = 'grid';
    detailsInv.style.display = 'block';

    setDetail('dHealth', d.health == null ? '–' : d.health + ' / 20', d.health != null && d.health <= 6);
    setDetail('dFood', d.food == null ? '–' : d.food + ' / 20', d.food != null && d.food <= 6);
    setDetail('dPos', d.position ? d.position.x + ' / ' + d.position.y + ' / ' + d.position.z : '–');
    setDetail('dDim', d.dimension || '–');
    setDetail('dPing', d.ping == null ? '–' : d.ping + ' ms');
    setDetail('dPlayers', String(d.players));
    setDetail('dHeld', d.held ? d.held.name + (d.held.count > 1 ? ' ×' + d.held.count : '') : 'nichts');
    setDetail('dDeaths', String(d.deaths || 0), (d.deaths || 0) > 0);

    if (d.slots) { renderMcInventory(d); return; }

    invItems.innerHTML = '';
    if (invState.wahl !== null) wahlWeg();

    if (!d.inventory.length) {
      var empty = document.createElement('div');
      empty.className = 'inv-empty';
      empty.textContent = 'Inventar ist leer.';
      invItems.appendChild(empty);
      return;
    }

    d.inventory.forEach(function (item) {
      var el = document.createElement('span');
      el.className = 'inv-item';
      el.textContent = item.name + (item.count > 1 ? ' ×' + item.count : '');
      invItems.appendChild(el);
    });
  }

  // ---------- Inventar als Raster ----------
  var MAT = [
    ['netherite', '#5b4f55'], ['diamond', '#4fd8d0'], ['golden', '#f2c94c'], ['gold', '#f2c94c'], ['iron', '#d6d6d6'],
    ['chainmail', '#9aa3ad'], ['leather', '#9b6638'], ['redstone', '#d23b3b'], ['sandstone', '#e3d29a'], ['stone', '#8f8f8f'], ['wooden', '#a8783e'], ['emerald', '#3ccf7a'],
    ['copper', '#d9784a'], ['turtle', '#4caf50'], ['totem', '#f2c94c'], ['ender', '#2aa198'], ['blaze', '#ffb000'],
    ['redstone', '#d23b3b'], ['lapis', '#3557c9'], ['quartz', '#ece6dd'], ['coal', '#333'], ['obsidian', '#3b2a55'],
    ['white', '#eeeeee'], ['orange', '#f08a24'], ['magenta', '#c74ebd'], ['light_blue', '#5bc0eb'], ['yellow', '#f5d33c'],
    ['lime', '#7ccf3a'], ['pink', '#f39bb6'], ['light_gray', '#a9a9a9'], ['gray', '#5f5f5f'], ['cyan', '#2aa1a1'],
    ['purple', '#8a4fc2'], ['blue', '#3b4fc2'], ['brown', '#7b5534'], ['green', '#5a7b2a'], ['red', '#c23b3b'], ['black', '#2a2a2a'],
    ['dirt', '#8a5a34'], ['grass', '#5fa83a'], ['sand', '#e3d29a'], ['glass', '#bfe6f2'], ['log', '#7b5534'], ['planks', '#b98a4e'],
    ['oak', '#b98a4e'], ['spruce', '#7a5a3a'], ['birch', '#d8c88f'], ['cherry', '#e7a3b4'], ['shulker', '#9a6aa0'],
    ['apple', '#d23b3b'], ['bread', '#c99a4e'], ['beef', '#a8442e'], ['pork', '#e3928a'], ['carrot', '#f08a24'], ['potato', '#d8b46a'],
    ['firework', '#c23b3b'], ['tnt', '#d23b3b'], ['bone', '#eee'], ['string', '#ddd'], ['arrow', '#bbb'], ['elytra', '#8e8aa8'],
    ['experience', '#7ccf3a'], ['book', '#8b5a2b'], ['nether', '#7a2e2e'], ['end', '#e7e3a8'], ['slime', '#7ccf3a'], ['honey', '#f2a32c']
  ];
  function matFarbe(id) {
    for (var i = 0; i < MAT.length; i++) if (id.indexOf(MAT[i][0]) >= 0) return MAT[i][1];
    var h = 0;
    for (var j = 0; j < id.length; j++) h = (h * 31 + id.charCodeAt(j)) % 360;
    return 'hsl(' + h + ',35%,55%)';
  }

  // ---------- Echte Spielerköpfe ----------
  var kopfCache = {}, kopfLaeuft = {}, kopfKaputt = {};
  var LEER_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  function kopfLaden(hash) {
    if (kopfLaeuft[hash] || kopfCache[hash] || kopfKaputt[hash]) return;
    kopfLaeuft[hash] = true;
    var img = new Image();
    img.onload = function () {
      try {
        var c = document.createElement('canvas');
        c.width = 32; c.height = 32;
        var x = c.getContext('2d');
        x.imageSmoothingEnabled = false;
        x.drawImage(img, 8, 8, 8, 8, 0, 0, 32, 32);   // Gesicht
        x.drawImage(img, 40, 8, 8, 8, 0, 0, 32, 32);  // Hut-Ebene darüber
        kopfCache[hash] = c.toDataURL();
      } catch (e) { kopfKaputt[hash] = true; }
      kopfLaeuft[hash] = false;
      document.querySelectorAll('img[data-kopf="' + hash + '"]').forEach(function (i) {
        if (kopfCache[hash]) i.src = kopfCache[hash]; else i.remove();
      });
    };
    img.onerror = function () {
      kopfLaeuft[hash] = false; kopfKaputt[hash] = true;
      document.querySelectorAll('img[data-kopf="' + hash + '"]').forEach(function (i) { i.remove(); });
    };
    img.src = '/skin/' + hash + '.png';
  }

  // Einfache Symbole je Item-Art (16x16)
  function mcIcon(it) {
    if (it.id === 'player_head' && (it.kopf || it.kopfName) && !it.ohneKopf) {
      var basis = mcIcon({ id: it.id, b: it.b, ohneKopf: true });
      var svgTeil = basis.indexOf('<svg') >= 0 ? basis.slice(basis.indexOf('<svg')).replace(/<\/span>$/, '') : basis;
      if (it.kopf && /^[0-9a-f]{20,80}$/.test(it.kopf) && !kopfKaputt[it.kopf]) {
        if (!kopfCache[it.kopf]) kopfLaden(it.kopf);
        return '<span class="mc-ico"><img class="mc-tex mc-kopf" data-kopf="' + it.kopf + '" src="' + (kopfCache[it.kopf] || LEER_GIF) + '" alt="" draggable="false">' + svgTeil + '</span>';
      }
      if (it.kopfName && /^[A-Za-z0-9_]{2,16}$/.test(it.kopfName)) {
        return '<span class="mc-ico"><img class="mc-tex mc-kopf" src="https://mc-heads.net/avatar/' + it.kopfName + '/32" alt="" draggable="false" onerror="this.remove()">' + svgTeil + '</span>';
      }
    }
    var id = it.id, f = matFarbe(id), o = 'rgba(0,0,0,.45)';
    var P = function (d, fill) { return '<path d="' + d + '" fill="' + (fill || f) + '" stroke="' + o + '" stroke-width=".6" stroke-linejoin="round"/>'; };
    var stick = '<path d="M3 14L9 8" stroke="#8b5a2b" stroke-width="1.8" stroke-linecap="round"/>';
    var body;
    if (/_helmet$|turtle_helmet/.test(id)) body = P('M3 11V7a5 5 0 0 1 10 0v4h-2.5V8.5h-5V11z');
    else if (/_chestplate$|elytra/.test(id)) body = P('M2 4l3-1.5h2L8 4l1-1.5h2L14 4l-1 4h-1.5v5.5h-7V8H3z');
    else if (/_leggings$/.test(id)) body = P('M4 2.5h8V14H9.3V7H6.7v7H4z');
    else if (/_boots$/.test(id)) body = P('M2.5 7h3.5v3.5h1V14H2.5z') + P('M9 7h3.5V14H8v-3.5h1z');
    else if (/_sword$/.test(id)) body = '<path d="M13.5 2.5L6 10" stroke="' + f + '" stroke-width="2.6" stroke-linecap="round"/><path d="M13.5 2.5L6 10" stroke="' + o + '" stroke-width=".6"/><path d="M4 9.5l2.5 2.5" stroke="#5a3a1a" stroke-width="1.8" stroke-linecap="round"/><path d="M5 11l-2.5 2.5" stroke="#8b5a2b" stroke-width="1.8" stroke-linecap="round"/>';
    else if (/_pickaxe$/.test(id)) body = stick + P('M3.5 6.5C6 3 10 2.2 13.5 3.2l-.8 1.2C9.8 3.9 7 4.6 5 7.4z') + P('M9.6 3.2c2.6 3 3.4 5.4 3.2 9l-1.4-.4c.1-2.9-.6-5-2.7-7.4z');
    else if (/_axe$/.test(id)) body = stick + P('M8 3.5l3-1 3 3-1 3-2-1z');
    else if (/_shovel$/.test(id)) body = stick + P('M9.5 4.5l2-2 2 2-2 2-1 .5-1.5-1.5z');
    else if (/_hoe$/.test(id)) body = stick + P('M8 3.5h5.5v2H10z');
    else if (/^bow$|crossbow/.test(id)) body = '<path d="M4 2.5c6 1 9.5 4.5 9.5 11" fill="none" stroke="#8b5a2b" stroke-width="1.8"/><path d="M4 2.5L13.5 13.5" stroke="#ddd" stroke-width=".7"/>';
    else if (/totem/.test(id)) body = P('M6 2h4v4H6z', '#f2c94c') + P('M3.5 6.5h9V9h-9z', '#f2c94c') + P('M6 9h4v5H6z', '#3ccf7a') + '<rect x="6.8" y="3.3" width="1" height="1" fill="#2a6"/><rect x="8.3" y="3.3" width="1" height="1" fill="#2a6"/>';
    else if (/shulker_box$/.test(id)) body = P('M2 6h12v8H2z') + P('M1.5 3.5h13v3.5h-13z') + '<rect x="7" y="6" width="2" height="2" fill="' + o + '"/>';
    else if (/potion/.test(id)) body = P('M6.5 2h3v3l3 3.5V14h-9V8.5l3-3.5z', '#c74ebd') + '<path d="M6.5 2h3" stroke="#8b5a2b" stroke-width="1.6"/>';
    else if (/_ingot$|^brick$|netherite_scrap/.test(id)) body = P('M2 11l3-4.5h9l-3 4.5z');
    else if (/^(diamond|emerald|amethyst_shard|lapis_lazuli|quartz|prismarine_crystals)$/.test(id)) body = P('M8 2l5 5-5 7-5-7z');
    else if (/ender_pearl|ender_eye|snowball|slime_ball|fire_charge|heart_of_the_sea/.test(id)) body = '<circle cx="8" cy="8.5" r="5" fill="' + f + '" stroke="' + o + '" stroke-width=".6"/>';
    else if (/apple|bread|beef|pork|chicken|mutton|cod|salmon|carrot|potato|cookie|steak|stew|pie|melon_slice|berries/.test(id)) body = P('M4 9a4.5 4.5 0 1 1 6.5 4L12 14.5 10.5 15 9.3 13.6A4.5 4.5 0 0 1 4 9z');
    else if (/firework_rocket/.test(id)) body = P('M6 4h4v9H6z') + P('M6 4l2-2.5L10 4z', '#ddd') + '<path d="M8 13v2" stroke="#ddd" stroke-width="1"/>';
    else if (/book/.test(id)) body = P('M3 2.5h9.5v11H3z') + '<path d="M4.5 2.5v11" stroke="' + o + '" stroke-width=".8"/>';
    else if (/arrow/.test(id)) body = '<path d="M3 13L12.5 3.5" stroke="#bbb" stroke-width="1.4"/>' + P('M12.5 3.5l-3 .6 2.4 2.4z', '#ddd');
    else if (it.b) {
      // Block: kleiner Wuerfel
      body = '<polygon points="8,1.8 14,4.8 8,7.8 2,4.8" fill="' + f + '" stroke="' + o + '" stroke-width=".5"/>' +
        '<polygon points="2,4.8 8,7.8 8,14.4 2,11.4" fill="' + f + '" stroke="' + o + '" stroke-width=".5" style="filter:brightness(.78)"/>' +
        '<polygon points="8,7.8 14,4.8 14,11.4 8,14.4" fill="' + f + '" stroke="' + o + '" stroke-width=".5" style="filter:brightness(.6)"/>';
    } else body = P('M3 5.5l5-3 5 3v5l-5 3-5-3z');
    var svg = '<svg viewBox="0 0 16 16" aria-hidden="true">' + body + '</svg>';
    // Echte Texturen: Bild zeigen, bei fehlendem Bild bleibt das Symbol
    if (window.MC_TEX && /^[a-z0-9_]+$/.test(id)) {
      return '<span class="mc-ico"><img class="mc-tex" src="/tex/' + id + '.png" alt="" draggable="false" onerror="this.remove()">' + svg + '</span>';
    }
    return svg;
  }

  // Sind echte Texturen da?
  fetch('/api/textures').then(function (r) { return r.json(); }).then(function (d) {
    window.MC_TEX = !!(d && d.ready);
  }).catch(function () {});

  var mcTip = null;
  function mcTipEl() {
    if (!mcTip) { mcTip = document.createElement('div'); mcTip.className = 'mc-tip'; document.body.appendChild(mcTip); }
    return mcTip;
  }

  function mcSlotHtml(it, extraCls, ph, slot, style) {
    var attr = (slot !== undefined && slot !== null ? ' data-slot="' + slot + '"' : '') + (style ? ' style="' + style + '"' : '');
    if (!it) return '<div class="mc-slot' + (extraCls || '') + (ph ? ' mc-empty-armor' : '') + '"' + (ph ? ' data-ph="' + ph + '"' : '') + attr + '></div>';
    var dur = '';
    if (it.d != null) {
      var farbe = it.d > 0.5 ? '#3ccf7a' : it.d > 0.2 ? '#f2c94c' : '#ff5c6c';
      dur = '<span class="mc-dur"><i style="width:' + Math.round(it.d * 100) + '%;background:' + farbe + '"></i></span>';
    }
    return '<div class="mc-slot' + (extraCls || '') + (it.e ? ' mc-ench' : '') + '" data-tip="' + esc(it.name) + '" data-c="' + it.c + '"' +
      (it.d != null ? ' data-d="' + Math.round(it.d * 100) + '"' : '') + (it.e ? ' data-e="1"' : '') +
      (it.en && it.en.length ? ' data-en="' + esc(it.en.join('\n')) + '"' : '') +
      (it.nm ? ' data-nm="' + esc(it.nm) + '"' : '') +
      (it.lm && it.lm.length ? ' data-lm="' + esc(it.lm.join('\n')) + '"' : '') +
      (it.lore && it.lore.length ? ' data-lore="' + esc(it.lore.join('\n')) + '"' : '') +
      (it.inh ? ' data-inh="' + it.inh + '"' : '') + (it.karte != null ? ' data-karte="' + it.karte + '"' : '') + attr + '>' +
      mcIcon(it) + (it.c > 1 ? '<span class="mc-n">' + it.c + '</span>' : '') + dur + '</div>';
  }

  // ---------- Inventar benutzen ----------
  var invState = { d: null, from: null, btn: 0, shift: false, dragOk: false, queue: Promise.resolve(), msg: '' };
  var mcCursor = null;

  function invAccount() { var a = selectedControlAccount(); return a ? a.username : ''; }

  function invPost(pfad, body) {
    var name = invAccount();
    if (!name) return Promise.resolve();
    invState.queue = invState.queue.then(function () {
      return fastPost('/api/inv/' + encodeURIComponent(name) + pfad, body || {}).then(function (r) { return r.json(); }).then(function (d) {
        invState.msg = d && d.error ? d.error : '';
      }).catch(function () { invState.msg = 'Verbindungsfehler'; });
    });
    return invState.queue.then(function () { updateDetails(true); });
  }

  function invKlick(slot, button, mode) { return invPost('', { slot: slot, button: button, mode: mode }); }

  function byIndex(list) { var o = {}; (list || []).forEach(function (it) { o[it.s] = it; }); return o; }

  function gridSlots(by, von, bis, sel) {
    var h = '';
    for (var i = von; i <= bis; i++) h += mcSlotHtml(by[i], i === sel ? ' mc-sel' : '', null, i);
    return h;
  }

  function renderMcInventory(d) {
    invState.d = d;
    var html = '';
    var by = byIndex(d.slots);

    if (d.win) {
      var w = d.win;
      var cb = byIndex(w.container);
      var ib = byIndex(w.inv);
      var istCrafting = /crafting/.test(w.type) && w.size === 10;
      html += '<div class="mc-winbar"><span class="mc-wintitle">' + esc(w.title) + '</span>' +
        '<button class="small ghost" data-inv-close>Schließen</button></div>';

      if (istCrafting) {
        html += '<div class="mc-top">';
        for (var g = 1; g <= 9; g++) {
          var col = 2 + ((g - 1) % 3), row = 1 + Math.floor((g - 1) / 3);
          html += mcSlotHtml(cb[g], '', null, g, 'grid-column:' + col + ';grid-row:' + row);
        }
        html += '<span class="mc-arrow" style="grid-column:6;grid-row:2;">➜</span>';
        html += mcSlotHtml(cb[0], ' mc-result', null, 0, 'grid-column:8;grid-row:2');
        html += '</div>';
      } else {
        var cols = w.size % 9 === 0 ? 9 : (w.size === 9 || /3x3/.test(w.type)) ? 3 : w.size === 5 ? 5 : Math.min(9, w.size);
        html += '<div class="mc-grid mc-container" style="grid-template-columns:repeat(' + cols + ', minmax(0, 1fr));' +
          (cols < 9 ? 'max-width:' + Math.round(cols / 9 * 100) + '%;' : '') + '">';
        for (var c = 0; c < w.size; c++) html += mcSlotHtml(cb[c], '', null, c);
        html += '</div>';
      }

      html += '<div class="mc-cap" style="margin-top:10px;">Inventar</div><div class="mc-grid">' + gridSlots(ib, w.invStart, w.invStart + 26) + '</div>';
      html += '<div class="mc-cap mc-hotbar">Hotbar</div><div class="mc-grid">' + gridSlots(ib, w.invStart + 27, w.invEnd - 1, w.invStart + 27 + (d.slot || 0)) + '</div>';
    } else {
      // Wie das Spieler-Inventar im Spiel: Ruestung links, Crafting 2x2 rechts oben
      html += '<div class="mc-top">';
      var namen = { 5: 'Kopf', 6: 'Brust', 7: 'Beine', 8: 'Füße' };
      for (var r = 5; r <= 8; r++) html += mcSlotHtml(by[r], '', namen[r], r, 'grid-column:1;grid-row:' + (r - 4));
      html += mcSlotHtml(by[45], '', 'Hand2', 45, 'grid-column:5;grid-row:4');
      html += '<span class="mc-craftcap" style="grid-column:6 / span 4;grid-row:1;">Crafting</span>';
      html += mcSlotHtml(by[1], '', null, 1, 'grid-column:6;grid-row:2');
      html += mcSlotHtml(by[2], '', null, 2, 'grid-column:7;grid-row:2');
      html += mcSlotHtml(by[3], '', null, 3, 'grid-column:6;grid-row:3');
      html += mcSlotHtml(by[4], '', null, 4, 'grid-column:7;grid-row:3');
      html += '<span class="mc-arrow" style="grid-column:8;grid-row:2 / span 2;">➜</span>';
      html += mcSlotHtml(by[0], ' mc-result', null, 0, 'grid-column:9;grid-row:2 / span 2;align-self:center');
      html += '</div>';
      html += '<div class="mc-cap" style="margin-top:10px;">Inventar</div><div class="mc-grid">' + gridSlots(by, 9, 35) + '</div>';
      html += '<div class="mc-cap mc-hotbar">Hotbar</div><div class="mc-grid">' + gridSlots(by, 36, 44, 36 + (d.slot || 0)) + '</div>';
    }

    html += '<div class="mc-tools">' +
      '<div class="mc-drop" title="Item auf der Maus hier ablegen = wegwerfen">🗑 Hierher ziehen = wegwerfen</div>' +
      (!d.win && d.nearWorkbench ? '<button class="small" data-inv-workbench>🛠 Werkbank öffnen</button>' : '') +
      (!d.win ? '<button class="small ghost" data-inv-close title="Legt Items aus dem Crafting-Feld zurück">Crafting leeren</button>' : '') +
      '</div>';
    var amHandy = window.matchMedia && window.matchMedia('(hover: none)').matches;
    html += '<div class="mc-hint">' + (amHandy
      ? 'Antippen = auswählen (Infos + Knöpfe darunter) · Mit Item auf dem Finger antippen = ablegen · Ziehen = verschieben · Lange drücken = Vorschau'
      : 'Klick = nehmen/ablegen · Rechtsklick = halbieren/1 ablegen · Shift+Klick = schnell verschieben · Ziehen = verschieben · Drüberfahren = Infos') +
      (invState.msg ? ' · <span style="color:#ff5c6c">' + esc(invState.msg) + '</span>' : '') + '</div>';

    invItems.innerHTML = html;
    cursorZeigen(d.cursor);
    wahlAuffrischen();
  }

  var mausX = -100, mausY = -100;
  function cursorSetzen() {
    if (!mcCursor) return;
    // wie im Spiel: das Item hängt mittig an der Maus
    mcCursor.style.left = (mausX - 17) + 'px';
    mcCursor.style.top = (mausY - 17) + 'px';
  }
  function cursorZeigen(it) {
    if (!mcCursor) {
      mcCursor = document.createElement('div');
      mcCursor.className = 'mc-cursor';
      document.body.appendChild(mcCursor);
    }
    if (!it) { mcCursor.style.display = 'none'; mcCursor.innerHTML = ''; mcCursor.removeAttribute('data-k'); return; }
    var k = it.id + '|' + it.c + '|' + (it.e ? 1 : 0);
    if (mcCursor.getAttribute('data-k') !== k) {
      mcCursor.innerHTML = mcIcon(it) + (it.c > 1 ? '<span class="mc-n">' + it.c + '</span>' : '');
      mcCursor.setAttribute('data-k', k);
    }
    mcCursor.classList.toggle('mc-ench', !!it.e);
    cursorSetzen();
    mcCursor.style.display = 'block';
  }
  // Sofort nach dem Klick zeigen, nicht erst wenn der Server antwortet
  function cursorVorab(slotEl, btn) {
    if (!slotEl || (invState.d && invState.d.cursor) || !slotEl.hasAttribute('data-tip')) return;
    var liste = invState.d ? (invState.d.win ? (invState.d.win.container || []).concat(invState.d.win.inv || []) : (invState.d.slots || [])) : [];
    var nr = Number(slotEl.getAttribute('data-slot')), it = null;
    for (var i = 0; i < liste.length; i++) if (liste[i].s === nr) { it = liste[i]; break; }
    if (!it) return;
    var c = btn === 1 ? Math.ceil(it.c / 2) : it.c;
    cursorZeigen(Object.assign({}, it, { c: c }));
  }

  document.addEventListener('pointermove', function (e) {
    mausX = e.clientX; mausY = e.clientY;
    if (!mcCursor || mcCursor.style.display === 'none') return;
    cursorSetzen();
  });

  invItems.addEventListener('contextmenu', function (e) {
    if (e.target.closest('[data-slot], .mc-drop')) e.preventDefault();
  });

  invItems.addEventListener('pointerdown', function (e) {
    if (e.target.closest('[data-inv-close]')) { invPost('/close'); return; }
    if (e.target.closest('[data-inv-workbench]')) { invPost('/workbench'); return; }
    var btn = e.button === 2 ? 1 : 0;
    if (e.target.closest('.mc-drop')) { e.preventDefault(); invKlick(-999, btn, 0); return; }
    var el = e.target.closest('[data-slot]');
    if (!el) return;
    e.preventDefault();
    var slot = Number(el.getAttribute('data-slot'));
    invState.from = slot;
    invState.btn = btn;
    invState.shift = e.shiftKey;
    // Ziehen nur, wenn vorher nichts auf der Maus war (sonst wird gerade abgelegt)
    invState.dragOk = !(invState.d && invState.d.cursor);
    tipWeg();

    // Am Handy: kurz tippen = klicken, lange drücken = Vorschau (Inhalt, Karte ...)
    if (e.pointerType === 'touch') {
      var px = e.clientX, py = e.clientY;
      invState.warteKlick = { slot: slot, btn: btn };
      clearTimeout(invState.langTimer);
      invState.langTimer = setTimeout(function () {
        if (!invState.warteKlick || invState.warteKlick.slot !== slot) return;
        invState.warteKlick = null;
        invState.from = null;
        if (el.hasAttribute('data-tip')) tipZeigen(el, px, py, true);
      }, 450);
      return;
    }
    mausX = e.clientX; mausY = e.clientY;
    if (!e.shiftKey) cursorVorab(el, btn);
    invKlick(slot, btn, e.shiftKey ? 1 : 0);
  });

  document.addEventListener('pointerup', function (e) {
    if (invState.warteKlick) {
      // kurz getippt -> der aufgeschobene Klick
      clearTimeout(invState.langTimer);
      var wk = invState.warteKlick;
      invState.warteKlick = null;
      var tz = document.elementFromPoint(e.clientX, e.clientY);
      var zielEl = tz && tz.closest('#invItems [data-slot]');
      var gezogen = zielEl && Number(zielEl.getAttribute('data-slot')) !== wk.slot;
      if (gezogen || (invState.d && invState.d.cursor)) {
        // gezogen oder etwas auf der Maus -> wie bisher klicken/ablegen
        wahlWeg();
        invKlick(wk.slot, wk.btn, 0);
      } else {
        // Am Handy: Item antippen = auswählen, Box darunter zeigt alles
        if (invState.wahl === wk.slot) wahlWeg(); else wahlSetzen(wk.slot);
        invState.from = null;
        return;
      }
    }
    if (invState.from === null) return;
    var from = invState.from;
    invState.from = null;
    if (invState.shift || !invState.dragOk) return;
    var t = document.elementFromPoint(e.clientX, e.clientY);
    if (!t) return;
    if (t.closest('.mc-drop')) { invKlick(-999, invState.btn, 0); return; }
    var ziel = t.closest('#invItems [data-slot]');
    if (ziel && Number(ziel.getAttribute('data-slot')) !== from) invKlick(Number(ziel.getAttribute('data-slot')), invState.btn, 0);
  });

  // ---------- Vorschau (Tooltip) mit Shulker-Inhalt und Kartenbild ----------
  var tipSlotEl = null, tipFest = false;
  var inhaltCache = {}, kartenCache = {};

  // Farben der Minecraft-Karten (Grundfarbe x 4 Helligkeiten)
  var KARTEN_FARBEN = [0,0x7FB238,0xF7E9A3,0xC7C7C7,0xFF0000,0xA0A0FF,0xA7A7A7,0x007C00,0xFFFFFF,0xA4A8B8,0x976D4D,0x707070,0x4040FF,0x8F7748,0xFFFCF5,
    0xD87F33,0xB24CD8,0x6699D8,0xE5E533,0x7FCC19,0xF27FA5,0x4C4C4C,0x999999,0x4C7F99,0x7F3FB2,0x334CB2,0x664C33,0x667F33,0x993333,0x191919,0xFAEE4D,
    0x5CDBD5,0x4A80FF,0x00D93A,0x815631,0x700200,0xD1B1A1,0x9F5224,0x95576C,0x706C8A,0xBA8524,0x677535,0xA04D4E,0x392923,0x876B62,0x575C5C,0x7A4958,
    0x4C3E5C,0x4C3223,0x4C522A,0x8E3C2E,0x251610,0xBD3031,0x943F61,0x5C191D,0x167E86,0x3A8E8C,0x562C3E,0x14B485,0x646464,0xD8AF93,0x7FA796];
  var KARTEN_HELL = [180, 220, 255, 135];

  function karteZeichnen(canvas, buf) {
    var x = canvas.getContext('2d'), bild = x.createImageData(128, 128), d = bild.data;
    for (var i = 0; i < 16384; i++) {
      var v = buf[i], basis = v >> 2, h = KARTEN_HELL[v & 3], rgb = KARTEN_FARBEN[basis];
      if (!basis || rgb === undefined) { d[i * 4 + 3] = 0; continue; }
      d[i * 4] = ((rgb >> 16) & 255) * h / 255;
      d[i * 4 + 1] = ((rgb >> 8) & 255) * h / 255;
      d[i * 4 + 2] = (rgb & 255) * h / 255;
      d[i * 4 + 3] = 255;
    }
    x.putImageData(bild, 0, 0);
  }

  // "§eText" -> farbiges HTML (wie im Spiel)
  function mcFarbig(motd) {
    motd = String(motd || '');
    if (motd.indexOf('§') < 0 || typeof motdNodes !== 'function') return esc(motd.replace(/§(#[0-9a-fA-F]{6}|.)/g, ''));
    var d = document.createElement('span');
    d.appendChild(motdNodes(motd));
    return d.innerHTML;
  }
  function tipText(slot, ohneName) {
    var nm = slot.getAttribute('data-nm');
    var kopf = ohneName ? '' : (nm ? '<span class="mc-tip-name">' + mcFarbig(nm) + '</span>'
        : (slot.getAttribute('data-e') ? '<span class="mc-tip-name" style="color:#55ffff">' : '<span class="mc-tip-name">') + esc(slot.getAttribute('data-tip')) + '</span>') +
      (Number(slot.getAttribute('data-c')) > 1 ? ' <span class="sub">×' + slot.getAttribute('data-c') + '</span>' : '');
    return kopf +
      (slot.getAttribute('data-en') ? '<div class="mc-verz">' + slot.getAttribute('data-en').split('\n').map(function (v) {
        return '<div>' + mcFarbig(v) + '</div>';
      }).join('') + '</div>' : (slot.getAttribute('data-e') ? '<br><span class="sub">verzaubert</span>' : '')) +
      (slot.getAttribute('data-lm') ? '<div class="mc-lore mc-lore-farbig">' + slot.getAttribute('data-lm').split('\n').map(mcFarbig).join('<br>') + '</div>'
        : slot.getAttribute('data-lore') ? '<div class="mc-lore">' + esc(slot.getAttribute('data-lore')).replace(/\n/g, '<br>') + '</div>' : '') +
      (slot.getAttribute('data-d') ? '<div class="sub" style="margin-top:3px">Haltbarkeit ' + slot.getAttribute('data-d') + ' %</div>' : '') +
      (slot.getAttribute('data-inh') ? '<div class="mc-tip-inh"><span class="sub">Inhalt wird geladen …</span></div>' : '') +
      (slot.getAttribute('data-karte') ? '<div class="mc-tip-karte"><canvas width="128" height="128"></canvas><div class="sub">Karte #' + esc(slot.getAttribute('data-karte')) + '</div></div>' : '');
  }

  function tipPosition(tip, x, y) {
    var links = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, x + 14));
    var oben = y - tip.offsetHeight - 10;
    if (oben < 8) oben = Math.min(window.innerHeight - tip.offsetHeight - 8, y + 18);
    tip.style.left = links + 'px';
    tip.style.top = Math.max(8, oben) + 'px';
  }

  function tipNachladen(slot, tip, x, y, box) {
    // box: Auswahl-Box am Handy statt schwebendem Tooltip
    var aktuell = box ? function () { return invState.wahlEl === slot; } : function () { return tipSlotEl === slot; };
    var setzen = box ? function () {} : function () { tipPosition(tip, x, y); };
    var a = selectedControlAccount();
    if (!a) return;
    var imFenster = !!(invState.d && invState.d.win);
    var nr = slot.getAttribute('data-slot');

    var inhBox = tip.querySelector('.mc-tip-inh');
    if (inhBox && nr !== null) {
      var key = a.username + '|' + (imFenster ? 'w' : 'i') + '|' + nr + '|' + slot.getAttribute('data-tip') + '|' + slot.getAttribute('data-inh');
      var zeigen = function (liste) {
        if (!aktuell()) return;
        var max = 27;
        liste.forEach(function (it) { if (it.s + 1 > max) max = it.s + 1; });
        max = Math.min(64, Math.ceil(max / 9) * 9);
        var nach = {};
        liste.forEach(function (it) { nach[it.s] = it; });
        if (box) {
          // Handy: großes Raster wie im Spiel + Zusammenfassung, antippen zeigt Details
          var summe = {};
          liste.forEach(function (it) { var k = it.name || it.id; summe[k] = (summe[k] || 0) + (it.c || 1); });
          var top = Object.keys(summe).sort(function (x, y) { return summe[y] - summe[x]; }).slice(0, 3)
            .map(function (k) { return summe[k] + '× ' + esc(k); }).join(' · ');
          var g = '<div class="mc-inh-titel">Inhalt' + (liste.length ? '' : ': leer') + '</div><div class="mc-inh-gross">';
          for (var j = 0; j < max; j++) g += mcSlotHtml(nach[j] || null, ' mc-inh-slot');
          inhBox.innerHTML = g + '</div>' + (top ? '<div class="sub mc-inh-summe">' + top + '</div>' : '') + '<div class="mc-inh-info"></div>';
          return;
        }
        var html = '<div class="mc-mini-grid">';
        for (var i = 0; i < max; i++) html += mcSlotHtml(nach[i] || null, ' mc-mini');
        inhBox.innerHTML = html + '</div>';
        setzen();
      };
      var c = inhaltCache[key];
      if (c && Date.now() - c.t < 5000) zeigen(c.liste);
      else {
        fetch('/api/inv/' + encodeURIComponent(a.username) + '/inhalt/' + nr + (imFenster ? '?w=1' : ''))
          .then(function (r) { return r.json(); })
          .then(function (d) {
            var liste = (d && d.inh) || [];
            inhaltCache[key] = { t: Date.now(), liste: liste };
            zeigen(liste);
          }).catch(function () { if (aktuell()) inhBox.innerHTML = '<span class="sub">Inhalt nicht verfügbar.</span>'; });
      }
    }

    var kBox = tip.querySelector('.mc-tip-karte');
    if (kBox) {
      var kKey = (a.server || 'default') + '/' + slot.getAttribute('data-karte');
      var malen = function (buf) {
        if (!aktuell()) return;
        if (!buf) {
          kBox.innerHTML = '<div class="sub">Kartenbild noch nicht da – der Bot muss die Karte<br>einmal selbst im Inventar haben.</div>';
        } else karteZeichnen(kBox.querySelector('canvas'), buf);
        setzen();
      };
      var kc = kartenCache[kKey];
      if (kc && Date.now() - kc.t < 30000) malen(kc.buf);
      else {
        fetch('/api/karte/' + kKey).then(function (r) { return r.ok ? r.arrayBuffer() : null; }).then(function (ab) {
          var buf = ab && ab.byteLength === 16384 ? new Uint8Array(ab) : null;
          kartenCache[kKey] = { t: Date.now(), buf: buf };
          malen(buf);
        }).catch(function () { malen(null); });
      }
    }
  }

  function tipZeigen(slot, x, y, fest) {
    var tip = mcTipEl();
    if (tipSlotEl !== slot) {
      tipSlotEl = slot;
      tip.innerHTML = tipText(slot);
      tip.style.display = 'block';
      tipPosition(tip, x, y);
      tipNachladen(slot, tip, x, y);
    } else tipPosition(tip, x, y);
    tipFest = !!fest;
    tip.classList.toggle('mc-tip-fest', tipFest);
  }

  // ---------- Handy: Item antippen -> Box darunter mit Infos und Knöpfen ----------
  var invWahl = document.getElementById('invWahl');
  invState.wahl = null; invState.wahlEl = null; invState.wahlKey = ''; invState.wahlOrt = '';
  function wahlOrt() { var d = invState.d; return d && d.win ? 'w:' + (d.win.id || '') + ':' + (d.win.title || '') : 'inv'; }
  function wahlWeg() {
    invState.wahl = null; invState.wahlEl = null; invState.wahlKey = '';
    invWahl.style.display = 'none'; invWahl.innerHTML = '';
    var alt = invItems.querySelector('.mc-gewaehlt');
    if (alt) alt.classList.remove('mc-gewaehlt');
  }
  function wahlZeichnen(el) {
    var key = el.getAttribute('data-tip') + '|' + el.getAttribute('data-c') + '|' + (el.getAttribute('data-en') || '') + '|' + (el.getAttribute('data-lm') || el.getAttribute('data-lore') || '');
    var alt = invItems.querySelector('.mc-gewaehlt');
    if (alt && alt !== el) alt.classList.remove('mc-gewaehlt');
    el.classList.add('mc-gewaehlt');
    invState.wahlEl = el;
    if (key === invState.wahlKey && invWahl.style.display !== 'none') return;
    invState.wahlKey = key;
    var c = Number(el.getAttribute('data-c')) || 1;
    var imFenster = !!(invState.d && invState.d.win);
    invWahl.innerHTML = '<div class="mc-wahl-box">' +
      '<div class="mc-wahl-name"' + (!el.getAttribute('data-nm') && el.getAttribute('data-e') ? ' style="color:#55ffff"' : '') + '>' + (el.getAttribute('data-nm') ? mcFarbig(el.getAttribute('data-nm')) : esc(el.getAttribute('data-tip'))) + '</div>' +
      '<div class="sub">' + c + ' Stück</div>' +
      tipText(el, true) +
      '</div>' +
      '<div class="mc-wahl-knoepfe">' +
        '<button class="small" data-wahl="0">Linksklick</button>' +
        '<button class="small" data-wahl="1">Rechtsklick</button>' +
        '<button class="small ghost" data-wahl="s">' + (imFenster ? 'Rüber' : 'Schnell') + '</button>' +
        '<button class="small ghost" data-wahl="x">Abbrechen</button>' +
      '</div>' +
      '<div class="mc-hint">Linksklick: nehmen bzw. im Menü auswählen · Rechtsklick: halben Stapel nehmen · ' + (imFenster ? 'Rüber: ins andere Inventar' : 'Schnell: in Hotbar/Inventar verschieben') + '</div>';
    invWahl.style.display = 'block';
    tipNachladen(el, invWahl, 0, 0, true);
  }
  function wahlSetzen(slot) {
    var el = invItems.querySelector('[data-slot="' + slot + '"]');
    if (!el || !el.hasAttribute('data-tip')) { wahlWeg(); return; }
    invState.wahl = slot; invState.wahlOrt = wahlOrt(); invState.wahlKey = '';
    wahlZeichnen(el);
  }
  // nach jedem Neuzeichnen: Auswahl behalten, solange das Item noch da ist
  function wahlAuffrischen() {
    if (invState.wahl === null) return;
    if (invState.wahlOrt !== wahlOrt() || (invState.d && invState.d.cursor)) { wahlWeg(); return; }
    var el = invItems.querySelector('[data-slot="' + invState.wahl + '"]');
    if (!el || !el.hasAttribute('data-tip')) { wahlWeg(); return; }
    wahlZeichnen(el);
  }
  invWahl.addEventListener('click', function (e) {
    // Item in der Shulker-Vorschau antippen -> Name, Verzauberungen usw. darunter
    var inh = e.target.closest('.mc-inh-gross .mc-slot[data-tip]');
    if (inh) {
      var info = invWahl.querySelector('.mc-inh-info');
      var vorher = invWahl.querySelector('.mc-inh-gross .mc-gewaehlt');
      if (vorher) vorher.classList.remove('mc-gewaehlt');
      if (vorher === inh) { if (info) info.innerHTML = ''; return; }
      inh.classList.add('mc-gewaehlt');
      if (info) info.innerHTML = tipText(inh);
      return;
    }
    var b = e.target.closest('[data-wahl]');
    if (!b || invState.wahl === null) return;
    var w = b.getAttribute('data-wahl'), slot = invState.wahl;
    // aufgenommenes Item über dem Slot zeigen (am Handy gibt es keine Maus)
    var r = invState.wahlEl && invState.wahlEl.getBoundingClientRect();
    if (r) { mausX = r.left + r.width / 2 + 10; mausY = r.top + r.height / 2 + 10; }
    wahlWeg();
    if (w === 'x') return;
    invKlick(slot, w === '1' ? 1 : 0, w === 's' ? 1 : 0);
  });

  function tipWeg() {
    tipSlotEl = null; tipFest = false;
    if (mcTip) { mcTip.style.display = 'none'; mcTip.classList.remove('mc-tip-fest'); }
  }

  invItems.addEventListener('mousemove', function (e) {
    if (tipFest) return;
    var slot = e.target.closest('.mc-slot[data-tip]');
    if (!slot) { tipWeg(); return; }
    tipZeigen(slot, e.clientX, e.clientY, false);
  });
  invItems.addEventListener('mouseleave', function () { if (!tipFest) tipWeg(); });
  // Handy: Vorschau schließt beim nächsten Tippen irgendwo
  document.addEventListener('pointerdown', function (e) {
    if (tipFest && !e.target.closest('.mc-tip')) setTimeout(tipWeg, 0);
  }, true);

  var detailsPending = false;

  function updateDetails(sofort) {
    var a = selectedControlAccount();

    if (!a) { showDetailsMsg('Kein Account ausgewählt.'); return; }
    if (a.rawStatus !== 'online') { showDetailsMsg(a.username + ' ist nicht online.'); return; }
    if (detailsBusy) { if (sofort) detailsPending = true; return; }
    // Waehrend gezogen wird nicht neu zeichnen
    if (invState.from !== null && !sofort) return;

    detailsBusy = true;

    fetch('/api/details/' + encodeURIComponent(a.username))
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        detailsBusy = false;
        if (detailsPending) { detailsPending = false; setTimeout(function () { updateDetails(true); }, 0); }

        // Zwischenzeitlich anderen Account gewählt -> Antwort verwerfen
        if (controlAccountSelect.value !== a.username) return;

        if (!res.ok || !res.d.details) {
          showDetailsMsg(res.d && res.d.error ? res.d.error : 'Details nicht verfügbar.');
          return;
        }

        renderDetails(res.d.details);
      })
      .catch(function () {
        detailsBusy = false;
        if (controlAccountSelect.value === a.username) showDetailsMsg('Verbindungsfehler.');
      });
  }

  // Inventar hat sich geaendert -> sofort neu laden
  socket.on('bot:inv', function (d) {
    var a = selectedControlAccount();
    if (a && d && d.name === a.username) updateDetails(true);
  });

  // Laufend aktualisieren, solange der Steuerung-Tab sichtbar ist
  setInterval(function () {
    if (document.hidden) return;
    var card = document.getElementById('detailsBox'), inv = document.getElementById('detailsInv');
    var invKarte = inv && inv.closest('.card');
    if (!(card && card.offsetParent) && !(invKarte && invKarte.offsetParent)) return; // nichts davon sichtbar
    updateDetails();
  }, 1500);

  function catReaction(total, online) {
    var allOnline = total > 0 && online === total;
    var svg = document.getElementById('catSvg');

    if (!firstRender) {
      if (allOnline && !wasAllOnline) {
        catHappy();
        launchConfetti();
      } else if (total > 0 && online === 0 && hadOnline) {
        catSad();
        hadOnline = false;
      }
    }

    if (online > 0) {
      hadOnline = true;
      if (!allOnline && svg) svg.classList.remove('sad');
    }

    wasAllOnline = allOnline;
    firstRender = false;
  }

  // Chat: nur Accounts des aktuell gewählten Servers zum Senden anbieten,
  // und den Chatverlauf auf diesen Server filtern (getrennter Chat pro Server)
  function accountsOnChatServer() {
    var srv = chatServerSelect.value;
    return accounts.filter(function (a) { return a.server === srv; });
  }

  function refreshChatAccountSelect() {
    var onServer = accountsOnChatServer();
    var names = onServer.map(function (a) { return a.username; });
    var primaryOnServer = '';
    onServer.forEach(function (a) { if (a.primary) primaryOnServer = a.username; });
    fillSelect(chatAccountSelect, names, primaryOnServer);
    var onlineOnServer = onServer.filter(function (a) { return a.rawStatus === 'online'; }).length;
    chatActive = onlineOnServer > 0;
  }

  onChatServerListChanged = function (serverGewechselt) {
    refreshChatAccountSelect();
    if (serverGewechselt || !chatlogEl.children.length) renderChat();
  };

  chatServerSelect.addEventListener('change', function () {
    refreshChatAccountSelect();
    renderChat();
  });

  function renderAccounts(list) {
    accounts = list;
    var primary = (list.filter(function (a) { return a.primary; })[0] || {}).username || '';
    var online = list.filter(function (a) { return a.rawStatus === 'online'; }).length;

    primaryUsername = primary || null;
    // Pro Server getrennt zählen (Reihenfolge wie in der Serverliste)
    var proServer = {};
    var reihe = [];
    list.forEach(function (a) {
      var id = a.server || '';
      if (!proServer[id]) { proServer[id] = { name: a.serverName || id || 'Server', on: 0, alle: 0 }; reihe.push(id); }
      proServer[id].alle++;
      if (a.rawStatus === 'online') proServer[id].on++;
    });
    var ordnung = (serverListCache || []).map(function (s) { return s.id; });
    reihe.sort(function (x, y) {
      var ix = ordnung.indexOf(x), iy = ordnung.indexOf(y);
      return (ix < 0 ? 999 : ix) - (iy < 0 ? 999 : iy);
    });
    var seg = function (on, text) {
      return '<span class="ss-seg"><span class="dot' + (on ? '' : ' off') + '"></span>' + text + '</span>';
    };
    if (reihe.length <= 1) {
      stripText.innerHTML = seg(online, '<b>' + online + '</b> / ' + list.length + ' online');
    } else {
      stripText.innerHTML = reihe.map(function (id) {
        var g = proServer[id];
        return seg(g.on, escHtml(String(g.name).replace(/\s*\(Standard\)$/, '')) + ' <b>' + g.on + '</b> / ' + g.alle);
      }).join('');
    }
    statusStrip.title = online + ' von ' + list.length + ' Accounts online';
    chatPrimaryInfo.textContent = primary ? '(Primär: ' + primary + ')' : '';

    var names = list.map(function (a) { return a.username; });
    fillSelect(controlAccountSelect, names, primary);
    refreshChatAccountSelect();

    renderList(list);
    renderMsa(list);
    updateHotbar();
    updateAvatar();
    updateDetails();
    updateChatPlaceholder();
    catReaction(list.length, online);
  }

  function loadAccounts() {
    return fetch('/api/panel/accounts').then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.ansicht && !zieh) ansicht = d.ansicht;
        if (d && typeof d.ich === 'string') ichName = d.ich;
        if (d && d.accounts) renderAccounts(d.accounts);
      })
      .catch(function () {});
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () { loadAccounts(); loadServers(); }, 150);
  }

  accountListEl.addEventListener('focusout', function () {
    setTimeout(function () { if (pendingList) renderList(pendingList); }, 0);
  });

  accountListEl.addEventListener('click', function (e) {
    var b = e.target.closest('button[data-act]');
    if (!b) return;
    var u = b.getAttribute('data-user');
    var act = b.getAttribute('data-act');
    if (act === 'start') startAccount(u);
    else if (act === 'stop') stopAccount(u);
    else if (act === 'remove') removeAccount(u);
    else if (act === 'primary') makePrimary(u);
    else if (act === 'autochat') toggleAutoChat(u);
    else if (act === 'rename') renameAccountPrompt(u);
    else if (act === 'addchat') addAutoChat(u);
    else if (act === 'delchat') deleteAutoChat(u, Number(b.getAttribute('data-idx')));
    else if (act === 'schedule') toggleSchedule(u);
    else if (act === 'savesched') saveSchedule(u);
    else if (act === 'delsched') deleteSchedule(u);
    else if (act === 'copy') joinOtherServer(u);
    else if (act === 'bedrock') bedrockHinzufuegen(u);
  });

  function bedrockHinzufuegen(u) {
    if (!confirm('Zu ' + u + ' einen Bedrock-Account hinzufügen?\n\nEr nutzt dieselbe Microsoft-Anmeldung (kein neuer Code) und joint über Geyser. Dem Konto muss die Bedrock Edition gehören.\n\nAchtung: Manche Server (z.B. ClashSMP) verknüpfen Java- und Bedrock-Konto zu EINEM Spieler. Dann kann nur einer von beiden gleichzeitig online sein - der andere wird mit "duplicate_login" gekickt.')) return;
    fetch('/api/accounts/' + encodeURIComponent(u) + '/bedrock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ start: true }),
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.error) alert(d.error);
      loadAccounts();
    });
  }

  function joinOtherServer(u) {
    var sel = document.getElementById('copy-' + u);
    if (!sel || !sel.value) return;
    var name = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text : '';
    if (!confirm(u + ' zusätzlich auf ' + name + ' joinen lassen?')) return;
    fetch('/api/accounts/' + encodeURIComponent(u) + '/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server: sel.value, start: true }),
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.error) alert(d.error);
      loadAccounts();
      loadServers();
    });
  }

  accountListEl.addEventListener('change', function (e) {
    var ed = e.target.closest('input[data-ac-edit]');
    if (ed) {
      var body = {};
      body[ed.getAttribute('data-ac-edit')] = Math.max(0, parseInt(ed.value, 10) || 0);
      fetch('/api/accounts/' + encodeURIComponent(ed.getAttribute('data-user')) + '/autochat/' + ed.getAttribute('data-idx'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      }).then(function (r) { return r.json(); }).then(function (d) {
        if (d && d.error) alert(d.error);
        loadAccounts();
      });
      return;
    }
    var sel = e.target.closest('select.server-select');
    if (!sel) return;
    var u = sel.getAttribute('data-user');
    fetch('/api/accounts/' + encodeURIComponent(u) + '/server', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server: sel.value }),
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.error) alert(d.error);
      loadAccounts();
    });
  });

  // Uptime jede Sekunde aktualisieren
  function tick() {
    var now = Date.now();
    document.querySelectorAll('.uptime-text').forEach(function (el) {
      var started = Number(el.getAttribute('data-started'));
      var reco = Number(el.getAttribute('data-reco')) || 0;
      var suffix = reco ? reco + '× Reconnect' : '';
      el.textContent = started ? fmtDur(now - started) + (suffix ? ' · ' + suffix : '') : (suffix || '–');
    });
    document.querySelectorAll('.uptime-fill').forEach(function (el) {
      var started = Number(el.getAttribute('data-started'));
      el.style.width = started ? Math.min(100, (now - started) / (6 * 3600 * 1000) * 100) + '%' : '0';
    });
  }
  setInterval(tick, 1000);

  // Polling nur noch als Notnagel: solange der Socket steht, pusht der Server
  // ohnehin bei jeder Änderung. Getrennt -> alle 10s selbst nachfragen.
  setInterval(function () {
    if (socket && socket.connected) return;
    loadAccounts();
    loadServers();
  }, 10000);

  // ---------------- Chat ----------------
  function lineMatches(l) {
    if (chatServerSelect.value && l.server && l.server !== chatServerSelect.value) return false;
    var q = chatSearch.value.trim().toLowerCase();
    return !q || l.text.toLowerCase().indexOf(q) >= 0;
  }

  // Minecraft-Formatierung (§-Codes) in echte Elemente umsetzen.
  // §0-§f = Farbe, §l fett, §o kursiv, §n unterstrichen, §m durchgestrichen,
  // §k verschleiert, §r setzt alles zurück. Neuere Server schicken außerdem
  // Hex-Farben in der Form §#rrggbb.
  function motdNodes(motd) {
    var frag = document.createDocumentFragment();
    var farbe = '';     // Klassenname oder leer
    var hex = '';       // direkte Hex-Farbe
    var stile = {};
    var puffer = '';

    function ablegen() {
      if (!puffer) return;

      var span = document.createElement('span');
      var klassen = [];

      if (farbe) klassen.push('mc-' + farbe);
      if (stile.bold) klassen.push('mc-bold');
      if (stile.italic) klassen.push('mc-italic');
      if (stile.underline) klassen.push('mc-underline');
      if (stile.strike) klassen.push('mc-strike');
      if (stile.obf) klassen.push('mc-obf');

      if (klassen.length) span.className = klassen.join(' ');
      if (hex) span.style.color = hex;

      span.textContent = puffer;
      frag.appendChild(span);
      puffer = '';
    }

    for (var i = 0; i < motd.length; i++) {
      if (motd[i] !== '§') { puffer += motd[i]; continue; }

      var rest = motd.slice(i + 1);
      var treffer = /^#[0-9a-fA-F]{6}/.exec(rest);

      ablegen();

      if (treffer) {
        hex = treffer[0];
        farbe = '';
        i += treffer[0].length;
        continue;
      }

      var code = (rest[0] || '').toLowerCase();
      i++;

      if (/^[0-9a-f]$/.test(code)) {
        // Eine Farbe setzt im Spiel auch alle Stile zurück
        farbe = code;
        hex = '';
        stile = {};
      } else if (code === 'l') stile.bold = true;
      else if (code === 'o') stile.italic = true;
      else if (code === 'n') stile.underline = true;
      else if (code === 'm') stile.strike = true;
      else if (code === 'k') stile.obf = true;
      else if (code === 'r') { farbe = ''; hex = ''; stile = {}; }
    }

    ablegen();
    return frag;
  }

  // Rechtsklick auf eine markierte Zeile -> als Ausnahme eintragen
  chatlogEl.addEventListener('contextmenu', function (e) {
    var line = e.target.closest('.chat-line.alert');
    if (!line || typeof addAlertIgnore !== 'function' || !document.getElementById('alertIgnoreList')) return;
    e.preventDefault();
    var wort = line.getAttribute('data-alert') || '';
    var text = line.getAttribute('data-text') || '';
    // Vorschlag: das laengste Stueck der Zeile ohne das Stichwort (z.B. ohne deinen Namen)
    var teile = wort ? text.split(new RegExp(wort.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&'), 'i')) : [text];
    var vorschlag = teile.map(function (t) { return t.replace(/^[\s,.:!?-]+|[\s,.:!?-]+$/g, ''); })
      .sort(function (a, b) { return b.length - a.length; })[0] || text;
    var ein = prompt('Zeilen mit diesem Text nicht mehr melden:', vorschlag.slice(0, 120));
    if (!ein || !ein.trim()) return;
    addAlertIgnore(ein.trim()).then(function (ok) {
      if (!ok) return;
      // bereits angezeigte passende Zeilen entmarkieren
      var klein = ein.trim().toLowerCase();
      chatlogEl.querySelectorAll('.chat-line.alert').forEach(function (el) {
        if (String(el.getAttribute('data-text') || '').toLowerCase().indexOf(klein) >= 0) {
          el.classList.remove('alert');
          el.removeAttribute('title');
        }
      });
    });
  });

  function lineEl(l) {
    var d = document.createElement('div');
    d.className = 'chat-line' + (l.alert ? ' alert' : '');
    if (l.alert) {
      d.title = 'Stichwort: ' + l.alert + ' – Rechtsklick: nicht mehr melden';
      d.setAttribute('data-alert', l.alert);
      d.setAttribute('data-text', l.text);
    }

    var t = document.createElement('span');
    t.className = 'chat-user';
    t.textContent = '[' + new Date(l.t).toLocaleTimeString('de-DE', { hour12: false }) + '] ';
    d.appendChild(t);

    // Mit Farben, sofern der Server welche geschickt hat und sie nicht
    // abgeschaltet wurden - sonst schlichter Text wie bisher.
    // Stellen mit Popup/Klick-Befehl (wie in Minecraft) bekommen einen eigenen Rahmen.
    if (l.seg && l.seg.length) {
      d._line = l;
      l.seg.forEach(function (sg) {
        var inhalt = farbenAn ? motdNodes(sg[0]) : document.createTextNode(sg[0].replace(/§(#[0-9a-fA-F]{6}|.)/g, ''));
        if (sg[1] >= 0 || sg[2] >= 0) {
          var sp = document.createElement('span');
          sp.className = 'chat-hov' + (sg[2] >= 0 ? ' chat-klick' : '');
          sp.setAttribute('data-h', sg[1]);
          sp.setAttribute('data-k', sg[2]);
          sp.appendChild(inhalt);
          d.appendChild(sp);
        } else d.appendChild(inhalt);
      });
    } else if (farbenAn && l.motd) d.appendChild(motdNodes(l.motd));
    else d.appendChild(document.createTextNode(l.text));

    return d;
  }

  // ---------- Chat-Popups ----------
  var chatTip = null, chatTipFest = false, chatTipSpan = null;
  function chatTipEl() {
    if (!chatTip) {
      chatTip = document.createElement('div');
      chatTip.className = 'chat-tip';
      document.body.appendChild(chatTip);
      chatTip.addEventListener('click', chatTipAktion);
    }
    return chatTip;
  }

  function chatTipFuellen(span, mitAktionen) {
    var zeile = span.closest('.chat-line');
    var l = zeile && zeile._line;
    if (!l) return false;
    var tip = chatTipEl();
    tip.innerHTML = '';
    var h = Number(span.getAttribute('data-h')), k = Number(span.getAttribute('data-k'));
    var hov = h >= 0 && l.hov ? l.hov[h] : null;
    var kl = k >= 0 && l.klick ? l.klick[k] : null;
    if (hov && hov.m) {
      var box = document.createElement('div');
      box.className = 'chat-tip-text';
      box.appendChild(motdNodes(hov.m));
      tip.appendChild(box);
    } else if (hov && hov.i) {
      var it = hov.i;
      var kopf = document.createElement('div');
      kopf.className = 'chat-tip-text';
      if (it.n) kopf.appendChild(motdNodes(it.n));
      else { var nm = document.createElement('span'); nm.textContent = it.id.replace(/_/g, ' '); if (it.e) nm.style.color = '#7fd4ff'; kopf.appendChild(nm); }
      if (it.c > 1) { var an = document.createElement('span'); an.className = 'sub'; an.textContent = ' ×' + it.c; kopf.appendChild(an); }
      (it.lore || []).forEach(function (zl) { kopf.appendChild(document.createElement('br')); kopf.appendChild(motdNodes(zl)); });
      if (it.e) { var v = document.createElement('div'); v.className = 'sub'; v.textContent = 'verzaubert'; kopf.appendChild(v); }
      var idz = document.createElement('div'); idz.className = 'sub'; idz.textContent = 'minecraft:' + it.id; kopf.appendChild(idz);
      tip.appendChild(kopf);
    }
    if (kl) {
      var akt = document.createElement('div');
      akt.className = 'chat-tip-akt';
      var titel = { run_command: 'Befehl', suggest_command: 'Vorschlag', open_url: 'Link', copy_to_clipboard: 'Kopieren' }[kl.a] || 'Klick';
      var wert = document.createElement('code');
      wert.textContent = kl.v;
      var lab = document.createElement('span');
      lab.className = 'sub';
      lab.textContent = titel + ': ';
      akt.appendChild(lab);
      akt.appendChild(wert);
      if (mitAktionen) {
        var knopf = document.createElement(kl.a === 'open_url' ? 'a' : 'button');
        knopf.className = 'small';
        if (kl.a === 'open_url') { knopf.href = kl.v; knopf.target = '_blank'; knopf.rel = 'noopener noreferrer'; knopf.textContent = 'Öffnen ↗'; }
        else if (kl.a === 'run_command') knopf.textContent = '▶ Als ' + l.bot + ' ausführen';
        else if (kl.a === 'suggest_command') knopf.textContent = 'Ins Chatfeld';
        else knopf.textContent = 'Kopieren';
        knopf.setAttribute('data-aktion', kl.a);
        knopf.setAttribute('data-wert', kl.v);
        knopf.setAttribute('data-bot', l.bot);
        akt.appendChild(document.createElement('br'));
        akt.appendChild(knopf);
      } else if (!('ontouchstart' in window)) {
        var hinweis = document.createElement('div');
        hinweis.className = 'sub';
        hinweis.textContent = 'Klicken für Aktion';
        akt.appendChild(hinweis);
      }
      tip.appendChild(akt);
    }
    if (!tip.firstChild) return false;
    tip.style.display = 'block';
    return true;
  }

  function chatTipSetzen(x, y) {
    var tip = chatTipEl();
    var links = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, x + 12));
    var oben = y - tip.offsetHeight - 12;
    if (oben < 8) oben = Math.min(window.innerHeight - tip.offsetHeight - 8, y + 16);
    tip.style.left = links + 'px';
    tip.style.top = Math.max(8, oben) + 'px';
  }

  function chatTipWeg() {
    chatTipFest = false; chatTipSpan = null;
    if (chatTip) { chatTip.style.display = 'none'; chatTip.classList.remove('fest'); }
  }

  function chatTipAktion(e) {
    var b = e.target.closest('[data-aktion]');
    if (!b) return;
    var a = b.getAttribute('data-aktion'), v = b.getAttribute('data-wert');
    if (a === 'open_url') { setTimeout(chatTipWeg, 0); return; }
    e.preventDefault();
    if (a === 'run_command') {
      fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: b.getAttribute('data-bot'), message: v }) })
        .then(function (r) { return r.json(); }).then(function (d) { if (d && d.error) alert(d.error); });
    } else if (a === 'suggest_command') {
      var inp = document.getElementById('chatInput');
      if (inp) { inp.value = v; inp.focus(); }
    } else if (navigator.clipboard) navigator.clipboard.writeText(v).catch(function () {});
    chatTipWeg();
  }

  // PC: drüberfahren zeigt das Popup, klicken öffnet es mit Aktionen
  chatlogEl.addEventListener('mouseover', function (e) {
    if (chatTipFest) return;
    var sp = e.target.closest('.chat-hov');
    if (!sp) return;
    if (chatTipFuellen(sp, false)) { chatTipSpan = sp; chatTipSetzen(e.clientX, e.clientY); }
  });
  chatlogEl.addEventListener('mousemove', function (e) {
    if (!chatTipFest && chatTipSpan && e.target.closest('.chat-hov') === chatTipSpan) chatTipSetzen(e.clientX, e.clientY);
  });
  chatlogEl.addEventListener('mouseout', function (e) {
    if (chatTipFest) return;
    var sp = e.target.closest('.chat-hov');
    if (sp && (!e.relatedTarget || !sp.contains(e.relatedTarget))) chatTipWeg();
  });
  // Klick/Tippen: Popup festhalten (am Handy der einzige Weg)
  chatlogEl.addEventListener('click', function (e) {
    var sp = e.target.closest('.chat-hov');
    if (!sp) return;
    e.preventDefault();
    if (chatTipFest && chatTipSpan === sp) { chatTipWeg(); return; }
    if (chatTipFuellen(sp, true)) {
      chatTipFest = true; chatTipSpan = sp;
      chatTip.classList.add('fest');
      chatTipSetzen(e.clientX, e.clientY);
    }
  });
  document.addEventListener('click', function (e) {
    if (chatTipFest && !e.target.closest('.chat-tip') && !e.target.closest('.chat-hov')) chatTipWeg();
  });
  chatlogEl.addEventListener('scroll', function () { if (!chatTipFest) chatTipWeg(); });

  function updateChatPlaceholder() {
    var ph = chatlogEl.querySelector('.chat-off');
    var visible = lines.some(lineMatches);
    if (!visible && !ph) {
      ph = document.createElement('div');
      ph.className = 'chat-off';
      chatlogEl.appendChild(ph);
    }
    if (ph) {
      if (visible) ph.remove();
      else ph.textContent = chatActive ? 'Noch keine Nachrichten.' : 'Kein Account online – starte einen Account, um den Chat zu sehen.';
    }
  }

  function renderChat() {
    chatlogEl.innerHTML = '';
    lines.filter(lineMatches).forEach(function (l) { chatlogEl.appendChild(lineEl(l)); });
    chatlogEl.scrollTop = chatlogEl.scrollHeight;
    updateChatPlaceholder();
  }

  function pushLine(l) {
    lines.push(l);
    if (lines.length > 500) lines.shift();
    if (!lineMatches(l)) return;
    var ph = chatlogEl.querySelector('.chat-off');
    if (ph) ph.remove();
    var atBottom = chatlogEl.scrollHeight - chatlogEl.scrollTop - chatlogEl.clientHeight < 40;
    chatlogEl.appendChild(lineEl(l));
    while (chatlogEl.children.length > 500) chatlogEl.removeChild(chatlogEl.firstChild);
    if (atBottom) chatlogEl.scrollTop = chatlogEl.scrollHeight;
  }

  chatSearch.addEventListener('input', renderChat);

  // Farben an/aus merken (gilt nur für diesen Browser)
  function farbenAnwenden() {
    chatlogEl.classList.toggle('mc-colors', farbenAn);
    colorBtn.style.opacity = farbenAn ? '1' : '.45';
    colorBtn.title = farbenAn ? 'Serverfarben ausschalten' : 'Serverfarben einschalten';
  }

  colorBtn.addEventListener('click', function () {
    farbenAn = !farbenAn;
    try { localStorage.setItem('mcColors', farbenAn ? '1' : '0'); } catch (e) {}
    farbenAnwenden();
    renderChat();
  });

  farbenAnwenden();

  document.getElementById('exportChatBtn').addEventListener('click', function () {
    var text = lines.map(function (l) { return '[' + new Date(l.t).toLocaleString() + '] ' + l.text; }).join('\n');
    var url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    var a = document.createElement('a');
    a.href = url;
    a.download = 'chat-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  });

  // ---------------- Steuerung ----------------
  function holdButton(id, control) {
    var el = document.getElementById(id);
    var held = null, iv = null;

    function send(on) {
      controlPost('/api/control/' + encodeURIComponent(held) + '/state', { control: control, state: on });
    }
    function press(e) {
      e.preventDefault();
      if (held) return;
      held = controlAccountSelect.value;
      if (!held) { showControlMsg('Bitte zuerst einen Account auswählen.', true); return; }
      el.classList.add('active');
      send(true);
      iv = setInterval(function () { send(true); }, 1500);
    }
    function release() {
      if (!held) return;
      clearInterval(iv);
      el.classList.remove('active');
      send(false);
      held = null;
    }
    el.addEventListener('pointerdown', press);
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (ev) { el.addEventListener(ev, release); });
    window.addEventListener('blur', release);
  }

  holdButton('ctrlForward', 'forward');
  holdButton('ctrlBack', 'back');
  holdButton('ctrlLeft', 'left');
  holdButton('ctrlRight', 'right');
  holdButton('ctrlJump', 'jump');
  // Wie im Spiel: Schleichen ist gehalten, kein Umschalter
  holdButton('ctrlSneak', 'sneak');

  function action(id, name) {
    document.getElementById(id).addEventListener('click', function () {
      var u = controlAccountSelect.value;
      if (!u) { showControlMsg('Bitte zuerst einen Account auswählen.', true); return; }
      controlPost('/api/control/' + encodeURIComponent(u) + '/action', { action: name });
    });
  }
  action('ctrlDismount', 'dismount');
  action('ctrlLeftclick', 'leftclick');
  action('ctrlRightclick', 'rightclick');
  action('ctrlDrop', 'drop');
  action('ctrlDropAll', 'dropall');

  for (var i = 0; i < 9; i++) {
    (function (slot) {
      var b = document.createElement('button');
      b.className = 'hotbar-btn ctrl-btn';
      b.textContent = String(slot + 1);
      b.addEventListener('click', function () {
        var u = controlAccountSelect.value;
        if (!u) { showControlMsg('Bitte zuerst einen Account auswählen.', true); return; }
        controlPost('/api/control/' + encodeURIComponent(u) + '/action', { action: 'hotbar', slot: slot });
      });
      hotbarRow.appendChild(b);
    })(i);
  }
  controlAccountSelect.addEventListener('change', function () {
    updateHotbar();
    updateAvatar();
    showDetailsMsg('Details werden geladen …');
    updateDetails();
  });

  // ---------------- Socket / Session ----------------
  socket.on('chathistory', function (h) { lines = Array.isArray(h) ? h : []; renderChat(); });
  socket.on('chatline', pushLine);
  ['connect', 'status', 'accounts', 'auth', 'bot:online', 'bot:offline', 'bot:kicked', 'bot:error', 'bot:death']
    .forEach(function (ev) { socket.on(ev, scheduleRefresh); });

  // Stichwortliste kann auch von einem zweiten Browserfenster geändert werden
  socket.on('discordCleanup', function (d) {
    var info = document.getElementById('discordCleanupInfo');
    if (info && d && d.text) info.textContent = d.text;
  });
  socket.on('alerts', function (d) { if (d && d.alerts) renderAlertList(d.alerts); if (d && d.ignore) renderAlertIgnore(d.ignore); });
  socket.on('connect_error', function (err) {
    if (err && err.message === 'unauthorized') window.location.href = '/login';
  });

  // Session abgelaufen -> zurueck zum Login
  var origFetch = window.fetch.bind(window);
  window.fetch = function () {
    return origFetch.apply(null, arguments).then(function (res) {
      if (res.status === 401) window.location.href = '/login';
      return res;
    });
  };

  // Abmelden-Button
  var picker = document.querySelector('.picker-group');
  if (picker) {
    var out = document.createElement('button');
    out.className = 'small ghost';
    out.textContent = 'Abmelden';
    out.addEventListener('click', function () {
      origFetch('/api/logout', { method: 'POST' }).finally(function () { window.location.href = '/login'; });
    });
    picker.appendChild(out);
  }

  loadAccounts();
})();
</script>

<!--ADMIN_SCRIPT-->
<script>
// ---------- Dashboard: Karten frei platzieren, Größe ändern, einklappen ----------
// Alles wird pro Browser gespeichert.
(function () {
  function lade(key) { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; } }
  function merke(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) {} }

  var ME = window.PANEL_ME || {};
  var zu = lade('foldedCards') || {};

  var SVG = {
    menue: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
    auge: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    fenster: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M20 4l-8 8"/><path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/></svg>'
  };
  // Modul allein in eigenem Fenster? (?modul=<Schlüssel>)
  var nurModul = null;
  try { nurModul = new URLSearchParams(location.search).get('modul'); } catch (e) {}
  if (nurModul) document.body.classList.add('popout');

  // ---------- Steuerung aufteilen: Bewegung / Bot-Werte / Inventar ----------
  (function () {
    var h = [].slice.call(document.querySelectorAll('.card h2')).filter(function (x) { return x.firstChild && String(x.firstChild.textContent).trim() === 'Steuerung'; })[0];
    var karte = h && h.closest('.card');
    var box = document.getElementById('detailsBox'), inv = document.getElementById('detailsInv');
    if (!karte || !box || !inv) return;
    var geteilt = lade('steuerungGeteilt') === true;
    var tk = document.createElement('button');
    tk.className = 'small ghost';
    tk.style.cssText = 'margin-left:10px;font-size:12px;padding:3px 9px;';
    tk.textContent = geteilt ? 'Zusammenfügen' : 'Aufteilen';
    tk.title = geteilt ? 'Bot-Werte und Inventar wieder in diese Karte holen' : 'Bot-Werte und Inventar als eigene Module, die du frei hinstellen kannst';
    tk.addEventListener('click', function (e) { e.stopPropagation(); merke('steuerungGeteilt', !geteilt); location.reload(); });
    h.appendChild(tk);
    if (!geteilt) return;
    var neu = function (titel, key) {
      var c = document.createElement('div');
      c.className = 'card steuer-teil';
      c.setAttribute('data-fold', key);
      c.innerHTML = '<h2>' + titel + '</h2><div class="modul-bot"></div>';
      return c;
    };
    var werte = neu('Bot-Werte', 'steuer-werte'), invKarte = neu('Inventar', 'steuer-inventar');
    var invBox = document.createElement('div');
    invBox.className = 'details-box';
    invBox.appendChild(inv);
    inv.style.marginTop = '0'; inv.style.borderTop = 'none'; inv.style.paddingTop = '0';
    werte.appendChild(box);
    invKarte.appendChild(invBox);
    karte.parentNode.insertBefore(invKarte, karte.nextSibling);
    karte.parentNode.insertBefore(werte, karte.nextSibling);
    var sel = document.getElementById('controlAccountSelect');
    var bot = function () {
      var o = sel && sel.selectedOptions && sel.selectedOptions[0];
      var t = o && o.value ? o.textContent : '';
      document.querySelectorAll('.steuer-teil .modul-bot').forEach(function (el) { el.textContent = t ? 'Bot: ' + t : 'Kein Account – in „Steuerung“ einen wählen.'; });
    };
    if (sel) sel.addEventListener('change', bot);
    setInterval(bot, 3000);
    setTimeout(bot, 500);
  })();

  // ---------- Verwaltung als Seitenfenster rechts (nur Admins) ----------
  var drawer = document.getElementById('verwDrawer');
  var vGrid = document.getElementById('verwaltungGrid');
  document.querySelectorAll('.card.admin-only').forEach(function (c) {
    if (vGrid && ME.admin) vGrid.appendChild(c); else c.remove();
  });
  // Einrichtungs-Karten (Account hinzufügen usw.) gehoeren bei Admins in die
  // Verwaltung - alle anderen behalten sie auf der Hauptseite
  if (vGrid && ME.admin) {
    [].slice.call(document.querySelectorAll('.card.verw-card')).reverse().forEach(function (c) {
      vGrid.insertBefore(c, vGrid.firstChild);
    });
  }

  function drawerSetzen(offen, gross) {
    if (!drawer) return;
    document.body.classList.toggle('verw-open', !!offen);
    document.body.classList.toggle('verw-max', !!offen && !!gross);
    var mx = document.getElementById('verwMax');
    if (mx) { mx.textContent = gross ? '⤡' : '⤢'; mx.title = gross ? 'Kleiner machen' : 'Groß machen'; }
    merke('verwDrawer', { offen: !!offen, gross: !!gross });
    if (offen && typeof window.verwaltungGeoeffnet === 'function') window.verwaltungGeoeffnet();
    setTimeout(neuZeichnen, 260);
  }

  // ---------- Kopfzeile ----------
  var pick = document.querySelector('.picker-group');
  var reihe = document.createElement('div');
  reihe.className = 'hdr-btns';
  if (pick) {
    [].slice.call(pick.children).forEach(function (c) { if (c.tagName === 'BUTTON') reihe.appendChild(c); });
    pick.appendChild(reihe);
  }
  function knopf(text, titel, fn, vorne) {
    var b = document.createElement('button');
    b.className = 'small ghost';
    b.textContent = text;
    if (titel) b.title = titel;
    b.addEventListener('click', fn);
    if (vorne) reihe.insertBefore(b, reihe.firstChild); else reihe.appendChild(b);
    return b;
  }

  if (pick && ME.name) {
    var wer = document.createElement('div');
    wer.className = 'me-box';
    wer.innerHTML = '<span class="sub">Angemeldet als</span> <b></b>' + (ME.admin ? ' <span class="me-badge">Admin</span>' : '');
    wer.querySelector('b').textContent = ME.name;
    pick.insertBefore(wer, pick.firstChild);

    knopf('Passwort ändern', '', function () {
      var alt = prompt('Aktuelles Passwort:');
      if (!alt) return;
      var neu = prompt('Neues Passwort (mind. 8 Zeichen):');
      if (!neu) return;
      if (prompt('Neues Passwort wiederholen:') !== neu) { alert('Die Passwörter sind nicht gleich.'); return; }
      fetch('/api/me/password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ old: alt, password: neu }) })
        .then(function (r) { return r.json(); })
        .then(function (d) { alert(d && d.ok ? 'Passwort geändert.' : (d && d.error) || 'Fehler'); });
    });

    var spar = false;
    try { spar = localStorage.getItem('panelSparmodus') === '1'; } catch (e) {}
    var sparKnopf = knopf('', 'Animationen ausschalten - spart CPU, z.B. auf schwachen PCs oder über Fernsteuerung', function () {
      spar = !spar; setzSpar();
    });
    var setzSpar = function () {
      document.body.classList.toggle('sparmodus', spar);
      sparKnopf.textContent = spar ? '⚡ Sparmodus an' : '⚡ Sparmodus';
      try { localStorage.setItem('panelSparmodus', spar ? '1' : '0'); } catch (e) {}
    };
    setzSpar();

    knopf('Layout zurücksetzen', 'Alle Karten wieder an ihren Standardplatz und in Standardgröße', function () {
      if (!confirm('Anordnung, Größen und eingeklappte Karten zurücksetzen? (gilt für alle deine Geräte)')) return;
      try { ['panelLayout2', 'panelLayout', 'foldedCards'].forEach(function (k) { localStorage.removeItem(k); }); } catch (e) {}
      location.reload();
    }, true);

    if (drawer) {
      var vk = knopf('⚙️ Verwaltung', 'Verwaltung rechts ein-/ausblenden', function () {
        drawerSetzen(!document.body.classList.contains('verw-open'), false);
      }, true);
      vk.classList.remove('ghost');
    }
  }

  // ---------- 📰 Neu und ❓ Hilfe ----------
  if (pick) {
    var hm = { daten: null, modus: '' };
    var hmEsc = function (t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
    var hmInline = function (t) { return hmEsc(t).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/\x60([^\x60]+)\x60/g, '<code>$1</code>'); };
    // Mini-Format: Absätze, "- " Listen, **fett**, \x60code\x60, {{bild:datei|Text}}
    var hmText = function (t) {
      return String(t || '').split(/\n\s*\n/).map(function (block) {
        var b = block.trim();
        var m = /^\{\{bild:([a-z0-9-]+\.(?:jpg|png|webp))\|([^}]*)\}\}$/.exec(b);
        if (m) return '<figure class="hm-bild"><img loading="lazy" src="/hilfe-bilder/' + m[1] + '" alt="' + hmEsc(m[2]) + '"><figcaption>' + hmEsc(m[2]) + '</figcaption></figure>';
        var out = '', liste = [], absatz = [];
        var fertig = function () {
          if (absatz.length) { out += '<p>' + absatz.map(hmInline).join('<br>') + '</p>'; absatz = []; }
          if (liste.length) { out += '<ul>' + liste.map(function (z) { return '<li>' + hmInline(z) + '</li>'; }).join('') + '</ul>'; liste = []; }
        };
        b.split('\n').forEach(function (z) {
          z = z.trim();
          if (/^- /.test(z)) { if (absatz.length) fertig(); liste.push(z.slice(2)); }
          else { if (liste.length) fertig(); absatz.push(z); }
        });
        fertig();
        return out;
      }).join('');
    };

    var ov = document.createElement('div');
    ov.className = 'hm-overlay';
    ov.hidden = true;
    ov.innerHTML = '<div class="hm-box" role="dialog" aria-modal="true">' +
      '<div class="hm-kopf"><h3 id="hmTitel"></h3><input id="hmSuche" placeholder="Hilfe durchsuchen …" autocomplete="off">' +
      '<button class="icon-btn ghost" id="hmZu" title="Schließen">✕</button></div>' +
      '<div class="hm-inhalt" id="hmInhalt"></div><div class="hm-fuss" id="hmFuss"></div></div>';
    document.body.appendChild(ov);
    var hmInhalt = ov.querySelector('#hmInhalt'), hmSuche = ov.querySelector('#hmSuche'), hmFuss = ov.querySelector('#hmFuss');

    var neuKnopf = knopf('📰 Neu', 'Was ist neu?', function () { hmOeffnen('neu'); }, true);
    var hilfeKnopf = knopf('❓ Hilfe', 'Alles erklärt – mit Bildern', function () { hmOeffnen('hilfe'); }, true);

    var neuesteId = function () { return hm.daten && hm.daten.neuigkeiten[0] ? hm.daten.neuigkeiten[0].id : ''; };
    var gesehen = function () { try { return localStorage.getItem('neuGesehen') || ''; } catch (e) { return ''; } };
    var punktSetzen = function () { neuKnopf.classList.toggle('hat-neu', !!neuesteId() && neuesteId() !== gesehen()); };

    var hmZeichnen = function () {
      var d = hm.daten;
      if (!d) { hmInhalt.innerHTML = '<div class="hm-leer">Wird geladen …</div>'; return; }
      if (hm.modus === 'neu') {
        ov.querySelector('#hmTitel').textContent = '📰 Was ist neu?';
        hmSuche.style.display = 'none';
        hmInhalt.innerHTML = d.neuigkeiten.length ? d.neuigkeiten.map(function (n, i) {
          return '<details' + (i === 0 || n.id > gesehen() ? ' open' : '') + '><summary>' + hmEsc(n.titel) + ' <span class="hm-datum">' + hmEsc(n.datum) + '</span></summary>' +
            '<div class="hm-text"><ul>' + n.punkte.map(function (p) { return '<li>' + hmInline(p.text) + '</li>'; }).join('') + '</ul></div></details>';
        }).join('') : '<div class="hm-leer">Noch keine Neuigkeiten.</div>';
        hmFuss.innerHTML = '<button class="small ghost" data-hm="hilfe">❓ Zur Hilfe</button><button class="small" data-hm="zu">Alles klar</button>';
      } else {
        ov.querySelector('#hmTitel').textContent = '❓ Hilfe';
        hmSuche.style.display = '';
        var q = hmSuche.value.trim().toLowerCase();
        var liste = d.hilfe.filter(function (h) { return !q || (h.titel + ' ' + h.text).toLowerCase().indexOf(q) >= 0; });
        hmInhalt.innerHTML = liste.length ? liste.map(function (h) {
          return '<details data-hilfe="' + hmEsc(h.id) + '"' + (q ? ' open' : '') + '><summary><span>' + hmEsc(h.icon || '') + '</span> ' + hmEsc(h.titel) + '</summary>' +
            '<div class="hm-text">' + hmText(h.text) + '</div></details>';
        }).join('') : '<div class="hm-leer">Nichts gefunden zu „' + hmEsc(q) + '“.</div>';
        hmFuss.innerHTML = '<button class="small ghost" data-hm="auf">Alle aufklappen</button><button class="small ghost" data-hm="einklappen">Alle zuklappen</button>' +
          '<button class="small ghost" data-hm="neu">📰 Neuigkeiten</button><button class="small" data-hm="zu">Schließen</button>';
      }
    };

    var hmLaden = function () {
      return fetch('/api/hilfe').then(function (r) { return r.json(); }).then(function (d) {
        if (d && d.ok) { hm.daten = d; punktSetzen(); }
        return hm.daten;
      }).catch(function () { return null; });
    };

    var hmOeffnen = function (modus) {
      hm.modus = modus;
      ov.hidden = false;
      document.body.style.overflow = 'hidden';
      hmZeichnen();
      if (!hm.daten) hmLaden().then(hmZeichnen);
      if (modus === 'hilfe') setTimeout(function () { if (window.innerWidth > 700) hmSuche.focus(); }, 50);
    };
    var hmSchliessen = function () {
      if (hm.modus === 'neu' && neuesteId()) { try { localStorage.setItem('neuGesehen', neuesteId()); } catch (e) {} }
      ov.hidden = true;
      document.body.style.overflow = '';
      punktSetzen();
    };

    ov.addEventListener('click', function (e) {
      if (e.target === ov) { hmSchliessen(); return; }
      if (e.target.closest('#hmZu')) { hmSchliessen(); return; }
      var img = e.target.closest('.hm-bild img');
      if (img) {
        var g = document.createElement('div');
        g.className = 'hm-gross';
        g.innerHTML = '<img src="' + img.getAttribute('src') + '" alt="">';
        g.addEventListener('click', function () { g.remove(); });
        document.body.appendChild(g);
        return;
      }
      var b = e.target.closest('[data-hm]');
      if (!b) return;
      var a = b.getAttribute('data-hm');
      if (a === 'zu') hmSchliessen();
      else if (a === 'hilfe' || a === 'neu') {
        if (hm.modus === 'neu' && neuesteId()) { try { localStorage.setItem('neuGesehen', neuesteId()); } catch (x) {} punktSetzen(); }
        hm.modus = a; hmZeichnen(); hmInhalt.scrollTop = 0;
      } else if (a === 'auf' || a === 'einklappen') hmInhalt.querySelectorAll('details').forEach(function (x) { x.open = a === 'auf'; });
    });
    hmSuche.addEventListener('input', hmZeichnen);
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      var g = document.querySelector('.hm-gross');
      if (g) { g.remove(); return; }
      if (!ov.hidden) hmSchliessen();
    });

    // Nach einem Update: Neuigkeiten einmal von selbst zeigen
    hmLaden().then(function () {
      if (neuesteId() && neuesteId() !== gesehen() && !nurModul) setTimeout(function () { if (ov.hidden) hmOeffnen('neu'); }, 900);
    });
  }

  // ---------- ☰-Menü: Kopfzeile nur mit Titel und Servern, alles andere hier ----------
  var menue = null, menueAnsicht = null, menueAusGruppe = null;
  var topBar = document.querySelector('.top-bar');
  if (topBar && pick && !nurModul) {
    topBar.classList.add('app-kopf');
    if (topBar.firstElementChild) topBar.firstElementChild.classList.add('kopf-links');
    var mk = document.createElement('button');
    mk.className = 'small ghost menue-knopf';
    mk.title = 'Menü';
    mk.setAttribute('aria-label', 'Menü');
    mk.innerHTML = SVG.menue;
    topBar.appendChild(mk);
    menue = document.createElement('div');
    menue.className = 'menue';
    menue.hidden = true;
    document.body.appendChild(menue);
    var gruppe = function (titel) {
      var g = document.createElement('div');
      g.className = 'menue-gruppe';
      if (titel) g.innerHTML = '<div class="menue-titel">' + titel + '</div>';
      menue.appendChild(g);
      return g;
    };
    var gWer = gruppe(''), gNav = gruppe('Panel');
    menueAnsicht = gruppe('Ansicht');
    menueAusGruppe = gruppe('Ausgeblendete Module');
    var gKonto = gruppe('Konto');
    var meBox = pick.querySelector('.me-box');
    if (meBox) gWer.appendChild(meBox); else gWer.remove();
    [].slice.call(pick.querySelectorAll('.theme-picker')).forEach(function (t) {
      var l = t.querySelector('label'); if (l) l.textContent = l.textContent.replace(/:\s*$/, '');
      menueAnsicht.appendChild(t);
    });
    var reihenfolge = ['Verwaltung', 'Hilfe', 'Neu'];
    [].slice.call(reihe.querySelectorAll('button')).sort(function (a, b) {
      var ia = reihenfolge.findIndex(function (w) { return a.textContent.indexOf(w) >= 0; });
      var ib = reihenfolge.findIndex(function (w) { return b.textContent.indexOf(w) >= 0; });
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    }).forEach(function (b) {
      var t = b.textContent;
      // Einheitlich mit Symbol
      if (t === 'Layout zurücksetzen') b.textContent = '↺ Layout zurücksetzen';
      else if (t === 'Passwort ändern') b.textContent = '🔑 Passwort ändern';
      else if (t === 'Abmelden') b.textContent = '🚪 Abmelden';
      t = b.textContent;
      var ziel = /Verwaltung|Hilfe|Neu/.test(t) ? gNav : /Abmelden|Passwort/.test(t) ? gKonto : menueAnsicht;
      b.classList.remove('ghost');
      ziel.appendChild(b);
      b.addEventListener('click', function () { if (!/Sparmodus|Extras/.test(b.textContent)) menueZu(); });
    });
    pick.style.display = 'none';
    var menueZu = function () { menue.hidden = true; };
    mk.addEventListener('click', function (e) {
      e.stopPropagation();
      if (!menue.hidden) { menueZu(); return; }
      if (typeof window.panelModulMenue === 'function') window.panelModulMenue(menueAusGruppe);
      var r = mk.getBoundingClientRect();
      menue.style.top = Math.round(r.bottom + 8) + 'px';
      menue.hidden = false;
    });
    document.addEventListener('click', function (e) { if (!menue.hidden && !menue.contains(e.target) && !mk.contains(e.target)) menueZu(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') menueZu(); });
    // Roter Punkt bei Neuigkeiten auch am ☰
    if (typeof neuKnopf !== 'undefined' && neuKnopf && window.MutationObserver) {
      var punkt = function () { mk.classList.toggle('hat-neu', neuKnopf.classList.contains('hat-neu')); };
      new MutationObserver(punkt).observe(neuKnopf, { attributes: true, attributeFilter: ['class'] });
      punkt();
    }
  }


  if (drawer) {
    document.getElementById('verwClose').addEventListener('click', function () { drawerSetzen(false, false); });
    document.getElementById('verwMax').addEventListener('click', function () {
      drawerSetzen(true, !document.body.classList.contains('verw-max'));
    });
    var dz = lade('verwDrawer');
    if (dz && dz.offen) drawerSetzen(true, dz.gross);
  }

  // ---------- Karten vorbereiten (Einklappen) ----------
  var cards = {};
  function kopf(card) {
    for (var i = 0; i < card.children.length; i++) {
      var c = card.children[i];
      if (c.tagName === 'H2' || (c.querySelector && c.querySelector('h2'))) return c;
    }
    return null;
  }

  document.querySelectorAll('.card').forEach(function (card) {
    var head = kopf(card);
    if (!head) return;
    var h2 = head.tagName === 'H2' ? head : head.querySelector('h2');
    var key = card.getAttribute('data-fold') || card.id || (h2.firstChild ? String(h2.firstChild.textContent || '').trim() : '');
    if (!key) return;
    card.setAttribute('data-key', key);
    cards[key] = card;

    head.classList.add('fold-head');
    var chev = document.createElement('span');
    chev.className = 'fold-chev';
    chev.textContent = '▾';
    h2.appendChild(chev);
    h2.title = 'Ein-/Ausklappen';
    if (zu[key]) card.classList.add('folded');

    h2.addEventListener('click', function (e) {
      if (e.target.closest('button, select, input, a, .dash-tools')) return;
      var jetzt = !card.classList.contains('folded');
      card.classList.toggle('folded', jetzt);
      if (jetzt) zu[key] = 1; else delete zu[key];
      merke('foldedCards', zu);
      setTimeout(neuZeichnen, 0);
      if (!jetzt) window.dispatchEvent(new Event('resize'));
    });
  });

  // ---------- Raster ----------
  var layout = document.querySelector('.layout');
  if (!layout) return;

  var COLS = 12, ROW = 8, GAP = 12, MINZ = 0.5;
  var dash = document.createElement('div');
  dash.className = 'dash';
  layout.parentNode.insertBefore(dash, layout);

  // Gesamtgroesse aller Karten (pro Geraet gespeichert)
  var DZ = 0.9;
  try { var dzs = parseFloat(localStorage.getItem('panelZoom')); if (dzs >= 0.6 && dzs <= 1.2) DZ = dzs; } catch (e) {}
  function dzAnwenden() { dash.style.zoom = DZ === 1 ? '' : String(DZ); }
  dzAnwenden();
  var dzBox = document.createElement('label');
  dzBox.className = 'dash-size-box';
  dzBox.title = 'Größe aller Karten';
  dzBox.innerHTML = 'Größe <input type="range" min="60" max="120" step="5"> <b></b>';
  var dzIn = dzBox.querySelector('input'), dzTxt = dzBox.querySelector('b');
  dzIn.value = String(Math.round(DZ * 100));
  dzTxt.textContent = dzIn.value + '%';
  dzIn.addEventListener('input', function () {
    DZ = parseInt(dzIn.value, 10) / 100;
    dzTxt.textContent = dzIn.value + '%';
    dzAnwenden();
    try { localStorage.setItem('panelZoom', String(DZ)); } catch (e) {}
    neuZeichnen();
  });
  if (menueAnsicht) menueAnsicht.insertBefore(dzBox, menueAnsicht.querySelector('button')); else if (reihe.parentNode) reihe.insertBefore(dzBox, reihe.firstChild);

  // Standard-Anordnung aus dem bisherigen Aufbau: links schmal, rechts breit
  var items = [];
  var links = layout.children[0], rechts = layout.children[1];
  function sammle(col, x, w) {
    if (!col) return;
    var halbX = 0;
    [].slice.call(col.querySelectorAll('.card')).forEach(function (c) {
      if (!c.getAttribute('data-key') || c.closest('#verwDrawer')) return;
      var halb = !!c.closest('.cat-control-row, .split-row') || c.classList.contains('dash-half');
      var it = { el: c, key: c.getAttribute('data-key'), x: x, y: 9999 + items.length, w: w, h: 20, auto: true };
      if (halb && w === 8) { it.w = 4; it.x = x + halbX; halbX = halbX ? 0 : 4; } else halbX = 0;
      items.push(it);
    });
  }
  sammle(links, 0, 4);
  sammle(rechts, 4, 8);
  items.forEach(function (it) { dash.appendChild(it.el); it.el.classList.add('dash-item'); });
  layout.remove();

  // Gespeicherte Anordnung anwenden
  var saved = lade('panelLayout2');
  if (saved && saved.items) {
    items.forEach(function (it) {
      var s = saved.items[it.key];
      if (!s) return;
      it.x = s.x; it.y = s.y; it.w = s.w; it.h = s.h; it.auto = s.auto !== false;
    });
  }

  // Werkzeuge an jeder Karte: verschieben + Groesse
  items.forEach(function (it) {
    var head = kopf(it.el);
    var tools = document.createElement('span');
    tools.className = 'dash-tools';
    tools.innerHTML = '<span class="dash-ico nur-pc" data-modul-fenster title="In eigenem Fenster öffnen (z.B. auf dem zweiten Bildschirm)">' + SVG.fenster + '</span>' +
      '<span class="dash-ico" data-modul-aus title="Ausblenden – wieder einblenden über ☰">' + SVG.auge + '</span>' +
      '<span class="dash-grip" title="Ziehen zum Verschieben">⠿</span>';
    if (head && head.tagName !== 'H2' && head.querySelector('h2')) {
      // Kopf mit Knöpfen (Accounts, Chat ...): Werkzeuge direkt hinter den Titel
      var hh = head.querySelector('h2');
      hh.parentNode.insertBefore(tools, hh.nextSibling);
      head.classList.add('mit-werkzeug');
    } else if (head) head.appendChild(tools);
    var rs = document.createElement('div');
    rs.className = 'dash-resize';
    rs.title = 'Ziehen = Größe ändern · Doppelklick = Größe automatisch';
    it.el.appendChild(rs);
  });

  function speichern() {
    // Auf Handy/iPad hochkant (eine Spalte) die Anordnung vom PC nicht ueberschreiben
    if (mobil || nurModul) return;
    var o = { v: 2, items: {} };
    items.forEach(function (it) { o.items[it.key] = { x: it.x, y: it.y, w: it.w, h: it.h, auto: it.auto }; });
    merke('panelLayout2', o);
  }

  function sichtbar(it) { return getComputedStyle(it.el).display !== 'none'; }
  function ueberlappt(a, b) { return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h; }

  // Hoehe automatisch an den Inhalt anpassen (eingeklappte Karten immer)
  function hoeheMessen(it) {
    if (!(it.auto || it.el.classList.contains('folded'))) return;
    it.el.classList.add('dash-measure');
    var px = it.el.offsetHeight;
    it.el.classList.remove('dash-measure');
    it.hEff = Math.max(4, Math.ceil((px + GAP) / ROW));
  }

  // Inhalt so weit verkleinern, dass er in die Karte passt:
  // Breite immer, Hoehe nur bei Karten mit selbst gezogener Groesse
  function zSetzen(it, z) {
    it.z = z;
    if (z >= 1) it.el.style.removeProperty('--z'); else it.el.style.setProperty('--z', String(z));
  }
  function passt(it, z, zielH) {
    var el = it.el;
    zSetzen(it, z);
    el.classList.add('dash-measure');
    var ok = el.offsetHeight <= zielH && el.scrollWidth <= el.clientWidth + 2;
    el.classList.remove('dash-measure');
    return ok;
  }
  function suche(it, lo, hi, zielH) {
    for (var i = 0; i < 5; i++) {
      var m = (lo + hi) / 2;
      if (passt(it, m, zielH)) lo = m; else hi = m;
    }
    return Math.max(MINZ, Math.floor(lo * 50) / 50);
  }
  function zoomAnpassen(it) {
    if (mobil || it.el.classList.contains('folded')) { if (it.z !== 1) zSetzen(it, 1); return; }
    var zielH = it.auto ? 1e9 : it.h * ROW - GAP;
    var cur = it.z || 1, z;
    if (passt(it, cur, zielH)) {
      if (cur >= 1) z = 1;
      else if (!passt(it, Math.min(1, cur + 0.02), zielH)) z = cur;
      else z = passt(it, 1, zielH) ? 1 : suche(it, cur + 0.02, 1, zielH);
    } else {
      if (passt(it, MINZ, zielH)) z = suche(it, MINZ, cur, zielH);
      else {
        // Noch kleiner geht nicht: Karte bleibt so hoch, dass der Inhalt bei kleinster Stufe passt
        z = MINZ;
        if (!it.auto) {
          it.el.classList.add('dash-measure');
          var px = it.el.offsetHeight;
          it.el.classList.remove('dash-measure');
          it.h = it.hEff = Math.max(it.h, Math.ceil((px + GAP) / ROW));
        }
      }
    }
    zSetzen(it, z);
  }

  // Alle Karten von oben nach unten einsortieren, Luecken werden aufgefuellt
  function anordnen(fest) {
    mobil = window.innerWidth < 900;
    var aktiv = items.filter(sichtbar);
    aktiv.forEach(function (it) {
      it.w = Math.max(2, Math.min(COLS, it.w));
      it.x = Math.max(0, Math.min(COLS - it.w, it.x));
      it.hEff = it.h;
      if (!mobil) it.el.style.gridColumn = (it.x + 1) + ' / span ' + it.w;
      zoomAnpassen(it);
      hoeheMessen(it);
    });
    var platziert = [];
    if (fest) platziert.push({ x: fest.x, y: fest.y, w: fest.w, h: fest.hEff });
    aktiv.slice().sort(function (a, b) { return a.y - b.y || a.x - b.x; }).forEach(function (it) {
      if (it === fest) return;
      var probe = { x: it.x, y: 0, w: it.w, h: it.hEff };
      while (platziert.some(function (p) { return ueberlappt(p, probe); })) probe.y++;
      it.y = probe.y;
      platziert.push(probe);
    });
  }

  var mobil = false;
  function zeichnen() {
    mobil = window.innerWidth < 900;
    dash.classList.toggle('dash-mobil', mobil);
    items.forEach(function (it) {
      if (mobil) { it.el.style.gridColumn = ''; it.el.style.gridRow = ''; it.el.style.order = String(it.y * 20 + it.x); return; }
      it.el.style.order = '';
      it.el.style.gridColumn = (it.x + 1) + ' / span ' + it.w;
      it.el.style.gridRow = (it.y + 1) + ' / span ' + (it.hEff || it.h);
      it.el.classList.toggle('dash-fixed', !it.auto && !it.el.classList.contains('folded'));
    });
  }

  var zeichnenTimer = null;
  function neuZeichnen() {
    clearTimeout(zeichnenTimer);
    zeichnenTimer = setTimeout(function () { if (drag) return; anordnen(null); zeichnen(); }, 30);
  }
  window.dashNeuZeichnen = neuZeichnen;

  // ---------- Module ausblenden / in eigenem Fenster ----------
  var ausgeblendet = lade('panelAusgeblendet') || {};
  function titelVon(it) {
    var h = it.el.querySelector('h2');
    return h ? String(h.firstChild ? h.firstChild.textContent : h.textContent).trim() : it.key;
  }
  function ausgelagertLesen() {
    var o = lade('panelAusgelagert') || {}, jetzt = Date.now(), r = {};
    Object.keys(o).forEach(function (k) { if (k.indexOf('__') !== 0 && jetzt - o[k] < 15000) r[k] = o[k]; });
    return r;
  }
  var ausgelagertStand = '';
  function moduleAnwenden() {
    var aus = nurModul ? {} : ausgelagertLesen();
    ausgelagertStand = Object.keys(aus).sort().join(',');
    items.forEach(function (it) {
      it.el.classList.toggle('modul-aus', !nurModul && !!ausgeblendet[it.key]);
      it.el.classList.toggle('modul-ausgelagert', !!aus[it.key]);
    });
  }
  function modulAusblenden(key, aus) {
    if (aus) ausgeblendet[key] = 1; else delete ausgeblendet[key];
    merke('panelAusgeblendet', ausgeblendet);
    moduleAnwenden();
    neuZeichnen();
    if (menueAusGruppe && menue && !menue.hidden) window.panelModulMenue(menueAusGruppe);
  }
  var fenster = {};
  function modulFenster(it) {
    var r = it.el.getBoundingClientRect();
    var w = Math.max(420, Math.min(1100, Math.round(r.width) + 40)), hh = Math.max(500, Math.min(window.screen.availHeight - 80, Math.round(r.height) + 80));
    var win = window.open('/?modul=' + encodeURIComponent(it.key), 'afkmodul_' + it.key.replace(/[^a-z0-9]/gi, '_'), 'popup=yes,width=' + w + ',height=' + hh);
    if (!win) { alert('Der Browser hat das neue Fenster blockiert. Bitte Pop-ups für diese Seite erlauben.'); return; }
    fenster[it.key] = win;
    var o = lade('panelAusgelagert') || {};
    o[it.key] = Date.now();
    merke('panelAusgelagert', o);
    moduleAnwenden();
    neuZeichnen();
  }
  function modulZurueck(key) {
    var o = lade('panelAusgelagert') || {};
    delete o[key];
    o.__zurueck = key;
    merke('panelAusgelagert', o);
    try { if (fenster[key] && !fenster[key].closed) fenster[key].close(); } catch (e) {}
    moduleAnwenden();
    neuZeichnen();
  }
  dash.addEventListener('click', function (e) {
    var t = e.target.closest('[data-modul-aus], [data-modul-fenster]');
    if (!t) return;
    e.stopPropagation();
    var it = items.filter(function (x) { return x.el === t.closest('.dash-item'); })[0];
    if (!it) return;
    if (t.hasAttribute('data-modul-aus')) modulAusblenden(it.key, true); else modulFenster(it);
  });

  // Einträge für "Ausgeblendete Module" im ☰-Menü
  window.panelModulMenue = function (g) {
    [].slice.call(g.querySelectorAll('.menue-aus, .menue-leer')).forEach(function (x) { x.remove(); });
    var aus = ausgelagertLesen();
    var liste = items.filter(function (it) { return ausgeblendet[it.key] || aus[it.key]; });
    if (!liste.length) {
      var leer = document.createElement('div');
      leer.className = 'menue-leer';
      leer.textContent = 'Alle Module sind sichtbar. Ausblenden geht mit dem Auge oben an jedem Modul.';
      g.appendChild(leer);
      return;
    }
    liste.forEach(function (it) {
      var z = document.createElement('div');
      z.className = 'menue-aus';
      var fen = !!aus[it.key];
      z.innerHTML = '<span></span><button class="small">' + (fen ? 'Zurückholen' : 'Einblenden') + '</button>';
      z.querySelector('span').textContent = (fen ? '↗ ' : '') + titelVon(it);
      z.querySelector('span').title = fen ? 'Ist gerade in einem eigenen Fenster offen' : 'Ausgeblendet';
      z.querySelector('button').addEventListener('click', function (e) {
        e.stopPropagation();
        if (fen) modulZurueck(it.key); else modulAusblenden(it.key, false);
        window.panelModulMenue(g);
      });
      g.appendChild(z);
    });
  };

  if (nurModul) {
    var mod = items.filter(function (it) { return it.key === nurModul; })[0];
    if (mod) {
      mod.el.classList.add('popout-modul');
      document.title = titelVon(mod) + ' – AFK Manager';
    } else {
      document.body.insertAdjacentHTML('afterbegin', '<div class="card" style="margin:20px">Dieses Modul gibt es hier nicht (mehr). Fenster schließen.</div>');
    }
    var puls = function () {
      var o = lade('panelAusgelagert') || {};
      if (o.__zurueck === nurModul) { delete o.__zurueck; merke('panelAusgelagert', o); window.close(); return; }
      o[nurModul] = Date.now();
      merke('panelAusgelagert', o);
    };
    puls();
    setInterval(puls, 4000);
    window.addEventListener('pagehide', function () {
      var o = lade('panelAusgelagert') || {};
      delete o[nurModul];
      merke('panelAusgelagert', o);
    });
  } else {
    // Fenster zu (oder abgestürzt) -> Modul taucht wieder auf
    var pruefen = function () {
      var jetzt = Object.keys(ausgelagertLesen()).sort().join(',');
      if (jetzt !== ausgelagertStand) { moduleAnwenden(); neuZeichnen(); }
    };
    window.addEventListener('storage', function (e) { if (e.key === 'panelAusgelagert') pruefen(); });
    setInterval(pruefen, 5000);
  }
  moduleAnwenden();

  anordnen(null);
  zeichnen();
  speichern();

  // Inhalt waechst/schrumpft (Chat, Inventar ...) -> Hoehe nachziehen
  if (window.ResizeObserver) {
    var ro = new ResizeObserver(function () { if (!drag) neuZeichnen(); });
    items.forEach(function (it) {
      ro.observe(it.el);
      [].slice.call(it.el.children).forEach(function (c) { if (!c.classList.contains('dash-resize')) ro.observe(c); });
    });
  }
  window.addEventListener('resize', neuZeichnen);
  setTimeout(neuZeichnen, 600);
  setTimeout(neuZeichnen, 2000);

  // ---------- Ziehen + Groesse aendern ----------
  var drag = null;

  // Mauskoordinaten -> Rasterfelder (Gesamtgroesse DZ beruecksichtigen)
  function rasterPos(clientX, clientY) {
    var r = dash.getBoundingClientRect();
    var colW = (r.width + GAP * DZ) / COLS;
    return { x: (clientX - r.left) / colW, y: (clientY - r.top) / (ROW * DZ), colW: colW };
  }

  dash.addEventListener('pointerdown', function (e) {
    if (mobil || e.button > 0) return;
    var grip = e.target.closest('.dash-grip');
    var rs = e.target.closest('.dash-resize');
    if (!grip && !rs) return;
    var el = (grip || rs).closest('.dash-item');
    var it = items.filter(function (x) { return x.el === el; })[0];
    if (!it) return;
    e.preventDefault();
    var p = rasterPos(e.clientX, e.clientY);
    drag = { it: it, art: grip ? 'move' : 'size', dx: p.x - it.x, dy: p.y - it.y, start: { x: it.x, y: it.y, w: it.w, h: it.hEff || it.h } };
    if (rs) { it.auto = false; it.h = it.hEff || it.h; }
    el.classList.add('dash-dragging');
    document.body.classList.add('dash-dragging-body');
    try { (grip || rs).setPointerCapture(e.pointerId); } catch (err) {}
  });

  document.addEventListener('pointermove', function (e) {
    if (!drag) return;
    var it = drag.it;
    var p = rasterPos(e.clientX, e.clientY);
    if (drag.art === 'move') {
      var nx = Math.round(p.x - drag.dx), ny = Math.max(0, Math.round(p.y - drag.dy));
      nx = Math.max(0, Math.min(COLS - it.w, nx));
      if (nx === it.x && ny === it.y) return;
      it.x = nx; it.y = ny;
    } else {
      var r = it.el.getBoundingClientRect();
      var nw = Math.max(2, Math.min(COLS - it.x, Math.round((e.clientX - r.left + 8) / p.colW)));
      var nh = Math.max(6, Math.round((e.clientY - r.top) / (ROW * DZ) + GAP / ROW));
      if (nw === it.w && nh === it.h) return;
      it.w = nw; it.h = nh;
    }
    it.hEff = it.auto ? it.hEff : it.h;
    anordnen(it);
    zeichnen();
    // Autoscroll am Rand
    if (e.clientY > window.innerHeight - 50) window.scrollBy(0, 12);
    else if (e.clientY < 50) window.scrollBy(0, -12);
  });

  function ende() {
    if (!drag) return;
    drag.it.el.classList.remove('dash-dragging');
    document.body.classList.remove('dash-dragging-body');
    drag = null;
    anordnen(null);
    zeichnen();
    speichern();
    window.dispatchEvent(new Event('resize'));
  }
  document.addEventListener('pointerup', ende);
  document.addEventListener('pointercancel', ende);

  // Doppelklick auf die Ecke: Hoehe wieder automatisch
  dash.addEventListener('dblclick', function (e) {
    var rs = e.target.closest('.dash-resize');
    if (!rs) return;
    var it = items.filter(function (x) { return x.el === rs.closest('.dash-item'); })[0];
    if (!it) return;
    it.auto = true;
    neuZeichnen();
    setTimeout(speichern, 100);
  });
})();
</script>
</body>
</html>`.replace('__THEME_CSS__', themeCss());

// ------------------------------------------------------------
// Fallback routes
// ------------------------------------------------------------

// ------------------------------------------------------------
// Seite pro Benutzer zusammensetzen
// ------------------------------------------------------------

const TAB_NAV_HTML = `<nav class="tabbar"><button data-tab="panel" class="on">Panel</button><button data-tab="verwaltung">⚙️ Verwaltung</button></nav>`;

const ADMIN_TAB_HTML = String.raw`
<aside id="verwDrawer" class="verw-drawer">
  <div class="verw-dhead">
    <b>⚙️ Verwaltung</b>
    <button class="small ghost" id="verwMax" title="Groß machen">⤢</button>
    <button class="small ghost" id="verwClose" title="Schließen">✕</button>
  </div>
  <div class="verw-grid" id="verwaltungGrid">
    <div class="card verw-wide" data-fold="users">
      <div class="verw-head">
        <h2>Benutzer</h2>
        <button class="small" id="userNewBtn">+ Neuer Benutzer</button>
      </div>
      <div class="user-form" id="userForm" style="display:none;">
        <div class="uf-row">
          <input type="text" id="ufName" placeholder="Anmeldename" maxlength="24" autocomplete="off">
          <input type="password" id="ufPass" placeholder="Passwort (mind. 8 Zeichen)" autocomplete="new-password">
        </div>
        <label class="chk"><input type="checkbox" id="ufAdmin"> <span><b>Admin</b> – darf alles, auch Verwaltung und andere zu Admins machen</span></label>
        <label class="chk"><input type="checkbox" id="ufManage"> <span>Accounts anlegen, löschen und umbenennen</span></label>
        <div style="margin-top:10px; font-size:13px; font-weight:600;">Accounts</div>
        <label class="chk"><input type="radio" name="ufAccMode" id="ufAll" value="all"> <span>Alle Accounts</span></label>
        <label class="chk"><input type="radio" name="ufAccMode" id="ufSome" value="some" checked> <span>Nur diese:</span></label>
        <div class="uf-accs" id="ufAccs"></div>
        <div class="account-buttons" style="margin-top:12px;">
          <button class="small" id="ufSave">Speichern</button>
          <button class="small ghost" id="ufCancel">Abbrechen</button>
          <span class="sub" id="ufMsg"></span>
        </div>
      </div>
      <div id="userList"><div class="sub">Wird geladen …</div></div>
    </div>

    <div class="card" data-fold="texturen">
      <div class="verw-head"><h2>Echte Minecraft-Texturen</h2></div>
      <div class="sub" style="margin-bottom:10px;">
        Zeigt im Inventar die echten Item-Bilder statt der einfachen Symbole. Dafür lädt das Panel einmal die offizielle
        Minecraft-Datei von Mojang (wie der Launcher, ca. 30 MB) und nimmt nur die Bilder heraus. Sie bleiben auf diesem
        Rechner und kommen nicht auf GitHub.
      </div>
      <div id="texStatus" class="sub" style="margin-bottom:10px;">Wird geprüft …</div>
      <label class="chk" style="display:flex; gap:8px; align-items:flex-start; font-size:13px; margin-bottom:10px; cursor:pointer;">
        <input type="checkbox" id="texEula" style="width:auto; margin:2px 0 0;">
        <span>Ich besitze Minecraft und bestätige die <a href="https://www.minecraft.net/eula" target="_blank" rel="noopener">Minecraft-EULA</a>.</span>
      </label>
      <div class="account-buttons">
        <button class="small" id="texLoad">Texturen laden</button>
        <button class="small ghost" id="texRemove" style="display:none;">Entfernen</button>
      </div>
    </div>

    <div class="card verw-wide" data-fold="protokoll">
      <div class="verw-head">
        <h2>Protokoll</h2>
        <select id="protUser"><option value="">Alle Benutzer</option></select>
        <input id="protQ" placeholder="Suchen (Aktion, IP, Browser …)" style="min-width:200px;">
      </div>
      <div id="protList"><div class="sub">Wird geladen …</div></div>
      <button class="small ghost" id="protMore" style="display:none; margin-top:10px; width:100%;">Ältere laden</button>
    </div>
  </div>
</aside>
`;

const ADMIN_SCRIPT_HTML = String.raw`<script>
(function () {
  var list = document.getElementById('userList');
  if (!list) return;
  function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function zeit(t) { return t ? new Date(t).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '–'; }
  function post(url, body, method) {
    return fetch(url, { method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json(); });
  }

  // ---------- Benutzer ----------
  var data = { users: [], accounts: [], me: '' };
  var editId = null;
  var form = document.getElementById('userForm');

  function laden() {
    return fetch('/api/users').then(function (r) { return r.json(); }).then(function (d) {
      if (!d || !d.users) return;
      data = d;
      zeichnen();
    });
  }

  function zeichnen() {
    if (!data.users.length) { list.innerHTML = '<div class="sub">Noch keine Benutzer.</div>'; return; }
    list.innerHTML = data.users.map(function (u) {
      var badges = (u.admin ? '<span class="u-badge admin">Admin</span>' : '') +
        (!u.admin && u.manage ? '<span class="u-badge">Accounts verwalten</span>' : '') +
        (u.id === data.me ? '<span class="u-badge">du</span>' : '');
      var accs = u.accounts === '*' ? 'Alle Accounts' : (u.accounts.length ? u.accounts.map(esc).join(', ') : 'keine Accounts');
      var zuletzt = u.lastLogin ? 'Zuletzt: ' + zeit(u.lastLogin) + (u.lastIp ? ' · ' + esc(u.lastIp) : '') + (u.lastBrowser ? ' · ' + esc(u.lastBrowser) : '') : 'Noch nie angemeldet';
      return '<div class="user-row">' +
        '<div><div class="user-name">' + esc(u.name) + badges + '</div>' +
        '<div class="sub" style="font-size:12.5px; margin-top:3px;">' + accs + '</div></div>' +
        '<div class="account-buttons" style="margin:0;">' +
          '<button class="small ghost" data-u-edit="' + esc(u.id) + '">Bearbeiten</button>' +
          (u.id !== data.me ? '<button class="small stop" data-u-del="' + esc(u.id) + '">Löschen</button>' : '') +
          '<button class="small ghost" data-u-prot="' + esc(u.name) + '" title="Protokoll dieses Benutzers">Protokoll</button>' +
        '</div>' +
        '<div class="user-meta">' + zuletzt + '</div>' +
      '</div>';
    }).join('');
  }

  function accsZeichnen(sel) {
    var box = document.getElementById('ufAccs');
    if (!data.accounts.length) { box.innerHTML = '<span class="sub">Noch keine Accounts im Panel.</span>'; return; }
    box.innerHTML = data.accounts.map(function (n) {
      var an = sel && sel.indexOf(n) >= 0;
      return '<label><input type="checkbox" value="' + esc(n) + '"' + (an ? ' checked' : '') + '>' + esc(n) + '</label>';
    }).join('');
  }

  function adminUmschalten() {
    var admin = document.getElementById('ufAdmin').checked;
    ['ufManage', 'ufAll', 'ufSome'].forEach(function (id) { document.getElementById(id).disabled = admin; });
    if (admin) { document.getElementById('ufManage').checked = true; document.getElementById('ufAll').checked = true; }
    accModus();
  }
  function accModus() {
    var alle = document.getElementById('ufAll').checked || document.getElementById('ufAdmin').checked;
    document.getElementById('ufAccs').style.opacity = alle ? '.4' : '1';
    document.getElementById('ufAccs').querySelectorAll('input').forEach(function (i) { i.disabled = alle; });
  }

  function formOeffnen(u) {
    editId = u ? u.id : null;
    form.style.display = '';
    document.getElementById('ufMsg').textContent = '';
    document.getElementById('ufName').value = u ? u.name : '';
    document.getElementById('ufPass').value = '';
    document.getElementById('ufPass').placeholder = u ? 'Neues Passwort (leer = bleibt gleich)' : 'Passwort (mind. 8 Zeichen)';
    document.getElementById('ufAdmin').checked = !!(u && u.admin);
    document.getElementById('ufManage').checked = !!(u && u.manage);
    var alle = u && u.accounts === '*';
    document.getElementById('ufAll').checked = !!alle;
    document.getElementById('ufSome').checked = !alle;
    accsZeichnen(u && u.accounts !== '*' ? u.accounts : []);
    adminUmschalten();
    document.getElementById('ufName').focus();
    form.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  document.getElementById('userNewBtn').addEventListener('click', function () { formOeffnen(null); });
  document.getElementById('ufCancel').addEventListener('click', function () { form.style.display = 'none'; editId = null; });
  document.getElementById('ufAdmin').addEventListener('change', adminUmschalten);
  document.getElementById('ufAll').addEventListener('change', accModus);
  document.getElementById('ufSome').addEventListener('change', accModus);

  document.getElementById('ufSave').addEventListener('click', function () {
    var msg = document.getElementById('ufMsg');
    var admin = document.getElementById('ufAdmin').checked;
    var alle = admin || document.getElementById('ufAll').checked;
    var gewaehlt = [];
    document.getElementById('ufAccs').querySelectorAll('input:checked').forEach(function (i) { gewaehlt.push(i.value); });
    var body = {
      name: document.getElementById('ufName').value.trim(),
      password: document.getElementById('ufPass').value,
      admin: admin,
      manage: document.getElementById('ufManage').checked,
      accounts: alle ? '*' : gewaehlt
    };
    if (!editId && !body.password) { msg.textContent = 'Passwort fehlt.'; return; }
    msg.textContent = 'Speichere …';
    post(editId ? '/api/users/' + encodeURIComponent(editId) : '/api/users', body).then(function (d) {
      if (d && d.error) { msg.textContent = d.error; return; }
      form.style.display = 'none';
      editId = null;
      if (d && d.users) { data.users = d.users; zeichnen(); }
      protLaden(true);
    }).catch(function () { msg.textContent = 'Fehler beim Speichern.'; });
  });

  list.addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (!b) return;
    var id = b.getAttribute('data-u-edit') || b.getAttribute('data-u-del');
    var u = data.users.filter(function (x) { return x.id === id; })[0];
    if (b.hasAttribute('data-u-edit') && u) formOeffnen(u);
    if (b.hasAttribute('data-u-del') && u) {
      if (!confirm('Benutzer „' + u.name + '“ wirklich löschen?')) return;
      post('/api/users/' + encodeURIComponent(id), null, 'DELETE').then(function (d) {
        if (d && d.error) { alert(d.error); return; }
        if (d && d.users) { data.users = d.users; zeichnen(); }
        protLaden(true);
      });
    }
    if (b.hasAttribute('data-u-prot')) {
      document.getElementById('protUser').value = b.getAttribute('data-u-prot');
      protLaden(true);
      document.getElementById('protList').scrollIntoView({ behavior: 'smooth' });
    }
  });

  // ---------- Protokoll ----------
  var protEl = document.getElementById('protList');
  var protUser = document.getElementById('protUser');
  var protQ = document.getElementById('protQ');
  var protMore = document.getElementById('protMore');
  var protEintraege = [];

  function protZeile(e) {
    return '<div class="prot-row' + (e.ok === false ? ' fail' : '') + '">' +
      '<span class="pt">' + zeit(e.t) + '</span>' +
      '<span class="pu">' + esc(e.user) + '</span>' +
      '<span class="pa"><b>' + esc(e.action) + '</b>' + (e.detail ? ' · ' + esc(e.detail) : '') + '</span>' +
      '<span class="pm">' + esc(e.ip || '') + (e.browser ? ' · ' + esc(e.browser) : '') + '</span>' +
    '</div>';
  }

  function protLaden(neu) {
    var before = !neu && protEintraege.length ? protEintraege[protEintraege.length - 1].t : 0;
    var url = '/api/protokoll?limit=100' + (protUser.value ? '&user=' + encodeURIComponent(protUser.value) : '') +
      (protQ.value.trim() ? '&q=' + encodeURIComponent(protQ.value.trim()) : '') + (before ? '&before=' + before : '');
    return fetch(url).then(function (r) { return r.json(); }).then(function (d) {
      if (!d || !d.entries) return;
      protEintraege = neu ? d.entries : protEintraege.concat(d.entries);
      if (d.users) {
        var aktuell = protUser.value;
        protUser.innerHTML = '<option value="">Alle Benutzer</option>' + d.users.map(function (n) {
          return '<option value="' + esc(n) + '"' + (n === aktuell ? ' selected' : '') + '>' + esc(n) + '</option>';
        }).join('');
      }
      protEl.innerHTML = protEintraege.length ? protEintraege.map(protZeile).join('') : '<div class="sub">Keine Einträge.</div>';
      protMore.style.display = d.entries.length >= 100 ? '' : 'none';
    });
  }

  var qTimer = null;
  protQ.addEventListener('input', function () { clearTimeout(qTimer); qTimer = setTimeout(function () { protLaden(true); }, 300); });
  protUser.addEventListener('change', function () { protLaden(true); });
  protMore.addEventListener('click', function () { protLaden(false); });

  // ---------- Echte Texturen ----------
  var texTimer = null;
  function texZeigen(d) {
    var el = document.getElementById('texStatus');
    var load = document.getElementById('texLoad');
    var rem = document.getElementById('texRemove');
    if (!d) return;
    var laeuft = d.job && !d.job.error && d.job.stage !== 'fertig';
    if (laeuft) el.innerHTML = '⏳ ' + esc(d.job.stage) + (d.job.percent ? ' – ' + d.job.percent + ' %' : ' …');
    else if (d.job && d.job.error) el.innerHTML = '<span style="color:#ff5c6c">Fehler: ' + esc(d.job.error) + '</span>';
    else if (d.ready) el.innerHTML = '✅ Aktiv – ' + d.count + ' Bilder aus Minecraft ' + esc(d.version);
    else el.textContent = 'Noch nicht geladen – das Inventar zeigt einfache Symbole.';
    load.textContent = d.ready ? 'Neu laden' : 'Texturen laden';
    load.disabled = !!laeuft;
    rem.style.display = d.ready && !laeuft ? '' : 'none';
    window.MC_TEX = !!d.ready;
    clearTimeout(texTimer);
    if (laeuft) texTimer = setTimeout(texLaden, 1000);
  }
  function texLaden() {
    return fetch('/api/textures').then(function (r) { return r.json(); }).then(texZeigen).catch(function () {});
  }
  document.getElementById('texLoad').addEventListener('click', function () {
    if (!document.getElementById('texEula').checked) { alert('Bitte zuerst die Minecraft-EULA bestätigen.'); return; }
    post('/api/textures', { eula: true }).then(function (d) {
      if (d && d.error) { alert(d.error); return; }
      texZeigen(d);
      setTimeout(texLaden, 800);
    });
  });
  document.getElementById('texRemove').addEventListener('click', function () {
    if (!confirm('Echte Texturen wieder entfernen?')) return;
    post('/api/textures', null, 'DELETE').then(texZeigen);
  });

  window.verwaltungGeoeffnet = function () { laden(); protLaden(true); texLaden(); };
  if (document.body.classList.contains('verw-open')) window.verwaltungGeoeffnet();
})();
</script>`;

function escAttr(v) {
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Laedt die gespeicherte Ansicht vor allen anderen Skripten in den Browser-Speicher
// und schickt Aenderungen (Einklappen, Anordnung, Farbschema ...) an den Server.
const UI_SYNC_SCRIPT = String.raw`<script>
(function () {
  var KEYS = ['afk-manager-theme', 'afk-manager-font', 'foldedCards', 'foldedAccounts', 'panelLayout2', 'verwDrawer', 'mcColors', 'petAnimal', 'crBot'];
  var ls, ss;
  try { ls = window.localStorage; ss = window.sessionStorage; } catch (e) { return; }
  if (!ls) return;
  var ui = window.PANEL_UI || {};
  var proto = Storage.prototype, oSet = proto.setItem, oRem = proto.removeItem;

  // Noch nicht bestaetigte Aenderungen (z.B. direkt vor einem Neuladen) haben Vorrang
  var offen = {};
  try { offen = JSON.parse(ss.getItem('uiOffen') || '{}') || {}; } catch (e) { offen = {}; }
  Object.keys(offen).forEach(function (k) { if (offen[k] === null) delete ui[k]; else ui[k] = offen[k]; });

  // Server-Stand uebernehmen
  KEYS.forEach(function (k) {
    try {
      if (k in ui) oSet.call(ls, k, ui[k]);
      else if (Object.keys(window.PANEL_UI || {}).length) oRem.call(ls, k);
    } catch (e) {}
  });

  var timer = null;
  function senden(sofort) {
    clearTimeout(timer);
    var los = function () {
      var body = offen;
      if (!Object.keys(body).length) return;
      fetch('/api/me/ui', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ set: body }), keepalive: true, credentials: 'same-origin' })
        .then(function (r) {
          if (!r.ok) return;
          Object.keys(body).forEach(function (k) { if (offen[k] === body[k]) delete offen[k]; });
          try { oSet.call(ss, 'uiOffen', JSON.stringify(offen)); } catch (e) {}
        }).catch(function () {});
    };
    if (sofort) los(); else timer = setTimeout(los, 700);
  }
  function merken(k, v) {
    offen[k] = v;
    try { oSet.call(ss, 'uiOffen', JSON.stringify(offen)); } catch (e) {}
  }

  proto.setItem = function (k, v) {
    oSet.apply(this, arguments);
    if (this === ls && KEYS.indexOf(k) >= 0 && ui[k] !== String(v)) { ui[k] = String(v); merken(k, String(v)); senden(false); }
  };
  proto.removeItem = function (k) {
    oRem.apply(this, arguments);
    if (this === ls && KEYS.indexOf(k) >= 0 && (k in ui)) { delete ui[k]; merken(k, null); senden(true); }
  };
  window.addEventListener('pagehide', function () { senden(true); });

  // Erstes Mal mit diesem Benutzer: was dieser Browser schon hat, hochladen
  if (!Object.keys(window.PANEL_UI || {}).length) {
    KEYS.forEach(function (k) { var v = ls.getItem(k); if (v !== null) { ui[k] = v; merken(k, v); } });
  }
  senden(false);
})();
</script>`;

function pageFor(user) {
  let html = INDEX_HTML;

  const me = { name: user.name, admin: user.admin, manage: user.manage, limited: isLimited(user) };
  // JSON sicher in ein <script> einbetten
  const meJson = JSON.stringify(me).replace(/</g, '\\u003c');
  const uiJson = JSON.stringify(uiPrefs[user.id] || {}).replace(/</g, '\\u003c');
  let head = `<script>window.PANEL_ME=${meJson};window.PANEL_UI=${uiJson};</script>` + UI_SYNC_SCRIPT;
  if (!user.manage) {
    head += '<style>.full-only,[data-act="remove"],[data-act="primary"],[data-act="rename"]{display:none!important}</style>';
  }

  html = html
    .replace('</head>', () => head + '</head>')
    .replace('<!--TAB_NAV-->', '')
    .replace('<!--ADMIN_TAB-->', () => (user.admin ? ADMIN_TAB_HTML : ''))
    .replace('<!--ADMIN_SCRIPT-->', () => (user.admin ? ADMIN_SCRIPT_HTML : ''));

  if (isLimited(user)) {
    const note = '<div class="sub" style="margin:-6px 0 14px; font-size:12px;">Deine Accounts: ' +
      escAttr(user.accounts.join(', ') || 'keine') + '</div>';
    html = html.replace('<div id="msaContainer"></div>', () => note + '<div id="msaContainer"></div>');
  }

  return html;
}

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err, req, res, next) => {
  console.error('[HTTP ERROR]', err);

  if (res.headersSent) return next(err);

  res.status(500).json({ error: 'Internal server error' });
});

// ------------------------------------------------------------
// Startup
// ------------------------------------------------------------

async function startServer() {
  console.log('');
  console.log('============================================================');
  console.log('           CLASHSMP ULTIMATE PANEL');
  console.log('============================================================');
  console.log(`[SERVER] Minecraft: ${SERVER_HOST}:${SERVER_PORT}`);
  console.log(`[SERVER] Panel: http://${WEB_HOST}:${WEB_PORT}`);
  console.log(`[SERVER] Accounts: ${accounts.length}`);
  console.log(`[SERVER] Discord: ${DISCORD_TOKEN ? 'aktiv' : 'deaktiviert'}`);
  console.log('============================================================');

  for (const account of accounts) {
    accountStatus.set(account.name, 'offline');
    reconnectCount.set(account.name, 0);
  }

  updateTitle();

  // Port belegt o. ae. -> sauber beenden statt "halb" weiterzulaufen
  server.on('error', err => {
    console.error('[WEB] Server-Fehler:', err.message);
    process.exit(1);
  });

  server.listen(WEB_PORT, WEB_HOST, async () => {
    console.log(`[WEB] Panel läuft auf http://${WEB_HOST}:${WEB_PORT}`);

    if (userStore.count() === 0) {
      console.log('');
      console.log('==================================================');
      console.log('  ERSTER START - noch kein Benutzer angelegt.');
      console.log('  Panel im Browser öffnen und dich selbst anlegen.');
      console.log(`  Einrichtungscode:  ${userStore.setupCode}`);
      console.log('==================================================');
      console.log('');
    } else {
      console.log(`[LOGIN] ${userStore.count()} Benutzer angelegt.`);
    }

    if (PANEL_PUBLIC_ORIGIN) {
      console.log(`[WEB] Public Origin: ${PANEL_PUBLIC_ORIGIN}`);
    }

    await setupDiscord();

    if (accounts.length) {
      console.log(`[BOT] Starte ${accounts.length} Accounts...`);

      setTimeout(() => {
        startAllBots().catch(err => console.error('[BOT] StartAll Fehler:', err));
      }, 1000);
    } else {
      console.log('[BOT] Keine Accounts vorhanden.');
    }
  });
}

// ------------------------------------------------------------
// Graceful shutdown
// ------------------------------------------------------------

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log('');
  console.log(`[SHUTDOWN] ${signal || 'Shutdown'}`);

  for (const timer of reconnectTimers.values()) {
    try {
      clearTimeout(timer);
    } catch {}
  }

  reconnectTimers.clear();
  reconnectQueue.length = 0;

  for (const account of accounts) {
    stoppedBots.add(account.name);
  }

  try {
    await stopAllBots();
  } catch (err) {
    console.error('[SHUTDOWN] Bot shutdown error:', err.message);
  }

  if (discord) {
    try {
      // Statusuebersicht ein letztes Mal aktualisieren, damit dort nicht
      // faelschlich "online" stehen bleibt - ohne zusaetzliche Nachricht.
      await updateStatusOverview(true);
    } catch {}

    try {
      discord.destroy();
    } catch {}

    discord = null;
  }

  try {
    io.close();
  } catch {}

  try {
    await new Promise(resolve => server.close(() => resolve()));
  } catch {}

  sessions.clear();
  authRequests.clear();
  loginAttempts.clear();

  console.log('[SHUTDOWN] Fertig.');

  flushLogSync();

  // Exit-Code 1 nach einem Absturz, damit auch "Restart=on-failure" greift
  process.exit(exitCode);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('uncaughtException', err => {
  console.error('[PROCESS] Uncaught exception:', err);

  // Nach einer unbehandelten Exception ist der Zustand des Prozesses
  // undefiniert - weiterlaufen lassen fuehrt zu schwer findbaren Folgefehlern.
  // Also: melden, sauber herunterfahren, Prozessmanager startet neu.
  discordEmbed(
    'logs',
    '💥 Uncaught Exception',
    `\`${String(err?.stack || err?.message || err).slice(0, 3500)}\`\n\nDas Panel startet sich neu.`
  )
    .catch(() => {})
    .finally(() => {
      shutdown('uncaughtException', 1).catch(() => process.exit(1));
    });

  // Notbremse: falls das saubere Herunterfahren selbst haengen bleibt
  setTimeout(() => process.exit(1), 10000).unref();
});

process.on('unhandledRejection', reason => {
  console.error('[PROCESS] Unhandled rejection:', reason);

  discordEmbed(
    'logs',
    '⚠️ Unhandled Rejection',
    `\`${String(reason?.stack || reason?.message || reason).slice(0, 3500)}\``
  ).catch(() => {});
});

// ------------------------------------------------------------
// Periodic cleanup
// ------------------------------------------------------------

setInterval(() => {
  const now = Date.now();

  for (const [token, session] of sessions) {
    if (now - session.createdAt > SESSION_SECONDS * 1000) sessions.delete(token);
  }

  // Gesperrte signierte Tokens koennen weg, sobald sie ohnehin abgelaufen sind
  for (const token of revokedSessions) {
    const issuedAt = Number(String(token).split('.')[0]);
    if (!Number.isFinite(issuedAt) || now - issuedAt > SESSION_SECONDS * 1000) {
      revokedSessions.delete(token);
    }
  }

  for (const [name, request] of authRequests) {
    if (now - (request.updatedAt || request.createdAt) > 15 * 60 * 1000) {
      authRequests.delete(name);
    }
  }

  for (const [key, timestamp] of discordEventDedupe) {
    if (now - timestamp > 60 * 1000) discordEventDedupe.delete(key);
  }

  for (const [key, value] of loginAttempts) {
    if (value.blockedUntil < now && now - value.first > 30 * 60 * 1000) {
      loginAttempts.delete(key);
    }
  }
}, 60 * 1000);

setInterval(updateTitle, 30 * 1000);

// Zeitplan pruefen (alle 30s, damit eine Uhrzeit nie "uebersprungen" wird)
setInterval(() => {
  runScheduleTick().catch(err => console.error('[ZEITPLAN]', err.message));
}, 30 * 1000);

// Statusuebersicht in Discord aktuell halten (bearbeitet die vorhandene Nachricht)
setInterval(() => {
  if (!discord || !statusDirty) return;
  statusDirty = false;
  updateStatusOverview().catch(() => {});
}, DISCORD_STATUS_INTERVAL);

// Waechter: Accounts, die in "Fehler", "connecting" oder "logging_in" haengen
// bleiben, ohne online zu werden, selbst wieder anstossen. Genau hier blieben
// frueher Bots nach einem Xbox-Fehler oder einem Serverneustart fuer immer stehen.
setInterval(() => {
  if (shuttingDown) return;

  const now = Date.now();

  for (const account of accounts) {
    const name = account.name;

    if (stoppedBots.has(name)) continue;
    if (reconnectTimers.has(name) || reconnectQueue.includes(name)) continue;
    if (scheduleWantsOnline(name) === false) continue;

    const status = accountStatus.get(name) || 'offline';

    // Diese Zustaende sollten nie von Dauer sein
    if (!['error', 'connecting', 'logging_in', 'kicked', 'disconnected'].includes(status)) continue;

    // Auf eine Microsoft-Anmeldung zu warten ist in Ordnung - da muss der Mensch ran
    if (authRequests.has(name)) continue;

    const seit = statusSince.get(name) || 0;
    if (!seit || now - seit < STUCK_AFTER) continue;

    console.warn(`[WÄCHTER] ${name} hängt seit ${Math.round((now - seit) / 1000)}s auf "${status}" – wird neu angestoßen.`);

    const rt = bots.get(name);
    if (rt) {
      bots.delete(name);
      endRuntime(rt, 'Watchdog');
    }

    scheduleReconnect(name);
  }
}, 30 * 1000);

// ------------------------------------------------------------
// Start application
// ------------------------------------------------------------

startServer().catch(err => {
  console.error('[FATAL] Server konnte nicht gestartet werden:');
  console.error(err);
  process.exit(1);
});