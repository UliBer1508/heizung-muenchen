// Tab „Wärmepumpe“ (16.12.2026) – Weishaupt Biblock WBB 12 über Modbus TCP
// Uli 16.12.2026: „WP-Dashboard, mit dem wir auslesen und einstellen können, danach die PV-Überschuss-Steuerung“.
// Doku: doc/WAERMEPUMPE-2026-12-16.md · Daten: migration-022 (muc_wp_status, muc_wp_readings, muc_wp_events, muc_wp_commands)
// Lesen: der Collector fragt jede Minute alle Register ab. Schreiben: nur über muc_wp_befehl() – der Collector schreibt,
// liest zurück und meldet das Ergebnis. Alle Einstellungen außer SollwertPV gehen ins EEPROM der Wärmepumpe.
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ResponsiveContainer, ComposedChart, Line, Area, XAxis, YAxis, Tooltip, CartesianGrid, Legend, ReferenceArea,
} from 'recharts';
import { supabase } from './supabase.js';
import { Klappkarte } from './Klapp.jsx';
import { fmtDateTime, fmtT } from './lib.js';
import { FEHLER_GRUPPEN, ALLGEMEIN, STATUS_HILFE, HANDBUCH_URL, fehlerInfo } from './wpFehler.js';

export const WP_STATUS = [
  'Undefiniert', 'Relaistest', 'Notaus', 'Diagnose', 'Handbetrieb', 'Handbetrieb Heizen', 'Handbetrieb Kühlen',
  'Manueller Abtaubetrieb', 'Abtauen', '2. Wärmeerzeuger', 'EVU-Sperre', 'SG-Tarif', 'SG maximal', 'Tarifladung',
  'Erhöhter Betrieb', 'Standzeit', 'Standby', 'Spülbetrieb', 'Frostschutz', 'Heizbetrieb', 'Warmwasser',
  'Legionellenschutz', 'Umschaltung Heizen/Kühlen', 'Kühlbetrieb', 'Passive Kühlung', 'Sommerbetrieb', 'Schwimmbad',
  'Urlaub', 'Estrich', 'Gesperrt', 'Sperre Außentemperatur', 'Sperre Sommer', 'Sperre Winter', 'Einsatzgrenze',
  'Heizkreis-Sperre', 'Bereitschaft', 'Regenerativ', 'SG-Ready 3 Heizen', 'SG-Ready 3 Kühlen', 'SG-Ready 3 Warmwasser',
  'SG-Ready 4 Heizen', 'SG-Ready 4 Kühlen', 'SG-Ready 4 Warmwasser', 'Ölrückführung',
];
const statusText = (n) => (n == null ? '–' : WP_STATUS[n] || `Status ${n}`);
const SPERRE = new Set([2, 10, 29, 30, 33, 34]);
const LAEUFT = new Set([5, 8, 14, 19, 20, 21, 37, 39, 40, 42]);

/** Ton für den Betriebsstatus: läuft (grün), Sperre (rot), sonst neutral */
function statusTon(n, stoerung) {
  if (stoerung) return 'rose';
  if (SPERRE.has(n)) return 'rose';
  if (LAEUFT.has(n)) return 'green';
  return 'neutral';
}

const SYS = [[0, 'Automatik'], [1, 'Heizen'], [3, 'Sommer'], [4, 'Standby']];
const HK = [[0, 'Automatik'], [1, 'Komfort'], [2, 'Normal'], [3, 'Absenk'], [4, 'Standby']];
const TEMPS = [
  { reg: 41105, key: 'hk1_komfort', label: 'Raumsoll Komfort', min: 10, max: 28 },
  { reg: 41106, key: 'hk1_normal', label: 'Raumsoll Normal', min: 10, max: 28 },
  { reg: 41107, key: 'hk1_absenk', label: 'Raumsoll Absenk', min: 10, max: 28 },
  { reg: 42103, key: 'ww_normal', label: 'Warmwasser Normal', min: 30, max: 60 },
  { reg: 42104, key: 'ww_absenk', label: 'Warmwasser Absenk', min: 30, max: 60 },
];
const CMD_STATUS = { offen: ['wartet', 'sun'], erledigt: ['erledigt', 'green'], fehler: ['Fehler', 'rose'], ersetzt: ['ersetzt', 'neutral'], abgelaufen: ['abgelaufen', 'rose'] };
const EV_TON = { verbunden: 'green', getrennt: 'rose', stoerung: 'rose', stoerung_weg: 'green', status: 'neutral', einstellung: 'sun', fehler: 'rose', pv: 'sun' };
const EV_LABEL = { verbunden: 'Verbunden', getrennt: 'Getrennt', stoerung: 'Störung', stoerung_weg: 'Störung weg', status: 'Betrieb', einstellung: 'Einstellung', fehler: 'Fehler', pv: 'PV-Automatik' };

const num = (v) => (v == null ? null : Number(v));
const zahl = (v, d = 1) => (v == null ? '–' : Number(v).toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d }));
const ago = (ts) => {
  if (!ts) return 'nie';
  const s = Math.max(0, Math.round((Date.now() - new Date(ts)) / 1000));
  if (s < 90) return `vor ${s} s`;
  const m = Math.round(s / 60);
  return m < 120 ? `vor ${m} min` : `seit ${fmtDateTime(ts)}`;
};
/** Heute 00:00 Uhr Berliner Zeit */
const berlinMitternacht = () => {
  const jetzt = new Date();
  const tag = jetzt.toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' });
  const off = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Berlin', timeZoneName: 'longOffset' })
    .formatToParts(jetzt).find((p) => p.type === 'timeZoneName')?.value.replace('GMT', '') || '+01:00';
  const d = new Date(`${tag}T00:00:00${off}`);
  return Number.isNaN(d.getTime()) ? new Date(jetzt - 24 * 3600e3) : d;
};

