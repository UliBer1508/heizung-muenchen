// Wärmepumpe Weishaupt Biblock WBB 12 über Modbus TCP (Collector 0.19, 16.12.2026)
// Doku: doc/WAERMEPUMPE-2026-12-16.md · Registerliste: Weishaupt „Datenpunktliste Modbus TCP (WWP)“ 83807301
//
// Regeln aus der Weishaupt-Doku:
//   * Unit-ID 1, Port 502, Lesen mit Funktion 4 (Input 3xxxx); Einstellungen (Holding 4xxxx) lesen wir mit Funktion 3.
//   * Höchstens 5 Register je Abfrage, und nur fortlaufend belegte – deshalb feste Blöcke unten.
//   * Schreiben (Funktion 6) landet im EEPROM (≈ 100.000 Zyklen) – außer SollwertPV (40002).
//     Die App legt Befehle in muc_wp_commands an (muc_wp_befehl prüft Bereich und Tageslimit), der Collector schreibt,
//     liest zurück und meldet das Ergebnis. SollwertPV ist eine Test-Vorgabe mit Ablaufzeit, die der Collector hält.
//
// Fällt die Wärmepumpe oder Supabase aus, läuft die Heizungssteuerung unverändert weiter.
import { readRegisters, writeRegister } from './modbus.js';

