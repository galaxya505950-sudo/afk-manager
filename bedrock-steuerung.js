'use strict';

// ------------------------------------------------------------
// Steuerung für Bedrock-Bots (über Geyser): Laufen, Springen, Schleichen,
// Abbauen, Blöcke und Items benutzen.
//
// Ein echter Bedrock-Client schickt jeden Tick (50 ms) ein player_auth_input mit
// Position, gedrückten Tasten und Aktionen. Geyser macht daraus Java-Bewegungen,
// und der Java-Server prüft sie. Damit nichts nach Fliegen oder Cheaten aussieht,
// rechnet der Bot die Bewegung mit derselben Physik wie mineflayer (Java-Regeln)
// auf der echten Welt.
//
// CPU: Chunks werden nur roh gemerkt und erst gelesen, wenn wirklich gesteuert
// wird. Ein Bot, den niemand steuert, zahlt dafür praktisch nichts.
// ------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const { Vec3 } = require('vec3');

const AUGE = 1.62;
const TICK_MS = 50;
const MAX_SPALTEN = 81;          // 9x9 Chunks um den Bot
const MAX_WARTENDE_UPDATES = 300; // danach wird die Spalte gelesen

// ---------- Bedrock-Block -> Java-Block ----------
// Die Physik kennt Java-Blöcke (Formen, Leitern, Wasser ...). minecraft-data hat
// eine Zuordnungstabelle; neue Bedrock-Zustände (z.B. "minecraft:corner" bei Treppen)
// fehlen dort teils, deshalb wird nach den gemeinsamen Eigenschaften gesucht.
let b2jIndex = null;
function b2jLaden(bedrockVersion) {
  if (b2jIndex) return b2jIndex;
  b2jIndex = new Map();
  try {
    const mdDir = path.dirname(require.resolve('minecraft-data/package.json'));
    const pfade = JSON.parse(fs.readFileSync(path.join(mdDir, 'minecraft-data/data/dataPaths.json'), 'utf8')).bedrock;
    const ordner = pfade[bedrockVersion]?.blocksB2J || Object.values(pfade).map(p => p.blocksB2J).filter(Boolean).pop();
    const tab = JSON.parse(fs.readFileSync(path.join(mdDir, 'minecraft-data/data', ordner, 'blocksB2J.json'), 'utf8'));
    for (const [be, je] of Object.entries(tab)) {
      const m = /^minecraft:([^[]+)\[(.*)\]$/.exec(be);
      if (!m) continue;
      const props = {};
      if (m[2]) for (const kv of m[2].split(',')) { const i = kv.indexOf('='); props[kv.slice(0, i)] = kv.slice(i + 1); }
      if (!b2jIndex.has(m[1])) b2jIndex.set(m[1], []);
      b2jIndex.get(m[1]).push({ props, je });
    }
  } catch (e) {
    console.warn('[BEDROCK] Blocktabelle Bedrock->Java fehlt: ' + e.message);
  }
  return b2jIndex;
}

// Blickrichtung (Grad, wie Bedrock/Java) -> Einheitsvektor
function richtung(yawGrad, pitchGrad) {
  const y = yawGrad * Math.PI / 180, p = pitchGrad * Math.PI / 180;
  return new Vec3(-Math.sin(y) * Math.cos(p), -Math.sin(p), Math.cos(y) * Math.cos(p));
}

const FLAECHEN = [ // Bedrock-Seiten: 0 unten, 1 oben, 2 Norden(-z), 3 Süden(+z), 4 Westen(-x), 5 Osten(+x)
  new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0)
];