function useWpDaten(settings) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(async () => {
    const seit = new Date(Date.now() - 24 * 3600e3).toISOString();
    const heute = berlinMitternacht();
    const [st, rd, ev, cmd, en, pv, fev, fcodes] = await Promise.all([
      supabase.from('muc_wp_status').select('*').eq('id', 1).maybeSingle(),
      supabase.from('muc_wp_readings').select('ts,aussen_c,status_wp,stoerung,leistung_pct,vorlauf_c,ruecklauf_c,ww_ist_c,sollwert_pv_w')
        .gte('ts', seit).order('ts', { ascending: true }).limit(2000),
      supabase.from('muc_wp_events').select('*').order('ts', { ascending: false }).limit(40),
      supabase.from('muc_wp_commands').select('*').order('id', { ascending: false }).limit(12),
      supabase.from('muc_energy_readings').select('ts,consumption_w,car_w').gte('ts', heute.toISOString()).order('ts').limit(1600),
      supabase.from('muc_wp_pv').select('*').order('ts', { ascending: false }).limit(60),
      supabase.from('muc_wp_events').select('*').in('art', ['stoerung', 'stoerung_weg', 'getrennt', 'verbunden', 'fehler'])
        .order('ts', { ascending: false }).limit(200),
      supabase.from('muc_wp_readings').select('ts,fehler,warnung,stoerung').or('fehler.not.is.null,warnung.not.is.null,stoerung.eq.true')
        .order('ts', { ascending: false }).limit(2000),
    ]);
    const err = [st, rd, ev, cmd].find((r) => r.error);
    if (err) { setError(err.error.message); return; }
    // geschätzter Heizstrom heute: Verbrauch − Auto − Grundlast (wie in der KI), je Messwert eine Minute
    const grund = Number(settings?.baseload_w ?? 350);
    const heizKwh = (en.data || []).reduce((s, r) => s + Math.max(0, (r.consumption_w ?? 0) - (r.car_w ?? 0) - grund) / 60000, 0);
    setError(null);
    setD({ status: st.data, readings: rd.data || [], events: ev.data || [], commands: cmd.data || [], heizKwh: en.error ? null : heizKwh,
      pvLog: pv.error ? null : pv.data || [], fehlerEvents: fev.data || [], fehlerReadings: fcodes.data || [] });
  }, [settings?.baseload_w]);
  useEffect(() => {
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [load]);
  return { d, error, reload: load };
}

/** Zeitabschnitte, in denen eine Bedingung gilt (für rote/gelbe Flächen im Verlauf) */
function abschnitte(rows, cond) {
  const out = [];
  let start = null;
  rows.forEach((r, i) => {
    const on = cond(r);
    if (on && start == null) start = r.t;
    if ((!on || i === rows.length - 1) && start != null) { out.push([start, on ? r.t : rows[i - 1]?.t ?? r.t]); start = null; }
  });
  return out;
}

export default function Waermepumpe({ settings, reloadLive }) {
  const { d, error, reload } = useWpDaten(settings);
  if (error) return <div className="alert">Wärmepumpen-Daten nicht ladbar: {error}</div>;
  if (!d) return <div className="muted">Lade Wärmepumpe …</div>;
  const st = d.status || {};
  if (!st.letzte_abfrage && !st.versuch_at) {
    return (
      <section className="card">
        <div className="section-title">Wärmepumpe</div>
        <p className="muted">Noch keine Werte. Der Collector ab Version 0.19 liest die Wärmepumpe (192.168.188.141) jede Minute –
          nach dem Update auf dem Mini-PC erscheinen die Werte hier.</p>
      </section>
    );
  }
  return <Dashboard d={d} reload={reload} settings={settings} reloadLive={reloadLive} />;
}