// typ: sensor | soll | fehler | status | ok | pct | kwh | h | digital | w | sysmode | hkmode | push
export const INPUT = [
  { reg: 30001, key: 'aussen', name: 'Außentemperatur', bereich: 'System', typ: 'sensor' },
  { reg: 30002, key: 'aussen2', name: 'Außentemperatur 2', bereich: 'System', typ: 'sensor' },
  { reg: 30003, key: 'fehler', name: 'Fehler', bereich: 'System', typ: 'fehler' },
  { reg: 30004, key: 'warnung', name: 'Warnung', bereich: 'System', typ: 'fehler' },
  { reg: 30005, key: 'fehlerfrei', name: 'Fehlerfrei', bereich: 'System', typ: 'roh' },
  { reg: 30006, key: 'status_system', name: 'Betriebsstatus System', bereich: 'System', typ: 'status' },
  { reg: 31101, key: 'hk1_raumsoll', name: 'Raumsolltemperatur', bereich: 'Heizkreis 1', typ: 'soll' },
  { reg: 31102, key: 'hk1_raum', name: 'Raumtemperatur', bereich: 'Heizkreis 1', typ: 'sensor' },
  { reg: 31103, key: 'hk1_feuchte', name: 'Raumfeuchte', bereich: 'Heizkreis 1', typ: 'pct' },
  { reg: 31104, key: 'hk1_vorlaufsoll', name: 'Vorlaufsolltemperatur', bereich: 'Heizkreis 1', typ: 'soll' },
  { reg: 31105, key: 'hk1_vorlauf', name: 'Vorlauftemperatur', bereich: 'Heizkreis 1', typ: 'sensor' },
  { reg: 32101, key: 'ww_soll', name: 'Warmwasser Soll', bereich: 'Warmwasser', typ: 'soll' },
  { reg: 32102, key: 'ww_ist', name: 'Warmwasser Ist', bereich: 'Warmwasser', typ: 'sensor' },
  { reg: 33101, key: 'status_wp', name: 'Betrieb Wärmepumpe', bereich: 'Wärmepumpe', typ: 'status' },
  { reg: 33102, key: 'stoermeldung', name: 'Störmeldung', bereich: 'Wärmepumpe', typ: 'ok' },
  { reg: 33103, key: 'leistung', name: 'Leistungsanforderung', bereich: 'Wärmepumpe', typ: 'pct' },
  { reg: 33104, key: 'vorlauf', name: 'Vorlauf', bereich: 'Wärmepumpe', typ: 'sensor' },
  { reg: 33105, key: 'ruecklauf', name: 'Rücklauf', bereich: 'Wärmepumpe', typ: 'sensor' },
  { reg: 33108, key: 'weiche', name: 'Weiche', bereich: 'Wärmepumpe', typ: 'sensor' },
  { reg: 33109, key: 'regenerativ', name: 'Regenerativ', bereich: 'Wärmepumpe', typ: 'sensor' },
  { reg: 33110, key: 'puffer', name: 'Puffer', bereich: 'Wärmepumpe', typ: 'sensor' },
  { reg: 33111, key: 'summenvorlauf', name: 'Summenvorlauf (B7)', bereich: 'Wärmepumpe', typ: 'sensor' },
  { reg: 34101, key: 'wez2', name: '2. Wärmeerzeuger', bereich: '2. Wärmeerzeuger', typ: 'digital' },
  { reg: 34102, key: 'wez2_h', name: 'Betriebsstunden 2. Wärmeerzeuger', bereich: '2. Wärmeerzeuger', typ: 'h' },
  { reg: 34104, key: 'e1', name: 'E-Heizung 1', bereich: '2. Wärmeerzeuger', typ: 'digital' },
  { reg: 34105, key: 'e2', name: 'E-Heizung 2', bereich: '2. Wärmeerzeuger', typ: 'digital' },
  { reg: 34106, key: 'e1_h', name: 'Betriebsstunden E1', bereich: '2. Wärmeerzeuger', typ: 'h' },
  { reg: 34107, key: 'e2_h', name: 'Betriebsstunden E2', bereich: '2. Wärmeerzeuger', typ: 'h' },
  { reg: 35101, key: 'sg1', name: 'SG-Ready 1', bereich: 'Eingänge', typ: 'digital' },
  { reg: 36101, key: 'e_heute', name: 'Energie gesamt heute', bereich: 'Statistik', typ: 'kwh' },
  { reg: 36102, key: 'e_gestern', name: 'Energie gesamt gestern', bereich: 'Statistik', typ: 'kwh' },
  { reg: 36103, key: 'e_monat', name: 'Energie gesamt Monat', bereich: 'Statistik', typ: 'kwh' },
  { reg: 36104, key: 'e_jahr', name: 'Energie gesamt Jahr', bereich: 'Statistik', typ: 'kwh' },
  { reg: 36201, key: 'h_heute', name: 'Heizen heute', bereich: 'Statistik', typ: 'kwh' },
  { reg: 36202, key: 'h_gestern', name: 'Heizen gestern', bereich: 'Statistik', typ: 'kwh' },
  { reg: 36203, key: 'h_monat', name: 'Heizen Monat', bereich: 'Statistik', typ: 'kwh' },
  { reg: 36204, key: 'h_jahr', name: 'Heizen Jahr', bereich: 'Statistik', typ: 'kwh' },
  { reg: 36301, key: 'ww_heute', name: 'Warmwasser heute', bereich: 'Statistik', typ: 'kwh' },
  { reg: 36302, key: 'ww_gestern', name: 'Warmwasser gestern', bereich: 'Statistik', typ: 'kwh' },
  { reg: 36303, key: 'ww_monat', name: 'Warmwasser Monat', bereich: 'Statistik', typ: 'kwh' },
  { reg: 36304, key: 'ww_jahr', name: 'Warmwasser Jahr', bereich: 'Statistik', typ: 'kwh' },
];

