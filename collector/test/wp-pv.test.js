// Tests PV-Automatik (0.20) und Zeitplan Heizkreis 1 (0.21)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wpPvPlan, wpHkPlan, WP_PV_DEFAULTS } from '../src/wp-pv.js';
import { DEFAULT_SETTINGS, PHASES } from '../src/logic.js';
import { WaermepumpeSync } from '../src/waermepumpe.js';

const S = { ...DEFAULT_SETTINGS, ...WP_PV_DEFAULTS };
const WP = { verbunden: true, stoerung: false, status: 19, vorlauf: 28, manuell: false };
const t0 = new Date('2026-12-17T11:00:00Z');
const min = (m) => new Date(t0.getTime() + m * 60000);
// Einspeisung 2500 W, Akku 80 % lädt 500 W, Verbrauch 900 W (Grundlast 350 → Heizung 550 W)
const sonne = { gridW: -2500, batteryW: -500, soc: 80, consumptionW: 900 };
const plan = (o = {}) => wpPvPlan({ now: t0, energy: sonne, settings: S, wp: WP, offeneKreise: 6, loxoneOk: true, ...o });

test('Start bei Überschuss: Budget = Überschuss + Heizung − Reserve, gerundet, höchstens Max', () => {
  const p = plan();
  assert.equal(p.ueberschuss, 3000);
  assert.equal(p.heiz, 550);
  assert.equal(p.soll, 3000); // 3550 − 200 → 3300, Max 3000
  assert.equal(p.start, true);
  const q = plan({ energy: { ...sonne, gridW: -1300, batteryW: 0 } }); // 1300 + 550 − 200 = 1650 → 1700
  assert.equal(q.soll, 1700);
  assert.equal(plan({ energy: { ...sonne, gridW: -1100, batteryW: 0 } }).soll, 0, 'unter 1200 W Überschuss kein Start');
});

test('Kein Start bei zu wenig Überschuss, Akku unter pv_min_soc zählt nicht', () => {
  assert.equal(plan({ energy: { ...sonne, gridW: -600, batteryW: 0 } }).soll, 0);
  assert.equal(plan({ energy: { gridW: 0, batteryW: -3000, soc: 40, consumptionW: 900 } }).soll, 0);
});

test('Sperren: nicht verbunden, Störung, Sperre, Vorlauf, Loxone, zu wenige Kreise, Modus aus', () => {
  assert.match(plan({ wp: { ...WP, verbunden: false } }).grund, /nicht verbunden/);
  assert.match(plan({ wp: { ...WP, stoerung: true } }).grund, /Störung/);
  assert.match(plan({ wp: { ...WP, status: 10 } }).grund, /gesperrt/);
  assert.match(plan({ wp: { ...WP, vorlauf: 41 } }).grund, /Vorlauf/);
  assert.match(plan({ loxoneOk: false }).grund, /Loxone/);
  assert.match(plan({ offeneKreise: 2 }).grund, /Heizkreise/);
  assert.equal(plan({ settings: { ...S, wp_pv_modus: 'aus' } }).soll, 0);
  for (const g of ['verbunden', 'Störung']) assert.equal(plan({ wp: { ...WP, verbunden: g !== 'verbunden', stoerung: g === 'Störung' } }).soll, 0);
});

test('Laufend: Regelung gegen den Rest-Überschuss, kleine Änderungen werden nicht geschrieben', () => {
  const vorher = { soll: 2000, seit: t0 };
  // WP zieht 2000 W, Verbrauch 2350, Einspeisung 300 → Budget 300 + 2000 = 2300 − 200 = 2100 → < Schritt → bleibt 2000
  const e = { gridW: -300, batteryW: 0, soc: 95, consumptionW: 2350 };
  assert.equal(wpPvPlan({ now: min(5), energy: e, settings: S, wp: WP, offeneKreise: 6, loxoneOk: true, vorher }).soll, 2000);
  // mehr Sonne: Einspeisung 1000 → 3000 − 200 → 2800
  assert.equal(wpPvPlan({ now: min(6), energy: { ...e, gridW: -1000 }, settings: S, wp: WP, offeneKreise: 6, loxoneOk: true, vorher }).soll, 2800);
  // Netzbezug 800 → 2000 − 800 − 200 = 1000
  assert.equal(wpPvPlan({ now: min(7), energy: { ...e, gridW: 800 }, settings: S, wp: WP, offeneKreise: 6, loxoneOk: true, vorher }).soll, 1000);
});