function Dashboard({ d, reload, settings, reloadLive }) {
  const st = d.status;
  const by = useMemo(() => Object.fromEntries((st.werte || []).map((w) => [w.key, w])), [st.werte]);
  const w = (k) => by[k]?.wert ?? null;
  const stoerung = by.stoermeldung?.roh === 0 || (by.fehler && by.fehler.roh !== 65535);
  const statusWp = w('status_wp');
  const ton = statusTon(statusWp, stoerung);
  const veraltet = !st.letzte_abfrage || Date.now() - new Date(st.letzte_abfrage) > 5 * 60000;
  const verbunden = st.verbunden && !veraltet;
  const spreizung = w('vorlauf') != null && w('ruecklauf') != null ? w('vorlauf') - w('ruecklauf') : null;
  const pvW = w('sollwert_pv');

  return (
    <div className="stack">
      <div className="wp-kopf">
        <div>
          <div className="section-title" style={{ marginBottom: 2 }}>Wärmepumpe</div>
          <div className="muted small">Weishaupt Biblock WBB 12 · Heizkreis 1 Fußbodenheizung · Abfrage jede Minute durch den Collector</div>
        </div>
        <div className="wp-verbindung">
          <span className={`dot ${verbunden ? 'ok' : 'bad'}`} aria-hidden="true" />
          <span>{verbunden ? 'Modbus verbunden' : 'Keine Verbindung'} · {ago(st.letzte_abfrage)}</span>
          <button type="button" className="btn small" onClick={reload}>Neu laden</button>
        </div>
      </div>
      {!verbunden && (
        <div className="alert">
          Die Wärmepumpe liefert seit {ago(st.letzte_abfrage).replace('vor ', '')} keine Werte{st.fehler_text ? ` (${st.fehler_text})` : ''}.
          Die Anzeige zeigt den letzten bekannten Stand.
        </div>
      )}

      {stoerung && <FehlerHilfe by={by} statusWp={statusWp} verbunden={verbunden} st={st} d={d} />}

      <section className="wp-kacheln" aria-label="Zustand">
        <div className={`card tile tone-${ton}`}>
          <div className="eyebrow">Betrieb</div>
          <div className="tile-value">{statusText(statusWp)}</div>
          <div className="muted small">Status {statusWp ?? '–'} · System: {statusText(w('status_system'))}</div>
        </div>
        <div className={`card tile ${stoerung ? 'tone-rose' : ''}`}>
          <div className="eyebrow">Störung</div>
          <div className={`tile-value ${stoerung ? 'bad-text' : 'good-text'}`}>{stoerung ? 'Störung' : 'störungsfrei'}</div>
          <div className="muted small">Fehler {by.fehler?.text ?? '–'} · Warnung {by.warnung?.text ?? '–'}</div>
        </div>
        <div className="card tile">
          <div className="eyebrow">Leistungsanforderung</div>
          <div className="tile-value">{w('leistung') ?? '–'} %</div>
          <div className="wp-balken"><div style={{ width: `${Math.min(100, w('leistung') || 0)}%` }} /></div>
        </div>
        <div className="card tile">
          <div className="eyebrow">Außen</div>
          <div className="tile-value">{fmtT(w('aussen'))}</div>
          <div className="muted small">Fühler an der Wärmepumpe</div>
        </div>
        <div className={`card tile ${pvW > 0 ? 'tone-sun' : ''}`}>
          <div className="eyebrow">PV-Vorgabe</div>
          <div className="tile-value">{pvW > 0 ? `${zahl(pvW / 1000)} kW` : 'aus'}</div>
          <div className="muted small">SollwertPV (40002){st.pv_bis ? ` · bis ${fmtDateTime(st.pv_bis).split(', ')[1] || ''}` : ''}</div>
        </div>
      </section>

      {/* Dashboard-Raster (17.12.2026): Jetzt · Steuerung · Einstellen · Energie/Ereignisse */}
      <div className="wp-reihe jetzt">
          <section className="card wp-kreislauf">
            <div className="section-title">Kreislauf jetzt</div>
            <div className="wp-kreis">
              <div className="wp-box">
                <div className="muted small">Wärmepumpe</div>
                <strong>Kompressor {w('leistung') ?? '–'} %</strong>
                <div className="muted small">E-Heizstab {by.e1?.text ?? '–'} · 2. Wärmeerzeuger {by.wez2?.text ?? '–'}</div>
              </div>
              <div className="wp-leitung">
                <div><span className="wp-vl">→ Vorlauf {fmtT(w('vorlauf'))}</span> <span className="muted small">Soll {fmtT(w('hk1_vorlaufsoll'))}</span></div>
                <div><span className="wp-rl">← Rücklauf {fmtT(w('ruecklauf'))}</span> <span className="muted small">Spreizung {spreizung == null ? '–' : `${zahl(spreizung)} K`}</span></div>
              </div>
              <div className="wp-box">
                <div className="muted small">Heizkreis 1 · Fußboden</div>
                <strong>Raumsoll {fmtT(w('hk1_raumsoll'))}</strong>
                <div className="muted small">Die Räume regelt Loxone über die Ventile</div>
              </div>
              <div className="wp-box">
                <div className="muted small">Warmwasser</div>
                <strong>{fmtT(w('ww_ist'))} <span className="muted">/ Soll {fmtT(w('ww_soll'))}</span></strong>
                <div className="wp-balken cool"><div style={{ width: `${w('ww_soll') ? Math.min(100, (w('ww_ist') / w('ww_soll')) * 100) : 0}%` }} /></div>
              </div>
            </div>
          </section>
          <Verlauf readings={d.readings} />
      </div>

      <div className="wp-abschnitt">Steuerung</div>
      <div className="wp-reihe drei">
        <ZeitplanHk settings={settings} einst={st.einst || {}} log={d.pvLog} reload={() => { reloadLive?.(); reload(); }} />
        <PvAutomatik settings={settings} log={d.pvLog} reload={() => { reloadLive?.(); reload(); }} />
        <PvTest pvW={pvW} pvBis={st.pv_bis} verbunden={verbunden} reload={reload} />
      </div>

      <Einstellen einst={st.einst || {}} verbunden={verbunden} commands={d.commands} reload={reload} />

      <div className="wp-reihe zwei">
        <Energie by={by} heizKwh={d.heizKwh} />
        <Ereignisse events={d.events} />
      </div>

      {!stoerung && <FehlerHilfe by={by} statusWp={statusWp} verbunden={verbunden} st={st} d={d} />}

      <Klappkarte id="wp-register" titel="Alle Werte (Modbus-Register)" sub="Weishaupt-Datenpunktliste 83807301" standardAuf={false}
        sum={`${(st.werte || []).length} Register`}>
        <div className="wp-tabelle wp-scroll" tabIndex={0} aria-label="Alle Register, scrollbar">
          <table className="ptable">
            <thead><tr><th>Register</th><th>Bezeichnung</th><th>Bereich</th><th className="num">Roh</th><th>Wert</th></tr></thead>
            <tbody>
              {(st.werte || []).map((x) => (
                <tr key={x.reg}><td className="mono">{x.reg}</td><td>{x.name}</td><td className="muted">{x.bereich}</td><td className="num mono">{x.roh}</td><td>{x.text}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </Klappkarte>
    </div>
  );
}

function Verlauf({ readings }) {
  const rows = useMemo(() => readings.map((r) => ({
    t: new Date(r.ts).getTime(), vl: num(r.vorlauf_c), rl: num(r.ruecklauf_c), ww: num(r.ww_ist_c),
    pct: r.leistung_pct, status: r.status_wp, stoerung: r.stoerung, pv: r.sollwert_pv_w,
  })), [readings]);
  const rot = useMemo(() => abschnitte(rows, (r) => r.stoerung || SPERRE.has(r.status)), [rows]);
  const gelb = useMemo(() => abschnitte(rows, (r) => r.pv > 0), [rows]);
  const tick = (t) => new Date(t).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Berlin' });
  return (
    <section className="card chart">
      <div className="chart-title">Verlauf 24 h: Vorlauf, Rücklauf, Warmwasser, Leistung</div>
      {rows.length < 2 ? <div className="muted">Noch zu wenige Messwerte – der Verlauf füllt sich jede Minute.</div> : (
        <>
          <ResponsiveContainer width="100%" height={260}>
            <ComposedChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: -12 }}>
              <CartesianGrid stroke="var(--grid)" vertical={false} />
              {gelb.map(([a, b]) => <ReferenceArea key={`g${a}`} yAxisId="t" x1={a} x2={b} fill="var(--sun-bg)" fillOpacity={0.9} ifOverflow="extendDomain" />)}
              {rot.map(([a, b]) => <ReferenceArea key={`r${a}`} yAxisId="t" x1={a} x2={b} fill="var(--rose-bg)" fillOpacity={0.9} ifOverflow="extendDomain" />)}
              <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} tickFormatter={tick} stroke="var(--muted)" fontSize={12} />
              <YAxis yAxisId="t" tickFormatter={(v) => `${Math.round(v)}°`} stroke="var(--muted)" fontSize={12} domain={['dataMin - 2', 'dataMax + 2']} />
              <YAxis yAxisId="p" orientation="right" domain={[0, 100]} tickFormatter={(v) => `${v}%`} stroke="var(--muted)" fontSize={12} />
              <Tooltip labelFormatter={(t) => fmtDateTime(t)}
                formatter={(v, n) => (n === 'Leistung' ? `${v} %` : `${zahl(v)} °C`)} />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Area yAxisId="p" dataKey="pct" name="Leistung" type="stepAfter" fill="var(--muted)" fillOpacity={0.12} stroke="var(--muted)" strokeOpacity={0.4} strokeWidth={1} isAnimationActive={false} />
              <Line yAxisId="t" dataKey="vl" name="Vorlauf" stroke="#c2410c" strokeWidth={2} dot={false} isAnimationActive={false} connectNulls />
              <Line yAxisId="t" dataKey="rl" name="Rücklauf" stroke="#1d6f8c" strokeWidth={2} dot={false} isAnimationActive={false} connectNulls />
              <Line yAxisId="t" dataKey="ww" name="Warmwasser" stroke="#64748b" strokeWidth={1.5} strokeDasharray="4 3" dot={false} isAnimationActive={false} connectNulls />
            </ComposedChart>
          </ResponsiveContainer>
          <div className="muted small">Rote Flächen: Störung oder Sperre · gelbe Flächen: PV-Vorgabe aktiv</div>
        </>
      )}
    </section>
  );
}