export const HOLDING = [
  { reg: 40001, key: 'system_betriebsart', name: 'Systembetriebsart', bereich: 'Einstellung', typ: 'sysmode' },
  { reg: 40002, key: 'sollwert_pv', name: 'SollwertPV', bereich: 'Einstellung', typ: 'w' },
  { reg: 41103, key: 'hk1_betriebsart', name: 'Heizkreis 1 Betriebsart', bereich: 'Einstellung', typ: 'hkmode' },
  { reg: 41105, key: 'hk1_komfort', name: 'Heizkreis 1 Raumsoll Komfort', bereich: 'Einstellung', typ: 'soll' },
  { reg: 41106, key: 'hk1_normal', name: 'Heizkreis 1 Raumsoll Normal', bereich: 'Einstellung', typ: 'soll' },
  { reg: 41107, key: 'hk1_absenk', name: 'Heizkreis 1 Raumsoll Absenk', bereich: 'Einstellung', typ: 'soll' },
  { reg: 42102, key: 'ww_push', name: 'Warmwasser Push', bereich: 'Einstellung', typ: 'push' },
  { reg: 42103, key: 'ww_normal', name: 'Warmwasser Normal', bereich: 'Einstellung', typ: 'soll' },
  { reg: 42104, key: 'ww_absenk', name: 'Warmwasser Absenk', bereich: 'Einstellung', typ: 'soll' },
];

// Register, die der Collector schreiben darf (gleiche Bereiche wie muc_wp_befehl in migration-022)
export const WRITABLE = {
  40001: (v) => [0, 1, 3, 4].includes(v),
  40002: (v) => v >= 0 && v <= 5000,
  41103: (v) => v >= 0 && v <= 4,
  41105: (v) => v >= 100 && v <= 280,
  41106: (v) => v >= 100 && v <= 280,
  41107: (v) => v >= 100 && v <= 280,
  42102: (v) => v === 0 || (v >= 5 && v <= 240),
  42103: (v) => v >= 300 && v <= 600,
  42104: (v) => v >= 300 && v <= 600,
};

export const STATUS_TEXT = [
  'Undefiniert', 'Relaistest', 'Notaus', 'Diagnose', 'Handbetrieb', 'Handbetrieb Heizen', 'Handbetrieb Kühlen',
  'Manueller Abtaubetrieb', 'Abtauen', '2. Wärmeerzeuger', 'EVU-Sperre', 'SG-Tarif', 'SG maximal', 'Tarifladung',
  'Erhöhter Betrieb', 'Standzeit', 'Standby', 'Spülbetrieb', 'Frostschutz', 'Heizbetrieb', 'Warmwasser',
  'Legionellenschutz', 'Umschaltung Heizen/Kühlen', 'Kühlbetrieb', 'Passive Kühlung', 'Sommerbetrieb', 'Schwimmbad',
  'Urlaub', 'Estrich', 'Gesperrt', 'Sperre Außentemperatur', 'Sperre Sommer', 'Sperre Winter', 'Einsatzgrenze',
  'Heizkreis-Sperre', 'Bereitschaft', 'Regenerativ', 'SG-Ready 3 Heizen', 'SG-Ready 3 Kühlen', 'SG-Ready 3 Warmwasser',
  'SG-Ready 4 Heizen', 'SG-Ready 4 Kühlen', 'SG-Ready 4 Warmwasser', 'Ölrückführung',
];
export const statusText = (n) => (n == null ? '–' : STATUS_TEXT[n] || `Status ${n}`);
const SYSMODE = ['Automatik', 'Heizen', 'Kühlen', 'Sommer', 'Standby', '2. Wärmeerzeuger'];
const HKMODE = ['Automatik', 'Komfort', 'Normal', 'Absenk', 'Standby'];

const NETZFEHLER = /Timeout|ECONN|EHOST|ENET|EPIPE/;
const s16 = (u) => (u > 32767 ? u - 65536 : u);
const komma = (v, d = 1) => v.toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d });

