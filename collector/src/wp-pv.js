// PV-Überschuss in die Wärmepumpe (Collector 0.20) und Zeitplan Heizkreis 1 (Collector 0.21, 17.12.2026)
// Doku: doc/WP-PV-STEUERUNG-2026-12-17.md
//
// Uli 17.12.2026: „Jetzt haben wir die WP drin, wir haben FENECON und wissen, wann PV-Überschuss da ist – was machen wir
// jetzt damit?“ → „Bis wir das gefixt haben (WP-Fehler, Loxone nicht im LAN), können wir aber die Logik einbauen.“
//
// 1) PV-Leistungsvorgabe (SollwertPV, Register 40002): Bei Überschuss bekommt die Wärmepumpe genau die Leistung,
//    die übrig ist. Budget = Überschuss (wie Modell a: Einspeisung + Akkuladung ab pv_min_soc) + was die Heizung
//    gerade schon zieht. Mindestlaufzeit gegen Takten, Änderungen erst ab „Schritt“, Ende erst nach der Haltezeit.
//    Stufen: aus · probe (rechnen und protokollieren, nichts schreiben) · scharf.
// Zeitplan Heizkreis 1 (0.21): Uli 17.12.2026 „ich möchte die Absenkung zeitlich bestimmen“ → „ja so bauen und ich will alle
// Parameter in der App sehen“. Das Zeitprogramm der Wärmepumpe ist nicht über Modbus erreichbar, deshalb schaltet die App
// die Betriebsart (41103) zu ihren eigenen Zeiten: Abend ab bis Morgen ab → Nacht-Wert (Absenk), sonst Tag-Wert (Normal).
// 2 Schreibvorgänge am Tag (EEPROM ≈ 100.000). Stufen wie die PV-Automatik: aus · probe · scharf.
import { surplusW, PHASES } from './logic.js';

export const WP_PV_DEFAULTS = Object.freeze({
  wp_pv_modus: 'probe',
  wp_pv_max_w: 3000,
  wp_pv_min_w: 1000,
  wp_pv_reserve_w: 200,     // so viel bleibt übrig (Regelreserve gegen Netzbezug)
  wp_pv_schritt_w: 200,     // erst ab dieser Änderung neu schreiben
  wp_pv_min_lauf_min: 30,   // Mindestlaufzeit nach dem Start (gegen Takten)
  wp_pv_vorlauf_max_c: 40,  // darüber keine Vorgabe (Fußbodenheizung, Wirkungsgrad)
  wp_pv_min_kreise: 3,      // so viele Heizkreise müssen offen sein (sonst geht die Wärme nirgends hin)
  wp_hk_modus: 'probe',
  wp_hk_tag: 2,             // Heizkreis 1 tagsüber: 2 Normal
  wp_hk_nacht: 3,           // Abend und Nacht: 3 Absenk
});

export const HK_TEXT = ['Automatik', 'Komfort', 'Normal', 'Absenk', 'Standby'];

const SPERRE = new Set([2, 10, 29, 30, 33, 34]);
const kw = (w) => `${(w / 1000).toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} kW`;
const rund100 = (w) => Math.round(w / 100) * 100;

/** Heizstrom geschätzt wie in der KI: Verbrauch − Auto − Grundlast */
export function heizstromW(energy, carW, settings) {
  if (!energy || energy.consumptionW == null) return 0;
  return Math.max(0, Math.round(energy.consumptionW - (carW || 0) - (Number(settings.baseload_w) || 350)));
}

/**
 * Entscheidung für SollwertPV.
 * @param vorher { soll, seit, tiefSeit } – Stand des letzten Laufs (soll in W, seit = Startzeit, tiefSeit = Budget zu klein seit)
 * @param wp     { verbunden, stoerung, status, vorlauf, manuell } – letzter Stand der Wärmepumpe
 * @returns { soll, seit, tiefSeit, budget, ueberschuss, grund, start, stop }
 */
