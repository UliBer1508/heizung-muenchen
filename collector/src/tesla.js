// Tesla-Daten aus evcc nach Supabase (Collector 0.18, 15.12.2026) – Konzept: doc/TESLA-DATEN-2026-12-15.md
//
// Uli (15.12.2026): Die Autodaten, die evcc schon hat, nutzen – München und Neukirchen sollen sie gegenseitig sehen.
// Keine zusätzlichen Tesla-Abfragen: evcc fragt den Tesla ohnehin, wir lesen nur evcc.
//
//  * tesla_ladung: je evcc-Ladung eine Zeile (evcc /api/sessions). Beim Start alle, danach alle 10 min nur geänderte.
//  * tesla_status: letzter bekannter Stand (evcc /api/state, Ladepunkt 1), nur wenn evcc echte Werte vom Auto hat.
//  * Warnung: lädt das Auto länger als 60 min ohne Ladestand, ist die Tesla-Verbindung in evcc kaputt
//    (so war es 23.10.–15.12.2026: Token abgelaufen, evcc konnte nicht mehr regeln).
//
// Fällt evcc oder Supabase aus, läuft die Heizungssteuerung unverändert weiter.

const ORT = 'muenchen';
const SESSIONS_EVERY_MS = 10 * 60 * 1000;
const STATUS_EVERY_MS = 15 * 60 * 1000;   // spätestens so oft schreiben, auch ohne Änderung
const ALARM_AFTER_MS = 60 * 60 * 1000;
const ALARM_REPEAT_MS = 60 * 60 * 1000;
const LAEDT_AB_W = 1000;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const pos = (v) => (num(v) != null && v > 0 ? v : null);           // evcc meldet „unbekannt“ als 0
const rund = (v, n = 2) => (num(v) == null ? null : Math.round(v * 10 ** n) / 10 ** n);
const zeit = (s) => (typeof s === 'string' && s && !s.startsWith('0001-') ? new Date(s).toISOString() : null);

/** evcc /api/sessions → Zeilen für tesla_ladung */
export function evccSessionsToRows(sessions) {
  const list = Array.isArray(sessions) ? sessions : (sessions?.result || []);
  return list
    .filter((s) => s && s.id != null && zeit(s.created))
    .map((s) => ({
      ort: ORT,
      quelle: 'evcc',
      quelle_id: String(s.id),
      beginn: zeit(s.created),
      ende: zeit(s.finished),
      kwh: rund(num(s.chargedEnergy), 3),
      pv_anteil: rund(num(s.solarPercentage), 1),
      soc_start: rund(pos(s.socStart), 1),
      soc_ende: rund(pos(s.socEnd), 1),
      km_stand: rund(pos(s.odometer), 1),
      dauer_min: num(s.chargeDuration) == null ? null : Math.round(s.chargeDuration / 6e10), // Nanosekunden
      preis_eur: rund(num(s.price), 2),
      preis_kwh_eur: rund(num(s.pricePerKWh), 4),
    }));
}

/** Fingerabdruck einer Zeile – nur geänderte Ladungen werden erneut geschrieben */
const fingerabdruck = (r) => [r.ende, r.kwh, r.soc_start, r.soc_ende, r.km_stand, r.pv_anteil].join('|');

/** evcc /api/state → Stand des Autos am Ladepunkt 1 (oder null, wenn kein Auto bekannt) */
export function evccStateToStatus(state, now = new Date()) {
  const s = state?.result || state;
  const lp = s?.loadpoints?.[0];
  if (!lp) return null;
  return {
    fahrzeug: lp.vehicleTitle || 'Tesla Y',
    soc: rund(pos(lp.vehicleSoc), 1),
    reichweite_km: rund(pos(lp.vehicleRange), 0),
    km_stand: rund(pos(lp.vehicleOdometer), 1),
    ladelimit: rund(pos(lp.vehicleLimitSoc), 0),
    ort: ORT,
    angesteckt: Boolean(lp.connected),
    laedt: Boolean(lp.charging) || (num(lp.chargePower) || 0) >= LAEDT_AB_W,
    stand_at: now.toISOString(),
  };
}