test('Ende erst nach Mindestlaufzeit und Haltezeit, bis dahin Mindestleistung', () => {
  const wolke = { gridW: 1500, batteryW: 0, soc: 70, consumptionW: 2000 }; // Budget 1000 + … zu klein
  let v = { soll: 1500, seit: t0 };
  let p = wpPvPlan({ now: min(10), energy: wolke, settings: S, wp: WP, offeneKreise: 6, loxoneOk: true, vorher: v });
  assert.equal(p.soll, 1000);
  assert.match(p.grund, /Mindestlaufzeit/);
  v = { soll: p.soll, seit: p.seit, tiefSeit: p.tiefSeit };
  p = wpPvPlan({ now: min(35), energy: wolke, settings: S, wp: WP, offeneKreise: 6, loxoneOk: true, vorher: v });
  assert.equal(p.soll, 1000); // Mindestlaufzeit vorbei, Haltezeit (30 min ab min 10) noch nicht
  assert.match(p.grund, /Ende in/);
  v = { soll: p.soll, seit: p.seit, tiefSeit: p.tiefSeit };
  p = wpPvPlan({ now: min(41), energy: wolke, settings: S, wp: WP, offeneKreise: 6, loxoneOk: true, vorher: v });
  assert.equal(p.soll, 0);
  assert.equal(p.stop, true);
});

test('Test-Vorgabe von Hand hat Vorrang', () => {
  const p = plan({ wp: { ...WP, manuell: true } });
  assert.equal(p.manuell, true);
  assert.equal(p.stop, false);
});

test('Zeitplan Heizkreis 1: Abend und Nacht Absenk, Morgen und Tag Normal; aus/nicht verbunden ändert nichts', () => {
  assert.deepEqual(
    [PHASES.NACHT, PHASES.MORGEN, PHASES.TAG, PHASES.ABEND].map((phase) => wpHkPlan({ phase, settings: S, aktuell: 1, wp: WP }).soll),
    [3, 2, 2, 3],
  );
  const n = wpHkPlan({ phase: PHASES.ABEND, settings: S, aktuell: 1, wp: WP });
  assert.equal(n.aendern, true);
  assert.match(n.grund, /Komfort → Absenk/);
  assert.equal(wpHkPlan({ phase: PHASES.TAG, settings: S, aktuell: 2, wp: WP }).aendern, false);
  assert.equal(wpHkPlan({ phase: PHASES.NACHT, settings: { ...S, wp_hk_modus: 'aus' }, aktuell: 1, wp: WP }).aendern, false);
  assert.equal(wpHkPlan({ phase: PHASES.NACHT, settings: S, aktuell: null, wp: WP }).aendern, false);
  assert.equal(wpHkPlan({ phase: PHASES.TAG, settings: { ...S, wp_hk_tag: 1 }, aktuell: 2, wp: WP }).soll, 1);
});

test('WaermepumpeSync: Automatik-Vorgabe schreiben, halten, Hand-Vorgabe hat Vorrang, alte Vorgabe nach Neustart weg', async () => {
  const reg = { 40002: 1800 };
  const writes = [];
  const io = {
    write: async (a, v) => { reg[a] = v; writes.push([a, v]); },
    read: async (a, n) => { const b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeUInt16BE(reg[a + i] ?? 0, i * 2); return b; },
  };
  const wp = new WaermepumpeSync({ db: null, host: 'x', io });
  await wp.tick({ now: t0 });
  assert.equal(reg[40002], 0, 'hängengebliebene Vorgabe nach Neustart zurückgesetzt');
  assert.equal(await wp.setAutoPv(2500, 'Test'), true);
  assert.equal(reg[40002], 2500);
  assert.equal(await wp.setAutoPv(2500, 'Test'), false, 'gleicher Wert wird nicht erneut geschrieben');
  reg[40002] = 0;
  await wp.tick({ now: min(1) });
  assert.equal(reg[40002], 2500, 'Automatik-Vorgabe wird gehalten');
  wp.pv = { w: 1000, bis: min(30) };
  assert.equal(await wp.setAutoPv(3000, 'Test'), false, 'Hand-Vorgabe hat Vorrang');
});
