'use strict';

// ------------------------------------------------------------
// Bedrock-Bots (über Geyser auf Java-Servern)
//
// Baut einen Bot, der sich für das Panel wie ein mineflayer-Bot verhält:
// gleiche Events (login, spawn, message, kicked, end, windowOpen ...),
// gleiche Felder (inventory, currentWindow, health, players ...) und die
// wichtigsten Methoden (chat, clickWindow, closeWindow, setQuickBarSlot).
//
// Grundlage ist bedrock-protocol mit der reinen JavaScript-RakNet-Bibliothek
// (keine nativen Module -> npm install klappt überall).
// ------------------------------------------------------------

const { EventEmitter } = require('events');
const dgram = require('dgram');

let Vec3;
try { Vec3 = require('vec3').Vec3; } catch {
  Vec3 = class { constructor(x, y, z) { this.x = x; this.y = y; this.z = z; } offset(a, b, c) { return new Vec3(this.x + a, this.y + b, this.z + c); } distanceTo(o) { return Math.hypot(this.x - o.x, this.y - o.y, this.z - o.z); } floored() { return new Vec3(Math.floor(this.x), Math.floor(this.y), Math.floor(this.z)); } clone() { return new Vec3(this.x, this.y, this.z); } toString() { return `(${this.x}, ${this.y}, ${this.z})`; } };
}

const AUGENHOEHE = 1.62;

// ---------- RakNet: jsp-raknet an aktuelle Server anpassen ----------
// 1. Protokoll 11 statt 10 (sonst "incompatible protocol")
// 2. Sicherheits-Cookie aus Reply 1 in Request 2 zurückschicken
// 3. Nur die erste Antwort zählt - sonst entstehen mehrere Sitzungen
let raknetGepatcht = false;
function raknetPatchen() {
  if (raknetGepatcht) return;
  const mod = n => { const m = require('jsp-raknet/js/' + n); return m.default || m; };
  const OCR1 = mod('protocol/OpenConnectionRequest1');
  const OCR2 = mod('protocol/OpenConnectionRequest2');
  const RakClient = (m => m.default || m.Client || m)(require('jsp-raknet/js/Client'));

  const enc = OCR1.prototype.encode;
  OCR1.prototype.encode = function () { this.protocol = 11; return enc.call(this); };

  const sendBuf = RakClient.prototype.sendBuffer;
  RakClient.prototype.sendBuffer = function (buf, ...rest) { if (buf) return sendBuf.call(this, buf, ...rest); };

  const reply2 = RakClient.prototype.handleOpenConnectionReply2;
  RakClient.prototype.handleOpenConnectionReply2 = async function (buffer) {
    if (this.connection || this.state === 2) return;
    return reply2.call(this, buffer);
  };

  RakClient.prototype.handleOpenConnectionReply1 = async function (buffer) {
    if (this.state !== 0) return null;
    this.state = 1;
    // 0x06 | magic(16) | guid(8) | security(1) | [cookie(4)] | mtu(2)
    const sicher = buffer[25] === 1;
    const cookie = sicher ? buffer.subarray(26, 30) : null;
    const mtu = buffer.readUInt16BE(sicher ? 30 : 26);
    const p = new OCR2();
    p.mtuSize = Math.min(mtu, 1400);
    p.clientGUID = this.id;
    p.serverAddress = this.address;
    p.encode();
    let out = Buffer.from(p.buffer);
    if (cookie) out = Buffer.concat([out.subarray(0, 17), cookie, Buffer.from([0]), out.subarray(17)]);
    return out;
  };
  raknetGepatcht = true;
}

// ---------- Server anpingen (RakNet "unconnected ping") ----------
function bedrockPing(host, port, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const MAGIC = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex');
    const b = Buffer.alloc(33);
    b[0] = 0x01;
    b.writeBigInt64BE(BigInt(Date.now()), 1);
    MAGIC.copy(b, 9);
    b.writeBigInt64BE(BigInt(Math.floor(Math.random() * 1e9)), 25);
    const fertig = (err, res) => { clearTimeout(t); try { sock.close(); } catch {} err ? reject(err) : resolve(res); };
    const t = setTimeout(() => fertig(new Error(`Bedrock-Server ${host}:${port} antwortet nicht (kein Bedrock/Geyser auf diesem Port?)`)), timeout);
    sock.on('error', e => fertig(e));
    sock.on('message', m => {
      if (m[0] !== 0x1c) return;
      const teile = m.subarray(35).toString('utf8').split(';');
      fertig(null, {
        edition: teile[0], motd: teile[1], protocol: Number(teile[2]), version: teile[3],
        players: Number(teile[4]), max: Number(teile[5]), portV4: Number(teile[10]) || null
      });
    });
    sock.send(b, port, host, err => { if (err) fertig(err); });
  });
}