export class TeslaSync {
  constructor({ db, evccUrl, log = () => {}, fetchJson }) {
    this.db = db;
    this.evccUrl = evccUrl ? evccUrl.replace(/\/$/, '') : null;
    this.log = log;
    this.fetchJson = fetchJson || (async (url) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`evcc ${res.status}`);
      return res.json();
    });
    this.gesehen = new Map();       // quelle_id -> Fingerabdruck
    this.lastSessionsAt = 0;
    this.lastStatus = null;         // { key, at }
    this.ohneSocSeit = null;
    this.lastAlarmAt = 0;
    this.tableWarned = false;
  }

  get enabled() {
    return Boolean(this.evccUrl && this.db?.enabled);
  }

  /**
   * Einmal je Collector-Lauf. state = schon gelesenes evcc /api/state (oder null).
   * Gibt eine Warnung zurück (Text) oder null.
   */
  async tick({ now = new Date(), state = null } = {}) {
    if (!this.enabled) return null;
    let warnung = null;
    try {
      if (now - this.lastSessionsAt >= SESSIONS_EVERY_MS) {
        this.lastSessionsAt = now.getTime();
        await this.syncSessions();
      }
      if (state) await this.syncStatus(state, now);
      this.tableWarned = false;
    } catch (e) {
      if (/tesla_|PGRST205|42P01/.test(e.message)) {
        if (!this.tableWarned) this.log('Hinweis: Tabellen tesla_ladung/tesla_status fehlen – SQL 67 (Venediger-Repo) ausführen');
        this.tableWarned = true;
      } else {
        this.log('Tesla-Daten nicht übertragen:', e.message);
      }
    }
    if (state) warnung = this.pruefeAlarm(state, now);
    return warnung;
  }

  async syncSessions() {
    const rows = evccSessionsToRows(await this.fetchJson(`${this.evccUrl}/api/sessions`));
    const neu = rows.filter((r) => this.gesehen.get(r.quelle_id) !== fingerabdruck(r));
    if (!neu.length) return 0;
    const jetzt = new Date().toISOString();
    for (let i = 0; i < neu.length; i += 200) {
      await this.db.upsert('tesla_ladung', neu.slice(i, i + 200).map((r) => ({ ...r, geaendert_at: jetzt })), 'quelle,quelle_id');
    }
    for (const r of neu) this.gesehen.set(r.quelle_id, fingerabdruck(r));
    this.log(`Tesla: ${neu.length} Ladung(en) nach Supabase übertragen`);
    return neu.length;
  }

  async syncStatus(state, now) {
    const st = evccStateToStatus(state, now);
    if (!st) return;
    // Ohne Werte vom Auto (Auto schläft, nicht angesteckt, Tesla-Verbindung kaputt) nur angesteckt/lädt nachführen,
    // Ladestand und km bleiben auf dem letzten bekannten Stand.
    const hatWerte = st.soc != null || st.km_stand != null;
    const patch = hatWerte ? st : { fahrzeug: st.fahrzeug, angesteckt: st.angesteckt, laedt: st.laedt, ort: st.ort };
    const key = JSON.stringify({ ...patch, stand_at: undefined });
    const alt = this.lastStatus;
    if (alt && alt.key === key && now - alt.at < STATUS_EVERY_MS) return;
    if (!hatWerte && alt && alt.key === key) return; // nichts Neues und keine Werte → nicht jede Viertelstunde schreiben
    await this.db.upsert('tesla_status', [{ ...patch, geaendert_at: now.toISOString() }], 'fahrzeug');
    this.lastStatus = { key, at: now.getTime() };
  }

  pruefeAlarm(state, now) {
    const st = evccStateToStatus(state, now);
    if (!st || !st.laedt || st.soc != null) {
      this.ohneSocSeit = null;
      return null;
    }
    if (!this.ohneSocSeit) this.ohneSocSeit = now.getTime();
    if (now - this.ohneSocSeit < ALARM_AFTER_MS || now - this.lastAlarmAt < ALARM_REPEAT_MS) return null;
    this.lastAlarmAt = now.getTime();
    const min = Math.round((now - this.ohneSocSeit) / 60000);
    return `Tesla: lädt seit ${min} min ohne Ladestand – evcc erreicht das Auto nicht (Token abgelaufen?). evcc-Log prüfen.`;
  }
}