export function wpPvPlan({ now, energy, carW = 0, settings, wp, offeneKreise, loxoneOk, vorher = {} }) {
  const s = { ...WP_PV_DEFAULTS, ...settings };
  const prev = vorher.soll || 0;
  // Überschuss wie Modell a; Netzbezug und Akku-Entladung zählen dagegen (sonst merkt die Regelung nicht, wenn sie zu viel vorgibt)
  const ueberschuss = energy
    ? surplusW(energy, s) - Math.max(0, energy.gridW ?? 0) - Math.max(0, energy.batteryW ?? 0)
    : null;
  const heiz = heizstromW(energy, carW, s);
  // Läuft die Vorgabe schon, ist ihre Leistung im Verbrauch enthalten → zurückrechnen
  const budget = ueberschuss == null ? null : ueberschuss + Math.max(heiz, prev);
  const aus = (grund, extra = {}) => ({ soll: 0, seit: null, tiefSeit: null, budget, ueberschuss, heiz, grund, stop: prev > 0, start: false, ...extra });

  if (s.wp_pv_modus === 'aus') return aus('PV-Steuerung aus');
  if (!wp || !wp.verbunden) return aus('Wärmepumpe nicht verbunden');
  if (wp.manuell) return { ...aus('Test-Vorgabe von Hand läuft – Automatik wartet'), stop: false, manuell: true };
  if (wp.stoerung) return aus('Wärmepumpe meldet Störung');
  if (SPERRE.has(wp.status)) return aus(`Wärmepumpe gesperrt (Status ${wp.status})`);
  if (wp.vorlauf != null && wp.vorlauf >= s.wp_pv_vorlauf_max_c) return aus(`Vorlauf ${wp.vorlauf} °C ≥ ${s.wp_pv_vorlauf_max_c} °C`);
  if (!loxoneOk) return aus('Loxone nicht erreichbar – Ventile unbekannt');
  if (offeneKreise < s.wp_pv_min_kreise) return aus(`nur ${offeneKreise} Heizkreise offen (mindestens ${s.wp_pv_min_kreise})`);
  if (budget == null) return aus('keine FENECON-Werte');

  const ziel = Math.min(s.wp_pv_max_w, rund100(budget - s.wp_pv_reserve_w));
  const genug = ziel >= s.wp_pv_min_w;

  if (prev === 0) {
    // Start erst, wenn auch der Einschaltwert der Überschuss-Steuerung erreicht ist
    if (!genug || ueberschuss < Math.min(s.surplus_on_w ?? 1500, s.wp_pv_min_w + s.wp_pv_reserve_w)) {
      return aus(`zu wenig Überschuss (${ueberschuss} W, Budget ${budget} W, ab ${s.wp_pv_min_w + s.wp_pv_reserve_w} W)`, { stop: false });
    }
    return { soll: ziel, seit: now, tiefSeit: null, budget, ueberschuss, heiz, grund: `Überschuss ${ueberschuss} W → Vorgabe ${kw(ziel)}`, start: true, stop: false };
  }

  const laufMin = vorher.seit ? (now - new Date(vorher.seit)) / 60000 : 0;
  if (!genug) {
    const tiefSeit = vorher.tiefSeit || now;
    const tiefMin = (now - new Date(tiefSeit)) / 60000;
    const halte = Number(s.hold_minutes) || 30;
    if (laufMin >= s.wp_pv_min_lauf_min && tiefMin >= halte) {
      return aus(`Überschuss seit ${Math.round(tiefMin)} min zu klein (Budget ${budget} W) → Vorgabe aus`);
    }
    const warum = laufMin < s.wp_pv_min_lauf_min ? `Mindestlaufzeit noch ${Math.ceil(s.wp_pv_min_lauf_min - laufMin)} min`
      : `Ende in ${Math.ceil(halte - tiefMin)} min`;
    return { soll: s.wp_pv_min_w, seit: vorher.seit, tiefSeit, budget, ueberschuss, heiz, grund: `Budget ${budget} W zu klein – hält ${kw(s.wp_pv_min_w)} (${warum})`, start: false, stop: false };
  }
  const soll = Math.abs(ziel - prev) < s.wp_pv_schritt_w ? prev : ziel;
  return { soll, seit: vorher.seit, tiefSeit: null, budget, ueberschuss, heiz, grund: `Überschuss ${ueberschuss} W, Heizung ${heiz} W → Vorgabe ${kw(soll)}`, start: false, stop: false };
}

/**
 * Zeitplan Heizkreis 1: Abend und Nacht (evening_start … morning_end) → Nacht-Wert, sonst Tag-Wert.
 * @returns { soll, aktuell, aendern, nacht, grund }
 */
export function wpHkPlan({ phase, settings, aktuell, wp }) {
  const s = { ...WP_PV_DEFAULTS, ...settings };
  const nacht = phase === PHASES.NACHT || phase === PHASES.ABEND;
  const soll = Number(nacht ? s.wp_hk_nacht : s.wp_hk_tag);
  const name = (v) => HK_TEXT[v] ?? String(v);
  const zeit = nacht ? `Abend/Nacht (ab ${s.evening_start ?? '17:00'})` : `Tag (ab ${s.morning_end ?? '09:00'})`;
  if (s.wp_hk_modus === 'aus') return { soll, aktuell, aendern: false, nacht, grund: 'Zeitplan aus' };
  if (!wp?.verbunden || aktuell == null) return { soll, aktuell, aendern: false, nacht, grund: 'Wärmepumpe nicht verbunden' };
  const aendern = aktuell !== soll;
  return {
    soll, aktuell, aendern, nacht,
    grund: aendern ? `${zeit}: Heizkreis 1 ${name(aktuell)} → ${name(soll)}` : `${zeit}: Heizkreis 1 steht auf ${name(soll)}`,
  };
}