/** Rohwert (uint16) → { roh, wert, text } nach Weishaupt-Format */
export function decode(def, u) {
  const s = s16(u);
  switch (def.typ) {
    case 'sensor': {
      const sonder = { [-32768]: 'kein Fühler', [-32767]: 'Fühlerunterbrechung', [-32766]: 'Kurzschluss', [-32758]: 'AUS', [-32757]: 'EIN' };
      if (sonder[s]) return { roh: s, wert: null, text: sonder[s] };
      return { roh: s, wert: s / 10, text: `${komma(s / 10)} °C` };
    }
    case 'soll':
      if (s === -32768 || s === 1) return { roh: s, wert: null, text: 'keine Anforderung' };
      return { roh: s, wert: s / 10, text: `${komma(s / 10)} °C` };
    case 'fehler':
      return u === 65535 ? { roh: u, wert: null, text: 'keiner' } : { roh: u, wert: u, text: `Code ${u}` };
    case 'status':
      return { roh: u, wert: u, text: statusText(u) };
    case 'ok':
      return { roh: u, wert: u, text: u === 1 ? 'störungsfrei' : u === 0 ? 'Fehler aktiv' : 'undefiniert' };
    case 'pct':
      return u === 65535 ? { roh: u, wert: null, text: 'kein Wert' } : { roh: u, wert: u, text: `${u} %` };
    case 'kwh':
      return { roh: u, wert: u, text: `${u} kWh` };
    case 'h':
      return { roh: u, wert: u, text: `${u} h` };
    case 'digital':
      return { roh: u, wert: u, text: u === 1 ? 'ein' : u === 0 ? 'aus' : 'undefiniert' };
    case 'w':
      return { roh: u, wert: u, text: u === 0 ? 'keine Vorgabe' : `${u} W` };
    case 'sysmode':
      return { roh: u, wert: u, text: SYSMODE[u] || 'undefiniert' };
    case 'hkmode':
      return { roh: u, wert: u, text: HKMODE[u] || 'undefiniert' };
    case 'push':
      return { roh: u, wert: u, text: u === 0 ? 'aus' : `${u} min` };
    default:
      return { roh: u, wert: u, text: String(u) };
  }
}

/** Fortlaufende Register zu Blöcken von höchstens 5 zusammenfassen */
export function bloecke(defs, max = 5) {
  const out = [];
  for (const d of [...defs].sort((a, b) => a.reg - b.reg)) {
    const last = out[out.length - 1];
    if (last && d.reg === last[last.length - 1].reg + 1 && last.length < max) last.push(d);
    else out.push([d]);
  }
  return out;
}

/** Alle Register lesen. read = (address, count, functionCode) → Buffer (für Tests austauschbar). */
export async function readWaermepumpe(read) {
  const werte = [];
  const nichtLesbar = [];
  for (const [defs, fc] of [[INPUT, 4], [HOLDING, 3]]) {
    for (const block of bloecke(defs)) {
      let buf = null;
      try {
        buf = await read(block[0].reg, block.length, fc);
      } catch (e) {
        if (NETZFEHLER.test(e.message)) throw e;
        if (block.length === 1) { nichtLesbar.push(block[0].reg); continue; }
      }
      for (let i = 0; i < block.length; i++) {
        const d = block[i];
        let u = null;
        if (buf && buf.length >= (i + 1) * 2) u = buf.readUInt16BE(i * 2);
        else {
          // Block nicht lesbar → einzeln versuchen (ältere Reglersoftware kennt nicht alle Register)
          try { u = (await read(d.reg, 1, fc)).readUInt16BE(0); } catch (e) {
            if (NETZFEHLER.test(e.message)) throw e;
            nichtLesbar.push(d.reg);
          }
        }
        if (u != null) werte.push({ reg: d.reg, key: d.key, name: d.name, bereich: d.bereich, ...decode(d, u) });
      }
    }
  }
  const by = Object.fromEntries(werte.map((w) => [w.key, w]));
  return { werte, by, nichtLesbar };
}