// ---------- NetherNet (neue Bedrock-Verbindungsart, Geyser 2.12+) ----------
// Direkte Server-Verbindung: Anmeldung per HTTP(S) auf dem Bedrock-Port
//   GET  /v1/join            -> Status (JSON), 404 = kein NetherNet
//   POST /v1/join/<eigeneId> -> WebRTC-Angebot (SDP) rein, Antwort (SDP) raus
// Danach läuft alles über WebRTC-Datenkanäle (Bibliothek "nethernet").
function httpAnfrage({ host, port, secure, method = 'GET', path, body, contentType, accept, timeout = 10000 }) {
  const mod = require(secure ? 'https' : 'http');
  return new Promise((resolve, reject) => {
    const req = mod.request({
      host, port, method, path,
      // Geyser/BDS nutzen selbst ausgestellte Zertifikate (wie im Spiel: "beim ersten Mal vertrauen")
      rejectUnauthorized: false,
      servername: /^[\d.]+$/.test(host) ? undefined : host,
      headers: {
        Accept: accept || 'application/json',
        ...(body != null ? { 'Content-Type': contentType || 'text/plain', 'Content-Length': Buffer.byteLength(body) } : {})
      },
      timeout
    }, res => {
      let daten = '';
      res.setEncoding('utf8');
      res.on('data', d => { if (daten.length < 200000) daten += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: daten }));
    });
    req.on('timeout', () => req.destroy(new Error('keine Antwort in ' + Math.round(timeout / 1000) + ' s')));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function clientInfoQuery(info) {
  if (!info) return '';
  return '?version=' + encodeURIComponent(info.version) + '&protocol=' + info.protocol + '&platform=' + (info.platform ?? 7);
}

// Fragt, ob der Server NetherNet anbietet. Wie Minecraft: erst HTTPS, bei einer
// Nicht-TLS-Antwort HTTP. Ergebnis: { secure, status }.
async function netherNetPing(host, port, timeout = 6000) {
  const versuch = secure => httpAnfrage({ host, port, secure, path: '/v1/join', timeout });
  let res, secure = true;
  try {
    res = await versuch(true);
  } catch (err) {
    const code = String(err.code || '') + ' ' + String(err.message || '');
    // Antwort kam, war aber kein TLS -> HTTP probieren; sonst ist dort gar nichts
    if (!/EPROTO|wrong version|ssl|tls|ECONNRESET|socket hang up|packet length/i.test(code)) {
      throw new Error(`NetherNet: ${host}:${port} nicht erreichbar (${err.message})`);
    }
    secure = false;
    res = await versuch(false);
  }
  if (res.status === 404) throw new Error(`${host}:${port} bietet kein NetherNet an`);
  if (res.status === 426) throw new Error(`${host}:${port} verlangt TLS für NetherNet`);
  if (res.status < 200 || res.status >= 300) throw new Error(`NetherNet-Anfrage an ${host}:${port}: HTTP ${res.status}`);
  let status = null;
  try { status = res.body && res.body.trim() ? JSON.parse(res.body) : null; } catch {}
  return { secure, status };
}

// Passende bedrock-protocol-Version zum Protokoll des Servers
function versionFuerProtokoll(protocol) {
  const { Versions, CURRENT_VERSION } = require('bedrock-protocol/src/options');
  const treffer = Object.keys(Versions).find(v => Versions[v] === protocol);
  if (treffer) return { version: treffer };
  const max = Math.max(...Object.values(Versions));
  if (protocol > max) {
    // Geyser nimmt meist auch etwas ältere Clients an -> mit der neuesten bekannten
    // Version versuchen (die Liste kommt aus minecraft-data, kann also älter sein
    // als CURRENT_VERSION von bedrock-protocol)
    const neueste = Versions[CURRENT_VERSION] ? CURRENT_VERSION : Object.keys(Versions).find(v => Versions[v] === max);
    return { version: neueste, warnung: `Server nutzt Bedrock-Protokoll ${protocol}, bekannt ist nur bis ${neueste} - versuche es damit. Klappt es nicht: im Panel-Ordner "npm install" bzw. "npm update minecraft-data bedrock-protocol".` };
  }
  return { version: null, fehler: `Bedrock-Protokoll ${protocol} wird nicht unterstützt.` };
}

// ---------- Nur die Pakete lesen, die der Bot wirklich braucht ----------
// bedrock-protocol zerlegt sonst JEDES Paket vollständig. Auf vollen Servern sind
// das tausende pro Sekunde (Chunks, Bewegungen anderer Spieler, Sounds ...).
// Erlaubnisliste statt Wegwerfliste: Ändert Mojang ein Paket, das wir nicht
// brauchen, gibt es damit auch keine Lesefehler ("Invalid tag: 103 > 20").
const GELESEN = [
  // braucht bedrock-protocol selbst für Anmeldung, Verschlüsselung und Spawn
  'network_settings', 'server_to_client_handshake', 'play_status', 'disconnect',
  'resource_packs_info', 'resource_pack_stack', 'start_game', 'item_registry',
  'network_stack_latency', 'tick_sync', 'packet_violation_warning',
  // braucht der Bot
  'text', 'update_attributes', 'set_health', 'move_player', 'set_time', 'level_event',
  'change_dimension', 'set_player_game_type', 'player_list', 'respawn',
  'inventory_content', 'inventory_slot', 'container_open', 'container_close',
  'block_entity_data', 'item_stack_response', 'player_hotbar', 'mob_equipment',
  'correct_player_move_prediction'
];
// Welt: nur roh merken, gelesen wird erst beim Steuern (bedrock-steuerung.js)
const WELT_PAKETE = ['level_chunk', 'update_block', 'update_subchunk_blocks'];
// Befehlsliste des Servers (für Tab-Vervollständigung): nur roh merken, gelesen bei Bedarf
// Ohne diese kommt kein Bot ins Spiel - fehlt einer in den Protokolldaten, bleibt der Filter aus
const PFLICHT = ['network_settings', 'server_to_client_handshake', 'play_status', 'disconnect', 'resource_packs_info', 'resource_pack_stack', 'start_game'];
// Kommen für alle Spieler/Mobs, gebraucht werden nur die eigenen
const NUR_EIGENE = ['update_attributes', 'move_player', 'mob_equipment'];

function varintLesen(buf, pos) {
  let wert = 0n, shift = 0n;
  while (pos < buf.length) {
    const b = buf[pos++];
    wert |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) return [wert, pos];
    shift += 7n;
    if (shift > 70n) break;
  }
  return [null, pos];
}

// ---------- Entlastung (einmal pro Prozess) ----------
// a) bedrock-protocol entpackt jedes Paket mit einem 500-KB-Puffer - bei vielen
//    kleinen Paketen rund 5x langsamer als nötig. Ergebnis ist identisch.
// b) werift (WebRTC für NetherNet): prüft alle 5 s, ob der Server noch antwortet,
//    wartet aber nur 0,5-1 s auf die Antwort und gibt nach 30 s auf. Hängt der
//    Rechner kurz, fliegen gesunde Verbindungen raus -> 2 s / 120 s.
// c) werift bestätigt JEDES empfangene Paket sofort einzeln (verschlüsselt + UDP).
//    Normal (RFC 9260) ist jedes 2. Paket bzw. nach 200 ms, bei Lücken sofort.
//    Spart bei tausenden Paketen pro Sekunde viel Rechenzeit.
let entlastet = false;
function entlasten() {
  if (entlastet) return;
  entlastet = true;
  // Node 18 (z.B. von Linux Mint/Ubuntu) hat ein altes eingebautes fetch, das bei den
  // Bedrock-Anmeldeschritten (PlayFab, Minecraft-Services) mit "terminated" abbricht.
  // discord.js bringt ein aktuelles undici mit -> dessen fetch nehmen.
  if (Number(process.versions.node.split('.')[0]) < 20 && !globalThis.__panelFetch) {
    try {
      const u = require('undici');
      if (typeof u.fetch === 'function') {
        globalThis.fetch = u.fetch;
        for (const k of ['Headers', 'Request', 'Response', 'FormData']) if (u[k]) globalThis[k] = u[k];
        globalThis.__panelFetch = true;
        console.log(`[BEDROCK] Node ${process.version}: nutze fetch aus undici ${require('undici/package.json').version} (eingebautes ist zu alt)`);
      }
    } catch {}
  }
  if (process.env.MC_BEDROCK_FAST_INFLATE !== '0') {
    const zlib = require('zlib');
    if (!zlib.inflateRawSync.__panelSchnell) {
      const orig = zlib.inflateRawSync;
      const schnell = function inflateRawSync(buf, opts) {
        if (opts && opts.chunkSize === 512000) opts = { ...opts, chunkSize: 16 * 1024 };
        return orig.call(this, buf, opts);
      };
      schnell.__panelSchnell = true;
      zlib.inflateRawSync = schnell;
    }
  }
  if (process.env.MC_BEDROCK_WERIFT_TUNING === '0') return;
  try {
    const path = require('path');
    const nnDir = path.dirname(require.resolve('nethernet/package.json', { paths: [path.dirname(require.resolve('bedrock-protocol'))] }));
    const wurzel = path.resolve(path.dirname(require.resolve('werift', { paths: [nnDir] })), '..', '..', '..');
    const ice = require(path.join(wurzel, 'lib', 'ice', 'src', 'iceBase.js'));
    ice.CONSENT_TIMEOUT = Math.max(Number(ice.CONSENT_TIMEOUT) || 0, 120);
    ice.CONSENT_RESPONSE_TIMEOUT = Math.max(Number(ice.CONSENT_RESPONSE_TIMEOUT) || 0, 2000);
    ice.CONSENT_RESPONSE_TIMEOUT_MIN = Math.max(Number(ice.CONSENT_RESPONSE_TIMEOUT_MIN) || 0, 2000);
    const proto = require(path.join(wurzel, 'lib', 'sctp', 'src', 'sctp.js')).SCTP?.prototype;
    const quelle = typeof proto?.receiveDataChunk === 'function' ? proto.receiveDataChunk.toString() : '';
    // Nur umstellen, wenn der Code noch so aussieht wie erwartet
    if (proto && !proto.__panelSack && quelle.includes('markReceived') && quelle.includes('popMessages') && quelle.includes('sackHasNewDataInPacket')) {
      proto.receiveDataChunk = function receiveDataChunk(chunk) {
        this.sackNeeded = true;
        if (this.markReceived(chunk.tsn)) { this.sackImmediate = true; return; } // doppelt -> sofort
        this.sackHasNewDataInPacket = true; // jedes 2. Paket -> Bestätigung
        if (this.sackMisOrdered.size > 0) this.sackImmediate = true; // Lücke -> sofort
        const strom = this.getInboundStream(chunk.streamId);
        strom.addChunk(chunk);
        this.advertisedRwnd -= chunk.userData.length;
        for (const m of strom.popMessages()) {
          this.advertisedRwnd += m[2].length;
          this.receive(...m);
        }
      };
      proto.__panelSack = true;
    }
  } catch { /* NetherNet nicht installiert oder andere werift-Version: bleibt beim Original */ }
}

// Lesefehler einzelner Pakete (Protokoll leicht anders als erwartet)
const LESEFEHLER_RE = /read error|invalid tag|partialreaderror|deserializ|out of range|outside buffer|beyond buffer/i;

// Welche Version ein Server meldet - nur einmal pro Server+Protokoll ins Log
const gemeldeteVersionen = new Set();

// ---------- Texte: §-Formatierung -> Chat-Komponente ----------
const FARBEN = { 0: 'black', 1: 'dark_blue', 2: 'dark_green', 3: 'dark_aqua', 4: 'dark_red', 5: 'dark_purple', 6: 'gold', 7: 'gray', 8: 'dark_gray', 9: 'blue', a: 'green', b: 'aqua', c: 'red', d: 'light_purple', e: 'yellow', f: 'white', g: 'gold' };
const FORMAT = { l: 'bold', o: 'italic', n: 'underlined', m: 'strikethrough', k: 'obfuscated' };

function legacyZuKomponente(text) {
  const extra = [];
  let stil = {};
  let puffer = '';
  const raus = () => { if (puffer) { extra.push({ text: puffer, ...stil }); puffer = ''; } };
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '§' && i + 1 < s.length) {
      const c = s[i + 1].toLowerCase();
      i++;
      if (FARBEN[c]) { raus(); stil = { color: FARBEN[c] }; }
      else if (FORMAT[c]) { raus(); stil = { ...stil, [FORMAT[c]]: true }; }
      else if (c === 'r') { raus(); stil = {}; }
      // andere Codes (z.B. Geysers §z) einfach weglassen
      continue;
    }
    puffer += s[i];
  }
  raus();
  return extra.length ? { text: '', extra } : { text: '' };
}

function ohneFormat(text) { return String(text || '').replace(/§./g, ''); }