class BedrockSteuerung {
  constructor(bot, bedrockVersion) {
    this.bot = bot;
    this.bedrockVersion = bedrockVersion;
    this.spalten = new Map();   // "cx,cz" -> { roh, updates: [], spalte }
    this.tasten = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false };
    this._vorher = { jump: false, sneak: false };
    this._timer = null;
    this._letzteAktivitaet = 0;
    this._aktionen = [];        // Blockaktionen für den nächsten Tick
    this._teleport = false;
    this._grabe = null;         // laufender Abbau
    this._ticks = 0n;
    this._bereit = null;        // Physik/Welt geladen?
  }

  // ---------- Bibliotheken erst bei Bedarf laden ----------
  _laden() {
    if (this._bereit !== null) return this._bereit;
    try {
      const javaReg = this.bot.registry;
      if (!javaReg?.blocksByName) throw new Error('keine Java-Blockdaten');
      this.beReg = require('prismarine-registry')('bedrock_' + this.bedrockVersion);
      // Laufzeit-IDs der Blöcke wie vom Server angesagt (normal oder als Hash)
      const sg = this.bot.client?.startGameData || {};
      this.beReg.handleStartGame({ itemstates: [], block_network_ids_are_hashes: !!sg.block_network_ids_are_hashes });
      this._ridZuState = (rid) => this.beReg.blocksByRuntimeId?.[rid]?.stateId ?? rid;
      this._stateZuRid = null;
      this.BeBlock = require('prismarine-block')(this.beReg);
      this.JeBlock = require('prismarine-block')(javaReg);
      this.Spalte = require('prismarine-chunk/src/bedrock/1.18/chunk')(this.beReg);
      this.SubChunk = require('prismarine-chunk/src/bedrock/1.18/SubChunk');
      this.Stream = require('prismarine-chunk/src/bedrock/common/Stream');
      this.StorageType = require('prismarine-chunk/src/bedrock/common/constants').StorageType;
      const { Physics, PlayerState } = require('prismarine-physics');
      this.PlayerState = PlayerState;
      this._vorlagen = new Map(); // Bedrock-Zustand -> Java-Block
      this._luft = this.JeBlock.fromStateId(javaReg.blocksByName.air.defaultState, 0);
      this._stein = this.JeBlock.fromStateId(javaReg.blocksByName.stone.defaultState, 0);
      this.welt = { getBlock: (pos) => this.blockBei(pos.x, pos.y, pos.z) };
      this.physik = Physics(javaReg, this.welt);
      b2jLaden(this.bedrockVersion);
      // Bis 1.26.30 sind die Eingabe-Flags ein Bitfeld (Objekt), ab 1.26.51 eine Liste
      try {
        const felder = require('minecraft-data')('bedrock_' + this.bedrockVersion).protocol.types.packet_player_auth_input[1];
        this._flagsAlsListe = Array.isArray(felder.find(f => f.name === 'input_data')?.type);
      } catch { this._flagsAlsListe = true; }
      this._bereit = true;
    } catch (e) {
      console.warn(`[BEDROCK] ${this.bot.username}: Steuerung nicht verfügbar (${e.message})`);
      this._bereit = false;
    }
    return this._bereit;
  }

  // ---------- Welt ----------
  // Pakete kommen roh aus dem Paketfilter (werden dort NICHT zerlegt)
  roh(name, paket) {
    if (name === 'level_chunk') {
      const [cx, p1] = zigzag(paket, kopfLaenge(paket));
      const [cz] = zigzag(paket, p1);
      if (cx === null || cz === null) return;
      this.spalten.set(cx + ',' + cz, { roh: Buffer.from(paket), updates: [], spalte: null });
      if (this.spalten.size > MAX_SPALTEN) this._aufraeumen();
      return;
    }
    // update_block / update_subchunk_blocks: beide beginnen mit x (zigzag), y, z
    const [x, p1] = zigzag(paket, kopfLaenge(paket));
    const [, p2] = zigzag(paket, p1);
    const [z] = zigzag(paket, p2);
    if (x === null || z === null) return;
    const key = (x >> 4) + ',' + (z >> 4); // beide Pakete nennen Blockkoordinaten
    const e = this.spalten.get(key);
    const kopie = Buffer.from(paket);
    if (this._grabe && name === 'update_block') this._abbauPruefen(kopie);
    if (!e) return;
    if (e.spalte) { this._updateAnwenden(e.spalte, kopie); return; }
    e.updates.push(kopie);
    if (e.updates.length > MAX_WARTENDE_UPDATES && this._bereit) this._spalte(key);
  }

  weltLeeren() { this.spalten.clear(); }

  _aufraeumen() {
    const p = this.bot.entity.position;
    const cx = Math.floor(p.x) >> 4, cz = Math.floor(p.z) >> 4;
    const liste = [...this.spalten.keys()].map(k => { const [x, z] = k.split(',').map(Number); return [k, Math.max(Math.abs(x - cx), Math.abs(z - cz))]; });
    liste.sort((a, b) => b[1] - a[1]);
    while (this.spalten.size > MAX_SPALTEN && liste.length) this.spalten.delete(liste.shift()[0]);
  }

  _parse(buf) {
    return this.bot.client.deserializer.parsePacketBuffer(buf).data.params;
  }

  _spalte(key) {
    const e = this.spalten.get(key);
    if (!e) return null;
    if (e.spalte) return e.spalte;
    if (!e.roh || !this._laden()) return null;
    try {
      const p = this._parse(e.roh);
      e.roh = null;
      if (p.sub_chunk_count < 0 || p.cache_enabled) { this.spalten.delete(key); return null; } // Unter-Chunk-Anfragen: nutzt Geyser nicht
      const [x, z] = key.split(',').map(Number);
      const spalte = new this.Spalte({ x, z });
      const s = new this.Stream(p.payload);
      for (let i = 0; i < p.sub_chunk_count; i++) {
        const sek = new this.SubChunk(this.beReg, spalte.Block, { y: i, subChunkVersion: 9 });
        sek.decode(this.StorageType.Runtime, s);
        let y = sek.y;
        if (y > 127) y -= 256;
        sek.y = y;
        spalte.setSection(y, sek);
      }
      e.spalte = spalte;
      for (const u of e.updates) this._updateAnwenden(spalte, u);
      e.updates = [];
      return spalte;
    } catch (err) {
      console.warn(`[BEDROCK] ${this.bot.username}: Chunk ${key} nicht lesbar (${err.message})`);
      this.spalten.delete(key);
      return null;
    }
  }

  _updateAnwenden(spalte, buf) {
    let p;
    try { p = this._parse(buf); } catch { return; }
    const setzen = (pos, rid) => {
      try { spalte.setBlockStateId(new Vec3(pos.x & 15, pos.y, pos.z & 15), this._ridZuState(rid)); } catch {}
    };
    if (p.blocks) { for (const b of p.blocks) setzen(b.position, b.runtime_id); }
    else if (p.position && (p.layer == null || p.layer === 0)) setzen(p.position, p.block_runtime_id);
  }

  // Bedrock-Zustand an einer Stelle (oder null, wenn der Chunk unbekannt ist)
  zustandBei(x, y, z) {
    const spalte = this._spalte((Math.floor(x) >> 4) + ',' + (Math.floor(z) >> 4));
    if (!spalte) return null;
    try { return spalte.getBlockStateId(new Vec3(Math.floor(x) & 15, Math.floor(y), Math.floor(z) & 15)); } catch { return null; }
  }

  // Java-Block an einer Stelle (für Physik und Panel)
  blockBei(x, y, z) {
    const rid = this.zustandBei(x, y, z);
    if (rid == null) return null;
    const vorlage = this._javaVorlage(rid);
    const b = Object.create(vorlage);
    b.position = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
    b.bedrockZustand = rid;
    return b;
  }

  _javaVorlage(rid) {
    let v = this._vorlagen.get(rid);
    if (v) return v;
    const st = this.beReg.blockStates?.[rid];
    if (st) {
      const kandidaten = b2jIndex.get(st.name);
      if (kandidaten) {
        const werte = {};
        for (const [k, w] of Object.entries(st.states || {})) werte[k] = String(w?.value ?? w);
        let best = null, bestTreffer = -1;
        for (const k of kandidaten) {
          let treffer = 0, passt = true;
          for (const [pk, pw] of Object.entries(k.props)) {
            if (pk in werte) { if (werte[pk] === pw) treffer++; else { passt = false; break; } }
          }
          if (passt && treffer > bestTreffer) { best = k; bestTreffer = treffer; }
        }
        if (!best) best = kandidaten[0];
        try { v = this.JeBlock.fromString(best.je, 0); } catch {}
      }
    }
    if (!v) {
      // Unbekannt in Java: Form aus den Bedrock-Daten nehmen
      let formen = [];
      try { formen = this.BeBlock.fromStateId(rid, 0).shapes || []; } catch {}
      if (!formen.length) v = this._luft;
      else { v = Object.create(this._stein); v.shapes = formen; v.name = st?.name || 'unbekannt'; }
    }
    this._vorlagen.set(rid, v);
    return v;
  }

  // ---------- Tasten / Bewegung ----------
  setControlState(taste, an) {
    if (!(taste in this.tasten)) return;
    if (an && Date.now() < (this._gesperrtBis || 0)) return;
    this.tasten[taste] = !!an;
    if (an) this._aktivieren();
  }

  clearControlStates() {
    for (const k of Object.keys(this.tasten)) this.tasten[k] = false;
  }

  // Server hat uns versetzt (Teleport/Korrektur): nächster Tick bestätigt nur
  teleport() {
    this._teleport = true;
    this.bot.entity.velocity = new Vec3(0, 0, 0);
    // Sicherheitsnetz: korrigiert der Server uns beim Laufen ständig, passt unsere
    // Welt nicht zur echten -> anhalten, bevor ein Anticheat kickt
    if (!this._timer) return;
    const jetzt = Date.now();
    this._korrekturen = (this._korrekturen || []).filter(t => jetzt - t < 5000);
    this._korrekturen.push(jetzt);
    if (this._korrekturen.length >= 4) {
      this._korrekturen = [];
      this._gesperrtBis = jetzt + 10000;
      this.clearControlStates();
      if (this._grabe) this.stopDigging();
      console.warn(`[BEDROCK] ${this.bot.username}: Server korrigiert die Position ständig - Steuerung 10 s angehalten`);
    }
  }

  _aktivieren() {
    this._letzteAktivitaet = Date.now();
    if (this._timer || !this._laden()) return;
    this._physikBot = null;
    this._timer = setInterval(() => { try { this._tick(); } catch (e) { console.warn(`[BEDROCK] ${this.bot.username}: Steuerung: ${e.message}`); this.stop(); } }, TICK_MS);
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this.clearControlStates();
    if (this._grabe) { const g = this._grabe; this._grabe = null; g.reject(new Error('Abbau abgebrochen')); }
  }

  _pb() {
    // Fake-mineflayer-Bot für prismarine-physics (Java-Konventionen: Bogenmaß)
    const e = this.bot.entity;
    if (!this._physikBot) {
      this._physikBot = {
        version: this.bot.registry.version.minecraftVersion,
        entity: { position: e.position.clone(), velocity: new Vec3(0, 0, 0), onGround: true, isInWater: false, isInLava: false, isInWeb: false, isCollidedHorizontally: false, isCollidedVertically: true, elytraFlying: false, yaw: 0, pitch: 0, attributes: {}, effects: {} },
        jumpTicks: 0, jumpQueued: false, fireworkRocketDuration: 0,
        inventory: { slots: [] }
      };
    }
    const pb = this._physikBot;
    pb.entity.yaw = Math.PI - (e.yaw || 0) * Math.PI / 180;
    pb.entity.pitch = -(e.pitch || 0) * Math.PI / 180;
    return pb;
  }

  _tick() {
    const bot = this.bot;
    if (bot._beendet || !bot.client || !bot._gespawntJe || !bot.isAlive) { this.stop(); return; }
    const e = bot.entity;
    const pb = this._pb();
    const flags = [];
    let bewegt = false;

    if (this._teleport) {
      // Position vom Server übernehmen und genau so bestätigen
      this._teleport = false;
      pb.entity.position = e.position.clone();
      pb.entity.velocity = new Vec3(0, 0, 0);
      flags.push('handled_teleport');
    } else if (this.zustandBei(e.position.x, e.position.y, e.position.z) !== null) {
      // Physik nur, wenn der Chunk unter uns bekannt ist (sonst würde der Bot fallen)
      pb.entity.position = e.position.clone();
      const st = new this.PlayerState(pb, this.tasten);
      this.physik.simulatePlayer(st, this.welt).apply(pb);
      bewegt = true;
      e.position = pb.entity.position.clone();
      e.velocity = pb.entity.velocity.clone();
      e.onGround = pb.entity.onGround;
      e.isCollidedHorizontally = pb.entity.isCollidedHorizontally;
    }

    const t = this.tasten;
    if (t.forward) flags.push('up');
    if (t.back) flags.push('down');
    if (t.left) flags.push('left');
    if (t.right) flags.push('right');
    if (t.jump) flags.push('jumping', 'want_up', 'jump_current_raw');
    if (t.jump && !this._vorher.jump) flags.push('start_jumping', 'jump_pressed_raw', 'jump_down');
    if (!t.jump && this._vorher.jump) flags.push('jump_released_raw');
    if (t.sneak) flags.push('sneaking', 'sneak_down', 'sneak_current_raw');
    if (t.sneak && !this._vorher.sneak) flags.push('start_sneaking', 'sneak_pressed_raw');
    if (!t.sneak && this._vorher.sneak) flags.push('stop_sneaking', 'sneak_released_raw');
    this._vorher = { jump: t.jump, sneak: t.sneak };
    if (bewegt && pb.entity.isCollidedHorizontally) flags.push('horizontal_collision');
    if (bewegt && pb.entity.isCollidedVertically) flags.push('vertical_collision');

    // Abbau: wie ein echter Client jeden Tick "weiter abbauen", nach der Abbauzeit "fertig"
    const g = this._grabe;
    if (g && !this._aktionen.some(a => a.action === 'start_break')) {
      g.tick++;
      const ort = { x: g.pos.x, y: g.pos.y, z: g.pos.z };
      if (g.tick <= g.ticks + 1) this._aktionen.push({ action: 'continue_break', position: ort, face: g.face });
      if (g.tick === g.ticks + 1) this._aktionen.push({ action: 'predict_break', position: ort, face: g.face });
      if (g.tick > g.ticks + 60) { this._grabe = null; g.reject(new Error('Server hat den Block nicht abgebaut')); }
    }
    const aktionen = this._aktionen;
    this._aktionen = [];
    if (aktionen.length) flags.push('block_action');

    const vor = (t.forward ? 1 : 0) - (t.back ? 1 : 0);
    const seit = (t.left ? 1 : 0) - (t.right ? 1 : 0);
    const mv = { x: seit, z: vor };
    const yaw = e.yaw || 0, pitch = e.pitch || 0;
    const blick = richtung(yaw, pitch);
    this._ticks += 1n;
    const v = e.velocity || new Vec3(0, 0, 0);
    bot.client.queue('player_auth_input', {
      pitch, yaw,
      position: { x: e.position.x, y: e.position.y + AUGE, z: e.position.z },
      move_vector: mv,
      head_yaw: yaw,
      input_data: this._flagsAlsListe ? flags : Object.fromEntries(flags.map(f => [f, true])),
      input_mode: 'mouse',
      play_mode: 'normal',
      interaction_model: 'crosshair',
      interact_rotation: { x: pitch, z: yaw },
      tick: this._ticks,
      delta: { x: v.x, y: v.y, z: v.z },
      transaction: undefined,
      item_stack_request: undefined,
      block_action: aktionen.length ? aktionen : undefined,
      vehicle_rotation: undefined,
      predicted_vehicle: undefined,
      analogue_move_vector: mv,
      camera_orientation: { x: blick.x, y: blick.y, z: blick.z },
      raw_move_vector: mv
    });
    if (bewegt) bot.emit('move');

    // Ruhe: keine Taste, am Boden, kein Abbau -> nach 1 s nicht mehr senden
    const taste = Object.values(t).some(Boolean);
    if (taste || this._grabe || !e.onGround || aktionen.length) this._letzteAktivitaet = Date.now();
    else if (Date.now() - this._letzteAktivitaet > 1000) { clearInterval(this._timer); this._timer = null; }
  }

  // ---------- Zielen ----------
  blockAtCursor(maxAbstand = 5) {
    if (!this._laden()) return null;
    const e = this.bot.entity;
    const start = e.position.offset(0, AUGE, 0);
    const dir = richtung(e.yaw || 0, e.pitch || 0);
    let letzteZelle = null;
    for (let d = 0; d <= maxAbstand; d += 0.02) {
      const p = start.plus(dir.scaled(d));
      const zelle = p.floored();
      if (letzteZelle && zelle.equals(letzteZelle.zelle)) continue;
      const b = this.blockBei(zelle.x, zelle.y, zelle.z);
      if (b && b.shapes?.length && b.name !== 'air') {
        const lok = p.minus(zelle);
        const drin = b.shapes.some(s => lok.x >= s[0] - 1e-3 && lok.x <= s[3] + 1e-3 && lok.y >= s[1] - 1e-3 && lok.y <= s[4] + 1e-3 && lok.z >= s[2] - 1e-3 && lok.z <= s[5] + 1e-3);
        if (drin || b.boundingBox === 'block') {
          // Seite, durch die der Strahl hereinkam
          let face = 1;
          if (letzteZelle) {
            const diff = letzteZelle.zelle.minus(zelle);
            const i = FLAECHEN.findIndex(f => f.equals(diff));
            if (i >= 0) face = i;
          }
          b.face = face;
          b.intersect = p;
          return b;
        }
      }
      letzteZelle = { zelle };
    }
    return null;
  }

  blockAt(pos) {
    if (!pos || !this._laden()) return null;
    return this.blockBei(pos.x, pos.y, pos.z);
  }

  canDigBlock(block) {
    if (!block || !block.position || block.name === 'air' || block.boundingBox === 'empty' && !block.shapes?.length) return false;
    if (/bedrock|barrier|command_block|end_portal|structure_block/.test(block.name)) return false;
    return block.position.offset(0.5, 0.5, 0.5).distanceTo(this.bot.entity.position.offset(0, AUGE, 0)) <= 5.5;
  }

  // ---------- Abbauen ----------
  // Geyser rechnet die Abbauzeit selbst nach Java-Regeln: "Abbau beginnen" schicken
  // und danach jeden Tick ein Eingabepaket, bis der Block weg ist.
  dig(block) {
    if (!this._laden()) return Promise.reject(new Error('Steuerung nicht verfügbar'));
    if (!this.canDigBlock(block)) return Promise.reject(new Error('Block nicht abbaubar oder zu weit weg'));
    if (this._grabe) this.stopDigging();
    const pos = block.position;
    const face = block.face ?? 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._grabe?.timer !== timer) return;
        this.stopDigging();
        reject(new Error('Abbau dauert zu lange'));
      }, 60000);
      // Abbauzeit nach Java-Regeln (Geyser prüft dasselbe)
      let ms = 1000;
      try { ms = block.digTime(this.bot.heldItem?.type ?? null, this.bot.game?.gameMode === 'creative', false, !this.bot.entity.onGround, [], {}); } catch {}
      const ticks = Math.max(1, Math.ceil(ms / TICK_MS));
      this._grabe = { pos, face, timer, ticks, tick: 0, resolve: () => { clearTimeout(timer); resolve(); }, reject: (e) => { clearTimeout(timer); reject(e); } };
      this._aktionen.push({ action: 'start_break', position: { x: pos.x, y: pos.y, z: pos.z }, face });
      this._aktivieren();
      this.bot.swingArm();
    });
  }

  stopDigging() {
    const g = this._grabe;
    if (!g) return;
    this._grabe = null;
    this._aktionen.push({ action: 'abort_break', position: { x: g.pos.x, y: g.pos.y, z: g.pos.z }, face: g.face });
    this._aktivieren();
    g.reject(new Error('Abbau abgebrochen'));
  }

  _abbauPruefen(buf) {
    const g = this._grabe;
    if (!g) return;
    let p;
    try { p = this._parse(buf); } catch { return; }
    if (!p.position || p.position.x !== g.pos.x || p.position.y !== g.pos.y || p.position.z !== g.pos.z || (p.layer || 0) !== 0) return;
    const st = this._laden() ? this.beReg.blockStates?.[this._ridZuState(p.block_runtime_id)] : null;
    if (st && st.name !== 'air') return; // nur Anzeige-Update, Block noch da
    this._grabe = null;
    g.resolve();
  }

  // ---------- Benutzen (Rechtsklick) ----------
  _transaktion(daten) {
    const bot = this.bot;
    const slot = bot.quickBarSlot || 0;
    const roh = bot._roh?.inventory?.[slot];
    const item = roh && roh.network_id
      ? { ...roh, has_stack_id: false, stack_id: undefined }
      : { network_id: 0, count: 0, metadata: 0, has_stack_id: false, block_runtime_id: 0, extra: { has_nbt: 'false', can_place_on: [], can_destroy: [] } };
    const e = bot.entity;
    bot.client.queue('inventory_transaction', {
      transaction: {
        legacy: { legacy_request_id: 0 },
        transaction_type: 'item_use',
        actions: [],
        transaction_data: {
          trigger_type: 'player_input',
          hotbar_slot: slot,
          hand: 'main_hand',
          held_item: item,
          player_pos: { x: e.position.x, y: e.position.y + AUGE, z: e.position.z },
          client_prediction: 'success',
          client_cooldown_state: 'off',
          ...daten
        }
      }
    });
    this._aktivieren(); // Position aktuell halten
  }

  async activateBlock(block) {
    if (!block?.position || !this._laden()) return;
    const pos = block.position;
    const face = block.face ?? 1;
    const hit = block.intersect ? block.intersect.minus(pos) : FLAECHEN[face].scaled(0.5).offset(0.5, 0.5, 0.5);
    const klamm = (n) => Math.min(1, Math.max(0, n));
    this._transaktion({
      action_type: 'click_block',
      block_position: { x: pos.x, y: pos.y, z: pos.z },
      face,
      click_pos: { x: klamm(hit.x), y: klamm(hit.y), z: klamm(hit.z) },
      block_runtime_id: this._rid(block.bedrockZustand ?? this.zustandBei(pos.x, pos.y, pos.z) ?? 0)
    });
    this.bot.swingArm();
  }

  _rid(stateId) {
    if (!this.bot.client?.startGameData?.block_network_ids_are_hashes) return stateId;
    if (!this._stateZuRid) {
      this._stateZuRid = new Map();
      for (const [rid, b] of Object.entries(this.beReg.blocksByRuntimeId || {})) this._stateZuRid.set(b.stateId, Number(rid));
    }
    return this._stateZuRid.get(stateId) ?? stateId;
  }

  async activateItem() {
    if (!this.bot.client) return;
    this._transaktion({
      action_type: 'click_air',
      block_position: { x: 0, y: 0, z: 0 },
      face: 255,
      click_pos: { x: 0, y: 0, z: 0 },
      block_runtime_id: 0
    });
  }
}

// ---------- Hilfen zum Lesen der Paketköpfe ----------
function kopfLaenge(buf) {
  let i = 0;
  while (i < buf.length && (buf[i] & 0x80)) i++;
  return i + 1;
}
function zigzag(buf, pos) {
  let wert = 0, shift = 0;
  while (pos < buf.length && shift < 35) {
    const b = buf[pos++];
    wert |= (b & 0x7f) << shift;
    if (!(b & 0x80)) return [(wert >>> 1) ^ -(wert & 1), pos];
    shift += 7;
  }
  return [null, pos];
}

module.exports = { BedrockSteuerung };