function Energie({ by, heizKwh }) {
  const heute = by.e_heute?.wert;
  const az = heute != null && heizKwh > 0.5 ? heute / heizKwh : null;
  const kacheln = [
    ['Heute gesamt', by.e_heute?.text],
    ['davon Heizen', by.h_heute?.text],
    ['davon Warmwasser', by.ww_heute?.text],
    ['Gestern', by.e_gestern?.text],
    ['Monat', by.e_monat?.text],
    ['Heizstrom heute (FENECON, geschätzt)', heizKwh == null ? '–' : `${zahl(heizKwh)} kWh`],
    ['Verhältnis heute', az == null ? '–' : zahl(az, 1)],
  ];
  return (
    <section className="card">
      <div className="section-title">Energie laut Wärmepumpe</div>
      <div className="wp-energie">
        {kacheln.map(([l, v]) => <div key={l}><div className="muted small">{l}</div><div className="tile-value">{v ?? '–'}</div></div>)}
      </div>
      <p className="muted small" style={{ marginBottom: 0 }}>
        Ob die Wärmepumpe hier erzeugte Wärme oder verbrauchten Strom meldet, sagt die Weishaupt-Doku nicht. Liegt das Verhältnis
        um 3–4, ist es Wärme (dann ist es die Arbeitszahl); um 1 wäre es Strom. Heizstrom = Hausverbrauch − Auto − Grundlast.
      </p>
    </section>
  );
}