/** Werte → Zeile für muc_wp_readings */
export function readingRow(by, now = new Date()) {
  const w = (k) => by[k]?.wert ?? null;
  const fehler = (k) => (by[k] && by[k].roh !== 65535 ? by[k].roh : null);
  return {
    ts: now.toISOString(),
    aussen_c: w('aussen'),
    status_wp: w('status_wp'),
    stoerung: by.stoermeldung ? by.stoermeldung.roh === 0 : null,
    fehler: fehler('fehler'),
    warnung: fehler('warnung'),
    leistung_pct: w('leistung'),
    vorlauf_c: w('vorlauf'),
    ruecklauf_c: w('ruecklauf'),
    vorlauf_soll_c: w('hk1_vorlaufsoll'),
    ww_ist_c: w('ww_ist'),
    ww_soll_c: w('ww_soll'),
    sollwert_pv_w: w('sollwert_pv'),
    e_heizung: by.e1 ? by.e1.roh === 1 || by.e2?.roh === 1 : null,
    energie_heute: w('e_heute'),
    heizen_heute: w('h_heute'),
    ww_heute: w('ww_heute'),
  };
}

/** Einstellungen lesbar für die App */
export function einstAus(by) {
  const e = {};
  for (const d of HOLDING) if (by[d.key]) e[d.key] = { reg: d.reg, roh: by[d.key].roh, wert: by[d.key].wert, text: by[d.key].text };
  return e;
}

/** Ereignisse aus dem Vergleich alter/neuer Stand */
export function ereignisse(alt, neu) {
  const ev = [];
  if (!alt) return ev;
  if (alt.stoerung !== neu.stoerung && neu.stoerung != null) {
    ev.push(neu.stoerung
      ? { art: 'stoerung', text: `Störung gemeldet (${statusText(neu.status_wp)})` }
      : { art: 'stoerung_weg', text: 'Störung ist weg' });
  }
  if (alt.fehler !== neu.fehler) {
    ev.push(neu.fehler != null
      ? { art: 'stoerung', text: `Fehlercode ${neu.fehler}` }
      : { art: 'stoerung_weg', text: `Fehlercode ${alt.fehler} ist weg` });
  }
  if (alt.warnung !== neu.warnung && neu.warnung != null) ev.push({ art: 'stoerung', text: `Warnung ${neu.warnung}` });
  if (alt.status_wp !== neu.status_wp && neu.status_wp != null) {
    ev.push({ art: 'status', text: `${statusText(alt.status_wp)} → ${statusText(neu.status_wp)}` });
  }
  return ev;
}

export class WaermepumpeSync {
  constructor({ db, host, port = 502, unitId = 1, log = () => {}, version = '', io = null }) {
    this.db = db;
    this.host = host;
    this.log = log;
    this.version = version;
    const base = { host, port, unitId };
    this.io = io || {
      read: (address, count, functionCode) => readRegisters({ ...base, address, count, functionCode }),
      write: (address, value) => writeRegister({ ...base, address, value }),
    };
    this.last = null;            // letzte Zeile muc_wp_readings
    this.verbunden = null;
    this.pv = null;              // { w, bis } – Test-Vorgabe SollwertPV von Hand (hat Vorrang)
    this.autoPv = 0;             // Vorgabe der PV-Automatik (wp-pv.js, ab 0.20), 0 = keine
    this.lastBy = null;          // letzte dekodierte Register nach Schlüssel
    this.startGeprueft = false;  // nach dem Start einmal prüfen, ob eine alte Vorgabe hängen geblieben ist
    this.pvGeladen = false;
    this.tableWarned = false;
  }

  /** Letzter Stand für die PV-Automatik */
  get zustand() {
    const r = this.last;
    return {
      verbunden: this.verbunden === true,
      stoerung: Boolean(r?.stoerung) || r?.fehler != null,
      status: r?.status_wp ?? null,
      vorlauf: r?.vorlauf_c ?? null,
      manuell: Boolean(this.pv),
      hk1: this.lastBy?.hk1_betriebsart?.roh ?? null,
      sollwertPv: r?.sollwert_pv_w ?? null,
    };
  }