// Geyser schreibt vor GUI-Titel interne Codes wie "§z§3§r§r"
function titelSaeubern(name) { return String(name || '').replace(/^(?:§[z0-9a-fk-or])*?§r§r/i, '').replace(/^§z§./, ''); }

// ---------- Fenster (wie prismarine-windows) ----------
class Fenster extends EventEmitter {
  constructor(id, type, title, anzahlSlots, inventoryStart) {
    super();
    this.setMaxListeners(50);
    this.id = id;
    this.type = type;
    this.title = title;
    this.slots = new Array(anzahlSlots).fill(null);
    this.inventoryStart = inventoryStart;
    this.inventoryEnd = inventoryStart + 36;
    this.hotbarStart = this.inventoryEnd - 9;
    this.craftingResultSlot = -1;
    this.requiresConfirmation = false;
    this.selectedItem = null;
  }
  updateSlot(i, item) {
    const alt = this.slots[i];
    if (alt === item) return;
    // Gleiches Item kann im Inventar und im offenen Fenster stecken (andere Slotnummer):
    // dann eine flache Kopie mit eigener Slotnummer verwenden
    if (item && item.slot != null && item.slot !== i) item = { ...item, slot: i };
    else if (item) item.slot = i;
    if (alt && item && alt._roh === item._roh) return;
    this.slots[i] = item;
    this.emit('updateSlot', i, alt, item);
  }
  items() { return this.slots.slice(this.inventoryStart, this.inventoryEnd).filter(Boolean); }
  containerItems() { return this.slots.slice(0, this.inventoryStart).filter(Boolean); }
  emptySlotCount() { return this.slots.slice(this.inventoryStart, this.inventoryEnd).filter(s => !s).length; }
  firstEmptyInventorySlot() { for (let i = this.inventoryStart; i < this.inventoryEnd; i++) if (!this.slots[i]) return i; return null; }
  count(typ) { return this.items().filter(i => i.type === typ || i.name === typ).reduce((a, i) => a + i.count, 0); }
}

// ---------- der Bot ----------
class BedrockBot extends EventEmitter {
  constructor(opts) {
    super();
    this.setMaxListeners(100);
    this.edition = 'bedrock';
    this.opts = opts;
    this.username = opts.username || '';
    this.version = 'bedrock';
    this.majorVersion = 'bedrock';
    this.registry = opts.javaRegistry || null;
    this.entity = { position: new Vec3(0, 0, 0), velocity: new Vec3(0, 0, 0), yaw: 0, pitch: 0, eyeHeight: AUGENHOEHE, height: 1.8, onGround: true, isCollidedHorizontally: false, id: 0 };
    this.entities = {};
    this.health = 20;
    this.food = 20;
    this.foodSaturation = 5;
    this.experience = { level: 0, points: 0, progress: 0 };
    this.game = { gameMode: 'survival', dimension: 'overworld', difficulty: 'normal', levelType: 'default' };
    this.time = { timeOfDay: 0, day: 0, age: 0 };
    this.isRaining = false;
    this.players = {};
    this.player = { username: this.username, ping: 0, uuid: null, entity: this.entity };
    this.quickBarSlot = 0;
    this.heldItem = null;
    this.currentWindow = null;
    this.inventory = new Fenster(0, 'minecraft:inventory', 'Inventar', 46, 9);
    this.isAlive = true;
    this.spawnPoint = null;

    // Platzhalter, damit Panel-Code, der auf _client zugreift, nicht abstürzt
    const self = this;
    this._client = Object.assign(new EventEmitter(), {
      state: 'play',
      write() {},
      socket: { get destroyed() { return self._beendet; }, get writableEnded() { return self._beendet; }, destroy() { self.quit('Socket geschlossen'); } }
    });
    this._client.setMaxListeners(50);

    this._beendet = false;
    this._itemNamen = new Map();    // network_id -> 'minecraft:xyz'
    this._kistenNamen = new Map();  // "x,y,z" -> CustomName
    this._inhalt = new Map();       // window_id -> letzte inventory_content-Liste (roh)
    this._roh = { inventory: new Array(36).fill(null), armor: new Array(4).fill(null), offhand: [null], cursor: null, container: [] };
    this._anfrageId = -1;
    this._wartend = new Map();      // request_id -> resolve
    this._fensterTyp = null;
    this._itemCache = new WeakMap(); // Rohdaten -> Item (gleiche Objekte = keine Schein-Aenderungen)

    this._starten().catch(err => this._fehler(err));
  }

  // ---------- Verbindung ----------
  async _starten() {
    let bedrock;
    try {
      raknetPatchen();
      bedrock = require('bedrock-protocol');
      entlasten();
    } catch (err) {
      throw new Error('Bedrock-Unterstützung ist nicht installiert (' + err.message.split('\n')[0] + '). Im Panel-Ordner einmal "npm install" ausführen.');
    }
    const o = this.opts;

    // Verbindungsart: alter Weg (RakNet) oder neuer (NetherNet). Beide gleichzeitig
    // fragen; RakNet hat Vorrang, weil er ohne WebRTC auskommt.
    let version = o.version || process.env.MC_BEDROCK_VERSION || null;
    let transport = o.transport || null;
    let netherNet = null;
    if (!version || !transport) {
      const [rak, nn] = await Promise.allSettled([
        transport === 'nethernet' ? Promise.reject(new Error('übersprungen')) : bedrockPing(o.host, o.port, 5000),
        transport === 'raknet' ? Promise.reject(new Error('übersprungen')) : netherNetPing(o.host, o.port, 6000)
      ]);
      let protokoll = null;
      if (rak.status === 'fulfilled') {
        transport = 'raknet';
        protokoll = rak.value.protocol;
        this.serverInfo = rak.value;
      } else if (nn.status === 'fulfilled') {
        transport = 'nethernet';
        netherNet = nn.value;
        protokoll = nn.value.status?.protocol || null;
        this.serverInfo = nn.value.status;
      } else {
        throw new Error(`Bedrock-Server ${o.host}:${o.port} antwortet nicht (RakNet: ${rak.reason?.message} | NetherNet: ${nn.reason?.message})`);
      }
      if (!version) {
        if (protokoll) {
          const wahl = versionFuerProtokoll(protokoll);
          if (!wahl.version) throw new Error(wahl.fehler);
          const schluessel = `${o.host}:${o.port}|${transport}|${protokoll}`;
          if (!gemeldeteVersionen.has(schluessel)) {
            gemeldeteVersionen.add(schluessel);
            const sv = this.serverInfo?.version ? ` (${this.serverInfo.version})` : '';
            console.log(`[BEDROCK] ${o.host}:${o.port} (${transport === 'nethernet' ? 'NetherNet' : 'RakNet'}) meldet Protokoll ${protokoll}${sv} -> Bot nutzt Version ${wahl.version}`);
            if (wahl.warnung) console.warn('[BEDROCK] ' + wahl.warnung);
          }
          version = wahl.version;
          this.serverProtokoll = protokoll;
        } else {
          const { CURRENT_VERSION, Versions } = require('bedrock-protocol/src/options');
          version = Versions[CURRENT_VERSION] ? CURRENT_VERSION : Object.keys(Versions).reduce((a, v) => (Versions[v] > (Versions[a] || 0) ? v : a), Object.keys(Versions)[0]);
        }
      }
    } else if (transport === 'nethernet') {
      netherNet = await netherNetPing(o.host, o.port, 6000);
    }
    if (this._beendet) return;
    this.version = 'bedrock ' + version;
    this.transport = transport;

    const basis = {
      host: o.host,
      port: o.port,
      username: o.username,
      offline: !!o.offline,
      profilesFolder: o.profilesFolder,
      onMsaCode: o.onMsaCode,
      version,
      skipPing: true,
      followPort: false,
      connectTimeout: o.connectTimeout || 25000,
      viewDistance: 2,
      conLog: null
    };
    const c = transport === 'nethernet'
      ? bedrock.createClient({ ...basis, transport: 'nethernet', nethernet: { networkId: 1n, signalling: 'http', webrtcBackend: 'werift' } })
      : bedrock.createClient({ ...basis, transport: 'raknet', raknetBackend: 'jsp-raknet', useRaknetWorkers: false });
    this.client = c;
    try { this._steuerung = new (require('./bedrock-steuerung').BedrockSteuerung)(this, version); } catch (e) { this._steuerung = null; }
    this._paketFilter(c, version);
    if (transport === 'nethernet') this._netherNetAnmeldung(c, netherNet, version);

    c.on('join', () => { this.emit('login'); this._lebenszeichen(); });
    c.on('spawn', () => this._gespawnt());
    c.on('packet', () => this._lebenszeichen());
    c.on('disconnect', p => {
      const grund = ohneFormat(p?.message || p?.reason || 'Vom Server getrennt');
      this._kickGrund = grund;
      this.emit('kicked', JSON.stringify({ text: grund }), true);
    });
    c.on('error', err => this._fehler(err));
    c.on('close', () => this._ende(this._kickGrund || 'Verbindung geschlossen'));

    c.on('start_game', p => this._startGame(p));
    c.on('item_registry', p => this._itemRegistry(p.itemstates));
    c.on('text', p => this._text(p));
    c.on('update_attributes', p => this._attribute(p));
    c.on('set_health', p => { if (typeof p.health === 'number') this._gesundheit(p.health); });
    c.on('move_player', p => this._bewegung(p));
    c.on('set_time', p => { this.time.age = p.time; this.time.timeOfDay = ((p.time % 24000) + 24000) % 24000; this.time.day = Math.floor(p.time / 24000); });
    c.on('level_event', p => { if (p.event === 'start_rain') this.isRaining = true; if (p.event === 'stop_rain') this.isRaining = false; });
    c.on('correct_player_move_prediction', p => {
      if (p.prediction_type !== 'player' || !p.position) return;
      this.entity.position = new Vec3(p.position.x, p.position.y - AUGENHOEHE, p.position.z);
      this._steuerung?.teleport();
    });
    c.on('change_dimension', p => { this._steuerung?.weltLeeren(); this.game.dimension = String(p.dimension || 'overworld'); this.emit('game'); });
    c.on('set_player_game_type', p => { this.game.gameMode = String(p.gamemode || this.game.gameMode); this.emit('game'); });
    c.on('player_list', p => this._spielerliste(p));
    c.on('respawn', p => this._respawn(p));

    c.on('inventory_content', p => this._inventarInhalt(p));
    c.on('inventory_slot', p => this._inventarSlot(p));
    c.on('container_open', p => this._fensterAuf(p));
    c.on('container_close', p => this._fensterZu(p));
    c.on('block_entity_data', p => this._kistenName(p));
    c.on('item_stack_response', p => this._stackAntwort(p));
    c.on('player_hotbar', p => { if (typeof p.selected_slot === 'number') this._hotbarGewaehlt(p.selected_slot); });
    c.on('mob_equipment', p => { if (String(p.runtime_entity_id) === String(this._runtimeId) && typeof p.selected_slot === 'number') this._hotbarGewaehlt(p.selected_slot); });
  }