function Ereignisse({ events }) {
  return (
    <Klappkarte id="wp-ereignisse" titel="Ereignisse" sum={`${events.length} Einträge`}>
      {events.length === 0 ? <div className="muted">Noch keine Ereignisse.</div> : (
        <div className="wp-tabelle wp-scroll" tabIndex={0} aria-label="Ereignisse, scrollbar">
          <table className="ptable">
            <thead><tr><th>Zeit</th><th>Ereignis</th><th>Details</th></tr></thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id}>
                  <td className="mono nowrap">{fmtDateTime(e.ts)}</td>
                  <td><span className={`pill ${EV_TON[e.art] || 'neutral'}`}>{EV_LABEL[e.art] || e.art}</span></td>
                  <td>{e.text}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Klappkarte>
  );
}

// ---------------------------------------------------------------------------
// Einstellen – schreibt über muc_wp_befehl(); der Collector setzt es per Modbus um
// ---------------------------------------------------------------------------
const zuText = (roh) => (roh == null || roh === 1 || roh === -32768 ? '' : (roh / 10).toLocaleString('de-DE', { maximumFractionDigits: 1 }));
const ausText = (s) => {
  const v = Number(String(s).replace(',', '.').trim());
  return Number.isFinite(v) ? Math.round(v * 10) : null;
};

function Einstellen({ einst, verbunden, commands, reload }) {
  const aktuell = useMemo(() => ({
    40001: einst.system_betriebsart?.roh ?? null,
    41103: einst.hk1_betriebsart?.roh ?? null,
    ...Object.fromEntries(TEMPS.map((t) => [t.reg, zuText(einst[t.key]?.roh)])),
  }), [einst]);
  const [entwurf, setEntwurf] = useState(aktuell);
  const [busy, setBusy] = useState(false);
  const [meldung, setMeldung] = useState(null);
  // Entwurf nur zurücksetzen, wenn sich ein Wert in der Wärmepumpe wirklich geändert hat (nicht bei jedem Neuladen)
  const aktKey = JSON.stringify(aktuell);
  useEffect(() => { setEntwurf(aktuell); }, [aktKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const aenderungen = [];
  for (const reg of [40001, 41103]) if (entwurf[reg] != null && entwurf[reg] !== aktuell[reg]) aenderungen.push({ reg, wert: entwurf[reg] });
  const fehler = [];
  for (const t of TEMPS) {
    if (entwurf[t.reg] === aktuell[t.reg] || entwurf[t.reg] === '') continue;
    const v = ausText(entwurf[t.reg]);
    if (v == null || v < t.min * 10 || v > t.max * 10) fehler.push(`${t.label}: ${t.min}–${t.max} °C`);
    else aenderungen.push({ reg: t.reg, wert: v });
  }

  const senden = async (liste) => {
    setBusy(true);
    setMeldung(null);
    for (const a of liste) {
      const { error } = await supabase.rpc('muc_wp_befehl', { p_register: a.reg, p_wert: a.wert });
      if (error) { setMeldung({ tone: 'alert', text: error.message }); setBusy(false); reload(); return; }
    }
    setMeldung({ tone: 'notice', text: `${liste.length} Änderung(en) an den Collector übergeben – sie werden innerhalb einer Minute geschrieben und zurückgelesen.` });
    setBusy(false);
    reload();
  };

  const seg = (reg, opts) => (
    <div className="wp-seg" role="group">
      {opts.map(([v, l]) => (
        <button key={v} type="button" className={entwurf[reg] === v ? 'seg-btn active' : 'seg-btn'} aria-pressed={entwurf[reg] === v}
          onClick={() => setEntwurf((e) => ({ ...e, [reg]: v }))}>{l}{aktuell[reg] === v ? ' ·' : ''}</button>
      ))}
    </div>
  );

  return (
    <section className="card wp-einstellen">
      <div>
        <div className="section-title" style={{ marginBottom: 2 }}>Einstellen · Werte in der Wärmepumpe</div>
        <div className="muted small">Erst „Änderungen senden“ schreibt in die Wärmepumpe. „·“ = aktueller Wert.</div>
      </div>
      <div className="wp-einst-grid">
      <div className="wp-gruppe">
      <div><div className="wp-label">Systembetriebsart</div>{seg(40001, SYS)}</div>
      <div><div className="wp-label">Heizkreis 1 · Betriebsart</div>{seg(41103, HK)}</div>
      <div className="wp-hinweis neutral">
        Die Umschaltung Tag/Nacht übernimmt der <b>Zeitplan Heizkreis 1</b> (unter Steuerung). Hier stellst du die Temperaturen ein, die die
        Wärmepumpe in Komfort, Normal und Absenk anstrebt. Das Zeitprogramm am Bedienteil ist nicht über Modbus erreichbar.
      </div>
      </div>
      <div className="wp-gruppe">
      <div className="wp-label">Temperaturen</div>
      <div className="wp-felder">
        {TEMPS.map((t) => (
          <label key={t.reg} className="field">
            <span className="small">{t.label}</span>
            <span className="field-input">
              <input inputMode="decimal" value={entwurf[t.reg] ?? ''} placeholder={aktuell[t.reg] === '' ? 'nicht gelesen' : ''}
                onChange={(e) => setEntwurf((x) => ({ ...x, [t.reg]: e.target.value }))} />
              <span className="unit">°C</span>
            </span>
          </label>
        ))}
      </div>
      {fehler.length > 0 && <div className="alert">Bereich: {fehler.join(' · ')}</div>}
      <button type="button" className="btn wp-push" disabled={!verbunden || busy}
        onClick={() => senden([{ reg: 42102, wert: 30 }])}>
        Warmwasser jetzt laden · 30 min{einst.ww_push?.roh > 0 ? ` (läuft: ${einst.ww_push.text})` : ''}
      </button>
      </div>
      <div className="wp-gruppe">
      <div className="wp-hinweis">
        Jede Einstellung wird im Speicher der Wärmepumpe abgelegt (rund 100.000 Schreibvorgänge Lebensdauer). Die App schreibt nur echte
        Änderungen, höchstens 40 am Tag, und protokolliert jeden Schreibvorgang.
      </div>
      <div className="wp-aktionen">
        <button type="button" className="btn ghost" disabled={busy || !aenderungen.length} onClick={() => setEntwurf(aktuell)}>Verwerfen</button>
        <button type="button" className="btn primary" disabled={!verbunden || busy || !aenderungen.length || fehler.length > 0}
          onClick={() => senden(aenderungen)}>
          {busy ? 'Sende …' : aenderungen.length ? `${aenderungen.length} Änderung(en) senden` : 'Keine Änderung'}
        </button>
      </div>
      {!verbunden && <div className="muted small">Senden geht erst, wenn die Wärmepumpe wieder verbunden ist.</div>}
      {meldung && <div className={meldung.tone}>{meldung.text}</div>}
      {commands.length > 0 && (
        <div className="wp-befehle wp-scroll-klein">
          <div className="wp-label">Letzte Befehle</div>
          {commands.slice(0, 6).map((c) => {
            const [l, t] = CMD_STATUS[c.status] || [c.status, 'neutral'];
            return (
              <div key={c.id} className="wp-befehl">
                <span className={`pill ${t}`}>{l}</span>
                <span>{c.bezeichnung}: <b>{befehlWert(c)}</b></span>
                <span className="muted small">{fmtDateTime(c.created_at)}{c.status === 'fehler' && c.ergebnis ? ` · ${c.ergebnis}` : ''}</span>
              </div>
            );
          })}
        </div>
      )}
      </div>
      </div>
    </section>
  );
}

function befehlWert(c) {
  if (c.register === 40001) return (SYS.find(([v]) => v === c.wert) || [null, c.wert])[1];
  if (c.register === 41103) return (HK.find(([v]) => v === c.wert) || [null, c.wert])[1];
  if (c.register === 40002) return c.wert > 0 ? `${zahl(c.wert / 1000)} kW für ${c.minuten} min` : 'aus';
  if (c.register === 42102) return c.wert > 0 ? `${c.wert} min` : 'aus';
  return `${zahl(c.wert / 10)} °C`;
}

function PvTest({ pvW, pvBis, verbunden, reload }) {
  const [w, setW] = useState(pvW > 0 ? pvW : 1500);
  const [min, setMin] = useState(60);
  const [busy, setBusy] = useState(false);
  const [meldung, setMeldung] = useState(null);
  const senden = async (wert) => {
    setBusy(true);
    const { error } = await supabase.rpc('muc_wp_befehl', { p_register: 40002, p_wert: wert, p_minuten: min });
    setMeldung(error ? { tone: 'alert', text: error.message } : { tone: 'notice', text: wert > 0 ? `Vorgabe ${zahl(wert / 1000)} kW für ${min} min übergeben.` : 'Vorgabe aus übergeben.' });
    setBusy(false);
    reload();
  };
  return (
    <section className="card wp-einstellen">
      <div>
        <div className="section-title" style={{ marginBottom: 2 }}>PV-Leistungsvorgabe (Test)</div>
        <div className="muted small">Später setzt das die Auto-Steuerung bei Überschuss. Hier zum Ausprobieren von Hand.</div>
      </div>
      <label className="field">
        <span className="wp-zeile"><span>SollwertPV</span><b className="mono">{zahl(w / 1000)} kW</b></span>
        <input type="range" min="500" max="5000" step="100" value={w} onChange={(e) => setW(Number(e.target.value))} aria-label="Leistungsvorgabe in Watt" />
      </label>
      <label className="field">
        <span className="small">Gilt für</span>
        <select value={min} onChange={(e) => setMin(Number(e.target.value))}>
          {[15, 30, 60, 120, 240].map((m) => <option key={m} value={m}>{m < 60 ? `${m} min` : `${m / 60} h`}</option>)}
        </select>
      </label>
      <div className="muted small">
        Geht nicht in den Speicher der Wärmepumpe, darf oft geschrieben werden; der Collector hält die Vorgabe und setzt sie danach auf 0.
        Überlagert SG-Ready und hebt auch eine EVU-Sperre auf. Ist es kälter als die Einschaltschwelle, ignoriert die Wärmepumpe die Vorgabe.
      </div>
      <div className="wp-aktionen">
        <button type="button" className="btn" disabled={!verbunden || busy || !(pvW > 0)} onClick={() => senden(0)}>Vorgabe aus</button>
        <button type="button" className="btn primary" disabled={!verbunden || busy} onClick={() => senden(w)}>Vorgabe senden</button>
      </div>
      {pvW > 0 && <div className="muted small">Aktiv: {zahl(pvW / 1000)} kW{pvBis ? ` bis ${fmtDateTime(pvBis)}` : ''}</div>}
      {meldung && <div className={meldung.tone}>{meldung.text}</div>}
    </section>
  );
}

// ---------------------------------------------------------------------------
// PV-Automatik (Collector 0.20, doc/WP-PV-STEUERUNG-2026-12-17.md)
// Bei Überschuss gibt der Collector der Wärmepumpe genau die übrige Leistung vor (SollwertPV);
// Stufen: aus · Probe (nur rechnen) · scharf. Die Nacht-Absenkung schaltet die Wärmepumpe selbst (Automatik + Zeitprogramm).
// ---------------------------------------------------------------------------
const STUFEN = [['aus', 'Aus'], ['probe', 'Probe'], ['scharf', 'Scharf']];
const PV_FELDER = [
  { key: 'wp_pv_max_w', label: 'Höchstens', unit: 'W', min: 500, max: 5000, step: 100 },
  { key: 'wp_pv_min_w', label: 'Mindestens', unit: 'W', min: 300, max: 3000, step: 100 },
  { key: 'wp_pv_reserve_w', label: 'Reserve', unit: 'W', min: 0, max: 2000, step: 50 },
  { key: 'wp_pv_schritt_w', label: 'Ändern ab', unit: 'W', min: 50, max: 2000, step: 50 },
  { key: 'wp_pv_min_lauf_min', label: 'Mindestlaufzeit', unit: 'min', min: 0, max: 240, step: 5 },
  { key: 'wp_pv_vorlauf_max_c', label: 'Vorlauf höchstens', unit: '°C', min: 25, max: 55, step: 1 },
  { key: 'wp_pv_min_kreise', label: 'Offene Kreise mind.', unit: '', min: 0, max: 20, step: 1 },
];
const PV_STANDARD = { wp_pv_modus: 'probe', wp_pv_max_w: 3000, wp_pv_min_w: 1000,
  wp_pv_reserve_w: 200, wp_pv_schritt_w: 200, wp_pv_min_lauf_min: 30, wp_pv_vorlauf_max_c: 40, wp_pv_min_kreise: 3 };

function PvAutomatik({ settings, log, reload }) {
  const aus = useMemo(() => Object.fromEntries(Object.keys(PV_STANDARD).map((k) => [k, settings?.[k] ?? PV_STANDARD[k]])), [settings]);
  const [e, setE] = useState(aus);
  const [busy, setBusy] = useState(false);
  const [meldung, setMeldung] = useState(null);
  const ausKey = JSON.stringify(aus);
  useEffect(() => { setE(aus); }, [ausKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const geaendert = Object.keys(aus).filter((k) => String(e[k]) !== String(aus[k]));
  const letzte = log?.[0];
  const fehlt = log == null || settings?.wp_pv_modus === undefined;

  const speichern = async () => {
    if (e.wp_pv_modus === 'scharf' && aus.wp_pv_modus !== 'scharf'
      && !window.confirm('PV-Automatik scharf schalten? Der Collector schreibt dann bei Überschuss die Leistungsvorgabe in die Wärmepumpe.')) return;
    setBusy(true);
    const patch = Object.fromEntries(geaendert.map((k) => [k, k === 'wp_pv_modus' ? e[k] : Number(e[k])]));
    const { error } = await supabase.from('muc_settings').update(patch).eq('id', 1);
    setMeldung(error ? { tone: 'alert', text: error.message } : { tone: 'notice', text: 'Gespeichert – gilt ab dem nächsten Collector-Lauf (≤ 1 min).' });
    setBusy(false);
    reload();
  };
  const seg = (key, opts) => (
    <div className="wp-seg" role="group">
      {opts.map(([v, l]) => (
        <button key={v} type="button" className={String(e[key]) === String(v) ? 'seg-btn active' : 'seg-btn'} aria-pressed={String(e[key]) === String(v)}
          onClick={() => setE((x) => ({ ...x, [key]: v }))}>{l}</button>
      ))}
    </div>
  );

  if (fehlt) {
    return (
      <section className="card wp-einstellen">
        <div className="section-title" style={{ marginBottom: 2 }}>PV-Automatik</div>
        <div className="muted small">Noch nicht eingerichtet: supabase/migration-023-wp-pv-steuerung.sql und Collector 0.20.</div>
      </section>
    );
  }
  return (
    <section className="card wp-einstellen">
      <div>
        <div className="section-title" style={{ marginBottom: 2 }}>PV-Automatik</div>
        <div className="muted small">Bei Überschuss bekommt die Wärmepumpe genau die übrige Leistung. „Probe“ rechnet und protokolliert nur.</div>
      </div>
      {letzte && (
        <div className={`wp-pv-jetzt ${letzte.soll_w > 0 ? 'an' : ''}`}>
          <div><b>{letzte.soll_w > 0 ? `${zahl(letzte.soll_w / 1000)} kW` : 'keine Vorgabe'}</b>
            <span className="muted small"> · {letzte.modus === 'probe' ? 'Probe' : letzte.modus === 'scharf' ? (letzte.soll_w > 0 ? 'aktiv' : 'scharf') : 'aus'} · {fmtDateTime(letzte.ts)}</span></div>
          <div className="small">{letzte.grund}</div>
          <div className="muted small">Überschuss {letzte.ueberschuss_w ?? '–'} W · Heizung {letzte.heiz_w ?? '–'} W · {letzte.offene_kreise ?? '–'} Kreise offen</div>
        </div>
      )}
      <div><div className="wp-label">Leistungsvorgabe bei Überschuss</div>{seg('wp_pv_modus', STUFEN)}</div>
      <div className="muted small">Scharf erst, wenn Loxone wieder läuft und die Probe ein paar Sonnentage plausibel war.</div>
      <div>
        <div className="wp-label">Grenzen der Leistungsvorgabe</div>
        <div className="wp-felder">
          {PV_FELDER.map((f) => (
            <label key={f.key} className="field">
              <span className="small">{f.label}</span>
              <span className="field-input">
                <input type="number" min={f.min} max={f.max} step={f.step} value={e[f.key]}
                  onChange={(x) => setE((y) => ({ ...y, [f.key]: x.target.value }))} />
                {f.unit && <span className="unit">{f.unit}</span>}
              </span>
            </label>
          ))}
        </div>
      </div>
      <div className="wp-aktionen">
        <button type="button" className="btn ghost" disabled={busy || !geaendert.length} onClick={() => setE(aus)}>Verwerfen</button>
        <button type="button" className="btn primary" disabled={busy || !geaendert.length} onClick={speichern}>{busy ? 'Speichere …' : 'Speichern'}</button>
      </div>
      {meldung && <div className={meldung.tone}>{meldung.text}</div>}
      {log?.length > 0 && (
        <details className="wp-details">
          <summary>Protokoll ({log.length} Läufe)</summary>
          <div className="wp-tabelle wp-scroll" style={{ marginTop: 8 }}>
            <table className="ptable">
              <thead><tr><th>Zeit</th><th className="num">Übersch.</th><th className="num">Vorgabe</th><th>Grund</th></tr></thead>
              <tbody>
                {log.map((r) => (
                  <tr key={r.ts}>
                    <td className="mono nowrap">{fmtDateTime(r.ts).split(', ')[1] || fmtDateTime(r.ts)}</td>
                    <td className="num">{r.ueberschuss_w ?? '–'}</td>
                    <td className="num">{r.soll_w > 0 ? r.soll_w : '–'}{r.geschrieben ? ' ✓' : ''}</td>
                    <td className="small">{r.grund}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Zeitplan Heizkreis 1 (Collector 0.21): Abend ab … Morgen ab → Nacht-Betriebsart (Absenk), sonst Tag-Betriebsart (Normal).
// Die Zeiten sind dieselben wie in der Raumsteuerung (muc_settings.evening_start / morning_end).
// ---------------------------------------------------------------------------
const HK_TEMP = { 1: 'hk1_komfort', 2: 'hk1_normal', 3: 'hk1_absenk' };
const ZP_STANDARD = { wp_hk_modus: 'probe', wp_hk_tag: 2, wp_hk_nacht: 3, evening_start: '17:00', morning_end: '09:00' };

function ZeitplanHk({ settings, einst, log, reload }) {
  const aus = useMemo(() => Object.fromEntries(Object.keys(ZP_STANDARD).map((k) => [k, settings?.[k] ?? ZP_STANDARD[k]])), [settings]);
  const [e, setE] = useState(aus);
  const [busy, setBusy] = useState(false);
  const [meldung, setMeldung] = useState(null);
  const ausKey = JSON.stringify(aus);
  useEffect(() => { setE(aus); }, [ausKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const geaendert = Object.keys(aus).filter((k) => String(e[k]) !== String(aus[k]));
  const letzte = log?.find((r) => r.hk_grund);
  if (settings?.wp_hk_modus === undefined) return null;

  const tempVon = (mode) => {
    const k = HK_TEMP[mode];
    if (!k) return mode === 0 ? 'nach Zeitprogramm der Wärmepumpe' : mode === 4 ? 'aus (nur Frostschutz)' : '–';
    const r = einst[k]?.roh;
    return r == null ? 'nicht gelesen' : `${zahl(r / 10)} °C`;
  };
  const speichern = async () => {
    if (e.wp_hk_modus === 'scharf' && aus.wp_hk_modus !== 'scharf'
      && !window.confirm('Zeitplan scharf schalten? Die App stellt Heizkreis 1 dann zu den Zeiten um (2 Schreibvorgänge am Tag).')) return;
    if ((e.evening_start !== aus.evening_start || e.morning_end !== aus.morning_end)
      && !window.confirm('Die Zeiten gelten auch für die Raumsteuerung (Abend ab / Morgen ab). Ändern?')) return;
    setBusy(true);
    const patch = Object.fromEntries(geaendert.map((k) => [k, ['wp_hk_tag', 'wp_hk_nacht'].includes(k) ? Number(e[k]) : e[k]]));
    const { error } = await supabase.from('muc_settings').update(patch).eq('id', 1);
    setMeldung(error ? { tone: 'alert', text: error.message } : { tone: 'notice', text: 'Gespeichert – gilt ab dem nächsten Collector-Lauf (≤ 1 min).' });
    setBusy(false);
    reload();
  };
  const seg = (key, opts) => (
    <div className="wp-seg" role="group">
      {opts.map(([v, l]) => (
        <button key={v} type="button" className={String(e[key]) === String(v) ? 'seg-btn active' : 'seg-btn'} aria-pressed={String(e[key]) === String(v)}
          onClick={() => setE((x) => ({ ...x, [key]: v }))}>{l}</button>
      ))}
    </div>
  );
  const sel = (key) => (
    <select value={e[key]} onChange={(x) => setE((y) => ({ ...y, [key]: Number(x.target.value) }))}>
      {HK.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
  );
  return (
    <section className="card wp-einstellen">
      <div>
        <div className="section-title" style={{ marginBottom: 2 }}>Zeitplan Heizkreis 1</div>
        <div className="muted small">Die App stellt die Wärmepumpe zu den Zeiten der Raumsteuerung um: abends und nachts absenken, tagsüber normal.</div>
      </div>
      {letzte && (
        <div className={`wp-pv-jetzt ${letzte.hk_befehl ? 'an' : ''}`}>
          <div className="small">{letzte.hk_grund}</div>
          <div className="muted small">{letzte.hk_modus === 'probe' ? 'Probe – schreibt nichts' : letzte.hk_modus === 'scharf' ? 'scharf' : 'aus'} · {fmtDateTime(letzte.ts)}</div>
        </div>
      )}
      <div><div className="wp-label">Umschalten</div>{seg('wp_hk_modus', STUFEN)}</div>
      <div className="wp-zeitplan">
        <div className="wp-zp-zeile">
          <label className="field"><span className="small">Absenken ab</span>
            <input type="time" value={e.evening_start} onChange={(x) => setE((y) => ({ ...y, evening_start: x.target.value }))} /></label>
          <label className="field"><span className="small">Betriebsart</span>{sel('wp_hk_nacht')}</label>
          <div className="wp-zp-temp small">Ziel der Wärmepumpe: <b>{tempVon(Number(e.wp_hk_nacht))}</b></div>
        </div>
        <div className="wp-zp-zeile">
          <label className="field"><span className="small">Normal ab</span>
            <input type="time" value={e.morning_end} onChange={(x) => setE((y) => ({ ...y, morning_end: x.target.value }))} /></label>
          <label className="field"><span className="small">Betriebsart</span>{sel('wp_hk_tag')}</label>
          <div className="wp-zp-temp small">Ziel der Wärmepumpe: <b>{tempVon(Number(e.wp_hk_tag))}</b></div>
        </div>
      </div>
      <div className="muted small">
        Zeiten = „Abend ab“ und „Morgen ab“ der Raumsteuerung. Die Ziel-Temperaturen stehen in der Wärmepumpe und werden unter
        „Einstellen“ geändert. Höchstens 6 Umschaltungen in 24 h.
      </div>
      <div className="wp-aktionen">
        <button type="button" className="btn ghost" disabled={busy || !geaendert.length} onClick={() => setE(aus)}>Verwerfen</button>
        <button type="button" className="btn primary" disabled={busy || !geaendert.length} onClick={speichern}>{busy ? 'Speichere …' : 'Speichern'}</button>
      </div>
      {meldung && <div className={meldung.tone}>{meldung.text}</div>}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Fehler & Hilfe (17.12.2026): aktueller Fehler/Warnung/Sperre mit Bedeutung und Abhilfe, Verlauf aller Codes,
// Nachschlagen. Quelle der Gruppen: wpFehler.js (Handbuch WBB 83315301, Kap. 10.2).
// ---------------------------------------------------------------------------
function FehlerKarte({ titel, code, ton }) {
  const g = fehlerInfo(code);
  if (!g) return null;
  return (
    <div className={`wp-fehler ${ton}`}>
      <div><b>{titel} {code}</b> · {g.bereich}</div>
      <div className="small"><span className="muted">Ursache:</span> {g.ursache}</div>
      <div className="small"><span className="muted">Was tun:</span> {g.abhilfe}</div>
    </div>
  );
}

function FehlerHilfe({ by, statusWp, verbunden, st, d }) {
  const [code, setCode] = useState('');
  const fehler = by.fehler && by.fehler.roh !== 65535 ? by.fehler.roh : null;
  const warnung = by.warnung && by.warnung.roh !== 65535 ? by.warnung.roh : null;
  const stoermeldung = by.stoermeldung?.roh === 0;
  const sperre = STATUS_HILFE[statusWp];
  const gesucht = code.trim() ? fehlerInfo(Number(code)) : null;

  // Verlauf: je Code erstes/letztes Auftreten und Minuten
  const codes = useMemo(() => {
    const m = new Map();
    for (const r of d.fehlerReadings || []) {
      for (const [art, c] of [['Fehler', r.fehler], ['Warnung', r.warnung]]) {
        if (c == null) continue;
        const k = `${art}-${c}`;
        const e = m.get(k) || { art, code: c, n: 0, erstes: r.ts, letztes: r.ts };
        e.n += 1;
        if (r.ts < e.erstes) e.erstes = r.ts;
        if (r.ts > e.letztes) e.letztes = r.ts;
        m.set(k, e);
      }
    }
    return [...m.values()].sort((a, b) => (a.letztes < b.letztes ? 1 : -1));
  }, [d.fehlerReadings]);
  const ausfaelle = (d.fehlerEvents || []).filter((e) => e.art === 'getrennt' || e.art === 'stoerung');

  return (
    <section className="card">
      <div className="wp-kopf" style={{ marginBottom: 12 }}>
        <div>
          <div className="section-title" style={{ marginBottom: 2 }}>Fehler &amp; Hilfe</div>
          <div className="muted small">Fehler- und Warncodes der Wärmepumpe mit Bedeutung und Abhilfe · genauer Eintrag: Handbuch Kap. 10.2</div>
        </div>
        <a className="btn small" href={HANDBUCH_URL} target="_blank" rel="noreferrer">Handbuch WBB (PDF)</a>
      </div>
      <div className="wp-einst-grid">
        <div className="wp-gruppe">
          <div className="wp-label">Jetzt</div>
          {!verbunden && (
            <div className="wp-fehler rose">
              <div><b>Keine Verbindung</b> · Modbus</div>
              <div className="small"><span className="muted">Letzter Fehler:</span> {st.fehler_text || '–'}</div>
              <div className="small"><span className="muted">Was tun:</span> Wärmepumpe an? Netzwerkkabel, IP 192.168.188.141, am Bedienteil Modbus TCP „Ein“ (Netzwerk 192.168.188.0 / 255.255.255.0).</div>
            </div>
          )}
          <FehlerKarte titel="Fehler" code={fehler} ton="rose" />
          <FehlerKarte titel="Warnung" code={warnung} ton="sun" />
          {stoermeldung && fehler == null && (
            <div className="wp-fehler rose"><div><b>Störmeldung aktiv</b> (ohne Code)</div>
              <div className="small">Am Bedienteil nachsehen, welcher Fehler angezeigt wird.</div></div>
          )}
          {sperre && (
            <div className={`wp-fehler ${[8, 15, 16].includes(statusWp) ? 'neutral' : 'sun'}`}>
              <div><b>{sperre.name}</b> (Status {statusWp})</div>
              <div className="small">{sperre.text}</div>
              <div className="small"><span className="muted">Was tun:</span> {sperre.abhilfe}</div>
            </div>
          )}
          {verbunden && fehler == null && warnung == null && !stoermeldung && !sperre && (
            <div className="wp-fehler green"><b>Kein Fehler, keine Warnung.</b></div>
          )}
          <ul className="wp-liste small">{ALLGEMEIN.map((t) => <li key={t}>{t}</li>)}</ul>
        </div>

        <div className="wp-gruppe">
          <div className="wp-label">Bisher aufgetreten</div>
          {codes.length === 0 ? <div className="muted small">Seit Beginn der Aufzeichnung (16.12.2026) kein Fehler- oder Warncode.</div> : (
            <div className="wp-tabelle wp-scroll-klein">
              <table className="ptable">
                <thead><tr><th>Code</th><th>Bedeutung</th><th>zuletzt</th></tr></thead>
                <tbody>
                  {codes.map((c) => (
                    <tr key={`${c.art}${c.code}`}>
                      <td className="nowrap"><span className={`pill ${c.art === 'Fehler' ? 'rose' : 'sun'}`}>{c.art} {c.code}</span></td>
                      <td className="small">{fehlerInfo(c.code)?.bereich}</td>
                      <td className="mono nowrap small">{fmtDateTime(c.letztes)}<br /><span className="muted">{c.n} min</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="wp-label" style={{ marginTop: 6 }}>Ausfälle und Störungen</div>
          {ausfaelle.length === 0 ? <div className="muted small">Keine.</div> : (
            <div className="wp-tabelle wp-scroll-klein">
              <table className="ptable">
                <tbody>
                  {ausfaelle.map((e) => (
                    <tr key={e.id}><td className="mono nowrap small">{fmtDateTime(e.ts)}</td><td className="small">{e.text}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="wp-gruppe">
          <div className="wp-label">Code nachschlagen</div>
          <label className="field"><span className="small">Code vom Bedienteil</span>
            <input inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, ''))} placeholder="z. B. 15" /></label>
          {gesucht && <FehlerKarte titel="Code" code={Number(code)} ton="neutral" />}
          <details className="wp-details">
            <summary>Alle Code-Gruppen</summary>
            <div className="wp-tabelle wp-scroll-klein" style={{ marginTop: 8 }}>
              <table className="ptable">
                <thead><tr><th>Codes</th><th>Bereich und Abhilfe</th></tr></thead>
                <tbody>
                  {FEHLER_GRUPPEN.map((g) => (
                    <tr key={g.von}>
                      <td className="mono nowrap">{g.von === g.bis ? g.von : `${g.von}–${g.bis}`}</td>
                      <td className="small"><b>{g.bereich}</b><br />{g.abhilfe}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
          <div className="muted small">Kundendienst: mit Fehlercode, Gerätetyp (Biblock WBB 12-B-RMD-AI) und Uhrzeit anrufen.</div>
        </div>
      </div>
    </section>
  );
}