  /**
   * Vorgabe der PV-Automatik setzen (0 = aus). Schreibt sofort; danach hält pvHalten sie jede Minute.
   * Eine Test-Vorgabe von Hand hat Vorrang – dann passiert nichts.
   */
  async setAutoPv(w, grund = '') {
    if (this.pv || w === this.autoPv) return false;
    await this.io.write(40002, w);
    const alt = this.autoPv;
    this.autoPv = w;
    if ((alt === 0) !== (w === 0)) {
      await this.event('pv', w > 0 ? `PV-Automatik: Vorgabe ${w} W (${grund})` : `PV-Automatik: Vorgabe aus (${grund})`, { register: 40002, wert: w });
    }
    return true;
  }

  get enabled() {
    return Boolean(this.host);
  }

  async event(art, text, details = null) {
    this.log(`[WP] ${text}`);
    if (!this.db?.enabled) return;
    try { await this.db.insert('muc_wp_events', [{ art, text, details }]); } catch (e) { this.log('WP-Ereignis nicht gespeichert:', e.message); }
  }

  async status(patch) {
    if (!this.db?.enabled) return;
    await this.db.update('muc_wp_status', 'id=eq.1', { ...patch, version: this.version });
  }

  /** Einmal je Collector-Lauf. Gibt die gelesenen Werte zurück (oder null). */
  async tick({ now = new Date() } = {}) {
    if (!this.enabled) return null;
    try {
      if (!this.pvGeladen && this.db?.enabled) {
        const [st] = await this.db.select('muc_wp_status', 'id=eq.1&select=pv_soll_w,pv_bis');
        if (st?.pv_soll_w > 0 && st.pv_bis) this.pv = { w: st.pv_soll_w, bis: new Date(st.pv_bis) };
        this.pvGeladen = true;
      }
    } catch (e) {
      if (/muc_wp_|PGRST205|42P01/.test(e.message)) {
        if (!this.tableWarned) this.log('Hinweis: Tabellen muc_wp_* fehlen – supabase/migration-022-waermepumpe.sql ausführen');
        this.tableWarned = true;
        return null;
      }
    }

    // 1) Befehle aus der App ausführen (vor dem Lesen, damit die Anzeige gleich den neuen Stand zeigt)
    try {
      await this.befehle(now);
      await this.pvHalten(now);
    } catch (e) {
      if (!NETZFEHLER.test(e.message)) this.log('WP-Befehle:', e.message);
    }

    // 2) Lesen
    let res;
    try {
      res = await readWaermepumpe(this.io.read);
      if (!res.werte.length) throw new Error('keine Register lesbar');
    } catch (e) {
      if (this.verbunden !== false) await this.event('getrennt', `Keine Verbindung zur Wärmepumpe: ${e.message}`);
      this.verbunden = false;
      try { await this.status({ versuch_at: now.toISOString(), verbunden: false, fehler_text: e.message.slice(0, 300) }); } catch { /* egal */ }
      return null;
    }
    if (this.verbunden !== true) {
      await this.event('verbunden', `Wärmepumpe verbunden (${statusText(res.by.status_wp?.wert)})`,
        res.nichtLesbar.length ? { nicht_lesbar: res.nichtLesbar } : null);
    }
    this.verbunden = true;

    const row = readingRow(res.by, now);
    for (const ev of ereignisse(this.last, row)) await this.event(ev.art, ev.text);
    this.last = row;
    this.lastBy = res.by;

    // Nach einem Neustart: Steht noch eine Vorgabe in der Wärmepumpe, die niemand mehr hält, auf 0 setzen
    // (die Wärmepumpe behält SollwertPV sonst unbegrenzt).
    if (!this.startGeprueft) {
      this.startGeprueft = true;
      if (row.sollwert_pv_w > 0 && !this.pv && this.autoPv === 0) {
        try {
          await this.io.write(40002, 0);
          row.sollwert_pv_w = 0;
          await this.event('pv', 'Alte PV-Vorgabe nach dem Neustart des Collectors auf 0 gesetzt', { register: 40002, wert: 0 });
        } catch (e) { this.log('WP: alte Vorgabe nicht zurückgesetzt:', e.message); }
      }
    }

    if (this.db?.enabled) {
      try {
        await this.db.insert('muc_wp_readings', [row]);
        await this.status({
          letzte_abfrage: now.toISOString(), versuch_at: now.toISOString(), verbunden: true, fehler_text: null,
          werte: res.werte, einst: einstAus(res.by),
        });
        this.tableWarned = false;
      } catch (e) {
        if (/muc_wp_|PGRST205|42P01/.test(e.message)) {
          if (!this.tableWarned) this.log('Hinweis: Tabellen muc_wp_* fehlen – supabase/migration-022-waermepumpe.sql ausführen');
          this.tableWarned = true;
        } else this.log('WP-Werte nicht gespeichert:', e.message);
      }
    }
    return res;
  }