  // Nur die Pakete zerlegen, die der Bot braucht (spart viel CPU und vermeidet
  // Lesefehler in Paketen, die sich in neuen Versionen geändert haben)
  _paketFilter(c, version) {
    let zuordnung;
    try { zuordnung = require('minecraft-data')('bedrock_' + version).protocol.types.mcpe_packet[1][0].type[1].mappings; } catch { return; }
    const name = {};
    const id = {};
    for (const [nr, n] of Object.entries(zuordnung)) { name[Number(nr)] = n; id[n] = Number(nr); }
    const zusatz = String(process.env.MC_BEDROCK_KEEP_PACKETS || '').split(',').map(x => x.trim()).filter(Boolean);
    const filterAn = process.env.MC_BEDROCK_PACKET_FILTER !== '0' && PFLICHT.every(n => id[n] != null);
    const lesen = new Set([...GELESEN, ...zusatz].map(n => id[n]).filter(n => n != null));
    const eigene = new Set(NUR_EIGENE.map(n => id[n]).filter(n => n != null));
    const welt = new Map(WELT_PAKETE.filter(n => id[n] != null).map(n => [id[n], n]));
    const befehle = id.available_commands;
    const original = c.readPacket.bind(c);
    this.uebersprungen = 0;
    c.readPacket = (paket) => {
      let nr = null;
      try {
        const [kopf, pos] = varintLesen(paket, 0);
        if (kopf !== null) {
          nr = Number(kopf & 0x3ffn);
          if (filterAn) {
            if (nr === befehle) { this._befehleRoh = Buffer.from(paket); this._befehle = null; this.uebersprungen++; return; }
            if (welt.has(nr) && this._steuerung) { this._steuerung.roh(welt.get(nr), paket); this.uebersprungen++; this._lebenszeichen(); return; }
            if (!lesen.has(nr)) { this.uebersprungen++; this._lebenszeichen(); return; }
            if (eigene.has(nr) && this._runtimeId != null) {
              const [rid] = varintLesen(paket, pos);
              if (rid !== null && rid !== BigInt(this._runtimeId)) { this.uebersprungen++; this._lebenszeichen(); return; }
            }
          }
        }
      } catch {}
      this._letztesPaket = nr != null ? (name[nr] || 'Paket ' + nr) : null;
      return original(paket);
    };
  }