  /** Offene Befehle aus muc_wp_commands schreiben, zurücklesen, Ergebnis melden */
  async befehle(now) {
    if (!this.db?.enabled) return;
    const offen = await this.db.select('muc_wp_commands', 'status=eq.offen&order=id.asc&limit=10');
    for (const c of offen || []) {
      const fertig = (status, ergebnis, gelesen = null) => this.db.update('muc_wp_commands', `id=eq.${c.id}&status=eq.offen`,
        { status, ergebnis, gelesen, erledigt_at: new Date().toISOString() });
      if (now - new Date(c.created_at) > 15 * 60000) {
        await fertig('abgelaufen', 'nicht innerhalb von 15 min ausgeführt (Collector oder Wärmepumpe nicht erreichbar)');
        continue;
      }
      const ok = WRITABLE[c.register];
      if (!ok || !ok(c.wert)) {
        await fertig('fehler', 'Register oder Wert nicht erlaubt');
        continue;
      }
      try {
        await this.io.write(c.register, c.wert);
        await new Promise((r) => setTimeout(r, 300));
        const gelesen = (await this.io.read(c.register, 1, 3)).readUInt16BE(0);
        const passt = gelesen === (c.wert & 0xffff);
        await fertig(passt ? 'erledigt' : 'fehler', passt ? 'geschrieben und zurückgelesen' : `zurückgelesen ${gelesen} statt ${c.wert}`, gelesen);
        const def = HOLDING.find((d) => d.reg === c.register);
        await this.event('einstellung', `${c.bezeichnung}: ${def ? decode(def, c.wert).text : c.wert}${passt ? '' : ` – Wärmepumpe meldet ${gelesen}`}`,
          { register: c.register, wert: c.wert, gelesen, befehl: c.id });
        if (c.register === 40002) {
          this.pv = c.wert > 0 ? { w: c.wert, bis: new Date(now.getTime() + (c.minuten || 60) * 60000) } : null;
          await this.status({ pv_soll_w: this.pv?.w ?? 0, pv_bis: this.pv?.bis.toISOString() ?? null });
        }
      } catch (e) {
        await fertig('fehler', e.message.slice(0, 300));
        if (NETZFEHLER.test(e.message)) throw e;
      }
    }
  }

  /** Test-Vorgabe SollwertPV halten (jede Minute neu schreiben, geht nicht ins EEPROM) und nach Ablauf auf 0 setzen */
  async pvHalten(now) {
    if (!this.pv) {
      if (this.autoPv > 0) await this.io.write(40002, this.autoPv);
      return;
    }
    if (now >= this.pv.bis) {
      await this.io.write(40002, 0);
      await this.event('einstellung', 'SollwertPV: Testzeit abgelaufen, Vorgabe aus', { register: 40002, wert: 0 });
      this.pv = null;
      await this.status({ pv_soll_w: 0, pv_bis: null });
      return;
    }
    await this.io.write(40002, this.pv.w);
  }
}