  // Ersetzt die LAN-Suche der nethernet-Bibliothek: das Angebot geht per HTTP(S)
  // an den Server, die Antwort zurück an die Bibliothek.
  _netherNetAnmeldung(c, ping, version) {
    const { SignalStructure, SignalType } = require('nethernet');
    const setzen = () => {
      const nn = c.connection?.nethernet;
      if (!nn) return false;
      // 5 s (Standard) für ICE + DTLS + Datenkanal reichen unter Last knapp nicht
      if (!(nn.inactivityTimeoutMs >= 15000)) nn.inactivityTimeoutMs = 15000;
      const info = { version, protocol: require('bedrock-protocol/src/options').Versions[version] || 0, platform: 7 };
      nn.signalHandler = async (signal) => {
        if (signal.type !== SignalType.ConnectRequest) return; // Kandidaten stecken schon im Angebot
        try {
          const res = await httpAnfrage({
            host: this.opts.host, port: this.opts.port, secure: !!ping?.secure, method: 'POST',
            path: '/v1/join/' + String(nn.networkId) + clientInfoQuery(info),
            body: signal.data, contentType: 'application/sdp', accept: 'application/sdp', timeout: 15000
          });
          if (res.status === 403) throw new Error('Server hat die Verbindung abgelehnt (HTTP 403 - Xbox-Login nicht akzeptiert?)');
          if (res.status === 429) throw new Error('Server sagt: zu viele Verbindungsversuche (HTTP 429)');
          if (res.status < 200 || res.status >= 300) throw new Error('NetherNet-Anmeldung: HTTP ' + res.status);
          if (!String(res.body || '').startsWith('v=')) throw new Error('NetherNet-Anmeldung: Server schickte keine WebRTC-Antwort');
          if (this._beendet) return;
          nn.handleSignal(new SignalStructure(SignalType.ConnectResponse, signal.connectionId, res.body, nn.serverNetworkId));
        } catch (err) {
          this._fehler(err);
          try { c.close(); } catch {}
        }
      };
      // Nur für Tests ohne Microsoft-Login (offline): selbst ausgestellte Identität,
      // die Geyser nur mit abgeschalteter Xbox-Prüfung annimmt. Mit Login setzt
      // bedrock-protocol die echte Identität (Multiplayer-Token) selbst.
      if (this.opts.offline && !nn.identity && c.ecdhKeyPair) {
        const crypto = require('crypto');
        const cpk = c.ecdhKeyPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
        const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
        const kopf = b64({ alg: 'ES384', typ: 'JWT' });
        const inhalt = b64({ cpk, exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000) });
        const sig = crypto.sign('sha384', Buffer.from(kopf + '.' + inhalt), { key: c.ecdhKeyPair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
        nn.identity = { privateKey: c.ecdhKeyPair.privateKey, token: kopf + '.' + inhalt + '.' + sig };
      }
      // Lief der Verbindungsaufbau schon los (ohne Login sofort), wartet die
      // Bibliothek auf eine LAN-Antwort -> stattdessen jetzt das Angebot schicken
      if (nn._pendingConnect) {
        nn._pendingConnect = false;
        nn.startOffer();
      }
      return true;
    };
    if (!setzen()) c.once('connect_allowed', setzen);
  }

  _lebenszeichen() {
    const jetzt = Date.now();
    if (this._letztesLeben && jetzt - this._letztesLeben < 5000) return;
    this._letztesLeben = jetzt;
    this._client.emit('keep_alive', {});
  }

  _fehler(err) {
    if (this._beendet) return;
    let msg = err?.message || String(err);
    // Abgebrochene Web-Anfrage (Microsoft/Xbox/PlayFab-Anmeldung)
    if (/^(terminated|fetch failed)$/i.test(msg)) {
      const grund = err?.cause?.code || err?.cause?.message || '';
      console.error(`[BEDROCK] ${this.username}: Anmeldung abgebrochen (${msg}${grund ? ': ' + grund : ''})`, err?.cause || '');
      const alt = Number(process.versions.node.split('.')[0]) < 20;
      msg = `Anmeldung bei Microsoft/Xbox abgebrochen (${msg}${grund ? ': ' + grund : ''}).` +
        (alt ? ` Dein Node ${process.version} ist zu alt - bitte Node 22 installieren.` : ' Internetverbindung prüfen, es wird erneut versucht.');
      err = new Error(msg);
    }
    // Ein einzelnes Paket liess sich nicht lesen: überspringen, Verbindung bleibt.
    // Nur ohne start_game (Spielerdaten) geht es nicht weiter.
    if (this.client && LESEFEHLER_RE.test(msg)) {
      const paket = this._letztesPaket || 'unbekannt';
      const e = new Error(`Bedrock-Paket "${paket}" konnte nicht gelesen werden: ${msg.slice(0, 300)}`);
      e.bedrockPaket = paket;
      e.lesefehler = true;
      this.emit('error', e);
      if (paket === 'start_game' && !this._gespawntJe) setTimeout(() => this._ende(e.message), 50);
      return;
    }
    this.emit('error', err instanceof Error ? err : new Error(msg));
    // Fehler vor dem Verbinden: es kommt kein 'close' -> selbst beenden
    if (!this.client || !this._gespawntJe) setTimeout(() => this._ende(msg), 50);
  }

  _ende(grund) {
    if (this._beendet) return;
    this._beendet = true;
    for (const [, w] of this._wartend) w.resolve(false);
    this._wartend.clear();
    try { this._steuerung?.stop(); } catch {}
    try { this.client?.close(); } catch {}
    this.emit('end', grund);
  }

  quit(grund) {
    if (this._beendet) return;
    try { this.client?.disconnect?.(grund || 'disconnect'); } catch {}
    setTimeout(() => this._ende(grund || 'Beendet'), 300);
  }
  end(grund) { this.quit(grund); }

  // ---------- Spielstart ----------
  _startGame(p) {
    this._runtimeId = p.runtime_entity_id;
    this._uniqueId = p.entity_id;
    this.entity.id = Number(p.runtime_entity_id) || 0;
    if (p.player_position) this.entity.position = new Vec3(p.player_position.x, p.player_position.y - AUGENHOEHE, p.player_position.z);
    this.game.gameMode = String(p.player_gamemode || 'survival');
    this.game.dimension = String(p.dimension || 'overworld');
    if (p.itemstates) this._itemRegistry(p.itemstates);
  }

  _itemRegistry(liste) {
    for (const s of liste || []) this._itemNamen.set(s.runtime_id, s.name);
  }

  _gespawnt() {
    this._gespawntJe = true;
    // Eigener Name, wie ihn der Java-Server sieht (Geyser setzt oft einen Punkt davor)
    if (!this.username) this.username = this.client?.profile?.name || this.opts.username || '';
    this.player.username = this.username;
    this.emit('spawn');
    this.emit('health');
  }

  _respawn(p) {
    // Bedrock-Respawn-Ablauf: Server schickt state 1 -> Client antwortet mit state 2
    if (p.position) this.entity.position = new Vec3(p.position.x, p.position.y - AUGENHOEHE, p.position.z);
    // state 0 = Server sucht Platz, 1 = Server bereit, 2 = Client bereit
    if (p.state === 1 && !this.isAlive) {
      try { this.client.queue('respawn', { position: p.position, state: 2, runtime_entity_id: this._runtimeId }); } catch {}
    }
  }

  _wiederbeleben(versuch) {
    clearTimeout(this._wiederTimer);
    if (this.isAlive || this._beendet || versuch > 10) return;
    this._wiederTimer = setTimeout(() => {
      if (this.isAlive || this._beendet) return;
      const pos = this.entity.position;
      try { this.client.queue('respawn', { position: { x: pos.x, y: pos.y + AUGENHOEHE, z: pos.z }, state: 2, runtime_entity_id: this._runtimeId }); } catch {}
      this._wiederbeleben(versuch + 1);
    }, versuch === 0 ? 1200 : 4000);
  }

  // Wie mineflayer: nach dem Tod neu spawnen
  respawn() {
    try { this.client.queue('player_action', { runtime_entity_id: this._runtimeId, action: 'respawn', position: { x: 0, y: 0, z: 0 }, result_position: { x: 0, y: 0, z: 0 }, face: -1 }); } catch {}
  }

  _attribute(p) {
    if (String(p.runtime_entity_id) !== String(this._runtimeId)) return;
    let gesundheit = null;
    for (const a of p.attributes || []) {
      if (a.name === 'minecraft:health') gesundheit = a.current;
      if (a.name === 'minecraft:player.hunger') this.food = Math.round(a.current);
      if (a.name === 'minecraft:player.saturation') this.foodSaturation = a.current;
      if (a.name === 'minecraft:player.level') this.experience.level = Math.round(a.current);
      if (a.name === 'minecraft:player.experience') this.experience.progress = a.current;
    }
    if (gesundheit !== null) this._gesundheit(gesundheit);
    else this.emit('health');
  }

  _gesundheit(wert) {
    const vorher = this.health;
    this.health = wert;
    this.emit('health');
    if (wert < vorher) this.emit('entityHurt', this.entity);
    if (wert <= 0 && this.isAlive) {
      this.isAlive = false;
      this.emit('death');
      // Wie mineflayer: automatisch wiederbeleben (Bedrock: "Client bereit" schicken)
      this._wiederbeleben(0);
    } else if (wert > 0 && !this.isAlive) {
      this.isAlive = true;
      this.emit('respawn');
    }
  }

  _bewegung(p) {
    if (String(p.runtime_id) !== String(this._runtimeId)) return;
    this.entity.position = new Vec3(p.position.x, p.position.y - AUGENHOEHE, p.position.z);
    this.entity.yaw = p.yaw;
    this.entity.pitch = p.pitch;
    this.entity.onGround = !!p.on_ground;
    // Vom Server versetzt (Geyser schickt Java-Teleports so): beim Steuern bestätigen
    if (p.mode !== 'rotation') this._steuerung?.teleport();
    this.emit('move');
  }

  _spielerliste(p) {
    for (const r of p.records?.records || []) {
      if (p.records.type === 'add') {
        const s = { username: r.username, uuid: r.uuid, ping: 0, entity: null, xuid: r.xbox_user_id };
        const neu = !this.players[r.username];
        this.players[r.username] = s;
        if (String(r.entity_unique_id) === String(this._uniqueId) && r.username) {
          const erstesMal = !this.nameVomServer;
          this.nameVomServer = true; // so heißt der Bot wirklich auf dem Server (z.B. ".Name")
          this.username = r.username;
          this.player.username = r.username;
          this.player.uuid = r.uuid;
          if (erstesMal) this.emit('bedrockName', r.username);
        }
        if (neu) this.emit('playerJoined', s);
      } else {
        const name = Object.keys(this.players).find(n => this.players[n].uuid === r.uuid);
        if (name) { const s = this.players[name]; delete this.players[name]; this.emit('playerLeft', s); }
      }
    }
  }

  // ---------- Chat ----------
  _text(p) {
    let roh = p.message || '';
    if (/^geyseropt:/.test(roh)) return; // Geysers Angriffs-Abklingzeit u.ae.
    if ((p.type === 'translation' || p.type === 'popup' || p.type === 'jukebox_popup') && Array.isArray(p.parameters)) {
      let i = 0;
      roh = roh.replace(/%(?:\d+\$)?s/g, () => p.parameters[i++] ?? '');
    }
    if ((p.type === 'chat' || p.type === 'whisper' || p.type === 'announcement') && p.source_name) {
      roh = `<${p.source_name}> ${roh}`;
    }
    if (p.type === 'json' || p.type === 'json_whisper' || p.type === 'json_announcement') {
      try {
        const j = JSON.parse(roh);
        roh = (j.rawtext || []).map(t => t.text || '').join('');
      } catch {}
    }
    const position = p.type === 'tip' || p.type === 'popup' || p.type === 'jukebox_popup' ? 'game_info' : p.type === 'chat' ? 'chat' : 'system';
    let msg;
    try {
      const ChatMessage = this.opts.ChatMessage;
      msg = new ChatMessage(legacyZuKomponente(roh));
    } catch {
      msg = { toString: () => ohneFormat(roh), toMotd: () => roh, toAnsi: () => ohneFormat(roh), json: { text: ohneFormat(roh) } };
    }
    this.emit('message', msg, position, null);
    this.emit('messagestr', ohneFormat(roh), position, msg);
  }

  chat(nachricht) {
    if (!this.client || this._beendet) return;
    const text = String(nachricht);
    if (text.startsWith('/')) {
      this.client.queue('command_request', {
        command: text,
        origin: { type: 'player', uuid: this.player.uuid || this.client.profile?.uuid || '00000000-0000-0000-0000-000000000000', request_id: '', player_entity_id: 0n },
        internal: false,
        version: '52'
      });
      return;
    }
    this.client.queue('text', {
      needs_translation: false,
      category: 'authored',
      type: 'chat',
      source_name: this.username,
      message: text,
      xuid: this.client.profile?.xuid ? String(this.client.profile.xuid) : '',
      platform_chat_id: '',
      has_filtered_message: false
    });
  }

  whisper(name, text) { this.chat(`/msg ${name} ${text}`); }

  // ---------- Items ----------
  _itemAusRoh(r) {
    if (!r || !r.network_id || !r.count) return null;
    const schon = this._itemCache.get(r);
    if (schon) return schon;
    const it = this._itemBauen(r);
    this._itemCache.set(r, it);
    return it;
  }

  _itemBauen(r) {
    const voll = this._itemNamen.get(r.network_id) || 'minecraft:unknown';
    const name = voll.replace(/^minecraft:/, '');
    const nbt = r.extra?.nbt?.nbt?.value || null;
    const display = nbt?.display?.value || null;
    const reg = this.registry?.itemsByName?.[name] || null;
    let customLore = null;
    try { const l = display?.Lore?.value?.value; if (Array.isArray(l)) customLore = l; } catch {}
    let enchants = [];
    try { const e = nbt?.ench?.value?.value; if (Array.isArray(e)) enchants = e.map(x => ({ name: String(x.id?.value ?? ''), lvl: x.lvl?.value || 1 })); } catch {}
    return {
      type: reg ? reg.id : -1,
      name,
      count: r.count,
      metadata: r.metadata || 0,
      displayName: reg ? reg.displayName : name.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
      stackSize: reg ? reg.stackSize : 64,
      maxDurability: reg?.maxDurability || null,
      durabilityUsed: typeof nbt?.Damage?.value === 'number' ? nbt.Damage.value : 0,
      customName: display?.Name?.value || null,
      customLore,
      enchants,
      nbt: null,
      slot: null,
      _stackId: r.has_stack_id ? (r.stack_id?.id ?? r.stack_id ?? 0) : 0,
      _roh: r
    };
  }

  _hotbarGewaehlt(n) {
    if (n < 0 || n > 8) return;
    this.quickBarSlot = n;
    this._heldAktualisieren();
  }

  _heldAktualisieren() {
    const neu = this.inventory.slots[36 + this.quickBarSlot] || null;
    const gleich = (x, y) => x === y || (x && y && x._roh === y._roh);
    if (!gleich(neu, this.heldItem)) {
      this.heldItem = neu;
      this.emit('heldItemChanged', neu);
    }
  }

  // Bedrock-Inventar (0-8 Hotbar, 9-35 Rest) -> Java-Inventarslots (36-44, 9-35)
  _invJava(i) { return i < 9 ? 36 + i : i; }

  _inventarAufbauen() {
    const inv = this.inventory;
    const r = this._roh;
    for (let i = 0; i < 36; i++) inv.updateSlot(this._invJava(i), this._itemAusRoh(r.inventory[i]));
    for (let i = 0; i < 4; i++) inv.updateSlot(5 + i, this._itemAusRoh(r.armor[i]));
    inv.updateSlot(45, this._itemAusRoh(r.offhand[0]));
    inv.selectedItem = this._itemAusRoh(r.cursor);
    this._heldAktualisieren();
    if (this.currentWindow) this._fensterSpiegeln();
  }

  // Offenes Fenster: Container-Teil + Spielerinventar wie bei Java
  _fensterSpiegeln() {
    const w = this.currentWindow;
    if (!w) return;
    const n = w.inventoryStart;
    for (let i = 0; i < n; i++) w.updateSlot(i, this._itemAusRoh(this._roh.container[i]));
    for (let i = 9; i < 36; i++) w.updateSlot(n + i - 9, this._itemAusRoh(this._roh.inventory[i]));
    for (let i = 0; i < 9; i++) w.updateSlot(n + 27 + i, this._itemAusRoh(this._roh.inventory[i]));
    w.selectedItem = this._itemAusRoh(this._roh.cursor);
  }

  _inventarInhalt(p) {
    const id = p.window_id;
    const liste = p.input || [];
    if (id === 'inventory' || id === 0) this._roh.inventory = liste.slice(0, 36).concat(new Array(Math.max(0, 36 - liste.length)).fill(null));
    else if (id === 'armor' || id === 120) this._roh.armor = liste.slice(0, 4);
    else if (id === 'offhand' || id === 119) this._roh.offhand = liste.slice(0, 1);
    else if (id === 'ui' || id === 124) { this._roh.cursor = liste[0] || null; }
    else {
      this._inhalt.set(String(id), liste);
      if (this.currentWindow && String(this.currentWindow.id) === String(id)) {
        this._roh.container = liste;
        if (liste.length !== this.currentWindow.inventoryStart) this._fensterNeuGroesse(liste.length);
      }
    }
    this._inventarAufbauen();
  }

  _inventarSlot(p) {
    const id = p.window_id;
    if (id === 'inventory' || id === 0) this._roh.inventory[p.slot] = p.item;
    else if (id === 'armor' || id === 120) this._roh.armor[p.slot] = p.item;
    else if (id === 'offhand' || id === 119) this._roh.offhand[0] = p.item;
    else if (id === 'ui' || id === 124) { if (p.slot === 0) this._roh.cursor = p.item; else return; }
    else {
      const liste = this._inhalt.get(String(id)) || [];
      liste[p.slot] = p.item;
      this._inhalt.set(String(id), liste);
      if (this.currentWindow && String(this.currentWindow.id) === String(id)) this._roh.container[p.slot] = p.item;
    }
    this._inventarAufbauen();
  }

  _kistenName(p) {
    const n = p.nbt?.value?.CustomName?.value;
    if (n !== undefined) this._kistenNamen.set(`${p.position.x},${p.position.y},${p.position.z}`, n);
  }

  // Bedrock: Klicks im eigenen Inventar gehen nur, wenn es "offen" ist.
  // Vor dem Klick öffnen, nach kurzer Ruhe wieder schließen.
  async _inventarOeffnen() {
    clearTimeout(this._invZuTimer);
    this._invZuTimer = setTimeout(() => this._inventarSchliessen(), 2000);
    if (this._invOffen) return true;
    const ok = await new Promise(resolve => {
      const t = setTimeout(() => { this._invWarter = null; resolve(false); }, 1500);
      this._invWarter = () => { clearTimeout(t); this._invWarter = null; resolve(true); };
      try { this.client.queue('interact', { action_id: 'open_inventory', target_entity_id: this._runtimeId, has_position: false }); } catch { clearTimeout(t); resolve(false); }
    });
    this._invOffen = ok;
    return ok;
  }

  _inventarSchliessen() {
    clearTimeout(this._invZuTimer);
    if (!this._invOffen) return;
    this._invOffen = false;
    try { this.client.queue('container_close', { window_id: 'inventory', window_type: 'inventory', server: false }); } catch {}
  }

  _fensterAuf(p) {
    const id = p.window_id;
    if (id === 'inventory' || p.window_type === 'inventory') {
      this._invOffen = true;
      if (this._invWarter) this._invWarter();
      return;
    }
    // Ein echtes Fenster ersetzt das geöffnete Inventar
    this._invOffen = false;
    clearTimeout(this._invZuTimer);
    // Spielerinventar/Rüstung usw. sind keine eigenen Fenster
    if (typeof id === 'string' && id !== 'first' && id !== 'last' && !/^\d+$/.test(id)) return;
    const liste = this._inhalt.get(String(id)) || [];
    const groesse = liste.length || (p.window_type === 'hopper' ? 5 : p.window_type === 'dispenser' || p.window_type === 'dropper' ? 9 : 27);
    const name = this._kistenNamen.get(`${p.coordinates.x},${p.coordinates.y},${p.coordinates.z}`);
    const titel = titelSaeubern(name || '');
    const javaTyp = p.window_type === 'hopper' ? 'minecraft:hopper'
      : (p.window_type === 'dispenser' || p.window_type === 'dropper') ? 'minecraft:generic_3x3'
        : `minecraft:generic_9x${Math.max(1, Math.ceil(groesse / 9))}`;
    const w = new Fenster(id, javaTyp, JSON.stringify(legacyZuKomponente(titel)), groesse + 36, groesse);
    w._bedrockTyp = p.window_type;
    w._slotTyp = p.window_type === 'hopper' ? 'container' : p.window_type === 'dispenser' || p.window_type === 'dropper' ? 'container' : 'container';
    this._roh.container = liste;
    this.currentWindow = w;
    this._fensterSpiegeln();
    this.emit('windowOpen', w);
  }

  _fensterNeuGroesse(n) {
    const alt = this.currentWindow;
    const w = new Fenster(alt.id, `minecraft:generic_9x${Math.max(1, Math.ceil(n / 9))}`, alt.title, n + 36, n);
    w._bedrockTyp = alt._bedrockTyp;
    w._slotTyp = alt._slotTyp;
    this.currentWindow = w;
  }

  _fensterZu(p) {
    if (p.window_id === 'inventory' || p.window_type === 'inventory') { this._invOffen = false; return; }
    const w = this.currentWindow;
    if (!w || String(w.id) !== String(p.window_id)) return;
    this.currentWindow = null;
    this.emit('windowClose', w);
  }

  closeWindow(w) {
    const fenster = w || this.currentWindow;
    if (!fenster || fenster === this.inventory) { this._inventarSchliessen(); return Promise.resolve(); }
    try { this.client.queue('container_close', { window_id: fenster.id, window_type: fenster._bedrockTyp || 'container', server: false }); } catch {}
    if (this.currentWindow === fenster) {
      this.currentWindow = null;
      this.emit('windowClose', fenster);
    }
    return Promise.resolve();
  }

  // Java-Slot im aktuellen Fenster -> Bedrock-Slot { typ, slot, roh }
  _bedrockSlot(fenster, javaSlot) {
    if (fenster && fenster !== this.inventory) {
      const n = fenster.inventoryStart;
      if (javaSlot < n) return { typ: fenster._slotTyp || 'container', slot: javaSlot, liste: 'container', index: javaSlot };
      const i = javaSlot - n;
      if (i < 27) return { typ: 'inventory', slot: 9 + i, liste: 'inventory', index: 9 + i };
      if (i < 36) return { typ: 'hotbar', slot: i - 27, liste: 'inventory', index: i - 27 };
      return null;
    }
    if (javaSlot >= 9 && javaSlot <= 35) return { typ: 'inventory', slot: javaSlot, liste: 'inventory', index: javaSlot };
    if (javaSlot >= 36 && javaSlot <= 44) return { typ: 'hotbar', slot: javaSlot - 36, liste: 'inventory', index: javaSlot - 36 };
    if (javaSlot >= 5 && javaSlot <= 8) return { typ: 'armor', slot: javaSlot - 5, liste: 'armor', index: javaSlot - 5 };
    if (javaSlot === 45) return { typ: 'offhand', slot: 0, liste: 'offhand', index: 0 };
    return null;
  }

  _rohAn(b) { return b ? (this._roh[b.liste] || [])[b.index] || null : null; }
  _stackId(r) { return r && r.network_id && r.count ? (r.stack_id?.id ?? r.stack_id ?? 0) : 0; }
  _info(b) { return { slot_type: { container_id: b.typ }, slot: b.slot, stack_id: this._stackId(this._rohAn(b)) }; }
  _cursorInfo() { return { slot_type: { container_id: 'cursor' }, slot: 0, stack_id: this._stackId(this._roh.cursor) }; }

  _anfrage(aktionen) {
    const id = this._anfrageId;
    this._anfrageId -= 2;
    return new Promise(resolve => {
      const t = setTimeout(() => { this._wartend.delete(id); resolve(false); }, 2500);
      this._wartend.set(id, { resolve: ok => { clearTimeout(t); resolve(ok); } });
      try {
        this.client.queue('item_stack_request', { requests: [{ request_id: id, actions: aktionen, custom_names: [], cause: -1 }] });
      } catch (err) {
        clearTimeout(t);
        this._wartend.delete(id);
        resolve(false);
      }
    });
  }

  _stackAntwort(p) {
    for (const r of p.responses || []) {
      const w = this._wartend.get(r.request_id);
      if (r.status === 'ok') {
        // Neue Stack-IDs und Mengen übernehmen (Item-Art bleibt, Geyser schickt gleich den vollen Stand)
        for (const c of r.containers || []) {
          const typ = c.slot_type?.container_id;
          for (const s of c.slots || []) {
            let liste = null, index = s.slot;
            if (typ === 'cursor') { liste = 'cursor'; }
            else if (typ === 'inventory' || typ === 'hotbar' || typ === 'hotbar_and_inventory') liste = 'inventory';
            else if (typ === 'armor') liste = 'armor';
            else if (typ === 'offhand') liste = 'offhand';
            else liste = 'container';
            const alt = liste === 'cursor' ? this._roh.cursor : (this._roh[liste] || [])[index];
            const neu = s.count > 0 && alt ? { ...alt, count: s.count, has_stack_id: true, stack_id: s.item_stack_id } : null;
            if (liste === 'cursor') this._roh.cursor = neu; else if (this._roh[liste]) this._roh[liste][index] = neu;
          }
        }
        this._inventarAufbauen();
      }
      if (w) { this._wartend.delete(r.request_id); w.resolve(r.status === 'ok'); }
    }
  }

  // Lokale Vorhersage, damit direkt folgende Klicks mit dem richtigen Stand arbeiten
  _setzen(b, roh) {
    if (!b) this._roh.cursor = roh;
    else if (this._roh[b.liste]) this._roh[b.liste][b.index] = roh;
  }

  _zielFuerShift(fenster, javaSlot, roh) {
    const gleich = x => x && x.network_id === roh.network_id && x.metadata === roh.metadata && x.count < 64;
    const leer = x => !x || !x.network_id || !x.count;
    const ziele = [];
    if (fenster && fenster !== this.inventory) {
      const n = fenster.inventoryStart;
      if (javaSlot < n) {
        // Container -> Inventar (Java füllt von hinten: Hotbar zuerst)
        for (let j = n + 35; j >= n; j--) ziele.push(j);
      } else {
        for (let j = 0; j < n; j++) ziele.push(j);
      }
    } else if (javaSlot >= 36) { for (let j = 9; j <= 35; j++) ziele.push(j); } else { for (let j = 36; j <= 44; j++) ziele.push(j); }
    const bs = ziele.map(j => this._bedrockSlot(fenster, j)).filter(Boolean);
    return bs.find(b => gleich(this._rohAn(b))) || bs.find(b => leer(this._rohAn(b))) || null;
  }

  // Wie mineflayer: clickWindow(slot, mouseButton, mode)
  // mode 0 = Klick, 1 = Shift-Klick, 2 = Zifferntaste, 4 = Werfen
  async clickWindow(javaSlot, mouseButton = 0, mode = 0) {
    if (!this.client || this._beendet) throw new Error('Bot ist nicht verbunden');
    const fenster = this.currentWindow || this.inventory;
    if (mode === 6) throw new Error('Doppelklick gibt es bei Bedrock nicht');

    if (javaSlot === -999) {
      if (fenster === this.inventory) await this._inventarOeffnen();
      // Klick ausserhalb: Cursor werfen
      const c = this._roh.cursor;
      if (!c) return;
      const anzahl = mouseButton === 1 ? 1 : c.count;
      const ok = await this._anfrage([{ type_id: 'drop', count: anzahl, source: this._cursorInfo(), randomly: false }]);
      if (ok) this._setzen(null, anzahl >= c.count ? null : { ...c, count: c.count - anzahl });
      return;
    }

    const b = this._bedrockSlot(fenster, javaSlot);
    if (!b) throw new Error(`Slot ${javaSlot} gibt es bei Bedrock nicht`);
    if (fenster === this.inventory && !(await this._inventarOeffnen())) throw new Error('Inventar ließ sich nicht öffnen');
    const roh = this._rohAn(b);
    const cursor = this._roh.cursor;

    if (mode === 4) {
      if (!roh) return;
      const anzahl = mouseButton === 1 ? roh.count : 1;
      const anfrage = this._anfrage([{ type_id: 'drop', count: anzahl, source: this._info(b), randomly: false }]);
      this._setzen(b, anzahl >= roh.count ? null : { ...roh, count: roh.count - anzahl });
      this._inventarAufbauen();
      return anfrage;
    }

    if (mode === 2) {
      const ziel = this._bedrockSlot(this.currentWindow || this.inventory, (fenster === this.inventory ? 36 : fenster.inventoryStart + 27) + mouseButton);
      if (!ziel) return;
      await this._anfrage([{ type_id: 'swap', source: this._info(b), destination: this._info(ziel) }]);
      return;
    }

    if (mode === 1) {
      if (!roh) return;
      const ziel = this._zielFuerShift(fenster, javaSlot, roh);
      if (!ziel) return;
      const zielRoh = this._rohAn(ziel);
      const platz = zielRoh ? Math.max(0, 64 - zielRoh.count) : roh.count;
      const anzahl = Math.min(roh.count, platz);
      if (!anzahl) return;
      const anfrage = this._anfrage([{ type_id: 'place', count: anzahl, source: this._info(b), destination: this._info(ziel) }]);
      this._verschieben(b, ziel, anzahl);
      return anfrage;
    }

    // mode 0: normaler Links-/Rechtsklick über den Cursor
    if (!cursor) {
      if (!roh) {
        // Leerer Slot, leerer Cursor: Java schickt trotzdem einen Klick, Bedrock kann das nicht
        return;
      }
      const anzahl = mouseButton === 1 ? Math.ceil(roh.count / 2) : roh.count;
      const anfrage = this._anfrage([{ type_id: 'take', count: anzahl, source: this._info(b), destination: this._cursorInfo() }]);
      this._verschieben(b, null, anzahl);
      return anfrage;
    }
    if (!roh || (roh.network_id === cursor.network_id && roh.metadata === cursor.metadata)) {
      const platz = roh ? Math.max(0, 64 - roh.count) : cursor.count;
      const anzahl = Math.min(mouseButton === 1 ? 1 : cursor.count, platz);
      if (!anzahl) return;
      const anfrage = this._anfrage([{ type_id: 'place', count: anzahl, source: this._cursorInfo(), destination: this._info(b) }]);
      this._verschieben(null, b, anzahl);
      return anfrage;
    }
    const anfrage = this._anfrage([{ type_id: 'swap', source: this._cursorInfo(), destination: this._info(b) }]);
    this._setzen(b, cursor);
    this._setzen(null, roh);
    this._inventarAufbauen();
    return anfrage;
  }

  // Vorhersage: anzahl Items von a nach z (null = Cursor)
  _verschieben(a, z, anzahl) {
    const quelle = a ? this._rohAn(a) : this._roh.cursor;
    if (!quelle) return;
    const ziel = z ? this._rohAn(z) : this._roh.cursor;
    const rest = quelle.count - anzahl;
    this._setzen(a, rest > 0 ? { ...quelle, count: rest } : null);
    this._setzen(z, ziel ? { ...ziel, count: ziel.count + anzahl } : { ...quelle, count: anzahl });
    this._inventarAufbauen();
  }

  // mineflayer-Kompatibilität
  simpleClick = {
    leftMouse: slot => this.clickWindow(slot, 0, 0),
    rightMouse: slot => this.clickWindow(slot, 1, 0)
  };

  async moveSlotItem(von, nach) {
    await this.clickWindow(von, 0, 0);
    await this.clickWindow(nach, 0, 0);
  }

  async tossStack(item) {
    if (!item || item.slot == null) return;
    await this.clickWindow(item.slot, 1, 4);
  }

  async toss(itemType, metadata, anzahl) {
    const it = this.inventory.items().find(i => i.type === itemType || i.name === itemType);
    if (!it) return;
    if (anzahl == null || anzahl >= it.count) return this.tossStack(it);
    for (let i = 0; i < anzahl; i++) await this.clickWindow(it.slot, 0, 4);
  }

  setQuickBarSlot(n) {
    if (n < 0 || n > 8 || !this.client) return;
    this.quickBarSlot = n;
    // Item OHNE Stack-ID mitschicken: Geysers Schnell-Leser für dieses Paket erwartet
    // bei einer Stack-ID noch das alte Format (mit Art-Kennung davor) und kickt sonst
    // mit "Invalid packet received!". Geyser nutzt vom Paket ohnehin nur die Slotnummer.
    const roh = this._roh.inventory[n];
    const item = roh && roh.network_id
      ? { ...roh, has_stack_id: false, stack_id: undefined }
      : { network_id: 0, count: 0, metadata: 0, has_stack_id: false, block_runtime_id: 0, extra: { has_nbt: 'false', can_place_on: [], can_destroy: [] } };
    try {
      this.client.queue('mob_equipment', { runtime_entity_id: this._runtimeId, item, slot: n, selected_slot: n, window_id: 'inventory' });
    } catch {}
    this._heldAktualisieren();
  }

  // ---------- Tab-Vervollständigung ----------
  // Bedrock fragt dafür nicht beim Server nach: der Client vervollständigt selbst
  // aus der Befehlsliste (available_commands), die der Server beim Join schickt.
  _befehlsliste() {
    if (this._befehle) return this._befehle;
    if (!this._befehleRoh || !this.client) return null;
    let p;
    try { p = this.client.deserializer.parsePacketBuffer(this._befehleRoh).data.params; } catch { return null; }
    let nummer = {};
    try {
      const felder = require('minecraft-data')('bedrock_' + this.client.options.version).protocol.types.packet_available_commands[1]
        .find(f => f.name === 'command_data').type[1].type[1].find(f => f.name === 'overloads').type[1].type[1]
        .find(f => f.name === 'parameters').type[1].type[1];
      const m = felder.find(f => f.name === 'value_type').type[1].mappings;
      for (const [k, v] of Object.entries(m)) nummer[v] = Number(k);
    } catch {}
    const idx = v => (typeof v === 'number' ? v : nummer[v]);
    const liste = new Map(); // name/alias (klein) -> { name, overloads }
    for (const c of p.command_data || []) {
      const eintrag = { name: c.name, overloads: c.overloads || [] };
      liste.set(c.name.toLowerCase(), eintrag);
      const alias = c.alias >= 0 ? p.enums?.[c.alias] : null;
      for (const vi of alias?.values || []) { const a = p.enum_values?.[vi]; if (a && !liste.has(a.toLowerCase())) liste.set(a.toLowerCase(), eintrag); }
    }
    this._befehle = { liste, p, idx };
    return this._befehle;
  }

  async tabComplete(text) {
    text = String(text || '');
    if (!text.startsWith('/')) return [];
    const b = this._befehlsliste();
    if (!b) return [];
    const teile = text.slice(1).split(' ');
    const letztes = teile[teile.length - 1].toLowerCase();
    if (teile.length === 1) {
      return [...b.liste.keys()].filter(n => n.startsWith(letztes)).sort().slice(0, 50);
    }
    const cmd = b.liste.get(teile[0].toLowerCase());
    if (!cmd) return [];
    const pos = teile.length - 2;
    const out = new Set();
    for (const ov of cmd.overloads) {
      const par = ov.parameters?.[pos];
      if (!par) continue;
      if (par.enum_type === 'enum') {
        const e = b.p.enums?.[b.idx(par.value_type)];
        for (const vi of e?.values || []) { const w = b.p.enum_values?.[vi]; if (w) out.add(w); }
      } else if (par.enum_type === 'soft_enum') {
        for (const w of b.p.dynamic_enums?.[b.idx(par.value_type)]?.values || []) out.add(w);
      } else if (par.value_type === 'target' || par.value_type === 'wildcard_target') {
        for (const n of Object.keys(this.players)) out.add(n);
      }
    }
    return [...out].filter(w => w.toLowerCase().startsWith(letztes)).sort().slice(0, 50);
  }

  // ---------- Steuerung (bedrock-steuerung.js) ----------
  setControlState(taste, an) { this._steuerung?.setControlState(taste, an); }
  clearControlStates() { this._steuerung?.clearControlStates(); }
  getControlState(taste) { return !!this._steuerung?.tasten[taste]; }
  // mineflayer-Konvention (Bogenmaß) -> Bedrock-Grad
  look(yaw, pitch) {
    this.entity.yaw = ((Math.PI - yaw) * 180 / Math.PI + 540) % 360 - 180;
    this.entity.pitch = Math.max(-90, Math.min(90, -pitch * 180 / Math.PI));
    this._steuerung?._aktivieren();
    return Promise.resolve();
  }
  lookAt(punkt) {
    if (!punkt) return Promise.resolve();
    const d = punkt.minus ? punkt.minus(this.entity.position.offset(0, AUGENHOEHE, 0)) : null;
    if (!d) return Promise.resolve();
    this.entity.yaw = -Math.atan2(d.x, d.z) * 180 / Math.PI;
    this.entity.pitch = -Math.atan2(d.y, Math.hypot(d.x, d.z)) * 180 / Math.PI;
    this._steuerung?._aktivieren();
    return Promise.resolve();
  }
  swingArm() {
    try { this.client.queue('animate', { action_id: 'swing_arm', runtime_entity_id: this._runtimeId, data: 0, has_swing_source: false, hand: 'main_hand' }); } catch {}
  }
  activateItem() { return this._steuerung?.activateItem(); }
  deactivateItem() {}
  blockAt(pos) { return this._steuerung?.blockAt(pos) || null; }
  blockAtCursor(max) { return this._steuerung?.blockAtCursor(max) || null; }
  entityAtCursor() { return null; }
  findBlock() { return null; }
  findBlocks() { return []; }
  canDigBlock(b) { return !!this._steuerung?.canDigBlock(b); }
  dig(block) { return this._steuerung ? this._steuerung.dig(block) : Promise.reject(new Error('Steuerung nicht verfügbar')); }
  stopDigging() { this._steuerung?.stopDigging(); }
  async activateBlock(block) { if (!this._steuerung) throw new Error('Steuerung nicht verfügbar'); return this._steuerung.activateBlock(block); }
  async activateEntity() { throw new Error('Geht mit Bedrock-Bots nicht'); }
  async openContainer() { throw new Error('Geht mit Bedrock-Bots nicht'); }
  attack() {}
  dismount() {}
  acceptResourcePack() {}
  denyResourcePack() {}
  loadPlugin() {}
  loadPlugins() {}
  hasPlugin() { return false; }
}

function createBedrockBot(opts) {
  return new BedrockBot(opts);
}

module.exports = { createBedrockBot, bedrockPing, netherNetPing, versionFuerProtokoll, legacyZuKomponente, BedrockBot };
